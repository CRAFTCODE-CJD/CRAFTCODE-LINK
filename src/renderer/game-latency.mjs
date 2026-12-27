// The return video is usually much slower than the input lane. Measure only
// an active player's host screen. No identifiers persist beyond this turn.
const codecOk=name=>name==='H264'||name==='VP8';
const bounded=(value,max)=>Number.isInteger(value)&&value>=0&&value<=max;
export function gameReport(turn,row){
  const p=row?.pipeline;
  if(!turn||row?.direction!=='in'||!codecOk(row.codec)||!(p?.seconds>=.5&&p.seconds<=4)||
    !(p.decodedFps>0&&p.decodedFps<=240)||!Number.isFinite(row.bufferMs)||row.bufferMs<0||
    !Number.isFinite(row.workMs)||row.workMs<0)return null;
  return {kind:'game-video-v1',grant:turn.grant,round:turn.round,codec:row.codec,
    ms:Math.min(1000,Math.round(row.bufferMs+row.workMs)),fps:Math.round(p.decodedFps)};
}

export function acceptsReport(packet,turn){
  return !!turn&&packet?.kind==='game-video-v1'&&Object.keys(packet).length===6&&
    packet.grant===turn.grant&&packet.round===turn.round&&codecOk(packet.codec)&&
    bounded(packet.ms,1000)&&bounded(packet.fps,240);
}

// Only the host decides. A report can never select an encoder or change a
// permission. Require sustained delay on a clean route, compare the cost of
// the two pipelines at comparable cadence, and allow one trial per track.
export class GameLatency {
  constructor(){this.samples=[];}
  sample({now,turn,report,video,rttMs,pairId,eligible}){
    const p=video?.pipeline;
    const valid=eligible&&pairId&&turn&&acceptsReport(report,turn)&&report.codec===video?.codec&&
      p?.seconds>=.5&&p.seconds<=4&&Number.isFinite(p.sendQueueMs)&&p.sendQueueMs>=0&&p.sendQueueMs<=15&&
      Number.isFinite(video.workMs)&&video.workMs>=0&&video.workMs<=25&&
      Number.isFinite(rttMs)&&rttMs>=0&&rttMs<=60&&video.reason==='none'&&
      (video.fractionLost===null||video.fractionLost>=0&&video.fractionLost<.01);
    const same=turn&&this.grant===turn.grant&&this.round===turn.round&&pairId===this.pair;
    if(this.trial){
      if(!same||!eligible||now-this.start>14000||video?.reason==='cpu')return 'restore';
      if(now-this.start<3000)return;
    }else if(!same){
      this.samples=[];
      this.grant=turn?.grant;this.round=turn?.round;this.pair=pairId;
    }
    if(!valid||!Number.isFinite(p.encodedFps)){this.samples=[];return;}
    if(now-this.last>4500)this.samples=[];
    this.last=now;
    const cost=report.ms+video.workMs+p.sendQueueMs;
    const fps=Math.min(report.fps,p.encodedFps);
    if(!this.trial&&(video.codec!=='H264'||report.ms<80||!(fps>=40)||!(p.captureFps>=40))){
      this.samples=[];return;
    }
    if(this.trial&&video.codec!=='VP8')return;
    this.samples.push({cost,fps,loss:video.fractionLost});
    if(this.samples.length<2)return;
    if(!this.samples.some(s=>Number.isFinite(s.loss))){this.samples.shift();return;}
    const [a,b]=this.samples;
    const mean=(a.cost+b.cost)/2,rate=(a.fps+b.fps)/2;
    this.samples=[];
    if(this.trial)return mean<=this.cost-20&&rate>=this.fps*.9?'keep':'restore';
    this.cost=mean;this.fps=rate;this.trial=true;this.start=now;
    return 'try';
  }
}

// Short-lived pacing headroom for a saturated game lane. No extra scale or
// FPS rung. A low capacity estimate or high ping by itself is not a trigger.
export class GamePacing {
  constructor(){this.rate=Infinity;this.busy=this.clear=0;}
  update({track,pairId,video,budget}){
    const before=this.rate;
    if(!track||!pairId||track!==this.track||pairId!==this.pair){
      this.track=track;this.pair=pairId;this.busy=this.clear=0;this.rate=Infinity;this.budget=null;
      return this.rate!==before;
    }
    const p=video?.pipeline;
    const valid=p?.seconds>=.5&&p.seconds<=4&&Number.isFinite(p.sendQueueMs)&&
      p.sendQueueMs>=0&&p.sendQueueMs<=1000&&p.encodedFps>=10&&video.reason!=='cpu';
    const measured=valid&&Number.isFinite(budget)&&budget>0;
    // A rapid capacity collapse can precede RTCP loss by a full tick.
    // Require motion, a measured backlog and actual output exceeding the
    // new budget on this same lane. This changes only the rate ceiling.
    const overshoot=measured&&p.captureFps>=30&&Number.isFinite(video.mbps)&&
      video.mbps*1e6>=budget*1.35&&(video.reason==='none'||video.reason==='bandwidth');
    const surge=overshoot&&this.budget>0&&budget<=this.budget*.6&&p.sendQueueMs>=25;
    this.budget=measured?budget:null;
    // A cap can take several intervals to drain the existing packet queue.
    // Missing RTCP during that drain is not evidence that the route cleared.
    const backedUp=surge||measured&&p.sendQueueMs>=40&&
      (video.reason==='bandwidth'||video.fractionLost>=.005||Number.isFinite(this.rate)&&overshoot);
    this.busy=backedUp?this.busy+1:0;
    this.clear=backedUp?0:this.clear+1;
    if(surge||this.busy>=2){
      const target=Math.max(430000,Math.floor(budget/50000)*50000);
      if(target<32000000&&target<this.rate*.9)this.rate=target;
      this.busy=0;
    }
    // Probe again after two samples without pressure. Do not retain a cap on
    // missing stats, a static scene, route change or end of turn.
    if(this.clear>=2)this.rate=Infinity;
    return this.rate!==before;
  }
}
