'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {playIPC}=require('../src/play/ipc.cjs');
const {encode,decode}=require('../src/play/protocol.cjs');
const {signalAllowed}=require('../src/play/pairs.cjs');

const desc=host=>({type:host?'offer':'answer',sdp:'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na='+
  (host?'sendonly':'recvonly')+'\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:1\r\n'});
const watch={type:'watch',enabled:true};
const ids=['host','B'.repeat(16),'C'.repeat(16)];
const wire=(i,j)=>({room:{},wire:{},link:{card:{id:'friend'+j,device:'device'+j}},role:i?'guest':'host'});
async function trio(t,release){
  const events=[],messages=[],frames=[],closed=[],routes=[{},{},{}],adapters=[],cmd=[],io=[],scopes=[],channels=[{},{},{}];
  let now=0,focus=true;
  const snapshot=i=>adapters[i].snapshot();
  const player=(i,j)=>snapshot(i).peers.find(p=>p.peer===ids[j]);
  const pair=i=>snapshot(i).pairs[0];
  const call=(i,j,op,args={})=>cmd[i]({op,peer:ids[j],channel:channels[i][j],...args});
  const bind=(i,j,pairId,run)=>{channels[i][j]=randomUUID();assert(call(i,j,'bind',{pairId,run}));};
  async function flush(){
    for(let n=0;messages.length;n++){
      assert(n<100,'exchange converges');
      const {i,j,raw,e}=messages.shift();
      if(raw)io[j].onSignal?.(scopes[j],raw);
      else await call(j,i,'receive',{data:e.data,fast:e.fast,pairId:e.pairId});
    }
  }
  for(const i of [0,1,2]){
    if(i){
      routes[i][0]=wire(i,0);routes[0][i]=wire(0,i);
      const j=3-i;
      scopes[i]={...routes[i][0],link:wire(i,j).link,self:ids[i],peer:ids[j],name:'Player'};
      io[i]={current:row=>row===scopes[i],list:()=>scopes[i]?[scopes[i]]:[],
        send(scope,raw){messages.push({i,j,raw});return true;}};
    }
    adapters[i]=playIPC({route:p=>routes[i][ids.indexOf(p)],pairs:()=>io[i],now:()=>now,focused:()=>focus,
      handle:(_,fn)=>cmd[i]=fn,emit:e=>{
        if(e.type==='play-packet')messages.push({i,j:ids.indexOf(e.peer),e});
        if(e.type==='play-pair')events.push({i,...e});
      },shortcut:{register:()=>true,unregister(){}},
      open:({trackClose})=>{
        if(release)trackClose(release);
        return {write:s=>{frames.push(s);return true;},close:()=>closed.push(i)};
      }});
    t.after(()=>adapters[i].reset());
  }
  const act=(i,j,op)=>call(i,j,op,{bid:player(i,j).bid});
  const request=(i,op,key=pair(i).key)=>call(i,3-i,op,{key});
  const signal=(i,id,signal,run)=>call(i,3-i,'pairSignal',{id,signal,run});
  const connect=async()=>{
    assert(request(2,'pairRequest'));await flush();
    assert(request(1,'pairAccept'));await flush();
    const id=events.findLast(e=>e.op==='start').id;
    assert.equal(call(2,1,'bind',{channel:randomUUID(),pairId:id}),false);
    assert(signal(1,id,desc(true)));await flush();
    assert(signal(2,id,desc(false)));await flush();
    bind(1,2,id);bind(2,1,id);await flush();
    return id;
  };
  for(const i of [1,2]){bind(i,0);bind(0,i);}
  await flush();
  assert.equal(pair(1),undefined);
  assert(act(1,0,'gamePropose'));await flush();
  assert(act(0,1,'gameApprove'));await flush();
  assert.equal(snapshot(2).game.phase,'watch');
  assert.equal(pair(2).phase,'available');
  assert.equal(pair(1).host,true);
  assert.equal(pair(0),undefined);
  return {events,messages,frames,closed,scopes,routes,adapters,call,signal,request,act,pair,snapshot,player,flush,connect,bind,
    step:n=>{now+=n;for(const a of adapters)a.poll();},focus:value=>focus=value};
}
test('only the creator can introduce a current match, no PC before both guests approve',async t=>{
  const f=await trio(t);
  const old=f.pair(1).key;
  assert(f.request(2,'pairRequest'));
  const {raw}=f.messages[0],{id}=JSON.parse(raw);
  assert(!f.signal(2,id,desc(true)));await f.flush();
  assert.equal(f.pair(1).phase,'incoming');
  f.step(180000);assert.equal(f.pair(1).phase,'incoming');
  assert(!f.request(1,'pairAccept',old));
  f.focus(false);assert(!f.request(1,'pairAccept'));f.focus(true);
  assert(f.request(1,'pairEnd'));await f.flush();
  assert.equal(f.pair(2).phase,'declined');
  f.messages.push({i:2,j:1,raw});await f.flush();
  assert.equal(f.pair(1).phase,'available');assert.deepEqual(f.events,[]);
  assert(f.request(1,'pairRequest'));await f.flush();
  const key=f.pair(2).key;
  f.scopes[2]={...f.scopes[2]};f.step(1000);
  assert(!f.request(2,'pairAccept',key));assert.equal(f.events.length,0);
});
test('guest to guest connection has independent seat consent, ownership, data binding and cleanup',async t=>{
  const f=await trio(t),id=await f.connect();
  assert.equal(f.pair(1).phase,'linked');assert.equal(f.snapshot(2).game.phase,'joined');
  assert.equal(f.player(2,0).gameRole,'viewer');
  assert.equal(f.player(1,2).gameRole,'host');
  assert(!f.signal(1,id,watch));assert(f.signal(2,id,watch));await f.flush();
  assert(!f.call(2,1,'drop',{pairId:randomUUID()}));assert(!f.call(2,1,'drop'));
  assert(!f.call(2,1,'bind',{channel:randomUUID(),pairId:id}));
  assert(!f.call(2,1,'gameReturn',{bid:f.player(2,0).bid}));
  f.call(1,2,'receive',{pairId:id,data:encode('gameRecall',undefined,{ticket:f.player(1,0).bid}),fast:false});
  assert.equal(f.snapshot(1).game.phase,'live');
  const token=randomUUID();
  f.adapters[1].selection(token,{window:4,process:5,thread:6,started:'7'});
  assert(f.call(1,0,'share',{token}));
  assert(f.call(2,1,'seatRequest',{mode:'actions',slot:2}));await f.flush();
  assert(f.call(1,2,'offer',{token,mode:'actions',slot:3,request:f.player(1,2).request.id}));await f.flush();
  assert.equal(f.player(2,1).slot,3);assert.equal(f.frames.length,0);
  const grant=f.player(2,1).grant;
  assert(f.call(2,1,'accept',{grant}));await f.flush();
  f.call(2,1,'sample',{grant,state:[16,0,0]});await f.flush();
  assert.equal(f.frames.at(-1)[0],16);
  assert(f.act(0,1,'gameReturn'));await f.flush();
  assert.deepEqual(f.closed,[1]);assert.equal(f.events.filter(e=>e.op==='close').length,2);
  assert(!f.signal(2,id,watch));assert(!f.player(1,2));assert(!f.pair(2));
  assert.equal(f.snapshot(2).game.phase,'local');assert.equal(f.snapshot(0).peers.length,2);
});
test('contact loss, session anchor loss and connection timeout retire only affected capabilities',async t=>{
  const f=await trio(t),id=await f.connect();
  f.scopes[1]=null;f.step(40);
  assert(!f.player(1,2));assert.equal(f.snapshot(1).game.phase,'live');
  assert(!f.signal(1,id,desc(true)));
  f.routes[2][0]=null;f.step(40);
  assert.equal(f.snapshot(2).peers.length,0);assert(!f.pair(2));
  const g=await trio(t);
  assert(g.request(1,'pairRequest'));await g.flush();
  assert(g.request(2,'pairAccept'));await g.flush();
  g.step(33000);
  assert.equal(g.pair(1).phase,'failed');assert.equal(g.snapshot(2).game.phase,'watch');
});
test('dropping a direct channel retires its consent immediately, before the negotiation deadline',async t=>{
  const release=Promise.withResolvers(),f=await trio(t,release.promise),id=await f.connect();
  const token=randomUUID();
  f.adapters[1].selection(token,{window:4,process:5,thread:6,started:'7'});
  assert(f.call(1,0,'share',{token}));
  assert(f.call(1,2,'offer',{token,mode:'actions',slot:2}));await f.flush();
  const grant=f.player(2,1).grant;
  assert(f.call(2,1,'accept',{grant}));await f.flush();
  f.call(2,1,'sample',{grant,state:[16,0,0]});await f.flush();
  assert.equal(f.frames.at(-1)[0],16);
  assert(!f.call(2,1,'drop',{pairId:id,channel:randomUUID()}));
  assert.equal(f.pair(2).phase,'linked');
  assert(f.call(2,1,'drop',{pairId:id}));
  assert(!f.player(2,1));
  assert(!f.call(2,1,'bind',{channel:randomUUID(),pairId:id}));
  assert(!f.signal(2,id,watch));
  await f.flush();
  assert(!f.player(1,2));
  assert.equal(f.snapshot(2).game.phase,'watch');
  assert.equal(f.snapshot(1).game.phase,'live');
  assert.equal(f.events.filter(e=>e.op==='close').length,2);
  assert.deepEqual(f.closed,[1]);
  assert(f.act(0,1,'gameReturn'));await f.flush();
  assert(!f.adapters[0].captureAuthority('host'));
  release.resolve(true);await new Promise(setImmediate);await f.flush();
  assert(f.adapters[0].captureAuthority('host'));
});
test('strict signal shape, direction and order, no camera/audio negotiation',()=>{
  const table=encode('gameTable',undefined,{ticket:randomUUID(),leader:ids[1],match:randomUUID()});
  assert(decode(table));assert(!decode(table,true));assert(!decode(table.replace(ids[1],'host')));
  assert(signalAllowed({...watch,height:720},false));
  assert(!signalAllowed({...watch,height:180},false));
  assert(!signalAllowed({...watch,height:1080},true));
  assert(!signalAllowed({...watch,enabled:false,height:720},false));
  const offer=desc(true);
  assert(signalAllowed(offer,true));assert(!signalAllowed(offer,false));
  assert(!signalAllowed({...offer,extra:0},true));assert(!signalAllowed({...offer,sdp:offer.sdp+'m=audio 9\r\n'},true));
  assert(!signalAllowed({...offer,sdp:offer.sdp+'a=candidate:1\r\n'},true));
  assert(!signalAllowed({...offer,sdp:offer.sdp.replace('sendonly','sendrecv')},true));
  assert(!signalAllowed({type:'candidate',candidate:'candidate:a b\r\n',sdpMid:'0',sdpMLineIndex:0},true));
});

test('crossed requests keep a single player request, approval is still explicit',async t=>{
  for(const order of [[1,2],[2,1]]){
    const f=await trio(t);
    for(const i of order)assert(f.request(i,'pairRequest'));
    await f.flush();
    assert.equal(f.pair(1).phase,'incoming');assert.equal(f.pair(2).phase,'outgoing');
    assert.deepEqual(f.events,[]);
    assert(f.request(1,'pairAccept'));await f.flush();
    assert.equal(f.events.filter(e=>e.op==='start').length,2);
    assert.equal(f.events[0].id,f.events[1].id);
  }
});
test('a guest cannot impersonate the departed game host or reopen seats during unconfirmed release',async t=>{
  const f=await trio(t);
  await f.connect();
  assert(f.call(0,1,'drop'));await f.flush();
  assert.equal(f.snapshot(0).game.phase,'reconnecting');
  await f.call(0,2,'receive',{data:encode('gameClear',undefined,{ticket:f.player(0,2).bid}),fast:false});
  assert(!f.adapters[0].captureAuthority('host'));
  assert.equal(f.snapshot(0).game.phase,'reconnecting');
});

test('a late room introduction retries the same delivery, never expires a pending decision',async t=>{
  const f=await trio(t);
  assert(f.request(2,'pairRequest'));
  const missed=f.messages.shift();
  f.step(2010);
  assert.deepEqual(f.messages[0],missed);await f.flush();
  const key=f.pair(1).key;
  f.messages.push(missed);await f.flush();
  assert.equal(f.pair(1).key,key);
  f.step(3600000);
  assert.equal(f.messages.length,0);
  assert.equal(f.pair(2).phase,'outgoing');assert.equal(f.pair(1).phase,'incoming');
  assert(f.request(1,'pairAccept',key));await f.flush();
  assert.equal(f.events.filter(e=>e.op==='start').length,2);
});

async function activeSeat(t){
  const f=await trio(t),id=await f.connect(),token=randomUUID();
  f.adapters[1].selection(token,{window:4,process:5,thread:6,started:'7'});
  assert(f.call(1,0,'share',{token}));
  assert(f.call(1,2,'offer',{token,mode:'both',slot:3}));await f.flush();
  const grant=f.player(2,1).grant;
  assert(f.call(2,1,'accept',{grant}));await f.flush();
  assert.equal(f.player(2,1).phase,'active');assert(f.player(2,1).resumable);
  return {...f,id,grant};
}

test('three-party game: only the current accepted pair can rebuild a dropped PC and reclaim a neutral seat',async t=>{
  const f=await activeSeat(t);
  let grant=f.grant,run;
  for(const reporters of [[2],[1],[1,2]]){
    const oldChannel=f.player(2,1).channel;
    for(const i of reporters)assert(f.call(i,3-i,'pairClose',{id:f.id,run,retry:true}));
    const late=f.messages.filter(m=>m.raw);
    await f.flush();
    assert(!f.player(1,2));assert(!f.player(2,1));assert(f.player(1,0));assert(f.player(2,0));
    assert.equal(f.pair(2).phase,'connecting');assert.equal(f.snapshot(1).recovering[0].prior,grant);
    f.step(500);late.push(...f.messages.filter(m=>m.raw));await f.flush();
    const next=f.events.filter(e=>e.op==='start').slice(-2);
    const fresh=next[0].run;assert(fresh&&fresh!==run&&next[1].run===fresh);
    assert(next.every(e=>e.id===f.id));
    assert(!f.signal(1,f.id,desc(true),run));
    assert(f.signal(1,f.id,desc(true),fresh));await f.flush();
    assert(f.signal(2,f.id,desc(false),fresh));await f.flush();
    assert(!f.call(2,1,'bind',{pairId:f.id,channel:oldChannel,run}));
    assert(!f.call(2,1,'pairClose',{id:f.id,run}));
    f.bind(1,2,f.id,fresh);f.bind(2,1,f.id,fresh);await f.flush();
    assert.equal(f.pair(2).phase,'linked');
    const seat=f.player(2,1);
    assert.equal(seat.phase,'paused');assert.equal(seat.resumedFrom,grant);assert.equal(seat.slot,3);
    assert.notEqual(seat.grant,grant);assert.notEqual(seat.channel,oldChannel);
    assert(!f.call(2,1,'drop',{pairId:f.id,channel:oldChannel,run}));
    assert(f.call(2,1,'resume',{grant:seat.grant,round:seat.round}));await f.flush();
    assert.equal(f.player(1,2).phase,'active');
    f.messages.push(...late);await f.flush();
    assert.equal(f.player(1,2).phase,'active');
    f.call(2,1,'sample',{grant:seat.grant,round:seat.round,state:[1,34,56]});await f.flush();
    assert.deepEqual(f.frames.at(-1),[1,34,56]);
    grant=seat.grant;run=fresh;
  }
  assert.deepEqual(f.closed,[1,1,1]);
  assert(f.request(2,'pairEnd'));await f.flush();
  assert.equal(f.pair(1).phase,'available');assert.equal(f.snapshot(1).recovering.length,0);
  assert.deepEqual(f.closed,[1,1,1,1]);
});

test('one more PC outage while waiting for an answer renews only the accepted connection',async t=>{
  const f=await activeSeat(t);
  assert(f.call(2,1,'pairClose',{id:f.id,retry:true}));await f.flush();
  f.step(500);await f.flush();
  const first=f.events.findLast(e=>e.op==='start').run;
  assert(f.signal(1,f.id,desc(true),first));await f.flush();
  assert(f.signal(2,f.id,desc(false),first));
  const stale=f.messages.shift();
  assert(f.call(1,2,'pairClose',{id:f.id,retry:true,run:first}));await f.flush();
  f.step(500);await f.flush();
  const next=f.events.findLast(e=>e.op==='start').run;
  assert(next&&first&&next!==first);
  assert(f.signal(1,f.id,desc(true),next));await f.flush();
  f.messages.push(stale);await f.flush();
  assert(!f.call(1,2,'bind',{channel:randomUUID(),pairId:f.id,run:next}));
  assert(f.signal(2,f.id,desc(false),next));await f.flush();
  f.bind(1,2,f.id,next);f.bind(2,1,f.id,next);await f.flush();
  const seat=f.player(2,1);
  assert.equal(seat.phase,'paused');assert.equal(seat.resumedFrom,f.grant);
  assert(f.call(2,1,'resume',{grant:seat.grant,round:seat.round}));await f.flush();
  assert.equal(f.player(1,2).phase,'active');
  assert(f.call(1,2,'drop',{pairId:f.id,run:next}));await f.flush();
  assert(!f.player(1,2));assert(!f.player(2,1));
  f.step(120001);await f.flush();
  assert.equal(f.events.filter(e=>e.op==='start').length,6);
});

test('a pair retry never outlives the introducing wire, contact, match, explicit cancellation or deadline',async t=>{
  for(const why of ['wire','contact','match','cancel','deadline']){
    const f=await activeSeat(t);
    assert(f.call(2,1,'pairClose',{id:f.id,retry:true}));await f.flush();
    assert(f.snapshot(1).recovering.length);
    if(why==='wire')f.routes[1][0].wire={};
    if(why==='contact')f.scopes[1]={...f.scopes[1]};
    if(why==='match'){assert(f.act(0,1,'gameReturn'));await f.flush();}
    if(why==='cancel'){assert(f.request(1,'pairEnd'));await f.flush();}
    f.step(why==='deadline'?120001:1000);await f.flush();
    assert(!f.player(1,2),why);
    assert.equal(f.snapshot(1).recovering.length,0,why);
    assert.equal(f.events.filter(e=>e.op==='start').length,2,why);
    assert.deepEqual(f.closed,[1]);
  }
});

test('transport errors before either player accepts a seat cannot request another PC',async t=>{
  const f=await trio(t),id=await f.connect();
  assert(f.call(2,1,'pairClose',{id,retry:true}));await f.flush();
  f.step(2000);await f.flush();
  assert.equal(f.events.filter(e=>e.op==='start').length,2);
  assert(!f.player(1,2));assert(!f.player(2,1));
  assert.equal(f.snapshot(1).recovering.length,0);
});

test('emergency stop while a replacement channel opens invalidates its bind before the next timer tick',async t=>{
  const f=await activeSeat(t);
  assert(f.call(1,2,'pairClose',{id:f.id,retry:true}));await f.flush();
  f.step(500);await f.flush();
  const run=f.events.findLast(e=>e.op==='start').run;
  assert(f.signal(1,f.id,desc(true),run));await f.flush();
  assert(f.signal(2,f.id,desc(false),run));await f.flush();
  assert(f.call(1,2,'emergency'));
  assert(!f.call(1,2,'bind',{channel:randomUUID(),pairId:f.id,run}));
  f.step(50);await f.flush();
  for(const i of [1,2]){
    assert(!f.player(i,3-i));
    assert.equal(f.snapshot(i).recovering.length,0);
  }
});
