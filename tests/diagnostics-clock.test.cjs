'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {fork}=require('node:child_process');
const {once}=require('node:events');
const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {setTimeout:wait}=require('node:timers/promises');
const reports=require('../src/diagnostic-reports/reports.cjs');
const {compare}=require('../scripts/compare-diagnostics.cjs');

// Only the third process reads the reference clock. No wall timestamps,
// recorder origins, ZIP events or input echoes enter its calibration.
const origin=process.hrtime.bigint();
const now=()=>Number(process.hrtime.bigint()-origin)/1e6;
const contains=([a,b],[x,y])=>a<=x&&x<=y&&y<=b;

async function participant(t,role){
  const base=await fs.realpath(os.tmpdir());
  const dir=await fs.mkdtemp(path.join(base,'link-clock-'));
  const peer=fork(require.resolve('./diagnostics-clock-peer.cjs'),[role,dir],{
    windowsHide:true,execArgv:[],env:{SystemRoot:process.env.SystemRoot},stdio:['ignore','ignore','inherit','ipc']
  });
  const exit=once(peer,'exit');
  t.after(async()=>{
    if(peer.connected)peer.disconnect();
    const result=await exit;
    assert.equal(await fs.realpath(dir),dir);assert.equal(path.dirname(dir),base);
    await fs.rm(dir,{recursive:true,maxRetries:4});
    assert.deepEqual(result,[0,null]);
  });
  async function ask(op,packet){
    const reply=once(peer,'message',{signal:AbortSignal.timeout(6000)});
    const sent=now();
    peer.send({op,packet});
    const [data]=await reply;
    return {...data,sent,received:now()};
  }
  // At some instant between send and receipt the public elapsed value E
  // corresponded to a local time in [E, E+1). Intersect repeated probes.
  let lo=-Infinity,hi=Infinity;
  async function calibrate(){
    for(let i=0;i<8;i++){
      const {elapsed,sent,received}=await ask('probe');
      lo=Math.max(lo,elapsed-received);
      hi=Math.min(hi,elapsed+1-sent);
    }
    assert(lo<=hi,'Reference probes disagree');
    return [lo,hi];
  }
  async function archive(){
    await ask('export');
    const zips=(await reports.list(dir)).filter(f=>f.sha);
    assert.equal(zips.length,1);
    return path.join(await reports.directory(dir),zips[0].name);
  }
  return {ask,archive,calibrate};
}

for(const [forward,back] of [[85,12],[12,85]]){
  test('two-process same-turn comparison against external probes, delays '+forward+'/'+back+' ms',async t=>{
    const host=await participant(t,'host'),guest=await participant(t,'guest');
    const queue=[];
    async function send(side,op,packet){
      const result=await side.ask(op,packet);
      for(const item of result.packets)queue.push([side===host?guest:host,item]);
      return result;
    }
    let active,start,reply;
    async function flush(){
      let n=0;
      while(queue.length){
        assert(++n<=64);
        const [to,packet]=queue.shift(),kind=JSON.parse(packet.raw).op;
        const pulse=kind==='beat'||kind==='pulse';
        if(pulse)await wait(forward);
        if(kind==='state')await wait(back);
        const delivered=await send(to,'deliver',packet);
        if(kind==='accept'){assert.equal(to,host);start=delivered;}
        if(kind==='state'){assert.equal(to,host);reply=delivered;}
        if(pulse){
          assert.equal(to,guest);assert(!active);assert.equal(delivered.phase,'active');
          active=delivered;
        }
      }
    }
    const order=forward>back?[host,guest]:[guest,host];
    await send(order[0],'start');await wait(175);await send(order[1],'start');
    await flush();
    await Promise.all([host.calibrate(),guest.calibrate()]);
    await send(host,'offer');await flush();
    await send(guest,'accept');await flush();
    assert(active);
    await send(guest,'reply');await flush();
    assert(start&&reply);
    const [[h0,h1],[g0,g1]]=await Promise.all([host.calibrate(),guest.calibrate()]);
    const ref=[g0-h1,g1-h0];
    assert(forward>back?ref[1]<0:ref[0]>0);
    const [a,b]=await Promise.all([host.archive(),guest.archive()]);
    const {alignment:pair,A,B}=await compare([a,b,'--same-turn']);
    assert.equal(A.heartbeatMs.count,1);assert.equal(A.markerCount+B.markerCount,0);
    assert.equal(pair.hostSide,'A');
    assert(contains(pair.monotonicBMinusARangeMs,ref));
    assert(contains(pair.hostWindowMs,[active.sent+h0,active.received+h1]));
    // Both endpoints must also be tight enough to fall inside the RPC
    // delivering that packet, plus the recorder's one-ms floor.
    const [s,r]=pair.hostWindowMs;
    assert(start.sent+h0-1<=s&&s<=start.received+h1);
    assert(reply.sent+h0<=r&&r<=reply.received+h1+1);
    assert(active.sent+g0-1<=pair.guestActiveAtMs&&pair.guestActiveAtMs<=active.received+g1);
    assert(contains([active.sent-reply.received+ref[0]-2,active.received-start.sent+ref[1]+2],
      pair.monotonicBMinusARangeMs));
    const {alignment:reverse}=await compare([b,a,'--same-turn']);
    assert.equal(reverse.hostSide,'B');
    assert.deepEqual(reverse.monotonicBMinusARangeMs,pair.monotonicBMinusARangeMs.map(n=>-n).reverse());
    t.diagnostic('B minus A (ms) · observer ['+ref.map(n=>n.toFixed(3))+'] · ZIP ['+pair.monotonicBMinusARangeMs+']');
  });
}
