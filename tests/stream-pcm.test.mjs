import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code=fs.readFileSync(new URL('../src/renderer/stream-pcm.mjs',import.meta.url),'utf8');

// Virtual clock model, no real device or renderer. The native producer runs
// independently at (48000 + drift) samples/s in 480-frame packets. Each IPC
// request/response takes time and at most one read is pending, as in production.
// The main-side cap is the same 30 ms of fresh stereo frames as ProtectedAudio.
function simulate({seconds,driftPpm=0,replyMs=()=>1,packetMs=()=>10,measureAfterMs=1000}){
  const capacity=1440,pendingCapacity=3840,quantum=128,rate=1+driftPpm/1e6;
  let packetIndex=0,packetLength=packetMs(0,packetIndex),packetFrames=packetLength*48;
  let time=0,nextNative=packetLength/rate,nextRender=0;
  let nextRequest=Infinity,nextReply=Infinity,waiting=false,queued=0,retained=0,requests=0;
  let generated=0,nativeDropped=0,rendered=0,starved=0,lastPeak=0,processor;
  const underrunTimes=[];
  const pushAudio=()=>{
    retained=queued;queued=0;waiting=false;nextReply=time+replyMs(requests,time);
  };
  const port={postMessage(){
    assert(!waiting&&nextRequest===Infinity&&nextReply===Infinity,'Overlapping PCM reads');
    requests++;nextRequest=time+.5;
  }};
  const scope={registerProcessor:(_,Class)=>{processor=new Class();},
    AudioWorkletProcessor:class{constructor(){this.port=port;}},Int16Array};
  vm.runInNewContext(code,scope);
  const left=new Float32Array(quantum),right=new Float32Array(quantum);
  while(time<seconds*1000){
    time=Math.min(nextNative,nextRequest,nextReply,nextRender);
    if(time>=seconds*1000)break;
    if(time===nextNative){
      generated+=packetFrames;queued+=packetFrames;
      const limit=waiting?pendingCapacity:capacity;
      nativeDropped+=Math.max(0,queued-limit);queued=Math.min(limit,queued);
      packetLength=packetMs(time,++packetIndex);packetFrames=packetLength*48;
      nextNative+=packetLength/rate;
      if(waiting)pushAudio();
    }
    if(time===nextRequest){
      nextRequest=Infinity;
      if(queued)pushAudio();else waiting=true;
    }
    if(time===nextReply){
      nextReply=Infinity;
      const block=new Int16Array(retained*2);
      for(let i=0;i<block.length;i+=2){block[i]=16384;block[i+1]=-16384;}
      port.onmessage({data:new Uint8Array(block.buffer)});
    }
    if(time===nextRender){
      const previousUnderruns=processor.underruns,before=processor.size/96,correction=processor.correction;
      left.fill(0);right.fill(0);processor.process([],[[left,right]]);nextRender+=quantum/48;
      if(processor.underruns!==previousUnderruns&&underrunTimes.length<20)underrunTimes.push({time:Math.round(time),before,correction});
      rendered+=quantum;
      if(time>measureAfterMs)for(let i=0;i<quantum;i++){
        assert(right[i]===-left[i],'Stereo continuity');
        if(left[i]<.45)starved++;
      }
      lastPeak=Math.max(lastPeak,processor.size/2);
    }
  }
  return {generated,rendered,nativeDropped,workletDropped:processor.discardedFrames,
    underruns:processor.underruns,starved,starvedFrames:processor.starvedFrames,lastPeak,requests,
    clockCorrectionPpm:Math.round((processor.correction||0)*1e6),
    targetMs:processor.targetFrames/48,capMs:processor.capFrames/48,lastQueueMs:processor.size/96,underrunTimes};
}

test('continuous 10 ms source tolerates periodic 18 ms IPC responses without repeated PCM starvation',t=>{
  const result=simulate({seconds:30,replyMs:n=>n%5===0?18:1});
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.underruns,0,JSON.stringify(result));
  assert.equal(result.starved,0,JSON.stringify(result));
  assert.equal(result.nativeDropped,0,JSON.stringify(result));
  assert.equal(result.workletDropped,0,JSON.stringify(result));
  assert(result.lastPeak<=1920);
});

test('two-minute producer drift is compensated in either direction without periodic sample gaps or stale buildup',t=>{
  for(const driftPpm of [-1000,1000,-3000,3000]){
    const result=simulate({seconds:120,driftPpm});
    t.diagnostic(JSON.stringify({driftPpm,...result}));
    assert.equal(result.underruns,0,JSON.stringify({driftPpm,...result}));
    assert.equal(result.starved,0,JSON.stringify({driftPpm,...result}));
    assert.equal(result.nativeDropped+result.workletDropped,0,JSON.stringify({driftPpm,...result}));
    assert(result.lastPeak<=1920);
    assert(Math.abs(result.clockCorrectionPpm)<=3000&&Math.sign(result.clockCorrectionPpm)===Math.sign(driftPpm));
  }
});

test('a hard IPC stall remains bounded and is reported as real missing PCM time',t=>{
  const result=simulate({seconds:8,replyMs:n=>n===200?120:1});
  t.diagnostic(JSON.stringify(result));
  assert(result.underruns===1,JSON.stringify(result));
  assert(result.starvedFrames>=3200,JSON.stringify(result));
  assert(result.starvedFrames<5800,JSON.stringify(result));
  assert(result.nativeDropped>0,JSON.stringify(result));
  assert(result.lastPeak<=1920);
  assert.equal(result.targetMs,24,'one stall does not permanently increase the reservoir');
});

test('repeated pending 50–70 ms source batches are absorbed without repeated missing audio after adaptation',t=>{
  const result=simulate({seconds:30,packetMs:(_time,index)=>[50,70,50,60][index%4],measureAfterMs:2000});
  t.diagnostic(JSON.stringify(result));
  assert(result.underruns<=3,JSON.stringify(result));
  assert.equal(result.starved,0,JSON.stringify(result));
  assert.equal(result.nativeDropped,0,JSON.stringify(result));
  assert(result.workletDropped<=1920,JSON.stringify(result));
  assert(result.targetMs>=60 && result.targetMs<=80);
  assert(result.lastPeak<=4608);
});

test('after bursts stop, the reservoir sheds delay gradually and returns to normal without further starved samples',t=>{
  const result=simulate({seconds:65,packetMs:(time,index)=>time>=3000&&time<11000?[50,70,50,60][index%4]:10,measureAfterMs:13000});
  t.diagnostic(JSON.stringify(result));
  assert.equal(result.starved,0,JSON.stringify(result));
  assert(result.underruns<=3,JSON.stringify(result));
  assert.equal(result.targetMs,24);assert.equal(result.capMs,40);
  assert(result.lastQueueMs<=40);
});

test('bounded correction interpolates stereo sample time, rather than dropping or repeating a whole PCM packet',()=>{
  for(const correction of [-.003,.003]){
    let processor;
    const port={postMessage(){}},scope={registerProcessor:(_,Class)=>{processor=new Class();},
      AudioWorkletProcessor:class{constructor(){this.port=port;}},Int16Array};
    vm.runInNewContext(code,scope);
    // The sample value encodes its original position, so every interpolation
    // step remains visible. Stay far from the limiter or integer saturation.
    const input=new Int16Array(1920*2);
    for(let i=0;i<1920;i++){input[2*i]=i*8;input[2*i+1]=-i*8;}
    port.onmessage({data:new Uint8Array(input.buffer)});
    processor.correction=correction;
    const left=new Float32Array(128),right=new Float32Array(128);
    for(let offset=0;offset<1024;offset+=128){
      processor.process([],[[left,right]]);
      for(let i=0;i<128;i++)if(offset+i>=128){
        const expected=(offset+i)*(1+correction)*8;
        assert(Math.abs(left[i]*32768-expected)<.001,'Fractional source position');
        assert(right[i]===-left[i],'Both channels share one source clock');
      }
    }
    assert.equal(processor.underruns,0);assert.equal(processor.discardedFrames,0);
  }
});
