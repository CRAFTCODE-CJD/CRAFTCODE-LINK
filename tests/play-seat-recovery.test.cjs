'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {PlaySession}=require('../src/play/session.cjs');

// Two authenticated endpoints with explicitly stepped messages. No Windows
// helper, hardware, real-time clock or network is involved.
function pair(t,{direct=false,open}={}){
  const queue=[],history=[];
  const pairId=direct?randomUUID():undefined;
  const endpoint=role=>{
    const route={room:{},wire:{},link:{card:{id:'friend',device:'test'}},role,pairId};
    const s=new PlaySession({route:()=>route,now:()=>100,open,
      changed:snapshot=>history.push(...snapshot.peers.map(p=>[role,p.phase])),
      send:(peer,channel,raw,fast)=>{queue.push({role,raw,fast});return true;}});
    if(direct)s.game.table={host:role==='host',leader:'friend',match:randomUUID()};
    assert(s.bind('friend',role));
    t.after(()=>s.close());
    return s;
  };
  const host=endpoint('host'),guest=endpoint('guest');
  host.select({window:1});
  const local=()=>host.peers.get('friend'),remote=()=>guest.peers.get('friend');
  function step(){
    const {role,raw,fast}=queue.shift();
    return role==='host'?guest.receive('friend','guest',raw,fast):host.receive('friend','host',raw,fast);
  }
  async function flush(){
    for(let i=0;queue.length;i++){assert(i<50,'handshake must converge');await step();}
  }
  assert(host.discover('friend','host'));
  assert(guest.discover('friend','guest'));
  return {host,guest,local,remote,history,step,flush};
}

test('direct P2 cannot report a sent invitation before the two peers negotiate tickets',async t=>{
  const f=pair(t,{direct:true});
  // The host can already have a game selected when the new pair binds.
  const offer=()=>f.host.offer('friend','host','actions',2);
  const sent=offer();
  await f.flush();
  if(!sent){
    assert.equal(f.local().grant,null);
    assert(f.local().ticket&&f.local().ticket===f.remote().ticket);
    assert(offer(),'a retry should work immediately after discovery');
    await f.flush();
  }
  assert.equal(f.remote().grant?.phase,'offered','the guest must see the host’s reserved seat');
  assert.equal(f.remote().grant.id,f.local().grant.id);
  assert.equal(f.remote().grant.slot,2);
  assert.equal(f.remote().grant.until,Infinity);
});

test('host blur during P2 preparation pauses before a late ready and preserves the same consent',async t=>{
  const pending=Promise.withResolvers(),closed=[];
  let attempts=0;
  const f=pair(t,{open:()=>++attempts===1?pending.promise:{close:()=>closed.push('new')}});
  await f.flush();
  assert(f.guest.requestSeat('friend','guest','pad',2));await f.flush();
  assert(f.host.offer('friend','host','actions',2,f.local().request.id));await f.flush();
  const id=f.remote().grant.id;
  assert(f.guest.accept('friend',id));
  const opening=f.step();
  assert.equal(attempts,1);
  f.host.hostState(true,false);
  pending.resolve({close:()=>closed.push('late')});
  await opening;await f.flush();
  assert.equal(f.local().grant?.phase,'paused');
  assert.equal(f.remote().grant?.cause,'host');
  assert(!f.history.some(([,phase])=>phase==='active'),'no green control indicator during focus loss');
  assert.deepEqual(closed,['late']);
  f.host.hostState(true,true);await f.flush();
  assert(f.guest.back('friend',id,f.remote().grant.round));await f.flush();
  assert.equal(f.local().grant.id,id);
  assert.equal(f.local().grant.slot,2);
  assert.equal(f.remote().grant.phase,'active');
  f.host.stop('friend',id);await f.flush();
  assert.deepEqual(closed,['late','new']);
});
