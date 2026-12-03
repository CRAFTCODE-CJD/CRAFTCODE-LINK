// Protected stereo PCM arrives from the WASAPI helper in IPC blocks. Keep a
// small 24 ms reservoir and request the next block early, instead of waiting
// until only one 10 ms native packet remains. IPC can be slower than that even
// on a healthy media route. A repeated native burst or shortage may require a
// larger reservoir; keep the normal 40 ms limit and an absolute 96 ms cap.
const refillFrames=1152,normalCapFrames=1920,maxTargetFrames=3840,maxCapFrames=4608;
const maxPendingFrames=3840,burstThresholdFrames=1440,stepFrames=480;
// The capture and Web Audio clocks are independent. A small, slowly updated
// interpolation step keeps normal long streams from accumulating or losing
// a whole packet. This is bounded ±0.3%, not burst playback after a stall.
const maxCorrection=.003,clampCorrection=(value,limit)=>Math.max(-limit,Math.min(limit,value));
// Small, band-limited fractional-delay filter for the near-unity capture clock
// adjustment. Linear interpolation noticeably attenuates upper audio frequencies
// as its fractional position varies. Use a precomputed 16-tap Lanczos kernel
// (7 samples of history, current sample and up to 8 samples ahead), normalized
// for DC gain and first moment. A dense phase table plus a small fractional
// residual preserves the source clock without generating filter tables on
// the audio thread (or interpolating a table coefficient on every tap).
const delayTaps=16,delayPhases=1024,delayHistory=8;
const sinc=x=>x===0?1:Math.sin(Math.PI*x)/(Math.PI*x);
const delayKernel=new Float64Array((delayPhases+1)*delayTaps);
for(let p=0;p<=delayPhases;p++){
  const frac=p/delayPhases,base=p*delayTaps;
  if(p===0||p===delayPhases){delayKernel[base+7+(p===delayPhases?1:0)]=1;continue;}
  let sum=0,moment=0;
  for(let i=0;i<delayTaps;i++){
    const x=i-7-frac,weight=sinc(x)*sinc(x/8);
    delayKernel[base+i]=weight;sum+=weight;
  }
  for(let i=0;i<delayTaps;i++){
    delayKernel[base+i]/=sum;moment+=(i-7)*delayKernel[base+i];
  }
  // Unity DC and exact response to a linear ramp. The correction goes into
  // the two nearest taps and does not change the total coefficient sum.
  const error=frac-moment;
  delayKernel[base+7]-=error;delayKernel[base+8]+=error;
}
class StreamPCM extends AudioWorkletProcessor {
  constructor() {
    super();
    this.samples=new Int16Array(maxCapFrames*2);
    this.head=0;this.size=0;this.waiting=false;this.playing=false;this.started=false;
    this.peakFrames=0;this.discardedFrames=0;this.underruns=0;this.starvedFrames=0;this.untilReport=48000;
    this.targetFrames=refillFrames;this.capFrames=normalCapFrames;this.renderedFrames=0;
    this.lastTrouble=-Infinity;this.lastRaise=-Infinity;this.lastRelax=-Infinity;
    this.lastShortage=-Infinity;this.lastOverflow=-Infinity;this.lastBurst={frame:-Infinity,frames:0};
    this.burstFrames=0;this.lastInputFrame=0;
    this.fade=0;this.tail=0;this.lastLeft=0;this.lastRight=0;
    this.fromLeft=0;this.fromRight=0;
    this.history=new Int16Array(delayHistory*2);
    this.resetClock();
    this.port.onmessage=({data})=>{
      this.waiting=false;
      if(!data?.byteLength || data.byteLength%4)return;
      const all=new Int16Array(data.buffer,data.byteOffset,data.byteLength/2);
      const frames=all.length/2,combined=this.size/2+frames,liveBatch=frames<=maxPendingFrames;
      this.lastInputFrame=this.renderedFrames;
      if(liveBatch && frames>burstThresholdFrames)this.noteBurst(frames);
      if(combined>this.capFrames && liveBatch && this.playing){
        // A delayed IPC reply can contain several contiguous native packets
        // while the worklet still has valid sound. Preserve the fresh overlap
        // temporarily instead of throwing away good PCM every few seconds.
        this.notePressure('lastOverflow');
        this.capFrames=Math.min(maxCapFrames,Math.max(this.capFrames,combined));
      }
      const limit=this.capFrames*2;
      const input=all.subarray(Math.max(0,all.length-limit));
      const drop=Math.max(0,this.size+input.length-limit);
      if(drop || input.length<all.length){
        this.discardedFrames+=(drop+all.length-input.length)/2;
        this.head=(this.head+drop)%this.samples.length;this.size-=drop;
        this.lastTrouble=this.renderedFrames;this.resetClock();this.fade=128;
        this.fromLeft=this.lastLeft;this.fromRight=this.lastRight;
      }
      const end=(this.head+this.size)%this.samples.length;
      const first=Math.min(input.length,this.samples.length-end);
      this.samples.set(input.subarray(0,first),end);
      this.samples.set(input.subarray(first),0);
      this.size+=input.length;
      this.peakFrames=Math.max(this.peakFrames,this.size/2);
    };
  }
  capForTarget(){return Math.min(maxCapFrames,Math.max(normalCapFrames,this.targetFrames+768));}
  raiseTarget(required){
    const target=Math.min(maxTargetFrames,Math.max(this.targetFrames,required));
    if(target===this.targetFrames)return;
    this.targetFrames=target;this.capFrames=Math.max(this.capFrames,this.capForTarget());this.lastRaise=this.renderedFrames;
  }
  notePressure(key){
    const now=this.renderedFrames,previous=this[key];this[key]=now;this.lastTrouble=now;
    // Two shortages/overflows in two seconds indicate recurring pressure, not
    // a single long scheduling pause. Do not retain high delay after one stall.
    if(now-previous<=96000 && now-this.lastRaise>=12000)this.raiseTarget(this.targetFrames+stepFrames);
  }
  noteBurst(frames){
    const now=this.renderedFrames,previous=this.lastBurst,gap=now-previous.frame;
    this.lastBurst={frame:now,frames};this.lastTrouble=now;
    // Only the main process's pending read can deliver over 30 ms. Confirm a
    // repeated arrival cadence before changing the normal reservoir.
    if(gap>=480 && gap<=24000){
      this.burstFrames=Math.min(maxPendingFrames,Math.max(this.burstFrames,frames,previous.frames,gap));
      this.raiseTarget(Math.ceil((this.burstFrames+stepFrames)/stepFrames)*stepFrames);
    }
  }
  relax(){
    const now=this.renderedFrames;
    if(now-this.lastTrouble<48000*8)return;
    if(now-this.lastBurst.frame>=48000*8)this.burstFrames=0;
    if(this.targetFrames>refillFrames && now-this.lastRelax>=48000*5){
      this.targetFrames=Math.max(refillFrames,this.targetFrames-stepFrames);this.lastRelax=now;
    }
    const desired=this.capForTarget();
    // Do not trim good sound just because the target fell: wait until the
    // clock controller has drained the extra delay and a normal packet fits.
    if(this.capFrames>desired && this.size/2+stepFrames<=desired)this.capFrames=desired;
  }
  resetClock(){this.phase=0;this.correction=0;this.stableFrames=0;this.clockFrames=0;this.queueIntegral=0;
    this.historyHead=0;this.historyCount=0;}
  observeClock(frames){
    this.stableFrames=Math.min(48000*3,this.stableFrames+frames);
    this.clockFrames+=frames;this.queueIntegral+=this.size/2*frames;
    if(this.clockFrames<48000)return;
    // Average whole packets over a second. Only sustained occupancy bias
    // beyond startup/refill influences the fractional clock correction.
    if(this.stableFrames>=48000*3){
      // In batch mode occupancy oscillates by the batch size. A refill target
      // is a peak, not the desired average across that sawtooth.
      // Use less than half the worst burst as the deduction: actual packets
      // can be smaller than that maximum and their gaps differ. Keep slack
      // for that variation rather than slowly draining back into starvation.
      const averageTarget=Math.max(refillFrames,this.targetFrames-this.burstFrames/3);
      const error=(this.queueIntegral/this.clockFrames-averageTarget)/48000;
      const desired=clampCorrection(error*.5,maxCorrection);
      this.correction+=clampCorrection(desired-this.correction,.00075);
    }
    this.clockFrames=0;this.queueIntegral=0;
  }
  process(_inputs,outputs) {
    const [left,right]=outputs[0];
    this.relax();
    // With a known batch cadence, a 50 ms packet plus 10 ms waiting time is
    // enough to build 60 ms playout slack; do not wait for a whole extra 50 ms
    // packet (then discard its oldest part). Wait only while recent bursts
    // justify that prediction, and never start from less than a 30 ms batch.
    const available=this.size/2;
    const burstReady=this.burstFrames && this.renderedFrames-this.lastBurst.frame<=24000 && available>=burstThresholdFrames &&
      this.renderedFrames-this.lastInputFrame>=this.targetFrames-available;
    if(!this.playing && !this.tail && (available>=this.targetFrames || burstReady)){
      this.playing=true;this.started=true;this.fade=128;this.fromLeft=0;this.fromRight=0;
    }
    if(this.playing)this.observeClock(left.length);
    const step=1+this.correction;
    let frames=0,phase=this.phase,head=this.head,size=this.size;
    const samples=this.samples,capacity=samples.length;
    const history=this.history;
    let historyHead=this.historyHead,historyCount=this.historyCount;
    for(;this.playing && frames<left.length && size>=2;frames++){
      const nextPhase=phase+step,consumed=nextPhase>=2?2:nextPhase>=1?1:0;
      if(consumed*2>size || phase>0&&size<4)break;
      const blend=this.fade?this.fade--/128:0;
      let a=samples[head],b=samples[head+1];
      if(phase){
        if(historyCount>=7&&size>=18){
          const index=(phase*delayPhases+.5)|0,base=index*delayTaps;
          const residual=phase-index/delayPhases;
          a=0;b=0;
          let past=(historyHead+2)&15;
          for(let j=0;j<7;j++){
            const c=delayKernel[base+j];
            a+=c*history[past];b+=c*history[past+1];past=(past+2)&15;
          }
          let cursor=head;
          for(let j=7;j<delayTaps;j++){
            const c=delayKernel[base+j];
            a+=c*samples[cursor];b+=c*samples[cursor+1];cursor+=2;if(cursor===capacity)cursor=0;
          }
          const next=head+2===capacity?0:head+2;
          // Exact first moment for the sub-table residual (<0.0005 sample).
          // Its tiny linear term keeps fractional timing accurate, without
          // compromising the band-limited main part of the interpolation.
          a+=residual*(samples[next]-samples[head]);b+=residual*(samples[next+1]-samples[head+1]);
        }else{
          // Don't add latency waiting for FIR history or lookahead at the
          // beginning/end of a capture buffer; stale history is never read.
          const next=head+2===capacity?0:head+2;
          a+=(samples[next]-a)*phase;b+=(samples[next+1]-b)*phase;
        }
      }
      left[frames]=this.fromLeft*blend+a*(1-blend)/32768;
      right[frames]=this.fromRight*blend+b*(1-blend)/32768;
      phase=nextPhase-consumed;
      // Copy only input frames actually consumed; the unconsumed ring can be
      // overwritten by a fresh native block, so keep fixed independent history.
      let cursor=head;
      for(let j=0;j<consumed;j++){
        history[historyHead]=samples[cursor];history[historyHead+1]=samples[cursor+1];
        historyHead=(historyHead+2)&15;cursor+=2;if(cursor===capacity)cursor=0;
      }
      historyCount+=consumed;if(historyCount>delayHistory)historyCount=delayHistory;
      head+=consumed*2;if(head>=capacity)head-=capacity;size-=consumed*2;
    }
    this.phase=phase;this.head=head;this.size=size;
    this.historyHead=historyHead;this.historyCount=historyCount;
    if(frames){this.lastLeft=left[frames-1];this.lastRight=right[frames-1];}
    if(this.playing && frames<left.length){this.playing=false;this.tail=128;this.underruns++;this.notePressure('lastShortage');this.resetClock();}
    // Count only frames after startup, not legitimate zero-valued source PCM.
    if(this.started)this.starvedFrames+=left.length-frames;
    for(let i=frames;i<left.length && this.tail;i++){
      const gain=--this.tail/128;left[i]=this.lastLeft*gain;right[i]=this.lastRight*gain;
    }
    this.renderedFrames+=left.length;this.untilReport-=left.length;
    if(this.size<(this.targetFrames+288)*2 && !this.waiting){
      this.waiting=true;
      if(this.untilReport<=0){
        this.port.postMessage({peakFrames:this.peakFrames,discardedFrames:this.discardedFrames,underruns:this.underruns,
          starvedFrames:this.starvedFrames,clockCorrectionPpm:Math.round(this.correction*1e6),reservoirTargetMs:Math.round(this.targetFrames/48)});
        this.untilReport=48000;this.peakFrames=0;
      }else this.port.postMessage('read');
    }
    return true;
  }
}
registerProcessor('link-stream-pcm',StreamPCM);
