'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {randomUUID}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {friend,publicCard,seed}=require('../src/direct/identity.cjs');
const {call}=require('./assistance-call.cjs');
const {joinRecoveringGuest}=require('../src/core/reconnect.cjs');
const {AssistanceContacts}=require('../src/assistance/contact.cjs');
const {RoomBoard}=require('../src/assistance/room.cjs');
const {boardController}=require('../src/assistance/controller.cjs');

async function until(check){
  const end=performance.now()+4000;
  while(!check()){assert.ok(performance.now()<end,'board delivery deadline');await delay(2);}
}
function selection(){
  const hooks=new Set(),session=Symbol();
  return {hooks,readLocal:target=>({...target,session,kind:'window',focused:true,peerFocused:true,
    system:false,sensitive:false,sharing:true}),onInvalidate(fn){hooks.add(fn);return ()=>hooks.delete(fn);}};
}
function profile(name){return {name,root:seed(),device:seed(),friends:[],dht:true,lan:''};}
function model(){
  const profileA=profile('A'),profileB=profile('B'),guest='a123456789012345';
  const binding=seed()+seed(),wireId=randomUUID();
  function side(profile,other,role){
    const me=publicCard(profile),card=publicCard(other);
    profile.friends.push(friend(card,'friend'));
    const socket=new EventEmitter(),wire=new EventEmitter(),packets=[];
    Object.assign(socket,{noiseStream:socket,handshakeHash:Buffer.from(binding,'hex'),remotePublicKey:Buffer.from(card.device,'hex')});
    wire.wireId=wireId;
    const link={route:'dht',binding,localIdentity:me,card,socket,wire,assistBoard:true,contactStatus:'online',
      lastSeen:performance.now(),remoteRoom:{inCall:true,until:Date.now()+50000},send(m){packets.push(m);return true;}};
    const selfId=role==='host'?'host':guest,peer=role==='host'?guest:'host';
    const info={selfId,role,hostId:'host',peers:[{id:'host',name:'spoof'},{id:guest,name:'spoof'}]};
    const service={me,profile,store:{},room:{},links:new Set([link]),linksTo:()=>[link],
      contact:()=>profile.friends[0],blocked:()=>false,roomInfo:()=>info,roomToken:()=>service.room,
      roomContacts:()=>({[peer]:card.id}),roomControlRoute:()=>({link,wire,role,room:service.room})};
    const changes=[];
    service.assistance=new AssistanceContacts(service);
    service.board=new RoomBoard(service,()=>changes.push(service.board.status()));
    return {link,service,wire,packets,board:service.board,info,changes};
  }
  return [side(profileA,profileB,'host'),side(profileB,profileA,'guest')];
}
test('one-use local tickets, exact schema, route, collision and replay rejection',async()=>{
  const [a,b]=model(),first=a.board.status(),second=b.board.status();
  assert.equal(first.name,'B');assert.equal(second.name,'A');
  assert.deepEqual(Object.keys(first).sort(),['name','peer','state','ticket']);
  assert.ok(!a.board.invite(second.ticket));assert.ok(a.board.invite(first.ticket));
  const outgoing=a.board.status(),packet=a.packets.shift();
  assert.notEqual(first.ticket,outgoing.ticket);
  for(const key of [outgoing.ticket,first.ticket,a.wire.wireId,a.link.card.id,a.link.card.device,a.link.binding]){
    assert.ok(!JSON.stringify(packet).includes(key));
  }
  assert.equal(a.board.open(first.ticket,selection()),null);
  assert.ok(!b.board.receive({...b.link},packet));
  for(const changes of [{v:2},{scope:''},{name:'spoof'},{owner:'guest'},{seq:0},{seq:0.1},{op:'open'}]){
    assert.ok(!b.board.receive(b.link,{...packet,...changes}));
  }
  assert.equal(b.board.status().state,'idle');
  assert.ok(b.board.receive(b.link,packet));assert.ok(!b.board.receive(b.link,packet));
  assert.equal(b.board.status().state,'incoming');
  assert.ok(!b.board.cancel(second.ticket));assert.ok(b.board.cancel(b.board.status().ticket));
  const cancel=b.packets.shift();
  assert.ok(a.board.receive(a.link,cancel));assert.ok(!b.board.receive(b.link,packet));
  assert.ok(!a.board.cancel(outgoing.ticket));assert.ok(!a.board.invite(first.ticket));
  assert.ok(a.board.invite(a.board.status().ticket));
  assert.ok(!a.board.receive(a.link,cancel));assert.ok(b.board.invite(b.board.status().ticket));
  assert.ok(!a.board.receive(a.link,b.packets.shift()));assert.ok(!b.board.receive(b.link,a.packets.shift()));
  assert.equal(a.board.status().state,'idle');assert.equal(b.board.status().state,'idle');
  await delay(1);
  assert.ok(a.changes.length>0&&a.changes.length<=2);
  const count=a.changes.length;a.board.status();a.board.reconcile();await delay(1);
  assert.equal(a.changes.length,count);
});
test('privacy, membership, devices, contact permissions, room, wire and peer changes invalidate the selected pair',()=>{
  const [a]=model(),s=a.service,l=a.link,w=a.wire;
  for(const [object,key,value] of [
    [s,'hidden',true],[s,'paused',true],[s,'strict',true],[s,'blocked',()=>true],
    [s.profile,'privacy',{invites:false}],[s.profile,'privacy',{friendRequests:false}],
    [l,'assistBoard',false],[l.remoteRoom,'inCall',false],[l.remoteRoom,'until',0],
    [l,'contactStatus','offline'],[s.profile.friends[0],'state','invited'],
    [s.profile.friends[0],'devices',[seed()]],[s,'me',{...s.me,device:seed()}],
    [s,'roomContacts',()=>({})],[s,'roomControlRoute',()=>null],[l,'wire',new EventEmitter()],
    [a.info,'groupVoice',true],[a.info,'peers',[...a.info.peers,{id:'b123456789012345'}]],
    [w,'destroyed',true],[w,'wireId','bad']
  ]){
    const before=a.board.status(),saved=object[key];
    object[key]=value;
    assert.deepEqual(a.board.status(),{state:'unavailable',ticket:'',peer:'',name:''},key);
    object[key]=saved;
    assert.equal(a.board.status().state,'idle',key);assert.ok(!a.board.invite(before.ticket),key);
  }
  for(const [object,key,value] of [[s,'room',{}],[w,'wireId',randomUUID()],[a.info.peers[1],'id','x123456789012345']]){
    const old=a.board.status();assert.ok(a.board.invite(old.ticket));
    const request=a.board.status(),saved=object[key];object[key]=value;
    assert.notEqual(a.board.status().ticket,request.ticket);
    assert.equal(a.board.open(request.ticket,selection()),null);
    object[key]=saved;a.board.reconcile();
  }
  a.board.clear();assert.equal(w.listenerCount('close'),0);assert.equal(l.socket.listenerCount('close'),0);
});
test('adding or removing a second trusted device withdraws the stale invite on both ends',()=>{
  const [a,b]=model(),devices=a.service.contact().devices;
  for(const update of [()=>devices.push(seed()),()=>devices.pop()]){
    assert.ok(a.board.invite(a.board.status().ticket));
    const invite=a.packets.shift();
    assert.ok(b.board.receive(b.link,invite));
    const incoming=b.board.status().ticket,owner=a.board.status().ticket;
    update();
    a.board.reconcile();
    assert.equal(a.board.status().state,'idle');
    assert.equal(a.board.open(owner,selection()),null);
    assert.deepEqual(a.packets,[{...invite,op:'cancel'}]);
    assert.ok(b.board.receive(b.link,a.packets.shift()));
    assert.equal(b.board.status().state,'idle');
    assert.equal(b.board.open(incoming,selection()),null);
  }
});

test('an invalid identity, transport or profile cannot send even a cancellation',()=>{
  for(const mutate of [
    a=>{a.service.blocked=()=>true;},a=>{a.service.paused=true;},a=>{a.service.hidden=true;},
    a=>{a.link.socket.destroyed=true;},a=>{a.link.binding=seed();},a=>{a.wire.wireId=randomUUID();},
    a=>{a.service.me=publicCard(profile('C'));},a=>{a.service.contact().devices=[seed()];}
  ]){
    const [a]=model();
    assert.ok(a.board.invite(a.board.status().ticket));
    a.packets.shift();
    const ticket=a.board.status().ticket;
    mutate(a);a.board.reconcile();
    assert.equal(a.board.open(ticket,selection()),null);
    assert.deepEqual(a.packets,[]);
  }
});

test('a newer invite after a lost cancellation cannot leave the old request usable',()=>{
  const [a,b]=model();
  assert.ok(a.board.invite(a.board.status().ticket));
  assert.ok(b.board.receive(b.link,a.packets.shift()));
  const old=b.board.status().ticket;
  assert.ok(a.board.cancel(a.board.status().ticket));
  assert.equal(a.packets.shift().op,'cancel'); // Simulate a lost notice on the same connection.
  assert.ok(a.board.invite(a.board.status().ticket));
  const fresh=a.packets.shift();
  assert.equal(b.board.receive(b.link,fresh),false);
  assert.equal(b.board.status().state,'idle');
  assert.equal(b.board.open(old,selection()),null);
  assert.equal(b.board.receive(b.link,fresh),false);
  for(const msg of b.packets)a.board.receive(a.link,msg);
  assert.equal(a.board.status().state,'idle');
  assert.ok(a.board.invite(a.board.status().ticket));
  assert.ok(b.board.receive(b.link,a.packets.shift()));
  assert.notEqual(b.board.status().ticket,old);
});

test('withdrawing while the contact queue is full closes a waiting board on drain without retrying grants',()=>{
  for(const join of [false,true]){
    const [a,b]=model();
    assert.ok(a.board.invite(a.board.status().ticket));
    const offer=a.packets.shift();
    assert.ok(b.board.receive(b.link,offer));
    const tx=a.board.status().ticket,ty=b.board.status().ticket;
    const owner=selection(),helper=selection(),local=a.board.open(tx,owner);
    assert.equal(a.packets.shift().kind,'assist-doc');
    const remote=join?b.board.open(ty,helper):null;
    if(join)assert.equal(remote.ready(),false);
    const socket=a.link.socket,drains=socket.listenerCount('drain');
    socket.writableLength=180*1024;
    // The local cancellation must not wait for the other PC to become writable.
    assert.ok(a.board.cancel(tx));
    assert.equal(owner.hooks.size,0);
    assert.equal(local.state().phase,'closed');
    assert.equal(a.board.status().state,'idle');
    assert.deepEqual(a.packets,[]);
    assert.equal(b.board.status().state,join?'open':'incoming');
    socket.writableLength=0;
    if(join)socket.emit('drain');else a.board.reconcile();
    a.board.reconcile();socket.emit('drain');
    assert.deepEqual(a.packets,[{...offer,op:'cancel'}]);
    assert.equal(socket.listenerCount('drain'),drains);
    assert.ok(b.board.receive(b.link,a.packets.shift()));
    assert.equal(b.board.status().state,'idle');
    if(join)assert.equal(remote.state().phase,'closed');
    assert.equal(helper.hooks.size,0);
    assert.equal(b.board.open(ty,selection()),null);
    assert.ok(!a.wire.destroyed&&!b.wire.destroyed);
  }
});

test('a late withdrawal cannot cancel a later invitation from the same owner',()=>{
  const [a,b]=model();
  assert.ok(a.board.invite(a.board.status().ticket));
  assert.ok(b.board.receive(b.link,a.packets.shift()));
  const socket=b.link.socket;
  socket.writableLength=180*1024;
  assert.ok(b.board.cancel(b.board.status().ticket));
  // The inviter also stops and makes a separate invitation before the drain.
  assert.ok(a.board.cancel(a.board.status().ticket));
  assert.equal(b.board.receive(b.link,a.packets.shift()),false);
  assert.ok(a.board.invite(a.board.status().ticket));
  assert.ok(b.board.receive(b.link,a.packets.shift()));
  const incoming=b.board.status(),outgoing=a.board.status();
  socket.writableLength=0;
  socket.emit('drain');
  assert.equal(b.packets.length,1);
  assert.equal(a.board.receive(a.link,b.packets.shift()),false);
  assert.deepEqual(b.board.status(),incoming);
  assert.deepEqual(a.board.status(),outgoing);
  assert.ok(b.board.cancel(incoming.ticket));
  assert.ok(a.board.receive(a.link,b.packets.shift()));
});

test('a deferred withdrawal never leaves its original room, profile, trust or wire',()=>{
  for(const change of [
    a=>{a.service.room={};},a=>{a.service.me=publicCard(profile('C'));},
    a=>{a.service.blocked=()=>true;},a=>{a.wire.wireId=randomUUID();},
    a=>a.board.clear(),a=>a.wire.emit('close')
  ]){
    const [a,b]=model();
    assert.ok(a.board.invite(a.board.status().ticket));
    assert.ok(b.board.receive(b.link,a.packets.shift()));
    const socket=b.link.socket,drains=socket.listenerCount('drain');
    socket.writableLength=180*1024;
    assert.ok(b.board.cancel(b.board.status().ticket));
    assert.equal(socket.listenerCount('drain'),drains+1);
    change(b);
    socket.writableLength=0;
    socket.emit('drain');b.board.reconcile();
    assert.equal(socket.listenerCount('drain'),drains);
    assert.deepEqual(b.packets,[]);
  }
});

test('only the admitted wire carries the rendezvous, no initial timeout, adapter shutdown closes the selection',t=>{
  const [a]=model(),s=a.service,l=a.link;
  const other={...l,binding:'0'.repeat(128),socket:new EventEmitter(),send:()=>assert.fail('wrong path')};
  Object.assign(other.socket,{noiseStream:other.socket,handshakeHash:Buffer.alloc(64),remotePublicKey:l.socket.remotePublicKey});
  s.links.add(other);s.linksTo=()=>[other,l];
  assert.ok(a.board.invite(a.board.status().ticket));
  const ticket=a.board.status().ticket,local=selection(),handle=a.board.open(ticket,local);
  assert.ok(handle);assert.equal(a.board.status().ticket,ticket);
  assert.equal(a.board.open(ticket,local),null);
  assert.equal(handle.requestLocal(),null);assert.equal(handle.ready(),false);
  const now=performance.now()+31000;
  t.mock.method(performance,'now',()=>now);l.lastSeen=now;
  s.assistance.reconcile();a.board.reconcile();
  assert.equal(a.board.status().state,'open');assert.equal(handle.state().phase,'idle');
  assert.deepEqual(a.packets.map(p=>p.kind),['assist-board','assist-doc']);
  assert.equal(a.packets.at(-1).frame,'');
  s.assistance.clear();
  assert.equal(local.hooks.size,0);assert.equal(a.board.status().state,'idle');assert.ok(!a.board.cancel(ticket));
  assert.ok(!a.wire.destroyed);
});

test('DirectService call: host or guest can invite, separate confirmations, edits, revoke, third participant', {timeout:20000},async t=>{
  const {a,b,rooms,changes}=await call(t);
  const wire=b.roomControlRoute('host').wire;
  for(const [owner,helper] of [[a,b],[b,a]]){
    const x=owner.board,y=helper.board;
    assert.ok(x.invite(x.status().ticket));
    const tx=x.status().ticket,ox=selection(),hy=selection(),host=x.open(tx,ox);
    assert.ok(host);await until(()=>y.status().state==='incoming');
    const ty=y.status().ticket,guest=y.open(ty,hy);
    assert.ok(guest);await until(()=>host.ready()&&guest.ready());
    const id=host.requestLocal();assert.ok(id);
    await until(()=>guest.invitation()===id);
    assert.ok(guest.replyLocal(id,true));
    assert.ok(!guest.editLocal(id,'line',1));
    await until(()=>host.state().phase==='awaiting-owner');
    assert.ok(host.confirmLocal(id));
    await until(()=>guest.state().phase==='agreed');
    const count=changes.length;
    assert.ok(guest.editLocal(id,'line',1));assert.ok(guest.editLocal(id,'append','Example'));
    await until(()=>host.viewLocal().lines[1]==='Example');
    assert.ok(changes.length>count);
    if(owner===a){
      assert.ok(y.cancel(ty));
      await until(()=>x.status().state==='idle');assert.ok(!x.cancel(tx));
    }else{
      const third=await joinRecoveringGuest({name:'C',invite:rooms.get(a).getInfo().invite,onEvent:()=>{}});
      try{
        await until(()=>a.roomInfo().peers.length===3&&b.roomInfo().peers.length===3);
        assert.equal(host.viewLocal().lines[1],'');
        assert.equal(x.status().state,'unavailable');assert.equal(y.status().state,'unavailable');
      }finally{await third.close();}
      await until(()=>x.status().state==='idle'&&y.status().state==='idle');
      assert.equal(x.open(tx,selection()),null);assert.equal(y.open(ty,selection()),null);
    }
    assert.equal(host.state().phase,'closed');assert.equal(guest.state().phase,'closed');
    assert.equal(ox.hooks.size+hy.hooks.size,0);assert.equal(host.viewLocal().lines[1],'');
    assert.equal(rooms.get(b).getLinkWire(),wire);assert.ok(!wire.destroyed);
  }
});

test('changing trusted device membership during edits closes both grants without closing the call',{timeout:15000},async t=>{
  const {a,b,rooms}=await call(t),wire=rooms.get(b).getLinkWire();
  for(const add of [true,false]){
    const [owner,helper]=add?[a,b]:[b,a];
    assert.ok(owner.board.invite(owner.board.status().ticket));
    const ox=selection(),hy=selection(),old=owner.board.status().ticket,x=owner.board.open(old,ox);
    await until(()=>helper.board.status().state==='incoming');
    const other=helper.board.status().ticket,y=helper.board.open(other,hy);
    await until(()=>x.ready()&&y.ready());
    const id=x.requestLocal();
    await until(()=>y.invitation()===id);
    assert.ok(y.replyLocal(id,true));
    await until(()=>x.state().phase==='awaiting-owner');
    assert.ok(x.confirmLocal(id));
    await until(()=>y.state().phase==='agreed');
    assert.ok(y.editLocal(id,'line',1));assert.ok(y.editLocal(id,'append','Example'));
    await until(()=>x.viewLocal().lines[1]==='Example');
    const f=a.contact(b.me.id);
    a.setFriend({...f,devices:add?[...f.devices,seed()]:[b.me.device]});
    await until(()=>x.state().phase==='closed'&&y.state().phase==='closed');
    assert.equal(x.viewLocal().lines[1],'');
    assert.equal(y.editLocal(id,'append','Stale'),false);
    assert.equal(ox.hooks.size+hy.hooks.size,0);
    assert.equal(owner.board.open(old,selection()),null);
    assert.equal(helper.board.open(other,selection()),null);
    assert.equal(rooms.get(b).getLinkWire(),wire);
    assert.ok(!wire.destroyed);
  }
});

test('two board controllers with synthetic focused sheets complete the call workflow and revoke on blur',{timeout:20000},async t=>{
  const {a,b,controllers}=await call(t);
  function sheet(service,locale){
    const ui={active:true,closed:false,paints:[],notices:0};
    const c=boardController({current:()=>service.board,lang:()=>locale,notify:()=>ui.notices++,
      show:({message,invalidate})=>{
        ui.send=(op,...args)=>message(op,ui.last?.revision??0,...args);
        ui.blur=()=>{ui.active=false;invalidate();};
        return {focused:()=>ui.active,close:()=>{ui.closed=true;},paint:frame=>{ui.paints.push(frame);ui.last=frame;}};
      }});
    controllers.set(service,c);
    ui.status=()=>c.command({op:'status'});
    ui.action=op=>c.command({op,ticket:ui.status().ticket});
    return ui;
  }
  const owner=sheet(b,'ru'),helper=sheet(a,'en');
  assert.equal(owner.action('invite').state,'outgoing');owner.send('ready');
  await until(()=>helper.status().state==='incoming');
  assert.equal(helper.action('join').state,'incoming');helper.send('ready');
  await until(()=>helper.last?.phase==='awaiting-peer');
  assert.equal(helper.last.document,null);assert.equal(helper.last.lang,'en');
  helper.send('accept');
  await until(()=>owner.last?.phase==='awaiting-owner');
  assert.equal(owner.last.document,null);assert.equal(owner.last.lang,'ru');
  owner.send('confirm');
  await until(()=>helper.last?.phase==='agreed'&&owner.last?.phase==='agreed');
  helper.send('line',2);helper.send('append','Тест');helper.send('point',50,60);
  await until(()=>owner.last?.document?.point);
  assert.deepEqual(owner.last.document,helper.last.document);
  assert.equal(owner.last.document.lines[2],'Тест');
  assert.ok(owner.notices&&helper.notices);
  helper.blur();await until(()=>owner.closed&&helper.closed);
  assert.equal(owner.status().state,'idle');assert.equal(helper.status().state,'idle');
  const count=owner.paints.length;
  helper.send('append','ignored');await delay(5);
  assert.equal(owner.paints.length,count);
  assert.ok(!b.roomControlRoute('host').wire.destroyed);
});
