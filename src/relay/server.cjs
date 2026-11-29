'use strict';
// TLS/WebSocket routing only. Endpoints authenticate and encrypt their payload
// using Noise; this process never obtains a conversation's encryption keys.
const {randomBytes,createHmac}=require('node:crypto');
const WebSocket=require('ws');
const {verify,hex32}=require('../direct/identity.cjs');
const protocol=require('./protocol.cjs');
const opaque=()=>randomBytes(32).toString('base64url');
const local=address=>address==='127.0.0.1'||address==='::1'||address==='::ffff:127.0.0.1';
class Bucket{
  constructor(capacity,rate){this.capacity=capacity;this.rate=rate;this.tokens=capacity;this.time=performance.now();}
  take(size=1){const now=performance.now();this.tokens=Math.min(this.capacity,this.tokens+(now-this.time)*this.rate/1000);this.time=now;if(size>this.tokens)return false;this.tokens-=size;return true;}
}
function createRelay({server,audience,allowInsecureLoopback=false,trustedProxy=false,turn={},limits:overrides={}}){
  if(!server?.on)throw Error('An HTTP(S) server is required');
  const origin=new URL(audience);
  if(origin.pathname!==protocol.CONTROL_PATH||origin.search||origin.hash||origin.username||origin.password||
    origin.protocol!=='wss:'&&!(allowInsecureLoopback&&origin.protocol==='ws:'&&origin.hostname==='127.0.0.1'))throw Error('Invalid relay audience');
  audience=origin.href;
  const limits=protocol.limits(overrides),urls=protocol.turnUrls(turn.urls||[]);
  if(urls.length!==(turn.urls||[]).length)throw Error('Invalid TURN URLs');
  if(urls.length&&(typeof turn.secret!=='string'||Buffer.byteLength(turn.secret)<32))throw Error('TURN shared secret must contain at least 32 bytes');
  const turnTtl=turn.ttlSeconds??600;
  if(!Number.isSafeInteger(turnTtl)||turnTtl<60||turnTtl>900)throw Error('Invalid TURN credential lifetime');
  const control=new WebSocket.Server({noServer:true,maxPayload:limits.controlBytes,perMessageDeflate:false});
  const data=new WebSocket.Server({noServer:true,maxPayload:limits.frameBytes,perMessageDeflate:false});
  const sessions=new Set(),authenticatedDevices=new Map(),devices=new Map(),identities=new Map(),channels=new Map(),tickets=new Map(),ipCounts=new Map(),ipRates=new Map(),connections=new Set();
  const globalBytes=new Bucket(limits.globalByteBurst,limits.globalByteRate);
  if(!server.maxConnections)server.maxConnections=limits.maxClients*3;
  let closed=false,forwardedBytes=0;
  function send(ws,value){
    if(ws.readyState!==WebSocket.OPEN||ws.bufferedAmount>limits.queuedBytes)return false;
    ws.send(JSON.stringify(value),{compress:false});return true;
  }
  const error=(session,code,request,channel)=>send(session.ws,{op:'error',code,...(request?{request}:{}),...(channel?{channel}:{})});
  function announce(session){
    const group=identities.get(session.identity.id)||new Set();
    if(!group.has(session)&&group.size>=limits.maxDevicesPerIdentity)return false;
    session.visible=true;group.add(session);identities.set(session.identity.id,group);devices.set(session.identity.device,session);return true;
  }
  function unannounce(session){
    session.visible=false;
    if(devices.get(session.identity?.device)===session)devices.delete(session.identity.device);
    const group=identities.get(session.identity?.id);group?.delete(session);if(group&&!group.size)identities.delete(session.identity.id);
  }
  function closeChannel(channel,code='CLOSED'){
    if(channels.get(channel.id)!==channel)return;
    channels.delete(channel.id);clearTimeout(channel.timer);
    for(const side of channel.sides){
      if(side.ticket)tickets.delete(side.ticket);
      side.session.channels.delete(channel);
      send(side.session.ws,{op:'closed',channel:channel.id,code,...(side===channel.sides[0]?{request:channel.request}:{})});
      side.ws?.terminate();
    }
  }
  function closeSession(session){
    if(!sessions.has(session))return;
    sessions.delete(session);clearTimeout(session.timer);unannounce(session);
    if(authenticatedDevices.get(session.identity?.device)===session)authenticatedDevices.delete(session.identity.device);
    for(const channel of [...session.channels])closeChannel(channel);
  }
  function parse(raw,binary,max){
    if(binary||raw.length>max)throw Error('Invalid control packet');
    const message=JSON.parse(raw);if(!protocol.record(message))throw Error('Invalid control packet');return message;
  }
  function authenticated(session,message){
    const request=message.request;
    if(message.op==='lookup'){
      if(!protocol.exact(message,['op','request','id'])||!protocol.requestId(request)||!hex32(message.id))throw Error();
      if(!session.visible)return error(session,'HIDDEN',request);
      if(!session.lookups.take())return error(session,'RATE_LIMIT',request);
      const peers=[...(identities.get(message.id)||[])].filter(s=>s.visible).map(s=>s.identity);
      return send(session.ws,{op:'lookup',request,devices:peers});
    }
    if(message.op==='dial'){
      if(!protocol.exact(message,['op','request','device'])||!protocol.requestId(request)||!hex32(message.device))throw Error();
      if(!session.visible)return error(session,'HIDDEN',request);
      if(!session.dials.take())return error(session,'RATE_LIMIT',request);
      const other=devices.get(message.device);
      if(!other?.visible||other===session||other.identity.id===session.identity.id)return error(session,'UNAVAILABLE',request);
      if(channels.size>=limits.maxChannels||[session,other].some(s=>s.channels.size>=limits.maxChannelsPerDevice||[...s.channels].filter(c=>!c.paired).length>=limits.maxPendingPerDevice))return error(session,'BUSY',request);
      if([...session.channels].some(c=>c.request===request||c.sides.some(s=>s.session===other)))return error(session,'BUSY',request);
      const channel={id:opaque(),request,accepted:false,paired:false,sides:[{session},{session:other}]};
      channels.set(channel.id,channel);session.channels.add(channel);other.channels.add(channel);
      channel.timer=setTimeout(()=>closeChannel(channel,'TIMEOUT'),12000);channel.timer.unref();
      if(!send(session.ws,{op:'pending',request,channel:channel.id})||!send(other.ws,{op:'offer',channel:channel.id,peer:session.identity}))closeChannel(channel);
      return;
    }
    if(['accept','reject','cancel'].includes(message.op)){
      if(!protocol.exact(message,['op','channel'])||!protocol.token(message.channel))throw Error();
      const channel=channels.get(message.channel);
      if(!channel||!channel.sides.some(s=>s.session===session))return;
      if(message.op==='cancel')return closeChannel(channel);
      if(channel.sides[1].session!==session||channel.accepted)return;
      if(message.op==='reject'||!session.visible)return closeChannel(channel,'REJECTED');
      channel.accepted=true;
      for(const [i,side] of channel.sides.entries()){
        side.ticket=opaque();tickets.set(side.ticket,{channel,side});
        if(!send(side.session.ws,{op:'ready',channel:channel.id,ticket:side.ticket,peer:channel.sides[1-i].session.identity,initiator:i===0,...(i===0?{request:channel.request}:{})}))return closeChannel(channel);
      }
      return;
    }
    if(message.op==='unregister'||message.op==='resume'){
      if(!protocol.exact(message,['op']))throw Error();
      if(message.op==='unregister'){
        unannounce(session);
        for(const channel of [...session.channels])if(!channel.paired)closeChannel(channel);
      }else{
        const previous=authenticatedDevices.get(session.identity.device);
        if(previous&&previous!==session)return session.ws.terminate();
        if(!announce(session))return session.ws.terminate();
      }
      return;
    }
    if(message.op==='turn'){
      if(!protocol.exact(message,['op','request'])||!protocol.requestId(request))throw Error();
      if(!session.visible&&!session.channels.size)return error(session,'HIDDEN',request);
      if(!urls.length)return error(session,'TURN_UNAVAILABLE',request);
      if(session.turnCredential?.expiresAt-Date.now()>60000)return send(session.ws,{op:'turn',request,...session.turnCredential});
      if(!session.turn.take())return error(session,'RATE_LIMIT',request);
      const expiry=Math.floor(Date.now()/1000)+turnTtl;
      const username=expiry+':'+opaque().slice(0,22);
      const credential=createHmac('sha1',turn.secret).update(username).digest('base64');
      session.turnCredential={expiresAt:expiry*1000,iceServers:urls.map(url=>({urls:url,username,credential}))};
      return send(session.ws,{op:'turn',request,...session.turnCredential});
    }
    throw Error('Unknown operation');
  }
  control.on('connection',ws=>{
    const session={ws,nonce:opaque(),channels:new Set(),visible:false,
      commands:new Bucket(40,8),lookups:new Bucket(24,2),dials:new Bucket(12,1),turn:new Bucket(3,1/60),bytes:new Bucket(limits.byteBurst,limits.byteRate)};
    sessions.add(session);
    session.timer=setTimeout(()=>ws.terminate(),8000);session.timer.unref();
    ws.on('error',()=>{});ws.once('close',()=>closeSession(session));
    send(ws,{op:'challenge',v:protocol.VERSION,nonce:session.nonce,audience});
    ws.on('message',(raw,binary)=>{
      try{
        if(!sessions.has(session))return;
        if(!session.commands.take())return ws.terminate();
        const message=parse(raw,binary,limits.controlBytes);
        if(!session.identity){
          if(!protocol.exact(message,['op','identity','proof'])||message.op!=='register'||!protocol.identity(message.identity)||
            !verify(message.identity.device,protocol.registrationFields(audience,session.nonce,message.identity),message.proof))return ws.terminate();
          session.identity=protocol.publicIdentity(message.identity);session.nonce=null;
          const previous=authenticatedDevices.get(session.identity.device);
          if(previous){closeSession(previous);previous.ws.terminate();}
          if(!announce(session))return ws.terminate();
          authenticatedDevices.set(session.identity.device,session);
          clearTimeout(session.timer);send(ws,{op:'registered',v:protocol.VERSION});
        }else authenticated(session,message);
      }catch{ws.terminate();}
    });
  });
  data.on('connection',ws=>{
    let endpoint;
    const timer=setTimeout(()=>ws.terminate(),8000);timer.unref();
    ws.on('error',()=>{});
    ws.once('close',()=>{clearTimeout(timer);if(endpoint)closeChannel(endpoint.channel);});
    ws.on('message',(raw,binary)=>{
      try{
        if(!endpoint){
          const msg=parse(raw,binary,limits.controlBytes);
          if(!protocol.exact(msg,['op','ticket'])||msg.op!=='attach'||!protocol.token(msg.ticket))return ws.terminate();
          const bound=tickets.get(msg.ticket);
          if(!bound||!channels.has(bound.channel.id)||!sessions.has(bound.side.session))return ws.terminate();
          tickets.delete(msg.ticket);bound.side.ticket=null;bound.side.ws=ws;endpoint=bound;clearTimeout(timer);
          if(bound.channel.sides.every(s=>s.ws?.readyState===WebSocket.OPEN)){
            bound.channel.paired=true;clearTimeout(bound.channel.timer);
            for(const side of bound.channel.sides)if(!send(side.ws,{op:'paired',channel:bound.channel.id}))closeChannel(bound.channel);
          }
          return;
        }
        const {channel,side}=endpoint;
        if(!binary||!channel.paired||!channels.has(channel.id)||!raw.length||raw.length>limits.frameBytes||!side.session.bytes.take(raw.length)||!globalBytes.take(raw.length))return closeChannel(channel,'LIMIT');
        const destination=channel.sides.find(s=>s!==side).ws;
        if(destination.readyState!==WebSocket.OPEN||destination.bufferedAmount+raw.length>limits.queuedBytes)return closeChannel(channel,'BACKPRESSURE');
        forwardedBytes+=raw.length;
        destination.send(raw,{binary:true,compress:false},error=>{if(error)closeChannel(channel);});
      }catch{ws.terminate();}
    });
  });
  function upgrade(req,socket,head){
    const address=req.socket.remoteAddress||'';
    const secure=!!req.socket.encrypted||trustedProxy&&local(address)&&req.headers['x-forwarded-proto']==='https';
    if(closed||!secure&&!(allowInsecureLoopback&&local(address))||req.headers.origin||![protocol.CONTROL_PATH,protocol.DATA_PATH].includes(req.url))return socket.destroy();
    const ip=ipRates.get(address)||{bucket:new Bucket(limits.ipUpgradeBurst,limits.ipUpgradeRate),touched:performance.now()};ip.touched=performance.now();
    if(!ipRates.has(address)&&ipRates.size>=4096)return socket.destroy();ipRates.set(address,ip);
    if(!ip.bucket.take()||connections.size>=limits.maxClients*3||(ipCounts.get(address)||0)>=limits.maxConnectionsPerIp||req.url===protocol.CONTROL_PATH&&sessions.size>=limits.maxClients)return socket.destroy();
    ipCounts.set(address,(ipCounts.get(address)||0)+1);connections.add(socket);
    socket.once('close',()=>{connections.delete(socket);const n=(ipCounts.get(address)||1)-1;if(n)ipCounts.set(address,n);else ipCounts.delete(address);});
    const target=req.url===protocol.CONTROL_PATH?control:data;
    try{target.handleUpgrade(req,socket,head,ws=>{ws.alive=true;ws.on('pong',()=>{ws.alive=true;});target.emit('connection',ws,req);});}
    catch{socket.destroy();}
  }
  server.on('upgrade',upgrade);
  const heartbeat=setInterval(()=>{
    for(const group of [control,data])for(const ws of group.clients){if(!ws.alive){ws.terminate();continue;}ws.alive=false;ws.ping();}
    const now=performance.now();for(const [address,entry] of ipRates)if(!ipCounts.has(address)&&now-entry.touched>60000)ipRates.delete(address);
  },15000);heartbeat.unref();
  return {server,stats:()=>({clients:sessions.size,visible:devices.size,channels:channels.size,connections:connections.size,forwardedBytes}),async close(){
    if(closed)return;closed=true;clearInterval(heartbeat);server.off('upgrade',upgrade);
    for(const channel of [...channels.values()])closeChannel(channel);
    for(const session of [...sessions]){closeSession(session);session.ws.terminate();}
    for(const ws of data.clients)ws.terminate();
    for(const socket of connections)socket.destroy();
    await Promise.all([new Promise(r=>control.close(r)),new Promise(r=>data.close(r))]);
  }};
}
module.exports={createRelay};
