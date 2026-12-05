'use strict';
// Test-only, private two-client Electron fixture. An audible continuous PCM
// signal passes through the real protected capture, Opus, and receiver mixer.
// node tests/screen-sync-audio-desktop.cjs [app-entry]
// LINK_QA_AUDIO_PHASE_SECONDS=8 (8..90), LINK_QA_AUDIO_PHASES=clear,ipc,burst,...
// Optionally select 720p30 and numeric VIDEO_CAP (in Mbps) in the host UI
// for an independent matched network comparison. VIDEO_PROFILE can explicitly
// select a larger canvas and matching profile (e.g. 1440p60/32 Mbps).
// LINK_QA_AUDIO_NETWORK_MBPS=1.6 (0.25..5 private-fixture cap only).
// Test-only strict codec comparison: LINK_QA_AUDIO_CODEC=VP8/H264/VP9/AV1.
// LINK_QA_AUDIO_CODEC_CAPABILITIES=1 measures local WebRTC capability hints.
// LINK_QA_AUDIO_CODEC_SWITCH_PROBE=1 is a separate, unforced session probe.
// LINK_QA_AUDIO_CODEC_RETRY=1 delays the first default and an unrelated
// capability query, without replacing native predictions or forcing a codec.
// LINK_QA_AUDIO_VERIFY_PREVIEW=1 checks actual native window hide/restore and
// navigation while the receiver keeps decoding the same screen track.
// LINK_QA_AUDIO_RECOVERY_SECONDS=45 extends only the restored-path phase.
// LINK_QA_AUDIO_NVIDIA=1 samples local NVIDIA encoder/decoder utilization;
// system-wide, aggregate percentages only (not app-attributed GPU usage).
// Set LINK_QA_AUDIO_VERIFY_CAPS=1 to require the ordinary sender ceilings
// throughout the observed windows (no extra screen-audio emergency cap).
// For sparse-video recovery: LINK_QA_AUDIO_PHASE_SECONDS=25,
// LINK_QA_AUDIO_PHASES=moving-clear,weak,static-recovered,resume-motion
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net');
const {execFile}=require('node:child_process');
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
const recoverySeconds=Number(process.env.LINK_QA_AUDIO_RECOVERY_SECONDS||seconds);
assert(Number.isInteger(recoverySeconds)&&recoverySeconds>=8&&recoverySeconds<=90,'Invalid recovery duration');
const videoCap=process.env.LINK_QA_AUDIO_VIDEO_CAP;
assert(videoCap===undefined||['0','2','4','8','12','20','32'].includes(videoCap),'Invalid video cap');
const videoProfile=process.env.LINK_QA_AUDIO_VIDEO_PROFILE;
assert(videoProfile===undefined||['720p30','720p60','1080p30','1080p60','1440p30','1440p60'].includes(videoProfile),'Invalid video profile');
const [canvasHeight,canvasFps]=(videoProfile||'720p30').split('p').map(Number);
const canvasWidth={720:1280,1080:1920,1440:2560}[canvasHeight];
const networkMbps=Number(process.env.LINK_QA_AUDIO_NETWORK_MBPS||1.6);
assert(Number.isFinite(networkMbps)&&networkMbps>=.25&&networkMbps<=5,'Invalid private-network fixture cap');
const verifyCaps=process.env.LINK_QA_AUDIO_VERIFY_CAPS==='1';
const forceCodec=process.env.LINK_QA_AUDIO_CODEC;
assert(forceCodec===undefined||['VP8','H264','VP9','AV1'].includes(forceCodec),'Invalid isolated video codec');
const codecCapabilities=process.env.LINK_QA_AUDIO_CODEC_CAPABILITIES==='1';
const codecSwitch=process.env.LINK_QA_AUDIO_CODEC_SWITCH_PROBE==='1';
const codecRetry=process.env.LINK_QA_AUDIO_CODEC_RETRY==='1';
const verifyPreview=process.env.LINK_QA_AUDIO_VERIFY_PREVIEW==='1';
const nvidiaEvidence=process.env.LINK_QA_AUDIO_NVIDIA==='1';
assert(!codecSwitch||!forceCodec,'The live codec switch probe needs ordinary negotiation, not a forced-codec trial');
assert(!codecRetry||!forceCodec&&!codecSwitch&&canvasFps>=45&&canvasHeight>=1080,'The capability retry probe needs ordinary high-rate negotiation');
const compareCodec=!!forceCodec||codecSwitch||codecCapabilities||codecRetry;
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
  await page.click('#entryLater');await page.evaluate(useTestNetwork,{port:nat.port,forceCodec});
  await page.evaluate(installProbe,{sender:label==='host',pilot});
  await page.evaluate(installPCMMonitor,{sender:label==='host'});
  return {app,page};
}

// Capability declarations are hints, not proof of actual encoding/decoding.
// Keep only known video MIME/format parameters and boolean results; no raw
// device/driver identifiers, SDP, track IDs or benchmark profile data.
async function localVideoCapabilities({width,height,fps,bitrate,details}){
  const known=c=>/^video\/(vp8|h264|vp9|av1)$/i.test(c.mimeType);
  const shape=c=>({mimeType:c.mimeType,clockRate:c.clockRate,...(typeof c.sdpFmtpLine==='string'&&/^[A-Za-z0-9._; =-]{1,256}$/.test(c.sdpFmtpLine)?{sdpFmtpLine:c.sdpFmtpLine}:{})});
  const encoder=RTCRtpSender.getCapabilities('video')?.codecs?.filter(known).map(shape)||[];
  const decoder=RTCRtpReceiver.getCapabilities('video')?.codecs?.filter(known).map(shape)||[];
  const unique=list=>[...new Set(list.map(c=>c.mimeType))];
  const exact=(a,b)=>a.mimeType.toLowerCase()===b.mimeType.toLowerCase()&&a.clockRate===b.clockRate&&(a.sdpFmtpLine||'')===(b.sdpFmtpLine||'');
  const common=decoder.filter(c=>encoder.some(a=>exact(a,c)));
  const result={send:unique(encoder),receive:unique(decoder),common:unique(common),setCodecPreferences:typeof RTCRtpTransceiver.prototype.setCodecPreferences==='function'};
  if(!details)return result;
  const inspect=async(type,entry)=>{
    const format=entry.sdpFmtpLine||'';
    // The local API's format-specific parameters are standardized codec
    // profile declarations. Ignore malformed/unknown strings rather than
    // exposing arbitrary text or constructing an invalid content type.
    if(format&&!/^[A-Za-z0-9._; =-]{1,256}$/.test(format))return {status:'invalid-fmtp'};
    const method=navigator.mediaCapabilities?.[type+'Info'];
    if(typeof method!=='function')return {status:'unavailable'};
    const contentType=entry.mimeType+(format?';'+format:'');
    let timer;
    try{
      const info=await Promise.race([method.call(navigator.mediaCapabilities,{type:'webrtc',video:{contentType,width,height,bitrate,framerate:fps}}),
        new Promise(resolve=>{timer=setTimeout(()=>resolve(null),3000);})]);
      return info?{supported:info.supported===true,smooth:info.smooth===true,powerEfficient:info.powerEfficient===true}:{status:'timeout'};
    }catch{return {status:'rejected'};}finally{clearTimeout(timer);}
  };
  const union=[...encoder,...decoder.filter(c=>!encoder.some(a=>exact(a,c)))];
  // Query each advertised primary profile once, bounded to local caps. Most
  // browsers provide only a handful of H.264 and VP9 profile variants.
  result.profiles=await Promise.all(union.slice(0,24).map(async entry=>({codec:entry,
    encoding:encoder.some(c=>exact(c,entry))?await inspect('encoding',entry):{status:'not-advertised'},
    decoding:decoder.some(c=>exact(c,entry))?await inspect('decoding',entry):{status:'not-advertised'}})));
  return result;
}

// Opt-in fault injection after ordinary negotiation. Only delivery timing of
// local native capability promises changes. The test never invents supported,
// smooth or efficient codec predictions, touches SDP, or chooses a codec.
async function installCodecProbeFault(){
  const sender=window.qaPC?.getTransceivers().find(t=>t.mid==='1')?.sender;
  const params=sender?.getParameters(),api=navigator.mediaCapabilities;
  const known=c=>/^video\/(vp8|h264|vp9|av1)$/i.test(c?.mimeType)&&c.clockRate===90000;
  const content=c=>(c.mimeType+(c.sdpFmtpLine?';'+c.sdpFmtpLine:'')).toLowerCase();
  const list=params?.codecs?.filter(known)||[],explicit=params?.encodings?.[0]?.codec;
  const initial=list.find(c=>known(explicit)&&content(c)===content(explicit))||list[0];
  if(!initial||!list.some(c=>content(c)!==content(initial))||typeof api?.encodingInfo!=='function')return {status:'not-applicable'};
  const unrelated=list.find(c=>c.mimeType!==initial.mimeType&&/^video\/(vp9|av1)$/i.test(c.mimeType));
  const native=api.encodingInfo.bind(api),status={defaultCodec:initial.mimeType,unrelatedCodec:unrelated?.mimeType??null,
    defaultCalls:0,lateDefaultCalls:0,lateOtherCalls:0,defaultRetryResult:null,efficientAlternatives:[]};
  let firstTrack=null;
  Object.defineProperty(api,'encodingInfo',{configurable:true,value:async config=>{
    const type=config?.video?.contentType?.toLowerCase();
    if(config?.type!=='webrtc'||!list.some(c=>content(c)===type))return native(config);
    firstTrack??=sender.track;
    const def=type===content(initial),other=unrelated&&type.startsWith(unrelated.mimeType.toLowerCase());
    const delayed=def?++status.defaultCalls===1:!!other;
    if(delayed){if(def)status.lateDefaultCalls++;else status.lateOtherCalls++;}
    // Measure real results, then delay their delivery (including rejection).
    let result,error;
    const settled=Promise.resolve().then(()=>native(config)).then(value=>{result=value;},e=>{error=e;});
    await Promise.all([settled,delayed?new Promise(resolve=>setTimeout(resolve,3000)):Promise.resolve()]);
    if(!delayed){
      const prediction=['supported','smooth','powerEfficient'].every(key=>typeof result?.[key]==='boolean')?
        result.supported&&result.smooth&&result.powerEfficient?'efficient':'other':'unknown';
      if(def)status.defaultRetryResult=prediction;
      else if(prediction==='efficient'){
        const family=type.split(';')[0];if(!status.efficientAlternatives.includes(family))status.efficientAlternatives.push(family);
      }
    }
    if(error)throw error;return result;
  }});
  window.qaCodecFaultStatus=()=>({...status,sameTrack:!!firstTrack&&sender.track===firstTrack&&firstTrack.readyState==='live'});
  return {status:'installed',defaultCodec:initial.mimeType,unrelatedCodec:unrelated?.mimeType??null};
}

async function confirmCodecProbeRetry(host,viewer,setup){
  if(setup.status!=='installed'){console.log('CODEC RETRY '+JSON.stringify(setup));return;}
  await host.evaluate(()=>{window.qaMovingVideo=true;});
  const start=Date.now();let observed=null,last;
  while(Date.now()-start<18000){
    await wait(400);
    const [status,tx,rx]=await Promise.all([host.evaluate(()=>qaCodecFaultStatus()),host.evaluate(outbound),viewer.evaluate(inbound)]);
    const sender=tx.screen.codec?.toLowerCase(),receiver=rx.video?.codec?.toLowerCase(),selected=tx.screen.getParametersEncodingCodec?.toLowerCase();
    const wantsAlternate=status.defaultRetryResult==='other'&&status.efficientAlternatives.length>0;
    const choiceVerified=wantsAlternate?selected&&status.efficientAlternatives.includes(selected)&&sender===selected&&receiver===selected:
      status.defaultRetryResult==='efficient'&&sender===status.defaultCodec.toLowerCase()&&receiver===sender;
    last={...status,sender,receiver,selected,elapsedMs:Date.now()-start};
    if(status.defaultCalls<2||!choiceVerified||!status.sameTrack||!rx.video){observed=null;continue;}
    if(observed&&observed.sender===sender&&rx.video.framesDecoded>observed.frames&&rx.video.bytesReceived>observed.bytes&&
      tx.screen.frames>observed.encoded&&rx.system?.bytesReceived>observed.system&&rx.voice?.bytesReceived>observed.voice){
      assert.equal(status.lateDefaultCalls,1);if(status.unrelatedCodec)assert(status.lateOtherCalls>0,'Unrelated delayed query was not exercised');
      console.log('CODEC RETRY '+JSON.stringify({...last,status:wantsAlternate?'actual-alternate-retry':'efficient-default-retained',
        decodedFrames:rx.video.framesDecoded-observed.frames,encodedFrames:tx.screen.frames-observed.encoded,
        videoBytes:rx.video.bytesReceived-observed.bytes,systemBytes:rx.system.bytesReceived-observed.system,
        voiceBytes:rx.voice.bytesReceived-observed.voice}));
      return;
    }
    observed={sender,frames:rx.video.framesDecoded,bytes:rx.video.bytesReceived,encoded:tx.screen.frames,system:rx.system?.bytesReceived,voice:rx.voice?.bytesReceived};
  }
  console.log('CODEC RETRY '+JSON.stringify({...last,status:'not-confirmed'}));
  assert(last?.lateDefaultCalls===1&&last.defaultCalls>=2,'The bounded transient retry did not execute');
  if(last.defaultRetryResult==='other'&&!last.efficientAlternatives.length||last.defaultRetryResult==='unknown'){
    console.log('CODEC RETRY SKIP no affirmative native alternative for this profile');return;
  }
  assert.fail('Actual codec after transient native prediction did not advance decoded video and both audio streams');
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
  const family=value=>{
    if(typeof value!=='string')return null;
    for(const [pattern,label] of [[/libvpx/i,'libvpx'],[/libaom/i,'libaom'],[/dav1d/i,'dav1d'],[/openh264/i,'OpenH264'],[/ffmpeg/i,'FFmpeg'],[/media\s*foundation/i,'Media Foundation'],[/d3d11/i,'D3D11'],[/dxva/i,'DXVA'],[/nvenc/i,'NVENC'],[/quick\s*sync|\bqsv\b/i,'QSV'],[/\bamf\b/i,'AMF'],[/external/i,'external']])if(pattern.test(value))return label;
    return 'other';
  };
  const compact=(mid,keys)=>{
    const r=rows.find(item=>item.type==='inbound-rtp'&&item.mid===mid);
    if(!r)return null;
    const codec=report.get(r.codecId),fmtp=codec?.sdpFmtpLine;
    return {id:r.id,ssrc:r.ssrc,...Object.fromEntries(keys.map(key=>[key,Number.isFinite(r[key])?r[key]:null])),
      ...(mid==='1'?{codec:codec?.mimeType??null,codecFmtp:typeof fmtp==='string'&&/^[A-Za-z0-9._; =-]{1,256}$/.test(fmtp)?fmtp:null,
        decoder:family(r.decoderImplementation),powerEfficientDecoder:typeof r.powerEfficientDecoder==='boolean'?r.powerEfficientDecoder:null}: {})};
  };
  const audio=['bytesReceived','packetsReceived','packetsLost','totalSamplesReceived','totalSamplesDuration',
    'concealedSamples','silentConcealedSamples','concealmentEvents','insertedSamplesForDeceleration','removedSamplesForAcceleration',
    'jitterBufferDelay','jitterBufferTargetDelay','jitterBufferMinimumDelay','jitterBufferEmittedCount','packetsDiscarded','jitter'];
  const transport=rows.find(r=>r.type==='transport'&&r.selectedCandidatePairId),pair=report.get(transport?.selectedCandidatePairId);
  const receiverTarget=mid=>pc.getTransceivers().find(t=>t.mid===mid)?.receiver.jitterBufferTarget??null;
  return {state:pc.connectionState,voice:compact('0',audio),system:compact('2',audio),
    video:compact('1',['bytesReceived','framesReceived','framesDecoded','framesDropped','frameWidth','frameHeight','packetsLost','packetsReceived','freezeCount','totalFreezesDuration','totalDecodeTime','retransmittedPacketsReceived','keyFramesDecoded',
      'jitterBufferDelay','jitterBufferTargetDelay','jitterBufferMinimumDelay','jitterBufferEmittedCount']),
    pair:pair?.id,route:report.get(pair?.remoteCandidateId)?.candidateType||null,rttMs:Number.isFinite(pair?.currentRoundTripTime)?pair.currentRoundTripTime*1000:null,
    receiverTargetMs:receiverTarget('2'),videoReceiverTargetMs:receiverTarget('1')};
}

async function outbound(){
  const pc=window.qaPC,report=await pc.getStats(),rows=[...report.values()];
  const transport=rows.find(r=>r.type==='transport'&&r.selectedCandidatePairId),pair=report.get(transport?.selectedCandidatePairId);
  const finite=value=>Number.isFinite(value)?value:null;
  const family=value=>{
    if(typeof value!=='string')return null;
    for(const [pattern,label] of [[/libvpx/i,'libvpx'],[/libaom/i,'libaom'],[/dav1d/i,'dav1d'],[/openh264/i,'OpenH264'],[/ffmpeg/i,'FFmpeg'],[/media\s*foundation/i,'Media Foundation'],[/d3d11/i,'D3D11'],[/dxva/i,'DXVA'],[/nvenc/i,'NVENC'],[/quick\s*sync|\bqsv\b/i,'QSV'],[/\bamf\b/i,'AMF'],[/external/i,'external']])if(pattern.test(value))return label;
    return 'other';
  };
  const encoding=mid=>{
    const sender=pc.getTransceivers().find(t=>t.mid===mid)?.sender;
    const params=sender?.getParameters(),e=params?.encodings?.[0],r=rows.find(item=>item.type==='outbound-rtp'&&item.mid===mid);
    const source=report.get(r?.mediaSourceId),codec=report.get(r?.codecId),fmtp=codec?.sdpFmtpLine,encodingCodec=e?.codec?.mimeType;
    return {active:!!sender?.track&&sender.track.readyState==='live'&&e?.active!==false,
      maxBitrate:finite(e?.maxBitrate),maxFramerate:finite(e?.maxFramerate),scaleResolutionDownBy:finite(e?.scaleResolutionDownBy),
      priority:e?.priority??null,networkPriority:e?.networkPriority??null,degradationPreference:params?.degradationPreference??null,
      bytes:finite(r?.bytesSent),frames:finite(r?.framesEncoded),frameWidth:finite(r?.frameWidth),frameHeight:finite(r?.frameHeight),
      framesPerSecond:finite(r?.framesPerSecond),sourceWidth:finite(source?.width),sourceHeight:finite(source?.height),sourceFps:finite(source?.framesPerSecond),sourceFrames:finite(source?.frames),
      targetBitrate:finite(r?.targetBitrate),qualityLimitationReason:r?.qualityLimitationReason??null,
      codec:codec?.mimeType??null,
      ...(mid==='1'?{codecFmtp:typeof fmtp==='string'&&/^[A-Za-z0-9._; =-]{1,256}$/.test(fmtp)?fmtp:null,
        framesSent:finite(r?.framesSent),packetsSent:finite(r?.packetsSent),retransmittedPacketsSent:finite(r?.retransmittedPacketsSent),totalPacketSendDelay:finite(r?.totalPacketSendDelay),
        keyFrames:finite(r?.keyFramesEncoded),qualityChanges:finite(r?.qualityLimitationResolutionChanges),totalEncodeTime:finite(r?.totalEncodeTime),
        encoder:family(r?.encoderImplementation),powerEfficientEncoder:typeof r?.powerEfficientEncoder==='boolean'?r.powerEfficientEncoder:null,
        getParametersEncodingCodec:typeof encodingCodec==='string'&&/^video\/(vp8|h264|vp9|av1)$/i.test(encodingCodec)?encodingCodec:null,
        negotiatedPrimaryCodecs:[...new Set((params?.codecs||[]).filter(c=>/^video\/(vp8|h264|vp9|av1)$/i.test(c.mimeType)).map(c=>c.mimeType))],
        negotiatedRepairCodecs:[...new Set((params?.codecs||[]).filter(c=>/^video\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType)).map(c=>c.mimeType))]}:{})};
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
  const encodeTime=delta(first.screen,last.screen,'totalEncodeTime');
  const queueSeconds=delta(first.screen,last.screen,'totalPacketSendDelay'),sentPackets=delta(first.screen,last.screen,'packetsSent');
  const rate=key=>{const d=delta(first.screen,last.screen,key);return d!==null&&d>=0?rounded(d/elapsed):null;};
  return {availableBps:available.length?{first:available[0],minimum:Math.min(...available),mean:Math.round(available.reduce((a,b)=>a+b,0)/available.length),last:available.at(-1)}:null,
    transmittedBytes:{system:delta(first.system,last.system,'bytes'),voice:delta(first.voice,last.voice,'bytes'),video:delta(first.screen,last.screen,'bytes')},
    capturedFps:rate('sourceFrames'),encodedFps:rate('frames'),sentFps:rate('framesSent'),encodeMsPerFrame:encodedFrames>0&&encodeTime!==null&&encodeTime>=0?rounded(1000*encodeTime/encodedFrames):null,
    keyFrames:delta(first.screen,last.screen,'keyFrames'),qualityChanges:delta(first.screen,last.screen,'qualityChanges'),
    packetsSent:sentPackets,retransmittedPacketsSent:delta(first.screen,last.screen,'retransmittedPacketsSent'),
    sendQueueMs:sentPackets>0&&queueSeconds!==null&&queueSeconds>=0?rounded(1000*queueSeconds/sentPackets):null,
    finalScreen:last.screen,finalVoice:last.voice,finalSystem:last.system,caps};
}

function videoDelta(before,after,elapsed){
  const d=key=>delta(before,after,key),bytes=d('bytesReceived'),decoded=d('framesDecoded'),decodeTime=d('totalDecodeTime'),lost=d('packetsLost'),received=d('packetsReceived');
  const rate=key=>{const n=d(key);return n!==null&&n>=0?rounded(n/elapsed):null;};
  return {codec:after.codec,codecFmtp:after.codecFmtp,decoder:after.decoder,powerEfficientDecoder:after.powerEfficientDecoder,
    receivedFps:rate('framesReceived'),decodedFps:rate('framesDecoded'),receivedMbps:bytes!==null&&bytes>=0?rounded(bytes*8/elapsed/1e6):null,
    decodeMsPerFrame:decoded>0&&decodeTime!==null&&decodeTime>=0?rounded(1000*decodeTime/decoded):null,
    packetsReceived:received,packetsLost:lost,lossPercent:received!==null&&received>=0&&lost!==null&&received+Math.max(0,lost)>0?rounded(100*Math.max(0,lost)/(received+Math.max(0,lost))):null,
    retransmittedPacketsReceived:d('retransmittedPacketsReceived'),droppedFrames:d('framesDropped'),keyFrames:d('keyFramesDecoded'),freezeCount:d('freezeCount'),freezeSeconds:rounded(d('totalFreezesDuration'))};
}

async function appProcessEvidence(app){
  return app.evaluate(({app})=>{
    const metrics=app.getAppMetrics(),status=app.getGPUFeatureStatus();
    const sum=(rows,select)=>{const values=rows.map(select).filter(Number.isFinite);return values.length?Number(values.reduce((a,b)=>a+b,0).toFixed(2)):null;};
    const cpu=rows=>sum(rows,r=>r.cpu?.percentCPUUsage);
    const memory=sum(metrics,r=>Number.isFinite(r.memory?.workingSetSize)?r.memory.workingSetSize/1024:null);
    return {processCpuPercent:cpu(metrics),rendererCpuPercent:cpu(metrics.filter(r=>r.type==='Tab')),gpuProcessCpuPercent:cpu(metrics.filter(r=>r.type==='GPU')),
      workingSetMiB:memory,videoEncodeFeature:status.video_encode??null,videoDecodeFeature:status.video_decode??null,hardwareAccelerationEnabled:app.isHardwareAccelerationEnabled()};
  });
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
  const txRate=key=>{const d=delta(before.tx.screen,after.tx.screen,key);return d!==null&&d>=0?rounded(d/elapsed):null;};
  const compact=row=>({concealmentPercent:row.nonSilentConcealmentPercent,acceleratedMsPerSecond:row.acceleratedMsPerSecond,
    slowedMsPerSecond:row.slowedMsPerSecond,meanBufferMs:row.meanBufferMs,meanTargetBufferMs:row.meanTargetBufferMs,meanMinimumBufferMs:row.meanMinimumBufferMs,
    lostPackets:row.lostPackets,discardedPackets:row.discardedPackets,bytes:row.bytes});
  return {elapsedSeconds:rounded(elapsed),voice:compact(voice),system:compact(system),
    measuredPCM:{sender:tapDelta(before.sender.taps.sender,after.sender.taps.sender),viewer:tapDelta(before.viewer.taps.system,after.viewer.taps.system)},
    video:{width:after.rx.video.frameWidth,height:after.rx.video.frameHeight,fps:rounded(delta(before.rx.video,after.rx.video,'framesDecoded')/elapsed),
      ...videoDelta(before.rx.video,after.rx.video,elapsed),capturedFps:txRate('sourceFrames'),encodedFps:txRate('frames'),
      meanBufferMs:videoBuffer('jitterBufferDelay'),meanTargetBufferMs:videoBuffer('jitterBufferTargetDelay'),meanMinimumBufferMs:videoBuffer('jitterBufferMinimumDelay')},
    finalCaps:{videoBitrate:after.tx.screen.maxBitrate,videoFps:after.tx.screen.maxFramerate,systemBitrate:after.tx.system.maxBitrate,
      systemPriority:after.tx.system.priority,availableOutgoingBitrate:after.tx.availableOutgoingBitrate}};
}

// This optional local measurement never enumerates GPU names, IDs, driver
// versions or processes. Another local app can contribute to these readings.
async function sampleNvidia(){
  if(!nvidiaEvidence)return null;
  return new Promise(resolve=>execFile('nvidia-smi',['--query-gpu=utilization.encoder,utilization.decoder','--format=csv,noheader,nounits'],
    {timeout:900,windowsHide:true,maxBuffer:4096},(error,stdout)=>{
      if(error)return resolve(null);
      const rows=stdout.trim().split(/\r?\n/).map(line=>line.match(/^\s*(\d{1,3}),\s*(\d{1,3})\s*$/)).filter(Boolean).map(row=>row.slice(1).map(Number)).filter(row=>row.every(value=>value<=100));
      resolve(rows.length?{encoder:Math.max(...rows.map(row=>row[0])),decoder:Math.max(...rows.map(row=>row[1]))}:null);
    }));
}
function gpuSummary(samples){
  const rows=samples.filter(Boolean);
  const field=key=>rows.length?{mean:rounded(rows.reduce((sum,row)=>sum+row[key],0)/rows.length),peak:Math.max(...rows.map(row=>row[key]))}:null;
  return {scope:'system-wide maximum utilization across NVIDIA GPUs',validSamples:rows.length,attemptedSamples:samples.length,encoder:field('encoder'),decoder:field('decoder')};
}

// Test-only, after an unforced clean-route phase. A resolved setParameters()
// promise is not codec-switch evidence: require the sender and actual
// decoded receiver to report the new negotiated media codec and advancing
// counters. An older Chromium can ignore an unknown dictionary field.
async function probeLiveCodecSwitch(host,viewer){
  const [beforeTx,beforeRx]=await Promise.all([host.evaluate(outbound),viewer.evaluate(inbound)]);
  const prepared=await host.evaluate(async current=>{
    const sender=window.qaPC.getTransceivers().find(t=>t.mid==='1')?.sender,params=sender?.getParameters();
    if(!sender?.track||!params?.encodings?.length)return {status:'no-active-sender'};
    window.qaSwitchTrack=sender.track;
    const primary=(params.codecs||[]).filter(c=>/^video\/(vp8|h264|vp9|av1)$/i.test(c.mimeType));
    const candidate=['H264','VP8','VP9','AV1'].map(mime=>primary.find(c=>c.mimeType.toLowerCase()==='video/'+mime.toLowerCase()&&c.mimeType.toLowerCase()!==current.toLowerCase())).find(Boolean);
    const readback=params.encodings[0].codec?.mimeType??null;
    if(!candidate)return {status:'no-other-negotiated-codec',readback,negotiated:[...new Set(primary.map(c=>c.mimeType))]};
    const field=c=>({mimeType:c.mimeType,clockRate:c.clockRate,...(c.channels!==undefined?{channels:c.channels}:{}),...(c.sdpFmtpLine?{sdpFmtpLine:c.sdpFmtpLine}:{})});
    try{
      params.encodings[0].codec=field(candidate);await sender.setParameters(params);
      return {status:'accepted',requested:candidate.mimeType,readbackBefore:readback,readbackAfter:sender.getParameters().encodings[0]?.codec?.mimeType??null};
    }catch(error){return {status:'rejected',requested:candidate.mimeType,readbackBefore:readback,errorName:['InvalidModificationError','InvalidStateError','OperationError','NotSupportedError','TypeError'].includes(error?.name)?error.name:'other'};}
  },beforeTx.screen.codec||'');
  const result={...prepared,initialCodec:beforeTx.screen.codec,initialReceiverCodec:beforeRx.video.codec};
  if(prepared.status==='accepted'){
    const start=Date.now();let observed=null;
    while(Date.now()-start<12000){
      await wait(400);
      const [tx,rx]=await Promise.all([host.evaluate(outbound),viewer.evaluate(inbound)]);
      if(tx.screen.codec?.toLowerCase()===prepared.requested.toLowerCase()&&rx.video?.codec?.toLowerCase()===prepared.requested.toLowerCase()){
        if(observed&&rx.video.framesDecoded>observed.frames&&rx.video.bytesReceived>observed.bytes){result.status='actual-switch';result.elapsedMs=Date.now()-start;break;}
        observed={frames:rx.video.framesDecoded,bytes:rx.video.bytesReceived};
      }
    }
    const [tx,rx]=await Promise.all([host.evaluate(outbound),viewer.evaluate(inbound)]);
    if(result.status==='accepted')result.status='accepted-no-decoded-switch-observed';
    result.finalCodec=tx.screen.codec;result.finalReceiverCodec=rx.video?.codec??null;
    result.getParametersEncodingCodec=tx.screen.getParametersEncodingCodec;
    result.sameTrack=await host.evaluate(()=>window.qaPC.getTransceivers().find(t=>t.mid==='1')?.sender.track===window.qaSwitchTrack);
    result.finalCaps={bitrate:tx.screen.maxBitrate,fps:tx.screen.maxFramerate,scale:tx.screen.scaleResolutionDownBy};
    result.restoration=await host.evaluate(async initial=>{
      const sender=window.qaPC.getTransceivers().find(t=>t.mid==='1')?.sender,params=sender?.getParameters();
      const candidates=params?.codecs?.filter(c=>c.mimeType.toLowerCase()===initial.codec.toLowerCase())||[];
      const match=candidates.find(c=>(c.sdpFmtpLine||'')===(initial.codecFmtp||''))||candidates[0];
      if(!match||!params?.encodings?.length)return 'unavailable';
      try{params.encodings[0].codec={mimeType:match.mimeType,clockRate:match.clockRate,...(match.sdpFmtpLine?{sdpFmtpLine:match.sdpFmtpLine}:{})};await sender.setParameters(params);return 'accepted';}
      catch{return 'rejected';}
    },beforeTx.screen);
    if(result.restoration==='accepted'){
      const start=Date.now();let observed=null;
      while(Date.now()-start<12000){
        await wait(400);
        const [tx,rx]=await Promise.all([host.evaluate(outbound),viewer.evaluate(inbound)]);
        if(tx.screen.codec?.toLowerCase()===beforeTx.screen.codec?.toLowerCase()&&rx.video?.codec?.toLowerCase()===beforeTx.screen.codec?.toLowerCase()){
          if(observed&&rx.video.framesDecoded>observed.frames&&rx.video.bytesReceived>observed.bytes){result.restoration='actual-restoration';result.restorationElapsedMs=Date.now()-start;break;}
          observed={frames:rx.video.framesDecoded,bytes:rx.video.bytesReceived};
        }
      }
      if(result.restoration==='accepted')result.restoration='accepted-no-decoded-restoration-observed';
      const [tx,rx]=await Promise.all([host.evaluate(outbound),viewer.evaluate(inbound)]);
      result.restoredCodec=tx.screen.codec;result.restoredReceiverCodec=rx.video?.codec??null;
    }
  }
  console.log('CODEC SWITCH '+JSON.stringify(result));
  return result;
}

async function run(nat){
  const {app,page:host}=await open('host',nat),{app:viewerApp,page:g}=await open('viewer',nat);
  if(compareCodec||codecCapabilities){
    const args={width:canvasWidth,height:canvasHeight,fps:canvasFps,bitrate:Number(videoCap||32)*1e6||32000000,details:codecCapabilities};
    const [hostCaps,viewerCaps]=await Promise.all([host.evaluate(localVideoCapabilities,args),g.evaluate(localVideoCapabilities,args)]);
    console.log('CODEC CAPABILITIES '+JSON.stringify({profile:{width:args.width,height:args.height,fps:args.fps,bitrate:args.bitrate},host:hostCaps,viewer:viewerCaps}));
    if(forceCodec&&![hostCaps,viewerCaps].every(caps=>caps.setCodecPreferences&&caps.common.some(c=>c.toLowerCase()==='video/'+forceCodec.toLowerCase()))){
      console.log('CODEC SKIP '+JSON.stringify({codec:forceCodec,reason:'not advertised for both send and receive on both clients'}));return;
    }
  }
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
  const retrySetup=codecRetry?await host.evaluate(installCodecProbeFault):null;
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
  if(codecRetry)await confirmCodecProbeRetry(host,g,retrySetup);
  if(forceCodec){
    const tx=await host.evaluate(outbound),wanted='video/'+forceCodec.toLowerCase();
    assert.equal(tx.screen.codec?.toLowerCase(),wanted,'Actual sender negotiated a different video codec');
    assert.equal(startup.video.codec?.toLowerCase(),wanted,'Actual receiver negotiated a different video codec');
  }
  if(verifyPreview){
    const previewMode=async mode=>{
      await host.click('#studioBtn');await host.selectOption('#localScreenPreview',mode);await host.click('#closeSettingsDialog');
    };
    await previewMode('always');
    await host.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0);
    await host.evaluate(()=>{
      window.qaPreviewTrack=qaPC.getTransceivers().find(t=>t.mid==='1').sender.track;
      window.qaMovingVideo=true;
    });
    const sameTrack=()=>window.qaPreviewTrack?.readyState==='live'&&qaPC.getTransceivers().find(t=>t.mid==='1').sender.track===window.qaPreviewTrack;
    const hidden=()=>document.querySelector('#remoteVideo').srcObject===null;
    const visible=()=>document.querySelector('#remoteVideo').srcObject?.getVideoTracks()[0]===window.qaPreviewTrack&&document.querySelector('#remoteVideo').videoWidth>0;
    const continued=async()=>{
      const before=await g.evaluate(inbound);await wait(2500);const after=await g.evaluate(inbound);
      assert(after.video.framesDecoded>before.video.framesDecoded&&after.video.bytesReceived>before.video.bytesReceived,'Hidden preview stopped sending real data');
      assert(after.system.bytesReceived>before.system.bytesReceived&&after.voice.bytesReceived>before.voice.bytesReceived,'Preview policy stopped an audio lane');
      assert(await host.evaluate(sameTrack),'Sender track replaced or stopped');
    };
    await host.click('#navFriends');await host.waitForFunction(hidden);await continued();
    await host.click('#navRoom');await host.waitForFunction(visible);
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].minimize());
    await host.waitForFunction(hidden);await continued();
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].restore());
    await host.waitForFunction(visible);
    await previewMode('auto');
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].emit('focus'));
    await host.waitForFunction(visible);
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].emit('blur'));
    await host.waitForFunction(()=>document.querySelector('#remoteVideo').srcObject===null&&!document.querySelector('#localPreviewPaused').hidden);
    await continued();
    await app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].emit('focus'));
    await host.waitForFunction(visible);
    await previewMode('off');
    await host.waitForFunction(hidden);await continued();
    await host.click('#resumeLocalPreview');await host.waitForFunction(visible);
    assert.equal(await host.evaluate(()=>JSON.parse(localStorage.getItem('craftlink.settings.v1')).localScreenPreview),'always');
    // User preference is local; guest continues to display the original stream.
    assert(await g.locator('#remoteVideo').isVisible());
    console.log('PASS hidden local preview detached on navigation and native minimize; original track and decoded receiver frames continued, restored without recapture');
    console.log('PASS unfocused/off local preview paused and restored by policy; same sending track, advancing decoded video and both audio lanes, persistent user choice');
  }
  console.log('PCM START '+JSON.stringify({version:require(path.join(path.dirname(entry),'../package.json')).version,route:startup.route,
    phaseSeconds:seconds,phases:selected.map(p=>p.name),continuousSource:true,clockStressPpm:2000,videoCapMbps:videoCap??null,networkMbps,
    videoProfile:videoProfile??(videoCap!==undefined?'720p30':null),canvas:{width:canvasWidth,height:canvasHeight,fps:canvasFps},verifyCaps,forceCodec:forceCodec??null}));

  for(const phase of selected){
    const drawsBefore=await host.evaluate(({moving,cadenceMs})=>{
      window.qaMovingVideo=!!moving;window.qaVideoCadenceMs=cadenceMs||0;return window.qaVideoDraws;
    },phase);
    const nativeBefore=await app.evaluate((_electron,config)=>globalThis.qaConfigurePCM(config),phase.pcm||{});
    nat.shape(phase.network||null);const netBefore=nat.stats();
    await Promise.all([host.evaluate(()=>qaPCMReset()),g.evaluate(()=>qaPCMReset())]);
    if(compareCodec)await Promise.all([appProcessEvidence(app),appProcessEvidence(viewerApp)]);
    const [before,senderBefore,viewerBefore,txBefore]=await Promise.all([g.evaluate(inbound),host.evaluate(()=>qaPCMRead()),g.evaluate(()=>qaPCMRead()),host.evaluate(outbound)]);
    const start=Date.now(),samples=[before],txSamples=[txBefore];
    const gpuSamples=[];
    const timed=[{at:start,rx:before,tx:txBefore,sender:senderBefore,viewer:viewerBefore}];
    const phaseDuration=phase.name==='recovered'?recoverySeconds:seconds;
    while(Date.now()-start<phaseDuration*1000){
      await wait(1000);const [rx,tx,sender,viewer,gpu]=await Promise.all([g.evaluate(inbound),host.evaluate(outbound),
        host.evaluate(()=>qaPCMRead()),g.evaluate(()=>qaPCMRead()),sampleNvidia()]);
      if(nvidiaEvidence)gpuSamples.push(gpu);
      samples.push(rx);txSamples.push(tx);timed.push({at:Date.now(),rx,tx,sender,viewer});
    }
    const end=Date.now(),after=samples.at(-1),elapsed=(end-start)/1000;
    const [nativeAfter,sender,viewer,picture,heard,drawsAfter,processEvidence]=await Promise.all([app.evaluate(()=>globalThis.qaPCMState()),
      host.evaluate(()=>qaPCMRead()),g.evaluate(()=>qaPCMRead()),host.evaluate(()=>qaPulseEvents()),g.evaluate(()=>qaPulseEvents()),host.evaluate(()=>window.qaVideoDraws),
      compareCodec?Promise.all([appProcessEvidence(app),appProcessEvidence(viewerApp)]):null]);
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
        width:after.video.frameWidth,height:after.video.frameHeight,bytes:delta(before.video,after.video,'bytesReceived'),...videoDelta(before.video,after.video,elapsed)},
      rttMs:rounded(after.rttMs),maxJitterMs:{system:rounded(1000*Math.max(...samples.map(s=>s.system?.jitter||0))),voice:rounded(1000*Math.max(...samples.map(s=>s.voice?.jitter||0)))},
      receiverTargetMs:after.receiverTargetMs,videoReceiverTargetMs:after.videoReceiverTargetMs,network:{forwarded:netAfter.forwarded-netBefore.forwarded,dropped:netAfter.dropped-netBefore.dropped},
      marker:{outputPictureMinusAudio:marker.outputPictureMinusAudio,sourcePictureMinusAudio:marker.sourcePictureMinusAudio,receivedPictureMinusAudio:marker.receivedPictureMinusAudio}};
    result.senderTransport=outboundSummary(txSamples,elapsed);
    if(processEvidence)result.resources={host:processEvidence[0],viewer:processEvidence[1]};
    if(nvidiaEvidence)result.nvidiaUtilization=gpuSummary(gpuSamples);
    if(compareCodec){
      // Automatic mode can change the negotiated codec during startup. The
      // final codec alone must not mislabel mixed-codec phase averages.
      result.codecTimeline=[];
      for(const row of timed){
        const state={sender:row.tx.screen.codec,senderFormat:row.tx.screen.codecFmtp,selectedEncoding:row.tx.screen.getParametersEncodingCodec,
          receiver:row.rx.video?.codec??null,receiverFormat:row.rx.video?.codecFmtp??null};
        const previous=result.codecTimeline.at(-1);
        if(previous&&Object.entries(state).every(([key,value])=>previous[key]===value))continue;
        result.codecTimeline.push({atSeconds:rounded((row.at-start)/1000),...state});
      }
    }
    if(elapsed>=20){
      const last=timed.at(-1),firstEight=timed.find(s=>s.at-start>=8000),tailStart=timed.find(s=>s.at>=last.at-12000);
      result.early=timedSummary(timed[0],firstEight);result.tail=timedSummary(tailStart,last);
      result.marker.tailOutputPictureMinusAudio=compareEvents({...picture,...heard},tailStart.at,last.at-1000).outputPictureMinusAudio;
    }
    if(phase.name==='recovered'&&recoverySeconds>seconds){
      const startRow=timed[0],at28=timed.find(s=>s.at-start>=seconds*1000);
      if(at28){const tail28=timed.find(s=>s.at>=at28.at-12000);result.initialRecovery=timedSummary(tail28,at28);}
      // Require actual dimensions AND advancing frame counter on three
      // consecutive intervals; a stale nominal FPS is not recovery.
      let streak=0;result.recoveryMilestoneSeconds=null;
      for(let i=1;i<timed.length;i++){
        const row=timedSummary(timed[i-1],timed[i]);
        if(row.video.width>=canvasWidth&&row.video.height>=canvasHeight&&row.video.fps>=canvasFps*.75&&row.video.receivedMbps>0)streak++;
        else streak=0;
        if(streak===3){result.recoveryMilestoneSeconds=rounded((timed[i].at-startRow.at)/1000);break;}
      }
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
    if(forceCodec){
      const wanted='video/'+forceCodec.toLowerCase();
      for(const row of txSamples)assert.equal(row.screen.codec?.toLowerCase(),wanted,'Sender switched codec during benchmark');
      for(const row of samples)assert.equal(row.video?.codec?.toLowerCase(),wanted,'Receiver switched codec during benchmark');
      const negotiated=result.senderTransport.finalScreen.negotiatedPrimaryCodecs;
      assert(negotiated.length>0&&negotiated.every(c=>c.toLowerCase()===wanted),'Another primary video codec was negotiated');
    }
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
  if(codecSwitch){nat.shape(null);await probeLiveCodecSwitch(host,g);}
  if(codecRetry){
    // Verify the ordinary studio readout after—not during—the measured
    // phases. No additional panels or preview surface bias phase metrics.
    await host.click('#studioBtn');
    const line=await host.waitForFunction(()=>[...document.querySelectorAll('#studioSend .send-row small')]
      .map(row=>row.textContent).find(value=>value.split('→').length===3&&(value.match(/[\d,.]+ FPS/g)||[]).length>=2));
    console.log('STUDIO PIPELINE '+JSON.stringify({status:'visible-measured-rates',stages:await line.jsonValue()}));
  }
  console.log('PASS isolated continuous PCM, real audio samples, media counters and injected disturbances (compare phase metrics to judge quality)');
}

(async()=>{
  const nat=await localNat();
  try{
    // On a resource-starved runner, a renderer evaluation can stop
    // responding. Surface the failed phase rather than wait indefinitely.
    let timer;
    try{
      await Promise.race([run(nat),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Media fixture exceeded its time budget')),120000+(selected.length*seconds+recoverySeconds)*1000);})]);
    } finally {clearTimeout(timer);}
  }catch(error){
    console.error('MEDIA FIXTURE FAILED:',error.message);throw error;
  }finally{
    await Promise.allSettled(apps.map(async app=>{
      const child=app.process();let timer;
      try{await Promise.race([app.close(),new Promise(resolve=>{timer=setTimeout(resolve,8000);})]);}
      finally{clearTimeout(timer);if(child.exitCode===null&&child.signalCode===null)child.kill();}
    }));nat.close();
    const actual=fs.realpathSync(root),parent=fs.realpathSync(os.tmpdir());
    assert(path.dirname(actual)===parent&&path.basename(actual).startsWith('link-screen-audio-'));
    fs.rmSync(actual,{recursive:true,force:true,maxRetries:8,retryDelay:150});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
