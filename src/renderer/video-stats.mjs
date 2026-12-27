// Receiver counters accumulate over the stream lifetime. Keep only a minute of
// samples per inbound video SSRC; discard the baseline after sleep or a reset.
function recentReception(s, previous) {
  const sample = {time:s.timestamp, received:s.packetsReceived, lost:s.packetsLost,
    freezes:s.freezeCount, duration:s.totalFreezesDuration, frames:s.framesDecoded, ssrc:s.ssrc};
  let window = previous?.window ?? [];
  const last = window.at(-1);
  if (last && (sample.ssrc !== last.ssrc || sample.time < last.time || sample.time - last.time > 10000 ||
      sample.frames < last.frames || sample.received < last.received || sample.freezes < last.freezes ||
      sample.duration < last.duration)) window = [];
  window = window.filter(row => row.time >= sample.time - 60000);
  const first = window[0];
  if (!first || sample.time - window.at(-1).time >= 1000) window.push(sample);
  if (!first || sample.time <= first.time) return {window, recent:null};
  const diff = key => Number.isFinite(sample[key]) && Number.isFinite(first[key])
    ? Math.max(0,sample[key]-first[key]) : null;
  const lost = diff('lost'), received = diff('received');
  const recent = {seconds:(sample.time-first.time)/1000, lost,
    lossPct:lost !== null && received !== null && lost+received > 0 ? 100*lost/(lost+received) : null,
    freezes:diff('freezes'), freezeSeconds:diff('duration')};
  return {window,recent};
}

const count=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const positiveNumber=value=>Number.isFinite(value)&&value>=0?value:null;
const difference=(value,old)=>value!==null&&old!==null&&value>=old?value-old:null;
const duration=(end,start)=>Number.isFinite(end)&&Number.isFinite(start)&&end>start&&end-start<=10000?(end-start)/1000:null;
const limitationKeys=['none','cpu','bandwidth','other'];

// Chromium may expose a detailed implementation/driver string. Only report
// fixed, coarse families, never copy the raw string or interpret it as proof
// of hardware encoding. A missing field differs from an unknown family.
export function videoImplementation(value){
  if(typeof value!=='string'||!value.trim())return null;
  if(value.length>256)return 'other';
  for(const [pattern,label] of [
    [/libvpx/i,'libvpx'],[/libaom/i,'libaom'],[/dav1d/i,'dav1d'],[/openh264/i,'OpenH264'],[/ffmpeg/i,'FFmpeg'],
    [/media\s*foundation/i,'Media Foundation'],[/d3d11/i,'D3D11'],[/dxva/i,'DXVA'],[/video\s*toolbox/i,'VideoToolbox'],
    [/va[- ]?api/i,'VA-API'],[/nvenc/i,'NVENC'],[/quick\s*sync|\bqsv\b/i,'QSV'],[/\bamf\b/i,'AMF'],[/external/i,'external']
  ])if(pattern.test(value))return label;
  return 'other';
}

// Old RTP rows can remain in getStats after a codec change. LINK currently
// sends one encoding per media MID (no simulcast). Choose the progressing row
// rather than displaying old resolution/loss or scaling a forwarded track
// using the dimensions of its previous encoding.
export function activeVideoRows(samples,direction,allowed){
  const selected=new Map();
  const counts=new Map();
  const rank=row=>{
    const fresh=row.pipeline?.seconds>0;
    const fps=row.pipeline?.[direction==='out'?'encodedFps':'decodedFps'];
    return fresh&&Number.isFinite(fps)&&fps>0?3:row.mbps>0?2:0;
  };
  for(const row of samples){
    if(row.direction!==direction||allowed&&!allowed.has(row.mid))continue;
    counts.set(row.mid,(counts.get(row.mid)||0)+1);
    const previous=selected.get(row.mid);
    if(!previous||rank(row)>rank(previous)||rank(row)===rank(previous)&&
      (row.pipeline?.[direction==='out'?'encodedFps':'decodedFps']??row.fps??0)>
      (previous.pipeline?.[direction==='out'?'encodedFps':'decodedFps']??previous.fps??0))selected.set(row.mid,row);
  }
  // During a codec switch, when neither old nor new SSRC has measurable
  // progress, there is no trustworthy active row yet. Keep the existing
  // adaptation state rather than treating an old row as current feedback.
  return [...selected.values()].filter(row=>counts.get(row.mid)===1||rank(row)>0);
}
export function activeOutboundVideo(samples,screenSenders){
  return activeVideoRows(samples,'out',screenSenders).map(row=>({...row,fpsLimit:screenSenders.get(row.mid)}));
}

// Independent diagnostics. Do not feed interval measurements, codec family,
// or power-efficiency hints back into the existing quality controller.
function pipelineSample(s,source,baseline,outbound){
  const snap={time:positiveNumber(s.timestamp),ssrc:s.ssrc,
    frames:count(outbound?s.framesEncoded:s.framesDecoded),bytes:count(outbound?s.bytesSent:s.bytesReceived),
    sent:count(s.framesSent),received:count(s.framesReceived),dropped:count(s.framesDropped),
    keyframes:count(s.keyFramesEncoded),changes:count(s.qualityLimitationResolutionChanges),
    packets:count(s.packetsSent),sendWait:positiveNumber(s.totalPacketSendDelay),
    limitations:Object.fromEntries(limitationKeys.map(key=>[key,positiveNumber(s.qualityLimitationDurations?.[key])])),
    source:outbound&&source&&typeof s.mediaSourceId==='string'?{id:s.mediaSourceId,time:positiveNumber(source.timestamp),frames:count(source.frames)}:null};
  const same=!!baseline&&baseline.ssrc===snap.ssrc;
  const stale=same&&snap.time!==null&&baseline.time!==null&&snap.time<=baseline.time;
  const reset=same&&((snap.frames!==null&&baseline.frames!==null&&snap.frames<baseline.frames)||
    (snap.bytes!==null&&baseline.bytes!==null&&snap.bytes<baseline.bytes));
  const seconds=same&&!reset&&!stale?duration(snap.time,baseline.time):null;
  const delta=key=>seconds===null?null:difference(snap[key],baseline[key]);
  const perSecond=key=>{const value=delta(key);return value===null?null:value/seconds;};
  const packets=delta('packets'),wait=delta('sendWait');
  let captureFps=null;
  if(seconds!==null&&snap.source&&baseline.source?.id===snap.source.id){
    const elapsed=duration(snap.source.time,baseline.source.time),frames=difference(snap.source.frames,baseline.source.frames);
    if(elapsed!==null&&frames!==null)captureFps=frames/elapsed;
  }
  if(same&&!reset&&snap.source&&baseline.source?.id===snap.source.id&&snap.source.time!==null&&baseline.source.time!==null&&snap.source.time<=baseline.source.time)
    snap.source=baseline.source;
  const pipeline={seconds,captureFps,encodedFps:outbound?perSecond('frames'):null,
    sentFps:outbound?perSecond('sent'):null,receivedFps:outbound?null:perSecond('received'),
    decodedFps:outbound?null:perSecond('frames'),droppedFrames:outbound?null:delta('dropped'),
    keyFrames:outbound?delta('keyframes'):null,resolutionChanges:outbound?delta('changes'):null,
    sendQueueMs:outbound&&packets>0&&wait!==null?1000*wait/packets:null,
    limitationSeconds:outbound?Object.fromEntries(limitationKeys.map(key=>{
      const elapsed=seconds===null?null:difference(snap.limitations[key],baseline.limitations[key]);
      return [key,elapsed!==null&&elapsed<=seconds*1.25+.5?elapsed:null];
    })):null,
    powerEfficient:typeof (outbound?s.powerEfficientEncoder:s.powerEfficientDecoder)==='boolean'?(outbound?s.powerEfficientEncoder:s.powerEfficientDecoder):null};
  return {pipeline,baseline:stale?baseline:snap};
}

// Keep source, encoded and decoded rates separate. Counter deltas include a frozen interval.
export function videoSamples(report, history, {freshInbound=false}={}) {
  const samples=[];
  const next=new Map();
  const nonnegative=value=>Number.isFinite(value)&&value>=0?value:null;
  for(const s of report.values()){
    if(s.kind!=='video'||!['inbound-rtp','outbound-rtp'].includes(s.type)||!/^\d+$/.test(s.mid))continue;
    const outbound=s.type==='outbound-rtp';
    const frames=outbound?s.framesEncoded:s.framesDecoded;
    const bytes=outbound?s.bytesSent:s.bytesReceived;
    if(!frames && !bytes)continue;
    const record=history.get(s.id);
    // A cached receive report must not renew the displayed measurement
    // or move its baseline backwards, even during overlap of two SSRCs.
    if(freshInbound&&!outbound&&(!Number.isFinite(s.timestamp)||
        record&&record.ssrc===s.ssrc&&s.timestamp<=record.time)){
      if(record)next.set(s.id,record);
      continue;
    }
    const reset=record && (frames<record.frames || bytes<record.bytes);
    const continuous=record && record.ssrc===s.ssrc && !reset && s.timestamp>=record.time &&
      s.timestamp-record.time<=10000;
    const prev=continuous ? record : undefined;
    const feedback=outbound?report.get(s.remoteId):s;
    // A remote-inbound timestamp is the arrival time of a receiver report.
    // Polling getStats again does not make that packet-loss observation new.
    const feedbackTime=feedback?.timestamp;
    const lastFeedback=outbound&&record?.ssrc===s.ssrc?record?.feedbackTime:undefined;
    const freshFeedback=outbound && Number.isFinite(feedbackTime) &&
      feedbackTime<=s.timestamp && s.timestamp-feedbackTime<=10000 &&
      (lastFeedback===undefined || feedbackTime>lastFeedback);
    const work=outbound?s.totalEncodeTime:s.totalDecodeTime;
    const emitted=s.jitterBufferEmittedCount,delay=s.jitterBufferDelay;
    const bufferMs=prev && emitted>prev.emitted && delay>=prev.delay
      ? 1000*(delay-prev.delay)/(emitted-prev.emitted) : null;
    const {window,recent} = outbound ? {} : recentReception(s,prev);
    const source=outbound?report.get(s.mediaSourceId):null;
    const pipeline=pipelineSample(s,source,record?.pipelineBaseline,outbound);
    next.set(s.id,{bytes,frames,work,emitted,delay,window,ssrc:s.ssrc,time:s.timestamp,
      feedbackTime:freshFeedback ? feedbackTime : lastFeedback,lost:s.packetsLost,received:s.packetsReceived,
      pipelineBaseline:pipeline.baseline});
    const workMs=prev && frames>prev.frames && Number.isFinite(prev.work) && Number.isFinite(work) && work>=prev.work
      ? (work-prev.work)*1000/(frames-prev.frames):null;
    const seconds=prev?(s.timestamp-prev.time)/1000:0;
    const delta=(value,old)=>seconds>0&&Number.isFinite(value)&&Number.isFinite(old)&&value>=old?(value-old)/seconds:null;
    const rate=delta(bytes,prev?.bytes);
    const mime=String(report.get(s.codecId)?.mimeType||'').split('/')[1];
    const received=delta(s.packetsReceived,prev?.received),lost=delta(s.packetsLost,prev?.lost);
    const inboundLoss=received!==null && lost!==null && received+lost>0?lost/(received+lost):null;
    samples.push({mid:s.mid,direction:outbound?'out':'in',width:s.frameWidth,height:s.frameHeight,
      encoder:outbound?videoImplementation(s.encoderImplementation):null,
      decoder:outbound?null:videoImplementation(s.decoderImplementation),pipeline:pipeline.pipeline,
      codec:/^(VP8|VP9|AV1|H264|H265)$/i.test(mime)?mime:null,
      fps:delta(frames,prev?.frames)??nonnegative(s.framesPerSecond),frames,
      mbps:rate===null?null:rate*8/1e6,sourceFps:nonnegative(source?.framesPerSecond),
      sourceWidth:nonnegative(source?.width),sourceHeight:nonnegative(source?.height),
      targetBitrate:outbound?nonnegative(s.targetBitrate):null,
      reason:['bandwidth','cpu','none','other'].includes(s.qualityLimitationReason)?s.qualityLimitationReason:null,
      workMs,bufferMs,recent,fractionLost:outbound?(freshFeedback?nonnegative(feedback.fractionLost):null):inboundLoss,
      dropped:nonnegative(s.framesDropped),freezes:nonnegative(s.freezeCount),lost:nonnegative(feedback?.packetsLost),
      jitterMs:nonnegative(feedback?.jitter)===null?null:feedback.jitter*1000});
  }
  return {samples,next};
}
