import test from 'node:test';
import assert from 'node:assert/strict';
import {videoSamples} from '../src/renderer/video-stats.mjs';
import {RoomMedia} from '../src/renderer/peer.mjs';
import {LinkQuality} from '../src/renderer/link-quality.mjs';
import recovery from '../src/core/reconnect.cjs';

test('a direct host uses the authorized ICE services only on the guest endpoint returning over the internet',async t=>{
  const iceServers=[{urls:'stun:127.0.0.1:3478'}],configs=[],refreshes=[];
  const media=new RoomMedia({
    session:{role:'host',selfId:'host',direct:true,usePeerIce:true,iceServers},sendSignal(){},onError:assert.fail,
    peerFactory:services=>{
      const config={iceServers:services};configs.push(config);
      return {getConfiguration:()=>config,setConfiguration:c=>refreshes.push(c.iceServers),
        signalingState:'stable',getTransceivers:()=>[],addTransceiver:()=>({}),close(){}};
    },
    refreshIce:async()=>iceServers
  });
  t.after(()=>media.close());
  media.senderStreams=()=>[];
  media.offer=async()=>{};
  const host={id:'host',slot:0},other={id:'observer',slot:1},guest={id:'guest',slot:2,usePeerIce:false};
  await media.updatePeers([host,other,guest]);
  await media.updatePeers([host,other]);
  await media.updatePeers([host,other,{...guest,id:'rejoined',usePeerIce:true}]);
  assert.deepEqual(configs.map(c=>c.iceServers),[[],[],iceServers]);
  await media.updateIce(media.endpoints.get('observer'));
  await media.updateIce(media.endpoints.get('rejoined'));
  assert.deepEqual(refreshes,[iceServers]);
});

test('an early bandwidth estimate does not permanently cap outgoing bitrate or cut the configured FPS',async()=>{
  const calls=[];
  const sender={track:{readyState:'live'},getParameters:()=>({encodings:[{}]}),setParameters:async params=>calls.push(params)};
  const report=new Map([['transport',{type:'transport',selectedCandidatePairId:'path'}],['path',{type:'candidate-pair',availableOutgoingBitrate:310000}]]);
  let forwarded;
  const relay={...sender,setParameters:async params=>{forwarded=params;}};
  const transceivers=[{sender:{track:null}},{sender},{sender:{track:null}},{sender:{track:null}},{sender:relay}];
  const pc={getConfiguration:()=>({iceServers:[]}),getStats:async()=>report,remoteDescription:{},signalingState:'stable',getTransceivers:()=>transceivers,close(){}};
  const media=new RoomMedia({session:{role:'host',selfId:'host',internet:true},sendSignal:()=>{}});
  const ep={id:'friend',pc,encodingQueue:Promise.resolve(),videoHistory:new Map()};
  media.endpoints.set(ep.id,ep);media.tracks.set('0:screen',sender.track);
  try{
    await media.setQuality({fps:60,bitrate:12000000,content:'motion'});
    await media.collectStats();await media.collectStats();
    assert.equal(calls.at(-1).encodings[0].maxFramerate,60);
    assert.equal(calls.at(-1).encodings[0].maxBitrate,12000000);
    assert.equal(calls.at(-1).degradationPreference,'maintain-resolution');
    assert.equal(forwarded.encodings[0].maxBitrate,32000000);
    assert.equal(forwarded.degradationPreference,'balanced');
  }finally{media.close();}
});

test('a forwarded adaptive ceiling follows input size for a viewer on Original',async()=>{
  const media=new RoomMedia({session:{role:'host',selfId:'host'},sendSignal(){}});
  const inbound={id:'incoming',type:'inbound-rtp',kind:'video',mid:'4',framesDecoded:60,bytesReceived:200000,
    timestamp:1000,frameHeight:1080};
  let encoded={encodings:[{}]};
  const sender={track:{kind:'video',getSettings:()=>({height:1080})},getParameters:()=>structuredClone(encoded),
    async setParameters(value){encoded=value;}};
  const transceivers=Array.from({length:4},()=>({sender:{track:null}})).concat({sender,mid:'4'});
  function endpoint(id,remoteSlot,senders,report){
    return {id,remoteSlot,viewHeight:0,encodingQueue:Promise.resolve(),videoHistory:new Map(),
      pc:{getStats:async()=>report,getTransceivers:()=>senders,getConfiguration:()=>({}),
        remoteDescription:{},signalingState:'stable',close(){}}};
  }
  const source=endpoint('source',1,[],new Map([[inbound.id,inbound]]));
  const viewer=endpoint('viewer',2,transceivers,new Map());
  viewer.quality=new LinkQuality();
  const weak={active:1,available:1.1e6,rttMs:45,video:[{sourceFps:30,fps:10,reason:'bandwidth',fractionLost:.08}]};
  viewer.quality.sample(weak);viewer.quality.sample(weak);
  media.endpoints.set(source.id,source);media.endpoints.set(viewer.id,viewer);
  try{
    await media.collectStats();await viewer.encodingQueue;
    assert.equal(encoded.encodings[0].scaleResolutionDownBy,2);
    inbound.frameHeight=360;inbound.framesDecoded+=60;inbound.timestamp+=2000;
    await media.collectStats();await viewer.encodingQueue;
    assert.equal(encoded.encodings[0].scaleResolutionDownBy,1);
    // Codec transition leaves the previous RTP record in the report. Wait
    // for the new row's actual progress before changing the forwarded scale.
    const newRow={...inbound,id:'replacement',ssrc:2,frameHeight:1440,framesDecoded:1,bytesReceived:2000,timestamp:5000};
    const oldReport=await source.pc.getStats();oldReport.set(newRow.id,newRow);
    inbound.timestamp=5000;
    await media.collectStats();await viewer.encodingQueue;
    assert.equal(media.inputHeights.get(1),360);
    newRow.framesDecoded+=114;newRow.bytesReceived+=800000;newRow.timestamp=7000;inbound.timestamp=7000;
    await media.collectStats();await viewer.encodingQueue;
    assert.equal(media.inputHeights.get(1),1440);
    assert(Math.abs(encoded.encodings[0].scaleResolutionDownBy-1440/540)<.01);
  }finally{media.close();}
});

test('unused audio and video slots release their bandwidth and can resume without renegotiating',async()=>{
  const room=new RoomMedia({session:{role:'host',selfId:'host'},sendSignal(){}});
  const source={id:'source',slot:1,sharing:false,micMuted:true};
  room.peers=[{id:'host',slot:0},source];
  function transceiver(){
    let params={encodings:[{active:true}]};
    return {currentDirection:'sendonly',sender:{track:null,getParameters:()=>structuredClone(params),
      async setParameters(next){params=next;}}};
  }
  const senders=Array.from({length:6},transceiver);
  const ep={quality:new LinkQuality(),pc:{remoteDescription:{},signalingState:'stable',getTransceivers:()=>senders}};
  const active=()=>senders.map(t=>t.sender.getParameters().encodings[0].active);
  try{
    await room.applyEncodingNow(ep);
    assert.deepEqual(active(),[false,false,false,false,false,false]);
    const track={readyState:'live',kind:'video',muted:false,getSettings:()=>({height:720})};
    senders[1].sender.track=track;senders[4].sender.track={...track,muted:true};
    senders[3].sender.track={readyState:'live',kind:'audio',muted:false};
    await room.applyEncodingNow(ep);
    assert.deepEqual(active(),[false,true,false,false,false,false]);
    source.sharing=true;source.micMuted=false;senders[4].sender.track.muted=false;
    await room.applyEncodingNow(ep);
    assert.deepEqual(active(),[false,true,false,true,true,false]);
    senders[1].sender.track=null;source.sharing=false;source.micMuted=true;
    await room.applyEncodingNow(ep);
    assert.deepEqual(active(),[false,false,false,false,false,false]);
  }finally{room.close();}
});

test('LINK fallback shares its video budget between active screens without changing direct quality or audio',async()=>{
  const room=new RoomMedia({session:{role:'host',selfId:'host'},sendSignal(){}});
  room.bitrate=32000000;room.fps=60;
  const source={id:'source',slot:1,sharing:true,micMuted:false};
  room.peers=[{id:'host',slot:0},source];
  const senders=Array.from({length:6},(_,index)=>{
    let params={encodings:[{}]};
    return {currentDirection:'sendonly',sender:{
      track:{readyState:'live',kind:index%3===1?'video':'audio',muted:false,getSettings:()=>({height:1440})},
      getParameters:()=>structuredClone(params),setParameters:async next=>{params=next;}
    }};
  });
  const ep={linkRelayActive:true,quality:new LinkQuality(),pc:{remoteDescription:{},signalingState:'stable',getTransceivers:()=>senders}};
  const encoding=index=>senders[index].sender.getParameters().encodings[0];
  try{
    await room.applyEncodingNow(ep);
    assert.equal(encoding(1).maxBitrate,14000000);assert.equal(encoding(4).maxBitrate,14000000);
    assert.equal(encoding(1).maxFramerate,60);assert.equal(encoding(1).scaleResolutionDownBy,1);
    assert.equal(encoding(0).maxBitrate,64000);assert.equal(encoding(0).priority,'high');
    assert.equal(encoding(2).maxBitrate,192000);assert.equal(encoding(2).priority,'medium');
    source.sharing=false;await room.applyEncodingNow(ep);
    assert.equal(encoding(1).maxBitrate,28000000);assert.equal(encoding(4).active,false);
    ep.linkRelayActive=false;source.sharing=true;await room.applyEncodingNow(ep);
    assert.equal(encoding(1).maxBitrate,32000000);assert.equal(encoding(4).maxBitrate,32000000);
    // At 1440p60 the selected direct encoding parameters survive persistent
    // screen/voice audio diagnostics even with a low estimate and no measured
    // video loss or bandwidth-limited cadence.
    const healthy={active:2,available:20e6,rttMs:4,audioTracks:{voice:2,system:2},
      video:[{mid:'1',sourceFps:60,fps:60,reason:'none',fractionLost:0},{mid:'4',sourceFps:60,fps:60,reason:'none',fractionLost:0}]};
    const rough={voicePressure:true,systemPressure:true};
    const direct=senders.map((_,i)=>encoding(i));
    for(let i=0;i<6;i++)ep.quality.sample({...healthy,available:1.1e6,...rough});
    await room.applyEncodingNow(ep);
    assert.deepEqual(senders.map((_,i)=>encoding(i)),direct);
    ep.linkRelayActive=true;
    const weak={...healthy,available:1.1e6,rttMs:45,video:[{mid:'1',sourceFps:60,fps:10,reason:'bandwidth',fractionLost:.08},{mid:'4',sourceFps:60,fps:10,reason:'bandwidth',fractionLost:.08}]};
    ep.quality.sample(weak);ep.quality.sample(weak);await room.applyEncodingNow(ep);
    assert.equal(encoding(1).maxBitrate,430000,'ordinary congestion adaptation still applies');
    assert.equal(encoding(1).maxFramerate,20);
    const adapted=senders.map((_,i)=>encoding(i));
    for(let i=0;i<6;i++)ep.quality.sample({...weak,...rough});
    await room.applyEncodingNow(ep);
    assert.deepEqual(senders.map((_,i)=>encoding(i)),adapted,'audio diagnostics cannot add a second, more severe cap');
    assert.equal(encoding(2).maxBitrate,192000);assert.equal(encoding(5).maxBitrate,192000);
    assert.equal(encoding(0).maxBitrate,64000);assert.equal(encoding(0).priority,'high');
    assert.equal(encoding(2).priority,'medium');
    for(let i=0;i<3;i++)ep.quality.sample({...healthy,...rough});
    await room.applyEncodingNow(ep);
    assert.equal(encoding(1).maxBitrate,14000000);assert.equal(encoding(4).maxBitrate,14000000);
    assert.equal(encoding(1).maxFramerate,60);assert.equal(encoding(1).scaleResolutionDownBy,1);
    assert.equal(encoding(2).maxBitrate,192000);assert.equal(encoding(5).maxBitrate,192000);
    ep.linkRelayActive=false;await room.applyEncodingNow(ep);
    assert.deepEqual(senders.map((_,i)=>encoding(i)),direct,'local route recovery restores original direct quality, even if audio is rough');
  }finally{room.close();}
});

test('screen audio pressure is recipient-scoped, expires, and preserves legacy aggregate feedback',()=>{
  const room=new RoomMedia({session:{role:'host',selfId:'host'},sendSignal(){}});
  const ep={id:'viewer',pc:{close(){},signalingState:'stable'}};
  room.endpoints.set(ep.id,ep);
  const channel={label:'room-chat',readyState:'open',close(){}};
  room.installChat(ep,channel);
  const tell=control=>channel.onmessage({data:JSON.stringify({control:{kind:'playout-pressure',...control}})});
  try{
    tell({rough:false,general:false,voice:true,system:true});
    assert.equal(ep.remotePressureUntil,0);
    assert(ep.remoteVoicePressureUntil>Date.now());assert(ep.remoteSystemPressureUntil>Date.now());
    // Earlier development versions used aggregate rough=true even
    // with an explicit general=false. Honor the explicit newer field.
    tell({rough:true,general:false,voice:false,system:true});
    assert.equal(ep.remotePressureUntil,0);assert.equal(ep.remoteVoicePressureUntil,0);
    assert(ep.remoteSystemPressureUntil>Date.now());assert(ep.remoteSystemPressureUntil<=Date.now()+6500);
    tell({rough:true});assert(ep.remotePressureUntil>Date.now());assert.equal(ep.remoteSystemPressureUntil,0);
    tell({rough:false,general:false,system:'true'});assert.equal(ep.remoteSystemPressureUntil,0);
    tell({rough:true,general:true,voice:true,system:true});channel.onclose();
    assert.equal(ep.remotePressureUntil,0);assert.equal(ep.remoteVoicePressureUntil,0);assert.equal(ep.remoteSystemPressureUntil,0);
  }finally{room.close();}
});

test('outgoing audio diagnostics never assert the legacy video pressure flag when only audio is rough',async()=>{
  const sent=[];
  const room=new RoomMedia({session:{role:'host',selfId:'host'},sendSignal(){}});
  room.peers=[{id:'host',slot:0},{id:'viewer',slot:1}];
  const audio=mid=>({id:'audio-'+mid,type:'inbound-rtp',kind:'audio',mid,ssrc:Number(mid),timestamp:1000,
    totalSamplesReceived:96000,concealedSamples:0,silentConcealedSamples:0,bytesReceived:20000,jitter:.018,
    jitterBufferEmittedCount:96000,jitterBufferDelay:1920,packetsDiscarded:0,packetsLost:0});
  const voice=audio('3'),system=audio('5'),report=new Map([[voice.id,voice],[system.id,system]]);
  const pc={connectionState:'connected',iceConnectionState:'connected',signalingState:'stable',remoteDescription:{},
    getStats:async()=>report,getTransceivers:()=>[],getConfiguration:()=>({}),close(){}};
  const ep={id:'viewer',remoteSlot:1,pc,videoHistory:new Map(),quality:new LinkQuality(),
    channel:{readyState:'open',bufferedAmount:0,send:packet=>sent.push(JSON.parse(packet).control)}};
  room.endpoints.set(ep.id,ep);
  const tick=async(rough=false)=>{
    for(const a of [voice,system]){
      a.timestamp+=2000;a.totalSamplesReceived+=96000;a.jitterBufferEmittedCount+=96000;
      a.jitterBufferDelay+=1920;a.bytesReceived+=20000;if(rough)a.concealedSamples+=3000;
    }
    await room.collectStats();
  };
  try{
    await room.collectStats();await tick(true);await tick(true);
    assert.deepEqual(sent.at(-1),{kind:'playout-pressure',rough:false,general:false,voice:true,system:true},
      'old peers read only rough; neither audio diagnostic should change their video quality');
    await tick(false);
    assert.deepEqual(sent.at(-1),{kind:'playout-pressure',rough:false,general:false,voice:false,system:false});
    const video={id:'screen',type:'inbound-rtp',kind:'video',mid:'4',ssrc:4,timestamp:voice.timestamp+2000,
      framesDecoded:60,bytesReceived:32000,packetsReceived:1000,packetsLost:0,frameHeight:1440};
    report.set(video.id,video);await tick(false);
    video.timestamp+=2000;video.framesDecoded+=10;video.bytesReceived+=32000;video.packetsReceived+=900;video.packetsLost+=100;
    await tick(false);
    assert.deepEqual(sent.at(-1),{kind:'playout-pressure',rough:true,general:true,voice:false,system:false},
      'actual received video loss and stalled cadence are still signaled to new and old peers');
  }finally{room.close();}
});

test('a pending local screen codec advice retries on stable stats without changing the quality state',async()=>{
  const room=new RoomMedia({session:{role:'host',selfId:'host'},sendSignal(){}});
  room.peers=[{id:'host',slot:0},{id:'viewer',slot:1}];
  const makeSender=()=>({track:{kind:'video',readyState:'live'},getParameters:()=>({encodings:[{}]})});
  const own=makeSender(),forwarded=makeSender();
  const transceivers=Array.from({length:6},(_,index)=>({mid:String(index),sender:index===1?own:index===4?forwarded:{track:null}}));
  const pc={connectionState:'connected',iceConnectionState:'connected',signalingState:'stable',remoteDescription:{},
    getStats:async()=>new Map(),getTransceivers:()=>transceivers,getConfiguration:()=>({}),close(){}};
  const ep={id:'viewer',remoteSlot:1,pc,videoHistory:new Map(),quality:new LinkQuality()};
  room.endpoints.set(ep.id,ep);room.tracks.set('0:screen',own.track);
  let updates=0,calls=[];
  room.screenCodec.close();room.screenCodec={needsAdvice(sender){calls.push(sender);return true;},needsFallback(){return false;},close(){}};
  room.applyEncoding=async()=>{updates++;};
  try{
    await room.collectStats();assert.equal(updates,1);assert.deepEqual(calls,[own]);
    assert.equal(ep.quality.limits('motion').bitrate,Infinity);
    room.videoSources.set('host','camera');calls=[];
    await room.collectStats();assert.equal(updates,1);assert.deepEqual(calls,[]);
    room.videoSources.set('host','screen');room.tracks.delete('0:screen');
    await room.collectStats();assert.equal(updates,1);assert.deepEqual(calls,[]);
    ep.quality.sample({active:2,activeMids:['1','4'],available:900000,rttMs:4,video:[{mid:'1',sourceFps:60,fps:3,reason:'bandwidth',fractionLost:.25}]});
    assert.equal(ep.quality.limits('motion').bitrate,430000);
    own.getParameters=()=>{throw Error('Renegotiating');};
    await room.collectStats();
    assert.equal(ep.quality.limits('motion').bitrate,430000,'temporary parameter read failure does not reset rate protection');
  }finally{room.close();}
});

test('interval stats detect a frozen receiver even if its last nominal frame rate remains 60',()=>{
  const stat={type:'inbound-rtp',mid:'1',kind:'video',id:'screen',framesPerSecond:60,framesDecoded:1800,bytesReceived:250000,timestamp:1000};
  const src=new Map([['screen',stat]]);
  const first=videoSamples(src,new Map());
  stat.timestamp=3000;
  const second=videoSamples(src,first.next);
  assert.equal(second.samples[0].fps,0);
  assert.equal(second.samples[0].mbps,0);
  stat.timestamp=5000;stat.framesDecoded+=60;stat.bytesReceived+=500000;
  const third=videoSamples(src,second.next);
  assert.equal(third.samples[0].fps,30);
  assert.equal(third.samples[0].mbps,2);
});

test('leaving a manual room during recovery cancels the pending retry',async()=>{
  let calls=0,notify;
  const events=[];
  const guest=await recovery.joinRecoveringGuest({onEvent:e=>events.push(e)},async options=>{
    ++calls;notify=options.onEvent;return {getInfo:()=>({}),close:async()=>{}};
  });
  notify({type:'closed',retryable:true,reason:'network'});
  assert.equal(events[0].type,'network-reconnecting');
  await guest.close();
  await new Promise(r=>setTimeout(r,1100));
  assert.equal(calls,1);
});
test('a graceful room close does not initiate an automatic new call',async()=>{
  const events=[];let notify;
  const guest=await recovery.joinRecoveringGuest({onEvent:e=>events.push(e)},async options=>{
    notify=options.onEvent;return {getInfo:()=>({}),close:async()=>{}};
  });
  notify({type:'closed',retryable:false,reason:'host left'});
  assert.deepEqual(events,[{type:'closed',reason:'host left'}]);
  await guest.close();
});
