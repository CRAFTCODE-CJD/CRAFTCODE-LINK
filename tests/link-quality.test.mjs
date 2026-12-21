import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import fs from 'node:fs';
import {LinkQuality,audioContinuity,mediaAudioReserve,voicePlayoutPressure,systemPlayoutPressure} from '../src/renderer/link-quality.mjs';
import {streamRelays} from '../src/renderer/relay-settings.mjs';
import {RoomMedia} from '../src/renderer/peer.mjs';

test('a replacement audio source starts a fresh buffer and concealment measurement',()=>{
  const s={id:'a',mid:'2',ssrc:1,type:'inbound-rtp',kind:'audio',totalSamplesReceived:1200,concealedSamples:100,
    silentConcealedSamples:0,jitterBufferEmittedCount:1000,jitterBufferDelay:400,jitter:.035};
  let h=audioContinuity([s],new Map(),new Map()).next;
  Object.assign(s,{ssrc:2,totalSamplesReceived:10000,concealedSamples:3000,jitterBufferEmittedCount:3000,jitterBufferDelay:5});
  let r=audioContinuity([s],h,new Map());
  assert.equal(r.samples[0].bufferMs,null);assert.equal(r.samples[0].concealedPct,null);
  h=r.next;delete s.jitterBufferDelay;s.jitterBufferEmittedCount+=100;s.totalSamplesReceived+=100;
  r=audioContinuity([s],h,new Map());assert.equal(r.samples[0].bufferMs,null);
});

test('stream audio interval distinguishes native minimum, actual target, concealment, packet discards and playout speed',()=>{
  const s={id:'a',mid:'2',ssrc:17,type:'inbound-rtp',kind:'audio',timestamp:1000,jitter:.015,
    totalSamplesReceived:96000,concealedSamples:0,silentConcealedSamples:0,jitterBufferEmittedCount:96000,
    jitterBufferDelay:0,jitterBufferMinimumDelay:0,jitterBufferTargetDelay:0,removedSamplesForAcceleration:0,
    insertedSamplesForDeceleration:0,packetsDiscarded:2,packetsLost:1,concealmentEvents:7};
  const receiver={jitterBufferTarget:null},rx=new Map([['2',receiver]]);
  let history=audioContinuity([s],new Map(),rx).next;
  const fresh=(time=3000)=>({...s,timestamp:time,totalSamplesReceived:192000,concealedSamples:8544,silentConcealedSamples:0,
    jitterBufferEmittedCount:192000,jitterBufferDelay:46857.6,jitterBufferMinimumDelay:4800,jitterBufferTargetDelay:44160,
    removedSamplesForAcceleration:3840,insertedSamplesForDeceleration:1920,packetsDiscarded:8,packetsLost:4,concealmentEvents:19});
  const report=fresh();let batch=audioContinuity([report],history,rx),sample=batch.samples[0];history=batch.next;
  assert.equal(sample.intervalSeconds,2);assert.equal(sample.concealedPct,8.9);assert.equal(sample.jitterMs,15);
  assert(Math.abs(sample.bufferMs-488.1)<.001);assert.equal(sample.minimumMs,50);assert.equal(sample.targetMs,460);
  assert.equal(sample.acceleratedPct,4);assert.equal(sample.deceleratedPct,2);
  assert.equal(sample.discardedPackets,6);assert.equal(sample.lostPackets,3);assert.equal(sample.concealmentEvents,12);
  assert.equal(systemPlayoutPressure([sample]),true);
  assert.equal(receiver.jitterBufferTarget,null,'automatic stream audio must not fight the synchronized video target');
  for(const stale of [fresh(),fresh(2000)]){
    batch=audioContinuity([stale],history,rx);history=batch.next;
    const sample=batch.samples[0];
    for(const key of ['bufferMs','targetMs','minimumMs','acceleratedPct','deceleratedPct','discardedPackets','lostPackets','concealmentEvents','intervalSeconds','concealedPct','jitterMs'])assert.equal(sample[key],null,key);
    assert.equal(systemPlayoutPressure([sample]),false);
  }
  // A stale snapshot must not turn a genuine next 2-second sample into a
  // 3-second interval, or replay the removed/inserted sample counters.
  const next={...report,timestamp:5000,totalSamplesReceived:288000,jitterBufferEmittedCount:288000,
    jitterBufferDelay:48000,jitterBufferMinimumDelay:9600,jitterBufferTargetDelay:46000,
    removedSamplesForAcceleration:0,insertedSamplesForDeceleration:undefined,packetsDiscarded:undefined,packetsLost:2,concealmentEvents:1};
  sample=audioContinuity([next],history,rx).samples[0];
  assert.equal(sample.intervalSeconds,2);assert.equal(sample.acceleratedPct,null);assert.equal(sample.deceleratedPct,null);
  assert.equal(sample.discardedPackets,null);assert.equal(sample.lostPackets,null);assert.equal(sample.concealmentEvents,null);
  sample=audioContinuity([{...next,ssrc:18}],history,rx).samples[0];assert.equal(sample.bufferMs,null);assert.equal(sample.acceleratedPct,null);
  sample=audioContinuity([{...next,timestamp:20000}],history,rx).samples[0];assert.equal(sample.minimumMs,null);assert.equal(sample.intervalSeconds,null);
});

test('stale SSRC reports cannot change the active voice or system playout target; manual screen buffer is untouched',()=>{
  const base={mid:'2',type:'inbound-rtp',kind:'audio',jitter:.022,totalSamplesReceived:96000,concealedSamples:0,silentConcealedSamples:0,
    jitterBufferDelay:0,jitterBufferEmittedCount:96000};
  const s={...base,id:'a',ssrc:7,timestamp:1000,lastPacketReceivedTimestamp:1000};
  const receiver={jitterBufferTarget:500},rx=new Map([['2',receiver]]);
  let history=audioContinuity([s],new Map(),rx).next;
  for(let i=1;i<=7;i++){
    const sample={...s,timestamp:1000+i*2000,lastPacketReceivedTimestamp:1000+i*2000,totalSamplesReceived:96000*(i+1),
      jitterBufferEmittedCount:96000*(i+1),jitterBufferDelay:1920*i,concealedSamples:i*1900};
    const current=audioContinuity([sample,{...s,id:'obsolete',ssrc:6,timestamp:sample.timestamp,lastPacketReceivedTimestamp:1}],history,rx);
    history=current.next;assert.equal(current.samples.length,1);
    assert.equal(receiver.jitterBufferTarget,500,'system track keeps manual user choice');
  }
});

test('sustained congestion is scoped to one recipient and upgrade probes restore the original ceiling',()=>{
  const q=new LinkQuality(),other=new LinkQuality();
  const weak={available:920000,active:1,rttMs:85,video:[{sourceFps:30,fps:12,reason:'bandwidth',fractionLost:0.06}]};
  assert.equal(q.sample(weak),false);
  assert.equal(q.sample(weak),true);
  assert(q.limits('motion').height>0);
  assert(q.limits('detail').height>q.limits('motion').height);
  assert(q.limits('detail').fps<q.limits('motion').fps);
  assert.equal(other.limits('motion').height,0);
  for(let i=0;i<30;i++)q.sample({...weak,video:[{sourceFps:30,fps:30,reason:'none',fractionLost:0}]});
  assert.equal(q.limits('motion').bitrate,Infinity);
});

test('confirmed severe video loss reacts immediately; bounded recovery probes release a stuck low rate and back off if the route is still weak',()=>{
  const q=new LinkQuality(),path={pairId:'path',active:1,rttMs:5,available:900000,audioTracks:{voice:1,system:1}};
  const clean={sourceFps:60,fpsLimit:20,fps:20,reason:'none',fractionLost:0};
  for(let n=0;n<8;n++)q.sample({...path,video:[clean]});
  assert.equal(q.limits('motion').height,0,'low estimate alone cannot cut quality');
  const severe={...clean,fps:6,reason:'bandwidth',fractionLost:.19};
  assert(q.sample({...path,video:[severe]}));assert.equal(q.level,0);
  for(let i=0;i<3;i++)q.sample({...path,video:[clean]});assert.equal(q.level,0);
  q.sample({...path,video:[clean]});assert.equal(q.level,1);
  assert(q.sample({...path,video:[severe]}));assert.equal(q.level,0);assert.equal(q.probePenalty,1);
  for(let i=0;i<6;i++)q.sample({...path,video:[clean]});assert.equal(q.level,0);
  q.sample({...path,video:[clean]});assert.equal(q.level,1);
  for(let i=0;i<3;i++)q.sample({...path,available:20e6,video:[{...clean,fps:60,fpsLimit:60}]});
  assert.deepEqual(q.limits('motion'),{height:0,fps:60,bitrate:Infinity});
});

test('a stable extra 100ms after a path change is not perpetual congestion when the current rate hides headroom',()=>{
  const q=new LinkQuality(),path={pairId:'same selected pair',active:1,rttMs:4,available:900000,audioTracks:{voice:1,system:1}};
  const clean={sourceFps:60,fpsLimit:20,fps:20,reason:'none',fractionLost:0,pipeline:{seconds:2,sendQueueMs:0,captureFps:60,encodedFps:20}};
  q.sample({...path,video:[clean]});
  for(let n=0;n<6;n++)q.sample({...path,rttMs:114,video:[clean]});
  assert.equal(q.level,4,'stable propagation delay alone must not reduce video');
  assert.equal(q.baseRtt,114);
  q.sample({...path,rttMs:114,video:[{...clean,reason:'bandwidth',fps:6,fractionLost:.20}]});
  assert.equal(q.level,0);
  for(let n=0;n<6;n++)q.sample({...path,rttMs:234,video:[clean]});
  assert(q.level>0,'low BWE cannot permanently block recovery on a clean stable route');
  const held=q.level;
  for(let n=0;n<2;n++)q.sample({...path,rttMs:360,video:[{...clean,pipeline:{...clean.pipeline,sendQueueMs:35}}]});
  assert(q.level<held,'measured sender queue plus RTT growth remains actionable');
});

test('fresh delivered cadence relaxes only the extra image constraint, with rate still bounded and real congestion restoring the guard',()=>{
  const q=new LinkQuality(),path={pairId:'path',active:1,rttMs:4,available:25e6,audioTracks:{voice:1,system:1}};
  const high={mid:'1',sourceFps:60,fps:56,fpsLimit:60,reason:'none',fractionLost:0,pipeline:{seconds:2,captureFps:60,encodedFps:56,sendQueueMs:20}};
  q.sample({...path,video:[high]});
  const loss={...high,reason:'bandwidth',fps:8,fractionLost:.20,pipeline:{...high.pipeline,encodedFps:8,sendQueueMs:80}};
  q.sample({...path,available:900000,rttMs:130,video:[loss]});assert.equal(q.level,0);
  assert.deepEqual(q.limits('motion'),{height:360,fps:20,bitrate:430000});
  const clean={...high,fps:19,fpsLimit:20,sourceFps:20,pipeline:{seconds:2,captureFps:20,encodedFps:19,sendQueueMs:32}};
  // Normal pacing needn't be zero; a healthy baseline of ~20 ms was measured.
  for(let i=0;i<2;i++)q.sample({...path,available:900000,rttMs:8,video:[clean]});
  assert.equal(q.limits('motion').height,360);
  q.sample({...path,available:900000,rttMs:8,video:[clean]});
  assert(q.shapeRelaxed);assert.equal(q.limits('motion').height,0);assert.equal(q.limits('motion').fps,60);
  assert(q.limits('motion').bitrate<1e6,'native image adaptation, not an unrestricted rate probe');
  q.sample({...path,available:900000,rttMs:130,video:[loss]});
  assert(!q.shapeRelaxed);assert.deepEqual(q.limits('motion'),{height:360,fps:20,bitrate:430000});
  // Even at the minimum rate, a prolonged poor cadence reestablishes the
  // protective dimensions without implying that audio flags caused it.
  q.probePenalty=3;for(let i=0;i<3;i++)q.sample({...path,available:900000,rttMs:130,video:[clean]});
  assert(q.shapeRelaxed&&q.level===0);
  const moderate={...loss,fractionLost:.03,pipeline:{...loss.pipeline,sendQueueMs:60}};
  q.sample({...path,available:900000,rttMs:130,video:[moderate]});assert(q.shapeRelaxed);
  q.sample({...path,available:900000,rttMs:130,video:[moderate]});assert(!q.shapeRelaxed);
});

test('actual RTT retreat clears old failed-probe debt only with clean fresh receiver and sender evidence',()=>{
  const q=new LinkQuality(),path={pairId:'same',active:1,available:900000,rttMs:4};
  const video={sourceFps:20,fps:20,fpsLimit:20,reason:'none',fractionLost:0,
    pipeline:{seconds:2,captureFps:20,encodedFps:20,sendQueueMs:1}};
  q.sample({...path,available:20e6,video:[video]});
  q.sample({...path,rttMs:130,video:[{...video,reason:'bandwidth',fps:4,fractionLost:.2}]});
  assert(q.elevatedFloor>=130);q.probePenalty=3;
  // Stale telemetry or return of a low latency without delivery is not proof.
  for(let i=0;i<3;i++)q.sample({...path,video:[{...video,pipeline:{seconds:null},fractionLost:null}]});
  assert.equal(q.probePenalty,3);assert(!q.shapeRelaxed);
  for(let i=0;i<2;i++)q.sample({...path,rttMs:4,video:[video]});
  assert.equal(q.probePenalty,0);
  q.sample({...path,rttMs:4,video:[video]});assert(q.level>0);assert(q.shapeRelaxed);
  // A new selected pair cannot reuse the previous path's evidence/shape.
  q.sample({...path,pairId:'new',video:[{...video,pipeline:{seconds:null},fractionLost:null}]});
  assert(!q.shapeRelaxed);assert(!q.freshRecovery);
});

test('active sender set changes revoke shape proof and missing RTP rows retain protective rate',()=>{
  const q=new LinkQuality(),path={pairId:'p',active:1,activeMids:['1'],available:900000,rttMs:4};
  const clean={mid:'1',sourceFps:20,fps:20,fpsLimit:20,reason:'none',fractionLost:0,
    pipeline:{seconds:2,captureFps:20,encodedFps:20,sendQueueMs:1}};
  q.sample({...path,video:[{...clean,reason:'bandwidth',fps:4,fractionLost:.25}]});
  assert.equal(q.level,0);q.probePenalty=3;
  for(let i=0;i<3;i++)q.sample({...path,video:[clean]});
  assert(q.shapeRelaxed);
  q.sample({...path,video:[]});assert.equal(q.level,0);assert.equal(q.freshRecovery,0);
  q.sample({...path,active:2,activeMids:['1','4'],video:[clean]});
  assert(!q.shapeRelaxed);assert.equal(q.level,0);assert.equal(q.limits('motion').fps,20);
  // No active track really does release the ceiling.
  q.sample({...path,active:0,activeMids:[],video:[]});assert.equal(q.limits('motion').bitrate,Infinity);
});

test('screen audio feedback never adds a video ceiling or prevents recovery on the same transport evidence',()=>{
  const normal=new LinkQuality(),rough=new LinkQuality();
  const open={height:0,fps:60,bitrate:Infinity};
  const healthy={pairId:'path-1',available:16000000,active:1,rttMs:4,
    audioTracks:{voice:1,system:1},video:[{sourceFps:60,fps:60,reason:'none',fractionLost:0}]};
  const step=(sample,count)=>{
    for(let i=0;i<count;i++){
      assert.equal(rough.sample({...sample,systemPressure:true}),normal.sample(sample));
      assert.deepEqual(rough.limits('motion'),normal.limits('motion'));
      assert.deepEqual(rough.limits('detail'),normal.limits('detail'));
    }
  };
  step(healthy,6);assert.deepEqual(rough.limits('motion'),open);
  // Neither a static scene nor a low bandwidth estimate constitutes local
  // evidence that audio trouble is caused by the outgoing video encoder.
  const staticPicture={...healthy,video:[{sourceFps:1,fps:1,reason:'none',fractionLost:0}]};
  step({...staticPicture,available:720000},6);assert.deepEqual(rough.limits('detail'),open);
  step({...healthy,available:undefined},6);assert.deepEqual(rough.limits('motion'),open);
  step({...healthy,available:720000},6);assert.deepEqual(rough.limits('motion'),open);
  const weak={...healthy,available:720000,video:[{sourceFps:60,fps:12,reason:'bandwidth',fractionLost:.06}]};
  step(weak,2);assert.deepEqual(rough.limits('motion'),{height:360,fps:20,bitrate:430000});
  step(weak,6);assert.deepEqual(rough.limits('detail'),{height:540,fps:10,bitrate:430000});
  step(healthy,3);assert.deepEqual(rough.limits('motion'),open);
  // A persistent receiver audio diagnostic must not block relearning a VPN's
  // new RTT floor or the recovery of the original 60 FPS sender ceiling.
  step(weak,2);step({...healthy,rttMs:220},12);
  assert.equal(rough.baseRtt,220);assert.equal(normal.baseRtt,220);
  assert.deepEqual(rough.limits('motion'),open);
  step({...weak,rttMs:220},2);assert.deepEqual(rough.limits('motion'),{height:360,fps:20,bitrate:430000});
  step({...healthy,pairId:'path-2',rttMs:90},3);
  assert.deepEqual(rough.limits('motion'),open);
});

test('screen audio discontinuity remains distinguishable from ordinary voice and video diagnostics',()=>{
  assert.equal(systemPlayoutPressure([{mid:'0',concealedPct:9,jitterMs:15}]),false);
  assert.equal(systemPlayoutPressure([{mid:'2',concealedPct:8.9,jitterMs:15}]),true);
  assert.equal(systemPlayoutPressure([{mid:'2',concealedPct:3,discardedPackets:2}]),true);
  assert.equal(systemPlayoutPressure([{mid:'2',concealedPct:3,lostPackets:1}]),true);
  assert.equal(systemPlayoutPressure([{mid:'2',concealedPct:8.9,jitterMs:1},{mid:'2',acceleratedPct:99,jitterMs:80}]),false);
});
test('active voices and system audio reserve bandwidth for this recipient without changing the legacy baseline',()=>{
  assert.equal(mediaAudioReserve(),84000);
  assert.equal(mediaAudioReserve({voice:0,system:0}),84000);
  assert.equal(mediaAudioReserve({voice:4,system:1}),560000);
  assert.equal(mediaAudioReserve({voice:100,system:100}),8*(84000+224000));
  assert.equal(mediaAudioReserve({voice:-1,system:Infinity}),84000);
  const solo=new LinkQuality(),room=new LinkQuality();
  const sample={available:2400000,active:1,rttMs:60,video:[{sourceFps:30,fps:13,reason:'bandwidth',fractionLost:.06}]};
  for(let i=0;i<2;i++){solo.sample(sample);room.sample({...sample,audioTracks:{voice:4,system:1}});}
  assert(room.limits('motion').bitrate<solo.limits('motion').bitrate,'reserve bandwidth for all active audio streams');
  assert.equal(solo.limits('motion').bitrate,1550000);assert.equal(room.limits('motion').bitrate,740000);
});

test('measured non-silent voice disruption remains diagnostic and does not independently reduce the video ceiling',()=>{
  const q=new LinkQuality(),other=new LinkQuality();
  const clean={available:16e6,active:1,rttMs:25,audioTracks:{voice:1,system:1},video:[{sourceFps:60,fps:60,reason:'none',fractionLost:0}]};
  for(let i=0;i<6;i++)q.sample({...clean,voicePressure:true});
  assert.deepEqual(q.limits('motion'),other.limits('motion'));
  assert.deepEqual(q.limits('motion'),{height:0,fps:60,bitrate:Infinity});
  const weak={...clean,available:930000,receiverPressure:true,video:[{sourceFps:60,fps:8,reason:'bandwidth',fractionLost:.07}]};
  q.sample(weak);q.sample(weak);other.sample(weak);other.sample(weak);
  assert(0<q.limits('motion').height,'actual video loss and receiver pressure still warrant adaptation');
  for(let i=0;i<3;i++){q.sample({...clean,voicePressure:true});other.sample(clean);}
  assert.deepEqual(q.limits('motion'),{height:0,fps:60,bitrate:Infinity},'local recovery restores video even if voice is still rough');
  assert.deepEqual(q.limits('motion'),other.limits('motion'));
  assert.equal(voicePlayoutPressure([{mid:'0',concealedPct:2,jitterMs:18}]),true);
  assert.equal(voicePlayoutPressure([{mid:'3',concealedPct:2,jitterMs:18}]),true);
  assert.equal(voicePlayoutPressure([{mid:'2',concealedPct:99,jitterMs:80}]),false,'system audio is not a voice measurement');
  assert.equal(voicePlayoutPressure([{mid:'0',concealedPct:null,jitterMs:99},{mid:'0',concealedPct:2,jitterMs:0},{mid:'unknown',concealedPct:2,jitterMs:99}]),false);
});
test('sustained CPU pressure reduces encoding work; a static screen does not qualify',()=>{
  const q=new LinkQuality();
  for(let i=0;i<8;i++)q.sample({active:1,available:0,rttMs:10,video:[{sourceFps:1,fps:1,reason:'cpu'}]});
  assert.equal(q.limits('detail').fps,60);
  for(let i=0;i<3;i++)q.sample({active:1,available:0,rttMs:10,video:[{sourceFps:60,fps:12,reason:'cpu'}]});
  assert.equal(q.limits('motion').fps,60);assert.equal(q.limits('motion').bitrate,Infinity);
  assert.equal(q.limits('motion').height,1080);
  for(let i=0;i<3;i++)q.sample({active:1,available:0,rttMs:10,video:[{sourceFps:60,fps:12,reason:'cpu'}]});
  assert.equal(q.limits('motion').fps,60);assert.equal(q.limits('motion').height,720);
});
test('native spatial adaptation at the requested cadence does not stack a second downscale',()=>{
  const quality=new LinkQuality();
  const path={available:850000,active:1,rttMs:18};
  const healthy={sourceFps:60,fpsLimit:30,fps:30,reason:'bandwidth',fractionLost:0};
  for(let n=0;n<12;n++)quality.sample({...path,video:[healthy]});
  assert.deepEqual(quality.limits('motion'),{height:0,fps:60,bitrate:Infinity});
  const stalled={...healthy,fps:7,fractionLost:.07};
  quality.sample({...path,video:[stalled]});quality.sample({...path,video:[stalled]});
  assert.equal(quality.limits('motion').height,360);
  for(let n=0;n<3;n++)quality.sample({...path,available:12.5e6,video:[healthy]});
  assert.deepEqual(quality.limits('motion'),{height:0,fps:60,bitrate:Infinity});
});
test('slow frames and CPU pressure must belong to the same video sender',()=>{
  const quality=new LinkQuality();
  const smooth={sourceFps:30,fps:30,reason:'cpu',fractionLost:0};
  const slow={sourceFps:60,fps:10,reason:'none',fractionLost:0};
  for(let n=0;n<5;n++)quality.sample({available:12e6,active:2,rttMs:25,video:[smooth,slow]});
  assert.equal(quality.limits('motion').height,0);
  assert.equal(quality.limits('motion').fps,60);
});
test('missing telemetry for an active second sender never erases its CPU protection or proves rate recovery',()=>{
  const q=new LinkQuality(),path={pairId:'p',active:2,activeMids:['1','4'],available:900000,rttMs:4};
  const smooth={mid:'1',sourceFps:60,fps:60,fractionLost:0,reason:'none'};
  const slow={mid:'4',sourceFps:60,fps:12,fractionLost:0,reason:'cpu'};
  for(let n=0;n<3;n++)q.sample({...path,video:[smooth,slow]});
  assert.equal(q.limits('motion','4').height,1080);
  q.sample({...path,video:[{...smooth,reason:'bandwidth',fps:4,fractionLost:.25}]});
  assert.equal(q.level,0);
  for(let n=0;n<6;n++)q.sample({...path,available:30e6,video:[smooth]});
  assert.equal(q.level,0);assert.equal(q.cpuAdaptation.limit('motion','4').height,1080);
  // The actual stop of the second sender does release its own CPU guard.
  q.sample({...path,active:1,activeMids:['1'],video:[smooth]});
  assert.equal(q.cpuAdaptation.limit('motion','4').height,0);
});
test('audio playout floor reacts to non-silent concealment and releases on recovery',()=>{
  const rx={jitterBufferTarget:null},receivers=new Map([['0',rx]]);
  const s={type:'inbound-rtp',kind:'audio',mid:'0',id:'a',jitter:0.022,totalSamplesReceived:96000,concealedSamples:0,silentConcealedSamples:0,jitterBufferDelay:1920,jitterBufferEmittedCount:96000};
  const report=new Map([['a',s]]);let history=audioContinuity(report,new Map(),receivers).next;
  function tick(concealed,silent=0){
    s.totalSamplesReceived+=96000;s.concealedSamples+=concealed;s.silentConcealedSamples+=silent;
    s.jitterBufferEmittedCount+=96000;s.jitterBufferDelay+=1920;const result=audioContinuity(report,history,receivers);
    history=result.next;return result.samples[0];
  }
  tick(1500,1500);tick(1500,1500);assert.equal(rx.jitterBufferTarget,null);
  tick(1920);assert.equal(tick(1920).concealedPct,2);assert.equal(rx.jitterBufferTarget,60);
  for(let i=0;i<5;i++)tick(0);assert.equal(rx.jitterBufferTarget,null);
});
test('relay fallback retains authorized TCP/TLS URLs and never invents a hostname, port or credentials',()=>{
  const servers=[{urls:['stun:s.invalid','turn:r.invalid:3478?transport=udp','turns:r.invalid:443?transport=tcp'],username:'x',credential:'y'},{urls:'turn:r.invalid:80?transport=tcp',username:'a',credential:'b'}];
  assert.deepEqual(streamRelays(servers),[{...servers[0],urls:[servers[0].urls[2]]},{...servers[1],urls:[servers[1].urls]}]);
  assert.deepEqual(streamRelays([{urls:'turn:r.invalid:3478'}]),[]);
});
test('an acknowledged path probe keeps a healthy call on the selected route',()=>{
  const media=new RoomMedia({session:{internet:true,role:'host'},sendSignal(){}}),sent=[];
  const ep={id:'guest',pc:{close(){},connectionState:'connected',signalingState:'stable'}};
  media.endpoints.set(ep.id,ep);const ch={label:'room-chat',bufferedAmount:0,readyState:'open',send:s=>sent.push(JSON.parse(s))};
  media.installChat(ep,ch);
  try{
    media.checkRoute(ep);media.checkRoute(ep);assert.equal(sent.length,1);
    ch.onmessage({data:JSON.stringify({control:{kind:'route-pong',nonce:999}})});assert(ep.probeTimer);
    ch.onmessage({data:JSON.stringify({control:{kind:'route-pong',nonce:sent[0].control.nonce}})});
    assert.equal(ep.probeTimer,null);assert.equal(ep.recovery,undefined);
  }finally{media.close();}
});
test('protected PCM buffers onset, ramps a starvation boundary, and refills in stereo',()=>{
  let processor;const port={postMessage(){}},ctx={registerProcessor:(_,Class)=>{processor=new Class();},AudioWorkletProcessor:class{constructor(){this.port=port;}},Int16Array};
  vm.runInNewContext(fs.readFileSync(new URL('../src/renderer/stream-pcm.mjs',import.meta.url),'utf8'),ctx);
  function feed(frames){
    const block=new Int16Array(frames*2);for(let i=0;i<block.length;i+=2){block[i]=16384;block[i+1]=-16384;}
    port.onmessage({data:new Uint8Array(block.buffer)});
  }
  function render(){const l=new Float32Array(128),r=new Float32Array(128);processor.process([],[[l,r]]);return [l,r];}
  feed(480);assert(render()[0].every(x=>x===0));feed(672);
  const [l,r]=render();assert.equal(l[0],0);assert(l[127]>.48 && r[127]<-.48);
  for(let i=0;i<8;i++)render();const tail=render()[0];assert(tail[0]>.48 && tail[127]===0);
  assert(render()[0].every(x=>x===0));feed(1152);assert(render()[0][127]>.48);
});

test('live PCM keeps packet boundaries continuous and crossfades to fresh stereo after a stall',()=>{
  let processor;
  const scope={registerProcessor:(_,Class)=>{processor=new Class();},AudioWorkletProcessor:class{constructor(){this.port={postMessage(){}};}},Int16Array};
  vm.runInNewContext(fs.readFileSync(new URL('../src/renderer/stream-pcm.mjs',import.meta.url),'utf8'),scope);
  function feed(frames,sample){
    const input=new Int16Array(frames*2);
    for(let i=0;i<frames;i++){input[i*2]=sample(i);input[i*2+1]=-sample(i);}
    processor.port.onmessage({data:new Uint8Array(input.buffer)});
  }
  function render(){
    const left=new Float32Array(128),right=new Float32Array(128);
    processor.process([],[[left,right]]);return {left,right};
  }
  let supplied=0,played=0;
  const sample=i=>1000+i%15000;
  for(let frame=0;frame<48000;frame+=128){
    if(frame+128>=supplied+480){
      feed(480,i=>sample(supplied+i));supplied+=480;
    }
    const {left,right}=render();
    if(!played && left[127]===0)continue;
    for(let i=0;i<128;i++,played++){
      if(played<128)continue;
      assert.equal(left[i]*32768,sample(played));assert.equal(right[i],-left[i]);
    }
  }
  assert(played>46000);
  const previous=sample(played-1)/32768;
  feed(9600,()=>-16384);
  let {left,right}=render();
  assert.equal(left[0],previous);assert(left[127]<-.48);assert.equal(right[127],-left[127]);
  for(let i=0;i<14;i++){({left}=render());assert(left.every(value=>value===-.5));}
  assert(render().left[127]===0,'A stalled consumer replayed more than 40 ms');
  assert(processor.discardedFrames>=9600-1920);
  assert.equal(processor.underruns,1);
});

test('unchanged encoder limits do not reconfigure the encoder when a participant joins or repeats a preference',async()=>{
  const room=new RoomMedia({session:{internet:true,role:'host',selfId:'host'},sendSignal(){}});
  let updates=0,params={encodings:[{}]};
  const sender={track:{kind:'video',getSettings:()=>({height:1440})},getParameters:()=>structuredClone(params),
    async setParameters(next){updates++;params=next;}};
  const pc={remoteDescription:{},signalingState:'stable',getTransceivers:()=>[{sender:{track:null}},{sender}]};
  const ep={pc,viewHeight:720,quality:new LinkQuality()};
  try{
    await room.applyEncodingNow(ep);assert.equal(updates,1);assert.equal(params.encodings[0].scaleResolutionDownBy,2);
    await room.applyEncodingNow(ep);assert.equal(updates,1);
    ep.viewHeight=1440;await room.applyEncodingNow(ep);
    assert.equal(updates,2);assert.equal(params.encodings[0].scaleResolutionDownBy,1);
    const origin={id:'guest-a',remoteSlot:1};room.peers=[{id:'host',slot:0},{id:origin.id,slot:1}];
    room.endpoints.set(origin.id,origin);
    try{
      pc.getTransceivers=()=>[...Array.from({length:4},()=>({sender:{track:null}})),{sender}];
      const profile={content:'detail',bitrate:4000000,fps:30};room.receiveShareProfile(origin,profile);
      room.receiveShareProfile(origin,{...profile,fps:120});assert.deepEqual(origin.shareProfile,profile);
      await room.applyEncodingNow(ep);assert.equal(params.degradationPreference,'maintain-resolution');
      assert.equal(params.encodings[0].maxBitrate,4000000);assert.equal(params.encodings[0].maxFramerate,30);
      room.receiveShareProfile(origin,{content:'motion',bitrate:12000000,fps:60});
      await room.applyEncodingNow(ep);assert.equal(params.degradationPreference,'maintain-resolution');
      assert.equal(params.encodings[0].maxBitrate,12000000);assert.equal(params.encodings[0].maxFramerate,60);
      const loss={active:1,available:1.1e6,rttMs:45,video:[{sourceFps:30,fps:10,reason:'bandwidth',fractionLost:.08}]};
      ep.quality.sample(loss);ep.quality.sample(loss);
      await room.applyEncodingNow(ep);assert.equal(params.degradationPreference,'maintain-framerate');
    }finally{room.endpoints.delete(origin.id);}

  }finally{room.close();}
});

test('fast game track has one spatial policy, with viewer and CPU limits preserved',async()=>{
  const {gameCadence}=await import('../src/renderer/stream-profile.mjs');
  const room=new RoomMedia({session:{internet:true,role:'host',selfId:'host'},sendSignal(){}});
  const track={kind:'video',readyState:'live',getSettings:()=>({height:1440}),getConstraints:()=>({}),applyConstraints:async()=>{}};
  let params={encodings:[{}]};
  const sender={track,getParameters:()=>structuredClone(params),async setParameters(next){params=next;}};
  const pc={remoteDescription:{},signalingState:'stable',getTransceivers:()=>[{sender:{track:null}},{sender,mid:'1'}]};
  const ep={pc,viewHeight:0,quality:new LinkQuality()};
  try{
    await room.setQuality({fps:60,bitrate:32000000,content:'motion'});
    await gameCadence(track,{content:'motion',fps:60});
    ep.quality.level=0;
    await room.applyEncodingNow(ep);
    assert.equal(params.degradationPreference,'maintain-resolution');
    assert.equal(params.encodings[0].scaleResolutionDownBy,1440/540);
    assert.equal(params.encodings[0].maxBitrate,430000);
    assert.equal(params.encodings[0].maxFramerate,30);
    ep.quality.level=4;ep.viewHeight=720;
    await room.applyEncodingNow(ep);assert.equal(params.encodings[0].scaleResolutionDownBy,2);
    ep.viewHeight=0;await room.applyEncodingNow(ep);
    assert.equal(params.encodings[0].scaleResolutionDownBy,1);assert.equal(params.encodings[0].maxFramerate,60);
    ep.quality.cpuAdaptation.limit=()=>({height:720,fps:45});
    await room.applyEncodingNow(ep);
    assert.equal(params.encodings[0].scaleResolutionDownBy,2);assert.equal(params.encodings[0].maxFramerate,45);
    sender.track={...track};await room.applyEncodingNow(ep);
    assert.equal(params.degradationPreference,'maintain-framerate');
  }finally{room.close();}
});
