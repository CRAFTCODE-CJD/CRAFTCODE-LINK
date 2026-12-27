'use strict';
const {Delegation}=require('./delegation.cjs');
const {encode}=require('./protocol.cjs');

// The creator coordinates ownership over the existing authenticated ordered
// channels. Nothing changes the room roles, the sender of a media track, or
// delegates the creator's privileges. Only a direct pair can exchange input.
class GameOwnership {
  constructor(session,retire){
    this.s=session;this.retire=retire;
    this.continuation=new Delegation(this);
    this.reset();
  }
  clearTable(pause=false){
    this.onTableExit?.(pause);
    this.table=null;this.match='';
    this.onTableChange?.();
  }
  reset(){
    this.continuation.clear();this.clearTable();
    this.authority={};this.owner=null;this.phase='local';this.busy=false;this.recovery=null;
  }
  role(ep){
    if(ep.route.pairId)return this.table?ep.route.role:'viewer';
    if(this.phase==='local'&&!this.busy)return ep.route.role;
    if(this.phase!=='live'||this.owner!==ep)return 'viewer';
    return ep.route.role==='guest'?'host':'guest';
  }
  snapshot(){
    const delegation=this.continuation.snapshot();
    if(delegation)return {phase:this.phase,peer:this.owner?.peer||null,delegation,
      ...(delegation.waiting&&{recoveryPeer:delegation.peer})};
    const leader=this.table?.leader;
    if(this.busy&&this.s.peers.get(leader)?.route.pairId)return {phase:'joined',peer:leader};
    // Identify the room connection to repair without presenting a current
    // game owner. Device and profile pins stay in the main process.
    if(this.phase==='reconnecting'&&this.recovery)
      return {phase:this.phase,peer:null,recoveryPeer:this.recovery.peer};
    return {phase:this.busy?'watch':this.phase,peer:this.owner?.peer||null};
  }
  capture(roomRole){
    if(this.phase==='local'&&roomRole==='host')return this.authority;
    if(this.phase==='live'&&this.owner?.route.role==='guest'&&roomRole==='guest'&&this.s.current(this.owner))
      return this.authority;
    return null;
  }
  send(ep,op,ticket=ep.bid,fields){
    return !!ticket&&this.s.current(ep)&&this.s.send(ep.peer,ep.channel,encode(op,undefined,{ticket,...fields}),false);
  }
  introduce(ep){
    if(!/^[A-Za-z0-9_-]{16}$/.test(ep.peer))return;
    this.match=this.s.uuid();
    for(const member of this.s.peers.values())this.announce(member);
  }
  announce(ep){
    if(this.match&&ep.route.role==='host'&&!ep.route.pairId&&ep.remote){
      // A new match is mandatory for signalling. This optional, separate
      // identifier ties successive introductions to one host decision.
      const series=this.continuation.pin?.series;
      if(series)this.send(ep,'gameSeries',ep.bid,{series,match:this.match});
      this.send(ep,'gameTable',ep.bid,{leader:this.owner.peer,match:this.match});
    }
  }
  advertise(ep,renew=false){
    if(ep.route.pairId)return;
    if(ep.route.role!=='host'||!ep.remote||ep===this.owner)return;
    if(renew||!ep.bid){ep.bid=this.s.uuid();ep.proposed=false;}
    this.send(ep,this.phase==='local'?'gameReady':'gameBusy',ep.bid,{host:ep.epoch,guest:ep.remote});
    this.announce(ep);
    if(!this.continuation.challenge(ep)&&this.recovering(ep))this.send(ep,'gameCheck');
  }
  recovering(ep){
    const who=this.recovery;
    return this.phase==='reconnecting'&&who&&ep.peer===who.peer&&ep.route.role==='host'&&
      ep.route.room===who.room&&ep.route.person===who.person&&ep.route.device===who.device;
  }
  // Retire capture tokens and every turn synchronously. An old open() promise,
  // delayed decision or device shutdown cannot complete a newer transaction.
  invalidate(owner,phase){
    this.continuation.clear();
    this.s.recovery.saved.clear();
    this.s.turns.clearAll();
    this.authority={};this.owner=owner;this.phase=phase;
    this.retiring=true;this.clearTable();this.retire?.();
    this.s.target=null;this.s.sharing=false;this.s.foreground=true;
    for(const ep of this.s.peers.values()){
      ep.request=null;ep.proposed=false;ep.cancelling=false;ep.ticket='';
      if(ep!==owner)ep.bid='';
      this.s.finish(ep,'source');
      if(phase!=='local')this.advertise(ep);
    }
    this.retiring=false;this.s.notify();
  }
  restore(rebind=false){
    this.s.recovery.saved.clear();this.reset();
    for(const ep of this.s.peers.values()){
      ep.proposed=false;ep.bid='';ep.cancelling=false;ep.request=null;ep.ticket='';
      if(ep.route.role==='host'&&ep.remote&&this.s.current(ep)){
        this.advertise(ep);this.s.issueTicket(ep,false);
      }else if(rebind&&ep.route.role==='guest')this.s.discover(ep.peer,ep.channel);
    }
    this.s.notify();
  }
  lost(ep){
    if(ep.route.pairId)return;
    ep.bid='';ep.proposed=false;ep.series=null;
    if(this.continuation.suspend(ep))return;
    if(this.table?.anchor===ep)this.clearTable(true);
    if(this.owner===ep){
      // A broken channel is not evidence that the remote helper released
      // its devices. A fresh channel to the same player may confirm that
      // release, but a prior negative acknowledgement is terminal.
      if(this.phase==='failed'){this.invalidate(null,'failed');return;}
      if(ep.route.role==='host'&&['offering','live','returning'].includes(this.phase)){
        this.recovery={peer:ep.peer,room:ep.route.room,person:ep.route.person,device:ep.route.device};
        this.invalidate(null,'reconnecting');return;
      }
      this.invalidate(null,'releasing');
      this.afterRelease(null,()=>this.restore(true));
    }
    if(ep.route.role==='guest')this.busy=false;
  }
  afterRelease(ep,next,ticket=ep?.bid){
    const tag=this.authority;
    const complete=ok=>{
      if(tag!==this.authority||ep&&!this.s.current(ep))return;
      if(ok){next();return;}
      this.phase='failed';
      if(ep)this.send(ep,'gameFault',ticket);
      else{
        // A rebind may have delivered the creator's release check while
        // the old helper was still exiting. Request a fresh challenge.
        for(const peer of this.s.peers.values())
          if(peer.route.role==='guest'&&!peer.route.pairId)this.s.discover(peer.peer,peer.channel);
      }
      this.s.notify();
    };
    if(!this.s.closing.size)complete(!this.s.uncertain);
    else this.s.whenReleased().then(complete);
  }
  action(ep,op,bid){
    if(!ep||ep.route.pairId||!bid||bid!==ep.bid||!this.s.focused()||!this.s.current(ep))return false;
    const creator=ep.route.role==='host';
    if(op==='gameReturn'){
      if(this.owner!==ep||this.phase!=='live')return false;
      this.release(ep);return true;
    }
    if(this.phase!=='local'||this.busy)return false;
    if(op==='gamePropose'&&!creator&&!ep.proposed&&ep.seatRate.take(this.s.now())){
      if(!this.send(ep,'gameAsk'))return false;
      ep.proposed=true;
    }else if(op==='gameDismiss'&&ep.proposed){
      if(creator)this.advertise(ep,true);
      else{
        if(!this.send(ep,'gameCancel'))return false;
        // A seat probe may already have elicited another gameReady with
        // this ticket. Only a fresh ticket can reopen the proposal.
        ep.cancelledBid=ep.bid;ep.proposed=false;ep.bid='';
      }
    }else if(op==='gameApprove'&&creator&&ep.proposed){
      this.invalidate(ep,'releasing');
      this.afterRelease(ep,()=>{
        this.phase='offering';
        if(!this.send(ep,'gameSwap'))this.restore();
        else this.s.notify();
      });
      return true;
    }else return false;
    this.s.notify();return true;
  }
  release(ep){
    this.invalidate(ep,'returning');
    if(ep.route.role==='host'){
      // The creator may stop accepting input immediately. Reopening its own
      // seats requires the old game host's confirmation that devices closed.
      this.send(ep,'gameRecall');
    }else this.afterRelease(ep,()=>{
      this.send(ep,'gameBack');this.restore();
    });
  }
  receive(ep,m){
    if(ep.route.pairId)return;
    const creator=ep.route.role==='host';
    if(this.continuation.receive(ep,m,creator))return;
    if(!creator&&(m.op==='gameReady'||m.op==='gameBusy')){
      // On a one-sided rebind the creator can answer our fresh probe
      // before another seatHello arrives. The echoed local epoch is mandatory.
      if(ep.remote&&m.host!==ep.remote||m.guest!==ep.epoch||ep.bid===m.ticket||ep.cancelledBid===m.ticket)return;
      if(this.phase==='failed'&&m.op==='gameBusy'){
        // Keep only the epoch-bound challenge. Failed remains terminal.
        ep.remote=m.host;ep.bid=m.ticket;return;
      }
      if(this.phase!=='local')return;
      this.clearTable(m.op==='gameBusy');
      ep.series=null;
      ep.remote=m.host;
      this.busy=m.op==='gameBusy';
      ep.bid=m.ticket;ep.proposed=false;
      if(this.busy){
        this.s.turns.clear(ep);
        this.s.finish(ep,'source',false);
        ep.request=null;ep.ticket='';ep.cancelling=false;
      }
      this.s.notify();return;
    }
    if(!creator&&m.op==='gameSwap'&&this.phase==='local'){
      // A cancellation can cross an approval. Never start a share on receipt.
      if(m.ticket!==ep.bid||!ep.proposed||this.busy){
        if(!ep.bid&&!this.busy)this.send(ep,'gameBack',m.ticket);
        return;
      }
      this.invalidate(ep,'live');
      if(!this.send(ep,'gameLive')){this.restore();return;}
      this.s.issueTicket(ep);return;
    }
    if(m.ticket!==ep.bid)return;
    if(m.op==='gameResume'&&!creator&&this.phase==='local'&&this.busy)m={op:'gameCheck',ticket:m.ticket};
    if(m.op==='gameCheck'&&!creator&&this.phase==='failed'){
      this.send(ep,'gameFault');return;
    }
    if(m.op==='gameCheck'&&!creator&&this.phase==='local'&&this.busy){
      // busy echoes our epoch. Do not acknowledge while any current or
      // retiring device, authority or window is still attached.
      if(!this.s.closing.size&&!this.owner&&!this.table&&!this.s.target&&!this.s.sharing&&
        ![...this.s.peers.values()].some(p=>p.grant))
        this.send(ep,this.s.uncertain?'gameFault':'gameClear');
      return;
    }
    if(this.recovering(ep)||this.continuation.pin?.waiting&&creator&&this.continuation.same(ep)){
      if(m.op==='gameClear')this.restore();
      else if(m.op==='gameFault')this.invalidate(null,'failed');
      return;
    }
    // The creator identifies the current game. This hint alone confers no
    // rights. Each guest still has to verify the other's device and consent.
    if(!creator&&!this.table&&(m.op==='gameSeries'||m.op==='gameTable')&&
      (this.phase==='live'&&this.owner===ep||this.phase==='local'&&this.busy)){
      if(m.op==='gameSeries'){ep.series=m;return;}
      const series=ep.series?.ticket===m.ticket&&ep.series.match===m.match?ep.series.series:null;
      ep.series=null;
      this.table={anchor:ep,leader:m.leader,match:m.match,host:!this.busy,series};
      this.onTableChange?.();return;
    }
    if(creator&&this.phase==='local'){
      if(m.op==='gameAsk'&&!ep.proposed){
        if(!ep.seatRate.take(this.s.now()))this.advertise(ep,true);
        else ep.proposed=true;
      }else if(m.op==='gameCancel'&&ep.proposed)this.advertise(ep,true);
      else return;
      this.s.notify();return;
    }
    if(ep!==this.owner){
      if(!creator&&m.op==='gameFault'&&ep.proposed){
        ep.bid='';ep.proposed=false;this.busy=true;this.s.notify();
      }
      return;
    }
    if(creator&&m.op==='gameLive'&&this.phase==='offering'){
      this.phase='live';
      this.continuation.invite(ep);
      this.introduce(ep);
      this.s.notify();
    }else if(!creator&&m.op==='gameRecall'&&this.phase==='live')this.release(ep);
    else if(creator&&m.op==='gameBack'&&['live','offering','returning'].includes(this.phase)){
      this.invalidate(null,'releasing');this.restore();
    }else if(creator&&m.op==='gameFault'&&['live','returning'].includes(this.phase)){
      this.invalidate(ep,'failed');
    }
  }
}
module.exports={GameOwnership};
