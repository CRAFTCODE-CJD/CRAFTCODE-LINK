'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {audioPlan,inspectSources,identical}=require('../src/window-sources.cjs');
const {ProtectedAudio}=require('../src/protected-audio.cjs');
const source='window:806:0';
const target={window:806,process:12,thread:102,started:'134550007772111111'};

test('window capture only accepts owners resolved in main for the latest list, excluding LINK processes',async()=>{
  const owners=await inspectSources(['screen:1:0','window:4:0','window:6:0',source,'window:7:2'],new Set([44]),async ids=>{
    assert.deepEqual(ids,[4,6,806]);
    return [target,{...target,window:4,process:44},{...target,window:900}];
  });
  assert.equal(owners.size,1);
  assert(identical(owners.get(source),target));
  for(const field of Object.keys(target))assert(!identical(target,{...target,[field]:field==='started'?'1234':900}));
  const req={withAudio:true,audioMode:'application',process:55,target:{...target,window:4}};
  assert.deepEqual(audioPlan(req,source,owners),{mode:'application',target});
  assert.equal(audioPlan(req,source,new Map()),null);
  assert.equal(audioPlan(req,'screen:806:0',owners),null);
  assert.equal(audioPlan({...req,audioMode:'unknown'},source,owners),null);
  assert.deepEqual(audioPlan({...req,withAudio:false},source,owners),{mode:'off',target:null});
  assert.deepEqual(audioPlan({withAudio:true},source,owners),{mode:'system',target:null});
  assert.equal((await inspectSources([source],new Set(),async()=>{throw Error();})).size,0);
});

test('scoped audio refuses a full-mix handshake and stale output from the previous stream',async()=>{
  const children=[];
  const audio=new ProtectedAudio(owner=>{
    assert.deepEqual(owner,target);
    const child=Object.assign(new EventEmitter(),{stdin:new PassThrough(),stdout:new PassThrough(),kill(){this.killed=true;}});
    children.push(child);return child;
  });
  const first=audio.start('old',target);
  assert.deepEqual(JSON.parse(children[0].stdin.read()),target);
  children[0].stdout.write('CCPCM01\n');
  await assert.rejects(first);assert(children[0].killed);
  const next=audio.start('new',target);
  children[0].stdout.write('CCPCM02\nstale');
  children[1].stdout.write('CCPCM02\nabcd');
  await next;
  assert.equal(Buffer.from(await audio.read('new')).toString(),'abcd');
  assert.throws(()=>audio.read('old'));
  audio.stop();
  await assert.rejects(audio.start('invalid',{...target,started:null}));
  assert.equal(children.length,2);
});
