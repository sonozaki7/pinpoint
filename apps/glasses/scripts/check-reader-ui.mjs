// Exercise the real browser app: a passage menu must freeze reading before a page can turn.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {createServer} from 'vite';
const server=await createServer({server:{host:'127.0.0.1',port:0},logLevel:'error'});
let browser;
try {
  await server.listen();
  browser=await chromium.launch({headless:true,executablePath:'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  const page=await browser.newPage({viewport:{width:390,height:900}});
  page.setDefaultTimeout(10000);
  await page.clock.install();
  await page.goto(`${server.resolvedUrls.local[0]}?mock=1&sample=1&workday=1`);
  await page.locator('#developer-controls').evaluate(e=>e.open=true);
  await page.locator('#glasses-list li').filter({hasText:'Priya: pilot handover'}).click();
  await page.waitForFunction(()=>document.querySelector('.glasses')?.dataset.screen==='reader');
  const header=()=>page.locator('#glasses-head').innerText();
  const pane=()=>page.locator('#glasses-pane').innerText();
  assert.match(await header(),/Original output.*Paused/s);
  const first=await pane();
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('#glasses-head')?.textContent?.includes('Auto'));
  await page.keyboard.press('h');
  assert.match(await header(),/Paused/);
  await page.clock.fastForward(60000);
  assert.equal(await pane(),first,'the source page must not advance under the open passage menu');
  await page.keyboard.press('h');
  assert.match(await header(),/Paused/,'closing the menu must not silently restart reading');
  await page.keyboard.press('Enter');
  await page.waitForFunction(()=>document.querySelector('#glasses-head')?.textContent?.includes('Auto'));
  await page.locator('#btn-menu').click();
  assert.match(await header(),/Paused/);
  console.log('Reader browser checks passed: paused start; keyboard/button menus freeze the exact source page; close never restarts.');
} finally {await browser?.close();await server.close();}
