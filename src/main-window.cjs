'use strict';
const path=require('node:path');
function create(appSession,build){
  const {app,BrowserWindow}=require('electron');
  build??=options=>new BrowserWindow(options);
  const area = require('electron').screen.getPrimaryDisplay().workAreaSize;
  // Headless or disconnected displays can temporarily report a 1 × 1 work area.
  const {width, height} = area.width >= 320 && area.height >= 240 ? area : {width:1440, height:940};
  return build({
    title: 'CRAFTCODE LINK',
    icon: path.join(__dirname,'renderer','assets',process.platform==='win32'?'craftlink.ico':'craftlink.png'),
    width: Math.min(1440, width),
    height: Math.min(940, height),
    minWidth: Math.min(800, width),
    minHeight: Math.min(560, height),
    backgroundColor: '#101312',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false,
      backgroundThrottling: false,
      devTools: !app.isPackaged,
      session: appSession,
    },
  });
}

// A renderer cannot release its own capabilities after a crash. Start every
// revocation synchronously, including camera prompts still awaiting consent.
// Keep the signed-in profile and approved downloads in the main process.
function releaseWindowSession({diagnostics,checks,chatLinks,clearCapture,shelf,direct,closeRoom,trayController}){
  const reset=[
    ()=>diagnostics?.boundary(null,'renderer'),
    ()=>checks.cancelAll(),()=>chatLinks?.close(),clearCapture,()=>shelf?.camera.reset(),
    ()=>direct?.camera?.reset(),()=>direct?.lanCamera.reset(),()=>direct?.endGame(),closeRoom,
    ()=>trayController?.endRing(),()=>trayController?.setCall(false,false),
    ()=>trayController?.setHtmlFullscreen(false),()=>trayController?.setNoticePolicy(false,false)
  ];
  return Promise.all(reset.map(async revoke=>revoke()));
}

// Keep one BrowserWindow and its session, trust checks, tray and IPC handlers.
// Only the main process can initiate a repair and choose the document to load.
function watchWindow({app,window,enabled,observe,release,load,confirm,restored,now=()=>performance.now()}){
  const wc=window.webContents;
  let phase='ready',generation=0,lastAttempt=-Infinity,slow=false,warning,deadline,prompt,waiting;
  const live=()=>phase!=='closed'&&enabled()&&!window.isDestroyed()&&!wc.isDestroyed();
  const visible=()=>window.isVisible()&&!window.isMinimized()&&window.isFocused();
  const record=(state,reason)=>observe({type:'window-recovery',state,reason});
  function dismiss(){
    waiting=null;
    const old=prompt;prompt=null;old?.controller.abort();
  }
  async function ask(kind){
    if(!live()||prompt||phase==='releasing'||phase==='loading')return;
    if(kind!=='manual'&&!visible()){waiting=kind;return;}
    waiting=null;
    const choice=prompt={kind,controller:new AbortController()};
    const {signal}=choice.controller;
    try{
      if(!await confirm(kind,signal)||signal.aborted||!live())return;
      record('manual');
      void recover(true);
    }catch{/* A closing native dialog never confirms a restart. */}
    finally{if(prompt===choice)prompt=null;}
  }
  function foreground(){if(waiting&&live()&&visible())void ask(waiting);}
  function unresponsive(){
    if(!live()||slow)return;
    slow=true;record('unresponsive');
    warning=setTimeout(()=>{if(slow&&phase==='ready')void ask('hang');},5000);
    warning.unref?.();
  }
  function responsive(){
    if(!live()||!slow)return;
    slow=false;clearTimeout(warning);record('responsive');
    if(waiting==='hang'||prompt?.kind==='hang')dismiss();
  }
  function failed(){
    phase='failed';clearTimeout(deadline);
    void ask('retry');
  }
  async function recover(manual){
    if(!live()||phase==='releasing')return;
    const attempt=++generation;
    const time=now(),repeat=!manual&&time-lastAttempt<60000;
    lastAttempt=time;
    dismiss();clearTimeout(warning);clearTimeout(deadline);slow=false;
    phase='releasing';
    // Revoke first, including on the last allowed automatic attempt.
    // A renderer stuck during a retry must not leave the tray unusable.
    deadline=setTimeout(()=>{
      if(live()&&generation===attempt){generation++;failed();}
    },15000);
    deadline.unref?.();
    try{
      await release();
      if(!live()||attempt!==generation)return;
      if(repeat)return failed();
      phase='loading';
      await load();
    }catch{
      if(live()&&generation===attempt)failed();
      return;
    }
    if(!live()||attempt!==generation)return;
    phase='ready';clearTimeout(deadline);
    if(!manual)restored();
  }
  function gone(_,details){
    if(!live()||details?.reason==='clean-exit')return;
    record('renderer',details?.reason);
    void recover(false);
  }
  function child(_,details){
    if(!live()||details?.type!=='GPU'||details.reason==='clean-exit')return;
    record('gpu',details.reason);
    // Chromium restarts the GPU process. Request a repaint without ending
    // a healthy call or requesting a new camera or capture permission.
    if(phase==='ready')try{wc.invalidate();}catch{}
  }
  const bindings=[[app,'child-process-gone',child],[wc,'render-process-gone',gone],
    [wc,'unresponsive',unresponsive],[wc,'responsive',responsive],[window,'focus',foreground],
    [window,'closed',close],[app,'before-quit',close]];
  function close(){
    generation++;phase='closed';clearTimeout(warning);clearTimeout(deadline);dismiss();
    for(const [emitter,event,fn] of bindings)emitter.removeListener(event,fn);
  }
  for(const [emitter,event,fn] of bindings)emitter.on(event,fn);
  return {request:()=>ask('manual'),get blocked(){return phase==='releasing'||phase==='failed';},
    async start(){
      try{await load();}
      catch(error){
        // A crash during first paint rejects the original load as well.
        // Only the replacement attempt owns the error in that case.
        if(!generation&&live())throw error;
      }
    }};
}
module.exports={create,watchWindow,releaseWindowSession};
