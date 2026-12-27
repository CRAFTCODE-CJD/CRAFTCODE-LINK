import test from 'node:test';
import assert from 'node:assert/strict';
import { WatchBuffer } from '../src/renderer/watch-buffer.mjs';
import { videoSamples } from '../src/renderer/video-stats.mjs';

function fixture(host=false){
  const ids=['host','g1','g2'],buffers=new WatchBuffer();
  const ts=Array.from({length:9},(_,i)=>({receiver:{jitterBufferTarget:i%3===0?60:(i%3===2?80:null)}}));
  const room={session:{selfId:host?'host':'g2',hostId:'host'},isHost:host,
    peers:ids.map((id,slot)=>({id,slot})),endpoints:new Map([[host?'g1':'host',{remoteSlot:1,pc:{getTransceivers:()=>ts}}]])};
  const values=()=>ts.map(t=>t.receiver.jitterBufferTarget);
  return {room,buffers,values,ts};
}
test('viewing buffer applies only to the selected picture and stream sound, then releases both',()=>{
  const {room,buffers,values}=fixture();
  buffers.select('g1',1000);buffers.update(room);
  assert.deepEqual(values(),[60,null,80,60,1000,1000,60,null,80]);
  buffers.select('host',500);buffers.update(room);
  assert.deepEqual(values(),[60,500,500,60,null,null,60,null,80]);
  buffers.select('g1');buffers.update(room);
  assert.deepEqual(values(),[60,null,null,60,1000,1000,60,null,80]);
  buffers.select('g1',0);buffers.update(room);assert.deepEqual(values().slice(3,6),[60,null,null]);
  assert.throws(()=>buffers.select('g1',5000),RangeError);
});
test('host releases forwarded receivers before guest joins, then restores the local preference',()=>{
  const {room,buffers,values}=fixture(true);
  const third=room.peers.pop();
  buffers.select('g1',1000);buffers.update(room);assert.equal(values()[4],1000);
  room.peers.push(third);assert(buffers.update(room).forwarding);assert.equal(values()[4],null);
  room.peers.pop();buffers.update(room);assert.equal(values()[4],1000);
  room.peers.pop();buffers.prune(room.peers);buffers.update(room);
  assert.equal(values()[4],null);assert.equal(buffers.preferences.size,0);
});
test('no receiver preference on an unsupported engine or own preview',()=>{
  const {room,buffers,ts}=fixture();
  for(const t of ts)t.receiver={};
  buffers.select('g1',500);assert.equal(buffers.update(room).available,false);
  buffers.select('g2',500);assert.equal(buffers.update(room).available,false);
});

test('switching to a camera immediately releases screen buffering and pending alignment', async t => {
  const {room, buffers, ts, values} = fixture();
  t.after(() => buffers.close());
  let source = 'screen';
  room.videoSource = () => source;
  buffers.select('g1', 2000);
  buffers.update(room);
  assert.equal(values()[4], 2000);
  let finishStats;
  ts[5].receiver.getStats = () => new Promise(resolve => {finishStats = resolve;});
  buffers.select('g1', 500);
  buffers.update(room);
  assert(buffers.timing);
  source = 'camera';
  assert.deepEqual(buffers.update(room), {requested: 0, forwarding: false, available: false, camera: true});
  assert.equal(buffers.timing, null);
  assert.equal(buffers.alignment, null);
  assert.deepEqual(values().slice(3, 6), [60, null, null]);
  finishStats(new Map());
  await Promise.resolve();
  assert.equal(values()[4], null);
  source = 'screen';
  delete ts[5].receiver.getStats;
  buffers.update(room);
  assert.equal(values()[4], 500, 'returning to screen restores the viewer preference');
});

test('picture follows emitted stream sound while a buffer fills and drains, without changing voice',async t=>{
  const {room,buffers,ts,values}=fixture();
  t.mock.timers.enable({apis:['setTimeout']});
  t.after(()=>buffers.close());
  let emitted=0,delay=0,minimum=0;
  const audio=ts[5].receiver;
  const previousSsrc={id:'old',ssrc:1,kind:'audio',type:'inbound-rtp',bytesReceived:50000,
    jitterBufferEmittedCount:1000,jitterBufferDelay:1980,lastPacketReceivedTimestamp:1};
  audio.getStats=async()=>new Map([['old',previousSsrc],['sound',{id:'sound',ssrc:42,kind:'audio',type:'inbound-rtp',bytesReceived:emitted*2,lastPacketReceivedTimestamp:emitted,
    jitterBufferEmittedCount:emitted,jitterBufferDelay:delay,jitterBufferMinimumDelay:minimum}]]);
  const step=async(actual,natural=0)=>{
    emitted+=1000;delay+=actual;minimum+=natural;
    t.mock.timers.tick(250);await Promise.resolve();
  };
  emitted=1000;delay=40;
  buffers.select('g1',2000);buffers.update(room);await Promise.resolve();
  assert.deepEqual(values().slice(3,6),[60,null,2000]);
  await step(160);assert.equal(values()[4],160);
  await step(1100);assert.equal(values()[4],1100);
  await step(1980);assert.equal(values()[4],2000);
  buffers.select('g1',0);buffers.update(room);await Promise.resolve();
  assert.deepEqual(values().slice(3,6),[60,2000,null]);
  await step(960);assert.equal(values()[4],960);
  await step(260,230);assert.equal(values()[4],null,'release both receivers at the natural floor');
  assert.equal(buffers.timing,null);
});

test('a video-only share can build its full buffer; a late stats result cannot alter a new source',async t=>{
  const {room,buffers,ts,values}=fixture();
  t.mock.timers.enable({apis:['setTimeout']});
  let now=0;
  t.mock.method(performance,'now',()=>now);
  t.after(()=>buffers.close());
  const audio=ts[5].receiver;
  let resolve;
  audio.getStats=async()=>new Map();
  buffers.select('g1',1000);buffers.update(room);await Promise.resolve();
  now=1250;t.mock.timers.tick(250);await Promise.resolve();
  assert.equal(values()[4],1000);
  audio.getStats=()=>new Promise(done=>{resolve=done;});
  t.mock.timers.tick(500);
  buffers.select('host',500);buffers.update(room);
  resolve(new Map());await Promise.resolve();
  assert.deepEqual(values(),[60,500,500,60,null,null,60,null,80]);
  buffers.close();assert.equal(buffers.applied.size,0);
});
test('measured video hold time uses newly emitted frames and ignores an empty interval',()=>{
  const row={id:'v',type:'inbound-rtp',kind:'video',mid:'1',timestamp:1,bytesReceived:1,framesDecoded:4,jitterBufferEmittedCount:4,jitterBufferDelay:1};
  const before=videoSamples(new Map([['v',row]]),new Map());
  Object.assign(row,{timestamp:1000,jitterBufferEmittedCount:8,jitterBufferDelay:3});
  const after=videoSamples(new Map([['v',row]]),before.next);
  assert.equal(after.samples[0].bufferMs,500);
  assert.equal(videoSamples(new Map([['v',row]]),after.next).samples[0].bufferMs,null);
});

test('automatic A/V alignment is bounded by network minimum and releases a silent, replaced or forwarded route',()=>{
  const {room,ts}=fixture(true);
  room.peers.pop();
  ts.forEach((t,i)=>{t.mid=String(i);});
  let output=52,energy=0,n=0;
  const buffers=new WatchBuffer(()=>output);
  const ep=room.endpoints.get('g1'),picture=ts[4].receiver;
  buffers.select('g1',0);buffers.update(room);
  const sample=(skew=-100,sound=true,endpoint=ep)=>{
    n++;if (sound)energy++;
    const common={type:'inbound-rtp',bytesReceived:n*300,jitterBufferEmittedCount:n,
      jitterBufferMinimumDelay:n*.025,jitterBufferDelay:n*.25,ssrc:17,lastPacketReceivedTimestamp:n*1000};
    const report=new Map([['v',{...common,mid:'4',framesDecoded:n*30,framesPerSecond:30}],
      ['a',{...common,mid:'5',totalAudioEnergy:energy}]]);
    buffers.alignOutput(endpoint,report,[{slot:1,estimatedScreenSkewMs:skew}]);
  };
  sample();sample();
  // Even if the native audio and video queues have grown to 250ms, the
  // application floor cannot ratchet up in response.
  assert.equal(picture.jitterBufferTarget,144);
  for(let i=0;i<10;i++)sample();
  assert.equal(picture.jitterBufferTarget,144);
  assert.equal(ts[3].receiver.jitterBufferTarget,60);
  assert.equal(ts[5].receiver.jitterBufferTarget,80);
  sample(null);assert.equal(picture.jitterBufferTarget,144);
  sample(null);assert.equal(picture.jitterBufferTarget,null);
  sample();assert.equal(picture.jitterBufferTarget,144);
  sample(-100,false);assert.equal(picture.jitterBufferTarget,144,'decoded audible stereo may report zero energy');
  output=null;sample();assert.equal(picture.jitterBufferTarget,null);
  output=52;sample();assert.equal(picture.jitterBufferTarget,null);
  sample();assert.equal(picture.jitterBufferTarget,144);

  room.peers.push({id:'g2',slot:2});
  buffers.update(room);sample();assert.equal(picture.jitterBufferTarget,null);
  room.peers.pop();buffers.update(room);sample();sample();
  assert.equal(picture.jitterBufferTarget,144);

  // The same receiver and slot may be reused on another connection.
  const replacement={...ep};
  room.peers[1]={id:'another',slot:1};
  room.endpoints.set('another',replacement);
  buffers.select('another');buffers.update(room);sample(-100,true,ep);
  assert.equal(picture.jitterBufferTarget,null);
  sample(-100,true,replacement);sample(-100,true,replacement);
  assert.equal(picture.jitterBufferTarget,144);
  buffers.select('another',500);buffers.update(room);
  sample(-100,true,replacement);assert.equal(picture.jitterBufferTarget,500);
  buffers.close();assert.equal(picture.jitterBufferTarget,null);
});

test('a distorted soundtrack or sparse picture withdraws the automatic display hold stepwise and requires clean intervals before recalibrating',()=>{
  const {room,ts}=fixture(true);room.peers.pop();ts.forEach((t,i)=>{t.mid=String(i);});
  const buffers=new WatchBuffer(()=>52),ep=room.endpoints.get('g1'),video=ts[4].receiver,audio=ts[5].receiver;
  audio.jitterBufferTarget=null;
  buffers.select('g1',0);buffers.update(room);
  let time=0,samples=0,frames=0,videoDelay=0,videoMinimum=0,audioDelay=0,audioMinimum=0,concealed=0,removed=0,inserted=0,last;
  const step=({buffer=250,pct=0,accelerated=0,decelerated=0,fps=30,duplicate=false,skew=-100}={})=>{
    if(!duplicate){
      time+=2000;samples+=96000;frames+=fps*2;videoDelay+=fps*2*.25;videoMinimum+=fps*2*.025;
      audioDelay+=96000*buffer/1000;audioMinimum+=96000*.025;
      concealed+=pct*960;removed+=accelerated*960;inserted+=decelerated*960;
      last=new Map([['v',{id:'v',ssrc:17,type:'inbound-rtp',kind:'video',mid:'4',timestamp:time,
        framesDecoded:frames,framesPerSecond:fps,jitterBufferDelay:videoDelay,jitterBufferMinimumDelay:videoMinimum,jitterBufferEmittedCount:frames}],
      ['a',{id:'a',ssrc:18,type:'inbound-rtp',kind:'audio',mid:'5',timestamp:time,bytesReceived:samples*2,totalSamplesReceived:samples,
        concealedSamples:concealed,silentConcealedSamples:0,removedSamplesForAcceleration:removed,insertedSamplesForDeceleration:inserted,
        jitterBufferDelay:audioDelay,jitterBufferMinimumDelay:audioMinimum,jitterBufferEmittedCount:samples,jitter:.015}]]);
    }
    buffers.alignOutput(ep,last,[{slot:1,estimatedScreenSkewMs:skew}]);
  };
  step();step();assert.equal(video.jitterBufferTarget,144);
  // Matches the severe reported stream-audio interval, not a bad voice track.
  step({buffer:488.1,pct:8.9,accelerated:4,skew:null});assert.equal(video.jitterBufferTarget,120);
  step({duplicate:true});assert.equal(video.jitterBufferTarget,120,'a cached report cannot count toward withdrawal twice');
  for(let i=0;i<5;i++)step({buffer:488.1,pct:8.9,accelerated:4});assert.equal(video.jitterBufferTarget,null);
  assert.equal(audio.jitterBufferTarget,null,'automatic alignment never writes a target to the soundtrack directly');
  step({buffer:80});step({buffer:80});assert.equal(video.jitterBufferTarget,null);
  step({buffer:80});assert.equal(video.jitterBufferTarget,144,'calibration resumes only after a stable soundtrack');
  step({buffer:250,fps:1});assert.equal(video.jitterBufferTarget,120,'1 FPS does not justify more display buffering');
  for(let i=0;i<5;i++)step({buffer:250,fps:1});assert.equal(video.jitterBufferTarget,null);
  buffers.select('g1',500);buffers.update(room);assert.equal(video.jitterBufferTarget,500);assert.equal(audio.jitterBufferTarget,500);
  buffers.close();assert.equal(audio.jitterBufferTarget,null);
});

test('a frozen picture with fresh sound withdraws one step per interval and restarts the clean streak',t=>{
  const {room,ts}=fixture(true);
  room.peers.pop();ts.forEach((item,i)=>{item.mid=String(i);});
  const buffers=new WatchBuffer(()=>52),ep=room.endpoints.get('g1');
  t.after(()=>buffers.close());
  const video=ts[4].receiver,audio=ts[5].receiver;
  const track=audio.track={kind:'audio',readyState:'live'};
  buffers.select('g1',0);buffers.update(room);
  const step=(time,frames,videoTime=time)=>{
    const common={type:'inbound-rtp',timestamp:time*1000};
    buffers.alignOutput(ep,new Map([
      ['v',{...common,id:'v',mid:'4',ssrc:17,timestamp:videoTime*1000,framesDecoded:frames,framesPerSecond:30,
        jitterBufferEmittedCount:frames,jitterBufferDelay:frames*.25,jitterBufferMinimumDelay:frames*.025}],
      ['a',{...common,id:'a',mid:'5',ssrc:18,bytesReceived:time*9000,totalSamplesReceived:time*48000,
        concealedSamples:0,silentConcealedSamples:0,jitterBufferEmittedCount:time*48000,
        jitterBufferDelay:time*48000*.08,jitterBufferMinimumDelay:time*48000*.025}]
    ]),[{slot:1,estimatedScreenSkewMs:-100}]);
    return video.jitterBufferTarget;
  };
  step(1,30);assert.equal(step(2,60),144);
  assert.equal(step(3,60),120);
  assert.equal(step(3,60),120,'cached audio cannot withdraw twice');
  assert.equal(step(4,60,3),96,'the frozen video timestamp may repeat');
  assert.equal(step(5,90),72);
  assert.equal(step(6,120),48);
  assert.equal(step(7,120),null,'a second freeze restarts recovery');
  assert.equal(step(8,150),null);assert.equal(step(9,180),null);
  assert.equal(step(10,210),144);
  assert.equal(buffers.recoverSound('other',track),false);
  assert.equal(buffers.recoverSound('g1',{...track}),false);
  buffers.select('host');
  assert.equal(buffers.recoverSound('g1',track),false,'selection changed before the receiver update');
  buffers.select('g1');
  assert.equal(video.jitterBufferTarget,144);
  assert.equal(buffers.recoverSound('g1',track),true);
  assert.equal(video.jitterBufferTarget,null);
  assert.equal(step(11,240),null);assert.equal(step(12,270),null);
  assert.equal(step(13,300),144);
  assert.equal(audio.jitterBufferTarget,80);
  room.peers.push({id:'g2',slot:2});buffers.update(room);
  assert.equal(buffers.recoverSound('g1',track),false);
  assert.equal(video.jitterBufferTarget,null);
  room.peers.pop();buffers.interactive='g1';buffers.update(room);
  assert.equal(buffers.recoverSound('g1',track),false);
  assert.equal(audio.jitterBufferTarget,0);assert.equal(video.jitterBufferTarget,0);
  buffers.interactive=null;room.videoSource=()=> 'camera';buffers.update(room);
  assert.equal(buffers.recoverSound('g1',track),false);
  assert.equal(audio.jitterBufferTarget,null);assert.equal(video.jitterBufferTarget,null);
});

test('loss of sound or replacement of the frozen source releases immediately even with a cached partner',t=>{
  const {room,ts}=fixture();
  ts.forEach((item,i)=>{item.mid=String(i);});
  let output=52;
  const buffers=new WatchBuffer(()=>output),ep=room.endpoints.get('host');
  t.after(()=>buffers.close());
  buffers.select('host');buffers.update(room);
  const sample=(n,change)=>{
    const common={type:'inbound-rtp',timestamp:n*1000,jitterBufferEmittedCount:n,
      jitterBufferDelay:n*.25,jitterBufferMinimumDelay:n*.025};
    const video={...common,id:'v',mid:'1',ssrc:1,framesDecoded:n,framesPerSecond:30};
    const audio={...common,id:'a',mid:'2',ssrc:2,bytesReceived:n*300};
    const rows=new Map([['v',video],['a',audio]]);
    change?.(video,audio,rows);
    buffers.alignOutput(ep,rows,[{slot:0,estimatedScreenSkewMs:-100}]);
    return ts[1].receiver.jitterBufferTarget;
  };
  for(const change of [
    (v,a)=>{a.bytesReceived=600;},
    (v,a)=>{a.jitterBufferEmittedCount=2;},
    (v,a)=>{a.timestamp=NaN;},
    (v,a)=>{a.timestamp=20000;},
    (v,a)=>{a.ssrc++;v.timestamp=2000;},
    (v,a)=>{v.id='new';a.timestamp=2000;},
    (v,a,rows)=>{rows.delete('a');v.timestamp=2000;},
    (v,a)=>{output=null;a.timestamp=2000;}
  ]){
    output=52;sample(1);assert.equal(sample(2),144);
    assert.equal(sample(3,(v,a,rows)=>{v.framesDecoded=2;change(v,a,rows);}),null);
    buffers.select(null);buffers.update(room);buffers.select('host');buffers.update(room);
  }
});

for(const requested of [500,1000,2000])test('recovery preserves a '+requested+' ms manual buffer during calibration and drain',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {room,ts}=fixture();
  ts.forEach((item,i)=>{item.mid=String(i);});
  const buffers=new WatchBuffer(()=>50),ep=room.endpoints.get('host');
  t.after(()=>buffers.close());
  let count=1,delay=0,frames=1;
  const audio=ts[2].receiver,video=ts[1].receiver,report=()=>new Map([
    ['a',{type:'inbound-rtp',kind:'audio',mid:'2',id:'a',ssrc:21,bytesReceived:count*500,timestamp:count*500,
      totalSamplesReceived:count*24000,concealedSamples:0,silentConcealedSamples:0,
      jitterBufferDelay:delay,jitterBufferMinimumDelay:.06*count,jitterBufferEmittedCount:count}],
    ['v',{type:'inbound-rtp',kind:'video',mid:'1',id:'v',ssrc:22,bytesReceived:frames*900,framesDecoded:frames,
      jitterBufferDelay:frames*.25,jitterBufferMinimumDelay:.01*frames,jitterBufferEmittedCount:frames}]
  ]);
  const track=audio.track={kind:'audio',readyState:'live'};
  audio.getStats=async()=>report();
  const sample=async (buffer=requested-5,frozen=false)=>{
    count++;delay+=buffer/1000;
    if(!frozen)frames++;
    t.mock.timers.tick(500);await Promise.resolve();
    buffers.alignOutput(ep,report(),[{slot:0,estimatedScreenSkewMs:-30}]);
  };
  buffers.select('host',requested);buffers.update(room);await Promise.resolve();
  await sample(130);assert.equal(video.jitterBufferTarget,130);
  await sample(300);assert.equal(video.jitterBufferTarget,300);
  await sample();assert.equal(video.jitterBufferTarget,requested);
  await sample();assert.equal(video.jitterBufferTarget,requested+32);
  await sample();assert.equal(video.jitterBufferTarget,requested+64);
  await sample(requested,true);assert.equal(video.jitterBufferTarget,requested+40);
  const timing=buffers.timing;
  assert.equal(buffers.recoverSound('host',track),true);
  assert.equal(video.jitterBufferTarget,requested);
  assert.equal(buffers.timing,timing);
  await sample();await sample();assert.equal(video.jitterBufferTarget,requested);
  await sample();assert.equal(video.jitterBufferTarget,requested+32);
  assert.equal(audio.jitterBufferTarget,requested);
  buffers.select('host',0);buffers.update(room);await Promise.resolve();
  await sample(200);assert.equal(video.jitterBufferTarget,200);
  await sample(55);assert.equal(video.jitterBufferTarget,null);
  assert.equal(audio.jitterBufferTarget,null);
});

test('playing uses the lowest requested buffer only on host video and screen audio, preserving the previous viewing mode',()=>{
  const {room,buffers,values}=fixture();
  buffers.select('host',1000);buffers.update(room);
  buffers.interactive='host';
  assert.equal(buffers.update(room).interactive,true);
  assert.deepEqual(values(),[60,0,0,60,null,80,60,null,80]);
  buffers.select('g1',500);buffers.update(room);
  assert.deepEqual(values(),[60,null,null,60,500,500,60,null,80]);
  buffers.select('host');buffers.update(room);buffers.interactive=null;
  buffers.update(room);
  assert.deepEqual(values(),[60,1000,1000,60,null,null,60,null,80]);
});

test('direct video of another guest releases the old room video and manual sound delay, then restores it on fallback',async t=>{
  const {room,ts,values}=fixture();
  const buffers=new WatchBuffer(()=>65);
  t.after(()=>buffers.close());
  room.videoSource=()=> 'screen';
  room.peers[1].sharing=true;
  const sub=room.screenSubscriptions={local:{peerId:'g1',slot:1},audioOnly:false};
  buffers.select('g1',2000);buffers.update(room);
  assert.deepEqual(values().slice(3,6),[60,2000,2000]);
  let finish;
  ts[5].receiver.getStats=()=>new Promise(resolve=>{finish=resolve;});
  buffers.select('g1',1000);buffers.update(room);
  assert(buffers.timing&&buffers.alignment);
  sub.audioOnly=true;
  const result=buffers.update(room);
  assert.equal(result.interactive,true);assert.equal(result.requested,0);
  assert.equal(buffers.timing,null);assert.equal(buffers.alignment,null);
  const directSound=ts[5].receiver.track={kind:'audio',readyState:'live'};
  assert.equal(buffers.recoverSound('g1',directSound),false);
  assert.deepEqual(values().slice(3,6),[60,null,0]);
  finish(new Map());await Promise.resolve();
  assert.deepEqual(values().slice(3,6),[60,null,0]);
  delete ts[5].receiver.getStats;
  sub.audioOnly=false;buffers.update(room);
  assert.deepEqual(values().slice(3,6),[60,1000,1000]);
  assert(buffers.alignment);
  sub.audioOnly=true;buffers.update(room);
  buffers.select('host',500);buffers.update(room);
  assert.deepEqual(values(),[60,500,500,60,null,null,60,null,80]);
});

test('direct sound override cannot follow a stale slot or device, a camera or a room creator',()=>{
  const {room,ts,buffers,values}=fixture();
  room.videoSource=()=> 'screen';room.peers[1].sharing=true;
  const sub=room.screenSubscriptions={audioOnly:true};
  buffers.select('g1',500);
  for(const local of [{peerId:'g1',slot:2},{peerId:'other',slot:1},null]){
    sub.local=local;
    assert(!buffers.update(room).interactive);
    assert.deepEqual(values().slice(3,6),[60,500,500]);
  }
  sub.local={peerId:'host',slot:0};
  room.peers[0].sharing=true;buffers.select('host',1000);
  assert(!buffers.update(room).interactive);
  assert.deepEqual(values().slice(0,3),[60,1000,1000]);
  sub.local={peerId:'g1',slot:1};
  buffers.select('g1');room.videoSource=()=> 'camera';
  assert(buffers.update(room).camera);
  room.videoSource=()=> 'screen';
  delete ts[5].receiver.jitterBufferTarget;
  assert.equal(buffers.update(room).available,false);
  assert.equal(values()[3],60);
  assert.equal(values()[5],undefined);
  buffers.close();
});
