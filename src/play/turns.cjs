'use strict';
const {encode}=require('./protocol.cjs');

// Permission is per authenticated endpoint and selected window. A pass is a
// single-use invitation, never a device. Only one ordinary grant may exist.
// A busy notification invalidates all other passes, so a delayed click can
// never acquire the next turn. Only the host assigns a slot and input mode.
class SharedTurns {
  constructor(session){this.s=session;}
  any(){return [...this.s.peers.values()].some(p=>p.allowed);}
  clear(ep,signal=false){
    if(signal&&ep.allowed&&ep.ticket&&this.s.game.role(ep)==='host'&&this.s.current(ep))
      this.s.send(ep.peer,ep.channel,encode('turnOff',undefined,{ticket:ep.ticket}),false);
    ep.allowed=false;ep.returnedFrom=null;ep.turnDecision=undefined;ep.pass='';ep.turnSlot=0;ep.turnTarget=null;ep.turnState='';
  }
  clearAll(){
    for(const ep of this.s.peers.values())this.clear(ep,true);
  }
  // Executed on the host before exporting a snapshot. All authority stays
  // in main; a renderer may only refer back to the exact pass it displayed.
  publish(){
    if(!this.any())return;
    const busy=this.s.recovery.blocked()||[...this.s.peers.values()].some(p=>p.grant);
    for(const ep of this.s.peers.values()){
      if(!ep.allowed||!ep.turnTarget)continue;
      if(!this.s.current(ep))continue;
      if(this.s.game.role(ep)!=='host'||!ep.ticket||
          this.s.target!==ep.turnTarget||this.s.uncertain){
        this.clear(ep,true);continue;
      }
      if(ep.grant){ep.pass='';ep.turnState='held';continue;}
      const state=busy||!this.s.sharing?'busy':'free';
      if(ep.turnState===state)continue;
      ep.turnState=state;
      ep.pass=state==='free'?this.s.uuid():'';
      const msg=ep.pass?encode('turnPass',ep.pass,{ticket:ep.ticket,slot:ep.turnSlot}):
        encode('turnBusy',undefined,{ticket:ep.ticket});
      if(!this.s.send(ep.peer,ep.channel,msg,false))this.clear(ep);
    }
  }
  allow(peer,channel,value){
    const s=this.s,ep=s.peers.get(peer);
    if(!ep||ep.channel!==channel||!ep.turns||!ep.ticket||!s.current(ep)||s.game.role(ep)!=='host'||
       typeof value!=='boolean'||!!ep.allowed===value)return false;
    if(!value){
      this.clear(ep,true);
      if(ep.grant?.sharedTurn)s.finish(ep,'stopped');
      else s.notify();
      return true;
    }
    const list=[...s.peers.values()];
    if(!s.sharing||!s.target||s.uncertain||ep.grant||s.recovery.exclusive()||list.some(p=>p.grant&&!p.grant.sharedTurn))return false;
    const available=[2,3,4,5,6,7,8].filter(n=>!s.recovery.occupied(n)&&!list.some(p=>p.turnSlot===n));
    const slot=available.includes(ep.request?.slot)?ep.request.slot:available[0];
    if(!slot)return false;
    if(ep.request)s.issueTicket(ep,false);
    ep.turnTarget=s.target;ep.turnSlot=slot;ep.allowed=true;
    s.notify();
    return ep.allowed;
  }
  grant(ep){
    const grant={id:ep.pass,sharedTurn:true,mode:'both',slot:ep.turnSlot,commands:true,text:false,
      phase:'waiting',retain:true,recover:true,realtime:true,until:this.s.now()+12000};
    ep.pass='';ep.turnDecision=undefined;ep.grant=grant;
    return grant;
  }
  take(peer,channel,pass){
    const s=this.s,ep=s.peers.get(peer);
    if(!ep||!pass||ep.channel!==channel||ep.pass!==pass||!ep.allowed||ep.grant||!ep.ticket||
       !s.current(ep)||s.game.role(ep)!=='guest'||!s.focused())return false;
    this.grant(ep);
    if(!s.sendTo(ep,'turnTake')){this.clear(ep);s.finish(ep,'disconnected',false);return false;}
    s.notify();return true;
  }
  receive(ep,m,host){
    const s=this.s;
    if(host){
      if(m.op==='turnHello'&&ep.commands&&!ep.turns&&m.ticket===ep.ticket&&
        m.host===ep.epoch&&m.guest===ep.remote){ep.turns=true;s.notify();return;}
      if(m.op!=='turnTake'||!ep.allowed||ep.turnTarget!==s.target||!s.target||!s.sharing||
         s.uncertain||s.recovery.blocked()||!ep.ticket||ep.pass!==m.grant||[...s.peers.values()].some(p=>p.grant))return;
      if(!ep.seatRate.take(s.now())){this.allow(ep.peer,ep.channel,false);return;}
      // Claim before any async helper work. prepare waits for the previous
      // device to attest release, revalidating this target and this grant.
      const g=this.grant(ep);
      s.notify();
      return s.prepare(ep,g);
    }
    if(!ep.commands||!ep.ticket||m.ticket!==ep.ticket||!['turnPass','turnBusy','turnOff'].includes(m.op))return;
    const g=ep.grant;
    if(g){
      // Another player's claim may have won while our click was in flight.
      // Only a never-started waiting turn may be cancelled by a busy packet.
      if(!g.sharedTurn||m.op==='turnPass'||(m.op==='turnBusy'&&g.phase!=='waiting'))return;
      ep.grant=null;s.detach(g);
    }
    const decision=ep.turnDecision;
    this.clear(ep);
    if(m.op!=='turnOff'){
      ep.turnDecision=decision;ep.allowed=true;ep.request=null;ep.cancelling=false;
      ep.pass=m.grant||'';ep.turnSlot=m.slot||0;
    }
    s.notify();
  }
}
module.exports={SharedTurns};
