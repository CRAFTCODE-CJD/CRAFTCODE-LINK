// Real LINK contact discovery/Noise control, plus an isolated UDP NAT failure.
// No public DHT, personal profile, network adapter, route or firewall is used.
'use strict';
const assert=require('node:assert/strict'),dgram=require('node:dgram');
const {EventEmitter}=require('node:events');
const UDX=require('udx-native'),testnet=require('hyperdht/testnet');
const {DirectService}=require('../src/direct/service.cjs');
const {seed}=require('../src/direct/identity.cjs');

// A different external UDP socket per destination, accepting replies only from
// that destination. Actual DHT datagrams traverse these loopback mappings.
// This fixture models discovery and NAT negotiation only: native UDX payload
// forwarding is unsupported. Successful encrypted payloads use the direct
// control case below, never these mappings.
function mappedUDX(){
  const udx=new UDX(),create=udx.createSocket.bind(udx),all=new Set();
  let sent=0,received=0,dropped=0,closed=false;
  udx.createSocket=opts=>{
    const socket=create(opts),mappings=new Map(),emit=socket.emit.bind(socket);
    // The untranslated private port must not accept unsolicited datagrams.
    socket.emit=(event,...args)=>event==='message'?(dropped++,false):emit(event,...args);
    async function send(buffer,port,host='127.0.0.1'){
      assert.equal(host,'127.0.0.1','the fixture must stay on loopback');
      if(closed||socket.closing)return false;
      if(!socket.bound)socket.bind(0,'127.0.0.1');
      const key=host+':'+port;
      if(!mappings.has(key)){
        const exterior=dgram.createSocket('udp4');all.add(exterior);
        const ready=new Promise((resolve,reject)=>{
          exterior.once('error',reject);
          exterior.bind(0,'127.0.0.1',()=>resolve(exterior));
        });
        exterior.on('message',(reply,from)=>{
          if(closed||from.address!==host||from.port!==port||socket.closing){dropped++;return;}
          received++;
          EventEmitter.prototype.emit.call(socket,'message',reply,{host:from.address,port:from.port,family:4});
        });
        mappings.set(key,ready);
      }
      const exterior=await mappings.get(key);
      if(closed||socket.closing)return false;
      return new Promise(resolve=>exterior.send(buffer,port,host,error=>{sent++;resolve(!error);}));
    }
    socket.send=send;
    socket.trySend=(buffer,port,host)=>{void send(Buffer.from(buffer),port,host).catch(()=>{});};
    return socket;
  };
  return {udx,stats:()=>({mappings:all.size,sent,received,dropped}),close(){
    closed=true;
    for(const socket of all){try{socket.close();}catch{}}
  }};
}
async function wait(read,label){
  const until=performance.now()+15000;
  while(performance.now()<until){if(read())return;await new Promise(resolve=>setTimeout(resolve,25));}
  throw Error('Timed out: '+label);
}
async function check(randomized){
  const net=await testnet(6),services=[],maps=[],errors=[];
  const make=name=>{
    let profile={name,root:seed(),device:seed(),friends:[],dht:true,lan:''};
    const mapping=randomized?mappedUDX():null;if(mapping)maps.push(mapping);
    const service=new DirectService({
      store:{read:()=>profile,write:p=>{profile=p;}},nics:()=>[],
      dhtFactory:()=>{
        const node=net.createNode(mapping?{udx:mapping.udx}:{firewalled:false});
        const connect=node.connect.bind(node);
        node.connect=(...args)=>{
          const socket=connect(...args);
          socket.on('error',error=>errors.push(error.code));
          return socket;
        };
        return node;
      }
    });
    services.push(service);service.start();return service;
  };
  try{
    const a=make('Anna'),b=make('Boris');
    await Promise.all(services.map(s=>s.network.dhtAttempt));
    assert(services.every(s=>s.network.discovery==='ready'));
    const found=[];await a.network.lookup(b.me.id,key=>found.push(key));
    assert(found.includes(b.me.device),'the exact current device must be discoverable');
    const started=performance.now();
    a.add(b.card());
    if(!randomized){
      await wait(()=>b.requests.size,'signed friend request');
      b.answer(a.me.id,true);
      await wait(()=>a.snapshot().friends[0]?.online&&b.snapshot().friends[0]?.online,'mutual authenticated presence');
      assert.equal(a.snapshot().friends[0].connectionIssue,null);
      a.game.create('Match');a.game.invite(b.me.id);
      await wait(()=>b.game.invitations.size,'LAN invitation over encrypted contact');
      b.game.answer(b.game.state().invitations[0].id,true);
      await wait(()=>!b.game.active.waiting&&a.game.active.roster.length===2,'LAN lobby');
      b.game.chat('Connection check');
      await wait(()=>a.game.active.messages.some(m=>m.text==='Connection check'),'encrypted chat contents');
      console.log('PASS direct control: signed friendship, mutual online presence, invitation and exact chat payload over Noise.');
    }else{
      await wait(()=>errors.length,'NAT connection failure');
      assert(services.every(s=>s.network.dht.firewalled&&s.network.dht.randomized));
      assert(errors.some(code=>code==='HOLEPUNCH_ABORTED'||code==='HOLEPUNCH_DOUBLE_RANDOMIZED_NATS'));
      assert.equal(a.snapshot().friends[0].online,false);
      const diagnosis=a.snapshot().friends[0].connectionIssue;
      assert.equal(diagnosis,errors.includes('HOLEPUNCH_DOUBLE_RANDOMIZED_NATS')?'double-nat':'nat',
        'the product must report this real refusal without pretending a generic abort proves both NAT types');
      assert.equal(b.requests.size,0);
      assert(services.every(s=>s.network.discovery==='ready'&&s.links.size===0));
      console.log('PASS restrictive NAT reproduction:',JSON.stringify({discovery:'ready',exactDeviceFound:true,authenticatedLinks:0,connectionIssue:diagnosis,errors,elapsedMs:Math.round(performance.now()-started),mappings:maps.map(m=>m.stats())}));
      console.log('NOT TESTED: real VPN products, routed UDX payloads and WebRTC media under these simulated mappings.');
    }
  }finally{
    await Promise.all(services.map(s=>s.stop()));await net.destroy();for(const m of maps)m.close();
  }
}
(async()=>{await check(false);await check(true);})().catch(error=>{console.error(error);process.exitCode=1;});
