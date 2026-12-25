'use strict';

const {randomUUID}=require('node:crypto');
const {SUPPORTED_VERSION,parseLegacy,legacyUpdateRefusal,legacyRefusalFrames,Rate}=require('./protocol.cjs');

// Only a short-lived "offer yourself" hint remains in this legacy-facing
// facade. It never creates a grant, seat or device.
const ASK=30000;

function sameRoute(a,b){
  return !!a&&!!b&&a.room===b.room&&a.link===b.link&&a.wire===b.wire&&a.role===b.role&&a.device===b.link.card?.device&&a.person===b.link.card?.id;
}

// A fresh endpoint belongs to one authenticated route. RP-07 cutover:
// remote control is provided exclusively by transport-v2 + DeviceHost. This
// class keeps roster/ask/sharing state for the existing UI and rejects every
// incoming or local legacy v1 control attempt with a typed update refusal.
class PlaySession {
  constructor({route,send,changed,now=()=>performance.now(),uuid=randomUUID,focused=()=>true,diag=null}){
    Object.assign(this,{route,send,changed,now,uuid,focused,diag});
    this.peers=new Map();this.target=null;this.sharing=false;this.foreground=true;
    this.protocol=SUPPORTED_VERSION;this.legacyInput=false;
  }
  emitDiag(kind,data){
    if(typeof this.diag!=='function')return;
    try{this.diag(kind,data);}catch{/* Diagnostics never affect control flow. */}
  }
  bind(peer,channel){
    this.drop(peer);
    const selected=this.route(peer);
    if(!selected?.room||!selected.wire||!selected.link||!['host','guest'].includes(selected.role)||!channel||this.peers.size>=7)return false;
    const route={...selected,device:selected.link.card?.device,person:selected.link.card?.id};
    const now=this.now();
    this.peers.set(peer,{peer,channel,route,grant:null,askedAt:0,updateRequired:false,rate:new Rate(130,100,now),asks:new Rate(0.5,2,now)});
    this.notify();
    return true;
  }
  drop(peer,channel){
    const ep=this.peers.get(peer);
    if(!ep||(channel!==undefined&&ep.channel!==channel))return;
    this.peers.delete(peer);
    this.notify();
  }
  current(ep){
    return this.peers.get(ep.peer)===ep&&sameRoute(ep.route,this.route(ep.peer));
  }
  notify(reason='',remote=false){
    const peers=[];
    for(const ep of this.peers.values()){
      peers.push({peer:ep.peer,channel:ep.channel,phase:'watch',grant:'',mode:'',slot:0,
        responseMs:null,retain:false,round:0,cause:'',recoveryMs:0,offerMs:0,
        askMs:ep.askedAt&&this.now()-ep.askedAt<ASK?Math.max(0,Math.ceil(ASK-(this.now()-ep.askedAt))):0,
        updateRequired:!!ep.updateRequired});
    }
    this.changed({peers,sharing:this.sharing,reason,remote,protocol:this.protocol,legacyInput:false});
  }
  select(target){
    if(this.target===target)return;
    const from=this.target?'active':'idle';
    this.target=target;this.sharing=!!target;this.foreground=true;
    this.emitDiag('session',{from,to:target?'active':'idle'});
    this.notify();
  }
  hostState(sharing,foreground){
    if(!this.target||this.sharing===sharing&&this.foreground===foreground)return;
    this.sharing=sharing;this.foreground=foreground;
    this.notify();
  }
  // Guest self-offer hint only. No grant, seat, device or permission exists.
  ask(peer){
    const ep=peer!==undefined?this.peers.get(peer):[...this.peers.values()].find(e=>e.route.role==='guest');
    if(!ep||ep.route.role!=='guest'||!this.current(ep)||!ep.asks?.take(this.now()))return false;
    const hint=JSON.stringify({v:1,op:'ask',grant:this.uuid()});
    return this.send(ep.peer,ep.channel,hint,false);
  }
  // Any legacy v1 offer/accept/input operation is refused with explicit
  // UPDATE_REQUIRED. There is no fallback backend and no device is opened.
  offer(peer,channel,mode,slot){
    return legacyUpdateRefusal({peer:typeof peer==='string'?peer.slice(0,128):'',mode:typeof mode==='string'?mode.slice(0,32):'',slot:Number.isInteger(slot)?slot:0});
  }
  accept(){return false;}
  sample(){return false;}
  stop(){return false;}
  stopAll(){/* No grants or devices exist in the cutover facade. */}
  close(){
    for(const ep of this.peers.values())ep.grant=null;
    this.peers.clear();
    if(this.target)this.emitDiag('session',{from:'active',to:'idle'});
    this.target=null;this.sharing=false;this.foreground=true;this.notify();
  }
  // Legacy v1 peers are never granted input. An old host's offer receives
  // only the compatible ended/unsupported + stop refusal; any input frame is
  // discarded and the local UI receives the typed update notice.
  receive(peer,channel,data,fast){
    const ep=this.peers.get(peer);
    if(!ep||ep.channel!==channel)return;
    if(!this.current(ep)){this.drop(peer,channel);return;}
    const now=this.now();
    if(!ep.rate.take(now))return;
    const m=parseLegacy(data);
    if(!m)return;
    const host=ep.route.role==='host';
    if(m.op==='ask'&&host){
      if(ep.asks?.take(now)){ep.askedAt=now;this.notify();}
      return;
    }
    if(m.op==='offer'&&!host){
      ep.updateRequired=true;ep.askedAt=0;
      const frames=legacyRefusalFrames(m.grant);
      for(const frame of frames)this.send(ep.peer,ep.channel,frame,false);
      this.emitDiag('legacy',{peer:ep.peer,op:'offer',mode:'update_required'});
      this.notify('update',true);
      return;
    }
    // Never apply v1 state/edge/quick/accept/start/ready frames. If a legacy
    // grant id is present, repeat the bounded stop refusal once per peer.
    if(!ep.updateRequired&&typeof m.grant==='string'){
      ep.updateRequired=true;
      const frames=legacyRefusalFrames(m.grant);
      for(const frame of frames)this.send(ep.peer,ep.channel,frame,false);
      this.emitDiag('legacy',{peer:ep.peer,op:m.op.slice(0,32),mode:'update_required'});
      this.notify('update',true);
    }
  }
  poll(){
    const now=this.now();
    for(const ep of this.peers.values()){
      if(!this.current(ep)){this.drop(ep.peer);continue;}
      if(ep.askedAt&&now-ep.askedAt>=ASK){ep.askedAt=0;this.notify();}
    }
  }
}
module.exports={PlaySession};
