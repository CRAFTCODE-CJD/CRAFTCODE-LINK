'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {DirectService}=require('../src/direct/service.cjs');
const {publicCard,seed,friend}=require('../src/direct/identity.cjs');
const {ChatStore}=require('../src/direct/chat-store.cjs');
const {chatCommand}=require('../src/direct/personal-chats.cjs');

function lab(t){
  const parent=fs.realpathSync(os.tmpdir()),root=fs.mkdtempSync(path.join(parent,'link-missed-'));
  const keys=new Map(),clients=[];
  // Only test key handles are persisted. No system or installed profile access.
  const keyStore={isEncryptionAvailable:()=>true,
    encryptString(value){const id=randomUUID();keys.set(id,value);return Buffer.from(id);},
    decryptString:bytes=>keys.get(bytes.toString())};
  let time=Date.now();
  t.mock.method(Date,'now',()=>time);
  t.after(async()=>{
    for(const s of clients)await s.stop();
    assert.equal(path.dirname(fs.realpathSync(root)),parent);assert.ok(path.basename(root).startsWith('link-missed-'));
    await fs.promises.rm(root,{recursive:true,maxRetries:4,retryDelay:100});
  });
  function client(name,identity=seed()){
    let data={name,root:identity,device:seed(),friends:[],dht:false,lan:''};
    const storage=new ChatStore(path.join(root,String(clients.length)),keyStore);
    const events=[],notices=[];
    const s=new DirectService({store:{read:()=>data,write:v=>{data=v;},chatHistory:storage},
      nics:()=>[],chatEvent:e=>events.push(e),notice:m=>notices.push(m)});
    clients.push(s);s.me=publicCard(data);s.chats.open(s.me);
    Object.assign(s,{events,notices,storage});
    return s;
  }
  function route(s,other,transport='lan'){
    const f=s.contact(other.me.id);
    if(!f)s.setFriend(friend(other.me,'friend'));
    else if(!f.devices.includes(other.me.device))s.setFriend({...f,devices:[...f.devices,other.me.device]});
    const packets=[];
    const link={route:transport,card:other.me,chatCapable:true,replyCapable:true,readReceipts:true,
      contactStatus:'online',lastSeen:performance.now(),socket:{destroy(){this.destroyed=true;}},
      send(m){packets.push(m);return true;}};
    s.links.add(link);
    return {link,packets,receive:m=>s.message(link,m)};
  }
  const caller=client('A'),callee=client('B'),incoming=route(callee,caller),outgoing=route(caller,callee);
  const advance=ms=>{time+=ms;};
  function ring(fields={}){
    advance(3100);
    const id=randomUUID();
    incoming.receive({kind:'ring',id,expires:time+30000,...fields});
    return id;
  }
  return {caller,callee,client,route,incoming,outgoing,advance,ring,
    history:()=>chatCommand(callee,{op:'chat-history',id:caller.me.id})};
}

test('missed calls are durable encrypted local entries, never remote messages or read receipts',async t=>{
  const {caller,callee,incoming,advance,ring,history}=lab(t);
  const id=ring();
  assert.equal(history().unread,0);
  advance(31000);callee.tick();callee.tick();
  incoming.receive({kind:'cancel',id,outcome:'timeout'});
  const item=history().messages[0];
  assert.deepEqual(history().messages,[{...item,direction:'in',unread:true,missedCall:true,text:''}]);
  assert.notEqual(item.id,id);
  assert.equal(callee.snapshot().friends[0].chat.last.missedCall,true);
  assert.equal(callee.snapshot().friends[0].chat.unread,1);
  assert.ok(callee.events.some(m=>m.id===caller.me.id&&!m.incoming));
  assert.equal(incoming.packets.find(m=>m.kind==='decline').outcome,'timeout');
  await callee.chats.close();callee.chats.open(callee.me);
  assert.equal(history().unread,1);assert.deepEqual(history().messages[0],item);
  for(const key of [id,item.id,caller.me.id,'missedCall'])assert.ok(!fs.readFileSync(callee.storage.file).includes(Buffer.from(key)));
  const read={op:'chat-read',id:caller.me.id,ids:[item.id]};
  chatCommand(callee,read,false);assert.equal(history().unread,1);
  chatCommand(callee,{...read,ids:[randomUUID()]});assert.equal(history().unread,1);
  chatCommand(callee,read,true);assert.equal(history().unread,0);
  assert.equal(callee.snapshot().friends[0].chat.unread,0);
  assert.ok(!incoming.packets.some(m=>m.kind.startsWith('friend-')));
  assert.throws(()=>chatCommand(callee,{op:'chat-send',profileId:callee.me.id,profileDevice:callee.me.device,
    id:caller.me.id,text:'reply',replyTo:item.id}));
  chatCommand(callee,{op:'chat-clear',id:caller.me.id});
  assert.equal(history().messages.length,0);
});

test('caller hangup is missed, another device answering, explicit rejection and accepted calls are not',t=>{
  const {caller,callee,client,route,incoming,outgoing,advance,ring,history}=lab(t);
  const extra=client('B',callee.profile.root),toExtra=route(caller,extra),fromCaller=route(extra,caller);
  caller.call(callee.me.id);
  incoming.receive(outgoing.packets.shift());fromCaller.receive(toExtra.packets.shift());
  caller.cancel();
  const dropped=outgoing.packets.shift();
  assert.equal(dropped.outcome,'hangup');
  incoming.receive(dropped);incoming.receive(dropped);fromCaller.receive(toExtra.packets.shift());
  assert.equal(history().unread,1);
  advance(3100);
  caller.call(callee.me.id);
  incoming.receive(outgoing.packets.shift());fromCaller.receive(toExtra.packets.shift());
  caller.hostRoom=async()=>null;
  extra.take(extra.pending.id);toExtra.receive(fromCaller.packets.find(m=>m.kind==='take'));
  const answered=outgoing.packets.shift();
  assert.equal(answered.outcome,'answered');
  incoming.receive(answered);assert.equal(history().unread,1);
  ring();callee.reject();assert.equal(history().unread,1);
  const accepted=ring();callee.take(accepted);advance(31000);callee.tick();
  assert.equal(history().messages.length,1);
});

test('an answer via DHT can precede the LAN ring and the lost duplicate must not cause another call',t=>{
  const {caller,callee,client,route,incoming,outgoing,advance,history}=lab(t);
  const extra=client('B',callee.profile.root);
  const toExtra=route(caller,extra),fromCaller=route(extra,caller);
  const fasterOut=route(caller,callee,'dht'),fasterIn=route(callee,caller,'dht');
  caller.hostRoom=async()=>null;
  caller.call(callee.me.id);
  const delayed=outgoing.packets.shift();
  assert.equal(delayed.kind,'ring');assert.equal(fasterOut.packets.length,0);
  fromCaller.receive(toExtra.packets.shift());
  extra.take(extra.pending.id);toExtra.receive(fromCaller.packets.shift());
  const answered=fasterOut.packets.shift();
  assert.equal(answered.outcome,'answered');
  assert.deepEqual(outgoing.packets.shift(),answered); // This copy never arrives.
  fasterIn.receive(answered);incoming.receive(delayed);incoming.link.socket.destroy();
  assert.ok(!callee.pending);
  advance(31000);callee.tick();
  assert.equal(history().unread,0);assert.equal(history().messages.length,0);
});

test('early answers are bounded, short-lived, and isolated by caller and device',t=>{
  const {caller,callee,client,route,incoming,advance}=lab(t);
  const otherDevice=route(callee,client('A',caller.profile.root)),otherPerson=route(callee,client('C'));
  const id=randomUUID(),answered={kind:'cancel',id,outcome:'answered'};
  const sameId=link=>link.receive({kind:'ring',id,expires:Date.now()+30000});
  incoming.receive(answered);sameId(incoming);assert.ok(!callee.pending);
  sameId(otherDevice);assert.equal(callee.pending?.device,otherDevice.link.card.device);callee.reject();
  sameId(otherPerson);assert.equal(callee.pending?.peer,otherPerson.link.card.id);callee.reject();
  advance(3100);sameId(incoming);assert.ok(!callee.pending);
  advance(60001);callee.tick();assert.equal(callee.earlyAnswers.size,0);
  sameId(incoming);assert.equal(callee.pending?.device,caller.me.device);callee.reject();
  for(let n=0;n<400;n++)incoming.receive({...answered,id:randomUUID()});
  assert.equal(callee.earlyAnswers.size,256);
  callee.forget(caller.me.id,true);
  assert.equal(callee.earlyAnswers.size,0);
});

test('room invitations, private restrictions, stale identities and forged packets cannot create a missed call',t=>{
  const {caller,callee,incoming,advance,ring,history}=lab(t);
  const invite=ring({roomInvitation:true});
  incoming.receive({kind:'cancel',id:invite,outcome:'hangup'});
  callee.dnd=true;ring();callee.dnd=false;assert.ok(!callee.pending);
  const early=ring();incoming.receive({kind:'cancel',id:early});
  const stale=ring();callee.setFriend(friend(caller.me,'friend'));
  incoming.receive({kind:'cancel',id:stale,outcome:'hangup'});
  const id=ring();
  incoming.receive({kind:'cancel',id:randomUUID(),outcome:'hangup'});
  assert.equal(callee.pending.id,id);
  incoming.receive({kind:'friend-text',to:callee.me.id,id:randomUUID(),seq:1,text:'message',missedCall:true});
  assert.equal(history().messages.length,0);
  callee.forget(caller.me.id,true);
  advance(31000);callee.tick();assert.equal(callee.chats.footprint().messages,0);
});

test('an unavailable history falls back to one local notice and leaves the next call available',t=>{
  const {callee,incoming,ring}=lab(t);
  t.mock.method(callee.storage,'missedCall',()=>{throw Error('test disk full');});
  const id=ring();incoming.receive({kind:'cancel',id,outcome:'timeout'});
  assert.equal(callee.pending,null);assert.equal(callee.notices.length,1);
  assert.ok(callee.issue);
  const next=ring();assert.equal(callee.pending.id,next);
});
