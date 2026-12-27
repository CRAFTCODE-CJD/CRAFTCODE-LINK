'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {PlaySession}=require('../src/play/session.cjs');
const {PlayRecovery,REJOIN}=require('../src/play/recovery.cjs');
const {encode,decode}=require('../src/play/protocol.cjs');

// Keep the room admission distinct from the short-lived peer ID, device
// channel and wire, just as a TLS rejoin does. No real input device opens.
async function room(count=1){
  const users=[],events=[],opened=[],closed=[],frames=[];
  let time=100,seq=0;
  const now=()=>time;
  const identity=(role,person,token={})=>({role,person,device:person+'-pc',room:token,continuity:Object.freeze({})});
  const valid=(pin,r)=>!!pin&&!pin.blocked&&['role','room','person','device','continuity'].every(k=>pin[k]===r[k]);
  const route=pin=>({...pin,wire:{},link:{card:{id:pin.person,device:pin.device}}});
  const hostRoom={},find=p=>users.find(u=>u.peer===p);
  const host=new PlaySession({now,route:p=>find(p)?.toGuest,changed:s=>{host.view=s;},
    mayRestore:r=>users.some(u=>valid(u.h,r)),
    send:(p,ch,data,fast)=>{events.push({u:find(p),toHost:false,data,fast});return true;},
    open:({slot,mode,text,signal})=>{
      const rec={slot,mode,text:!!text,signal};
      opened.push(rec);
      const write=f=>{assert(!signal.aborted);frames.push([slot,...f]);return true;};
      return {write,key:write,xboxIndex:mode==='xbox'?0:undefined,close:()=>closed.push(rec)};
    }});
  host.select({window:1});
  async function flush(stopBefore){
    let n=0;
    while(events.length){
      assert(++n<200,'unexpected negotiation loop');
      if(stopBefore&&decode(events[0].data,events[0].fast)?.op===stopBefore)return;
      const {u,toHost,data,fast}=events.shift();
      if(toHost)await host.receive(u.peer,u.hc,data,fast);
      else await u.guest.receive('host',u.gc,data,fast);
    }
  }
  async function join(u,stopBefore){
    u.peer='peer'+(++seq);u.gc='g'+seq;u.hc='h'+seq;
    u.toHost=route(u.g);u.toGuest=route(u.h);
    assert(host.bind(u.peer,u.hc));assert(u.guest.bind('host',u.gc));
    assert(host.discover(u.peer,u.hc));
    assert(u.guest.discover('host',u.gc));await flush(stopBefore);
  }
  for(let i=0;i<count;i++){
    const u={h:identity('host','guest'+i,hostRoom),g:identity('guest','host'),focus:true};
    u.guest=new PlaySession({now,route:()=>u.toHost,changed:s=>{u.view=s;},focused:()=>u.focus,
      mayRestore:r=>valid(u.g,r),send:(_,ch,data,fast)=>{events.push({u,toHost:true,data,fast});return true;}});
    users.push(u);
    u.local=()=>host.peers.get(u.peer);u.remote=()=>u.guest.peers.get('host');
    u.allow=(value=true)=>host.turns.allow(u.peer,u.hc,value);
    u.take=()=>u.guest.turns.take('host',u.gc,u.remote().pass);
    u.back=()=>u.guest.back('host',u.remote().grant.id,u.remote().grant.round);
    await join(u);
  }
  const [a,b]=users;
  async function accept(text=false){
    assert(host.offer(a.peer,a.hc,'both',3,undefined,text));await flush();
    const id=a.remote().grant.id;
    assert(a.guest.accept('host',id,text));await flush();
    assert.equal(a.local().grant.phase,'active');assert.equal(a.remote().grant.phase,'active');
    return id;
  }
  function cut(u=a){
    events.length=0;u.toHost=u.toGuest=null;
    host.poll();u.guest.poll();
    assert(!u.local());assert(!u.remote());
  }
  function advance(ms){time+=ms;host.poll();for(const u of users)u.guest.poll();}
  return {host,a,b,users,cut,join,flush,accept,opened,closed,frames,events,advance};
}

test('Both sessions retain a decision across a hard disconnect, never live input, a stale grant or typing',async()=>{
  const {host,a,cut,join,accept,opened,closed,frames,events,flush,advance}=await room();
  const id=await accept(true),old=a.local(),oldLink=old.route.link;
  assert(a.guest.key('host',id,[2048,65],0));
  a.guest.sample('host',id,[5,110,220]);
  const stale=[...events];
  await flush();assert.deepEqual(frames,[[3,2048,65],[3,5,110,220]]);
  cut();
  assert(opened[0].signal.aborted);assert.deepEqual(closed,opened);
  assert.equal(host.view.recovering[0].prior,id);assert.equal(a.view.recovering[0].prior,id);
  for(const entry of [...host.recovery.saved,...a.guest.recovery.saved]){
    for(const k of ['link','wire','controller','text','buttons','sent','pending'])assert(!Object.hasOwn(entry,k));
  }
  advance(REJOIN-1000);await join(a);
  assert.notEqual(a.local().peer,old.peer);assert.notEqual(a.local().route.link,oldLink);
  const g=a.remote().grant;
  assert.equal(g.phase,'paused');assert.equal(g.cause,'network');assert.equal(g.slot,3);
  assert.notEqual(g.id,id);assert.equal(a.local().grant.id,g.id);assert.equal(g.resumedFrom,id);
  assert.equal(opened.length,1);assert.equal(host.view.recovering.length,0);
  a.focus=false;assert(!a.back());a.focus=true;
  assert(!a.guest.back('host',id,g.round));assert(a.back());await flush();
  assert.equal(g.phase,'active');assert.equal(a.local().grant.phase,'active');
  assert.equal(opened.length,2);assert.equal(opened[1].text,false);assert.equal(g.textDisabled,true);
  for(const m of stale)await host.receive(a.peer,a.hc,m.data,m.fast);
  assert.equal(frames.length,2);assert(!a.guest.key('host',g.id,[2048,65],g.round));
  assert(a.guest.key('host',g.id,[1024],g.round));
  a.guest.sample('host',g.id,[4,80,40],g.round);await flush();
  assert.deepEqual(frames.slice(2),[[3,1024],[3,4,80,40]]);
  host.close();assert.deepEqual(closed,opened);
});

test('Either RTC endpoint may rebind independently and renegotiate a new paused turn',async()=>{
  for(const side of ['host','guest']){
    const {host,a,accept,opened,closed,flush}=await room();
    const old=await accept();
    if(side==='host'){
      a.hc='new-host';assert(host.bind(a.peer,a.hc));assert(host.discover(a.peer,a.hc));
    }else{
      a.gc='new-guest';assert(a.guest.bind('host',a.gc));assert(a.guest.discover('host',a.gc));
    }
    await flush();assert.deepEqual(closed,opened);
    assert.equal(a.local().grant?.resumedFrom,old,side);assert.equal(a.remote().grant?.resumedFrom,old,side);
    assert(a.back());await flush();assert.equal(a.local().grant.phase,'active');host.close();
  }
});

test('A host can still revoke a held turn and a waiting player regains only a fresh pass',async()=>{
  const {a,b,host,cut,join,flush,opened,closed}=await room(2);
  assert(a.allow());assert(b.allow());await flush();
  const expired=b.remote().pass;
  assert(a.take());await flush();assert(!b.take());
  const old=a.remote().grant.id;
  cut();await flush();
  assert(host.recovery.blocked());assert(host.recovery.occupied(2));assert(!b.take());
  cut(b);assert(host.recovery.occupied(3));
  await join(b);assert(b.remote().allowed);assert(!b.take());
  await join(a);assert.equal(a.remote().grant.resumedFrom,old);
  assert(a.back());await flush();assert.equal(a.local().grant.phase,'active');
  assert(a.allow(false));await flush();assert(!a.remote().allowed);assert(!a.remote().grant);
  assert.notEqual(b.remote().pass,expired);assert(!b.guest.turns.take('host',b.gc,expired));
  assert(b.take());await flush();assert.equal(b.local().grant.slot,3);
  assert.deepEqual(opened.map(r=>r.slot),[2,2,3]);host.close();assert.deepEqual(closed,opened);
});

test('A free turn can reconnect without reserving the mouse or replaying an old pass',async()=>{
  const {a,host,cut,join,flush,opened}=await room();
  assert(a.allow());await flush();
  const pass=a.remote().pass;
  cut();assert(!host.recovery.blocked());assert(host.recovery.occupied(2));
  await join(a);assert(a.remote().allowed);assert(a.remote().pass);assert.notEqual(a.remote().pass,pass);
  await host.receive(a.peer,a.hc,encode('turnTake',pass),false);assert.equal(opened.length,0);
  assert(a.take());await flush();assert.equal(opened.length,1);host.close();
});

test('A cancelled reservation, explicit stop, role switch, changed target or changed admission cannot reopen the device',async()=>{
  for(const why of ['cancel-host','cancel-guest','stop','emergency','close','role','window','room','device','person','admission','block','guest-block']){
    const {host,a,accept,cut,join,opened,flush}=await room();
    const id=await accept();
    if(why==='stop'){a.guest.stop('host',id);await flush();}
    cut();
    if(why==='cancel-host'||why==='cancel-guest'){
      const s=why==='cancel-host'?host:a.guest,peer=s===host?a.peer:'host';
      assert(!s.recovery.cancel(peer,'stale'));assert(s.recovery.cancel(peer,id));assert(!s.recovery.cancel(peer,id));
    }
    if(why==='stop')assert(!host.recovery.saved.size);
    if(why==='emergency')host.stopAll('emergency');
    if(why==='close'){host.close();host.select({window:1});}
    if(why==='role'){host.game.invalidate(null,'returning');host.game.reset();host.select({window:1});}
    if(why==='window')host.select({window:2});
    if(why==='room')a.h.room={};
    if(why==='device')a.h.device='other';
    if(why==='person')a.h.person='other';
    if(why==='admission')a.h.continuity=Object.freeze({});
    if(why==='block')a.h.blocked=true;
    if(why==='guest-block')a.g.blocked=true;
    host.poll();a.guest.poll();
    await join(a);
    assert(!a.local().grant,why);assert(!a.remote().grant,why);assert.equal(opened.length,1,why);
  }
});

test('Timeout releases the seat, including repeated link loss before the guest returns',async()=>{
  for(const rejoin of [false,true]){
    const {host,a,cut,join,accept,advance,opened}=await room();
    await accept();cut();
    advance(REJOIN-1);assert(host.recovery.blocked());
    if(rejoin){await join(a);assert(a.remote().grant);cut();}
    advance(1);assert(!host.recovery.blocked());assert.equal(a.guest.recovery.saved.size,0);
    await join(a);assert(!a.local().grant);assert(!a.remote().grant);assert.equal(opened.length,1);
  }
});

test('A stalled lane and host focus changes leave the device neutral until both players are back',async()=>{
  const {host,a,accept,advance,flush,opened,closed}=await room();
  const old=await accept();
  advance(351);await flush();
  assert.deepEqual(closed,opened);assert.equal(a.remote().grant.cause,'network');
  advance(30000);await flush();
  host.hostState(true,false);
  assert(a.back());await flush();
  assert.equal(a.remote().grant.cause,'host');assert(!a.back());
  host.hostState(false,false);await flush();
  assert.equal(a.remote().grant.cause,'screen');assert(!a.back());assert.equal(opened.length,1);
  host.hostState(true,true);await flush();
  assert(a.back());await flush();
  assert.equal(a.remote().grant.id,old);assert.equal(a.local().grant.phase,'active');
  assert.equal(opened.length,2);host.close();
});

test('No recovery for an unanswered offer, missing or broken verifier, pair or untrusted token',async()=>{
  const {host,a,flush,cut}=await room();
  assert(host.offer(a.peer,a.hc,'both',3));await flush();
  const r=a.local().route;
  assert(host.recovery.valid(r));
  for(const verify of [undefined,()=>1,()=>{throw Error('offline');}])assert(!new PlayRecovery(host,verify).valid(r));
  for(const change of [{continuity:{}},{continuity:null},{person:''},{device:''},{pairId:'pair'}])
    assert(!host.recovery.valid({...r,...change}));
  cut();assert(!host.recovery.saved.size);assert(!a.guest.recovery.saved.size);
});

test('A channel refusing a heartbeat or a mouse sample before its close event still preserves the decision',async()=>{
  for(const side of ['host','guest']){
    const {host,a,cut,join,accept,opened,closed,advance}=await room();
    const old=await accept(),s=side==='host'?host:a.guest,send=s.send;
    s.send=()=>false;
    if(side==='host')advance(45);else a.guest.sample('host',old,[0,100,100]);
    s.send=send;
    cut();assert.deepEqual(closed,opened);
    await join(a);assert.equal(a.local().grant?.resumedFrom,old,side);
    assert.equal(a.remote().grant?.phase,'paused');host.close();
  }
});

test('Repeated interruptions before the resume acknowledgement keep both original decisions usable',async()=>{
  const {host,a,cut,join,accept,events,opened,flush}=await room();
  const old=await accept();
  let local=old;
  for(let n=0;n<4;n++){
    cut();
    assert.equal(host.view.recovering[0].prior,local);
    assert.equal(a.view.recovering[0].prior,old);
    await join(a,'resumeAck');
    assert.equal(decode(events[0].data,false)?.op,'resumeAck');
    assert(!a.remote().grant);assert.equal(opened.length,1);
    assert.notEqual(a.local().grant.id,local);
    local=a.local().grant.id;
  }
  cut();await join(a);
  assert.equal(a.remote().grant?.phase,'paused');
  assert.notEqual(a.remote().grant.id,old);
  assert(a.back());await flush();assert.equal(a.local().grant.phase,'active');
  assert.equal(opened.length,2);host.close();
});

test('Repeated room drops retain both a free turn and the queue behind a held turn',async()=>{
  for(const busy of [false,true]){
    const {host,a,b,cut,join,flush}=await room(2);
    assert(a.allow());assert(b.allow());await flush();
    if(busy){assert(b.take());await flush();}
    for(let n=0;n<4;n++){
      cut();await join(a);
      assert(a.remote().allowed,'turn lost on rejoin '+n);
      assert.equal(!!a.remote().pass,!busy);
      assert.equal(a.local().turnSlot,2);
    }
    if(busy){b.guest.stop('host',b.remote().grant.id);await flush();}
    assert(a.take());await flush();assert.equal(a.local().grant.phase,'active');host.close();
  }
});

test('An identical wire and nickname cannot mask the loss of the original admission',async()=>{
  const {host,a,accept,opened,closed}=await room();
  await accept();
  a.toGuest.continuity=a.h.continuity=Object.freeze({});
  host.poll();assert.deepEqual(closed,opened);
  assert(!host.recovery.saved.size);assert(!a.local()?.grant);
});

test('A late acknowledgement cannot override a local cancellation or a different channel ticket',async()=>{
  const {host,a,cut,join,flush,accept,opened,events}=await room();
  const old=await accept(),ticket=a.remote().ticket;
  cut();await join(a,'resumeAck');
  const reply=decode(events[0].data,false);
  assert.equal(reply.op,'resumeAck');
  const fields={ticket:reply.ticket,prior:old};
  for(const op of ['resumeHello','resumeAck']){
    const grant=op==='resumeAck'?reply.grant:undefined;
    assert(!decode(encode(op,grant,fields),true));
    for(const bad of [{mode:'both'},{slot:2},{text:true},{ticket:''},{prior:42}]){
      assert(!decode(encode(op,grant,{...fields,...bad})));
    }
  }
  await a.guest.receive('host',a.gc,encode('resumeAck',reply.grant,{...fields,ticket}),false);
  assert(!a.remote().grant);assert(a.guest.recovery.saved.size);
  a.guest.stop('host',old);
  await flush();assert(!a.local().grant);assert(!a.remote().grant);
  assert.equal(opened.length,1);host.close();
});

test('Reconnected XInput begins with a fresh neutral frame and releases the previous device',async()=>{
  const {host,a,cut,join,opened,closed,frames,flush}=await room();
  assert(host.offer(a.peer,a.hc,'xbox',2,undefined,false,true));await flush();
  const old=a.remote().grant.id;
  assert(a.guest.accept('host',old,false,true));await flush();
  const zero=[0,0,0,0,0,0,0],pressed=[1,10,20,0,0,0,0];
  for(const state of [zero,pressed])a.guest.sample('host',old,state,0);
  await flush();assert.deepEqual(frames,[[2,...zero],[2,...pressed]]);
  for(let n=0;n<4;n++){
    const prior=a.remote().grant.id,count=frames.length;
    cut();assert.deepEqual(closed,opened);
    await join(a);assert(a.back());await flush();
    const g=a.remote().grant;
    assert.equal(g.resumedFrom,prior);assert.notEqual(g.id,prior);
    assert.equal(g.mode,'xbox');assert.equal(g.phase,'active');
    a.guest.sample('host',g.id,pressed,g.round);await flush();assert.equal(frames.length,count);
    a.guest.sample('host',g.id,zero,g.round);await flush();
    assert.deepEqual(frames.at(-1),[2,...zero]);assert.equal(frames.length,count+1);
  }
  host.close();assert.deepEqual(closed,opened);
});

test('Rejoin during a host focus change waits for the selected window and a new resume round',async()=>{
  for(const cause of ['host','screen']){
    const {host,a,cut,join,flush,accept,opened,closed}=await room();
    await accept();cut();
    host.hostState(cause!=='screen',false);
    await join(a);
    const oldRound=a.remote().grant.round;
    assert(a.back());await flush();
    assert.equal(opened.length,1);
    assert.equal(a.remote().grant.cause,cause);
    assert(!a.back());
    host.hostState(true,true);await flush();
    assert.equal(a.remote().grant.cause,'guest');
    assert(!a.guest.back('host',a.remote().grant.id,oldRound));
    assert(a.back());await flush();
    assert.equal(a.remote().grant.phase,'active');
    assert.equal(opened.length,2);
    host.close();assert.deepEqual(closed,opened);
  }
});

test('Another stalled beat just after a rejoin only suspends the same seat and never replays input',async()=>{
  const {host,a,cut,join,flush,accept,opened,closed,frames,advance}=await room();
  await accept();cut();await join(a);
  const grant=a.remote().grant;
  assert(a.back());await flush();
  for(let i=0;i<3;i++){
    a.guest.sample('host',grant.id,[4,80,40],grant.round);await flush();
    const n=frames.length,round=grant.round;
    advance(410);await flush();
    assert.equal(grant.phase,'paused');
    assert.equal(grant.cause,'network');
    assert.equal(grant.round,round+1);
    assert.deepEqual(closed,opened);
    assert(!a.guest.back('host',grant.id,round));
    assert(a.back());await flush();
    assert.equal(a.remote().grant,grant);
    assert.equal(grant.phase,'active');
    assert.equal(frames.length,n);
    a.guest.sample('host',grant.id,[4,70,20],round);await flush();
    assert.equal(frames.length,n);
  }
  host.close();assert.deepEqual(closed,opened);
});

test('Ordered backup beats span loss of the fast lane, cannot replay motion and cannot keep an idle device alive',async()=>{
  const {host,a,events,advance,accept,flush,opened,closed,frames}=await room();
  const id=await accept();
  const g=a.remote().grant;
  let backup,repairs=0;
  for(let i=0;i<30;i++){
    advance(40);
    while(events.length){
      const e=events.shift(),msg=decode(e.data,e.fast);
      if(msg.op==='beat')continue;
      assert.equal(msg.op,'backupBeat');
      assert(!e.fast);assert(!decode(e.data,true));
      backup=e.data;repairs++;
      a.guest.receive('host',a.gc,e.data,false);
    }
    assert.equal(g.phase,'active');
    a.guest.sample('host',id,[0,100,100],0);await flush();
    assert.equal(a.local().grant.phase,'active');
  }
  assert(repairs>=6&&repairs<=10);
  assert.equal(opened.length,1);
  const until=g.until,n=frames.length;
  advance(100);a.guest.receive('host',a.gc,backup,false);
  assert.equal(g.until,until);
  advance(260);
  assert.equal(a.local().grant.phase,'paused');
  assert.equal(frames.length,n);
  assert.deepEqual(opened,closed);
  host.close();
});

test('P2 holds Space through a full fast queue in either direction, without replay or release on a stale sample',async()=>{
  for(const loseBeats of [false,true]){
    const {host,a,events,advance,flush,opened,closed,frames}=await room();
    assert(host.offer(a.peer,a.hc,'actions',2));await flush();
    const id=a.remote().grant.id;
    assert(a.guest.accept('host',id));await flush();
    let repairs=0,last;
    async function congested(){
      for(let n=0;events.length;n++){
        assert(n<20);
        const e=events.shift(),msg=decode(e.data,e.fast);
        if(e.fast&&(e.toHost||loseBeats))continue;
        if(msg.op==='backupState'){
          repairs++;last=e.data;
          assert(!e.fast);assert(!decode(e.data,true));
          assert(!decode(JSON.stringify({...msg,extra:true})));
          // A repair cannot synthesize a press, a release or a fresh edge.
          for(const bad of [{state:[68,0,0]},{state:[0,0,0]},{edge:msg.edge+1},{tick:msg.tick+10}]){
            const count=frames.length;
            host.receive(a.peer,a.hc,JSON.stringify({...msg,...bad}),false);
            assert.equal(frames.length,count);
          }
        }
        if(e.toHost)host.receive(a.peer,a.hc,e.data,e.fast);
        else a.guest.receive('host',a.gc,e.data,e.fast);
      }
    }
    for(let i=0;i<100;i++){
      advance(50);await congested();
      a.guest.sample('host',id,[64,0,0]);await congested();
      assert.equal(a.local().grant.phase,'active');
      assert.equal(a.remote().grant.phase,'active');
    }
    assert(repairs>=20&&repairs<=34);assert.equal(opened.length,1);
    assert.equal(frames.length,repairs+1);
    for(const frame of frames)assert.deepEqual(frame,[2,64,0,0]);
    a.guest.sample('host',id,[0,0,0]);await congested();
    assert.deepEqual(frames.at(-1),[2,0,0,0]);
    const n=frames.length,until=a.local().grant.until;
    for(let i=0;i<7;i++){
      advance(50);await congested();
      host.receive(a.peer,a.hc,last,false);
      if(i<6)assert.equal(a.local().grant.until,until);
    }
    assert.equal(a.local().grant.phase,'paused');
    assert.equal(frames.length,n);assert.deepEqual(closed,opened);
    host.close();
  }
});

test('ordered echoes may cross the next probe on a slow route but never outlive the 350 ms lease',async()=>{
  const {host,a,events,advance,accept,flush,frames,closed}=await room();
  const id=await accept();
  a.guest.sample('host',id,[64,16,24]);await flush();
  const queue=[];
  for(let n=0;n<100;n++){
    advance(25);
    for(const entry of events.splice(0)){
      assert(!entry.toHost);
      a.guest.receive('host',a.gc,entry.data,entry.fast);
    }
    if(n%2===1)a.guest.sample('host',id,[64,16,24]);
    for(const entry of events.splice(0))if(!entry.fast)queue.push({data:entry.data,due:n+7});
    while(queue.length&&queue[0].due<=n)host.receive(a.peer,a.hc,queue.shift().data,false);
    assert.equal(a.local().grant.phase,'active');
  }
  assert(frames.length>10);
  const count=frames.length;
  assert(queue.length);
  advance(351);
  for(const entry of queue)host.receive(a.peer,a.hc,entry.data,false);
  assert.equal(closed.length,1);assert.equal(frames.length,count);
  host.close();
});

test('A delayed viewer task can catch up while idle, never extend the host deadline or send stale input',async()=>{
  for(const action of ['idle','press','held','typing','silence']){
    const {host,a,events,advance,accept,flush,frames,closed}=await room();
    const id=await accept(action==='typing');
    const held=action==='held'?4:0;
    a.guest.sample('host',id,[held,80,40]);await flush();
    advance(280);events.length=0;
    a.guest.sample('host',id,[held,80,40]);await flush();
    const n=frames.length,until=a.local().grant.until;
    advance(115);
    a.guest.sample('host',id,[action==='press'?4:held,90,90]);
    assert.equal(a.local().grant.until,until);
    if(action==='silence'){
      events.length=0;advance(240);assert.equal(closed.length,1);
    }
    await flush();
    assert.equal(frames.length,n);
    if(action==='idle'){
      assert.equal(a.remote().grant.phase,'active');
      assert.equal(a.local().grant.until,until);
      a.guest.sample('host',id,[4,100,100]);await flush();
      assert.equal(frames.length,n+1);
    }else{
      assert.equal(a.remote().grant.phase,'paused',action);
      assert.equal(closed.length,1);
    }
    host.close();
  }
});

test('a pending exclusive P2 reconnect cannot double-book a shared P2 or strand later players',async()=>{
  const {host,a,b,cut,join,flush,closed}=await room(2);
  assert(host.offer(a.peer,a.hc,'both',2));await flush();
  const id=a.remote().grant.id;
  assert(a.guest.accept('host',id));await flush();
  a.guest.sample('host',id,[64,10,20]);await flush();
  cut();assert.equal(closed.length,1);
  assert(b.guest.requestSeat('host',b.gc,'both',2));await flush();
  assert(!b.allow());
  await join(a);
  assert.equal(a.remote().grant.slot,2);
  assert(!b.allow());
  assert(a.back());await flush();
  a.guest.stop('host',a.remote().grant.id);await flush();
  assert(b.allow());await flush();
  assert.equal(b.remote().turnSlot,2);
  assert(b.take());await flush();
  assert.equal(b.local().grant.phase,'active');
  host.close();
});

test('the room creator hosting recovers all seven players in reverse order without giving the mouse to a bystander',async()=>{
  const {host,users,cut,join,flush,advance,frames,closed}=await room(7);
  for(const u of users)assert(u.allow());
  await flush();
  const slots=users.map(u=>u.remote().turnSlot);
  const player=users[0];
  assert(player.take());await flush();
  const old=player.remote().grant;
  for(const u of users)cut(u);
  assert.equal(closed.length,1);assert.equal(host.recovery.saved.size,7);
  advance(5500);
  for(const u of [...users].reverse()){
    await join(u);
    assert(u.local().allowed&&u.remote().allowed);
    assert.equal(u.local().turnSlot,slots[users.indexOf(u)]);
    assert(!u.remote().pass,'no free turn while the player is still reconnecting');
  }
  assert.equal(host.recovery.saved.size,0);
  const g=player.remote().grant;
  assert.equal(g.phase,'paused');assert.notEqual(g.id,old.id);
  assert(player.back());await flush();
  player.guest.sample('host',g.id,[16,23,42],g.round);await flush();
  assert.deepEqual(frames.at(-1),[slots[0],16,23,42]);
  player.guest.stop('host',g.id);await flush();
  assert(users.every(u=>u.remote().pass&&u.local().allowed));
  host.close();
});
