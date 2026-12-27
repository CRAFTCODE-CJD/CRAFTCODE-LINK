'use strict';
// A synthetic viewport in a never-shown Electron window. No capture, game,
// emulated input, real room, contacts or machine-wide settings.
const {app,BrowserWindow,screen}=require('electron');
const {cursorWindow}=require('../src/play/cursor.cjs');
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
// Run via Node so Chromium releases every cache handle before removal.
if(!process.versions.electron){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'link-cursor-view-'));
  try{
    require('node:child_process').execFileSync(require('electron'),[__filename],{
      env:{...process.env,LINK_CURSOR_QA:dir},windowsHide:true,stdio:'inherit',timeout:20000
    });
  }finally{
    assert.equal(path.dirname(fs.realpathSync(dir)),fs.realpathSync(os.tmpdir()));
    assert(path.basename(dir).startsWith('link-cursor-view-')&&!fs.lstatSync(dir).isSymbolicLink());
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:5});
  }
  return;
}
const dir=process.env.LINK_CURSOR_QA;
assert(dir&&path.dirname(dir)===path.resolve(os.tmpdir())&&path.basename(dir).startsWith('link-cursor-view-'));
assert(!fs.lstatSync(dir).isSymbolicLink()&&!fs.readdirSync(dir).length);
app.setPath('userData',dir);
app.setPath('sessionData',dir);
app.on('window-all-closed',()=>{});
let win,done,ignore;
const ready=new Promise(resolve=>{done=resolve;});
class Hidden extends BrowserWindow{
  constructor(opts){
    super(opts);win=this;
    assert.equal(opts.show,false);
    const ignoreMouse=this.setIgnoreMouseEvents.bind(this);
    this.setIgnoreMouseEvents=value=>{ignore=value;ignoreMouse(value);};
    this.showInactive=()=>done();
  }
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
app.whenReady().then(async()=>{
  const dot=cursorWindow({BrowserWindow:Hidden,screen,area:()=>[150,100,760,500]});
  try{
    dot.move({x:33000,y:32767,name:'Demo'});
    await Promise.race([ready,sleep(6000)]);
    assert(win&&!win.isDestroyed()&&!win.isVisible()&&!win.isFocused()&&ignore);
    const result=await win.webContents.executeJavaScript(`({
      caption:document.querySelector('b').textContent,
      painted:getComputedStyle(document.querySelector('svg')).fill,
      interactive:getComputedStyle(document.querySelector('.link-dot')).pointerEvents,
      hasNode:typeof require!=='undefined'
    })`);
    assert.deepEqual(result,{caption:'Demo',painted:'rgb(96, 242, 210)',interactive:'none',hasNode:false});
    dot.move({x:65535,y:65535,name:''});
    await sleep(100);
    assert.equal(await win.webContents.executeJavaScript("document.querySelector('b').textContent"),'');
    dot.close();assert(win.isDestroyed());
    console.log('PASS | hidden isolated cursor, real Electron sandbox, position, label, cleanup');
  }finally{dot.close();}
  await checkHiddenOverlay();
}).then(()=>app.exit(0),err=>{console.error(err.message);app.exit(1);});


// Exercise the real sandboxed preload and frozen IPC model. The injected
// display watcher reports only a synthetic window, never a user's game.
async function checkHiddenOverlay(){
  const {createOverlay}=require('../src/play/overlay.cjs');
  let panel,show,signal,closed=0;
  const shown=new Promise(resolve=>show=resolve);
  class Panel extends BrowserWindow{
    constructor(opts){
      assert(!opts.show&&!opts.focusable);
      super(opts);panel=this;
      this.showInactive=()=>show(true);
    }
  }
  const listeners=['display-removed','display-metrics-changed'];
  const count=()=>listeners.map(name=>screen.listenerCount(name));
  const before=count(),row={peer:'demo',channel:'one',gameRole:'host',phase:'active',
    grant:'demo-seat',slot:2,mode:'actions',responseMs:32};
  const controls=createOverlay({
    lobby:{roster:()=>({names:new Map([['demo','Demo']]),friends:[],canInvite:false})},
    read:()=>({sharing:true,game:{phase:'local'},peers:[row]}),
    status:state=>{if(state==='unavailable')show(false);}
  },(_,fn)=>{signal=fn;return {close(){closed++;}};},{
    electron:{BrowserWindow:Panel,screen},probe:async()=>'turn'
  });
  try{
    signal('active',[150,100,760,500]);controls.toggle();
    assert(await Promise.race([shown,sleep(5000)]),'overlay did not load');
    assert(!panel.isVisible()&&!panel.isFocused()&&!panel.isFocusable());
    const wc=panel.webContents;
    // The main process sent the first roster, but IPC delivery and DOM
    // updates need not have completed when showInactive was requested.
    const rendered=await wc.executeJavaScript(`new Promise(resolve=>{
      const check=()=>document.querySelector('.row-title strong')?resolve(true):setTimeout(check,40);
      check();setTimeout(()=>resolve(false),2500);
    })`);
    assert(rendered,'missing test participant');
    const initial=await wc.executeJavaScript(`({
      ms:(window.testDelay=document.querySelector('.response-time'))?.textContent,
      bridge:typeof window.gamePanel?.subscribe,node:typeof require,
      participant:document.querySelector('.row-title strong')?.textContent
    })`);
    assert.equal(initial.bridge,'function');assert.equal(initial.node,'undefined');
    assert.equal(initial.participant,'Demo');assert.match(initial.ms,/^32\s/);
    row.responseMs=152;
    const updated=await wc.executeJavaScript(`new Promise(resolve=>{
      const check=()=>{
        if(window.testDelay.textContent.startsWith('152'))return resolve(
          window.testDelay===document.querySelector('.response-time')&&window.testDelay.dataset.quality==='slow');
        setTimeout(check,40);
      };check();setTimeout(()=>resolve(false),3000);
    })`);
    assert(updated,'latency must update the original row through the Electron bridge');
    assert(!panel.isVisible()&&!panel.isFocused());
    controls.toggle();assert(panel.isDestroyed());
  }finally{controls.close();}
  assert.deepEqual(count(),before);assert.equal(closed,1);
  console.log('PASS | hidden host panel, real Electron sandbox and preload, latency in place, cleanup');
}
