import {GameLatency} from './game-latency.mjs';

// Codec choice must be scoped to the current sender and negotiated RTP list.
// MediaCapabilities is a local performance hint, not proof of hardware use.
const families=new Set(['video/vp8','video/vp9','video/h264','video/av1']);
const validFmtp=/^[a-zA-Z0-9;=.,_+ /-]*$/;
const maxCandidates=16, maxCache=8;
const maxRestoreAttempts=3;
const maxAdviceAttempts=3, maxProbeAttempts=2, retryDelayMs=1500;

const aboveFullHD=(width,height)=>width*height>1920*1080;
function vp8Behind(video){
  const p=video?.pipeline;
  // The host must actually be feeding moving frames. A low rate in the
  // guest's report, a static menu or congestion alone is not CPU evidence.
  return video?.codec==='VP8'&&video.reason==='none'&&p?.seconds>=.5&&p.seconds<=4&&
    Number.isFinite(p.captureFps)&&p.captureFps>=30&&Number.isFinite(p.encodedFps)&&
    p.encodedFps>=0&&p.encodedFps<Math.min(24,p.captureFps*.6)&&
    Number.isFinite(video.workMs)&&video.workMs>=30;
}

export function primaryCodec(codec){
  return typeof codec?.mimeType==='string' && families.has(codec.mimeType.toLowerCase()) && codec.clockRate===90000 &&
    (codec.sdpFmtpLine===undefined||typeof codec.sdpFmtpLine==='string'&&codec.sdpFmtpLine.length<=256&&validFmtp.test(codec.sdpFmtpLine));
}
const codecKey=codec=>`${codec.mimeType.toLowerCase()}|${codec.clockRate}|${codec.sdpFmtpLine||''}`;

// RTCRtpEncodingParameters.codec accepts RTCRtpCodec, not a payload number or
// an SDP string. Use exact parameters of a negotiated codec supplied by the UA.
export function encodingCodec(codec){
  if(!primaryCodec(codec))return null;
  return {mimeType:codec.mimeType,clockRate:codec.clockRate,...(codec.sdpFmtpLine?{sdpFmtpLine:codec.sdpFmtpLine}:{})};
}
export function sameCodec(a,b){return primaryCodec(a)&&primaryCodec(b)&&codecKey(a)===codecKey(b);}

function negotiatedCandidates(negotiated,preferred){
  if(!Array.isArray(negotiated))return [];
  const entries=negotiated.slice(0,128);
  // An existing exact explicit encoding preference is the current default
  // for this sender, even when it is not first in the codec list.
  const current=entries.find(entry=>sameCodec(entry,preferred));
  const candidates=[],seen=new Set();
  for(const entry of current?[current,...entries]:entries){
    if(!primaryCodec(entry))continue;
    const key=codecKey(entry);if(seen.has(key))continue;
    seen.add(key);candidates.push(encodingCodec(entry));
    if(candidates.length>=maxCandidates)break;
  }
  return candidates;
}

function profileOf(value){
  const {width,height,fps,bitrate}=value||{};
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<640||width>3840||height<480||height>2160||
    !Number.isFinite(fps)||fps<45||fps>60||!Number.isSafeInteger(bitrate)||bitrate<1e6||bitrate>32e6)return null;
  // Query for expensive high-frame-rate source pixel throughput, not an
  // exact preset rectangle. A normal FHD window (e.g. 1920x1040@60) can be
  // as demanding as undocked 1080p60. Retain the FHD45 work floor so lower
  // rates and 720p60 do not pay for this optional optimization.
  if(width*height*fps<1920*1080*45)return null;
  return {width,height,framerate:fps,bitrate};
}

export class ScreenCodecAdvisor{
  constructor({encodingInfo=config=>globalThis.navigator?.mediaCapabilities?.encodingInfo(config),timeoutMs=850,clock=()=>performance.now()}={}){
    this.encodingInfo=encodingInfo;this.timeoutMs=timeoutMs;this.clock=clock;this.cache=new Map();this.closed=false;this.abort=new AbortController();
  }
  close(){this.closed=true;this.abort.abort();this.cache.clear();}

  async advise(negotiated,profile,preferred){return (await this.decision(negotiated,profile,preferred)).codec;}

  decision(negotiated,profile,preferred){
    const video=profileOf(profile);
    const kept=reason=>Promise.resolve({codec:null,reason});
    if(this.closed||!video)return kept('not-applicable');
    // Keep UA order, exact profile variants, and a bounded number of queries.
    const candidates=negotiatedCandidates(negotiated,preferred);
    if(candidates.length<2)return kept('no-alternative');
    const key=JSON.stringify([video,candidates.map(codecKey)]);
    let entry=this.cache.get(key);
    if(entry){
      if(entry.task)return entry.task;
      if(!entry.result.retryAt||this.clock()<entry.result.retryAt)return Promise.resolve(entry.result);
    }else{
      // The room keeps a few results and drops them on leave. Only an
      // incomplete probe can consume its one retry, never a definitive no.
      if(this.cache.size>=maxCache)return kept('cache-limit');
      entry={attempts:0};this.cache.set(key,entry);
    }
    entry.attempts++;
    entry.task=this.probe(candidates,video).then(result=>{
      entry.result={...result,...(result.reason==='probe-timeout'&&entry.attempts<maxProbeAttempts?{retryAt:this.clock()+retryDelayMs}:{})};
      entry.task=null;return entry.result;
    });
    return entry.task;
  }
  async probe(candidates,video){
    let timer,aborted,finish;
    const results=candidates.map(()=> 'pending');
    const decide=(deadline=false)=>{
      if(this.closed)return {codec:null,reason:'closed'};
      // A timeout or rejected default prediction is not evidence that the
      // original is inefficient. Require a definite default answer before
      // selecting another already negotiated option.
      if(results[0]==='efficient')return {codec:null,reason:'efficient-default'};
      if(results[0]==='other'){
        const index=results.indexOf('efficient');
        if(index>0&&(deadline||!results.slice(1,index).includes('pending')))
          return {codec:candidates[index],reason:'efficient-alternative'};
      }
      if(!deadline&&results.includes('pending'))return null;
      return {codec:null,reason:results.includes('pending')?'probe-timeout':'no-affirmative-alternative'};
    };
    try{
      const progress=new Promise(resolve=>{finish=resolve;});
      for(const [index,codec] of candidates.entries())(async()=>{
        const contentType=codec.mimeType+(codec.sdpFmtpLine?';'+codec.sdpFmtpLine:'');
        try{
          const result=await this.encodingInfo({type:'webrtc',video:{...video,contentType}});
          results[index]=['supported','smooth','powerEfficient'].every(field=>typeof result?.[field]==='boolean')?
            result.supported&&result.smooth&&result.powerEfficient?'efficient':'other':'unknown';
        }catch{results[index]='unknown';}
        const ready=decide();if(ready)finish(ready);
      })();
      // An unrelated hanging format cannot discard a known efficient
      // alternative. On deadline, retain only the affirmative observations
      // obtained within this bounded probe; late results do not affect it.
      const decision=await Promise.race([progress,new Promise(resolve=>{timer=setTimeout(()=>resolve(decide(true)),this.timeoutMs);}),
        new Promise(resolve=>{aborted=()=>resolve({codec:null,reason:'closed'});this.abort.signal.addEventListener('abort',aborted,{once:true});if(this.closed)aborted();})]);
      return this.closed?{codec:null,reason:'closed'}:decision;
    }finally{clearTimeout(timer);if(aborted)this.abort.signal.removeEventListener('abort',aborted);}
  }
}

// Used only for a locally owned screen lane, after ordinary RTP parameters
// have been applied. No SDP rewriting or new negotiation is required. Older
// engines may reject/ignore encoding.codec; ordinary negotiation stays intact.
export class ScreenSenderCodec{
  constructor(advisor=new ScreenCodecAdvisor(),{clock=()=>performance.now()}={}){
    this.advisor=advisor;this.clock=clock;this.states=new WeakMap();this.closed=false;
  }
  close(){this.closed=true;this.advisor.close();this.states=new WeakMap();}

  async restore(sender,state,current,preferOriginal=false){
    if(!state.override)return true;
    if(!current())return false;
    if(state.restoreAttempts>=maxRestoreAttempts){
      // Subsequent ordinary negotiation may already have removed the choice.
      // Inspect once on another lifecycle action but issue no more writes.
      try{
        const codec=sender.getParameters().encodings?.[0]?.codec;
        if(!codec||sameCodec(codec,state.original)){state.override=false;state.applied=false;return true;}
      }catch{}
      return false;
    }
    state.restoreAttempts++;
    try{
      let params=sender.getParameters();
      if(params.encodings?.length!==1)return false;
      let selection=preferOriginal?(state.recovery||state.original):state.explicitOriginal;
      if(selection&&!params.codecs?.some(codec=>sameCodec(codec,selection)))selection=null;
      if(selection)params.encodings[0].codec=selection;else delete params.encodings[0].codec;
      await sender.setParameters(params);
      params=sender.getParameters();
      let readback=params.encodings?.[0]?.codec;
      // Some browser builds may ignore removal of an optional member. Do
      // not declare recovery if the attempted alternate is still selected.
      if(!selection&&readback&&!sameCodec(readback,state.original)&&
        current()&&state.restoreAttempts<maxRestoreAttempts&&params.encodings?.length===1&&params.codecs?.some(codec=>sameCodec(codec,state.original))){
        selection=state.original;params.encodings[0].codec=selection;state.restoreAttempts++;
        await sender.setParameters(params);readback=sender.getParameters().encodings?.[0]?.codec;
      }
      if(selection?!sameCodec(readback,selection):!!readback&&!sameCodec(readback,state.original))return false;
      state.applied=false;state.override=preferOriginal;state.restoreAttempts=0;
      return true;
    }catch{return false;}
  }

  async update(sender,track,profile,current=()=>true){
    if(this.closed||!current())return;
    const previous=this.states.get(sender);
    const requested=track&&profileOf(profile);
    if(previous&&(!requested||previous.track!==track)){
      if(!await this.restore(sender,previous,current))return;
      this.states.delete(sender);
    }
    if(!requested||!current()||this.closed)return;
    let state=this.states.get(sender);
    if(!state){state={track,applied:false,override:false,failed:false,restorePending:false,restoreAttempts:0,adviceAttempts:0,retryAt:0};this.states.set(sender,state);}
    state.largeGame=requested.framerate>=55&&aboveFullHD(requested.width,requested.height);
    // At most one parameter write. A prior incomplete capability observation
    // is not a parameter write and can be retried a small bounded number of
    // times, including the case where negotiation exposes alternatives late.
    if(state.retryAt===null||state.adviceAttempts>=maxAdviceAttempts||state.processing)return;
    let before;
    try{before=sender.getParameters();}catch{}
    const preferred=before?.encodings?.[0]?.codec;
    const candidates=negotiatedCandidates(before?.codecs,preferred);
    const signature=JSON.stringify([before?.encodings?.length??0,candidates.map(codecKey)]);
    if(state.signature===signature&&this.clock()<state.retryAt)return;
    state.signature=signature;state.adviceAttempts++;state.retryAt=null;
    const retry=at=>{if(state.adviceAttempts<maxAdviceAttempts)state.retryAt=at??this.clock()+retryDelayMs;};
    if(before?.encodings?.length!==1||candidates.length<2){
      if(!(before?.encodings?.length>1))retry();return;
    }
    state.processing=true;
    const decision=await this.advisor.decision(before.codecs,profile,preferred);
    state.processing=false;
    if(this.closed||this.states.get(sender)!==state||sender.track!==track)return;
    if(!current()){retry();return;}
    const chosen=decision.codec;
    if(!chosen){if(decision.retryAt)retry(decision.retryAt);return;}
    try{
      const params=sender.getParameters(),exact=params.codecs?.find(codec=>sameCodec(codec,chosen));
      if(!exact||params.encodings?.length!==1){retry();return;}
      if(!current()||sender.track!==track)return;
      // Remember the original explicit choice (if present) and otherwise the
      // browser's first negotiated primary. Restore it if actual RTP stalls.
      state.explicitOriginal=encodingCodec(params.encodings[0].codec);
      state.original=state.explicitOriginal||encodingCodec(params.codecs.find(primaryCodec));
      if(sameCodec(state.original,exact))return;
      if(!sameCodec(state.original,candidates[0])){retry();return;}
      params.encodings[0].codec=encodingCodec(exact);
      await sender.setParameters(params);
      // The write may have succeeded even if a concurrent native state change
      // makes the following getParameters throw. Keep a conservative receipt.
      state.override=true;
      // Do not assume that a resolved call means that the engine implements
      // this optional member. No retries on a runtime that ignores it.
      const reported=sender.getParameters().encodings?.[0]?.codec;
      state.applied=sameCodec(reported,exact);
      if(state.applied){
        state.selected=encodingCodec(exact);state.at=performance.now();state.bad=0;
        if(!this.closed&&current()&&sender.track!==track&&await this.restore(sender,state,current))this.states.delete(sender);
      }else if(!reported||sameCodec(reported,state.original))state.override=false;
      else {state.failed=true;state.restorePending=true;}
    }catch{state.failed=true;state.restorePending=state.override;}
  }

  // A fast game may compare the hardware hint with the browser's original
  // codec once. Stay on the sender queue. Never choose an unnegotiated format.
  async reviewGame(sender,sample,current){
    const s=this.states.get(sender);
    if(this.closed||!s?.applied||s.failed||s.explicitOriginal||s.track!==sender.track||!current())return;
    const video=sample.video,now=this.clock(),testingVP8=s.kept||s.game?.trial;
    // At 1440p60 a VP8 experiment can stall the entire interactive path.
    // Keep an already confirmed efficient selection even if the network
    // inflated the playout buffer. Also handle a resize on the same track.
    if(s.largeGame||aboveFullHD(video?.sourceWidth,video?.sourceHeight)||aboveFullHD(video?.width,video?.height)){
      s.game=null;
      if(testingVP8)await this.fallback(sender,current);
      return;
    }
    if(testingVP8){
      // Some encoders keep reporting "none" while spending 60-100 ms per
      // frame. Stop the experiment even if no valid guest feedback arrives.
      const slow=sample.pairId&&vp8Behind(video),prev=s.slowVP8;
      if(slow&&prev?.pair===sample.pairId&&now-prev.at>=500&&now-prev.at<=4500){
        s.game=null;
        await this.fallback(sender,current);
        return;
      }
      s.slowVP8=slow?{pair:sample.pairId,at:now}:null;
    }
    if(s.kept){
      // A software win on a single connection does not justify adding CPU
      // load after a second guest joins or when the encoder falls behind.
      s.cpu=sample.video?.reason==='cpu'?(s.cpu||0)+1:0;
      if(!sample.eligible||s.cpu>=2||sample.turn&&sample.turn.grant!==s.kept)
        await this.fallback(sender,current);
      return;
    }
    if(s.reviewed||s.original?.mimeType.toLowerCase()!=='video/vp8'||(!s.game?.trial&&s.selected.mimeType.toLowerCase()!=='video/h264'))return;
    s.game??=new GameLatency();
    const action=s.game.sample({...sample,now});
    if(!action)return;
    if(action==='keep'){
      s.kept=sample.turn.grant;s.game=null;
      return;
    }
    if(action==='restore'){
      s.game=null;
      await this.fallback(sender,current);
      return;
    }
    try{
      const p=sender.getParameters();
      if(p.encodings?.length!==1||!sameCodec(p.encodings[0].codec,s.selected)||
        !p.codecs?.some(c=>sameCodec(c,s.original))){s.reviewed=true;s.game=null;return;}
      p.encodings[0].codec=s.original;
      // Remember the hardware selection even if the native write reports
      // an error after it took effect. Reuse bounded restoration on failure.
      s.recovery=s.selected;s.selected=s.original;
      await sender.setParameters(p);
      if(this.closed||this.states.get(sender)!==s)return;
      if(!sameCodec(sender.getParameters().encodings?.[0]?.codec,s.selected))throw Error();
      s.at=performance.now();s.bad=0;
    }catch{
      s.game=null;s.reviewed=true;
      if(s.recovery&&current())await this.fallback(sender,current);
    }
  }

  needsAdvice(sender,now=this.clock(),size,fps,bitrate){
    const state=this.states.get(sender);
    // A window can grow past the high-throughput threshold without a
    // renegotiation. Once update() sees that profile its normal bounds apply.
    if(!this.closed&&size&&state?.track!==sender.track&&sender.track?.readyState==='live'&&
      profileOf({...size,fps,bitrate}))return true;
    return !this.closed&&!!state&&state.track===sender.track&&sender.track?.kind==='video'&&sender.track.readyState==='live'&&
      !state.processing&&state.retryAt!==null&&state.adviceAttempts<maxAdviceAttempts&&now>=state.retryAt;
  }

  // Only an actual outbound interval can establish that a requested codec is
  // working. If new video ceases to progress with a moving source, or no video
  // report appears at all, withdraw the one-time choice instead of looping.
  needsFallback(sender,video,now=performance.now()){
    const state=this.states.get(sender);
    if(!state||state.track!==sender.track)return false;
    if(state.restorePending)return state.restoreAttempts<maxRestoreAttempts;
    if(!state.applied||state.failed||state.game?.trial)return false;
    const elapsed=now-state.at;
    if(video?.pipeline?.seconds>0 && video.pipeline.encodedFps>0 &&
      typeof video.codec==='string' && 'video/'+video.codec.toLowerCase()===state.selected.mimeType.toLowerCase()){
      state.bad=0;state.at=now;return false;
    }
    if(elapsed<6000)return false;
    const moving=(video?.pipeline?.captureFps??video?.sourceFps)>=12;
    if(video?.pipeline?.seconds>0 && moving)state.bad++;
    return state.bad>=2||elapsed>=12000&&(!video||moving);
  }

  async fallback(sender,current=()=>true){
    const state=this.states.get(sender);if(!state?.override||state.track!==sender.track||!current()||state.failed&&!state.restorePending)return;
    state.failed=true;state.restorePending=true;
    if(await this.restore(sender,state,current,true)||state.restoreAttempts>=maxRestoreAttempts)state.restorePending=false;
  }
}
