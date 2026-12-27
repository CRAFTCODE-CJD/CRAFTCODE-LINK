'use strict';
const {REJOIN}=require('./recovery.cjs');

// Delegation belongs to one game in a direct room. The room creator and
// the game host each need their own live admission and prior decision.
// A repair can neither select a capture target nor grant a player input.
class Delegation {
  constructor(game){this.game=game;this.s=game.s;this.clear();}
  clear(){this.pin=null;}
  snapshot(){
    const pin=this.pin;
    if(!pin?.confirmed)return null;
    return {id:pin.local,peer:pin.peer,host:pin.role==='guest',waiting:pin.waiting};
  }
  pinOwner(ep,id,confirmed){
    const {role,room,person,device,continuity}=ep.route;
    if(this.game.owner!==ep||this.game.phase!=='live'||!this.s.current(ep)||
        !this.s.recovery.admitted(ep.route))return false;
    this.pin={role,room,person,device,continuity,id,local:this.s.uuid(),peer:ep.peer,
      confirmed,waiting:false,until:Infinity};
    return true;
  }
  invite(ep){
    const id=this.s.uuid();
    if(this.pinOwner(ep,id,false)){
      this.pin.series=this.s.uuid();
      this.game.send(ep,'gameCarry',ep.bid,{prior:id});
    }
  }
  same(ep){
    const p=this.pin,r=ep?.route;
    return !!p&&!!r&&!r.pairId&&r.room===p.room&&r.role===p.role&&r.continuity===p.continuity&&
      r.person===p.person&&r.device===p.device;
  }
  valid(){
    const p=this.pin;
    return !!p?.confirmed&&this.s.now()<p.until&&this.s.recovery.admitted(p);
  }
  canHold(ep){
    return this.game.owner===ep&&this.game.phase==='live'&&this.same(ep)&&this.valid();
  }
  suspend(ep){
    if(!this.canHold(ep))return false;
    const g=this.game,p=this.pin;
    p.waiting=true;p.challenge=p.pending=p.accepted='';p.until=this.s.now()+REJOIN;
    g.owner=null;g.phase='reconnecting';g.busy=false;
    g.recovery={peer:ep.peer,room:p.room,person:p.person,device:p.device};
    // Retire every transport. Only the same delegation may introduce
    // the previous players again, after both devices confirm their seats.
    g.clearTable(true);
    for(const member of this.s.peers.values()){
      if(member!==ep&&!member.route.pairId)g.advertise(member,true);
    }
    this.s.notify();
    return true;
  }
  challenge(ep){
    if(!this.pin?.waiting||!this.same(ep)||!this.valid())return false;
    this.pin.challenge=ep.bid;
    // A recovering room can assign a new peer ID to the same admission.
    // Use this endpoint for release checks if the reservation times out.
    if(this.game.recovery)this.game.recovery.peer=ep.peer;
    this.game.send(ep,'gameResume',ep.bid,{prior:this.pin.id});
    return true;
  }
  bind(ep){
    const p=this.pin,g=this.game;
    p.waiting=false;p.peer=ep.peer;p.until=Infinity;
    g.phase='live';g.owner=ep;g.recovery=null;g.busy=false;
    // The new channel must prove capabilities and the old seat separately.
    ep.rejoin=false;ep.commands=false;ep.turns=false;ep.xbox=false;
    ep.ticket='';ep.request=null;ep.proposed=false;ep.cancelling=false;
    this.s.notify();
  }
  expire(){
    const p=this.pin,g=this.game;
    if(!p?.waiting||this.valid())return;
    if(p.role==='host'){
      // Never hand the creator the former host's devices on a timeout.
      // Keep the normal release check until a verified peer answers.
      this.clear();g.invalidate(null,'reconnecting');
    }else this.retire(null);
  }
  retire(ep){
    const g=this.game,ticket=ep?.bid;
    g.recovery=null;g.invalidate(null,'releasing');
    g.afterRelease(ep,()=>{
      if(ep)g.send(ep,'gameClear',ticket);
      g.restore(true);
    },ticket);
  }
  receive(ep,m,creator){
    const g=this.game,p=this.pin;
    if(m.op==='gameCarry'){
      if(!creator&&!p&&ep.bid===m.ticket&&this.pinOwner(ep,m.prior,true)){
        g.send(ep,'gameCarried',ep.bid,{prior:m.prior});this.s.notify();
      }
      return true;
    }
    if(m.op==='gameCarried'){
      if(creator&&g.owner===ep&&g.phase==='live'&&ep.bid===m.ticket&&this.same(ep)&&
         p.id===m.prior&&!p.confirmed){
        p.confirmed=true;
        if(ep.commands&&ep.xbox&&ep.ticket)this.s.recovery.probe(ep);
        this.s.notify();
      }
      return true;
    }
    if(!p?.waiting||!this.same(ep))return false;
    if(!creator&&m.op==='gameBusy'){
      if((!ep.remote||m.host===ep.remote)&&m.guest===ep.epoch&&m.ticket!==ep.cancelledBid){
        ep.remote=m.host;ep.bid=m.ticket;
      }
      return true;
    }
    if(m.ticket!==ep.bid||!this.s.current(ep))return false;
    if(!creator&&m.op==='gameCheck'){
      this.retire(ep);return true;
    }
    if(!['gameResume','gameResumed','gameResumeReady'].includes(m.op))return false;
    if(m.prior!==p.id||!this.valid())return true;
    if(!creator&&m.op==='gameResume'){
      // A late close receipt cannot confirm a different rebind.
      const bid=ep.bid,epoch=ep.remote;
      if(p.pending===bid)return true;
      p.pending=bid;
      const complete=ok=>{
        if(this.pin!==p||!p.waiting||p.pending!==bid||ep.bid!==bid||ep.remote!==epoch||!this.s.current(ep))return;
        if(!ok||this.s.uncertain){
          g.send(ep,'gameFault');g.invalidate(null,'failed');return;
        }
        if(!this.valid())return;
        p.accepted=bid;
        g.send(ep,'gameResumed',bid,{prior:p.id});
      };
      if(this.s.closing.size)this.s.whenReleased().then(complete);
      else complete(!this.s.uncertain);
    }else if(creator&&m.op==='gameResumed'&&p.challenge===ep.bid){
      if(!g.send(ep,'gameResumeReady',ep.bid,{prior:p.id}))return true;
      this.bind(ep);g.introduce(ep);
    }else if(!creator&&m.op==='gameResumeReady'&&p.accepted===ep.bid){
      this.bind(ep);this.s.issueTicket(ep);
    }
    return true;
  }
}
module.exports={Delegation};
