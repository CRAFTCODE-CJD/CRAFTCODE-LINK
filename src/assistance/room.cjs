'use strict';
const {createHash,randomUUID}=require('node:crypto');
const {TokenBucket}=require('../core/protocol.cjs');
const {pinContact}=require('./contact.cjs');

const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
const digest=(...fields)=>createHash('sha256').update(fields.join('\n')).digest('hex');
const envelope=['kind','v','scope','op','owner','seq'];
const congested=path=>path.proof.socket.writableLength>128*1024;

// Only the two participants of an admitted contact call can be paired.
// The room roster supplies peer IDs. Display names come from the address book.
function context(s){
  try{
    const info=s.roomInfo(),privacy=s.profile?.privacy;
    if(!info||info.groupVoice||s.strict||s.hidden||s.paused||privacy?.invites===false||
       privacy?.friendRequests===false||info.hostId!=='host'||!['host','guest'].includes(info.role)||
       info.peers?.length!==2||!info.peers.some(p=>p.id==='host'))return null;
    const guest=info.peers.find(p=>p.id!=='host')?.id,hosting=info.role==='host';
    if(typeof guest!=='string'||!/^[A-Za-z0-9_-]{16}$/.test(guest)||info.selfId!==(hosting?'host':guest))return null;
    const peer=hosting?guest:'host',path=s.roomControlRoute(peer);
    if(!path||path.role!==info.role||!path.room||path.room!==s.roomToken())return null;
    const {link,wire,room,role}=path,{id:person,device}=link.card,friend=s.contact(person);
    if(link.assistBoard!==true||wire.destroyed||link.wire!==wire||!uuid(wire.wireId)||
       link.remoteRoom?.inCall!==true||!(link.remoteRoom.until>Date.now())||
       s.roomContacts()[peer]!==person||s.blocked(person)||friend?.state!=='friend'||
       !friend.devices.includes(device)||!friend.name)return null;
    return {link,wire,wireId:wire.wireId,room,role,guest,peer,person,device,name:friend.name};
  }catch{return null;}
}
function same(bound,now){
  return !!bound&&!!now&&Object.keys(now).every(key=>bound[key]===now[key])&&bound.proof.valid();
}

class RoomBoard {
  #service;
  #changed;
  #queued=false;
  #path=null;
  #ticket='';
  #request=null;
  #counters=new WeakMap();
  constructor(service,changed=()=>{}){
    this.#service=service;
    this.#changed=changed;
  }
  #notify(){
    if(this.#queued)return;
    this.#queued=true;
    queueMicrotask(()=>{
      try{this.#changed();}catch{this.clear();}finally{this.#queued=false;}
    });
  }
  #budget(link){
    let b=this.#counters.get(link);
    if(!b){
      b={tx:0,rx:0,incoming:new TokenBucket(3,8),outgoing:new TokenBucket(3,8)};
      this.#counters.set(link,b);
    }
    return b;
  }
  #send(op,{owner,seq}){
    const p=this.#path;
    if(!p||!(op==='cancel'?p.proof.mayNotifyRevocation():p.proof.valid())||
       p.wire.destroyed||p.link.wire!==p.wire||p.wire.wireId!==p.wireId||
       op==='invite'&&p.link.writeBlocked)return false;
    if(congested(p)){
      // The peer may still be waiting for its first document handshake,
      // without a heartbeat. Retain only unsent withdrawals on this path,
      // at most one sequence per owner. Never retain a handle or user data.
      if(op==='cancel'){
        if(!p.withdrawals){
          p.withdrawals=new Map();
          p.proof.socket.on('drain',p.drained);
        }
        p.withdrawals.set(owner,seq);
      }
      return false;
    }
    try{return p.link.send({kind:'assist-board',v:1,scope:p.scope,op,owner,seq})===true;}
    catch{return false;}
  }
  #end(notifyPeer){
    const old=this.#request;
    if(!old)return;
    this.#request=null;
    this.#ticket=randomUUID();
    if(notifyPeer)this.#send('cancel',old);
    old.handle?.dispose();
    this.#notify();
  }
  clear(){
    const p=this.#path;
    if(!p)return;
    this.#end(true);
    this.#path=null;
    this.#ticket='';
    if(p.withdrawals)p.proof.socket.removeListener('drain',p.drained);
    p.wire.removeListener('close',p.closed);
    p.proof.socket.removeListener('close',p.closed);
    this.#notify();
  }
  reconcile(){
    const now=context(this.#service);
    const p=this.#path;
    if(same(p,now)){
      // Recheck the room and identity on drain and on service ticks, since
      // a queue can shrink without triggering a Node drain event.
      if(p.withdrawals&&!congested(p)){
        const pending=p.withdrawals;
        p.withdrawals=null;
        p.proof.socket.removeListener('drain',p.drained);
        for(const [owner,seq] of pending)if(this.#path===p)this.#send('cancel',{owner,seq});
      }
      this.#request?.handle?.state();
      return;
    }
    this.clear();
    if(!now)return;
    const proof=pinContact(this.#service,now.person,now.device,now.link);
    if(!proof)return;
    const scope=digest('LINK assistance board v1',proof.binding,now.wireId,now.guest);
    const closed=()=>{if(this.#path?.closed===closed)this.clear();};
    const drained=()=>{if(this.#path?.closed===closed)this.reconcile();};
    this.#path={...now,scope,proof,closed,drained,withdrawals:null};
    this.#ticket=randomUUID();
    now.wire.once('close',closed);
    proof.socket.once('close',closed);
    this.#notify();
  }
  refresh(){
    this.reconcile();
    if(this.#request?.handle)this.#notify();
  }
  status(){
    this.reconcile();
    const p=this.#path,r=this.#request;
    const state=!p?'unavailable':!r?'idle':r.handle?'open':r.owner===p.role?'outgoing':'incoming';
    return {state,peer:p?.peer??'',name:p?.name??'',ticket:this.#ticket};
  }
  invite(ticket){
    const status=this.status(),p=this.#path;
    if(status.state!=='idle'||ticket!==status.ticket)return false;
    const b=this.#budget(p.link);
    if(!b.outgoing.take()||b.tx===Number.MAX_SAFE_INTEGER)return false;
    const request=this.#request={owner:p.role,seq:++b.tx};
    if(!this.#send('invite',request)){
      if(this.#request===request)this.#request=null;
      return false;
    }
    if(this.#request!==request)return false;
    this.#ticket=randomUUID();
    this.#notify();
    return true;
  }
  cancel(ticket){
    this.reconcile();
    if(!this.#request||this.#ticket!==ticket)return false;
    this.#end(true);
    return true;
  }
  open(ticket,{readLocal,onInvalidate}={}){
    this.reconcile();
    const p=this.#path,r=this.#request;
    if(!p||!r||r.handle||r.opening||this.#ticket!==ticket||
       typeof readLocal!=='function'||typeof onInvalidate!=='function')return null;
    r.opening=true;
    // The local UI ticket, room token and contact identities never leave
    // this process. The document is scoped to this offer on this exact wire.
    const board={link:p.link,tag:digest(p.scope,r.owner,r.seq),
      closed:()=>{if(this.#request===r)this.#end(true);},
      changed:()=>{if(this.#request===r)this.#notify();}};
    let handle;
    try{
      handle=this.#service.assistance.open({peer:p.person,device:p.device,sessionId:p.wireId,
        role:r.owner===p.role?'owner':'helper',board,onInvalidate,
        readLocal:selection=>this.#request===r&&same(p,context(this.#service))?readLocal(selection):null});
    }catch{handle=null;}
    if(!handle||this.#request!==r||!same(p,context(this.#service))){
      handle?.dispose();
      if(this.#request===r)this.#end(true);
      return null;
    }
    r.handle=handle;
    this.#notify();
    return handle;
  }
  receive(link,m){
    if(!m||m.kind!=='assist-board'||m.v!==1||!['invite','cancel'].includes(m.op)||
       !['host','guest'].includes(m.owner)||!Number.isSafeInteger(m.seq)||m.seq<1||
       Object.keys(m).length!==envelope.length||!envelope.every(k=>Object.hasOwn(m,k)))return false;
    this.reconcile();
    const p=this.#path,r=this.#request;
    if(!p||link!==p.link||p.scope!==m.scope)return false;
    if(m.op==='cancel'){
      if(!r||m.owner!==r.owner||m.seq!==r.seq)return false;
      this.#end(false);
      return true;
    }
    const b=this.#budget(link);
    if(m.owner===p.role||m.seq<=b.rx||!b.incoming.take())return false;
    b.rx=m.seq;
    if(r){
      // Simultaneous offers require a new explicit choice on both sides.
      // A newer offer from the same owner also proves our old request
      // is obsolete even if we missed its cancellation.
      if(r.owner===m.owner||!r.handle?.ready())this.#end(true);
      this.#send('cancel',m);
      return false;
    }
    this.#request={owner:m.owner,seq:m.seq};
    this.#ticket=randomUUID();
    this.#notify();
    return true;
  }
}
module.exports={RoomBoard};
