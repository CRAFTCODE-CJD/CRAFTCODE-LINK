import test from 'node:test';
import assert from 'node:assert/strict';
import {acceptsReport,gameReport,GameLatency} from '../src/renderer/game-latency.mjs';
import {ScreenCodecAdvisor,ScreenSenderCodec,sameCodec} from '../src/renderer/stream-codec.mjs';

const turn={grant:'sample',round:2};
const row={direction:'in',codec:'H264',bufferMs:120,workMs:1,pipeline:{seconds:2,decodedFps:59}};
function point(now,codec='H264',bufferMs=120,fps=59){
  return {now,turn,eligible:true,pairId:'stable',rttMs:4,
    report:gameReport(turn,{...row,codec,bufferMs,pipeline:{seconds:2,decodedFps:fps}}),
    video:{codec,reason:'none',workMs:10,fractionLost:0,pipeline:{seconds:2,captureFps:60,encodedFps:fps,sendQueueMs:1}}};
}
test('only interval measurements for the current grant and round, no extra data',()=>{
  const packet=gameReport(turn,row);
  assert(acceptsReport(packet,turn));assert.equal(packet.ms,121);
  for(const extra of [{ms:-1},{ms:3.2},{ms:1001},{fps:241},{fps:'60'},{codec:'other'},{round:1},{grant:'old'},{extra:1}]){
    assert(!acceptsReport({...packet,...extra},turn));
  }
  assert(!acceptsReport(packet,null));
  for(const sample of [null,{...row,direction:'out'},{...row,bufferMs:null},{...row,workMs:NaN},{...row,pipeline:{seconds:0}}])
    assert.equal(gameReport(turn,sample),null);
  assert.equal(gameReport(null,row),null);
});
test('one slow sample, route switch, loss, weak device, missing or stale report cannot request a codec change',()=>{
  for(const mutation of [{pairId:'new'},{eligible:false},{report:null},{turn:null},{rttMs:115},
    {video:{...point(0).video,fractionLost:.15}},{video:{...point(0).video,reason:'cpu'}},
    {video:{...point(0).video,pipeline:{...point(0).video.pipeline,sendQueueMs:30}}}]){
    const trial=new GameLatency();
    assert.equal(trial.sample(point(0)),undefined);
    assert.equal(trial.sample({...point(2000),...mutation}),undefined);
    assert.equal(trial.sample(point(4000)),undefined);
  }
  const ok=new GameLatency();
  for(let i=0;i<6;i++)assert.equal(ok.sample(point(i*2000,'H264',48)),undefined);
});
test('two consistent gains required, undo on low cadence, CPU overload, pause, network change or timeout',()=>{
  for(const [buffer,fps,action] of [[35,58,'keep'],[30,40,'restore'],[110,60,'restore']]){
    const trial=new GameLatency();
    trial.sample(point(0));assert.equal(trial.sample(point(2000)),'try');
    assert.equal(trial.sample(point(4000,'VP8',buffer,fps)),undefined);
    assert.equal(trial.sample(point(6000,'VP8',buffer,fps)),undefined);
    assert.equal(trial.sample(point(8000,'VP8',buffer,fps)),action);
  }
  for(const bad of [{now:17000},{turn:null},{pairId:'different'},{eligible:false},{video:{reason:'cpu'}}]){
    const trial=new GameLatency();
    trial.sample(point(0));trial.sample(point(2000));
    assert.equal(trial.sample({...point(4000),...bad}),'restore');
  }
});
async function gameSender({height=1440,hint=true}={}){
  const codecs=['VP8','H264'].map(name=>({mimeType:'video/'+name,clockRate:90000}));
  const writes=[];
  let now=0,params={codecs,encodings:[{maxFramerate:60,maxBitrate:32000000}]};
  const sender={track:{kind:'video',readyState:'live'},getParameters:()=>structuredClone(params),
    async setParameters(p){params=structuredClone(p);writes.push(p.encodings[0].codec?.mimeType);}};
  const advisor=new ScreenCodecAdvisor({encodingInfo:async({video})=>({
    supported:true,smooth:true,powerEfficient:hint&&video.contentType==='video/H264'
  })});
  const mgr=new ScreenSenderCodec(advisor,{clock:()=>now});
  const update=h=>mgr.update(sender,sender.track,{width:h*16/9,height:h,fps:60,bitrate:32000000});
  await update(height);
  return {writes,update,tick:async p=>{now=p.now;await mgr.reviewGame(sender,p,()=>true);}};
}
test('1440p60 keeps efficient H264 through a high receiver buffer without forcing unsupported choices',async()=>{
  for(const hint of [true,false]){
    const f=await gameSender({hint});
    for(let i=0;i<8;i++)await f.tick(point(i*2000,'H264',180));
    assert.deepEqual(f.writes,hint?['video/H264']:[]);
  }
});
test('a same-track resize cancels only the VP8 trial and returns to confirmed H264',async()=>{
  for(const source of ['profile','outbound','capture']){
    const f=await gameSender({height:1080});
    await f.tick(point(0));await f.tick(point(2000));
    assert.deepEqual(f.writes,['video/H264','video/VP8']);
    const sample=point(4000,'VP8',20);
    if(source==='profile')await f.update(1440);
    else Object.assign(sample.video,source==='capture'?{sourceWidth:2560,sourceHeight:1440}:{width:2560,height:1440});
    await f.tick(sample);
    await f.tick(point(6000));await f.tick(point(8000));
    assert.deepEqual(f.writes,['video/H264','video/VP8','video/H264']);
  }
});
test('slow VP8 encoding restores H264 during and after a trial without relying on guest reports',async()=>{
  for(const kept of [true,false]){
    const f=await gameSender({height:1080});
    await f.tick(point(0));await f.tick(point(2000));
    if(kept)for(const time of [4000,6000,8000])await f.tick(point(time,'VP8',20));
    const slow=async now=>{
      const sample=point(now,'VP8',25,10);
      sample.report=null;sample.video.workMs=92;
      await f.tick(sample);
    };
    const at=kept?10000:4000;
    await slow(at);assert.equal(f.writes.length,2);
    await slow(at+2000);
    assert.deepEqual(f.writes,['video/H264','video/VP8','video/H264']);
  }
});
test('static menus, bandwidth cuts and isolated late samples cannot overturn a successful VP8 trial',async()=>{
  const f=await gameSender({height:1080});
  await f.tick(point(0));await f.tick(point(2000));
  for(const time of [4000,6000,8000])await f.tick(point(time,'VP8',20));
  for(const [now,reason,capture] of [[10000,'none',60],[12000,'bandwidth',60],[14000,'none',60],
    [16000,'none',10],[18000,'none',60],[25000,'none',60]]){
    const sample=point(now,'VP8',30,10);
    sample.video.reason=reason;sample.video.workMs=92;sample.video.pipeline.captureFps=capture;
    await f.tick(sample);
  }
  assert.deepEqual(f.writes,['video/H264','video/VP8']);
});
test('1080p sender parameters are read back, ceilings retained, stall recovery works after keeping the trial',async()=>{
  for(const keep of [false,true]){
    const codecs=['VP8','H264'].map(name=>({mimeType:'video/'+name,clockRate:90000}));
    let now=0,writes=0,params={codecs,encodings:[{maxBitrate:8e6,scaleResolutionDownBy:1,maxFramerate:60}]};
    const sender={track:{kind:'video',readyState:'live'},getParameters:()=>structuredClone(params),
      setParameters:async p=>{writes++;params=structuredClone(p);}};
    const mgr=new ScreenSenderCodec({decision:async()=>({codec:codecs[1]})},{clock:()=>now});
    const track=sender.track;
    await mgr.update(sender,track,{width:1920,height:1080,fps:60,bitrate:8e6});
    const tick=async p=>{now=p.now;await mgr.reviewGame(sender,p,()=>true);};
    await tick(point(0));await tick(point(2000));
    assert(sameCodec(params.encodings[0].codec,codecs[0]));
    for(const time of [4000,6000,8000])await tick(point(time,'VP8',keep?30:115));
    assert(sameCodec(params.encodings[0].codec,codecs[keep?0:1]));
    for(const time of [10000,12000,14000])await tick(point(time));
    assert.equal(writes,keep?2:3);
    await mgr.fallback(sender);
    assert(sameCodec(params.encodings[0].codec,codecs[1]));
    await mgr.update(sender,null,null);
    assert.deepEqual(params.encodings,[{maxBitrate:8e6,scaleResolutionDownBy:1,maxFramerate:60}]);
  }
});

import {LinkQuality} from '../src/renderer/link-quality.mjs';

test('a backed-up game sender can drain without imposing an extra resolution or frame-rate rung',()=>{
  const q=new LinkQuality(),track={},common={pairId:'a',available:2100000,rttMs:4,active:1,gameTrack:track,activeMids:['1']};
  const row=ms=>({...point(0).video,mid:'1',fps:60,sourceFps:60,reason:'bandwidth',
    pipeline:{...point(0).video.pipeline,sendQueueMs:ms}});
  const sample=(ms,overrides)=>q.sample({...common,video:[row(ms)],...overrides});
  const read=()=>q.limits('motion','1',true);
  sample(0);sample(42);assert.equal(read().bitrate,Infinity);
  assert(sample(55));assert.deepEqual(read(),{height:0,fps:60,bitrate:1600000});
  assert.equal(q.limits('motion','1',false).bitrate,Infinity);
  sample(7);assert.equal(read().bitrate,1600000);
  assert(sample(7));assert.equal(read().bitrate,Infinity);
  for(const reset of [{pairId:'b'},{gameTrack:null},{gameTrack:{}},{active:0,video:[]}]){
    sample(0);sample(60);sample(60);assert.equal(read().bitrate,1600000);
    sample(60,reset);assert.equal(read().bitrate,Infinity);
  }
  for(const ms of [null,NaN,0,45,2,47,3])sample(ms);
  assert.equal(read().bitrate,Infinity);
});

test('a clean low-rate probe never forces an original-size game keyframe at the floor',()=>{
  const q=new LinkQuality();
  q.level=0;q.shapeRelaxed=true;
  const game=()=>q.limits('motion','1',true);
  assert.deepEqual(game(),{height:540,fps:30,bitrate:430000});
  assert.equal(q.limits('motion','1',false).height,0);
  q.level=1;assert.deepEqual(game(),{height:720,fps:40,bitrate:740000});
  q.level=4;assert.deepEqual(game(),{height:0,fps:60,bitrate:Infinity});
});

test('ignore a rejected trial, restore hardware on later CPU pressure or a second viewer, never swap a replaced track',async()=>{
  for(const mode of ['reject','ignore','cpu','joined','replaced']){
    const codecs=['VP8','H264'].map(name=>({mimeType:'video/'+name,clockRate:90000}));
    let now=0,writes=0,params={codecs,encodings:[{maxFramerate:60}]};
    const sender={track:{kind:'video',readyState:'live'},getParameters:()=>structuredClone(params),
      async setParameters(p){
        writes++;
        if(writes===2&&mode==='reject')throw Error('rejected');
        if(writes!==2||mode!=='ignore')params=structuredClone(p);
      }};
    const mgr=new ScreenSenderCodec({decision:async()=>({codec:codecs[1]})},{clock:()=>now});
    await mgr.update(sender,sender.track,{width:1920,height:1080,fps:60,bitrate:8e6});
    const tick=async p=>{now=p.now;await mgr.reviewGame(sender,p,()=>true);};
    await tick(point(0));
    if(mode==='replaced')sender.track={kind:'video',readyState:'live'};
    await tick(point(2000));
    for(const time of [4000,6000,8000])await tick(point(time,'VP8',25));
    if(mode==='cpu'||mode==='joined'){
      assert(sameCodec(params.encodings[0].codec,codecs[0]));
      for(const time of [10000,12000]){
        const sample=point(time,'VP8',25);
        if(mode==='cpu')sample.video.reason='cpu';
        else sample.eligible=false;
        await tick(sample);
      }
    }
    assert(sameCodec(params.encodings[0].codec,codecs[1]));
    assert.equal(writes,mode==='replaced'?1:3);
  }
});

test('one severely stalled game interval with real network pressure uses the existing recovery ladder',()=>{
  const read=(changes={},row={},samples={})=>{
    const q=new LinkQuality();
    const pipeline={seconds:2,captureFps:59,encodedFps:3,sendQueueMs:53,...samples};
    q.sample({available:2400000,rttMs:60,active:1,gameTrack:{},pairId:'a',activeMids:['1'],
      video:[{mid:'1',fps:3,sourceFps:59,reason:'none',fractionLost:0,pipeline,...row}],...changes});
    return q.limits('motion','1',true).height;
  };
  assert.equal(read(),900);
  assert.equal(read({gameTrack:null}),0);
  assert.equal(read({available:0}),0);
  assert.equal(read({},{reason:'cpu'}),0);
  for(const sample of [{seconds:9},{encodedFps:30},{captureFps:3},{sendQueueMs:2},{encodedFps:null}])
    assert.equal(read({},{},sample),0);
});

test('direct-only cadence guard needs both actual motion and network pressure on the same connection',()=>{
  const read=(changes={},row={},samples={})=>{
    const q=new LinkQuality(),track={};
    const pipeline={seconds:2,captureFps:59,encodedFps:18,sendQueueMs:40,...samples};
    for(let i=0;i<2;i++)q.sample({available:1600000,rttMs:110,active:1,gameTrack:track,directGame:true,
      pairId:'a',activeMids:['0'],video:[{mid:'0',fps:18,sourceFps:59,fpsLimit:60,reason:'none',fractionLost:0,pipeline,...row}],...changes});
    return q.limits('motion','0',true).height;
  };
  assert.equal(read(),720);
  for(const other of [{directGame:false},{available:0},{gameTrack:null},{active:2}])assert.equal(read(other),0);
  assert.equal(read({},{reason:'cpu'}),0);
  assert.equal(read({},{fpsLimit:25}),0);
  assert.equal(read({},{mbps:1.15,fractionLost:.012},{sendQueueMs:14}),720);
  assert.equal(read({},{mbps:.1,fractionLost:.012},{sendQueueMs:14}),0);
  assert.equal(read({},{mbps:1.15,fractionLost:0},{sendQueueMs:14}),0);
  for(const sample of [{seconds:5},{captureFps:19},{encodedFps:55},{encodedFps:null},{sendQueueMs:0},{sendQueueMs:null}])
    assert.equal(read({},{},sample),0);
});

test('direct play holds geometry while the old rate still fills its path and recovers after capacity returns',()=>{
  const q=new LinkQuality(),track={};
  const frame=(available,fps,queue,loss,mbps)=>{
    const pipeline={seconds:2,captureFps:60,encodedFps:fps,sendQueueMs:queue};
    q.sample({available,rttMs:110,active:1,gameTrack:track,directGame:true,
      pairId:'a',activeMids:['0'],video:[{mid:'0',fps,sourceFps:60,mbps,fpsLimit:q.limits('motion','0',true).fps,
        reason:'none',fractionLost:loss,pipeline}]});
  };
  frame(1600000,5,85,.01,1.3);
  assert.equal(q.limits('motion','0',true).height,720);
  for(let i=0;i<8;i++)frame(1300000,39,12,.012,.82);
  assert.equal(q.limits('motion','0',true).height,720);
  for(let i=0;i<3;i++)frame(12500000,40,4,0,.8);
  assert.equal(q.limits('motion','0',true).height,0);
});

test('direct play probes bitrate before sending a larger keyframe without measured headroom',()=>{
  const q=new LinkQuality(),track={};
  const frame=(available,fps,queue,loss,route='first')=>{
    const pipeline={seconds:2,captureFps:60,encodedFps:fps,sendQueueMs:queue};
    q.sample({available,rttMs:100,active:1,gameTrack:track,directGame:true,
      pairId:route,activeMids:['0'],video:[{mid:'0',fps,sourceFps:60,mbps:.72,fpsLimit:q.limits('motion','0',true).fps,
        reason:'none',fractionLost:loss,pipeline}]});
    return q.limits('motion','0',true);
  };
  const low=frame(1600000,5,85,.01);
  assert.deepEqual(low,{height:720,fps:40,bitrate:740000});
  for(let i=0;i<2;i++)assert.deepEqual(frame(1600000,40,4,0),low);
  const probe=frame(1600000,40,4,0);
  assert.deepEqual(probe,{height:720,fps:40,bitrate:1550000});
  assert.deepEqual(frame(1600000,15,67,.05),low);
  for(let i=0;i<3;i++)frame(1600000,40,2,0);
  assert.deepEqual(q.limits('motion','0',true),probe);
  assert.deepEqual(frame(1600000,40,2,0,'second'),low);
  for(let i=0;i<7;i++)frame(1600000,40,2,0,'second');
  assert.equal(q.limits('motion','0',true).height,900);
});

test('direct play returns to normal one-step probes after the path drains even with a capped estimate',()=>{
  const q=new LinkQuality(),track={};
  const frame=(rttMs,fps,queue)=>{
    const pipeline={seconds:2,captureFps:60,encodedFps:fps,sendQueueMs:queue};
    q.sample({available:1450000,rttMs,active:1,gameTrack:track,directGame:true,
      pairId:'a',activeMids:['0'],video:[{mid:'0',fps,sourceFps:60,mbps:.72,fpsLimit:q.limits('motion','0',true).fps,
        reason:'none',fractionLost:0,pipeline}]});
  };
  frame(115,6,90);
  assert.equal(q.limits('motion','0',true).height,720);
  for(const height of [900,1080,0]){
    for(let i=0;i<3;i++)frame(5,60,3);
    assert.equal(q.limits('motion','0',true).height,height);
  }
});

function limitedDirect(){
  const q=new LinkQuality(),track={};
  function next({rtt=1,fps=24,loss=0,reason='bandwidth',queue=0,available=1498000,
    source=40,route='initial',directGame=true,mbps=.71}={}){
    const pipeline={seconds:2,captureFps:source,encodedFps:fps,sendQueueMs:queue};
    q.sample({available,rttMs:rtt,active:1,gameTrack:track,directGame,pairId:route,activeMids:['0'],
      video:[{mid:'0',fps,sourceFps:source,mbps,fpsLimit:q.limits('motion','0',true).fps,reason,fractionLost:loss,pipeline}]});
    return q.limits('motion','0',true);
  }
  const cap=next({rtt:130,fps:4,queue:90,source:60});
  assert.equal(cap.height,720);
  return {q,track,next,cap};
}
test('a drained direct path can probe rate when the cap itself prevents recovering cadence',()=>{
  const {next,cap}=limitedDirect();
  assert.deepEqual(next(),cap);
  const relief=next();
  assert.equal(relief.height,720);assert.equal(relief.fps,40);
  assert(relief.bitrate>cap.bitrate&&relief.bitrate<=1550000);
  assert.deepEqual(next(),relief);
  assert.deepEqual(next({queue:80,loss:.007}),cap,'return immediately to old rate under pressure');
  for(let i=0;i<2;i++)next();
  assert.equal(next({available:16000000,fps:40,reason:'none'}).height,720);
  assert.equal(next({available:16000000,fps:40,reason:'none'}).height,0);
});
test('a lone sample, missing feedback, a VPN hop or a blocked encoder cannot authorize the recovery probe',()=>{
  for(const sample of [{queue:48},{rtt:115},{loss:null},{loss:.011},{route:'vpn'},{reason:'cpu'},
    {fps:0},{source:5},{available:800000},{available:null},{directGame:false}]){
    const {next,cap}=limitedDirect();
    next();next(sample);
    const last=next();
    assert.deepEqual(last,cap,JSON.stringify(sample));
  }
  const {q,track,next,cap}=limitedDirect();
  next();q.sample({active:1,activeMids:['0'],directGame:true,gameTrack:track,video:[]});
  assert.deepEqual(next(),cap);
});
test('only consecutive fresh clean reports on a drained path accelerate the lower direct tiers',()=>{
  const {next}=limitedDirect();
  const healthy={fps:40,reason:'none'};
  assert.equal(next(healthy).height,720);
  assert.equal(next(healthy).height,900);
  const faster={...healthy,source:50,fps:50};
  assert.equal(next(faster).height,900);
  assert.equal(next(faster).height,1080);
  for(let i=0;i<2;i++)assert.equal(next({...healthy,source:60,fps:60}).height,1080);
  assert.equal(next({...healthy,source:60,fps:60}).height,0);
});

test('a late RTT rise during congestion counts even if the first loss arrived before the RTT sample',()=>{
  const q=new LinkQuality(),track={};
  const frame=(rttMs,fps,queue,loss,available=1498000,source=40)=>{
    const pipeline={seconds:2,captureFps:source,encodedFps:fps,sendQueueMs:queue};
    q.sample({available,rttMs,active:1,gameTrack:track,directGame:true,
      pairId:'a',activeMids:['0'],video:[{mid:'0',fps,sourceFps:source,mbps:.72,fpsLimit:q.limits('motion','0',true).fps,
        reason:'bandwidth',fractionLost:loss,pipeline}]});
    return q.limits('motion','0',true);
  };
  const low=frame(1,9,180,.32,1498000,60);
  assert.equal(low.height,720);
  frame(130,20,115,.07);
  assert.deepEqual(frame(1,27,2,0),low);
  assert(q.checkingRecovery);
  assert.deepEqual(frame(1,27,2,0),{height:720,fps:40,bitrate:1550000});
});

test('first signs of a drained direct path do not spend a larger keyframe on stale samples',()=>{
  const {next}=limitedDirect();
  const low=next({rtt:122,source:40,fps:6,queue:150,available:596000,loss:.22});
  assert.equal(low.height,540);
  const congested={source:30,fps:21,available:611000,mbps:.4,rtt:112};
  for(let i=0;i<3;i++)next(congested);
  assert.deepEqual(next({...congested,rtt:1}),low);
  const healthy={...congested,rtt:1,available:935000};
  assert.deepEqual(next(healthy),low);
  const probe=next(healthy);
  assert.equal(probe.height,540);
  assert.equal(probe.bitrate,740000);
  assert.equal(next({...healthy,queue:133}).bitrate,430000);
});

test('a rapid rate collapse with overshoot and queue buildup is paced before the next RTCP sample',()=>{
  const read=(change={},row={},pipeline={})=>{
    const q=new LinkQuality(),track={};
    const sample=(available,queue,extra={},overrides={},fields={})=>{
      const v={mid:'0',sourceFps:60,fps:46,reason:'none',fractionLost:null,mbps:4.7,...overrides,
        pipeline:{seconds:1,captureFps:60,encodedFps:46,sendQueueMs:queue,...fields}};
      q.sample({available,active:1,activeMids:['0'],gameTrack:track,pairId:'stable',rttMs:4,video:[v],...extra});
      return q.limits('motion','0',true);
    };
    sample(8e6,4);sample(6e6,5);
    const cap=sample(2.7e6,31,change,row,pipeline);
    assert.equal(q.limits('motion','0',false).bitrate,Infinity);
    sample(8e6,3);assert.equal(sample(8e6,3).bitrate,Infinity);
    return cap;
  };
  assert.deepEqual(read(),{height:0,fps:60,bitrate:2100000});
  for(const other of [{pairId:'new'},{available:5e6},{active:2},{gameTrack:{}},{available:null},{gameTrack:null}])
    assert.equal(read(other).bitrate,Infinity);
  for(const row of [{reason:'cpu'},{mbps:.4},{mbps:null}])assert.equal(read({},row).bitrate,Infinity);
  for(const pipeline of [{encodedFps:0},{captureFps:3},{sendQueueMs:12},{seconds:7}])
    assert.equal(read({},{},pipeline).bitrate,Infinity);
});

test('a direct capacity cliff drains on the first overloaded interval without an intermediate resize',()=>{
  const gameTrack={};
  function exercise(extra={},row={},pipeline={},gap=false){
    const q=new LinkQuality();
    const sample=(available,fps,queue,mbps,override={},fields={},timing={})=>{
      q.sample({available,active:1,activeMids:['0'],gameTrack,pairId:'stable',directGame:true,rttMs:65,
        video:[{mid:'0',height:1080,fps,sourceFps:60,mbps,reason:'none',fractionLost:null,...fields,
          pipeline:{seconds:1,captureFps:60,encodedFps:fps,sendQueueMs:queue,...timing}}],...override});
      return q.limits('motion','0',true);
    };
    sample(8e6,60,4,5.4);
    if(gap)q.sample({active:1,gameTrack,directGame:true,pairId:'stable',video:[]});
    const limit=sample(1.6e6,23,94,3.8,extra,row,pipeline);
    for(let i=0;i<3;i++)sample(20e6,60,4,4,{}, {fractionLost:0});
    assert.deepEqual(q.limits('motion','0',true),{height:0,fps:60,bitrate:Infinity});
    return limit;
  }
  const cap={height:720,fps:40,bitrate:740000};
  assert.deepEqual(exercise(),cap);
  assert.deepEqual(exercise({available:2.7e6},{targetBitrate:910000}),cap);
  // A fresh loss burst can precede the queue. Require the concurrent RTT
  // spike, fresh route history, measured overshoot and a lower target.
  const burst={fractionLost:.28,targetBitrate:630000};
  const drop={available:2.7e6,rttMs:219};
  assert.equal(exercise(drop,burst,{sendQueueMs:26}).height,720);
  assert.equal(exercise({...drop,available:8e5},burst,{sendQueueMs:26}).height,540);
  for(const change of [{rttMs:65},{pairId:'different'},{directGame:false}])
    assert.equal(exercise({...drop,...change},burst,{sendQueueMs:26}).height,900);
  assert.equal(exercise(drop,{...burst,mbps:.1},{sendQueueMs:26}).height,900);
  for(const targetBitrate of [null,0,1800000,Infinity])
    assert.equal(exercise({available:2.7e6},{targetBitrate}).height,900);
  for(const change of [{pairId:'new'},{gameTrack:{}},{available:5e6},{directGame:false},{available:null}])
    assert.equal(exercise(change).height,0);
  for(const row of [{reason:'cpu'},{height:720},{mbps:.4},{mbps:null},{fpsLimit:30}])
    assert.equal(exercise({},row).height,0);
  for(const pipeline of [{encodedFps:55},{captureFps:3},{sendQueueMs:41},{seconds:7}])
    assert.equal(exercise({},{},pipeline).height,0);
  assert.equal(exercise({},{},{},true).height,0);
});

test('one stalled resize keyframe does not force an immediate second keyframe on the same game sender',()=>{
  const run=(opts={})=>{
    const q=new LinkQuality(),track={};
    function sample(available,height,overrides={},pipeline={}){
      q.sample({available,active:1,activeMids:['0'],gameTrack:track,pairId:'direct',rttMs:135,directGame:true,
        video:[{mid:'0',sourceFps:60,fps:3,height,reason:'none',fractionLost:.18,
          pipeline:{seconds:1,captureFps:60,encodedFps:3,sendQueueMs:121,keyFrames:1,...pipeline}}],...overrides});
      return q.limits('motion','0',true).height;
    }
    assert.equal(sample(2.7e6,1440),900);
    if(opts.gap)q.sample({active:1,activeMids:['0'],gameTrack:track,pairId:'direct',directGame:true,video:[]});
    const second=sample(1.4e6,opts.height??900,opts.change,opts.pipeline);
    if(second===900)assert.equal(sample(1.4e6,900),720);
    return second;
  };
  assert.equal(run(),900);
  for(const change of [{pairId:'new'},{gameTrack:{}},{directGame:false}])assert.equal(run({change}),720);
  for(const pipeline of [{keyFrames:0},{seconds:3},{encodedFps:23}])assert.equal(run({pipeline}),720);
  assert.equal(run({height:1440}),720);assert.equal(run({gap:true}),720);
});

test('a continuing overshoot holds the temporary rate limit after the drop, even with no fresh RTCP',()=>{
  const q=new LinkQuality(),track={};
  const frame=(available,sendQueueMs,mbps=4.7)=>{
    const video=[{mid:'0',fps:46,sourceFps:60,mbps,fractionLost:null,reason:'none',
      pipeline:{seconds:1,captureFps:60,encodedFps:46,sendQueueMs}}];
    q.sample({available,video,rttMs:4,active:1,activeMids:['0'],gameTrack:track,directGame:true,pairId:'lane'});
    return q.limits('motion','0',true).bitrate;
  };
  frame(8e6,4);frame(6e6,5);
  for(const ms of [31,55,70])assert.equal(frame(2.7e6,ms),2100000);
  assert.equal(frame(2.7e6,11,1.9),2100000);
  assert.equal(frame(2.7e6,4,1.9),Infinity);
  for(const ms of [31,55,70])assert.equal(frame(2.7e6,ms),Infinity);
});

test('underfilled 720p on a moving source does not buy a 900p keyframe by counting slow intervals as recovery',()=>{
  const {next,cap}=limitedDirect();
  const poor={rtt:120,source:40,queue:3,reason:'none',loss:0};
  for(let n=0;n<3;n++){
    for(const [fps,available,mbps] of [[16,400000,.286],[20,400000,.304],[26,668000,.45],[26,828000,.5]]){
      assert.deepEqual(next({...poor,fps,available,mbps}),cap);
    }
  }
  const clean={...poor,rtt:2,fps:40,available:18000000,mbps:.72};
  assert.equal(next(clean).height,720);
  assert.equal(next(clean).height,0,'fresh capacity and cadence restore the original size');
});

test('a saturated direct path can drain after small repeated losses even if its local queue stayed empty',()=>{
  function exercise(change={},recover={}){
    const q=new LinkQuality(),track={};
    const send=(available,rttMs,fps,queue,loss,mbps,override={})=>{
      const source=q.level===4?60:50;
      const pipeline={seconds:1,captureFps:source,encodedFps:fps,sendQueueMs:queue};
      const v={mid:'0',height:q.level===4?1440:900,sourceFps:source,fps,reason:'none',fractionLost:loss,mbps,pipeline};
      q.sample({available,rttMs,active:1,gameTrack:track,directGame:true,
        pairId:'a',activeMids:['0'],video:[v],...override});
      return q.limits('motion','0',true).height;
    };
    assert.equal(send(1982000,1,13,100,0,1.03),0);
    assert.equal(send(1991000,1,21,68,0,1.48),900);
    // Capacity drop from a real capture. RTT alone, a distant route,
    // a quiet source or an isolated loss cannot spend a larger keyframe.
    assert.equal(send(1574000,141,23,6,.008,1,change),900);
    assert.equal(send(1574000,141,48,7,.012,1.34),900);
    assert.equal(send(1528000,1,45,1,0,1.2,recover),900);
    return send(1620000,1,45,8,0,1.15);
  }
  assert.equal(exercise(),1080);
  for(const bad of [{rttMs:4},{directGame:false},{available:5000000},{video:[]}]){
    assert.equal(exercise(bad),900);
  }
  for(const bad of [{pairId:'b'},{rttMs:146},{video:[]},{receiverPressure:true}])
    assert.equal(exercise({},bad),900);
});
