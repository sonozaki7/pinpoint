// Task-owned headless production harness. Drives the real browser app with explicitly sample data.
import {chromium} from 'playwright';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {execFileSync} from 'node:child_process';
import {resolve} from 'node:path';
import assert from 'node:assert/strict';
const out=resolve('../../demo/film/public/reading');
const scratch=resolve('../../demo/out/reading-capture');
await mkdir(out,{recursive:true});await mkdir(scratch,{recursive:true});
const browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
const prior=process.env.SCENE?await readFile(resolve(out,'capture.json'),'utf8').then(JSON.parse).catch(()=>({scenes:{}})):{scenes:{}};
const log={label:'Real browser app recording, sample data; not physical hardware or live services',scenes:prior.scenes};
const url='http://localhost:5186/?mock=1&sample=1&workday=1';
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function scene(name,title,action){
  const context=await browser.newContext({viewport:{width:1152,height:576},recordVideo:{dir:scratch,size:{width:1152,height:576}}});
  const page=await context.newPage(); const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  const start=Date.now(); const marks={}; let successful=false;
  const mark=key=>{marks[key]=(Date.now()-start)/1000;console.log(name,key,marks[key])};
  const pane=()=>page.locator('#glasses-pane').innerText();
  const header=()=>page.locator('#glasses-head').innerText();
  const tap=async()=>{await page.keyboard.press('Enter');await wait(380)};
  const move=async key=>{await page.keyboard.press(key);await wait(340)};
  async function menu(text){await page.keyboard.press('h');await wait(400);const button=page.locator('#menu-items button').filter({hasText:text}).first();await button.evaluate(e=>e.click(),undefined,{timeout:7000});await wait(420)}
  async function shot(name){await page.locator('.glasses').screenshot({path:resolve(out,name+'.png')});}
  try{
    await page.goto(url); await page.waitForSelector('#glasses-list li',{state:'attached'});
    await page.evaluate(()=>{document.querySelector('#developer-controls').open=true});
    await page.addStyleTag({content:`body{visibility:hidden!important;background:#000!important;margin:0!important}.glasses,.glasses *{visibility:visible!important}.glasses{position:fixed!important;left:0!important;top:0!important;width:576px!important;height:288px!important;min-height:0!important;padding:8px 16px!important;gap:4px!important;border:0!important;border-radius:0!important;transform:scale(2);transform-origin:top left;background:#000!important;font:20px/27px Arial,sans-serif!important}.scr-head{min-height:0!important;line-height:24px!important;font-size:18px!important;letter-spacing:0!important}.scr-head .titles i{font-size:16px!important}.glasses[data-screen=reader] .scr-pane{min-height:0!important;font:20px/27px Arial,sans-serif!important;white-space:pre!important;padding:6px 0!important;flex:1!important}.scr-pane{min-height:0!important;font:18px/24px Arial,sans-serif!important}.scr-footer{font:15px/22px Arial,sans-serif!important;padding-top:2px!important}.row{font-size:19px!important;line-height:26px!important}.scr-list li{font-size:18px!important;line-height:28px!important}.scr-list li .label{font-size:15px!important}`});
    await wait(700);mark('inbox');
    await page.locator('#glasses-list li').filter({hasText:title}).click();await page.waitForFunction(()=>document.querySelector('.glasses')?.dataset.screen==='reader',undefined,{timeout:12000});
    mark('reader');await action({page,mark,tap,move,menu,pane,header,shot,wait});
    assert.deepEqual(errors,[],`${name}: browser runtime errors`); successful=true;
  }finally{
    const video=page.video();await context.close();const source=await video.path();
    execFileSync('ffmpeg',['-y','-v','error','-i',source,'-an','-r','30','-c:v','libx264','-preset','fast','-crf','18','-pix_fmt','yuv420p','-movflags','+faststart',resolve(out,name+'.mp4')]);
    log.scenes[name]={marks,successful,duration:(Date.now()-start)/1000};
    await writeFile(resolve(out,'capture.json'),JSON.stringify(log,null,2)+'\n');
  }
}
try{
if(!process.env.SCENE||process.env.SCENE==='gmail')await scene('gmail','Priya: pilot handover',async c=>{
  await c.shot('reader');await c.wait(6500);c.mark('play');await c.tap();
  // Let the actual word-count timer advance stationary pages. No time acceleration.
  const deadline=Date.now()+55000;
  while(Date.now()<deadline){if((await c.pane()).replace(/\s+/g,' ').includes('hand over the Aster pilot'))break;await c.wait(500)}
  c.mark('pause');await c.tap();await c.wait(1600);await c.shot('paused');
  await c.move('ArrowUp');c.mark('reread');await c.wait(3000);await c.move('ArrowDown');await c.wait(4000);c.mark('passage');
  await c.menu('Review: Offer Friday');c.mark('review');await c.wait(3500);await c.tap();c.mark('voice');await c.wait(7600);await c.tap();
  await c.page.waitForFunction(()=>document.querySelector('#glasses-pane')?.textContent?.includes('12:00'));c.mark('corrected');await c.shot('corrected');await c.wait(7000);
});
if(!process.env.SCENE||process.env.SCENE==='notion')await scene('notion','Aster: pilot checklist',async c=>{
  await c.wait(5500);await c.tap();c.mark('play');
  const deadline=Date.now()+60000;
  while(Date.now()<deadline){if((await c.pane()).replace(/\s+/g,' ').includes("After Friday's handover"))break;await c.wait(500)}
  assert((await c.pane()).replace(/\s+/g,' ').includes("After Friday's handover"),'Notion target page was not reached');
  await c.tap();c.mark('pause');await c.shot('notion-reading');await c.wait(5000);await c.menu('Review: Open sign-up');c.mark('review');await c.wait(1500);await c.tap();c.mark('voice');await c.wait(7000);await c.tap();c.mark('noted');await c.wait(5000);await c.shot('notion-note');
});
if(!process.env.SCENE||process.env.SCENE==='agent')await scene('agent','Aster: rollout decision',async c=>{
  await c.wait(5000);c.mark('read');
  // Select a genuine question anchor on its actual source page.
  for(let i=0;i<15;i++){
    if(i===1)await c.shot('agent-rationale');
    await c.page.keyboard.press('h');await c.wait(380);
    const button=c.page.locator('#menu-items button').filter({hasText:'Review: When should public'});
    if(await button.count()){await button.first().evaluate(e=>e.click());await c.wait(450);break;}
    await c.page.keyboard.press('h');await c.move('ArrowDown');
  }
  c.mark('question');await c.wait(3000);
  await c.tap();c.mark('options');await c.shot('options');await c.wait(6000);await c.tap();c.mark('chosen');c.mark('send');await c.wait(7700);await c.shot('agent-inbox');if(await c.page.locator('.glasses').getAttribute('data-screen')==='receipt')await c.tap();assert.equal(await c.page.locator('.glasses').getAttribute('data-screen'),'inbox');await c.page.locator('#glasses-list li').filter({hasText:'Sample: rollout response'}).click({timeout:7000});await c.wait(650);c.mark('continuation');await c.shot('continuation');await c.wait(6000);
});
}finally{await browser.close()}
console.log(JSON.stringify(log,null,2));
