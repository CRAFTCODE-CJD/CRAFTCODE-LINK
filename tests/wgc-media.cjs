'use strict';
// A single hidden Electron renderer, two real WebRTC endpoints and a synthetic
// P2 connected ONLY to a moving fixture via stdin. No desktop capture, user
// input, audio, external peers, screenshot, window handles or user profiles.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {setTimeout:wait}=require('node:timers/promises');

async function appMain(){
  const {app,session,ipcMain,sharedTexture,BrowserWindow}=require('electron');
  const {GameCapture}=require('../src/game-capture.cjs');
  const {inspectSources}=require('../src/window-sources.cjs');
  const {game}=require('./play-windows.cjs');
  if(process.env.LINK_QA_WGC_SAVED==='1'){
    assert.equal(app.getPath('userData'),process.env.LINK_WGC_QA);
    const graphics=require('../src/graphics.cjs').createGraphics(app);
    assert(graphics.snapshot().early&&graphics.snapshot().preferEarly);
  }
  await app.whenReady();
  assert(process.env.LINK_WGC_QA&&app.getPath('userData')===process.env.LINK_WGC_QA);
  const ses=session.fromPartition('wgc-media',{cache:false});
  assert(!ses.isPersistent());
  ses.webRequest.onBeforeRequest((req,cb)=>cb({cancel:!req.url.startsWith('file:')}));
  ses.setPermissionRequestHandler((_wc,_perm,cb)=>cb(false));
  ses.setPermissionCheckHandler(()=>false);
  ses.setDisplayMediaRequestHandler((_req,cb)=>cb(null));
  const win=new BrowserWindow({show:false,focusable:false,skipTaskbar:true,webPreferences:{
    backgroundThrottling:false,session:ses,sandbox:true,contextIsolation:true,nodeIntegration:false,
    preload:path.join(__dirname,'../src/preload.cjs')}});
  const wc=win.webContents;
  wc.on('will-navigate',event=>event.preventDefault());
  wc.setWindowOpenHandler(()=>({action:'deny'}));
  const native=require('../bin/link-wgc.node');
  assert.equal(native.windowWait,1);
  let selection,g,failed=false,ready=false,shown=false,frames=0;
  const textures={
    importSharedTexture(params){frames++;return sharedTexture.importSharedTexture(params);},
    sendSharedTexture(params,token){return sharedTexture.sendSharedTexture(params,token);}
  };
  for(const name of ['show','focus'])win.on(name,()=>{shown=true;});
  const capture=new GameCapture({load:()=>native,textures,
    inspect:async key=>(await inspectSources([key],new Set())).get(key),
    authorized:(s,f,pending)=>!failed&&s===selection&&f===wc.mainFrame&&g.child.exitCode===null&&
      s.owner.process===g.child.pid&&pending===!ready&&(!pending||s.expires>Date.now()),
    commit:()=>{ready=true;},deny:()=>{failed=true;}});
  ipcMain.handle('craftlink:game-capture',(event,opt)=>{
    if(!selection||event.senderFrame!==wc.mainFrame||opt?.token!==selection.token)return false;
    return opt.op==='start'?capture.start(opt,selection,wc.mainFrame):capture.command(opt);
  });
  globalThis.testWgc={
    count:()=>frames,
    async prepare(){
      assert(ready&&!globalThis.testRecorder);
      globalThis.testRecorder=await require('./wgc-diagnostics.cjs').recorder(wc,app.getPath('userData'));
    },
    async acquire(){
      assert(!g&&!selection);
      g=await game();
      selection={id:'window:'+g.target.window+':0',owner:g.target,token:randomUUID(),
        together:true,expires:Date.now()+15000};
      return selection.token;
    },
    async advance(n){
      assert(ready&&g&&!failed&&Number.isInteger(n)&&n>=0&&n<5);
      g.child.stdin.write('advance\n');
      assert.equal(await g.expect(/^advanced [0-4]$/),'advanced '+n);
    },
    async shutdown(){
      selection=null;
      capture.stop();
      try{
        assert(await capture.drained(4000)&&native.idle());
        for(let i=0;i<200&&native.release(0);i++)await wait(10);
        assert.equal(native.release(0),0,'renderer retained a texture');
        assert(ready&&!failed&&!shown&&!win.isVisible()&&!win.isFocused());
      }finally{
        try{await globalThis.testRecorder?.close();}finally{if(g)await g.close();}
      }
    }
  };
  await win.loadFile(path.join(__dirname,'wgc-window-fallback.html'));
}
async function bench(){
  const {_electron}=require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES?
    path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES,'playwright'):'playwright');
  const {localNat,useTestNetwork}=require('./nat-fixture.cjs');
  const height=process.env.LINK_QA_WGC_HEIGHT==='1080'?1080:1440;
  const forceCodec=process.env.LINK_QA_PLAY_CODEC?.toUpperCase()||'';
  assert(['','H264','VP8','VP9','AV1'].includes(forceCodec),'Unsupported benchmark codec');
  const nat=await localNat();
  const base=path.resolve('out/qa-rp'),profile=await fs.mkdtemp(path.join(base,'wgc-media-'));
  let instance,page,sessions,failed=false;
  const ops=[],ack=[];
  const trace=process.env.LINK_QA_WGC_TRACE==='1';
  const outage=process.env.LINK_QA_WGC_OUTAGE==='1';
  const steady=process.env.LINK_QA_WGC_STEADY==='1';
  const deadline=performance.now()+(outage?123000:106000)+(steady?60000:0);
  async function bounded(label,promise,ms=12000){
    let timer;
    try{
      return await Promise.race([promise,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(Error(label+' timed out')),Math.min(ms,deadline-performance.now()));
      })]);
    }finally{clearTimeout(timer);}
  }
  try{
    const saved=process.env.LINK_QA_WGC_SAVED==='1';
    if(saved)await fs.writeFile(path.join(profile,'graphics.json'),JSON.stringify({preferEarly:true}),{flag:'wx'});
    const args=require('../src/graphics.cjs').playbackArgs({isPackaged:true},null,!saved&&process.env.LINK_QA_PLAY_EARLY!=='0');
    instance=await _electron.launch({executablePath:require('electron'),timeout:20000,
      args:[__filename,'--user-data-dir='+profile,'--mute-audio','--no-error-dialogs',
        '--allow-loopback-in-peer-connection','--disable-background-timer-throttling',
        '--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows',...args],
      env:{...process.env,LINK_WGC_QA:profile,LINK_QA_PLAY_BACKGROUND:'1',LINK_QA_PLAY_QHD:'1',
        LINK_QA_PLAY_WINDOWED:'0',LINK_QA_PLAY_RESIZE:'0',LINK_QA_PLAY_MOTION:'1',LINK_QA_PLAY_SCROLL:'1'}});
    page=await instance.firstWindow({timeout:15000});
    await page.waitForURL(/wgc-window-fallback\.html$/,{timeout:10000});
    await page.evaluate(useTestNetwork,{port:nat.port,forceCodec});
    await page.exposeFunction('advanceMarker',n=>{
      const t=performance.now();
      const op=instance.evaluate((_,value)=>globalThis.testWgc.advance(value),n).then(()=>ack.push(performance.now()-t));
      ops.push(op);op.catch(()=>{failed=true;});return op;
    });
    const token=await instance.evaluate(()=>globalThis.testWgc.acquire());
    const capture=await bounded('capture',page.evaluate(async ({token,height})=>{
      const {captureGame,stopVisual,nativeGame}=await import('../src/renderer/game-capture.mjs');
      const {streamProfile,gameCadence}=await import('../src/renderer/stream-profile.mjs');
      const started=performance.now(),events=[];
      const profile=window.testProfile=streamProfile(height+'p60','motion',0);
      window.testHeight=track=>nativeGame(track)?.height||track?.getSettings()?.height;
      window.testSource=await captureGame(window.craftlink,token,profile,
        new AbortController().signal,on=>events.push(on));
      if(!window.testSource)throw Error('capture failed before first frame');
      window.stopWgc=()=>stopVisual(window.testSource);
      const track=window.testSource.getVideoTracks()[0];
      track.contentHint=profile.content;
      await gameCadence(track,profile);
      return {ms:Math.round(performance.now()-started),events,height:window.testHeight(track)};
    },{token,height}),16000);
    assert.equal(capture.height,height);
    console.log('WGC',JSON.stringify(capture));
    if(trace)await page.evaluate(()=>{window.qaQualityTrace=true;});
    sessions=await require('./play-net-session.cjs')(page);
    await bounded('play',page.evaluate(require('./play-direct-net.cjs'),'wgc'),20000);
    await sessions.start();
    const phases=[['clear',null,7500],['loss',{mbps:8,latencyMs:32,ordered:true},7000],
      ['poor',{mbps:1.6,latencyMs:45,ordered:true},8000],['recovered',null,15000]];
    const read=async()=>{
      const snapshot=await bounded('stats',page.evaluate(()=>window.read()));
      if(forceCodec&&snapshot.frames>0)assert.equal(snapshot.codec?.toUpperCase(),'VIDEO/'+forceCodec,'codec changed in flight');
      if(trace)for(const d of snapshot.decisions)console.log('ADAPT',JSON.stringify(d));
      return snapshot;
    };
    const count=()=>instance.evaluate(()=>globalThis.testWgc.count());
    const order=process.env.LINK_QA_WGC_DIAGNOSTICS;
    if(order){
      assert(['ABBA','BAAB'].includes(order)&&!outage&&!trace);
      await bounded('diagnostics',require('./wgc-diagnostics.cjs').benchmark({
        instance,page,read,count,height,reverse:order==='BAAB',sessions}),78000);
      assert.equal(ops.length,240);
      await Promise.all(ops);
      assert(!failed);
      assert.deepEqual(sessions.close(),{opens:1,releases:1,held:false,peers:0});
      return;
    }
    if(trace)console.log('PATH phase ms height level good capKbps bweKbps rttMs native src enc received decoded encMs queueMs bufferMs sentKbps keyframes pli lost freezes targetKbps sendHeight freezeMs reason');
    for(const [name,shape,settle] of phases){
      const epoch=performance.now();
      let previous,first;
      async function tracePath(){
        if(!trace)return;
        const row=await read();
        row.captures=await count();
        const old=previous;previous=row;first??=row;
        if(!old||!(row.time>old.time))return;
        const delta=key=>row[key]-old[key],seconds=delta('time')/1000;
        const rate=key=>delta(key)/seconds;
        const avg=(key,den)=>delta(den)>0?1000*delta(key)/delta(den):null;
        const values=[performance.now()-epoch,row.height,row.level,row.good,row.cap/1000,row.available/1000,
          row.rtt*1000,rate('captures'),rate('source'),rate('sent'),rate('received'),rate('frames'),
          avg('encoded','sent'),avg('queued','sentPackets'),avg('buffer','emitted'),rate('sentBytes')*.008,
          delta('keyframes'),delta('pli'),delta('lost'),delta('stalls'),
          row.targetRate/1000,row.sendHeight,delta('stalled')*1000];
        console.log('PATH',name,values.map(v=>Number.isFinite(v)?Math.round(v):'-').join(' '),row.reason);
      }
      nat.shape(shape);
      if(trace){
        await tracePath();
        for(let ms=1000;ms<=settle;ms+=1000){
          await wait(Math.max(0,ms+epoch-performance.now()));
          await tracePath();
        }
      }
      await bounded('settle',wait(Math.max(0,settle+epoch-performance.now())),settle+2000);
      // A few fast reactions can hide sustained frame pacing problems. Use
      // the inbound stats clock, including slow intervals and any stalls.
      if(steady&&name==='clear'){
        const start=await read(),counts=await count(),begin=performance.now();
        const rates=[];
        let last=start,full=0;
        for(let i=1;i<=60;i++){
          await wait(Math.max(0,begin+1000*i-performance.now()));
          const row=await read();
          assert(row.time>last.time);
          rates.push(1000*(row.frames-last.frames)/(row.time-last.time));
          if(row.height===height&&row.width===Math.round(height*16/9))full++;
          last=row;
        }
        const ms=last.time-start.time,frames=last.frames-start.frames,bytes=last.bytes-start.bytes;
        const round=v=>Math.round(v*10)/10;
        rates.sort((a,b)=>a-b);
        console.log('STEADY',JSON.stringify({codec:last.codec,ms:Math.round(ms),frames,bytes,
          capturedFps:round(1000*(await count()-counts)/ms),fps:round(1000*frames/ms),
          minFps:round(rates[0]),medianFps:round((rates[29]+rates[30])/2),
          atLeast55:rates.filter(f=>f>=55).length,full,intervals:rates.length,
          stalls:last.stalls-start.stalls,stallMs:Math.round(1000*(last.stalled-start.stalled))}));
        assert(bytes>0&&frames>0);
        sessions.verify();
      }
      const initialFrames=await count(),before=await read(),initial=nat.stats(),samples=[],index=ack.length;
      for(let i=0;i<24;i++){
        samples.push(await bounded('marker',page.evaluate(()=>window.press()),5500));
        if(trace&&i%6===5)await tracePath();
        await wait(95);assert(!failed);
      }
      const after=await read(),final=nat.stats(),captures=await count()-initialFrames;
      const p=col=>[.5,.95,.99].map(q=>Math.round(samples.map(r=>r[col]).sort((a,b)=>a-b)[Math.ceil(samples.length*q)-1]));
      const frames=after.frames-before.frames,bytes=after.bytes-before.bytes;
      // Include the route change in a separate total. Looking only at the
      // 24 interactive samples can hide seconds without any decoded picture.
      if(first)console.log('PHASE',JSON.stringify({name,ms:Math.round(after.time-first.time),
        frames:after.frames-first.frames,bytes:after.bytes-first.bytes,stalls:after.stalls-first.stalls,
        stallMs:Math.round((after.stalled-first.stalled)*1000)}));
      const avg=(key,count)=>Math.round(10000*(after[key]-before[key])/count)/10;
      const drops=final.dropped-initial.dropped;
      console.log('VIDEO',JSON.stringify({name,codec:after.codec,bytes,frames,size:[after.width,after.height],
        encoder:after.encoder,efficient:after.efficient,reason:after.reason,stalls:after.stalls-before.stalls,
        stallMs:Math.round(1000*(after.stalled-before.stalled)),capturedFps:Math.round(10000*captures/(after.time-before.time))/10,
        fps:Math.round(10000*frames/(after.time-before.time))/10,input:p(0),drawAck:p(3),toDecoded:p(1),
        paints:after.paints-before.paints,drawAckMax:Math.round(Math.max(...ack.slice(index))),
        encode:avg('encoded',after.sent-before.sent),decode:avg('decoded',frames),
        queue:avg('queued',after.sentPackets-before.sentPackets),
        buffer:avg('buffer',after.emitted-before.emitted),drops,ordered:after.ordered,events:after.packets-before.packets}));
      sessions.verify();
      assert(captures>=24&&bytes>0&&frames>=24&&final.forwarded>initial.forwarded);
      assert(after.ordered&&after.packets-before.packets===48);
      if(shape)assert(drops>0);
    }
    await Promise.all(ops);
    assert.equal(ops.length,96);
    if(outage){
      const pre=await read();
      const pause=await bounded('P2 blackout',sessions.interruptResume(nat));
      await wait(1500);
      const back=await read();
      assert.equal(back.packets,pre.packets,'replayed input during recovery');
      const samples=[];
      for(let i=0;i<8;i++){
        samples.push(await bounded('resumed marker',page.evaluate(()=>window.press()),5500));
        await wait(100);
      }
      const after=await read();
      sessions.verify();
      const bytes=after.bytes-back.bytes,frames=after.frames-back.frames,events=after.packets-back.packets;
      assert(bytes>0&&frames>=8&&events===16&&after.ordered&&ops.length===104&&!failed);
      console.log('RESUME',JSON.stringify({...pause,bytes,frames,events,maxToDecoded:Math.round(Math.max(...samples.map(v=>v[1])))}));
    }
    const devices=outage?3:1;
    const closed=sessions.close();
    assert.deepEqual(closed,{opens:devices,releases:devices,held:false,peers:0});
    console.log('CLOSED',JSON.stringify(closed));
  }finally{
    sessions?.close();
    nat.close();
    try{
      if(instance){
        try{
          await page?.evaluate(()=>{window.cleanup?.();window.stopWgc?.();}).catch(()=>{});
          await instance.evaluate(()=>globalThis.testWgc?.shutdown());
        }finally{await instance.close();}
      }
    }finally{
      if(path.dirname(profile)===base&&path.basename(profile).startsWith('wgc-media-')&&
         await fs.realpath(profile)===profile)await fs.rm(profile,{recursive:true,maxRetries:5,retryDelay:200});
    }
  }
}
if(process.versions.electron)appMain().catch(e=>{console.error(e.message);require('electron').app.exit(1);});
else bench().catch(e=>{console.error(e.message.slice(0,320));process.exitCode=1;});
