'use strict';
// Hidden QA only. No page script, input, focus emulation or network.
const {app,BaseWindow,WebContentsView,session,utilityProcess}=require('electron');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once,EventEmitter}=require('node:events');
const {pathToFileURL}=require('node:url');
const path=require('node:path');
const {documentChannel}=require('../src/assistance/channel.cjs');

const page=pathToFileURL(path.join(__dirname,'assistance-window.html')).href;
const fresh={accepted:null,revision:0,phase:'idle',lines:['LINK','',''],selected:-1,dot:[0,0,0]};
const wait=(source,event)=>once(source,event,{signal:AbortSignal.timeout(3500)});
function tab(win,ses){
  const view=new WebContentsView({webPreferences:{session:ses,sandbox:true,contextIsolation:true,
    nodeIntegration:false,webSecurity:true,devTools:false,preload:path.join(__dirname,'assistance-window-preload.cjs')}});
  win.contentView.addChildView(view);
  view.setBounds({x:0,y:0,width:440,height:310});
  const wc=view.webContents;
  wc.setWindowOpenHandler(()=>({action:'deny'}));
  for(const name of ['will-navigate','will-frame-navigate','will-attach-webview'])
    wc.on(name,event=>event.preventDefault());
  return view;
}
async function probe(wc,op='snapshot',revision){
  const result=wait(wc.ipc,'qa-result');
  wc.mainFrame.send('qa-probe',op,revision);
  const [event,data]=await result;
  assert(event.sender===wc&&event.senderFrame===wc.mainFrame&&wc.getURL()===page&&event.senderFrame.url===page);
  return data;
}

async function scenario(win,main,other,finish){
  const wc=main.webContents,decoy=other.webContents,frame=wc.mainFrame;
  assert(wc!==decoy&&wc.getURL()===page&&decoy.getURL()===page);
  const identity={session:Symbol(),owner:Symbol(),ownerDevice:Symbol(),peer:Symbol(),peerDevice:Symbol(),route:Symbol()};
  const {route}=identity;
  let selected=main,revision=0,ended=false,denied=0,held=null,delayNext=false,bytes=0;
  const live=()=>!ended&&!win.isDestroyed()&&!wc.isDestroyed()&&!frame.detached&&
    wc.mainFrame===frame&&wc.getURL()===page&&frame.url===page&&selected===main;
  // Hidden native windows must never qualify. The positive branch below
  // supplies ONLY the synthetic training sheet's local tab selection.
  const read=(selection,focused)=>({...identity,...selection,kind:'window',role:'owner',
    authenticated:true,trusted:true,sharing:true,focused,peerFocused:true,sensitive:false,system:false});
  const blocked=documentChannel({role:'owner',route,
    readLocal:s=>read(s,live()&&win.isVisible()&&win.isFocused()&&wc.isFocused()),
    onInvalidate:()=>()=>{},send:()=>assert.fail('Hidden window sent a request'),close:()=>{}});
  assert.equal(blocked.state().phase,'closed');
  assert.equal(blocked.requestLocal(),null);

  const peer=utilityProcess.fork(require.resolve('./assistance-peer.cjs'),[],{
    env:{SystemRoot:process.env.SystemRoot},stdio:'inherit',session:wc.session});
  const exited=once(peer,'exit');
  await wait(peer,'spawn');
  const replies=new EventEmitter();
  async function ask(...args){
    const result=wait(replies,'result');
    peer.postMessage(args);
    return (await result)[0];
  }
  const owner=documentChannel({role:'owner',route,readLocal:s=>read(s,live()),
    onInvalidate(cancel){
      function invalidate(){ended=true;cancel();}
      const events=[[wc,'did-start-navigation'],[wc,'destroyed'],[wc,'render-process-gone'],
        [win,'closed'],[win,'show'],[win,'focus'],[peer,'exit']];
      for(const [target,event] of events)target.on(event,invalidate);
      return ()=>{for(const [target,event] of events)target.off(event,invalidate);};
    },
    send(source,wire){
      if(source!==route||!live())return false;
      peer.postMessage(['wire',wire]);
      return true;
    },
    close(){if(peer.pid)peer.postMessage(['close']);}
  });
  function paint(){
    const {phase,input}=owner.state();
    assert.equal(input,false);
    if(live())frame.send('qa-view',phase,++revision,owner.viewLocal());
  }
  peer.on('message',([op,data])=>{
    if(op==='result')replies.emit('result',data);
    if(op==='close'){owner.dispose();paint();}
    if(op!=='wire')return;
    bytes+=Buffer.byteLength(data);
    if(delayNext){held=data;delayNext=false;return;}
    owner.receive(route,data);
    paint();
  });
  function choice(event,...args){
    if(!live()||event.sender!==wc||event.senderFrame!==frame||event.senderFrame.url!==page){
      denied++;
      return false;
    }
    const [op,version]=args;
    if(args.length!==2||version!==revision)return false;
    let ok=false;
    if(op==='request')ok=!!owner.requestLocal();
    if(op==='confirm')ok=owner.confirmLocal(owner.invitation());
    if(op==='stop')ok=owner.stop();
    if(ok)paint();
    return ok;
  }
  for(const target of [wc,decoy])target.ipc.handle('qa-choice',choice);
  const attack=async op=>assert.equal((await probe(decoy,op,revision)).accepted,false);
  const local=async op=>assert.equal((await probe(wc,op)).accepted,true);
  async function agree(){
    await local('request');
    const id=owner.invitation();
    assert(id&&await ask('invitation')===id);
    assert.equal((await probe(wc,'confirm')).accepted,false);
    assert.equal(await ask('reply',id,true),true);
    assert.equal(await ask('edit',id,'line',1),false);
    await attack('confirm');
    await local('confirm');
    assert.deepEqual(await ask('state'),{phase:'agreed',input:false});
    return id;
  }
  try{
    paint();
    await attack('request');
    const id=await agree();
    await attack('stop');
    assert(await ask('edit',id,'line',1));
    assert(await ask('edit',id,'append','Demo LINK'));
    assert(await ask('edit',id,'point',512,128));
    assert.deepEqual(await probe(wc),{...fresh,phase:'agreed',revision,
      lines:['LINK','Demo LINK',''],selected:1,dot:[512,128,10]});
    assert.deepEqual(await probe(decoy),fresh);
    assert(await ask('stop'));
    assert.deepEqual(await probe(wc),{...fresh,revision});
    assert.equal(await ask('edit',id,'line',0),false);
    const second=await agree();
    assert.notEqual(second,id);
    assert(await ask('edit',second,'line',2));
    await local('stop');
    assert.equal(await ask('edit',second,'line',0),false);
    assert.deepEqual(await probe(wc),{...fresh,revision});
    const last=await agree();
    assert(await ask('edit',last,'line',2));
    assert(await ask('edit',last,'append','Temporary'));
    assert.equal((await probe(wc)).lines[2],'Temporary');
    delayNext=true;
    assert(await ask('edit',last,'append',' Late'));
    assert(held);
    if(finish==='tab'){
      // The QA tab switch owns cancellation before another view is selected.
      owner.dispose();
      paint();
      selected=other;
      main.setVisible(false);
      other.setVisible(true);
      assert.deepEqual(await probe(wc),{...fresh,revision,phase:'closed'});
      assert.deepEqual(await probe(decoy),fresh);
      selected=main;
      other.setVisible(false);
      main.setVisible(true);
      assert.equal((await probe(wc,'request')).accepted,false);
    }else if(finish==='navigation'||finish==='reload'){
      if(finish==='navigation'){
        await wc.loadURL('about:blank');
        assert(ended&&wc.getURL()==='about:blank');
        await wc.loadURL(page);
      }else{
        const loaded=wait(wc,'did-finish-load');
        wc.reload();
        await loaded;
      }
      assert(ended);
      assert.equal((await probe(wc,'request',revision)).accepted,false);
      assert.deepEqual(await probe(wc),fresh);
    }else{
      const destroyed=wait(wc,'destroyed');
      wc.close();
      await destroyed;
      assert(ended);
    }
    assert(denied>=5);
    assert.deepEqual(owner.state(),{phase:'closed',input:false});
    assert.deepEqual(await ask('state'),{phase:'closed',input:false});
    assert.equal(await ask('edit',last,'line',0),false);
    assert.equal(owner.receive(route,held),false);
    assert.deepEqual(owner.viewLocal(),{lines:fresh.lines,selected:null,point:null});
    assert.deepEqual(await probe(decoy),fresh);
    console.log('PASS hidden document IPC ·',finish,'· helper bytes',bytes,'· stale frame rejected');
  }finally{
    owner.dispose();
    for(const target of [wc,decoy])if(!target.isDestroyed())target.ipc.removeHandler('qa-choice');
    if(peer.pid)peer.postMessage(['exit']);
    const [code]=await exited;
    assert.equal(code,0);
  }
}

async function run(){
  assert(process.env.LINK_ASSIST_QA&&app.getPath('userData')===process.env.LINK_ASSIST_QA);
  const ses=session.fromPartition('link-document-qa-'+randomUUID(),{cache:false});
  assert(!ses.isPersistent());
  ses.setPermissionCheckHandler(()=>false);
  ses.setPermissionRequestHandler((_wc,_permission,reply)=>reply(false));
  ses.setDisplayMediaRequestHandler((_request,reply)=>reply(null));
  ses.on('will-download',event=>event.preventDefault());
  ses.webRequest.onBeforeRequest((request,reply)=>reply({cancel:request.url!==page||request.resourceType!=='mainFrame'}));
  const win=new BaseWindow({show:false,focusable:false,skipTaskbar:true});
  let visible=false;
  for(const name of ['show','focus'])win.on(name,()=>{visible=true;});
  try{
    for(const finish of ['tab','navigation','reload','close']){
      const main=tab(win,ses),other=tab(win,ses);
      other.setVisible(false);
      try{
        await Promise.all([main,other].map(view=>view.webContents.loadURL(page)));
        await scenario(win,main,other,finish);
      }finally{
        for(const view of [main,other]){
          win.contentView.removeChildView(view);
          if(view.webContents&&!view.webContents.isDestroyed())view.webContents.close();
        }
      }
    }
    assert(!visible&&!win.isVisible()&&!win.isFocused());
    console.log('PASS no native focus or show events');
  }finally{win.destroy();}
}
app.on('window-all-closed',()=>{});
app.whenReady().then(run).then(()=>app.exit(0),error=>{
  console.error('Hidden QA failed:',error.name,error.message,error.stack?.match(/assistance-window-channel\.cjs:\d+:\d+/)?.[0]);
  app.exit(1);
});
