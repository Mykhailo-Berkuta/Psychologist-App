# Windows-only integration runner. Start-finish a private MySQL 8 instance,
# never use the installed service, a working .env, or existing database files.
param([string]$MySqlBin = "C:\Program Files\MySQL\MySQL Server 8.0\bin")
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
$envNames = @('DB_HOST','DB_PORT','DB_NAME','DB_USER','DB_PASSWORD','BUSINESS_TEST_ISOLATED','BUSINESS_TEST_DATADIR','PSYCHOLOGIST_SKIP_DOTENV')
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
    ('--log-error="' + $log + '"'),"--port=$port",'--bind-address=127.0.0.1','--mysqlx=OFF','--skip-log-bin','--secure-file-priv=NULL') -WindowStyle Hidden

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
    await c.query("CREATE USER 'step2_tester'@'localhost' IDENTIFIED BY ?",[process.env.DB_PASSWORD]);
    await c.query("GRANT ALL PRIVILEGES ON Psychologist_step2_test.* TO 'step2_tester'@'localhost'");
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
    await c.query(fs.readFileSync("database/schema.sql","utf8"));
  } finally {await c.end();}
})().catch(err=>{console.error(err.code || err.message);process.exitCode=1;});
'@
    $setup | node
    if ($LASTEXITCODE -ne 0) { throw 'Could not install schema in test database.' }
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
