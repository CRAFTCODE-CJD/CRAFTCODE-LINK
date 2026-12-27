// Input exists only on a deliberately focused game surface. Browser and
// system shortcuts are never forwarded. No listener on document or chat.
const actions=new Map(['ArrowLeft','ArrowUp','ArrowRight','ArrowDown','Space','Enter','Home','End'].map((code,i)=>[code,4<<i]));
// Only the granted text path may send editing characters. Use the actual
// layout for letters, but keep both physical Enter keys out of game state.
function typedCharacter(e){
  if(e.code==='Backspace'||e.key==='Backspace')return 8;
  if(e.code==='Enter'||e.code==='NumpadEnter'||e.key==='Enter')return 13;
  if(e.code==='Space')return 32;
  return /^[ -~А-Яа-яЁё]$/.test(e.key)?e.key.codePointAt(0):0;
}
export function point(video,x,y){
  // Both clientX/Y and the video box are already CSS pixels, even on a
  // second monitor or at fractional zoom. Apply object-fit: contain once.
  const box=video.getBoundingClientRect();
  if(![x,y,box.left,box.top,box.width,box.height,video.videoWidth,video.videoHeight].every(Number.isFinite)||
     video.videoWidth<=0||video.videoHeight<=0||box.width<=0||box.height<=0)return null;
  const scale=Math.min(box.width/video.videoWidth,box.height/video.videoHeight);
  const w=video.videoWidth*scale,h=video.videoHeight*scale;
  const u=(x-box.left-(box.width-w)/2)/w,v=(y-box.top-(box.height-h)/2)/h;
  if(u<0||u>1||v<0||v>1)return null;
  return [Math.round(u*65535),Math.round(v*65535)];
}
import {layouts as padLayouts,actions as permitted,zone,arrowSources,hasRightStick} from './input-profiles.mjs';
export {padLayouts};

// The peer can only receive the eight actions from the original keyboard grant.
export function canMapPad(pad){
  return !!pad?.connected&&pad.axes?.length>=2&&pad.buttons?.length>=4;
}
// Standard Gamepad API order. Keep the two analog triggers independent
// and never forward Guide/Home, a touchpad click or vendor-specific keys.
export function xboxState(pad){
  if(!pad?.connected||pad.mapping!=='standard'||!(pad.axes?.length>=4)||!(pad.buttons?.length>=16))return null;
  let mask=0;
  for(let i=0;i<16;i++){
    const b=pad.buttons[i];
    if(typeof b?.pressed!=='boolean'||!Number.isFinite(b.value)||b.value<0||b.value>1)return null;
    if(b.pressed)mask|=1<<i;
  }
  const axes=[];
  for(let i=0;i<4;i++){
    const value=pad.axes[i];
    if(!Number.isFinite(value)||Math.abs(value)>1)return null;
    axes.push(Math.round(value*32767)||0);
  }
  return [mask,...axes,Math.round(pad.buttons[6].value*255),Math.round(pad.buttons[7].value*255)];
}
function cancelOpposites(mask){
  if((mask&20)===20)mask&=~20;
  if((mask&40)===40)mask&=~40;
  return mask;
}
// Each stick has its own hysteresis. A held D-pad or the other stick must
// not lower a resting stick's activation threshold.
function mappedState(pad,layout='classic',threshold=.42,held,profile){
  if(!canMapPad(pad)||![.28,.42,.6].includes(threshold))return null;
  if(!Object.hasOwn(padLayouts,layout)&&!(layout==='custom'&&profile?.bindings?.length===16))return null;
  const sources=arrowSources(profile,hasRightStick(pad));
  const state={left:0,right:0,neutral:true,mask:0};
  for(let i=0;i<2;i++){
    if(!(sources&(1<<i)))continue;
    const side=i?'right':'left',x=pad.axes[2*i],y=pad.axes[2*i+1];
    if(!Number.isFinite(x)||!Number.isFinite(y)||Math.abs(x)>1||Math.abs(y)>1)return null;
    const dead=profile?zone(profile[side]):0;
    // The threshold is an absolute position, without a second rescaling.
    const prior=held?.[side]??0;
    const on=(v,bit)=>v>dead&&v>=(prior&bit?threshold*.68:threshold);
    state[side]=(on(-x,4)?4:0)|(on(x,16)?16:0)|(on(-y,8)?8:0)|(on(y,32)?32:0);
    if(Math.hypot(x,y)>=Math.max(.2,dead))state.neutral=false;
  }
  let mask=state.left|state.right;
  const standard=pad.mapping==='standard';
  const binding=profile?.bindings||[...padLayouts[layout],0,0,0,0,0,0,0,0,8,32,4,16];
  for(let i=0;i<16;i++){
    if(!pad.buttons[i]?.pressed)continue;
    if(!standard&&i>=4)continue;
    if(binding[i]!==0&&!permitted.includes(binding[i]))return null;
    mask|=binding[i];
  }
  // Two opposite buttons cancel movement, but they are not a neutral start.
  state.neutral=state.neutral&&!mask;
  state.mask=cancelOpposites(mask);
  return state;
}
export function mappedButtons(pad,layout,threshold,held=0,profile){
  return mappedState(pad,layout,threshold,{left:held,right:held},profile)?.mask??null;
}
export function armGameSurface({element,video,mode,sample,sendKey,typing=()=>false,centerHint,stop,live,controller,toggleFullscreen,preview}){
  const xbox=mode==='xbox';
  if(xbox?!controller:!['both','actions','pointer'].includes(mode))throw new TypeError('Unsupported input mode');
  const mapped=!!controller&&(mode==='actions'||mode==='both'),pollPad=mapped||xbox;
  let keepAlive,disposed=false,mask=0,xy=[32768,32768],last=-Infinity,frame,neutral=!pollPad,padMask=0;
  let previous=null,moveTimer=null,pointer=null,stickState=null;
  // 12 ms keeps continuous pointer/axis motion inside the 88 Hz budget.
  const motionInterval=12,captured=new Set(),began=performance.now();
  let waitingForCenter=false;
  const cancel=new AbortController(),on=(kind,fn)=>element.addEventListener(kind,fn,{signal:cancel.signal});
  function close(){
    if(disposed)return;
    disposed=true;clearInterval(keepAlive);clearTimeout(moveTimer);cancel.abort();cancelAnimationFrame(frame);
    for(const id of captured){
      try{if(element.hasPointerCapture(id))element.releasePointerCapture(id);}catch{} // Already detached.
    }
    captured.clear();element.classList?.remove('pressed');pointer=null;element.hidden=true;preview?.(null);
  }
  function release(reason='focus'){if(!disposed){close();stop(reason);}}
  function scheduleMove(){
    const wait=motionInterval-(performance.now()-last);
    if(wait<=0)report();
    else if(moveTimer===null)moveTimer=setTimeout(()=>{
      moveTimer=null;
      if(pointer)report();
    },Math.ceil(wait));
  }
  function report(){
    if(disposed)return;
    if(document.activeElement!==element||!document.hasFocus()||document.hidden)return release();
    if(!live())return release('view');
    const now=performance.now(),elapsed=now-last;
    if(pointer){
      if(previous&&mask===previous[0]&&elapsed<motionInterval){
        scheduleMove();
        return;
      }
      xy=point(video,...pointer)||xy;pointer=null;
    }
    let next;
    if(pollPad){
      let pad;
      try{pad=navigator.getGamepads()[controller.index];}catch{return release('pad');}
      if(!pad?.connected||pad.id!==controller.id)return release('pad');
      if(controller.mapping!==undefined&&(pad.mapping!==controller.mapping||hasRightStick(pad)!==controller.dual))return release('pad');
      if(preview)preview(pad);
      const analog=xbox&&xboxState(pad);
      const keys=xbox?(analog&&{neutral:analog[0]===0&&analog[5]<=5&&analog[6]<=5&&
        Math.hypot(analog[1],analog[2])<6554&&Math.hypot(analog[3],analog[4])<6554}):
        mappedState(pad,controller.layout,controller.threshold,stickState,controller.profile);
      if(!keys)return release('pad');
      if(!neutral)neutral=keys.neutral;
      const waiting=!neutral&&now-began>600;
      if(waiting!==waitingForCenter){waitingForCenter=waiting;centerHint?.(waiting);}
      if(xbox)next=previous&&neutral?analog:[0,0,0,0,0,0,0];
      else{stickState=neutral?keys:null;padMask=neutral?keys.mask:0;}
    }
    if(!xbox)next=[mapped?cancelOpposites(mask|padMask):mask,...(mode==='actions'?[0,0]:xy)];
    if(previous&&next[0]===previous[0]&&(elapsed<motionInterval||elapsed<45&&next.every((v,i)=>v===previous[i])))return;
    previous=next;last=now;sample(next);
  }
  function refresh(now){
    if(now-last>=motionInterval)report();
    if(!disposed)frame=requestAnimationFrame(refresh);
  }
  on('blur',e=>release(e.relatedTarget&&document.hasFocus()?'manual':'focus'));
  for(const name of ['keydown','keyup'])on(name,e=>{
    if(!e.isTrusted)return;
    const useKeys=mode==='actions'||mode==='both';
    const local=e.ctrlKey&&e.shiftKey&&!e.metaKey&&!e.altKey;
    if(local&&e.code==='F8'){
      e.preventDefault();e.stopPropagation();
      if(name==='keydown'&&!e.repeat)release('stopped');
      return;
    }
    if(e.code==='Escape'||(local&&['KeyP','KeyF'].includes(e.code))){
      e.preventDefault();e.stopPropagation();
      if(name!=='keydown'||e.repeat||e.isComposing)return;
      if(e.code==='KeyP')return release('manual');
      if(e.code==='KeyF')return toggleFullscreen();
      if(useKeys&&!(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)&&live())sendKey?.([1024]);
      return;
    }
    const flag=actions.get(e.code);
    // A held action belongs to the original physical key. A change to
    // typing mode before key-up must not turn its release into text.
    if(useKeys&&name==='keyup'&&flag&&(mask&flag)){
      e.stopPropagation();e.preventDefault();
      mask&=~flag;
      if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey)mask&=3;
      report();return;
    }
    const text=mode==='both'&&typing();
    const character=text&&!(e.altKey||e.ctrlKey||e.metaKey)&&typedCharacter(e);
    if(character){
      e.preventDefault();e.stopPropagation();
      if(name==='keydown'&&!e.repeat&&!e.isComposing&&e.keyCode!==229&&
         !(character<32&&e.shiftKey)&&live())sendKey?.([2048,character]);
      return;
    }
    // Local shortcuts and modifiers are never game actions. Clear held keys
    // before a shortcut, but only real loss of focus ends the turn.
    if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey){
      if(mask&~3){mask&=3;report();}
      return;
    }
    if(!text&&e.code==='KeyP'&&name==='keydown'&&!e.repeat){
      e.preventDefault();e.stopPropagation();release('manual');return;
    }
    if(!text&&e.code==='KeyF'){
      e.preventDefault();e.stopPropagation();
      if(name==='keydown'&&!e.repeat)toggleFullscreen();
      return;
    }
    if(!flag||!useKeys)return;
    e.stopPropagation();e.preventDefault();
    if(name==='keydown'&&!e.repeat&&!(mask&flag)){mask|=flag;report();}
  });
  // A click in keyboard-only mode must not bubble to the video player.
  on('dblclick',e=>{e.preventDefault();e.stopPropagation();});
  on('click',e=>e.stopPropagation());
  element.setAttribute?.('data-pointer',String(mode==='pointer'||mode==='both'));
  if(mode==='pointer'||mode==='both'){
    on('contextmenu',e=>e.preventDefault());
    let accumulated=0,lastWheel=-Infinity;
    on('wheel',e=>{
      if(!e.isTrusted||e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||!e.deltaY||!live())return;
      const at=point(video,e.clientX,e.clientY);
      if(!at)return;
      e.stopPropagation();e.preventDefault();
      const now=performance.now();
      if(now-lastWheel>160||Math.sign(accumulated)!==Math.sign(e.deltaY))accumulated=0;
      lastWheel=now;accumulated+=e.deltaY*(e.deltaMode===0?1:80);
      if(Math.abs(accumulated)>=50){
        sendKey?.([4096,accumulated<0?1:-1,...at]);accumulated=0;
      }
    });
    const neutralPointer=e=>{element.classList.remove('pressed');captured.delete(e.pointerId);if(mask&3){mask&=~3;report();}};
    on('pointercancel',neutralPointer);
    on('lostpointercapture',neutralPointer);
    // Raw movement can precede the compositor's coalesced pointermove.
    // Keep only the newest point and do layout work at most once per sample.
    const raw=window.isSecureContext&&'onpointerrawupdate' in element;
    // Pointer Events only emit down/up for the first/last mouse button.
    // Reconcile changes to other buttons during a captured drag.
    function move(e){
      if(!e.isTrusted)return;
      pointer=[e.clientX,e.clientY];
      if(captured.has(e.pointerId)&&e.pointerType==='mouse'&&Number.isInteger(e.buttons)){
        const held=e.buttons&3;
        const buttons=e.altKey||e.ctrlKey||e.metaKey||e.shiftKey||!point(video,...pointer)?held&mask:held;
        if((mask&3)!==buttons){mask=(mask&~3)|buttons;report();return;}
      }
      scheduleMove();
    }
    on('pointermove',move);
    if(raw)on('pointerrawupdate',move);
    for(const name of ['pointerdown','pointerup'])on(name,e=>{
      if(!e.isTrusted||![0,2].includes(e.button))return;
      if(name==='pointerdown'&&(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey))return;
      e.preventDefault();e.stopPropagation();
      const p=point(video,e.clientX,e.clientY),bit=e.button===0?1:2;
      if(name==='pointerdown'){
        if(!p)return;
        try{element.setPointerCapture(e.pointerId);}catch{return;}
        captured.add(e.pointerId);mask|=bit;
        const bounds=element.getBoundingClientRect();
        element.style.setProperty('--click-x',(e.clientX-bounds.left)+'px');
        element.style.setProperty('--click-y',(e.clientY-bounds.top)+'px');
        element.classList.add('pressed');
      }else {element.classList.remove('pressed');captured.delete(e.pointerId);mask&=~3;}
      if(!p&&pointer)xy=point(video,...pointer)||xy;
      pointer=null;xy=p||xy;report();
    });
  }
  element.hidden=false;element.focus({preventScroll:true});frame=requestAnimationFrame(refresh);
  // A static game can stop requesting compositor frames. Keep full
  // snapshots flowing only while this exact surface stays active.
  queueMicrotask(report);
  keepAlive=setInterval(()=>{if(pollPad||performance.now()-last>=45)report();},pollPad?6:24);
  return close;
}
