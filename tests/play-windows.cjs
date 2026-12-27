'use strict';
// Run on an interactive Windows desktop. Never enumerates or targets a user application.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {createInterface}=require('node:readline');
const {setTimeout:delay}=require('node:timers/promises');
const {inspectSources}=require('../src/window-sources.cjs');
const {openDevice,watchGame,availableSeats}=require('../src/play/device.cjs');
async function game(policyFixture=null){
  const bin=policyFixture?policyFixture:process.env.LINK_QA_PLAY_BACKGROUND==='1'?'out/qa-rp/fixture-background.exe':'out/qa-rp/fixture.exe';
  const child=spawn(bin,[],{windowsHide:true,env:{...process.env,LINK_QA_GAME:'1'}});
  const messages=[],timing={applied:null};
  createInterface({input:child.stdout}).on('line',line=>{
    // Timestamp only the opt-in fixture's acknowledgement of a right press.
    // Includes drawing the new marker, stdout and this process's scheduling.
    if(/^state [0-4] 2 0$/.test(line))timing.applied=performance.timeOrigin+performance.now();
    messages.push(line);
  });
  async function expect(expected,ms=2000){
    const until=Date.now()+ms;
    while(!messages.length&&child.exitCode===null&&Date.now()<until)await delay(5);
    const line=messages.shift();assert.match(line,expected);return line;
  }
  async function close(){
    child.stdin.end();
    if(child.exitCode===null){
      const timer=setTimeout(()=>child.kill(),1000);
      await once(child,'close');clearTimeout(timer);
    }
    assert.equal(child.exitCode,0);
  }
  try{
    const id='window:'+(await expect(/^window \d+$/)).split(' ')[1]+':0';
    const target=(await inspectSources([id],new Set())).get(id);
    assert.equal(target?.process,child.pid);
    return {target,expect,close,child,messages,timing};
  }catch(e){await close();throw e;}
}
// Scope every assertion to helpers created by this run. Reopening immediately
// checks that the prior watcher actually released its window hotkey.
async function helperTeardown(target){
  const closed=[];
  function launch(...args){
    const worker=spawn(...args);
    closed.push(once(worker,'close'));
    return worker;
  }
  for(let turn=0;turn<6;turn++){
    let first;
    const ready=new Promise(resolve=>first=resolve);
    const watcher=watchGame(target,first,launch);
    try{
      assert.equal(await Promise.race([ready,delay(1900,'timeout',{ref:false})]),'active');
      const controller=new AbortController();
      const probing=availableSeats(target,controller.signal,launch);
      controller.abort();
      assert.equal(await probing,null);
      if(turn%2)watcher.park();
    }finally{watcher.close();watcher.close();}
    const result=await Promise.race([Promise.all(closed),delay(1900,null,{ref:false})]);
    assert.ok(result,'orphaned watch or seat helper');
    assert.equal(result[turn*2][0],0);
  }
  assert.equal(closed.length,12);
  console.log('PASS Windows | 6 hotkey reacquisitions, 12 owned watch and seat processes exited');
}
// Run only the same permission query used by the host panel. No focus,
// global shortcut, controller activation or OS input is needed for this check.
async function probeOnly(){
  process.env.LINK_QA_PLAY_BACKGROUND='1';
  const g=await game();
  try{
    assert.equal(await availableSeats(g.target),'turn');
    assert.equal(await availableSeats({...g.target,started:'1'}),null);
    assert.equal(await availableSeats(g.target),'turn');
    assert.deepEqual(g.messages,[]);
  }finally{await g.close();}
  assert.equal(await availableSeats(g.target),null);
  // Only rename our own synthetic QA fixture. No anti-cheat or actual game.
  const path=require('node:path'),fs=require('node:fs/promises');
  const dir=await fs.mkdtemp(path.resolve('out/qa-rp/policy-'));
  const fixture=path.join(dir,'Battlefield-LINK-Fixture.exe');
  try{
    await fs.copyFile('out/qa-rp/fixture-background.exe',fixture,fs.constants.COPYFILE_EXCL);
    const blocked=await game(fixture);
    try{
      assert.equal(await availableSeats(blocked.target),'view-only');
      const report=Promise.withResolvers();
      const monitor=watchGame(blocked.target,report.resolve);
      const timer=setTimeout(()=>report.reject(Error('Missing view-only response')),2000);
      try{assert.equal(await report.promise,'view-only');}
      finally{clearTimeout(timer);monitor.close();}
      assert.deepEqual(blocked.messages,[]);
    }finally{await blocked.close();}
  }finally{await fs.rm(fixture,{force:true,maxRetries:3});await fs.rmdir(dir);}
  console.log('PASS Windows | verified window, stale and closed targets denied, synthetic view-only window refused seats and overlay, no input');
}
async function main(){
  if(process.env.LINK_QA_PLAY_PROBE_ONLY==='1')return probeOnly();
  const g=await game();
  const reasons=[];
  const open=(extra={},launch)=>openDevice({target:g.target,mode:'both',slot:2,
    signal:new AbortController().signal,lost:reason=>reasons.push(reason),...extra},launch);
  let dev;
  try{
    await helperTeardown(g.target);
    await assert.rejects(open({target:{...g.target,started:'1'}}));
    assert.deepEqual(reasons.splice(0),['window']);
    assert.deepEqual(g.messages,[]);
    dev=await open();
    assert.ok(dev.write([1,48000,32000]));
    await g.expect(/^state 3 1 1$/);
    assert.ok(dev.write([17,48000,32000]));
    await g.expect(/^state 4 3 1$/);
    dev.close();
    await g.expect(/^state 4 2 1$/);
    await g.expect(/^state 4 0 1$/);
    assert.equal(dev.write([1,300,300]),false);
    dev=await open();
    assert.ok(dev.write([16,20000,32000]));
    await g.expect(/^state 0 2 1$/);
    await g.expect(/^state 0 0 1$/,750);
    await delay(50);assert.deepEqual(reasons.splice(0),['timeout']);
    let worker;
    dev=await open({},(...args)=>{const child=spawn(...args);worker??=child;return child;});
    assert.ok(dev.write([16,20000,32000]));
    await g.expect(/^state 1 2 1$/);
    worker.kill();
    await g.expect(/^state 1 0 1$/);
    assert.deepEqual(reasons.splice(0),['device']);
    dev=await open();
    assert.ok(dev.write([1,20000,32000]));
    await g.expect(/^state 1 1 2$/);
    g.child.stdin.write('minimize\n');
    await g.expect(/^minimized$/);
    await g.expect(/^state 1 0 2$/);
    await delay(60);
    assert.deepEqual(reasons.splice(0),['focus']);
    assert.equal(dev.write([1,300,300]),false);
    assert.deepEqual(g.messages,[]);
    console.log('PASS Windows | verified window | pointer and key changed rendered game | helper crash, EOF, timeout, foreground loss released held input | stale PID binding denied');
  }catch(e){console.error('Helper states',reasons);throw e;}
  finally{dev?.close();await g.close();}
}
if(require.main===module)main().catch(e=>{console.error(e);process.exitCode=1;});
module.exports={game};
