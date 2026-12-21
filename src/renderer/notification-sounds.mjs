// All notification audio is routed to the selected local output. A single player
// keeps a burst of messages from interrupting a ring or stacking chimes.
export function notificationSounds({state,settings,routeCue,onPreview=()=>{}}) {
  let active=null,lastMessage=-Infinity;
  const volume=()=>Math.max(0,Math.min(1,settings.cueVolume/100));
  function allowed(kind,preview){
    const enabled=kind==='message'?settings.cueMessages:kind==='joined'?(settings.cueJoined??settings.cueEnabled):
      kind==='ended'?(settings.cueEnded??settings.cueEnabled):settings.cueEnabled;
    return volume()>0 && !state.deafened && !state.sharing && !(settings.streamerPrivacy===true&&state.captureBusy) && (preview || (enabled && !settings.dnd));
  }
  function hush(kind){
    const item=active;
    if(!item || (kind && item.kind!==kind))return;
    active=null;
    if(item.preview)onPreview(null);
    clearTimeout(item.timer);
    item.audio.onended=item.audio.onerror=null;
    item.audio.pause();
    item.unroute?.();
  }
  function play(kind,preview=false,repeat=false){
    if(preview&&active?.preview&&active.kind===kind)return hush();
    if(!allowed(kind,preview)){
      if(preview)onPreview(null,volume()===0?'volume':state.deafened?'muted':'sharing');
      return;
    }
    if(active?.kind==='ring'&&!active.preview&&(preview||kind!=='ring'))return;
    const now=performance.now();
    if(kind==='message' && !preview){
      if(active?.kind==='ring' || now-lastMessage<1200)return;
      lastMessage=now;
    }
    hush();
    const audio=new Audio(new URL('./assets/'+kind+'.wav',import.meta.url));
    const item=active={audio,kind,preview};
    if(preview)onPreview(kind);
    const stop=()=>{if(active===item)hush();};
    const failed=()=>{
      if(active!==item)return;
      stop();
      if(preview)onPreview(null,'unavailable');
    };
    audio.onerror=failed;
    async function start(){
      if(active!==item)return;
      if(!allowed(kind,preview))return stop();
      audio.volume=volume();
      try{await audio.play();}catch{failed();}
    }
    audio.onended=()=>{
      if(active!==item)return;
      if(repeat && kind==='ring' && allowed(kind,preview)){
        item.timer=setTimeout(()=>{audio.currentTime=0;void start();},2800);
      }else stop();
    };
    void (async()=>{
      // The exit cue outlives the room mixer.
      if(kind!=='ended')item.unroute=routeCue(audio)||null;
      if(!item.unroute && settings.outputDevice && audio.setSinkId)await audio.setSinkId(settings.outputDevice);
      await start();
    })().catch(failed);
  }
  function refresh(){
    if(!active)return;
    if(allowed(active.kind,active.preview))active.audio.volume=volume();
    else hush();
  }
  return {play,hush,refresh,stopPreview(){if(active?.preview)hush();}};
}
