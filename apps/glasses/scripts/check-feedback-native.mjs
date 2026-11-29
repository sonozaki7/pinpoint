// Official renderer with synthetic PageModels from actual app state functions; microphone denied.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {createServer as portServer} from 'node:net';
import {resolve} from 'node:path';
import {createServer} from 'vite';
import {compositeGlassesPng,maxAlphaIn} from './png.mjs';
const out=resolve('../../demo/out/feedback-native');await mkdir(out,{recursive:true});
const files=['src/display.ts','src/model.ts','src/reading-flow.ts','src/sentence-feedback.ts','src/even.ts','src/iconlayout.ts','scripts/feedback-native-fixture.ts'];
const hashes=()=>Promise.all(files.map(async file=>[file,createHash('sha256').update(await readFile(file)).digest('hex')]));
const sourceHashes=await hashes();
const fixture=JSON.parse(execFileSync(process.execPath,['--import','tsx','scripts/feedback-native-fixture.ts'],{encoding:'utf8'}));
const html=`<!doctype html><meta charset="utf-8"><title>Native feedback layout test</title><script type="module">
import {connectEven} from '/src/even.ts';import {rasterizeImage} from '/src/iconpaint.ts';
const pages=${JSON.stringify(fixture.pages)};let index=0,host;
const ready=()=>console.info('NATIVE_PAGE '+index+':'+pages[index].name);
host=await connectEven(()=>pages[index].page,input=>{if(input.kind!=='down'&&input.kind!=='up')return;index=Math.max(0,Math.min(pages.length-1,index+(input.kind==='down'?1:-1)));void host.render(pages[index].page).then(ready)},()=>{}, {icons:true,rasterize:rasterizeImage});await host.render(pages[index].page);ready();</script>`;
const server=await createServer({server:{host:'127.0.0.1',port:0},logLevel:'error',plugins:[{name:'feedback-fixture',configureServer(s){s.middlewares.use((req,res,next)=>{if(req.url!=='/__feedback-native.html')return next();res.setHeader('content-type','text/html');res.end(html)})}}]});
const freePort=()=>new Promise(resolve=>{const s=portServer();s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p))})});
const wait=ms=>new Promise(r=>setTimeout(r,ms));let simulator,base;
async function json(path,body){const r=await fetch(base+path,{...(body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(2500)});assert.ok(r.ok,path+' '+r.status);return r.json().catch(()=>({}))}
async function until(fn,label){const end=Date.now()+18000;while(Date.now()<end){try{if(await fn())return}catch{}await wait(120)}throw Error(label)}
const logs=async()=>{const r=await json('/api/console');return(r.entries??[]).map(e=>e.message??'').join('\n')};
try{
 await server.listen();const port=await freePort();base='http://127.0.0.1:'+port;
 simulator=spawn('/usr/bin/sandbox-exec',['-p','(version 1)(allow default)(deny device-microphone)',resolve('node_modules/@evenrealities/sim-darwin-arm64/bin/evenhub-simulator'),server.resolvedUrls.local[0]+'__feedback-native.html','--automation-port',String(port),'--no-glow','--aid','pinpoint-no-input'],{stdio:'ignore',detached:true});
 await until(async()=>{const r=await fetch(base+'/api/ping',{signal:AbortSignal.timeout(1000)});return r.ok},'official simulator did not start');
 for(let i=0;i<fixture.pages.length;i++){
  if(i)await json('/api/input',{action:'down'});
  await until(async()=>(await logs()).includes('NATIVE_PAGE '+i+':'),'native page did not render: '+i);await wait(200);
  const r=await fetch(base+'/api/screenshot/glasses');assert.ok(r.ok);const raw=Buffer.from(await r.arrayBuffer());
  const name=fixture.pages[i].name;await writeFile(resolve(out,name+'.raw.png'),raw);await writeFile(resolve(out,name+'.png'),compositeGlassesPng(raw));
  assert.equal(raw.readUInt32BE(16),576);assert.equal(raw.readUInt32BE(20),288);
  const gapTop=Math.max(235,48+(fixture.pages[i].page.body?.length??0)*27+2);
  assert.ok(gapTop<252,name+': body geometry must end before the footer');
  assert.equal(maxAlphaIn(raw,{x:16,y:gapTop,width:544,height:252-gapTop}),0,name+': no body ink may enter the remaining gap above the gesture footer');
 }
 assert.deepEqual(await hashes(),sourceHashes,'source changed during native check');
 await writeFile(resolve(out,'result.json'),JSON.stringify({passed:true,sourceSha256:Object.fromEntries(sourceHashes),scope:fixture.scope,microphone:'denied by process sandbox',cases:fixture.pages.map(p=>p.name),longPages:fixture.longPages,bodyFooterGap:'clear before y252; six-row feedback has no ink at y235-251; original reader permits its seventh status row'},null,2)+'\n');
 console.log('Official native feedback layout passed: '+fixture.pages.length+' rendered pages, full replacement/transcript/original quote, and original-reader return. '+out);
}finally{if(simulator?.pid){try{process.kill(-simulator.pid,'SIGTERM')}catch{}}await server.close()}
