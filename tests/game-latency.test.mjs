import test from 'node:test';
import assert from 'node:assert/strict';
import {acceptsReport,gameReport,GameLatency} from '../src/renderer/game-latency.mjs';
import {ScreenSenderCodec,sameCodec} from '../src/renderer/stream-codec.mjs';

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
test('actual sender parameters are read back, ceilings retained, stall recovery works after keeping the trial',async()=>{
  for(const keep of [false,true]){
    const codecs=['VP8','H264'].map(name=>({mimeType:'video/'+name,clockRate:90000}));
    let now=0,writes=0,params={codecs,encodings:[{maxBitrate:8e6,scaleResolutionDownBy:1,maxFramerate:60}]};
    const sender={track:{kind:'video',readyState:'live'},getParameters:()=>structuredClone(params),
      setParameters:async p=>{writes++;params=structuredClone(p);}};
    const mgr=new ScreenSenderCodec({decision:async()=>({codec:codecs[1]})},{clock:()=>now});
    const track=sender.track;
    await mgr.update(sender,track,{width:2560,height:1440,fps:60,bitrate:8e6});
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
    await mgr.update(sender,sender.track,{width:2560,height:1440,fps:60,bitrate:8e6});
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
