'use strict';
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const {friend,publicCard,seed}=require('../src/direct/identity.cjs');
const {Duplex}=require('node:stream');
const SecretStream=require('@hyperswarm/secret-stream');
const {DirectService}=require('../src/direct/service.cjs');
const {roomTag}=require('../src/direct/avatars.cjs');
const {startHost}=require('../src/core/session.cjs');
const {joinRecoveringGuest}=require('../src/core/reconnect.cjs');

async function until(check){
  const end=performance.now()+4000;
  while(!check()){assert.ok(performance.now()<end,'board delivery deadline');await delay(2);}
}
function profile(name){return {name,root:seed(),device:seed(),friends:[],dht:true,lan:''};}

// Two in-memory Noise IK contact streams. Only the normal room server binds
// a local port, explicitly limited to loopback. No discovery or user devices.
async function call(t,changed=()=>{}){
  const rooms=new Map(),changes=[],controllers=new Map();
  function client(name){
    let data=profile(name);
    const s=new DirectService({store:{read:()=>data,write:v=>{data=v;}},nics:()=>[],
      dhtFactory:()=>assert.fail('no discovery'),
      boardChanged:()=>{changes.push(s.board.status().state);controllers.get(s)?.changed();changed(s);},
      roomInfo:()=>rooms.get(s)?.getInfo(),roomToken:()=>rooms.get(s),
      hostRoom:async()=>{
        rooms.set(s,await startHost({name,address:'127.0.0.1',bindAddress:'127.0.0.1',port:0,
          onGuestJoined:(port,invite,id,address)=>s.joinedPeer(port,invite,id,address),
          onEvent:e=>{if(e.type==='roster'){s.announceRooms();s.board.reconcile();}}}));
        s.publishRoom=true;return s.roomInfo();
      }});
    s.me=publicCard(data);return s;
  }
  const a=client('A'),b=client('B');
  a.setFriend(friend(b.me,'friend'));b.setFriend(friend(a.me,'friend'));
  let first,second;
  const pipe=other=>new Duplex({read(){},write(data,encoding,done){
    const bytes=Buffer.from(data);
    setImmediate(()=>{if(!other().destroyed)other().push(bytes);done();});
  }});
  first=pipe(()=>second);second=pipe(()=>first);
  const keys=p=>SecretStream.keyPair(Buffer.from(p.profile.device,'hex'));
  const x=new SecretStream(true,first,{pattern:'IK',keyPair:keys(a),remotePublicKey:keys(b).publicKey});
  const y=new SecretStream(false,second,{pattern:'IK',keyPair:keys(b)});
  x.on('error',()=>{});y.on('error',()=>{});
  t.after(async()=>{
    for(const controller of controllers.values())controller.clear();
    for(const s of [b,a])await rooms.get(s)?.close();
    await Promise.all([a.stop(),b.stop()]);
    first.destroy();second.destroy();x.destroy();y.destroy();
  });
  await Promise.all([once(x,'open'),once(y,'open')]);
  a.attach(x,'dht',x.handshakeHash.toString('hex'),b.me.id,b.me.device);
  b.attach(y,'dht',y.handshakeHash.toString('hex'),a.me.id,a.me.device);
  await until(()=>a.linksTo(b.me.id)[0]?.assistBoard&&b.linksTo(a.me.id)[0]?.assistBoard);
  assert.equal(a.board.status().state,'unavailable');
  a.call(b.me.id);await until(()=>b.pending);
  const id=b.pending.id;b.take(id);await until(()=>b.pending?.joining);
  const opts=b.joinOptions(id);
  rooms.set(b,await joinRecoveringGuest({...opts,onEvent:e=>{if(e.type==='roster'){b.announceRooms();b.board.reconcile();}}}));
  b.guestAppearance={room:roomTag(opts.invite),device:opts.hostDevice,person:opts.hostPerson};
  b.announceRooms();a.announceRooms();
  await until(()=>a.board.status().state==='idle'&&b.board.status().state==='idle');
  return {a,b,rooms,changes,controllers};
}
module.exports={call};
