"use strict";

// Optional real-browser test. Only use from the verified isolated MySQL/HTTP
// fixture; a new loopback-only Edge profile avoids touching the user's browser.
const assert=require("node:assert/strict");
const fs=require("node:fs/promises");
const fsSync=require("node:fs");
const path=require("node:path");
const os=require("node:os");
const {spawn,execFileSync}=require("node:child_process");

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(fn,timeout=10000){
  const limit=Date.now()+timeout;let last;
  while(Date.now()<limit){
    try{const x=await fn();if(x)return x;}catch(error){last=error;}
    await sleep(100);
  }
  throw Error("Browser timeout"+(last?": "+last.message:""));
}
function connect(endpoint,port){
  const url=new URL(endpoint);
  assert(["127.0.0.1","localhost"].includes(url.hostname)&&Number(url.port)===port&&url.protocol==="ws:");
  return new Promise((resolve,reject)=>{
    const ws=new WebSocket(endpoint);
    const pending=new Map(),listeners=new Map();let sequence=0;
    ws.addEventListener("message",event=>{
      const msg=JSON.parse(String(event.data)),item=pending.get(msg.id);
      if(!item){if(msg.method&&listeners.has(msg.method))listeners.get(msg.method)(msg.params);return;}
      pending.delete(msg.id);clearTimeout(item.timer);
      if(msg.error)item.reject(Error(msg.error.message||"CDP error"));else item.resolve(msg.result||{});
    });
    ws.addEventListener("error",()=>reject(Error("CDP socket failed")),{once:true});
    ws.addEventListener("open",()=>{
      resolve({
        send(method,params={}){
          return new Promise((resolve,reject)=>{
            const id=++sequence,timer=setTimeout(()=>{pending.delete(id);reject(Error("CDP timeout: "+method));},10000);
            pending.set(id,{resolve,reject,timer});ws.send(JSON.stringify({id,method,params}));
          });
        },on(method,handler){listeners.set(method,handler);},close(){ws.close();}
      });
    },{once:true});
  });
}
async function runBrowser({base,loginName,password,day,calendarPath,clientId,specialistId,serviceId,otherClientId,conflictDate,detailId,receipt,privateNote,cancelFixture,securityFixtures,journalFixtures,flowDate,flowDb,today}){
  assert.equal(process.env.BUSINESS_TEST_ISOLATED,"1");
  const target=new URL(base);
  assert.equal(target.hostname,"127.0.0.1");assert(Number(target.port)>1024&&Number(target.port)!==3000);
  const edge=process.env.UX_EDGE_PATH||"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
  assert(fsSync.existsSync(edge),"Edge unavailable; set UX_EDGE_PATH to a local executable");
  const profile=await fs.mkdtemp(path.join(os.tmpdir(),"psychologist-ux-edge-"));
  const child=spawn(edge,["--headless=new","--disable-gpu","--disable-background-networking","--disable-sync","--no-first-run",
    "--no-default-browser-check","--remote-debugging-address=127.0.0.1","--remote-debugging-port=0","--user-data-dir="+profile,"about:blank"],
    {windowsHide:true,stdio:"ignore"});
  let cdp,browserCdp,exited=false;child.once("exit",()=>{exited=true;});
  let launchError;child.once("error",error=>{launchError=error.code||"SPAWN";});
  try{
    const active=await waitFor(async()=>{
      try{return (await fs.readFile(path.join(profile,"DevToolsActivePort"),"utf8")).trim().split(/\r?\n/);}catch(error){if(launchError)throw Error("Edge launch failed");return null;}
    },15000);
    const port=Number(active[0]);assert(Number.isInteger(port)&&port>1024&&port!==3000);
    browserCdp=await connect("ws://127.0.0.1:"+port+active[1],port);
    const pages=await (await fetch("http://127.0.0.1:"+port+"/json/list")).json();
    const page=pages.find(x=>x.type==="page"&&x.url==="about:blank");assert(page,"Verified new headless page missing");
    cdp=await connect(page.webSocketDebuggerUrl,port);
    await cdp.send("Page.enable");await cdp.send("Runtime.enable");await cdp.send("Network.enable");
    const loginRequests=[],documentResponses=new Map();
    cdp.on("Network.responseReceived",event=>{if(event.type==="Document"&&new URL(event.response.url).origin===target.origin)documentResponses.set(event.response.url,event.response.status);});
    cdp.on("Network.requestWillBeSent",event=>{const r=event.request;if(r?.method==="POST"&&new URL(r.url).pathname==="/login"){const safe={};for(const [k,v] of Object.entries(r.headers||{}))if(["origin","sec-fetch-site"].includes(k.toLowerCase()))safe[k]=v;loginRequests.push(safe);}});
    // Record only CSP directive labels, no URLs, body text or credentials.
    await cdp.send("Page.addScriptToEvaluateOnNewDocument",{source:`document.addEventListener("securitypolicyviolation",event=>{try{
      const k="qa-csp-directives",items=JSON.parse(sessionStorage.getItem(k)||"[]");
      if(items.length<30){items.push(event.effectiveDirective);sessionStorage.setItem(k,JSON.stringify(items));}
    }catch(_){}})`});
    const evaluate=async(expression)=>{
      const result=await cdp.send("Runtime.evaluate",{expression,returnByValue:true,awaitPromise:true});
      if(result.exceptionDetails)throw Error("Browser JS error: "+(result.exceptionDetails.text||"evaluation failed"));
      return result.result?.value;
    };
    async function navigate(route,expectedStatus=200){
      assert(route.startsWith("/")&&!route.startsWith("//"));
      const url=base+route;
      documentResponses.delete(url);
      await cdp.send("Page.navigate",{url});
      await waitFor(async()=>await evaluate("location.href==="+JSON.stringify(url)+"&&document.readyState==='complete'"));
      await waitFor(()=>documentResponses.has(url));
      assert.equal(documentResponses.get(url),expectedStatus,"Unexpected HTTP document status "+route);
    }
    // Optional internal visual review; only the verified private profile,
    // automatically removed in finally, can contain these synthetic screenshots.
    async function captureForReview(name){
      if(process.env.UX_POLISH_CAPTURE!=="1")return;
      assert(/^[a-z0-9-]+$/.test(name));
      const file=path.join(profile,name+".png"),shot=await cdp.send("Page.captureScreenshot",{format:"png"});
      await fs.writeFile(file,Buffer.from(shot.data,"base64"));
      console.log("Synthetic UI review image: "+file);
    }
    const ck=JSON.stringify(privateNote);
    const verifyWidth=async(width,height,route,expectedStatus=200)=>{
      await cdp.send("Emulation.setDeviceMetricsOverride",{width,height,deviceScaleFactor:1,mobile:width<600,screenWidth:width,screenHeight:height});
      await navigate(route,expectedStatus);
      const measured=await evaluate("({width:document.documentElement.clientWidth,inner:window.innerWidth,scroll:document.documentElement.scrollWidth,offenders:Array.from(document.querySelectorAll('body *')).filter(el=>el.getBoundingClientRect().right>document.documentElement.clientWidth+2&&(!el.closest('.table-responsive')||el.classList.contains('table-responsive'))).slice(0,15).map(el=>({tag:el.tagName,cls:String(el.className).split(' ').slice(0,3).join(' '),right:Math.round(el.getBoundingClientRect().right),w:Math.round(el.getBoundingClientRect().width)}))})");
      assert(measured.width<=width&&measured.width>=width-20,"Viewport mismatch "+width+" "+JSON.stringify(measured));
      assert(measured.scroll<=measured.width+2,"Horizontal page overflow "+width+" "+route+" "+JSON.stringify(measured));
    };
    await cdp.send("Emulation.setDeviceMetricsOverride",{width:1440,height:900,deviceScaleFactor:1,mobile:false});
    await navigate("/login?next=%2Fclients");
    const loginToken=await evaluate("document.querySelector('meta[name=csrf-token]').content");
    assert(await evaluate("document.querySelector('form[action=\\\"/login\\\"] input[name=_csrf]').value===document.querySelector('meta[name=csrf-token]').content"),"Native login CSRF missing");
    await evaluate(`(()=>{document.querySelector("#login").value=${JSON.stringify(loginName)};document.querySelector("#password").value=${JSON.stringify(password)};document.querySelector(\'form[action="/login"]\').requestSubmit();return true;})()`);
    try{await waitFor(async()=>await evaluate("location.pathname==='/clients'&&document.readyState==='complete'"));}catch(error){
      const state=await evaluate("({path:location.pathname,title:document.title,alert:document.querySelector('[role=alert]')?.textContent?.trim(),violations:sessionStorage.getItem('qa-csp-directives')})");
      throw Error("Native synthetic login failed: "+JSON.stringify({state,loginRequests}));
    }
    assert.notEqual(await evaluate("document.querySelector('meta[name=csrf-token]').content"),loginToken,"Browser login must rotate token");
    assert(await evaluate(`(()=>{const table=document.querySelector('table[data-psf]'),link=table.querySelector('a[href="/clients/${clientId}"]');
      const q=document.querySelector('.psf-search input'),old=link.outerHTML,action=table.querySelector('.actions-cell button');
      q.value='test client';q.dispatchEvent(new Event('input',{bubbles:true}));const same=link===table.querySelector('a[href="/clients/${clientId}"]')&&link.outerHTML===old;
      q.value='client test';q.dispatchEvent(new Event('input',{bubbles:true}));const reverse=!link.closest('tr').hidden;
      q.value='definitely-no-client';q.dispatchEvent(new Event('input',{bubbles:true}));const hidden=Array.from(table.tBodies[0].rows).every(r=>r.hidden);
      q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));return same&&reverse&&hidden&&action===table.querySelector('.actions-cell button')&&link.isConnected&&Array.from(table.tBodies[0].rows).every(r=>!r.hidden);})()`),"PSF must preserve client link/actions and filter rows");
    assert(await evaluate(`(()=>{const filter=document.querySelector('[aria-haspopup=dialog]');filter.click();
      const dlg=document.querySelector('dialog[open]'),inputs=dlg.querySelectorAll('input[type=number]');
      inputs[0].value='100';inputs[1].value='1';dlg.querySelector('form').requestSubmit();
      const ok=dlg.open&&!dlg.querySelector('[role=alert]').hidden&&inputs[0].value==='100'&&inputs[1].value==='1';
      dlg.close();return ok;})()`),"Reversed range must keep values/dialog and show error");
    // Real keyboard activation of a sorting control keeps the original row
    // and interactive contents, exposes aria-sort, and doesn't rebuild cells.
    await sleep(150); // native dialog close/focus restoration settles first
    await evaluate("document.querySelector('th[data-sort=text] .psf-sort-button').focus()");
    assert(await evaluate("document.activeElement.classList.contains('psf-sort-button')"),"Sortable header not keyboard focusable");
    await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key:" ",code:"Space",windowsVirtualKeyCode:32,text:" "});
    await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key:" ",code:"Space",windowsVirtualKeyCode:32});
    const sorted=await evaluate("({active:document.activeElement.className,sort:document.activeElement.closest('th')?.getAttribute('aria-sort')})");
    assert.equal(sorted.sort,"ascending","Keyboard sort failed "+JSON.stringify(sorted));
    await navigate("/consultations?view=all");
    assert(await evaluate(`(()=>{const table=document.querySelector('table[data-psf]'),chip=table.querySelector('.chip'),link=table.querySelector('.table-detail-link'),old=chip?.outerHTML,q=document.querySelector('.psf-search input');const action=table.querySelector('.actions-cell .dropdown button');
      q.value='test';q.dispatchEvent(new Event('input',{bubbles:true}));q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));
      return chip===table.querySelector('.chip')&&chip?.outerHTML===old&&link===table.querySelector('.table-detail-link')&&action===table.querySelector('.actions-cell .dropdown button')&&!document.documentElement.outerHTML.includes(${ck});})()`),"PSF must retain chips/action and hide clinical notes");
    assert(await evaluate(`(()=>{document.querySelector('[aria-haspopup=dialog]').click();const d=document.querySelector('dialog[open]');
      const states=Array.from(d.querySelectorAll('input[type=checkbox]')).filter(i=>['Запланована','Підтверджена','Test specialist A'].includes(i.value));
      if(states.length!==3)return false;states.forEach(i=>i.checked=true);
      const all=Array.from(document.querySelector('table[data-psf]').tBodies[0].rows);
      const expected=all.filter(r=>['Запланована','Підтверджена'].includes(r.cells[3].dataset.v)&&r.getAttribute('data-psf-specialist')==='Test specialist A');
      d.querySelector('form').requestSubmit();const visible=all.filter(r=>!r.hidden);
      return !d.open&&visible.length>0&&visible.length===expected.length&&visible.every((r,i)=>r===expected[i]);})()`),"Actual OR-within/AND-across list filters failed");
    // Clear search plus every saved filter in this table with one action.
    assert(await evaluate(`(()=>{const bar=document.querySelector('.psf-toolbar'),table=document.querySelector('table[data-psf]'),q=bar.querySelector('input');
      q.value='nothing-matches-qa';q.dispatchEvent(new Event('input',{bubbles:true}));
      const reset=bar.querySelector('.psf-reset'),filtered=[...table.tBodies[0].rows].every(r=>r.hidden)&&bar.querySelector('[aria-haspopup=dialog]').textContent.includes('(2)');
      const buttons=bar.querySelectorAll('button');reset.click();
      return filtered&&buttons.length===2&&q.value===''&&reset.disabled&&document.activeElement===q&&[...table.tBodies[0].rows].every(r=>!r.hidden)&&bar.querySelector('[aria-haspopup=dialog]').textContent==='Фільтри';})()`),"One reset must clear both search and filters");
    // A secondary topic that is not the visible preview must remain searchable.
    assert(await evaluate(`(()=>{const table=document.querySelector('.consultations-table--journal'),q=document.querySelector('.psf-search input'),row=[...table.tBodies[0].rows].find(r=>r.querySelector('.journal-topic-more')&&r.cells[1].dataset.v.includes('ДовгеІмя'));
      if(!row||row.querySelector('.journal-topic-more').textContent.trim()!=='+1'||row.querySelector('.journal-topic').textContent.includes('Test topic'))return false;
      q.value='Test topic';q.dispatchEvent(new Event('input',{bubbles:true}));const found=!row.hidden&&row.cells[2].textContent.includes('Test topic');
      q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));return found;})()`),"Full topic metadata hidden from compact preview must remain searchable");
    // Check every previously independent financial range via actual dialog
    // controls and raw DECIMAL metadata, not the merged display text.
    for(const [label,field] of [['Узгоджена ціна (грн)','price'],['До сплати за майбутні (грн)','due'],['До повернення (грн)','refund']]){
      const result=await evaluate(`(()=>{const table=document.querySelector('.consultations-table--journal'),all=[...table.tBodies[0].rows],field=${JSON.stringify(field)},label=${JSON.stringify(label)};
        const raw=r=>field==='price'?r.cells[4].dataset.v:r.getAttribute('data-psf-'+field);
        const cents=v=>{const m=/^(-?)([0-9]+)(?:[.]([0-9]+))?$/.exec(v||'');if(!m)return null;return (m[1]?-1n:1n)*(BigInt(m[2])*100n+BigInt((m[3]||'').padEnd(2,'0').slice(0,2)));};
        const target=all.map(raw).find(v=>cents(v)>0n),expected=all.filter(r=>cents(raw(r))===cents(target));
        document.querySelector('[aria-haspopup=dialog]').click();const d=document.querySelector('dialog[open]'),group=[...d.querySelectorAll('fieldset')].find(f=>f.querySelector('legend').textContent===label),inputs=group?.querySelectorAll('input[type=number]');
        if(!target||!inputs||inputs.length!==2)return {ok:false};
        inputs[0].value=target;inputs[1].value=target;d.querySelector('form').requestSubmit();const actual=all.filter(r=>!r.hidden);
        const ok=!d.open&&expected.length>0&&expected.length<all.length&&actual.length===expected.length&&actual.every((r,i)=>r===expected[i]);
        document.querySelector('.psf-reset').click();return {ok,count:actual.length,expected:expected.length,reset:all.every(r=>!r.hidden)};})()`);
      assert(result.ok&&result.reset,"Merged financial range mapped incorrectly: "+field+" "+JSON.stringify(result));
    }
    // Service and date stayed ordinary columns; their original filters must
    // still select the exact data rather than metadata in the neighboring cell.
    assert(await evaluate(`(()=>{const t=document.querySelector('.consultations-table--journal'),all=[...t.tBodies[0].rows],service='Calendar session',date=all[0].cells[0].dataset.v.slice(0,10);
      for(const kind of ['service','date']){
        document.querySelector('[aria-haspopup=dialog]').click();const d=document.querySelector('dialog[open]');
        if(kind==='service'){const g=[...d.querySelectorAll('fieldset')].find(f=>f.querySelector('legend').textContent==='Послуга'),input=[...g.querySelectorAll('input[type=checkbox]')].find(i=>i.value===service);if(!input)return false;input.checked=true;}
        else{const g=[...d.querySelectorAll('fieldset')].find(f=>f.querySelector('legend').textContent==='Дата консультації'),inputs=g.querySelectorAll('input[type=date]');inputs[0].value=date;inputs[1].value=date;}
        const expected=all.filter(r=>kind==='service'?r.cells[2].dataset.v===service:r.cells[0].dataset.v.slice(0,10)===date);
        d.querySelector('form').requestSubmit();const actual=all.filter(r=>!r.hidden);
        if(d.open||!expected.length||actual.length!==expected.length||!actual.every((r,i)=>r===expected[i]))return false;
        document.querySelector('.psf-reset').click();
      }return true;})()`),"Ordinary service/date filters lost their physical-column meaning");
    // Previously separate specialist, due and refund sorts remain accessible
    // in the added select; exact comparison and arrow/selection state agree.
    const sortResult=await evaluate(`(()=>{const table=document.querySelector('.consultations-table--journal'),select=document.querySelector('.psf-extra-sort'),ids=[...table.tBodies[0].rows].map(r=>r.dataset.consultationId).sort().join(',');
      const cents=v=>{const m=/^(-?)([0-9]+)(?:[.]([0-9]+))?$/.exec(v||'');return m?(m[1]?-1n:1n)*(BigInt(m[2])*100n+BigInt((m[3]||'').padEnd(2,'0').slice(0,2))):null;},collator=new Intl.Collator('uk',{sensitivity:'base',numeric:true});
      const sorted=(key,dir)=>{const rows=[...table.tBodies[0].rows],values=rows.map(r=>r.getAttribute('data-psf-'+key));return new Set(values).size>1&&values.every((a,i)=>{if(!i)return true;const b=values[i-1];if(key==='specialist')return collator.compare(b,a)*dir<=0;const x=cents(b),y=cents(a);return x!==null&&y!==null&&(dir===1?x<=y:x>=y);})&&rows.map(r=>r.dataset.consultationId).sort().join(',')===ids;};
      const checks=[];
      for(const key of ['specialist','due','refund'])for(const dir of [1,-1]){
        select.value=key+':'+dir;select.dispatchEvent(new Event('change',{bubbles:true}));
        checks.push(sorted(key,dir)&&[...table.querySelectorAll('th[aria-sort]')].every(h=>h.getAttribute('aria-sort')==='none')&&select.value===key+':'+dir);
      }
      const q=document.querySelector('.psf-search input');q.value='nothing-matches-qa';q.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('.psf-reset').click();
      const kept=select.value==='refund:-1'&&sorted('refund',-1);
      const header=table.querySelector('.journal-payment-head .psf-sort-button');header.click();
      const rows=[...table.tBodies[0].rows],prices=rows.map(r=>cents(r.cells[4].dataset.v));
      const priceSort=select.value===''&&header.closest('th').getAttribute('aria-sort')==='ascending'&&prices.every((v,i)=>!i||prices[i-1]<=v);
      return {checks,kept,priceSort,optionCount:select.options.length};})()`);
    assert(sortResult.checks.length===6&&sortResult.checks.every(Boolean)&&sortResult.kept&&sortResult.priceSort&&sortResult.optionCount===7,"Extra sorting or price header state failed "+JSON.stringify(sortResult));
    const jsErrors=[];
    cdp.on("Runtime.exceptionThrown",event=>jsErrors.push(event.exceptionDetails?.exception?.className||event.exceptionDetails?.text||"Exception"));
    async function key(key,code,vk){
      await cdp.send("Input.dispatchKeyEvent",{type:"keyDown",key,code,windowsVirtualKeyCode:vk});
      await cdp.send("Input.dispatchKeyEvent",{type:"keyUp",key,code,windowsVirtualKeyCode:vk});
    }
    async function realClick(selector,block="nearest"){
      const q=await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('Missing click target');el.scrollIntoView({block:${JSON.stringify(block)},inline:'nearest',behavior:'instant'});const r=el.getBoundingClientRect();const x=r.x+r.width/2,y=r.y+r.height/2;return {x,y,hit:el.contains(document.elementFromPoint(x,y))};})()`);
      assert(q.hit,"Unreachable target "+selector+" "+JSON.stringify(q));
      await cdp.send("Input.dispatchMouseEvent",{type:"mousePressed",x:q.x,y:q.y,button:"left",clickCount:1});
      await cdp.send("Input.dispatchMouseEvent",{type:"mouseReleased",x:q.x,y:q.y,button:"left",clickCount:1});
    }
    const menuCheck=async(selector,block)=>{
      await realClick(selector,block);
      const actual=await evaluate(`(()=>{const btn=document.querySelector(${JSON.stringify(selector)}),m=document.getElementById(btn.getAttribute('aria-controls')),r=m.getBoundingClientRect();return {portaled:m.parentNode===document.body,expanded:btn.getAttribute('aria-expanded'),focus:m.contains(document.activeElement),fits:r.x>=0&&r.right<=document.documentElement.clientWidth+1&&r.y>=0&&r.bottom<=innerHeight+1,count:m.querySelectorAll('.dropdown-item').length,id:m.id};})()`);
      assert(actual.portaled&&actual.expanded==="true"&&actual.focus&&actual.fits&&actual.count>0,"Menu not inside viewport "+JSON.stringify(actual));
      if(block==="center"&&await evaluate("innerWidth===1280")){
        await captureForReview(await evaluate("location.pathname==='/clients'?'clients-menu':'consultations-menu'"));
      }
      const hit=await evaluate(`(()=>{const m=document.getElementById(${JSON.stringify(actual.id)});return [...m.querySelectorAll('.dropdown-item')].map(el=>{el.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));});})()`);
      assert(hit.every(Boolean),"Portal menu items hidden by another row or clipping "+JSON.stringify(hit));
      await key("Home","Home",36);
      assert(await evaluate("document.activeElement===document.querySelector('.row-menu-portal .dropdown-item')"),"Menu Home failed");
      if(actual.count>1){await key("ArrowDown","ArrowDown",40);assert(await evaluate("document.activeElement===document.querySelectorAll('.row-menu-portal .dropdown-item')[1]"),"Menu ArrowDown failed");}
      await key("End","End",35);
      assert(await evaluate("document.activeElement===Array.from(document.querySelectorAll('.row-menu-portal .dropdown-item')).at(-1)"),"Menu End failed");
      await key("ArrowUp","ArrowUp",38);
      if(actual.count>1)assert(await evaluate("document.activeElement===Array.from(document.querySelectorAll('.row-menu-portal .dropdown-item')).at(-2)"),"Menu ArrowUp failed");
      await key("Escape","Escape",27);
      assert(await evaluate(`document.activeElement===document.querySelector(${JSON.stringify(selector)})&&!document.querySelector('.row-menu-portal')`),"Menu Escape must restore row focus");
      await key("ArrowDown","ArrowDown",40);
      assert(await evaluate("document.querySelector('.row-menu-portal')?.contains(document.activeElement)"),"Menu keyboard trigger failed");
      await key("Tab","Tab",9);
      assert(await evaluate(`!document.querySelector('.row-menu-portal')&&document.querySelector(${JSON.stringify(selector)}).getAttribute('aria-expanded')==='false'`),"Menu Tab must close");
      // The last trigger can legitimately Tab out of the page to browser chrome.
      if(block!=="end")assert(await evaluate("document.activeElement!==document.body"),"Menu Tab lost focus within the page");
      return actual.count;
    };
    for(const route of ["/clients","/consultations?view=all"]){
      for(const [width,height] of [[1440,900],[1280,800],[768,900],[360,800]]){
        await verifyWidth(width,height,route);
        const scrollState=await evaluate(`(()=>{const r=document.querySelector('.table-responsive'),n=r.previousElementSibling;return {overflow:r.scrollWidth>r.clientWidth+2,hidden:n.hidden,sticky:getComputedStyle(r.querySelector('.actions-cell')).position,prev:n.querySelector('button').disabled,next:n.querySelectorAll('button')[1].disabled};})()`);
        assert.equal(scrollState.hidden,!scrollState.overflow,"Scroll controls must appear only for overflowing table");
        if(route.includes("consultations")){
          const journal=await evaluate(`(()=>{const t=document.querySelector('.consultations-table--journal'),w=t.closest('.table-responsive'),bounds=w.getBoundingClientRect(),heads=[...t.tHead.rows[0].cells],rows=[...t.tBodies[0].rows],heights=rows.map(r=>Math.round(r.getBoundingClientRect().height)).sort((a,b)=>a-b);
            const inCell=(r,c)=>r.left>=c.left-1&&r.right<=c.right+1;
            const amountsFit=rows.every(row=>{const cell=row.cells[4],c=cell.getBoundingClientRect(),amounts=[...cell.querySelectorAll('.journal-price,.journal-finance-line strong')];return amounts.every(el=>{const range=document.createRange();range.selectNodeContents(el);return [...range.getClientRects()].every(r=>inCell(r,c));});});
            const actionsFit=rows.every(row=>{const c=row.cells[5].getBoundingClientRect();return [...row.querySelectorAll('.actions>.btn,[data-row-menu]')].every(el=>inCell(el.getBoundingClientRect(),c));});
            const finances=rows.every(r=>{const d=r.getAttribute('data-psf-due'),f=r.getAttribute('data-psf-refund'),due=[...r.querySelectorAll('.journal-finance-line--due strong,.journal-finance-line--debt strong')],refund=r.querySelector('.journal-finance-line--refund strong');return (!(Number(d)>0)||due.some(el=>el.textContent.includes(d)))&&(!(Number(f)>0)||refund?.textContent.includes(f));});
            return {headers:heads.length,allRows:rows.every(r=>r.cells.length===6),client:w.clientWidth,scroll:w.scrollWidth,
              viewport:document.documentElement.clientWidth,sidebar:Math.round(document.querySelector('.app-sidebar').getBoundingClientRect().width),
              overflowX:getComputedStyle(w).overflowX,allHeadersVisible:heads.every(el=>inCell(el.getBoundingClientRect(),bounds)),
              amountsFit,actionsFit,finances,medianRow:heights[Math.floor(heights.length/2)],minRow:heights[0],maxRow:heights.at(-1),rowCount:rows.length};})()`);
          assert(journal.headers===6&&journal.allRows&&journal.amountsFit&&journal.actionsFit&&journal.finances,"Journal lost column/amount/action integrity "+JSON.stringify(journal));
          if(width>=1280){
            assert(!scrollState.overflow&&scrollState.hidden&&journal.scroll<=journal.client+2&&journal.allHeadersVisible&&!["hidden","clip"].includes(journal.overflowX),"Desktop journal must show six columns without horizontal scroll or masking "+JSON.stringify(journal));
            console.log("Consultation journal desktop "+width+" "+JSON.stringify(journal));
            if(width===1280)await captureForReview("consultations-journal-1280");
          }else assert(scrollState.overflow&&!scrollState.hidden,"Narrow journal must retain reachable horizontal controls");
        }
        if(scrollState.overflow){
          assert(scrollState.sticky!=="sticky"&&scrollState.prev&&!scrollState.next,"Hidden overlapping sticky column or invalid boundary");
          await realClick('.table-scroll-actions button:last-child');
          await waitFor(async()=>await evaluate("document.querySelector('.table-responsive').scrollLeft>1"));
          await evaluate("document.querySelector('.table-responsive').scrollLeft=document.querySelector('.table-responsive').scrollWidth;true");
          await waitFor(async()=>await evaluate("document.querySelector('.table-scroll-actions button:last-child').disabled"));
          await realClick('.table-scroll-actions button:first-of-type');
          await waitFor(async()=>await evaluate("!document.querySelector('.table-scroll-actions button:last-child').disabled"));
        }
        if(route==="/clients"){
          const status=await evaluate(`(()=>{const b=[...document.querySelectorAll('td .badge-status')].find(e=>e.textContent.trim()==='Активний');const range=document.createRange();range.selectNodeContents(b);return {lines:range.getClientRects().length,height:b.getBoundingClientRect().height};})()`);
          assert(status.lines<=1&&status.height<40,"Client status broken within word "+JSON.stringify(status));
        }
        await evaluate("(()=>{const t=document.querySelector('table[data-psf]');const a=[...t.querySelectorAll('[data-row-menu]')];a[0].dataset.qaMenu='first';a.at(-1).dataset.qaMenu=a.length>1?'last':'first';return a.length;})()");
        const first=await menuCheck('[data-qa-menu="first"]',"center");
        await menuCheck('[data-qa-menu="last"]',"end");
        // A horizontal scroll or resize must either reposition or close, never leave an orphan.
        await realClick('[data-qa-menu="first"]',"center");
        await evaluate("(()=>{const r=document.querySelector('.table-responsive');r.scrollLeft=r.scrollLeft?0:r.scrollWidth;window.dispatchEvent(new Event('resize'));return true;})()");
        await sleep(120);
        const safe=await evaluate("(()=>{const m=document.querySelector('.row-menu-portal');if(!m)return true;const b=m.getBoundingClientRect();return b.x>=0&&b.right<=document.documentElement.clientWidth+1&&b.y>=0&&b.bottom<=innerHeight+1;})()");
        assert(safe,"Menu left viewport after scroll");
        await evaluate("document.querySelector('h1').click();true");
        assert(await evaluate("!document.querySelector('.row-menu-portal')"),"Outside click must close menu");
        if(route.includes("consultations")){
          const reachable=await evaluate(`(()=>[...document.querySelectorAll('.consultations-table--journal thead th')].map(h=>{h.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const b=h.querySelector('button')||h,r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}))()`);
          assert(reachable.length===6&&reachable.every(Boolean),"One or more compact journal headings unreachable "+JSON.stringify(reachable));
          if(width>=1280)assert(await evaluate("document.querySelector('.table-responsive').scrollLeft===0"),"Desktop journal acquired a hidden horizontal offset");
        }
        // Reach a clamped full-name link through genuine keyboard Tab, not
        // element.click. Its containing overflow boundary must show an inset
        // focus ring and keep the accessible/full title text intact.
        const prior=await evaluate(`(()=>{const table=document.querySelector('table[data-psf]'),target=table.querySelector('.cell-clamp a[href]');
          if(!target)return false;const controls=[...table.querySelectorAll('a[href],button,input,select,textarea,[tabindex]')].filter(e=>e.tabIndex>=0&&!e.disabled&&e.getClientRects().length);
          const i=controls.indexOf(target);if(i<1)return false;window.__qaClampedLink=target;controls[i-1].focus();return document.activeElement===controls[i-1];})()`);
        assert(prior,"Cannot reach clamped link by sequential keyboard navigation");
        await key("Tab","Tab",9);
        const ring=await evaluate(`(()=>{const a=window.__qaClampedLink,w=a.closest('.cell-clamp'),s=getComputedStyle(w),rect=w.getBoundingClientRect(),clip=w.closest('.table-responsive').getBoundingClientRect();
          const visible=Math.min(rect.right,clip.right,document.documentElement.clientWidth)-Math.max(rect.left,clip.left,0);
          return {focused:document.activeElement===a,outline:s.outlineStyle,width:parseFloat(s.outlineWidth),offset:parseFloat(s.outlineOffset),visible,
            full:w.title.includes(a.textContent.trim()),underline:getComputedStyle(a).textDecorationLine.includes('underline')};})()`);
        assert(ring.focused&&ring.outline==="solid"&&ring.width>=2&&ring.offset<=-ring.width&&ring.visible>10&&ring.full&&ring.underline,"Clamped link lost keyboard indication or title "+JSON.stringify(ring));
      }
    }
    // The two compact operational journals must genuinely fit the desktop
    // workspace, with narrow-screen scroll controls (not overflow masking).
    for(const [route,selector,count] of [["/reminders",".reminders-journal",6],["/payments",".payments-journal",5]]){
      for(const [width,height] of [[1440,900],[1280,800],[768,900],[360,800]]){
        await verifyWidth(width,height,route);
        const measured=await evaluate(`(()=>{const t=document.querySelector(${JSON.stringify(selector)}),w=t.closest('.table-responsive'),rect=w.getBoundingClientRect(),heads=[...t.tHead.rows[0].cells],rows=[...t.tBodies[0].rows],heights=rows.map(r=>Math.round(r.getBoundingClientRect().height)).sort((a,b)=>a-b);
          const inside=(a,b)=>a.left>=b.left-1&&a.right<=b.right+1;
          const amountsFit=rows.every(row=>[...row.querySelectorAll('.payment-movement,[data-ui-action=retry-reminder]')].every(el=>{const range=document.createRange();range.selectNodeContents(el);const cell=el.closest('td').getBoundingClientRect();return inside(el.getBoundingClientRect(),cell)&&[...range.getClientRects()].every(r=>inside(r,cell));}));
          return {headers:heads.length,allRows:rows.every(r=>r.cells.length===heads.length),client:w.clientWidth,scroll:w.scrollWidth,barHidden:w.previousElementSibling.hidden,overflowX:getComputedStyle(w).overflowX,allVisible:heads.every(h=>inside(h.getBoundingClientRect(),rect)),amountsFit,medianRow:heights[Math.floor(heights.length/2)],rowCount:rows.length};})()`);
        assert(measured.headers===count&&measured.allRows&&measured.amountsFit,"Operation journal content/column integrity "+route+" "+JSON.stringify(measured));
        if(width>=1280){
          assert(measured.scroll<=measured.client+2&&measured.barHidden&&measured.allVisible&&!["hidden","clip"].includes(measured.overflowX),"Desktop operation journal must fit "+route+" "+JSON.stringify(measured));
          console.log("Operation journal desktop "+route+" "+width+" "+JSON.stringify(measured));
          if(width===1280)await captureForReview(route.slice(1)+"-journal-1280");
        }else assert(measured.scroll>measured.client+2&&!measured.barHidden,"Narrow operation journal must retain scroll controls");
        const reachable=await evaluate(`(()=>[...document.querySelectorAll(${JSON.stringify(selector+" thead th")})].map(h=>{h.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});const b=h.querySelector('button')||h,r=b.getBoundingClientRect();return b.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}))()`);
        assert(reachable.length===count&&reachable.every(Boolean),"Operation journal heading unreachable "+route+" "+JSON.stringify(reachable));
      }
      await verifyWidth(1280,800,route);
      // Verify every original filter against its exact physical or named
      // metadata (including positive amount magnitude, and separate dates).
      const filters=await evaluate(`(()=>{const t=document.querySelector(${JSON.stringify(selector)}),defs=JSON.parse(t.dataset.filters),rows=[...t.tBodies[0].rows],bar=document.querySelector('.psf-toolbar');
        const raw=(r,d)=>d.key?r.getAttribute('data-psf-'+d.key):r.cells[d.col].dataset.v;
        const checks=[];
        for(const def of defs){const val=rows.map(r=>raw(r,def)).find(v=>v&&v!=='—'),expected=rows.filter(r=>def.type==='daterange'?raw(r,def)?.slice(0,10)===val?.slice(0,10):raw(r,def)===val);
          bar.querySelector('[aria-haspopup=dialog]').click();const d=document.querySelector('dialog[open]'),g=[...d.querySelectorAll('fieldset')].find(f=>f.querySelector('legend').textContent===def.label);
          const inputs=[...g.querySelectorAll('input')];if(def.type==='list')inputs.find(x=>x.value===val).checked=true;else for(const input of inputs)input.value=def.type==='daterange'?val.slice(0,10):val;
          d.querySelector('form').requestSubmit();const visible=rows.filter(r=>!r.hidden);
          checks.push(!d.open&&expected.length>0&&expected.length===visible.length&&visible.every((r,i)=>r===expected[i]));bar.querySelector('.psf-reset').click();
        }return checks;})()`);
      assert(filters.length===4&&filters.every(Boolean),"Operation journal original filters changed "+route+" "+JSON.stringify(filters));
      // Merged independent sorts use raw metadata, not composite visible text.
      const sorts=await evaluate(`(()=>{const t=document.querySelector(${JSON.stringify(selector)}),defs=JSON.parse(t.dataset.extraSorts),select=document.querySelector('.psf-extra-sort'),collator=new Intl.Collator('uk',{sensitivity:'base',numeric:true}),checks=[];
        for(const def of defs)for(const dir of [1,-1]){select.value=def.key+':'+dir;select.dispatchEvent(new Event('change',{bubbles:true}));const rows=[...t.tBodies[0].rows],values=rows.map(r=>r.getAttribute('data-psf-'+def.key));
          const compare=(a,b)=>!a||!b?(!a&&!b?0:!a?1:-1):dir*(def.type==='num'?Number(a)-Number(b):def.type==='date'?(a<b?-1:a>b?1:0):collator.compare(a,b));
          checks.push(select.value===def.key+':'+dir&&values.every((v,i)=>!i||compare(values[i-1],v)<=0)&&[...t.querySelectorAll('th[data-sort]')].every(h=>h.getAttribute('aria-sort')==='none'));
        }return checks;})()`);
      assert(sorts.length=== (route==="/payments"?8:6)&&sorts.every(Boolean),"Lost independent operation sorts "+route+" "+JSON.stringify(sorts));
    }
    const jf=journalFixtures;
    await verifyWidth(1280,800,"/reminders");
    const legacySel='tr[data-reminder-row="'+jf.legacyReminder+'"]',uncertainSel='tr[data-reminder-row="'+jf.uncertainReminder+'"]';
    const reminderTruth=await evaluate(`(()=>{const legacy=document.querySelector(${JSON.stringify(legacySel)}),uncertain=document.querySelector(${JSON.stringify(uncertainSel)}),t=legacy.closest('table'),q=document.querySelector('.psf-search input'),link=legacy.querySelector('a.table-detail-link'),full=legacy.querySelector('.message-full');
      q.value='QA_MESSAGE_END';q.dispatchEvent(new Event('input',{bubbles:true}));const searchable=!legacy.hidden&&link===legacy.querySelector('a.table-detail-link')&&[...t.tBodies[0].rows].filter(r=>!r.hidden).length===1;
      document.querySelector('.psf-reset').click();return {searchable,legacy:legacy.cells[2].textContent.includes('План/факт не підтверджено')&&legacy.cells[3].textContent.includes('Старий «Надіслано»')&&!legacy.querySelector('[data-ui-action=retry-reminder]'),uncertain:uncertain.cells[2].textContent.includes('(#2)')&&uncertain.cells[3].textContent.includes('Невідомий результат')&&!uncertain.querySelector('[data-ui-action=retry-reminder]'),escaped:full.textContent===${JSON.stringify(jf.message)}&&!full.children.length};})()`);
    assert(Object.values(reminderTruth).every(Boolean),"Reminder historical truth/full text failure "+JSON.stringify(reminderTruth));
    await realClick(legacySel+" summary","center");
    assert(await evaluate(`document.querySelector(${JSON.stringify(legacySel+" details")}).open&&document.querySelector(${JSON.stringify(legacySel+" .message-full")}).getClientRects().length>0`),"Full message not reachable");
    // Use actual sequential keyboard focus: clicking nested preview text
    // does not consistently focus the native summary across browsers.
    await evaluate(`document.querySelector(${JSON.stringify(legacySel+" td:first-child .operation-context a")}).focus();true`);
    await key("Tab","Tab",9);
    assert(await evaluate(`document.activeElement===document.querySelector(${JSON.stringify(legacySel+" summary")})`),"Native summary must be reachable by keyboard");
    await key(" ","Space",32);
    await waitFor(async()=>await evaluate(`!document.querySelector(${JSON.stringify(legacySel+" details")}).open&&document.activeElement===document.querySelector(${JSON.stringify(legacySel+" summary")})`));

    await verifyWidth(1280,800,"/payments");
    const paymentTruth=await evaluate(`(()=>{const row=id=>document.querySelector('tr[data-payment-row="'+id+'"]'),m=row(${jf.mismatch}),u=row(${jf.unknown}),r=row(${jf.refund}),moved=document.querySelector('tr[data-psf-receipt="UX-LEDGER-ORIGIN"]');
      return {mismatch:m.cells[4].textContent.includes('Потрібна звірка')&&!m.cells[4].querySelector('a')&&!m.querySelector('a[href="/consultations/${jf.journalForeign}"]'),unknown:u.cells[4].textContent.includes('Історичний платіж')&&!u.cells[4].querySelector('a'),
        refund:r.cells[2].dataset.v==='10.25'&&r.querySelector('.payment-movement').textContent.trim()==='−10.25'&&r.cells[2].textContent.includes('Повернення')&&r.cells[4].textContent.includes('Та сама консультація'),
        distinct:r.cells[0].dataset.v==='2018-03-06'&&r.getAttribute('data-psf-consultation').startsWith('2018-03-03'),moved:moved.cells[1].querySelector('a[href="/consultations/${jf.successor}"]')!=null&&moved.cells[4].querySelector('a[href="/consultations/${jf.orig}"]')!=null&&moved.querySelector('.payment-movement').textContent.trim()==='+125.25',
        immutable:!document.querySelector('table [data-ui-action],table a[href^="/edit_payment"]')};})()`);
    assert(Object.values(paymentTruth).every(Boolean),"Payment provenance/sign/immutable UI failure "+JSON.stringify(paymentTruth));
    const paymentSearch=await evaluate(`(()=>{const t=document.querySelector('.payments-journal'),row=t.querySelector('tr[data-psf-receipt="UX-LEDGER-ORIGIN"]'),a=row.cells[4].querySelector('a'),q=document.querySelector('.psf-search input');
      q.value='UX-LEDGER-ORIGIN';q.dispatchEvent(new Event('input',{bubbles:true}));const ok=[...t.tBodies[0].rows].filter(r=>!r.hidden).length===1&&!row.hidden&&row.cells[4].querySelector('a')===a;
      document.querySelector('.psf-reset').click();return ok;})()`);
    assert(paymentSearch,"Receipt search must preserve source link");
    for(const mode of ["payment","refund"]){
      await navigate("/add_payment?mode="+mode);
      assert(await evaluate(`(()=>{const s=document.querySelector('#paymentConsultation'),a=document.querySelector('#paymentAmount');return !s.value&&!s.checkValidity()&&!a.value&&!a.hasAttribute('max')&&s.options.length>1;})()`),"General "+mode+" form selected a record or amount");
      assert(await evaluate(`(()=>{const s=document.querySelector('#paymentConsultation'),a=document.querySelector('#paymentAmount');s.selectedIndex=1;s.dispatchEvent(new Event('change',{bubbles:true}));const first=!a.value&&a.max===s.selectedOptions[0].dataset.max;a.value='1.23';
        s.selectedIndex=s.options.length>2?2:0;s.dispatchEvent(new Event('change',{bubbles:true}));return first&&!a.value&&(s.value?a.max===s.selectedOptions[0].dataset.max:!a.hasAttribute('max'));})()`),"Changing consultation must clear stale payment amount and update cap");
      await navigate("/add_payment?mode="+mode+"&consultation_id="+jf.successor);
      const amount=mode==="payment"?"874.75":"125.25";
      assert(await evaluate(`document.querySelector('#paymentConsultation').value===${JSON.stringify(String(jf.successor))}&&document.querySelector('#paymentAmount').value===${JSON.stringify(amount)}&&document.querySelector('#paymentAmount').max===${JSON.stringify(amount)}`),"Contextual "+mode+" prefill lost");
    }
    // Actual portal selection: a link opens exactly its own client. An actual
    // menu button opens the correct consultation's cancel dialog, without mutation.
    await verifyWidth(1280,800,"/clients");
    await evaluate(`document.querySelector('tr:has(a[href="/clients/${clientId}"]) [data-row-menu]').dataset.qaMenu='selected';true`);
    await realClick('[data-qa-menu="selected"]',"center");
    await realClick('.row-menu-portal a[href="/clients/'+clientId+'"]');
    await waitFor(async()=>await evaluate("location.pathname==='/clients/"+clientId+"'&&document.readyState==='complete'"));
    await verifyWidth(1280,800,"/consultations?view=all");
    // Both the date link and the explicitly named menu item open the same
    // consultation details, while the contextual mutation still targets it.
    const dateLink='tr[data-consultation-id="'+cancelFixture+'"] .journal-date-link';
    assert(await evaluate(`document.querySelector(${JSON.stringify(dateLink)}).getAttribute('aria-label').includes('Деталі консультації №'+${JSON.stringify(String(cancelFixture))})`),"Detail date link accessible name missing");
    await realClick(dateLink,"center");
    await waitFor(async()=>await evaluate("location.pathname==='/consultations/"+cancelFixture+"'&&document.readyState==='complete'"));
    await verifyWidth(1280,800,"/consultations?view=all");
    await evaluate(`document.querySelector('tr[data-consultation-id="${cancelFixture}"] [data-row-menu]').dataset.qaMenu='selected';true`);
    await realClick('[data-qa-menu="selected"]',"center");
    const detailMenu='.row-menu-portal a[href="/consultations/'+cancelFixture+'"]';
    assert(await evaluate(`document.querySelector(${JSON.stringify(detailMenu)}).textContent.includes('Переглянути деталі')`),"Detail menu item not explicit");
    await realClick(detailMenu);
    await waitFor(async()=>await evaluate("location.pathname==='/consultations/"+cancelFixture+"'&&document.readyState==='complete'"));
    await verifyWidth(1280,800,"/consultations?view=all");
    await evaluate(`document.querySelector('tr[data-consultation-id="${cancelFixture}"] [data-row-menu]').dataset.qaMenu='selected';true`);
    await realClick('[data-qa-menu="selected"]',"center");
    await realClick('.row-menu-portal [data-ui-action="cancel-consultation"][data-id="'+cancelFixture+'"]');
    await waitFor(async()=>await evaluate("document.querySelector('#cancelConsultationModal').classList.contains('show')"));
    assert.equal(await evaluate("document.querySelector('#cancelConsultationForm').dataset.consultationId"),String(cancelFixture));
    await sleep(350);await key("Escape","Escape",27);
    await waitFor(async()=>await evaluate("!document.querySelector('#cancelConsultationModal').classList.contains('show')&&document.activeElement===document.querySelector('[data-qa-menu=selected]')"));
    // Every principal screen, all responsive widths, plus 320px reflow.
    const pagesToCheck=["/","/clients","/consultations?view=all","/reminders","/payments","/specialists","/services","/topics","/stats/specialists","/stats/clients","/stats/services","/stats/topics","/reports","/add_client","/add_specialist","/add_service","/add_topic","/add_consultation","/add_payment","/add_payment?mode=refund","/edit_client/"+clientId,"/edit_specialist/"+specialistId,"/edit_service/"+serviceId,"/edit_topic/"+securityFixtures.topic,"/consultations/"+detailId+"/reschedule","/clients/"+clientId,"/consultations/"+detailId,"/edit_consultation/"+detailId,calendarPath,calendarPath.replace("view=day","view=week")];
    for(const [w,h] of [[1440,900],[1280,800],[768,900],[360,800]]){
      for(const route of pagesToCheck){
        await verifyWidth(w,h,route);
        assert(await evaluate("Boolean(document.querySelector('h1'))&&!document.title.startsWith('Помилка')"),"Unexpected error page "+route);
        if(route==="/add_service"||route==="/edit_service/"+serviceId||route==="/add_specialist"||route==="/edit_specialist/"+specialistId){
          const fields=await evaluate(`(()=>{const grid=document.querySelector('.editor-fields'),isService=Boolean(grid.querySelector('#catalog-service_name')),id=isService?'#catalog-price':'#catalog-specialization';
            const f=grid.querySelector(id).closest('.editor-field'),r=f.getBoundingClientRect(),g=grid.getBoundingClientRect();
            const pair=(isService?['#catalog-format','#catalog-duration_min']:['#catalog-experience_years','#catalog-phone']).map(sel=>grid.querySelector(sel).closest('.editor-field').getBoundingClientRect());
            const all=[...grid.querySelectorAll('.editor-field')].map(el=>el.getBoundingClientRect().width);
            return {wide:Math.abs(r.width-g.width)<2,pair:innerWidth>=576?Math.abs(pair[0].top-pair[1].top)<2&&Math.abs(pair[0].width-pair[1].width)<2&&pair[0].width<g.width-8:all.every(n=>Math.abs(n-g.width)<2)};})()`);
          assert(fields.wide&&fields.pair,"Dictionary field grouping/width invalid "+route+" "+w+" "+JSON.stringify(fields));
        }
        if(route==="/stats/clients"){
          const stat=await evaluate(`(()=>{const t=document.querySelector('.analytics-table--clients table');
            return {headers:[...t.tHead.rows[0].cells].map(c=>c.querySelector('.psf-sort-button')?.getAttribute('aria-label')?.replace(/^Сортувати: /,'')??c.textContent.trim()),rows:[...t.tBodies[0].rows].every(r=>r.cells.length===9&&r.cells[0].querySelector('a[href^="/clients/"]')),
              width:t.parentElement.clientWidth,scroll:t.parentElement.scrollWidth};})()`);
          assert.equal(stat.headers.length,9);assert(stat.headers.includes("До сплати за майбутні, грн")&&stat.headers.includes("Звірка (записів)")&&stat.headers.every(label=>!/борг/i.test(label))&&stat.rows,"Client analytics heading/link regression "+JSON.stringify(stat));
          if(w>=1280)assert(stat.scroll<=stat.width+2,"Client analytics overflow after removing debt column "+w+" "+JSON.stringify(stat));
          if(w===1280)await captureForReview("stats-clients-1280");
        }
        if(route==="/"){
          const finance=await evaluate(`(()=>{const section=document.querySelector('.dashboard-finance'),rail=section.querySelector('.dashboard-finance-rail');
            const cells=[...rail.children],r=rail.getBoundingClientRect(),boxes=cells.map(el=>el.getBoundingClientRect());
            const layout=innerWidth<576?Math.abs(boxes[0].width-r.width)<2&&Math.abs(boxes[1].width-r.width)<2&&boxes[1].top>=boxes[0].bottom-1:
              Math.abs(boxes[0].width-boxes[1].width)<2&&Math.abs(boxes[0].top-boxes[1].top)<2;
            return {labels:cells.map(el=>el.querySelector('dt').textContent.trim()),layout,details:section.querySelector('a[href="/stats/clients"]')?.textContent.includes('Деталі за клієнтами'),
              fits:cells.every((el,i)=>[...el.querySelectorAll('dt,dd')].every(node=>{const b=node.getBoundingClientRect();return b.right<=boxes[i].right+1&&node.scrollWidth<=node.clientWidth+1;})),
              old:document.body.innerText.includes('Історичні борги')||section.innerText.includes('Записів для звірки')};})()`);
          assert.deepEqual(finance.labels,["До сплати за майбутні консультації","До повернення"]);
          assert(finance.layout&&finance.details&&finance.fits&&!finance.old,"Dashboard finance rail invalid "+w+" "+JSON.stringify(finance));
          if(w===1440||w===360)await captureForReview("dashboard-"+w);
          assert(await evaluate(`(()=>{const cards=[...document.querySelectorAll('.stat-card')];if(cards.length!==5)return false;
            const money=cards.at(-1).querySelector('.stat-card-value'),number=document.createRange();
            number.selectNode(money.firstChild);const actualAmountFits=number.getClientRects().length===1;
            money.firstChild.nodeValue='1234567890.99 ';
            cards.at(-1).querySelector('.stat-card-label').textContent='Чисті грошові надходження за дуже тривалий місяць';
            const widths=cards.map(c=>c.getBoundingClientRect().width),equal=x=>Math.max(...x)-Math.min(...x)<2;
            const correctRail=innerWidth>=1200?equal(widths):equal(widths.slice(0,4))&&Math.abs(widths[4]-(2*widths[0]+1))<3;
            return actualAmountFits&&correctRail&&cards.every(c=>{const b=c.getBoundingClientRect();return [...c.querySelectorAll('.stat-card-label,.stat-card-value,.stat-card-unit')].every(el=>{const r=el.getBoundingClientRect();return r.right<=b.right+1&&r.bottom<=b.bottom+1&&el.scrollWidth<=el.clientWidth+1;});})&&document.documentElement.scrollWidth<=document.documentElement.clientWidth+2;})()`),"Dashboard KPI overflow or unequal widths "+w);
        }
      }
    }
    await verifyWidth(360,800,"/");
    await realClick(".app-mobile-topbar .app-menu-toggle");
    await waitFor(async()=>await evaluate("document.querySelector('#appMobileNav').classList.contains('show')"));
    assert(await evaluate("!document.querySelector('#appMobileNav .btn-close').classList.contains('btn-close-white')&&getComputedStyle(document.querySelector('#appMobileNav')).visibility==='visible'"),"Light mobile navigation not visible");
    await realClick("#appMobileNav .btn-close");
    await waitFor(async()=>await evaluate("!document.querySelector('#appMobileNav').classList.contains('show')"));
    for(const w of [720,640,320])for(const route of ["/","/clients","/consultations?view=all","/add_consultation","/reports"])await verifyWidth(w,800,route);
    await verifyWidth(360,800,"/consultations/2147483647",404);
    await verifyWidth(320,800,"/stats/services?startDate=2027-02-29&endDate=2027-03-01",400);
    assert(await evaluate("Boolean(document.querySelector('[role=alert]'))"),"Invalid report period not explained");
    await verifyWidth(360,800,"/stats/specialists?startDate=1800-01-01&endDate=1800-01-02");
    // Measured representative foreground/background contrast (AA normal text,
    // not a blanket certification). Computed styles, actual CSS definitions.
    await verifyWidth(1440,900,"/consultations?view=all");
    // Evaluate actual rendered colors rather than literals from the previous
    // dark navigation palette. Composite transparent backgrounds through the
    // ancestors; retain the same WCAG thresholds for normal text and focus.
    const colorMath=`const rgb=s=>(s.match(/[0-9.]+/g)||[]).map(Number),
      over=(fg,bg)=>fg.slice(0,3).map((v,i)=>v*(fg[3]??1)+bg[i]*(1-(fg[3]??1))),
      background=el=>{const chain=[];for(let p=el;p;p=p.parentElement)chain.unshift(rgb(getComputedStyle(p).backgroundColor));return chain.reduce((bg,fg)=>over(fg,bg),[255,255,255]);},
      linear=x=>{x/=255;return x<=.04045?x/12.92:((x+.055)/1.055)**2.4;},
      l=c=>.2126*linear(c[0])+.7152*linear(c[1])+.0722*linear(c[2]),
      ratio=(a,b)=>(Math.max(l(a),l(b))+.05)/(Math.min(l(a),l(b))+.05);`;
    const contrast=await evaluate(`(()=>{${colorMath}
      const pairs=[
        ['.app-sidebar .app-nav-link:not(.active)',null],
        ['.app-sidebar .app-nav-group-label',null],
        ['.cell-sub',null],
        ['.badge-status--warn','badge-status badge-status--warn'],
        ['.badge-status--info','badge-status badge-status--info'],
        ['.payment-badge--unpaid-muted','payment-badge payment-badge--unpaid-muted'],
        ['.btn-primary:not(:disabled)','btn btn-primary'],
        ['.avatar--5','avatar avatar--5'],['.avatar--6','avatar avatar--6'],
        ['.btn-outline-warning:not(:disabled)','btn btn-outline-warning'],
        ['.text-warning','text-warning'],
        ['.btn-outline-secondary:not(:disabled)','btn btn-outline-secondary'],
        ['.btn-outline-danger:not(:disabled)','btn btn-outline-danger']
      ];
      return pairs.map(([selector,klass])=>{let el=document.querySelector(selector),sample=false;
        if(!el&&klass){el=document.createElement('span');el.className=klass;el.textContent='Зразок';document.body.append(el);sample=true;}
        if(!el)throw Error('Missing rendered contrast sample: '+selector);
        const bg=background(el),fg=over(rgb(getComputedStyle(el).color),bg),value=ratio(fg,bg);
        if(sample)el.remove();return {selector,ratio:value};});})()`);
    assert(contrast.every(x=>x.ratio>=4.5),"Representative contrast failed "+JSON.stringify(contrast));
    await evaluate("document.querySelector('.app-sidebar .app-nav-link').focus();true");
    await key("Tab","Tab",9);
    const sidebarFocus=await evaluate(`(()=>{${colorMath}const e=document.activeElement,c=getComputedStyle(e),bg=background(e.parentElement);return Boolean(e.closest('.app-sidebar'))&&c.outlineStyle==='solid'&&parseFloat(c.outlineWidth)>=2&&ratio(over(rgb(c.outlineColor),bg),bg)>=3;})()`);
    assert(sidebarFocus,"Sidebar keyboard focus indicator not visible");
    console.log("UI polish: 8 viewport/menu cases, all 30 principal screens × 4 widths, 15 equivalent-zoom/narrow-reflow cases, contrast "+JSON.stringify(contrast));
    assert.deepEqual(jsErrors,[],"Unexpected JS runtime errors while opening menus/screens");
    for(const [w,h] of [[1440,900],[768,980],[360,800]]){await verifyWidth(w,h,calendarPath.replace("view=day","view=week"));assert.equal(await evaluate("document.querySelectorAll('.calendar-day').length"),7);}
    for(const [w,h] of [[1440,900],[768,980],[360,800]])await verifyWidth(w,h,calendarPath);
    assert(await evaluate("Boolean(document.querySelector('.calendar-event'))&&Boolean(document.querySelector('.calendar-slot'))"),"Calendar cards/free intervals missing");
    const slot=await evaluate("document.querySelector('.calendar-slot').getAttribute('href')");
    await verifyWidth(360,800,slot);
    const slotURL=new URL(slot,base);
    assert(await evaluate(`document.querySelector('#specialist-id').value===${JSON.stringify(String(specialistId))}&&document.querySelector('#consultation-start').value===${JSON.stringify(slotURL.searchParams.get("consultation_date"))}`),"Slot prefill missing");
    await verifyWidth(768,980,"/clients/"+clientId);
    assert(await evaluate(`document.querySelectorAll('table[data-psf][data-psf-ready=true]').length>=2&&!document.documentElement.outerHTML.includes(${ck})&&document.body.textContent.includes(${JSON.stringify(receipt)})`),"Client card ledger/search/private notes failure");
    await verifyWidth(360,800,"/clients/"+clientId);
    await verifyWidth(1440,900,"/consultations/"+detailId);
    assert(await evaluate(`document.querySelector('#consultation-notes-title').parentElement.textContent.includes(${ck})`),"Scoped notes missing");
    await verifyWidth(360,800,"/consultations/"+detailId);
    await navigate("/edit_consultation/"+detailId);
    assert(await evaluate("document.querySelector('#consultation-start').readOnly&&document.querySelector('#consultation-start').step==='1'"),"Edit fixed date semantics failed");
    await verifyWidth(1440,900,"/add_consultation?specialist_id="+specialistId+"&consultation_date="+encodeURIComponent(conflictDate));
    await evaluate(`(()=>{const f=document.querySelector('#consultationForm'),client=f.querySelector('#client-id'),service=f.querySelector('#serviceSelect');client.value=${JSON.stringify(String(otherClientId))};service.value=${JSON.stringify(String(serviceId))};service.dispatchEvent(new Event('change',{bubbles:true}));f.querySelector('#optional-details').open=true;f.querySelector('#consultation-notes').value='Keep draft on error';f.requestSubmit();return true;})()`);
    await waitFor(async()=>await evaluate("document.querySelector('#consultation-start').getAttribute('aria-invalid')==='true'&&document.querySelector('#consultationForm').dataset.submitting!== 'true'"));
    assert(await evaluate(`document.querySelector('#consultation-notes').value==='Keep draft on error'&&document.querySelector('#client-id').value===${JSON.stringify(String(otherClientId))}&&document.querySelector('#consultation-start').value===${JSON.stringify(conflictDate)}&&document.querySelector('#durationPreview').textContent.includes('60')`),"Field conflict must preserve draft and duration preview");
    // Paid cancellation: delayed request prevents Esc/backdrop/programmatic
    // dismissal, followed by exactly one refund-confirm modal.
    await navigate("/consultations/"+cancelFixture);
    await evaluate(`(()=>{window.__originalFetch=window.fetch;window.__releaseCancel=null;
      window.fetch=(...args)=>String(args[0]).endsWith('/cancel')?new Promise(resolve=>{window.__releaseCancel=()=>resolve(window.__originalFetch(...args));}):window.__originalFetch(...args);
      document.querySelector('[data-ui-action="cancel-consultation"]').click();document.querySelector('#cancelConsultationReason').value='Synthetic paid cancellation';
      document.querySelector('#cancelConsultationReason').dispatchEvent(new Event('input',{bubbles:true}));return true;})()`);
    await waitFor(async()=>await evaluate("document.querySelector('#cancelConsultationModal').classList.contains('show')"));
    await sleep(350);
    await evaluate("document.querySelector('#cancelConsultationForm').requestSubmit();true");
    await waitFor(async()=>await evaluate("typeof window.__releaseCancel==='function'"));
    assert(await evaluate("(()=>{bootstrap.Modal.getInstance(document.querySelector('#cancelConsultationModal')).hide();return document.querySelector('#cancelConsultationModal').classList.contains('show')&&document.querySelector('#cancelConsultationForm').dataset.submitting==='true';})()"),"Pending cancellation modal was dismissible");
    await evaluate("window.__releaseCancel();true");
    await waitFor(async()=>await evaluate("document.querySelector('#confirmModal').classList.contains('show')&&!document.querySelector('#cancelConsultationModal').classList.contains('show')"));
    assert(await evaluate("document.querySelectorAll('.modal-backdrop').length===1"),"Overlapping modal backdrops");
    await sleep(350); // wait for Bootstrap shown.bs.modal/transition before dismissal
    await evaluate("document.querySelector('#confirmModalCancel').click();true");
    await waitFor(async()=>await evaluate("document.readyState==='complete'&&document.body.textContent.includes('Скасована')&&!document.querySelector('#confirmModal').classList.contains('show')"));
    // Exercise every distinct delegated mutation, not just its declaration.
    // Wait for a real reload; a CSRF/CSP failure leaves the page unchanged.
    async function choose(action,selector,after){
      await evaluate(`(()=>{const el=document.querySelector(${JSON.stringify(selector)});if(!el)throw Error('Missing action ${action}');window.__qaBeforeReload=true;el.click();return true;})()`);
      await waitFor(async()=>await evaluate("document.querySelector('#confirmModal').classList.contains('show')"));
      await sleep(350);await evaluate("document.querySelector('#confirmModalConfirm').click();true");
      await waitFor(async()=>await evaluate("document.readyState==='complete'&&!window.__qaBeforeReload"));
      if(after)assert(await evaluate(after),"Action did not produce expected UI: "+action);
    }
    // Real browser end-to-end: booking → independent confirmation → full
    // prepayment → test-only clock fixture shift → completion → PDF.
    await navigate("/add_consultation?client_id="+clientId+"&specialist_id="+specialistId+"&consultation_date="+encodeURIComponent(flowDate));
    await evaluate(`(()=>{const form=document.querySelector('#consultationForm');form.querySelector('#serviceSelect').value=${JSON.stringify(String(serviceId))};form.querySelector('#serviceSelect').dispatchEvent(new Event('change',{bubbles:true}));form.querySelector('#agreedPrice').value='1000.00';form.querySelector('#agreedPrice').dispatchEvent(new Event('input',{bubbles:true}));window.__qaBeforeReload=true;form.requestSubmit();return true;})()`);
    await waitFor(async()=>await evaluate("document.readyState==='complete'&&!window.__qaBeforeReload&&location.pathname==='/consultations'"));
    const flowId=await flowDb("created");
    await navigate("/consultations/"+flowId);
    await choose("workflow confirm",'[data-ui-action="confirm-consultation"]',"document.body.textContent.includes('Підтверджена')");
    async function workflowPayment(amount,number,remaining){
      await navigate("/add_payment?consultation_id="+flowId+"&return_detail=1");
      assert.equal(await evaluate("document.querySelector('#paymentAmount').max"),remaining);
      await evaluate(`(()=>{const form=document.querySelector('form[action="/add_payment"]');form.querySelector('#paymentAmount').value=${JSON.stringify(amount)};form.querySelector('#receipt-number').value=${JSON.stringify(number)};window.__qaBeforeReload=true;form.requestSubmit();return true;})()`);
      await waitFor(async()=>await evaluate("document.readyState==='complete'&&!window.__qaBeforeReload&&location.pathname==='/consultations/"+flowId+"'"));
      assert(await evaluate("document.body.textContent.includes("+JSON.stringify(number)+")"),"Workflow receipt missing");
    }
    await workflowPayment("250.25","UX-FLOW-ADVANCE","1000.00");
    assert(await evaluate("document.body.textContent.includes('Частково')&&document.body.textContent.includes('749.75')&&!document.querySelector('[data-ui-action=complete-consultation]')"),"Workflow partial advance or premature completion");
    await workflowPayment("749.75","UX-FLOW-FINAL","749.75");
    assert(await evaluate("document.body.textContent.includes('UX-FLOW-ADVANCE')&&document.body.textContent.includes('UX-FLOW-FINAL')&&document.body.textContent.includes('Сплачено')"),"Workflow fully paid ledger missing");
    await flowDb("advance");
    await navigate("/consultations/"+flowId);
    await choose("workflow complete",'[data-ui-action="complete-consultation"]',"document.body.textContent.includes('Проведена')");
    await flowDb("complete");
    await navigate("/reports");
    for(const route of ["/reports/client/"+clientId,"/reports/financial?from="+today+"&to="+today]){
      const pdf=await evaluate(`(async()=>{const res=await fetch(${JSON.stringify(route)}),bytes=new Uint8Array(await res.arrayBuffer());return {status:res.status,type:res.headers.get('content-type'),magic:String.fromCharCode(...bytes.slice(0,4)),length:bytes.length};})()`);
      assert(pdf.status===200&&pdf.type.includes("application/pdf")&&pdf.magic==="%PDF"&&pdf.length>1000,"Workflow PDF failed");
    }
    const f=securityFixtures;
    await navigate("/consultations/"+f.confirm);
    await choose("confirm",'[data-ui-action="confirm-consultation"]',"document.body.textContent.includes('Підтверджена')");
    await navigate("/consultations/"+f.complete);
    await choose("complete",'[data-ui-action="complete-consultation"]',"document.body.textContent.includes('Проведена')");
    await navigate("/consultations/"+f.noShow);
    await choose("no-show",'[data-ui-action="no-show"]',"document.body.textContent.includes('Неявка')");
    await navigate("/consultations/"+f.remove);
    await choose("delete consultation",'[data-ui-action="delete-consultation"]',"location.pathname==='/consultations'");
    await navigate("/reminders");
    await choose("retry reminder",'[data-ui-action="retry-reminder"][data-reminder-id="'+f.reminder+'"]',`!document.querySelector('[data-ui-action="retry-reminder"][data-reminder-id="${f.reminder}"]')&&document.querySelector('tr[data-reminder-row="${f.reminder}"] td:nth-child(4)').textContent.includes('Імітація')&&document.querySelector('tr[data-reminder-row="${f.reminder}"] td:nth-child(3)').textContent.includes('Імітація:')`);
    async function editDictionary(kind,id,name){
      await navigate("/edit_"+kind+"/"+id);
      await evaluate(`(()=>{const f=document.querySelector('form[data-json-method=PUT]');const input=f.querySelector('[name="${kind==="specialist"?"first_name":kind==="service"?"service_name":"topic_name"}"]');input.value=${JSON.stringify(kind==="specialist"?"edited specialist":name)};window.__qaBeforeReload=true;f.requestSubmit();return true;})()`);
      await waitFor(async()=>await evaluate("document.readyState==='complete'&&!window.__qaBeforeReload"));
      assert(await evaluate("document.body.textContent.includes("+JSON.stringify(name)+")"),"Dictionary JSON edit failed "+kind);
    }
    await editDictionary("service",f.service,"Browser edited service");
    await choose("archive service",'[data-ui-action="archive-service"][data-id="'+f.service+'"]',`document.querySelector('[data-ui-action="archive-service"][data-id="${f.service}"]').dataset.archive==='0'`);
    await choose("restore service",'[data-ui-action="archive-service"][data-id="'+f.service+'"]',`document.querySelector('[data-ui-action="archive-service"][data-id="${f.service}"]').dataset.archive==='1'`);
    await choose("delete service",'[data-ui-action="delete-service"][data-id="'+f.service+'"]',`!document.querySelector('[data-ui-action="delete-service"][data-id="${f.service}"]')`);
    await editDictionary("topic",f.topic,"Browser edited topic");
    await choose("archive topic",'[data-ui-action="archive-topic"][data-id="'+f.topic+'"]',`document.querySelector('[data-ui-action="archive-topic"][data-id="${f.topic}"]').dataset.archive==='0'`);
    await choose("restore topic",'[data-ui-action="archive-topic"][data-id="'+f.topic+'"]',`document.querySelector('[data-ui-action="archive-topic"][data-id="${f.topic}"]').dataset.archive==='1'`);
    await choose("delete topic",'[data-ui-action="delete-topic"][data-id="'+f.topic+'"]',`!document.querySelector('[data-ui-action="delete-topic"][data-id="${f.topic}"]')`);
    await editDictionary("specialist",f.specialist,"Browser edited specialist");
    await choose("delete specialist",'[data-ui-action="delete-specialist"][data-id="'+f.specialist+'"]',`!document.querySelector('[data-ui-action="delete-specialist"][data-id="${f.specialist}"]')`);
    await navigate("/edit_client/"+f.client);
    await evaluate("document.querySelector('#client-first_name').value='edited client';window.__qaBeforeReload=true;document.querySelector('form[data-json-method=PUT]').requestSubmit();true");
    await waitFor(async()=>await evaluate("document.readyState==='complete'&&!window.__qaBeforeReload"));
    assert(await evaluate("document.body.textContent.includes('Browser edited client')"),"Client JSON edit failed");
    await navigate("/clients");
    await choose("delete client",'[data-ui-action="delete-client"][data-id="'+f.client+'"]',`!document.querySelector('[data-ui-action="delete-client"][data-id="${f.client}"]')`);
    // Real native logout uses the meta-matching hidden token, not AJAX.
    const directives=await evaluate("JSON.parse(sessionStorage.getItem('qa-csp-directives')||'[]')");
    assert.deepEqual(directives,[],"CSP violation directives");
    await evaluate("document.querySelector('form[action=\\\"/logout\\\"]').requestSubmit();true");
    await waitFor(async()=>await evaluate("location.pathname==='/login'&&document.readyState==='complete'"));
    assert(await evaluate("Boolean(document.querySelector('form[action=\\\"/login\\\"] input[name=_csrf]'))"),"Native logout/login screen failed");
    for(const w of [1440,1280,768,360,320])await verifyWidth(w,800,"/login");


  }finally{
    try{if(browserCdp)await browserCdp.send("Browser.close");}catch(_){}
    try{cdp?.close();browserCdp?.close();}catch(_){}
    if(!exited){for(let i=0;i<30&&!exited;i++)await sleep(100);}
    if(!exited){child.kill();for(let i=0;i<20&&!exited;i++)await sleep(100);}
    // Edge may launch a child process on Windows. Do not treat the launcher's
    // exit alone as proof. Read process metadata only for our exact private
    // profile path; never enumerate/print other browser commands or stop them.
    const countOwn=()=>{
      const output=execFileSync("powershell.exe",["-NoProfile","-NonInteractive","-Command",
        "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($env:UX_PRIVATE_PROFILE,[StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count"],{env:{...process.env,UX_PRIVATE_PROFILE:profile},encoding:"utf8",windowsHide:true,timeout:5000});
      const n=Number(output.trim());assert(Number.isInteger(n)&&n>=0,"Private process count invalid");return n;
    };
    let own=countOwn();
    for(let i=0;i<20&&own;i++){await sleep(150);own=countOwn();}
    const resolved=await fs.realpath(profile),realTemp=await fs.realpath(os.tmpdir());
    if(!exited||own!==0||path.dirname(resolved).toLowerCase()!==realTemp.toLowerCase()||!path.basename(resolved).startsWith("psychologist-ux-edge-"))throw Error("Private Edge profile retained; process/path not verified");
    for(let i=0;i<10;i++){try{await fs.rm(resolved,{recursive:true,force:true});break;}catch(error){if(i===9)throw error;await sleep(200);}}
  }
}
module.exports={runBrowser};
