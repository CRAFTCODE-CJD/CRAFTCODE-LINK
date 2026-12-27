// A frozen last frame can outlive an ICE restart. Only the currently visible
// stream can re-arm input, and only after a frame presented since the pause.
// wait(key) means pending or ready. Recheck isReady(key) in ready(key) and
// clear() on revocation. A new pause or grant must use a new key.
export function freshFrameGate(video,ready,now=()=>performance.now()){
  const doc=video.ownerDocument||globalThis.document;
  const maxAge=350;
  let current=null;
  function clear(){
    const old=current;current=null;
    if(!old)return;
    old.events.abort();
    if(old.handle!=null)try{video.cancelVideoFrameCallback?.(old.handle);}catch{}
  }
  function track(){
    if(!doc?.hasFocus?.()||doc.hidden||(doc.visibilityState&&doc.visibilityState!=='visible'))return null;
    if(video.hidden||video.paused||video.ended||video.isConnected===false)return null;
    const tracks=video.srcObject?.getVideoTracks?.();
    if(tracks?.length!==1)return null;
    const item=tracks[0];
    return item.readyState==='live'&&!item.muted&&item.enabled!==false?item:null;
  }
  function matches(key){
    if(!current||current.key!==key)return false;
    if(current.stream===video.srcObject&&current.track===track())return true;
    clear();return false;
  }
  function isReady(key){
    if(!matches(key)||current.presented==null)return false;
    const age=now()-current.presented;
    if(age>=0&&age<=maxAge&&video.videoWidth!==0)return true;
    clear();return false;
  }
  function request(job){
    try{
      job.handle=video.requestVideoFrameCallback((_,frame)=>{
        // Cancellation cannot retract a callback already dispatched.
        if(current!==job||!matches(job.key))return;
        job.handle=null;
        const shown=frame?.presentationTime,received=frame?.receiveTime,clock=now();
        // receiveTime, when provided for WebRTC, also excludes packets that
        // sat in the old playback buffer until after the reconnect.
        if(!Number.isFinite(shown)||shown<=job.after||shown>clock||clock-shown>maxAge||
           (Number.isFinite(received)&&received>0&&received<=job.after)||video.videoWidth===0){
          request(job);return;
        }
        job.presented=shown;
        ready(job.key);
      });
      return true;
    }catch{clear();return false;}
  }
  function wait(key){
    if(matches(key)&&(current.handle!=null||isReady(key)))return true;
    clear();
    const item=track();
    if(!item||typeof key!=='string'||!key||typeof video.requestVideoFrameCallback!=='function')return false;
    const job=current={key,stream:video.srcObject,track:item,after:now(),events:new AbortController()};
    for(const [target,event] of [[doc.defaultView,'blur'],[doc,'visibilitychange'],[video,'pause'],
      [video,'emptied'],[item,'mute'],[item,'ended'],[job.stream,'removetrack']]){
      target?.addEventListener?.(event,clear,{signal:job.events.signal});
    }
    return request(job);
  }
  return {wait,isReady,clear};
}
