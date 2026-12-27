'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {Duplex}=require('node:stream');
const {seed,friend}=require('../src/direct/identity.cjs');
const {DirectService}=require('../src/direct/service.cjs');
const {roomTag}=require('../src/direct/avatars.cjs');
const {startHost}=require('../src/core/session.cjs');
const {joinRecoveringGuest}=require('../src/core/reconnect.cjs');

async function wait(check){
  for(let n=0;n<500;n++){if(check())return;await new Promise(r=>setTimeout(r,10));}
  throw Error('Condition timeout: '+check.toString());
}
// Real signed ContactLinks over in-memory duplexes and the normal TLS room.
// No discovery, external network, renderer or device control.
function connect(a,b,binding=seed(),route='lan'){
  let left,right;
  const socket=other=>new Duplex({read(){},write(bytes,_encoding,done){other().push(Buffer.from(bytes));done();}});
  left=socket(()=>right);right=socket(()=>left);
  left.on('close',()=>right.destroy());right.on('close',()=>left.destroy());
  a.attach(left,route,binding,b.me.id,b.me.device);
  b.attach(right,route,binding,a.me.id,a.me.device);
}
function friends(a,b){
  a.setFriend(friend(b.me,'friend'));b.setFriend(friend(a.me,'friend'));
}
async function group(t,onRoomEvent=()=>{}){
  const rooms=new Map(),clients=[];
  function client(root=seed()){
    let profile={name:'Guest',root,device:seed(),friends:[],dht:false,lan:''};
    const s=new DirectService({store:{read:()=>profile,write:p=>{profile=p;}},nics:()=>[],
      roomInfo:()=>rooms.get(s)?.getInfo(),roomToken:()=>rooms.get(s),
      hostRoom:async()=>{
        if(!rooms.has(s))rooms.set(s,await startHost({name:'Guest',address:'127.0.0.1',bindAddress:'127.0.0.1',port:0,
          onGuestJoined:(port,invite,id,address)=>s.joinedPeer(port,invite,id,address),
          onGuestGoodbye:(port,invite,address)=>s.leftByChoice(port,invite,address),
          onEvent:e=>{if(e.type==='roster')s.announceRooms();}}));
        s.publishRoom=true;return s.roomInfo();
      }});
    clients.push(s);s.start();return s;
  }
  const host=client(),a=client(),b=client();
  t.after(async()=>{
    for(const s of [a,b,host])await rooms.get(s)?.close();
    await Promise.all(clients.map(s=>s.stop()));
  });
  async function join(g){
    friends(host,g);connect(host,g);
    await wait(()=>host.linksTo(g.me.id).some(l=>l.roomPeople));
    host.call(g.me.id);await wait(()=>g.pending);
    const id=g.pending.id;g.take(id);await wait(()=>g.pending?.joining);
    const opts=g.joinOptions(id);
    rooms.set(g,await joinRecoveringGuest({...opts,onEvent:e=>{
      onRoomEvent(g,e);
      if(['roster','network-reconnecting','network-rejoined'].includes(e.type))g.announceRooms();
    }}));
    g.guestAppearance={room:roomTag(opts.invite),device:opts.hostDevice,person:opts.hostPerson};
    g.announceRooms();return g.roomInfo().selfId;
  }
  const ap=await join(a),bp=await join(b);
  await wait(()=>a.roomPeople.snapshot()[bp]&&b.roomPeople.snapshot()[ap]);
  assert.equal(a.playPairs.resolve(bp),null,'meeting is not friendship');
  friends(a,b);
  assert.equal(a.playPairs.resolve(bp),null,'friendship alone is not a live channel');
  connect(a,b,'e'.repeat(64));
  await wait(()=>a.playPairs.resolve(bp)&&b.playPairs.resolve(ap));
  return {host,a,b,ap,bp,rooms,client};
}

function playScope(route){
  return {room:route.room,role:route.role,person:route.link.card.id,device:route.link.card.device,continuity:route.continuity};
}

test('A three-person TLS room can re-introduce the same guests after a new wire and peer ID',{timeout:20000},async t=>{
  const {a,b,ap,bp}=await group(t);
  const left=a.playPairs,right=b.playPairs;
  const before=left.resolve(bp),other=right.resolve(ap);
  const pin=left.pin(before),reverse=right.pin(other);
  assert(pin&&reverse&&Object.isFrozen(pin)&&Object.isFrozen(reverse));
  assert.deepEqual(Object.keys(pin),[]);
  assert(!left.pin({...before}));assert(!right.admitted(pin));assert(!left.admitted({...pin}));
  assert(left.matches(pin,before));assert(right.matches(reverse,other));
  before.wire.destroy();
  await wait(()=>!left.resolve(bp)&&!right.resolve(ap));
  assert(left.admitted(pin));assert(right.admitted(reverse));
  assert(!left.matches(pin,before));assert(!right.matches(reverse,other));
  assert(!left.send(before,'{}'));assert(!right.send(other,'{}'));
  await wait(()=>a.roomInfo()?.selfId!==ap&&left.resolve(bp)&&right.resolve(a.roomInfo().selfId));
  const after=left.resolve(bp),fresh=right.resolve(a.roomInfo().selfId);
  assert.notEqual(after.wire,before.wire);assert.notEqual(after.self,before.self);
  assert.notEqual(fresh.peer,other.peer);assert(!right.resolve(ap));
  assert(left.matches(pin,after));assert(right.matches(reverse,fresh));
  assert(!left.matches(pin,before));assert(!right.matches(reverse,other));
  assert(!right.matches(reverse,{...fresh}));
  const received=[];right.onSignal=(scope,data)=>received.push([scope===fresh,data]);
  assert(left.send(after,'{"op":"test"}'));await wait(()=>received.length);
  assert.deepEqual(received,[[true,'{"op":"test"}']]);
  // The same names, devices and room tag under a separate admission do
  // not qualify, even if the original transport happens to still be live.
  a.guestAppearance={...a.guestAppearance};
  const newScope=left.resolve(bp);
  assert(newScope);assert(!left.admitted(pin));assert(!left.matches(pin,newScope));
  const freshPin=left.pin(newScope);
  assert.notEqual(freshPin,pin);assert(left.matches(freshPin,newScope));
});

test('Pair admission requires continuous friendship, device trust and privacy on the local profile',{timeout:20000},async t=>{
  const {a,b,bp,host}=await group(t);
  const io=a.playPairs,privacy={status:'online',calls:true,invites:true,friendRequests:true};
  const keep=io.pin(io.resolve(bp));
  const contact=a.contact(b.me.id);
  a.setFriend({...contact,name:'Renamed'});
  assert(io.matches(keep,io.resolve(bp)),'contact metadata does not change device trust');
  a.setFriend({...contact,devices:[seed()]});
  a.setFriend(contact);
  assert(!io.admitted(keep));assert(!io.matches(keep,io.resolve(bp)));
  const denied=io.pin(io.resolve(bp));assert(io.admitted(denied));
  a.setPrivacy(a.me.id,{...privacy,invites:false});a.setPrivacy(a.me.id,privacy);
  assert(!io.admitted(denied));
  const hostPin=io.pin(io.resolve(bp)),owner=a.contact(host.me.id);
  assert(io.admitted(hostPin));
  a.setFriend({...owner,devices:[seed()]});a.setFriend(owner);
  assert(!io.admitted(hostPin));
  const blocked=io.pin(io.resolve(bp));assert(io.admitted(blocked));
  a.forget(b.me.id,true);a.unblock(b.me.id);a.setFriend(contact);
  assert(!io.admitted(blocked));
});

test('A direct play permission can survive a lost wire and peer ID, but not a goodbye or a new admission',{timeout:20000},async t=>{
  const {host,a,b,ap,bp,rooms}=await group(t);
  const hostPin=playScope(host.roomControlRoute(ap)),guestPin=playScope(a.roomControlRoute('host'));
  assert.equal(host.mayRestorePlay(hostPin),true);
  assert.equal(a.mayRestorePlay(guestPin),true);
  for(const changed of [{role:'guest'},{room:rooms.get(a)},{person:b.me.id},{device:b.me.device},
    {continuity:undefined},{continuity:{}},{continuity:host.roomControlRoute(bp).continuity}]){
    assert.equal(host.mayRestorePlay({...hostPin,...changed}),false);
  }
  const wire=a.roomControlRoute('host').wire;
  wire.destroy();
  await wait(()=>!host.roomControlRoute(ap)&&!a.roomControlRoute('host'));
  assert.equal(host.mayRestorePlay(hostPin),true);
  assert.equal(a.mayRestorePlay(guestPin),true);
  await wait(()=>a.roomInfo()?.selfId!==ap&&host.roomControlRoute(a.roomInfo().selfId)&&a.roomControlRoute('host'));
  assert.notEqual(a.roomControlRoute('host').wire,wire);
  assert.equal(host.roomControlRoute(a.roomInfo().selfId).continuity,hostPin.continuity);
  assert.equal(a.roomControlRoute('host').continuity,guestPin.continuity);
  const entry=host.grants.get(a.me.device);
  entry.until=0;
  assert.equal(host.mayRestorePlay(hostPin),false);
  entry.until=Date.now()+150000;
  const [port,tunnel]=[...host.tunnels].find(([,v])=>v.peer===a.roomInfo().selfId);
  host.leftByChoice(port,tunnel.invite,tunnel.raw.localAddress);
  assert.equal(host.canReturn(a.me,tunnel.invite),true);
  assert.equal(host.mayRestorePlay(hostPin),false);
  host.grants.set(a.me.device,{...entry});
  assert.notEqual(host.roomControlRoute(tunnel.peer).continuity,hostPin.continuity);
  assert.equal(host.mayRestorePlay(hostPin),false);
  a.guestAppearance={...a.guestAppearance};
  assert.notEqual(a.roomControlRoute('host').continuity,guestPin.continuity);
  assert.equal(a.mayRestorePlay(guestPin),false);
  const second=playScope(host.roomControlRoute(bp));
  await rooms.get(b).close();
  await wait(()=>!host.grants.has(b.me.device));
  assert.equal(host.mayRestorePlay(second),false);
});

test('Restoring friend or device access never revives a prior direct permission',{timeout:20000},async t=>{
  const {host,a,ap}=await group(t);
  const hostPin=playScope(host.roomControlRoute(ap)),guestPin=playScope(a.roomControlRoute('host'));
  const contact=host.contact(a.me.id);
  host.setFriend({...contact,devices:[seed()]});
  assert.equal(host.mayRestorePlay(hostPin),false);
  host.setFriend(contact);
  assert.equal(host.mayRestorePlay(hostPin),false);
  a.forget(host.me.id,true);
  assert.equal(a.mayRestorePlay(guestPin),false);
  a.unblock(host.me.id);a.setFriend(friend(host.me,'friend'));
  assert.equal(a.mayRestorePlay(guestPin),false);
});

test('Two admitted friends signal directly, never through the room creator or another device',{timeout:20000},async t=>{
  const {host,a,b,ap,bp,rooms}=await group(t);
  const scope=a.playPairs.resolve(bp),other=b.playPairs.resolve(ap);
  assert.equal(scope,a.playPairs.list()[0]);
  assert.equal(scope.room,rooms.get(a));
  assert.equal(scope.wire,a.roomControlRoute('host').wire);
  assert.equal(scope.link,a.linksTo(b.me.id)[0]);
  assert.equal(scope.name,a.contact(b.me.id).name);
  assert.equal(scope.device,b.me.device);
  assert.equal(scope.self,ap);
  assert.equal(scope.peer,bp);
  // The participant was verified when the signed roster was received.
  // Input, heartbeats and route checks must not perform Ed25519 operations.
  const verify=t.mock.method(require('node:crypto'),'verify');
  for(let n=0;n<500;n++)assert.equal(a.playPairs.current(scope),true);
  assert.equal(verify.mock.callCount(),0);
  verify.mock.restore();
  assert.equal(a.roomControlRoute(bp),null);
  assert.equal(a.playPairs.resolve('host'),null);
  assert.equal(a.playPairs.resolve(ap),null);
  assert.deepEqual(host.playPairs.list(),[]);
  const messages=[],leaks=[];
  host.playPairs.onSignal=(...args)=>leaks.push(args);
  b.playPairs.onSignal=(...args)=>messages.push(args);
  const original=scope.link.send.bind(scope.link),packets=[];
  scope.link.send=p=>{packets.push(p);return original(p);};
  const text=JSON.stringify({s:'"'.repeat(15356)});
  assert.equal(Buffer.byteLength(text),30720);
  assert.equal(a.playPairs.send(scope,text),true);
  await wait(()=>messages.length===1);
  assert.equal(messages[0][0],other);assert.equal(messages[0][1],text);
  assert.equal(leaks.length,0);
  assert.ok(Buffer.byteLength(JSON.stringify(packets[0]))<48000);
  assert.equal(b.playPairs.receive(other.link,packets[0]),false,'replay');
  for(const raw of [null,'null','[]','{','42','{} '.repeat(10300),text+' ',JSON.stringify({s:'я'.repeat(15357)})])
    assert.equal(a.playPairs.send(scope,raw),false);
  const valid={...packets[0],seq:2};
  for(const patch of [{v:2},{unknown:true},{from:bp},{to:ap},{room:seed()},{host:seed()},{hostDevice:seed()},
    {sender:seed()},{recipient:seed()},{binding:seed()},{seq:1.5},{data:'!!'},{data:'W10='},{data:'A'.repeat(40961)}])
    assert.equal(b.playPairs.receive(other.link,{...valid,...patch}),false);
  assert.equal(b.playPairs.receive(b.roomControlRoute('host').link,valid),false);
  assert.equal(messages.length,1);
  assert.equal(a.playPairs.send(scope,'{}'),true);
  await wait(()=>messages.length===2);
  assert.equal(scope.wire.destroyed,false);
  assert.equal(scope.link.wire,undefined);
  assert.equal(a.playPairs.current({...scope}),false);
  scope.link.writeBlocked=true;assert.equal(a.playPairs.send(scope,'{}'),false);
  scope.link.writeBlocked=false;
  const burst=Array.from({length:120},(_,i)=>b.playPairs.receive(other.link,{...valid,seq:i+3,data:'e30='}));
  assert.ok(burst.includes(true)&&burst.includes(false),'the per-link signalling budget is enforced');
  assert.equal(other.link.socket.destroyed,false,'rate limiting does not close chat');
  const stale=scope.room;
  try{
    rooms.set(a,{getInfo:()=>stale.getInfo(),getLinkWire:()=>stale.getLinkWire()});
    assert.equal(a.playPairs.current(scope),false);
    assert.equal(a.playPairs.send(scope,'{}'),false);
  }finally{rooms.set(a,stale);}
});

test('A linked second device in another call and a departed peer cannot inherit a guest route',{timeout:20000},async t=>{
  const {client,a,b,bp}=await group(t);
  const before=a.playPairs.resolve(bp);
  const second=client(b.profile.root);
  second.roomInfo=()=>({role:'guest',peers:[]});
  second.setFriend(friend(a.me,'friend'));
  connect(a,second,'0'.repeat(64));
  const sibling=()=>a.linksTo(b.me.id).find(l=>l.card.device===second.me.device);
  await wait(()=>sibling()?.playPairs&&sibling()?.remoteRoom?.inCall);
  assert.ok(a.contact(b.me.id).devices.includes(second.me.device));
  assert.equal(a.playPairs.resolve(bp),before);
  assert.notEqual(before.link,sibling());
  before.link.playPairs=false;
  assert.equal(a.playPairs.resolve(bp),null,'never substitute even a signed second device');
  before.link.playPairs=true;
  const scope=a.playPairs.resolve(bp);
  assert.ok(scope);
  const info=a.roomInfo;
  a.roomInfo=()=>{const r=info();return {...r,peers:r.peers.filter(p=>p.id!==bp)};};
  assert.deepEqual(a.playPairs.list(),[]);
  assert.equal(a.playPairs.current(scope),false);
  a.roomInfo=info;
  assert.notEqual(a.playPairs.resolve(bp),scope);
});

test('LAN accepts exactly 32 TLS bytes and DHT / relay exactly 64 Noise bytes',{timeout:20000},async t=>{
  const {a,b,ap,bp}=await group(t);
  const first=a.playPairs.resolve(bp),lan=first.link;
  const tls=lan.binding,noise=seed()+seed();
  for(const [route,binding] of [['lan',noise],['dht',tls],['relay',tls],['dht','g'.repeat(128)],
    ['relay',noise.slice(1)],['unknown',noise]]){
    Object.assign(lan,{route,binding});
    assert.equal(a.playPairs.resolve(bp),null);
  }
  Object.assign(lan,{route:'lan',binding:tls});
  const received=[];
  b.playPairs.onSignal=(scope,raw)=>received.push([scope,raw]);
  // Only enable the attach guard for these in-memory links, never start discovery.
  a.profile.dht=b.profile.dht=true;
  try{
    connect(a,b,noise,'relay');
    connect(a,b,noise,'dht');
  }finally{a.profile.dht=b.profile.dht=false;}
  await wait(()=>[a,b].every(s=>[...s.links].filter(l=>l.binding===noise&&l.playPairs&&l.remoteRoom?.inCall).length===2));
  for(const route of ['lan','dht','relay']){
    const tx=a.playPairs.resolve(bp),rx=b.playPairs.resolve(ap);
    assert.equal(tx.link.route,route);assert.equal(rx.link.route,route);
    const raw=JSON.stringify({route});
    assert.equal(a.playPairs.send(tx,raw),true);
    await wait(()=>received.length);
    assert.deepEqual(received.shift(),[rx,raw]);
    if(route==='dht'){
      tx.link.route='relay';
      assert.equal(a.playPairs.current(tx),false,'a live Noise binding must not migrate across transports');
      tx.link.route=route;
    }
    tx.link.socket.destroy();
    await wait(()=>rx.link.socket.destroyed);
    assert.equal(a.playPairs.current(tx),false);
  }
  assert.equal(a.playPairs.resolve(bp),null);
});

test('Deterministic exact-device selection invalidates old channels, stale introductions, privacy and blocked scopes',{timeout:20000},async t=>{
  const {host,a,b,ap,bp}=await group(t);
  const before=a.playPairs.resolve(bp);
  connect(b,a,'1'.repeat(64));
  await wait(()=>a.playPairs.resolve(bp)?.link.binding==='1'.repeat(64)&&b.playPairs.resolve(ap)?.link.binding==='1'.repeat(64));
  assert.equal(a.playPairs.current(before),false);
  const selected=a.playPairs.resolve(bp);
  selected.link.playPairs=false;
  assert.equal(a.playPairs.current(selected),false);
  before.link.playPairs=false;
  assert.equal(a.playPairs.resolve(bp),null);
  selected.link.playPairs=true;
  const cap=a.playPairs.resolve(bp);
  assert.notEqual(cap,selected);
  const friend=a.contact(b.me.id);
  friend.devices=[seed()];assert.equal(a.playPairs.current(cap),false);
  friend.devices=[b.me.device];
  const hostLink=a.roomControlRoute('host').link,roster=hostLink.roomPeopleRoster;
  const stale=a.playPairs.resolve(bp);
  roster.until=0;
  assert.equal(a.playPairs.current(stale),false);
  roster.until=Date.now()+10000;
  const owner=a.guestAppearance.device;
  a.guestAppearance.device=seed();
  assert.equal(a.playPairs.resolve(bp),null);
  a.guestAppearance.device=owner;
  assert.equal(a.roomControlRoute('host').link.card.id,host.me.id);
  const privacy={status:'online',calls:true,invites:true,friendRequests:true};
  const local=b.playPairs.resolve(ap);
  b.setPrivacy(b.me.id,{...privacy,invites:false});
  b.setPrivacy(b.me.id,privacy);
  assert.equal(b.playPairs.current(local),false,'restoring permissions must not restore a scope');
  const visible=a.playPairs.resolve(bp);
  b.setPrivacy(b.me.id,{...privacy,friendRequests:false});
  assert.equal(b.playPairs.resolve(ap),null);
  await wait(()=>!a.playPairs.current(visible));
  b.setPrivacy(b.me.id,privacy);
  await wait(()=>a.playPairs.resolve(bp)&&b.playPairs.resolve(ap));
  assert.equal(a.playPairs.current(visible),false);
  const final=a.playPairs.resolve(bp);
  a.forget(b.me.id,true);
  assert.equal(a.playPairs.current(final),false);
  assert.equal(a.playPairs.send(final,'{}'),false);
  assert.ok(a.roomControlRoute('host'));
});

test('delegated game retains the creator as player across a real room reconnect and rotated guest id',{timeout:20000},async t=>{
  const {PlaySession}=require('../src/play/session.cjs');
  const {host,a,ap}=await group(t);
  const clients=[host,a],queue=[],writes=[];
  let now=0,peer=ap;
  const ids=()=>[peer,'host'];
  // Room and device admissions are real. Stand in only for the two ordered
  // play channels and the local input helper. Never touch the OS keyboard.
  const sides=clients.map((client,i)=>new PlaySession({
    now:()=>now,route:id=>client.roomControlRoute(id),mayRestore:r=>client.mayRestorePlay(r),
    send:(_id,_channel,data,fast)=>{queue.push({to:1-i,data,fast});return true;},changed(){},
    open:()=>({write:frame=>{writes.push([i,frame[0]]);return true;},close(){}})
  }));
  const [player,broadcaster]=sides;
  t.after(()=>sides.forEach(s=>s.close()));
  const ep=i=>sides[i].peers.get(ids()[i]);
  async function flush(){
    let n=0;
    while(queue.length){
      assert(++n<100);
      const {to,data,fast}=queue.shift();
      await sides[to].receive(ids()[to],ep(to).channel,data,fast);
    }
  }
  async function open(){
    for(const [i,s] of sides.entries()){
      const id=ids()[i],channel='room-'+peer+i;
      assert(s.bind(id,channel));assert(s.discover(id,channel));
    }
    await flush();
  }
  await open();
  assert(broadcaster.game.action(ep(1),'gamePropose',ep(1).bid));await flush();
  assert(player.game.action(ep(0),'gameApprove',ep(0).bid));await flush();
  const window={window:19};
  broadcaster.select(window);
  assert(player.requestSeat(peer,ep(0).channel,'actions',2));await flush();
  assert(broadcaster.offer('host',ep(1).channel,'actions',2,ep(1).request.id));await flush();
  const old=ep(0).grant.id;
  assert(player.accept(peer,old));await flush();
  assert.equal(ep(1).grant.phase,'active');
  a.roomControlRoute('host').wire.destroy();
  await wait(()=>!host.roomControlRoute(ap)&&!a.roomControlRoute('host'));
  for(const s of sides){
    s.poll();assert(s.game.snapshot().delegation?.waiting);
    assert.equal(s.recovery.saved.size,1);
  }
  await wait(()=>a.roomInfo()?.selfId!==ap&&host.roomControlRoute(a.roomInfo().selfId)&&a.roomControlRoute('host'));
  now=3200;peer=a.roomInfo().selfId;
  await open();
  assert.equal(broadcaster.target,window);
  assert.equal(player.game.owner.peer,peer);
  const g=ep(0).grant;
  assert.notEqual(g.id,old);assert.equal(g.slot,2);assert.equal(g.phase,'paused');
  assert(player.back(peer,g.id,g.round));await flush();
  const before=writes.length;
  player.sample(peer,g.id,[16,0,0],g.round);await flush();
  assert(writes.length>before);assert.deepEqual(writes.at(-1),[1,16]);
});

test('three direct profiles: a delegated game host rejoins TLS with a new peer ID and the other guest keeps the turn',{timeout:20000},async t=>{
  const {playIPC}=require('../src/play/ipc.cjs');
  const {randomUUID}=require('node:crypto');
  const byService=new Map();
  const {host,a,b,ap,bp}=await group(t,(client,e)=>{
    if(e.type==='network-reconnecting')byService.get(client)?.reconnecting();
  });
  // Only RTC payload delivery, the displayed window and native device are
  // simulated. All guest discovery, consent, repair and SDP signalling goes
  // through the actual signed ContactLinks and their per-wire replay guards.
  const peers=['host',ap,bp],channels=[[],[],[]],commands=[],queue=[],pairs=[],writes=[],closed=[];
  let now=0;
  const sides=[host,a,b].map((s,i)=>{
    const adapter=playIPC({now:()=>now,route:p=>s.roomControlRoute(p),pairs:()=>s.playPairs,
      mayRestore:r=>s.mayRestorePlay(r),focused:()=>true,shortcut:{register:()=>true,unregister(){}},
      seats:async()=>'turn',handle:(_,fn)=>commands[i]=fn,
      open:({slot})=>({write:frame=>{writes.push([i,slot,...frame]);return true;},close:()=>closed.push(i)}),
      emit:e=>{
        if(e.type==='play-pair')pairs.push({i,...e});
        if(e.type==='play-packet')queue.push({i,j:peers.indexOf(e.peer),from:peers[i],e});
      }});
    byService.set(s,adapter);return adapter;
  });
  t.after(()=>sides.forEach(s=>s.reset()));
  const call=(i,j,op,args={})=>commands[i]({op,peer:peers[j],channel:channels[i][j],...args});
  const row=(i,j)=>sides[i].snapshot()?.peers.find(r=>r.peer===peers[j]);
  const pair=(i,j)=>sides[i].snapshot()?.pairs.find(r=>r.peer===peers[j]);
  const bind=(i,j,pairId,run)=>{
    channels[i][j]=randomUUID();assert(call(i,j,'bind',{pairId,run}));
  };
  async function flush(){
    let n=0;
    while(queue.length){
      assert(++n<150);
      const {i,j,from,e}=queue.shift();
      if(j<0||from!==peers[i]||e.channel!==channels[i][j])continue;
      await call(j,i,'receive',{data:e.data,fast:e.fast,pairId:e.pairId});
    }
  }
  async function negotiate(){
    await wait(()=>[1,2].every(i=>pairs.some(e=>e.i===i&&e.op==='start')));
    const [left,right]=[1,2].map(i=>pairs.findLast(e=>e.i===i&&e.op==='start'));
    const {id,run}=left;
    assert.equal(right.id,id);assert.equal(right.run,run);assert.equal(right.peer,peers[1]);
    for(const i of [1,2]){
      const type=i===1?'offer':'answer',direction=i===1?'sendonly':'recvonly';
      const sdp='v=0\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=mid:0\r\na='+direction+
        '\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=mid:1\r\n';
      assert(call(i,3-i,'pairSignal',{id,run,signal:{type,sdp}}));
      await wait(()=>pairs.some(e=>e.i===3-i&&e.run===run&&e.signal?.type===type));
    }
    bind(1,2,id,run);bind(2,1,id,run);await flush();
    return left;
  }
  for(const i of [1,2]){bind(0,i);bind(i,0);}
  await flush();
  assert(call(1,0,'gamePropose',{bid:row(1,0).bid}));await flush();
  assert(call(0,1,'gameApprove',{bid:row(0,1).bid}));await flush();
  assert(call(2,1,'pairRequest',{key:pair(2,1).key}));
  await wait(()=>pair(1,2)?.phase==='incoming');
  assert(call(1,2,'pairAccept',{key:pair(1,2).key}));
  const original=await negotiate(),token=randomUUID();
  sides[1].selection(token,{window:1,process:2,thread:3,started:'4'});
  assert(call(1,0,'share',{token}));
  assert.equal(await call(1,0,'seats',{token}),'turn');
  assert(call(1,2,'turnAllow',{token,allowed:true}));await flush();
  assert(call(2,1,'turnTake',{pass:row(2,1).pass}));await flush();
  const old=row(2,1);
  assert(old.resumable&&old.sharedTurn);assert.equal(old.phase,'active');
  call(2,1,'sample',{grant:old.grant,round:old.round,state:[16,100,90]});await flush();
  assert.deepEqual(writes.at(-1),[1,old.slot,16,100,90]);
  const count=writes.length;
  pairs.length=0;
  const previousLink=a.playPairs.resolve(bp).link;
  a.roomControlRoute('host').wire.destroy();
  previousLink.socket.destroy();
  await wait(()=>!host.roomControlRoute(ap)&&!a.roomControlRoute('host')&&!b.playPairs.resolve(ap));
  // The spectator may notice the old signed introduction vanished before
  // the creator announces that the broadcaster is reconnecting.
  sides[2].poll();sides[0].poll();sides[1].poll();await flush();
  for(const i of [1,2])assert.equal(sides[i].snapshot().recovering[0]?.prior,old.grant,'reserved on side '+i);
  assert.deepEqual(closed,[1]);assert.equal(writes.length,count);
  await wait(()=>a.roomInfo()?.selfId!==ap&&host.roomControlRoute(a.roomInfo().selfId)&&a.roomControlRoute('host'));
  peers[1]=a.roomInfo().selfId;
  now=3200;
  bind(0,1);bind(1,0);await flush();
  assert(!a.playPairs.resolve(bp));assert(!b.playPairs.resolve(peers[1]));
  assert(!pairs.some(e=>e.op==='start'),'a new table alone cannot restore the pair');
  connect(a,b,'7'.repeat(64));
  await wait(()=>a.playPairs.resolve(bp)&&b.playPairs.resolve(peers[1]));
  assert.notEqual(a.playPairs.resolve(bp).link,previousLink);
  now+=600;
  for(const s of sides)s.poll();
  const retry=await negotiate();
  assert.equal(retry.id,original.id);assert(retry.run&&retry.run!==original.run);
  assert(!pairs.some(e=>e.op==='start'&&e.peer===ap));
  assert.equal(sides[0].snapshot().game.peer,peers[1]);
  const next=row(2,1);
  assert.equal(next.phase,'paused');assert(next.sharedTurn);assert.equal(next.slot,old.slot);
  assert.notEqual(next.grant,old.grant);assert.equal(next.resumedFrom,old.grant);
  assert(!call(2,1,'resume',{grant:old.grant,round:old.round}));
  assert(call(2,1,'resume',{grant:next.grant,round:next.round}));await flush();
  assert.equal(row(1,2).phase,'active');assert.equal(writes.length,count);
  call(2,1,'sample',{grant:next.grant,round:next.round,state:[1,70,50]});await flush();
  assert.deepEqual(writes.at(-1),[1,old.slot,1,70,50]);
  assert(call(1,2,'turnAllow',{token,allowed:false}));await flush();
  assert.deepEqual(closed,[1,1]);assert(!row(2,1).grant&&!row(2,1).allowed);
});
