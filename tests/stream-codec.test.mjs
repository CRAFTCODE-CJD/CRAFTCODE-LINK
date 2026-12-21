import test from 'node:test';
import assert from 'node:assert/strict';
import {ScreenCodecAdvisor,ScreenSenderCodec,encodingCodec,sameCodec} from '../src/renderer/stream-codec.mjs';
import {RoomMedia} from '../src/renderer/peer.mjs';
import {LinkQuality} from '../src/renderer/link-quality.mjs';

const vp8={mimeType:'video/VP8',clockRate:90000,payloadType:96};
const h264={mimeType:'video/H264',clockRate:90000,payloadType:102,sdpFmtpLine:'level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f'};
const vp9={mimeType:'video/VP9',clockRate:90000,payloadType:98,sdpFmtpLine:'profile-id=0'};
const av1={mimeType:'video/AV1',clockRate:90000,payloadType:104};
const fec={mimeType:'video/rtx',clockRate:90000,payloadType:97,sdpFmtpLine:'apt=96'};
const q={width:2560,height:1440,fps:60,bitrate:32000000};
const capability=(supported,smooth,powerEfficient)=>({supported,smooth,powerEfficient});

test('choose a supported, smooth and efficient non-default negotiated codec using its exact parameters',async()=>{
  const seen=[];
  const a=new ScreenCodecAdvisor({encodingInfo:async config=>{
    seen.push(config);return config.video.contentType.startsWith('video/H264;')?capability(true,true,true):capability(true,true,false);
  }});
  const result=await a.advise([vp8,fec,h264,vp9,av1],q);
  assert.deepEqual(result,encodingCodec(h264));assert.equal(result.payloadType,undefined);
  assert.equal(seen.length,4);assert(seen.every(item=>item.type==='webrtc'&&item.video.width===2560&&item.video.height===1440&&item.video.framerate===60&&item.video.bitrate===32000000));
  assert(seen.some(item=>item.video.contentType==='video/H264;'+h264.sdpFmtpLine));
  assert(sameCodec(result,h264));
  assert.deepEqual(await a.advise([vp8,fec,h264,vp9,av1],q),result);assert.equal(seen.length,4);
});
test('already-efficient default, absent hint, unsupported alternate, slow and software-only alternatives do not switch',async()=>{
  for(const encodingInfo of [
    async()=>capability(true,true,true),async()=>undefined,async()=>capability(false,true,true),
    async()=>capability(true,false,true),async()=>capability(true,true,false),async()=>{throw Error('unsupported API');}
  ])assert.equal(await new ScreenCodecAdvisor({encodingInfo}).advise([vp8,h264,vp9,av1],q),null);
});
test('low frame-rate profile, malformed options and no negotiated alternatives keep existing behavior',async()=>{
  let queries=0;const a=new ScreenCodecAdvisor({encodingInfo:()=>{queries++;return capability(true,true,true);}});
  for(const profile of [{...q,fps:30},{...q,width:1280,height:720},{...q,bitrate:Infinity},{...q,width:Infinity}])
    assert.equal(await a.advise([vp8,h264],profile),null);
  assert.equal(await a.advise([vp8,fec,{...h264,sdpFmtpLine:'a\r\nb=1'},{mimeType:'video/unknown',clockRate:90000}],q),null);
  assert.equal(queries,0);
});
test('high actual pixel throughput qualifies near-FHD window capture without changing low-rate behavior',async()=>{
  let queries=0;const a=new ScreenCodecAdvisor({encodingInfo:config=>{queries++;return capability(true,true,config.video.contentType.startsWith('video/H264'));}});
  assert.deepEqual(await a.advise([vp8,h264],{...q,width:1920,height:1040}),encodingCodec(h264));
  assert.equal(queries,2);
  assert.equal(await a.advise([vp8,h264],{...q,width:1280,height:720}),null);
  assert.equal(await a.advise([vp8,h264],{...q,width:1600,height:900}),null);
  assert.equal(await a.advise([vp8,h264],{...q,width:1920,height:1040,fps:30}),null);
  assert.equal(queries,2);a.close();
});
test('bounded asynchronous query, room close, cache and codec profile matching',async()=>{
  const a=new ScreenCodecAdvisor({encodingInfo:()=>new Promise(()=>{}),timeoutMs:15});
  assert.equal(await a.advise([vp8,h264],q),null);
  let resolve;
  const b=new ScreenCodecAdvisor({encodingInfo:()=>new Promise(r=>{resolve=r;}),timeoutMs:15});
  const pending=b.advise([vp8,h264],q);b.close();resolve(capability(true,true,true));
  assert.equal(await pending,null);assert.equal(await b.advise([vp8,h264],q),null);
  assert.equal(sameCodec(h264,{...h264,sdpFmtpLine:'packetization-mode=0'}),false);
  let count=0;
  const c=new ScreenCodecAdvisor({encodingInfo:()=>{count++;return capability(true,true,false);}});
  for(let n=0;n<12;n++)await c.advise([vp8,h264],{...q,bitrate:1e6+n});
  assert.equal(count,16);
});

test('slow unrelated format does not suppress affirmative exact alternate or delay efficient default',async()=>{
  const never=new Promise(()=>{});
  const a=new ScreenCodecAdvisor({timeoutMs:12,encodingInfo:config=>{
    if(config.video.contentType.startsWith('video/VP9'))return never;
    return capability(true,true,config.video.contentType.startsWith('video/H264'));
  }});
  // Even a preferred earlier format that never replies cannot discard the
  // completed H.264 observation when the shared deadline expires.
  assert.deepEqual(await a.advise([vp8,vp9,h264],q),encodingCodec(h264));
  assert.deepEqual(await a.advise([vp8,h264,vp9],q),encodingCodec(h264));
  const b=new ScreenCodecAdvisor({timeoutMs:500,encodingInfo:config=>
    config.video.contentType.startsWith('video/H264')?never:capability(true,true,true)});
  assert.deepEqual(await b.decision([vp8,h264],q),{codec:null,reason:'efficient-default'});
  a.close();b.close();
});

test('a late default answer permits only one bounded probe retry; no affirmative default leaves existing codec unchanged',async()=>{
  let now=0,queries=0;const slow=new Promise(()=>{});
  const a=new ScreenCodecAdvisor({timeoutMs:12,clock:()=>now,encodingInfo:config=>{
    queries++;
    if(config.video.contentType.startsWith('video/VP8'))return now<1500?slow:capability(true,true,false);
    return capability(true,true,true);
  }});
  assert.deepEqual(await a.decision([vp8,h264],q),{codec:null,reason:'probe-timeout',retryAt:1500});
  assert.equal(queries,2);now=1499;
  assert.equal(await a.advise([vp8,h264],q),null);assert.equal(queries,2);
  now=1500;assert.deepEqual(await a.advise([vp8,h264],q),encodingCodec(h264));
  now=3000;assert.deepEqual(await a.advise([vp8,h264],q),encodingCodec(h264));assert.equal(queries,4);
  const b=new ScreenCodecAdvisor({timeoutMs:12,clock:()=>now,encodingInfo:()=>slow});
  assert.equal((await b.decision([vp8,h264],q)).retryAt,4500);
  now=4500;assert.deepEqual(await b.decision([vp8,h264],q),{codec:null,reason:'probe-timeout'});
  now=6000;assert.deepEqual(await b.decision([vp8,h264],q),{codec:null,reason:'probe-timeout'});
  const c=new ScreenCodecAdvisor({encodingInfo:config=>config.video.contentType.startsWith('video/VP8')?undefined:capability(true,true,true)});
  assert.equal(await c.advise([vp8,h264],q),null); // never infer that absent evidence means inefficient default
  a.close();b.close();c.close();
});

function senderFixture({mode='supported'}={}){
  const track={kind:'video',readyState:'live'},calls=[];let params={encodings:[{active:true,maxFramerate:60,maxBitrate:32000000}],codecs:[vp8,h264,fec]};
  return {track,calls,getParameters:()=>structuredClone(params),async setParameters(next){
    calls.push(structuredClone(next));if(mode==='reject')throw Error('unsupported codec');
    params=structuredClone(next);if(mode==='ignore')delete params.encodings[0].codec;
  }};
}
test('explicit efficient current encoding is not displaced according to codec-list order',async()=>{
  const sender=senderFixture(),get=sender.getParameters;
  sender.getParameters=()=>{const p=get();p.encodings[0].codec=encodingCodec(h264);return p;};
  const a=new ScreenCodecAdvisor({encodingInfo:()=>capability(true,true,true)}),manager=new ScreenSenderCodec(a);
  await manager.update(sender,sender.track,q);assert.equal(sender.calls.length,0);
  assert(!manager.needsAdvice(sender,5000));manager.close();
});
test('explicit software current encoding can use an efficient earlier native option',async()=>{
  const sender=senderFixture(),get=sender.getParameters,set=sender.setParameters;
  await set({...get(),encodings:[{...get().encodings[0],codec:encodingCodec(h264)}]});sender.calls.length=0;
  const a=new ScreenCodecAdvisor({encodingInfo:config=>capability(true,true,config.video.contentType.startsWith('video/VP8'))}),manager=new ScreenSenderCodec(a);
  await manager.update(sender,sender.track,q);assert.equal(sender.calls.length,1);
  assert(sameCodec(get().encodings[0].codec,vp8));assert(!manager.needsAdvice(sender,5000));manager.close();
});

test('retry pending after transient timeout is scoped to the same live owned track and applies exactly once',async()=>{
  let now=0,queries=0;const sender=senderFixture(),a=new ScreenCodecAdvisor({clock:()=>now,timeoutMs:12,encodingInfo:config=>{
    queries++;
    if(now<1500)return new Promise(()=>{});
    return capability(true,true,config.video.contentType.startsWith('video/H264'));
  }}),manager=new ScreenSenderCodec(a,{clock:()=>now});
  await manager.update(sender,sender.track,q);assert.equal(sender.calls.length,0);
  now=1499;assert(!manager.needsAdvice(sender));await manager.update(sender,sender.track,q);assert.equal(queries,2);
  now=1500;assert(manager.needsAdvice(sender));
  sender.track.readyState='ended';assert(!manager.needsAdvice(sender));sender.track.readyState='live';
  const track=sender.track;sender.track={kind:'video',readyState:'live'};assert(!manager.needsAdvice(sender));sender.track=track;
  await manager.update(sender,sender.track,q);assert.equal(queries,4);assert.equal(sender.calls.length,1);
  now=6000;assert(!manager.needsAdvice(sender));await manager.update(sender,sender.track,q);assert.equal(sender.calls.length,1);manager.close();
});

test('a nonempty early codec list containing only one primary can become ready on a stable retry',async()=>{
  let now=0,ready=false;const sender=senderFixture(),get=sender.getParameters;
  sender.getParameters=()=>{const p=get();if(!ready)p.codecs=[vp8,fec];return p;};
  const manager=new ScreenSenderCodec(new ScreenCodecAdvisor({clock:()=>now,encodingInfo:config=>capability(true,true,config.video.contentType.startsWith('video/H264'))}),{clock:()=>now});
  await manager.update(sender,sender.track,q);assert.equal(sender.calls.length,0);assert(!manager.needsAdvice(sender));
  now=1500;assert(manager.needsAdvice(sender));ready=true;await manager.update(sender,sender.track,q);
  assert(sameCodec(get().encodings[0].codec,h264));assert.equal(sender.calls.length,1);assert(!manager.needsAdvice(sender));manager.close();
});
test('one negotiated sender codec choice, actual RTP validation and fallback preserve quality parameters',async()=>{
  const sender=senderFixture(),manager=new ScreenSenderCodec(new ScreenCodecAdvisor({encodingInfo:async config=>
    capability(true,true,config.video.contentType.startsWith('video/H264'))}));
  await manager.update(sender,sender.track,q);await manager.update(sender,sender.track,q);
  assert.equal(sender.calls.length,1);assert(sameCodec(sender.getParameters().encodings[0].codec,h264));
  const state=manager.states.get(sender);
  assert.equal(manager.needsFallback(sender,{codec:'H264',pipeline:{seconds:2,captureFps:60,encodedFps:59}},state.at+2000),false);
  const wrong={codec:'VP8',pipeline:{seconds:2,captureFps:60,encodedFps:0}};
  const time=state.at+8000;
  assert.equal(manager.needsFallback(sender,wrong,time),false);
  assert.equal(manager.needsFallback(sender,wrong,time+2000),true);
  await manager.fallback(sender);assert(sameCodec(sender.getParameters().encodings[0].codec,vp8));
  await manager.update(sender,sender.track,q);assert.equal(sender.calls.length,2);
  assert.deepEqual(sender.getParameters().encodings[0],{active:true,maxFramerate:60,maxBitrate:32000000,codec:encodingCodec(vp8)});
});
test('rejecting or ignoring optional codec field never retries, track replacement and cancellation remain scoped',async()=>{
  const advisor=()=>new ScreenCodecAdvisor({encodingInfo:async config=>capability(true,true,config.video.contentType.startsWith('video/H264'))});
  for(const mode of ['reject','ignore']){
    const sender=senderFixture({mode}),manager=new ScreenSenderCodec(advisor());
    await manager.update(sender,sender.track,q);await manager.update(sender,sender.track,q);
    assert.equal(sender.calls.length,1);assert.equal(manager.needsFallback(sender,null,performance.now()+20000),false);
  }
  const sender=senderFixture(),manager=new ScreenSenderCodec(advisor());
  await manager.update(sender,sender.track,q);sender.track={kind:'video'};
  await manager.update(sender,null,q);assert.equal(sender.getParameters().encodings[0].codec,undefined);
  let current=true;
  const cancelled=senderFixture(),slow=new ScreenSenderCodec(new ScreenCodecAdvisor({encodingInfo:async config=>{
    current=false;return capability(true,true,config.video.contentType.startsWith('video/H264'));
  }}));
  await slow.update(cancelled,cancelled.track,q,()=>current);assert.equal(cancelled.calls.length,0);
});

test('a late native capability list is retried and an unconfirmed write is restored with bounded attempts',async()=>{
  const sender=senderFixture(),get=sender.getParameters,set=sender.setParameters;
  let ready=false,throwRead=false,restoreFails=1;
  sender.getParameters=()=>{
    if(throwRead){throwRead=false;throw Error('native state changed');}
    const p=get();if(!ready)p.codecs=[];return p;
  };
  sender.setParameters=async next=>{
    if(sameCodec(next.encodings[0].codec,h264)){await set(next);throwRead=true;return;}
    if(restoreFails-->0)throw Error('temporarily unstable');
    await set(next);
  };
  const manager=new ScreenSenderCodec(new ScreenCodecAdvisor({encodingInfo:async config=>
    capability(true,true,config.video.contentType.startsWith('video/H264'))}));
  await manager.update(sender,sender.track,q);assert.equal(sender.calls.length,0);
  ready=true;await manager.update(sender,sender.track,q);assert(sameCodec(get().encodings[0].codec,h264));
  assert(manager.needsFallback(sender,null));await manager.fallback(sender);assert(manager.needsFallback(sender,null));
  await manager.fallback(sender);assert(!manager.needsFallback(sender,null));assert(sameCodec(get().encodings[0].codec,vp8));
});

test('when clearing the optional codec is ignored, restore the verified original rather than keeping the alternate',async()=>{
  const sender=senderFixture(),set=sender.setParameters;
  sender.setParameters=async next=>{
    if(!next.encodings[0].codec)return; // runtime ignores optional member removal
    await set(next);
  };
  const manager=new ScreenSenderCodec(new ScreenCodecAdvisor({encodingInfo:async config=>
    capability(true,true,config.video.contentType.startsWith('video/H264'))}));
  await manager.update(sender,sender.track,q);assert(sameCodec(sender.getParameters().encodings[0].codec,h264));
  sender.track={};await manager.update(sender,null,q);
  assert(sameCodec(sender.getParameters().encodings[0].codec,vp8));
});

test('RoomMedia integrates the advisor only into the local screen sender; CPU opt-out, forwarded video and camera are untouched',async t=>{
  const room=new RoomMedia({session:{role:'host',selfId:'host'},sendSignal(){}});
  t.after(()=>room.close());
  room.screenCodec.close();room.screenCodec=new ScreenSenderCodec(new ScreenCodecAdvisor({encodingInfo:async config=>
    capability(true,true,config.video.contentType.startsWith('video/H264'))}));
  room.peers=[{id:'host',slot:0},{id:'guest',slot:1,sharing:true}];room.bitrate=q.bitrate;room.fps=q.fps;room.content='motion';
  const transceivers=Array.from({length:6},(_,i)=>{
    const sender=senderFixture();
    sender.track={kind:i%3===1?'video':'audio',readyState:'live',muted:false,getSettings:()=>({width:q.width,height:q.height})};
    sender.setStreams=()=>{};return {sender,mid:String(i),currentDirection:'sendonly'};
  });
  const ep={id:'viewer',remoteSlot:2,quality:new LinkQuality(),encodingQueue:Promise.resolve(),pc:{
    getTransceivers:()=>transceivers,remoteDescription:{},signalingState:'stable',connectionState:'connected',close(){}}};
  room.endpoints.set(ep.id,ep);room.tracks.set('0:screen',transceivers[1].sender.track);
  await room.applyEncodingNow(ep);
  const enc=n=>transceivers[n].sender.getParameters().encodings[0];
  assert(sameCodec(enc(1).codec,h264));assert.equal(enc(1).maxFramerate,60);assert.equal(enc(1).maxBitrate,32000000);
  assert.equal(enc(4).codec,undefined);assert.equal(enc(0).codec,undefined);assert.equal(enc(2).maxBitrate,192000);
  room.tracks.delete('0:screen');transceivers[1].sender.track={kind:'video',readyState:'live',getSettings:()=>({width:1280,height:720})};
  await room.applyEncodingNow(ep);assert.equal(enc(1).codec,undefined);
  const cpu=new RoomMedia({session:{role:'host',selfId:'host'},sendSignal(){},codecOptimization:false});
  assert.equal(cpu.screenCodec,null);cpu.close();
});

test('native game growing from a launcher to QHD gets one bounded encoder decision',async()=>{
  const sender=senderFixture();
  const manager=new ScreenSenderCodec(new ScreenCodecAdvisor({
    encodingInfo:config=>capability(true,true,config.video.contentType.startsWith('video/H264')),
  }));
  const small={...q,width:1280,height:720};
  await manager.update(sender,sender.track,small);
  const advice=size=>manager.needsAdvice(sender,5000,size,60,32000000);
  assert.equal(advice(small),false);
  assert.equal(advice(q),true);
  await manager.update(sender,sender.track,q);
  assert.equal(advice(q),false);
  assert.equal(sender.calls.length,1);
  assert.equal(sender.calls[0].encodings[0].codec.mimeType,'video/H264');
  manager.close();
  assert.equal(advice(q),false);
});
