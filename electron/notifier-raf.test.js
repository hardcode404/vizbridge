'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const vm=require('node:vm');
const fs=require('node:fs');
const path=require('node:path');
const source=fs.readFileSync(path.join(__dirname,'../chrome-extension/keep-alive-raf.js'),'utf8');
test('foreground-scheduled RAF is flushed after tab hides; cancellation within a batch works',()=>{
  const events={}, docEvents={}, native=new Map();let id=0;
  const document={hidden:false,addEventListener:(n,cb)=>docEvents[n]=cb};
  const window={requestAnimationFrame:cb=>{native.set(++id,cb);return id;},cancelAnimationFrame:i=>native.delete(i),
    addEventListener:(n,cb)=>events[n]=cb};
  vm.runInNewContext(source,{window,document,performance:{now:()=>20},Date,setTimeout:()=>1,clearTimeout:()=>{}});
  const observed=[];
  let second;
  window.requestAnimationFrame(()=>{observed.push(1);window.cancelAnimationFrame(second);});
  second=window.requestAnimationFrame(()=>observed.push(2));
  assert.equal(native.size,2);
  document.hidden=true; docEvents.visibilitychange(); events.__vb_flush_raf();
  assert.deepEqual(observed,[1]); assert.equal(native.size,0);
});
