'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {PlaySession}=require('../src/play/session.cjs');
const {decode,input,encode}=require('../src/play/protocol.cjs');
const {randomUUID}=require('node:crypto');

function pair(open){
  const hostRoute={room:{},wire:{},link:{},role:'host'},guestRoute={room:{},wire:{},link:{},role:'guest'};
  const log=[],frames=[],closed=[],out=[],target={window:123};let time=10,focused=true;
  const host=new PlaySession({now:()=>time,route:()=>hostRoute,changed:s=>log.push(s),open:open||(({slot})=>({
    write:state=>{frames.push({slot,state});return true;},close:()=>closed.push(slot)
  })),send:(peer,channel,raw,fast)=>{out.push({host:true,peer,channel,raw,fast});return true;}});
  const guest=new PlaySession({now:()=>time,route:()=>guestRoute,focused:()=>focused,changed:s=>log.push(s),
    send:(peer,channel,raw,fast)=>{out.push({host:false,peer,channel,raw,fast});return true;}});
  host.bind('friend','h');guest.bind('creator','g');host.select(target);
  const grant=()=>host.peers.get('friend')?.grant?.id;
  async function deliver(p){
    return p.host?guest.receive('creator','g',p.raw,p.fast):host.receive('friend','h',p.raw,p.fast);
  }
  async function flush(){while(out.length)await deliver(out.shift());}
  async function invite(){
    assert(host.offer('friend','h','both',2));const id=grant();await flush();
    assert(guest.accept('creator',id));await flush();return id;
  }
  return {host,guest,hostRoute,guestRoute,frames,closed,log,grant,out,deliver,flush,invite,
    advance(ms){time+=ms;host.poll();guest.poll();},blur(){focused=false;guest.poll();},focus(){focused=true;guest.poll();}};
}

test('no device without two consents, peer and exact endpoint; lost and overtaken snapshots cannot swallow a short click',async()=>{
  const f=pair();
  assert(!f.host.offer('friend','stale','both',2));
  assert(f.host.offer('friend','h','both',2));const grant=f.grant();await f.flush();
  assert(!f.guest.accept('creator',randomUUID()));
  f.host.receive('friend','stale',encode('accept',grant),false);
  assert.equal(f.host.peers.get('friend').grant.phase,'offered');
  assert(f.guest.accept('creator',grant));await f.flush();
  for(const buttons of [1,0,0])f.guest.sample('creator',grant,[buttons,10,20]);
  const [quickDown,press,quickUp,release,later]=f.out.splice(0);
  assert(quickDown.fast&&quickUp.fast);
  await f.deliver(quickUp);assert.equal(f.frames.length,0);
  assert(!press.fast&&!release.fast&&later.fast);
  await f.deliver(later);assert.equal(f.frames.length,0);
  await f.deliver(press);await f.deliver(release);await f.deliver(later);await f.deliver(press);
  assert.deepEqual(f.frames.map(x=>x.state[0]),[1,0,0]);
  assert(f.frames.every(x=>x.slot===2));
  f.host.stop('friend',grant);await f.flush();assert.deepEqual(f.closed,[2]);
  await f.invite();await f.deliver(press);assert.equal(f.frames.length,3);
  assert.notEqual(grant,f.grant());
});
test('timeout, stale grant, profile or wire replacement, host window change and room close all revoke',async()=>{
  for(const action of ['timeout','wire','room','link','window','close','rebind']){
    const f=pair(),id=await f.invite();
    f.guest.sample('creator',id,[2,105,4]);await f.flush();
    if(action==='timeout'){
      f.advance(351);await f.flush();
      assert.equal(f.host.peers.get('friend').grant.cause,'network');assert.deepEqual(f.closed,[2]);
      f.advance(12001);
    }
    else if(action==='window')f.host.select({});
    else if(action==='close')f.host.close();
    else if(action==='rebind')f.host.bind('friend','fresh');
    else{f.hostRoute[action]={};f.advance(10);}
    await f.flush();
    assert.deepEqual(f.closed,[2],action);assert.equal(f.grant(),undefined);
    f.host.receive('friend','h',encode('edge',id,{edge:2,seq:2,tick:1,state:[1,1,1]}),false);
    assert.equal(f.frames.length,1,action);
  }
});
test('a late native device cannot acquire the game after revocation',async()=>{
  const pending=Promise.withResolvers();let released=0;
  const f=pair(()=>pending.promise);
  f.host.offer('friend','h','both',2);await f.flush();
  f.guest.accept('creator',f.grant());
  const delivery=f.deliver(f.out.shift());f.host.stopAll();
  pending.resolve({close(){released++;}});await delivery;await f.flush();
  assert.equal(released,1);assert.equal(f.grant(),undefined);
});
test('one turn owner, unique slots, bounded pads and no peer-selected slot or action codes',async()=>{
  const f=pair();assert(f.host.offer('friend','h','pointer',2));
  f.host.bind('b','second');
  assert(!f.host.offer('b','second','actions',3));
  assert(!f.host.offer('b','second','pad',2));assert(!f.host.offer('b','second','pad',5));
  assert(f.host.offer('b','second','pad',3));
  const ok=encode('state',f.grant(),{state:[0,0,0],edge:0,seq:1,tick:1});
  assert(decode(ok,true));assert(!decode(ok,false));
  for(const raw of [null,ok.repeat(5),JSON.stringify({...JSON.parse(ok),slot:3}),'[]','{}'])assert(!decode(raw,true));
  assert(!input([4,0,0],'pointer'));assert(!input([1,1,1],'actions'));
  assert(!input([0,1.2,0],'both'));assert(!input([0,0,65536],'both'));
  assert(!input([1,0,0,0,0,-1,255],'pad'));assert(input([1,-3,4,0,0,40,255],'pad'));
});
test('fresh complete state releases a button even when the previous snapshot was lost, stale pulses and floods are rejected',async()=>{
  const f=pair(),grant=await f.invite();
  const apply=(seq,mask,tick=1)=>f.host.receive('friend','h',encode('state',grant,{edge:1,seq,state:[mask,1,1],tick}),true);
  f.guest.sample('creator',grant,[1,1,1]);await f.flush();
  apply(3,0);apply(2,1);assert.deepEqual(f.frames.map(x=>x.state[0]),[1,0]);
  f.advance(210);await f.flush();apply(4,0,2);f.advance(150);apply(5,1);
  assert.equal(f.frames.length,3);
  for(let i=0;i<180;i++)apply(6+i,0,2);
  assert.deepEqual(f.closed,[2]);
});

test('only a bounded stop explanation crosses to the current guest and old clients still receive stop',async()=>{
  for(const reason of ['input','focus','emergency','timeout']){
    const f=pair(),id=await f.invite();
    f.host.stop('friend',id,reason);
    assert.deepEqual(f.out.map(p=>JSON.parse(p.raw).op),['ended','stop']);
    await f.flush();
    assert.equal(f.log.at(-1).reason,reason);
    assert.equal(f.log.at(-1).remote,true);
    assert.equal(f.guest.peers.get('creator').grant,null);
    assert.equal(decode(encode('ended',id,{reason:'untrusted free text'})),null);
    assert.equal(decode(encode('ended',id,{reason,unexpected:1})),null);
    assert.equal(decode(encode('ended',id,{reason}),true),null);
  }
});

test('guest blur and host game switch release keys, preserve a seat, and fence delayed inputs across each return',async()=>{
  for(const reason of ['blur','game','share']){
    const f=pair(),id=await f.invite(),host=()=>f.host.peers.get('friend').grant,guest=()=>f.guest.peers.get('creator').grant;
    f.guest.sample('creator',id,[16,8,7]);
    const [quick,late]=f.out.splice(0);await f.deliver(quick);assert.equal(f.frames.length,1);
    if(reason==='blur')f.blur();
    else f.host.hostState(reason==='game',false);
    await f.flush();assert.deepEqual(f.closed,[2]);
    assert.equal(host().phase,'paused');assert.equal(guest().phase,'paused');
    assert.equal(host().device,null);
    assert(!f.host.offer('friend','h','actions',2));
    f.advance(120000);await f.flush();
    assert.equal(f.grant(),id);
    assert(!f.guest.back('creator',id,guest().round));
    if(reason==='blur')f.focus();else f.host.hostState(true,true);
    await f.flush();
    assert.equal(guest().cause,'guest');const round=guest().round;
    assert(!f.guest.back('creator',id,round-1));
    assert(f.guest.back('creator',id,round));
    await f.flush();assert.equal(host().phase,'active');assert.equal(host().slot,2);
    await f.deliver(late);await f.deliver(quick);
    f.guest.sample('creator',id,[16,8,7],0);await f.flush();assert.equal(f.frames.length,1);
    f.guest.sample('creator',id,[4,8,7],round);await f.flush();
    assert.deepEqual(f.frames.map(f=>f.state[0]),[16,4]);
    f.host.hostState(true,false);await f.flush();
    f.host.stopAll('emergency');await f.flush();assert.equal(guest(),null);
    f.host.hostState(true,true);assert.equal(host(),null);
  }
});
test('a late opening device can never take the place of a newer resumed device',async()=>{
  const delayed=Promise.withResolvers(),events=[];
  let n=0;
  const f=pair(async({lost})=>{
    if(!n++)return delayed.promise;
    return {write:()=>true,close:()=>events.push('current')};
  });
  assert(f.host.offer('friend','h','actions',2));await f.flush();
  const id=f.grant();assert(f.guest.accept('creator',id));
  const pending=f.deliver(f.out.shift());
  f.guest.away('creator',id);await f.flush();
  assert(f.guest.back('creator',id,f.guest.peers.get('creator').grant.round));await f.flush();
  delayed.resolve({close:()=>events.push('late')});await pending;
  assert.equal(f.host.peers.get('friend').grant.phase,'active');
  assert.deepEqual(events,['late']);f.host.close();assert.deepEqual(events,['late','current']);
});
test('old peers still terminate on focus loss and cannot resume a turn',async()=>{
  const f=pair();assert(f.host.offer('friend','h','actions',2));const id=f.grant();
  await f.deliver(f.out.shift());f.out.length=0; // Older peer never negotiated pause.
  f.guest.accept('creator',id);await f.flush();
  f.blur();await f.flush();assert.equal(f.grant(),undefined);
  assert(!f.guest.back('creator',id,1));
});
test('same button on fast and ordered lanes applies once, out of order or when one copy is lost',async()=>{
  const f=pair(),id=await f.invite();
  for(const v of [1,0,1,0])f.guest.sample('creator',id,[v,0,0]);
  const all=f.out.splice(0);
  for(const i of [0,2,1,3,6,5,7])await f.deliver(all[i]);
  assert.deepEqual(f.frames.map(v=>v.state[0]),[1,0,1,0]);
});

test('two gamepad seats pause independently, then together, with no second grant or stale inputs',async()=>{
  const roster=new Map(),queue=[],live=new Set(),played=[];
  let clock=0;
  const host=new PlaySession({now:()=>clock,route:id=>roster.get(id).route,changed(){},
    send:(id,channel,raw,fast)=>{queue.push(()=>roster.get(id).guest.receive('host',channel,raw,fast));return true;},
    open:async({slot})=>{
      assert(!live.has(slot));live.add(slot);
      return {close(){assert(live.delete(slot));},write(state){played.push([slot,state[0]]);return true;}};
    }});
  async function flush(){while(queue.length)await queue.shift()();}
  host.select({});
  for(const slot of [2,3]){
    const id='seat'+slot,route={role:'host',room:{},wire:{},link:{card:{id,device:id}}};
    const endpoint={...route,role:'guest'};
    const guest=new PlaySession({now:()=>clock,route:()=>endpoint,changed(){},
      send:(peer,channel,raw,fast)=>{queue.push(()=>host.receive(id,channel,raw,fast));return true;}});
    roster.set(id,{route,guest});
    assert(host.bind(id,id));assert(guest.bind('host',id));assert(host.offer(id,id,'pad',slot));
    await flush();
    const g=guest.peers.get('host').grant;
    assert(guest.accept('host',g.id));await flush();
    Object.assign(roster.get(id),{g,press:()=>guest.sample('host',g.id,[1,0,0,0,0,0,0],g.round||0),
      resume:()=>guest.back('host',g.id,g.round)});
  }
  const [a,b]=roster.values();
  assert.equal(live.size,2);
  a.press();await flush();
  a.guest.away('host',a.g.id);await flush();
  assert.deepEqual([...live],[3]);
  b.press();await flush();assert.deepEqual(played,[[2,1],[3,1]]);
  host.hostState(true,false);await flush();
  assert.equal(live.size,0);
  assert(!a.resume()&&!b.resume());
  clock+=60000;host.poll();a.guest.poll();b.guest.poll();
  host.hostState(true,true);await flush();
  assert(a.resume()&&b.resume());await flush();
  assert.equal(live.size,2);
  a.press();b.press();await flush();
  assert.deepEqual(played.slice(2),[[2,1],[3,1]]);
  host.stopAll('emergency');await flush();assert.equal(live.size,0);
  assert(!a.resume()&&!b.resume());
});

test('unreliable heartbeats and bounded repairs unblock a lost short press without a second action',async()=>{
  const f=pair(),id=await f.invite();
  const g=f.guest.peers.get('creator').grant;
  assert(g.realtime);
  f.guest.sample('creator',id,[16,10,20]);
  f.guest.sample('creator',id,[0,10,20]);
  const originals=f.out.splice(0);assert.equal(originals.length,4);
  // One datagram can take both copies of a key down and the next
  // heartbeat can also be missing. A later fast key up cannot invent a press.
  await f.deliver(originals[2]);assert.equal(f.frames.length,0);
  f.advance(40);
  const [lost,...repair]=f.out.splice(0);
  assert.equal(JSON.parse(lost.raw).op,'beat');assert(lost.fast);
  assert.equal(repair.length,2);
  assert.deepEqual(repair.map(p=>p.raw),[originals[0].raw,originals[2].raw]);
  for(const p of repair)await f.deliver(p);
  assert.deepEqual(f.frames.map(x=>x.state[0]),[16,0]);
  f.advance(40);await f.flush();
  assert.equal(g.pending.size,0);
  const tick=g.tick;await f.deliver(lost);assert.equal(g.tick,tick);
  for(const p of originals)await f.deliver(p);
  assert.equal(f.frames.length,2);
  f.advance(40);assert(f.out.every(p=>p.host));await f.flush();
  f.advance(351);assert.deepEqual(f.closed,[2]);
});

test('fast feedback cannot resume a paused grant, re-date button presses or cross turns',async()=>{
  const f=pair(),id=await f.invite();
  const g=f.guest.peers.get('creator').grant;
  f.guest.sample('creator',id,[16,0,0]);f.out.splice(0);
  f.advance(40);const late=f.out.splice(0);
  assert.equal(late.length,2);
  f.host.hostState(true,false);await f.flush();
  f.advance(60);assert.equal(f.out.length,0);
  f.host.hostState(true,true);await f.flush();
  assert(f.guest.back('creator',id,g.round));await f.flush();
  const tick=g.tick;
  for(const p of late)await f.deliver(p);
  const beat=encode('beat',id,{round:0,tick:tick+100,edge:0});
  assert.equal(decode(beat,false),null);
  assert.equal(decode(encode('beat',id,{round:1,tick:1,edge:0,extra:true}),true),null);
  f.guest.receive('creator','g',beat,true);
  assert.equal(g.tick,tick);assert.equal(f.frames.length,0);
  f.guest.sample('creator',id,[16,0,0],g.round);
  const raw=f.out.shift().raw;f.out.length=0;
  for(const dt of [40,40,40,40,40]){f.advance(dt);
    for(const p of f.out.splice(0))if(!p.host)assert.equal(p.raw,raw);
  }
  assert.equal(g.pending.size,0);
  f.advance(151);assert.equal(f.host.peers.get('friend').grant.cause,'network');
  f.advance(12001);assert.equal(f.grant(),undefined);
});

test('a guest without realtime negotiation still uses ordered heartbeat and can pause',async()=>{
  const f=pair();assert(f.host.offer('friend','h','actions',2));const id=f.grant();
  await f.deliver(f.out.shift());
  for(const packet of f.out.splice(0))if(JSON.parse(packet.raw).op!=='realtime')await f.deliver(packet);
  await f.flush();assert(f.guest.accept('creator',id));await f.flush();
  assert.equal(f.guest.peers.get('creator').grant.realtime,false);
  f.advance(90);assert.equal(f.out.length,1);assert.equal(JSON.parse(f.out[0].raw).op,'pulse');assert(!f.out[0].fast);
  await f.flush();f.blur();await f.flush();
  assert.equal(f.host.peers.get('friend').grant.phase,'paused');
});

test('sustained motion plus quick taps stays within wire rate and delivers all button edges once',async()=>{
  const f=pair(),id=await f.invite();let mask=0,steps=0;
  for(let n=0;n<800;n++){
    f.advance(5);
    if(!(n%8)){mask^=16;steps++;}
    f.guest.sample('creator',id,[mask,n,400]);
    await f.flush();
    assert.equal(f.grant(),id);
  }
  assert(f.frames.length<400&&f.frames.length>300);
  let changes=0,previous=0;
  for(const {state} of f.frames)if(state[0]!==previous){changes++;previous=state[0];}
  assert.equal(changes,steps);assert.equal(previous,0);
});

test('a fresh button ACK cancels the early wake-up and pause or revocation cancels any outstanding repair',async()=>{
  const f=pair(),id=await f.invite(),g=f.guest.peers.get('creator').grant;
  f.guest.sample('creator',id,[1,200,30]);
  const timer=g.repairTimer;
  assert(timer);
  f.guest.sample('creator',id,[0,200,30]);
  assert.equal(g.repairTimer,timer);
  await f.flush();
  assert.equal(g.repairTimer,null);
  assert.equal(g.pending.size,0);
  f.guest.sample('creator',id,[1,200,30]);f.out.splice(0);
  assert(g.repairTimer);
  f.guest.away('creator',id);
  assert.equal(g.repairTimer,null);
  assert.equal(g.pending.size,0);
  await f.flush();
  assert(f.guest.back('creator',id,g.round));await f.flush();
  f.guest.sample('creator',id,[2,200,30],g.round);f.out.splice(0);
  assert(g.repairTimer);
  f.guest.drop('creator');
  assert.equal(g.repairTimer,null);
  assert.equal(g.pending.size,0);
});

test('brief timeout releases the device, reserves only a seat and needs an explicit fresh resume',async()=>{
  const f=pair(),id=await f.invite();
  const host=()=>f.host.peers.get('friend').grant,guest=()=>f.guest.peers.get('creator').grant;
  f.guest.sample('creator',id,[16,0,0]);const lost=f.out.splice(0);await f.deliver(lost[0]);f.out.length=0;
  f.advance(351);await f.flush();
  assert.equal(host().cause,'network');assert.equal(guest().cause,'network');
  assert.equal(host().device,null);assert.deepEqual(f.closed,[2]);
  f.host.hostState(true,false);f.host.hostState(true,true);f.advance(300);await f.flush();
  for(const p of lost)await f.deliver(p);
  assert.equal(f.frames.length,1);assert.equal(host().phase,'paused');
  assert(!f.guest.back('creator',id,0));
  assert(f.guest.back('creator',id,guest().round));await f.flush();
  for(const p of lost)await f.deliver(p);
  assert.equal(host().phase,'active');assert.equal(f.frames.length,1);
  f.guest.sample('creator',id,[0,0,0],guest().round);await f.flush();
  assert.equal(f.frames.length,2);
  f.advance(351);await f.flush();f.host.stopAll('emergency');await f.flush();
  assert.equal(f.grant(),undefined);assert.equal(guest(),null);assert.deepEqual(f.closed,[2,2]);
});

test('legacy peers still revoke immediately and only a current reliable stall can suspend a negotiated seat',async()=>{
  const f=pair(),id=await f.invite(),host=f.host.peers.get('friend').grant;
  const raw=round=>encode('stall',id,{round});
  assert.equal(decode(raw(0),true),null);assert.equal(decode(raw(-1)),null);
  f.host.receive('friend','h',raw(1),false);assert.equal(host.phase,'active');
  f.host.receive('friend','h',raw(0),false);await f.flush();assert.equal(host.cause,'network');
  assert(f.guest.back('creator',id,1));await f.flush();
  f.host.receive('friend','h',raw(0),false);assert.equal(host.phase,'active');
  f.host.drop('friend');assert.equal(f.grant(),undefined);
  const old=pair();assert(old.host.offer('friend','h','actions',2));
  await old.deliver(old.out.shift());
  for(const p of old.out.splice(0))if(JSON.parse(p.raw).op!=='recover')await old.deliver(p);
  await old.flush();assert(old.guest.accept('creator',old.grant()));await old.flush();
  old.advance(351);assert.equal(old.grant(),undefined);assert.deepEqual(old.closed,[2]);
});

test('immediate accept before the ordered capability replies still allows a safe pause',async()=>{
  const f=pair();
  assert(f.host.offer('friend','h','actions',2));
  await f.deliver(f.out.shift());
  const id=f.grant();assert(f.guest.accept('creator',id));await f.flush();
  const g=f.guest.peers.get('creator').grant;
  assert(g.retain&&g.recover&&g.realtime);
  assert.equal(g.phase,'active');
  f.host.hostState(true,false);await f.flush();assert.equal(g.phase,'paused');
  assert.equal(g.cause,'host');assert.deepEqual(f.closed,[2]);
});

test('host response is based only on the first echo of a valid current tick and clears on pause',async()=>{
  const f=pair();const grant=await f.invite();
  f.advance(23);
  f.guest.sample('creator',grant,[0,0,0]);await f.flush();
  assert.equal(f.log.findLast(s=>s.peers[0]?.peer==='friend').peers[0].responseMs,23);
  f.advance(15);f.guest.sample('creator',grant,[0,0,0]);await f.flush();
  assert.equal(f.host.peers.get('friend').grant.response,23);
  f.host.hostState(true,false);await f.flush();
  assert.equal(f.log.findLast(s=>s.peers[0]?.peer==='friend').peers[0].responseMs,null);
});

test('preview time is bounded and cannot start input after the offer expires',async()=>{
  const f=pair();assert(f.host.offer('friend','h','actions',2));const grant=f.grant();await f.flush();
  f.advance(21500);await f.flush();assert.equal(f.grant(),grant);
  f.advance(18501);await f.flush();assert(!f.guest.accept('creator',grant));assert.equal(f.frames.length,0);
});
