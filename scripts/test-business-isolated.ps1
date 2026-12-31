# Windows-only integration runner. Start-finish a private MySQL 8 instance,
# never use the installed service, a working .env, or existing database files.
param([string]$MySqlBin = "C:\Program Files\MySQL\MySQL Server 8.0\bin", [switch]$Browser)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$OutputEncoding = [Text.UTF8Encoding]::new($false)
$repo = Split-Path -Parent $PSScriptRoot
$base = Split-Path -Parent $MySqlBin
$mysqld = Join-Path $MySqlBin 'mysqld.exe'
$mysql = Join-Path $MySqlBin 'mysql.exe'
if (!(Test-Path -LiteralPath $mysqld) -or !(Test-Path -LiteralPath $mysql)) { throw "Specify the MySQL 8 bin directory using -MySqlBin." }
$root = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\')
$testRoot = Join-Path $root ('psychologist-step2-' + [Guid]::NewGuid().ToString('N'))
$data = Join-Path $testRoot 'data'
$log = Join-Path $testRoot 'mysqld-test.log'
$verified = $false
$port = 0
$exitCode = 0
$envNames = @('DB_HOST','DB_PORT','DB_NAME','DB_USER','DB_PASSWORD','BUSINESS_TEST_ISOLATED','BUSINESS_TEST_DATADIR','PSYCHOLOGIST_SKIP_DOTENV','UX_BROWSER_TEST')
$previousEnv = @{}
foreach($name in $envNames) { $previousEnv[$name] = [Environment]::GetEnvironmentVariable($name,'Process') }

try {
  [IO.Directory]::CreateDirectory($testRoot) | Out-Null
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start()
  $port = ([Net.IPEndPoint]$listener.LocalEndpoint).Port
  $listener.Stop()
  if ($port -eq 3306 -or $port -eq 33060) { throw 'Refusing normal MySQL port.' }

  & $mysqld --no-defaults --initialize-insecure "--basedir=$base" "--datadir=$data" "--log-error=$log" 2>$null
  if ($LASTEXITCODE -ne 0) { throw 'Isolated MySQL initialization failed.' }
  Start-Process -FilePath $mysqld -ArgumentList @('--no-defaults',('--basedir="' + $base + '"'),('--datadir="' + $data + '"'),
    ('--log-error="' + $log + '"'),"--port=$port",'--bind-address=127.0.0.1','--mysqlx=OFF','--event-scheduler=OFF','--skip-log-bin','--secure-file-priv=NULL') -WindowStyle Hidden

  $rootArgs = @('--no-defaults','--host=127.0.0.1',"--port=$port",'--protocol=TCP','--user=root','--skip-password','--default-character-set=utf8mb4','--batch','--raw','--skip-column-names','--connect-timeout=2')
  for ($i=0; $i -lt 50; $i++) {
    Start-Sleep -Milliseconds 300
    $ea=$ErrorActionPreference; $ErrorActionPreference='Continue'
    try { $response=& $mysql @rootArgs --execute='SELECT @@datadir, @@port;' 2>&1; $probeExit=$LASTEXITCODE }
    finally { $ErrorActionPreference=$ea }
    if ($probeExit -eq 0) {
      $record=@($response | Where-Object {([string]$_) -match "\t$port$"})
      if ($record.Count -ne 1) { throw "Unexpected MySQL target response; no writes." }
      $parts=([string]$record[0]).Trim() -split "\t"
      if ([IO.Path]::GetFullPath($parts[0]).TrimEnd('\','/') -ne [IO.Path]::GetFullPath($data).TrimEnd('\','/') -or [int]$parts[1] -ne $port) {
        throw 'Datadir/port mismatch; no database writes permitted.'
      }
      $verified=$true
      break
    }
  }
  if (!$verified) { throw 'Could not verify the isolated MySQL instance.' }
  $own=@(Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" | Where-Object {$_.CommandLine -like "*$testRoot*" -and $_.CommandLine -like "*--port=$port*"})
  # On Windows mysqld may launch a child process with the same exact command
  # line. The server PID from our unique error log must be in that set.
  $serverLine=Get-Content -LiteralPath $log | Select-String -Pattern 'starting as process (\d+)' | Select-Object -Last 1
  if (!$serverLine -or $own.Count -lt 1 -or $own.ProcessId -notcontains [int]$serverLine.Matches[0].Groups[1].Value) { throw 'Cannot identify private mysqld server process; no writes.' }
  Write-Output "Verified private MySQL datadir, port $port and process identity."

  $testPassword='Step2_' + [Guid]::NewGuid().ToString('N') + '!a7'
  $env:DB_HOST='127.0.0.1'
  $env:DB_PORT="$port"
  $env:DB_NAME='Psychologist_step2_test'
  $env:DB_USER='step2_tester'
  $env:DB_PASSWORD=$testPassword
  $env:BUSINESS_TEST_ISOLATED='1'
  $env:BUSINESS_TEST_DATADIR=$data
  $env:PSYCHOLOGIST_SKIP_DOTENV='1'
  $env:UX_BROWSER_TEST=if($Browser){'1'}else{'0'}
  Push-Location $repo
  try {
    # Verify the exact private server again in the SAME connection used for
    # administrative DDL, with an explicit empty root password.
    $admin=@'
const mysql=require("mysql2/promise"), path=require("node:path");
(async()=>{
  const c=await mysql.createConnection({host:"127.0.0.1",port:Number(process.env.DB_PORT),user:"root",password:""});
  try {
    const [r]=await c.query("SELECT @@datadir AS data_dir,@@port AS port");
    if(path.resolve(r[0].data_dir).toLowerCase()!==path.resolve(process.env.BUSINESS_TEST_DATADIR).toLowerCase() || Number(r[0].port)!==Number(process.env.DB_PORT)) throw new Error("Wrong private server; no administrative SQL");
    await c.query("CREATE DATABASE Psychologist_step2_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await c.query("CREATE DATABASE Psychologist_step3_migration_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await c.query("CREATE DATABASE Psychologist_step4_migration_test CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await c.query("CREATE DATABASE Psychologist_demo CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    await c.query("CREATE USER 'step2_tester'@'localhost' IDENTIFIED BY ?",[process.env.DB_PASSWORD]);
    await c.query("GRANT ALL PRIVILEGES ON Psychologist_step2_test.* TO 'step2_tester'@'localhost'");
    await c.query("GRANT ALL PRIVILEGES ON Psychologist_step3_migration_test.* TO 'step2_tester'@'localhost'");
    await c.query("GRANT ALL PRIVILEGES ON Psychologist_step4_migration_test.* TO 'step2_tester'@'localhost'");
    await c.query("GRANT ALL PRIVILEGES ON Psychologist_demo.* TO 'step2_tester'@'localhost'");
  } finally {await c.end();}
})().catch(err=>{console.error(err.code || err.message);process.exitCode=1;});
'@
    $admin | node
    if ($LASTEXITCODE -ne 0) { throw 'Could not initialize test database/user.' }
    # Raw UTF-8 bytes from schema.sql, explicitly verified schema target,
    # no dotenv and no seed. Tests create only synthetic fixture data.
    $setup=@'
const fs=require("node:fs"), path=require("node:path"), mysql=require("mysql2/promise");
(async()=>{
  const c=await mysql.createConnection({host:process.env.DB_HOST,port:Number(process.env.DB_PORT),database:process.env.DB_NAME,user:process.env.DB_USER,password:process.env.DB_PASSWORD,charset:"utf8mb4",multipleStatements:true});
  try {
    const [rows]=await c.query("SELECT @@datadir AS data_dir,@@port AS port,DATABASE() AS db");
    if(path.resolve(rows[0].data_dir).toLowerCase()!==path.resolve(process.env.BUSINESS_TEST_DATADIR).toLowerCase() || Number(rows[0].port)!==Number(process.env.DB_PORT) || rows[0].db.toLowerCase()!=="psychologist_step2_test") throw new Error("Wrong target; schema not applied");
    const schema=fs.readFileSync("database/schema.sql","utf8");
    await c.query(schema);
    const migration=require("./database/migrations/002_reminder_dispatch"),assert=require("node:assert/strict");
    const q=async(sql,args=[]) => (await c.query(sql,args))[0];
    try { await migration.assertReady(q); } catch (e) { console.error((await q("SHOW CREATE TABLE Reminder"))[0]["Create Table"]); throw e; }
    console.log("Fresh 002 schema verified.");
    const names=require("./database/migrations/003_person_names");
    await names.assertReady(q);
    await c.query("ALTER TABLE Client ALTER CHECK chk_client_name_first NOT ENFORCED");
    await assert.rejects(names.assertReady(q),/CHECK|schema/i);
    await c.query("ALTER TABLE Client ALTER CHECK chk_client_name_first ENFORCED");
    await names.assertReady(q);
    // Keep an authentic pre-003 people shape for the old-002 migration fixture.
    const oldNames=schema
      .replace(/  last_name VARCHAR\(150\) NOT NULL,\r?\n  first_name VARCHAR\(150\) NOT NULL,\r?\n  patronymic VARCHAR\(150\),\r?\n  full_name VARCHAR\(150\) GENERATED ALWAYS AS[^\n]*\n/g,"  full_name VARCHAR(150) NOT NULL,\n")
      .replace(/^  CONSTRAINT chk_(?:client|specialist)_name_[^\n]*\n/gm,"");
    assert.equal((oldNames.match(/full_name VARCHAR\(150\) NOT NULL/g)||[]).length,2);
    assert(!oldNames.includes("chk_client_name_last"));
    await c.query("USE Psychologist_step3_migration_test");
    const start=oldNames.indexOf("  dispatch_state VARCHAR(12)"),end=oldNames.indexOf("  CONSTRAINT chk_reminder_type",start);
    assert(start>=0&&end>start,"Expected fresh Reminder block");
    await c.query(oldNames.slice(0,start)+oldNames.slice(end));
    assert.equal(await migration.inspect(q),"old");
    await assert.rejects(migration.assertReady(q),/002/);
    await c.query("INSERT INTO Client(full_name,phone,contact_method,status) VALUES('Synthetic migration client','0679000000','Телефон','Активний')");
    await c.query("INSERT INTO Specialist(full_name,specialization,education,experience_years,phone,status) VALUES('Synthetic migration specialist','Test','Test',1,'0678000000','Працює')");
    await c.query("INSERT INTO Consultation(client_id,specialist_id,consultation_date,status,agreed_price,agreed_duration_min) VALUES(1,1,DATE_ADD(NOW(),INTERVAL 3 DAY),'Запланована',0,60)");
    await c.query("INSERT INTO Reminder(consultation_id,reminder_type,channel,sent_time,delivery_status,message_text) VALUES(1,'За добу','SMS',DATE_ADD(NOW(),INTERVAL 2 DAY),'Очікує','Synthetic'),(1,'За годину','SMS',NOW(),'Надіслано','Synthetic'),(1,'За годину','Email',NOW(),'Помилка','Synthetic')");
    const original="SELECT reminder_id,consultation_id,reminder_type,channel,DATE_FORMAT(sent_time,'%Y-%m-%d %H:%i:%s') AS sent_time,delivery_status,message_text FROM Reminder ORDER BY reminder_id";
    const before=await q(original);
    const args=["--database","Psychologist_step3_migration_test"];
    await migration.main([...args,"--check"]);
    assert.equal(await migration.inspect(q),"old");
    await assert.rejects(migration.main([...args,"--apply"]),/backup-confirmed/);
    await migration.main([...args,"--apply","--backup-confirmed","--writers-stopped"]);
    await migration.assertReady(q);
    assert.deepEqual(await q(original),before);
    assert.equal(Number((await q("SELECT COUNT(*) AS n FROM Reminder WHERE scheduled_at IS NULL AND attempt_count=0 AND simulated_at IS NULL"))[0].n),3);
    await migration.main([...args,"--check"]);
    await migration.main([...args,"--apply","--backup-confirmed","--writers-stopped"]);
    assert.deepEqual(await q(original),before);
    await c.query("ALTER TABLE Reminder ALTER CHECK chk_reminder_claim NOT ENFORCED");
    await assert.rejects(migration.assertReady(q),/CHECK|schema|metadata/i);
    await c.query("ALTER TABLE Reminder ALTER CHECK chk_reminder_claim ENFORCED");
    await migration.assertReady(q);
    // A real dump/restore can make SHOW CREATE spell out the same charset
    // before COLLATE; require the exact verified expression and collation.
    const dispatchExpr="CASE WHEN scheduled_at IS NOT NULL AND dispatch_state IN ('ready','claimed') AND delivery_status IN ('Очікує','Помилка') THEN reminder_type ELSE NULL END";
    const modifyDispatch=async(charset,collation,expr=dispatchExpr)=>c.query("ALTER TABLE Reminder MODIFY COLUMN active_dispatch VARCHAR(30) CHARACTER SET "+charset+" COLLATE "+collation+" GENERATED ALWAYS AS ("+expr+") STORED");
    await modifyDispatch("utf8mb4","utf8mb4_unicode_ci");
    await migration.assertReady(q);
    // On versions which omit the inert charset after ALTER, explicitly
    // exercise the exact SHOW CREATE representation emitted after restore.
    const restoreDdlQuery=async(sql,args=[])=>{
      const rows=await q(sql,args);
      if(sql==="SHOW CREATE TABLE Reminder"){
        const ddl=rows[0]["Create Table"];
        const changed=ddl.replace(/(\x60active_dispatch\x60 varchar\(30\))(?! CHARACTER SET)( COLLATE utf8mb4_unicode_ci)/,"$1 CHARACTER SET utf8mb4$2");
        assert(changed.includes("\x60active_dispatch\x60 varchar(30) CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci"));
        return [{"Create Table":changed}];
      }
      return rows;
    };
    await migration.assertReady(restoreDdlQuery);
    await modifyDispatch("utf8mb4","utf8mb4_general_ci");
    await assert.rejects(migration.assertReady(q),/collation|generation/i);
    await modifyDispatch("latin1","latin1_swedish_ci");
    await assert.rejects(migration.assertReady(q),/collation|generation/i);
    await modifyDispatch("utf8mb4","utf8mb4_unicode_ci","CASE WHEN scheduled_at IS NOT NULL THEN reminder_type ELSE NULL END");
    await assert.rejects(migration.assertReady(q),/generation/i);
    await modifyDispatch("utf8mb4","utf8mb4_unicode_ci");
    await migration.assertReady(q);
    console.log("Migration 002 old→new, read-only check, repeated apply, historical rows, restore-equivalent DDL and tamper guard verified.");
    // The verified private 002 database now supplies the original 003 shape,
    // a historical consultation and all three untouched reminder statuses.
    const mappingFile=path.join(path.dirname(process.env.BUSINESS_TEST_DATADIR),"private-synthetic-name-map.json");
    const nameMap=(database)=>({database,Client:[{id:1,original_full_name:"Synthetic migration client",last_name:"Synthetic",first_name:"migration client",patronymic:null}],
      Specialist:[{id:1,original_full_name:"Synthetic migration specialist",last_name:"specialist",first_name:"Synthetic migration",patronymic:null}]});
    const saveMap=value=>fs.writeFileSync(mappingFile,JSON.stringify(value),"utf8");
    const nameArgs=["--database","Psychologist_step3_migration_test","--mapping",mappingFile];
    const apply=["--apply","--backup-confirmed","--writers-stopped"];
    const mapping=nameMap("Psychologist_step3_migration_test");
    // Two future consultations contain ready reminders composed with the old
    // specialist name, plus one sent or unknown outcome that must not replay.
    for(const [offset,status,state] of [[5,"Надіслано","ready"],[6,"Помилка","unknown"]]){
      const cid=(await q("INSERT INTO Consultation(client_id,specialist_id,consultation_date,status,agreed_price,agreed_duration_min) VALUES(1,1,DATE_ADD(NOW(),INTERVAL ? DAY),'Запланована',0,60)",[offset])).insertId;
      await q("INSERT INTO Reminder(consultation_id,reminder_type,channel,sent_time,scheduled_at,delivery_status,message_text) SELECT consultation_id,'За добу','SMS',DATE_SUB(consultation_date,INTERVAL 1 DAY),DATE_SUB(consultation_date,INTERVAL 1 DAY),'Очікує',CONCAT('Нагадуємо про консультацію ',DATE_FORMAT(consultation_date,'%d.%m.%Y о %H:%i'),' (психолог Synthetic migration specialist)') FROM Consultation WHERE consultation_id=?",[cid]);
      await q("INSERT INTO Reminder(consultation_id,reminder_type,channel,sent_time,scheduled_at,delivery_status,dispatch_state,message_text) SELECT consultation_id,'За годину','SMS',DATE_SUB(consultation_date,INTERVAL 1 HOUR),DATE_SUB(consultation_date,INTERVAL 1 HOUR),?,?,'Historical original message' FROM Consultation WHERE consultation_id=?",[status,state,cid]);
    }
    const history=await q("SELECT * FROM Consultation ORDER BY consultation_id"),reminderBefore=await q("SELECT * FROM Reminder ORDER BY reminder_id");
    const clientBefore=await q("SELECT client_id,birth_date,gender,phone,email,contact_source,contact_method,registration_date,status FROM Client ORDER BY client_id");
    saveMap(mapping);
    assert.equal((await names.inspect(q)).Client.shape,"old");
    await assert.rejects(names.assertReady(q),/003/);
    await names.main([...nameArgs,"--check"]);
    assert.equal((await names.inspect(q)).Specialist.shape,"old");
    await assert.rejects(names.main([...nameArgs,"--apply"]),/backup-confirmed/);
    saveMap({...mapping,Client:[]});
    await assert.rejects(names.main([...nameArgs,...apply]),/cover/);
    saveMap({...mapping,Specialist:[{...mapping.Specialist[0],original_full_name:"wrong original"}]});
    await assert.rejects(names.main([...nameArgs,...apply]),/Stale original/);
    saveMap({...mapping,database:"wrong_database"});
    await assert.rejects(names.main([...nameArgs,...apply]),/target/);
    assert.equal((await names.inspect(q)).Client.shape,"old");
    assert.equal((await names.inspect(q)).Specialist.shape,"old");
    saveMap(mapping);
    await names.main([...nameArgs,...apply]);
    await names.assertReady(q);
    assert.deepEqual(await q("SELECT * FROM Consultation ORDER BY consultation_id"),history);
    assert.deepEqual(await q("SELECT * FROM Reminder ORDER BY reminder_id"),reminderBefore);
    assert.deepEqual(await q("SELECT client_id,birth_date,gender,phone,email,contact_source,contact_method,registration_date,status FROM Client ORDER BY client_id"),clientBefore);
    assert.equal((await q("SELECT full_name FROM Specialist WHERE specialist_id=1"))[0].full_name,"specialist Synthetic migration");
    await names.main([...nameArgs,"--check"]);
    await names.main([...nameArgs,...apply]);
    await names.main(["--database","Psychologist_step3_migration_test",...apply]);
    await migration.assertReady(q);
    const reconcile=require("./scripts/reconcile-person-name-reminders");
    await assert.rejects(reconcile.main([...nameArgs,"--apply"]),/backup-confirmed/);
    await reconcile.main([...nameArgs,"--check"]);
    assert.deepEqual(await q("SELECT * FROM Reminder ORDER BY reminder_id"),reminderBefore);
    await reconcile.main([...nameArgs,...apply]);
    const reminderAfter=await q("SELECT * FROM Reminder ORDER BY reminder_id");
    for(const old of reminderBefore.filter(r=>r.delivery_status==="Надіслано"||r.dispatch_state==="unknown"||r.scheduled_at===null)){
      assert.deepEqual(reminderAfter.find(r=>r.reminder_id===old.reminder_id),old);
    }
    const formerlyReady=reminderBefore.filter(r=>r.delivery_status==="Очікує"&&r.scheduled_at!==null);
    assert.equal(formerlyReady.length,2);
    for(const old of formerlyReady){
      const historic=reminderAfter.find(r=>r.reminder_id===old.reminder_id);
      assert.equal(historic.dispatch_state,"cancelled");assert.equal(historic.message_text,old.message_text);
      const current=reminderAfter.filter(r=>r.consultation_id===old.consultation_id&&r.reminder_type===old.reminder_type&&r.dispatch_state==="ready"&&r.delivery_status==="Очікує");
      assert.equal(current.length,1);assert(current[0].message_text.includes("(психолог specialist Synthetic migration)"));
      assert.equal(current[0].attempt_count,0);assert.equal(current[0].simulated_at,null);
    }
    await reconcile.main([...nameArgs,...apply]);
    assert.deepEqual(await q("SELECT * FROM Reminder ORDER BY reminder_id"),reminderAfter);
    assert.deepEqual(await q("SELECT * FROM Consultation ORDER BY consultation_id"),history);
    console.log("Explicit name reminder reconciliation: check read-only, future ready replacement, sent/unknown/legacy untouched, repeat no-op.");
    // Simulate interruption between table ALTERs on another private fixture.
    await c.query("USE Psychologist_step4_migration_test");
    await c.query(oldNames);
    await c.query("INSERT INTO Client(full_name,phone,contact_method,status) VALUES('Synthetic migration client','0679000000','Телефон','Активний')");
    await c.query("INSERT INTO Specialist(full_name,specialization,education,experience_years,phone,status) VALUES('Synthetic migration specialist','Test','Test',1,'0678000000','Працює')");
    let shape=await names.inspect(q);
    await c.query(names.prepareSql("Client",shape.Client.collation));
    await c.query(names.prepareSql("Specialist",shape.Specialist.collation));
    await c.query("UPDATE Specialist SET last_name='specialist',first_name='Synthetic migration',patronymic=NULL WHERE specialist_id=1");
    await c.query(names.finishSql("Specialist",shape.Specialist.collation));
    shape=await names.inspect(q);
    assert.equal(shape.Client.shape,"prepared");assert.equal(shape.Specialist.shape,"final");
    saveMap(nameMap("Psychologist_step4_migration_test"));
    const resumeArgs=["--database","Psychologist_step4_migration_test","--mapping",mappingFile];
    await names.main([...resumeArgs,"--check"]);
    await names.main([...resumeArgs,...apply]);
    await names.assertReady(q);
    console.log("Migration 003 verified old/fresh, no-op repeat, wrong/stale/missing mapping refusal, historical data preservation and prepared/final resume.");
    await c.query("USE Psychologist_demo");
    await c.query(schema);
  } finally {await c.end();}
})().catch(err=>{console.error(err.code || err.message);process.exitCode=1;});
'@
    $setup | node
    if ($LASTEXITCODE -ne 0) { throw 'Could not install schema in test database.' }
    node --test tests/defenseFixture.integration.test.js
    if ($LASTEXITCODE -ne 0) { throw 'Demo fixture integration test failure.' }
    node --test tests/business.integration.test.js
    if ($LASTEXITCODE -ne 0) { throw 'Integration test failure.' }
  } finally { Pop-Location }

} catch {
  Write-Output ("TEST FAILED: " + $_.Exception.Message)
  $exitCode=1
} finally {
  # Reconfirm both process identity and server identity immediately before
  # shutdown. Never send SHUTDOWN to an unknown/reused TCP port.
  try {
    $own=@(Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" | Where-Object {$_.CommandLine -like "*$testRoot*"})
    $serverLine=if(Test-Path -LiteralPath $log){Get-Content -LiteralPath $log | Select-String -Pattern 'starting as process (\d+)' | Select-Object -Last 1}
    $ownServer=if($serverLine){@($own | Where-Object {$_.ProcessId -eq [int]$serverLine.Matches[0].Groups[1].Value -and $_.CommandLine -like "*--port=$port*"})}else{@()}
    if ($verified -and $ownServer.Count -eq 1) {
      $env:DB_PORT="$port"
      $env:BUSINESS_TEST_DATADIR=$data
      Push-Location $repo
      try {
        $shutdown=@'
const mysql=require("mysql2/promise"), path=require("node:path");
(async()=>{
  const c=await mysql.createConnection({host:"127.0.0.1",port:Number(process.env.DB_PORT),user:"root",password:"",connectTimeout:2000});
  try {
    const [r]=await c.query("SELECT @@datadir AS data_dir,@@port AS port");
    if(path.resolve(r[0].data_dir).toLowerCase()!==path.resolve(process.env.BUSINESS_TEST_DATADIR).toLowerCase() || Number(r[0].port)!==Number(process.env.DB_PORT)) throw new Error("Wrong server; shutdown refused");
    await c.query("SHUTDOWN");
  } finally {await c.end().catch(()=>{});}
})().catch(err=>{console.error(err.code || err.message);process.exitCode=1;});
'@
        $shutdown | node
        if ($LASTEXITCODE -ne 0) { Write-Output 'Graceful shutdown not confirmed; use only the verified private process fallback.' }
      } finally { Pop-Location }
    }
    for ($i=0;$i -lt 20;$i++) {
      $own=@(Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" | Where-Object {$_.CommandLine -like "*$testRoot*"})
      if ($own.Count -eq 0) { break }
      Start-Sleep -Milliseconds 250
    }
    # This identity check is unconditional (even when no log exists).
    $own=@(Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" | Where-Object {$_.CommandLine -like "*$testRoot*"})
    foreach($candidate in $own) {
      if ($candidate.CommandLine -notlike "*--port=$port*") { throw 'Process identity mismatch; refuse stop' }
      $ownPid=[int]$candidate.ProcessId
      $current=Get-CimInstance Win32_Process -Filter "ProcessId=$ownPid"
      if (!$current) { continue }
      if ($current.Name -ne 'mysqld.exe' -or $current.CommandLine -notlike "*$testRoot*" -or $current.CommandLine -notlike "*--port=$port*") { continue }
      Stop-Process -Id $ownPid -Force
      Wait-Process -Id $ownPid -Timeout 15 -ErrorAction SilentlyContinue
    }
    $still=@(Get-CimInstance Win32_Process -Filter "Name='mysqld.exe'" | Where-Object {$_.CommandLine -like "*$testRoot*"})
    if ($still.Count -ne 0) { throw 'Private test process is still running' }
    if (Test-Path -LiteralPath $testRoot) {
      $actual=(Resolve-Path -LiteralPath $testRoot).Path
      if ([IO.Path]::GetFullPath($actual) -ne [IO.Path]::GetFullPath($testRoot) -or !$actual.StartsWith($root + '\psychologist-step2-', [StringComparison]::OrdinalIgnoreCase)) { throw 'Unexpected temporary database directory' }
      Remove-Item -LiteralPath $actual -Recurse -Force
      Write-Output 'Private test instance stopped and temporary data removed.'
    }
  } catch {
    Write-Output ("TEST CLEANUP FAILED (only own temporary directory): " + $_.Exception.Message)
    $exitCode=1
  } finally {
    foreach($name in $envNames) { [Environment]::SetEnvironmentVariable($name,$previousEnv[$name],'Process') }
  }
}
exit $exitCode
