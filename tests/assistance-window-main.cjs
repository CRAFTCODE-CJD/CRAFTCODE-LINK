'use strict';
const {app,BrowserWindow,session}=require('electron');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const path=require('node:path');
const {pathToFileURL}=require('node:url');
const {trainingDocument}=require('../src/assistance/document.cjs');

const page=pathToFileURL(path.join(__dirname,'assistance-window.html')).href;
const windows=[];
function createWindow(ses){
  const win=new BrowserWindow({width:440,height:310,show:false,skipTaskbar:true,
    webPreferences:{session:ses,sandbox:true,contextIsolation:true,nodeIntegration:false,webSecurity:true,
      devTools:false,preload:path.join(__dirname,'assistance-window-preload.cjs')}});
  windows.push(win);
  win.removeMenu();
  win.webContents.setWindowOpenHandler(()=>({action:'deny'}));
  for(const name of ['will-navigate','will-frame-navigate','will-attach-webview'])
    win.webContents.on(name,event=>event.preventDefault());
  return win;
}

// Each probe travels over real, window-scoped IPC. Never use global input,
// executeJavaScript, a debugger or a connection to another process's UI.
async function probe(win,op='snapshot',revision){
  const wc=win.webContents;
  const result=once(wc.ipc,'qa-result',{signal:AbortSignal.timeout(2500)});
  wc.mainFrame.send('qa-probe',op,revision);
  const [event,data]=await result;
  assert(event.sender===wc&&event.senderFrame===wc.mainFrame&&event.senderFrame.url===page);
  return data;
}
async function focus(win){
  win.show();
  win.focus();
  for(let n=0;n<100;n++){
    if(win.isVisible()&&win.isFocused()&&win.webContents.isFocused())return;
    await delay(20);
  }
  throw Error('Native window focus unavailable');
}

async function run(){
  assert(process.env.LINK_ASSIST_QA&&app.getPath('userData')===process.env.LINK_ASSIST_QA);
  const ses=session.fromPartition('link-assistance-qa-'+randomUUID(),{cache:false});
  assert(!ses.isPersistent());
  ses.setPermissionCheckHandler(()=>false);
  ses.setPermissionRequestHandler((_wc,_permission,reply)=>reply(false));
  ses.setDisplayMediaRequestHandler((_request,reply)=>reply(null));
  ses.on('will-download',event=>event.preventDefault());
  ses.webRequest.onBeforeRequest((request,reply)=>reply({cancel:request.url!==page||request.resourceType!=='mainFrame'}));
  const win=createWindow(ses),other=createWindow(ses);
  await Promise.all([win.loadURL(page),other.loadURL(page)]);
  const wc=win.webContents,frame=wc.mainFrame;
  assert(wc!==other.webContents&&wc.getURL()===page&&other.webContents.getURL()===page);
  await focus(win);

  // Only the two windows and the IPC events are real. No network or real
  // sharing. Fixture identities, remote consent and peer packets stay here.
  const identity={session:Symbol(),owner:Symbol(),ownerDevice:Symbol(),peer:Symbol(),peerDevice:Symbol(),route:Symbol()};
  const {route}=identity;
  let closed=false,revision=0,request=null,grant=null,blurCount=0,deniedSender=0;
  const live=()=>!closed&&!win.isDestroyed()&&!wc.isDestroyed()&&!frame.detached&&
    win.webContents===wc&&wc.mainFrame===frame&&wc.getURL()===page&&frame.url===page;
  const focused=()=>live()&&win.isVisible()&&!win.isMinimized()&&win.isFocused()&&wc.isFocused();
  const {owner,receiver}=trainingDocument(()=>({
    ...identity,...owner.selection,kind:'window',role:'owner',authenticated:true,trusted:true,
    sharing:true,focused:focused(),peerFocused:true,sensitive:false,system:false
  }),cancel=>{
    function invalidate(){
      cancel();
      paint();
    }
    function blur(){blurCount++;invalidate();}
    function dispose(){
      closed=true;
      request=grant=null;
      owner.dispose();
    }
    const subscriptions=[[win,'blur',blur],[win,'hide',invalidate],[win,'minimize',invalidate],
      [win,'closed',dispose],[wc,'did-start-navigation',dispose],[wc,'render-process-gone',dispose],
      [wc,'destroyed',dispose]];
    for(const [target,event,fn] of subscriptions)target.on(event,fn);
    return ()=>{for(const [target,event,fn] of subscriptions)target.off(event,fn);};
  });
  function paint(){
    const {phase,input}=owner.state();
    assert.equal(input,false);
    if(phase==='idle')request=grant=null;
    if(live())frame.send('qa-view',phase,++revision,owner.viewLocal());
  }
  function localChoice(event,...args){
    if(!live())return false;
    if(event.sender!==wc||event.senderFrame!==frame||event.senderFrame.url!==page){
      deniedSender++;
      return false;
    }
    const [op,version]=args;
    if(!focused()||args.length!==2||version!==revision)return false;
    if(op==='request'){
      const id=owner.requestLocal(route);
      if(!id)return false;
      request=id;
    }else if(op==='confirm'){
      const issued=owner.confirmLocal(request);
      if(!issued)return false;
      grant=issued;
    }else if(op==='stop')owner.stop();
    else return false;
    paint();
    return true;
  }
  // Bind the same handler to the decoy on purpose. The sender check must
  // reject it even with the correct URL and current view revision.
  for(const w of windows)w.webContents.ipc.handle('qa-choice',localChoice);
  const attack=async op=>{
    const before=deniedSender;
    assert.equal((await probe(other,op,revision)).accepted,false);
    assert.equal(deniedSender,before+1);
  };
  const choice=async op=>assert.equal((await probe(win,op)).accepted,true);
  const edit=(key,packet,source=route)=>{
    const ok=receiver.receive(source,key,packet);
    paint();
    return ok;
  };
  const fresh={accepted:null,revision:0,phase:'idle',lines:['LINK','',''],selected:-1,dot:[0,0,0]};
  try{
    paint();
    assert.deepEqual(await probe(other),fresh);
    await attack('request');
    await choice('request');
    const first=request;
    assert.equal((await probe(win,'confirm')).accepted,false);
    assert.equal(edit(first,'[1,"line",1]'),false);
    assert.equal(receiver.replyFromPeer(Symbol(),first,true),false);
    assert.equal(receiver.replyFromPeer(route,first,true),true);
    paint();
    await attack('confirm');
    assert.equal(edit(first,'[1,"line",1]'),false);
    const previousRevision=revision;
    await choice('confirm');
    const old=grant;
    assert(old&&old!==first);
    await attack('stop');
    assert.equal(edit(old,'[1,"line",1]',Symbol()),false);
    assert.equal(edit(old,'[1,"line",1]'),true);
    assert.equal(edit(old,'[2,"append","Demo LINK"]'),true);
    assert.equal(edit(old,'[3,"point",512,128]'),true);
    assert.deepEqual(await probe(win),{accepted:null,revision,phase:'agreed',
      lines:['LINK','Demo LINK',''],selected:1,dot:[512,128,10]});
    assert.deepEqual(await probe(other),fresh);

    const blurred=once(win,'blur',{signal:AbortSignal.timeout(2500)});
    await focus(other);
    assert(!focused());
    await blurred;
    assert(!win.isFocused()&&blurCount>0&&grant===null&&request===null);
    await attack('request');
    assert.equal((await probe(win,'request')).accepted,false);
    await focus(win);
    assert.deepEqual(await probe(win),{...fresh,revision});
    assert.equal(edit(old,'[4,"append","Late"]'),false);
    await choice('request');
    assert(request&&request!==first);
    assert.equal(receiver.replyFromPeer(route,first,true),false);
    assert.equal(receiver.replyFromPeer(route,request,true),true);
    paint();
    assert.equal((await probe(win,'confirm',previousRevision)).accepted,false);
    await choice('confirm');
    assert(grant&&grant!==old);
    assert.equal(edit(old,'[1,"line",0]'),false);
    assert.equal(edit(grant,'[1,"line",2]'),true);
    assert.equal(edit(grant,'[2,"key","Enter"]'),false);
    assert.deepEqual(await probe(win),{...fresh,revision});

    await choice('request');
    await choice('stop');
    assert.deepEqual(await probe(win),{...fresh,revision});
    await choice('request');
    assert.equal(receiver.replyFromPeer(route,request,true),true);
    paint();
    await choice('confirm');
    const last=grant;
    const loaded=once(wc,'did-finish-load',{signal:AbortSignal.timeout(4000)});
    wc.reload();
    await loaded;
    assert(closed&&grant===null);
    assert.equal(edit(last,'[1,"line",0]'),false);
    assert.equal((await probe(win,'request',revision)).accepted,false);
    assert.deepEqual(await probe(win),fresh);
    assert.deepEqual(await probe(other),fresh);
    console.log('PASS Electron · two native windows, same URL, rejected senders:',deniedSender,
      '· consent, edits, blur, reissue, stale choices, invalid command, stop, reload');
  }finally{
    owner.dispose();
    for(const w of windows)if(!w.isDestroyed())w.webContents.ipc.removeHandler('qa-choice');
  }
}

app.on('window-all-closed',()=>{});
async function finish(code){
  for(const win of windows)if(!win.isDestroyed())win.destroy();
  app.exit(code);
}
app.whenReady().then(run).then(()=>finish(0),error=>{
  console.error('Electron QA failed:',error.name,error.message,error.stack?.match(/assistance-window-main\.cjs:\d+:\d+/)?.[0]);
  return finish(1);
});
