// Codec choice must be scoped to the current sender and negotiated RTP list.
// MediaCapabilities is a local performance hint, not proof of hardware use.
const families=new Set(['video/vp8','video/vp9','video/h264','video/av1']);
const validFmtp=/^[a-zA-Z0-9;=.,_+ /-]*$/;
const maxCandidates=16, maxCache=8;
const maxRestoreAttempts=3;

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

function profileOf(value){
  const {width,height,fps,bitrate}=value||{};
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<640||width>3840||height<480||height>2160||
    !Number.isFinite(fps)||fps<45||fps>60||!Number.isSafeInteger(bitrate)||bitrate<1e6||bitrate>32e6)return null;
  // This optimization is aimed at the expensive high-frame-rate profiles,
  // not cameras, low-rate text sharing or small resolution streams.
  if(width*height<1920*1080)return null;
  return {width,height,framerate:fps,bitrate};
}

export class ScreenCodecAdvisor{
  constructor({encodingInfo=config=>globalThis.navigator?.mediaCapabilities?.encodingInfo(config),timeoutMs=850}={}){
    this.encodingInfo=encodingInfo;this.timeoutMs=timeoutMs;this.cache=new Map();this.closed=false;this.abort=new AbortController();
  }
  close(){this.closed=true;this.abort.abort();this.cache.clear();}

  advise(negotiated,profile){
    const video=profileOf(profile);
    if(this.closed||!video||!Array.isArray(negotiated))return Promise.resolve(null);
    // Keep UA order, exact profile variants, and a bounded number of queries.
    const candidates=[];const seen=new Set();
    for(const entry of negotiated.slice(0,128)){
      if(!primaryCodec(entry))continue;
      const key=codecKey(entry);if(seen.has(key))continue;
      seen.add(key);candidates.push(encodingCodec(entry));
      if(candidates.length>=maxCandidates)break;
    }
    if(candidates.length<2)return Promise.resolve(null);
    const key=JSON.stringify([video,candidates.map(codecKey)]);
    if(this.cache.has(key))return this.cache.get(key);
    // No repeated probing of the same negotiated profile during periodic
    // quality changes. The room keeps a few results and drops them on leave.
    if(this.cache.size>=maxCache)return Promise.resolve(null);
    const task=this.probe(candidates,video);this.cache.set(key,task);return task;
  }
  async probe(candidates,video){
    let timer,aborted;
    try{
      const probes=Promise.all(candidates.map(async codec=>{
        const contentType=codec.mimeType+(codec.sdpFmtpLine?';'+codec.sdpFmtpLine:'');
        try{
          const result=await this.encodingInfo({type:'webrtc',video:{...video,contentType}});
          return result?.supported===true&&result.smooth===true&&result.powerEfficient===true;
        }catch{return false;}
      }));
      const results=await Promise.race([probes,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),this.timeoutMs);}),
        new Promise(resolve=>{aborted=()=>resolve(null);this.abort.signal.addEventListener('abort',aborted,{once:true});if(this.closed)aborted();})]);
      if(this.closed||!results)return null;
      // If the default is already predicted efficient, do not switch it. A
      // different codec is suggested only by an affirmative, exact probe.
      if(results[0])return null;
      const index=results.indexOf(true);return index>0?candidates[index]:null;
    }finally{clearTimeout(timer);if(aborted)this.abort.signal.removeEventListener('abort',aborted);}
  }
}

// Used only for a locally owned screen lane, after ordinary RTP parameters
// have been applied. No SDP rewriting or new negotiation is required. Older
// engines may reject/ignore encoding.codec; ordinary negotiation stays intact.
export class ScreenSenderCodec{
  constructor(advisor=new ScreenCodecAdvisor()){
    this.advisor=advisor;this.states=new WeakMap();this.closed=false;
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
      let selection=preferOriginal?state.original:state.explicitOriginal;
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
    if(this.states.has(sender))return; // one advice and one application per screen track
    let before;
    try{before=sender.getParameters();}catch{return;}
    if(before.encodings?.length!==1||!before.codecs?.length)return;
    const state={track,applied:false,override:false,failed:false,restorePending:false,restoreAttempts:0};this.states.set(sender,state);
    const chosen=await this.advisor.advise(before.codecs,profile);
    if(!chosen||this.closed||!current()||this.states.get(sender)!==state||sender.track!==track)return;
    try{
      const params=sender.getParameters(),exact=params.codecs?.find(codec=>sameCodec(codec,chosen));
      if(!exact||params.encodings?.length!==1||!current()||sender.track!==track)return;
      // Remember the original explicit choice (if present) and otherwise the
      // browser's first negotiated primary. Restore it if actual RTP stalls.
      state.explicitOriginal=encodingCodec(params.encodings[0].codec);
      state.original=state.explicitOriginal||encodingCodec(params.codecs.find(primaryCodec));
      if(sameCodec(state.original,exact))return;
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

  // Only an actual outbound interval can establish that a requested codec is
  // working. If new video ceases to progress with a moving source, or no video
  // report appears at all, withdraw the one-time choice instead of looping.
  needsFallback(sender,video,now=performance.now()){
    const state=this.states.get(sender);
    if(!state||state.track!==sender.track)return false;
    if(state.restorePending)return state.restoreAttempts<maxRestoreAttempts;
    if(!state.applied||state.failed)return false;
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
