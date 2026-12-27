'use strict';
const {createHash}=require('node:crypto');
const {TokenBucket}=require('../core/protocol.cjs');
const {hex32}=require('./identity.cjs');

const peerId=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{16}$/.test(id);
const maxRaw=30*1024;
const rank=new Map([['lan',0],['dht',1],['relay',2]]);
// LAN exports 32 bytes from TLS. Both DHT and relay use a 64-byte Noise transcript.
function bound(link,state){
  if(state)return link.route===state.route&&link.binding===state.tag;
  if(link.route==='lan')return hex32(link.binding);
  return (link.route==='dht'||link.route==='relay')&&typeof link.binding==='string'&&/^[a-f0-9]{128}$/.test(link.binding);
}
const envelope=['kind','v','room','host','hostDevice','from','to','sender','recipient','binding','seq','data'];
function visible(link){
  return !link.socket.destroyed&&['online','away','busy'].includes(link.contactStatus)&&
    link.remoteRoom?.inCall===true&&link.remoteRoom.until>Date.now()&&performance.now()-link.lastSeen<55000;
}
function jsonObject(raw){
  if(typeof raw!=='string'||raw.length>maxRaw||Buffer.byteLength(raw)>maxRaw)return false;
  try{const o=JSON.parse(raw);return !!o&&typeof o==='object'&&!Array.isArray(o);}catch{return false;}
}
function direction(){
  // Allow the 64 ICE candidates plus the finite request/answer exchange.
  const messages=new TokenBucket(32,80),bytes=new TokenBucket(128*1024,192*1024);
  return {seq:0,take:size=>messages.take()&&bytes.take(size)};
}

// Signalling only. A guest remains admitted by its host wire and independently
// proves the other guest's identity through a live friend link. Never create a
// room wire here: ContactLink.makeWire would replace an existing admission.
class PlayPairs {
  constructor(service){
    this.service=service;
    this.scopes=new Map();
    this.limits=new WeakMap();
    this.admissions=new Map();
  }
  inspect(peer){
    const s=this.service;
    if(!peerId(peer)||s.hidden||s.profile?.privacy?.friendRequests===false||s.profile?.privacy?.invites===false)return null;
    const context=s.roomPeople.context();
    if(!context)return null;
    const {room,guest}=context,self=room.selfId;
    if(room.groupVoice||peer===self||peer===room.hostId||!peerId(self)||!room.peers?.some(p=>p.id===self)||
      !room.peers.some(p=>p.id===peer)||!room.peers.some(p=>p.id===room.hostId))return null;
    const host=s.roomControlRoute(room.hostId);
    if(!host||host.role!=='guest'||!visible(host.link)||!context.links.includes(host.link))return null;
    // RoomPeople publishes this key only after sending our signed introduction.
    // members() only returns verified peer/card/device signatures in this room.
    const tag=guest.room;
    if(host.link.sentRoomPerson!==JSON.stringify([tag,self,s.me.id,s.me.device,s.profile.name]))return null;
    const member=s.roomPeople.members().find(row=>row.peer===peer);
    if(!member)return null;
    const {id:person,device}=member.person,friend=s.contact(person);
    if(person===guest.person||person===s.me.id||s.blocked(person)||friend?.state!=='friend'||!friend.devices.includes(device))return null;
    // Both ends can have simultaneous inbound and outbound connections.
    // The channel binding, unlike insertion order, is shared by the two ends.
    const candidates=s.linksTo(person).filter(l=>l.playPairs===true&&l.card.device===device&&visible(l)&&
      bound(l,this.limits.get(l)));
    candidates.sort((a,b)=>rank.get(a.route)-rank.get(b.route)||(a.binding<b.binding?-1:a.binding>b.binding?1:0));
    const [link]=candidates;
    if(!link||link===host.link)return null;
    return {room:host.room,wire:host.wire,link,route:link.route,binding:link.binding,peer,self,name:friend.name,tag,host:guest.person,hostDevice:guest.device,
      continuity:host.continuity,
      local:s.me.id,localDevice:s.me.device,person,device};
  }
  resolve(peer){
    const next=this.inspect(peer);
    if(!next){this.scopes.delete(peer);return null;}
    const old=this.scopes.get(peer);
    if(old&&Object.keys(next).every(k=>old[k]===next[k]))return old;
    const scope=Object.freeze(next);
    this.scopes.set(peer,scope);
    return scope;
  }
  current(scope){return !!scope&&this.resolve(scope.peer)===scope;}
  // Only an already authenticated pair can be pinned. Keep immutable
  // identity data, never the old peer IDs, link, scope or transport wire.
  // This is a local continuity check, not permission to signal or send input.
  pin(scope){
    if(!this.current(scope)||!scope.continuity)return null;
    this.pruneAdmissions();
    for(const [pin,p] of this.admissions){
      if(p.person===scope.person&&p.device===scope.device&&p.continuity===scope.continuity)return pin;
    }
    const {local:owner,localDevice,person,device,host,hostDevice,tag,continuity}=scope;
    const pin=Object.freeze({});
    this.admissions.set(pin,{owner,localDevice,person,device,host,hostDevice,tag,continuity});
    return pin;
  }
  admitted(pin){
    const p=this.admissions.get(pin),s=this.service;
    if(!p||s.hidden||s.profile?.privacy?.friendRequests===false||s.profile?.privacy?.invites===false||
      !s.playContactCurrent(p)||s.guestAppearance?.room!==p.tag)return false;
    return s.mayRestorePlay({room:s.roomToken(),role:'guest',person:p.host,device:p.hostDevice,continuity:p.continuity});
  }
  matches(pin,scope){
    if(!this.admitted(pin)||!this.current(scope))return false;
    const p=this.admissions.get(pin);
    return scope.continuity===p.continuity&&scope.person===p.person&&scope.device===p.device&&
      scope.local===p.owner&&scope.localDevice===p.localDevice&&scope.host===p.host&&
      scope.hostDevice===p.hostDevice&&scope.tag===p.tag;
  }
  pruneAdmissions(){
    for(const [pin,p] of this.admissions)if(!this.admitted(pin)){
      this.admissions.delete(pin);
      for(const [peer,scope] of this.scopes){
        if(scope.continuity===p.continuity&&scope.person===p.person&&scope.device===p.device)this.scopes.delete(peer);
      }
    }
  }
  reconcile(){
    if(!this.service.guestAppearance)return this.clear();
    for(const peer of this.scopes.keys())this.resolve(peer);
  }
  clear(){this.scopes.clear();this.admissions.clear();}
  list(){
    const room=this.service.roomInfo();
    if(room?.role!=='guest'||room.groupVoice){this.clear();return [];}
    for(const peer of this.scopes.keys())if(!room.peers.some(p=>p.id===peer))this.scopes.delete(peer);
    return room.peers.map(p=>this.resolve(p.id)).filter(Boolean);
  }
  budget(link){
    let state=this.limits.get(link);
    if(!state){
      const binding=createHash('sha256').update('LINK play pair v1\n'+link.route+'\n'+link.binding).digest('hex');
      state={binding,route:link.route,tag:link.binding,tx:direction(),rx:direction()};
      this.limits.set(link,state);
    }
    return state;
  }
  send(scope,raw){
    if(!this.current(scope)||!jsonObject(raw))return false;
    const {link}=scope;
    if(link.writeBlocked||link.socket.writableLength>128*1024)return false;
    const {binding,tx}=this.budget(link);
    const bytes=Buffer.from(raw);
    if(!tx.take(bytes.length)||bytes.toString()!==raw)return false;
    // Base64 bounds the outer ContactLink frame to < 48,000 bytes even if
    // raw signalling contains many escaped characters.
    try{
      return link.send({kind:'play-pair',v:1,room:scope.tag,host:scope.host,hostDevice:scope.hostDevice,
        from:scope.self,to:scope.peer,sender:scope.localDevice,recipient:scope.device,
        binding,seq:++tx.seq,data:bytes.toString('base64')})===true;
    }catch{return false;}
  }
  receive(link,m){
    if(typeof this.onSignal!=='function'||!this.service.links.has(link)||!link.playPairs||!visible(link)||!bound(link,this.limits.get(link))||
      !m||m.kind!=='play-pair'||m.v!==1||Object.keys(m).length!==envelope.length||!envelope.every(k=>Object.hasOwn(m,k))||
      !peerId(m.from)||!Number.isSafeInteger(m.seq)||typeof m.data!=='string'||m.data.length>maxRaw*4/3)return false;
    const {binding,rx}=this.budget(link);
    if(!rx.take(m.data.length*3/4)||m.binding!==binding||m.seq<=rx.seq)return false;
    const scope=this.resolve(m.from);
    if(!scope||scope.link!==link||m.room!==scope.tag||m.host!==scope.host||m.hostDevice!==scope.hostDevice||
      m.to!==scope.self||m.sender!==scope.device||m.recipient!==scope.localDevice)return false;
    const raw=Buffer.from(m.data,'base64').toString('utf8');
    if(Buffer.from(raw).toString('base64')!==m.data||!jsonObject(raw))return false;
    rx.seq=m.seq;
    try{this.onSignal(scope,raw);return true;}catch{return false;}
  }
}
module.exports={PlayPairs};
