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
  let limit=Infinity,actual=height,tail=Promise.resolve();
  function update(){
    const target=Math.min(height,limit);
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
    async adapt(viewers,network,viewer){
      const target=Math.min(network||Infinity,viewer||Infinity);
      const single=viewers===1&&(target===Infinity||widths.has(target));
      limit=single?target:Infinity;
      const ok=await update();
      return single&&ok;
    },
  };
}

export async function captureGame(api,token,{width,height},signal){
  if(!api.gameCapture||typeof MediaStreamTrackGenerator!=='function'||typeof VideoFrame!=='function'||
    !token||signal.aborted)return null;
  let track,writer;
  try{
    track=new MediaStreamTrackGenerator({kind:'video'});
    writer=track.writable.getWriter();
  }catch{track?.stop();return null;}
  let first,done=false,writing=false,live=false;
  const started=new Promise(resolve=>{first=resolve;});
  const send=(op,params={})=>api.gameCapture({op,token,...params}).catch(()=>false);
  const cancel=()=>session.end(false);
  const session={
    ...gameSize(height,dimensions=>send('resize',dimensions)),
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
  // main may spend up to ~2.2 s re-inspecting the window owner before WGC
  // starts, then waits 3.5 s for the first frame plus a 300 ms reopen retry.
  // Cancelling at 2.4 s aborted captures main was still legitimately retrying.
  const timer=setTimeout(cancel,7000);
  try{
    if(await send('start',{width,height})&&await started&&!done&&await send('ready')&&!done){
      live=true;
      return new MediaStream([track]);
    }
    cancel();
    // Wait for the worker to stop before requesting Chromium's capture.
    await send('stop');
    // A WGC OS refusal/owner invalidation also consumed the one-time
    // selection in main. Ask explicitly instead of racing a Chromium
    // fallback that would only produce a stray no_selection handler call.
    let denial=null;
    try{denial=await api.gameCapture({op:'denial',token});}catch{denial=null;}
    if(denial&&denial.denied&&!signal.aborted){
      const detail=denial.reason==='owner_changed'
        ?'owner changed'
        :(Number.isInteger(denial.code)?'WGC 0x'+denial.code.toString(16).toUpperCase():'OS refusal');
      const error=new Error('Could not start video source ('+detail+')');
      error.name='NotReadableError';
      error.wgcDenied=true;
      error.wgcCode=Number.isInteger(denial.code)?denial.code:null;
      error.wgcReason=denial.reason||'os_refusal';
      throw error;
    }
    return null;
  }finally{clearTimeout(timer);}
}
