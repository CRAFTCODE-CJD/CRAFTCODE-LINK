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
    advance(ms,pollGuest=true){time+=ms;host.poll();if(pollGuest)guest.poll();},blur(){focused=false;guest.poll();},focus(){focused=true;guest.poll();}};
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
test('only applied pointer samples reach the local cursor, a missing overlay cannot revoke P2',async()=>{
  const seen=[];
  let canWrite=true;
  const f=pair(()=>({write:()=>canWrite,close(){}}));
  f.host.pointer=(ep,g,state)=>{
    seen.push([ep.peer,g.id,...state]);
    throw Error('overlay already gone');
  };
  const id=await f.invite();
  f.guest.sample('creator',id,[64,12,34]);
  const stale=f.out[0];
  await f.flush();await f.deliver(stale);
  assert.equal(f.grant(),id);
  canWrite=false;
  f.guest.sample('creator',id,[0,45,67]);await f.flush();
  assert(!f.grant());
  await f.deliver(stale);
  assert.deepEqual(seen,[['friend',id,64,12,34]]);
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
test('one turn owner, unique slots, no raw pads and no peer-selected slot or action codes',async()=>{
  const f=pair();assert(f.host.offer('friend','h','pointer',2));
  f.host.bind('b','second');
  assert(!f.host.offer('b','second','actions',3));
  assert(!f.host.offer('b','second','pad',2));assert(!f.host.offer('b','second','pad',5));
  assert(!f.host.offer('b','second','pad',3));
  const ok=encode('state',f.grant(),{state:[0,0,0],edge:0,seq:1,tick:1});
  assert(decode(ok,true));assert(!decode(ok,false));
  for(const raw of [null,ok.repeat(5),JSON.stringify({...JSON.parse(ok),slot:3}),'[]','{}'])assert(!decode(raw,true));
  assert(!input([4,0,0],'pointer'));assert(!input([1,1,1],'actions'));
  assert(!input([0,1.2,0],'both'));assert(!input([0,0,65536],'both'));
  assert(!input([1,0,0,0,0,-1,255],'pad'));assert(!input([1,-3,4,0,0,40,255],'pad'));
});
test('fresh complete state releases a button even when the previous snapshot was lost, stale pulses and floods are rejected',async()=>{
  const f=pair(),grant=await f.invite();
  const counts=[];f.host.delivery=k=>counts.push(k);
  f.host.receive('friend','h',encode('state',grant,{edge:1,seq:2,state:[0,1,1],tick:1}),true);
  assert.deepEqual(counts,['outOfOrder']);
  const apply=(seq,mask,tick=1)=>f.host.receive('friend','h',encode('state',grant,{edge:1,seq,state:[mask,1,1],tick}),true);
  f.guest.sample('creator',grant,[1,1,1]);await f.flush();
  apply(3,0);apply(2,1);assert.deepEqual(f.frames.map(x=>x.state[0]),[1,0]);
  f.advance(210);await f.flush();apply(4,0,2);f.advance(150);apply(5,1);
  assert.equal(f.frames.length,3);
  assert.deepEqual(counts,['outOfOrder','expired']);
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

test('unreliable heartbeats and bounded repairs unblock a lost short press without a second action',async()=>{
  const f=pair(),id=await f.invite();
  const g=f.guest.peers.get('creator').grant;
  assert(g.realtime);
  const counts=[];f.guest.delivery=k=>counts.push(k);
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
  assert.deepEqual(counts,['retries','retries']);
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

test('loss of the first fast heartbeat on resume releases the device without revoking P2',async()=>{
  for(const order of ['poll','receive']){
    const f=pair(),id=await f.invite();
    const host=()=>f.host.peers.get('friend').grant,guest=()=>f.guest.peers.get('creator').grant;
    f.blur();await f.flush();f.focus();
    const round=guest().round;
    assert(f.guest.back('creator',id,round));
    await f.deliver(f.out.shift()); // back
    await f.deliver(f.out.shift()); // start
    await f.deliver(f.out.shift()); // ready
    const lost=f.out.shift();
    assert.equal(JSON.parse(lost.raw).op,'beat');
    assert.equal(guest().phase,'starting');
    f.advance(351,order==='poll');
    await f.flush();
    assert.equal(host()?.id,id,order);assert.equal(guest()?.id,id);
    assert.equal(host().cause,'network');assert.equal(guest().cause,'network');
    assert.equal(host().device,null);assert.deepEqual(f.closed,[2,2]);
    await f.deliver(lost);assert.equal(guest().phase,'paused');
    assert(!f.guest.back('creator',id,round));
    assert(f.guest.back('creator',id,guest().round));await f.flush();
    await f.deliver(lost);
    f.guest.sample('creator',id,[4,0,0],round);
    f.guest.sample('creator',id,[16,0,0],guest().round);
    f.guest.sample('creator',id,[0,0,0],guest().round);
    await f.flush();assert.deepEqual(f.frames.map(x=>x.state[0]),[16,0]);
    f.host.stopAll('emergency');await f.flush();assert.deepEqual(f.closed,[2,2,2]);
  }
});

test('a late ready cannot reopen the device after an agreed start times out',async()=>{
  for(const path of ['poll','watchdog','legacy']){
    const closed=[];
    let lost;
    const f=pair(args=>{lost=args.lost;return {write:()=>assert.fail(),close:()=>closed.push(args.slot)};});
    assert(f.host.offer('friend','h','actions',2));const id=f.grant();
    await f.deliver(f.out.shift());
    if(path==='legacy')f.out.length=0;
    await f.flush();assert(f.guest.accept('creator',id));
    await f.deliver(f.out.shift()); // accept
    await f.deliver(f.out.shift()); // start
    const ready=f.out.shift();
    assert.equal(JSON.parse(ready.raw).op,'ready');
    assert.equal(f.host.peers.get('friend').grant.phase,'starting');
    if(path==='watchdog')lost('timeout');
    else f.advance(1001);
    await f.deliver(ready);await f.flush();
    assert.deepEqual(closed,[2]);assert.equal(f.frames.length,0);
    if(path==='legacy')assert.equal(f.grant(),undefined);
    else{
      assert.equal(f.grant(),id);
      assert.equal(f.host.peers.get('friend').grant.cause,'network');
      assert.equal(f.guest.peers.get('creator').grant.cause,'network');
      f.advance(12001);await f.flush();assert.equal(f.grant(),undefined);
    }
    assert.deepEqual(closed,[2]);
  }
});

test('a late ordered click straddling the heartbeat cutoff pauses without playing or losing the seat',async()=>{
  const f=pair(),id=await f.invite();
  f.guest.sample('creator',id,[0,0,0]);
  f.advance(20);await f.flush();
  f.guest.sample('creator',id,[16,0,0]);
  const down=f.out.splice(0).find(p=>!p.fast);
  f.advance(25);
  // Only heartbeat 2 arrives. All quick copies are lost.
  await f.deliver(f.out.splice(0).find(p=>p.host));
  f.guest.sample('creator',id,[0,0,0]);
  const up=f.out.splice(0).find(p=>!p.fast);
  assert.deepEqual([down,up].map(p=>JSON.parse(p.raw).tick),[1,2]);
  f.advance(306);
  // Ordered SCTP retry with a stale down, still-fresh up and a live seat.
  const frame=JSON.parse(down.raw);
  for(const ignored of [{...frame,op:'quick'},{...frame,tick:999},{...frame,state:[-1,0,0]}]){
    f.host.receive('friend','h',JSON.stringify(ignored),ignored.op==='quick');
    assert.equal(f.host.peers.get('friend').grant.phase,'active');
  }
  await f.deliver(down);await f.deliver(up);await f.flush();
  const guest=f.guest.peers.get('creator').grant;
  assert.equal(guest?.id,id);
  assert.equal(guest.cause,'network');assert.deepEqual(f.closed,[2]);
  assert(f.guest.back('creator',id,guest.round));await f.flush();
  await f.deliver(down);await f.deliver(up);await f.flush();
  assert.equal(guest.phase,'active');
  f.guest.sample('creator',id,[4,0,0],guest.round);
  f.guest.sample('creator',id,[0,0,0],guest.round);
  await f.flush();assert.deepEqual(f.frames.map(x=>x.state[0]),[0,4,0]);
  f.host.close();f.guest.close();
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

async function negotiate(f){
  assert(f.host.discover('friend','h'));assert(f.guest.discover('creator','g'));
  await f.flush();
  const ticket=f.host.peers.get('friend').ticket;
  assert(ticket);assert.equal(ticket,f.guest.peers.get('creator').ticket);
  return ticket;
}
test('request before capture, P3 counteroffer and no countdown still require both consents and a live guest',async()=>{
  const f=pair();
  f.host.select(null);
  const ticket=await negotiate(f);
  assert(!f.guest.requestSeat('creator','old','actions',2));
  assert(!f.guest.requestSeat('creator','g','pad',9));
  assert(!f.host.requestSeat('friend','h','actions',2));
  assert(f.guest.requestSeat('creator','g','actions',2));await f.flush();
  assert.equal(f.grant(),undefined);
  assert.deepEqual(f.host.peers.get('friend').request,{id:ticket,mode:'actions',slot:2});
  const offer=id=>f.host.offer('friend','h','both',3,id);
  assert(!offer(ticket));f.host.select({window:1});
  assert(!offer());assert(!offer(randomUUID()));assert(offer(ticket));await f.flush();
  const id=f.grant();f.advance(240000);await f.flush();
  assert.equal(f.log.at(-1).peers[0].offerMs,null);
  assert.equal(f.guest.peers.get('creator').grant.slot,3);
  assert.equal(f.host.peers.get('friend').grant.device,undefined);
  assert(!f.guest.accept('creator',ticket));f.blur();assert(!f.guest.accept('creator',id));
  f.focus();assert(f.guest.accept('creator',id));await f.flush();
  f.guest.sample('creator',id,[2,105,4]);await f.flush();
  assert.deepEqual(f.frames.map(x=>x.slot),[3]);
  f.advance(351);await f.flush();assert.deepEqual(f.closed,[3]);
});
test('a guest cancellation crossing an offer releases the slot, old tickets cannot be replayed',async()=>{
  const f=pair(),ticket=await negotiate(f);
  assert(f.guest.requestSeat('creator','g','actions',2));
  const request=f.out[0];await f.flush();
  assert(f.host.offer('friend','h','actions',2,ticket));
  const offer=f.out[0];
  assert(f.guest.dismissSeat('creator','g',ticket));await f.flush();
  assert(!f.grant());assert(!f.guest.peers.get('creator').grant);
  assert.notEqual(f.host.peers.get('friend').ticket,ticket);
  await f.deliver(request);await f.deliver(offer);
  assert(!f.host.peers.get('friend').request);assert(!f.guest.peers.get('creator').grant);
  assert(f.guest.requestSeat('creator','g','pad',3));await f.flush();
  assert(!f.host.dismissSeat('friend','h',ticket));
  assert(f.host.dismissSeat('friend','h',f.host.peers.get('friend').request.id));await f.flush();
  assert(!f.guest.peers.get('creator').request);assert.deepEqual(f.frames,[]);
});
test('one-sided ICE reconnection negotiates fresh requests and releases the previous device',async()=>{
  for(const side of ['host','guest'])for(const stage of ['request','offer','active']){
    const f=pair(),ticket=await negotiate(f);
    assert(f.guest.requestSeat('creator','g','actions',2));await f.flush();
    if(stage!=='request'){assert(f.host.offer('friend','h','actions',2,ticket));await f.flush();}
    const id=f.grant();
    if(stage==='active'){assert(f.guest.accept('creator',id));await f.flush();}
    // Same channel string here to prove the binding generation matters independently.
    const args=side==='host'?['friend','h']:['creator','g'];
    assert(f[side].bind(...args));assert(f[side].discover(...args));await f.flush();
    const host=f.host.peers.get('friend'),guest=f.guest.peers.get('creator');
    assert(!host.grant&&!guest.grant&&!host.request&&!guest.request);
    assert(host.ticket&&host.ticket!==ticket&&host.ticket===guest.ticket);
    assert.deepEqual(f.closed,stage==='active'?[2]:[]);
    if(id)assert(!f.guest.accept('creator',id));
    assert(f.guest.requestSeat('creator','g','actions',2));await f.flush();
    assert(f.host.offer('friend','h','actions',3,host.request.id));await f.flush();
    assert(f.guest.accept('creator',f.grant()));await f.flush();assert.equal(host.grant.phase,'active');
    f.host.close();f.guest.close();
  }
});
test('50 explicit requests and handbacks preserve responsiveness without silencing consent',async()=>{
  const f=pair(),ids=new Set();await negotiate(f);
  for(let turn=0;turn<50;turn++){
    const slot=2+turn%2;
    assert(f.guest.requestSeat('creator','g','actions',slot));await f.flush();
    const ticket=f.host.peers.get('friend').request.id;
    assert(!ids.has(ticket));ids.add(ticket);
    assert(f.host.offer('friend','h','actions',slot,ticket));await f.flush();
    assert(f.guest.accept('creator',f.grant()));await f.flush();
    f.guest.stop('creator',f.grant());await f.flush();f.advance(510);
    assert.equal(f.closed.length,turn+1);assert(!f.grant());
  }
});
test('only ordered, bounded, strictly typed seat preferences are accepted',()=>{
  const ticket=randomUUID(),fields={ticket,slot:2,mode:'actions'};
  assert(decode(encode('seatRequest',undefined,fields)));
  assert(!decode(encode('seatRequest',undefined,fields),true));
  for(const props of [{ticket:'bad'},{slot:2.5},{mode:'keyboard'},{slot:9},{slot:9,mode:'pad'},{grant:randomUUID()},{text:'x'}]){
    assert(!decode(encode('seatRequest',undefined,{...fields,...props})));
  }
  assert(!decode(encode('seatTicket',undefined,{ticket})));
  assert(!decode(encode('seatProbe',undefined,{epoch:ticket}),true));
});
test('keyboard focus follows the same permission across roster updates and never an adjacent player',async()=>{
  const {seatFocus}=await import('../src/renderer/play-seats.mjs');
  const focus=seatFocus(),calls=[];
  function button(action,s){
    const b={focus:options=>calls.push([b,options])};
    if(s)focus.mark(b,action,s);
    return b;
  }
  const close=button(),restore=(prev,list,expected)=>{
    calls.length=0;
    focus.restore(prev,{querySelectorAll:()=>list},close);
    assert.deepEqual(calls,expected?[[expected,{preventScroll:true}]]:[]);
  };
  const a={peer:'A',channel:'one',grant:'A2'},b={peer:'B',channel:'two',grant:'B3'};
  const before=button('revoke',a),next=button('revoke',b),same=button('revoke',{...a,phase:'paused'});
  restore(before,[next,same],same);
  restore(before,[next],close);
  for(const changed of [{grant:'A3'},{channel:'other'},{peer:'B'}]){
    restore(before,[button('revoke',{...a,...changed})],close);
  }
  const request={peer:'A',channel:'one',request:{id:'ticket'}};
  const deny=button('decline',request),review=button('review',request),other=button('decline',{...request,request:{id:'new'}});
  restore(deny,[review,other],close);
  restore(review,[button('choose',request)],close);
  const updated=button('decline',request);
  restore(deny,[review,updated],updated);
  updated.disabled=true;
  restore(deny,[review,updated],close);
  restore(button(),[next],null);
  restore(null,[next],null);
});

test('reviewing a request never silently switches to another player or to an unsolicited offer',async()=>{
  const {recipientSelection}=await import('../src/renderer/play-seats.mjs');
  const r=recipientSelection(),a={peer:'A',channel:'one',request:{id:'req'}},b={peer:'B',channel:'two'};
  assert.equal(r.resolve([a,b]),null);
  for(const change of [[],[b],[{...a,channel:'other'},b],[{...a,request:null}],[{...a,request:{id:'new'}}]]){
    r.pick(a);assert.equal(r.resolve([b,a]),a);
    assert.equal(r.resolve(change),null);assert.equal(r.resolve([a]),null);
  }
  r.pick(b);assert.equal(r.resolve([b]),b);
});

test('twenty legacy offers expire without opening a device or admitting late acceptance',async()=>{
  const f=pair();
  for(let i=0;i<20;i++){
    assert(f.host.offer('friend','h','actions',2));const grant=f.grant();await f.flush();
    assert.equal(f.log.at(-1).peers[0].offerMs,40000);
    f.advance(40001);await f.flush();
    assert(!f.grant());assert(!f.guest.accept('creator',grant));
    f.host.receive('friend','h',encode('accept',grant),false);
    assert(!f.grant());
  }
  assert.deepEqual(f.closed,[]);assert.deepEqual(f.frames,[]);
});
test('a late handshake cannot convert an existing timed invitation into a persistent one',async()=>{
  const f=pair();
  assert(f.host.offer('friend','h','actions',2));
  assert(f.guest.discover('creator','g'));await f.flush();
  assert.equal(f.log.at(-1).peers[0].offerMs,40000);
  f.advance(40001);await f.flush();
  assert(!f.grant());assert(f.guest.requestSeat('creator','g','actions',2));await f.flush();
  assert.equal(f.host.peers.get('friend').request.slot,2);
});

test('a guest pausing just before a stall can confirm the pause without keeping a live device',async()=>{
  for(const ms of [330,360,1200]){
    const f=pair(),id=await f.invite();
    const host=()=>f.host.peers.get('friend').grant,guest=()=>f.guest.peers.get('creator').grant;
    f.guest.sample('creator',id,[16,0,0]);await f.flush();
    assert.equal(f.frames.length,1);
    f.blur();f.advance(ms);await f.flush();
    assert.equal(host().cause,'guest');assert.equal(guest().cause,'guest');
    assert.equal(host().device,null);assert.deepEqual(f.closed,[2]);
    f.advance(14000);await f.flush();
    assert.equal(f.grant(),id);
    assert.equal(f.frames.length,1);
    assert(!f.guest.back('creator',id,guest().round));
    f.focus();assert(f.guest.back('creator',id,guest().round));await f.flush();
    assert.equal(host().phase,'active');assert.equal(f.frames.length,1);
    f.host.stopAll('emergency');await f.flush();
    assert.deepEqual(f.closed,[2,2]);
  }
});

test('only the current ordered pause acknowledgement can reserve a delayed seat',async()=>{
  const f=pair(),id=await f.invite();
  f.blur();f.advance(360);
  await f.deliver(f.out.shift());await f.deliver(f.out.shift());
  const confirm=f.out.shift();
  assert.equal(JSON.parse(confirm.raw).op,'confirmAway');
  assert.equal(decode(confirm.raw,true),null);
  const g=f.host.peers.get('friend').grant;
  assert.equal(g.cause,'network');
  for(const data of [
    encode('confirmAway',id,{round:0}),encode('confirmAway',id,{round:g.round,slot:2}),
    encode('confirmAway',id,{round:g.round+1}),encode('confirmAway',randomUUID(),{round:g.round})
  ])f.host.receive('friend','h',data,false);
  assert.equal(g.cause,'network');
  f.host.receive('friend','stale',confirm.raw,false);
  assert.equal(g.cause,'network');
  f.advance(12001);await f.deliver(confirm);await f.flush();
  assert.equal(f.grant(),undefined);assert.deepEqual(f.closed,[2]);
});

test('one keyboard owner, a late neutral receipt and a new seat never overlap',async()=>{
  for(const outcome of ['neutral','failed','cancelled']){
    const first=Promise.withResolvers(),opened=[],closed=[],started=[],room={};
    const route={room,wire:{},link:{},role:'host'};
    const host=new PlaySession({now:()=>0,route:()=>route,changed(){},
      send:(peer,channel,raw)=>{if(JSON.parse(raw).op==='start')started.push(peer);return true;},
      open:async({slot,trackClose})=>{
        opened.push(slot);
        if(slot===2)trackClose(first.promise);
        return {write:()=>true,close:()=>closed.push(slot)};
      }});
    host.select({});
    for(const n of ['a','b'])assert(host.bind(n,n));
    const accept=n=>host.receive(n,n,encode('accept',host.peers.get(n).grant.id),false);
    assert(host.offer('a','a','actions',2));await accept('a');
    assert(!host.offer('b','b','both',3));assert(!host.offer('b','b','pad',3));
    const old=host.peers.get('a').grant.id;
    host.stop('a',old);assert(host.offer('b','b','both',3));
    const pending=accept('b');
    await new Promise(setImmediate);assert.deepEqual(opened,[2]);assert.deepEqual(closed,[2]);
    host.receive('a','a',encode('accept',old),false);
    if(outcome==='cancelled')host.stopAll();
    first.resolve(outcome!=='failed');await pending;
    assert.equal(host.uncertain,outcome==='failed');
    assert.deepEqual(started,outcome==='neutral'?['a','b']:['a']);
    host.close();assert.deepEqual(closed,opened);
  }
});
test('a guest pad preference P1–P8 requires a fresh keyboard counteroffer, including after pause',async()=>{
  const f=pair(),ticket=await negotiate(f);
  assert(f.guest.requestSeat('creator','g','pad',8));await f.flush();
  assert(!f.host.offer('friend','h','pad',8,ticket));
  assert(f.host.offer('friend','h','actions',8,ticket));await f.flush();
  const id=f.grant(),remote=f.guest.peers.get('creator').grant;
  assert.equal(remote.mode,'actions');assert.equal(remote.keysForPad,true);
  assert(f.guest.accept('creator',id));await f.flush();
  f.guest.sample('creator',id,[1,0,0,0,0,0,0]);await f.flush();assert.deepEqual(f.frames,[]);
  f.guest.sample('creator',id,[16,0,0]);await f.flush();
  f.host.hostState(true,false);await f.flush();
  f.guest.sample('creator',id,[8,0,0]);await f.flush();
  f.host.hostState(true,true);await f.flush();
  assert(f.guest.back('creator',id,remote.round));await f.flush();
  f.guest.sample('creator',id,[8,0,0],remote.round);await f.flush();
  assert.deepEqual(f.frames.map(x=>[x.slot,x.state[0]]),[[8,16],[8,8]]);
  f.host.close();f.guest.close();
});
test('Chrome address consent is local to one text invitation and held buttons never send Space or Enter while typing',async t=>{
  const devices=[],frames=[];
  const f=pair(args=>{devices.push(args);return {close(){},write:state=>{frames.push(state);return true;},key:()=>true};});
  t.after(()=>{f.host.close();f.guest.close();});
  await negotiate(f);
  const offer=(text,addressBar)=>f.host.offer('friend','h','both',2,undefined,text,false,addressBar);
  assert(!offer(false,true));assert(!offer(true,1));assert(offer(true,true));
  assert(!f.out.some(p=>p.raw.includes('addressBar')));await f.flush();
  const id=f.grant(),local=f.host.peers.get('friend').grant,remote=f.guest.peers.get('creator').grant;
  assert.equal(remote.addressBar,undefined);
  assert(f.guest.accept('creator',id,true));await f.flush();
  assert.equal(devices[0].addressBar,true);
  assert(!JSON.stringify(f.log).includes('addressBar'));
  for(const mask of [17,17,0]){
    f.guest.sample('creator',id,[mask|64|128,12,34]);
    assert(f.out.length);
    for(const p of f.out){
      const m=JSON.parse(p.raw);
      assert.deepEqual(m.state,[mask,12,34]);
      // Simulate an older guest that still maps game buttons to edit keys.
      m.state[0]|=64|128;p.raw=JSON.stringify(m);
    }
    await f.flush();
  }
  assert.deepEqual(frames,[[17,12,34],[17,12,34],[0,12,34]]);
  f.host.hostState(true,false);await f.flush();
  assert(!local.text&&!local.addressBar);
  f.host.hostState(true,true);await f.flush();
  assert(f.guest.back('creator',id,remote.round));await f.flush();
  assert(!devices[1].text&&!devices[1].addressBar);
  f.guest.sample('creator',id,[64|128,12,34],remote.round);await f.flush();
  assert.deepEqual(frames.at(-1),[64|128,12,34]);
  f.host.stop('friend',id);await f.flush();
  assert(offer(true));await f.flush();
  assert(f.guest.accept('creator',f.grant(),true));await f.flush();
  assert(devices[2].text&&!devices[2].addressBar);
});
test('discrete Esc and typed characters need current bilateral consent, round and replay checks',async()=>{
  const devices=[],keys=[];
  const f=pair(args=>{devices.push(args);return {close(){},write:()=>true,key:(state)=>{keys.push(state);return true;}};});
  await negotiate(f);
  assert(f.host.peers.get('friend').commands&&f.guest.peers.get('creator').commands);
  assert(!f.host.offer('friend','h','actions',2,undefined,true));
  assert(f.host.offer('friend','h','both',2,undefined,true));await f.flush();
  const id=f.grant(),key=(state,round=0)=>f.guest.key('creator',id,state,round);
  const local=f.host.peers.get('friend').grant,remote=f.guest.peers.get('creator').grant;
  assert(remote.text&&local.text);assert(!f.guest.accept('creator',id));
  f.host.receive('friend','h',encode('accept',id),false);assert.equal(local.phase,'offered');
  assert(!key([1024]));assert(f.guest.accept('creator',id,true));await f.flush();
  assert.equal(devices[0].text,true);
  assert(key([1024]));assert(!key([1024]));assert(key([2048,0x401]));
  const [escape,letter]=f.out.splice(0);assert(!escape.fast&&!letter.fast);
  await f.deliver({...escape,fast:true});await f.deliver({...letter,channel:'old',fast:true});
  assert.deepEqual(keys,[]);
  await f.deliver(escape);await f.deliver(escape);await f.deliver(letter);await f.deliver(letter);
  assert.deepEqual(keys,[[1024],[2048,0x401]]);
  devices[0].textStatus(true);await f.flush();assert(remote.textBlocked);
  devices[0].textStatus(false);await f.flush();assert(!remote.textBlocked);
  assert(key([2048,65]));const delayed=f.out.shift();
  f.host.hostState(true,false);await f.flush();
  assert(!remote.text&&remote.textDisabled&&local.textDisabled);
  await f.deliver(delayed);assert.equal(keys.length,2);
  f.host.hostState(true,true);await f.flush();
  assert(f.guest.back('creator',id,remote.round));await f.flush();
  assert(!devices[1].text);assert(!key([2048,65],remote.round));
  devices[0].textStatus(true);await f.flush();assert(!remote.textBlocked);
  await f.deliver(delayed);assert.equal(keys.length,2);
  f.host.close();f.guest.close();
});
test('ordered text survives one delayed burst, with independent input and receive bounds and no stale edits',async t=>{
  const keys=[];
  const f=pair(()=>({close(){},write:()=>true,key:state=>{keys.push(state);return true;}}));
  t.after(()=>{f.host.close();f.guest.close();});
  await negotiate(f);
  assert(f.host.offer('friend','h','both',2,undefined,true));await f.flush();
  const id=f.grant(),type=c=>f.guest.key('creator',id,[2048,c],0);
  assert(f.guest.accept('creator',id,true));await f.flush();
  // The ordered channel can deliver 320 ms of normal typing at once.
  const burst=[],codes=[0x42f,65,32,8,13];
  for(const code of codes){
    if(burst.length){f.advance(80);await f.flush();}
    assert(type(code));burst.push(f.out.shift());
  }
  for(const packet of burst)await f.deliver(packet);
  assert.deepEqual(keys,codes.map(c=>[2048,c]));
  // The guest still has a maximum of four tokens even after idle.
  for(let i=0;i<3;i++)assert(type(32));
  assert(!type(32));await f.flush();assert.equal(keys.length,8);
  // A sender ignoring the client bucket cannot flood the native helper.
  const last=decode(burst.at(-1).raw);
  const edit=(seq,tick=last.tick)=>f.host.receive('friend','h',encode('key',id,{seq,tick,state:[2048,13],round:0}),false);
  for(let i=9;i<=30;i++)edit(i);
  assert.equal(keys.length,9);
  f.guest.sample('creator',id,[0,100,100]);await f.flush();
  f.advance(70);await f.flush();
  assert.equal(keys.length,9,'no deferred edits');
  edit(31,decode(burst[0].raw).tick);
  assert.equal(keys.length,9,'expired key was refused');
  edit(32);edit(33);
  assert.equal(keys.length,10,'15/s refilled one token in 70 ms');
  assert.equal(f.grant(),id);
});
test('legacy peers get fixed movement only and no driver, text grant, or Esc',async()=>{
  const f=pair();assert(!f.host.offer('friend','h','both',2,undefined,true));
  const id=await f.invite();assert(!f.guest.key('creator',id,[1024],0));
  assert(!f.guest.key('creator',id,[2048,65],0));assert(!f.guest.key('creator',id,[1024,0,0],0));
  f.guest.sample('creator',id,[16,0,0]);await f.flush();
  assert.deepEqual(f.frames.map(e=>e.state),[[16,0,0]]);
  f.host.close();f.guest.close();
  const legacy=pair(),grant=randomUUID();
  legacy.guest.receive('creator','g',encode('offer',grant,{slot:1,mode:'pad'}),false);
  assert(!legacy.guest.peers.get('creator').grant);
  assert.equal(JSON.parse(legacy.out.at(-1).raw).op,'decline');
});
test('duplicate, late and interleaved analog stick edges do not revoke keys',async()=>{
  const f=pair();await negotiate(f);
  assert(f.host.offer('friend','h','actions',2));await f.flush();
  const id=f.grant();assert(f.guest.accept('creator',id));await f.flush();
  const taps=[4,8,16,32,12,24,48,36,0];
  for(let i=0;i<180;i++){
    const mask=taps[i%taps.length];
    f.guest.sample('creator',id,[mask,0,0]);
    const packets=f.out.splice(0);
    for(const p of packets.slice().reverse()){await f.deliver(p);await f.deliver(p);}
    await f.flush();f.advance(60);await f.flush();
    assert.equal(f.grant(),id);
  }
  assert.equal(f.frames.length,180);
  assert(f.frames.every((entry,i)=>entry.state[0]===taps[i%taps.length]));
  f.host.close();f.guest.close();
});

test('XInput requires a compatible pair, two explicit approvals and fresh neutral at each attachment',async()=>{
  const devices=[],frames=[];
  const f=pair(args=>{
    assert.equal(args.xbox,true);
    const device={xboxIndex:0,close(){this.closed=true;},write(state){frames.push(state);return true;}};
    devices.push(device);return device;
  });
  const offer=(slot=2,consent=true)=>f.host.offer('friend','h','xbox',slot,undefined,false,consent);
  assert(!offer());
  await negotiate(f);
  assert(!f.guest.requestSeat('creator','g','xbox',2));
  assert(!offer(2,false));assert(!offer(5));assert(offer());
  await f.flush();
  const id=f.grant();
  assert(!f.guest.accept('creator',id));
  await f.host.receive('friend','h',encode('accept',id),false);
  assert.equal(devices.length,0);
  assert(f.guest.accept('creator',id,false,true));await f.flush();
  assert.equal(devices.length,1);
  const on=[0x4111,11,0,32767,-32767,129,255],zero=Array(7).fill(0);
  for(const sample of [on,[1,5,7],[1024],[-1,...on.slice(1)],[0,0,0,0,0,0,256]])
    f.guest.sample('creator',id,sample);
  assert.deepEqual(frames,[]);assert.deepEqual(f.out,[]);
  const forged=encode('edge',id,{seq:1,edge:1,state:on,tick:1});
  f.host.receive('friend','h',forged,false);
  assert.deepEqual(frames,[]);
  for(const state of [zero,on])f.guest.sample('creator',id,state);
  await f.flush();assert.deepEqual(frames,[zero,on]);
  assert(!f.guest.key('creator',id,[1024],0));
  assert(!f.guest.key('creator',id,[4096,1,1,1],0));
  f.host.hostState(true,false);await f.flush();assert(devices[0].closed);
  f.host.hostState(true,true);await f.flush();assert.equal(devices.length,1);
  const round=f.guest.peers.get('creator').grant.round;
  assert(f.guest.back('creator',id,round));await f.flush();
  assert.equal(devices.length,2);
  f.guest.sample('creator',id,on,round);await f.flush();assert.equal(frames.length,2);
  f.guest.sample('creator',id,zero,round);await f.flush();assert.deepEqual(frames,[zero,on,zero]);
  f.host.stopAll('emergency');await f.flush();assert(devices[1].closed);
  f.host.close();f.guest.close();
});
test('XInput power follows both consents and waits for device cleanup even across pauses',async()=>{
  for(const confirmed of [true,false]){
    const close=Promise.withResolvers(),events=[];
    const f=pair(args=>{
      args.trackClose(close.promise);
      events.push('open');
      return {xboxIndex:0,write:()=>true,close:()=>events.push('close')};
    });
    f.host.openPower=()=>{
      events.push('lease');
      return {ready:Promise.resolve(true),healthy:()=>true,finish:async ok=>{events.push(ok);return ok;}};
    };
    await negotiate(f);
    assert(!f.host.offer('friend','h','xbox',2));
    assert(f.host.offer('friend','h','xbox',2,undefined,false,true));
    await f.flush();
    const id=f.grant();
    assert(!f.guest.accept('creator',id));
    assert.deepEqual(events,[]);
    assert(f.guest.accept('creator',id,false,true));await f.flush();
    assert.deepEqual(events,['lease','open']);
    f.host.hostState(true,false);await f.flush();
    assert.deepEqual(events,['lease','open','close']);
    f.host.stopAll('emergency');f.host.stopAll('emergency');await f.flush();
    assert.deepEqual(events,['lease','open','close']);
    close.resolve(confirmed);
    assert.equal(await f.host.whenReleased(),confirmed);
    assert.deepEqual(events,['lease','open','close',confirmed]);
    f.host.close();f.guest.close();
  }
});

test('revoking a seat while the dedicated controller wakes never creates a pad',async()=>{
  const ready=Promise.withResolvers(),events=[];
  const f=pair(()=>{events.push('open');throw Error('revoked');});
  f.host.openPower=()=>{
    events.push('lease');
    return {ready:ready.promise,healthy:()=>true,finish:async ok=>{await ready.promise;events.push(ok);return ok;}};
  };
  await negotiate(f);
  assert(f.host.offer('friend','h','xbox',2,undefined,false,true));await f.flush();
  assert(f.guest.accept('creator',f.grant(),false,true));
  const pending=f.flush();
  assert.deepEqual(events,['lease']);
  f.host.stopAll('emergency');ready.resolve(true);
  await pending;assert(await f.host.whenReleased());
  assert.deepEqual(events,['lease',true]);
  f.host.close();f.guest.close();
});
