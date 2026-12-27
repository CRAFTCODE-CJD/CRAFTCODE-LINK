'use strict';
// A synthetic 1440p60 source and two real peer connections on a local UDP
// fixture. Measures from a short ordered press to the presented game marker.
// No native keyboard, game, IPC or capture time is included in this trial.
const assert=require('node:assert/strict');
const path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const {useTestNetwork}=require('./nat-fixture.cjs');
const {chromium}=require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES?
  path.join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES,'playwright'):'playwright');

async function install(full){
  const wgc=full==='wgc';
  const {DirectPlayPairs}=await import(wgc?'../src/renderer/play-direct.mjs':'./play-direct.mjs');
  const {videoImplementation}=await import(wgc?'../src/renderer/video-stats.mjs':'./video-stats.mjs');
  const peer='qa-guest-pair-01',other='qa-guest-pair-02',id=crypto.randomUUID();
  const base={type:'play-pair',id},bindings={},packets=[];
  const spin=async f=>{
    for(let i=0;i<320;i++){if(f())return;await new Promise(r=>setTimeout(r,40));}
    throw Error('local media did not connect');
  };
  window.testLane=wgc?1:0;
  let downAt,arrived,applied;
  window.receivePlay=data=>{
    packets.push(data);
    if(data==='down'){
      arrived=performance.now();window.testLane=(window.testLane+1)%5;
      if(wgc)applied=window.advanceMarker(window.testLane).then(()=>performance.now()-downAt);
    }
    return true;
  };
  const make=host=>new DirectPlayPairs({config:()=>({iceServers:[]}),height:wgc?window.testHeight:undefined,command:raw=>{
    if(raw.op==='pairSignal')return (host?c:b).handle({...base,host:!host,peer:host?peer:other,op:'signal',signal:raw.signal});
    if(raw.op==='bind'&&raw.pairId===id)bindings[host?'b':'c']=raw.channel;
    if(raw.op==='receive'&&raw.pairId===id){
      if(full)void window.acceptPacket(host,raw);
      else if(host&&!raw.fast)window.receivePlay(raw.data);
    }
    return true;
  }});
  const b=make(true),c=make(false);
  window.emitPlay=({host,...packet})=>(host?b:c).send({type:'play-packet',pairId:id,...packet});
  window.playBinding={peer,other,bindings};
  const [track]=(wgc?window.testSource:await navigator.mediaDevices.getDisplayMedia()).getVideoTracks();
  const player=document.createElement('video');player.muted=true;document.body.append(player);
  const decisions=[];
  const cadence=setInterval(()=>{
    void b.measureSenders();
    const q=b.pairs.get(other)?.transmission?.quality;
    if(wgc&&window.qaQualityTrace&&q&&!Object.hasOwn(q,'sample'))observe(q);
  },2000);
  window.cleanup=()=>{clearInterval(cadence);c.close();b.close();track.stop();player.srcObject=null;};
  b.source(track,wgc?window.testProfile:{fps:60,bitrate:32000000});
  c.handle({...base,op:'start',peer,host:false});const rx=window.qaPC;
  b.handle({...base,op:'start',peer:other,host:true});const tx=window.qaPC;
  await spin(()=>bindings.b&&bindings.c);
  c.watch(peer);await spin(()=>c.ready(peer));
  // Observe only the actual adaptation intervals on this test edge. A
  // separate polling loop does not necessarily see the same burst of loss.
  function observe(q){
    const sample=q.sample.bind(q);
    q.sample=reading=>{
      const changed=sample(reading),v=reading.video[0],p=v?.pipeline;
      const round=n=>Number.isFinite(n)?Math.round(n):null;
      decisions.push({at:round(performance.now()),height:v?.height,source:round(p?.captureFps),fps:round(p?.encodedFps),
        mbps:v?.mbps==null?null:Math.round(v.mbps*100)/100,queue:round(p?.sendQueueMs),loss:round(v?.fractionLost*1000),
        bwe:round(reading.available/1000),rtt:round(reading.rttMs),reason:v?.reason,level:q.level,
        cap:round(q.limits('motion','0',true).bitrate/1000)});
      return changed;
    };
  }
  player.srcObject=new MediaStream([c.track(peer)]);await player.play();
  const sample=document.createElement('canvas');sample.width=sample.height=1;
  const ctx=sample.getContext('2d',{willReadFrequently:true});
  // A hidden Chromium compositor may dispatch its presentation callback
  // only once per second. Count it separately from the received track and
  // sample the decoded marker directly for the non-visible Windows lab.
  let decoded;
  if(wgc){
    window.gameStatsOut=()=>b.transmission();
    window.gameStatsIn=()=>c.stats(peer);
    const clone=c.track(peer).clone();
    decoded=new MediaStreamTrackProcessor({track:clone,maxBufferSize:1}).readable.getReader();
    let callback;
    window.paintCount=0;
    const repaint=()=>{window.paintCount++;callback=player.requestVideoFrameCallback(repaint);};
    callback=player.requestVideoFrameCallback(repaint);
    const cleanup=window.cleanup;
    window.cleanup=()=>{
      player.cancelVideoFrameCallback(callback);
      void decoded.cancel().catch(()=>{});
      clone.stop();cleanup();
    };
  }
  const send=data=>c.send({type:'play-packet',peer,pairId:id,channel:bindings.c,data,fast:false});
  window.press=()=>new Promise((resolve,reject)=>{
    const lane=(window.testLane+1)%5,idx=packets.length;
    const timeout=setTimeout(()=>reject(Error('missing visible response')),5000);
    function frame(_,meta){
      const x=(260+lane*486)/2560*player.videoWidth;
      ctx.drawImage(player,x,player.videoHeight*.5,1,1,0,0,1,1);
      if(arrived&&ctx.getImageData(0,0,1,1).data[1]>140){
        clearTimeout(timeout);
        resolve([arrived-downAt,Math.max(meta.expectedDisplayTime,performance.now())-downAt,idx]);return;
      }
      player.requestVideoFrameCallback(frame);
    }
    async function readDecoded(){
      for(;;){
        const {value}=await decoded.read();
        if(!value)throw Error('decoded track ended');
        try{
          if(!arrived)continue;
          const x=(260+lane*486)/2560*value.displayWidth;
          ctx.drawImage(value,x,value.displayHeight*.5,1,1,0,0,1,1);
          if(ctx.getImageData(0,0,1,1).data[1]>140){
            clearTimeout(timeout);
            const latency=performance.now()-downAt;
            resolve([arrived-downAt,latency,idx,await applied]);return;
          }
        }finally{value.close();}
      }
    }
    arrived=0;downAt=performance.now();
    if(wgc)void readDecoded().catch(reject);
    else player.requestVideoFrameCallback(frame);
    if(full){window.testPress().then(ok=>{if(!ok)reject(Error('test press failed'));},reject);return;}
    if(!send('down'))reject(Error('send failed'));
    setTimeout(()=>{if(!send('up'))reject(Error('release failed'));},4);
  });
  window.read=async()=>{
    const r=await rx.getStats(),t=await tx.getStats();
    const inbound=[...r.values()].find(x=>x.type==='inbound-rtp'&&x.framesDecoded);
    const outbound=[...t.values()].find(x=>x.type==='outbound-rtp'&&x.framesEncoded);
    if(!inbound||!outbound||!c.ready(peer))throw Error('direct video ended');
    const source=t.get(outbound.mediaSourceId),pair=t.get(t.get(outbound.transportId)?.selectedCandidatePairId);
    const edge=b.pairs.get(other),quality=edge?.transmission?.quality;
    return {decisions:decisions.splice(0),codec:r.get(inbound.codecId)?.mimeType,width:inbound.frameWidth,height:inbound.frameHeight,
      source:source?.frames,sourceHeight:source?.height,sendHeight:outbound.frameHeight,
      level:quality?.level,probe:quality?.rateProbe,good:quality?.good,cap:edge?.profile?.maxBitrate,
      available:pair?.availableOutgoingBitrate,rtt:pair?.currentRoundTripTime,
      keyframes:outbound.keyFramesEncoded,pli:outbound.pliCount,targetRate:outbound.targetBitrate,
      sentBytes:outbound.bytesSent,received:inbound.framesReceived,lost:inbound.packetsLost,
      encoder:videoImplementation(outbound.encoderImplementation),efficient:outbound.powerEfficientEncoder,
      reason:outbound.qualityLimitationReason,stalls:inbound.freezeCount,stalled:inbound.totalFreezesDuration,
      frames:inbound.framesDecoded,bytes:inbound.bytesReceived,time:inbound.timestamp,paints:window.paintCount,
      emitted:inbound.jitterBufferEmittedCount,buffer:inbound.jitterBufferDelay,decoded:inbound.totalDecodeTime,
      minimum:inbound.jitterBufferMinimumDelay,target:inbound.jitterBufferTargetDelay,
      queued:outbound.totalPacketSendDelay,sentPackets:outbound.packetsSent,qp:outbound.qpSum,
      encoded:outbound.totalEncodeTime,sent:outbound.framesEncoded,packets:packets.length,
      ordered:packets.every((item,i)=>item===(i%2?'up':'down'))};
  };
}

async function run(){
  const lab=await require('./play-network.cjs')(),{nat}=lab;
  // A stalled GPU can also stop page timers and requestVideoFrameCallback.
  // Bound each RPC from Node, including teardown, within one trial budget.
  const deadline=performance.now()+110000;
  async function bounded(step,work,limit=10000){
    const remaining=Math.min(limit,deadline-performance.now());
    const error=()=>Error('Direct play QA timeout during '+step);
    if(remaining<=0)throw error();
    let timer;
    const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(error()),remaining);});
    try{return await Promise.race([work(),timeout]);}
    finally{clearTimeout(timer);}
  }
  let browser,page,session;
  try{
    const early=process.env.LINK_QA_PLAY_EARLY==='1';
    const flags=require('../src/graphics.cjs').playbackArgs({isPackaged:true},null,early);
    browser=await chromium.launch({channel:'chrome',headless:true,timeout:20000,args:['--allow-loopback-in-peer-connection',...flags]});
    console.log('Direct receive mode',early?'game':'default');
    page=await bounded('new page',()=>browser.newPage({viewport:{width:1280,height:720}}));
    await bounded('test page',()=>require('./play-direct-page.cjs')(page));
    await bounded('local network',()=>page.evaluate(useTestNetwork,{port:nat.port}));
    await bounded('canvas source',()=>lab.source(page));
    if(process.env.LINK_QA_PLAY_SESSION==='1')session=await bounded('binding',()=>require('./play-net-session.cjs')(page));
    console.log('Input path',session?'PlaySession':'ordered only');
    await bounded('connect and start playback',()=>page.evaluate(install,!!session),30000);
    if(session)await bounded('start P2',()=>session.start());
    assert(nat.stats().forwarded>0);
    const phases=[['clear',null,10],['weak',{mbps:8,latencyMs:32,ordered:true},7],
      ['poor',{mbps:1.6,latencyMs:45,ordered:true},8],['recovered',null,15]];
    for(const [name,shape,settle] of phases){
      nat.shape(shape);await bounded(name+' settle',()=>wait(settle*1000,undefined,{ref:false}),20000);
      const before=await bounded(name+' initial stats',()=>page.evaluate(()=>window.read())),initial=nat.stats(),samples=[];
      for(let i=0;i<24;i++){
        samples.push(await bounded(name+' press '+(i+1),()=>page.evaluate(()=>window.press()),6500));
        await wait(90);
      }
      const after=await bounded(name+' final stats',()=>page.evaluate(()=>window.read())),final=nat.stats();
      const p=col=>[.5,.95,.99].map(q=>Math.round(samples.map(r=>r[col]).sort((a,b)=>a-b)[Math.ceil(samples.length*q)-1]));
      const frames=after.frames-before.frames,bytes=after.bytes-before.bytes;
      const avg=(key,count)=>Math.round(10000*(after[key]-before[key])/count)/10;
      const drops=final.dropped-initial.dropped;
      console.log('DIRECT',JSON.stringify({name,codec:after.codec,bytes,frames,size:[after.width,after.height],
        fps:Math.round(10000*frames/(after.time-before.time))/10,input:p(0),visible:p(1),
        encode:avg('encoded',after.sent-before.sent),decode:avg('decoded',frames),
        queue:avg('queued',after.sentPackets-before.sentPackets),qp:(after.qp-before.qp)/(after.sent-before.sent),
        minimum:avg('minimum',after.emitted-before.emitted),target:avg('target',after.emitted-before.emitted),
        buffer:avg('buffer',after.emitted-before.emitted),drops,ordered:after.ordered,events:after.packets-before.packets}));
      session?.verify();
      assert(bytes>0&&frames>=24&&final.forwarded>initial.forwarded);
      assert(after.ordered&&after.packets-before.packets===48);
      if(shape)assert(drops>0);
    }
    session?.close();session=null;
    await bounded('release media',()=>page.evaluate(()=>window.cleanup()),2000);
  }finally{
    // On failure never wait on a potentially dead renderer. Playwright owns
    // this launch and can close its browser even when the page is frozen.
    try{session?.close();}
    finally{
      try{lab.close();}
      finally{await browser?.close();}
    }
  }
}
module.exports=install;
if(require.main===module)run().catch(error=>{console.error(error);process.exitCode=1;});
