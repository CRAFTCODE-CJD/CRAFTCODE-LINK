'use strict';
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {BrowserWindow,session}=require('electron');
const language=require('../native-language.cjs');

const local=name=>pathToFileURL(path.join(__dirname,name)).href;
const page=local('board.html');
let partition;
function isolated(){
  if(partition)return partition;
  const s=session.fromPartition('link-board-view',{cache:false});
  if(s.isPersistent())throw Error('Isolation unavailable');
  const allow=new Map([[page,'mainFrame'],[local('board.css'),'stylesheet'],[local('board.js'),'script']]);
  s.webRequest.onBeforeRequest((request,reply)=>reply({cancel:!allow.has(request.url)||allow.get(request.url)!==request.resourceType}));
  s.setPermissionCheckHandler(()=>false);
  s.setPermissionRequestHandler((_wc,_permission,reply)=>reply(false));
  s.setDisplayMediaRequestHandler((_request,reply)=>reply(null));
  s.on('will-download',event=>event.preventDefault());
  partition=s;
  return s;
}
function foreground(win){
  return !!win&&!win.isDestroyed()&&win.isVisible()&&!win.isMinimized()&&win.isFocused()&&
    !win.webContents.isDestroyed()&&win.webContents.isFocused();
}
// Never accept an IPC-provided window ID, URL, frame handle or system event.
// A local click in LINK is the only way to create a board window.
function showBoard(parent,{message,invalidate}){
  if(!foreground(parent))return null;
  const main=parent.webContents,origin=main.mainFrame;
  const win=new BrowserWindow({parent,show:false,width:780,height:586,minWidth:540,minHeight:480,
    title:language.tr('Доска помощи'),backgroundColor:'#111a23',autoHideMenuBar:true,fullscreenable:false,
    webPreferences:{session:isolated(),preload:path.join(__dirname,'board-preload.cjs'),
      nodeIntegration:false,contextIsolation:true,webSecurity:true,sandbox:true,devTools:false,spellcheck:false}});
  const wc=win.webContents;
  let frame=null,destroyed=false,opened=false;
  const subscriptions=[];
  const on=(emitter,event,fn)=>{
    emitter.on(event,fn);subscriptions.push(()=>emitter.removeListener(event,fn));
  };
  const cancel=()=>{if(!destroyed)invalidate();};
  function close(){
    if(destroyed)return;
    destroyed=true;
    for(const unsubscribe of subscriptions.splice(0))unsubscribe();
    // Revoke and detach synchronously. Destroying the HWND inside a native
    // blur/minimize callback can crash Electron during Windows focus transfer.
    setImmediate(()=>{if(!win.isDestroyed())win.destroy();});
  }
  function live(){
    return !destroyed&&frame&&!frame.detached&&!win.isDestroyed()&&!wc.isDestroyed()&&
      !parent.isDestroyed()&&!main.isDestroyed()&&parent.isVisible()&&!parent.isMinimized()&&
      main.mainFrame===origin&&!origin.detached&&wc.mainFrame===frame&&wc.getURL()===page&&frame.url===page;
  }
  function focused(){return !!(live()&&foreground(win));}
  function start(){
    // Focus can arrive after loadURL resolves. A renderer lost during this
    // queued callback is no longer covered by the load promise's catch.
    try{
      if(opened||!focused())return;
      opened=true;
      frame.send('board-start');
    }catch{cancel();}
  }
  const deny=e=>{e.preventDefault();cancel();};
  try{
    win.removeMenu();
    wc.setWindowOpenHandler(()=>({action:'deny'}));
    for(const name of ['will-navigate','will-frame-navigate','will-attach-webview'])on(wc,name,deny);
    for(const target of [win,parent]){
      for(const name of ['close','closed','hide','minimize'])on(target,name,cancel);
    }
    for(const target of [wc,main]){
      for(const name of ['destroyed','render-process-gone','unresponsive'])on(target,name,cancel);
    }
    // A brief trip to another application during loading invalidates the
    // invitation. After binding the frame, show() itself blurs the parent.
    for(const target of [parent,main])on(target,'blur',()=>{if(!frame)cancel();});
    on(main,'did-start-navigation',cancel);
    on(wc,'did-start-navigation',()=>{if(frame)cancel();});
    on(wc,'preload-error',cancel);
    on(win,'blur',cancel);
    on(wc,'blur',()=>{if(opened)cancel();});
    on(win,'focus',()=>queueMicrotask(start));
    on(wc,'focus',()=>queueMicrotask(start));
    on(wc.ipc,'board-action',(event,op,revision,...args)=>{
      if(!opened||event.sender!==wc||event.senderFrame!==frame||!focused())return cancel();
      message(op,revision,...args);
    });
    win.loadURL(page).then(()=>{
      if(destroyed)return;
      frame=wc.mainFrame;
      // Do not steal focus if the user moved to a game during the load.
      if(!foreground(parent)||!live())return cancel();
      win.show();
      start();
    }).catch(cancel);
  }catch{close();throw Error('Board unavailable');}
  return {focused,close,paint(state){if(focused())frame.send('board-state',state);else cancel();}};
}
module.exports={showBoard,foreground};
