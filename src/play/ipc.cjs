'use strict';
const {PlaySession}=require('./session.cjs');
const {openDevice,availableSeats}=require('./device.cjs');
const {validOwner,identical}=require('../window-sources.cjs');
const stopKey='Control+Shift+F9';

function playIPC({handle,route,emit,focused,shortcut,now=()=>performance.now(),open=openDevice,seats=availableSeats,overlay}){
  let pending=null,expiry=null,activeToken='',timer=null,registered=false,probe=null,panel=null,overlayState='',snapshot;
  function clearPending(){
    clearTimeout(expiry);expiry=null;pending=null;
  }
  function expireSelection(){
    clearPending();
    if(!session.sharing)session.select(null);
  }
  function closePanel(){
    // Invalidate callbacks before destroying the native window and its watcher.
    const old=panel;panel=null;activeToken='';overlayState='';
    probe?.controller.abort();probe=null;
    try{old?.close();}catch{} // The game or overlay may have already exited.
  }
  function offer(peer,channel,mode,slot){
    if(!session.sharing||overlay&&!panel)return false;
    if(!register())return 'shortcut';
    const ok=session.offer(peer,channel,mode,slot);
    if(!ok&&![...session.peers.values()].some(e=>e.grant))unregister();
    return ok;
  }
  function startPanel(){
    if(!overlay)return;
    const token=activeToken;
    const valid=()=>token&&token===activeToken&&!!session.target;
    try{
      const next=overlay({target:session.target,
        read:()=>valid()?snapshot:null,
        foreground:active=>{if(valid())session.hostState(session.sharing,active);},
        gone:()=>{if(valid()){closePanel();session.stopAll('window');session.select(null);}},
        offer:(peer,channel,mode,slot)=>valid()&&offer(peer,channel,mode,slot),
        revoke:(peer,grant)=>{if(valid())session.stop(peer,grant);},
        status:value=>{
          if(!valid()||value===overlayState)return;
          overlayState=value;session.notify();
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
  const session=new PlaySession({route,open,focused,now,
    send:(peer,channel,data,fast)=>{
      emit({type:'play-packet',peer,channel,data,fast});return true;
    },
    changed:value=>{
      snapshot={...value,overlay:overlayState};
      if(!snapshot.peers.some(row=>row.grant))unregister();
      emit({type:'play-status',snapshot});
    }
  });
  const poll=()=>{
    if(pending&&now()>=pending.until)expireSelection();
    session.poll();
    if(activeToken&&!session.sharing&&![...session.peers.values()].some(e=>e.grant)){
      closePanel();session.select(null);
    }
    if(!session.peers.size){clearInterval(timer);timer=null;}
  };
  function reset(){
    closePanel();clearPending();clearInterval(timer);timer=null;
    session.close();unregister();
  }
  function selection(token,owner){
    const same=!session.sharing&&identical(session.target,owner);
    closePanel();clearPending();
    if(!same)session.select(null);
    if(validOwner(owner)){
      pending={token,owner,until:now()+15000};
      expiry=setTimeout(expireSelection,15000);expiry.unref();
    }
  }
  handle('play',raw=>{
    if(!raw||typeof raw!=='object')return false;
    const {op,channel,peer,grant}=raw;
    if(op==='share'){
      if(!pending||pending.token!==raw.token||now()>=pending.until)return false;
      activeToken=pending.token;
      if(identical(session.target,pending.owner))session.hostState(true,false);
      else session.select(pending.owner);
      clearPending();startPanel();
      return true;
    }
    if(op==='seats'){
      const target=session.target;
      if(!target||!activeToken||raw.token!==activeToken||!focused())return null;
      if(probe?.target===target&&now()-probe.at<1000)return probe.result;
      probe?.controller.abort();
      const controller=new AbortController();
      const result=Promise.resolve(seats(target,controller.signal)).then(value=>
        !controller.signal.aborted&&session.target===target&&activeToken===raw.token?value:null,()=>null);
      probe={target,result,controller,at:now()};
      return result;
    }
    if(op==='park'){
      if(!activeToken||raw.token!==activeToken||!session.sharing)return false;
      if(![...session.peers.values()].some(e=>e.grant?.retain&&e.grant.phase!=='offered')){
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
    switch(op){
      case 'bind':
        if(typeof channel!=='string'||channel.length!==36||!session.bind(peer,channel))return false;
        timer??=setInterval(poll,40);timer.unref();return true;
      case 'drop':
        if(typeof channel!=='string')return false;
        session.drop(peer,channel);return true;
      case 'receive':
        if(typeof raw.fast!=='boolean')return false;
        return session.receive(peer,channel,raw.data,raw.fast);
      case 'offer':{
        if(!focused()||raw.token!==activeToken||!activeToken)return false;
        return offer(peer,channel,raw.mode,raw.slot);
      }
      case 'accept':return session.accept(peer,grant);
      case 'decline':case 'stop':
        session.stop(peer,grant,op==='decline'?'declined':['focus','view','pad'].includes(raw.reason)?raw.reason:'stopped');return true;
      case 'pause':return session.away(peer,grant);
      case 'resume':return session.back(peer,grant,raw.round);
      case 'sample':session.sample(peer,grant,raw.state,raw.round);return true;
      default:return false;
    }
  });
  return {reset,selection,poll,blur(){
    for(const ep of session.peers.values())if(ep.route.role==='guest'&&ep.grant&&ep.grant.phase!=='offered')session.away(ep.peer,ep.grant.id);
  }};
}
module.exports={playIPC};
