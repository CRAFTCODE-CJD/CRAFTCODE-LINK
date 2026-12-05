'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {EventEmitter}=require('node:events');
const {DirectService}=require('../src/direct/service.cjs');
const {seed}=require('../src/direct/identity.cjs');
function fixture(make,nics=()=>[]) {
  let profile={root:seed(),device:seed(),name:'Test',friends:[],lan:'',dht:true};
  return new DirectService({store:{read:()=>profile,write:p=>{profile=p;}},nics,dhtFactory:make});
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
// Test notifications account for the difference between an adapter appearing
// and actually losing all previously known bindings. No OS changes or VPN are
// needed; use the documented example networks for the injected NIC snapshots.
const qaNic=(name,address,netmask='255.255.255.0')=>({name,address,netmask});
function routeFixture(nics,{publication=()=>replies()}={}){
  const sockets=[],queries=[],nodes=[];let published=0,retired=0;
  const service=fixture(()=>{
    const node=Object.assign(new EventEmitter(),dht(async()=>{},()=>{published++;return publication();}),{
      host:'198.51.100.1',
      async destroy(){retired++;},
      lookup(){
        let release;const result=new Promise(resolve=>{release=resolve;});
        const query={destroyed:false,release,destroy(){this.destroyed=true;release({peers:[]});},
          async *[Symbol.asyncIterator](){yield await result;}};
        queries.push(query);return query;
      },
      connect(){
        const socket=new EventEmitter();socket.destroy=()=>{if(!socket.destroyed){socket.destroyed=true;socket.emit('close');}};
        sockets.push(socket);return socket;
      }
    });nodes.push(node);return node;
  },nics);
  return {service,sockets,queries,nodes,published:()=>published,retired:()=>retired};
}
test('adding or removing a VPN-like binding preserves active handshakes, lookup results, backoff and live streams',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const physical=qaNic('Primary QA','192.0.2.2'),virtual=qaNic('Game VPN QA','198.51.100.2','255.255.255.252');let nics=[physical];
  const {service:s,sockets,queries,nodes,published}=routeFixture(()=>nics);
  t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const id=seed(),device=seed();s.setFriend({id,name:'Peer',state:'friend',devices:[device]});s.tick();
  const pending=sockets[0],query=queries[0],lastDial=s.lastDial.get('dht'+device),nextLookup=s.nextLookup.get(id);
  const relayLookup=performance.now()+12000;s.relay.lookups.set(id,relayLookup);
  const current=new EventEmitter();current.contactRoute='dht';current.destroy=()=>{current.destroyed=true;};s.allSockets.add(current);
  s.network.recordDialIssue(device,id,'CANNOT_HOLEPUNCH');
  nics=[physical,virtual];nodes[0].emit('network-change');
  t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),2);assert.equal(s.snapshot().lastRouteChangeKind,'soft');
  assert.equal(s.snapshot().lastRouteChangeReason,'interface');assert.equal(s.snapshot().routeEventRevision,1);
  assert(!current.destroyed);assert(!pending.destroyed);assert.equal(sockets.length,1);assert(!query.destroyed);
  assert.equal(s.lastDial.get('dht'+device),lastDial);assert.equal(s.nextLookup.get(id),nextLookup);
  assert.equal(s.relay.lookups.get(id),relayLookup);assert.equal(s.network.connectionIssue(id),'nat');
  // The pending pre-notification query can still discover a device after it.
  query.release({peers:[{publicKey:Buffer.alloc(32,9)}]});await turn();assert.equal(sockets.length,2);
  nics=[physical];nodes[0].emit('network-change');t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),2,'another adapter event is coalesced during the cooldown');
  t.mock.timers.tick(12000);await s.network.dhtAttempt;t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),3);assert.equal(s.snapshot().lastRouteChangeKind,'soft');assert.equal(s.snapshot().routeEventRevision,2);
  assert(!pending.destroyed);assert(!current.destroyed);
});
test('a late soft notification cannot reset the original deadline of a slow pending dial',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const physical=qaNic('QA ethernet','192.0.2.2');let nics=[physical];
  const {service:s,sockets,nodes}=routeFixture(()=>nics);t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const device=seed(),id=seed();s.setFriend({id,name:'Peer',state:'friend',devices:[device]});s.tick();
  const original=sockets[0];t.mock.timers.tick(50000);
  nics=[physical,qaNic('Virtual QA','203.0.113.2')];nodes[0].emit('network-change');
  t.mock.timers.tick(1200);await s.network.dhtAttempt;assert(!original.destroyed);assert.equal(s.network.dialing.get(device),original);
  t.mock.timers.tick(8800);assert(original.destroyed);assert.equal(s.network.dialing.size,0);
  assert.equal(s.network.connectionIssue(id),'timeout');
});
test('public endpoint changes preserve attempts, port variation is ignored, and event storms are bounded',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {service:s,sockets,nodes,published}=routeFixture(()=>[qaNic('Primary QA','192.0.2.2')]);
  t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const device=seed(),id=seed();s.setFriend({id,name:'Peer',state:'friend',devices:[device]});s.tick();
  const node=nodes[0],original=sockets[0];
  node.emit('nat-update','198.51.100.1',12345);node.emit('nat-update','198.51.100.1',23456);
  t.mock.timers.tick(1200);assert.equal(published(),1);
  node.emit('nat-update','198.51.100.2',23456);t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),2);assert.equal(s.snapshot().lastRouteChangeReason,'nat');assert.equal(s.snapshot().lastRouteChangeKind,'soft');
  for(let i=0;i<10;i++){
    node.emit('network-change');node.emit('nat-update',i%2?'198.51.100.2':'198.51.100.3',12345);
    t.mock.timers.tick(1000);await s.network.dhtAttempt;
  }
  assert.equal(published(),2);assert(!original.destroyed);
  t.mock.timers.tick(4000);await s.network.dhtAttempt;t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),3);assert(!original.destroyed);
});
test('actual binding replacement and wakeup bypass a soft cooldown and take priority in a mixed burst',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const physical=qaNic('Primary QA','192.0.2.2');let nics=[physical];
  const {service:s,sockets,queries,nodes,published}=routeFixture(()=>nics);t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const device=seed(),id=seed();s.setFriend({id,name:'Peer',state:'friend',devices:[device]});s.tick();
  const original=sockets[0],node=nodes[0],query=queries[0];
  nics=[physical,qaNic('Virtual QA','198.51.100.3')];node.emit('network-change');
  t.mock.timers.tick(1200);await s.network.dhtAttempt;assert.equal(s.snapshot().lastRouteChangeKind,'soft');
  nics=[];node.emit('network-change');
  nics=[qaNic('Another connection QA','203.0.113.2')];node.emit('network-change');
  node.emit('nat-update','198.51.100.2',10000);t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),3);assert.equal(s.snapshot().lastRouteChangeKind,'hard');assert.equal(s.snapshot().lastRouteChangeReason,'interface');
  assert(original.destroyed);assert(query.destroyed);assert.equal(sockets.length,2);
  const second=sockets[1];node.emit('network-change');node.emit('wakeup');node.emit('nat-update','198.51.100.3',10000);
  t.mock.timers.tick(1200);assert(!second.destroyed,'a hard storm cannot repeatedly cancel attempts immediately');
  t.mock.timers.tick(12000);await s.network.dhtAttempt;t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(s.snapshot().lastRouteChangeKind,'hard');assert.equal(s.snapshot().lastRouteChangeReason,'wakeup');assert(second.destroyed);
  assert.equal(s.snapshot().lastContactRefresh,0);
});

test('system resume coalesces with DHT wakeup even when NICs are unchanged and observes discovery privacy',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {service:s,nodes,published}=routeFixture(()=>[qaNic('Primary QA','192.0.2.2')]);
  t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const initial=s.snapshot().routeEventRevision||0;
  s.resumeNetwork();s.resumeNetwork();nodes[0].emit('wakeup');
  t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),2,'system and library notifications coalesce into one publication');
  assert.equal(s.snapshot().routeEventRevision,initial+1);
  assert.equal(s.snapshot().lastRouteChangeReason,'wakeup');
  s.strict=true;s.resumeNetwork();t.mock.timers.tick(15000);await s.network.dhtAttempt;
  assert.equal(published(),2,'resume never enables search in strict mode');
});

test('native route-table hints with identical interfaces coalesce with discovery notifications and preserve a slow dial',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const nic=qaNic('Primary QA','192.0.2.2');let nics=[nic];
  const {service:s,nodes,sockets,published}=routeFixture(()=>nics);
  t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const id=seed(),device=seed();s.setFriend({id,name:'Peer',state:'friend',devices:[device]});s.tick();
  const original=sockets[0],node=nodes[0];
  node.emit('network-change');s.networkChanged('route-table');s.networkChanged('route-table');
  t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),2);assert.equal(s.snapshot().routeEventRevision,1);
  assert.equal(s.snapshot().lastRouteChangeReason,'route-table');assert.equal(s.snapshot().lastRouteChangeKind,'soft');
  assert(!original.destroyed);assert.equal(s.network.dialing.get(device),original);
  // Only concrete replacement of the actual bindings qualifies as hard, not
  // a generic route-table hint. Even this does not destroy established streams.
  nics=[qaNic('Replacement QA','203.0.113.2')];s.networkChanged('route-table');
  t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),3);assert.equal(s.snapshot().lastRouteChangeKind,'hard');assert(original.destroyed);
  const pending=sockets[1];s.networkChanged('route-table');s.strict=true;
  t.mock.timers.tick(15000);await s.network.dhtAttempt;
  assert.equal(published(),3);assert(!pending.destroyed);
  s.strict=false;await s.settings({dht:false});s.networkChanged('route-table');
  t.mock.timers.tick(15000);assert.equal(published(),3);assert(!s.network.dht);
});

test('route-only hint during publication startup respects failure backoff and cannot start disabled discovery',async t=>{
  let release;
  const waiting=new Promise(resolve=>{release=resolve;});let publications=0;
  const s=fixture(()=>dht(()=>waiting,()=>{publications++;return {...replies(),closestNodes:[]};}));
  t.after(()=>s.stop());s.start();const pending=s.network.dhtAttempt;
  s.networkChanged('route-table');s.networkChanged('route-table');
  assert.equal(s.snapshot().routeEventRevision,1);assert.equal(s.network.dhtAttempt,pending);
  release();await pending;assert.equal(s.network.discovery,'retry');const due=s.network.dhtDue;
  // A soft hint cannot force publication through backoff.
  s.lastUnboundRouteHint=-Infinity;s.networkChanged('route-table');assert.equal(s.network.dhtDue,due);assert.equal(publications,1);
  await s.settings({dht:false});s.networkChanged('route-table');assert.equal(s.network.discovery,'off');assert(!s.network.dht);
});

function roomRouteFixture(s,role='guest'){
  const id=seed(),device=seed(),otherDevice=seed(),other=seed(),peer=role==='guest'?'host':'guest';
  s.setFriend({id,name:'Peer',state:'friend',devices:[device,otherDevice]});
  s.setFriend({id:other,name:'Other',state:'friend',devices:[seed()]});
  const sent=[],dials=[];
  const wire={destroyed:false,destroy(){this.destroyed=true;}};
  const socket={destroyed:false,writableLength:0};
  const link={card:{id,device},route:'dht',wire,socket,lastSeen:9999,send(message){sent.push(message);return true;}};
  s.links.add(link);s.network.dialDht=(key,person)=>{dials.push([key,person]);s.network.dialing.set(key,{destroy(){s.network.dialing.delete(key);}});};
  const room={role,selfId:'self',hostId:role==='guest'?peer:'self',peers:[{id:'self'},{id:peer}],invite:'test-room'};
  const token={getLinkWire:()=>wire};s.roomInfo=()=>room;s.roomToken=()=>token;
  if(role==='guest')s.guestAppearance={person:id,device};
  else{s.publishRoom=true;s.grants.set(device,{joined:true,id:'grant',person:id,invite:room.invite});
    s.tunnels.set(13,{peer,person:id,device,id:'grant',invite:room.invite,link,wire,raw:{destroyed:false}});}
  function alternate(key=device,seen=0,active=false){
    const item={card:{id,device:key},route:'dht',lastSeen:seen,socket:{destroyed:false},...(active?{wire:{destroyed:false}}:{}),send:()=>true};
    s.links.add(item);return item;
  }
  return {id,device,otherDevice,link,wire,room,token,sent,dials,alternate};
}

test('room route hint requires real inbound evidence and seeks only the admitted device after bounded grace',async t=>{
  const s=fixture(()=>dht(async()=>{},replies));s.start();await s.network.dhtAttempt;
  t.after(async()=>{s.links.clear();await s.stop();});
  const f=roomRouteFixture(s);
  s.checkRoomRoutes(true,10000);s.checkRoomRoutes(true,15000);
  assert.deepEqual(f.sent,[{kind:'ping'}]);assert.equal(f.dials.length,0);
  s.checkRoomRoutes(false,17999);assert.equal(f.dials.length,0);
  // A subsequent hint must not extend the first probe's deadline or cancel
  // a slow pending handshake. The exact already admitted device is dialled.
  s.checkRoomRoutes(true,18001);assert.deepEqual(f.dials,[[f.device,f.id]]);
  s.checkRoomRoutes(true,22000);assert.equal(f.dials.length,1);assert(!f.wire.destroyed);
  f.link.lastSeen=22001;s.checkRoomRoutes(false,22002);
  assert.equal(s.roomRouteChecks.has(f.link),false,'inbound proof retires the check without replacing the wire');
  s.checkRoomRoutes(false,25000);assert.equal(f.dials.length,1);assert(!f.wire.destroyed);
});

test('guest releases only a stale control wire after a fresh same-device alternative, never a healthy or foreign route',async t=>{
  const s=fixture(()=>dht(async()=>{},replies));s.start();await s.network.dhtAttempt;
  t.after(async()=>{s.links.clear();await s.stop();});
  const f=roomRouteFixture(s);
  s.checkRoomRoutes(true,10000);
  const foreign=f.alternate(f.otherDevice,34000),busy=f.alternate(f.device,34000,true);
  s.checkRoomRoutes(false,35001);assert(!f.wire.destroyed,'other device or occupied alternate is not rejoin proof');
  const actual=f.alternate(f.device,35000);
  f.link.lastSeen=34000;
  s.checkRoomRoutes(false,35001);assert(!f.wire.destroyed,'fresh original is never interrupted by an alternate');
  f.link.lastSeen=35001;
  actual.lastSeen=51000;s.checkRoomRoutes(false,55000);assert(!f.wire.destroyed,'one delayed heartbeat is not a stale control wire');
  actual.lastSeen=60002;s.checkRoomRoutes(false,60003);
  assert(f.wire.destroyed);assert.equal(f.link.wire,null);assert(!f.link.socket.destroyed);
  assert(!foreign.socket.destroyed&&!busy.socket.destroyed&&!actual.socket.destroyed);
});

test('a fresh alternate timestamp from before a route hint cannot authorize switching the stale control wire',async t=>{
  const s=fixture(()=>dht(async()=>{},replies));s.start();await s.network.dhtAttempt;
  t.after(async()=>{s.links.clear();await s.stop();});
  const f=roomRouteFixture(s),alternate=f.alternate(f.device,34900);
  s.checkRoomRoutes(true,35000);
  assert(!f.wire.destroyed,'the alternate needs inbound proof after this route hint');
  alternate.lastSeen=35001;s.checkRoomRoutes(false,35002);assert(f.wire.destroyed);
});

test('host does not release room control; route-checking cannot act on revoked scope, privacy or a busy write',async t=>{
  const s=fixture(()=>dht(async()=>{},replies));s.start();await s.network.dhtAttempt;
  t.after(async()=>{s.links.clear();await s.stop();});
  const f=roomRouteFixture(s,'host');f.link.writeBlocked=true;
  s.checkRoomRoutes(true,10000);s.checkRoomRoutes(false,18001);
  assert.equal(f.sent.length,0);assert.equal(f.dials.length,0,'no early redial on an unsent probe');
  const alt=f.alternate(f.device,35000);s.checkRoomRoutes(false,35001);
  assert(!f.wire.destroyed&&!alt.socket.destroyed);
  s.grants.clear();f.link.writeBlocked=false;s.checkRoomRoutes(true,40000);
  assert.equal(f.sent.length,0,'revoked room admission cannot authorize another probe');
  s.grants.set(f.device,{joined:true,id:'grant',person:f.id,invite:f.room.invite});
  for(const key of ['strict','paused']){
    s[key]=true;s.checkRoomRoutes(true,50000);s[key]=false;
  }
  s.profile.privacy={status:'invisible'};s.checkRoomRoutes(true,50000);assert.equal(f.sent.length,0);assert.equal(f.dials.length,0);
});

test('LAN-only stale room control retries only the explicitly selected known LAN device, never starts DHT',async t=>{
  const s=fixture(()=>dht(async()=>{},replies));s.start();await s.network.dhtAttempt;
  t.after(async()=>{s.links.clear();await s.stop();});
  await s.network.stopDht();s.profile.dht=false;s.profile.lan='Selected QA network';
  const f=roomRouteFixture(s);f.link.route='lan';s.network.nic={name:s.profile.lan,address:'192.0.2.2',netmask:'255.255.255.0'};
  const route={host:'192.0.2.3',port:12345,pin:'a'.repeat(64)},lanDials=[];
  s.near.set(f.device,{card:{id:f.id,device:f.device},route,time:Date.now()});
  s.near.set(f.otherDevice,{card:{id:f.id,device:f.otherDevice},route,time:Date.now()});
  s.network.dialLan=(target,person)=>lanDials.push([target,person]);
  s.checkRoomRoutes(true,10000);s.checkRoomRoutes(false,18001);s.checkRoomRoutes(false,19000);
  assert.deepEqual(lanDials,[[route,f.id]]);assert.deepEqual(f.dials,[]);assert(!s.network.dht);
  assert(!f.wire.destroyed);assert.equal(s.profile.lan,'Selected QA network');
});

test('LAN-only resume schedules discovery on the selected interface without enabling internet search',()=>{
  let ticks=0,updates=0;const local={profile:{dht:false,lan:'Selected QA interface'},lastScan:123,network:{notifyResume(){throw Error('internet discovery was enabled unexpectedly');}},tick(){ticks++;},update(){updates++;}};
  DirectService.prototype.resumeNetwork.call(local);
  assert.equal(local.lastScan,0);assert.equal(ticks,1);assert.equal(updates,1);
  for(const policy of ['paused','hidden','strict']){
    local[policy]=true;local.lastScan=123;DirectService.prototype.resumeNetwork.call(local);
    assert.equal(local.lastScan,123);assert.equal(ticks,1);local[policy]=false;
  }
  assert.equal(local.profile.lan,'Selected QA interface');assert.equal(local.profile.dht,false);
});
test('explicit retry covers a queued automatic refresh without cancelling its newly started dials again',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {service:s,sockets,nodes,published}=routeFixture(()=>[qaNic('Primary QA','192.0.2.2')]);
  t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const device=seed(),id=seed();s.setFriend({id,name:'Peer',state:'friend',devices:[device]});s.tick();
  nodes[0].emit('wakeup');s.refreshContacts();await s.network.dhtAttempt;
  assert.equal(published(),2);assert.equal(sockets.length,2);assert(sockets[0].destroyed);assert(!sockets[1].destroyed);
  nodes[0].emit('network-change');t.mock.timers.tick(1200);assert.equal(published(),2);assert(!sockets[1].destroyed);
  t.mock.timers.tick(12000);await s.network.dhtAttempt;t.mock.timers.tick(1200);await s.network.dhtAttempt;
  assert.equal(published(),3);assert(!sockets[1].destroyed);assert.equal(s.snapshot().lastRouteChangeKind,'soft');
});
test('publication failures do not cancel pending dials prematurely, but repeated failure still rebuilds a broken node',async t=>{
  let healthy=true;
  const {service:s,sockets,retired}=routeFixture(()=>[qaNic('QA adapters','192.0.2.2')],{publication:()=>({...replies(),closestNodes:healthy?[{}]:[]})});
  t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const device=seed(),id=seed();s.setFriend({id,name:'Peer',state:'friend',devices:[device]});s.tick();const original=sockets[0];
  healthy=false;s.refreshContacts(true,{soft:true});await s.network.dhtAttempt;
  assert.equal(s.network.discovery,'retry');assert(!original.destroyed);
  const due=s.network.dhtDue;s.refreshContacts(true,{soft:true});assert.equal(s.network.dhtDue,due);assert(!s.network.dhtAttempt);
  for(let i=2;i<=5;i++){
    s.network.dhtDue=Date.now()-1;s.tick();await s.network.dhtAttempt;
    assert.equal(retired(),i===5?1:0);assert.equal(!!original.destroyed,i===5);
  }
  assert.equal(s.network.discovery,'retry');assert.equal(s.network.dht,null);
});
test('an explicitly selected virtual LAN is kept selectable and rebinds only when its own binding changes',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const physical=qaNic('Primary QA','192.0.2.2'),virtual=qaNic('Game VPN QA','198.51.100.2','255.255.255.252');
  let nics=[physical,virtual];const {service:s,nodes}=routeFixture(()=>nics);
  t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const binds=[];s.network.startLan=async name=>{binds.push(name);s.network.nic=nics.find(n=>n.name===name)||null;};
  await s.settings({lan:virtual.name});assert.equal(s.snapshot().lan,virtual.name);assert(s.snapshot().nics.some(n=>n.name===virtual.name));
  const lanSocket=new EventEmitter();lanSocket.contactRoute='lan';lanSocket.destroy=()=>{lanSocket.destroyed=true;};s.allSockets.add(lanSocket);
  nics=[physical,virtual,qaNic('Unrelated QA','203.0.113.2')];nodes[0].emit('network-change');
  t.mock.timers.tick(1200);await s.network.dhtAttempt;assert.deepEqual(binds,[virtual.name]);assert(!lanSocket.destroyed);
  nics=[physical,{...virtual,address:'198.51.100.6'}];nodes[0].emit('network-change');
  t.mock.timers.tick(13000);await s.network.dhtAttempt;t.mock.timers.tick(1200);await s.network.dhtAttempt;await turn();
  assert.deepEqual(binds,[virtual.name,virtual.name]);assert(lanSocket.destroyed);assert.equal(s.snapshot().lan,virtual.name);
});
test('privacy changes and discovery disable invalidate queued and cooldown route work',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {service:s,nodes,published}=routeFixture(()=>[qaNic('QA','192.0.2.2')]);t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const first=nodes[0];first.emit('network-change');t.mock.timers.tick(1200);await s.network.dhtAttempt;
  first.emit('network-change');s.setPrivacy(s.me.id,{...s.snapshot().privacy,status:'invisible'});
  t.mock.timers.tick(15000);assert.equal(published(),2);assert(!s.network.dht);
  s.setPrivacy(s.me.id,{...s.snapshot().privacy,status:'online'});await s.network.dhtAttempt;
  const second=nodes[1];second.emit('wakeup');await s.settings({dht:false});t.mock.timers.tick(15000);assert.equal(published(),3);assert(!s.network.dht);
  first.emit('network-change');second.emit('nat-update','198.51.100.2',10000);t.mock.timers.tick(15000);assert.equal(published(),3);
});
test('strict mode and paused profiles suppress already queued automatic route notifications',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {service:s,nodes,published}=routeFixture(()=>[qaNic('QA','192.0.2.2')]);t.after(()=>s.stop());s.start();await s.network.dhtAttempt;
  const node=nodes[0];node.emit('wakeup');s.strict=true;t.mock.timers.tick(1200);assert.equal(published(),1);
  s.strict=false;node.emit('network-change');s.paused=true;t.mock.timers.tick(1200);assert.equal(published(),1);
  s.paused=false;t.mock.timers.tick(30000);assert.equal(published(),1);assert.equal(s.snapshot().routeEventRevision,0);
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
