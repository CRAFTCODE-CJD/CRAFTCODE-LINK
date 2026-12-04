'use strict';
// Test-only, private two-client Electron fixture. An audible continuous PCM
// signal passes through the real protected capture, Opus, and receiver mixer.
// node tests/screen-sync-audio-desktop.cjs [app-entry]
// LINK_QA_AUDIO_PHASE_SECONDS=8 (8..90), LINK_QA_AUDIO_PHASES=clear,ipc,burst,...
// Optionally select 720p30 and numeric VIDEO_CAP (in Mbps) in the host UI
// for an independent matched network comparison. VIDEO_PROFILE can explicitly
// select a larger canvas and matching profile (e.g. 1440p60/32 Mbps).
// LINK_QA_AUDIO_NETWORK_MBPS=1.6 (0.25..5 private-fixture cap only).
// Set LINK_QA_AUDIO_VERIFY_CAPS=1 to require the ordinary sender ceilings
// throughout the observed windows (no extra screen-audio emergency cap).
// For sparse-video recovery: LINK_QA_AUDIO_PHASE_SECONDS=25,
// LINK_QA_AUDIO_PHASES=moving-clear,weak,static-recovered,resume-motion
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {setTimeout:wait}=require('node:timers/promises');
const {_electron}=require(require.resolve('playwright',{paths:[__dirname,process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES||__dirname]}));
const {testRuntime}=require('./electron-runtime.cjs');
const {localNat,useTestNetwork}=require('./nat-fixture.cjs');
const {clickPath}=require('./qa-navigation.cjs');
const {pilot,installProbe,compareEvents}=require('./screen-sync-signals.cjs');
const receivedVoice=require('./received-voice.cjs');

const entry=path.resolve(process.argv[2]||path.join(__dirname,'../src/entry.cjs'));
const seconds=Number(process.env.LINK_QA_AUDIO_PHASE_SECONDS||8);
assert(Number.isInteger(seconds)&&seconds>=8&&seconds<=90,'Invalid phase duration');
const videoCap=process.env.LINK_QA_AUDIO_VIDEO_CAP;
assert(videoCap===undefined||['0','2','4','8','12','20','32'].includes(videoCap),'Invalid video cap');
const videoProfile=process.env.LINK_QA_AUDIO_VIDEO_PROFILE;
assert(videoProfile===undefined||['720p30','720p60','1080p30','1080p60','1440p30','1440p60'].includes(videoProfile),'Invalid video profile');
const [canvasHeight,canvasFps]=(videoProfile||'720p30').split('p').map(Number);
const canvasWidth={720:1280,1080:1920,1440:2560}[canvasHeight];
const networkMbps=Number(process.env.LINK_QA_AUDIO_NETWORK_MBPS||1.6);
assert(Number.isFinite(networkMbps)&&networkMbps>=.25&&networkMbps<=5,'Invalid private-network fixture cap');
const verifyCaps=process.env.LINK_QA_AUDIO_VERIFY_CAPS==='1';
const phases=[
  {name:'clear'},
  {name:'ipc',pcm:{readDelayMs:18,readDelayPeriodMs:200}},
  {name:'burst',pcm:{burstMs:50}},
  {name:'clock-fast',pcm:{driftPpm:2000}},
  {name:'clock-slow',pcm:{driftPpm:-2000}},
  {name:'moving-clear',moving:true},
  {name:'weak',moving:true,network:{mbps:networkMbps,latencyMs:45,ordered:true}},
  {name:'recovered',moving:true},
  // Explicit-only fixture: suppress real canvas redraws, not just animation.
  // This exercises synchronized audio under a nearly idle screen source after
  // congestion, without replacing tracks or changing the receiver's timings.
  {name:'static-recovered',cadenceMs:1000,optional:true},
  {name:'resume-motion',moving:true,optional:true}
];
const requested=process.env.LINK_QA_AUDIO_PHASES?.split(',');
assert(!requested||requested.every(name=>phases.some(p=>p.name===name)),'Invalid phase selection');
const selected=phases.filter(p=>requested?requested.includes(p.name):!p.optional);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'link-screen-audio-')),apps=[];

async function open(label,nat){
  const profile=path.join(root,label);fs.mkdirSync(profile);
  const app=await _electron.launch({executablePath:testRuntime(),
    args:[path.join(__dirname,'screen-sync-bootstrap.cjs'),'--no-error-dialogs','--allow-loopback-in-peer-connection',
      '--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows',
      '--mute-audio','--use-fake-device-for-media-stream','--craftlink-profile='+path.basename(root)+'-'+label],
    env:{...process.env,QA_PROFILE_ROOT:profile,QA_APP_ENTRY:entry,LINK_AV_TEST_CONTINUOUS:'1'}});
  apps.push(app);
  assert((await app.evaluate(({app})=>app.getPath('userData'))).startsWith(profile+path.sep));
  const page=await app.firstWindow();page.setDefaultTimeout(30000);
  await page.click('#entryLater');await page.evaluate(useTestNetwork,{port:nat.port});
  await page.evaluate(installProbe,{sender:label==='host',pilot});
  await page.evaluate(installPCMMonitor,{sender:label==='host'});
  return {app,page};
}

// Aggregate actual sample data, never save raw audio. A silent branch on the
// same WebAudio graph keeps the tap running without feeding its output back to
// the mixer. 10 ms RMS windows distinguish a continuously audible synthetic
// source from gaps which RTP sample counters alone cannot reveal.
async function installPCMMonitor({sender}){
  const connect=AudioNode.prototype.connect,taps=new Map();let workletReport=null;
  const fresh=()=>({frames:0,energy:0,windows:0,quiet:0,quietRun:0,maxQuietRun:0,
    windowEnergy:0,windowFrames:0,jumps:0,peak:0,lastLeft:null,lastRight:null});
  const tap=(name,node)=>{
    if(!node||taps.get(name)?.node===node)return;
    const old=taps.get(name);
    if(old){old.node.disconnect(old.probe);old.probe.disconnect();old.zero.disconnect();old.probe.onaudioprocess=null;}
    const context=node.context,rate=context.sampleRate,windowSize=Math.round(rate/100);
    const probe=context.createScriptProcessor(1024,2,2),zero=context.createGain();zero.gain.value=0;
    const item={node,probe,zero,rate,windowSize,stats:fresh()};taps.set(name,item);
    probe.onaudioprocess=event=>{
      const {stats:s}=item,left=event.inputBuffer.getChannelData(0),right=event.inputBuffer.getChannelData(1);
      for(let i=0;i<left.length;i++){
        const l=left[i],r=right[i],energy=(l*l+r*r)/2;
        s.frames++;s.energy+=energy;s.peak=Math.max(s.peak,Math.abs(l),Math.abs(r));
        // A discontinuity proxy, not a perceptual quality or audibility score.
        if(s.lastLeft!==null&&Math.max(Math.abs(l-s.lastLeft),Math.abs(r-s.lastRight))>.30)s.jumps++;
        s.lastLeft=l;s.lastRight=r;s.windowEnergy+=energy;s.windowFrames++;
        if(s.windowFrames>=windowSize){
          s.windows++;
          if(Math.sqrt(s.windowEnergy/windowSize)<.025){s.quiet++;s.quietRun++;s.maxQuietRun=Math.max(s.maxQuietRun,s.quietRun);}
          else s.quietRun=0;
          s.windowFrames=0;s.windowEnergy=0;
        }
      }
      for(let channel=0;channel<event.outputBuffer.numberOfChannels;channel++)event.outputBuffer.getChannelData(channel).fill(0);
    };
    connect.call(node,probe);connect.call(probe,zero);connect.call(zero,context.destination);
  };
  const observed=new WeakSet();
  AudioNode.prototype.connect=function(destination,...args){
    const result=connect.call(this,destination,...args);
    if(sender&&this.context.sinkId?.type==='none'){
      if(this instanceof AudioWorkletNode&&!observed.has(this)){
        observed.add(this);tap('worklet',this);
        // Don't start the MessagePort prematurely, before capture installs its
        // ordinary read handler. Observe only its numeric diagnostic reports.
        this.port.addEventListener('message',({data})=>{
          if(data&&typeof data==='object'&&!ArrayBuffer.isView(data)){
            workletReport=Object.fromEntries(Object.entries(data).filter(([key,value])=>/^[a-zA-Z]{1,40}$/.test(key)&&Number.isFinite(value)));
          }
        });
      }
      if(destination instanceof MediaStreamAudioDestinationNode)tap('sender',this);
    }
    return result;
  };
  if(!sender){
    const {AudioMixer}=await import('./audio.mjs'),attach=AudioMixer.prototype.attach;
    AudioMixer.prototype.attach=async function(id,role,track){
      await attach.call(this,id,role,track);
      const item=this.sources.get(id+':'+role);
      if(item?.track===track&&track){
        // Observe the actual selected source entering the speaker mixer. The
        // other participant's voice stays a separate control signal.
        if(role==='system'){tap('system',item.gain);window.qaSystemTap(item.gain);}
        if(role==='voice')tap('voice',item.gain);
      }
    };
  }
  window.qaPCMReady=(name)=>taps.has(name)&&taps.get(name).stats.frames>0;
  window.qaPCMReset=()=>{for(const t of taps.values())t.stats=fresh();};
  window.qaPCMRead=()=>({workletReport,taps:Object.fromEntries([...taps].map(([key,{stats:s,rate}])=>[key,{
    frames:s.frames,seconds:s.frames/rate,rms:s.frames?Math.sqrt(s.energy/s.frames):null,peak:s.peak,
    windows:s.windows,quietWindows:s.quiet,quietPercent:s.windows?100*s.quiet/s.windows:null,maxQuietMs:s.maxQuietRun*10,
    largeAdjacentDeltaCount:s.jumps
  }]))});
}

function installPicture({width,height,fps}){
  navigator.mediaDevices.getDisplayMedia=async()=>{
    await window.qaConsumeSelection();
    const c=document.createElement('canvas');c.width=width;c.height=height;
    const ctx=c.getContext('2d',{alpha:false}),tile=document.createElement('canvas');tile.width=256;tile.height=160;
    // Keep the timing markers in the same normalized positions. The larger
    // fixture renders a whole moving QHD scene, not a 720p capture upscaled
    // by the encoder or a nominal 60 FPS preference applied to 30 FPS input.
    const scale=height/720;ctx.scale(scale,scale);
    const brush=tile.getContext('2d',{alpha:false});let seed=167;
    const random=()=>seed=seed*16807%2147483647;
    for(let i=0;i<700;i++){
      brush.fillStyle=`hsl(${random()%360} 55% 45%)`;
      brush.fillRect(random()%256,random()%160,3+random()%30,3+random()%26);
    }
    const pattern=ctx.createPattern(tile,'repeat');let frame=0,lastDraw=0;
    window.qaVideoDraws=0;
    const draw=()=>{
      lastDraw=performance.now();window.qaVideoDraws++;
      ctx.fillStyle=pattern;
      if(scale>1&&window.qaMovingVideo){
        // Pan the repeated texture in the high-resolution scenario so frame
        // changes cover most of the picture, with a large deterministic motion
        // load as well as independent visible objects and timing pulses.
        ctx.save();ctx.translate(frame*3%256,frame*2%160);
        ctx.fillRect(-256,-160,1280+256,720+160);ctx.restore();
      }else ctx.fillRect(0,0,1280,720);
      if(window.qaMovingVideo)for(let i=0;i<24;i++){
        ctx.fillStyle=i%2?'#194459':'#a3833a';
        const x=(i*157+frame*(1+i%3)*3)%1280,y=(i*37+140+Math.round(20*Math.sin((frame+i)/20)))%720;
        ctx.fillRect(x,y,50,32);ctx.fillStyle='#c7e7b3';ctx.fillRect(x+4,y-8,36,5);
      }
      ctx.save();ctx.scale(2,2);ctx.fillStyle='#40484a';ctx.fillRect(0,0,640,80);window.qaDrawPulse(ctx,Date.now());ctx.restore();
      frame++;
    };
    draw();const stream=c.captureStream(fps),track=stream.getVideoTracks()[0];
    const timer=setInterval(()=>{
      if(track.readyState!=='live'){clearInterval(timer);return;}
      if(!window.qaVideoCadenceMs||performance.now()-lastDraw>=window.qaVideoCadenceMs)draw();
    },Math.floor(1000/fps));
    return stream;
  };
}

async function inbound(){
  const pc=window.qaPC,report=await pc.getStats(),rows=[...report.values()];
  const compact=(mid,keys)=>{
    const r=rows.find(item=>item.type==='inbound-rtp'&&item.mid===mid);
    if(!r)return null;
    return {id:r.id,ssrc:r.ssrc,...Object.fromEntries(keys.map(key=>[key,Number.isFinite(r[key])?r[key]:null]))};
  };
  const audio=['bytesReceived','packetsReceived','packetsLost','totalSamplesReceived','totalSamplesDuration',
    'concealedSamples','silentConcealedSamples','concealmentEvents','insertedSamplesForDeceleration','removedSamplesForAcceleration',
    'jitterBufferDelay','jitterBufferTargetDelay','jitterBufferMinimumDelay','jitterBufferEmittedCount','packetsDiscarded','jitter'];
  const transport=rows.find(r=>r.type==='transport'&&r.selectedCandidatePairId),pair=report.get(transport?.selectedCandidatePairId);
  const receiverTarget=mid=>pc.getTransceivers().find(t=>t.mid===mid)?.receiver.jitterBufferTarget??null;
  return {state:pc.connectionState,voice:compact('0',audio),system:compact('2',audio),
    video:compact('1',['bytesReceived','framesDecoded','frameWidth','frameHeight','packetsLost','freezeCount','totalFreezesDuration',
      'jitterBufferDelay','jitterBufferTargetDelay','jitterBufferMinimumDelay','jitterBufferEmittedCount']),
    pair:pair?.id,route:report.get(pair?.remoteCandidateId)?.candidateType||null,rttMs:Number.isFinite(pair?.currentRoundTripTime)?pair.currentRoundTripTime*1000:null,
    receiverTargetMs:receiverTarget('2'),videoReceiverTargetMs:receiverTarget('1')};
}

async function outbound(){
  const pc=window.qaPC,report=await pc.getStats(),rows=[...report.values()];
  const transport=rows.find(r=>r.type==='transport'&&r.selectedCandidatePairId),pair=report.get(transport?.selectedCandidatePairId);
  const finite=value=>Number.isFinite(value)?value:null;
  const encoding=mid=>{
    const sender=pc.getTransceivers().find(t=>t.mid===mid)?.sender;
    const params=sender?.getParameters(),e=params?.encodings?.[0],r=rows.find(item=>item.type==='outbound-rtp'&&item.mid===mid);
    const source=report.get(r?.mediaSourceId),codec=report.get(r?.codecId);
    return {active:!!sender?.track&&sender.track.readyState==='live'&&e?.active!==false,
      maxBitrate:finite(e?.maxBitrate),maxFramerate:finite(e?.maxFramerate),scaleResolutionDownBy:finite(e?.scaleResolutionDownBy),
      priority:e?.priority??null,networkPriority:e?.networkPriority??null,degradationPreference:params?.degradationPreference??null,
      bytes:finite(r?.bytesSent),frames:finite(r?.framesEncoded),frameWidth:finite(r?.frameWidth),frameHeight:finite(r?.frameHeight),
      framesPerSecond:finite(r?.framesPerSecond),sourceHeight:finite(source?.height),sourceFps:finite(source?.framesPerSecond),
      targetBitrate:finite(r?.targetBitrate),qualityLimitationReason:r?.qualityLimitationReason??null,
      codec:codec?.mimeType??null};
  };
  return {availableOutgoingBitrate:finite(pair?.availableOutgoingBitrate),voice:encoding('0'),screen:encoding('1'),system:encoding('2')};
}

const delta=(before,after,key)=>Number.isFinite(before?.[key])&&Number.isFinite(after?.[key])?after[key]-before[key]:null;
const rounded=(n,d=2)=>Number.isFinite(n)?Number(n.toFixed(d)):null;
function audioDelta(before,after,elapsed){
  assert(before&&after&&before.id===after.id&&before.ssrc===after.ssrc,'RTP audio source changed during phase');
  const d=key=>delta(before,after,key),received=d('totalSamplesReceived'),concealed=d('concealedSamples'),silent=d('silentConcealedSamples');
  const nonSilent=concealed!==null&&silent!==null?Math.max(0,concealed-silent):null;
  const emitted=d('jitterBufferEmittedCount'),inserted=d('insertedSamplesForDeceleration'),removed=d('removedSamplesForAcceleration');
  return {bytes:d('bytesReceived'),packets:d('packetsReceived'),lostPackets:d('packetsLost'),discardedPackets:d('packetsDiscarded'),samples:received,
    decodedSeconds:rounded(d('totalSamplesDuration')),concealmentPercent:concealed!==null&&received>0?rounded(100*concealed/received):null,
    nonSilentConcealmentPercent:nonSilent!==null&&received>0?rounded(100*nonSilent/received):null,
    concealmentEvents:d('concealmentEvents'),insertedSamples:inserted,removedSamples:removed,
    slowedMsPerSecond:inserted===null?null:rounded(inserted/48/elapsed),acceleratedMsPerSecond:removed===null?null:rounded(removed/48/elapsed),
    meanBufferMs:emitted>0&&d('jitterBufferDelay')!==null?rounded(1000*d('jitterBufferDelay')/emitted):null,
    meanTargetBufferMs:emitted>0&&d('jitterBufferTargetDelay')!==null?rounded(1000*d('jitterBufferTargetDelay')/emitted):null,
    meanMinimumBufferMs:emitted>0&&d('jitterBufferMinimumDelay')!==null?rounded(1000*d('jitterBufferMinimumDelay')/emitted):null};
}

function outboundSummary(samples,elapsed){
  const first=samples[0],last=samples.at(-1),available=samples.map(s=>s.availableOutgoingBitrate).filter(v=>v!==null);
  const limits=sample=>[sample.screen.active,sample.screen.maxBitrate,sample.screen.maxFramerate,sample.screen.scaleResolutionDownBy,sample.screen.priority,
    sample.system.active,sample.system.maxBitrate,sample.system.priority,sample.system.networkPriority,sample.voice.maxBitrate,sample.voice.priority];
  const caps=[];let previous;
  for(let i=0;i<samples.length;i++){
    const values=limits(samples[i]);if(previous&&JSON.stringify(values)===JSON.stringify(previous))continue;
    previous=values;
    caps.push({atWindow:i,screenActive:values[0],screenBitrate:values[1],screenFps:values[2],screenScale:values[3],screenPriority:values[4],
      systemActive:values[5],systemBitrate:values[6],systemPriority:values[7],systemNetworkPriority:values[8],voiceBitrate:values[9],voicePriority:values[10]});
  }
  const encodedFrames=delta(first.screen,last.screen,'frames');
  return {availableBps:available.length?{first:available[0],minimum:Math.min(...available),mean:Math.round(available.reduce((a,b)=>a+b,0)/available.length),last:available.at(-1)}:null,
    transmittedBytes:{system:delta(first.system,last.system,'bytes'),voice:delta(first.voice,last.voice,'bytes'),video:delta(first.screen,last.screen,'bytes')},
    encodedFps:encodedFrames===null?null:rounded(encodedFrames/elapsed),finalScreen:last.screen,finalVoice:last.voice,finalSystem:last.system,caps};
}

function tapDelta(before,after){
  const frames=delta(before,after,'frames'),windows=delta(before,after,'windows'),quiet=delta(before,after,'quietWindows');
  if(!(frames>0&&windows>0)||quiet===null)return null;
  // Cumulative energy is reconstructed from RMS and frame count, not raw PCM.
  const energy=after.rms**2*after.frames-before.rms**2*before.frames;
  return {frames,rms:rounded(Math.sqrt(Math.max(0,energy/frames)),5),quietPercent:rounded(100*quiet/windows),quietWindows:quiet};
}
function timedSummary(before,after){
  const elapsed=(after.at-before.at)/1000,voice=audioDelta(before.rx.voice,after.rx.voice,elapsed),system=audioDelta(before.rx.system,after.rx.system,elapsed);
  const emitted=delta(before.rx.video,after.rx.video,'jitterBufferEmittedCount');
  const videoBuffer=key=>{const d=delta(before.rx.video,after.rx.video,key);return emitted>0&&d!==null?rounded(1000*d/emitted):null;};
  const compact=row=>({concealmentPercent:row.nonSilentConcealmentPercent,acceleratedMsPerSecond:row.acceleratedMsPerSecond,
    slowedMsPerSecond:row.slowedMsPerSecond,meanBufferMs:row.meanBufferMs,meanTargetBufferMs:row.meanTargetBufferMs,meanMinimumBufferMs:row.meanMinimumBufferMs,
    lostPackets:row.lostPackets,discardedPackets:row.discardedPackets,bytes:row.bytes});
  return {elapsedSeconds:rounded(elapsed),voice:compact(voice),system:compact(system),
    measuredPCM:{sender:tapDelta(before.sender.taps.sender,after.sender.taps.sender),viewer:tapDelta(before.viewer.taps.system,after.viewer.taps.system)},
    video:{width:after.rx.video.frameWidth,height:after.rx.video.frameHeight,fps:rounded(delta(before.rx.video,after.rx.video,'framesDecoded')/elapsed),
      meanBufferMs:videoBuffer('jitterBufferDelay'),meanTargetBufferMs:videoBuffer('jitterBufferTargetDelay'),meanMinimumBufferMs:videoBuffer('jitterBufferMinimumDelay')},
    finalCaps:{videoBitrate:after.tx.screen.maxBitrate,videoFps:after.tx.screen.maxFramerate,systemBitrate:after.tx.system.maxBitrate,
      systemPriority:after.tx.system.priority,availableOutgoingBitrate:after.tx.availableOutgoingBitrate}};
}

async function run(nat){
  const {app,page:host}=await open('host',nat),{page:g}=await open('viewer',nat);
  const server=net.createServer();await new Promise(r=>server.listen(0,'127.0.0.1',r));const port=server.address().port;
  await new Promise(r=>server.close(r));
  await host.evaluate(receivedVoice.installTestVoice);
  await clickPath(host,'#createBtn');await host.click('#hubManual');await host.fill('#nameInput','PCM timing sender');
  await host.fill('#addressInput','127.0.0.1');await host.fill('#portInput',String(port));await host.click('#roomSubmitBtn');
  await host.waitForFunction(()=>document.querySelector('#inviteDialog').open);const invite=await host.inputValue('#inviteOutput');await host.click('#inviteDoneBtn');
  await clickPath(g,'#joinBtn');await g.fill('#hubCode',invite);await g.click('#hubEnter');await g.fill('#nameInput','PCM timing viewer');await g.click('#roomSubmitBtn');
  await host.waitForFunction(()=>document.querySelector('#participantsCount').textContent==='2 / 8');
  if(await host.getAttribute('#micBtn','aria-pressed')!=='true')await host.click('#micBtn');
  await host.waitForFunction(()=>document.querySelector('#micBtn').getAttribute('aria-pressed')==='true');
  await g.waitForFunction(()=>!!window.qaPC);await g.evaluate(()=>{window.qaConnections=[window.qaPC];});
  await receivedVoice(g,'0');
  await host.exposeBinding('qaConsumeSelection',()=>app.evaluate(({BrowserWindow})=>new Promise((resolve,reject)=>
    globalThis.qaDisplayRequest({frame:BrowserWindow.getAllWindows()[0].webContents.mainFrame,videoRequested:true},
      selection=>selection?.video?.name==='QA timing chart'?resolve(true):reject(Error('Test source was not selected'))))));
  await host.evaluate(installPicture,{width:canvasWidth,height:canvasHeight,fps:canvasFps});
  if(videoCap!==undefined||videoProfile!==undefined){
    if(await host.locator('#studioBtn').isVisible())await host.click('#studioBtn');
    else {await host.click('#settingsBtn');await host.click('[data-pane=stream]');}
    await host.selectOption('#qualitySelect',videoProfile||'720p30');await host.selectOption('#bitrateSelect',videoCap??'0');
    await host.click('#closeSettingsDialog');
  }
  await host.click('#shareBtn');await host.click('#screenTabBtn');await host.check('#withSystemAudio');
  await host.locator('#sourcesGrid .source-card').first().click();await host.click('#startShare');
  await host.waitForFunction(()=>document.querySelector('#broadcastStatus').dataset.audio==='on');
  await g.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0||
    [...document.querySelectorAll('.voice-tile[data-slot="0"] .tile-watch')].some(b=>!b.hidden&&b.getClientRects().length));
  const watch=g.locator('.voice-tile[data-slot="0"] .tile-watch');if(await watch.isVisible())await watch.click();
  await g.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0&&qaPCMReady('system')&&qaPCMReady('voice'));
  await host.waitForFunction(()=>qaPCMReady('worklet')&&qaPCMReady('sender'));
  await wait(2500);
  const startup=await g.evaluate(inbound);assert.equal(startup.state,'connected');assert(nat.stats().forwarded>0,'Media bypassed local network');
  console.log('PCM START '+JSON.stringify({version:require(path.join(path.dirname(entry),'../package.json')).version,route:startup.route,
    phaseSeconds:seconds,phases:selected.map(p=>p.name),continuousSource:true,clockStressPpm:2000,videoCapMbps:videoCap??null,networkMbps,
    videoProfile:videoProfile??(videoCap!==undefined?'720p30':null),canvas:{width:canvasWidth,height:canvasHeight,fps:canvasFps},verifyCaps}));

  for(const phase of selected){
    const drawsBefore=await host.evaluate(({moving,cadenceMs})=>{
      window.qaMovingVideo=!!moving;window.qaVideoCadenceMs=cadenceMs||0;return window.qaVideoDraws;
    },phase);
    const nativeBefore=await app.evaluate((_electron,config)=>globalThis.qaConfigurePCM(config),phase.pcm||{});
    nat.shape(phase.network||null);const netBefore=nat.stats();
    await Promise.all([host.evaluate(()=>qaPCMReset()),g.evaluate(()=>qaPCMReset())]);
    const [before,senderBefore,viewerBefore,txBefore]=await Promise.all([g.evaluate(inbound),host.evaluate(()=>qaPCMRead()),g.evaluate(()=>qaPCMRead()),host.evaluate(outbound)]);
    const start=Date.now(),samples=[before],txSamples=[txBefore];
    const timed=[{at:start,rx:before,tx:txBefore,sender:senderBefore,viewer:viewerBefore}];
    while(Date.now()-start<seconds*1000){
      await wait(1000);const [rx,tx,sender,viewer]=await Promise.all([g.evaluate(inbound),host.evaluate(outbound),
        host.evaluate(()=>qaPCMRead()),g.evaluate(()=>qaPCMRead())]);
      samples.push(rx);txSamples.push(tx);timed.push({at:Date.now(),rx,tx,sender,viewer});
    }
    const end=Date.now(),after=samples.at(-1),elapsed=(end-start)/1000;
    const [nativeAfter,sender,viewer,picture,heard,drawsAfter]=await Promise.all([app.evaluate(()=>globalThis.qaPCMState()),
      host.evaluate(()=>qaPCMRead()),g.evaluate(()=>qaPCMRead()),host.evaluate(()=>qaPulseEvents()),g.evaluate(()=>qaPulseEvents()),host.evaluate(()=>window.qaVideoDraws)]);
    const netAfter=nat.stats(),voice=audioDelta(before.voice,after.voice,elapsed),system=audioDelta(before.system,after.system,elapsed);
    const progress=role=>samples.slice(1).filter((row,i)=>row[role]?.bytesReceived>samples[i][role]?.bytesReceived&&
      row[role]?.totalSamplesReceived>samples[i][role]?.totalSamplesReceived).length;
    const reportDiff={};
    for(const key of ['underruns','starvedFrames','discardedFrames','insertedFrames','correctedFrames','droppedFrames']){
      const value=delta(senderBefore.workletReport,sender.workletReport,key);if(value!==null)reportDiff[key]=value;
    }
    const pcm={generatedFrames:delta(nativeBefore,nativeAfter,'generatedFrames'),sourceFrames:delta(nativeBefore,nativeAfter,'sourcePosition'),
      readFrames:delta(nativeBefore,nativeAfter,'readFrames'),skippedFrames:delta(nativeBefore,nativeAfter,'skippedFrames'),
      peakBlockMs:nativeAfter.peakBlockFrames/48,delayedReads:delta(nativeBefore,nativeAfter,'delayedReads'),
      injectedReadDelayMs:delta(nativeBefore,nativeAfter,'delayInjectedMs'),workletReports:reportDiff,latestWorkletReport:sender.workletReport};
    pcm.nativeReportedDiscardedFrames=delta(nativeBefore,nativeAfter,'productDiscardedFrames');
    pcm.nativeReportedPeakMs=Number.isFinite(nativeAfter.productPeakFrames)?rounded(nativeAfter.productPeakFrames/48):null;
    const peaks=timed.map(s=>s.sender.workletReport?.peakFrames).filter(Number.isFinite);
    pcm.workletReportedPeakMs=peaks.length?rounded(Math.max(...peaks)/48):null;
    pcm.reservoirTimeline=[];
    for(let i=0;i<timed.length;i++){
      const target=timed[i].sender.workletReport?.reservoirTargetMs;
      if(Number.isFinite(target)&&pcm.reservoirTimeline.at(-1)?.target!==target)pcm.reservoirTimeline.push({atWindow:i,target});
    }
    const frames=delta(before.video,after.video,'framesDecoded');
    const marker=compareEvents({...picture,...heard},start+1000,end-1000);
    const result={phase:phase.name,elapsedSeconds:rounded(elapsed),configuration:{pcm:nativeAfter.config,network:phase.network||null,moving:!!phase.moving,cadenceMs:phase.cadenceMs??Math.floor(1000/canvasFps)},
      pcm,measuredAudio:{sender:sender.taps,viewer:viewer.taps},voice:{...voice,advancingWindows:progress('voice')},
      system:{...system,advancingWindows:progress('system')},totalWindows:samples.length-1,video:{frames,decodedFps:rounded(frames/elapsed),draws:drawsAfter-drawsBefore,drawFps:rounded((drawsAfter-drawsBefore)/elapsed),
        width:after.video.frameWidth,height:after.video.frameHeight,bytes:delta(before.video,after.video,'bytesReceived')},
      rttMs:rounded(after.rttMs),maxJitterMs:{system:rounded(1000*Math.max(...samples.map(s=>s.system?.jitter||0))),voice:rounded(1000*Math.max(...samples.map(s=>s.voice?.jitter||0)))},
      receiverTargetMs:after.receiverTargetMs,videoReceiverTargetMs:after.videoReceiverTargetMs,network:{forwarded:netAfter.forwarded-netBefore.forwarded,dropped:netAfter.dropped-netBefore.dropped},
      marker:{outputPictureMinusAudio:marker.outputPictureMinusAudio,sourcePictureMinusAudio:marker.sourcePictureMinusAudio,receivedPictureMinusAudio:marker.receivedPictureMinusAudio}};
    result.senderTransport=outboundSummary(txSamples,elapsed);
    if(elapsed>=20){
      const last=timed.at(-1),firstEight=timed.find(s=>s.at-start>=8000),tailStart=timed.find(s=>s.at>=last.at-12000);
      result.early=timedSummary(timed[0],firstEight);result.tail=timedSummary(tailStart,last);
      result.marker.tailOutputPictureMinusAudio=compareEvents({...picture,...heard},tailStart.at,last.at-1000).outputPictureMinusAudio;
    }
    if(selected.some(p=>p.name==='static-recovered')){
      // Report per-window cumulative-counter deltas to distinguish a sustained
      // native play-out delay from an average containing an earlier spike.
      // Pulse markers during 1 Hz redraws are not reliable A/V offset samples.
      result.systemTimeline=timed.slice(1).map((next,i)=>{
        const row=timedSummary(timed[i],next);
        return {atSeconds:rounded((next.at-start)/1000),...row.system,videoFps:row.video.fps,
          videoBufferMs:row.video.meanBufferMs,videoTargetBufferMs:row.video.meanTargetBufferMs,videoMinimumBufferMs:row.video.meanMinimumBufferMs,
          receiverTargetMs:next.rx.receiverTargetMs,videoReceiverTargetMs:next.rx.videoReceiverTargetMs};
      });
    }
    console.log('PCM PHASE '+JSON.stringify(result));
    assert.equal(after.state,'connected');assert(frames>0&&voice.bytes>0&&voice.samples>0&&system.bytes>0&&system.samples>0,'Media did not reach receivers');
    if(verifyCaps)for(const tx of txSamples){
      assert(tx.screen.active&&tx.system.active,'Screen or its audio was disabled');
      assert.equal(tx.system.maxBitrate,192000,'Screen audio left the ordinary stereo bitrate ceiling');
      assert(tx.screen.maxBitrate>=430000,'An extra screen-audio video cap was applied on the direct test route');
    }
    if(videoProfile!==undefined)assert.equal(result.senderTransport.finalScreen.sourceHeight,canvasHeight,'Capture did not supply the selected full-size canvas');
    // Sample coverage protects against a false success from sparse JS callbacks;
    // these measurements exercise actual PCM, not byte counts alone.
    for(const [role,tap] of Object.entries({...sender.taps,...viewer.taps}))assert(tap.seconds>=elapsed*.72&&tap.rms>.01,`Missing real ${role} audio samples`);
    assert(pcm.generatedFrames>0&&pcm.readFrames>0&&result.network.forwarded>0,'Capture or private network not exercised');
    if(phase.name==='ipc')assert(pcm.delayedReads>0&&pcm.injectedReadDelayMs>0,'IPC disturbance not exercised');
    if(phase.name==='burst')assert(pcm.peakBlockMs>=40,'Native capture batch not exercised');
    if(phase.network)assert(result.network.dropped>0,'Weak network did not induce packet loss');
    if(phase.name==='static-recovered')assert(result.video.drawFps>=.7&&result.video.drawFps<=1.3&&
      result.video.decodedFps<=2,'The 1 FPS screen fixture did not exercise low real frame cadence');
    if(phase.name==='clear')assert(marker.outputPictureMinusAudio.n>=2,'Missing independent timing markers');
  }
  console.log('PASS isolated continuous PCM, real audio samples, media counters and injected disturbances (compare phase metrics to judge quality)');
}

(async()=>{
  const nat=await localNat();
  try{await run(nat);}finally{
    await Promise.allSettled(apps.map(app=>app.close()));nat.close();
    const actual=fs.realpathSync(root),parent=fs.realpathSync(os.tmpdir());
    assert(path.dirname(actual)===parent&&path.basename(actual).startsWith('link-screen-audio-'));
    fs.rmSync(actual,{recursive:true,force:true,maxRetries:8,retryDelay:150});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
