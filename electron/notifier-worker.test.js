'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const crypto = require('node:crypto');
const ext = path.join(__dirname, '../chrome-extension');
const read = file => fs.readFileSync(path.join(ext,file),'utf8');
const clone = x => JSON.parse(JSON.stringify(x));
function storage(data) {
  return {
    async get(keys) { if (keys == null) return clone(data); const list = Array.isArray(keys) ? keys : [keys]; return clone(Object.fromEntries(list.filter(k=>k in data).map(k=>[k,data[k]]))); },
    async set(values) { Object.assign(data,clone(values)); },
    async remove(key) { delete data[key]; }
  };
}
function worker(shared) {
  const listener = {};
  const event = name => ({addListener:fn=>listener[name]=fn});
  const tab = {id:7,windowId:8,active:false,title:'Fixture',url:'https://gemini.google.com/app/fixture'};
  class Clock extends Date { static now(){return shared.now;} }
  const chrome = {
    storage:{local:storage(shared.local),session:storage(shared.session),onChanged:event('storage')},
    runtime:{onInstalled:event('install'),onStartup:event('startup'),onMessage:event('message'),getURL:p=>'chrome-extension://fixture/'+p,getManifest:()=>({version:'1.3.13'})},
    tabs:{query:async()=>[],get:async()=>tab,sendMessage:async()=>({ok:true}),onActivated:event('activated'),onRemoved:event('removed'),onUpdated:event('updated')},
    windows:{get:async()=>({focused:false}),onFocusChanged:event('focus'),onBoundsChanged:event('bounds'),onRemoved:event('window-removed')},
    notifications:{onClicked:event('clicked'),onClosed:event('closed'),clear:async()=>true,create:async id=>{shared.attempts.push(id);if(shared.fail.has(id))throw Error('mock delivery failure');return id;}},
    action:{setBadgeText:async()=>{},setBadgeBackgroundColor:async()=>{}},
    alarms:{get:(name,cb)=>cb({name}),create:()=>{},onAlarm:event('alarm')},
    scripting:{executeScript:async()=>{}}
  };
  const context=vm.createContext({chrome,crypto:crypto.webcrypto,Date:Clock,console,AbortController,URL,
    navigator:{userAgent:'Chrome'},setTimeout,clearTimeout,setInterval:()=>1,clearInterval:()=>{},
    fetch:async()=>({ok:false,status:503}),importScripts:file=>vm.runInContext(read(file),context)});
  vm.runInContext(read('background.js'),context);
  return msg=>new Promise((resolve,reject)=>{
    const timeout=setTimeout(()=>reject(Error('worker did not respond')),5000);
    listener.message(msg,{tab},res=>{clearTimeout(timeout);resolve(res);});
  });
}
test('real worker code persists pending deliveries across restart and retries only failed events',async()=>{
  const shared={now:100000,local:{enabled:true,notifyDesktop:true,soundEnabled:false,notifyResponseDone:true},session:{},attempts:[],fail:new Set(['vb-b'])};
  let send=worker(shared);
  const snapshot={watcherId:'watcher',watcherStartedAt:1,seq:1,route:'/chat/a',turnId:'turn',phase:'approval',
    timestamp:shared.now,quietMs:9999,sawStreaming:true,approvals:[{id:'a',snippet:'one'},{id:'b',snippet:'two'}],platform:'Gemini',title:'Fixture'};
  assert.equal((await send({type:'WATCH_STATE',snapshot})).ok,true);
  assert.equal(shared.session['vbWatch:7'].events.a.status,'delivered');
  assert.equal(shared.session['vbWatch:7'].events.b.status,'pending');
  shared.now+=2500;shared.fail.clear();send=worker(shared);
  assert.equal((await send({type:'WATCH_STATE',snapshot:{...snapshot,seq:2,timestamp:shared.now}})).ok,true);
  assert.deepEqual(shared.attempts,['vb-a','vb-b','vb-b']);
  assert.equal(shared.session['vbWatch:7'].events.b.status,'delivered');
  assert.equal((await send({type:'WATCH_STATE',snapshot:{...snapshot,seq:2,timestamp:shared.now}})).stale,true);
  assert.equal(shared.attempts.length,3);
});
