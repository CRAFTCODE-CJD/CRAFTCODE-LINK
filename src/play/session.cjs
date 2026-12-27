'use strict';

const {PlayRecovery,REJOIN}=require('./recovery.cjs');
const {SharedTurns}=require('./turns.cjs');
const {GameOwnership}=require('./ownership.cjs');
const {randomUUID}=require('node:crypto');
const {assignment,grantable,decode,encode,input,heldState,keyInput,Rate,knownReason}=require('./protocol.cjs');

// Allow time to select and check a controller without extending the active lease.
const openingTime=g=>g.mode==='xbox'?18000:START;
const WAIT=40000, START=12000, LIVE=350;
const TYPE_RATE=15, TYPE_BURST=4;
// Ordered packets can arrive together after a short network stall. Allow
// only the extra characters that could have been typed during one lease.
const TYPE_RECEIVE_BURST=TYPE_BURST+Math.floor(TYPE_RATE*LIVE/1000);
function sameRoute(a,b){
  return !!a&&!!b&&a.continuity===b.continuity&&a.pairId===b.pairId&&a.room===b.room&&a.link===b.link&&a.wire===b.wire&&a.role===b.role&&a.device===b.link.card?.device&&a.person===b.link.card?.id;
}

// A fresh endpoint object belongs to one pair of authenticated RTC channels.
// Grants never migrate to another connection, even with the same profile.
class PlaySession {
  constructor({route,send,changed,open,openPower,retire,delivery,pointer,mayRestore,now=()=>performance.now(),uuid=randomUUID,focused=()=>true}){
    Object.assign(this,{route,send,changed,open,openPower,now,uuid,focused,delivery,pointer});
    this.game=new GameOwnership(this,retire);
    this.turns=new SharedTurns(this);
    this.recovery=new PlayRecovery(this,mayRestore);
    this.closing=new Set();this.uncertain=false;
    this.peers=new Map();this.target=null;this.sharing=false;this.foreground=true;
  }
  trackClose(done,signal){
    const checked=Promise.resolve(done).then(value=>value===true,()=>false);
    // Do not wait on a different player's live device, only on devices
    // whose input has already been revoked and whose helpers are exiting.
    const closing=()=>this.closing.add(checked);
    if(signal.aborted)closing();
    else signal.addEventListener('abort',closing,{once:true});
    checked.then(ok=>{
      signal.removeEventListener('abort',closing);
      this.closing.delete(checked);
      if(!ok){this.uncertain=true;this.stopAll('device');this.notify('device');}
    });
  }
  // Only wait on revoked helpers. Their own watchdogs bound this wait.
  // A repeated room reset must not forget a release still in progress.
  async whenReleased(){
    const results=await Promise.all([...this.closing]);
    return !this.uncertain&&results.every(Boolean);
  }
  bind(peer,channel){
    this.drop(peer);
    const selected=this.route(peer);
    if(!selected?.room||!selected.wire||!selected.link||!['host','guest'].includes(selected.role)||!channel||this.peers.size>=7)return false;
    const route={...selected,device:selected.link.card?.device,person:selected.link.card?.id};
    const now=this.now();
    this.peers.set(peer,{peer,channel,route,grant:null,rate:new Rate(130,100,now),offers:new Rate(0.5,2,now),
      seatRate:new Rate(2,5,now),epoch:this.uuid(),remote:'',ticket:'',request:null});
    this.notify();
    return true;
  }
  drop(peer,channel){
    const ep=this.peers.get(peer);
    if(!ep||(channel!==undefined&&ep.channel!==channel))return;
    const saved=this.recovery.save(ep);
    this.peers.delete(peer);
    this.finish(ep,saved?'':'disconnected',false);
    this.game.lost(ep);
    this.notify();
  }
  current(ep){
    return this.peers.get(ep.peer)===ep&&sameRoute(ep.route,this.route(ep.peer));
  }
  // Only an original room host may offer a timed legacy turn. A direct or
  // delegated guest rejects it, so do not reserve a place during discovery.
  needsTicket(ep){
    return !ep.ticket&&(!!ep.route.pairId||this.game.phase!=='local');
  }
  notify(reason='',remote=false){
    this.turns.publish();
    const peers=[];
    for(const ep of this.peers.values()){
      const g=ep.grant;
      peers.push({direct:!!ep.route.pairId,peer:ep.peer,channel:ep.channel,gameRole:this.game.role(ep),bid:ep.bid||'',proposed:!!ep.proposed,
        phase:g?.phase||'watch',grant:g?.id||'',mode:g?.mode||'',slot:g?.slot||0,
        responseMs:g?.phase==='active'&&Number.isFinite(g.response)?Math.round(g.response):null,
        ...(ep.xbox&&{xbox:true}),
        ...((this.recovery.eligible(ep)||this.game.continuation.canHold(ep))&&{resumable:true}),
        ...(g?.resumedFrom&&{resumedFrom:g.resumedFrom}),
        ...(ep.turns&&{turns:true}),...(ep.allowed&&{allowed:true}),
        ...(ep.allowed&&ep.turnTarget&&{turnSlot:ep.turnSlot}),
        ...(g?.sharedTurn&&{sharedTurn:true}),...(ep.allowed&&!ep.turnTarget&&ep.pass&&{pass:ep.pass,turnSlot:ep.turnSlot}),
        ...(g?.mode==='xbox'&&g.device&&{xboxIndex:g.device.xboxIndex}),
        ...(g?.keysForPad&&{keysForPad:true}),
        ...((g?g.commands:ep.commands)&&{commands:true}),
        ...(g?.text&&{text:true}),...(g?.textBlocked&&{textBlocked:true}),...(g?.textDisabled&&{textDisabled:true}),
        retain:!!g?.retain,round:g?.round||0,cause:g?.cause||'',
        recoveryMs:g?.cause==='network'?Math.max(0,Math.ceil(g.until-this.now())):0,
        seatPending:this.game.role(ep)==='host'&&this.needsTicket(ep),
        seatRequests:!!ep.ticket&&!ep.cancelling,request:ep.request&&{...ep.request},
        offerMs:g?.phase==='offered'?(Number.isFinite(g.until)?Math.max(0,Math.ceil(g.until-this.now())):null):0});
    }
    this.changed({peers,recovering:this.recovery.snapshot(),game:this.game.snapshot(),sharing:this.sharing,reason,remote});
  }
  select(target){
    if(this.target===target)return;
    this.recovery.saved.clear();
    this.turns.clearAll();
    for(const ep of this.peers.values()){
      // Requests can be made before the first window has been selected.
      if(this.target&&ep.request)this.issueTicket(ep);
      this.finish(ep,'source');
    }
    this.target=target;this.sharing=!!target;this.foreground=true;
    this.notify();
  }

  cancelRepairs(g){
    clearTimeout(g.repairTimer);g.repairTimer=null;
    g.pending?.clear();
  }
  // A reserved seat can survive a pause, typing never does. Even a resume
  // on the same connection starts a device without the text capability.
  disableText(g){
    if(g.text){g.text=false;g.addressBar=false;g.textBlocked=false;g.textDisabled=true;}
  }

  // A paused turn reserves only the seat, on the same authenticated
  // link and the same game window. No helper or held button survives.
  detach(g){
    this.disableText(g);
    const device=g.device,controller=g.controller;
    g.controller=g.device=null;g.buttons=0;g.response=null;g.replied=null;g.sent?.clear();g.backups?.clear();this.cancelRepairs(g);
    controller?.abort();device?.close();
  }
  // Brief jitter on the *same* authenticated route can reserve a seat,
  // never an input device. A dropped route always destroys the grant.
  expired(ep){
    const g=ep.grant;
    // Both sides have consented by "starting". A delayed ready or a lost
    // first heartbeat must detach the device just like an in-game stall.
    // Opening the helper ("waiting") and the recovery deadline stay final.
    if(!g?.recover||!g.retain||!['starting','active'].includes(g.phase)||!this.current(ep))return this.finish(ep,'timeout');
    if(this.game.role(ep)==='host')return this.hold(ep,true);
    this.disableText(g);this.cancelRepairs(g);
    g.phase='paused';g.cause='await';g.until=this.now()+(ep.rejoin?REJOIN:START);
    if(!this.sendTo(ep,'stall',{round:g.round||0}))this.finish(ep,'disconnected',false);
    else this.notify();
  }
  hold(ep,network=false,confirmedRound=null){
    const g=ep.grant;
    if(!g||this.game.role(ep)!=='host')return;
    if(!this.current(ep))return this.drop(ep.peer);
    if(g.phase==='offered'){
      if(!this.sharing)this.finish(ep,'source');
      return;
    }
    if(!g.retain)return this.finish(ep,this.sharing?'focus':'source');
    if(g.phase==='paused'&&g.cause==='network'&&confirmedRound!==g.round)return;
    const cause=network?'network':!this.sharing?'screen':!this.foreground?'host':'guest';
    if(g.phase==='paused'&&g.cause===cause)return;
    this.detach(g);
    g.phase='paused';g.until=network?this.now()+(ep.rejoin?REJOIN:START):Infinity;g.cause=cause;g.round=(g.round||0)+1;
    if(!this.sendTo(ep,'pause',{round:g.round,cause}))this.finish(ep,'disconnected',false);
    else this.notify();
  }
  hostState(sharing,foreground){
    if(!this.target||this.sharing===sharing&&this.foreground===foreground)return;
    this.sharing=sharing;this.foreground=foreground;
    for(const ep of this.peers.values()){
      const g=ep.grant;
      if(!g||this.game.role(ep)!=='host')continue;
      if(!sharing||g.phase==='paused'||(!foreground&&['waiting','starting','active'].includes(g.phase)))this.hold(ep);
    }
    this.notify();
  }
  away(peer,id){
    const ep=this.peers.get(peer),g=ep?.grant;
    if(!g||g.id!==id||this.game.role(ep)!=='guest'||g.phase==='offered')return false;
    if(!g.retain){this.finish(ep,'focus');return false;}
    if(g.phase==='paused')return true;
    this.disableText(g);this.cancelRepairs(g);
    g.phase='paused';g.cause='away';g.until=Infinity;
    if(!this.sendTo(ep,'away')){this.finish(ep,'disconnected',false);return false;}
    this.notify();return true;
  }
  back(peer,id,round){
    const ep=this.peers.get(peer),g=ep?.grant;
    if(!g||g.id!==id||!g.retain||this.game.role(ep)!=='guest'||g.phase!=='paused'||
      !['guest','network'].includes(g.cause)||this.now()>=g.until||round!==g.round||!this.current(ep)||!this.focused())return false;
    g.phase='waiting';g.cause='';g.until=this.now()+openingTime(g);
    if(!this.sendTo(ep,'back',{round})){this.finish(ep,'disconnected',false);return false;}
    this.notify();return true;
  }
  sendTo(ep,op,fields,fast=false){
    if(!ep.grant||!this.current(ep))return false;
    return this.send(ep.peer,ep.channel,encode(op,ep.grant.id,fields),fast);
  }
  finish(ep,reason,signal=true,remote=false){
    const g=ep.grant;
    if(!g)return;
    if(!remote&&reason==='disconnected'&&this.peers.get(ep.peer)===ep&&this.recovery.eligible(ep)&&this.recovery.valid(ep.route))
      return this.drop(ep.peer,ep.channel);
    ep.grant=null;
    if(g.sharedTurn&&reason!=='stopped')this.turns.clear(ep,!!reason);
    try{this.detach(g);}finally{
      if(g.power){
        // Revoke first. The service only receives a positive release after
        // all native devices attest they are neutral and no slot remains.
        const power=g.power;g.power=null;
        const finishing=this.whenReleased().then(ok=>power.finish(ok)).catch(()=>false);
        this.closing.add(finishing);
        finishing.then(()=>this.closing.delete(finishing));
      }
      if(signal&&this.current(ep)){
        // Older playtest clients ignore the optional detail and receive
        // the original stop packet. Both operations can only end this grant.
        if(knownReason(reason))this.send(ep.peer,ep.channel,encode('ended',g.id,{reason}),false);
        this.send(ep.peer,ep.channel,encode(reason==='declined'?'decline':'stop',g.id),false);
      }
      if(!this.game.retiring&&this.game.role(ep)==='host'&&ep.remote&&this.current(ep))this.issueTicket(ep,false);
      if(this.game.role(ep)==='guest')ep.ticket='';
      this.notify(reason,remote);
    }
  }
  stop(peer,grant,reason='stopped'){
    if(this.recovery.cancel(peer,grant))return;
    // A revoke click can cross a new roster and the acknowledgment of
    // the replacement seat. Match both old fields, never a slot or name.
    if(grant)for(const current of this.peers.values()){
      const g=current.grant,from=current.returnedFrom;
      const same=g?.resumedFrom===grant&&g.resumedPeer===peer;
      if(!same&&!(from?.prior===grant&&from.peer===peer))continue;
      if(current.allowed)this.turns.clear(current,this.game.role(current)==='host');
      if(g)this.finish(current,reason);
      else this.notify();
      return;
    }
    const ep=this.peers.get(peer);
    if(ep?.grant&&ep.grant.id===grant)this.finish(ep,reason);
  }
  stopAll(reason='stopped'){
    const shared=this.turns.any()||this.recovery.saved.size>0;
    this.recovery.saved.clear();
    this.turns.clearAll();
    for(const ep of this.peers.values()){
      if(ep.request&&this.game.role(ep)==='host')this.issueTicket(ep);
      this.finish(ep,reason);
    }
    if(shared)this.notify();
  }
  close(){
    this.stopAll('closed');this.peers.clear();this.game.reset();this.target=null;this.sharing=false;this.foreground=true;this.notify();
  }
  discover(peer,channel){
    const ep=this.peers.get(peer);
    if(!ep||ep.channel!==channel||ep.ticket||ep.grant||!this.current(ep))return false;
    const op=ep.route.role==='guest'?'seatProbe':'seatHello';
    return this.send(peer,channel,encode(op,undefined,{epoch:ep.epoch}),false);
  }
  issueTicket(ep,notify=true){
    ep.request=null;
    ep.ticket=this.uuid();
    this.sendTicket(ep);
    if(notify)this.notify();
  }
  sendTicket(ep){
    const packet=encode('seatTicket',undefined,{ticket:ep.ticket,host:ep.epoch,guest:ep.remote});
    if(!this.current(ep)||!this.send(ep.peer,ep.channel,packet,false))ep.ticket='';
  }
  remoteEpoch(ep,epoch){
    if(ep.remote===epoch)return;
    const wasBound=!!ep.remote;
    const saved=wasBound&&this.recovery.save(ep);
    ep.rejoin=false;
    this.turns.clear(ep);ep.turns=false;
    ep.remote='';ep.ticket='';ep.cancelling=false;ep.request=null;ep.commands=false;ep.xbox=false;
    if(wasBound){this.finish(ep,saved?'':'disconnected',false);this.game.lost(ep);}
    ep.remote=epoch;
    this.notify();
  }
  // An old peer may have sent a timed offer before capabilities arrived.
  // Wait until that turn ends to change the invitation format.
  handshake(ep,epoch){
    const same=ep.remote===epoch;
    this.remoteEpoch(ep,epoch);
    if(ep.route.role==='host')this.game.advertise(ep);
    // When only the creator rebinds, its fresh hello is the sole prompt
    // for the original game host to announce its epoch during suspension.
    else if(!same&&this.game.continuation.pin?.waiting)this.discover(ep.peer,ep.channel);
    if(ep.grant||this.game.role(ep)==='viewer')return;
    if(this.game.role(ep)==='host'){
      if(ep.ticket)this.sendTicket(ep);
      else this.issueTicket(ep);
    }else if(!same||!ep.ticket)this.discover(ep.peer,ep.channel);
  }
  requestSeat(peer,channel,mode,slot){
    const ep=this.peers.get(peer);
    if(!ep||ep.channel!==channel||this.game.role(ep)!=='guest'||!ep.ticket||ep.allowed||ep.cancelling||ep.request||ep.grant||
       !assignment(mode,slot)||!this.current(ep)||!this.focused()||!ep.seatRate.take(this.now()))return false;
    if(!this.send(peer,channel,encode('seatRequest',undefined,{ticket:ep.ticket,mode,slot}),false))return false;
    ep.request={id:ep.ticket,mode,slot};
    this.notify();return true;
  }
  dismissSeat(peer,channel,id){
    const ep=this.peers.get(peer);
    if(!ep||ep.channel!==channel||!ep.request||ep.request.id!==id||!this.current(ep))return false;
    if(this.game.role(ep)==='host')this.issueTicket(ep);
    else{
      if(!this.send(peer,channel,encode('seatCancel',undefined,{ticket:id}),false))return false;
      ep.request=null;ep.cancelling=true;this.notify();
    }
    return true;
  }
  offer(peer,channel,mode,slot,request,text=false,xbox=false,addressBar=false){
    const ep=this.peers.get(peer);
    if(!ep||ep.channel!==channel||!this.current(ep)||this.game.role(ep)!=='host'||!this.target||!this.sharing||this.uncertain||
       (mode==='xbox')!==xbox||xbox&&(!ep.xbox||!ep.ticket)||this.needsTicket(ep)||!grantable(mode,slot)||ep.grant||request!==ep.request?.id||
       typeof addressBar!=='boolean'||addressBar&&!text||
       typeof text!=='boolean'||text&&(mode!=='both'||!ep.commands||!ep.ticket))return false;
    if(this.recovery.anyHost())return false;
    for(const other of this.peers.values())if(other.grant||other.allowed)return false;
    // Both clients must support revocable, untimed invitations. Older peers
    // keep the original deadline. Neither path activates a device on offer.
    const ticket=ep.ticket;
    ep.grant={id:this.uuid(),mode,slot,text,addressBar,commands:!!ep.commands,phase:'offered',until:ticket?Infinity:this.now()+WAIT};
    ep.request=null;
    if(!this.sendTo(ep,ticket?'seatOffer':'offer',ticket?{ticket,mode,slot,...(text&&{text:true})}:{mode,slot})){this.finish(ep,'disconnected',false);return false;}
    this.notify();return true;
  }
  accept(peer,grant,text=false,xbox=false){
    const ep=this.peers.get(peer),g=ep?.grant;
    if(!g||g.id!==grant||this.game.role(ep)!=='guest'||g.phase!=='offered'||this.now()>=g.until||
       !this.focused()||!this.current(ep)||(g.text===true)!==text||(g.mode==='xbox')!==xbox)return false;
    g.phase='waiting';g.until=this.now()+openingTime(g);
    if(!this.sendTo(ep,'accept',xbox?{xbox:true}:text?{text:true}:{})){this.finish(ep,'disconnected',false);return false;}
    this.notify();return true;
  }
  async prepare(ep,g){
    g.phase='waiting';g.cause='';g.until=this.now()+openingTime(g);
    if(g.retain&&(!this.sharing||!this.foreground))return this.hold(ep);
    const controller=g.controller=new AbortController();
    this.notify();
    const target=this.target;
    let device;
    try{
      // Another seat can be revoked while a previous helper is exiting.
      // Recheck the live set after every wait and after native startup.
      while(this.closing.size){
        await Promise.all([...this.closing]);
        if(g.controller!==controller||ep.grant!==g)return;
      }
      if(this.uncertain||this.game.role(ep)!=='host'||!this.current(ep)||this.now()>=g.until||
         !target||this.target!==target||!this.sharing)return this.finish(ep,'device');
      if(g.mode==='xbox'&&this.openPower){
        // Only a live, accepted system-pad grant reaches this point.
        // Retain the power lease across Alt+Tab, never the input device.
        const power=g.power??=this.openPower();
        const ready=await power.ready;
        if(g.controller!==controller||ep.grant!==g)return;
        if(!ready||!power.healthy()||this.uncertain||this.game.role(ep)!=='host'||
           !this.current(ep)||this.now()>=g.until||target!==this.target||
           !this.sharing||!this.foreground)return this.finish(ep,'xbox-unavailable');
      }
      device=await this.open({trackClose:p=>this.trackClose(p,controller.signal),target,mode:g.mode,slot:g.slot,signal:controller.signal,
        ...(g.mode==='xbox'&&{xbox:true}),
        ...(g.text&&g.addressBar&&{addressBar:true}),
        ...(g.text&&{text:true,textStatus:blocked=>{
          if(g.controller!==controller||ep.grant!==g||!g.text||g.phase!=='active'||!this.current(ep)||
            typeof blocked!=='boolean'||!!g.textBlocked===blocked)return;
          g.textBlocked=blocked;
          this.sendTo(ep,'textStatus',{round:g.round||0,blocked});this.notify();
        }}),
        lost:reason=>{
          if(ep.grant!==g||g.controller!==controller)return;
          if(reason==='timeout')return this.expired(ep);
          if(reason==='focus'&&g.retain){
            this.hostState(this.sharing,false);
            if(g.phase!=='paused')this.hold(ep);
          }else this.finish(ep,reason||'device');
        }});
      while(g.controller===controller&&this.closing.size)await Promise.all([...this.closing]);
      if(g.controller!==controller){device?.close();return;}
      if(!device||!target||this.target!==target||!this.current(ep)||this.now()>=g.until||ep.grant!==g){
        device?.close();if(ep.grant===g)this.finish(ep,'device');return;
      }
      if(!this.sharing||!this.foreground){
        device.close();return this.hold(ep);
      }
      if(g.mode==='xbox'&&(!Number.isInteger(device.xboxIndex)||device.xboxIndex<0||device.xboxIndex>3)){
        device.close();this.finish(ep,'device');return;
      }
      g.device=device;g.phase='starting';g.until=this.now()+1000;
      g.seq=g.edge=g.buttons=0;g.tick??=0;g.firstTick=g.tick+1;g.sent=new Map();g.actions=new Rate(48,24,this.now());
      g.backups=new Set();
      if(!this.sendTo(ep,'start'))this.finish(ep,'disconnected');
      else this.notify();
    }catch{if(ep.grant===g&&g.controller===controller)this.finish(ep,'device');}
  }
  pulse(ep,g){
    const now=this.now();
    for(const [tick,at] of g.sent)if(now-at>=LIVE){g.sent.delete(tick);g.backups.delete(tick);}
    g.lastPulse=now;g.sent.set(++g.tick,now);
    // A missing heartbeat must not stall newer ticks behind SCTP retries.
    // The guest echoes only a tick issued by this host in the current turn.
    const sent=g.realtime?this.sendTo(ep,'beat',{tick:g.tick,round:g.round||0,edge:g.edge},true):
      this.sendTo(ep,'pulse',{tick:g.tick});
    if(!sent)return this.finish(ep,'disconnected');
    // If the echo has stopped advancing, duplicate only this fresh beat
    // on ordered SCTP. No input, new tick or extension of the host lease.
    if(g.realtime&&this.recovery.eligible(ep)&&now-g.lastEcho>=110&&now-g.lastBackup>=110){
      g.lastBackup=now;g.backups.add(g.tick);
      this.sendTo(ep,'backupBeat',{tick:g.tick,round:g.round||0,edge:g.edge});
    }
  }
  // A scheduler hitch can delay *both* SCTP lanes on the viewer. If
  // all releases were acknowledged, give the next beat a short chance
  // to arrive before asking the host to tear down a neutral device.
  // Never send input after LIVE. The host and native deadlines stand.
  idleGuest(ep,g,now){
    return g.phase==='active'&&g.realtime&&g.neutral&&!g.text&&!g.pending?.size&&now-g.until<180&&
      this.game.role(ep)==='guest'&&this.recovery.eligible(ep)&&this.focused();
  }
  receive(peer,channel,data,fast){
    const ep=this.peers.get(peer);
    if(!ep||ep.channel!==channel)return;
    if(!this.current(ep)){this.drop(peer,channel);return;}
    const now=this.now(),g=ep.grant;
    if(!ep.rate.take(now)){this.finish(ep,'rate');return;}
    const m=decode(data,fast);
    if(!m)return;
    const host=this.game.role(ep)==='host';
    // Either end may rebind independently as ICE reconnects. Both announce
    // fresh epochs. Duplicates are idempotent on this ordered channel.
    if(m.op===(ep.route.role==='host'?'seatProbe':'seatHello')){this.handshake(ep,m.epoch);return;}
    if(m.op.startsWith('game'))return this.game.receive(ep,m);
    if(this.game.role(ep)==='viewer')return;
    if(m.op==='resumeHello'||m.op==='resumeAck')return this.recovery.receive(ep,m,host);
    if(m.op.startsWith('turn'))return this.turns.receive(ep,m,host);
    // Key capability is an optional, authenticated ticket exchange. A
    // legacy peer ignores it and continues to use unmodified game frames.
    // Pair-scoped capabilities do not install a device or grant a seat.
    if(m.op==='xboxHello'){
      if(g||ep.xbox||!ep.commands||m.ticket!==ep.ticket||m.host!==(host?ep.epoch:ep.remote)||m.guest!==(host?ep.remote:ep.epoch))return;
      ep.xbox=true;
      if(!host){
        this.send(peer,channel,encode('xboxHello',undefined,{ticket:m.ticket,host:m.host,guest:m.guest}),false);
        // Keep the capability exchange ahead of any restored grant.
        this.recovery.probe(ep);
      }
      this.notify();return;
    }
    if(m.op==='keyHello'){
      if(g||ep.commands||m.ticket!==ep.ticket||m.host!==(host?ep.epoch:ep.remote)||m.guest!==(host?ep.remote:ep.epoch))return;
      ep.commands=true;
      if(!host)this.send(peer,channel,encode('turnHello',undefined,{ticket:m.ticket,host:m.host,guest:m.guest}),false);
      if(host)for(const op of ['keyHello','xboxHello'])this.send(peer,channel,encode(op,undefined,{ticket:m.ticket,host:m.host,guest:m.guest}),false);
      this.notify();return;
    }
    if(!host&&m.op==='seatTicket'&&!g){
      if(m.guest!==ep.epoch||ep.remote&&m.host!==ep.remote||m.ticket===ep.ticket)return;
      ep.remote=m.host;
      ep.ticket=m.ticket;ep.request=null;ep.cancelling=false;
      if(!ep.commands)this.send(peer,channel,encode('keyHello',undefined,{ticket:m.ticket,host:m.host,guest:m.guest}),false);
      // Keyboard support belongs to the channel, but turn capability
      // is directional. The other end can now be the game host.
      if(ep.commands)this.send(peer,channel,encode('turnHello',undefined,{ticket:m.ticket,host:m.host,guest:m.guest}),false);
      if(ep.commands&&ep.xbox)this.recovery.probe(ep);
      this.notify();return;
    }
    if(host&&m.op==='seatRequest'&&!ep.allowed&&ep.ticket===m.ticket&&!g&&!ep.request){
      if(!ep.seatRate.take(now)){this.issueTicket(ep);return;}
      ep.request={id:m.ticket,mode:m.mode,slot:m.slot};
      this.notify();return;
    }
    if(host&&m.op==='seatCancel'&&ep.request?.id===m.ticket){this.issueTicket(ep);return;}
    if((m.op==='offer'||m.op==='seatOffer')&&!host&&!g){
      const modern=m.op==='seatOffer';
      if(modern?ep.ticket!==m.ticket:!!ep.route.pairId||this.game.phase!=='local')return;
      // An explicit cancellation can cross a counteroffer in flight. Acknowledge
      // the offer as declined so the host frees the slot and rotates the ticket.
      // Only a reply to our own request is exempt from the invitation limit.
      if(ep.allowed||ep.cancelling||(!(modern&&ep.request)&&!ep.offers.take(now))||m.mode==='xbox'&&(!modern||!ep.xbox)||!grantable(m.mode,m.slot)||m.text&&!ep.commands){
        this.send(peer,channel,encode('decline',m.grant),false);return;
      }
      // Explain the counteroffer using only the guest's own request. The
      // host cannot pick a physical device or enable the local mapping.
      const keysForPad=modern&&ep.request?.mode==='pad'&&m.mode==='actions';
      ep.request=null;ep.cancelling=false;
      ep.grant={id:m.grant,mode:m.mode,slot:m.slot,phase:'offered',keysForPad,commands:!!ep.commands,text:m.text===true,until:modern?Infinity:now+WAIT};
      // An older client ignores retain. It still gets the original
      // stop-on-blur behavior and only the ordered button channel.
      this.sendTo(ep,'retain');
      this.sendTo(ep,'realtime');
      this.sendTo(ep,'recover');
      this.notify();return;
    }
    if(!g||m.grant!==g.id)return;
    if(m.op==='ended'||m.op==='stop'||m.op==='decline'){
      this.finish(ep,m.op==='ended'?m.reason:m.op==='stop'?'stopped':'declined',false,true);return;
    }
    if(now>=g.until&&!((m.op==='beat'||m.op==='backupBeat')&&this.idleGuest(ep,g,now))){
      this.expired(ep);
      // A host pause can itself be the first message after the deadline.
      // Consume it even if our local watchdog also just requested a pause.
      if(host||ep.grant!==g||g.cause!=='await'||m.op!=='pause')return;
    }
    if(m.op==='recover'&&g.retain&&!g.recover&&(host?g.phase==='offered'&&g.realtime:['offered','waiting','starting'].includes(g.phase))){
      g.recover=true;
      if(host)this.sendTo(ep,'recover');
      return;
    }
    // A guest may accept before the host's ordered capability replies
    // arrive. These replies precede start and cannot grant input.
    if(m.op==='retain'&&!g.retain&&(g.phase==='offered'||!host&&g.phase==='waiting')){
      g.retain=true;
      if(host)this.sendTo(ep,'retain');
      this.notify();return;
    }
    if(host){
      if(m.op==='realtime'&&g.retain&&g.phase==='offered'){g.realtime=true;return;}
      if(m.op==='stall'&&g.recover&&g.phase==='active'&&m.round===(g.round||0))return this.hold(ep,true);
      if(m.op==='away'&&g.retain&&g.phase!=='offered')return this.hold(ep);
      // A late 'away' alone must not extend a network timeout. Only a
      // reply to this exact pause round can reserve the now empty seat.
      if(m.op==='confirmAway'&&g.recover&&g.retain&&g.phase==='paused'&&
         g.cause==='network'&&m.round===g.round)return this.hold(ep,false,m.round);
      if(m.op==='back'&&ep.rejoin&&g.retain&&g.phase==='paused'&&g.cause==='network'&&g.round===m.round&&(!this.sharing||!this.foreground))
        return this.hold(ep,false,g.round);
      if(m.op==='back'&&g.retain&&g.phase==='paused'&&['guest','network'].includes(g.cause)&&g.round===m.round&&
         (g.cause==='network'||this.sharing&&this.foreground))
        return this.prepare(ep,g);
      if(m.op==='accept'&&g.phase==='offered'&&g.text===(m.text===true)&&(g.mode==='xbox')===(m.xbox===true))return this.prepare(ep,g);
      if(m.op==='ready'&&g.phase==='starting'){
        g.phase='active';delete g.resumeUntil;g.lastEcho=g.lastBackup=now;g.until=now+LIVE;this.pulse(ep,g);this.notify();return;
      }
      if(m.op==='key'){
        if(!g.commands||g.phase!=='active'||!this.sharing||!this.foreground||m.round!==(g.round||0)||
           m.seq<=(g.keySeq||0)||m.tick<g.firstTick||!g.sent.has(m.tick)||now-g.sent.get(m.tick)>=LIVE||
           !keyInput(m.state,g.mode,g.text))return;
        g.keySeq=m.seq;
        if(!this.keyRate(g,m.state,now,true))return;
        try{
          const sent=g.device.key(m.state);
          if(sent!==true&&sent!==null)this.finish(ep,'device');
        }catch{this.finish(ep,'device');}
        return;
      }
      const backup=m.op==='backupState',snapshot=m.op==='state'||backup;
      if(g.phase!=='active'||!snapshot&&m.op!=='edge'&&m.op!=='quick')return;
      if(!input(m.state,g.mode)||m.seq<=g.seq||m.tick<g.firstTick||m.tick>g.tick)return;
      m.state=heldState(m.state,g.text);
      // Only a requested, still-live echo can use the ordered lane. It may
      // never change a button, skip a transition or open a second lease.
      if(backup&&(!g.realtime||!g.backups.has(m.tick)||m.state[0]!==g.buttons||
         !this.recovery.eligible(ep)))return;
      // Every new system device must first receive an ordered neutral snapshot.
      if(g.mode==='xbox'&&!g.seq&&(snapshot||m.state.some(value=>value!==0)))return;
      if(!g.sent.has(m.tick)||now-g.sent.get(m.tick)>=LIVE){
        this.delivery?.('expired');
        // A retransmitted ordered press may expire just before its release.
        // Never replay it, skip it or mistake the release for a forged gap.
        // Only the next expected edge from this round can pause the seat.
        if(g.recover&&m.op==='edge'&&m.edge===g.edge+1)this.hold(ep,true);
        return;
      }
      // Fast snapshots may overtake a reliable button edge. Wait for the
      // ordered transition so a short click cannot be lost or replayed.
      // A low-latency duplicate can beat a retransmission on the
      // ordered lane. Never jump a missing edge or apply it twice.
      if(m.op==='quick'&&(!g.retain||m.edge!==g.edge+1))return;
      if(m.op==='edge'||m.op==='quick'){
        if(m.edge!==g.edge+1||!g.actions.take(now)){this.finish(ep,'sequence');return;}
        g.edge=m.edge;
      }else if(m.edge!==g.edge){this.delivery?.('outOfOrder');return;}
      if(m.op==='state'&&(m.state[0]&~(g.buttons||0)))return;
      if(g.backups.size)for(const tick of g.backups)if(tick<=m.tick)g.backups.delete(tick);
      // Time from our local heartbeat to its first valid echo includes
      // the guest sample interval. It is not network RTT or video delay.
      if(m.tick>(g.replied??0)){
        g.lastEcho=g.sent.get(m.tick);
        const elapsed=Math.max(0,now-g.lastEcho);
        g.response=g.response==null?elapsed:g.response*.8+elapsed*.2;
        g.replied=m.tick;
        if(!this.nextQuality||now>=this.nextQuality){
          this.nextQuality=now+2000;this.notify();
        }
      }
      g.buttons=m.state[0];g.seq=m.seq;g.until=now+LIVE;
      try{
        const written=g.device.write(m.state);
        if(written===null)return; // Draining a native stop reason, no more input applied.
        if(!written)return this.finish(ep,'device');
      }catch{return this.finish(ep,'device');}
      if(ep.grant===g&&g.phase==='active'&&(g.mode==='both'||g.mode==='pointer')){
        try{this.pointer?.(ep,g,m.state);}catch{} // Rendering cannot interrupt the input lease.
      }
      // Acknowledge a real transition immediately. Healthy paths can then
      // cancel the repair before the next periodic heartbeat.
      if(!snapshot&&g.realtime&&ep.grant===g&&g.phase==='active')this.pulse(ep,g);
      return;
    }
    if(m.op==='textStatus'&&g.text&&g.phase==='active'&&m.round===(g.round||0)&&!!g.textBlocked!==m.blocked){
      g.textBlocked=m.blocked;this.notify();return;
    }
    if(m.op==='pause'&&g.retain&&g.phase!=='offered'&&m.round>(g.round||0)){
      this.disableText(g);this.cancelRepairs(g);
      if(m.cause==='network'&&!g.recover)return this.finish(ep,'timeout');
      const pendingAway=m.cause==='network'&&g.phase==='paused'&&g.cause==='away';
      g.phase='paused';g.until=m.cause==='network'?now+(ep.rejoin?REJOIN:START):Infinity;g.cause=m.cause;g.round=m.round;
      if(pendingAway&&!this.sendTo(ep,'confirmAway',{round:m.round}))return this.finish(ep,'disconnected',false);
      this.notify();return;
    }
    if(!this.focused()){this.away(peer,g.id);return;}
    if(m.op==='start'&&g.phase==='waiting'){
      g.phase='starting';g.seq=g.tick=g.edge=g.buttons=g.backupTick=g.answerBefore=0;g.until=now+LIVE;
      g.pending=new Map();g.realtime=false;g.neutral=false;
      g.motion??=new Rate(88,10,now);
      if(!this.sendTo(ep,'ready'))this.finish(ep,'disconnected');else this.notify();
    }else if((m.op==='pulse'||m.op==='beat'||m.op==='backupBeat')&&['starting','active'].includes(g.phase)){
      if(m.op!=='pulse'){
        if(!g.retain||m.round!==(g.round||0)||m.edge>g.edge)return;
        if(m.op==='backupBeat'){
          if(!this.recovery.eligible(ep))return;
          // The fast beat can arrive first even when *outgoing* state
          // reports are blocked. Only arm the next live UI sample, never
          // retransmit cached buttons or refresh a deadline on a duplicate.
          if(m.tick>(g.backupTick||0)){
            g.backupTick=m.tick;g.answerBefore=now+110;
          }
        }
        if(m.tick<=g.tick)return;
        g.realtime=true;
        for(const edge of g.pending.keys())if(edge<=m.edge)g.pending.delete(edge);
        if(!g.pending.size)this.cancelRepairs(g);
      }else if(g.realtime||m.tick<=g.tick)return;
      g.tick=m.tick;g.until=now+LIVE;
      if(g.phase==='starting'){g.phase='active';delete g.resumeUntil;this.notify();}
    }
  }
  keyRate(g,state,now,receiving=false){
    if(state[0]===4096)return (g.scrollRate??=new Rate(15,4,now)).take(now);
    if(state[0]===1024)return (g.escapeRate??=new Rate(3,1,now)).take(now);
    return (g.typeRate??=new Rate(TYPE_RATE,receiving?TYPE_RECEIVE_BURST:TYPE_BURST,now)).take(now);
  }
  // A discrete key is never included in a heartbeat, motion snapshot or
  // repair. A stalled lane must not insert old characters after recovery.
  key(peer,grant,state,round){
    const ep=this.peers.get(peer),g=ep?.grant,now=this.now();
    if(!g?.commands||g.id!==grant||g.phase!=='active'||round!==(g.round||0)||!g.tick||
       this.game.role(ep)!=='guest'||!keyInput(state,g.mode,g.text))return false;
    if(!this.current(ep)){this.drop(peer);return false;}
    if(now>=g.until){this.expired(ep);return false;}
    if(!this.focused()){this.away(peer,g.id);return false;}
    if(!this.keyRate(g,state,now))return false;
    g.keySeq=(g.keySeq||0)+1;
    if(this.sendTo(ep,'key',{state,seq:g.keySeq,tick:g.tick,round}))return true;
    this.finish(ep,'disconnected');return false;
  }
  // Invoked only by the local guest UI while the live host video has focus.
  sample(peer,grant,state,round=0){
    const ep=this.peers.get(peer),g=ep?.grant;
    if(!g||g.id!==grant||g.phase!=='active'||round!==(g.round||0)||this.game.role(ep)!=='guest'||!input(state,g.mode))return;
    state=heldState(state,g.text);
    const now=this.now(),neutral=g.mode==='xbox'?state.every(v=>v===0):state[0]===0;
    if(now>=g.until){
      if(!neutral||!this.idleGuest(ep,g,now))this.expired(ep);
      return;
    }
    if(!this.current(ep)){this.drop(peer);return;}
    if(!this.focused()){this.away(peer,g.id);return;}
    if(!g.tick)return;
    const initial=g.mode==='xbox'&&!g.seq;
    if(initial&&state.some(value=>value!==0))return;
    const edge=initial||state[0]!==g.buttons;
    // Share one local allowance between motion and button changes.
    // Never queue a position behind another or skip a button transition.
    // Leave headroom for 28 quick packets and control traffic (130/s limit).
    if(g.realtime&&!g.motion.take(this.now())){
      if(!edge)return;
      // Urgent button events may borrow the next motion slot, never
      // exceed the separate receiver-side action rate.
      g.motion.tokens=Math.max(-2,g.motion.tokens-1);
    }
    g.neutral=neutral;
    if(edge){g.edge++;g.buttons=state[0];}
    const fields={state,seq:++g.seq,edge:g.edge,tick:g.tick};
    if(edge&&g.retain&&(g.expedite??=new Rate(28,10,this.now())).take(this.now()))
      this.sendTo(ep,'quick',fields,true);
    if(edge&&g.realtime){
      // A quick copy and the reliable packet may share a single UDP datagram.
      // Keep a small window for retries on a later tick, with original age.
      if(g.pending.size>=6)g.pending.delete(g.pending.keys().next().value);
      const at=this.now();
      g.pending.set(g.edge,{fields,at,next:at+18,tries:0});
      // One wake-up per burst. Re-enter the normal focus, grant, freshness
      // and rate checks rather than sending from a timer with captured input.
      if(!g.repairTimer){
        g.repairTimer=setTimeout(()=>{
          g.repairTimer=null;
          this.poll();
        },19);
        g.repairTimer.unref();
      }
    }
    const answer=!edge&&g.realtime&&now<g.answerBefore&&(g.expedite??=new Rate(28,10,now)).take(now);
    g.answerBefore=0;
    if(!this.sendTo(ep,edge?'edge':'state',fields,!edge))this.finish(ep,'disconnected');
    else if(answer&&ep.grant===g)this.sendTo(ep,'backupState',{...fields,tick:g.backupTick});
  }
  poll(){
    this.game.continuation.expire();
    if(this.recovery.saved.size){
      const expired=[...this.recovery.saved].some(r=>this.now()>=r.until);
      if(this.recovery.prune())this.notify(expired?'timeout':'disconnected');
    }
    const now=this.now();
    for(const ep of this.peers.values()){
      if(!this.current(ep)){this.drop(ep.peer);continue;}
      const g=ep.grant;
      if(!g)continue;
      if(g.power&&!g.power.healthy()){this.finish(ep,'xbox-unavailable');continue;}
      if(now>=g.until){
        if(!this.idleGuest(ep,g,now))this.expired(ep);
        continue;
      }
      if(this.game.role(ep)==='guest'&&g.phase!=='offered'&&!this.focused()){this.away(ep.peer,g.id);continue;}
      if(g.phase!=='active')continue;
      if(this.game.role(ep)==='host'){
        if(now-g.lastPulse>=(g.realtime?35:80))this.pulse(ep,g);
      }else if(g.realtime){
        for(const [edge,entry] of g.pending){
          if(now-entry.at>=140||entry.tries>=2){g.pending.delete(edge);continue;}
          if(now>=entry.next&&g.expedite.take(now)){
            this.delivery?.('retries');
            this.sendTo(ep,'quick',entry.fields,true);
            entry.tries++;entry.next=now+35;
          }
        }
      }
    }
  }
}
module.exports={PlaySession};
