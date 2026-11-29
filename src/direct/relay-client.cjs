'use strict';
const {Duplex}=require('node:stream');
const {randomUUID}=require('node:crypto');
const WebSocket=require('ws');
const SecretStream=require('@hyperswarm/secret-stream');
const {publicCard,sign,validCard,hex32}=require('./identity.cjs');
const FRAME=64*1024,QUEUE=1024*1024;
const identity=value=>validCard({...value,name:'LINK'});
function endpoints(records,allowLoopback=false){
  if(!Array.isArray(records)||records.length>3)return [];
  return records.flatMap(record=>{
    try{
      const url=new URL(record.url);
      if(url.protocol!=='wss:'&&!(allowLoopback&&url.protocol==='ws:'&&url.hostname==='127.0.0.1'))return [];
      if(url.username||url.password||url.search||url.hash||url.pathname!=='/v1/control')return [];
      const turnUrls=(record.turnUrls||[]).filter(s=>typeof s==='string'&&/^turns?:[a-z\d.\[\]:-]+(?::\d+)?(?:\?transport=(?:udp|tcp))?$/i.test(s)).slice(0,4);
      return [{url:url.href,turnUrls}];
    }catch{return [];}
  });
}
// Preserve a byte stream across bounded WS messages. Backpressure is applied to
// both directions; the relay sees these bytes only after Noise encryption.
function byteStream(ws,pacer){
  let timer,pendingDone;
  const stream=new Duplex({
    read(){ws.resume();},
    write(chunk,_encoding,done){
      let offset=0;
      const finish=error=>{if(pendingDone!==finish)return;pendingDone=null;done(error);};pendingDone=finish;
      const next=error=>{
        if(pendingDone!==finish)return;
        if(error||ws.readyState!==WebSocket.OPEN)return finish(error||Error('Relay closed'));
        if(offset===chunk.length)return finish();
        const part=chunk.subarray(offset,offset+=Math.min(FRAME,chunk.length-offset));
        // One device-wide budget, shared by all peers. Keep ordinary large
        // files below the service's abuse limit instead of breaking the call
        // when a fast sender exhausts the relay's burst allowance.
        const now=performance.now(),wait=Math.max(0,pacer.nextAt-now);
        pacer.nextAt=Math.max(now,pacer.nextAt)+part.length*1000/(1024*1024);
        const send=()=>{timer=null;if(ws.readyState===WebSocket.OPEN)ws.send(part,{binary:true,compress:false},next);else finish(Error('Relay closed'));};
        if(wait>=1){timer=setTimeout(send,wait);timer.unref();}else send();
      };next();
    },
    final(done){ws.close();done();},
    destroy(error,done){clearTimeout(timer);pendingDone?.(Error('Relay closed'));ws.terminate();done(error);}
  });
  stream.on('error',()=>{});
  ws.on('message',(bytes,binary)=>{
    if(!binary||bytes.length>FRAME||stream.readableLength+bytes.length>QUEUE)return stream.destroy();
    if(!stream.push(bytes))ws.pause();
  });
  ws.on('close',()=>stream.destroy());ws.on('error',()=>stream.destroy());
  return stream;
}
class RelayClient{
  constructor({profile,allowed,wanted=()=>true,enabled,mediaEnabled=enabled,attach,changed=()=>{},relays,allowLoopback=false,webSocketOptions={}}){
    Object.assign(this,{profile,allowed,wanted,enabled,mediaEnabled,attach,changed});
    this.endpoints=endpoints(relays??require('../relay-endpoints.json').relays,allowLoopback);
    // Test CA injection is a constructor dependency, never a renderer/remote setting.
    this.webSocketOptions=webSocketOptions;
    this.pending=new Map();this.channels=new Map();this.dials=new Map();this.lookups=new Map();
    this.pacer={nextAt:0};
    this.generation=0;this.endpointIndex=0;this.failures=0;this.state=this.endpoints.length?'idle':'unconfigured';
  }
  start(){
    if(!this.endpoints.length||!this.enabled())return;
    if(this.ws){
      if(this.state==='hidden'){this.send({op:'resume'});this.state='ready';this.changed();}
      return;
    }
    if(performance.now()<(this.nextTry||0))return;
    const generation=++this.generation,endpoint=this.endpoints[this.endpointIndex%this.endpoints.length];
    const card=publicCard(this.profile());this.card={id:card.id,device:card.device,cert:card.cert};this.endpoint=endpoint;
    const ws=this.ws=new WebSocket(endpoint.url,{...this.webSocketOptions,perMessageDeflate:false,maxPayload:16384,handshakeTimeout:8000,followRedirects:false});
    this.state='connecting';this.changed();
    const deadline=setTimeout(()=>ws.terminate(),10000);deadline.unref();
    let challenged=false,lastPong=performance.now();
    const heartbeat=setInterval(()=>{
      if(ws.readyState!==WebSocket.OPEN)return;
      if(performance.now()-lastPong>35000)return ws.terminate();
      ws.ping();
    },10000);heartbeat.unref();
    ws.on('pong',()=>{lastPong=performance.now();});
    ws.on('error',()=>{});
    ws.on('message',(raw,binary)=>{
      if(this.ws!==ws||generation!==this.generation)return;
      try{
        if(binary||raw.length>16384)throw Error();
        const msg=JSON.parse(raw);if(!msg||typeof msg!=='object')throw Error();
        if(msg.op==='challenge'){
          if(challenged||msg.v!==1||msg.audience!==endpoint.url||typeof msg.nonce!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(msg.nonce)||!this.enabled())throw Error();
          challenged=true;
          this.send({op:'register',identity:this.card,proof:sign(this.profile().device,['relay-register-v1',endpoint.url,msg.nonce,this.card.id,this.card.device])});
        }else if(msg.op==='registered'){
          if(!challenged||msg.v!==1||!this.enabled())throw Error();
          clearTimeout(deadline);this.state='ready';this.failures=0;this.changed();
        }else this.receive(msg);
      }catch{ws.terminate();}
    });
    ws.once('close',()=>{
      clearTimeout(deadline);clearInterval(heartbeat);
      if(this.ws!==ws)return;
      this.ws=null;this.ice=null;this.iceRequest=null;
      for(const p of this.pending.values()){clearTimeout(p.timer);p.resolve(null);}this.pending.clear();
      for(const c of [...this.channels.values()])this.closeChannel(c);
      for(const d of this.dials.values())clearTimeout(d.timer);this.dials.clear();this.lookups.clear();
      this.nextTry=performance.now()+Math.min(30000,1000*2**Math.min(++this.failures,4));this.endpointIndex++;
      this.state=this.enabled()?'retry':'idle';this.changed();
    });
  }
  send(message){
    if(this.ws?.readyState!==WebSocket.OPEN||this.ws.bufferedAmount>65536)return false;
    this.ws.send(JSON.stringify(message));return true;
  }
  request(op,fields,timeout=3500){
    const activeMedia=op==='turn'&&this.state==='hidden'&&this.channels.size&&this.mediaEnabled();
    if(!activeMedia&&(this.state!=='ready'||!this.enabled())||this.pending.size>=16)return Promise.resolve(null);
    return new Promise(resolve=>{
      const request=randomUUID(),timer=setTimeout(()=>{this.pending.delete(request);resolve(null);},timeout);timer.unref();
      this.pending.set(request,{op,resolve,timer});
      if(!this.send({op,request,...fields})){clearTimeout(timer);this.pending.delete(request);resolve(null);}
    });
  }
  receive(msg){
    const pending=this.pending.get(msg.request);
    if(pending&&(msg.op===pending.op||msg.op==='error')){
      clearTimeout(pending.timer);this.pending.delete(msg.request);pending.resolve(msg.op==='error'?null:msg);return;
    }
    if(msg.op==='pending'){
      const dial=[...this.dials.values()].find(d=>d.request===msg.request);
      if(dial&&typeof msg.channel==='string'&&msg.channel.length<=80)dial.channel=msg.channel;
    }else if(msg.op==='offer'){
      if(this.state!=='ready'||!this.enabled()||!identity(msg.peer)||!this.allowed(msg.peer)||this.channels.size>=16||
        typeof msg.channel!=='string'||msg.channel.length>80||this.channels.has(msg.channel))return this.send({op:'reject',channel:msg.channel});
      this.channels.set(msg.channel,{id:msg.channel,peer:msg.peer,initiator:false});
      const item=this.channels.get(msg.channel);item.timer=setTimeout(()=>this.closeChannel(item),15000);item.timer.unref();
      this.send({op:'accept',channel:msg.channel});
    }else if(msg.op==='ready'){
      if(!identity(msg.peer)||!this.allowed(msg.peer)||typeof msg.ticket!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(msg.ticket))return;
      let channel=this.channels.get(msg.channel);
      if(msg.initiator===true){
        const dial=this.dials.get(msg.peer.device);
        if(!dial||!this.wanted(msg.peer.id)||this.channels.size>=16||dial.request!==msg.request||dial.id!==msg.peer.id||dial.channel!==msg.channel)return;
        channel={id:msg.channel,peer:msg.peer,initiator:true};this.channels.set(msg.channel,channel);
        clearTimeout(dial.timer);this.dials.delete(msg.peer.device);
      }
      if(!channel||channel.ws||channel.peer.device!==msg.peer.device||channel.initiator!==msg.initiator)return;
      clearTimeout(channel.timer);this.openChannel(channel,msg.ticket);
    }else if(msg.op==='error'||msg.op==='closed'){
      const channel=this.channels.get(msg.channel);if(channel)this.closeChannel(channel);
      for(const [device,dial] of this.dials)if(dial.request===msg.request||dial.channel===msg.channel){clearTimeout(dial.timer);this.dials.delete(device);}
    }
  }
  openChannel(channel,ticket){
    const url=new URL(this.endpoint.url);url.pathname='/v1/data';
    const ws=channel.ws=new WebSocket(url,{...this.webSocketOptions,perMessageDeflate:false,maxPayload:FRAME,handshakeTimeout:8000,followRedirects:false});
    ws.on('error',()=>{});
    channel.timer=setTimeout(()=>this.closeChannel(channel),15000);channel.timer.unref();
    ws.once('open',()=>ws.send(JSON.stringify({op:'attach',ticket})));
    ws.once('close',()=>this.closeChannel(channel));
    ws.once('message',(raw,binary)=>{
      try{
        const m=JSON.parse(raw);
        if(binary||m.op!=='paired'||m.channel!==channel.id||!this.enabled()||!this.allowed(channel.peer))throw Error();
        const noise=channel.noise=new SecretStream(channel.initiator,byteStream(ws,this.pacer),{
          pattern:'IK',keyPair:SecretStream.keyPair(Buffer.from(this.profile().device,'hex')),
          remotePublicKey:Buffer.from(channel.peer.device,'hex')
        });
        noise.on('error',()=>{});noise.once('close',()=>this.closeChannel(channel));
        noise.once('open',()=>{
          if(this.channels.get(channel.id)!==channel||!this.enabled()||!this.allowed(channel.peer)||noise.remotePublicKey.toString('hex')!==channel.peer.device)return this.closeChannel(channel);
          clearTimeout(channel.timer);this.attach(noise,'relay',noise.handshakeHash.toString('hex'),channel.peer.id,channel.peer.device);this.changed();
        });
      }catch{this.closeChannel(channel);}
    });
  }
  closeChannel(channel){
    if(this.channels.get(channel.id)!==channel)return;
    this.channels.delete(channel.id);clearTimeout(channel.timer);
    channel.noise?.destroy();channel.ws?.terminate();this.send({op:'cancel',channel:channel.id});
  }
  async reach(id){
    if(!hex32(id)||!this.wanted(id)||this.state!=='ready'||!this.enabled()||performance.now()<(this.lookups.get(id)||0))return;
    const lookup=performance.now()+12000;this.lookups.set(id,lookup);
    const generation=this.generation,result=await this.request('lookup',{id});
    if(generation!==this.generation||this.lookups.get(id)!==lookup||!this.wanted(id)||!this.enabled()||!Array.isArray(result?.devices))return;
    for(const peer of result.devices.slice(0,16)){
      if(!identity(peer)||peer.id!==id||peer.device===this.card.device||!this.allowed(peer)||this.dials.size>=12||this.channels.size+this.dials.size>=16||this.dials.has(peer.device)||
        [...this.channels.values()].some(c=>c.peer.device===peer.device))continue;
      const request=randomUUID(),dial={id,request};
      dial.timer=setTimeout(()=>{if(this.dials.get(peer.device)!==dial)return;this.dials.delete(peer.device);if(dial.channel)this.send({op:'cancel',channel:dial.channel});},15000);dial.timer.unref();
      this.dials.set(peer.device,dial);this.send({op:'dial',request,device:peer.device});
    }
  }
  refresh(){this.nextTry=0;this.lookups.clear();this.start();if(this.ws?.readyState===WebSocket.OPEN)this.ws.ping();}
  hide(retain=[]){
    for(const c of [...this.channels.values()])if(!retain.includes(c.noise))this.closeChannel(c);
    for(const d of this.dials.values()){clearTimeout(d.timer);if(d.channel)this.send({op:'cancel',channel:d.channel});}this.dials.clear();
    this.send({op:'unregister'});this.state='hidden';this.ice=null;this.changed();
    if(!this.channels.size)this.stop();
  }
  cancelLookup(id){
    this.lookups.delete(id);
    for(const [device,d] of this.dials)if(d.id===id){clearTimeout(d.timer);this.dials.delete(device);if(d.channel)this.send({op:'cancel',channel:d.channel});}
  }
  forget(id){
    this.cancelLookup(id);
    for(const c of [...this.channels.values()])if(c.peer.id===id)this.closeChannel(c);
  }
  async iceServers(){
    const permitted=()=>this.enabled()||this.state==='hidden'&&this.channels.size&&this.mediaEnabled();
    if(!permitted())return [];
    if(this.ice&&this.ice.expiresAt-Date.now()>60000)return this.ice.servers;
    if(this.iceRequest)return this.iceRequest;
    const generation=this.generation;
    const job=this.request('turn',{},2500).then(reply=>{
      if(generation!==this.generation||!permitted()||!reply||!Array.isArray(reply.iceServers)||!Number.isSafeInteger(reply.expiresAt)||reply.expiresAt<=Date.now()+30000||reply.expiresAt>Date.now()+15*60000)return [];
      const servers=reply.iceServers.slice(0,4).filter(s=>s&&typeof s.urls==='string'&&this.endpoint.turnUrls.includes(s.urls)&&
        typeof s.username==='string'&&s.username.length<=256&&typeof s.credential==='string'&&s.credential.length<=256);
      this.ice={servers,expiresAt:reply.expiresAt};return servers;
    }).finally(()=>{if(this.iceRequest===job)this.iceRequest=null;});
    this.iceRequest=job;return job;
  }
  stop(){
    ++this.generation;const ws=this.ws;this.ws=null;
    for(const c of [...this.channels.values()])this.closeChannel(c);
    for(const p of this.pending.values()){clearTimeout(p.timer);p.resolve(null);}this.pending.clear();
    for(const d of this.dials.values())clearTimeout(d.timer);this.dials.clear();this.lookups.clear();
    this.ice=null;this.iceRequest=null;this.nextTry=0;this.state=this.endpoints.length?'idle':'unconfigured';ws?.terminate();
    this.pacer.nextAt=0;
  }
}
module.exports={RelayClient,endpoints};
