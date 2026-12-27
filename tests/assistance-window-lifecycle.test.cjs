'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {readFileSync}=require('node:fs');
const {dirname}=require('node:path');
const {runInNewContext}=require('node:vm');

// Exercise the real window coordinator with event emitters only. No desktop,
// foreground changes, navigation, IPC or Electron processes are involved.
function fixture(){
  const calls=[],frames=[],tasks=[];
  let release,child,board,invalidations=0;
  const loading=new Promise(resolve=>{release=resolve;});
  class Window extends EventEmitter{
    constructor({parent}={}){
      super();
      this.focused=this.visible=!parent;
      this.webContents=Object.assign(new EventEmitter(),{
        ipc:new EventEmitter(),isDestroyed:()=>!!this.destroyed,isFocused:()=>this.focused,
        setWindowOpenHandler(){},getURL:()=>this.url,
        mainFrame:{send:(...args)=>frames.push(args)}
      });
      if(parent)child=this;
    }
    isDestroyed(){return !!this.destroyed;}
    isFocused(){return this.focused;}
    isVisible(){return this.visible;}
    isMinimized(){return false;}
    removeMenu(){}
    loadURL(url){this.url=this.webContents.mainFrame.url=url;return loading;}
    show(){
      parent.focused=false;
      parent.emit('blur');parent.webContents.emit('blur');
      this.visible=this.focused=true;
    }
    destroy(){this.destroyed=true;}
  }
  const parent=new Window(),module={};
  const partition=Object.assign(new EventEmitter(),{
    isPersistent:()=>false,webRequest:{onBeforeRequest(){}},setPermissionCheckHandler(){},
    setPermissionRequestHandler(){},setDisplayMediaRequestHandler(){}
  });
  const filename=require.resolve('../src/assistance/window.cjs');
  runInNewContext(readFileSync(filename,'utf8'),{
    module,__dirname:dirname(filename),setImmediate,queueMicrotask:fn=>tasks.push(fn),
    require(name){
      if(name==='electron')return {BrowserWindow:Window,session:{fromPartition:()=>partition}};
      if(name==='../native-language.cjs')return {tr:s=>s};
      return require(name);
    }
  });
  board=module.exports.showBoard(parent,{
    invalidate(){invalidations++;board.close();},
    message:(...args)=>calls.push(args)
  });
  const wc=child.webContents;
  const send=()=>wc.ipc.emit('board-action',{sender:wc,senderFrame:wc.mainFrame},'ready',0);
  return {board,parent,child,wc,frames,calls,send,tasks,invalidations:()=>invalidations,
    async load(){release();await loading;await Promise.resolve();}};
}

test('briefly leaving LINK during board load cancels even if focus has returned',async()=>{
  for(const name of ['parent','webContents']){
    const f=fixture(),emitter=name==='parent'?f.parent:f.parent.webContents;
    f.parent.focused=false;emitter.emit('blur');f.parent.focused=true;
    await f.load();f.send();
    assert.equal(f.invalidations(),1,name);
    assert.equal(f.child.visible,false);
    assert.deepEqual(f.frames,[]);assert.deepEqual(f.calls,[]);
  }
});

test('a late focus notification cannot throw if its renderer is lost before board-start',async()=>{
  const f=fixture();
  f.child.show=()=>{f.child.visible=true;};
  await f.load();
  f.wc.mainFrame.send=()=>{throw Error('detached frame');};
  f.child.focused=true;f.child.emit('focus');f.wc.emit('focus');
  for(const task of f.tasks)task();
  assert.equal(f.invalidations(),1);
  assert.equal(f.board.focused(),false);
  assert.deepEqual(f.calls,[]);
});

for(const event of ['close','closed','unresponsive','render-process-gone','destroyed','hide','minimize','blur']){
  test('window coordinator revokes before deferred destruction on '+event,async()=>{
    for(const side of event==='blur'?['child']:['parent','child']){
      const f=fixture(),win=f[side];
      await f.load();
      assert.equal(f.invalidations(),0,'normal parent to board focus transfer');
      assert.equal(f.board.focused(),true);
      assert.deepEqual(f.frames,[['board-start']]);
      f.send();
      assert.deepEqual(f.calls,[['ready',0]]);
      const emitter=['unresponsive','render-process-gone','destroyed'].includes(event)?win.webContents:win;
      emitter.emit(event);
      f.send();f.board.paint({});
      assert.equal(f.invalidations(),1,side);
      assert.equal(f.board.focused(),false);
      assert.equal(f.wc.ipc.listenerCount('board-action'),0);
      assert.deepEqual(f.calls,[['ready',0]]);
      assert.deepEqual(f.frames,[['board-start']]);
      assert.equal(f.child.isDestroyed(),false);
      await new Promise(resolve=>setImmediate(resolve));
      assert.equal(f.child.isDestroyed(),true);
      assert.equal(f.parent.isDestroyed(),false);
      assert.deepEqual(f.parent.eventNames(),[]);
      assert.deepEqual(f.parent.webContents.eventNames(),[]);
    }
  });
}
