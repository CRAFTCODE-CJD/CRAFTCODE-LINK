'use strict';
const {contextBridge,ipcRenderer}=require('electron');

let ready=false,ended=false,paint=null;
function close(){
  if(ended)return;
  ended=true;
  paint=null;
  ipcRenderer.send('board-action','stop',0);
}
function focused(){
  return !document.hidden&&document.hasFocus();
}
window.addEventListener('blur',()=>{if(ready)close();});
// Electron can run this preload on the initial empty document. Its pagehide
// precedes board.html and must not cancel the invitation. The actual board
// registers its view before requesting the handshake, even before ready.
window.addEventListener('pagehide',()=>{
  if(ready||paint)close();
  else ended=true;
});
document.addEventListener('visibilitychange',()=>{if(ready&&document.hidden)close();});
ipcRenderer.on('board-state',(_event,state)=>{
  if(ended||!ready||!paint||!focused()){close();return;}
  paint(state);
});
contextBridge.exposeInMainWorld('linkBoard',{
  listen(fn){if(!paint&&!ended&&typeof fn==='function')paint=fn;},
  send(op,revision,...args){
    if(ended)return;
    if(op==='stop')return close();
    if(op==='ready'){
      if(!paint||ready||revision!==0||args.length)return;
      ipcRenderer.once('board-start',()=>{
        if(ended||!focused())return close();
        ready=true;
        ipcRenderer.send('board-action','ready',0);
      });
      return;
    }
    if(!ready||!focused())return close();
    if(['confirm','accept','line','point','append'].includes(op)&&Number.isSafeInteger(revision)&&
       args.length<=2&&args.every(v=>Number.isSafeInteger(v)||typeof v==='string'&&v.length<=64))
      ipcRenderer.send('board-action',op,revision,...args);
  }
});
