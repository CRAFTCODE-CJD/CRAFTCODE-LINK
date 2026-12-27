'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {Duplex}=require('node:stream');
const {once}=require('node:events');
const {setTimeout:delay}=require('node:timers/promises');
const SecretStream=require('@hyperswarm/secret-stream');
const {seed,publicCard,friend}=require('../src/direct/identity.cjs');
const {fingerprint}=require('../src/direct/identity-verification.cjs');
const {ContactLink}=require('../src/direct/links.cjs');
const {AssistanceContacts}=require('../src/assistance/contact.cjs');

async function until(check){
  const end=performance.now()+3000;
  while(!check()){assert.ok(performance.now()<end,'document delivery deadline');await delay(2);}
}

function participant(name,root=seed()){
  const profile={root,name,device:seed(),friends:[],dht:true,lan:'test'};
  const p={profile,me:publicCard(profile),links:new Set(),store:{},inbox:[],other:[],
    contact:id=>profile.friends.find(f=>f.id===id),blocked:()=>false,
    linksTo:id=>[...p.links].filter(l=>l.card.id===id&&!l.socket.destroyed)};
  p.adapter=new AssistanceContacts(p);
  return p;
}

// Real Noise IK or TLS and signed ContactLink handshakes over memory streams.
async function memoryStreams(t,a,b,route='dht'){
  const wire=[];
  let first,second;
  function pipe(other){
    return new Duplex({read(){},write(data,encoding,done){
      const bytes=Buffer.from(data);
      wire.push(Buffer.from(bytes));
      setImmediate(()=>{if(!other().destroyed)other().push(bytes);done();});
    }});
  }
  first=pipe(()=>second);second=pipe(()=>first);
  let x,y;
  if(route==='lan'){
    const tls=require('node:tls');
    const {createRoomCertificate,fingerprintOf}=require('../src/core/certificate.cjs');
    const {key,cert,fingerprint}=await createRoomCertificate();
    y=new tls.TLSSocket(second,{isServer:true,secureContext:tls.createSecureContext({key,cert,minVersion:'TLSv1.3'})});
    x=tls.connect({socket:first,minVersion:'TLSv1.3',ca:cert,
      checkServerIdentity:(_host,peer)=>fingerprintOf(peer.raw)===fingerprint?undefined:Error('unexpected certificate')});
  }else{
    const keys=p=>SecretStream.keyPair(Buffer.from(p.profile.device,'hex'));
    x=new SecretStream(true,first,{pattern:'IK',keyPair:keys(a),remotePublicKey:keys(b).publicKey});
    y=new SecretStream(false,second,{pattern:'IK',keyPair:keys(b)});
  }
  x.on('error',()=>{});y.on('error',()=>{});
  t.after(()=>{x.destroy();y.destroy();first.destroy();second.destroy();});
  await Promise.all([once(x,route==='lan'?'secureConnect':'open'),once(y,route==='lan'?'secure':'open')]);
  return {x,y,wire};
}
async function connect(t,a,b,route='dht'){
  const {x,y,wire}=await memoryStreams(t,a,b,route);
  t.after(()=>{a.adapter.clear();b.adapter.clear();});
  function attach(local,remote,socket){
    const {id,device}=remote.me,entry=local.contact(id);
    if(!entry)local.profile.friends.push(friend(remote.me,'friend'));
    else if(!entry.devices.includes(device))entry.devices.push(device);
    const binding=route==='lan'?socket.exportKeyingMaterial(32,'CRAFTCODE LINK LAN'):socket.handshakeHash;
    return new ContactLink(socket,route,binding.toString('hex'),local.profile,id,device,
      link=>{link.lastSeen=performance.now();link.contactStatus='online';local.links.add(link);},
      (link,m)=>{
        if(m.kind!=='assist-doc'){local.other.push(m);return;}
        local.inbox.push(m);
        local.adapter.receive(link,m);
      },link=>local.links.delete(link));
  }
  const left=attach(a,b,x),right=attach(b,a,y);
  await until(()=>a.links.has(left)&&b.links.has(right));
  return {left,right,wire};
}

function choose(local,remote,sessionId,role){
  const state={kind:'window',session:Symbol(),sharing:true,focused:true,peerFocused:true,sensitive:false,system:false};
  const hooks=new Set();
  const params={peer:remote.me.id,device:remote.me.device,sessionId,role,
    readLocal:selection=>({...state,...selection}),
    onInvalidate:fn=>{hooks.add(fn);return ()=>hooks.delete(fn);}};
  return {state,params,hooks,open:()=>local.adapter.open(params),cancel(){for(const fn of hooks)fn();}};
}
async function pair(a,b,id=randomUUID()){
  const owner=choose(a,b,id,'owner'),helper=choose(b,a,id,'helper');
  const x=owner.open(),y=helper.open();
  assert.ok(x&&y);
  await until(()=>x.ready()&&y.ready());
  return {x,y,owner,helper};
}
async function agree({x,y}){
  const id=x.requestLocal();assert.ok(id);
  await until(()=>y.invitation()===id);
  assert.ok(!y.editLocal(id,'line',1));
  assert.ok(y.replyLocal(id,true));
  await until(()=>x.state().phase==='awaiting-owner');
  assert.ok(!y.editLocal(id,'line',1));
  assert.ok(x.confirmLocal(id));
  await until(()=>y.state().phase==='agreed');
  assert.deepEqual(x.state(),{phase:'agreed',input:false});
  assert.ok(y.editLocal(id,'line',1));
  assert.ok(y.editLocal(id,'append','Training example'));
  await until(()=>x.viewLocal().lines[1]==='Training example');
  return id;
}
test('explicit selection on each side, agreement and local withdrawal leave the contact and its room intact',async t=>{
  const a=participant('A'),b=participant('B'),{left,right,wire}=await connect(t,a,b);
  const room=left.makeWire(),session=randomUUID();
  const owner=choose(a,b,session,'owner'),helper=choose(b,a,session,'helper');
  const x=owner.open();
  await until(()=>b.inbox.length===1);
  assert.equal(x.requestLocal(),null);assert.equal(x.receive,undefined);
  assert.equal(owner.open(),null);
  const y=helper.open();
  await until(()=>x.ready()&&y.ready());
  const grant=await agree({x,y});
  assert.ok(!Buffer.concat(wire).includes(Buffer.from('Training example')));
  for(const key of [session,a.me.id,b.me.device])assert.ok(!JSON.stringify(a.inbox).includes(key));
  assert.ok(y.stop());await until(()=>x.state().phase==='idle');
  assert.equal(x.viewLocal().lines[1],'');assert.ok(!y.editLocal(grant,'line',2));
  await agree({x,y});
  helper.cancel();
  assert.equal(y.state().phase,'closed');await until(()=>x.state().phase==='closed');
  assert.equal(x.viewLocal().lines[1],'');assert.equal(owner.hooks.size+helper.hooks.size,0);
  assert.equal(left.wire,room);assert.equal(room.destroyed,false);
  right.send({kind:'check'});await until(()=>a.other.length===1);
  assert.equal(a.other[0].kind,'check');room.destroy();
});
test('parallel sessions and another device of the same identity cannot substitute routes or replay old grants',async t=>{
  const a=participant('A'),b=participant('B'),b2=participant('B2',b.profile.root);
  const {left}=await connect(t,a,b),second=await connect(t,a,b2);
  const session=randomUUID(),one=await pair(a,b,session),two=await pair(a,b);
  await agree(one);
  const stale=a.inbox.at(-1);
  assert.ok(!a.adapter.receive(second.left,stale));
  assert.ok(!a.adapter.receive(left,{...stale,peer:b.me.id}));
  assert.equal(one.x.state().phase,'agreed');assert.equal(two.x.invitation(),null);
  await agree(two);
  one.owner.cancel();
  await until(()=>one.y.state().phase==='closed');
  assert.equal(two.x.viewLocal().lines[1],'Training example');
  const again=await pair(a,b,session);
  assert.ok(!a.adapter.receive(left,stale));
  assert.equal(again.x.viewLocal().lines[1],'');
  await agree(again);
  a.adapter.clear();
  assert.equal(two.x.state().phase,'closed');assert.equal(again.x.state().phase,'closed');
  await until(()=>two.y.state().phase==='closed'&&again.y.state().phase==='closed');
  assert.ok(!second.left.socket.destroyed);
});
test('loss of trust or deactivation closes only the bound document and never resumes it',async t=>{
  const a=participant('A'),b=participant('B'),{left}=await connect(t,a,b);
  const entry=a.contact(b.me.id);
  a.profile.contactChecks={[b.me.id]:{version:1,time:Date.now(),fingerprint:fingerprint(a.me.id,b.me.id),devices:[b.me.device]}};
  for(const [object,key,value] of [
    [a,'blocked',()=>true],[a,'paused',true],[a,'hidden',true],[a,'strict',true],[a.profile,'dht',false],
    [entry,'state','invited'],[entry,'devices',[seed()]],[entry,'devices',[...entry.devices,seed()]],
    [a,'me',{...a.me,device:seed()}],[a,'me',{...a.me,id:seed()}],
    [left,'binding',seed()],[left,'contactStatus','offline'],[left,'lastSeen',-60000]
  ]){
    const current=await pair(a,b);
    const old=object[key];object[key]=value;
    a.adapter.reconcile();
    assert.equal(current.x.state().phase,'closed',key);
    assert.equal(current.owner.open(),null,key);
    object[key]=old;assert.equal(current.x.requestLocal(),null);
    current.y.dispose();
  }
  const current=await pair(a,b);await agree(current);
  a.blocked=()=>true;
  assert.ok(!a.adapter.receive(left,a.inbox.at(-1)));
  assert.equal(current.x.viewLocal().lines[1],'');assert.equal(current.x.state().phase,'closed');
});
test('malformed data, backpressure, focus loss and closed sockets fail closed without stopping unrelated traffic',async t=>{
  const a=participant('A'),b=participant('B'),{left}=await connect(t,a,b);
  const bad=await pair(a,b);
  assert.ok(!a.adapter.receive(left,{...a.inbox.at(-1),frame:'x'.repeat(1025)}));
  assert.equal(bad.x.state().phase,'closed');await until(()=>bad.y.state().phase==='closed');
  const busy=await pair(a,b);
  left.writeBlocked=true;assert.equal(busy.x.requestLocal(),null);left.writeBlocked=false;
  assert.equal(busy.x.state().phase,'closed');assert.ok(!left.socket.destroyed);
  busy.y.dispose();
  const moved=await pair(a,b);
  moved.owner.state.focused=false;
  assert.equal(moved.x.requestLocal(),null);await until(()=>moved.y.state().phase==='closed');
  const lost=await pair(a,b);
  await agree(lost);left.socket.destroy();
  await until(()=>lost.owner.hooks.size===0);
  assert.equal(lost.x.state().phase,'closed');assert.equal(lost.x.viewLocal().lines[1],'');
});
for(const route of ['dht','lan'])test('DirectService via '+route+' revokes on brief offline, device replacement, block and shutdown',async t=>{
  const {DirectService}=require('../src/direct/service.cjs');
  const owner=participant('A'),helper=participant('B');
  function isolated(local,remote){
    let profile={...local.profile,friends:[friend(remote.me,'friend')]};
    const service=new DirectService({store:{read:()=>profile,write:next=>{profile=next;}},
      nics:()=>[],dhtFactory:()=>assert.fail('no discovery in this test')});
    // Do not start discovery. Only the two attached memory streams are used.
    service.me=publicCard(service.profile);
    service.adapter=service.assistance;
    return service;
  }
  const a=isolated(owner,helper),b=isolated(helper,owner);
  const {x,y}=await memoryStreams(t,a,b,route);
  t.after(()=>Promise.all([a.stop(),b.stop()]));
  for(const [local,remote,socket] of [[a,b,x],[b,a,y]]){
    const binding=route==='lan'?socket.exportKeyingMaterial(32,'CRAFTCODE LINK LAN'):socket.handshakeHash;
    local.attach(socket,route,binding.toString('hex'),remote.me.id,remote.me.device);
  }
  await until(()=>[a,b].every(s=>[...s.links].some(l=>l.contactStatus==='online')));
  const left=[...a.links][0],right=[...b.links][0],count=x.listenerCount('close');
  const one=await pair(a,b);await agree(one);
  for(const availability of ['offline','online'])right.send({kind:'room-state',door:'',count:0,availability});
  await until(()=>one.owner.hooks.size===0&&left.contactStatus==='online');
  assert.equal(one.x.state().phase,'closed');assert.equal(one.x.viewLocal().lines[1],'');
  assert.equal(x.listenerCount('close'),count);
  one.y.dispose();
  const two=await pair(a,b),device=a.profile.device;
  a.save({...a.profile,device:seed()});
  assert.equal(two.x.state().phase,'closed');assert.equal(two.owner.open(),null);
  a.save({...a.profile,device});two.y.dispose();
  const three=await pair(a,b);
  a.setFriend({...a.contact(b.me.id),devices:[b.me.device,seed()]});
  assert.equal(three.x.state().phase,'closed');
  three.y.dispose();
  const four=await pair(a,b);
  a.forget(b.me.id,true);
  assert.ok(a.blocked(b.me.id));assert.equal(four.x.state().phase,'closed');
  await b.stop();
  assert.equal(four.y.state().phase,'closed');
  assert.equal(four.owner.hooks.size+four.helper.hooks.size,0);
});
test('a live contact cannot keep the grant alive after a lost close notice',async t=>{
  const a=participant('A'),b=participant('B'),{left,right}=await connect(t,a,b);
  const current=await pair(a,b);await agree(current);
  const real=performance.now.bind(performance);
  let offset=0;
  t.mock.method(performance,'now',()=>real()+offset);
  for(let i=0;i<5;i++){
    const before=a.inbox.length;
    offset+=5100;
    a.adapter.reconcile();b.adapter.reconcile();
    await until(()=>a.inbox.length>before);
    assert.equal(a.inbox.at(-1).frame,0);assert.equal(current.x.state().phase,'agreed');
  }
  const send=right.send.bind(right);
  right.send=m=>m.kind==='assist-doc'&&m.frame===null?false:send(m);
  current.helper.cancel();
  offset+=21000;
  left.lastSeen=performance.now();
  a.adapter.reconcile();
  assert.equal(current.x.state().phase,'closed');assert.equal(current.x.viewLocal().lines[1],'');
  assert.ok(!left.socket.destroyed);
  const waiting=choose(a,b,randomUUID(),'owner').open();
  assert.ok(waiting&&!waiting.ready());
  offset+=21000;
  left.lastSeen=performance.now();a.adapter.reconcile();
  assert.equal(waiting.state().phase,'closed');
});
test('a fresh TLS LAN route needs its own agreement and cannot inherit an active Noise document',async t=>{
  const a=participant('A'),b=participant('B');
  await connect(t,a,b);
  const session=randomUUID(),old=await pair(a,b,session);
  await agree(old);
  const stale=a.inbox.at(-1),{left,wire}=await connect(t,a,b,'lan');
  assert.equal(old.owner.open(),null);
  assert.ok(!a.adapter.receive(left,stale));
  assert.equal(old.x.state().phase,'agreed');
  old.owner.cancel();await until(()=>old.y.state().phase==='closed');
  const current=await pair(a,b,session);
  assert.equal(current.x.viewLocal().lines[1],'');
  await agree(current);
  assert.ok(!Buffer.concat(wire).includes(Buffer.from('Training example')));
  left.socket.destroy();
  await until(()=>current.owner.hooks.size===0);
  assert.equal(current.x.state().phase,'closed');
});
