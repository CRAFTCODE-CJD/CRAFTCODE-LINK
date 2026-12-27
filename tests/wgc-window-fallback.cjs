'use strict';
// Build the fixture as in wgc-startup-windows.cjs. Use a fresh, empty,
// disposable directory for both LINK_WGC_QA and Electron --user-data-dir.
// A single hidden consumer and our own Win32 test process. No screen source,
// audio, input device, preview, recording, window title or external network.
const assert=require('node:assert/strict');
const path=require('node:path');
const {game}=require('./play-windows.cjs');
const {attempt}=require('./wgc-startup-windows.cjs');
const {inspectSources,identical}=require('../src/window-sources.cjs');
const {app,session,desktopCapturer,BrowserWindow}=require('electron');

async function consume(){
  const stream=await navigator.mediaDevices.getDisplayMedia({video:true,audio:false});
  const track=stream.getVideoTracks()[0];
  let reader,timer;
  try{
    if(stream.getAudioTracks().length)throw Error('audio');
    reader=new MediaStreamTrackProcessor({track}).readable.getReader();
    const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout')),3300);});
    const result=[];
    for(let i=0;i<3;i++){
      const {value}=await Promise.race([reader.read(),timeout]);
      if(!value)break;
      try{result.push([value.displayWidth,value.displayHeight]);}finally{value.close();}
    }
    return result;
  }finally{
    clearTimeout(timer);
    track.stop();
    if(reader)await reader.cancel().catch(()=>{});
  }
}

async function run(){
  assert(process.env.LINK_WGC_QA&&app.getPath('userData')===process.env.LINK_WGC_QA);
  const ses=session.fromPartition('link-wgc-qa',{cache:false});
  assert(!ses.isPersistent());
  ses.webRequest.onBeforeRequest((request,reply)=>reply({cancel:!request.url.startsWith('file:')}));
  const win=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,webPreferences:{
    session:ses,sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false,devTools:false}});
  const wc=win.webContents;
  let pending=null,shown=false;
  for(const name of ['show','focus'])win.on(name,()=>{shown=true;});
  wc.setWindowOpenHandler(()=>({action:'deny'}));
  wc.on('will-navigate',event=>event.preventDefault());
  ses.setPermissionCheckHandler((web,perm)=>web===wc&&perm==='display-capture');
  ses.setPermissionRequestHandler((web,perm,cb)=>cb(web===wc&&perm==='display-capture'));
  ses.setDisplayMediaRequestHandler(async(req,reply)=>{
    const g=pending;pending=null;
    if(!g||req.frame!==wc.mainFrame||req.audioRequested||!req.videoRequested)return reply(null);
    const id='window:'+g.target.window+':0';
    let selected=null;
    try{
      const sources=await desktopCapturer.getSources({types:['window'],thumbnailSize:{width:0,height:0},fetchWindowIcons:false});
      const source=sources.find(s=>s.id===id);
      const owner=source&&(await inspectSources([id],new Set())).get(id);
      if(identical(owner,g.target)&&owner.process===g.child.pid&&g.child.exitCode===null&&
         req.frame===wc.mainFrame&&wgc.idle())selected={video:source};
    }catch{}
    reply(selected);
  });
  const wgc=require('../bin/link-wgc.node');
  process.env.LINK_QA_PLAY_BACKGROUND='1';
  process.env.LINK_QA_PLAY_QHD='1';
  process.env.LINK_QA_PLAY_MOTION='1';
  try{
    await win.loadFile(path.join(__dirname,'wgc-window-fallback.html'));
    if(process.env.LINK_QA_PLAY_FRAME==='1'){
      process.env.LINK_QA_PLAY_RESIZE='1';
      for(const framed of ['1','0']){
        process.env.LINK_QA_PLAY_WINDOWED=framed;
        process.env.LINK_QA_PLAY_APPWINDOW='1';
        const g=await game();
        try{
          g.child.stdin.write('frame\n');
          const visible=(await g.expect(/^frame \d+ \d+$/)).split(' ').slice(-2).map(Number);
          g.child.stdin.write('surface\n');
          const client=(await g.expect(/^surface 1 0 \d+ \d+$/)).split(' ').slice(-2).map(Number);
          pending=g;
          const frames=await wc.executeJavaScript('('+consume.toString()+')()',true);
          console.log('WINDOW',JSON.stringify({framed,client,visible,frames}));
          assert.equal(frames.length,3);
          // Some video encoders round odd dimensions by one pixel.
          assert(frames.every(([w,h])=>Math.abs(w-visible[0])<=1&&Math.abs(h-visible[1])<=1));
        }finally{pending=null;await g.close();}
      }
      assert(!shown&&!win.isVisible()&&!win.isFocused());
      return;
    }
    const attempts=[];
    for(let i=0;i<6;i++){
      const g=await game();
      try{
        const info=await attempt(g,false,i%2===1,wgc,false);
        const row={restore:info.restore,native:info.frames,errors:info.errors,denied:info.denied};
        if(!info.frames&&!info.denied&&info.errors.length&&info.errors.every(([code])=>code==='80070057')&&wgc.idle()){
          pending=g;
          try{
            const frames=await wc.executeJavaScript('('+consume.toString()+')()',true);
            row.fallback=frames.length;row.size=frames[0];
            row.full=frames.length===3&&frames.every(([w,h])=>w===2560&&h===1440);
          }catch{row.failed=pending?'before selection':'source unavailable';}
        }
        row.ok=!!(info.frames>=3&&!info.late&&!info.beforeRestore&&!info.invalid&&!info.size&&!info.failed||row.full);
        console.log('WINDOW',JSON.stringify(row));attempts.push(row);
      }finally{pending=null;await g.close();}
    }
    assert(!shown&&!win.isVisible()&&!win.isFocused());
    assert(attempts.every(r=>r.ok));
  }finally{win.destroy();}
}
app.whenReady().then(run).then(()=>app.exit(0),error=>{
  console.error('Window QA failed',error.name,error.stack?.match(/wgc-window-fallback\.cjs:\d+:\d+/)?.[0]);
  app.exit(1);
});
