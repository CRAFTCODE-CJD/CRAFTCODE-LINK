'use strict';
const path=require('node:path'),fs=require('node:fs'),os=require('node:os');
const {app,desktopCapturer,session,BrowserWindow,dialog,Notification,Tray,screen,nativeImage}=require('electron');
const {createCaptureScene}=require('./capture-source-scene.cjs');
const profileRoot=process.env.QA_CAPTURE_PROFILE,entry=process.env.QA_CAPTURE_ENTRY,mode=process.env.QA_CAPTURE_MODE;
if(!profileRoot||!entry||!['native','canvas'].includes(mode)||!['host','viewer'].includes(path.basename(profileRoot)))throw Error('Use capture-source-desktop.cjs');
const actual=fs.realpathSync(profileRoot),parent=fs.realpathSync(path.dirname(actual));
if(path.dirname(parent)!==fs.realpathSync(os.tmpdir())||!path.basename(parent).startsWith('link-capture-source-'))throw Error('Require a fresh isolated fixture profile');
app.setPath('appData',actual);
const downloads=path.join(actual,'downloads');fs.mkdirSync(downloads);app.setPath('downloads',downloads);
dialog.showErrorBox=(title,message)=>process.stderr.write(title+' '+message+'\n');
Notification.isSupported=()=>false;Tray.prototype.displayBalloon=()=>{};
const title='LINK neutral capture QA source';
let source=null,sourceId=null;
// Normal LINK/test windows stay nonintrusive. Only the generated source may
// appear on-screen, without focus; no existing user window is manipulated.
app.on('browser-window-created',(_event,win)=>{win.show=()=>{};win.showInactive=()=>{};});
const nativeSources=desktopCapturer.getSources.bind(desktopCapturer);
desktopCapturer.getSources=async options=>{
  if(!options?.types?.includes('window')||!sourceId)return [];
  if(mode==='canvas')return [{id:sourceId,name:title,thumbnail:nativeImage.createEmpty()}];
  if(!source||source.isDestroyed()||source.getMediaSourceId()!==sourceId)return [];
  // Window metadata only: do not request thumbnail/icon capture of any other
  // window and never enumerate screens. Only the exact fixture ID leaves main.
  const list=await nativeSources({types:['window'],thumbnailSize:{width:0,height:0},fetchWindowIcons:false});
  return list.filter(item=>item.id===sourceId).map(item=>({...item,name:title}));
};
app.whenReady().then(()=>{
  const original=session.defaultSession.setDisplayMediaRequestHandler.bind(session.defaultSession);
  session.defaultSession.setDisplayMediaRequestHandler=(handler,options)=>{globalThis.qaDisplayRequest=handler;return original(handler,options);};
});
globalThis.qaCreateCaptureSource=async()=>{
  if(path.basename(actual)!=='host')throw Error('Only host owns test source');
  if(sourceId)throw Error('Fixture source already exists');
  // Null HWND cannot alias a live desktop window if the synthetic renderer
  // hook is unexpectedly unavailable. Canvas mode consumes the grant itself.
  if(mode==='canvas'){sourceId='window:0:0';return {targetWidth:2560,targetHeight:1440};}
  const display=screen.getPrimaryDisplay(),scale=display.scaleFactor;
  const {width:physicalWidth,height:physicalHeight}=display.size;
  const width=Math.min(display.workArea.width,Math.floor(2560/scale));
  const height=Math.min(display.workArea.height,Math.floor(1440/scale));
  source=new BrowserWindow({title,width,height,useContentSize:true,frame:false,resizable:false,show:false,
    x:display.workArea.x,y:display.workArea.y,skipTaskbar:true,focusable:false,
    webPreferences:{sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false,partition:'qa-capture-source'}});
  sourceId=source.getMediaSourceId();
  const html=`<!doctype html><meta charset="utf-8"><title>${title}</title><style>body{margin:0;overflow:hidden;background:#171d21}</style><script>window.addEventListener('DOMContentLoaded',()=>{window.qaScene=(${createCaptureScene.toString()})({width:Math.round(innerWidth*devicePixelRatio),height:Math.round(innerHeight*devicePixelRatio),visible:true})});</script>`;
  await source.loadURL('data:text/html;charset=utf-8,'+encodeURIComponent(html));
  BrowserWindow.prototype.showInactive.call(source);
  const counter=await source.webContents.executeJavaScript('qaScene.counter()');
  return {displayWidth:Math.round(physicalWidth*scale),displayHeight:Math.round(physicalHeight*scale),
    targetWidth:counter.width,targetHeight:counter.height,scale};
};
globalThis.qaCaptureCounter=()=>source?.webContents.executeJavaScript('qaScene.counter()');
globalThis.qaCloseCaptureSource=()=>{sourceId=null;if(source&&!source.isDestroyed())source.destroy();source=null;};
require(entry);
