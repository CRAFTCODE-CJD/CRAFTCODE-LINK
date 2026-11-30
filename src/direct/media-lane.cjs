'use strict';
const {createHash,createCipheriv,createDecipheriv,hkdfSync}=require('node:crypto');
const {TokenBucket}=require('../core/protocol.cjs');

// These are encrypted unordered SecretStream messages, never reliable stream
// writes. 1100 + Noise's 24 + UDX's 20 + IPv6/UDP's 48 fits UDX's 1200 baseline.
const PACKET_BYTES=1100,HEADER_BYTES=32,AUTH_BYTES=16,FRAGMENT_BYTES=PACKET_BYTES-HEADER_BYTES-AUTH_BYTES;
const MAX_MEDIA_PAYLOAD=4096,MAGIC=Buffer.from('CLM\x02','binary');
const REPLAY_BITS=1024n,REPLAY_MASK=(1n<<REPLAY_BITS)-1n,MAX_SEQUENCE=(1n<<64n)-1n;
const DEFAULT_LIMITS=Object.freeze({byteRate:4*1024**2,byteBurst:256*1024,
  packetRate:6000,packetBurst:256,inFlight:64,reassemblyBytes:256*1024,
  reassemblyMessages:64,reassemblyTtl:750});
const states=new WeakMap();
const deviceKey=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const wireId=value=>typeof value==='string'&&/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(value);

function supportsMediaLane(socket){
  return !!socket&&socket.noiseStream===socket&&socket.connected===true&&
    !socket.destroyed&&!socket.destroying&&socket.enableSend!==false&&
    Buffer.isBuffer(socket.handshakeHash)&&socket.handshakeHash.length===64&&
    Buffer.isBuffer(socket.remotePublicKey)&&socket.remotePublicKey.length===32&&
    typeof socket.send==='function'&&typeof socket.rawStream?.send==='function'&&
    socket.rawStream.connected===true&&typeof socket.on==='function'&&typeof socket.removeListener==='function';
}

function limitsOf(overrides={}){
  if(!overrides||typeof overrides!=='object'||Array.isArray(overrides))throw Error('Invalid media lane limits');
  const limits={...DEFAULT_LIMITS};
  for(const [key,value] of Object.entries(overrides)){
    // Tests and callers can tighten a budget, never remove its hard bound.
    if(!Object.hasOwn(limits,key)||!Number.isSafeInteger(value)||value<1||value>limits[key])throw Error('Invalid media lane limit');
    limits[key]=value;
  }
  return limits;
}

/**
 * Only the media-room owner creates this lane after admission. authorized must
 * bind the exact live ContactLink, wire object, room and approved device. It is
 * checked again for every operation; a remote datagram cannot create a lane.
 * This module owns no UDP sockets and accepts no addresses or ports.
 */
function createMediaLane({socket,wire,remoteDevice,key,role,authorized,onMessage,onClose=()=>{},limits:overrides}={}){
  if(!supportsMediaLane(socket)||!wire||wire.destroyed||!wireId(wire.wireId)||
    typeof wire.once!=='function'||typeof wire.removeListener!=='function'||
    !deviceKey(remoteDevice)||socket.remotePublicKey.toString('hex')!==remoteDevice||
    !Buffer.isBuffer(key)||key.length!==32||!['host','guest'].includes(role)||
    typeof authorized!=='function'||typeof onMessage!=='function'||typeof onClose!=='function')throw Error('Media lane unavailable');
  let allowed=false;try{allowed=authorized()===true;}catch{}
  if(!allowed)throw Error('Media lane not authorized');
  const limits=limitsOf(overrides),boundWireId=wire.wireId,boundHandshake=Buffer.from(socket.handshakeHash);
  const keyDigest=createHash('sha256').update(key).digest();
  let socketStates=states.get(socket);if(!socketStates){socketStates=new WeakMap();states.set(socket,socketStates);}
  let state=socketStates.get(wire);
  if(state?.active)throw Error('Media lane already active');
  if(state&&Object.keys(limits).some(key=>limits[key]!==state.limits[key]))throw Error('Media lane limits changed');
  if(state&&(state.role!==role||!state.keyDigest.equals(keyDigest)))throw Error('Media lane key changed');
  if(!state){
    state={sequence:0n,highest:0n,replay:0n,active:false,inFlight:0,limits,keyDigest,role,
      txBytes:new TokenBucket(limits.byteRate,limits.byteBurst),rxBytes:new TokenBucket(limits.byteRate,limits.byteBurst),
      txPackets:new TokenBucket(limits.packetRate,limits.packetBurst),rxPackets:new TokenBucket(limits.packetRate,limits.packetBurst)};
    socketStates.set(wire,state);
  }
  state.active=true;
  // Retaining counters and budgets prevents replay or quota resets when a local
  // bridge restarts on the same admitted wire. In-flight sends remain bounded.
  const tag=createHash('sha256').update('CRAFTCODE LINK media lane v2\0').update(boundHandshake).update(boundWireId).digest().subarray(0,16);
  // SecretStream.send's upstream keys use handshakeHash. A Noise transcript
  // digest is channel binding, not a secret. Use our independent random key,
  // exchanged only through admitted reliable Noise/TLS signaling, for AEAD.
  const derive=direction=>Buffer.from(hkdfSync('sha256',key,boundHandshake,
    Buffer.from('CRAFTCODE LINK media lane AEAD v1\0'+boundWireId+'\0'+direction),32));
  const txKey=derive(role),rxKey=derive(role==='host'?'guest':'host');
  const {txBytes,rxBytes,txPackets,rxPackets}=state;
  const pending=new Map();let pendingBytes=0,closed=false;
  const counters={sent:0,received:0,sentBytes:0,receivedBytes:0,dropped:0,replays:0,expired:0,sendErrors:0};
  const drop=()=>{counters.dropped++;return false;};
  function close(){
    if(closed)return;closed=true;state.active=false;clearInterval(timer);
    socket.removeListener('message',receive);socket.removeListener('close',close);socket.removeListener('end',close);
    wire.removeListener('close',close);wire.removeListener('end',close);
    pending.clear();pendingBytes=0;txKey.fill(0);rxKey.fill(0);
    try{onClose();}catch{}
  }
  function live(){
    if(closed)return false;
    let valid=false;
    try{valid=!wire.destroyed&&wire.wireId===boundWireId&&supportsMediaLane(socket)&&
      socket.handshakeHash.equals(boundHandshake)&&socket.remotePublicKey.toString('hex')===remoteDevice&&authorized()===true;}catch{}
    if(!valid)close();return valid;
  }
  function forget(sequence){const entry=pending.get(sequence);if(entry){pendingBytes-=entry.total;pending.delete(sequence);}}
  function sweep(){
    if(!live())return;
    const now=performance.now();
    for(const [sequence,entry] of pending)if(entry.until<=now){forget(sequence);counters.expired++;}
  }
  function markSequence(sequence){
    if(sequence===0n)return false;
    if(sequence>state.highest){
      const delta=sequence-state.highest;
      state.replay=delta>=REPLAY_BITS?1n:((state.replay<<delta)|1n)&REPLAY_MASK;state.highest=sequence;return true;
    }
    const distance=state.highest-sequence;
    if(distance>=REPLAY_BITS)return false;
    const bit=1n<<distance;if(state.replay&bit)return false;state.replay|=bit;return true;
  }
  function receive(packet){
    if(!live())return;
    if(!Buffer.isBuffer(packet)||packet.length<=HEADER_BYTES+AUTH_BYTES||packet.length>PACKET_BYTES||
      !packet.subarray(0,4).equals(MAGIC)||!packet.subarray(4,20).equals(tag))return drop();
    if(!rxPackets.take()||!rxBytes.take(packet.length))return drop();
    const sequence=packet.readBigUInt64BE(20),total=packet.readUInt16BE(28),index=packet[30],count=packet[31];
    if(!total||total>MAX_MEDIA_PAYLOAD||count!==Math.ceil(total/FRAGMENT_BYTES)||index>=count||
      packet.length!==HEADER_BYTES+AUTH_BYTES+Math.min(FRAGMENT_BYTES,total-index*FRAGMENT_BYTES))return drop();
    let plain;
    try{
      const decipher=createDecipheriv('aes-256-gcm',rxKey,nonce(sequence,index));
      decipher.setAAD(packet.subarray(0,HEADER_BYTES));decipher.setAuthTag(packet.subarray(packet.length-AUTH_BYTES));
      plain=Buffer.concat([decipher.update(packet.subarray(HEADER_BYTES,packet.length-AUTH_BYTES)),decipher.final()]);
    }catch{return drop();}
    let entry=pending.get(sequence);
    if(entry&&entry.until<=performance.now()){forget(sequence);counters.expired++;entry=null;}
    if(!entry){
      if(!markSequence(sequence)){counters.replays++;return drop();}
      if(count===1){
        counters.received++;counters.receivedBytes+=total;
        try{onMessage(plain);}catch{close();}
        return;
      }
      if(pending.size>=limits.reassemblyMessages||pendingBytes+total>limits.reassemblyBytes)return drop();
      entry={total,count,mask:0,buffer:Buffer.allocUnsafe(total),until:performance.now()+limits.reassemblyTtl};
      pending.set(sequence,entry);pendingBytes+=total;
    }
    if(entry.total!==total||entry.count!==count)return drop();
    const bit=1<<index;if(entry.mask&bit){counters.replays++;return drop();}
    plain.copy(entry.buffer,index*FRAGMENT_BYTES);entry.mask|=bit;
    if(entry.mask===(1<<count)-1){
      forget(sequence);
      if(!live())return;
      counters.received++;counters.receivedBytes+=total;
      try{onMessage(entry.buffer);}catch{close();}
    }
  }
  function send(payload){
    if(!live()||!Buffer.isBuffer(payload)||!payload.length||payload.length>MAX_MEDIA_PAYLOAD)return drop();
    const count=Math.ceil(payload.length/FRAGMENT_BYTES),cost=payload.length+count*(HEADER_BYTES+AUTH_BYTES);
    if(state.inFlight+count>limits.inFlight||!txPackets.take(count)||!txBytes.take(cost))return drop();
    if(state.sequence===MAX_SEQUENCE){close();return false;}
    const sequence=++state.sequence;
    for(let index=0;index<count;index++){
      const part=payload.subarray(index*FRAGMENT_BYTES,(index+1)*FRAGMENT_BYTES),packet=Buffer.allocUnsafe(HEADER_BYTES+part.length+AUTH_BYTES);
      MAGIC.copy(packet);tag.copy(packet,4);packet.writeBigUInt64BE(sequence,20);packet.writeUInt16BE(payload.length,28);
      packet[30]=index;packet[31]=count;
      const cipher=createCipheriv('aes-256-gcm',txKey,nonce(sequence,index));cipher.setAAD(packet.subarray(0,HEADER_BYTES));
      cipher.update(part).copy(packet,HEADER_BYTES);cipher.final();cipher.getAuthTag().copy(packet,packet.length-AUTH_BYTES);
      state.inFlight++;
      try{
        const result=socket.send(packet);
        if(!result||typeof result.then!=='function'){state.inFlight--;counters.sendErrors++;return drop();}
        Promise.resolve(result).then(ok=>{if(ok===false)counters.sendErrors++;},()=>{counters.sendErrors++;}).finally(()=>{state.inFlight--;});
      }catch{state.inFlight--;counters.sendErrors++;return drop();}
    }
    counters.sent++;counters.sentBytes+=payload.length;return true;
  }
  const timer=setInterval(sweep,Math.min(250,limits.reassemblyTtl));timer.unref?.();
  socket.on('message',receive);socket.once('close',close);socket.once('end',close);wire.once('close',close);wire.once('end',close);
  return {send,close,stats:()=>({...counters,closed,inFlight:state.inFlight,pendingMessages:pending.size,pendingBytes})};
}

function nonce(sequence,index){const value=Buffer.allocUnsafe(12);value.writeBigUInt64BE(sequence);value.writeUInt32BE(index,8);return value;}

module.exports={createMediaLane,supportsMediaLane,MAX_MEDIA_PAYLOAD};
