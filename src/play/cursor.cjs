'use strict';
const path=require('node:path');

// This window is a display surface only. It never accepts commands or focus.
// Reuse it across moves. Hide it on idle and destroy it with the active turn.
function cursorWindow({BrowserWindow,screen,area}){
  let win=null,ready=false,point=null,timer,lastBounds='';
  function clear(){
    clearTimeout(timer);
    point=null;lastBounds='';
    if(win&&!win.isDestroyed())win.hide();
  }
  function close(){
    clear();ready=false;
    const old=win;win=null;
    if(old&&!old.isDestroyed())old.destroy();
  }
  function paint(){
    const rect=area();
    if(!rect||!point)return clear();
    if(!ready||!win||win.isDestroyed())return;
    const [x,y,width,height]=rect;
    const r=screen.screenToDipRect(null,{x,y,width,height});
    if(r.width<24||r.height<24)return clear();
    // Bound the transparent surface to the cursor and caption, even at 4K.
    const w=Math.min(r.width,176),h=Math.min(r.height,56);
    const dx=Math.round(point.x*(r.width-1)/65535),dy=Math.round(point.y*(r.height-1)/65535);
    const left=Math.max(0,Math.min(r.width-w,dx-2)),top=Math.max(0,Math.min(r.height-h,dy-2));
    const box={x:r.x+left,y:r.y+top,width:w,height:h};
    const key=JSON.stringify(box);
    if(key!==lastBounds){win.setBounds(box);lastBounds=key;}
    win.webContents.send('cursor-dot',{x:dx-left,y:dy-top,name:point.name});
    if(!win.isVisible())win.showInactive();
  }
  function move(value){
    if(!value||!area())return clear();
    point=value;
    clearTimeout(timer);timer=setTimeout(clear,1600);timer.unref?.();
    if(win)return paint();
    const current=new BrowserWindow({width:176,height:56,show:false,focusable:false,frame:false,resizable:false,
      minimizable:false,maximizable:false,fullscreenable:false,alwaysOnTop:true,skipTaskbar:true,
      transparent:true,hasShadow:false,backgroundColor:'#00000000',title:'LINK · Cursor',
      webPreferences:{partition:'link-play-cursor',preload:path.join(__dirname,'cursor-preload.cjs'),
        sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,devTools:false}});
    win=current;
    const wc=current.webContents;
    const retire=()=>{if(current===win)close();};
    try{
      current.setContentProtection(true);
      current.setIgnoreMouseEvents(true);
      current.setAlwaysOnTop(true,'pop-up-menu');
      wc.session.setPermissionRequestHandler((_w,_p,reply)=>reply(false));
      wc.session.setPermissionCheckHandler(()=>false);
      wc.setWindowOpenHandler(()=>({action:'deny'}));
      for(const event of ['will-navigate','will-frame-navigate','will-attach-webview'])wc.on(event,e=>e.preventDefault());
      current.once('closed',retire);
      current.once('unresponsive',retire);
      wc.once('render-process-gone',retire);
      current.loadFile(path.join(__dirname,'cursor.html')).then(()=>{
        if(current!==win||current.isDestroyed())return;
        ready=true;paint();
      }).catch(retire);
    }catch{retire();}
  }
  return {move,clear,close};
}
module.exports={cursorWindow};
