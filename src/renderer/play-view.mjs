// Ephemeral view-only hints use the room media path, never the input device,
// chat history or the control-message budget. No names or grant IDs on wire.
export function viewHint(media,packet,via=null,now=performance.now()){
  if(media.closed||!media.session.direct||media.session.groupVoice||!Array.isArray(packet)||
    ![1,3,4].includes(packet.length)||!packet.every(Number.isSafeInteger))return;
  const [slot,a,b,nick]=packet;
  const presenter=media.peers.find(p=>p.slot===slot);
  if(!presenter?.sharing||!media.allowed(slot,'screen')||media.videoSource(slot)!=='screen')return;
  if(via){
    if(media.endpoints.get(via.id)!==via||via.directRouteRevoked||slot===media.selfSlot||
      (media.isHost?presenter.id!==via.id||slot!==via.remoteSlot:via.id!==media.session.hostId))return;
    if(!via.hintBudget||now-via.hintBudget.at>=1000)via.hintBudget={at:now,n:0};
    if(++via.hintBudget.n>40)return;
  }else if(slot!==media.selfSlot)return;
  if(packet.length===4&&(a<0||a>65535||b<0||b>65535||nick!==-1&&
     (nick===slot||!media.peers.some(p=>p.slot===nick))))return;
  if(packet.length===3&&(a<1||a>8||b<0||b>3000))return;
  if(!via||media.isHost){
    const data=JSON.stringify({playView:packet});
    for(const ep of media.endpoints.values()){
      if(ep===via||ep.directRouteRevoked||ep.channel?.readyState!=='open'||ep.channel.bufferedAmount>4096)continue;
      if(!media.isHost&&ep.id!==media.session.hostId)continue;
      // A delegated player's direct video can be paired with relayed audio.
      // Keep hints on the selected screen even for this audio-only subscription.
      if(media.isHost&&media.screenSubscriptions?.enabled&&ep.screenSubscriptions&&
         !media.screenSubscriptions.sees(ep.screenView,ep.id,slot))continue;
      if(media.directCheckPolicy()===null&&(ep.directPreferred||ep.directUpgrade?.job?.tried))continue;
      try{ep.channel.send(data);}catch{} // No retry or queued pointer positions.
    }
  }
  media.onPlayView?.(presenter.id,packet);
}

export function playView({$,state,t}){
  const video=$('remoteVideo'),dot=$('playDot'),arrow=dot.querySelector('svg'),name=dot.querySelector('b');
  const metrics=[$('playLatency'),$('playMyLatency')];
  let timer,expiry,turn='',last=null;
  function hide(){clearTimeout(timer);dot.hidden=true;name.textContent='';}
  function forget(){clearTimeout(expiry);for(const el of metrics)el.hidden=true;}
  function reset(){hide();forget();last=null;}
  function receive(peer,packet){
    if(state.controlLost||!state.session||state.selectedPeerId!==peer||video.hidden)return;
    const [,x,y,nick]=packet;
    if(packet.length===1)return hide();
    if(packet.length===3){
      if(!turn||turn.peer!==peer||turn.slot!==x)return;
      for(const el of metrics){
        el.hidden=false;el.textContent=y+t(' мс',' ms');
        el.title=t('Отклик управления с учётом опроса устройства. Без задержки видео.','Control round trip including input sampling. Excludes video delay.');
        el.dataset.quality=y<70?'good':y<140?'fair':'slow';
      }
      clearTimeout(expiry);expiry=setTimeout(forget,4800);return;
    }
    const w=video.clientWidth,h=video.clientHeight,vw=video.videoWidth,vh=video.videoHeight;
    if(!vw||!vh||!w||!h||video.paused||video.ended)return hide();
    const scale=Math.min(w/vw,h/vh);
    const px=video.offsetLeft+(w-vw*scale)/2+(vw*scale-1)*x/65535;
    const py=video.offsetTop+(h-vh*scale)/2+(vh*scale-1)*y/65535;
    dot.hidden=false;
    arrow.style.transform='translate('+Math.round(px-2)+'px,'+Math.round(py-2)+'px)';
    const display=nick<0?'':String(state.peers.find(p=>p.slot===nick)?.name||'').slice(0,32);
    if(name.textContent!==display)name.textContent=display;
    name.style.left=Math.max(0,Math.min(px+8,dot.clientWidth-name.offsetWidth-2))+'px';
    name.style.top=Math.max(0,py+48>dot.clientHeight?py-24:py+24)+'px';
    clearTimeout(timer);timer=setTimeout(hide,1600);
  }
  function status(s){
    const active=s?.peers?.find(p=>p.phase==='active'&&p.grant);
    if(turn?.grant!==active?.grant)forget();
    turn=active?.gameRole==='guest'?active:null;
    if(active?.gameRole!=='host'||!s.sharing||!state.playToken||!state.media||!Number.isInteger(active.responseMs))return;
    const now=performance.now();
    if(last?.id===active.grant&&now-last.at<900)return;
    last={id:active.grant,at:now};
    viewHint(state.media,[state.media.selfSlot,active.slot,active.responseMs]);
  }
  function point(e){
    const media=state.media;
    if(!media||!state.playToken||state.playToken!==e.token||state.controlLost||state.captureKind!=='screen')return;
    const nick=e.peer?state.peers.find(p=>p.id===e.peer)?.slot??-1:-1;
    viewHint(media,e.hide?[media.selfSlot]:[media.selfSlot,e.x,e.y,nick]);
  }
  return {point,status,receive,reset};
}
