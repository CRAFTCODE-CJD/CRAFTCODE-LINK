'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const http=require('node:http'),https=require('node:https'),fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {once}=require('node:events'),{randomBytes,createHash}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {DirectService}=require('../src/direct/service.cjs');
const {ProfileStore,seed,publicCard,friend}=require('../src/direct/identity.cjs');
const {chatCommand}=require('../src/direct/personal-chats.cjs');
const {RelayClient,endpoints}=require('../src/direct/relay-client.cjs');
const {createRelay}=require('../src/relay/server.cjs');
async function wait(read,label='condition',timeout=10000){
  const until=performance.now()+timeout;
  while(!read()){if(performance.now()>until)throw Error('Timed out: '+label);await delay(15);}
}
async function fixture(t,{tls=false}={}){
  let ca,server;
  if(tls){
    const pems=await new Promise((resolve,reject)=>require('selfsigned').generate([{name:'commonName',value:'localhost'}],{
      keySize:2048,days:1,algorithm:'sha256',extensions:[{name:'basicConstraints',cA:true},
        {name:'subjectAltName',altNames:[{type:7,ip:'127.0.0.1'}]}]
    },(e,p)=>e?reject(e):resolve(p)));
    ca=pems.cert;server=https.createServer({key:pems.private,cert:ca});
  }else server=http.createServer();
  server.listen(0,'127.0.0.1');await once(server,'listening');
  const url=`${tls?'wss':'ws'}://127.0.0.1:${server.address().port}/v1/control`;
  const turnUrls=['turns:turn.example.org:443?transport=tcp'],turnSecret=randomBytes(32).toString('hex');
  const relay=createRelay({server,audience:url,allowInsecureLoopback:!tls,turn:{secret:turnSecret,urls:turnUrls,ttlSeconds:600}});
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'link-relay-test-')),services=[],raw=[];
  let captured=0;
  if(!tls)server.on('connection',socket=>socket.on('data',bytes=>{if(captured<2*1024**2){raw.push(Buffer.from(bytes));captured+=bytes.length;}}));
  const encryption={isEncryptionAvailable:()=>true,encryptString:s=>Buffer.from(s),decryptString:b=>b.toString()};
  const options={relays:[{url,turnUrls}],allowLoopback:!tls,webSocketOptions:ca?{ca}:undefined};
  function make(name,extra={}){
    const store=new ProfileStore(path.join(root,String(services.length)),encryption);
    store.write({name,root:seed(),device:seed(),friends:[],lan:'',dht:true,...extra.profile});
    const s=new DirectService({store,nics:()=>[],...extra,relayOptions:options});
    // Model an unavailable UDP transport without changing OS routes/firewall.
    s.network.startDht=()=>{s.network.discovery='retry';};services.push(s);s.start();return s;
  }
  t.after(async()=>{
    await Promise.all(services.map(s=>s.stop()));await relay.close();
    await new Promise(resolve=>server.close(resolve));
    const resolved=path.resolve(root);assert(resolved.startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(resolved).startsWith('link-relay-test-'));
    fs.rmSync(resolved,{recursive:true,force:true,maxRetries:5,retryDelay:50});
  });
  return {make,relay,server,root,raw,options,services};
}
async function befriend(a,b){
  await wait(()=>a.relay.state==='ready'&&b.relay.state==='ready','relay registration');
  a.add(b.card());a.relayWait.set(b.me.id,performance.now()-9000);a.tick();
  await wait(()=>b.requests.has(a.me.id),'encrypted friend request');b.answer(a.me.id,true);
  await wait(()=>a.snapshot().friends[0]?.chat.supported&&b.snapshot().friends[0]?.chat.supported,'confirmed presence and chat');
}
test('UDP-unavailable clients exchange confirmed messages, exact files and authorized room traffic over Noise relay',{timeout:40000},async t=>{
  const f=await fixture(t),source=path.join(f.root,'sample.bin'),downloads=path.join(f.root,'downloads');fs.mkdirSync(downloads);
  // Exceed the server's 4 MiB burst: a valid file must be paced, not disconnected.
  const bytes=randomBytes(8*1024*1024+37);fs.writeFileSync(source,bytes);
  const io={downloads:()=>downloads,choose:async()=>source,reveal:p=>p};
  let room,guest;
  const {startHost,joinHost}=require('../src/core/session.cjs');
  const a=f.make('Anna',{attachmentIO:io,roomInfo:()=>room?.getInfo(),hostRoom:async()=>{
    room=await startHost({name:'Anna',address:'127.0.0.1',bindAddress:'127.0.0.1',port:0,onGuestJoined:(...args)=>a.joinedPeer(...args)});return room.getInfo();
  }}),b=f.make('Boris',{attachmentIO:io});
  t.after(async()=>{await guest?.close();await room?.close();});
  await befriend(a,b);
  assert(a.snapshot().friends[0].routes.includes('relay'));assert(!a.network.dht&&!b.network.dht);
  const marker='Private fixture payload '+randomBytes(16).toString('hex');
  a.chats.send(b.me.id,marker);
  await wait(()=>b.chats.history(a.me.id).messages.some(m=>m.text===marker),'private message bytes');
  const security=chatCommand(a,{op:'chat-security',profileId:a.me.id,id:b.me.id});
  assert.equal(security.connection,'encrypted');assert.deepEqual(security.transports,['Noise']);
  const action=(s,p,action,more={})=>chatCommand(s,{op:'chat-attachment',profileId:s.me.id,id:p.me.id,action,...more});
  await action(a,b,'offer');await wait(()=>b.chats.history(a.me.id).messages.some(m=>m.attachment),'file offer');
  assert.deepEqual(fs.readdirSync(downloads),[],'receiving an offer must never save without consent');
  const messageId=b.chats.history(a.me.id).messages.find(m=>m.attachment).id;
  await action(b,a,'download',{messageId});
  await wait(()=>b.chats.history(a.me.id).messages.find(m=>m.id===messageId).attachment.state==='saved','explicit file download',20000);
  const saved=await action(b,a,'reveal',{messageId});
  assert.equal(createHash('sha256').update(fs.readFileSync(saved)).digest('hex'),createHash('sha256').update(bytes).digest('hex'));
  assert(!Buffer.concat(f.raw).includes(Buffer.from(marker)),'relay wire must not expose chat plaintext');
  const ice=await a.relay.iceServers();assert.equal(ice.length,1);assert.match(ice[0].urls,/^turns:/);assert(ice[0].credential);
  assert(!JSON.stringify(a.snapshot()).includes(ice[0].credential),'TURN credentials must not enter diagnostic state');
  a.call(b.me.id);await wait(()=>b.pending,'call invitation');const ticket=b.pending.id;b.take(ticket);
  await wait(()=>b.pending?.joining,'consented call');
  const events=[];guest=await joinHost({...b.joinOptions(ticket),onEvent:e=>events.push(e)});
  assert.equal(guest.getInfo().usePeerIce,true);assert.equal(room.getInfo().peers.length,2);
  room.sendChat(marker+' room');await wait(()=>events.some(e=>e.text===marker+' room'),'TLS room message over relayed Noise');
  const channel=[...a.relay.channels.values()].find(c=>c.noise&&[...a.links].some(l=>l.socket===c.noise&&l.wire));
  assert(channel);a.setPrivacy(a.me.id,{status:'invisible',friendRequests:true,calls:true,invites:true});
  assert.equal(a.relay.state,'hidden');assert(a.relay.channels.has(channel.id),'ongoing consented room survives invisible status');
  assert.equal((await a.relay.iceServers()).length,1,'an ongoing hidden call can refresh temporary TURN access');
  room.sendChat('Hidden caller still here');await wait(()=>events.some(e=>e.text==='Hidden caller still here'),'active hidden room');
  a.forget(b.me.id,true);await wait(()=>!a.linksTo(b.me.id).length&&!a.relay.channels.size,'block revokes relay data');
  await assert.rejects(action(b,a,'download',{messageId:'invalid'}));
});
test('trusted WSS relay authenticates certificates; disconnect reconnects without a new friend card',{timeout:25000},async t=>{
  const f=await fixture(t,{tls:true}),a=f.make('Anna'),b=f.make('Boris');await befriend(a,b);
  const old=a.relay.ws;a.relay.ws.terminate();await wait(()=>!a.relay.ws,'closed control');
  a.relay.refresh();b.relay.refresh();await wait(()=>a.relay.state==='ready'&&b.relay.state==='ready','re-registration');
  await wait(()=>!a.linksTo(b.me.id).length&&!b.linksTo(a.me.id).length,'old channels removed');
  a.relayWait.set(b.me.id,performance.now()-9000);a.tick();
  await wait(()=>a.snapshot().friends[0].online&&b.snapshot().friends[0].online,'same identities after reconnect');assert.notEqual(a.relay.ws,old);
  a.chats.send(b.me.id,'After relay reconnect');await wait(()=>b.chats.history(a.me.id).messages.some(m=>m.text==='After relay reconnect'),'message after reconnect');
  await a.settings({dht:false});assert.equal(a.relay.ws,null);assert.equal(a.relay.channels.size,0);
});
test('endpoints reject plain public WS and credential-bearing URLs; cancelled lookup cannot initiate later',async()=>{
  assert.deepEqual(endpoints([{url:'ws://relay.example.org/v1/control'}]),[]);
  assert.deepEqual(endpoints([{url:'wss://user:secret@relay.example.org/v1/control'}]),[]);
  assert.deepEqual(endpoints([{url:'wss://relay.example.org/v1/control?token=bad'}]),[]);
  const profile={name:'Local',root:seed(),device:seed()},peer=publicCard({name:'Peer',root:seed(),device:seed()});
  const relay=new RelayClient({profile:()=>profile,enabled:()=>true,allowed:()=>true,attach:()=>assert.fail('Unexpected attach'),relays:[]});
  relay.state='ready';relay.card=publicCard(profile);let release;
  relay.request=()=>new Promise(resolve=>{release=resolve;});let sends=0;relay.send=()=>{sends++;return true;};
  const pending=relay.reach(peer.id);relay.cancelLookup(peer.id);release({devices:[peer]});await pending;
  assert.equal(sends,0);assert.equal(relay.dials.size,0);relay.stop();
});
test('fallback follows privacy, multiple certified devices, removal and internet consent',{timeout:20000},async t=>{
  const f=await fixture(t),a=f.make('Anna'),b=f.make('Boris');await befriend(a,b);
  const other=f.make('Boris laptop',{profile:{...b.profile,device:seed()}});
  await wait(()=>other.relay.state==='ready','second device');
  other.relayWait.set(a.me.id,performance.now()-9000);other.tick();
  await wait(()=>a.snapshot().friends[0].onlineDevices===2,'two certified devices of one friend');
  assert.equal(a.snapshot().friends.length,1);
  a.call(b.me.id);await wait(()=>b.pending&&other.pending,'same invitation on both devices');a.cancel();
  await wait(()=>!b.pending&&!other.pending,'cancel on both devices');
  other.setPrivacy(other.me.id,{status:'invisible',friendRequests:true,calls:true,invites:true});
  await wait(()=>a.snapshot().friends[0].onlineDevices===1,'invisible device removed from discovery');
  assert.equal(other.relay.ws,null);
  a.forget(b.me.id,true);await wait(()=>!a.links.size&&!a.relay.channels.size,'all blocked devices disconnected');
  b.relay.refresh();await b.relay.reach(a.me.id);await delay(150);
  assert.equal(a.requests.size,0);assert.equal(a.links.size,0);
  await b.settings({dht:false});assert.equal(b.relay.ws,null);assert.equal(b.relay.pending.size,0);
  a.strict=true;await a.settings({dht:false});a.relay.start();assert.equal(a.relay.ws,null);
});
test('an untrusted WSS certificate cannot supply presence or TURN credentials',{timeout:10000},async t=>{
  const f=await fixture(t,{tls:true}),p={name:'Local',root:seed(),device:seed()},relay=new RelayClient({
    relays:f.options.relays,profile:()=>p,enabled:()=>true,allowed:()=>true,attach:()=>assert.fail('Untrusted TLS accepted')
  });
  t.after(()=>relay.stop());relay.start();await wait(()=>relay.state==='retry','untrusted certificate rejection');
  assert.deepEqual(await relay.iceServers(),[]);assert.equal(relay.channels.size,0);
});
