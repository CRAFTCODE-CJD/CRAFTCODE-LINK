import test from 'node:test';
import assert from 'node:assert/strict';
import {CpuAdaptation,cadence} from '../src/renderer/cpu-adaptation.mjs';

const busy={mid:'1',sourceHeight:1440,sourceFps:60,fpsLimit:60,fps:23,reason:'cpu'};
const healthy={...busy,fps:60,reason:'none'};
const open={height:0,fps:60};
const run=(q,row,n)=>{for(let i=0;i<n;i++)q.sample([row]);};

test('real sustained QHD CPU pressure first retains 60fps target, escalates gradually and releases one stage at a time',()=>{
  const cpu=new CpuAdaptation();run(cpu,busy,2);assert.deepEqual(cpu.limit('motion','1'),open);
  run(cpu,busy,1);assert.deepEqual(cpu.limit('motion','1'),{height:1080,fps:60});
  assert.deepEqual(cpu.limit('detail','1'),{height:1440,fps:45});
  run(cpu,busy,3);assert.deepEqual(cpu.limit('motion','1'),{height:720,fps:60});
  run(cpu,busy,3);assert.deepEqual(cpu.limit('motion','1'),{height:540,fps:45});
  run(cpu,{...healthy,fps:45,fpsLimit:45},5);assert.deepEqual(cpu.limit('motion','1'),{height:720,fps:60});
  run(cpu,healthy,10);assert.deepEqual(cpu.limit('motion','1'),open);
});
test('no cap for static, missing, stale or already delivered native adaptation; different senders isolated',()=>{
  const cpu=new CpuAdaptation();
  for(let i=0;i<8;i++)cpu.sample([{...busy,sourceFps:1,fps:1},{...busy,mid:'2',fps:60},{...busy,mid:'3',pipeline:{seconds:null,captureFps:60,encodedFps:20}}]);
  assert.deepEqual(cpu.limit('motion'),open);
  for(let i=0;i<3;i++)cpu.sample([busy,{...healthy,mid:'2'}]);
  assert.deepEqual(cpu.limit('motion','1'),{height:1080,fps:60});assert.deepEqual(cpu.limit('motion','2'),open);
  run(cpu,{...busy,sourceFps:1,fps:1},8);assert.deepEqual(cpu.limit('motion','1'),{height:1080,fps:60});
  assert.equal(cpu.clear(),true);assert.deepEqual(cpu.limit('motion'),open);
});
test('actual independent frame counters override one stale instantaneous FPS and smaller sources get useful proportional caps',()=>{
  const mobile={...busy,sourceHeight:720,pipeline:{seconds:2,captureFps:58,encodedFps:20}};
  const c=cadence(mobile);assert.deepEqual(c,{target:58,encoded:20});
  const cpu=new CpuAdaptation();run(cpu,mobile,3);assert.deepEqual(cpu.limit('motion','1'),{height:540,fps:60});
  assert.equal(cadence({...busy,pipeline:{seconds:2,captureFps:1,encodedFps:1}}),null);
  assert.equal(cadence({...busy,pipeline:{seconds:null,captureFps:60,encodedFps:12}}),null);
});
