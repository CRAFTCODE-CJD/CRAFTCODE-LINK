'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {readFileSync}=require('node:fs');
const {runInNewContext}=require('node:vm');

function preload(){
  const ipcRenderer=new EventEmitter(),sent=[],painted=[];
  ipcRenderer.send=(...args)=>sent.push(args);
  const window=new EventTarget(),document=new EventTarget();
  document.hidden=false;
  document.hasFocus=()=>true;
  const contextBridge={exposeInMainWorld(name,value){window[name]=value;}};
  const source=readFileSync(require.resolve('../src/assistance/board-preload.cjs'),'utf8');
  runInNewContext(source,{window,document,require(name){
    assert.equal(name,'electron');
    return {ipcRenderer,contextBridge};
  }});
  const api=window.linkBoard;
  function connect(){api.listen(s=>painted.push(s));api.send('ready',0);}
  return {api,sent,painted,connect,
    start:()=>ipcRenderer.emit('board-start'),
    paint:()=>ipcRenderer.emit('board-state',null,'revision'),
    hide(){document.hidden=true;document.dispatchEvent(new Event('visibilitychange'));},
    blur:()=>window.dispatchEvent(new Event('blur')),
    pagehide:()=>window.dispatchEvent(new Event('pagehide'))};
}

test('the initial empty Electron document never cancels a board on first navigation',()=>{
  const view=preload();
  view.pagehide();
  view.connect();view.start();view.paint();
  assert.deepEqual(view.sent,[]);
  assert.deepEqual(view.painted,[]);
});

test('pagehide after the view registers and before board-start cancels the invitation',()=>{
  const view=preload();
  view.connect();view.pagehide();view.start();view.paint();
  assert.deepEqual(view.sent,[['board-action','stop',0]]);
  assert.deepEqual(view.painted,[]);
});

test('the real board emits one stop on pagehide, blur or hiding and rejects subsequent edits',()=>{
  for(const reason of ['pagehide','blur','hide']){
    const view=preload();
    view.connect();view.start();view.paint();
    view.api.send('point',2,128,64);
    view[reason]();view.paint();
    view.api.send('append',3,'Stale');
    view.blur();view.pagehide();view.api.send('stop');
    assert.deepEqual(view.painted,['revision']);
    assert.deepEqual(view.sent,[
      ['board-action','ready',0],['board-action','point',2,128,64],['board-action','stop',0]
    ],reason);
  }
});
