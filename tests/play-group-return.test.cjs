'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const bundle=process.env.LINK_QA_PLAYTEST;
const {playIPC}=require(/^[1-9][0-9]{0,3}$/.test(bundle||'')?
  '../out/LINK-Playtest-Windows-x64-'+bundle+'/resources/app/src/play/ipc.cjs':'../src/play/ipc.cjs');

const members=[0,1,2,3,4,5,6,7],guests=members.slice(2),players=[0,...guests];
const key=n=>n.toString(16).padStart(64,'0');
const cards=members.map(i=>({id:key(i+1),device:key(100+i),name:'Player '+i}));
const description=host=>({type:host?'offer':'answer',sdp:'v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na='+
  (host?'sendonly':'recvonly')+'\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:1\r\n'});

// 0 creates the room, 1 shares a window. The other six guests use separate
// direct connections to 1. Only transport, identities and the device are fake.
async function room(t,viewer,lose){
  const ids=members.map(i=>'room-play-demo-'+i);
  const rooms=members.map(()=>({})),routes=members.map(()=>[]),scopes=members.map(()=>[]);
  const pins=members.map(()=>[]),channels=members.map(()=>[]),admissions=new Map();
  const adapters=[],cmd=[],io=[],queue=[],events=[],frames=[],closed=[],shortcuts=[];
  const runs=new Map(),devices=[];
  let interrupted;
  let locked=-1;
  let now=0,offline=false;
  const connected=(i,j)=>!offline||i!==1&&j!==1;
  const snapshot=i=>adapters[i].snapshot();
  const peer=(i,j)=>snapshot(i).peers.find(p=>p.peer===ids[j]);
  const pair=(i,j)=>snapshot(i).pairs.find(p=>p.peer===ids[j]);
  const call=(i,j,op,args={})=>cmd[i]({op,peer:ids[j],channel:channels[i][j],...args});
  const bind=(i,j,pairId,run)=>{
    channels[i][j]=randomUUID();
    assert(call(i,j,'bind',{pairId,run}),'bind '+i+' to '+j);
  };
  function route(i,j){
    const continuity=routes[i][j]?.continuity||Object.freeze({});
    routes[i][j]={room:rooms[i],wire:{},link:{card:cards[j]},role:i?'guest':'host',continuity};
  }
  function introduce(i,j){
    const anchor=routes[i][0];
    const identity={room:anchor.room,continuity:anchor.continuity,host:cards[0].id,hostDevice:cards[0].device,tag:'test-room',
      local:cards[i].id,localDevice:cards[i].device,person:cards[j].id,device:cards[j].device};
    if(!pins[i][j]){
      pins[i][j]=Object.freeze({});
      admissions.set(pins[i][j],identity);
    }
    scopes[i][j]=Object.freeze({...identity,wire:anchor.wire,link:{card:cards[j]},route:'lan',
      binding:key(1000+i*10+j),self:ids[i],peer:ids[j],name:cards[j].name});
  }
  function installIO(i){
    const current=s=>{
      const j=ids.indexOf(s?.peer);
      return !!s&&s===scopes[i][j]&&connected(i,j)&&admissions.has(pins[i][j]);
    };
    const pin=s=>current(s)?pins[i][ids.indexOf(s.peer)]:null;
    return {current,pin,list:()=>scopes[i].filter(current),
      admitted:p=>pins[i].includes(p)&&admissions.get(p)?.continuity===routes[i][0].continuity,
      matches:(p,s)=>!!p&&p===pin(s)&&Object.entries(admissions.get(p)).every(([k,v])=>s[k]===v),
      send(scope,raw){
        if(!current(scope))return false;
        const j=ids.indexOf(scope.peer);
        queue.push({i,j,raw,scope:scopes[j][i]});return true;
      }};
  }
  for(const i of members.slice(1)){route(0,i);route(i,0);}
  for(const i of members){
    if(i){
      for(const j of members.slice(1))if(i!==j)introduce(i,j);
      io[i]=installIO(i);
    }
    adapters[i]=playIPC({
      route:id=>{
        const j=ids.indexOf(id);
        return connected(i,j)?routes[i][j]:null;
      },
      mayRestore:r=>routes[i].some(endpoint=>endpoint.continuity===r.continuity&&endpoint.room===r.room&&
        endpoint.role===r.role&&endpoint.link.card.id===r.person&&endpoint.link.card.device===r.device),
      pairs:()=>i===locked?null:io[i],now:()=>now,focused:()=>true,seats:()=>'turn',
      shortcut:{
        register(key,fn){assert.equal(key,'Control+Shift+F9');shortcuts[i]=fn;return true;},
        unregister(){shortcuts[i]=null;}
      },
      handle:(_,fn)=>cmd[i]=fn,
      emit:e=>{
        if(e.type==='play-packet')queue.push({i,j:ids.indexOf(e.peer),e});
        if(e.type==='play-pair')events.push({i,...e});
      },
      open:args=>{
        const device={...args,write:state=>{
          assert(!args.signal.aborted,'a revoked device got input');
          if(device.failed)return false;
          frames.push({i,state});return true;
        },close:()=>closed.push(i)};
        devices.push(device);return device;
      }
    });
    t.after(()=>adapters[i].reset());
  }
  async function flush(){
    for(let n=0;queue.length;n++){
      assert(n<1000,'room signaling converges');
      const {i,j,raw,e,scope}=queue.shift();
      if(j<0||!connected(i,j))continue;
      if(raw){
        if(!io[j].current(scope))continue;
        const signal=JSON.parse(raw);
        if(lose==='confirmThenClose'&&signal.op==='confirmSeat'&&i===7){
          lose=null;interrupted=signal.run;
          assert(call(i,j,'pairClose',{id:signal.id,run:interrupted,retry:true}));
          continue;
        }
        if(lose&&signal.op===lose&&[i,j].includes(7)){
          // Lost or malformed acknowledgements must not complete a new
          // transport. A later fresh exchange should still recover it.
          lose=null;
          const previous=events.length;
          for(const bad of [{...signal,match:randomUUID()},{...signal,extra:true},
            {...signal,nonce:'bad'},...(signal.run?[{...signal,run:'bad'}]:[])])
            io[j].onSignal?.(scope,JSON.stringify(bad));
          assert.equal(events.length,previous);
          continue;
        }
        io[j].onSignal?.(scope,raw);
      }else if(channels[i][j]===e.channel&&channels[j][i]){
        await call(j,i,'receive',{data:e.data,fast:e.fast,pairId:e.pairId});
      }
    }
  }
  async function poll(){
    now+=500;
    for(const a of adapters)a.poll();
    await flush();
  }
  async function connect(j,id,run){
    assert(call(1,j,'pairSignal',{id,run,signal:description(true)}));await flush();
    assert(call(j,1,'pairSignal',{id,run,signal:description(false)}));await flush();
    bind(1,j,id,run);bind(j,1,id,run);await flush();
    assert.equal(pair(1,j)?.phase,'linked');assert.equal(pair(j,1)?.phase,'linked');
  }
  for(const j of members.slice(1)){bind(0,j);bind(j,0);}
  await flush();
  assert(call(1,0,'gamePropose',{bid:peer(1,0).bid}));await flush();
  assert(call(0,1,'gameApprove',{bid:peer(0,1).bid}));await flush();
  const links=new Map();
  for(const j of guests){
    assert(call(j,1,'pairRequest',{key:pair(j,1).key}));await flush();
    assert(call(1,j,'pairAccept',{key:pair(1,j).key}));await flush();
    const starts=events.filter(e=>e.op==='start').slice(-2);
    assert.equal(starts[0].id,starts[1].id);
    links.set(j,starts[0].id);
    await connect(j,starts[0].id);
  }
  const token=randomUUID();
  adapters[1].selection(token,{window:4,process:5,thread:6,started:'7'});
  assert(call(1,0,'share',{token}));
  assert.equal(await call(1,0,'seats',{token}),'turn');
  const allowed=players.filter(j=>j!==viewer);
  for(const j of allowed)assert(call(1,j,'turnAllow',{token,allowed:true}));
  await flush();
  async function outage(rotate,{early=false,lateFrame=false,action=''}={}){
    const first=events.length,closedBefore=closed.length,held=snapshot(1).peers.some(row=>row.grant);
    const oldChannels=players.map(j=>[channels[1][j],channels[j][1]]);
    let late;
    if(lateFrame){
      const {grant,round}=peer(7,1);
      call(7,1,'sample',{grant,round,state:[1,23,45]});
      late=queue.splice(0).find(m=>m.i===7&&m.j===1&&m.e&&!m.e.fast)?.e;
      assert.equal(late?.pairId,links.get(7));
      assert.deepEqual(JSON.parse(late.data).state,[1,23,45]);
    }
    offline=true;
    if(late){
      const count=frames.length;
      await call(1,7,'receive',{pairId:late.pairId,data:late.data,fast:late.fast});
      assert.equal(frames.length,count,'the delayed click was never applied');
    }
    if(early)await poll(); // scopes expire before the room signals the outage
    adapters[1].reconnecting();
    assert(call(0,1,'drop'));
    for(const j of players)channels[1][j]=channels[j][1]=null;
    await flush();await poll();
    const closedPairs=events.slice(first).filter(e=>e.op==='close');
    for(const [j,id] of links)for(const i of [1,j])
      assert(closedPairs.some(e=>e.id===id&&e.i===i),'old pair closed by '+i+' for '+j);
    assert.deepEqual(closed.slice(closedBefore),held?[1]:[]);
    assert.equal(snapshot(1).recovering.length,allowed.length,'only approved seats reserved by presenter');
    for(const j of players)assert.equal(snapshot(j).recovering.length,j===viewer?0:1,'seat reserved by player '+j);
    const excluded=new Set(guests.filter(j=>j===viewer));
    if(action==='emergency'||action==='expiry'){
      if(action==='emergency'){
        assert.equal(typeof shortcuts[1],'function');
        shortcuts[1]();
      }else now+=120001;
      await poll();
      assert.equal(snapshot(1).recovering.length,0);
      for(const j of guests)excluded.add(j);
    }else if(action){
      const j=action==='cancel-active'?7:4;
      excluded.add(j);
      if(action==='unfriend'){
        admissions.delete(pins[j][1]);admissions.delete(pins[1][j]);
      }else if(action==='lock'){
        locked=j;
      }else if(action==='cancel-host'){
        const seat=snapshot(1).recovering.find(r=>r.peer===ids[j]);
        assert(call(1,j,'stop',{grant:seat.prior}));
      }else{
        const seat=snapshot(j).recovering[0];
        assert(call(j,1,'stop',{grant:seat.prior}));
      }
      await poll();locked=-1;
    }
    if(rotate)ids[1]=ids[1]==='new-presenter-01'?'new-presenter-02':'new-presenter-01';
    route(0,1);route(1,0);
    for(const j of guests){introduce(1,j);introduce(j,1);}
    offline=false;
    bind(0,1);bind(1,0);await flush();
    const starts=()=>events.slice(first).filter(e=>e.op==='start'&&(!interrupted||e.run!==interrupted));
    const expected=2*(guests.length-excluded.size);
    for(let i=0;i<20&&(starts().length<expected||i<3);i++)await poll();
    assert(!lose,'the selected signal should have been sent');
    assert.equal(starts().length,expected,'both ends automatically reopen only approved pairs');
    for(const [j,id] of links){
      if(excluded.has(j)){
        assert(!starts().some(e=>e.id===id),'revoked pair cannot start');
        continue;
      }
      const host=starts().find(e=>e.i===1&&e.peer===ids[j]);
      const viewer=starts().find(e=>e.i===j&&e.peer===ids[1]);
      assert(host?.run&&viewer?.run===host.run,'fresh generation for player '+j);
      assert.equal(host.id,id);assert.equal(viewer.id,id);
      assert.notEqual(host.run,runs.get(j));
      if(interrupted&&j===7)assert(!call(j,1,'pairClose',{id,run:interrupted}));
      assert(!call(j,1,'pairClose',{id,run:runs.get(j)}),'late close cannot cancel the replacement');
      runs.set(j,host.run);
      await connect(j,id,host.run);
    }
    for(const [i,j] of players.entries()){
      if(excluded.has(j)){assert(!peer(1,j)&&!peer(j,1));continue;}
      call(j,1,'drop',{channel:oldChannels[i][1],pairId:links.get(j)});
      assert.notEqual(peer(1,j).channel,oldChannels[i][0]);
      assert.notEqual(peer(j,1).channel,oldChannels[i][1]);
    }
  }
  return {call,peer,snapshot,flush,frames,outage,poll,devices,closed,
    async retryOne(j){
      const id=links.get(j),first=events.length,run=runs.get(j);
      assert(call(j,1,'pairClose',{id,run,retry:true}));await flush();
      const starts=()=>events.slice(first).filter(e=>e.op==='start');
      for(let i=0;i<8&&starts().length<2;i++)await poll();
      assert(!lose);
      assert.equal(starts().length,2);
      const next=starts()[0].run;
      assert(next&&next!==run&&starts().every(e=>e.id===id&&e.run===next));
      assert(!call(j,1,'pairClose',{id,run,retry:true}));
      runs.set(j,next);await connect(j,id,next);
    },
    admit:j=>call(1,j,'turnAllow',{token,allowed:true})};
}

test('a guest retries a missing loss notification without restarting any other player',async t=>{
  const f=await room(t,undefined,'lost'),old=f.peer(7,1).pass;
  const unaffected=players.slice(0,-1).map(j=>f.peer(1,j).channel);
  assert(f.call(7,1,'turnTake',{pass:old}));await f.flush();
  await f.retryOne(7);
  assert.deepEqual(players.slice(0,-1).map(j=>f.peer(1,j).channel),unaffected);
  const seat=f.peer(7,1);
  assert.equal(seat.resumedFrom,old);assert.equal(seat.phase,'paused');
  assert(f.call(7,1,'resume',{grant:seat.grant,round:seat.round}));await f.flush();
  f.call(7,1,'sample',{grant:seat.grant,round:seat.round,state:[64,9,10]});await f.flush();
  assert.deepEqual(f.frames,[{i:1,state:[64,9,10]}]);
  assert.deepEqual(f.closed,[1]);
});

test('a failed P2 device releases the creator slot before re-entry, other direct players stay admitted',async t=>{
  const f=await room(t);
  assert.equal(f.peer(1,0).turnSlot,2);
  const old=f.peer(0,1).pass;
  assert(f.call(0,1,'turnTake',{pass:old}));await f.flush();
  const first=f.devices[0];
  assert.equal(first.slot,2);
  f.call(0,1,'sample',{grant:old,round:0,state:[64,90,70]});await f.flush();
  assert.deepEqual(f.frames,[{i:1,state:[64,90,70]}]);
  const barrier=Promise.withResolvers();
  first.trackClose(barrier.promise);first.failed=true;
  f.call(0,1,'sample',{grant:old,round:0,state:[64,90,70]});await f.flush();
  assert(first.signal.aborted);assert.deepEqual(f.closed,[1]);
  for(const [i,j] of [[0,1],[1,0]]){
    const row=f.peer(i,j);
    assert(!row.allowed&&!row.grant&&!row.turnSlot);
    assert.deepEqual(f.snapshot(i).recovering,[]);
  }
  for(const j of guests)assert(f.peer(j,1).pass);
  assert(f.admit(0));await f.flush();
  assert.equal(f.peer(1,0).turnSlot,2);
  const next=f.peer(0,1).pass;
  assert.notEqual(next,old);
  assert(!f.call(0,1,'turnTake',{pass:old}));
  assert(f.call(0,1,'turnTake',{pass:next}));
  const opening=f.flush();
  assert.equal(f.devices.length,1,'do not overlap devices while waiting for neutral');
  barrier.resolve(true);await opening;
  assert.equal(f.devices.length,2);
  first.lost('device');
  assert.equal(f.peer(1,0).phase,'active');
  f.call(0,1,'sample',{grant:next,round:0,state:[16,45,33]});await f.flush();
  assert.deepEqual(f.frames.at(-1),{i:1,state:[16,45,33]});
  assert(f.call(0,1,'stop',{grant:next}));await f.flush();
  assert.deepEqual(f.closed,[1,1]);
  assert(f.call(2,1,'turnTake',{pass:f.peer(2,1).pass}));await f.flush();
  assert.equal(f.peer(1,2).phase,'active');
});

test('when everyone is waiting, admitted players get fresh passes and a connected spectator gets none',async t=>{
  const viewer=5,f=await room(t,viewer);
  const prior=players.map(j=>f.peer(j,1).pass);
  await f.outage(true,{early:true});
  for(const j of players){
    if(j===viewer)assert(!f.peer(1,j)&&!f.peer(j,1));
    else{
      const {allowed,pass,grant}=f.peer(j,1);
      assert(allowed&&pass&&!prior.includes(pass)&&!grant);
    }
  }
  assert.deepEqual(f.frames,[]);
});

test('the creator keeps the active seat while all six direct players rejoin as observers',async t=>{
  const f=await room(t);
  const pass=f.peer(0,1).pass;
  assert(f.call(0,1,'turnTake',{pass}));await f.flush();
  await f.outage(true);
  const row=f.peer(0,1);
  assert.equal(row.resumedFrom,pass);
  assert.equal(row.phase,'paused');
  assert(f.call(0,1,'resume',{grant:row.grant,round:row.round}));await f.flush();
  assert.equal(f.peer(1,0).phase,'active');
  for(const j of guests)assert(f.peer(j,1).allowed&&!f.peer(j,1).pass);
});

for(const rotate of [false,true])test('eight players retain shared turns when the presenter rejoins with '+(rotate?'a new':'the same')+' peer id',async t=>{
  const f=await room(t),active=7;
  const seats=players.map(j=>f.peer(j,1).turnSlot);
  assert.deepEqual(seats,[2,3,4,5,6,7,8]);
  const passes=players.map(j=>f.peer(j,1).pass);
  assert(f.call(active,1,'turnTake',{pass:f.peer(active,1).pass}));await f.flush();
  const old=f.peer(active,1);
  assert.equal(old.phase,'active');
  f.call(active,1,'sample',{grant:old.grant,state:[16,1,2]});await f.flush();
  assert.deepEqual(f.frames.at(-1),{i:1,state:[16,1,2]});
  await f.outage(rotate);
  assert.equal(f.snapshot(1).recovering.length,0);
  assert.equal(f.snapshot(1).peers.length,players.length);
  for(const j of players){
    const row=f.peer(j,1);
    assert(row.allowed&&row.resumable&&f.peer(1,j).allowed,'recovered turn access for player '+j);
    assert(!row.pass,'no simultaneous turn');
    if(j!==active)assert.equal(row.phase,'watch');
  }
  const saved=f.peer(active,1);
  assert.equal(saved.phase,'paused');
  assert.equal(saved.resumedFrom,old.grant);assert.notEqual(saved.grant,old.grant);
  assert.notEqual(saved.channel,old.channel);assert.equal(saved.slot,old.slot);
  const before=f.frames.length;
  f.call(active,1,'sample',{grant:old.grant,round:old.round,state:[16,3,4]});await f.flush();
  assert.equal(f.frames.length,before);
  assert(f.call(active,1,'resume',{grant:saved.grant,round:saved.round}));await f.flush();
  assert.equal(f.peer(1,active).phase,'active');
  f.call(active,1,'sample',{grant:saved.grant,round:saved.round,state:[8,5,6]});await f.flush();
  assert.deepEqual(f.frames.at(-1),{i:1,state:[8,5,6]});
  assert(f.call(active,1,'stop',{grant:saved.grant}));await f.flush();
  for(const [i,j] of players.entries()){
    const row=f.peer(j,1);
    assert.equal(row.turnSlot,seats[i]);assert(row.pass&&!passes.includes(row.pass));
    assert(f.call(j,1,'turnTake',{pass:row.pass}));await f.flush();
    assert.equal(f.peer(1,j).phase,'active');
    assert(f.call(j,1,'stop',{grant:row.pass}));await f.flush();
  }
});

async function playing(t){
  const f=await room(t);
  assert(f.call(7,1,'turnTake',{pass:f.peer(7,1).pass}));await f.flush();
  assert.equal(f.peer(1,7).phase,'active');
  return f;
}

for(const lateFrame of [false,true])test('repeated presenter losses with unavailable player paths before room events'+
  (lateFrame?' and a delayed input frame':''),async t=>{
  const f=await playing(t);
  for(let n=0;n<2;n++){
    const old=f.peer(7,1);
    await f.outage(true,{early:true,lateFrame});
    const next=f.peer(7,1);
    assert.equal(next.phase,'paused');assert.equal(next.resumedFrom,old.grant);
    assert(f.call(7,1,'resume',{grant:next.grant,round:next.round}));await f.flush();
    assert.equal(f.peer(1,7).phase,'active');
    for(const j of players)assert(f.peer(j,1).allowed&&!f.peer(j,1).pass);
  }
});

for(const action of ['cancel-guest','cancel-host','cancel-active','unfriend','lock','emergency','expiry']){
  test('presenter offline: '+action+' cannot silently restore revoked control',async t=>{
    const f=await playing(t);
    await f.outage(true,{action});
    const all=action==='emergency'||action==='expiry',one=action==='cancel-active'?7:4;
    assert.equal(f.snapshot(1).recovering.length,0);
    for(const j of players){
      if(all||j===one){
        assert(!f.peer(j,1)?.allowed&&!f.peer(j,1)?.grant);
        assert(!f.peer(1,j)?.allowed&&!f.peer(1,j)?.grant);
      }else{
        assert(f.peer(j,1).allowed&&f.peer(1,j).allowed);
        if(j===7)assert.equal(f.peer(j,1).phase,'paused');
        else assert.equal(!!f.peer(j,1).pass,one===7);
      }
    }
    for(let i=0;i<5;i++)await f.poll();
    assert.equal(f.frames.length,0);
  });
}

for(const op of ['claimSeat','offerSeat','confirmSeat','confirmThenClose']){
  test('a lost '+op+' is retried independently for one returning player',async t=>{
    const f=await room(t,undefined,op);
    assert(f.call(7,1,'turnTake',{pass:f.peer(7,1).pass}));await f.flush();
    const old=f.peer(7,1);
    await f.outage(true);
    assert.equal(f.peer(7,1).resumedFrom,old.grant);
    assert.equal(f.peer(7,1).phase,'paused');
    assert(f.call(1,7,'stop',{grant:old.grant}));await f.flush();
    assert(!f.peer(1,7).allowed&&!f.peer(1,7).grant);
    assert(!f.peer(7,1).allowed&&!f.peer(7,1).grant);
    for(const j of players)if(j!==7)assert(f.peer(j,1).pass);
  });
}
