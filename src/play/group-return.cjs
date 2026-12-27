'use strict';
const {REJOIN}=require('./recovery.cjs');

// One memory-only record per previously approved direct guest. No scope,
// socket, media stream or OS device survives here. The actual choice of
// slot, window and controls remains solely in PlayRecovery.
class GroupReturn {
  constructor(pairs){
    this.pairs=pairs;this.s=pairs.s;this.pending=new Map();
  }
  permits(record){
    return !!record&&this.s.now()<record.until&&!this.s.uncertain&&
      this.pairs.transport()?.admitted?.(record.pin)===true;
  }
  admits(pin){
    const record=this.pending.get(pin.continuity);
    return !!record&&record.id===pin.pairId&&record.room===pin.room&&record.role===pin.role&&
      record.person===pin.person&&record.device===pin.device&&this.permits(record);
  }
  saved(r){
    return [...this.s.recovery.saved].find(p=>p.continuity===r.continuity&&p.pairId===r.id&&
      p.until>this.s.now()&&(p.role!=='host'||p.target===this.s.target));
  }
  park(r){
    const pairs=this.pairs;
    if(!r.active||!r.pin||!r.table.series||!r.continuity||this.pending.size>=6)return false;
    const {id,continuity,pin}=r,{series,host}=r.table,{room,link}=r.scope;
    const record={id,continuity,pin,series,room,role:host?'host':'guest',
      person:link.card.id,device:link.card.device,until:this.s.now()+REJOIN};
    if(!this.permits(record))return false;
    const ep=this.s.peers.get(r.scope.peer);
    if(!this.saved(r)&&(!pairs.bound(r)||!this.s.recovery.eligible(ep)))return false;
    // Replace the live validator before dropping the endpoint: the old
    // wire can already be gone when the roster or a room pause arrives.
    this.pending.set(continuity,record);
    if(pairs.bound(r))this.s.drop(ep.peer,ep.channel);
    const saved=this.saved(r);
    if(!saved){this.pending.delete(continuity);return false;}
    record.until=Math.min(saved.until,record.until);
    if(!r.suspended)pairs.event(r,'close');
    pairs.rows.delete(r.scope.peer);
    return true;
  }
  exit(pause){
    if(pause){
      for(const r of this.pairs.rows.values())this.park(r);
    }else this.pending.clear();
    this.s.recovery.prune();
  }
  prune(table){
    let changed=false;
    for(const [key,p] of this.pending){
      if(this.permits(p)&&this.saved(p)&&(!table||table.series===p.series&&table.host===(p.role==='host')))continue;
      this.pending.delete(key);changed=true;
    }
    if(changed)this.s.recovery.prune();
    return changed;
  }
  adopt(r){
    const {io}=this.pairs;
    for(const [key,p] of this.pending){
      if(!this.saved(p)||!this.permits(p)||r.table.series!==p.series||r.table.host!==(p.role==='host')||
         !io.matches?.(p.pin,r.scope))continue;
      this.pending.delete(key);
      Object.assign(r,{id:p.id,pin:p.pin,continuity:p.continuity,active:true,suspended:true,
        phase:'connecting',repairUntil:p.until,returning:{nonce:this.s.uuid(),retry:0,attempts:0}});
      r.seen.add(r.id);
      return;
    }
  }
  send(r,op,fields={}){
    return this.pairs.io.send(r.scope,JSON.stringify({op,id:r.id,match:r.table.match,...fields}));
  }
  tick(r,now){
    const q=r.returning;
    if(!this.pairs.reservation(r)||!this.pairs.io.matches?.(r.pin,r.scope))return false;
    if(now>=q.retry){
      q.retry=now+Math.min(2500,500*++q.attempts);
      // The guests can learn about a new table in either order. The
      // broadcaster's probe also lets a guest decline a cancelled seat.
      if(r.table.host)this.send(r,'checkSeat');
      else this.send(r,'claimSeat',{nonce:q.nonce});
    }
    return true;
  }
  receive(r,m,uuid,exact){
    const {op,id,match,nonce,run}=m;
    const keys=['op','id','match'];
    if(op==='checkSeat'){
      if(r.table.host||!exact(m,keys))return;
    }else{
      keys.push('nonce');
      if(!uuid(nonce))return;
      if(op==='claimSeat'){
        if(!r.table.host||!exact(m,keys))return;
      }else if(!uuid(run)||!exact(m,[...keys,'run'])||r.table.host!==(op==='confirmSeat'))return;
    }
    // A seat ID cannot start a pair, choose a device, grant input or
    // disturb a different live connection. Both endpoints must remember it.
    if(r.id!==id){
      if(op==='checkSeat'||op==='claimSeat')this.pairs.io.send(r.scope,JSON.stringify({op:'end',id,match}));
      return;
    }
    const q=r.returning;
    if(!this.pairs.reservation(r)||!this.pairs.io.matches?.(r.pin,r.scope))return;
    if(!q){
      // Our receipt may have crossed a reconnect. Only replay this same
      // receipt while still waiting for the host's first SDP offer.
      if(op==='checkSeat'&&r.confirmation&&!r.offer){
        // A second interruption can predate delivery of the confirmation.
        // The host ignores 'lost' until it knows this run. Re-send both
        // in order so it can issue a fresh run, never reopen the old one.
        if(this.send(r,'confirmSeat',{nonce:r.confirmation,run:r.run})&&r.suspended)
          this.pairs.send(r,'lost');
      }
      return;
    }
    if(op==='checkSeat'){
      if(!q.attempts)this.tick(r,this.s.now());
    }else if(op==='claimSeat'){
      q.peer=nonce;
      this.send(r,'offerSeat',{nonce,run:q.nonce});
    }else if(op==='offerSeat'&&nonce===q.nonce){
      if(this.send(r,'confirmSeat',{nonce,run}))this.pairs.start(r,run);
    }else if(op==='confirmSeat'&&nonce===q.peer&&run===q.nonce)this.pairs.start(r,run);
    this.s.notify();
  }
}
module.exports={GroupReturn};
