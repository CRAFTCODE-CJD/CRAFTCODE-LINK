'use strict';
// Run on an interactive Windows desktop. Never enumerates or targets a user application.
const assert=require('node:assert/strict');
const {spawn}=require('node:child_process');
const {once}=require('node:events');
const {createInterface}=require('node:readline');
const {setTimeout:delay}=require('node:timers/promises');
const {inspectSources}=require('../src/window-sources.cjs');
const {openDevice}=require('../src/play/device.cjs');
async function game(pads=false){
  const child=spawn(pads?'out/qa-rp/pads.exe':'out/qa-rp/fixture.exe',[],{windowsHide:true,env:{...process.env,LINK_QA_GAME:'1'}});
  const messages=[];
  createInterface({input:child.stdout}).on('line',line=>messages.push(line));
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
    return {target,expect,close,child,messages};
  }catch(e){await close();throw e;}
}
async function main(){
  const g=await game();
  const reasons=[];
  const open=(extra={},launch)=>openDevice({target:g.target,mode:'both',slot:2,
    signal:new AbortController().signal,lost:reason=>reasons.push(reason),...extra},launch);
  let dev;
  try{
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
