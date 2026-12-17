'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createDesktopNotifier } = require('./desktop-notifier');
function fakeElectron(mode) {
  const ipcMain = new EventEmitter();
  const messages = [];
  class BrowserWindow extends EventEmitter {
    constructor() { super(); this.webContents = new EventEmitter(); this.visible = false; this.dead = false;
      this.webContents.send = (name, payload) => {
        messages.push({name, payload});
        if (name === 'toast:show' && mode === 'ack') setTimeout(() => {
          ipcMain.emit('toast:resize', {sender:this.webContents}, 100);
          ipcMain.emit('toast:rendered', {sender:this.webContents}, {id:payload.id,soundStatus:'scheduled'});
        }, 10);
      };
    }
    loadFile() {
      if(mode === 'fail') return Promise.reject(Error('load failed'));
      setImmediate(() => this.webContents.emit('did-finish-load'));
      return Promise.resolve();
    }
    isDestroyed(){return this.dead;} isVisible(){return this.visible;}
    showInactive(){this.visible=true;} hide(){this.visible=false;} setBounds(){} setIgnoreMouseEvents(){}
    setAlwaysOnTop(){} setVisibleOnAllWorkspaces(){} moveTop(){} blur(){}
    destroy(){this.dead=true;this.emit('closed');}
  }
  return {ipcMain, BrowserWindow, messages, screen:{getPrimaryDisplay:()=>({workArea:{x:0,y:0,width:1280,height:720}})}};
}
async function setup(mode) {
  const electron = fakeElectron(mode);
  const notifier = createDesktopNotifier({electron, port:0});
  const {port} = await notifier.start(0);
  const post = (body) => fetch('http://127.0.0.1:'+port+'/notify',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)}).then(r=>r.json());
  return {notifier,electron,post};
}
test('HTTP success waits for renderer confirmation and retries deduplicate', async () => {
  const {notifier,electron,post}=await setup('ack');
  try {
    const [a,b]=await Promise.all([post({eventId:'stable'}),post({eventId:'stable'})]);
    assert.equal(a.rendered,true); assert.equal(a.soundStatus,'scheduled'); assert.equal(a.id,b.id);
    assert.equal(electron.messages.filter(m=>m.name==='toast:show').length,1);
    const c=await post({eventId:'second'});
    assert.notEqual(c.id,a.id);
  } finally {await notifier.destroy();}
});
test('renderer load failure is explicit and not a successful desktop delivery',async()=>{
  const {notifier,post}=await setup('fail');
  try {const a=await post({eventId:'fail'});assert.equal(a.ok,false);assert.equal(a.rendered,false);assert.equal(a.error,'renderer-unavailable');}
  finally {await notifier.destroy();}
});
test('renderer timeout is explicit and dismisses the unconfirmed toast',async()=>{
  const {notifier,electron,post}=await setup('timeout');
  try {const a=await post({eventId:'timeout'});assert.equal(a.ok,false);assert.equal(a.error,'renderer-ack-timeout');assert.ok(electron.messages.some(m=>m.name==='toast:dismiss'));}
  finally {await notifier.destroy();}
});
