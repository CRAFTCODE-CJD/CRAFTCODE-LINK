// Window messages stay in this document. The shared texture is consumed by
// preload, so neither the native handle nor the frame pixels cross app IPC.
const sessions=new Map(),tracks=new WeakMap();
if(typeof window!=='undefined')window.addEventListener('message',event=>{
  if(event.source!==window||event.data?.kind!=='link-wgc')return;
  const {token,frame,ended}=event.data;
  const capture=sessions.get(token);
  if(!capture){frame?.close();return;}
  if(ended)capture.end(true);
  else if(frame instanceof VideoFrame)void capture.accept(frame);
  else if(event.data.waiting===true)capture.waitForWindow();
});

export function stopVisual(stream){
  for(const track of stream?.getTracks()||[]){
    const session=tracks.get(track);
    if(session)session.end(false);
    else track.stop();
  }
}
export const nativeGame=track=>tracks.get(track);

// With one viewer, let the D3D video processor downscale directly into
// the encoder texture. Never compound this with WebRTC's spatial scale.
const widths=new Map([[540,960],[720,1280],[900,1600],[1080,1920],[1440,2560]]);
export function gameSize(height,apply){
  let limit=Infinity,actual=height,tail=Promise.resolve(),shared=false;
  function update(){
    const target=shared?height:Math.min(height,limit);
    tail=tail.then(async()=>{
      if(target===actual)return true;
      if(!await apply({width:widths.get(target),height:target}))return false;
      actual=target;
      return true;
    });
    return tail;
  }
  return {
    resize(profile){height=profile.height;return update();},
    // A second encoder may attach after the room already downscaled the
    // texture. Apply any per-viewer limit only to its own encoder then.
    shared(value){
      if(shared===value)return null;
      shared=value;
      return update();
    },
    async adapt(viewers,network,viewer){
      const target=Math.min(network||Infinity,viewer||Infinity);
      const single=viewers===1&&(target===Infinity||widths.has(target));
      limit=single?target:Infinity;
      const ok=await update();
      return single&&ok&&!shared;
    },
  };
}

export async function captureGame(api,token,{width,height},signal,onWaiting=()=>{}){
  if(!api.gameCapture||typeof MediaStreamTrackGenerator!=='function'||typeof VideoFrame!=='function'||
    !token||signal.aborted)return null;
  let track,writer;
  try{
    track=new MediaStreamTrackGenerator({kind:'video'});
    writer=track.writable.getWriter();
  }catch{track?.stop();return null;}
  let first,timer,done=false,writing=false,live=false,waiting=false;
  const opened=performance.now();
  const started=new Promise(resolve=>{first=resolve;});
  const send=(op,params={})=>api.gameCapture({op,token,...params}).catch(()=>false);
  const cancel=()=>session.end(false);
  const clearWait=()=>{
    if(waiting){waiting=false;onWaiting(false);}
  };
  const session={
    ...gameSize(height,dimensions=>send('resize',dimensions)),
    waitForWindow(){
      if(done||live||waiting||writing||session.height)return;
      waiting=true;
      clearTimeout(timer);
      timer=setTimeout(cancel,Math.max(0,12500-(performance.now()-opened)));
      onWaiting(true);
    },
    async accept(frame){
      if(done||writing){frame.close();return;}
      writing=true;
      try{
        session.height=frame.displayHeight;
        // A launcher can turn into a QHD game on the same track. Remember
        // the largest real frame for codec selection only. Network scaling
        // must never toggle the encoder on each step.
        const pixels=frame.displayWidth*frame.displayHeight;
        if(!session.peak||pixels>session.peak.width*session.peak.height)
          session.peak={width:frame.displayWidth,height:frame.displayHeight};
        await writer.write(frame);
        first(true);
      }catch{session.end(true);}
      finally{frame.close();writing=false;}
    },
    end(notify){
      if(done)return;
      done=true;
      sessions.delete(token);
      tracks.delete(track);
      signal.removeEventListener('abort',cancel);
      first(false);
      void writer.abort().catch(()=>{});
      track.stop();
      if(live)void send('stop');
      if(live&&notify)track.dispatchEvent(new Event('ended'));
    },
  };
  sessions.set(token,session);
  tracks.set(track,session);
  signal.addEventListener('abort',cancel,{once:true});
  timer=setTimeout(cancel,2400);
  let confirmed=false;
  try{
    if(await send('start',{width,height})&&await started&&!done){
      clearWait();
      if(!done)confirmed=await send('ready');
      if(confirmed&&!done){
        live=true;
        return new MediaStream([track]);
      }
    }
    cancel();
    clearWait();
    // User cancellation consumes consent. Only a genuine failed attempt
    // may hand the still-pending selection to Chromium.
    await send(signal.aborted||confirmed?'cancel':'stop');
    return null;
  }finally{clearTimeout(timer);clearWait();}
}

// A display-capture track may be "live" before the first frame exists.
// Observe a short-lived clone so cancelling this read cannot stop the
// actual share. No drawing, recording or pixel readback is needed.
export async function windowFrameReady(track,signal,timeout=2400){
  if(!track||track.readyState!=='live'||signal.aborted)return false;
  if(nativeGame(track))return true; // captureGame already awaited the first write.
  let clone,reader,timer,stopped=false,resolve;
  const cancelled=new Promise(done=>{resolve=done;});
  const stop=()=>{stopped=true;resolve(false);};
  try{
    clone=track.clone();
    reader=new MediaStreamTrackProcessor({track:clone,maxBufferSize:1}).readable.getReader();
    signal.addEventListener('abort',stop,{once:true});
    track.addEventListener('ended',stop,{once:true});
    timer=setTimeout(stop,timeout);
    const first=async()=>{
      while(!stopped){
        const {value,done}=await reader.read();
        if(done||!value)return false;
        try{
          const {displayWidth:w,displayHeight:h}=value;
          // Ignore the wide, title-only strip seen on Windows restore.
          if(w>1&&h>1&&!(h<=84&&w<=480&&w>=h*4))
            return !stopped&&!signal.aborted&&track.readyState==='live';
        }finally{value.close();}
      }
      return false;
    };
    return await Promise.race([first(),cancelled]);
  }catch{return false;}
  finally{
    stopped=true;clearTimeout(timer);
    signal.removeEventListener('abort',stop);
    track.removeEventListener('ended',stop);
    void reader?.cancel().catch(()=>{});
    clone?.stop();
  }
}
