import {paintAvatar} from './profile-appearance.mjs';
import {tr} from './locale.mjs';
import {playbackCounters} from './stream-inspector.mjs';

export function voiceStrength(level){
  return level>0.045?Math.min(1,Math.sqrt((level-0.045)/0.55)):0;
}

// Request a single new frame only when the selected thumbnail is visible and
// its refresh interval has elapsed. Never keep a frame-rate callback loop.
// The generation guard also invalidates a callback already dispatched when
// the view, source or room changes.
export function previewFramePump({visible,draw,clock=()=>performance.now(),interval=1500}){
  let target=null,pending=null,generation=0,next=0,lastPresented=null,lastFallback=null;
  function cancel(){
    if(!pending)return;
    const request=pending;pending=null;generation++;
    try{request.player.cancelVideoFrameCallback?.(request.handle);}catch{}
  }
  function invalidate(){cancel();generation++;next=0;lastPresented=lastFallback=null;}
  function clear(){invalidate();target=null;}
  function render(metadata){
    if(!target||!visible(target.id,target.player))return;
    const now=clock();if(now<next)return;
    next=now+interval;
    const number=metadata?.presentedFrames;
    if(Number.isSafeInteger(number)&&number>=0){
      if(lastPresented===number)return;
      lastPresented=number;
    }else{
      const counters=playbackCounters(target.player);
      const displayed=counters?counters.total-counters.dropped:null;
      if(displayed!==null&&lastFallback===displayed)return;
      lastFallback=displayed;
    }
    draw(target.id,target.player);
  }
  function tick(){
    if(!target||!visible(target.id,target.player)){cancel();return;}
    if(pending||clock()<next)return;
    const {player}=target;
    if(!target.fallback&&typeof player.requestVideoFrameCallback==='function'){
      const current=target,token=generation,request={player,handle:null};pending=request;
      try{
        request.handle=player.requestVideoFrameCallback((_time,metadata)=>{
          if(pending!==request||generation!==token||target!==current)return;
          pending=null;render(metadata);
        });
        return;
      }catch{pending=null;target.fallback=true;}
    }
    // Older engines may have playback counters but no frame callbacks. Use
    // the same bounded refresh cadence and skip unchanged counter values.
    render();
  }
  function set(id,player,metadata){
    if(!target||target.id!==id||target.player!==player){clear();target={id,player,fallback:false};}
    if(metadata){cancel();render(metadata);}else tick();
  }
  return {set,tick,invalidate,clear};
}

export function roomPortraits({grid,speakers,state,direct,mixer,mix,soundMenu,watch,ownLevel}){
  const tiles=new Map();
  const room=grid.closest('main');
  const stage=speakers.parentElement;
  let timer,scope,previewId;
  function visible(){
    return !room.hidden && !grid.hidden && !document.hidden && (!document.fullscreenElement || document.fullscreenElement.contains(grid));
  }
  const previews=previewFramePump({visible:(id,player)=>{
    const item=tiles.get(id);
    return visible()&&!!item?.inView&&id===state.selectedPeerId&&!state.controlLost&&player.videoWidth>0&&player.readyState>=2;
  },draw:drawPreview});
  const observer=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{
    for(const entry of entries){
      const item=tiles.get(entry.target.dataset.peerId);
      if(item?.tile===entry.target)item.inView=entry.isIntersecting&&entry.intersectionRatio>0;
    }
    previews.tick();
  },{threshold:[0,0.01]}):null;
  function hideSpeaker(item){
    item.speaker?.remove();item.speaker=null;
  }
  function drawSpeaker(item,peer,strength,now){
    if(strength){
      item.lastSpoke=now;
      if(!item.speaker){
        const card=document.createElement('li');
        card.className='stream-speaker';card.style.order=String(peer.slot);
        const portrait=document.createElement('span');portrait.className='room-avatar';
        const name=document.createElement('bdi');
        card.append(portrait,name);speakers.append(card);
        item.speaker=card;
      }
      paintAvatar(item.speaker.firstChild,peer.name,item.photo);
      if(item.speaker.lastChild.textContent!==item.caption.textContent)item.speaker.lastChild.textContent=item.caption.textContent;
      item.speaker.classList.remove('fading');
    }else if(item.speaker){
      // Keep the name readable across short gaps between syllables.
      const quiet=now-item.lastSpoke;
      if(quiet>=480)hideSpeaker(item);
      else if(quiet>=320)item.speaker.classList.add('fading');
    }
  }
  function tick(){
    const full=document.fullscreenElement===stage && !!state.selectedPeerId && !room.hidden && !document.hidden;
    const showGrid=visible(),now=performance.now();
    if(!full && speakers.childElementCount)for(const item of tiles.values())hideSpeaker(item);
    previews.tick();
    if(!full && !showGrid)return;
    for(const p of state.peers){
      const item=tiles.get(p.id);if(!item)continue;
      const own=p.id===state.session?.selfId;
      const setting=own?null:mixer.getSetting(p.id,'voice');
      const muted=p.micMuted||state.controlLost||((own||state.media?.isHost)&&!state.media?.allowed(p.slot,'voice'))||
        (own?state.micMuted:mixer.deafened||setting.muted||!setting.active||!setting.volume);
      const level=muted?0:own?ownLevel():mixer.voiceLevel(p.id);
      const strength=voiceStrength(level);
      if(full){
        if(muted)hideSpeaker(item);
        else drawSpeaker(item,p,strength,now);
      }
      if(!showGrid)continue;
      const value=strength?String(Math.round(strength*12)/12):'0';
      if(item.tile.style.getPropertyValue('--voice-level')!==value)item.tile.style.setProperty('--voice-level',value);
      item.tile.classList.toggle('is-speaking',strength>0);
    }
  }
  document.addEventListener('fullscreenchange',tick);
  document.addEventListener('visibilitychange',tick);
  function sync(){
    mix.sync();
    const live=!!state.session;
    if(!live){clearInterval(timer);timer=null;clearPreview();}
    if(scope!==state.session?.mixRoom){
      clearPreview();soundMenu.prune(new Set());for(const item of tiles.values()){observer?.unobserve(item.tile);item.tile.remove();hideSpeaker(item);}tiles.clear();scope=state.session?.mixRoom;
    }
    const ids=new Set(live?state.peers.map(p=>p.id):[]);
    soundMenu.prune(ids);
    for(const [id,item] of tiles)if(!ids.has(id)){if(id===previewId)clearPreview();observer?.unobserve(item.tile);item.tile.remove();hideSpeaker(item);tiles.delete(id);}
    if(!live)return;
    const data=direct()?.active()?direct().raw():null;
    for(const p of state.peers){
      let item=tiles.get(p.id);
      if(!item){
        const tile=document.createElement('div');tile.className='voice-tile';tile.dataset.peerId=p.id;tile.dataset.slot=p.slot;tile.setAttribute('role','listitem');
        const portrait=document.createElement('span');portrait.className='room-avatar';
        const caption=document.createElement('span');caption.className='voice-name';
        const status=document.createElement('span');status.className='voice-state';
        const labels=document.createElement('div');labels.className='tile-caption';labels.append(caption,status);
        const screen=document.createElement('button');screen.type='button';screen.className='tile-watch';screen.hidden=true;
        screen.onclick=()=>watch(p.id);
        tile.append(portrait,labels,screen);soundMenu.mount(tile,p,p.id===state.session.selfId);grid.append(tile);
        item={tile,portrait,caption,status,screen,inView:!observer};tiles.set(p.id,item);observer?.observe(tile);
      }
      const own=p.id===state.session.selfId;
      const person=(state.session.direct||state.session.groupVoice) && data?.mixRoom===state.session.mixRoom && data?.roomContacts?.[p.id];
      const photo=own?data?.me?.avatar:data?.friends.find(f=>person===f.id&&f.state==='friend')?.avatar;
      item.photo=photo;
      paintAvatar(item.portrait,p.name,photo);
      item.tile.classList.toggle('own-card',own);
      item.caption.textContent=p.name+(own?tr(' · вы'):'');
      refreshSound(p);
      item.tile.classList.toggle('mic-off',p.micMuted);
    }
    tick();
    if(!timer && tiles.size)timer=setInterval(tick,80);
  }
  function refreshSound(p){
    const item=tiles.get(p.id);if(!item)return;
    const own=p.id===state.session?.selfId;
    const connection=own?'connected':state.connectionStates.get(state.session.role==='host'?p.id:state.session.hostId);
    const status=[];
    if(p.sharing)status.push(tr(state.media?.videoSource(p.slot)==='camera'?'Камера':'Трансляция'));
    if(!own && mixer.getSetting(p.id,'voice').muted)status.push(tr('Заглушён у вас'));
    else if(p.micMuted)status.push(tr('Микрофон выключен'));
    if(connection && connection!=='connected')status.push(tr(connection==='failed'||connection==='unreachable'?'Нет медиа-связи':'Соединение…'));
    if(!status.length && p.slot===0&&!state.session.groupVoice)status.push(tr('Создатель'));
    item.status.textContent=status.join(' · ');
    soundMenu.draw(item.tile,p,own);
  }
  function screens(shares,selected){
    if(previewId!==selected || state.controlLost){clearPreview();previewId=selected;}
    for(const [id,item] of tiles){
      const share=shares.find(p=>p.id===id),active=!!share && id===selected;
      item.tile.classList.toggle('selected-screen',active);
      const needsView=share&&share.id!==state.session?.selfId&&(state.media?.visualNeedsSelection(share.slot)??true);
      item.screen.hidden=!!state.controlLost || !share || active || (!needsView&&shares.length<2);
      if(share){
        const label=tr('Смотреть трансляцию ')+share.name;
        item.screen.setAttribute('aria-label',label);item.screen.title=label;
        item.screen.setAttribute('aria-pressed',String(active));
        item.screen.textContent=tr('Смотреть');
      }
      if((!active || !share || share.shareTitle!==item.source || state.controlLost) && item.thumbnail){
        item.thumbnail.remove();item.thumbnail=null;
      }
      if(active && share.shareTitle!==item.source)previews.invalidate();
      item.source=share?.shareTitle;
    }
  }
  function clearPreview(){
    previews.clear();
    const item=tiles.get(previewId);
    if(item?.thumbnail){item.thumbnail.remove();item.thumbnail=null;}
    previewId=null;
  }
  function preview(id,player,metadata){
    const item=tiles.get(id);
    if(!item || id!==state.selectedPeerId || state.controlLost || !player.videoWidth || player.readyState<2)return;
    previewId=id;previews.set(id,player,metadata);
  }
  function drawPreview(id,player){
    const item=tiles.get(id);if(!item)return;
    if(!item.thumbnail){
      const thumbnail=document.createElement('canvas');thumbnail.className='tile-screen-image';thumbnail.setAttribute('aria-hidden','true');
      thumbnail.width=112;thumbnail.height=64;item.tile.prepend(thumbnail);item.thumbnail=thumbnail;
    }
    const canvas=item.thumbnail,context=canvas.getContext('2d');
    if(!context)return;
    const scale=Math.min(canvas.width/player.videoWidth,canvas.height/player.videoHeight);
    const w=player.videoWidth*scale,h=player.videoHeight*scale;
    try{context.clearRect(0,0,canvas.width,canvas.height);context.drawImage(player,(canvas.width-w)/2,(canvas.height-h)/2,w,h);}catch{}
  }
  return {sync,refreshSound,screens,preview,clearPreview};
}
