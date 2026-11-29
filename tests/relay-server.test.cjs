'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),http=require('node:http');
const {once}=require('node:events'),{randomBytes,randomUUID,createHmac}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const WebSocket=require('ws');
const {seed,publicCard,sign}=require('../src/direct/identity.cjs');
const {createRelay}=require('../src/relay/server.cjs');
const protocol=require('../src/relay/protocol.cjs');
async function wait(read,label,timeout=2500){
  const until=performance.now()+timeout;
  while(!read()){if(performance.now()>until)throw Error('Timed out: '+label);await delay(5);}
}
function profile(){return {root:seed(),device:seed(),name:'Demo'};}
async function fixture(t,{limits={},turn={}}={}){
  const server=http.createServer();server.listen(0,'127.0.0.1');await once(server,'listening');
  const url=`ws://127.0.0.1:${server.address().port}/v1/control`,sockets=[];
  const relay=createRelay({server,audience:url,allowInsecureLoopback:true,limits,turn});
  function connect(data=false,options={}){
    const ws=new WebSocket(data?url.replace('/control','/data'):url,options),inbox=[];
    const peer={ws,inbox,send:message=>ws.send(JSON.stringify(message)),async next(op){
      await wait(()=>inbox.some(m=>op==='binary'?Buffer.isBuffer(m):m.op===op),'message '+op);
      const index=inbox.findIndex(m=>op==='binary'?Buffer.isBuffer(m):m.op===op);return inbox.splice(index,1)[0];
    },async closed(){await wait(()=>ws.readyState===WebSocket.CLOSED,'socket closed');}};
    ws.on('message',(raw,binary)=>inbox.push(binary?Buffer.from(raw):JSON.parse(raw)));
    ws.on('error',()=>{});sockets.push(ws);return peer;
  }
  async function register(p=profile()){
    const peer=connect(),challenge=await peer.next('challenge'),identity=protocol.publicIdentity(publicCard(p));
    peer.send({op:'register',identity,proof:sign(p.device,protocol.registrationFields(challenge.audience,challenge.nonce,identity))});
    await peer.next('registered');return Object.assign(peer,{profile:p,identity});
  }
  async function pair(a,b){
    a.send({op:'dial',request:randomUUID(),device:b.identity.device});
    const pending=await a.next('pending'),offer=await b.next('offer');assert.equal(offer.channel,pending.channel);
    b.send({op:'accept',channel:offer.channel});const [ar,br]=await Promise.all([a.next('ready'),b.next('ready')]);
    const ad=connect(true),bd=connect(true);await Promise.all([once(ad.ws,'open'),once(bd.ws,'open')]);
    ad.send({op:'attach',ticket:ar.ticket});bd.send({op:'attach',ticket:br.ticket});
    await Promise.all([ad.next('paired'),bd.next('paired')]);return {ad,bd,ar,br,channel:pending.channel};
  }
  t.after(async()=>{for(const socket of sockets)socket.terminate();await relay.close();await new Promise(resolve=>server.close(resolve));});
  return {relay,url,connect,register,pair};
}
test('registration rejects invalid certificate, wrong audience and replayed challenge proof',{timeout:10000},async t=>{
  const f=await fixture(t),p=profile(),identity=protocol.publicIdentity(publicCard(p)),first=f.connect();
  const challenge=await first.next('challenge');
  const proof=sign(p.device,protocol.registrationFields(challenge.audience,challenge.nonce,identity));
  first.send({op:'register',identity,proof});await first.next('registered');
  const replay=f.connect();const fresh=await replay.next('challenge');assert.notEqual(challenge.nonce,fresh.nonce);
  replay.send({op:'register',identity,proof});await replay.closed();
  const wrongAudience=f.connect(),wrongChallenge=await wrongAudience.next('challenge');
  wrongAudience.send({op:'register',identity,proof:sign(p.device,protocol.registrationFields('wss://other.example/v1/control',wrongChallenge.nonce,identity))});
  await wrongAudience.closed();
  const badCert=f.connect();await badCert.next('challenge');badCert.send({op:'register',identity:{...identity,cert:'0'.repeat(128)},proof});await badCert.closed();
  const tooMuch=f.connect();await tooMuch.next('challenge');tooMuch.send({op:'register',identity:{...identity,name:'Private name'},proof});await tooMuch.closed();
  assert.equal(f.relay.stats().visible,1);assert.deepEqual(Object.keys(f.relay.stats()).sort(),['channels','clients','connections','forwardedBytes','visible']);
});
test('hidden sessions disappear from discovery, keep paired channels, and lose resources when replaced',{timeout:10000},async t=>{
  const f=await fixture(t),a=await f.register(),b=await f.register(),pair=await f.pair(a,b);
  b.send({op:'lookup',request:randomUUID(),id:a.identity.id});const found=await b.next('lookup');
  assert.deepEqual(found.devices,[a.identity]);assert.deepEqual(Object.keys(found.devices[0]).sort(),['cert','device','id']);
  a.send({op:'unregister'});await wait(()=>f.relay.stats().visible===1,'unannounced');
  b.send({op:'lookup',request:randomUUID(),id:a.identity.id});assert.deepEqual((await b.next('lookup')).devices,[]);
  a.send({op:'lookup',request:randomUUID(),id:b.identity.id});assert.equal((await a.next('error')).code,'HIDDEN');
  const bytes=randomBytes(1024);pair.ad.ws.send(bytes);assert.deepEqual(await pair.bd.next('binary'),bytes);
  const replacement=await f.register(a.profile);await a.closed();await pair.ad.closed();await pair.bd.closed();
  assert.equal(f.relay.stats().channels,0);assert.equal(replacement.identity.device,a.identity.device);
});
test('channel ownership, single-use tickets and control close prevent unauthorized routing',{timeout:10000},async t=>{
  const f=await fixture(t),a=await f.register(),b=await f.register(),outsider=await f.register();
  a.send({op:'dial',request:randomUUID(),device:b.identity.device});const pending=await a.next('pending');await b.next('offer');
  outsider.send({op:'accept',channel:pending.channel});outsider.send({op:'cancel',channel:pending.channel});
  outsider.send({op:'lookup',request:randomUUID(),id:a.identity.id});await outsider.next('lookup');
  assert.equal(f.relay.stats().channels,1);assert(!a.inbox.some(m=>m.op==='ready'));
  b.send({op:'accept',channel:pending.channel});const ar=await a.next('ready'),br=await b.next('ready');
  const ad=f.connect(true),bd=f.connect(true);await Promise.all([once(ad.ws,'open'),once(bd.ws,'open')]);
  ad.send({op:'attach',ticket:ar.ticket});bd.send({op:'attach',ticket:br.ticket});await Promise.all([ad.next('paired'),bd.next('paired')]);
  const replay=f.connect(true);await once(replay.ws,'open');replay.send({op:'attach',ticket:ar.ticket});await replay.closed();
  const bytes=randomBytes(65536);ad.ws.send(bytes);assert.deepEqual(await bd.next('binary'),bytes);
  a.ws.terminate();await Promise.all([ad.closed(),bd.closed()]);await wait(()=>!f.relay.stats().channels,'channel removed');
});
test('TURN credentials are authenticated, short-lived, cached and permitted only for active hidden sessions',{timeout:10000},async t=>{
  const secret=randomBytes(32).toString('hex'),urls=['turns:turn.example.org:443?transport=tcp'];
  const f=await fixture(t,{turn:{secret,urls,ttlSeconds:600}}),unauth=f.connect();await unauth.next('challenge');
  unauth.send({op:'turn',request:randomUUID()});await unauth.closed();
  const a=await f.register(),b=await f.register();a.send({op:'turn',request:randomUUID()});const reply=await a.next('turn');
  assert(reply.expiresAt>Date.now()+590000&&reply.expiresAt<Date.now()+601000);
  assert.equal(reply.iceServers[0].urls,urls[0]);const {username,credential}=reply.iceServers[0];
  assert.equal(credential,createHmac('sha1',secret).update(username).digest('base64'));
  assert(!username.includes(a.identity.id)&&!username.includes(a.identity.device));
  a.send({op:'turn',request:randomUUID()});assert.deepEqual((await a.next('turn')).iceServers,reply.iceServers);
  await f.pair(a,b);a.send({op:'unregister'});a.send({op:'turn',request:randomUUID()});assert.equal((await a.next('turn')).iceServers[0].credential,credential);
  b.ws.terminate();await wait(()=>!f.relay.stats().channels,'hidden channel ended');
  a.send({op:'turn',request:randomUUID()});assert.equal((await a.next('error')).code,'HIDDEN');
});
test('pending-channel, identity-device, unauthenticated-client and per-IP quotas are bounded',{timeout:10000},async t=>{
  const f=await fixture(t,{limits:{maxPendingPerDevice:1,maxDevicesPerIdentity:1,maxClients:4,maxConnectionsPerIp:4}});
  const a=await f.register(),b=await f.register(),c=await f.register();
  a.send({op:'dial',request:randomUUID(),device:b.identity.device});await a.next('pending');await b.next('offer');
  c.send({op:'dial',request:randomUUID(),device:b.identity.device});assert.equal((await c.next('error')).code,'BUSY');
  const sameRoot=f.connect(),challenge=await sameRoot.next('challenge'),p={...a.profile,device:seed()},identity=protocol.publicIdentity(publicCard(p));
  sameRoot.send({op:'register',identity,proof:sign(p.device,protocol.registrationFields(challenge.audience,challenge.nonce,identity))});await sameRoot.closed();
  const held=f.connect();await held.next('challenge');const rejected=f.connect();await rejected.closed();
  assert.equal(f.relay.stats().clients,4);assert.equal(f.relay.stats().channels,1);
});
test('malformed control, browser origins, premature data and oversized frames fail closed',{timeout:10000},async t=>{
  const f=await fixture(t),browser=f.connect(false,{origin:'https://untrusted.example'});await browser.closed();
  const binary=f.connect();await binary.next('challenge');binary.ws.send(Buffer.from('{}'));await binary.closed();
  const huge=f.connect();await huge.next('challenge');huge.ws.send(' '.repeat(4097));await huge.closed();
  const premature=f.connect(true);await once(premature.ws,'open');premature.ws.send(randomBytes(32));await premature.closed();
  const a=await f.register(),b=await f.register(),pair=await f.pair(a,b);
  pair.ad.ws.send(randomBytes(65537));await Promise.all([pair.ad.closed(),pair.bd.closed()]);
  assert.equal(f.relay.stats().channels,0);
  const second=await f.pair(a,b);second.ad.send({unexpected:'plaintext'});await Promise.all([second.ad.closed(),second.bd.closed()]);
});
test('global relay byte budget bounds aggregate data rather than trusting each client quota',{timeout:10000},async t=>{
  const f=await fixture(t,{limits:{globalByteBurst:1024,globalByteRate:1}}),a=await f.register(),b=await f.register(),pair=await f.pair(a,b);
  pair.ad.ws.send(Buffer.alloc(900,1));assert.equal((await pair.bd.next('binary')).length,900);
  pair.bd.ws.send(Buffer.alloc(900,2));await Promise.all([pair.ad.closed(),pair.bd.closed()]);
  assert.equal(f.relay.stats().forwardedBytes,900);assert.equal(f.relay.stats().channels,0);
});
test('queue budget and upgrade rate refuse excess work without dropping bytes inside an open channel',{timeout:10000},async t=>{
  const f=await fixture(t,{limits:{queuedBytes:64}}),a=await f.register(),b=await f.register(),pair=await f.pair(a,b);
  pair.ad.ws.send(randomBytes(65));await Promise.all([pair.ad.closed(),pair.bd.closed()]);
  assert.equal(f.relay.stats().forwardedBytes,0);assert.equal((await a.next('closed')).code,'BACKPRESSURE');
  const limited=await fixture(t,{limits:{ipUpgradeBurst:1,ipUpgradeRate:1}});
  const first=limited.connect();await first.next('challenge');const second=limited.connect();await second.closed();
  assert.equal(limited.relay.stats().clients,1);
});
test('production relay rejects cleartext and unsupported or excessive configuration',()=>{
  assert.throws(()=>createRelay({server:http.createServer(),audience:'ws://public.example/v1/control'}),/audience/);
  assert.throws(()=>protocol.limits({frameBytes:65537}),/Unsupported/);
  assert.throws(()=>protocol.limits({unknown:3}),/Invalid/);
  assert.throws(()=>protocol.limits({maxClients:Infinity}),/Invalid/);
  assert.throws(()=>createRelay({server:http.createServer(),audience:'wss://relay.example/v1/control',turn:{urls:['turns:turn.example:443'],secret:'short'}}),/secret/);
});
