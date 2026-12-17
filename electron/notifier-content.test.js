'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require('playwright-core');
const {detectChromiumBrowsers}=require('./chrome-extension-manager');
const executable=detectChromiumBrowsers().map(b=>b.exePath).find(p=>fs.existsSync(p));
test('Chromium DOM fixture tracks multiple approvals, rerender identity, resume, settling and next turn',
  {skip:!executable && 'No installed Chromium browser',timeout:20000},async()=>{
  const browser=await chromium.launch({executablePath:executable,headless:true,args:['--no-sandbox']});
  try {
    const page=await browser.newPage();
    const errors=[];page.on('pageerror',e=>errors.push(e.message));
    await page.route('https://gemini.google.com/**',r=>r.fulfill({contentType:'text/html',body:'<!doctype html><title>Fixture</title><main><div id="chat"></div><button id="stop" data-testid="stop-button">Stop response</button></main>'}));
    await page.goto('https://gemini.google.com/app/fixture');
    await page.evaluate(()=>{
      window.__messages=[];window.__watchListener=null;
      window.chrome=window.chrome||{};
      window.chrome.runtime={id:'fixture',lastError:null,onMessage:{addListener:fn=>window.__watchListener=fn,removeListener:()=>{}},sendMessage:(msg,cb)=>{window.__messages.push(msg);cb({ok:true});}};
    });
    await page.addScriptTag({path:path.join(__dirname,'../chrome-extension/content.js')});
    const ping=()=>page.evaluate(()=>{let result;window.__watchListener({type:'PING_SCAN'},null,r=>result=r);return result.snapshot;});
    let s=await ping();assert.equal(s.phase,'working');const turn=s.turnId;
    await page.evaluate(()=>{document.querySelector('#stop').remove();document.querySelector('#chat').innerHTML='<section role="dialog">First tool <button>Always allow</button><button>Deny</button></section><section role="dialog">Second tool <button>Always allow</button><button>Deny</button></section>';});
    s=await ping();assert.equal(s.phase,'approval');assert.equal(s.turnId,turn);assert.equal(s.approvals.length,2);const ids=s.approvals.map(a=>a.id);
    await page.evaluate(()=>{const chat=document.querySelector('#chat');chat.innerHTML=chat.innerHTML;});
    s=await ping();assert.deepEqual(s.approvals.map(a=>a.id),ids);
    await page.evaluate(()=>{document.querySelector('#chat').innerHTML='<button data-testid="stop-button">Stop response</button>';});
    s=await ping();assert.equal(s.phase,'working');assert.equal(s.turnId,turn);
    await page.evaluate(()=>document.querySelector('#chat').replaceChildren());
    s=await ping();assert.equal(s.phase,'settling');assert.equal(s.turnId,turn);
    await page.evaluate(turn=>window.__watchListener({type:'TURN_FINISHED',turnId:turn},null,()=>{}),turn);
    s=await ping();assert.equal(s.phase,'finished');
    await page.evaluate(()=>{document.querySelector('#chat').innerHTML='<button data-testid="stop-button">Stop response</button>';});
    s=await ping();assert.equal(s.phase,'working');assert.notEqual(s.turnId,turn);
    assert.deepEqual(errors,[]);
    await page.evaluate(()=>window.__vizbridgeNotifierCleanup());
  } finally {await browser.close();}
});
