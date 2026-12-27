'use strict';
// See wgc-startup-windows.cjs for fixture build instructions. No focus,
// desktop capture, injected input or changes to the Windows display scale.
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const {game}=require('./play-windows.cjs');
const wgc=require('../bin/link-wgc.node');

async function run(framed){
  Object.assign(process.env,{LINK_QA_PLAY_BACKGROUND:'1',LINK_QA_PLAY_WINDOWED:String(+framed),
    LINK_QA_PLAY_QHD:'1',LINK_QA_PLAY_MOTION:'1',LINK_QA_PLAY_RESIZE:'1'});
  const g=await game(),w=g.target;
  const samples=[];let failed=false;
  async function check(outer){
    g.child.stdin.write('surface\n');
    const actual=await g.expect(/^surface 1 0 \d+ \d+$/);
    const client=actual.split(' ').slice(-2).map(Number);
    const expected=client.map(v=>v&~1);
    if(framed)assert(client[1]<outer[1]);else assert.deepEqual(client,outer);
    const begin=samples.length,until=Date.now()+5200;
    while(!failed&&Date.now()<until){
      if(samples.length>=begin+4&&samples.slice(-4).every(row=>row[0]===expected[0]&&row[1]===expected[1]))break;
      await wait(20);
    }
    const last=samples.slice(begin).slice(-4);
    assert.deepEqual(last,Array.from({length:4},()=>expected),'encoded region must follow the actual client');
    assert(!failed);
    console.log('PASS',JSON.stringify({framed,outer,client,texture:last.at(-1)}));
  }
  try{
    assert.equal(wgc.start(w.window,w.process,w.thread,BigInt(w.started),2560,1440,(lease,width,height)=>{
      if(!lease||wgc.release(lease)!==0){failed=true;return;}
      samples.push([width,height]);
    }),1);
    await check([1280,720]);
    for(const [cmd,size] of [['qhd',[2560,1440]],['half',[1280,720]]]){
      g.child.stdin.write(cmd+'\n');await g.expect(/^resized$/);
      await check(size);
    }
  }finally{
    wgc.stop();
    for(let i=0;i<350&&!wgc.idle();i++)await wait(10);
    await g.close();
    assert(wgc.idle(),'all GPU resources released');
  }
}
(async()=>{for(const framed of [true,false])await run(framed);})().catch(err=>{console.error(err);process.exitCode=1;});
