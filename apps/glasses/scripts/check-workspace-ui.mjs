// Task-owned browser + in-memory cloud responses. Never contacts an owner desk or service.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {createServer} from 'vite';
const cloud='https://pinpoint-api.qolso.com';
const firstToken='a'.repeat(48), nextToken='b'.repeat(48);
const server=await createServer({define:{'import.meta.env.VITE_PINPOINT_SERVER':JSON.stringify(cloud)},server:{host:'127.0.0.1',port:0},logLevel:'error'});
let browser;
try {
  await server.listen();
  browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  const page=await browser.newPage({viewport:{width:390,height:1000}});
  page.setDefaultTimeout(10000);
  await page.clock.install();
  page.on("console",entry=>{if(entry.text().includes("review-confirm"))console.log(entry.text())});
  await page.addInitScript(({firstToken})=>{
    localStorage.setItem('pinpoint.desk-token',firstToken);
    window.flutter_inappwebview={callHandler:async(_handler,raw)=>{
      const {method}=JSON.parse(raw);
      if(method==='getDeviceInfo')return{status:{isWearing:true}};
      if(method==='createStartUpPageContainer'||method==='updateImageRawData')return 0;
      return true;
    }};
  },{firstToken});
  const source='Check the client handover plan.';
  const item={threadId:'same-thread',title:'Paired report',app:'t3',project:'Fixture',attention:'report',kind:'review',summary:'One sentence',deckReady:true,pointCount:1,draftNotes:1,updatedAt:'2026-01-01'};
  let writes=0, blockedToken, releaseInbox, onInboxBlocked;
  let holdDisconnect=true, onDisconnectStarted, releaseDisconnect;
  await page.route(cloud+'/**',async route=>{
    const request=route.request(),path=decodeURIComponent(new URL(request.url()).pathname);
    const headers={'access-control-allow-origin':'*','access-control-allow-headers':'*','access-control-allow-methods':'GET, PUT, POST, DELETE, OPTIONS'};
    const ok=(json,status=200)=>route.fulfill({json,status,headers});
    if(request.method()==='OPTIONS')return route.fulfill({status:204,headers});
    const token=request.headers()['x-pinpoint-token'];
    if(path==='/api/pair'){
      if(request.method()==='DELETE'&&holdDisconnect){holdDisconnect=false;onDisconnectStarted();await new Promise(resolve=>{releaseDisconnect=resolve})}
      return ok(request.method()==='DELETE'?{ok:true}:{ok:true,token:nextToken,desk:{name:'Desk B'}});
    }
    if(path==='/api/health')return ok({mode:'cloud',version:'1.2.0',workspace:token?'desk':'sample',desk:token?{name:token===firstToken?'Desk A':'Desk B',online:true}:undefined});
    if(path==='/api/inbox'){
      if(blockedToken && blockedToken===token){blockedToken=undefined;onInboxBlocked();await new Promise(resolve=>{releaseInbox=resolve});return ok({items:[{...item,title:'Old workspace late response'}]});}
      return ok({items:token?[{...item,draftNotes:token===firstToken?1:0}]:[]});
    }
    if(path==='/api/deck/same-thread')return ok({threadId:item.threadId,title:item.title,sourceMessageId:'shared-answer',sourceVersion:'shared-version',sourceText:source,attention:'report',headline:'Handover',createdAt:item.updatedAt,splitter:'fixture',points:[{id:'p1',index:1,kind:'claim',quote:source,glance:'Check handover'}]});
    if(path==='/api/review/same-thread')return ok({threadId:item.threadId,sourceMessageId:'shared-answer',sourceVersion:'shared-version',revision:token===firstToken?'desk-a-revision':'desk-b-revision',updatedAt:item.updatedAt,seen:[],notes:token===firstToken?[{pointId:'p1',quote:source,verdict:'object',text:'This note belongs only to Desk A.'}]:[]});
    if(request.method()!=='GET')writes++;
    return ok({error:'Unexpected fixture request'},404);
  });
  const screen=async name=>{try{await page.locator(`.glasses[data-screen="${name}"]`).waitFor()}catch(error){console.error("Expected",name,"but",await page.locator(".glasses").innerText());throw error}};
  const key=async key=>{await page.keyboard.press(key);await page.clock.runFor(420)};
  await page.goto(server.resolvedUrls.local[0]);
  await page.locator('#developer-controls').evaluate(el=>el.open=true);
  await page.waitForFunction(()=>document.querySelector('#host-status')?.textContent==='Glasses connected');
  await page.evaluate(()=>window.pinpoint.simulateWear(true));
  await page.locator('#glasses-list li').filter({hasText:item.title}).click();
  await screen('reader');
  await key('ArrowDown');
  await screen('decision');
  assert.match(await page.locator('#glasses-pane').innerText(),/Send 1 change/);
  await key('Enter');
  await screen('countdown');
  const disconnectStarted=new Promise(resolve=>{onDisconnectStarted=resolve});
  await page.locator('#btn-unpair-desk').click();
  await disconnectStarted;
  await page.clock.runFor(3000);
  blockedToken=firstToken;
  const duringDisconnect=new Promise(resolve=>{onInboxBlocked=resolve});
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await duringDisconnect;
  releaseDisconnect();
  await page.locator('#desk-status').filter({hasText:'Not connected'}).waitFor();
  await screen('inbox');
  await page.clock.runFor(1000);
  assert.equal(writes,0,'disconnect must not dispatch an old review');
  const outgoing=page.waitForResponse(response=>response.url().endsWith('/api/inbox')&&response.request().headers()['x-pinpoint-token']===firstToken);
  releaseInbox();
  await outgoing;
  await page.clock.runFor(1000);
  assert.equal(await page.locator('#glasses-list li').count(),0,'a read started DURING disconnect must not land after credential commit');
  assert.match(await page.locator('#desk-status').innerText(),/Not connected/);
  await page.locator('#desk-code').fill('K7Q4-2MXP');
  await page.locator('#btn-pair-desk').click();
  await page.locator('#desk-status').filter({hasText:'Desk B'}).waitFor();
  await screen('inbox');
  await page.locator('#glasses-list li').filter({hasText:item.title}).click();
  await screen('reader');
  await key('ArrowDown');
  await screen('decision');
  const body=await page.locator('#glasses-pane').innerText();
  assert.doesNotMatch(body,/Send 1 change|Earlier notes|Desk A/,'Desk A notes must not migrate to an identically versioned Desk B thread');
  assert.match(body,/Approve: go ahead/);
  assert.equal(writes,0);
  blockedToken=nextToken;
  const blocked=new Promise(resolve=>{onInboxBlocked=resolve});
  await page.evaluate(()=>document.dispatchEvent(new Event('visibilitychange')));
  await blocked;
  await page.locator('#btn-unpair-desk').click();
  await page.locator('#desk-status').filter({hasText:'Not connected'}).waitFor();
  await screen('inbox');
  const stale=page.waitForResponse(response=>response.url().endsWith('/api/inbox')&&response.request().headers()['x-pinpoint-token']===nextToken);
  releaseInbox();
  await stale;
  await page.clock.runFor(1000);
  assert.equal(await page.locator('#glasses-list li').count(),0,'a late old-desk inbox must not replace the new workspace');
  assert.match(await page.locator('#desk-status').innerText(),/Not connected/);
  console.log('Workspace browser checks passed: disconnect cancels the old countdown; identical thread/version on another desk has no migrated notes; old inbox reads begun before or during disconnect are ignored.');
} finally {await browser?.close();await server.close();}
