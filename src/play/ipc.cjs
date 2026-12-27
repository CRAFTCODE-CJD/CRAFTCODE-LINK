'use strict';
const {GamePairs}=require('./pairs.cjs');
const {xboxPanel}=require('./xbox.cjs');
const {PlaySession}=require('./session.cjs');
const {openDevice,availableSeats}=require('./device.cjs');
const {validOwner,identical}=require('../window-sources.cjs');
const stopKey='Control+Shift+F9',menuKey='Shift+\u0060'; // OEM 3, above Tab

// Compute suggestions only. A request never authorises a device or changes
// another seat. Preserve free first choices before allocating conflicts.
function suggestSeats({peers,recovering=[]}){
  const occupied=new Set(recovering.filter(r=>r.role==='host').map(r=>r.slot));
  const pending=[];
  for(const p of peers){
    if(p.gameRole!=='host')continue;
    if(p.grant||p.allowed)occupied.add(p.slot||p.turnSlot);
    else if(p.request)pending.push(p);
  }
  const fits=(p,n)=>n>=2&&n<=(p.request.mode==='pad'?4:8)&&!occupied.has(n);
  const assign=(p,n)=>{if(n){p.suggested=n;occupied.add(n);}};
  for(const p of pending)if(fits(p,p.request.slot))assign(p,p.request.slot);
  for(const p of pending.filter(p=>!p.suggested).sort((a,b)=>Number(b.request.mode==='pad')-Number(a.request.mode==='pad')))
    assign(p,[2,3,4,5,6,7,8].find(n=>fits(p,n)));
}
function playIPC({handle,route,mayRestore,pairs=()=>null,emit,focused,shortcut,now=()=>performance.now(),open=openDevice,openPower,seats=availableSeats,checkXbox,overlay,launcher,onRetire,delivery,recordDevice}){
  let windowFrame=false,namedCursor=false,quickSeats=false,dot=null;
  function clearDot(){
    if(!dot)return;
    dot=null;
    try{panel?.point?.(null);}catch{}
    emit({type:'play-dot',token:activeToken,hide:true});
  }
  function pointer(ep,g,[buttons,x,y]){
    if(!session.sharing||!session.foreground||!activeToken||overlayState==='view-only')return;
    if(dot?.grant!==g.id)clearDot();
    // Keyboard snapshots include a default point even if no mouse was used.
    if(!dot&&x===32768&&y===32768&&!(buttons&3))return;
    if(dot&&dot.x===x&&dot.y===y&&dot.click===(buttons&3))return;
    const at=now();
    if(dot&&at-dot.at<40&&dot.click===(buttons&3))return;
    dot={grant:g.id,x,y,click:buttons&3,at};
    emit({type:'play-dot',token:activeToken,peer:namedCursor?ep.peer:'',x,y});
    panel?.point?.(ep.peer,x,y,namedCursor);
  }
  let pending=null,expiry=null,activeToken='',timer=null,registered=false,probe=null,panel=null,overlayState='',snapshot;
  // A retry only reopens transport. Keep a small, room-local identity pin,
  // never a grant or an input state. A new endpoint must authenticate again.
  const bindings=new Map();
  function canRetry(peer,role,channel){
    if(session.peers.has(peer)||typeof channel!=='string'||!['guest','host'].includes(role))return false;
    const r=route(peer),last=bindings.get(peer);
    if(!r?.room||!r.wire||r.role!==role||!r.link?.card?.device||!r.link.card.id)return false;
    if(!last)return channel==='';
    return last.continuity===r.continuity&&last.room===r.room&&last.device===r.link.card.device&&last.person===r.link.card.id&&
      last.role===role&&last.channel===channel;
  }
  let early=null;
  function endLauncher(){
    const old=early;early=null;
    if(!old)return;
    try{shortcut.unregister(menuKey);}catch{} // the app may be shutting down
    try{old.popup.close();}catch{}
  }
  function configureLauncher(enable){
    if(!focused()||typeof enable!=='boolean'||!launcher)return false;
    if(!enable){endLauncher();session.notify();return true;}
    if(early)return true;
    if(pending||activeToken||session.target||snapshot?.peers.some(s=>s.grant))return false;
    const guest=[...session.peers.values()].find(ep=>session.game.role(ep)==='guest'&&session.current(ep));
    if(!guest&&!session.game.capture('host')&&!session.game.capture('guest'))return false;
    const valid=()=>!!early&&early.popup===candidate&&!session.target&&!pending&&!activeToken&&
      (!guest||session.current(guest)&&!guest.grant);
    let candidate;
    try{
      candidate=launcher({
        launcher:guest?'guest':'host',
        read:()=>valid()?(snapshot||{peers:[]}):null,
        status:value=>{if(value==='unavailable'&&early?.popup===candidate){endLauncher();session.notify();}}
      });
      if(!candidate)return false;
      const toggle=()=>{if(!valid())return; if(focused())emit({type:'play-toggle'});else candidate.toggle();};
      if(!shortcut.register(menuKey,toggle)){candidate.close();return 'shortcut';}
      early={popup:candidate,guest:!!guest,current:valid};
    }catch{candidate?.close();return false;}
    session.notify();return true;
  }
  function clearPending(){
    clearTimeout(expiry);expiry=null;pending=null;
  }
  function expireSelection(){
    clearPending();
    if(!session.sharing)session.select(null);
  }
  function cancelSelection(token){
    if(pending&&pending.token===token)expireSelection();
  }
  function closePanel(){
    // Invalidate callbacks before destroying the native window and its watcher.
    clearDot();namedCursor=quickSeats=false;
    const old=panel;panel=null;activeToken='';overlayState='';windowFrame=false;
    probe?.controller.abort();probe=null;xbox.reset();
    try{old?.close();}catch{} // The game or overlay may have already exited.
  }
  // Either native check can finish first. A refusal is final for this
  // selection. Keep the stream token alive so the host can end it normally.
  function lockViewOnly(){
    if(overlayState==='view-only')return;
    overlayState='view-only';
    const old=panel;panel=null;
    probe?.controller.abort();probe=null;xbox.reset();
    try{old?.close();}catch{} // The watcher may already have exited.
    session.stopAll('unsupported');unregister();session.notify();
  }
  // A remote request and a detached overlay can never grant a system device.
  const xbox=xboxPanel({check:checkXbox,now,valid:(target,token)=>!!target&&!!token&&
    target===session.target&&token===activeToken&&session.sharing&&overlayState!=='view-only'&&
    !!probe?.approved&&focused()&&!session.recovery.anyHost()&&![...session.peers.values()].some(e=>e.grant)});
  function offer(peer,channel,mode,slot,request,text=false,confirmXbox=false,addressBar=false){
    if((mode==='xbox')!==confirmXbox||confirmXbox&&!xbox.canOffer(session.target,activeToken))return false;
    if(typeof text!=='boolean'||text&&(mode!=='both'||!probe?.approved)||
       typeof addressBar!=='boolean'||addressBar&&(!text||!probe?.chrome||probe.target!==session.target))return false;
    if(!session.sharing||overlayState==='view-only'||overlay&&(!panel||panel.pending&&!probe?.approved))return false;
    if(!register())return 'shortcut';
    const ok=session.offer(peer,channel,mode,slot,request,text,confirmXbox,addressBar);
    if(ok&&confirmXbox)xbox.reset();
    if(!ok&&!session.recovery.anyHost()&&!session.turns.any()&&![...session.peers.values()].some(e=>e.grant))unregister();
    return ok;
  }
  function allow(peer,channel,allowed,external=false){
    if(allowed){
      if(!session.sharing||overlayState==='view-only'||(!external&&!probe?.approved)||overlay&&!panel)return false;
      if(!register())return 'shortcut';
    }
    const ok=session.turns.allow(peer,channel,allowed);
    if(!ok&&!session.recovery.anyHost()&&!session.turns.any()&&![...session.peers.values()].some(e=>e.grant))unregister();
    return ok;
  }
  function startPanel(){
    if(!overlay)return;
    const token=activeToken;
    const valid=()=>token&&token===activeToken&&!!session.target&&overlayState!=='view-only';
    try{
      const next=overlay({target:session.target,windowFrame,canType:()=>!!valid()&&probe?.approved===true,
        read:()=>valid()?snapshot:null,
        options:(named,quick)=>{
          if(!valid()||!probe?.approved||!session.sharing)return false;
          if(namedCursor!==named)clearDot();
          namedCursor=named;quickSeats=quick;session.notify();return true;
        },
        foreground:active=>{if(valid())session.hostState(session.sharing,active);},
        gone:()=>{if(valid()){closePanel();session.stopAll('window');session.select(null);}},
        allow:(peer,channel,allowed)=>valid()&&allow(peer,channel,allowed,true),
        offer:(peer,channel,mode,slot,request,text)=>valid()&&offer(peer,channel,mode,slot,request,text),
        dismiss:(peer,channel,id)=>valid()&&session.dismissSeat(peer,channel,id),
        revoke:(peer,grant)=>{if(valid())session.stop(peer,grant);},
        status:value=>{
          if(!valid()||value===overlayState)return;
          if(value==='view-only')return lockViewOnly();
          overlayState=value;
          session.notify();
        }
      });
      if(!valid()){next?.close();return;}
      panel=next;
    }catch{panel=null;}
    if(!valid())return;
    if(!panel){
      overlayState='unavailable';
      // Without a window watcher there is no trustworthy resume event.
      session.stopAll('device');session.notify();
    }
  }
  function unregister(){
    if(!registered)return;
    shortcut.unregister(stopKey);registered=false;
  }
  function emergency(){session.stopAll('emergency');unregister();}
  function register(){
    if(registered)return true;
    try{registered=shortcut.register(stopKey,emergency);}catch{return false;}
    return registered;
  }
  let extra;
  const session=new PlaySession({delivery,pointer,mayRestore:r=>r.pairId?extra?.mayRestore(r):mayRestore?.(r),openPower,route:peer=>route(peer)||extra?.route(peer),focused,now,
    open:args=>open(windowFrame&&(args.mode==='pointer'||args.mode==='both')?{...args,windowFrame:true}:args),
    retire(){
      const token=activeToken||pending?.token;
      endLauncher();closePanel();clearPending();unregister();
      onRetire?.();
      emit({type:'play-retired',token:token||''});
    },
    send:(peer,channel,data,fast)=>{
      const pairId=session.peers.get(peer)?.route.pairId;
      emit({type:'play-packet',peer,channel,data,fast,...(pairId?{pairId}:{})});return true;
    },
    changed:value=>{
      if(early&&(value.sharing||value.peers.some(p=>p.grant)||early.guest&&!early.current()))endLauncher();
      if(dot&&(!value.sharing||!value.peers.some(row=>row.grant===dot.grant&&row.phase==='active')))clearDot();
      if(quickSeats&&value.sharing)suggestSeats(value);
      snapshot={...value,namedCursor,quickSeats,pairs:extra?.snapshot()||[],overlay:overlayState,launcher:!!early};
      if(!session.recovery.anyHost()&&!snapshot.peers.some(row=>row.grant||row.allowed))unregister();
      emit({type:'play-status',snapshot});
    }
  });
  extra=new GamePairs(session,pairs,emit);
  const poll=()=>{
    extra.poll();
    if(pending&&now()>=pending.until)expireSelection();
    session.poll();
    if(activeToken&&!session.sharing&&!session.recovery.anyHost()&&![...session.peers.values()].some(e=>e.grant)){
      closePanel();session.select(null);
    }
    if(!session.peers.size&&!session.recovery.saved.size&&!session.game.continuation.pin?.waiting){clearInterval(timer);timer=null;}
  };
  function reconnecting(){
    // A verified delegated host can keep the previously selected window.
    // Capturing a new one still requires fresh local selection.
    const carry=session.game.continuation;
    const hosting=carry.pin?.role==='guest'&&(carry.pin.waiting?carry.valid():carry.canHold(session.game.owner));
    const participant=session.game.busy&&session.game.table?.series&&!session.game.table.host||
      [...session.recovery.saved].some(r=>r.pairId&&r.role==='guest');
    if(!hosting&&!participant&&(!mayRestore||session.game.phase!=='local'||session.game.busy||session.target||activeToken))return reset();
    endLauncher();clearPending();bindings.clear();
    for(const ep of [...session.peers.values()])session.drop(ep.peer,ep.channel);
    session.poll();
  }
  function reset(){
    endLauncher();closePanel();clearPending();clearInterval(timer);timer=null;
    bindings.clear();session.close();unregister();
  }
  function selection(token,owner,wholeWindow=false){
    const same=!session.sharing&&identical(session.target,owner);
    if(early){endLauncher();session.notify();}
    closePanel();clearPending();
    if(!same)session.select(null);
    if(validOwner(owner)){
      pending={token,owner,windowFrame:wholeWindow===true,until:now()+15000};
      expiry=setTimeout(expireSelection,15000);expiry.unref();
    }
  }
  handle('play',raw=>{
    if(!raw||typeof raw!=='object')return false;
    const {op,channel,peer,grant}=raw;
    if(op==='launcher')return configureLauncher(raw.enable);
    if(op==='share'){
      if(!pending||pending.token!==raw.token||now()>=pending.until)return false;
      activeToken=pending.token;windowFrame=pending.windowFrame;
      if(identical(session.target,pending.owner))session.hostState(true,false);
      else session.select(pending.owner);
      clearPending();startPanel();
      return true;
    }
    if(op==='playOptions'){
      if(!activeToken||raw.token!==activeToken||!session.sharing||!focused()||!probe?.approved||
        overlayState==='view-only'||typeof raw.namedCursor!=='boolean'||typeof raw.quickSeats!=='boolean')return false;
      if(namedCursor!==raw.namedCursor)clearDot();
      namedCursor=raw.namedCursor;quickSeats=raw.quickSeats;
      session.notify();return true;
    }
    if(op==='controllerCheck')return xbox.probe(session.target,raw.token);
    if(op==='seats'){
      const target=session.target;
      if(!target||!activeToken||raw.token!==activeToken||!focused())return null;
      if(overlayState==='view-only')return 'view-only';
      if(probe?.target===target&&now()-probe.at<1000)return probe.result;
      probe?.controller.abort();
      const controller=new AbortController();
      const result=Promise.resolve(seats(target,controller.signal)).then(value=>{
        if(controller.signal.aborted||session.target!==target||activeToken!==raw.token)return null;
        if(value==='view-only')lockViewOnly();
        else{
          probe.chrome=value==='turn-chrome';
          probe.approved=value==='turn'||probe.chrome;
        }
        return value;
      },()=>null);
      probe={target,result,controller,at:now()};
      return result;
    }
    if(op==='park'){
      if(!activeToken||raw.token!==activeToken||!session.sharing)return false;
      if(!session.recovery.anyHost()&&![...session.peers.values()].some(e=>e.grant?.retain&&e.grant.phase!=='offered')){
        closePanel();session.select(null);return true;
      }
      session.hostState(false,session.foreground);panel?.park?.();return true;
    }
    if(op==='end'){
      if(!activeToken||raw.token!==activeToken)return false;
      closePanel();session.select(null);return true;
    }
    if(op==='emergency'){emergency();return true;}
    if(typeof peer!=='string'||!peer.length||peer.length>128)return false;
    if(['pairRequest','pairAccept','pairEnd','pairClose','pairSignal'].includes(op))return extra.command(raw);
    if(['bind','drop','receive'].includes(op)){
      const id=(op==='bind'?extra.route(peer):session.peers.get(peer)?.route)?.pairId;
      if(raw.pairId!==id||id&&op==='bind'&&(!extra.bindable(peer,raw.run)||session.peers.has(peer)||raw.previous!==undefined))return false;
    }
    if(['gamePropose','gameDismiss','gameApprove','gameReturn'].includes(op)){
      const ep=session.peers.get(peer);
      return !!ep&&ep.channel===channel&&session.game.action(ep,op,raw.bid);
    }
    switch(op){
      case 'canRetry':return canRetry(peer,raw.role,channel);
      case 'bind':{
        if(raw.previous!==undefined&&!canRetry(peer,raw.role,raw.previous))return false;
        if(typeof channel!=='string'||channel.length!==36||!session.bind(peer,channel))return false;
        const {room,device,person,role,continuity}=session.peers.get(peer).route;
        bindings.delete(peer);
        if(bindings.size>=32)bindings.delete(bindings.keys().next().value);
        if(!raw.pairId)bindings.set(peer,{room,device,person,role,channel,continuity});
        session.discover(peer,channel);
        timer??=setInterval(poll,40);timer.unref();return true;
      }
      case 'drop':
        if(typeof channel!=='string')return false;
        if(raw.pairId){
          // A delayed close must match both the current channel and attempt.
          if(session.peers.get(peer)?.channel!==channel)return false;
          return extra.command({op:'pairClose',peer,id:raw.pairId,run:raw.run});
        }
        session.drop(peer,channel);return true;
      case 'receive':
        if(typeof raw.fast!=='boolean')return false;
        return session.receive(peer,channel,raw.data,raw.fast);
      case 'offer':{
        if(!focused()||raw.token!==activeToken||!activeToken)return false;
        if(raw.virtualXbox!==undefined)return false;
        return offer(peer,channel,raw.mode,raw.slot,raw.request,raw.text,raw.confirmXbox,raw.addressBar);
      }
      case 'turnAllow':
        if(!focused()||raw.token!==activeToken||!activeToken||typeof raw.allowed!=='boolean')return false;
        return allow(peer,channel,raw.allowed);
      case 'turnTake':return session.turns.take(peer,channel,raw.pass);
      case 'seatProbe':return focused()&&session.discover(peer,channel);
      case 'seatRequest':return session.requestSeat(peer,channel,raw.mode,raw.slot);
      case 'seatDismiss':return focused()&&session.dismissSeat(peer,channel,raw.request);
      case 'accept':{
        if(raw.mappedPad!==undefined&&typeof raw.mappedPad!=='boolean')return false;
        // Only a successful local guest acceptance can produce this event.
        // Never put the guest's choice of input device on the wire.
        if(raw.confirmXbox&&raw.mappedPad||!session.accept(peer,grant,raw.text,raw.confirmXbox))return false;
        recordDevice?.(raw.mappedPad===true,raw.text===true);
        return true;
      }
      case 'decline':case 'stop':
        session.stop(peer,grant,op==='decline'?'declined':['focus','view','pad'].includes(raw.reason)?raw.reason:'stopped');return true;
      case 'pause':return session.away(peer,grant);
      case 'resume':return session.back(peer,grant,raw.round);
      case 'key':return session.key(peer,grant,raw.state,raw.round);
      case 'sample':session.sample(peer,grant,raw.state,raw.round);return true;
      default:return false;
    }
  });
  return {reset,reconnecting,selection,cancelSelection,poll,stopInputs:emergency,
    releasing:()=>session.closing.size>0,whenReleased:()=>session.whenReleased(),
    captureAuthority:role=>session.game.capture(role),snapshot:()=>snapshot,blur(){
    for(const ep of session.peers.values())if(session.game.role(ep)==='guest'&&ep.grant&&ep.grant.phase!=='offered')session.away(ep.peer,ep.grant.id);
  }};
}
module.exports={playIPC,suggestSeats};
