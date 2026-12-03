import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const code=fs.readFileSync(new URL('../src/renderer/stream-pcm.mjs',import.meta.url),'utf8');
// Compile the checked-in worklet as an ordinary function with its two host
// bindings. This keeps local test classes isolated without cross-realm proxy
// overhead during millions of virtual audio quanta.
const definePCM=vm.compileFunction(code,['registerProcessor','AudioWorkletProcessor']);
function pcmClass(portFactory){
  let PCM;
  definePCM((_,Class)=>{PCM=Class;},class{constructor(){this.port=portFactory();}});
  return PCM;
}
const makePCM=port=>new (pcmClass(()=>port))();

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
  processor=makePCM(port);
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
    const processor=makePCM({postMessage(){}});
    // The sample value encodes its original position, so every interpolation
    // step remains visible. Stay far from the limiter or integer saturation.
    const input=new Int16Array(1920*2);
    for(let i=0;i<1920;i++){input[2*i]=i*8;input[2*i+1]=-i*8;}
    processor.port.onmessage({data:new Uint8Array(input.buffer)});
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

// Longer virtual-time trace. Packet clocks, IPC and the 128-frame/48kHz audio
// renderer advance independently. A stereo ramp encodes the actual capture
// frame position, so we can detect both quiet samples and whole-packet jumps in
// the output, and measure its age rather than inferring latency from queue size.
// This models ProtectedAudio's bounded queue and 80 ms empty read timeout; it is
// not a Windows/WASAPI or a real-time renderer latency measurement.
function soakTrace(seconds){
  const phases=[
    {name:'warm',end:60_000,ppm:1000},
    {name:'ipc',end:120_000,ppm:1000,ipc:true},
    {name:'bursts',end:180_000,ppm:1500,burst:true},
    {name:'recovered',end:250_000,ppm:500},
    {name:'silent-pcm',end:280_000,ppm:-1000,mode:'silent'},
    {name:'no-data',end:310_000,ppm:-1000,mode:'paused'},
    {name:'resumed',end:370_000,ppm:-1500},
    {name:'mixed',end:430_000,ppm:-2000,mixed:true,ipc:true},
    {name:'steady',end:seconds*1000,ppm:-1500}
  ];
  for(let i=0;i<phases.length;i++)phases[i].start=i?phases[i-1].end:0;
  const phaseAt=t=>phases.find(p=>t<p.end)??phases.at(-1);
  const stats=new Map(phases.map(p=>[p.name,{audibleFrames:0,quietFrames:0,unexpectedJumps:0,
    stereoMismatch:0,ageCount:0,ageSumMs:0,maxAgeMs:0,starvedFrames:0,underruns:0,
    nativeDroppedFrames:0,workletDroppedFrames:0,maxQueueMs:0,firstAudibleMs:null,endTargetMs:null,endCapMs:null,
    endQueueMs:null,endCorrectionPpm:null}]));
  const finalMinute={ageCount:0,ageSumMs:0,maxAgeMs:0};
  const period=16000,offset=8000,quantum=128,stalls=[75_000,96_000,391_000,410_000];
  let stallIndex=0,sourceFrame=0,nativeDropped=0,packets=0,requests=0,emptyReplies=0;
  let time=0,lastNativeTime=0,nextNative=0,packetFrames=0,packetRate=1,nextRender=0;
  let nextRequest=Infinity,nextReply=Infinity,nextTimeout=Infinity,waiting=false;
  let queued=[],queuedFrames=0,retained=[],retainedFrames=0,processor;
  let peakNative=0,peakInflight=0,peakWorklet=0;const stallTimes=[];
  const schedulePacket=()=>{
    const phase=phaseAt(time);
    const length=phase.burst||phase.mixed&&(time-phase.start)%15_000<2_000?[50,70,50,60][packets%4]:10;
    packetFrames=length*48;packetRate=1+phase.ppm/1e6;
    nextNative=time+length/packetRate;
  };
  schedulePacket();
  const pushAudio=()=>{
    retained=queued;retainedFrames=queuedFrames;queued=[];queuedFrames=0;
    waiting=false;nextTimeout=Infinity;
    let delay=phaseAt(time).ipc&&requests%7===0?18:1+requests%3;
    if(stallIndex<stalls.length&&time>=stalls[stallIndex]){
      delay=120;stallTimes.push(Math.round(time));stallIndex++;
    }
    if(!retainedFrames)emptyReplies++;
    peakInflight=Math.max(peakInflight,retainedFrames);nextReply=time+delay;
  };
  const port={postMessage(){
    assert(!waiting&&nextRequest===Infinity&&nextReply===Infinity,'Only one protected PCM read may be pending');
    requests++;nextRequest=time+.5;
  }};
  processor=makePCM(port);
  const left=new Float32Array(quantum),right=new Float32Array(quantum);
  let previousProbe=null;
  while(time<seconds*1000){
    time=Math.min(nextNative,nextRequest,nextReply,nextTimeout,nextRender);
    if(time>=seconds*1000)break;
    const phase=phaseAt(time),s=stats.get(phase.name);
    if(time===nextNative){
      // The logical source clock continues through intentional inactivity, but
      // a paused source supplies no bytes. Explicit silent WASAPI packets are
      // separate and contain normal-sized blocks of zeros.
      if(phase.mode!=='paused'){
        queued.push({first:sourceFrame,frames:packetFrames,silent:phase.mode==='silent'});
        queuedFrames+=packetFrames;
        let drop=Math.max(0,queuedFrames-(waiting?3840:1440));nativeDropped+=drop;queuedFrames-=drop;
        s.nativeDroppedFrames+=drop;
        while(drop){
          const first=queued[0],count=Math.min(first.frames,drop);
          first.frames-=count;first.first+=count;drop-=count;if(!first.frames)queued.shift();
        }
        peakNative=Math.max(peakNative,queuedFrames);
      }
      sourceFrame+=packetFrames;lastNativeTime=time;packets++;schedulePacket();
      if(waiting&&queuedFrames)pushAudio();
    }
    if(time===nextRequest){
      nextRequest=Infinity;
      if(queuedFrames)pushAudio();else{waiting=true;nextTimeout=time+80;}
    }
    if(time===nextTimeout)pushAudio();
    if(time===nextReply){
      nextReply=Infinity;
      const block=new Int16Array(retainedFrames*2);let index=0;
      for(const chunk of retained)for(let i=0;i<chunk.frames;i++){
        // Continuous triangle rather than a saw with a discontinuity. A
        // band-limited filter legitimately rings at an artificial saw jump.
        const pos=(chunk.first+i)%period;
        const value=chunk.silent?0:offset+Math.min(pos,period-pos);
        block[index++]=value;block[index++]=-value;
      }
      retained=[];retainedFrames=0;
      const beforeDrop=processor.discardedFrames;
      processor.port.onmessage({data:new Uint8Array(block.buffer)});
      s.workletDroppedFrames+=processor.discardedFrames-beforeDrop;
      peakWorklet=Math.max(peakWorklet,processor.size/2);
    }
    if(time===nextRender){
      const beforeStarved=processor.starvedFrames,beforeUnderruns=processor.underruns;
      left.fill(0);right.fill(0);processor.process([],[[left,right]]);nextRender+=quantum/48;
      peakWorklet=Math.max(peakWorklet,processor.size/2);
      s.maxQueueMs=Math.max(s.maxQueueMs,processor.size/96);
      s.endTargetMs=processor.targetFrames/48;s.endCapMs=processor.capFrames/48;
      s.endQueueMs=processor.size/96;s.endCorrectionPpm=Math.round(processor.correction*1e6);
      // Ignore the intended phase boundary for waveform statistics. Native
      // packet content may straddle a phase, and startup/rebuffer fades are
      // intentional. Counters below count only the interior as well.
      const measured=time>=phase.start+2000&&time<phase.end-500;
      for(let i=0;i<quantum;i++){
        const audible=Math.abs(left[i])>.18;
        if(s.firstAudibleMs===null&&audible)s.firstAudibleMs=time-phase.start+i/48;
        if(!measured)continue;
        if(right[i]!==-left[i])s.stereoMismatch++;
        if(audible)s.audibleFrames++;else s.quietFrames++;
      }
      if(!measured){previousProbe=null;continue;}
      s.starvedFrames+=processor.starvedFrames-beforeStarved;
      s.underruns+=processor.underruns-beforeUnderruns;
      // Sample near the end of the render block, but only on the ordinary
      // ramp slope (not its wrap or a rebuffer crossfade). The 333ms marker
      // period exceeds the model's total bounded buffering + 120ms stall.
      const i=quantum-3,code=left[i]*32768-offset;
      const before=(left[i]-left[i-1])*32768,after=(left[i+1]-left[i])*32768;
      const slope=Math.abs(before)>.95&&Math.abs(before)<1.05&&Math.abs(after)>.95&&Math.abs(after)<1.05&&before*after>0;
      if(code>=0&&code<=period/2&&slope){
        const position=before>0?code:period-code;
        const currentSource=sourceFrame+(time+i/48-lastNativeTime)*48*packetRate;
        const age=((currentSource-position)%period+period)%period/(48*packetRate);
        s.ageCount++;s.ageSumMs+=age;s.maxAgeMs=Math.max(s.maxAgeMs,age);
        if(time>=seconds*1000-60_000){
          finalMinute.ageCount++;finalMinute.ageSumMs+=age;
          finalMinute.maxAgeMs=Math.max(finalMinute.maxAgeMs,age);
        }
        if(previousProbe&&previousProbe.phase===phase.name&&time-previousProbe.time<3){
          const delta=(position-previousProbe.position+period)%period;
          if(delta<126||delta>130)s.unexpectedJumps++;
        }
        previousProbe={phase:phase.name,time,position};
      }else previousProbe=null;
    }
  }
  const finishAge=s=>{
    s.meanAgeMs=s.ageCount?Math.round(s.ageSumMs/s.ageCount*100)/100:null;delete s.ageSumMs;
    s.maxAgeMs=s.ageCount?Math.round(s.maxAgeMs*100)/100:null;
  };
  for(const s of stats.values()){
    finishAge(s);
    s.maxQueueMs=Math.round(s.maxQueueMs*100)/100;
    s.endQueueMs=Math.round(s.endQueueMs*100)/100;
    if(s.firstAudibleMs!==null)s.firstAudibleMs=Math.round(s.firstAudibleMs*100)/100;
  }
  finishAge(finalMinute);
  return {seconds,requests,packets,emptyReplies,stallTimes,nativeDropped,
    workletDropped:processor.discardedFrames,underruns:processor.underruns,peakNative,peakInflight,
    peakWorklet,ringFrames:processor.samples.length/2,finalMinute,phases:Object.fromEntries(stats)};
}

test('long mixed capture trace keeps source age bounded, survives quiet/restart and returns to a low-delay steady state',t=>{
  // Ten minutes in normal tests; use 2400 to simulate the duration of the
  // field call without touching any audio device. Bound the optional runtime.
  const seconds=Number(process.env.LINK_QA_PCM_SOAK_SECONDS??600);
  assert(Number.isInteger(seconds)&&seconds>=600&&seconds<=2400);
  const result=soakTrace(seconds);t.diagnostic(JSON.stringify(result));
  assert.equal(result.stallTimes.length,4,'All scheduled stalls must actually be exercised');
  assert(result.emptyReplies>0,'No-data phase must exercise the empty native read timeout');
  assert(result.peakNative<=3840&&result.peakInflight<=3840&&result.peakWorklet<=4608);
  assert.equal(result.ringFrames,4608,'The worklet does not grow allocation with call duration');
  for(const p of Object.values(result.phases))assert.equal(p.stereoMismatch,0);
  const {warm,bursts,recovered,resumed,steady}=result.phases;
  for(const p of [warm,bursts,recovered,resumed,steady]){
    assert(p.ageCount>1000,'Must actually render continuous coded PCM');
    assert(p.maxAgeMs<120,'A healthy source must not accumulate stale PCM');
    assert.equal(p.quietFrames,0,'No quiet samples outside intentional phase transitions');
    assert.equal(p.unexpectedJumps,0,'No repeated skips or catch-up jumps outside transitions');
  }
  for(const p of [result.phases.ipc,result.phases.mixed]){
    assert(p.quietFrames>0,'Forced hard stalls must not be hidden by the measurements');
    assert(p.quietFrames/(p.quietFrames+p.audibleFrames)<.01,'Dropouts remain bounded despite forced stalls');
    assert(p.maxAgeMs<220,'Retained age is bounded even when an IPC response is held for 120 ms');
  }
  const silent=result.phases['silent-pcm'],paused=result.phases['no-data'];
  assert(silent.quietFrames>1e6&&paused.quietFrames>1e6,'Prolonged silence must really be silent');
  assert.equal(silent.audibleFrames,0);assert.equal(paused.audibleFrames,0);
  assert.equal(silent.starvedFrames,0,'Supplied silent PCM is not starvation');
  assert(paused.starvedFrames>1e6,'No-data time is distinct from supplied silent PCM');
  assert.equal(paused.underruns,0,'One continuous no-data interval must not repeatedly restart and starve');
  assert(resumed.firstAudibleMs!==null&&resumed.firstAudibleMs<150,'Audio returns with fresh samples after the source resumes');
  assert.equal(steady.quietFrames,0);assert.equal(steady.underruns,0);assert.equal(steady.unexpectedJumps,0);
  assert.equal(steady.endTargetMs,24);assert.equal(steady.endCapMs,40);assert(steady.endQueueMs<=40);
  assert(result.finalMinute.ageCount>10000&&result.finalMinute.maxAgeMs<48,
    'Late steady playback does not accumulate extra source age');
});

test('a fresh capture worklet starts without PCM retained by the previous capture session',()=>{
  const PCM=pcmClass(()=>({postMessage(){}}));
  const old=new PCM(),next=new PCM();
  const packet=value=>{
    const data=new Int16Array(1440*2);
    for(let i=0;i<data.length;i+=2){data[i]=value;data[i+1]=-value;}
    return {data:new Uint8Array(data.buffer)};
  };
  const left=new Float32Array(128),right=new Float32Array(128);
  old.port.onmessage(packet(16384));old.process([],[[left,right]]);old.process([],[[left,right]]);
  assert(left.every(value=>value>.49));
  left.fill(0);right.fill(0);next.process([],[[left,right]]);
  assert(left.every(value=>value===0)&&right.every(value=>value===0));
  assert.equal(next.starvedFrames,0);assert.equal(next.underruns,0);
  next.port.onmessage(packet(-16384));next.process([],[[left,right]]);next.process([],[[left,right]]);
  assert(left.every(value=>value<-.49)&&right.every(value=>value>.49));
  assert.equal(next.starvedFrames,0);assert.equal(next.underruns,0);
});

// Measure fidelity of the actual fractional-delay path, not only the sample
// position controller. The analytic source is a continuous quantized stereo
// sine wave at 48 kHz. Keep the fixture well away from underrun, clipping and
// SRC edge conditions; intentionally hold correction constant for <1 second.
function toneFidelity(frequency,correction){
  const processor=makePCM({postMessage(){}}),gain=10000,angle=2*Math.PI*frequency/48000,step=1+correction;
  let captured=0;
  const packet=frames=>{
    const data=new Int16Array(frames*2);
    for(let i=0;i<frames;i++){
      const sample=Math.round(gain*Math.sin(angle*captured++));
      data[i*2]=sample;data[i*2+1]=-sample;
    }
    processor.port.onmessage({data:new Uint8Array(data.buffer)});
  };
  const left=new Float32Array(128),right=new Float32Array(128);
  packet(1440);processor.correction=correction;
  let signal=0,error=0,cross=0,output=0,n=0,mismatch=0;
  let renderMs=0,maxRenderMs=0,quanta=0;
  const started=performance.now();
  for(let offset=0;offset<19200;offset+=128){
    if(processor.size/2<=1440)packet(480);
    const renderStarted=performance.now();
    processor.process([],[[left,right]]);
    const elapsed=performance.now()-renderStarted;
    renderMs+=elapsed;maxRenderMs=Math.max(maxRenderMs,elapsed);quanta++;
    for(let i=0;i<128;i++)if(offset+i>=256){
      const ideal=gain*Math.sin(angle*(offset+i)*step),actual=left[i]*32768;
      signal+=ideal**2;error+=(actual-ideal)**2;cross+=ideal*actual;output+=actual**2;n++;
      if(right[i]!==-left[i])mismatch++;
    }
  }
  return {frequency,correctionPpm:Math.round(correction*1e6),frames:n,
    snrDb:+(10*Math.log10(signal/error)).toFixed(2),gainDb:+(20*Math.log10(cross/signal)).toFixed(2),
    rmsGainDb:+(10*Math.log10(output/signal)).toFixed(2),mismatch,
    underruns:processor.underruns,dropped:processor.discardedFrames,
    meanQuantumMs:+(renderMs/quanta).toFixed(4),maxQuantumMs:+maxRenderMs.toFixed(4),
    computeMs:+(performance.now()-started).toFixed(2)};
}

test('capture clock correction preserves upper-frequency stereo fidelity',t=>{
  const results=[];
  for(const frequency of [1000,8000,12000,16000,18000])for(const correction of [-.003,.003]){
    const result=toneFidelity(frequency,correction);results.push(result);
    assert.equal(result.underruns,0);assert.equal(result.dropped,0);assert.equal(result.mismatch,0);
    assert(result.snrDb>=(frequency===1000?60:34),JSON.stringify(result));
    assert(Math.abs(result.gainDb)<.2,JSON.stringify(result));
  }
  t.diagnostic(JSON.stringify(results));
});

test('capture clock filter never uses history from before an overflow or an underrun',()=>{
  const processor=makePCM({postMessage(){}});
  const packet=(frames,value)=>{
    const block=new Int16Array(frames*2);
    for(let i=0;i<block.length;i+=2){block[i]=value;block[i+1]=-value;}
    processor.port.onmessage({data:new Uint8Array(block.buffer)});
  };
  const left=new Float32Array(128),right=new Float32Array(128);
  packet(1440,16384);processor.correction=.003;
  for(let i=0;i<4;i++)processor.process([],[[left,right]]);
  assert.equal(processor.historyCount,8);
  // >80ms input cannot extend the protected queue; discard old PCM, reset
  // the clock/history and only fade from the last rendered sample as before.
  packet(4000,-16384);
  assert(processor.discardedFrames>0);
  assert.equal(processor.historyCount,0);assert.equal(processor.phase,0);
  processor.correction=.003;
  processor.process([],[[left,right]]);processor.process([],[[left,right]]);
  assert(left.every(value=>Math.abs(value+.5)<1e-6));
  assert(right.every(value=>Math.abs(value-.5)<1e-6));
  // Drain the reservoir and let the existing short fade finish.
  for(let i=0;i<26;i++){
    left.fill(0);right.fill(0);processor.process([],[[left,right]]);
  }
  assert.equal(processor.historyCount,0);assert.equal(processor.phase,0);assert(processor.underruns>0);
  packet(1440,0);processor.correction=-.003;
  processor.process([],[[left,right]]);processor.process([],[[left,right]]);
  assert(left.every(value=>value===0)&&right.every(value=>value===0));
});
