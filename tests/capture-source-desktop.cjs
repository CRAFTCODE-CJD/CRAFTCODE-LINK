'use strict';
// Native Windows capture of an isolated generated *window* only. Optional
// canvas source bypasses OS capture for a matched synthetic control. Both use
// the application's normal source consent, room and local-preview controls.
// LINK_QA_CAPTURE_SOURCE=native|canvas; LINK_QA_CAPTURE_PHASE_SECONDS=10 (8..30).
// LINK_QA_CAPTURE_RENDERER=webgl2 uses a generated GPU-preferred QHD canvas.
// Test-only LINK_QA_CAPTURE_ONLY=1 stops before connecting a receiver.
// LINK_QA_CAPTURE_ZERO_COPY=1 tests the M156 opt-in CPU-frame conversion path
// on the isolated native source, never enables texture capture or a product flag.
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {setTimeout:wait}=require('node:timers/promises');
const {_electron}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));
const {testRuntime}=require('./electron-runtime.cjs'),{clickPath}=require('./qa-navigation.cjs'),{localNat,useTestNetwork}=require('./nat-fixture.cjs');
const {createCaptureScene}=require('./capture-source-scene.cjs');
const mode=process.env.LINK_QA_CAPTURE_SOURCE||'native',seconds=Number(process.env.LINK_QA_CAPTURE_PHASE_SECONDS||10);
const renderer=process.env.LINK_QA_CAPTURE_RENDERER||'canvas2d';
const captureOnly=process.env.LINK_QA_CAPTURE_ONLY==='1',zeroCopy=process.env.LINK_QA_CAPTURE_ZERO_COPY==='1';
assert(['native','canvas'].includes(mode));assert(Number.isInteger(seconds)&&seconds>=8&&seconds<=30);
assert(['canvas2d','webgl2'].includes(renderer)&&!(mode==='native'&&renderer==='webgl2'));
assert(!zeroCopy||mode==='native');
if(mode==='native')assert.equal(process.platform,'win32','Native window fixture is verified only on Windows');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'link-capture-source-')),apps=[];
const entry=path.resolve(process.argv[2]||path.join(__dirname,'../src/entry.cjs'));

async function open(label,nat){
  const profile=path.join(root,label);fs.mkdirSync(profile);
  const app=await _electron.launch({executablePath:testRuntime(),args:[path.join(__dirname,'capture-source-bootstrap.cjs'),
    '--no-error-dialogs','--allow-loopback-in-peer-connection','--disable-background-timer-throttling','--disable-renderer-backgrounding',
    ...(zeroCopy&&label==='host'?['--enable-features=ZeroCopyDesktopCapture']:[]),
    '--disable-backgrounding-occluded-windows','--mute-audio','--use-fake-device-for-media-stream','--craftlink-profile='+path.basename(root)+'-'+label],
  env:{...process.env,QA_CAPTURE_PROFILE:profile,QA_CAPTURE_ENTRY:entry,QA_CAPTURE_MODE:mode}});
  apps.push(app);assert((await app.evaluate(({app})=>app.getPath('userData'))).startsWith(profile+path.sep));
  const page=await app.firstWindow();page.setDefaultTimeout(25000);await page.click('#entryLater');
  await page.evaluate(useTestNetwork,{port:nat.port});
  return {app,page};
}
const snapshotPreview=()=>{
  const v=document.querySelector('#remoteVideo'),t=v.srcObject?.getVideoTracks()[0];
  if(!t)return null;
  window.qaInitialSourceTrack??=t;
  const q=v.getVideoPlaybackQuality();return {width:v.videoWidth,height:v.videoHeight,frames:q.totalVideoFrames-q.droppedVideoFrames,
    dropped:q.droppedVideoFrames,sameTrack:window.qaInitialSourceTrack===t,time:performance.now()};
};
// Sample only the two known fixture marker regions, never record an image or
// return sampled pixels. Without these markers no native measurement passes.
function fixtureMarkers(details=false){
  const video=document.querySelector('#remoteVideo');if(!video?.videoWidth||!video.videoHeight)return details?{present:false}:false;
  const canvas=window.qaMarkerProbeCanvas??=document.createElement('canvas');if(canvas.width!==1||canvas.height!==1)canvas.width=canvas.height=1;
  const context=canvas.getContext('2d',{willReadFrequently:true});
  const sample=x=>{
    context.drawImage(video,Math.floor(video.videoWidth*x),Math.floor(video.videoHeight*.09),1,1,0,0,1,1);
    return [...context.getImageData(0,0,1,1).data];
  };
  const [a,b]=[sample(.09),sample(.91)],first=a[0]>170&&a[1]<85&&a[2]>125,second=b[0]<90&&b[1]>145&&b[2]>145;
  return details?{present:true,width:video.videoWidth,height:video.videoHeight,first,second}:first&&second;
}
async function videoSnapshot(direction){
  const pc=window.qaPC,report=await pc.getStats();
  const type=direction==='send'?'outbound-rtp':'inbound-rtp';
  const transceiver=pc.getTransceivers().find(t=>t.mid==='1');
  const sender=direction==='send'?transceiver?.sender:null;
  const codec=sender?.getParameters().encodings?.[0]?.codec?.mimeType?.toLowerCase();
  const rows=[...report.values()].filter(r=>r.type===type&&r.kind==='video'&&r.mid==='1');
  // When the codec changes, use the currently requested family if possible.
  // Require continuous advancing counters on the same row for FPS deltas.
  const candidates=codec?rows.filter(r=>report.get(r.codecId)?.mimeType?.toLowerCase()===codec):rows;
  const history=window.qaVideoHistory??=new Map(),frames=r=>r.framesEncoded??r.framesDecoded??0;
  const progress=r=>history.has(r.id)?Math.max(0,frames(r)-history.get(r.id)):0;
  const row=(candidates.length?candidates:rows).sort((a,b)=>progress(b)-progress(a)||frames(b)-frames(a))[0];
  window.qaVideoHistory=new Map(rows.map(r=>[r.id,frames(r)]));
  if(!row)return null;
  const source=report.get(row.mediaSourceId),actual=report.get(row.codecId)?.mimeType;
  return {id:row.id,time:row.timestamp,width:row.frameWidth,height:row.frameHeight,bytes:row.bytesSent??row.bytesReceived,
    frames:row.framesEncoded??row.framesDecoded,capture:source?.frames,captureTime:source?.timestamp,
    captureWidth:source?.width,captureHeight:source?.height,codec:/^video\/(vp8|h264|vp9|av1|h265)$/i.test(actual)?actual:null,
    sameTrack:sender?sender.track===window.qaInitialSourceTrack&&sender.track?.readyState==='live':true,
    targetFPS:sender?.getParameters().encodings?.[0]?.maxFramerate,limit:row.qualityLimitationReason??null,
    packets:row.packetsSent,sendDelay:row.totalPacketSendDelay};
}
const round=n=>Number.isFinite(n)?Number(n.toFixed(2)):null;
const rate=(a,b,key,time='time')=>Number.isFinite(a?.[key])&&Number.isFinite(b?.[key])&&a[key]<=b[key]&&b[time]>a[time]?(b[key]-a[key])*1000/(b[time]-a[time]):null;
async function previewMode(host,value){
  if(!await host.locator('#studioDock').isVisible()){await host.click('#studioBtn');}
  await host.selectOption('#localScreenPreview',value);await host.click('#closeSettingsDialog');
  if(value==='off')await host.waitForFunction(()=>document.querySelector('#remoteVideo').srcObject===null&&!document.querySelector('#localPreviewPaused').hidden);
  else await host.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0&&document.querySelector('#remoteVideo').srcObject?.getVideoTracks()[0]===window.qaInitialSourceTrack);
}
async function phase(name,host,viewer){
  const captureCounter=()=>mode==='native'?host.app.evaluate(()=>globalThis.qaCaptureCounter()):host.page.evaluate(()=>window.qaScene.counter());
  // Prime the native CPU sampler before measuring the phase. The very first
  // getAppMetrics() call may not have a previous time/cpu counter.
  await host.app.evaluate(({app})=>{app.getAppMetrics();});
  const firstScene=await captureCounter(),firstPreview=await host.page.evaluate(snapshotPreview);
  let firstSend=viewer?await host.page.evaluate(videoSnapshot,'send'):null,firstRx=viewer?await viewer.page.evaluate(videoSnapshot,'receive'):null;
  const start=Date.now();let lastSend=firstSend,lastRx=firstRx;
  // Sample on existing media counters; no continuously adding sink, clone,
  // pixel readback or extra frame callback biases the measured phases.
  while(Date.now()-start<seconds*1000){
    await wait(1000);
    if(viewer){
      [lastSend,lastRx]=await Promise.all([host.page.evaluate(videoSnapshot,'send'),viewer.page.evaluate(videoSnapshot,'receive')]);
      assert(lastSend?.sameTrack,'Preview mode replaced or stopped the actual source');
      if(lastSend.id!==firstSend?.id)firstSend=lastSend;
      if(lastRx?.id!==firstRx?.id)firstRx=lastRx;
    }
  }
  const [lastScene,lastPreview,resources]=await Promise.all([captureCounter(),host.page.evaluate(snapshotPreview),host.app.evaluate(({app})=>{
    const metrics=app.getAppMetrics();return {cpu:metrics.reduce((sum,r)=>sum+(r.cpu?.percentCPUUsage||0),0),
      workingSetMiB:metrics.reduce((sum,r)=>sum+(r.memory?.workingSetSize||0)/1024,0)};
  })]);
  const measured=!!viewer;
  if(measured)assert(lastSend?.sameTrack&&lastSend.bytes>firstSend?.bytes&&lastSend.frames>firstSend?.frames&&lastRx?.bytes>firstRx?.bytes&&lastRx.frames>firstRx?.frames,'Actual encoded and decoded media must progress');
  if(name==='two-preview-off')assert.equal(lastPreview,null);else assert(lastPreview?.sameTrack&&lastPreview.frames>firstPreview?.frames,'Visible local presentation must progress');
  const packets=lastSend?.packets-firstSend?.packets,queue=packets>0&&Number.isFinite(lastSend?.sendDelay-firstSend?.sendDelay)?1000*(lastSend.sendDelay-firstSend.sendDelay)/packets:null;
  const result={mode,name,zeroCopy,sceneRenderer:lastScene.renderer,sceneWidth:lastScene.width,sceneHeight:lastScene.height,sceneFps:round(rate(firstScene,lastScene,'frames')),
    previewFps:round(rate(firstPreview,lastPreview,'frames')),previewDimensions:lastPreview?`${lastPreview.width}x${lastPreview.height}`:null,
    captureDimensions:lastSend?.captureWidth&&lastSend?.captureHeight?`${lastSend.captureWidth}x${lastSend.captureHeight}`:null,
    captureFps:round(rate(firstSend,lastSend,'capture','captureTime')),encodedFps:round(rate(firstSend,lastSend,'frames')),
    decodedFps:round(rate(firstRx,lastRx,'frames')),decodedDimensions:lastRx?`${lastRx.width}x${lastRx.height}`:null,
    codec:lastSend?.codec??null,targetFPS:lastSend?.targetFPS??null,limitation:lastSend?.limit??null,queueMs:round(queue),hostCpu:round(resources.cpu),hostWorkingSetMiB:round(resources.workingSetMiB)};
  console.log('CAPTURE PHASE '+JSON.stringify(result));return result;
}
async function viewerMarkerFailure(host,viewer){
  // A nominal videoWidth is not evidence that the actual generated scene
  // reached the viewer. Report only anonymous boolean markers and counters
  // during failure—no screenshots, color samples, raw stats or identifiers.
  const bounded=async(task)=>{
    let timer;try{return await Promise.race([task,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3000);})]);}
    catch{return null;}finally{clearTimeout(timer);}
  };
  const [hostMarker,viewerMarker,tx,rx]=await Promise.all([
    bounded(host.page.evaluate(fixtureMarkers,true)),bounded(viewer.page.evaluate(fixtureMarkers,true)),
    bounded(host.page.evaluate(videoSnapshot,'send')),bounded(viewer.page.evaluate(videoSnapshot,'receive'))]);
  await wait(1000);
  const [tx2,rx2,viewerPresentation]=await Promise.all([bounded(host.page.evaluate(videoSnapshot,'send')),
    bounded(viewer.page.evaluate(videoSnapshot,'receive')),bounded(viewer.page.evaluate(()=>{
      const v=document.querySelector('#remoteVideo'),q=v.getVideoPlaybackQuality();return {width:v.videoWidth,height:v.videoHeight,paused:v.paused,
        ready:v.readyState,frames:q.totalVideoFrames,dropped:q.droppedVideoFrames};
    }))]);
  const compact=row=>row?Object.fromEntries(['width','height','bytes','frames','capture','captureWidth','captureHeight','codec','sameTrack','targetFPS','limit'].map(key=>[key,row[key]])):null;
  const delta=(old,row)=>old&&row&&old.id===row.id?{frames:row.frames-old.frames,bytes:row.bytes-old.bytes,capture:row.capture-old.capture}:null;
  console.log('CAPTURE VIEWER UNCONFIRMED '+JSON.stringify({hostMarker,viewerMarker,viewerPresentation,sender:compact(tx2),receiver:compact(rx2),progress:{sender:delta(tx,tx2),receiver:delta(rx,rx2)}}));
}
async function waitForViewerFrames(host,viewer){
  let previous=null;
  const start=Date.now();while(Date.now()-start<18000){
    const [tx,rx]=await Promise.all([host.page.evaluate(videoSnapshot,'send'),viewer.page.evaluate(videoSnapshot,'receive')]);
    if(tx&&rx&&previous?.tx&&previous.rx&&tx.id===previous.tx.id&&rx.id===previous.rx.id&&tx.frames>previous.tx.frames&&tx.bytes>previous.tx.bytes&&rx.frames>previous.rx.frames&&rx.bytes>previous.rx.bytes)return;
    previous={tx,rx};await wait(800);
  }
  throw Error('Actual fixture video counters did not progress');
}
async function run(nat){
  const host=await open('host',nat),page=host.page;
  const dimensions=await host.app.evaluate(()=>globalThis.qaCreateCaptureSource());
  console.log('CAPTURE SOURCE '+JSON.stringify({mode,renderer,zeroCopy,...dimensions}));
  if(mode==='native'&&(dimensions.targetWidth<2560||dimensions.targetHeight<1440))console.log('NATIVE QHD NOT TESTED: generated native source smaller than 2560x1440; reporting actual dimensions without changing Windows display settings');
  if(mode==='canvas'){
    await page.exposeBinding('qaConsumeWindow',()=>host.app.evaluate(({BrowserWindow})=>new Promise((resolve,reject)=>{
      const frame=BrowserWindow.getAllWindows()[0].webContents.mainFrame;
      globalThis.qaDisplayRequest({frame,videoRequested:true},selection=>selection?.video?.name==='LINK neutral capture QA source'?resolve():reject(Error('Wrong fixture source')));
    })));
    await page.evaluate(createCaptureScene,{width:2560,height:1440,visible:false,installCapture:true,renderer});
  }
  await page.click('#settingsBtn');await page.click('[data-pane=stream]');
  await page.selectOption('#localScreenPreview','always');await page.selectOption('#qualitySelect','1440p60');await page.selectOption('#bitrateSelect','32');await page.click('#closeSettingsDialog');
  const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;await new Promise(r=>server.close(r));
  await clickPath(page,'#createBtn');await page.click('#hubManual');await page.fill('#nameInput','Capture sender');await page.fill('#addressInput','127.0.0.1');await page.fill('#portInput',String(port));await page.click('#roomSubmitBtn');
  await page.waitForFunction(()=>document.querySelector('#inviteDialog').open);const invite=await page.inputValue('#inviteOutput');await page.click('#inviteDoneBtn');
  if(await page.getAttribute('#micBtn','aria-pressed')==='true')await page.click('#micBtn');
  await page.click('#shareBtn');await page.click('#windowTabBtn');await page.uncheck('#withSystemAudio');
  const source=page.locator('#sourcesGrid .source-card');await source.waitFor();assert.equal(await source.count(),1);
  assert((await source.innerText()).includes('LINK neutral capture QA source'));await source.click();await page.click('#startShare');
  await page.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0);await page.waitForFunction(fixtureMarkers,undefined,{polling:800});
  await wait(1200);await phase('one-preview-on',host,null);
  if(captureOnly){console.log('PASS generated native/canvas source and local presentation only (no connected recipient)');return;}
  const viewer=await open('viewer',nat),g=viewer.page;
  await clickPath(g,'#joinBtn');await g.fill('#hubCode',invite);await g.click('#hubEnter');await g.fill('#nameInput','Capture viewer');await g.click('#roomSubmitBtn');
  await page.waitForFunction(()=>document.querySelector('#participantsCount').textContent==='2 / 8');
  if(await g.getAttribute('#micBtn','aria-pressed')==='true')await g.click('#micBtn');
  const watch=g.locator('.voice-tile[data-slot="0"] .tile-watch');await g.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0||[...document.querySelectorAll('.voice-tile[data-slot="0"] .tile-watch')].some(b=>!b.hidden&&b.getClientRects().length));if(await watch.isVisible())await watch.click();
  try{
    await g.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0);
    await waitForViewerFrames(host,viewer);await g.waitForFunction(fixtureMarkers,undefined,{polling:800});
  }catch(error){await viewerMarkerFailure(host,viewer);throw error;}
  await wait(5000);await phase('two-preview-on',host,viewer);
  await previewMode(page,'off');await wait(700);assert(await g.evaluate(fixtureMarkers));await phase('two-preview-off',host,viewer);
  await previewMode(page,'always');await wait(700);assert(await g.evaluate(fixtureMarkers));await phase('two-preview-restored',host,viewer);
  assert(nat.stats().forwarded>0,'Media did not traverse private fixture network');
  console.log('PASS source cadence comparison with actual fixture pixels and unchanged track, native preview off/on and real decoded frames');
}

(async()=>{
  const nat=await localNat();let timer;
  try{await Promise.race([run(nat),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('Capture source fixture exceeded time budget')),130000+seconds*4000);})]);}
  finally{
    clearTimeout(timer);nat.close();
    await Promise.allSettled(apps.map(async app=>{
      const child=app.process();let shutdown;
      try{await Promise.race([app.close(),new Promise(resolve=>{shutdown=setTimeout(resolve,8000);})]);}
      finally{clearTimeout(shutdown);if(child.exitCode===null&&child.signalCode===null)child.kill();}
    }));
    const actual=fs.realpathSync(root),parent=fs.realpathSync(os.tmpdir());
    assert(path.dirname(actual)===parent&&path.basename(actual).startsWith('link-capture-source-'));
    fs.rmSync(actual,{recursive:true,force:true,maxRetries:8,retryDelay:150});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
