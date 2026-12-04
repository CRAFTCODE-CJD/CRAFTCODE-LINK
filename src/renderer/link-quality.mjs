import {CpuAdaptation} from './cpu-adaptation.mjs';

// A ceiling on top of Chromium's congestion controller. Enter only on evidence from
// active media; leave room for Opus and retransmissions. Probe upward on clean samples
// even when the encoder is capped and the bandwidth estimate cannot grow on its own.
const levels = [
  { budget:780000, rate:430000, motion:[360,20], detail:[540,10] },
  { budget:1500000, rate:740000, motion:[540,24], detail:[720,12] },
  { budget:3000000, rate:1550000, motion:[720,30], detail:[1080,15] },
  { budget:5200000, rate:3000000, motion:[900,40], detail:[1440,20] },
];
// Approximate RTP/Opus cost including framing. Only the sending endpoint's
// currently active audio roles count; no global or remote-provided budget.
const trackCount=value=>Number.isSafeInteger(value)&&value>=0?Math.min(value,8):0;
export function mediaAudioReserve(tracks){
  return Math.max(84000,trackCount(tracks?.voice??1)*84000+trackCount(tracks?.system??0)*224000);
}
// Diagnostic feedback distinguishes experienced voice and screen-sound
// discontinuity. Neither audio-only flag is a video quality constraint.
export function voicePlayoutPressure(samples=[]){
  return samples.some(s=>/^\d+$/.test(s.mid)&&Number(s.mid)%3===0&&
    Number.isFinite(s.concealedPct)&&s.concealedPct>1.5&&Number.isFinite(s.jitterMs)&&s.jitterMs>12);
}
// Screen audio can conceal samples even on a healthy network (for example,
// after capture starvation). Keep this signal separate from video adaptation.
export function systemPlayoutPressure(samples=[]){
  return samples.some(s=>/^\d+$/.test(s.mid)&&Number(s.mid)%3===2&&Number.isFinite(s.concealedPct)&&s.concealedPct>1.5&&
    ((Number.isFinite(s.jitterMs)&&s.jitterMs>12) || s.discardedPackets>0 || s.lostPackets>0));
}
export class LinkQuality {
  constructor(){
    this.level=levels.length;this.bad=0;this.good=0;this.cpuAdaptation=new CpuAdaptation();
    this.probePenalty=0;this.probe=null;
  }
  observeRoute(pairId) {
    if (!pairId || pairId === this.pairId) return;
    this.pairId = pairId;
    this.baseRtt = undefined;
    this.good = this.bad = 0;
    this.probePenalty=0;this.probe=null;
    this.stableRtts = [];
    // Keep the sender ceiling until the new path has delivered clean samples.
  }

  sample({available,rttMs,video,active,receiverPressure=false,audioTracks,pairId}){
    this.observeRoute(pairId);
    const before=this.level;
    if(!active || !video.length){
      this.level=levels.length;this.good=this.bad=0;this.stableRtts=[];
      this.probePenalty=0;this.probe=null;
      const cpuChanged=this.cpuAdaptation.clear();return this.level!==before||cpuChanged;
    }
    if(Number.isFinite(rttMs))this.baseRtt=Math.min(this.baseRtt??rttMs,rttMs);
    const loss=video.some(v=>v.fractionLost>=0.04);
    const severeLoss=video.some(v=>v.fractionLost>=0.15);
    const missesCadence = sample => {
      const target = Math.min(sample.sourceFps, sample.fpsLimit ?? Infinity);
      return target >= 12 && Number.isFinite(sample.fps) && sample.fps < target * .65;
    };
    const slow=video.some(missesCadence);
    const {pressure:cpu,changed:cpuChanged}=this.cpuAdaptation.sample(video);
    const bandwidthSlow=video.some(v=>v.reason==='bandwidth' && missesCadence(v));
    const measured=Number.isFinite(available)&&available>0;
    const budget=measured?Math.max(0,(available*.82-mediaAudioReserve(audioTracks))/active):Infinity;
    let wanted=levels.findIndex(v=>budget<v.budget);
    if(wanted<0)wanted=levels.length;
    // A VPN can change the network below the existing ICE pair. Relearn the
    // RTT floor only after clean, consistently higher RTT and independent
    // evidence of headroom or a measured healthy sender queue/cadence.
    let queued=Number.isFinite(rttMs) && rttMs>(this.baseRtt??rttMs)+85;
    const headroom = measured && budget > (levels[this.level]?.budget ?? levels.at(-1).budget);
    const localSendWait=video.some(v=>Number.isFinite(v.pipeline?.sendQueueMs)&&v.pipeline.sendQueueMs>20);
    const stableDelivery=!loss&&!receiverPressure&&!localSendWait&&video.every(v=>(v.reason==='none'||v.reason==='bandwidth')&&v.fps>0);
    // Without headroom, require actual interval samples rather than treating
    // missing telemetry or a still-stalling sender as a healthy high-RTT path.
    const confirmedLowRate=measured&&stableDelivery&&video.every(v=>v.pipeline?.seconds>0&&
      Number.isFinite(v.pipeline.sendQueueMs)&&v.pipeline.sendQueueMs<=20&&!missesCadence(v));
    // A changed propagation delay is not by itself congestion. In particular,
    // a cap set during an outage can suppress the very headroom estimate that
    // the old relearning rule required, trapping high-RTT/VPN calls at 360p.
    if(queued&&stableDelivery&&(headroom||confirmedLowRate)){
      this.stableRtts ??= [];
      this.stableRtts.push(rttMs);
      if (this.stableRtts.length >= (headroom?8:6)) {
        const floor = Math.min(...this.stableRtts);
        if (Math.max(...this.stableRtts) - floor <= Math.max(20, floor * 0.15)) {
          this.baseRtt = floor;
          queued = false;
          this.stableRtts = [];
        } else this.stableRtts.shift();
      }
    } else this.stableRtts = [];
    // Chromium can already be reducing spatial detail while meeting the requested
    // cadence. A low estimate and that label alone must not impose another ceiling.
    // Audio-only discontinuity is diagnostic: use the existing video and
    // transport pressure policy, with the budget for active audio tracks.
    // Do not impose a separate audio-first video rung or block recovery.
    const delivering=video.some(v=>v.fps>0 && (Number.isFinite(v.fractionLost) || Number.isFinite(rttMs)));
    const queuePressure=queued&&(loss||receiverPressure||bandwidthSlow||localSendWait||!confirmedLowRate);
    const pressured=receiverPressure || loss || queuePressure || bandwidthSlow;
    if(receiverPressure && (loss || queued || slow))wanted=Math.min(wanted,Math.max(0,this.level-2));
    else if(loss && (queued || slow))wanted=Math.min(wanted,Math.max(0,this.level-1));
    if(this.probe)this.probe.age++;
    if(pressured && wanted<this.level){
      this.good=0;this.bad+=receiverPressure && loss?2:1;
      // A sharp capacity collapse at high quality can lose a keyframe and
      // leave the decoder stalled for several seconds. A *fresh* severe video
      // loss observation plus a lower measured budget justifies entering the
      // lower ceiling immediately; a low estimate alone never does.
      if(this.bad>=2||severeLoss&&measured){
        if(this.probe&&this.probe.age<=5&&wanted<=this.probe.from)this.probePenalty=Math.min(3,this.probePenalty+1);
        this.probe=null;this.level=wanted;this.bad=0;
      }
    }else{
      this.bad=0;
      const clean=delivering && !receiverPressure && !loss && !queuePressure && !cpu && (!bandwidthSlow || headroom);
      this.good=clean?this.good+1:0;
      if(this.probe&&this.probe.age>=5&&clean){this.probe=null;this.probePenalty=Math.max(0,this.probePenalty-1);}
      const measuredHeadroom=measured && wanted>this.level;
      if(this.level<levels.length && this.good>=(measuredHeadroom?3:4+3*this.probePenalty)){
        // A measured recovery can skip intermediate caps. With no independent
        // capacity estimate, release a single rung sooner: the old cap itself
        // may be preventing the estimator from seeing restored capacity. Back
        // off after a failed probe on a genuinely weak connection.
        if(!measuredHeadroom)this.probe={from:this.level,age:0};else this.probe=null;
        this.level=measuredHeadroom ? wanted : this.level+1;
        this.good=0;
      }
    }
    return before!==this.level || cpuChanged;
  }
  limits(content,mid){
    const level=levels[this.level];
    const [height,fps]=level?.[content==='detail'?'detail':'motion'] || [0,60];
    const cpu=this.cpuAdaptation.limit(content,mid);
    const combinedHeight=Math.min(height||Infinity,cpu.height||Infinity);
    return {height:Number.isFinite(combinedHeight)?combinedHeight:0,
      fps:Math.min(fps,cpu.fps),bitrate:level?.rate??Infinity};
  }
}

// Store only numeric interval counters, never a complete RTCStatsReport. Timing
// counters are cumulative; treating a lifetime average as the latest delay can
// conceal a current glitch or lead the control loops to chase old disturbances.
const audioCounterFields=['totalSamplesReceived','concealedSamples','silentConcealedSamples','jitterBufferEmittedCount',
  'jitterBufferDelay','jitterBufferMinimumDelay','jitterBufferTargetDelay','removedSamplesForAcceleration',
  'insertedSamplesForDeceleration','packetsDiscarded','packetsLost','concealmentEvents'];
const nonnegative=value=>Number.isFinite(value)&&value>=0;
const sameAudioSource=(s,old)=>old && old.ssrc===s.ssrc && old.id===s.id;
function continuousAudio(s,old){
  if(!sameAudioSource(s,old))return false;
  if(Number.isFinite(s.totalSamplesReceived)&&Number.isFinite(old.totalSamplesReceived)&&s.totalSamplesReceived<old.totalSamplesReceived)return false;
  // The actual RTC reports have timestamps. Preserve counter-based fixtures
  // and engines where neither timestamp is available, but not a repeated or
  // old snapshot or a sample spanning a wakeup/suspended renderer.
  if(s.timestamp===undefined&&old.timestamp===undefined)return true;
  const elapsed=s.timestamp-old.timestamp;
  return Number.isFinite(s.timestamp)&&Number.isFinite(old.timestamp)&&elapsed>0&&elapsed<=10000;
}
const staleAudio=(s,old)=>sameAudioSource(s,old)&&Number.isFinite(s.timestamp)&&Number.isFinite(old.timestamp)&&s.timestamp<=old.timestamp;
const audioSnapshot=s=>Object.fromEntries(['id','ssrc','timestamp',...audioCounterFields].map(key=>[key,s[key]]));

export function audioInterval(s,old){
  const previous=continuousAudio(s,old)?old:null;
  const delta=(key,signed=false)=>{
    const a=s[key],b=previous?.[key];
    return Number.isFinite(a)&&Number.isFinite(b)&&(signed||a>=0&&b>=0)&&a>=b?a-b:null;
  };
  const count=delta('totalSamplesReceived'),concealed=delta('concealedSamples'),silent=delta('silentConcealedSamples');
  const pct=value=>count>0&&value!==null?100*Math.max(0,value)/count:null;
  const emitted=delta('jitterBufferEmittedCount');
  const delay=key=>{const value=delta(key);return emitted>0&&value!==null?1000*value/emitted:null;};
  const nonSilentPct=concealed!==null&&silent!==null&&silent<=concealed?pct(concealed-silent):null;
  return {concealedPct:nonSilentPct===null?null:Math.min(100,nonSilentPct),
    jitterMs:!staleAudio(s,old)&&nonnegative(s.jitter)?1000*s.jitter:null,
    bufferMs:delay('jitterBufferDelay'),minimumMs:delay('jitterBufferMinimumDelay'),targetMs:delay('jitterBufferTargetDelay'),
    // Amount of received sample time removed/inserted by Chromium, not an
    // estimate of RTP packet loss or an instruction to change playback speed.
    acceleratedPct:pct(delta('removedSamplesForAcceleration')),deceleratedPct:pct(delta('insertedSamplesForDeceleration')),
    discardedPackets:delta('packetsDiscarded'),lostPackets:delta('packetsLost',true),concealmentEvents:delta('concealmentEvents'),
    intervalSeconds:previous&&Number.isFinite(s.timestamp)?(s.timestamp-previous.timestamp)/1000:null};
}

// Leave screen audio under the native synchronized A/V clock or the explicit
// WatchBuffer preference. There must not be a second writer of its target:
// a video jitter-buffer hint may already affect its synchronized audio buffer.
// Voice is a separate stream and retains its small, independently measured floor.
export function audioContinuity(report,history,receivers){
  const next=new Map(),samples=[],latest=new Map();
  for(const s of report.values()){
    if(s.type!=='inbound-rtp' || s.kind!=='audio' || !/^\d+$/.test(s.mid) || !Number.isFinite(s.totalSamplesReceived) || !(s.totalSamplesReceived>0))continue;
    const current=latest.get(s.mid);
    // Replaced SSRCs may remain in RTCStatsReport with lifetime counters.
    if(!current||(s.lastPacketReceivedTimestamp??0)>(current.lastPacketReceivedTimestamp??0)||
      (s.lastPacketReceivedTimestamp??0)===(current.lastPacketReceivedTimestamp??0)&&(s.timestamp??0)>(current.timestamp??0))latest.set(s.mid,s);
  }
  for(const s of latest.values()){
    const record=history.get(s.id);
    const metrics=audioInterval(s,record);
    samples.push({mid:s.mid,...metrics});
    if(staleAudio(s,record)){next.set(s.id,record);continue;}
    const previous=continuousAudio(s,record)?record:null;
    const count=previous?s.totalSamplesReceived-previous.totalSamplesReceived:0;
    const measured=count>0&&Number.isFinite(metrics.concealedPct)&&Number.isFinite(metrics.jitterMs);
    const rough=measured&&metrics.concealedPct>0.6&&metrics.jitterMs>12;
    const bad=rough?(previous?.bad||0)+1:0,good=measured&&!rough?(previous?.good||0)+1:0;
    const receiver=receivers.get(s.mid);
    if(Number(s.mid)%3===0&&receiver&&'jitterBufferTarget'in receiver){
      const floor=60;
      let desired=receiver.jitterBufferTarget;
      if(good>=5||metrics.bufferMs>floor*1.75)desired=null;
      else if(bad>=2&&metrics.bufferMs!==null&&metrics.bufferMs<floor)desired=floor;
      if(desired!==receiver.jitterBufferTarget)try{receiver.jitterBufferTarget=desired;}catch{}
    }
    next.set(s.id,{...audioSnapshot(s),bad,good});
  }
  return {next,samples};
}
