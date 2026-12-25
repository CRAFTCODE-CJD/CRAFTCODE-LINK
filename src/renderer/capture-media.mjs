// Display-media helpers shared by the renderer and Node regression tests.
// Play together (WGC fallback) uses Chromium's basic constraints first and
// retries once with basic constraints after re-arming the one-time selection
// when Chromium/Electron reports a constraints/handler AbortError or a
// transient "Could not start video source" NotReadableError.

export function captureConstraints({width,height,fps}){
  return {width:{ideal:width,max:width},height:{ideal:height,max:height},frameRate:{ideal:fps,max:fps}};
}

export function basicDisplayConstraints(){ return true; }

export function displayMediaOptions(profile,{basic=false}={}){
  return {
    video: basic ? basicDisplayConstraints() : captureConstraints(profile),
    audio:false, systemAudio:'exclude', selfBrowserSurface:'exclude',
  };
}

export function captureErrorName(error){
  const name=typeof error?.name==='string'?error.name:'';
  const message=typeof error?.message==='string'?error.message:'';
  if(/Invalid capture constraints/i.test(message)||name==='AbortError')return 'InvalidCaptureConstraints';
  if(name==='TrackStartError')return 'NotReadableError';
  return ['NotAllowedError','NotReadableError','OverconstrainedError','NotSupportedError','TypeError'].includes(name)?name:'Unknown';
}

export function captureErrorText(error){
  if(!error)return 'none';
  const name=typeof error.name==='string'&&error.name?error.name:'Error';
  const message=typeof error.message==='string'?error.message:String(error);
  return (name+': '+message).replace(/\s+/g,' ').trim().slice(0,200)||name;
}

export function isCaptureConstraintsError(error){
  if(!error)return false;
  const name=typeof error.name==='string'?error.name:'';
  const message=typeof error.message==='string'?error.message:'';
  return name==='AbortError'||name==='OverconstrainedError'||/Invalid capture constraints/i.test(message);
}

// Chromium can report a transient "Could not start video source" when the
// previous capture pipeline (or a stale WGC session) is still winding down.
// Retry this once after re-arming the one-time selection; a real OS refusal
// simply fails again and is reported to the user.
export function isCaptureNotReadableError(error){
  if(!error)return false;
  const name=typeof error.name==='string'?error.name:'';
  const message=typeof error.message==='string'?error.message:'';
  return name==='NotReadableError'||name==='TrackStartError'||/Could not start video source/i.test(message);
}

export function isCaptureRetryableError(error){
  return isCaptureConstraintsError(error)||isCaptureNotReadableError(error);
}

// Release a failed/cancelled capture attempt: abort pending work, stop any
// half-open track/WGC session and clear the one-time main-process selection
// before the next share attempt.
export async function releaseFailedCapture({controller=null,stream=null,stopVisual=null,resetCapture=null,token=null}={}){
  try{if(controller&&!controller.signal?.aborted)controller.abort();}catch{/* ignore */}
  try{if(stream&&typeof stopVisual==='function')stopVisual(stream);}catch{/* ignore */}
  if(token&&typeof resetCapture==='function'){
    try{await resetCapture(token);}catch{/* cleanup must not mask the original error */}
  }
}

// Acquire a display stream with a basic-constraints fallback. The main-process
// display-media handler consumes captureSelection on every request, so a
// failed request must re-select the same verified source before retrying.
// Returns {stream, basic, token}; token is non-null only when selectSource was
// called again for the fallback request.
export async function acquireDisplayStream({
  getDisplayMedia, selectSource=null, profile, play=false, source, signal=null, log=()=>{}, onToken=null, onConstraints=null,
}={}){
  if(typeof getDisplayMedia!=='function')throw new TypeError('getDisplayMedia is required');
  if(!source||typeof source.id!=='string')throw new TypeError('source is required');
  const sourceKind=play?'game':source.type==='window'?'window':source.type==='screen'?'screen':'none';
  const base={sourceKind,sourceId:source.id,together:play===true,width:profile?.width,height:profile?.height,fps:profile?.fps};
  const firstBasic=play===true;
  const firstVideo=firstBasic?basicDisplayConstraints():captureConstraints(profile);
  // A failed request consumes captureSelection in the main process. Always
  // report the re-armed token to the caller so failure cleanup clears the
  // latest pending selection/grant, not the first one.
  let token=null;
  const reselect=async()=>{
    if(typeof selectSource!=='function')return null;
    const selected=await selectSource();
    token=selected&&typeof selected.token==='string'?selected.token:null;
    if(token){try{onToken?.(token);}catch{/* diagnostics/callback must not affect capture */}}
    return selected;
  };
  const emit=(fields)=>{try{log({...base,...fields});}catch{/* diagnostics must never affect capture */}};
  const noteConstraints=value=>{try{onConstraints?.(value);}catch{/* diagnostics/callback must not affect capture */}};
  const firstConstraints=JSON.stringify(firstVideo);
  try{
    noteConstraints(firstConstraints);
    const stream=await getDisplayMedia(displayMediaOptions(profile,{basic:firstBasic}));
    emit({stage:'display-media',result:'ok',constraints:firstConstraints,errorName:'none',error:'none'});
    return {stream,basic:firstBasic,token:null};
  }catch(firstError){
    emit({stage:'display-media',result:'failed',constraints:firstConstraints,errorName:captureErrorName(firstError),error:captureErrorText(firstError)});
    if(!isCaptureRetryableError(firstError))throw firstError;
    if(signal?.aborted)throw firstError;
    await reselect();
    noteConstraints('true');
    emit({stage:'fallback',result:'fallback',constraints:'true',errorName:captureErrorName(firstError),error:captureErrorText(firstError)});
    try{
      const stream=await getDisplayMedia(displayMediaOptions(profile,{basic:true}));
      emit({stage:'fallback',result:'ok',constraints:'true',errorName:'none',error:'none'});
      return {stream,basic:true,token};
    }catch(secondError){
      emit({stage:'fallback',result:'failed',constraints:'true',errorName:captureErrorName(secondError),error:captureErrorText(secondError)});
      throw secondError;
    }
  }
}
