import test from 'node:test';
import assert from 'node:assert/strict';
import {DirectPlayPairs} from '../src/renderer/play-direct.mjs';

const peer='qa-guest-pair-01',id='3a4b9ea5-96b6-46ce-86bc-2b0d7544c842';
const start={type:'play-pair',peer,id,op:'start',host:false};
const signal=value=>({...start,op:'signal',signal:value});
const offer={type:'offer',sdp:'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na=sendonly\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:1\r\n'};
const ice={type:'candidate',candidate:'candidate:1 1 udp 100 192.0.2.1 45000 typ host',sdpMid:'0',sdpMLineIndex:0};

test('only an authorized start may create a PC and null configuration never starts gathering',()=>{
  const calls=[];
  const pairs=new DirectPlayPairs({config:()=>null,command:raw=>calls.push(raw)});
  assert.equal(pairs.handle(signal(offer)),false);
  for(const entry of [{id:'wrong'},{host:0},{peer:'host'},{op:'answer'},{type:'unknown'}])
    assert.equal(pairs.handle({...start,...entry}),false);
  assert.deepEqual(calls,[]);assert.equal(pairs.handle(start),false);
  assert.deepEqual(calls,[{op:'pairClose',peer,id}]);assert(!pairs.has(peer));pairs.close();
});

function fake(t){
  const calls=[],pcs=[];
  class PC {
    constructor(config){this.config=config;this.signals=[];pcs.push(this);}
    getConfiguration(){return this.config;}
    getTransceivers(){return [this.tx];}
    async setRemoteDescription(desc){
      this.signals.push(desc);
      this.tx={receiver:{track:{kind:'video',readyState:'live',muted:false,stop(){this.readyState='ended';}}}};
      this.ontrack?.({track:this.tx.receiver.track,transceiver:this.tx,receiver:this.tx.receiver});
    }
    async createAnswer(){return {type:'answer',sdp:offer.sdp.replace('sendonly','recvonly')};}
    async setLocalDescription(desc){this.local=desc;}
    async addIceCandidate(value){this.signals.push(value);}
    close(){this.closed=true;}
  }
  const original=globalThis.RTCPeerConnection;
  globalThis.RTCPeerConnection=PC;
  const pairs=new DirectPlayPairs({config:()=>({iceServers:[]}),command:raw=>{calls.push(raw);return true;}});
  t.after(()=>{pairs.close();if(original)globalThis.RTCPeerConnection=original;else delete globalThis.RTCPeerConnection;});
  return {pairs,pcs,calls};
}

test('discard stale or cross-role signaling and deny renegotiation, embedded routes, voice and extra channels',t=>{
  const {pairs,pcs,calls}=fake(t);
  for(const invalid of [{...offer,type:'answer'},{...offer,unexpected:true},{type:'watch',enabled:true},
    {...ice,sdpMLineIndex:1},{...ice,candidate:ice.candidate+'\r\na=sendonly'},{...ice,private:true},
    ...['m=audio 9 UDP/TLS/RTP/SAVPF 111','m=video 9 UDP/TLS/RTP/SAVPF 96','a=sendrecv','a=candidate:1 1 udp',
      'a=x'+'x'.repeat(24000)].map(line=>({...offer,sdp:offer.sdp+line+'\r\n'}))]){
    assert(pairs.handle(start));const pc=pcs.at(-1);
    assert(!pairs.handle({...signal(offer),host:true}));
    assert(!pairs.handle({...signal(offer),id:crypto.randomUUID()}));assert(pairs.has(peer));
    assert(!pairs.handle(signal(invalid)));assert(pc.closed);assert(!pairs.has(peer));
    assert.deepEqual(pc.signals,[]);assert.deepEqual(calls.at(-1),{op:'pairClose',peer,id});
  }
  assert(pairs.handle(start));assert(pairs.handle(signal(offer)));
  assert(!pairs.handle(signal(offer)));assert(!pairs.has(peer));
});

test('queued ICE is applied only after the validated offer and a received track is insufficient to watch',async t=>{
  const {pairs,pcs,calls}=fake(t);
  pairs.watch(peer);
  assert(pairs.handle(start));assert(pairs.handle(signal(ice)));
  const [pc]=pcs;assert.deepEqual(pc.signals,[]);
  assert(pairs.handle(signal(offer)));
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pc.signals.length,2);assert.equal(pc.signals[0].type,'offer');
  assert.equal(pc.signals[1].candidate,ice.candidate);
  assert.equal(pc.local.type,'answer');assert.match(pc.local.sdp,/recvonly/);
  assert.equal(pairs.track(peer),null);assert(!pairs.ready(peer));
  assert.equal(pc.tx.receiver.track.enabled,false);
  assert(!calls.some(raw=>raw.signal?.type==='watch'));
  const stale=pc.onicecandidate;
  assert(pairs.handle({...start,op:'close'}));
  stale({candidate:ice});assert(pc.closed);assert.equal(pc.tx.receiver.track.readyState,'ended');
  assert(!calls.some(raw=>raw.op==='pairClose'||raw.signal?.type==='candidate'));
});

async function connected(t){
  const f=fake(t);
  assert(f.pairs.handle(start));assert(f.pairs.handle(signal(offer)));
  await new Promise(resolve=>setImmediate(resolve));
  const [pc]=f.pcs;
  pc.connectionState='connected';pc.iceConnectionState='connected';
  for(const ordered of [true,false]){
    const channel={label:ordered?'link-play-control-v1':'link-play-state-v1',readyState:'open',
      ordered,maxRetransmits:ordered?null:0,close(){}};
    pc.ondatachannel({channel});
  }
  await new Promise(resolve=>setImmediate(resolve));
  assert(f.calls.some(c=>c.op==='bind'&&c.pairId===id));
  return {...f,receiver:pc.tx.receiver};
}

test('a disconnected direct PC requests one repair, closes its old lanes and ignores stale signals',async t=>{
  const {pairs,pcs,calls,receiver}=await connected(t);
  const channel=calls.find(c=>c.op==='bind').channel;
  assert(pairs.receivingOn(peer,channel));
  assert(!pairs.receivingOn(peer,'other'));
  assert(!pairs.receivingOn('other',channel));
  const old=pcs[0],late=old.onconnectionstatechange;
  old.iceConnectionState='disconnected';old.oniceconnectionstatechange();
  assert(old.closed);assert(!pairs.has(peer));assert.equal(receiver.track.readyState,'ended');
  assert.deepEqual(calls.filter(c=>c.op==='pairClose'),[{op:'pairClose',peer,id,retry:true}]);
  assert(!calls.some(c=>c.op==='drop'));
  const run=crypto.randomUUID();
  assert(!pairs.handle({...start,run:'stale'}));
  assert(pairs.handle({...start,run}));late();
  assert(!pairs.receivingOn(peer,channel),'a replacement PC must be bound to a new control channel');
  assert(!pairs.handle({...start,op:'close'}));
  assert(!pairs.handle(signal(offer)));
  assert(pairs.handle({...signal(offer),run}));
  await new Promise(resolve=>setImmediate(resolve));
  const fresh=pcs[1];assert(!fresh.closed);assert.equal(calls.at(-1).run,run);
  assert.equal(calls.at(-1).signal.type,'answer');
  pairs.close();assert.deepEqual(calls.at(-1),{op:'pairClose',peer,id,run});
});

test('lane failure can request a repair, a rejected input frame cannot',async t=>{
  for(const access of [true,false]){
    const {pairs,calls,pcs}=await connected(t);
    const lane=[...pairs.pairs.get(peer).wire.lanes.values()][0];
    if(access)lane.onmessage({data:'x'.repeat(257)});
    else lane.onclose();
    assert(!pairs.has(peer));assert(pcs[0].closed);
    assert.deepEqual(calls.filter(c=>c.op==='pairClose'),[{op:'pairClose',peer,id,...(!access&&{retry:true})}]);
    assert(!calls.some(c=>c.op==='drop'));
  }
});

test('direct stats use only the selected guest video, reuse frame probes and stop on deselection',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {pairs,receiver}=await connected(t);
  let samples=0;
  const tick=async ms=>{t.mock.timers.tick(ms);await new Promise(resolve=>setImmediate(resolve));};
  receiver.getStats=async()=>{
    const n=++samples,privateId='private-fixture';
    const row={id:privateId,type:'inbound-rtp',kind:'video',mid:'0',ssrc:73,timestamp:n*1000,
      bytesReceived:n*1000000,frameWidth:2560,frameHeight:1440,framesDecoded:n*60,framesDropped:n,
      codecId:'codec',totalDecodeTime:n*.12,jitterBufferDelay:n*2.4,jitterBufferEmittedCount:n*60,
      packetsReceived:n*99,packetsLost:n,decoderImplementation:privateId};
    return new Map([[privateId,row],['codec',{mimeType:'video/H264'}],['transport',{id:privateId,rttMs:123}]]);
  };
  await tick(5000);assert.equal(samples,0);assert.equal(pairs.stats(peer),null);
  pairs.watch(peer);await tick(0);assert(!pairs.ready(peer));assert.equal(pairs.stats(peer),null);
  await tick(150);assert(pairs.ready(peer));
  assert.deepEqual(pairs.stats(peer),{direction:'in',width:2560,height:1440,codec:'H264',fps:60,mbps:8,
    workMs:2,bufferMs:40,recent:{lossPct:1},pipeline:{decodedFps:60,droppedFrames:1}});
  assert.equal(pairs.stats('qa-guest-pair-02'),null);assert.equal(pairs.stats(peer,Date.now()+8100),null);
  assert.equal(samples,2);await tick(1999);assert.equal(samples,2);await tick(1);assert.equal(samples,3);
  receiver.getStats=async()=>{samples++;throw Error('offline');};
  await tick(2000);assert(pairs.ready(peer));assert.equal(pairs.stats(peer),null);
  pairs.watch(null);await tick(5000);assert.equal(samples,4);assert(!pairs.ready(peer));
});

test('old receive timestamps expire and cannot change the baseline or hide genuine zero fps',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const {pairs,receiver}=await connected(t);
  const tick=async ms=>{t.mock.timers.tick(ms);await settle();};
  let timestamp=1000,frames=60,rtt=.1;
  receiver.getStats=async()=>new Map([
    ['rx',{type:'inbound-rtp',kind:'video',mid:'0',id:'rx',ssrc:73,timestamp,framesDecoded:frames,
      frameWidth:2560,frameHeight:1440,bytesReceived:frames*2000,framesPerSecond:60}],
    ['transport',{type:'transport',selectedCandidatePairId:'path'}],
    ['path',{type:'candidate-pair',id:'path',currentRoundTripTime:rtt}]
  ]);
  pairs.watch(peer);await tick(0);timestamp=2000;frames=120;await tick(40);
  assert.equal(pairs.stats(peer).fps,60);
  rtt=.9;await tick(2000);assert.equal(pairs.stats(peer).gamePath.rttMs,100);
  timestamp=1900;frames=99;await tick(2000);
  assert.equal(pairs.stats(peer).gamePath.rttMs,100);
  timestamp=2000;frames=120;
  for(let n=0;n<5;n++)await tick(2000);
  assert.equal(pairs.stats(peer),null);assert(pairs.ready(peer));
  timestamp=4000;rtt=.045;await tick(2000);
  assert.equal(pairs.stats(peer).fps,0);assert.equal(pairs.stats(peer).gamePath.rttMs,45);
  timestamp=6000;frames=240;await tick(2000);assert.equal(pairs.stats(peer).fps,60);
});

test('late direct-video counters after a muted receiver and room exit cannot restore a previous source',async t=>{
  const {pairs,receiver}=await connected(t);
  let release;
  receiver.getStats=()=>new Promise(resolve=>{release=resolve;});
  pairs.watch(peer);
  receiver.track.muted=true;receiver.track.onmute();
  pairs.close();release(new Map());await new Promise(resolve=>setImmediate(resolve));
  assert.equal(pairs.stats(peer),null);assert(!pairs.has(peer));
});

async function observedReceiver(t){
  t.mock.timers.enable({apis:['setTimeout','Date'],now:1000});
  const f=await connected(t),{pairs,receiver}=f;
  const row={type:'inbound-rtp',kind:'video',mid:'0',id:'rx',ssrc:73,framesDecoded:1,
    frameWidth:2560,frameHeight:1440,bytesReceived:2000,framesPerSecond:60};
  const route={type:'candidate-pair',id:'path',bytesReceived:5000};
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  const tick=async ms=>{t.mock.timers.tick(ms);await settle();};
  let reads=0;
  receiver.getStats=async()=>{
    reads++;
    return new Map([['rx',{timestamp:Date.now(),...row}],['transport',{type:'transport',selectedCandidatePairId:route.id}],
      [route.id,{...route}]]);
  };
  pairs.watch(peer);await settle();
  row.framesDecoded++;row.bytesReceived+=100;route.bytesReceived+=200;
  await tick(40);assert(pairs.ready(peer));
  return {...f,row,route,tick,settle,reads:()=>reads};
}

for(const silence of [true,false])test('on route change fall back to room until direct decoding resumes, transport quiet='+silence,async t=>{
  const {pairs,receiver,row,route,tick,calls}=await observedReceiver(t);
  const changes=[],before=calls.length;
  pairs.changed=()=>changes.push(pairs.ready(peer));
  pairs.checkRoute();await tick(0);
  for(let n=0;n<3;n++){
    if(!silence){row.bytesReceived+=100;route.bytesReceived+=200;}
    pairs.checkRoute();
    assert(pairs.ready(peer));
    await tick(400);
  }
  assert(!pairs.ready(peer));assert.equal(pairs.stats(peer),null);
  assert.equal(pairs.track(peer),receiver.track);
  assert.equal(receiver.track.enabled,true);
  row.bytesReceived+=100;await tick(40);
  assert(!pairs.ready(peer),'bytes without a decoded frame must not restore input');
  row.framesDecoded++;row.bytesReceived+=100;await tick(40);
  assert(pairs.ready(peer));
  assert.deepEqual(changes,[false,true]);
  assert.equal(calls.length,before,'no new grant, watch or signaling');
});

test('an old stats batch, a missing receiver and an SSRC switch cannot end route fallback',async t=>{
  const {pairs,receiver,row,tick}=await observedReceiver(t);
  pairs.checkRoute();await tick(0);
  for(let n=0;n<3;n++)await tick(400);
  assert(!pairs.ready(peer));
  const stats=receiver.getStats;
  row.timestamp=Date.now()-400;row.framesDecoded+=5;
  await tick(40);assert(!pairs.ready(peer));
  receiver.getStats=async()=>new Map();await tick(40);
  receiver.getStats=stats;delete row.timestamp;await tick(40);
  assert(!pairs.ready(peer));
  row.ssrc++;row.framesDecoded+=10;await tick(150);assert(!pairs.ready(peer));
  row.framesDecoded++;await tick(150);assert(pairs.ready(peer));
});

test('direct observation ignores a static live path, stale stats, transient failure, resets and short stalls',async t=>{
  const {pairs,receiver,row,route,tick,reads}=await observedReceiver(t);
  pairs.checkRoute();await tick(0);
  const real=receiver.getStats;
  for(let i=0;i<12;i++){
    if(i<3)route.bytesReceived+=100;
    if(i===3)row.timestamp=Date.now()-400;
    if(i===5){delete row.timestamp;row.ssrc++;}
    if(i===7)receiver.getStats=async()=>{throw Error('interrupted');};
    if(i===8)receiver.getStats=real;
    if(i===10){row.framesDecoded++;row.bytesReceived+=100;}
    pairs.checkRoute();await tick(400);assert(pairs.ready(peer));
  }
  const n=reads();await tick(1999);assert.equal(reads(),n);
  await tick(1);assert.equal(reads(),n+1,'normal cadence restored');
  pairs.watch(null);pairs.checkRoute();await tick(5000);assert.equal(reads(),n+1);
});

test('no duplicated stats read on a hint and no late route result across a new subscription',async t=>{
  const {pairs,receiver,tick,settle}=await observedReceiver(t);
  const get=receiver.getStats;
  let unblock,pending=0;
  receiver.getStats=()=>new Promise(resolve=>{pending++;unblock=resolve;});
  await tick(2000);pairs.checkRoute();pairs.checkRoute();await tick(500);
  assert.equal(pending,1);
  pairs.watch(null);
  receiver.getStats=get;pairs.watch(peer);await settle();
  unblock(await get());await tick(40);assert(!pairs.ready(peer));
  pairs.close();await tick(1000);assert(!pairs.has(peer));
});

if(process.env.LINK_QA_PLAY_DIRECT==='1')test('actual Chromium pair: input lanes, opt-in canvas, received bytes, decoded frames and release',async t=>{
  const {createRequire}=await import('node:module');
  const require=createRequire(import.meta.url);
  const {chromium}=require(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES?
    require('node:path').join(process.env.CODEX_PRIMARY_RUNTIME_NODE_MODULES,'playwright'):'playwright');
  const browser=await chromium.launch({channel:'chrome',headless:true});
  // A stalled native WebRTC promise can outlive page-side timers. Bound
  // the test from Node and let Playwright reap its browser and profile.
  let phase='launch',expire;
  t.after(()=>{clearTimeout(expire);return browser.close();});
  const page=await browser.newPage();
  const recovery=Number(process.env.LINK_QA_PLAY_DIRECT_RECOVERY)||0;
  if(recovery){
    assert([1080,1440].includes(recovery));
    const {localNat,useTestNetwork}=require('./nat-fixture.cjs');
    const net=await localNat();
    t.after(()=>net.close());
    await page.addInitScript(useTestNetwork,{port:net.port});
    await page.exposeFunction('qaImpair',limited=>{
      phase=limited?'limited':'recovery';
      net.shape(limited?{mbps:1.6,latencyMs:45}:null);
      return net.stats();
    });
  }
  await require('./play-direct-page.cjs')(page,recovery);
  phase='connect and baseline';
  const deadline=new Promise((_,reject)=>{expire=setTimeout(()=>reject(Error('WebRTC QA timeout during '+phase)),95000);});
  const result=await Promise.race([deadline,page.evaluate(async({peer,id,recovery})=>{
    const {DirectPlayPairs}=await import('./play-direct.mjs');
    const other='qa-guest-pair-02',events=[],pcs=[],bindings={},interruptions=[];
    const wait=async(fn,step)=>{
      for(let i=0;i<200;i++){if(await fn())return;await new Promise(r=>setTimeout(r,40));}
      throw Error(step+' failed, events '+events.join(',')+', states '+pcs.map(pc=>pc.connectionState));
    };
    const Native=window.RTCPeerConnection;
    window.RTCPeerConnection=class extends Native {constructor(c){super(c);pcs.push(this);}};
    const base={type:'play-pair',id};
    const make=host=>new DirectPlayPairs({config:()=>({iceServers:[]}),command:raw=>{
      events.push(raw.signal?.type||raw.op);
      if(raw.op==='pairSignal')return (host?c:b).handle({...base,host:!host,peer:host?peer:other,op:'signal',signal:raw.signal,run:raw.run});
      if(raw.op==='pairClose'&&raw.retry===true&&raw.id===id)interruptions.push(host?'b':'c');
      if(raw.op==='bind'&&raw.pairId===id)bindings[host?'b':'c']=raw.channel;
      if(raw.op==='receive'&&raw.data==='test'&&raw.pairId===id)events.push(raw.fast?'fast':'ordered');
      return true;
    }});
    const b=make(true),c=make(false);
    const canvas=document.createElement('canvas');canvas.width=320;canvas.height=180;
    const ctx=canvas.getContext('2d'),stream=canvas.captureStream(recovery?60:25),[track]=stream.getVideoTracks();
    let tick=0;
    const paint=setInterval(()=>{ctx.fillStyle=++tick%2?'#2185ff':'#186045';ctx.fillRect(0,0,canvas.width,canvas.height);},40);
    const video=document.createElement('video');video.muted=true;
    try{
      b.source(track,{fps:25,bitrate:2500000});
      c.handle({...base,op:'start',peer,host:false});b.handle({...base,op:'start',peer:other,host:true});
      await wait(()=>bindings.b&&bindings.c,'bind');
      const [rx,tx]=pcs;
      const [sender]=tx.getSenders();
      if(c.track(peer)||sender.track||events.includes('watch'))throw Error('video before selection');
      for(const fast of [true,false])c.send({type:'play-packet',peer,pairId:id,channel:bindings.c,data:'test',fast});
      await wait(()=>events.includes('fast')&&events.includes('ordered'),'inputs');
      c.watch(peer);
      await wait(()=>c.ready(peer)&&sender.track===track,'selected media');
      video.srcObject=new MediaStream([c.track(peer)]);await video.play();
      let bytes=0,frames=0;
      await wait(async()=>{
        for(const row of (await rx.getStats()).values()){
          if(row.type==='inbound-rtp'&&row.kind==='video'){bytes=row.bytesReceived;frames=row.framesDecoded;}
        }
        return bytes>0&&frames>5;
      },'video');
      await wait(()=>c.stats(peer)?.width===320&&c.stats(peer)?.height===180,'direct dimensions');
      const {maxBitrate,maxFramerate}=sender.getParameters().encodings[0];
      canvas.width=1920;canvas.height=1080;
      await wait(()=>track.getSettings().height===1080,'resize capture');
      c.watch(peer,720);b.refreshSize();
      await wait(()=>video.videoHeight===720&&video.videoWidth===1280,'per-guest ceiling');
      c.watch(peer,1440);
      await wait(()=>video.videoHeight===1080&&video.videoWidth===1920,'per-guest recovery');
      await wait(async()=>{
        await b.measureSenders();
        const v=b.transmission();
        return v?.height===1080&&v.pipeline.encodedFps>0&&v.mbps>0;
      },'displayed sender stats');
      if(tx.getSenders().length!==1||sender.track!==track)throw Error('new sender during resize');
      await wait(async()=>{
        await b.measureSenders();
        return [b.transmission(),c.stats(peer)].every(v=>v?.gamePath?.route==='direct'&&
          v.gamePath.transport==='udp'&&Number.isFinite(v.gamePath.rttMs));
      },'game route on both ends');
      const gameRtt=[b.transmission().gamePath.rttMs,c.stats(peer).gamePath.rttMs];
      let report;
      if(recovery){
        clearInterval(paint);
        const {measure}=await import('./recovery.mjs');
        report=await measure({height:recovery,b,c,rx,tx,track,sender,canvas,video,peer,id,events,bindings,wait});
      }
      c.watch(null);if(c.track(peer)||c.stats(peer))throw Error('still visible');
      await wait(()=>!sender.track,'detach');
      if(b.transmission()!==undefined)throw Error('retained sender stats');
      c.watch(peer);await wait(()=>sender.track===track,'resume');
      b.source(null);await wait(()=>!sender.track,'source revoked');
      let repaired;
      if(!recovery){
        // Break a real SCTP lane. The separate three-client IPC tests verify
        // which seats authorize the replacement. Emulate just that decision.
        const old={...bindings};
        c.pairs.get(peer).wire.lanes.get('link-play-control-v1').close();
        await wait(()=>interruptions.length>0,'interrupted lane');
        c.handle({...base,op:'close',peer,host:false});b.handle({...base,op:'close',peer:other,host:true});
        if(![rx,tx].every(pc=>pc.connectionState==='closed'))throw Error('old peer connections still open');
        const run=crypto.randomUUID();
        events.length=0;
        b.source(track,{fps:25,bitrate:2500000});
        c.handle({...base,run,op:'start',peer,host:false});
        b.handle({...base,run,op:'start',peer:other,host:true});
        await wait(()=>bindings.b!==old.b&&bindings.c!==old.c&&c.ready(peer),'new channels and picture');
        if(c.send({peer,pairId:id,channel:old.c,data:'test',fast:false}))throw Error('stale input accepted');
        for(const fast of [true,false])c.send({peer,pairId:id,channel:bindings.c,data:'test',fast});
        await wait(()=>events.includes('fast')&&events.includes('ordered'),'inputs after replacement');
        await wait(async()=>{
          for(const row of (await pcs[2].getStats()).values()){
            if(row.type==='inbound-rtp'&&row.kind==='video'&&row.framesDecoded>5&&row.bytesReceived>0)
              repaired={bytes:row.bytesReceived,frames:row.framesDecoded};
          }
          return !!repaired;
        },'decoded fresh video after replacement');
      }
      b.close();c.close();
      return {report,gameRtt,bytes,frames,repaired,maxBitrate,maxFramerate,live:track.readyState==='live',closed:pcs.every(pc=>pc.connectionState==='closed'),
        media:pcs.map(pc=>pc.getTransceivers().map(tx=>tx.receiver.track.kind))};
    }finally{b.close();c.close();clearInterval(paint);track.stop();video.srcObject=null;}
  },{peer,id,recovery})]);
  clearTimeout(expire);
  if(!recovery)t.diagnostic(JSON.stringify(result));
  if(recovery){
    const {codec,reference,limited,restored,traffic,delivered,path}=result.report;
    const series=s=>({frames:s.reduce((n,r)=>n+r.frames,0),bytes:s.reduce((n,r)=>n+r.bytes,0),
      fps:s.map(r=>r.fps),height:s.map(r=>r.height)});
    t.diagnostic(JSON.stringify({codec,traffic,delivered,reference:series(reference),limited:series(limited),
      restored:series(restored),firstMs:restored.find(r=>r.height===recovery)?.ms,
      steadyMs:restored.slice(-3).every(r=>r.height===recovery&&r.fps>=45)?restored.at(-1)?.ms:null,
      fields:'level good fresh probe penalty capKbps bweKbps rttMs queueMs captureFps encodedFps loss reason',path}));
    assert(traffic.forwarded>100&&traffic.dropped>0);
    assert(limited.some(s=>s.frames>0&&s.bytes>0));
    assert.deepEqual(delivered,[true,true,true]);
    assert(restored.length>=3&&restored.slice(-3).every(s=>s.height===recovery&&s.frames>0&&s.bytes>0&&s.fps>=45),
      'expected three consecutive seconds at the source height and >=45 decoded frames/s');
  }
  assert(result.bytes>0&&result.frames>5&&result.live&&result.closed);
  if(!recovery)assert(result.repaired?.frames>5&&result.repaired?.bytes>0);
  assert.deepEqual(result.media,Array.from({length:recovery?2:4},()=>['video']));
  assert.equal(result.maxBitrate,2500000);assert.equal(result.maxFramerate,25);
});

function broadcasting(t){
  let height=1440;
  const pairs=new DirectPlayPairs({config:()=>({}),command:()=>true,height:()=>height});
  const track={kind:'video',readyState:'live',addEventListener(){},removeEventListener(){}};
  function viewer(name,limit){
    const changes=[],settings=[];
    const sender={track:null,replaceTrack(v){return new Promise(done=>changes.push({v,apply:()=>{sender.track=v;done();}}));},
      getParameters:()=>({encodings:[{}]}),async setParameters(params){settings.push(params.encodings[0]);}};
    const p={host:true,id,peer:name,wire:{live:()=>true,dispose(){}},watching:true,bound:true,video:{sender},limit,pc:{close(){}}};
    pairs.pairs.set(name,p);
    return {p,changes,settings,sender};
  }
  t.after(()=>pairs.close());
  return {pairs,track,viewer,resize(n){height=n;pairs.refreshSize();}};
}
const settle=()=>new Promise(resolve=>setImmediate(resolve));

test('each viewer applies the latest size and quality when replaceTrack is still pending',async t=>{
  const {pairs,track,viewer,resize}=broadcasting(t);
  const a=viewer(peer,1440),b=viewer('qa-guest-pair-02',720);
  pairs.source(track,{fps:30,bitrate:5200000});
  pairs.source(track,{fps:60,bitrate:12000000});
  resize(1080);
  await settle();
  for(const v of [a,b]){
    assert.equal(v.changes.length,1);assert.equal(v.changes[0].v,track);
    v.changes[0].apply();
  }
  await settle();
  const expected={maxBitrate:12000000,maxFramerate:60,priority:'medium',scaleResolutionDownBy:1};
  assert.deepEqual(a.settings,[expected]);
  assert.deepEqual(b.settings,[{...expected,scaleResolutionDownBy:1.5}]);
  resize(1440);await settle();
  assert.equal(a.settings.length,1);assert.equal(b.settings.length,2);
  assert.equal(b.settings.at(-1).scaleResolutionDownBy,2);
  assert.equal(b.changes.length,1);
});

test('revocation detaches immediately while earlier direct sender changes are pending',async t=>{
  const {pairs,track,viewer,resize}=broadcasting(t),a=viewer(peer,720);
  pairs.source(track);resize(1080);pairs.source(null);
  assert.deepEqual(a.changes.map(x=>x.v),[track,null]);
  a.changes[0].apply();await settle();
  assert.deepEqual(a.settings,[]);assert(!pairs.sending(track));
  a.changes[1].apply();await settle();
  assert.equal(a.sender.track,null);
});

test('a later viewer limit is applied after an in-flight parameter update and superseded updates are skipped',async t=>{
  const {pairs,track,viewer,resize}=broadcasting(t),a=viewer(peer,720);
  let finish;
  a.sender.setParameters=({encodings})=>{
    a.settings.push(encodings[0]);
    if(a.settings.length===1)return new Promise(done=>{finish=done;});
    return Promise.resolve();
  };
  pairs.source(track);a.changes[0].apply();await settle();
  resize(900);resize(1080);await settle();
  assert.equal(a.settings.length,1);
  finish();await settle();
  assert.deepEqual(a.settings.map(s=>s.scaleResolutionDownBy),[2,1.5]);
});

test('direct handoff checks a fresh frame promptly and never trusts a previous viewing interval',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {pairs,receiver}=await connected(t);
  const tick=async ms=>{t.mock.timers.tick(ms);await settle();};
  let frames=120,samples=0;
  receiver.getStats=async()=>{
    samples++;
    return new Map([['video',{id:'video',type:'inbound-rtp',kind:'video',mid:'0',bytesReceived:1000,framesDecoded:frames}]]);
  };
  pairs.watch(peer);await tick(0);assert(!pairs.ready(peer));
  frames++;await tick(40);assert(pairs.ready(peer));
  pairs.watch(null);pairs.watch(peer);await tick(0);assert(!pairs.ready(peer));
  for(let n=0;n<3;n++)await tick(40);
  assert(!pairs.ready(peer));assert.equal(samples,6);
  frames++;await tick(40);assert.equal(samples,6);
  await tick(110);assert(pairs.ready(peer));
  receiver.track.muted=true;receiver.track.onmute();
  assert(!pairs.ready(peer));
  frames++;receiver.track.muted=false;receiver.track.onunmute();
  await tick(0);await tick(40);assert(!pairs.ready(peer));
  frames++;await tick(40);assert(pairs.ready(peer));
  pairs.watch(null);const count=samples;await tick(2500);assert.equal(samples,count);
});

test('direct sender measurements isolate each viewer, expire, and ignore late reads after a quick resume',async t=>{
  const {pairs,track,viewer}=broadcasting(t);
  const a=viewer(peer,1440),b=viewer('qa-guest-pair-02',720);
  const counts=new Map();
  function instrument(sender,height){
    sender.getStats=async()=>{
      const n=(counts.get(sender)||0)+1;
      counts.set(sender,n);
      const raw={id:'private-fixture',encoderImplementation:'private-fixture',type:'outbound-rtp',kind:'video',mid:'0',
        ssrc:88,timestamp:1000*n,bytesSent:1000000*n,frameWidth:height*16/9,frameHeight:height,packetsSent:100*n,
        framesEncoded:60*n,framesSent:59*n,totalEncodeTime:.24*n,totalPacketSendDelay:.3*n,codecId:'name'};
      return new Map([[raw.id,raw],['name',{mimeType:'video/H264'}]]);
    };
  }
  instrument(a.sender,1440);instrument(b.sender,720);
  pairs.source(track);a.changes[0].apply();b.changes[0].apply();await settle();
  assert.equal(pairs.transmission(),null);await pairs.measureSenders();assert.equal(pairs.transmission(),null);
  await pairs.measureSenders();
  const v=pairs.transmission();
  assert.equal(v.height,720);assert.equal(v.workMs,4);assert.equal(v.pipeline.encodedFps,60);
  assert.equal(v.pipeline.sentFps,59);assert.equal(v.pipeline.sendQueueMs,3);
  assert(!JSON.stringify(v).includes('private'));
  assert.equal(pairs.transmission(Date.now()+9000),null);
  let resolve;
  const last=b.sender.getStats;
  b.sender.getStats=()=>new Promise(done=>{resolve=done;});
  const pending=pairs.measureSenders();
  await pairs.measureSenders();
  b.p.watching=false;pairs.publish(b.p);
  assert.equal(pairs.transmission().height,1440);
  b.p.watching=true;pairs.publish(b.p);
  b.changes[1].apply();b.changes[2].apply();
  resolve(await last());await pending;
  assert.equal(pairs.transmission().height,1440);
  pairs.source(null);assert.equal(pairs.transmission(),undefined);
});

test('direct play adapts a stalled game only on the affected route and restores the viewer limit',async t=>{
  const {pairs,track,viewer}=broadcasting(t);
  const a=viewer(peer,1080),b=viewer('qa-guest-pair-02',1440);
  const meter=(v)=>{
    let time=0,frames=0,wait=0;
    v.sender.getStats=async()=>{
      time+=2000;frames+=2*v.fps;wait+=v.queue*200/1000;
      const raw={id:'video',type:'outbound-rtp',kind:'video',mid:'0',mediaSourceId:'src',transportId:'dtls',
        timestamp:time,ssrc:104,frameWidth:1920,frameHeight:1080,qualityLimitationReason:'none',
        framesEncoded:frames,framesSent:frames,bytesSent:time*150,packetsSent:time/10,totalPacketSendDelay:wait};
      return new Map([[raw.id,raw],['src',{id:'src',timestamp:time,height:1440,width:2560,frames:time*.06,framesPerSecond:60}],
        ['dtls',{type:'transport',selectedCandidatePairId:'route'}],
        ['route',{id:'route',type:'candidate-pair',currentRoundTripTime:.1,availableOutgoingBitrate:v.rate}]]);
    };
    Object.assign(v,{fps:60,queue:3,rate:1600000});
  };
  meter(a);meter(b);pairs.source(track,{fps:60,bitrate:25000000});
  for(const v of [a,b])v.changes[0].apply();
  const sample=async()=>{await pairs.measureSenders();await settle();};
  await sample();await sample();
  assert.equal(a.settings.length,1);assert.equal(b.settings.length,1);
  a.fps=6;a.queue=95;
  await sample();
  assert.equal(a.settings.at(-1).scaleResolutionDownBy,2);
  assert.equal(a.settings.at(-1).maxFramerate,40);
  assert.equal(b.settings.length,1);
  // A low-rate encoder still draining a link is not a clean recovery.
  a.fps=18;a.queue=42;
  for(let i=0;i<6;i++)await sample();
  assert.equal(a.settings.at(-1).scaleResolutionDownBy,2);
  a.fps=40;a.queue=3;a.rate=18000000;
  for(let i=0;i<4;i++)await sample();
  assert.deepEqual(a.settings.at(-1),a.settings[0]);
  assert.equal(b.settings.length,1);
  a.fps=19;a.queue=47;a.rate=1600000;
  await sample();
  assert.deepEqual(a.settings.at(-1),a.settings[0]);
  await sample();
  assert.equal(a.settings.at(-1).scaleResolutionDownBy,2);
  a.p.watching=false;pairs.publish(a.p);a.changes[1].apply();
  a.p.watching=true;pairs.publish(a.p);a.changes[2].apply();
  await settle();
  assert.deepEqual(a.settings.at(-1),a.settings[0]);
});

test('direct quality never joins pressure or recovery across a telemetry gap',async t=>{
  const {pairs,track,viewer}=broadcasting(t);
  const a=viewer(peer,1440);
  let time=0,frames=0,delay=0;
  let recovering=false,gap='';
  a.sender.getStats=async()=>{
    if(gap==='throw')throw Error('offline');
    time+=gap==='long'?10000:2000;
    frames+=recovering?80:36;
    delay+=recovering ? .4 : 9;
    const raw={id:'video',type:'outbound-rtp',kind:'video',mid:'0',mediaSourceId:'src',transportId:'dtls',
      timestamp:time,ssrc:104,frameWidth:2560,frameHeight:1440,qualityLimitationReason:'none',
      framesEncoded:frames,framesSent:frames,bytesSent:time*150,packetsSent:time/10,totalPacketSendDelay:delay};
    const report=new Map([[raw.id,raw],['src',{id:'src',timestamp:time,height:1440,width:2560,frames:time*.06,framesPerSecond:60}],
      ['dtls',{type:'transport',selectedCandidatePairId:'route'}],
      ['route',{id:'route',type:'candidate-pair',currentRoundTripTime:.1,availableOutgoingBitrate:recovering?18000000:1600000}]]);
    if(gap==='route')report.delete('route');
    return report;
  };
  pairs.source(track,{fps:60,bitrate:25000000});
  a.changes[0].apply();await settle();
  const sample=async(missing='')=>{gap=missing;await pairs.measureSenders();await settle();};
  await sample();await sample();
  await sample('route');await sample();
  assert.equal(a.settings.length,1,'no downscale from one recent measurement');
  await sample('throw');await sample();await sample();
  assert.equal(a.settings.length,1,'getStats failures invalidate the previous measurement');
  await sample();
  assert.equal(a.settings.at(-1).scaleResolutionDownBy,2);
  recovering=true;
  await sample();await sample();await sample('long');await sample();
  assert.equal(a.settings.at(-1).scaleResolutionDownBy,2,'a sleep must interrupt recovery');
  await sample();await sample();
  assert.deepEqual(a.settings.at(-1),a.settings[0]);
});

test('only a draining direct sender earns one midpoint sample and old checks cannot follow a subscription',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {pairs,track,viewer}=broadcasting(t);
  const a=viewer(peer,1440),b=viewer('qa-guest-pair-02',720);
  const install=v=>{
    v.reads=0;
    v.sender.getStats=async()=>{
      const i=++v.reads,time=i*1000;
      const low=v===a&&i===2;
      const frames=60+(i>1?(v===a?5+(i-2)*40:(i-1)*60):0);
      const raw={id:'video',type:'outbound-rtp',kind:'video',mid:'0',mediaSourceId:'src',remoteId:'rtcp',
        timestamp:time,ssrc:104,frameWidth:1280,frameHeight:720,qualityLimitationReason:'none',
        framesEncoded:frames,framesSent:frames,bytesSent:i*90000,packetsSent:i*100,
        totalPacketSendDelay:v===a&&i>1?9:0};
      return new Map([[raw.id,raw],['src',{id:'src',timestamp:time,height:1440,width:2560,frames:i*60,framesPerSecond:60}],
        ['rtcp',{type:'remote-inbound-rtp',timestamp:time-3,fractionLost:0}],
        ['dtls',{type:'transport',selectedCandidatePairId:'route'}],
        ['route',{id:'route',type:'candidate-pair',currentRoundTripTime:low ? .13 : .003,availableOutgoingBitrate:1500000}]]);
    };
  };
  install(a);install(b);pairs.source(track,{fps:60,bitrate:25000000});
  for(const v of [a,b])v.changes[0].apply();
  const sample=async()=>{await pairs.measureSenders();await settle();};
  const tick=async n=>{t.mock.timers.tick(n);await settle();};
  await sample();await sample();
  await tick(1150);
  assert.equal(a.reads,2);
  await sample();
  await tick(960);
  assert.equal(a.reads,4);
  assert.equal(b.reads,3);
  assert.equal(a.settings.at(-1).scaleResolutionDownBy,1.6);
  await tick(3000);assert.equal(a.reads,4);
  await sample();assert(a.p.transmission.check);
  a.p.watching=false;pairs.publish(a.p);a.changes[1].apply();
  a.p.watching=true;pairs.publish(a.p);a.changes[2].apply();
  await tick(1200);assert.equal(a.reads,5);
});

test('a busy direct path catches a sudden rate drop at the midpoint without waiting for RTCP',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {pairs,track,viewer}=broadcasting(t);
  const a=viewer(peer,1440),b=viewer('qa-guest-pair-02',1440);
  for(const v of [a,b]){
    v.reads=0;
    v.sender.getStats=async()=>{
      const i=++v.reads,low=v===a&&i===3;
      const timestamp=[0,1000,3000,3950,5000,5600][i],sec=timestamp/1000;
      const frames=Math.round(sec*60)-(v===a&&i>=3?37:0);
      const raw={id:'video',type:'outbound-rtp',kind:'video',mid:'0',mediaSourceId:'src',
        timestamp,ssrc:104,frameWidth:2560,frameHeight:1440,qualityLimitationReason:'none',
        framesEncoded:frames,framesSent:frames,bytesSent:sec*700000,packetsSent:sec*500,
        totalPacketSendDelay:sec*2+(v===a&&i>=3?45:0)+(v===a&&i>=4?40:0)};
      return new Map([[raw.id,raw],['src',{id:'src',timestamp,frames:Math.round(sec*60),framesPerSecond:60}],
        ['dtls',{type:'transport',selectedCandidatePairId:'route'}],
        ['route',{id:'route',type:'candidate-pair',currentRoundTripTime:.065,
          availableOutgoingBitrate:v===b?16e6:low?1.6e6:8e6}]]);
    };
  }
  pairs.source(track,{fps:60,bitrate:25000000});
  for(const v of [a,b])v.changes[0].apply();
  const tick=async n=>{t.mock.timers.tick(n);await settle();};
  await pairs.measureSenders();await pairs.measureSenders();await tick(949);
  assert.deepEqual([a.reads,b.reads,a.settings.length],[2,2,1]);
  await tick(1);
  assert.deepEqual([a.reads,b.reads],[3,2]);
  assert.equal(a.settings.at(-1).scaleResolutionDownBy,2);
  assert.equal(b.settings.length,1);
  await tick(1050);
  assert.equal(a.reads,3,'no self-sustaining polling');
  await pairs.measureSenders();await tick(599);
  assert.equal(a.reads,4);
  await tick(1);
  assert.deepEqual([a.reads,b.reads],[5,3]);
});

test('stress earns a single extra sender check across cached and adjacent room callbacks',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {pairs,track,viewer}=broadcasting(t);
  const a=viewer(peer,1440),b=viewer('qa-guest-pair-02',1440);
  let time=1000;
  for(const v of [a,b]){
    v.reads=0;
    v.sender.getStats=async()=>{
      ++v.reads;
      const sec=time/1000;
      const video={id:'video',type:'outbound-rtp',kind:'video',mid:'0',mediaSourceId:'src',remoteId:'rtcp',
        timestamp:time,ssrc:104,frameWidth:2560,frameHeight:1440,qualityLimitationReason:'none',
        framesEncoded:sec*60,framesSent:sec*60,bytesSent:sec*600000,packetsSent:sec*500,totalPacketSendDelay:sec*2};
      const retired={...video,id:'retired',ssrc:105,timestamp:900,framesEncoded:40,framesSent:40,bytesSent:70000};
      return new Map([[video.id,video],[retired.id,retired],['src',{id:'src',timestamp:time,height:1440,width:2560,frames:sec*60,framesPerSecond:60}],
        ['rtcp',{type:'remote-inbound-rtp',timestamp:time-3,fractionLost:v===a ? .01 : 0}],
        ['dtls',{type:'transport',selectedCandidatePairId:'route'}],
        ['route',{id:'route',type:'candidate-pair',currentRoundTripTime:.065,availableOutgoingBitrate:15000000}]]);
    };
  }
  pairs.source(track,{fps:60,bitrate:25000000});
  for(const v of [a,b])v.changes[0].apply();
  const sample=async()=>{await pairs.measureSenders();await settle();};
  const tick=async n=>{time+=n;t.mock.timers.tick(n);await settle();};
  await sample();await tick(1000);await sample();
  const baseline=pairs.transmission();
  assert.equal(baseline.fps,60);
  await sample();
  assert.equal(pairs.transmission(),baseline,'cached, including the retired SSRC');
  time-=900;await sample();time+=900;
  assert.equal(pairs.transmission(),baseline,'out of order');
  await tick(100);await sample();
  assert.equal(pairs.transmission(),baseline);
  await tick(850);
  assert.deepEqual([a.reads,b.reads],[6,5]);
  assert.equal(a.p.transmission.sample.fps,60);
  await tick(2050);
  assert.equal(a.reads,6,'no second follow-up without the room');
  await sample();
  a.p.watching=false;pairs.publish(a.p);a.changes[1].apply();
  await tick(1000);assert.equal(a.reads,7,'unsubscribed');
});
