'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {EventEmitter,once}=require('node:events'),{randomBytes,randomUUID,createHash}=require('node:crypto');
const {setTimeout:delay}=require('node:timers/promises');
const {createMediaLane,supportsMediaLane,MAX_MEDIA_PAYLOAD}=require('../src/direct/media-lane.cjs');
const FIXTURE_KEY=randomBytes(32);

function fakeSocket(handshake=randomBytes(64)){
  const socket=Object.assign(new EventEmitter(),{connected:true,enableSend:true,handshakeHash:handshake,remotePublicKey:randomBytes(32),
    rawStream:{connected:true,send(){}},packets:[],send(packet){this.packets.push(Buffer.from(packet));return Promise.resolve(true);}});
  socket.noiseStream=socket;return socket;
}
function wire(id=randomUUID()){return Object.assign(new EventEmitter(),{wireId:id,destroyed:false});}
function fixture(t,options={}){
  const socket=options.socket||fakeSocket(),stream=options.wire||wire(),messages=[];
  const opts={socket,wire:stream,remoteDevice:socket.remotePublicKey.toString('hex'),key:FIXTURE_KEY,role:'host',authorized:()=>true,onMessage:b=>messages.push(b),...options};
  const lane=createMediaLane(opts);t.after(()=>lane.close());return {socket,wire:stream,lane,messages,opts};
}
async function wait(read){const until=performance.now()+10000;while(!read()){if(performance.now()>until)throw Error('Media fixture timeout');await delay(10);}}
function deliver(receiver,packets){for(const packet of packets)receiver.emit('message',Buffer.from(packet));}

test('media lanes fail closed without an authenticated datagram transport, exact device and local approval',t=>{
  const socket=fakeSocket(),stream=wire(),base={socket,wire:stream,remoteDevice:socket.remotePublicKey.toString('hex'),key:FIXTURE_KEY,role:'host',authorized:()=>true,onMessage(){}};
  assert(supportsMediaLane(socket));assert.throws(()=>createMediaLane({...base,authorized:()=>false}));
  assert.throws(()=>createMediaLane({...base,authorized:()=>{throw Error();}}));
  assert.throws(()=>createMediaLane({...base,remoteDevice:randomBytes(32).toString('hex')}));
  assert.throws(()=>createMediaLane({...base,wire:wire('untrusted room name')}));
  assert.throws(()=>createMediaLane({...base,limits:{inFlight:10000}}));
  assert.throws(()=>createMediaLane({...base,key:undefined}));assert.throws(()=>createMediaLane({...base,key:Buffer.alloc(31)}));
  assert.throws(()=>createMediaLane({...base,role:'friend'}));
  for(const bad of [{noiseStream:null},{connected:false},{handshakeHash:Buffer.alloc(32)},{enableSend:false},{rawStream:{connected:true}},{rawStream:{connected:false,send(){}}}]){
    const s=fakeSocket();Object.assign(s,bad);assert(!supportsMediaLane(s));assert.throws(()=>createMediaLane({...base,socket:s}));
  }
  assert.equal(socket.listenerCount('message'),0,'network input cannot create a local media lane');
  const f=fixture(t,base);assert.throws(()=>createMediaLane(base),/already active/);assert.equal(socket.listenerCount('message'),1);
  f.lane.close();assert.equal(socket.listenerCount('message'),0);
});

test('unordered media fragments preserve exact large datagrams and reject duplication or another wire epoch',async t=>{
  const a=fixture(t),b=fixture(t,{socket:fakeSocket(a.socket.handshakeHash),wire:wire(a.wire.wireId),role:'guest'});
  const payload=randomBytes(MAX_MEDIA_PAYLOAD);assert(a.lane.send(payload));assert.equal(a.socket.packets.length,4);
  assert(a.socket.packets.every(packet=>packet.length<=1100));
  deliver(b.socket,[a.socket.packets[3],a.socket.packets[1],a.socket.packets[1],a.socket.packets[0],a.socket.packets[2]]);
  assert.equal(b.messages.length,1);assert.deepEqual(b.messages[0],payload);assert.equal(b.lane.stats().pendingBytes,0);
  deliver(b.socket,a.socket.packets);assert.equal(b.messages.length,1);assert(b.lane.stats().replays>=4);
  const different=fixture(t,{socket:fakeSocket(a.socket.handshakeHash)});deliver(different.socket,a.socket.packets);assert.equal(different.messages.length,0);
  assert(!a.lane.send(Buffer.alloc(MAX_MEDIA_PAYLOAD+1)));assert(!a.lane.send(Buffer.alloc(0)));assert(!a.lane.send('not bytes'));
  await delay(0);assert.equal(a.lane.stats().inFlight,0);
});

test('sequence window allows reordering but refuses stale packets and survives local bridge recreation',t=>{
  const a=fixture(t),b=fixture(t,{socket:fakeSocket(a.socket.handshakeHash),wire:wire(a.wire.wireId),role:'guest'});
  for(const value of ['first','second','third'])assert(a.lane.send(Buffer.from(value)));
  deliver(b.socket,[a.socket.packets[2],a.socket.packets[0],a.socket.packets[1],a.socket.packets[0]]);
  assert.deepEqual(b.messages.map(b=>b.toString()),['third','first','second']);
  b.lane.close();const resumed=fixture(t,b.opts);deliver(resumed.socket,a.socket.packets);assert.equal(resumed.messages.length,0);
  // A captured datagram cannot poison the replay window by changing its header.
  const high=Buffer.from(a.socket.packets[0]);high.writeBigUInt64BE(2048n,20);deliver(resumed.socket,[high,a.socket.packets[0]]);
  assert.equal(b.messages.length,3);assert(resumed.lane.stats().replays>=4);
  a.lane.close();const newSender=fixture(t,a.opts);assert(newSender.lane.send(Buffer.from('fourth')));
  assert.equal(a.socket.packets.at(-1).readBigUInt64BE(20),4n,'same wire must not reset sender sequence');
});

test('malformed fragments do not allocate reassembly memory or invoke the consumer',t=>{
  const a=fixture(t),b=fixture(t,{socket:fakeSocket(a.socket.handshakeHash),wire:wire(a.wire.wireId),role:'guest'});
  a.lane.send(Buffer.alloc(2051,7));const original=a.socket.packets[0];
  const cases=[Buffer.alloc(0),Buffer.alloc(1101),original.subarray(0,31),original.subarray(0,original.length-1)];
  for(const [offset,value] of [[0,0],[4,255],[30,9],[31,0]]){const bad=Buffer.from(original);bad[offset]=value;cases.push(bad);}
  for(const total of [0,4097]){const bad=Buffer.from(original);bad.writeUInt16BE(total,28);cases.push(bad);}
  const zero=Buffer.from(original);zero.writeBigUInt64BE(0n,20);cases.push(zero);
  deliver(b.socket,cases);assert.equal(b.lane.stats().pendingBytes,0);assert.equal(b.messages.length,0);
  deliver(b.socket,a.socket.packets);assert.equal(b.messages.length,1,'invalid packets did not consume the valid sequence');
});

test('independent AEAD rejects a wrong key, reflection and ciphertext/header tampering before replay or memory state changes',t=>{
  const a=fixture(t),settings={wire:wire(a.wire.wireId),role:'guest'};
  const wrong=fixture(t,{...settings,socket:fakeSocket(a.socket.handshakeHash),key:randomBytes(32)});
  const b=fixture(t,{...settings,wire:wire(a.wire.wireId),socket:fakeSocket(a.socket.handshakeHash)});
  a.lane.send(Buffer.alloc(2051,73));deliver(wrong.socket,a.socket.packets);deliver(a.socket,a.socket.packets);
  assert.equal(wrong.messages.length,0);assert.equal(wrong.lane.stats().pendingBytes,0);assert.equal(a.messages.length,0);
  for(const offset of [20,32,a.socket.packets[0].length-1]){
    const bad=Buffer.from(a.socket.packets[0]);bad[offset]^=1;deliver(b.socket,[bad]);
  }
  assert.equal(b.lane.stats().pendingBytes,0);assert.equal(b.lane.stats().replays,0);
  deliver(b.socket,a.socket.packets);assert.equal(b.messages.length,1);
  b.lane.send(Buffer.alloc(2051,73));
  assert(!a.socket.packets[0].equals(b.socket.packets[0]),'same sequence and plaintext have distinct directional encryption keys');
  deliver(a.socket,b.socket.packets);assert.equal(a.messages.length,1);
  b.lane.close();assert.throws(()=>createMediaLane({...b.opts,key:randomBytes(32)}),/key changed/);
  assert.throws(()=>createMediaLane({...b.opts,role:'host'}),/key changed/);
});

test('authenticated packets older than the 1024-datagram reorder window are discarded',async t=>{
  const a=fixture(t),b=fixture(t,{socket:fakeSocket(a.socket.handshakeHash),wire:wire(a.wire.wireId),role:'guest'});
  for(let i=0;i<1028;i++){if(i%64===0)await delay(15);assert(a.lane.send(Buffer.from([i%256])));}
  deliver(b.socket,[a.socket.packets.at(-1),a.socket.packets[0],a.socket.packets.at(-2)]);
  assert.equal(b.messages.length,2);assert.equal(b.lane.stats().replays,1);
});

test('incomplete fragment buffers expire; byte and count quotas bound hostile peer memory',async t=>{
  const a=fixture(t),b=fixture(t,{socket:fakeSocket(a.socket.handshakeHash),wire:wire(a.wire.wireId),role:'guest',
    limits:{reassemblyMessages:2,reassemblyBytes:4096,reassemblyTtl:30}});
  for(let i=0;i<3;i++)a.lane.send(Buffer.alloc(2000,i));
  deliver(b.socket,[a.socket.packets[0],a.socket.packets[2],a.socket.packets[4]]);
  assert.equal(b.lane.stats().pendingMessages,2);assert.equal(b.lane.stats().pendingBytes,4000);
  await delay(75);assert.equal(b.lane.stats().pendingBytes,0);assert.equal(b.lane.stats().expired,2);
  deliver(b.socket,a.socket.packets);assert.equal(b.messages.length,0,'expired and quota-rejected sequences cannot be replayed');
});

test('nonresolving sends and receive floods remain bounded, and failures do not escape as unhandled promises',async t=>{
  const socket=fakeSocket();socket.send=packet=>{socket.packets.push(packet);return new Promise(()=>{});};
  const a=fixture(t,{socket,limits:{inFlight:4}});assert(a.lane.send(Buffer.alloc(4096)));assert(!a.lane.send(Buffer.from('full')));
  assert.equal(a.lane.stats().inFlight,4);assert.equal(socket.packets.length,4);
  a.lane.close();const resumed=fixture(t,a.opts);assert(!resumed.lane.send(Buffer.from('still full')));assert.equal(resumed.lane.stats().inFlight,4);
  const b=fixture(t),c=fixture(t,{socket:fakeSocket(b.socket.handshakeHash),wire:wire(b.wire.wireId),role:'guest',limits:{packetRate:1,packetBurst:2}});
  for(let i=0;i<5;i++)b.lane.send(Buffer.from([i]));deliver(c.socket,b.socket.packets);assert.equal(c.messages.length,2);
  const bad=fixture(t);bad.socket.send=()=>Promise.reject(Error('fixture socket failed'));assert(bad.lane.send(Buffer.from('error')));
  await delay(0);assert.equal(bad.lane.stats().sendErrors,1);assert.equal(bad.lane.stats().inFlight,0);
});

test('revocation, socket loss, wire replacement and consumer failure release only lane resources',async t=>{
  let allowed=true,closed=0;
  const a=fixture(t,{authorized:()=>allowed,onClose:()=>closed++});assert(a.lane.send(Buffer.from('before')));
  allowed=false;assert(!a.lane.send(Buffer.from('after')));assert.equal(closed,1);assert.equal(a.socket.listenerCount('message'),0);
  assert.equal(a.socket.destroyed,undefined,'closing media never destroys the shared contact socket');assert.equal(a.wire.destroyed,false);
  const b=fixture(t);b.wire.emit('close');assert(b.lane.stats().closed);assert(!b.lane.send(Buffer.from('closed')));
  const c=fixture(t);c.socket.emit('close');assert(c.lane.stats().closed);assert.equal(c.wire.listenerCount('close'),0);
  const d=fixture(t);d.wire.wireId=randomUUID();assert(!d.lane.send(Buffer.from('replaced')));assert(d.lane.stats().closed);
  const sender=fixture(t),e=fixture(t,{socket:fakeSocket(sender.socket.handshakeHash),wire:wire(sender.wire.wireId),role:'guest',onMessage:()=>{throw Error('consumer stopped');}});
  sender.lane.send(Buffer.from('loop'));deliver(e.socket,sender.socket.packets);assert(e.lane.stats().closed);
  let active=true;const f=fixture(t,{authorized:()=>active,limits:{reassemblyTtl:20}});active=false;await delay(45);assert(f.lane.stats().closed,'idle revoked lanes are collected too');
});

test('real loopback HyperDHT Noise carries exact encrypted datagrams separately from the reliable contact stream',{timeout:45000},async t=>{
  const UDX=require('udx-native'),DHT=require('hyperdht');
  const interfaces=[{name:'lo',family:4,address:'127.0.0.1',host:'127.0.0.1',internal:true}];
  t.mock.method(UDX.prototype,'networkInterfaces',()=>interfaces);
  t.mock.method(UDX.prototype,'watchNetworkInterfaces',()=>Object.assign(new EventEmitter(),{interfaces,destroy(){}}));
  const network=await require('hyperdht/testnet')(3),nodes=[network.createNode({firewalled:false}),network.createNode({firewalled:false})];
  const keys=[DHT.keyPair(),DHT.keyPair()],sockets=[],lanes=[];
  t.after(async()=>{for(const lane of lanes)lane.close();for(const s of sockets)s.destroy();await network.destroy();});
  let accepted;const server=nodes[1].createServer(socket=>{accepted=socket;sockets.push(socket);socket.on('error',()=>{});});
  await server.listen(keys[1]);
  const left=nodes[0].connect(keys[1].publicKey,{keyPair:keys[0]});sockets.push(left);left.on('error',()=>{});
  await once(left,'open');await wait(()=>accepted?.connected);
  assert(supportsMediaLane(left));assert(supportsMediaLane(accepted));
  const id=randomUUID(),received=[],other=[],raw=[];
  const nativeSend=left.rawStream.send.bind(left.rawStream);left.rawStream.send=packet=>{raw.push(Buffer.from(packet));return nativeSend(packet);};
  const a=createMediaLane({socket:left,wire:wire(id),remoteDevice:keys[1].publicKey.toString('hex'),key:FIXTURE_KEY,role:'host',authorized:()=>true,onMessage:b=>other.push(b)});
  const b=createMediaLane({socket:accepted,wire:wire(id),remoteDevice:keys[0].publicKey.toString('hex'),key:FIXTURE_KEY,role:'guest',authorized:()=>true,onMessage:b=>received.push(b)});lanes.push(a,b);
  const reliable=[];accepted.on('data',b=>reliable.push(Buffer.from(b)));left.write(Buffer.from('contact stream remains independent'));
  const payload=randomBytes(2051),maximum=randomBytes(MAX_MEDIA_PAYLOAD),reply=randomBytes(1200);
  assert(a.send(payload));assert(a.send(maximum));assert(b.send(reply));
  await wait(()=>received.length===2&&other.length===1&&reliable.length>0);
  assert.equal(createHash('sha256').update(received[0]).digest('hex'),createHash('sha256').update(payload).digest('hex'));
  assert.deepEqual(received[1],maximum);assert.deepEqual(other[0],reply);assert.equal(Buffer.concat(reliable).toString(),'contact stream remains independent');
  assert(raw.every(packet=>packet.length<=1124));assert(!Buffer.concat(raw).includes(payload.subarray(0,128)),'raw UDX receives only authenticated ciphertext');
  // Neither a corrupted encrypted packet nor a replay may reach the consumer.
  const corrupt=Buffer.from(raw[0]);corrupt[corrupt.length-1]^=1;await nativeSend(corrupt);await nativeSend(raw[0]);await delay(50);
  assert.equal(received.length,2);assert(a.stats().sentBytes===6147&&b.stats().receivedBytes===6147);
});
