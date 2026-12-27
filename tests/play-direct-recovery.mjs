// Runs inside the isolated Chrome fixture. A canvas and packet receipts exercise
// the WebRTC route only. No desktop capture, real controllers or input grants.
export async function measure({height,b,c,rx,tx,track,sender,canvas,video,peer,id,events,bindings,wait}){
  const bound={...bindings};
  const width=height*16/9;
  canvas.width=width;canvas.height=height;
  const tile=document.createElement('canvas');
  tile.width=tile.height=256;
  const brush=tile.getContext('2d');
  for(let i=0;i<256;i++){
    brush.fillStyle='hsl('+((i*71)%360)+' 65% 49%)';
    brush.fillRect(i%16*16,(i>>4)*16,16,16);
  }
  const ctx=canvas.getContext('2d'),pattern=ctx.createPattern(tile,'repeat');
  let frame=0;
  function paint(time){
    ctx.fillStyle=pattern;
    for(let i=0;i<2;i++){
      const offset=Math.floor(time*(i ? .27 : -.31))%256;
      ctx.setTransform(1,0,0,1,offset,0);
      ctx.fillRect(-offset,i*height/2,width,height/2);
    }
    frame=requestAnimationFrame(paint);
  }
  const receipt=async()=>{
    const delivered=events.filter(e=>e==='ordered').length;
    if(!c.send({type:'play-packet',peer,pairId:id,channel:bound.c,data:'test',fast:false}))return false;
    await wait(()=>events.filter(e=>e==='ordered').length>delivered,'control lane receipt');
    return bound.c===bindings.c&&bound.b===bindings.b&&sender.track===track&&tx.connectionState==='connected'
      &&rx.connectionState==='connected'&&c.ready(peer);
  };
  const sample=async()=>{
    const stats=await rx.getStats();
    const [row]=[...stats.values()].filter(r=>r.type==='inbound-rtp'&&r.kind==='video'&&r.framesDecoded)
      .sort((a,b)=>b.lastPacketReceivedTimestamp-a.lastPacketReceivedTimestamp);
    return {height:row.frameHeight,frames:row.framesDecoded,bytes:row.bytesReceived,t:row.timestamp,
      codec:stats.get(row.codecId)?.mimeType};
  };
  // Collect only scalar measurements from this lab's selected route.
  const snapshot=async()=>{
    const report=await sender.getStats();
    const transport=[...report.values()].find(s=>s.type==='transport'&&s.selectedCandidatePairId);
    const route=report.get(transport?.selectedCandidatePairId);
    const run=[...b.pairs.values()][0].transmission;
    const q=run?.quality;
    const video=run?.sample;
    const layer=sender.getParameters().encodings[0];
    const n=x=>Number.isFinite(x)?Math.round(x):null;
    return [q?.level,q?.good,q?.freshRecovery,q?.rateProbe?1:0,q?.probePenalty,n(layer?.maxBitrate/1000),
      n(route?.availableOutgoingBitrate/1000),n(route?.currentRoundTripTime*1000),n(video?.pipeline.sendQueueMs),
      n(video?.pipeline.captureFps),n(video?.pipeline.encodedFps),video?.fractionLost??null,video?.reason];
  };
  const path=[];
  const record=async(seconds,stopEarly=false)=>{
    let prev=await sample(),good=0;
    const start=prev.t;
    const history=[];
    for(let i=1;i<=seconds;i++){
      await new Promise(resolve=>setTimeout(resolve,1000));
      if(i%2===0){await b.measureSenders();path.push(await snapshot());}
      const now=await sample(),frames=now.frames-prev.frames,bytes=now.bytes-prev.bytes;
      const fps=Math.round(1000*frames/(now.t-prev.t));
      history.push({height:now.height,fps,frames,bytes,ms:Math.round(now.t-start)});
      good=now.height===height&&video.videoHeight===height&&fps>=45&&frames>0&&bytes>0?good+1:0;
      prev=now;
      if(stopEarly&&good>=3)break;
    }
    return history;
  };
  try{
    paint(0);
    await wait(()=>track.getSettings().height===height,'source dimensions');
    b.source(track,{fps:60,bitrate:25000000});
    b.refreshSize();
    await wait(()=>video.videoHeight===height,'source received');
    const {codec}=await sample();
    const delivered=[await receipt()];
    await b.measureSenders();
    const reference=await record(4);
    const start=await window.qaImpair(true);
    const limited=await record(16);
    delivered.push(await receipt());
    const end=await window.qaImpair(false);
    const traffic={forwarded:end.forwarded-start.forwarded,dropped:end.dropped-start.dropped,reordered:end.reordered-start.reordered};
    const restored=await record(40,true);
    delivered.push(await receipt());
    return {codec,reference,limited,restored,traffic,delivered,path};
  }finally{
    cancelAnimationFrame(frame);
    await window.qaImpair(false);
  }
}
