'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {PlaySession}=require('../src/play/session.cjs');
const {encode,decode}=require('../src/play/protocol.cjs');
async function setup(count=2,restore=false){
  const pins=Array.from({length:count},()=>({}));
  let now=0;
  const queue=[],sessions=[],routes=[],closed=[],writes=[],retired=[],states=[],barriers=[];
  const rooms=Array.from({length:count},()=>({}));
  function link(i,j,room=rooms[i]){
    routes[i]??={};
    routes[i][j]={...(restore&&{continuity:(pins[i][j]??=Object.freeze({}))}),role:i?'guest':'host',room,wire:{},link:{card:{id:'person'+j,device:'device'+j}}};
    sessions[i].bind(String(j),'link'+j);
    sessions[i].discover(String(j),'link'+j);
  }
  async function flush(){
    let n=0;
    while(queue.length){
      assert(++n<120,'ordered exchange must converge');
      const {to,from,raw,fast}=queue.shift();
      await sessions[to].receive(String(from),'link'+from,raw,fast);
    }
  }
  for(let i=0;i<count;i++){
    sessions.push(new PlaySession({
      ...(restore&&{mayRestore:r=>r.room===rooms[i]&&r.role===(i?'guest':'host')&&
        Object.entries(pins[i]).some(([j,pin])=>pin===r.continuity&&r.person==='person'+j&&r.device==='device'+j)}),
      now:()=>now,route:j=>routes[i][j],retire:()=>retired.push(i),
      changed:s=>states[i]=s,send:(j,ch,raw,fast)=>{queue.push({from:i,to:+j,raw,fast});return true;},
      open:({trackClose,mode})=>{
        if(barriers[i])trackClose(barriers[i].promise);
        return {xboxIndex:mode==='xbox'?0:undefined,write:frame=>{writes.push([i,frame[0]]);return true;},close:()=>closed.push(i)};
      }}));
    if(i){link(0,i);link(i,0);}
  }
  await flush();
  const ep=(i,j)=>sessions[i].peers.get(String(j));
  const act=(i,j,op,bid=ep(i,j).bid)=>sessions[i].game.action(ep(i,j),op,bid);
  const grant=async(i,j)=>{
    const a=sessions[i],b=sessions[j];
    a.select({window:13+i});
    assert(b.requestSeat(String(i),'link'+i,'actions',2));await flush();
    assert(a.offer(String(j),'link'+j,'actions',3,ep(i,j).request.id));await flush();
    assert.equal(ep(j,i).grant.slot,3);
    const id=ep(i,j).grant.id;
    assert(b.accept(String(i),id));await flush();
    assert.equal(ep(j,i).grant.phase,'active');
    b.sample(String(i),id,[16,0,0]);await flush();
    return id;
  };
  return {pins,advance(ms){now+=ms;for(const s of sessions)s.poll();},
    sessions,ep,link,act,grant,retired,writes,states,routes,closed,barriers,flush,queue,
    next(){now+=3100;for(const s of sessions)s.poll();}};
}
test('20 round trips change only the game host, each turn needs a fresh verified target and grant',async()=>{
  const f=await setup();
  const [a,b]=f.sessions;
  for(let i=0;i<20;i++){
    const old=a.game.capture('host'),oldBid=f.ep(1,0).bid;
    const grant=await f.grant(0,1);
    assert(f.act(1,0,'gamePropose'));await f.flush();
    assert.equal(f.ep(0,1).grant.phase,'active');
    assert(f.act(0,1,'gameApprove'));await f.flush();
    assert.equal(f.states[0].peers[0].gameRole,'guest');
    assert.equal(f.states[1].peers[0].gameRole,'host');
    assert.equal(a.game.capture('host'),null);
    assert(b.game.capture('guest'));assert(!b.target&&!a.target);
    assert(!f.ep(0,1).grant&&!f.ep(1,0).grant);
    assert(!b.offer('0','link0','actions',2));
    b.sample('0',grant,[32,0,0]);await f.flush();
    assert.equal(f.writes.length,i*2+1);
    await f.grant(1,0);
    assert(i%2?f.act(0,1,'gameReturn'):f.act(1,0,'gameReturn'));await f.flush();
    assert.deepEqual(f.closed.slice(-2),[0,1]);
    assert.deepEqual(f.writes.slice(-2),[[0,16],[1,16]]);
    assert.equal(f.ep(0,1).route.role,'host');assert.equal(f.ep(1,0).route.role,'guest');
    assert(a.game.capture('host')&&a.game.capture('host')!==old&&!b.game.capture('guest'));
    assert(!f.act(0,1,'gameApprove',oldBid));
    assert(!b.target&&!a.target);
    f.next();await f.flush();
  }
});
test('simultaneous cancellation and handover cannot enable capture, stale approvals and duplicate swap ignored',async()=>{
  const f=await setup();
  const previous=f.ep(1,0).bid;
  assert(f.act(1,0,'gamePropose'));await f.flush();
  assert(f.act(1,0,'gameDismiss'));assert(f.act(0,1,'gameApprove'));await f.flush();
  assert.equal(f.states[0].game.phase,'local');
  assert.equal(f.states[1].game.phase,'local');
  assert.notEqual(f.ep(1,0).bid,previous);
  assert(f.act(1,0,'gamePropose'));await f.flush();
  f.sessions[1].receive('0','link0',encode('gameSwap',undefined,{ticket:previous}),false);
  assert(!f.sessions[1].game.capture('guest'));
  assert(f.act(0,1,'gameDismiss'));await f.flush();
  assert(!f.ep(1,0).proposed);
});
test('a seat probe racing a cancelled host proposal cannot leave the creator stuck offering',async()=>{
  const f=await setup();
  const [creator,guest]=f.sessions;
  const id=await f.grant(0,1),bid=f.ep(1,0).bid;
  assert(f.act(1,0,'gamePropose'));await f.flush();
  guest.stop('0',id);
  assert(guest.discover('0','link0'));
  assert(f.act(1,0,'gameDismiss'));
  // The creator sees the probe before deciding. Its duplicate gameReady
  // is already in transit when the cancellation crosses the approval.
  while(decode(f.queue[0].raw)?.op!=='gameCancel'){
    const p=f.queue.shift();assert.equal(p.from,1);
    await creator.receive('1','link1',p.raw,p.fast);
  }
  assert(f.queue.some(p=>decode(p.raw)?.op==='gameReady'));
  assert(f.act(0,1,'gameApprove'));await f.flush();
  assert.equal(creator.game.phase,'local');
  assert.equal(guest.game.phase,'local');
  assert(!guest.game.capture('guest'));
  assert.notEqual(f.ep(1,0).bid,bid);
  assert(f.act(1,0,'gamePropose'));await f.flush();
  assert(f.act(0,1,'gameApprove'));await f.flush();
  assert.equal(creator.game.phase,'live');
});

test('a different guest cannot use a delegated turn or hand it back, late join is view only',async()=>{
  const f=await setup(3);
  assert(f.act(1,0,'gamePropose'));assert(f.act(2,0,'gamePropose'));await f.flush();
  assert(f.act(0,1,'gameApprove'));await f.flush();
  assert.equal(f.states[2].game.phase,'watch');
  assert(!f.sessions[2].requestSeat('0','link0','actions',2));
  f.sessions[0].receive('2','link2',encode('gameBack',undefined,{ticket:f.ep(0,1).bid}),false);
  assert.equal(f.states[0].game.phase,'live');
  f.link(0,2);f.link(2,0);await f.flush();
  assert.equal(f.states[2].game.phase,'watch');
  assert(!f.act(0,2,'gameApprove'));
  assert(f.act(1,0,'gameReturn'));await f.flush();
  assert.equal(f.states[2].game.phase,'local');
  assert(f.sessions[2].requestSeat('0','link0','actions',2));await f.flush();
});
test('waiting for native release, stale release after rebind and an unverified close cannot grant control',async()=>{
  for(const mode of ['success','rebind','fail']){
    const f=await setup();
    f.barriers[0]=Promise.withResolvers();
    await f.grant(0,1);
    assert(f.act(1,0,'gamePropose'));await f.flush();assert(f.act(0,1,'gameApprove'));await f.flush();
    assert(!f.sessions[0].game.capture('host')&&!f.sessions[1].game.capture('guest'));
    assert.equal(f.states[0].game.phase,'releasing');assert.deepEqual(f.closed,[0]);
    if(mode==='rebind'){f.link(0,1);f.link(1,0);await f.flush();}
    f.barriers[0].resolve(mode!=='fail');await new Promise(setImmediate);await f.flush();
    assert.equal(f.states[0].game.phase,mode==='success'?'live':mode==='fail'?'failed':'local');
    assert.equal(!!f.sessions[1].game.capture('guest'),mode==='success');
  }
});
test('lost direct identity retires a delegated game and prevents delayed seat confirmation',async()=>{
  const f=await setup();assert(f.act(1,0,'gamePropose'));await f.flush();assert(f.act(0,1,'gameApprove'));await f.flush();
  await f.grant(1,0);
  f.routes[1][0].link.card.device='different';
  assert(!f.sessions[1].game.capture('guest'));
  f.sessions[1].poll();assert.deepEqual(f.closed,[1]);assert(!f.sessions[1].target);
  f.sessions[0].drop('1');assert(!f.sessions[0].target);
  f.link(0,1);f.link(1,0);await f.flush();
  assert(!f.ep(0,1).grant&&!f.ep(1,0).grant);
  assert.equal(f.states[0].game.phase,'local');
});
test('role messages require the ordered lane and exact bounded fields',()=>{
  for(const op of ['gameAsk','gameSwap','gameLive','gameBack','gameCancel','gameRecall','gameFault','gameReady','gameBusy',
    'gameCarry','gameCarried','gameResume','gameResumed','gameResumeReady','gameSeries']){
    const fields={ticket:randomUUID()};
    if(op==='gameSeries'){
      fields.match=randomUUID();
      assert(!decode(encode(op,undefined,fields)));
      fields.series=randomUUID();
      assert(!decode(encode(op,undefined,{...fields,match:'bad'})));
      assert(!decode(encode(op,undefined,{...fields,series:null})));
    }
    if(/^game(Carr|Resume)/.test(op)){
      assert(!decode(encode(op,undefined,fields)));
      fields.prior=randomUUID();
      assert(!decode(encode(op,undefined,{...fields,prior:'invalid'})));
    }
    if(op==='gameReady'||op==='gameBusy'){fields.host=randomUUID();fields.guest=randomUUID();}
    const raw=encode(op,undefined,fields);
    assert(decode(raw));assert(!decode(raw,true));
    assert(!decode(encode(op,undefined,{...fields,window:1})));
    assert(!decode(encode(op,undefined,{...fields,ticket:'x'})));
  }
});

test('a clearance from the same player and device in a different room cannot release a delegated game',async()=>{
  const f=await setup();
  assert(f.act(1,0,'gamePropose'));await f.flush();
  assert(f.act(0,1,'gameApprove'));await f.flush();
  await f.grant(1,0);
  const creator=f.sessions[0];
  creator.drop('1');
  f.link(0,1,{});await f.flush();
  const ticket=f.ep(0,1).bid;
  assert(ticket);
  creator.receive('1','link1',encode('gameClear',undefined,{ticket}),false);
  assert.equal(creator.game.phase,'reconnecting');
  assert(!creator.game.capture('host'));
  f.link(0,1);await f.flush();
  assert.equal(creator.game.phase,'local');
  assert(creator.game.capture('host'));
  assert(!f.ep(0,1).grant&&!f.ep(1,0).grant);
});

test('one-sided retry reestablishes proposals but never the delegated grant',async()=>{
  for(const [i,j] of [[0,1],[1,0]]){
    const f=await setup();
    assert(f.act(1,0,'gamePropose'));await f.flush();
    assert(f.act(0,1,'gameApprove'));await f.flush();
    const old=f.ep(1,0).bid;
    await f.grant(1,0);
    f.link(i,j);await f.flush();
    assert(!f.ep(1,0).grant&&!f.ep(0,1).grant);
    assert.deepEqual(f.closed,[1]);
    assert(!f.act(1,0,'gamePropose',old));
    assert(f.act(1,0,'gamePropose'));await f.flush();
    assert(f.ep(0,1).proposed);
    assert(f.act(0,1,'gameApprove'));await f.flush();
    assert.equal(f.states[0].game.phase,'live');
  }
});

test('rebind while the guest helper is exiting cannot skip neutralization or lose the new host ticket',async()=>{
  const f=await setup();
  assert(f.act(1,0,'gamePropose'));await f.flush();
  assert(f.act(0,1,'gameApprove'));await f.flush();
  f.barriers[1]=Promise.withResolvers();
  await f.grant(1,0);
  f.link(1,0);await f.flush();
  assert.equal(f.states[1].game.phase,'releasing');
  assert(!f.sessions[1].game.capture('guest'));
  f.barriers[1].resolve(true);
  await new Promise(setImmediate);await f.flush();
  assert.equal(f.states[1].game.phase,'local');
  assert.equal(f.ep(1,0).bid,f.ep(0,1).bid);
  assert(f.act(1,0,'gamePropose'));
});
test('a late native key release must precede resume even on the same window and grant',async()=>{
  const f=await setup();
  f.barriers[0]=Promise.withResolvers();
  const id=await f.grant(0,1);
  f.sessions[0].hostState(true,false);await f.flush();
  f.sessions[0].hostState(true,true);await f.flush();
  const guest=f.sessions[1];
  assert(guest.back('0',id,f.ep(1,0).grant.round));
  const packet=f.queue.shift();
  const resume=f.sessions[0].receive('1','link1',packet.raw,packet.fast);
  assert.equal(f.ep(0,1).grant.phase,'waiting');
  assert.equal(f.sessions[0].closing.size,1);
  f.barriers[0].resolve(true);f.barriers[0]=null;
  await resume;await f.flush();
  assert.equal(f.ep(1,0).grant.phase,'active');
});

test('negative device release acknowledgement stays failed through drop, rebind and a late clearance',async()=>{
  const f=await setup();
  assert(f.act(1,0,'gamePropose'));await f.flush();assert(f.act(0,1,'gameApprove'));await f.flush();
  f.barriers[1]=Promise.withResolvers();await f.grant(1,0);
  assert(f.act(1,0,'gameReturn'));await f.flush();
  f.barriers[1].resolve(false);await new Promise(setImmediate);await f.flush();
  for(const s of f.sessions)assert.equal(s.game.phase,'failed');
  f.link(0,1);f.link(1,0);await f.flush();
  f.sessions[0].receive('1','link1',encode('gameClear',undefined,{ticket:f.ep(0,1).bid}),false);
  for(const s of f.sessions){
    assert.equal(s.game.phase,'failed');
    assert(!s.game.capture('host'));assert(!s.game.capture('guest'));
  }
});

test('failed neutralization during a rebind reaches the creator even if the old channel is gone',async()=>{
  for(const [i,j] of [[1,0],[0,1]]){
    const f=await setup();
    assert(f.act(1,0,'gamePropose'));await f.flush();
    assert(f.act(0,1,'gameApprove'));await f.flush();
    f.barriers[1]=Promise.withResolvers();await f.grant(1,0);
    f.link(i,j);await f.flush();
    assert.equal(f.states[0].game.phase,'reconnecting');
    assert.equal(f.states[1].game.phase,'releasing');
    f.barriers[1].resolve(false);await new Promise(setImmediate);await f.flush();
    for(const s of f.sessions){
      assert.equal(s.game.phase,'failed');
      assert(!s.game.capture('host'));assert(!s.game.capture('guest'));
    }
  }
});

async function delegated(barrier){
  const f=await setup(2,true);
  assert(f.act(1,0,'gamePropose'));await f.flush();
  assert(f.act(0,1,'gameApprove'));await f.flush();
  f.barriers[1]=barrier;
  f.initial=await f.grant(1,0);
  f.cut=()=>{
    f.queue.length=0;
    f.sessions[0].drop('1');f.sessions[1].drop('0');
  };
  f.repair=async()=>{f.link(0,1);f.link(1,0);await f.flush();};
  return f;
}

test('delegated game keeps the same window and slot through two-sided and both unilateral rebinds',async()=>{
  const f=await delegated(),[creator,host]=f.sessions;
  const target=host.target,authority=host.game.capture('guest');
  let old=f.initial;
  for(const side of ['both','creator','host','both']){
    const retired=f.retired.length,closed=f.closed.length;
    if(side==='both'){
      f.cut();
      for(const s of f.sessions){
        assert(s.game.snapshot().delegation.waiting);
        assert.equal(s.game.capture('guest'),null);
        assert.equal(s.recovery.saved.size,1);
      }
      await f.repair();
    }else{
      const i=side==='creator'?0:1;
      f.link(i,1-i);await f.flush();
    }
    assert.equal(f.retired.length,retired);
    assert.equal(f.closed.length,closed+1);
    assert.equal(host.target,target);
    assert.equal(host.game.capture('guest'),authority);
    assert.equal(creator.game.capture('host'),null);
    const g=f.ep(0,1).grant;
    assert.equal(g?.phase,'paused',side);
    assert.equal(g.slot,3);assert.notEqual(g.id,old);
    assert.equal(g.id,f.ep(1,0).grant.id);
    assert.equal(g.text,false);
    assert(!creator.back('1',old,g.round));
    assert(creator.back('1',g.id,g.round));await f.flush();
    assert.equal(g.phase,'active');
    const before=f.writes.length;
    creator.sample('1',old,[16,0,0],g.round);await f.flush();
    assert.equal(f.writes.length,before);
    creator.sample('1',g.id,[16,0,0],g.round);await f.flush();
    assert(f.writes.length>before);
    old=g.id;
  }
  assert(f.act(1,0,'gameReturn'));await f.flush();
  for(const s of f.sessions)assert.equal(s.game.phase,'local');
});

test('both participants can veto a delegated seat while disconnected, including on source change',async()=>{
  for(const veto of ['return','emergency','window']){
    const f=await delegated(),[creator,host]=f.sessions;
    f.cut();
    if(veto==='return')creator.stop('1',f.initial);
    if(veto==='emergency')host.stopAll('emergency');
    if(veto==='window')host.select({window:18});
    await f.repair();
    assert(!f.ep(0,1).grant);assert(!f.ep(1,0).grant);
    assert.equal(host.recovery.saved.size,0);
    assert.equal(creator.recovery.saved.size,0);
  }
});

test('a different admission or expired room cannot reclaim a delegated seat',async()=>{
  for(const kind of ['expired','creatorPin','hostPin']){
    const f=await delegated();
    f.cut();
    if(kind==='expired')f.advance(120000);
    else{
      const i=kind==='creatorPin'?0:1;
      f.pins[i][1-i]={};
      f.advance(10);
    }
    await f.repair();
    for(const s of f.sessions){
      assert(!s.game.snapshot().delegation);
      assert(![...s.peers.values()].some(p=>p.grant));
      assert(!s.game.capture('guest'));
    }
  }
});

test('a retiring delegated controller must confirm release before a new ticket',async()=>{
  for(const ok of [true,false]){
    const barrier=Promise.withResolvers(),f=await delegated(barrier);
    f.cut();await f.repair();
    assert(f.sessions.every(s=>s.game.phase==='reconnecting'));
    const retired=f.ep(0,1).bid;
    await f.repair();
    await f.sessions[0].receive('1','link1',encode('gameResumed',undefined,{
      ticket:retired,prior:f.sessions[0].game.continuation.pin.id}),false);
    assert(f.sessions.every(s=>s.game.phase==='reconnecting'));
    barrier.resolve(ok);await new Promise(setImmediate);await f.flush();
    for(const s of f.sessions){
      assert.equal(s.game.phase,ok?'live':'failed');
      assert.equal([...s.peers.values()][0].grant?.phase,ok?'paused':undefined);
    }
  }
});


test('delegated game recovers shared turns without taking a free turn and drops typing permission',async()=>{
  for(const kind of ['free','held','text','xbox']){
    const f=await setup(2,true),[player,host]=f.sessions;
    assert(f.act(1,0,'gamePropose'));await f.flush();
    assert(f.act(0,1,'gameApprove'));await f.flush();
    host.select({window:15});
    if(kind==='text'||kind==='xbox'){
      const xbox=kind==='xbox';
      assert(host.offer('0','link0',xbox?'xbox':'both',2,undefined,!xbox,xbox));await f.flush();
      assert(player.accept('1',f.ep(0,1).grant.id,!xbox,xbox));await f.flush();
    }else{
      assert(host.turns.allow('0','link0',true));await f.flush();
      if(kind==='held'){
        assert(player.turns.take('1','link1',f.ep(0,1).pass));await f.flush();
      }
    }
    const before=f.ep(0,1).grant;
    if(kind!=='free')assert.equal(before?.phase,'active',kind);
    f.link(1,0);f.link(0,1);await f.flush();
    const p=f.ep(0,1),h=f.ep(1,0);
    if(kind==='free'){
      assert(p.allowed&&h.allowed&&p.pass);
      assert(!p.grant&&!h.grant);continue;
    }
    assert.equal(p.grant?.phase,'paused',kind);
    assert.equal(p.grant.mode,before.mode);
    assert.equal(p.grant.sharedTurn,kind==='held');
    assert.equal(p.grant.textDisabled,kind==='text');
    assert(!p.grant.text&&!h.grant.text);
    assert(player.back('1',p.grant.id,p.grant.round));await f.flush();
    assert.equal(h.grant?.phase,'active',kind);
  }
});
