import test from 'node:test';
import assert from 'node:assert/strict';
import {videoSamples,videoImplementation} from '../src/renderer/video-stats.mjs';
import {playbackCounters,playbackProbe} from '../src/renderer/stream-inspector.mjs';
import {previewFramePump} from '../src/renderer/room-portraits.mjs';
import {roomReport} from '../src/renderer/diagnostics.mjs';

const sender={id:'synthetic-sender',ssrc:106,kind:'video',type:'outbound-rtp',mid:'1',timestamp:1000,framesEncoded:80,
  framesSent:78,bytesSent:1800000,mediaSourceId:'synthetic-source',keyFramesEncoded:2,packetsSent:500,totalPacketSendDelay:1,
  qualityLimitationResolutionChanges:4,qualityLimitationDurations:{none:10,cpu:1,bandwidth:2,other:0},
  frameWidth:1920,frameHeight:1080,encoderImplementation:'Media Foundation synthetic private serial',powerEfficientEncoder:true};
const receiver={id:'synthetic-receiver',ssrc:107,kind:'video',type:'inbound-rtp',mid:'4',timestamp:1000,framesReceived:90,
  framesDecoded:85,bytesReceived:1300000,framesDropped:2,frameWidth:1280,frameHeight:720,
  decoderImplementation:'FFmpeg synthetic private serial',powerEfficientDecoder:false};
const source={id:'synthetic-source',timestamp:990,kind:'video',type:'media-source',frames:100,framesPerSecond:60,width:2560,height:1440};
const report=(...rows)=>new Map(rows.map(row=>[row.id,row]));

test('video diagnostics keep capture, encode, send, receive and decode interval counters distinct',()=>{
  const first=videoSamples(report(sender,receiver,source),new Map());
  assert.equal(first.samples[0].pipeline.seconds,null);
  assert.equal(first.samples[0].pipeline.powerEfficient,true);
  assert.equal(first.samples[1].pipeline.powerEfficient,false);
  const out={...sender,timestamp:3000,framesEncoded:170,framesSent:158,bytesSent:2800000,keyFramesEncoded:4,
    packetsSent:900,totalPacketSendDelay:1.5,qualityLimitationResolutionChanges:5,
    qualityLimitationDurations:{none:11,cpu:1.5,bandwidth:2.5,other:0,arbitrary:99}};
  const into={...receiver,timestamp:3000,framesReceived:180,framesDecoded:165,bytesReceived:2200000,framesDropped:4};
  const src={...source,timestamp:2990,frames:220,framesPerSecond:32};
  const second=videoSamples(report(out,into,src),first.next);
  const [send,receive]=second.samples;
  assert.equal(send.fps,45,'legacy encoded FPS still drives quality independently');
  assert.equal(send.sourceFps,32,'legacy instantaneous source sample unchanged');
  assert.equal(send.encoder,'Media Foundation');assert.equal(receive.decoder,'FFmpeg');
  assert.deepEqual(send.pipeline,{seconds:2,captureFps:60,encodedFps:45,sentFps:40,receivedFps:null,decodedFps:null,
    droppedFrames:null,keyFrames:2,resolutionChanges:1,sendQueueMs:1.25,limitationSeconds:{none:1,cpu:.5,bandwidth:.5,other:0},powerEfficient:true});
  assert.deepEqual(receive.pipeline,{seconds:2,captureFps:null,encodedFps:null,sentFps:null,receivedFps:45,decodedFps:40,
    droppedFrames:2,keyFrames:null,resolutionChanges:null,sendQueueMs:null,limitationSeconds:null,powerEfficient:false});
  assert.doesNotMatch(JSON.stringify(second.samples),/synthetic-(source|sender|receiver)|private serial|ssrc|arbitrary/);
});

test('diagnostic counters do not fabricate measurements from stale samples, changed sources, resets and unsupported metrics',()=>{
  const first=videoSamples(report(sender,source),new Map());
  // A repeated snapshot (even if a counter unexpectedly changed) and a late
  // older report must not displace the newest baseline or claim zero.
  const repeated=videoSamples(report({...sender,framesSent:80},source),first.next);
  assert.equal(repeated.samples[0].pipeline.sentFps,null);
  const prior=videoSamples(report({...sender,timestamp:500,framesSent:5},{...source,timestamp:400,frames:5}),repeated.next);
  assert.equal(prior.samples[0].pipeline.seconds,null);
  const now={...sender,timestamp:3000,framesEncoded:100,framesSent:98,bytesSent:2200000,
    packetsSent:500,qualityLimitationDurations:{none:1e6,cpu:-1,bandwidth:NaN},powerEfficientEncoder:'true'};
  const duplicateSource={...source,timestamp:900,frames:5};
  const later=videoSamples(report(now,duplicateSource),prior.next);
  assert.equal(later.samples[0].pipeline.sentFps,10);
  assert.equal(later.samples[0].pipeline.captureFps,null);
  assert.equal(later.samples[0].pipeline.sendQueueMs,null,'no newly sent packets');
  assert.equal(later.samples[0].pipeline.powerEfficient,null);
  assert.deepEqual(later.samples[0].pipeline.limitationSeconds,{none:null,cpu:null,bandwidth:null,other:null});
  // The stale media-source sample must not rewind its separate clock.
  const recovered=videoSamples(report({...now,timestamp:5000,framesEncoded:120,framesSent:118,bytesSent:2400000},{...source,timestamp:4990,frames:220}),later.next);
  assert.equal(recovered.samples[0].pipeline.captureFps,30);
  const swapped=videoSamples(report({...now,timestamp:7000,framesEncoded:140,framesSent:138,bytesSent:2800000,mediaSourceId:'synthetic-next'},{...source,id:'synthetic-next',timestamp:6990,frames:40}),recovered.next);
  assert.equal(swapped.samples[0].pipeline.captureFps,null);
  assert.equal(swapped.samples[0].pipeline.sentFps,10);
  const changed=videoSamples(report({...now,timestamp:9000,ssrc:108,framesEncoded:20,framesSent:18,bytesSent:70000}),swapped.next);
  assert.equal(changed.samples[0].pipeline.seconds,null);
  const sleep=videoSamples(report({...now,timestamp:25000,ssrc:108}),changed.next);
  assert.equal(sleep.samples[0].pipeline.seconds,null);
  const reset=videoSamples(report({...now,timestamp:27000,ssrc:108,framesEncoded:30,framesSent:28,bytesSent:20000}),sleep.next);
  assert.equal(reset.samples[0].pipeline.seconds,null);
});

test('frozen picture is a measured zero, unlike missing fields; malformed implementations are never exported',()=>{
  const first=videoSamples(report(receiver),new Map());
  const frozen=videoSamples(report({...receiver,timestamp:3000,decoderImplementation:'synthetic/private/file\nserial'}),first.next).samples[0];
  assert.equal(frozen.pipeline.receivedFps,0);assert.equal(frozen.pipeline.decodedFps,0);assert.equal(frozen.pipeline.droppedFrames,0);
  assert.equal(frozen.decoder,'other');
  assert.equal(videoImplementation('x'.repeat(5000)),'other');
  assert.equal(videoImplementation(null),null);
  const missing=videoSamples(report({...receiver,timestamp:3000,framesReceived:undefined,framesDropped:NaN,decoderImplementation:undefined,powerEfficientDecoder:undefined}),first.next).samples[0];
  assert.equal(missing.pipeline.receivedFps,null);assert.equal(missing.pipeline.droppedFrames,null);
  assert.equal(missing.pipeline.decodedFps,0);assert.equal(missing.decoder,null);assert.equal(missing.pipeline.powerEfficient,null);
});

test('technical report exposes only projected counters and the currently selected visible player estimate',()=>{
  const first=videoSamples(report(sender,receiver,source),new Map());
  const {samples}=videoSamples(report({...sender,timestamp:3000,framesEncoded:100,framesSent:98,bytesSent:1900000,
    packetsSent:600,totalPacketSendDelay:1.2,keyFramesEncoded:3,qualityLimitationResolutionChanges:5},
    {...receiver,timestamp:3000,framesReceived:96,framesDecoded:89,framesDropped:4},
    {...source,timestamp:2990,frames:200}),first.next);
  const state={environment:{},session:{selfId:'h',hostId:'h',role:'host'},selectedPeerId:'g',
    peers:[{id:'h',slot:0},{id:'g',slot:1,sharing:true}],stats:new Map([['g',{video:samples,inbound:[]}]]),
    playback:{slot:1,fps:13.5,dropped:3,seconds:2}};
  const text=roomReport(state);
  assert.match(text,/Отображение проигрывателем \(оценка\) · слот 1 · 13\.5 FPS · пропущено проигрывателем 3/);
  assert.match(text,/Кадровый конвейер за интервал 2\.0 с · захват 50\.0 FPS · кодирование кадров 10\.0 FPS · отправка кадров 10\.0 FPS/);
  assert.match(text,/Кадровый конвейер за интервал 2\.0 с · получено кадров 3\.0 FPS · декодировано кадров 2\.0 FPS/);
  assert.match(text,/Декодер WebRTC · FFmpeg/);
  assert.match(text,/Энергоэффективный декодер WebRTC · не отмечен/);
  assert.match(text,/Очередь пакетов до сокета · 2\.00 мс\/пакет/);
  assert.match(text,/Ключевых кадров за интервал 1 · изменений разрешения 1/);
  assert.doesNotMatch(text,/private serial|synthetic-(source|sender|receiver)/);
  state.playback={...state.playback,slot:0};assert.doesNotMatch(roomReport(state),/Отображение проигрывателем/);
  state.playback={slot:1,fps:0,dropped:0,seconds:2};assert.match(roomReport(state),/Отображение проигрывателем \(оценка\) · слот 1 · 0\.0 FPS/);
  state.playback.seconds='2';assert.doesNotMatch(roomReport(state),/Отображение проигрывателем/);
});

test('local player probe uses bounded fresh intervals, not a frame callback loop or stale/hidden measurements',()=>{
  let now=0,reads=0,quality={totalVideoFrames:50,droppedVideoFrames:1};
  const player={readyState:2,paused:false,getVideoPlaybackQuality(){reads++;return quality;}},track={readyState:'live'};
  const probe=playbackProbe(()=>now);
  const sample=(visible=true,t=track,s=1)=>probe.sample(player,t,s,visible);
  const snapshot=(visible=true,t=track,s=1)=>probe.snapshot(player,t,s,visible);
  assert.equal(sample(),null);assert.equal(reads,1);
  now=500;assert.equal(sample(),null);assert.equal(reads,1);
  quality={totalVideoFrames:110,droppedVideoFrames:3};now=2000;
  assert.deepEqual(sample(),{slot:1,fps:29,dropped:2,seconds:2});
  now=2500;assert.deepEqual(snapshot(),{slot:1,fps:29,dropped:2,seconds:2});assert.equal(reads,2);
  now=4000;assert.deepEqual(sample(),{slot:1,fps:0,dropped:0,seconds:2});
  now=13000;assert.equal(snapshot(),null);
  assert.equal(sample(false),null);assert.equal(sample(),null,'a hidden interval is never included');
  now=15000;quality={totalVideoFrames:200,droppedVideoFrames:5};
  assert.equal(sample(true,{readyState:'live'}),null,'track replacement starts a new baseline');
  assert.equal(snapshot(),null);
  const second={readyState:'live'};now=17000;assert.equal(sample(true,second,3),null);
  now=19000;quality={totalVideoFrames:1,droppedVideoFrames:0};assert.equal(sample(true,second,3),null,'counter reset');
  now=21000;quality={totalVideoFrames:5,droppedVideoFrames:5};assert.equal(sample(true,second,3),null,'inconsistent dropped interval');
  now=23000;quality={totalVideoFrames:15,droppedVideoFrames:7};assert.deepEqual(sample(true,second,3),{slot:3,fps:4,dropped:2,seconds:2});
  player.paused=true;assert.equal(sample(true,second,3),null);
  assert.equal(playbackCounters({getVideoPlaybackQuality(){throw Error('unsupported');}}),null);
  assert.equal(playbackCounters({getVideoPlaybackQuality(){return {totalVideoFrames:1,droppedVideoFrames:2};}}),null);
});

function frameFixture(){
  let ticket=0;
  const requests=new Map(),cancelled=[];
  const player={requestVideoFrameCallback(fn){requests.set(++ticket,fn);return ticket;},cancelVideoFrameCallback(id){cancelled.push(id);}};
  return {player,requests,cancelled,emit:(id,presentedFrames)=>requests.get(id)?.(0,{presentedFrames})};
}

test('preview pump draws only a new visible frame, one pending callback, and cancels generation on view/source/room changes',()=>{
  let clock=0,visible=true;const copies=[],fixture=frameFixture(),other=frameFixture();
  const pump=previewFramePump({clock:()=>clock,visible:()=>visible,draw:(id,p)=>copies.push([id,p])});
  pump.set('a',fixture.player,{presentedFrames:1});assert.equal(copies.length,1);
  clock=1499;pump.tick();assert.equal(fixture.requests.size,0);
  clock=1500;pump.tick();assert.equal(fixture.requests.size,1);
  clock=9000;for(let i=0;i<100;i++)pump.tick();
  assert.equal(fixture.requests.size,1,'waiting for the next frame, no recurring copies in a frozen view');assert.equal(copies.length,1);
  visible=false;pump.tick();assert.deepEqual(fixture.cancelled,[1]);fixture.emit(1,2);assert.equal(copies.length,1,'stale hidden completion');
  visible=true;pump.tick();assert.equal(fixture.requests.size,2);fixture.emit(2,2);assert.equal(copies.length,2);
  clock=10500;pump.tick();fixture.emit(3,2);assert.equal(copies.length,2,'a repeated compositor counter is not copied');
  clock=12000;pump.tick();assert.equal(fixture.requests.size,4);
  pump.invalidate();fixture.emit(4,3);assert.equal(copies.length,2,'source invalidated');
  pump.tick();assert.equal(fixture.requests.size,5);
  pump.set('b',other.player,{presentedFrames:1});assert.equal(copies.length,3);assert.equal(copies.at(-1)[0],'b');
  fixture.emit(5,4);assert.equal(copies.length,3,'old track cannot be copied after selection changes');
  clock=13500;pump.tick();assert.equal(other.requests.size,1);
  pump.clear();other.emit(1,2);assert.equal(copies.length,3);assert.deepEqual(other.cancelled,[1]);
  pump.tick();assert.equal(other.requests.size,1);
});

test('preview fallback keeps the bounded 1.5 second cadence and skips unchanged playout counters',()=>{
  let clock=0,visible=true,copies=0,quality={totalVideoFrames:10,droppedVideoFrames:0};
  const player={getVideoPlaybackQuality:()=>quality};
  const pump=previewFramePump({clock:()=>clock,visible:()=>visible,draw:()=>copies++});
  pump.set('a',player);assert.equal(copies,1);
  clock=500;pump.tick();assert.equal(copies,1);
  clock=1500;pump.tick();assert.equal(copies,1);
  clock=3000;quality={totalVideoFrames:13,droppedVideoFrames:3};pump.tick();assert.equal(copies,1);
  clock=4500;quality={totalVideoFrames:14,droppedVideoFrames:3};pump.tick();assert.equal(copies,2);
  clock=6000;visible=false;pump.tick();assert.equal(copies,2);
  visible=true;quality={totalVideoFrames:15,droppedVideoFrames:3};pump.tick();assert.equal(copies,3);
  // Legacy implementation with no counters or an unsupported frame callback:
  // a bounded refresh remains available, never an unbounded retry loop.
  pump.set('b',{requestVideoFrameCallback(){throw Error('unsupported');}});assert.equal(copies,4);
  for(let i=0;i<10;i++)pump.tick();assert.equal(copies,4);
  clock=7500;pump.tick();assert.equal(copies,5);
});

test('late or future RTCP cannot rewind or poison the last accepted report for this sender',()=>{
  let history=new Map();
  const read=(time,feedbackTime,ssrc=sender.ssrc)=>{
    const video={...sender,ssrc,timestamp:time,remoteId:'remote'};
    const remote={id:'remote',type:'remote-inbound-rtp',timestamp:feedbackTime,fractionLost:.18};
    const result=videoSamples(report(video,remote),history);
    history=result.next;
    return result.samples[0].fractionLost;
  };
  assert.equal(read(1000,995),.18);
  assert.equal(read(2000,1995),.18);
  assert.equal(read(3000,1195),null);
  assert.equal(read(4000,1995),null);
  assert.equal(read(5000,7100),null);
  assert.equal(read(6000,5995),.18);
  assert.equal(read(7000,5995,sender.ssrc+1),.18);
});
