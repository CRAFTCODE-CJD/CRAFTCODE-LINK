import {GamePacing} from './game-latency.mjs';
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
// In a game the application owns spatial scaling and Chromium handles
// pacing. Keep the CPU guard, receiver limits and rate budget independent.
const gameShapes=[[540,30],[720,40],[900,50],[1080,60]];
const levelForBudget=budget=>{
  const index=levels.findIndex(v=>budget<v.budget);
  return index<0?levels.length:index;
};
// RTP's packet-send delay includes the sender's normal pacing. Use a small
// bounded healthy baseline rather than assuming every 21 ms is congestion.
const queueSample=value=>Number.isFinite(value)&&value>=0&&value<=1000;
const freshMoving=row=>{
  const p=row.pipeline;
  if(!(p?.seconds>0&&p.seconds<=6)||!Number.isFinite(p.captureFps)||!Number.isFinite(p.encodedFps))return false;
  const target=Math.min(p.captureFps,row.fpsLimit??Infinity);
  return target>=12&&p.encodedFps>=target*.78&&row.reason!=='cpu';
};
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
    this.gamePacing=new GamePacing();
    this.level=levels.length;this.bad=0;this.good=0;this.cpuAdaptation=new CpuAdaptation();
    this.probePenalty=0;this.probe=null;
    this.resetRecoveryEvidence();
  }
  resetRecoveryEvidence(){
    this.rateProbe=false;this.pressuredRtt=null;this.drainedSamples=0;this.wasDrained=false;
    this.justReduced=null;
    this.queueBaseline=null;this.elevatedFloor=null;this.retreatSamples=0;
    this.freshRecovery=0;this.feedbackAge=Infinity;this.shapeRelaxed=false;this.relaxBad=0;
  }
  observeRoute(pairId) {
    if (!pairId || pairId === this.pairId) return;
    this.pairId = pairId;
    this.baseRtt = undefined;
    this.good = this.bad = 0;
    this.probePenalty=0;this.probe=null;
    this.stableRtts = [];
    this.resetRecoveryEvidence();
    // Keep the sender ceiling until the new path has delivered clean samples.
  }

  sample({available,rttMs,video,active,activeMids,receiverPressure=false,audioTracks,pairId,gameTrack,directGame=false}){
    const previousDirect=this.directRate;
    this.directRate=null;
    const paceChanged=this.gamePacing.update({track:active===1?gameTrack:null,pairId,
      video:video.length===1?video[0]:null,budget:available*.82-mediaAudioReserve(audioTracks)});
    const beforeProbe=this.rateProbe;
    const beforeShape=this.shapeRelaxed;
    this.observeRoute(pairId);
    const before=this.level;
    const reduced=directGame&&active===1&&gameTrack&&this.justReduced===gameTrack&&this.pairId===pairId;
    this.justReduced=null;
    if(!active){
      this.level=levels.length;this.good=this.bad=0;this.stableRtts=[];
      this.probePenalty=0;this.probe=null;
      this.activeKey=null;
      this.resetRecoveryEvidence();
      const cpuChanged=this.cpuAdaptation.clear();return this.level!==before||beforeProbe||beforeShape||cpuChanged||paceChanged;
    }
    const activeKey=Array.isArray(activeMids)?JSON.stringify([...activeMids].sort()):String(active);
    if(this.activeKey!==activeKey){
      this.activeKey=activeKey;this.wasDrained=false;this.rateProbe=false;this.pressuredRtt=null;this.drainedSamples=0;this.freshRecovery=0;this.feedbackAge=Infinity;
      this.shapeRelaxed=false;this.relaxBad=0;this.good=0;
    }
    // A stats gap after renegotiation is not an inactive screen. Preserve
    // the established bitrate/CPU safeguards until all active senders have
    // measurements, without counting that gap as a clean recovery sample.
    const telemetryComplete=video.length>=active;
    if(!telemetryComplete){
      this.good=0;this.freshRecovery=0;this.feedbackAge=Infinity;
      this.stableRtts=[];this.retreatSamples=0;this.drainedSamples=0;this.wasDrained=false;
      this.rateProbe=false;
      if(!video.length){
        if(directGame)this.cpuAdaptation.sample([],activeMids);
        this.bad=0;return beforeProbe||beforeShape!==this.shapeRelaxed||paceChanged;
      }
    }
    if(Number.isFinite(rttMs))this.baseRtt=Math.min(this.baseRtt??rttMs,rttMs);
    const loss=video.some(v=>v.fractionLost>=0.04);
    const severeLoss=video.some(v=>v.fractionLost>=0.15);
    const missesCadence = sample => {
      const target = Math.min(sample.sourceFps, sample.fpsLimit ?? Infinity);
      return target >= 12 && Number.isFinite(sample.fps) && sample.fps < target * .65;
    };
    const slow=video.some(missesCadence);
    const {pressure:cpu,changed:cpuChanged}=this.cpuAdaptation.sample(video,activeMids);
    const bandwidthSlow=video.some(v=>v.reason==='bandwidth' && missesCadence(v));
    const measured=Number.isFinite(available)&&available>0;
    const budget=measured?Math.max(0,(available*.82-mediaAudioReserve(audioTracks))/active):Infinity;
    let wanted=levelForBudget(budget);
    // A VPN can change the network below the existing ICE pair. Relearn the
    // RTT floor only after clean, consistently higher RTT and independent
    // evidence of headroom or a measured healthy sender queue/cadence.
    let queued=Number.isFinite(rttMs) && rttMs>(this.baseRtt??rttMs)+85;
    const headroom = measured && budget > (levels[this.level]?.budget ?? levels.at(-1).budget);
    const moving=telemetryComplete&&video.every(freshMoving);
    const queueKnown=video.every(v=>queueSample(v.pipeline?.sendQueueMs));
    const queue=queueKnown?Math.max(...video.map(v=>v.pipeline.sendQueueMs)):null;
    const nearFloor=Number.isFinite(rttMs)&&rttMs<=(this.baseRtt??rttMs)+25;
    if(this.level===levels.length&&nearFloor&&measured&&moving&&queueKnown&&!loss&&!receiverPressure&&
      video.every(v=>v.reason==='none'||v.reason==='bandwidth')){
      const normal=Math.min(30,queue);
      this.queueBaseline=this.queueBaseline===null?normal:this.queueBaseline*.75+normal*.25;
    }
    const queueLimit=this.queueBaseline===null?20:Math.max(20,this.queueBaseline+25);
    const localSendWait=video.some(v=>queueSample(v.pipeline?.sendQueueMs)&&v.pipeline.sendQueueMs>queueLimit);
    const stableDelivery=!loss&&!receiverPressure&&!localSendWait&&video.every(v=>(v.reason==='none'||v.reason==='bandwidth')&&v.fps>0);
    // Without headroom, require actual interval samples rather than treating
    // missing telemetry or a still-stalling sender as a healthy high-RTT path.
    const confirmedLowRate=telemetryComplete&&measured&&stableDelivery&&video.every(v=>v.pipeline?.seconds>0&&
      queueSample(v.pipeline.sendQueueMs)&&v.pipeline.sendQueueMs<=queueLimit&&!missesCadence(v));
    // At least one fresh RTCP loss report in a bounded window is required for
    // accelerated recovery. A quiet/missing counter is not receiver proof.
    this.feedbackAge=telemetryComplete&&video.every(v=>Number.isFinite(v.fractionLost)&&v.fractionLost>=0&&v.fractionLost<.04)?0:Math.min(4,this.feedbackAge+1);
    if(queued){this.elevatedFloor=Math.min(this.elevatedFloor??rttMs,rttMs);this.retreatSamples=0;}
    else if(this.elevatedFloor!==null&&nearFloor&&rttMs<=this.elevatedFloor-50&&confirmedLowRate&&moving&&this.feedbackAge<=3){
      if(++this.retreatSamples>=2){
        // A failed probe on the previous congested path must not penalize a
        // newly drained path for another 20–26 seconds. This does not bypass
        // the clean-sample requirement for the next upward probe.
        this.probePenalty=0;this.probe=null;this.elevatedFloor=null;this.retreatSamples=0;
      }
    }else this.retreatSamples=0;
    // A changed propagation delay is not by itself congestion. In particular,
    // a cap set during an outage can suppress the very headroom estimate that
    // the old relearning rule required, trapping high-RTT/VPN calls at 360p.
    if(telemetryComplete&&queued&&stableDelivery&&(headroom||confirmedLowRate)){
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
    // Some encoders report reason "none" while a moving 60 Hz window
    // produces only 1–5 encoded frames/s after an abrupt capacity collapse.
    // Use the existing ladder immediately only with independent network
    // evidence. Leave static scenes, CPU limits and regular streams alone.
    const picture=gameTrack&&active===1&&video.length===1?video[0]:null;
    const pipeline=picture?.pipeline;
    const stalled=measured&&wanted<this.level&&pipeline?.seconds>=.5&&pipeline.seconds<=4&&
      (picture.reason==='none'||picture.reason==='bandwidth')&&
      pipeline.captureFps>=30&&Number.isFinite(pipeline.encodedFps)&&pipeline.encodedFps>=0&&
      pipeline.encodedFps<=Math.min(10,pipeline.captureFps/4)&&
      (queued||picture.fractionLost>=.01||queueSample(pipeline.sendQueueMs)&&pipeline.sendQueueMs>=50);
    // A standalone game sender has no competing room audio or other video
    // tracks in its bundle. On this path Chromium can report "none" even
    // while it sends 15-20 fps from 60 and its packet queue is growing.
    // Require two sustained samples, a measured budget and fresh motion.
    const busyRoute=directGame&&measured&&picture&&picture.fractionLost>=.005&&
      Number.isFinite(picture.mbps)&&picture.mbps*1e6>=available*.6;
    const directMotion=directGame&&measured&&picture&&(picture.reason==='none'||picture.reason==='bandwidth')&&
      pipeline?.seconds>=.5&&pipeline.seconds<=4&&Number.isFinite(pipeline.captureFps)&&pipeline.captureFps>=30&&
      Number.isFinite(pipeline.encodedFps)&&pipeline.encodedFps>=0;
    const constrained=directMotion&&pipeline.encodedFps<.6*Math.min(pipeline.captureFps,picture.fpsLimit??60)&&
      (busyRoute||queueSample(pipeline.sendQueueMs)&&pipeline.sendQueueMs>=30);
    // On a capacity cliff the last interval can still include many frames
    // from before the drop. Waiting for a second slow sample can cost two
    // seconds of queued video. Require a fresh, same-path drop, overload
    // on the wire, a growing backlog AND missed cadence before skipping it.
    if(directMotion&&pairId&&picture.height>=900&&queueKnown)this.directRate={gameTrack,pairId,available,queue};
    const cliff=constrained&&this.directRate&&previousDirect?.gameTrack===gameTrack&&
      previousDirect.pairId===pairId&&available<=previousDirect.available*.6&&
      wanted<this.level&&queue>=Math.max(50,previousDirect.queue+25)&&
      Number.isFinite(picture.mbps)&&picture.mbps>0&&picture.mbps*1e6>=budget*1.35;
    // The encoder's current target can already be lower than the ICE
    // estimate. Avoid an intermediate large keyframe during that drain.
    // Never use a low target alone, or feed a prior sender cap back in.
    // A large fresh RTCP loss report can arrive before the average sender
    // queue hits 80ms. If the SAME moving stream also lost over half its
    // capacity, the first resize should already fit the new encoder target.
    const lossBurst=severeLoss&&this.directRate&&previousDirect?.gameTrack===gameTrack&&
      previousDirect.pairId===pairId&&available<=previousDirect.available*.5&&
      queued&&wanted<this.level&&picture.mbps*1e6>=budget*1.35;
    if((cliff&&queue>=80||lossBurst)&&Number.isFinite(picture.targetBitrate)&&picture.targetBitrate>0&&
       picture.targetBitrate<Math.min(budget,levels[this.level]?.rate??Infinity)*.7){
      // A sub-780kb/s encoder target during keyframe debt can be transient.
      // Keep at least the 720p rung if the measured path still funds it.
      // Only a genuinely lower bandwidth budget can select the final rung.
      wanted=Math.min(wanted,Math.max(1,levelForBudget(picture.targetBitrate)));
    }
    const pressured=receiverPressure || loss || queuePressure || bandwidthSlow || stalled || constrained;
    // At the minimum bitrate there is no lower rung to trigger a rollback.
    // Restore the extra shape guard on sustained measured degradation even
    // if the rate is already at its floor; don't flap for one mild report.
    if(this.shapeRelaxed){
      this.relaxBad=pressured?Math.min(2,this.relaxBad+1):0;
      if(severeLoss||receiverPressure&&loss||this.relaxBad>=2){this.shapeRelaxed=false;this.relaxBad=0;}
    }else this.relaxBad=0;
    if(receiverPressure && (loss || queued || slow))wanted=Math.min(wanted,Math.max(0,this.level-2));
    else if(loss && (queued || slow))wanted=Math.min(wanted,Math.max(0,this.level-1));
    // At 740 kbps Chromium can report "bandwidth" and encode only 24/40
    // even after the queue has drained. Requiring 40 fps at the old rate
    // would prevent it from ever probing the recovered path. A lower RTT
    // alone is insufficient. Require current RTCP, motion and an empty queue.
    // RTCP loss can precede the ICE RTT increase by a full stats interval.
    // Congestion after the cap can also be downstream: our pacer stays
    // empty while the route is full, loses packets and misses cadence.
    // This only records the old RTT. It never authorizes a probe by itself.
    if(directGame&&picture&&this.level<levels.length&&queued&&measured&&
       (loss||localSendWait||busyRoute&&constrained)&&telemetryComplete)this.pressuredRtt=rttMs;
    const relief=Number.isFinite(rttMs)&&rttMs>=0&&this.pressuredRtt!==null&&
      rttMs<=this.pressuredRtt*.5&&this.pressuredRtt-rttMs>=40;
    const drained=directGame&&picture&&relief&&nearFloor&&measured&&this.level<levels.length&&
      picture.fractionLost===0&&!receiverPressure&&!cpu&&!busyRoute&&!constrained&&!stalled&&
      queueKnown&&queue<=10&&pipeline.seconds>=.5&&pipeline.seconds<=4&&
      pipeline.captureFps>=24&&pipeline.encodedFps>=12&&
      (picture.reason==='none'||picture.reason==='bandwidth');
    const capped=drained&&picture.reason==='bandwidth'&&!moving&&budget>=levels[this.level].rate*1.25&&
      Number.isFinite(picture.mbps)&&picture.mbps*1e6>=levels[this.level].rate*.65;
    this.drainedSamples=drained&&(capped||moving)?Math.min(2,this.drainedSamples+1):0;
    // Do not pay for a larger keyframe with clean intervals accumulated
    // before the path drained. Confirm the new cadence first.
    if(drained&&!this.wasDrained&&!moving&&!this.rateProbe)this.good=0;
    this.wasDrained=!!drained;
    if(this.rateProbe&&(!directGame||!picture||!measured||(pressured&&!capped)||localSendWait||cpu||busyRoute)){
      this.rateProbe=false;
      this.good=0;
    }
    if(capped&&this.drainedSamples>=2&&!this.probePenalty&&!this.rateProbe){
      this.rateProbe=true;this.good=0;this.freshRecovery=0;
      return true;
    }
    if(this.probe)this.probe.age++;
    if(pressured && wanted<this.level){
      this.good=0;this.bad+=receiverPressure && loss?2:1;
      this.freshRecovery=0;
      // A sharp capacity collapse at high quality can lose a keyframe and
      // leave the decoder stalled for several seconds. A *fresh* severe video
      // loss observation plus a lower measured budget justifies entering the
      // lower ceiling immediately; a low estimate alone never does.
      // During a sharp drop the first resized keyframe can be the only
      // frame to reach the wire. Give it one interval before paying for
      // a second resize. Keep congestion control and rate caps in force.
      const settling=reduced&&picture&&pipeline?.seconds>=.5&&pipeline.seconds<=2.5&&
        pipeline.keyFrames>=1&&Number.isFinite(pipeline.encodedFps)&&pipeline.encodedFps<=10&&
        picture.height>0&&this.level<gameShapes.length&&picture.height<=gameShapes[this.level][0];
      if(!settling&&(this.bad>=2||stalled||cliff||severeLoss&&measured)){
        if(directGame&&picture&&pairId)this.justReduced=gameTrack;
        if(this.probe&&this.probe.age<=5&&wanted<=this.probe.from)this.probePenalty=Math.min(3,this.probePenalty+1);
        this.pressuredRtt=directGame&&Number.isFinite(rttMs)?rttMs:null;
        this.probe=null;this.level=wanted;this.bad=0;this.shapeRelaxed=false;
      }
    }else{
      this.bad=0;
      // Do not send an even larger keyframe into a backlogged direct route.
      // Keep probing after the queue drains, including after a route change.
      // A low queue is also possible when WebRTC emits too few frames
      // to fill it. If even the current bitrate does not fit, those slow
      // intervals cannot fund a larger keyframe. A recovered cadence or
      // capacity estimate allows probing again, including on a new path.
      const starved=directGame&&picture&&measured&&this.level<levels.length&&
        budget<levels[this.level].rate&&!moving&&pipeline?.seconds>=.5&&pipeline.seconds<=4&&
        pipeline.captureFps>=24&&Number.isFinite(pipeline.encodedFps);
      const clean=!starved&&!(directGame&&picture&&(constrained||localSendWait&&!moving||busyRoute&&!headroom))&&
        telemetryComplete && delivering && !receiverPressure && !loss && !queuePressure && !cpu && (!bandwidthSlow || headroom);
      this.good=clean?this.good+1:0;
      const confirmed=clean&&active===1&&video.length===1&&moving&&confirmedLowRate&&this.feedbackAge<=3;
      this.freshRecovery=confirmed?Math.min(8,this.freshRecovery+1):0;
      // The bitrate remains bounded. Once the actual sender has resumed
      // coherent delivery, stop stacking a second spatial/temporal limit on
      // Chromium's own adaptation. CPU limits and the viewer's cap remain.
      if(this.level<levels.length&&this.freshRecovery>=3)this.shapeRelaxed=true;
      if(this.probe&&this.probe.age>=5&&clean){this.probe=null;this.probePenalty=Math.max(0,this.probePenalty-1);}
      const measuredHeadroom=measured && wanted>this.level;
      const accelerated=this.freshRecovery>=2;
      // Leave the last step (removing the bitrate ceiling) conservative.
      const fasterStep=accelerated&&this.drainedSamples===2&&this.level<levels.length-1&&!this.probePenalty;
      const needed=measuredHeadroom?(accelerated?2:3):fasterStep?2:(accelerated?3:4)+3*this.probePenalty;
      if(this.level<levels.length && this.good>=needed){
        // A capped sender can underestimate the available rate. Give an
        // independent game stream one try at the next rate before paying
        // for a larger keyframe. Real measured headroom can skip the probe.
        // A clearly lower RTT with fresh, moving video is independent
        // evidence of relief. Resume normal one-step probes in that case.
        if(directGame&&picture&&measured&&!measuredHeadroom&&!this.rateProbe&&
           !(relief&&accelerated)&&!busyRoute&&!localSendWait&&moving){
          this.good=0;this.rateProbe=true;return true;
        }
        this.rateProbe=false;
        // A measured recovery can skip intermediate caps. With no independent
        // capacity estimate, release a single rung sooner: the old cap itself
        // may be preventing the estimator from seeing restored capacity. Back
        // off after a failed probe on a genuinely weak connection.
        if(!measuredHeadroom)this.probe={from:this.level,age:0};else this.probe=null;
        this.level=measuredHeadroom ? wanted : this.level+1;
        this.good=0;
        if(this.level===levels.length)this.shapeRelaxed=false;
      }
    }
    return beforeProbe!==this.rateProbe || before!==this.level || beforeShape!==this.shapeRelaxed || cpuChanged || paceChanged;
  }
  get checkingRecovery(){
    return this.level<levels.length&&this.drainedSamples>0&&!this.probePenalty;
  }
  limits(content,mid,game=false){
    const level=levels[this.level];
    const shape=game?gameShapes[this.level]:level?.[content==='detail'?'detail':'motion'];
    // A clean 540p interval at 430 kbit/s is not proof of QHD capacity.
    // With maintain-resolution a premature full-size keyframe can block
    // motion for seconds. Probe the game rate and geometry together.
    const [height,fps]=(game||!this.shapeRelaxed)&&shape || [0,60];
    const cpu=this.cpuAdaptation.limit(content,mid);
    const combinedHeight=Math.min(height||Infinity,cpu.height||Infinity);
    const rate=game&&this.rateProbe?levels[this.level+1]?.rate??6000000:level?.rate??Infinity;
    return {height:Number.isFinite(combinedHeight)?combinedHeight:0,
      fps:Math.min(fps,cpu.fps),bitrate:Math.min(rate,game?this.gamePacing.rate:Infinity)};
  }
}

// Store only numeric interval counters, never a complete RTCStatsReport. Timing
// counters are cumulative; treating a lifetime average as the latest delay can
// conceal a current glitch or lead the control loops to chase old disturbances.
const audioCounterFields=['bytesReceived','totalSamplesReceived','concealedSamples','silentConcealedSamples','jitterBufferEmittedCount',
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
    receivedBytes:delta('bytesReceived'),receivedSamples:count,emittedSamples:emitted,
    intervalSeconds:previous&&Number.isFinite(s.timestamp)?(s.timestamp-previous.timestamp)/1000:null};
}

// Leave screen audio under the native synchronized A/V clock or the explicit
// WatchBuffer preference. There must not be a second writer of its target:
// a video jitter-buffer hint may already affect its synchronized audio buffer.
// Voice is a separate stream and retains its small, independently measured floor.
export function audioContinuity(report,history,receivers){
  const next=new Map(),samples=[],latest=new Map();
  for(const s of report.values()){
    if(s.type!=='inbound-rtp' || s.kind!=='audio' || !/^\d+$/.test(s.mid))continue;
    const arrivingSystem=Number(s.mid)%3===2&&Number.isFinite(s.bytesReceived)&&s.bytesReceived>0;
    if(!arrivingSystem&&!(Number.isFinite(s.totalSamplesReceived)&&s.totalSamplesReceived>0))continue;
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
