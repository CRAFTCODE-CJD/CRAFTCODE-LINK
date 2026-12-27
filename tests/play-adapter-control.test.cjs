'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {adapterControl,setupPrompt}=require('../src/play/adapter-control.cjs');

function mock(kit){
  const m={allowed:true,focused:true,available:true,policy:true,guard:'ok',approved:true,probes:[],events:[],asks:[],actions:[],cancelled:0};
  m.controller=adapterControl({kit,enabled:()=>m.allowed,focused:()=>m.focused,available:()=>m.available,online:()=>m.policy,
    notify:e=>m.events.push(e),english:()=>true,
    confirm:async options=>{m.asks.push(options);return m.approved;},
    probe:async full=>{m.probes.push(!!full);return full?{state:'ready',free:13}:{state:m.guard};},
    create:opts=>{
      m.api=opts;
      return {run:async action=>{m.actions.push(action);return m.response||{state:'ready',viiper:'ready',usbip:'ready'};},
        cancel:()=>m.cancelled++};
    }});
  return m;
}
test('a bundled kit bypasses only the download requirement and still needs local consent',async()=>{
  const m=mock('kit');
  m.policy=false;m.approved=false;
  assert.equal((await m.controller.run('install')).state,'cancelled');
  assert.deepEqual(m.actions,[]);
  assert.match(m.asks[0].detail,/local VIIPER/);assert.doesNotMatch(m.asks[0].detail,/GitHub/);
  m.approved=true;m.guard='protected';
  assert.equal((await m.controller.run('install')).state,'protected');
  m.guard='ok';
  const gate=Promise.withResolvers();m.response=gate.promise;
  const running=m.controller.run('install');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(await m.api.allowInstall(),true);
  m.focused=false;
  assert.equal(await m.api.allowInstall(),false);
  gate.resolve({state:'cancelled'});await running;
});
test('controller setup fails closed outside a focused, idle, authorized test copy',async()=>{
  for(const [key,reason] of [['allowed','unsupported'],['focused','busy'],['available','busy'],['policy','offline']]){
    const m=mock();m[key]=false;
    assert.equal((await m.controller.run('install')).state,reason);
    assert.deepEqual(m.asks,[]);assert.deepEqual(m.actions,[]);
  }
  for(const raw of [null,{},['install'],{action:'install'},42,'install ','https://example.org','install\n']){
    const m=mock();
    assert.equal((await m.controller.run(raw)).state,'error');assert.deepEqual(m.actions,[]);
  }
  for(const guard of ['blocked','protected','privilege']){
    const m=mock();m.guard=guard;
    assert.equal((await m.controller.run('repair')).state,guard);
    assert.deepEqual(m.actions,[]);assert.deepEqual(m.asks,[]);
  }
});
test('controller setup rechecks approval, scoped session, and Windows guard before driver UI',async()=>{
  for(const action of ['install','repair','remove']){
    const m=mock();m.approved=false;
    assert.equal((await m.controller.run(action)).state,'cancelled');
    assert.equal(m.asks[0].defaultId,0);assert.equal(m.asks[0].cancelId,0);
    assert.deepEqual(m.actions,[]);
  }
  for(const [key,val] of [['allowed',false],['available',false],['policy',false],['guard','protected']]){
    const m=mock(),wait=Promise.withResolvers();m.response=wait.promise;
    const run=m.controller.run('install');
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(m.controller.busy(),true);
    assert.deepEqual(m.actions,['install']);
    assert.equal(await m.api.allowInstall(),true);
    assert.equal((await m.controller.run('remove')).state,'busy');
    m[key]=val;assert.equal(await m.api.allowInstall(),false);
    wait.resolve({state:'cancelled'});await run;
    assert.equal(m.controller.busy(),false);
  }
  const m=mock(),gate=Promise.withResolvers();
  m.approved=gate.promise;
  const task=m.controller.run('install');
  await new Promise(r=>setImmediate(r));m.controller.cancel();
  gate.resolve(true);assert.equal((await task).state,'cancelled');
  assert.deepEqual(m.actions,[]);
});
test('local check needs no network and returns a live slot mask, no implicit setup',async()=>{
  const m=mock();m.policy=false;m.available=false;m.focused=false;
  assert.deepEqual(await m.controller.run('check'),{state:'ready',free:13,viiper:'ready',usbip:'ready'});
  assert.deepEqual(m.actions,['check']);assert.deepEqual(m.probes,[false,true]);
  assert.deepEqual(m.asks,[]);
  for(const en of [false,true]){
    const prompt=setupPrompt('install',en);
    assert.match(prompt.detail,/USB/);assert.match(prompt.detail,/Visual C\+\+/);
    assert.match(prompt.detail,/anti-cheat|античита/);
    assert.match(setupPrompt('remove',en).detail,/remains|stays|останется/);
  }
});
test('only an active download can be cancelled and old progress never escapes the session',async()=>{
  const m=mock(),wait=Promise.withResolvers();m.response=wait.promise;
  const run=m.controller.run('repair');
  await new Promise(r=>setImmediate(r));
  m.api.progress(2,1);m.api.progress('path',true);m.api.progress(100,40726136);
  assert.deepEqual(m.events,[{type:'play-adapter-progress',bytes:100,total:40726136}]);
  assert.equal((await m.controller.run('cancel')).state,'cancelled');
  m.api.progress(400,40726136);assert.equal(m.events.length,1);assert.equal(m.cancelled,1);
  assert.equal(await m.api.allowInstall(),false);
  wait.resolve({state:'ready'});assert.equal((await run).state,'cancelled');
});
