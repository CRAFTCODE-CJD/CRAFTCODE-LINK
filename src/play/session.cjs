'use strict';

const {randomUUID}=require('node:crypto');
const {assignment,decode,encode,input,Rate,knownReason}=require('./protocol.cjs');

// Allow time to select and check a controller without extending the active lease.
const WAIT=40000, START=12000, LIVE=350;
function sameRoute(a,b){
  return !!a&&!!b&&a.room===b.room&&a.link===b.link&&a.wire===b.wire&&a.role===b.role&&a.device===b.link.card?.device&&a.person===b.link.card?.id;
}

// A fresh endpoint object belongs to one pair of authenticated RTC channels.
// Grants never migrate to another connection, even with the same profile.
class PlaySession {
  constructor({route,send,changed,open,now=()=>performance.now(),uuid=randomUUID,focused=()=>true}){
    Object.assign(this,{route,send,changed,open,now,uuid,focused});
    this.peers=new Map();this.target=null;this.sharing=false;this.foreground=true;
  }
  bind(peer,channel){
    this.drop(peer);
    const selected=this.route(peer);
    if(!selected?.room||!selected.wire||!selected.link||!['host','guest'].includes(selected.role)||!channel||this.peers.size>=7)return false;
    const route={...selected,device:selected.link.card?.device,person:selected.link.card?.id};
    const now=this.now();
    this.peers.set(peer,{peer,channel,route,grant:null,rate:new Rate(130,100,now),offers:new Rate(0.5,2,now)});
    this.notify();
    return true;
  }
  drop(peer,channel){
    const ep=this.peers.get(peer);
    if(!ep||(channel!==undefined&&ep.channel!==channel))return;
    this.peers.delete(peer);
    this.finish(ep,'disconnected',false);
    this.notify();
  }
  current(ep){
    return this.peers.get(ep.peer)===ep&&sameRoute(ep.route,this.route(ep.peer));
  }
  notify(reason='',remote=false){
    const peers=[];
    for(const ep of this.peers.values()){
      const g=ep.grant;
      peers.push({peer:ep.peer,channel:ep.channel,phase:g?.phase||'watch',grant:g?.id||'',mode:g?.mode||'',slot:g?.slot||0,
        responseMs:g?.phase==='active'&&Number.isFinite(g.response)?Math.round(g.response):null,
        retain:!!g?.retain,round:g?.round||0,cause:g?.cause||'',
        recoveryMs:g?.cause==='network'?Math.max(0,Math.ceil(g.until-this.now())):0,
        offerMs:g?.phase==='offered'?Math.max(0,Math.ceil(g.until-this.now())):0});
    }
    this.changed({peers,sharing:this.sharing,reason,remote});
  }
  select(target){
    if(this.target===target)return;
    for(const ep of this.peers.values())this.finish(ep,'source');
    this.target=target;this.sharing=!!target;this.foreground=true;
    this.notify();
  }

  cancelRepairs(g){
    clearTimeout(g.repairTimer);g.repairTimer=null;
    g.pending?.clear();
  }

  // A paused turn reserves only the seat, on the same authenticated
  // link and the same game window. No helper or held button survives.
  detach(g){
    const device=g.device,controller=g.controller;
    g.controller=g.device=null;g.buttons=0;g.response=null;g.replied=null;g.sent?.clear();this.cancelRepairs(g);
    controller?.abort();device?.close();
  }
  // Brief jitter on the *same* authenticated route can reserve a seat,
  // never an input device. A dropped route always destroys the grant.
  expired(ep){
    const g=ep.grant;
    if(!g?.recover||!g.retain||g.phase!=='active'||!this.current(ep))return this.finish(ep,'timeout');
    if(ep.route.role==='host')return this.hold(ep,true);
    this.cancelRepairs(g);
    g.phase='paused';g.cause='await';g.until=this.now()+START;
    if(!this.sendTo(ep,'stall',{round:g.round||0}))this.finish(ep,'disconnected',false);
    else this.notify();
  }
  hold(ep,network=false){
    const g=ep.grant;
    if(!g||ep.route.role!=='host')return;
    if(!this.current(ep))return this.drop(ep.peer);
    if(g.phase==='offered'){
      if(!this.sharing)this.finish(ep,'source');
      return;
    }
    if(!g.retain)return this.finish(ep,this.sharing?'focus':'source');
    if(g.phase==='paused'&&g.cause==='network')return;
    const cause=network?'network':!this.sharing?'screen':!this.foreground?'host':'guest';
    if(g.phase==='paused'&&g.cause===cause)return;
    this.detach(g);
    g.phase='paused';g.until=network?this.now()+START:Infinity;g.cause=cause;g.round=(g.round||0)+1;
    if(!this.sendTo(ep,'pause',{round:g.round,cause}))this.finish(ep,'disconnected',false);
    else this.notify();
  }
  hostState(sharing,foreground){
    if(!this.target||this.sharing===sharing&&this.foreground===foreground)return;
    this.sharing=sharing;this.foreground=foreground;
    for(const ep of this.peers.values()){
      const g=ep.grant;
      if(!g||ep.route.role!=='host')continue;
      if(!sharing||g.phase==='paused'||(!foreground&&['active','starting'].includes(g.phase)))this.hold(ep);
    }
    this.notify();
  }
  away(peer,id){
    const ep=this.peers.get(peer),g=ep?.grant;
    if(!g||g.id!==id||ep.route.role!=='guest'||g.phase==='offered')return false;
    if(!g.retain){this.finish(ep,'focus');return false;}
    if(g.phase==='paused')return true;
    this.cancelRepairs(g);
    g.phase='paused';g.cause='away';g.until=Infinity;
    if(!this.sendTo(ep,'away')){this.finish(ep,'disconnected',false);return false;}
    this.notify();return true;
  }
  back(peer,id,round){
    const ep=this.peers.get(peer),g=ep?.grant;
    if(!g||g.id!==id||!g.retain||ep.route.role!=='guest'||g.phase!=='paused'||
      !['guest','network'].includes(g.cause)||this.now()>=g.until||round!==g.round||!this.current(ep)||!this.focused())return false;
    g.phase='waiting';g.cause='';g.until=this.now()+START;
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
    ep.grant=null;
    try{this.detach(g);}finally{
      if(signal&&this.current(ep)){
        // Older playtest clients ignore the optional detail and receive
        // the original stop packet. Both operations can only end this grant.
        if(knownReason(reason))this.send(ep.peer,ep.channel,encode('ended',g.id,{reason}),false);
        this.send(ep.peer,ep.channel,encode(reason==='declined'?'decline':'stop',g.id),false);
      }
      this.notify(reason,remote);
    }
  }
  stop(peer,grant,reason='stopped'){
    const ep=this.peers.get(peer);
    if(ep?.grant&&ep.grant.id===grant)this.finish(ep,reason);
  }
  stopAll(reason='stopped'){
    for(const ep of this.peers.values())this.finish(ep,reason);
  }
  close(){
    this.stopAll('closed');this.peers.clear();this.target=null;this.sharing=false;this.foreground=true;this.notify();
  }
  offer(peer,channel,mode,slot){
    const ep=this.peers.get(peer);
    if(!ep||ep.channel!==channel||!this.current(ep)||ep.route.role!=='host'||!this.target||!this.sharing||
       !assignment(mode,slot)||ep.grant)return false;
    for(const other of this.peers.values()){
      const g=other.grant;
      if(g&&(g.slot===slot||(mode!=='pad'&&g.mode!=='pad')))return false;
    }
    ep.grant={id:this.uuid(),mode,slot,phase:'offered',until:this.now()+WAIT};
    if(!this.sendTo(ep,'offer',{mode,slot})){this.finish(ep,'disconnected',false);return false;}
    this.notify();return true;
  }
  accept(peer,grant){
    const ep=this.peers.get(peer),g=ep?.grant;
    if(!g||g.id!==grant||ep.route.role!=='guest'||g.phase!=='offered'||this.now()>=g.until||
       !this.focused()||!this.current(ep))return false;
    g.phase='waiting';g.until=this.now()+START;
    if(!this.sendTo(ep,'accept')){this.finish(ep,'disconnected',false);return false;}
    this.notify();return true;
  }
  async prepare(ep,g){
    g.phase='waiting';g.cause='';g.until=this.now()+START;
    if(g.retain&&(!this.sharing||!this.foreground))return this.hold(ep);
    const controller=g.controller=new AbortController();
    this.notify();
    const target=this.target;
    let device;
    try{
      device=await this.open({target,mode:g.mode,slot:g.slot,signal:controller.signal,
        lost:reason=>{
          if(ep.grant!==g||g.controller!==controller)return;
          if(reason==='timeout'&&g.phase==='active')return this.expired(ep);
          if(reason==='focus'&&g.retain){
            this.hostState(this.sharing,false);
            if(g.phase!=='paused')this.hold(ep);
          }else this.finish(ep,reason||'device');
        }});
      if(g.controller!==controller){device?.close();return;}
      if(!device||!target||this.target!==target||!this.current(ep)||this.now()>=g.until||ep.grant!==g){
        device?.close();if(ep.grant===g)this.finish(ep,'device');return;
      }
      g.device=device;g.phase='starting';g.until=this.now()+1000;
      g.seq=0;g.edge=0;g.tick??=0;g.sent=new Map();g.actions=new Rate(48,24,this.now());
      if(!this.sendTo(ep,'start'))this.finish(ep,'disconnected');
      else this.notify();
    }catch{if(ep.grant===g&&g.controller===controller)this.finish(ep,'device');}
  }
  pulse(ep,g){
    const now=this.now();
    for(const [tick,at] of g.sent)if(now-at>=LIVE)g.sent.delete(tick);
    g.lastPulse=now;g.sent.set(++g.tick,now);
    // A missing heartbeat must not stall newer ticks behind SCTP retries.
    // The guest echoes only a tick issued by this host in the current turn.
    const sent=g.realtime?this.sendTo(ep,'beat',{tick:g.tick,round:g.round||0,edge:g.edge},true):
      this.sendTo(ep,'pulse',{tick:g.tick});
    if(!sent)this.finish(ep,'disconnected');
  }
  receive(peer,channel,data,fast){
    const ep=this.peers.get(peer);
    if(!ep||ep.channel!==channel)return;
    if(!this.current(ep)){this.drop(peer,channel);return;}
    const now=this.now(),g=ep.grant;
    if(!ep.rate.take(now)){this.finish(ep,'rate');return;}
    const m=decode(data,fast);
    if(!m)return;
    const host=ep.route.role==='host';
    if(m.op==='offer'&&!host&&!g&&ep.offers.take(now)){
      ep.grant={id:m.grant,mode:m.mode,slot:m.slot,phase:'offered',until:now+WAIT};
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
    if(now>=g.until){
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
      if(m.op==='back'&&g.retain&&g.phase==='paused'&&['guest','network'].includes(g.cause)&&g.round===m.round&&
         (g.cause==='network'||this.sharing&&this.foreground))
        return this.prepare(ep,g);
      if(m.op==='accept'&&g.phase==='offered')return this.prepare(ep,g);
      if(m.op==='ready'&&g.phase==='starting'){
        g.phase='active';g.until=now+LIVE;this.pulse(ep,g);this.notify();return;
      }
      if(g.phase!=='active'||!['state','edge','quick'].includes(m.op))return;
      if(!input(m.state,g.mode)||!g.sent.has(m.tick)||now-g.sent.get(m.tick)>=LIVE||m.seq<=g.seq)return;
      // Fast snapshots may overtake a reliable button edge. Wait for the
      // ordered transition so a short click cannot be lost or replayed.
      // A low-latency duplicate can beat a retransmission on the
      // ordered lane. Never jump a missing edge or apply it twice.
      if(m.op==='quick'&&(!g.retain||m.edge!==g.edge+1))return;
      if(m.op==='edge'||m.op==='quick'){
        if(m.edge!==g.edge+1||!g.actions.take(now)){this.finish(ep,'sequence');return;}
        g.edge=m.edge;
      }else if(m.edge!==g.edge)return;
      if(m.op==='state'&&(m.state[0]&~(g.buttons||0)))return;
      // Time from our local heartbeat to its first valid echo includes
      // the guest sample interval. It is not network RTT or video delay.
      if(m.tick>(g.replied??0)){
        const elapsed=Math.max(0,now-g.sent.get(m.tick));
        g.response=g.response==null?elapsed:g.response*.8+elapsed*.2;
        g.replied=m.tick;
        if(!this.nextQuality||now>=this.nextQuality){
          this.nextQuality=now+2000;this.notify();
        }
      }
      g.buttons=m.state[0];g.seq=m.seq;g.until=now+LIVE;
      try{if(!g.device.write(m.state))return this.finish(ep,'device');}catch{return this.finish(ep,'device');}
      // Acknowledge a real transition immediately. Healthy paths can then
      // cancel the repair before the next periodic heartbeat.
      if(m.op!=='state'&&g.realtime&&ep.grant===g&&g.phase==='active')this.pulse(ep,g);
      return;
    }
    if(m.op==='pause'&&g.retain&&g.phase!=='offered'&&m.round>(g.round||0)){
      this.cancelRepairs(g);
      if(m.cause==='network'&&!g.recover)return this.finish(ep,'timeout');
      g.phase='paused';g.until=m.cause==='network'?now+START:Infinity;g.cause=m.cause;g.round=m.round;
      this.notify();return;
    }
    if(!this.focused()){this.away(peer,g.id);return;}
    if(m.op==='start'&&g.phase==='waiting'){
      g.phase='starting';g.seq=g.tick=g.edge=g.buttons=0;g.until=now+LIVE;
      g.pending=new Map();g.realtime=false;
      g.motion??=new Rate(88,10,now);
      if(!this.sendTo(ep,'ready'))this.finish(ep,'disconnected');else this.notify();
    }else if((m.op==='pulse'||m.op==='beat')&&['starting','active'].includes(g.phase)&&m.tick>g.tick){
      if(m.op==='beat'){
        if(!g.retain||m.round!==(g.round||0)||m.edge>g.edge)return;
        g.realtime=true;
        for(const edge of g.pending.keys())if(edge<=m.edge)g.pending.delete(edge);
        if(!g.pending.size)this.cancelRepairs(g);
      }else if(g.realtime)return;
      g.tick=m.tick;g.until=now+LIVE;
      if(g.phase==='starting'){g.phase='active';this.notify();}
    }
  }
  // Invoked only by the local guest UI while the live host video has focus.
  sample(peer,grant,state,round=0){
    const ep=this.peers.get(peer),g=ep?.grant;
    if(!g||g.id!==grant||g.phase!=='active'||round!==(g.round||0)||ep.route.role!=='guest'||!input(state,g.mode))return;
    if(this.now()>=g.until){this.expired(ep);return;}
    if(!this.current(ep)){this.drop(peer);return;}
    if(!this.focused()){this.away(peer,g.id);return;}
    if(!g.tick)return;
    const edge=state[0]!==g.buttons;
    // Share one local allowance between motion and button changes.
    // Never queue a position behind another or skip a button transition.
    // Leave headroom for 28 quick packets and control traffic (130/s limit).
    if(g.realtime&&!g.motion.take(this.now())){
      if(!edge)return;
      // Urgent button events may borrow the next motion slot, never
      // exceed the separate receiver-side action rate.
      g.motion.tokens=Math.max(-2,g.motion.tokens-1);
    }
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
    if(!this.sendTo(ep,edge?'edge':'state',fields,!edge))this.finish(ep,'disconnected');
  }
  poll(){
    const now=this.now();
    for(const ep of this.peers.values()){
      if(!this.current(ep)){this.drop(ep.peer);continue;}
      const g=ep.grant;
      if(!g)continue;
      if(now>=g.until){this.expired(ep);continue;}
      if(ep.route.role==='guest'&&g.phase!=='offered'&&!this.focused()){this.away(ep.peer,g.id);continue;}
      if(g.phase!=='active')continue;
      if(ep.route.role==='host'){
        if(now-g.lastPulse>=(g.realtime?35:80))this.pulse(ep,g);
      }else if(g.realtime){
        for(const [edge,entry] of g.pending){
          if(now-entry.at>=140||entry.tries>=2){g.pending.delete(edge);continue;}
          if(now>=entry.next&&g.expedite.take(now)){
            this.sendTo(ep,'quick',entry.fields,true);
            entry.tries++;entry.next=now+35;
          }
        }
      }
    }
  }
}
module.exports={PlaySession};
