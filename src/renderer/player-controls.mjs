import {tr} from './locale.mjs';

export function attachVideo(video, track) {
  if ((video.srcObject?.getVideoTracks()[0] || null) === track) return;
  video.srcObject = track ? new MediaStream([track]) : null;
  if (track) video.play().catch(() => {});
}

export function localPreviewMode(value){return ['auto','always','off'].includes(value)?value:'auto';}
// Only the sink of our own screen is optional. A viewer, microphone, system
// sound, camera and the original capture track are outside this policy.
export function visualSinkAllowed({visible,own,source,mode,focused}){
  if(!visible)return false;
  if(!own||source!=='screen')return true;
  mode=localPreviewMode(mode);
  return mode==='always'||mode==='auto'&&!!focused;
}

export function bindPlayerControls(stage,bar,enter,exit,onError,{pin,pinned,savePin,gameSurface,gameToggle}){
  let timer,overBar=false,dragging=false,keyboard=false;
  const fullscreen=()=>document.fullscreenElement===stage;
  const playing=()=>gameSurface&&!gameSurface.hidden&&document.activeElement===gameSurface;
  let wasFullscreen=fullscreen();
  // A mode change is local to this player. Clicking its controls must not
  // transfer focus away from the trusted game surface, even for one frame.
  for(const button of [enter,gameToggle,bar])button?.addEventListener('pointerdown',event=>{
    if(playing()&&event.button===0)event.preventDefault();
  });
  // Clicking a label can focus its range on click, even if pointerdown was
  // cancelled. Native select menus are hidden for the duration of a turn.
  bar.addEventListener('click',event=>{
    if(playing()&&event.target.closest('label'))event.preventDefault();
  });
  // Native range dragging also moves focus. During a turn keep pointer
  // capture on this one local slider and leave the input surface focused.
  const volume=bar.querySelector('input[type="range"]');
  let adjusting=null;
  function adjust(e){
    if(!playing()||e.pointerId!==adjusting||volume.disabled)return;
    const rect=volume.getBoundingClientRect();
    const fraction=Math.max(0,Math.min(1,(e.clientX-rect.left-8)/Math.max(1,rect.width-16)));
    volume.valueAsNumber=Number(volume.min)+fraction*(volume.max-volume.min);
    volume.dispatchEvent(new Event('input',{bubbles:true}));
  }
  volume?.addEventListener('pointerdown',e=>{
    if(!playing()||e.button!==0||volume.disabled||adjusting!==null)return;
    e.preventDefault();adjusting=e.pointerId;volume.setPointerCapture(adjusting);adjust(e);
  });
  volume?.addEventListener('pointermove',adjust);
  volume?.addEventListener('lostpointercapture',e=>{
    if(e.pointerId!==adjusting)return;
    adjusting=null;
    if(playing())volume.dispatchEvent(new Event('change',{bubbles:true}));
  });
  function show(){
    clearTimeout(timer);
    stage.classList.remove('controls-asleep');
    if(bar.hidden || pinned || dragging || (keyboard && bar.contains(document.activeElement)))return;
    if(overBar&&bar.querySelector(':is(button,input,select,label):hover'))return;
    // During a turn only reveal the viewer strip at the lower edge. Other
    // pointer motion belongs to the game, including after a mode switch.
    if(playing()&&!keyboard&&!overBar){stage.classList.add('controls-asleep');return;}
    timer=setTimeout(()=>stage.classList.add('controls-asleep'),1800);
  }
  function drawPin(){
    pin.setAttribute('aria-pressed',String(pinned));
    pin.title=pinned?tr('Открепить панель'):tr('Закрепить панель');
    pin.setAttribute('aria-label',pin.title);
  }
  drawPin();
  pin.addEventListener('click',()=>{pinned=!pinned;drawPin();savePin(pinned);show();});
  if(gameSurface)new MutationObserver(()=>{
    overBar=keyboard=false;show();
  }).observe(gameSurface,{attributes:true,attributeFilter:['hidden']});
  new MutationObserver(show).observe(bar,{attributes:true,attributeFilter:['hidden']});
  stage.addEventListener('pointermove',event=>{
    if(bar.hidden || event.pointerType==='touch')return;
    keyboard=false;
    const inside=event.clientY>=stage.getBoundingClientRect().bottom-Math.max(62,bar.offsetHeight+22);
    if(inside || inside!==overBar || fullscreen()&&!playing()){overBar=inside;show();}
  });
  stage.addEventListener('pointerleave',()=>{overBar=false;show();});
  stage.addEventListener('pointerdown',event=>{keyboard=false;if(event.pointerType==='touch')show();});
  bar.addEventListener('pointerdown',()=>{dragging=true;show();});
  const release=()=>{if(dragging){dragging=false;show();}};
  window.addEventListener('pointerup',release);
  window.addEventListener('pointercancel',release);
  document.addEventListener('keydown',event=>{
    // Chromium's styled selects focus the active <option>. Escape dismisses
    // that menu first, leaving the full-screen stream and game untouched.
    if(event.key==='Escape'&&bar.contains(event.target)&&event.target.closest('option'))return;
    if(event.key==='Escape' && !event.defaultPrevented && fullscreen() && !playing() && !document.querySelector('dialog:modal')){event.preventDefault();document.exitFullscreen().catch(onError);return;}
    if(event.key==='Tab'){keyboard=true;if(fullscreen() || stage.contains(document.activeElement))show();}
  },true);
  bar.addEventListener('focusin',show);
  bar.addEventListener('focusout',()=>queueMicrotask(show));
  document.addEventListener('fullscreenchange',()=>{
    const entered=fullscreen();
    if(!entered&&!wasFullscreen)return;
    wasFullscreen=entered;
    overBar=dragging=keyboard=false;show();
    if(!playing() && !entered && !enter.disabled && !document.fullscreenElement)enter.focus({preventScroll:true});
  });
  enter.addEventListener('click',()=>stage.requestFullscreen().catch(onError));
  exit.addEventListener('click',()=>document.exitFullscreen().catch(onError));
  gameToggle?.addEventListener('click',()=>{if(fullscreen())exit.click();else if(!document.fullscreenElement)enter.click();});
}
