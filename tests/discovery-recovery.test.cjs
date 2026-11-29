'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {DirectService}=require('../src/direct/service.cjs');
const {seed}=require('../src/direct/identity.cjs');
function fixture(make) {
  let profile={root:seed(),device:seed(),name:'Test',friends:[],lan:'',dht:true};
  return new DirectService({store:{read:()=>profile,write:p=>{profile=p;}},nics:()=>[],dhtFactory:make});
}
function dht(listen,announce) {
  const server={listening:true,relayAddresses:[],listen};
  return {createServer:()=>server, announce, destroy:async()=>{}, connect(){throw Error('no expected calls');}};
}
const replies=()=>({finished:async()=>{},closestNodes:[{}],destroy(){}});
const turn=()=>new Promise(resolve=>setImmediate(resolve));
test('failed internet listener is retired; a service tick retries the saved route after backoff',async t=>{
  let count=0;
  const s=fixture(()=>dht(async()=>{if(++count===1)throw Error('unavailable');},replies));
  t.after(()=>s.stop());
  s.start();await s.network.dhtAttempt;
  assert.equal(s.network.discovery,'retry');assert.equal(s.network.dht,null);
  s.tick();assert.equal(count,1);
  s.network.dhtDue=Date.now()-1;s.tick();await s.network.dhtAttempt;
  assert.equal(s.network.discovery,'ready');assert.equal(count,2);
});
test('empty discovery replies show a retry and preserve the listening endpoint on manual refresh',async t=>{
  let publications=0,nodes=0;
  const s=fixture(()=>{nodes++;return dht(async()=>{},()=>({...replies(),closestNodes:++publications===1?[]:[{}]}));});
  t.after(()=>s.stop());
  s.start();await s.network.dhtAttempt;
  assert.equal(s.network.discovery,'retry');
  s.refreshContacts();s.refreshContacts();await s.network.dhtAttempt;
  assert.equal(s.network.discovery,'ready');assert.equal(nodes,1);assert.equal(publications,2);
});
test('late DHT completion cannot make disabled discovery online or restart a signed-out profile',async t=>{
  let allow,count=0;
  const s=fixture(()=>{count++;return dht(()=>new Promise(r=>{allow=r;}),replies);});
  t.after(()=>s.stop());s.start();const old=s.network.dhtAttempt;
  await s.settings({dht:false});allow();await old;s.refreshContacts();
  assert.equal(s.network.discovery,'off');assert.equal(s.network.dht,null);assert.equal(count,1);
  s.paused=true;s.tick();assert.equal(count,1);
});
test('manual refresh replaces stuck peer queries and ignores their late results',async t=>{
  const queries=[],dialed=[];
  const s=fixture(()=>({...dht(async()=>{},replies),lookup(){
    let release;
    const waiting=new Promise(resolve=>{release=resolve;});
    const query={destroyed:false,release,destroy(){this.destroyed=true;},
      async *[Symbol.asyncIterator](){yield await waiting;}};
    queries.push(query);return query;
  }}));
  t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  s.network.dialDht=device=>dialed.push(device);
  for(let i=0;i<4;i++)s.setFriend({id:String(i+1).repeat(64),name:'Friend '+i,state:'friend',devices:[]});
  s.tick();assert.equal(queries.length,4);
  assert.equal(s.snapshot().lastContactRefresh,0);
  s.refreshContacts();const accepted=s.snapshot().lastContactRefresh;
  assert(accepted>0);s.refreshContacts();assert.equal(s.snapshot().lastContactRefresh,accepted);
  assert.equal(queries.length,8);assert(queries.slice(0,4).every(q=>q.destroyed));
  const result={peers:[{publicKey:Buffer.alloc(32,9)}]};
  for(const query of queries.slice(0,4))query.release(result);
  await turn();assert.deepEqual(dialed,[]);
  queries[4].release(result);await turn();assert.deepEqual(dialed,[Buffer.alloc(32,9).toString('hex')]);
  await s.settings({dht:false});assert(queries.slice(5).every(q=>q.destroyed));
  for(const query of queries.slice(5))query.release(result);
  await turn();assert.equal(dialed.length,1);
});
test('repeated empty publications replace an idle broken node but preserve a live Noise connection',async t=>{
  let nodes=0,destroyed=0;
  const s=fixture(()=>{
    const healthy=++nodes>1;
    return {...dht(async()=>{},()=>({...replies(),closestNodes:healthy?[{}]:[]})),destroy:async()=>{destroyed++;}};
  });
  t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const live={contactRoute:'dht',destroyed:false};s.allSockets.add(live);
  try{
    await s.network.startDht(true);assert.equal(s.network.discovery,'retry');
    assert.equal(destroyed,0,'an authenticated stream must survive publication retries');
  }finally{s.allSockets.delete(live);}
  await s.network.startDht(true);assert.equal(destroyed,1);assert(!s.network.dht);
  s.refreshContacts();await s.network.dhtAttempt;assert.equal(nodes,2);assert.equal(s.network.discovery,'ready');
});
test('a peer lookup that never yields releases its slot after its deadline',async t=>{
  const {PassThrough}=require('node:stream');
  t.mock.timers.enable({apis:['setTimeout']});
  const network=fixture(()=>{}).network;
  const query=new PassThrough({objectMode:true});
  network.dht={lookup:()=>query};
  const read=network.lookup('pending',()=>assert.fail('empty query must not dial'));
  assert.equal(network.lookups.size,1);
  t.mock.timers.tick(35000);await read.catch(()=>{});
  assert(query.destroyed);assert.equal(network.lookups.size,0);
});
test('slow DHT dials keep their slot until open or timeout; closing a previous connection cannot free a newer dial',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const network=fixture(()=>{}).network;
  const key=seed(),sockets=[],accepted=[];
  network.dht={
    connect(){
      const socket=new EventEmitter();
      socket.destroy=()=>{socket.destroyed=true;socket.emit('close');};
      sockets.push(socket);return socket;
    },
    destroy:async()=>{}
  };
  network.attach=socket=>accepted.push(socket);
  network.dialDht(key,'friend');
  t.mock.timers.tick(12000);
  network.dialDht(key,'friend');
  assert.equal(sockets.length,1);assert(!sockets[0].destroyed);
  sockets[0].handshakeHash=Buffer.alloc(32);sockets[0].remotePublicKey=Buffer.from(key,'hex');sockets[0].emit('open');
  assert.deepEqual(accepted,[sockets[0]]);
  network.dialDht(key,'friend');
  sockets[0].emit('close');
  network.dialDht(key,'friend');assert.equal(sockets.length,2);
  t.mock.timers.tick(60000);
  assert(sockets[1].destroyed);assert.equal(network.dialing.size,0);
  network.dialDht(key,'friend');
  assert.equal(sockets.length,3);
  await network.stopDht();assert(sockets[2].destroyed);assert.equal(network.dialing.size,0);
});
test('manual refresh after a route change retries pending dials and preserves an established stream',async t=>{
  const sockets=[];
  const service=fixture(()=>({
    ...dht(async()=>{},replies),
    lookup:()=>({async *[Symbol.asyncIterator](){},destroy(){}}),
    connect(){
      const socket=new EventEmitter();
      socket.destroy=()=>{socket.destroyed=true;socket.emit('close');};
      sockets.push(socket);return socket;
    }
  }));
  t.after(()=>service.stop());service.start();await service.network.dhtAttempt;
  const key=seed(),id=seed();
  service.setFriend({id,name:'Peer',state:'friend',devices:[key]});
  service.tick();assert.equal(sockets.length,1);
  const established=new EventEmitter();
  established.contactRoute='dht';established.destroy=()=>{established.destroyed=true;};
  service.allSockets.add(established);
  service.refreshContacts();await service.network.dhtAttempt;
  assert.equal(sockets.length,2);assert(sockets[0].destroyed);assert(!sockets[1].destroyed);
  assert(!established.destroyed);
});
test('network changes automatically refresh pending contacts even outside a call, without touching connected friends',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const nodes=[];
  let published=0;
  const service=fixture(()=>{
    const node=Object.assign(new EventEmitter(),dht(async()=>{},()=>{published++;return replies();}));
    nodes.push(node);return node;
  });
  t.after(()=>service.stop());service.start();await service.network.dhtAttempt;
  const old=nodes[0];
  old.emit('nat-update','192.0.2.1',10000);
  old.emit('nat-update','192.0.2.1',10001);
  t.mock.timers.tick(1200);assert.equal(published,1);
  old.emit('network-change');old.emit('nat-update','192.0.2.2',10002);
  t.mock.timers.tick(1200);await service.network.dhtAttempt;
  assert.equal(published,2);assert(service.snapshot().lastRouteChange>0);
  assert.equal(service.snapshot().lastContactRefresh,0);
  old.emit('wakeup');
  await service.settings({dht:false});t.mock.timers.tick(1200);
  assert.equal(published,2);assert(!service.network.dht);
  await service.settings({dht:true});await service.network.dhtAttempt;
  old.emit('network-change');t.mock.timers.tick(1200);assert.equal(published,3);
});
test('room recovery can seek an internet route to the same device while its LAN link still looks connected',async t=>{
  const service=fixture(()=>dht(async()=>{},replies));
  t.after(()=>service.stop());service.start();await service.network.dhtAttempt;
  const id=seed(),device=seed(),friend={id,name:'Peer',state:'friend',devices:[device]};
  const lan={card:{id,device},route:'lan',socket:{destroyed:false}};
  service.links.add(lan);
  const dials=[];
  service.network.dialDht=(key,person)=>dials.push([key,person]);
  service.network.lookup=async()=>{};
  service.reach(friend);assert.deepEqual(dials,[]);
  service.reach(friend,{alternate:true});assert.deepEqual(dials,[[device,id]]);
  service.links.add({...lan,route:'dht'});service.lastDial.clear();
  service.reach(friend,{alternate:true});assert.equal(dials.length,1);
  service.links.clear();
});

test('dial diagnostics retain only a bounded reason, respect cancellations and expire after a network change',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const network=fixture(()=>{}).network,sockets=[],key=seed(),id=seed();
  network.dht={connect(_key,options){
    assert.equal(options.localConnection,false,'private addresses must not be advertised on the internet client');
    const socket=new EventEmitter();
    socket.destroy=()=>{socket.emit('error',Object.assign(Error('private detail'),{code:'HOLEPUNCH_ABORTED'}));socket.emit('close');};
    sockets.push(socket);return socket;
  },destroy:async()=>{}};
  network.attach=()=>{};
  network.dialDht(key,id);
  sockets[0].emit('error',Object.assign(Error('private address and payload'),{code:'HOLEPUNCH_DOUBLE_RANDOMIZED_NATS'}));
  assert.equal(network.connectionIssue(id),'double-nat');
  assert(!JSON.stringify([...network.dialIssues]).includes('private'));
  network.cancelDials();assert.equal(network.connectionIssue(id),'double-nat','intentional cancellation cannot replace a diagnosis');
  network.dialDht(key,id);
  sockets[0].emit('error',{code:'PEER_NOT_FOUND'});
  assert.equal(network.connectionIssue(id),'double-nat','late failure belongs to the retired attempt');
  sockets[1].handshakeHash=Buffer.alloc(32);sockets[1].remotePublicKey=Buffer.from(key,'hex');sockets[1].emit('open');
  assert.equal(network.connectionIssue(id),null);
  network.recordDialIssue(key,id,'HOLEPUNCH_ABORTED');assert.equal(network.connectionIssue(id),'nat');
  network.dialIssues.get(key).time=performance.now()-120001;
  assert.equal(network.connectionIssue(id),null);
  network.dialDht(key,id);t.mock.timers.tick(60000);
  assert.equal(network.connectionIssue(id),'timeout','destroy-time errors must not replace the timed-out diagnosis');
  for(let i=0;i<140;i++)network.recordDialIssue('device-'+i,id,'unrecognized');
  assert.equal(network.dialIssues.size,128);assert.equal(network.connectionIssue(id),'unavailable');
  await network.stopDht();assert.equal(network.connectionIssue(id),null);
});

test('wall-clock adjustment cannot expire live friends; authenticated group traffic renews their heartbeat',async t=>{
  const service=fixture(()=>dht(async()=>{},replies));
  service.profile.dht=false;service.start();t.after(()=>service.stop());
  const id=seed(),device=seed();service.setFriend({id,name:'Peer',state:'friend',devices:[device]});
  const sent=[];
  const link={card:{id,device},route:'dht',lastSeen:performance.now(),socket:{destroy(){this.destroyed=true;}},send:m=>sent.push(m)};
  service.links.add(link);t.after(()=>service.links.clear());
  const now=Date.now();t.mock.method(Date,'now',()=>now+3600000);
  service.tick();assert(!link.socket.destroyed);assert(sent.some(m=>m.kind==='ping'));
  link.lastSeen=performance.now()-54000;
  service.groups.receive=async()=>{};
  service.message(link,{kind:'group',op:'test'});
  assert(performance.now()-link.lastSeen<1000);
  t.mock.method(Date,'now',()=>now-3600000);
  service.tick();assert(!link.socket.destroyed);
  link.lastSeen=performance.now()-56000;
  service.tick();assert(link.socket.destroyed,'an actually unresponsive link still expires');
});
