'use strict';
const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PeerMedia}=require('../src/direct/peer-media.cjs');
const {DirectService}=require('../src/direct/service.cjs');
const {EventEmitter}=require('node:events');

function setup(){
  const scope={room:{},link:{socket:{},card:{device:'test-device'}},wire:{},role:'host'};
  let allowed=true,selected=scope;
  const lanes=[],bridges=[],received=[],sent=[];
  let resolveBridge;
  const manager=new PeerMedia({authorize:peer=>allowed&&peer==='guest'?selected:null,
    getKey:async()=>Buffer.alloc(32,7),
    createLane(options){
      const lane={options,closed:false,send:bytes=>{sent.push(bytes);return true;},close(){if(!this.closed){this.closed=true;options.onClose();}}};
      lanes.push(lane);return lane;
    },createBridge:options=>new Promise(resolve=>{
      const bridge={options,iceServers:[{urls:'turn:127.0.0.1:3456?transport=tcp',username:'test',credential:'test'}],
        closed:false,receive:bytes=>received.push(bytes),close(){this.closed=true;options.onClose();}};
      bridges.push(bridge);resolveBridge=()=>resolve(bridge);
    })});
  return {scope,manager,lanes,bridges,received,sent,ready:()=>resolveBridge(),deny:()=>{allowed=false;},replace:()=>{selected={...scope,wire:{}};}};
}

test('LINK media only opens a route approved for the current call endpoint',async()=>{
  const s=setup();assert.deepEqual(await s.manager.servers('not-admitted'),[]);
  assert.equal(s.lanes.length,0);
  const a=s.manager.servers('guest'),b=s.manager.servers('guest');
  await Promise.resolve();
  assert.equal(s.lanes.length,1);assert.equal(s.bridges.length,1);
  s.ready();assert.deepEqual(await a,await b);
  const packet=Buffer.from('media');
  s.lanes[0].options.onMessage(packet);
  assert.deepEqual(s.received,[packet]);
  assert(s.bridges[0].options.send(packet));assert.deepEqual(s.sent,[packet]);
  s.deny();assert(!s.bridges[0].options.send(packet));
  s.lanes[0].options.onMessage(packet);assert.equal(s.received.length,1);
  s.manager.reconcile();assert(s.lanes[0].closed);assert(s.bridges[0].closed);
  assert.deepEqual(await s.manager.servers('guest'),[]);
});

test('a wire replacement or room close while the helper starts cannot publish stale credentials',async()=>{
  for(const action of ['replace','close']){
    const s=setup();const pending=s.manager.servers('guest');await Promise.resolve();
    if(action==='replace'){s.replace();s.manager.reconcile();}else s.manager.close();
    assert(s.lanes[0].closed);
    s.ready();assert.deepEqual(await pending,[]);assert(s.bridges[0].closed);
    assert.equal(s.manager.entries.size,0);
  }
});

test('main resolves media only for the admitted device and current room-control wire',()=>{
  const wire={wireId:'00000000-0000-4000-8000-000000000001'},scopeToken={getLinkWire:()=>wire};
  const device='a'.repeat(64),person='b'.repeat(64),socket=new EventEmitter();
  Object.assign(socket,{noiseStream:socket,connected:true,remotePublicKey:Buffer.from(device,'hex'),
    handshakeHash:Buffer.alloc(64),rawStream:{connected:true,send(){}},send(){}});
  const link={card:{id:person,device},route:'dht',socket,wire,mediaRelay:true};
  const room={role:'host',selfId:'host',hostId:'host',invite:'test-invite',peers:[{id:'host'},{id:'guest'}]};
  const tunnel={peer:'guest',id:'test-grant',invite:room.invite,person,device,raw:{},link,wire};
  const grant={id:tunnel.id,invite:room.invite,person,joined:true};
  const service={strict:false,paused:false,profile:{dht:true},me:{id:'local'},publishRoom:true,
    roomInfo:()=>room,roomToken:()=>scopeToken,tunnels:new Map([[1,tunnel]]),grants:new Map([[device,grant]]),
    links:new Set([link]),linksTo:()=>[link],blocked:()=>false,contact:()=>({state:'friend',devices:[device]}),
    playAdmissions:new WeakMap(),roomControlRoute:DirectService.prototype.roomControlRoute};
  const route=peer=>DirectService.prototype.mediaRoute.call(service,peer);
  assert.equal(route('guest')?.wire,wire);assert.equal(route('host'),null);assert.equal(route('stranger'),null);
  link.mediaRelay=false;assert.equal(route('guest'),null);link.mediaRelay=true;
  service.strict=true;assert.equal(route('guest'),null);service.strict=false;
  service.blocked=()=>true;assert.equal(route('guest'),null);service.blocked=()=>false;
  service.grants.delete(device);assert.equal(route('guest'),null);service.grants.set(device,grant);
  link.wire={};assert.equal(route('guest'),null);link.wire=wire;
  service.profile.dht=false;assert.equal(route('guest'),null);service.profile.dht=true;
  room.role='guest';room.selfId='guest';service.publishRoom=false;service.guestAppearance={person,device};
  assert.equal(route('host')?.wire,wire);assert.equal(route('guest'),null);
  service.guestAppearance.device='c'.repeat(64);assert.equal(route('host'),null);service.guestAppearance.device=device;
  scopeToken.getLinkWire=()=>null;assert.equal(route('host'),null);scopeToken.getLinkWire=()=>wire;
  room.groupVoice={};assert.equal(route('host'),null);
});
