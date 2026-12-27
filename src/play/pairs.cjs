'use strict';
const {Rate}=require('./protocol.cjs');
const {GroupReturn}=require('./group-return.cjs');
const {REJOIN}=require('./recovery.cjs');
const uuid=v=>typeof v==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-)4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
const exact=(v,keys)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));

// No renegotiation. Only a host video transceiver and the existing, limited
// PlayWire can be negotiated. Trickle candidates stay out of descriptions.
function signalAllowed(s,host){
  if(s?.type==='watch')return !host&&typeof s.enabled==='boolean'&&
    (exact(s,['type','enabled'])||s.enabled&&exact(s,['type','enabled','height'])&&[720,1080,1440].includes(s.height));
  if(s?.type==='candidate')return exact(s,['type','candidate','sdpMid','sdpMLineIndex'])&&
    typeof s.candidate==='string'&&s.candidate.length<=1024&&/^candidate:[!-~][ -~]+$/.test(s.candidate)&&
    [0,1].includes(s.sdpMLineIndex)&&s.sdpMid===String(s.sdpMLineIndex);
  if(!exact(s,['type','sdp'])||s.type!==(host?'offer':'answer')||typeof s.sdp!=='string'||
    s.sdp.length>24000||!s.sdp.startsWith('v=0\r\n')||/[^\x20-\x7e\r\n]/.test(s.sdp)||
    /\r(?!\n)|(?<!\r)\n|^a=(?:candidate|remote-candidates):/m.test(s.sdp))return false;
  const parts=s.sdp.split(/^m=/m);
  return parts.length===3&&/^video [1-9]\d* UDP\/TLS\/RTP\/SAVPF /.test(parts[1])&&
    /^application \d+ UDP\/DTLS\/SCTP webrtc-datachannel\r\n/.test(parts[2])&&
    s.sdp.match(/^a=(?:sendonly|recvonly|sendrecv|inactive)\r?$/gm)?.length===1&&
    parts[1].includes(host?'\na=sendonly\r\n':'\na=recvonly\r\n')&&
    parts[1].includes('\na=mid:0\r\n')&&parts[2].includes('\na=mid:1\r\n');
}

// The creator introduces guests but cannot approve a connection for either
// of them. A link lives only within one delegated game on two exact devices.
class GamePairs {
  constructor(session,transport,emit){
    this.s=session;this.transport=transport;this.emit=emit;
    this.rows=new Map();this.next=0;
    this.listen=(scope,raw)=>this.receive(scope,raw);
    this.group=new GroupReturn(this);
    session.game.holdsPair=pin=>this.group.admits(pin);
    session.game.onTableExit=pause=>this.group.exit(pause);
    session.game.onTableChange=()=>this.poll(true);
  }
  eligible(scope){
    const t=this.s.game.table;
    return !!t&&scope.room===t.anchor.route.room&&scope.wire===t.anchor.route.wire&&
      (t.host?scope.self:scope.peer)===t.leader&&this.s.current(t.anchor);
  }
  valid(row){
    return !!row&&this.rows.get(row.scope.peer)===row&&this.io===this.transport()&&
      row.table===this.s.game.table&&this.eligible(row.scope)&&this.io.current(row.scope);
  }
  route(peer){
    const r=this.rows.get(peer);
    if(!r?.active||r.suspended||!r.answer||!this.valid(r))return null;
    const {link,wire,room}=r.scope;
    return {link,wire,room,role:r.table.host?'host':'guest',pairId:r.id,continuity:r.continuity};
  }
  bindable(peer,run){
    const r=this.rows.get(peer);
    return !!r&&r.run===run&&!this.bound(r)&&this.s.now()<r.deadline&&
      !!this.route(peer)&&(!r.run||!!this.reservation(r));
  }
  // A suspended seat can keep its decision without a live transport.
  // route() still requires a current, independently verified introduction.
  mayRestore(pin){
    if(!pin?.pairId||!pin.continuity)return false;
    if(this.group.admits(pin))return true;
    const r=[...this.rows.values()].find(x=>x.continuity===pin.continuity);
    if(!r?.active||pin.pairId!==r.id||this.s.uncertain||r.table!==this.s.game.table)return false;
    // The last RTC sample may observe a stale route before the room poll.
    // Only keep the previous decision. receive() separately rejects that
    // sample and drops the device unless current() verifies a live route.
    if(!this.valid(r)&&!(r.pin&&this.transport()?.admitted?.(r.pin)))return false;
    const {scope,table}=r,game=this.s.game;
    if(table.host?game.phase!=='live'||game.owner!==table.anchor:game.phase!=='local'||!game.busy)return false;
    return pin.role===(table.host?'host':'guest')&&pin.room===scope.room&&
      pin.person===scope.link.card.id&&pin.device===scope.link.card.device&&
      (!r.repairUntil||this.s.now()<r.repairUntil);
  }
  reservation(r){
    return [...this.s.recovery.saved].find(p=>p.continuity===r.continuity&&p.pairId===r.id&&
      p.until>this.s.now()&&this.mayRestore(p));
  }
  // Either end can report loss. Only the game host chooses the next
  // transport generation. A fresh channel still needs the two-sided
  // seat handshake; reconnecting by itself never opens a device.
  suspend(r,local){
    if(r.suspended)return true;
    const now=this.s.now(),ep=this.s.peers.get(r.scope.peer);
    if(!r.active||!this.valid(r)||!r.repairs.take(now))return false;
    if(this.bound(r)){
      if(!this.s.recovery.eligible(ep)&&!this.reservation(r))return false;
      this.s.drop(ep.peer,ep.channel);
    }
    const saved=this.reservation(r);
    if(!saved)return false;
    this.event(r,'close');
    r.suspended=true;r.repairUntil=Math.min(saved.until,now+REJOIN);
    r.retry=now+450;r.lossRetries=0;
    return !local||this.send(r,'lost');
  }
  repair(r,run){
    if(!r.suspended||!this.reservation(r)||!uuid(run)||run===r.run)return false;
    if(r.table.host&&!this.send(r,'restart',{run}))return false;
    this.start(r,run);
    return true;
  }
  poll(force=false){
    const t=this.s.game.table,io=t?this.transport():null,now=this.s.now();
    const reset=t!==this.table||io!==this.io;
    if(reset){
      if(this.io?.onSignal===this.listen)this.io.onSignal=null;
      this.table=t;this.io=io;
      if(io)io.onSignal=this.listen;
    }
    let changed=this.group.prune(t);
    for(const [peer,r] of this.rows){
      if(reset||!this.valid(r)){
        if(!reset&&this.group.park(r)){changed=true;continue;}
        this.rows.delete(peer);
        this.clear(r);changed=true;
      }else if(r.returning){
        if(!this.group.tick(r,now)){this.send(r,'end');this.clear(r);changed=true;}
      }else if(r.phase==='outgoing'&&now>=r.retry){
        // The two introductions may reach the room in a different order.
        // Retry only delivery, never put a deadline on a person's decision.
        if(r.attempts<3&&this.send(r,'ask')){
          r.attempts++;r.retry=now+2000;
        }else{
          this.send(r,'end');this.clear(r,'failed');changed=true;
        }
      }else if(r.active){
        if(this.bound(r)){
          if(r.repairUntil&&this.s.peers.get(peer).rejoin)r.repairUntil=0;
          continue;
        }
        if(r.suspended){
          if(this.reservation(r)){
            if(now<r.retry)continue;
            if(!r.table.host){
              // Only the presenter can start a replacement. Retry if the
              // presenter missed notice that this connection was lost.
              // Repeat this exact run only, without extending the reservation.
              if(r.lossRetries<3){
                r.retry=now+500*++r.lossRetries;
                this.send(r,'lost');
              }
              continue;
            }
          }
          if(r.table.host&&this.repair(r,this.s.uuid())){changed=true;continue;}
        }else if(now<r.deadline&&(!r.run||this.reservation(r)))continue;
        else if(r.run&&this.suspend(r,true)){changed=true;continue;}
        this.send(r,'end');this.clear(r,'failed');changed=true;
      }
    }
    if(t&&io&&(force||reset||now>=this.next)){
      this.next=now+500;
      for(const scope of io.list()){
        if(this.rows.has(scope.peer)||!this.eligible(scope)||this.rows.size>=6)continue;
        const r={table:t,scope,key:this.s.uuid(),phase:'available',asked:new Rate(0.25,2,now),seen:new Set()};
        this.rows.set(scope.peer,r);
        this.group.adopt(r);
        changed=true;
      }
    }
    if(changed)this.s.notify();
  }
  bound(r){return this.s.peers.get(r.scope.peer)?.route.pairId===r.id;}
  snapshot(){
    return [...this.rows.values()].map(r=>({peer:r.scope.peer,name:r.scope.name,key:r.key,host:r.table.host,
      phase:r.active&&this.bound(r)?'linked':r.phase}));
  }
  send(r,op,signal){
    const run=['signal','lost','restart'].includes(op)?r.run:undefined;
    return this.valid(r)&&this.io.send(r.scope,JSON.stringify({op,id:r.id,match:r.table.match,signal,run}));
  }
  event(r,op,signal){
    this.emit({type:'play-pair',peer:r.scope.peer,id:r.id,host:r.table.host,op,signal,...(r.run&&{run:r.run})});
  }
  clear(r,phase='available'){
    const ep=this.s.peers.get(r.scope.peer);
    if(r.active&&!r.suspended)this.event(r,'close');
    const drop=r.active&&this.bound(r);
    Object.assign(r,{active:false,id:null,key:this.s.uuid(),phase,run:undefined,continuity:null,suspended:false,repairUntil:0,
      pin:null,returning:null,confirmation:null});
    if(drop)this.s.drop(ep.peer,ep.channel);
    this.s.recovery.prune();
  }
  start(r,run){
    if(!run){
      r.continuity=Object.freeze({});
      r.pin=r.table.series&&this.io.pin?.(r.scope);
    }
    if(!run||r.returning)r.repairs=new Rate(1/20,6,this.s.now());
    r.confirmation=!r.table.host&&r.returning?r.returning.nonce:null;
    r.returning=null;
    Object.assign(r,{active:true,run,suspended:false,phase:'connecting',deadline:this.s.now()+32000,key:run?r.key:this.s.uuid(),
      offer:false,answer:false,sent:0,received:0});
    this.event(r,'start');
  }
  signal(r,s,out){
    const host=out?r.table.host:!r.table.host;
    if(!r.active||r.suspended||!signalAllowed(s,host))return false;
    if(s.type==='offer'){
      if(r.offer)return false;
      r.confirmation=null;r.offer=true;
    }else if(s.type==='answer'){
      if(!r.offer||r.answer)return false;
      r.answer=true;
    }else if(s.type==='candidate'){
      if(!(host?r.offer:r.answer)||++r[out?'sent':'received']>64)return false;
    }else if(!r.answer)return false;
    if(out){
      if(this.send(r,'signal',s))return true;
      // Do not wait for the renderer to notice failed negotiation.
      this.clear(r,'failed');this.s.notify();return false;
    }
    this.event(r,'signal',s);return true;
  }
  receive(scope,raw){
    this.poll();
    const r=this.rows.get(scope.peer);
    if(!this.valid(r)||r.scope!==scope||typeof raw!=='string'||raw.length>30720)return;
    let m;
    try{m=JSON.parse(raw);}catch{return;}
    if(!uuid(m?.id)||m.match!==r.table.match)return;
    if(['checkSeat','claimSeat','offerSeat','confirmSeat'].includes(m.op))
      return this.group.receive(r,m,uuid,exact);
    if(r.returning&&m.op!=='end')return;
    const scoped=['signal','lost','restart'].includes(m.op);
    if(scoped&&m.run!==r.run)return;
    const keys=['op','id','match'];
    if(scoped&&r.run)keys.push('run');
    if(m.op==='signal'||m.op==='restart')keys.push('signal');
    if(!exact(m,keys))return;
    if(m.op==='ask'){
      if(r.phase==='incoming'&&r.id===m.id){this.send(r,'received');return;}
      if(r.seen.has(m.id)||r.seen.size>=256)return;
      if(!r.asked.take(this.s.now())){
        this.io.send(scope,JSON.stringify({op:'end',match:m.match,id:m.id}));return;
      }
      r.seen.add(m.id);
      // Prefer the player's request if invitations cross. The host still
      // has to approve the incoming request explicitly.
      if(r.id){
        if(r.phase!=='outgoing'||!r.table.host)return;
        this.send(r,'end');this.clear(r);
      }
      Object.assign(r,{phase:'incoming',id:m.id,key:this.s.uuid()});
      this.send(r,'received');
    }else if(m.id!==r.id)return;
    else if(m.op==='received'&&r.phase==='outgoing'){r.retry=Infinity;return;}
    else if(m.op==='end')this.clear(r,r.phase==='outgoing'?'declined':'available');
    else if(m.op==='accept'&&r.phase==='outgoing')this.start(r);
    else if(m.op==='lost'&&r.active){
      if(!this.suspend(r,false)){this.send(r,'end');this.clear(r,'failed');}
    }else if(m.op==='restart'&&r.active&&r.suspended&&!r.table.host){
      if(!exact(m.signal,['run'])||!this.repair(r,m.signal.run)){this.send(r,'end');this.clear(r,'failed');}
    }else if(m.op==='signal'&&r.active&&!r.suspended){
      if(this.signal(r,m.signal,false))return;
      this.send(r,'end');this.clear(r,'failed');
    }else return;
    this.s.notify();
  }
  command({peer,op,id,key,signal,run,retry}){
    const r=this.rows.get(peer);
    if(!this.valid(r))return false;
    if(op==='pairSignal'||op==='pairClose'){
      if(!r.active||r.suspended||id!==r.id||run!==r.run)return false;
      if(op==='pairSignal')return this.signal(r,signal,true);
      if(retry===true&&this.suspend(r,true)){this.s.notify();return true;}
      this.send(r,'end');this.clear(r,'failed');
    }else{
      // The local UI uses opaque, single-decision keys, never remote IDs.
      if(!this.s.focused()||key!==r.key)return false;
      if(op==='pairRequest'&&!r.id){
        r.id=this.s.uuid();
        if(!this.send(r,'ask')){this.clear(r,'failed');this.s.notify();return false;}
        r.phase='outgoing';r.key=this.s.uuid();r.retry=this.s.now()+2000;r.attempts=1;
      }else if(op==='pairAccept'&&r.phase==='incoming'){
        if(!this.send(r,'accept')){this.clear(r,'failed');this.s.notify();return false;}
        this.start(r);
      }else if(op==='pairEnd'&&r.id){
        this.send(r,'end');this.clear(r);
      }else return false;
    }
    this.s.notify();return true;
  }
}
module.exports={GamePairs,signalAllowed};
