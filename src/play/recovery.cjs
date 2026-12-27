'use strict';
const {encode}=require('./protocol.cjs');

// The direct-room wrapper survives an automatic rejoin for at most two
// minutes. Keep only a description of both parties' prior choice in memory.
// Never store a device, stream, old link, wire, sample or typing permission.
const REJOIN=120000;
class PlayRecovery{
  constructor(session,verify){
    this.s=session;this.verify=verify;
    this.saved=new Set();
  }
  admitted(r){
    if(!r?.continuity||!r.person||!r.device||!this.verify||this.s.uncertain)return false;
    try{return this.verify(r.roomRole?{...r,role:r.roomRole}:r)===true;}catch{return false;}
  }
  valid(r){
    if(!this.admitted(r))return false;
    const game=this.s.game,p=game.continuation.pin;
    if(r.pairId)return !!game.table||game.holdsPair?.(r)===true;
    if(r.delegation)return p?.confirmed&&r.delegation===p.local&&this.s.now()<p.until;
    if(game.phase==='live')return !!p?.confirmed&&p.continuity===r.continuity;
    return game.phase==='local'&&!game.busy;
  }
  matches(a,b){
    return a.room===b.room&&a.continuity===b.continuity&&a.pairId===b.pairId&&(a.roomRole||a.role)===b.role&&a.device===b.device&&a.person===b.person;
  }
  lookup(ep){
    return [...this.saved].find(r=>this.matches(r,ep.route)&&r.role===this.s.game.role(ep)&&
      r.delegation===(ep.route.pairId?undefined:this.s.game.continuation.pin?.local));
  }
  blocked(){return [...this.saved].some(r=>r.active&&r.role==='host');}
  exclusive(){return [...this.saved].some(r=>r.active&&r.role==='host'&&!r.allowed);}
  occupied(slot){return [...this.saved].some(r=>r.allowed&&r.role==='host'&&r.slot===slot);}
  anyHost(){return [...this.saved].some(r=>r.role==='host');}
  snapshot(){
    return [...this.saved].map(({peer,role,slot,active,allowed,last:prior,pairId})=>({peer,role,slot,active,allowed,prior,...(pairId&&{direct:true})}));
  }
  cancel(peer,prior){
    for(const entry of this.saved)if(entry.peer===peer&&entry.last===prior){
      this.saved.delete(entry);this.s.notify();return true;
    }
    return false;
  }
  prune(){
    const n=this.saved.size;
    for(const r of this.saved){
      if(this.s.now()>=r.until||!this.valid(r)||r.role==='host'&&r.target!==this.s.target)this.saved.delete(r);
    }
    return n!==this.saved.size;
  }
  eligible(ep){
    const g=ep.grant;
    const game=this.s.game;
    const direct=ep.route.pairId?!!game.table:game.phase==='local'&&!game.busy||
      game.phase==='live'&&game.owner===ep&&game.continuation.pin?.confirmed;
    return !!direct&&!!ep.rejoin&&(g?g.retain&&g.recover&&g.phase!=='offered':!!ep.allowed);
  }
  save(ep){
    if(!this.eligible(ep)||!this.valid(ep.route)||this.saved.size>=7||this.lookup(ep))return false;
    const {role:roomRole,room,device,person,continuity,pairId}=ep.route,s=this.s,g=ep.grant;
    const role=s.game.role(ep),delegation=pairId?undefined:s.game.continuation.pin?.local;
    if(role==='viewer'||role==='host'&&!s.target)return false;
    // Use one correlation value across repeated drops, even if a reply
    // never arrived. Only the current local ID may cancel or restore UI.
    const last=g?.id||ep.ticket;
    const prior=g?(g.decision||last):(ep.turnDecision||last);
    if(!prior||!last)return false;
    const until=g?.resumeUntil??s.now()+REJOIN;
    if(until<=s.now())return false;
    this.saved.add({room,device,person,continuity,pairId,roomRole,role,delegation,prior,last,peer:ep.peer,until,
      target:role==='host'?s.target:null,active:!!g,allowed:!!ep.allowed,
      slot:g?.slot||ep.turnSlot,mode:g?.mode,textDisabled:!!(g?.text||g?.textDisabled)});
    return true;
  }
  probe(ep){
    if(ep.rejoin||!this.valid(ep.route)||this.s.game.role(ep)!=='guest')return;
    this.prune();
    const prior=this.lookup(ep)?.prior||'';
    this.s.send(ep.peer,ep.channel,encode('resumeHello',undefined,{ticket:ep.ticket,prior}),false);
  }
  // An old grant ID is only a correlation value. Both main processes must
  // have kept their own choice for this same admitted device. A fresh grant
  // starts paused and needs a fresh guest back message and device checks.
  receive(ep,m,host){
    const s=this.s;
    if(ep.rejoin||!ep.ticket||m.ticket!==ep.ticket||!ep.commands||!ep.xbox||!this.valid(ep.route)||
        s.game.role(ep)!==(host?'host':'guest')||m.op!==(host?'resumeHello':'resumeAck'))return;
    this.prune();
    const r=this.lookup(ep);
    if(r)this.saved.delete(r);
    ep.rejoin=true;
    const match=r&&r.prior===m.prior&&!ep.grant&&(!host||s.target===r.target)&&
      (!r.active||![...s.peers.values()].some(p=>p.grant))&&
      (host||r.active===!!m.grant);
    if(match){
      if(r.allowed){
        ep.returnedFrom={peer:r.peer,prior:r.last};
        ep.allowed=true;ep.turnSlot=r.slot;ep.turnDecision=r.active?undefined:r.prior;
        ep.turnTarget=host?s.target:null;ep.pass='';ep.turnState=r.active?'held':'';
      }
      if(r.active){
        ep.grant={id:host?s.uuid():m.grant,mode:r.mode,slot:r.slot,commands:true,text:false,
          textDisabled:r.textDisabled,sharedTurn:r.allowed,phase:'paused',cause:'network',round:1,
          until:r.until,resumeUntil:r.until,resumedFrom:r.last,resumedPeer:r.peer,decision:r.prior,recover:true,retain:true,realtime:true};
      }
    }
    if(host){
      const packet=encode('resumeAck',match&&r.active?ep.grant.id:undefined,{ticket:m.ticket,prior:match?r.prior:''});
      if(!s.send(ep.peer,ep.channel,packet,false))return s.drop(ep.peer,ep.channel);
    }else if(!match&&m.grant){
      // A local cancellation can cross a resume response in flight.
      s.send(ep.peer,ep.channel,encode('stop',m.grant),false);
    }
    s.notify(!host&&r?.active&&!match?'disconnected':'');
  }
}
module.exports={PlayRecovery,REJOIN};
