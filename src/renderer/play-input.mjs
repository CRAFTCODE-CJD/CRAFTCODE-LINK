// Input exists only on a deliberately focused game surface. Browser and
// system shortcuts are never forwarded. No listener on document or chat.
const actions=new Map(['ArrowLeft','ArrowUp','ArrowRight','ArrowDown','Space','Enter','Home','End'].map((code,i)=>[code,4<<i]));
export function point(video,x,y){
  const box=video.getBoundingClientRect();
  if(!video.videoWidth||!video.videoHeight||!box.width||!box.height)return null;
  const scale=Math.min(box.width/video.videoWidth,box.height/video.videoHeight);
  const w=video.videoWidth*scale,h=video.videoHeight*scale;
  const u=(x-box.left-(box.width-w)/2)/w,v=(y-box.top-(box.height-h)/2)/h;
  if(u<0||u>1||v<0||v>1)return null;
  return [Math.round(u*65535),Math.round(v*65535)];
}
import {axes,layouts as padLayouts,actions as permitted,zone} from './input-profiles.mjs';
export {padLayouts};

export function gamepadState(pad,profile){
  if(!pad?.connected||pad.mapping!=='standard'||pad.axes.length<4||pad.buttons.length<16)return null;
  let mask=0;
  const triggers=[0,0];
  for(let i=0;i<16;i++){
    const dest=profile?.buttons?.[i]??i;
    if(dest===-1)continue;
    if(!Number.isInteger(dest)||dest<0||dest>=16||([6,7].includes(dest)!==[6,7].includes(i)))return null;
    if(pad.buttons[i].pressed)mask|=1<<dest;
    if(dest===6||dest===7){
      const value=pad.buttons[i].value;
      if(!Number.isFinite(value)||value<0||value>1)return null;
      triggers[dest-6]=Math.max(triggers[dest-6],Math.round(value*255));
    }
  }
  let values=pad.axes.slice(0,4);
  if(!values.every(Number.isFinite))return null;
  if(profile)values=[...axes(values[0],values[1],zone(profile.left)),...axes(values[2],values[3],zone(profile.right))];
  return [mask,...values.map(n=>Math.round(Math.max(-1,Math.min(1,n))*32767)),...triggers];
}
// The peer can only receive the eight actions from the original keyboard grant.
export function canMapPad(pad){
  return !!pad?.connected&&pad.axes?.length>=2&&pad.buttons?.length>=4;
}
export function mappedButtons(pad,layout='classic',threshold=.42,held=0,profile){
  if(!canMapPad(pad)||![.28,.42,.6].includes(threshold))return null;
  if(!Object.hasOwn(padLayouts,layout)&&!(layout==='custom'&&profile?.bindings?.length===16))return null;
  let [x,y]=pad.axes;
  if(!Number.isFinite(x)||!Number.isFinite(y)||Math.abs(x)>1||Math.abs(y)>1)return null;
  // The keyboard threshold is an absolute position on the physical stick.
  // Do not rescale it a second time after applying the dead zone.
  const dead=profile?zone(profile.left):0;
  const on=(v,bit)=>v>dead&&v>=(held&bit?threshold*.68:threshold);
  let mask=(on(-x,4)?4:0)|(on(x,16)?16:0)|(on(-y,8)?8:0)|(on(y,32)?32:0);
  const standard=pad.mapping==='standard';
  const binding=profile?.bindings||[...padLayouts[layout],0,0,0,0,0,0,0,0,8,32,4,16];
  for(let i=0;i<16;i++){
    if(!pad.buttons[i]?.pressed)continue;
    if(!standard&&i>=4)continue;
    if(binding[i]!==0&&!permitted.includes(binding[i]))return null;
    mask|=binding[i];
  }
  if((mask&20)===20)mask&=~20;
  if((mask&40)===40)mask&=~40;
  return mask;
}
export function armGameSurface({element,video,mode,sample,stop,live,controller,toggleFullscreen,preview}){
  const mapped=!!controller&&(mode==='actions'||mode==='both');
  let keepAlive,disposed=false,mask=0,xy=[32768,32768],last=-Infinity,frame,neutral=mode!=='pad'&&!mapped,padMask=0;
  let previous=null,moveTimer=null,pointer=null;
  // 12 ms keeps continuous pointer/axis motion inside the 88 Hz budget.
  const motionInterval=12,captured=new Set();
  const cancel=new AbortController(),on=(kind,fn)=>element.addEventListener(kind,fn,{signal:cancel.signal});
  function close(){
    if(disposed)return;
    disposed=true;clearInterval(keepAlive);clearTimeout(moveTimer);cancel.abort();cancelAnimationFrame(frame);
    for(const id of captured){
      try{if(element.hasPointerCapture(id))element.releasePointerCapture(id);}catch{} // Already detached.
    }
    captured.clear();pointer=null;element.hidden=true;preview?.(null);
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
    if(mode==='pad'||mapped){
      let pad;
      try{pad=navigator.getGamepads()[controller.index];}catch{return release('pad');}
      if(!pad?.connected||pad.id!==controller.id)return release('pad');
      if(preview)preview(pad);
      if(mapped){
        const keys=mappedButtons(pad,controller.layout,controller.threshold,padMask,controller.profile);
        if(keys===null)return release('pad');
        if(!neutral)neutral=!keys&&Math.hypot(pad.axes[0],pad.axes[1])<Math.max(.2,zone(controller.profile?.left));
        padMask=neutral?keys:0;
      }else{
        const state=gamepadState(pad,controller.profile);
        if(!state)return release('pad');
        if(!neutral)neutral=state[0]===0&&state.slice(1,5).every(n=>Math.abs(n)<5000)&&state[5]<20&&state[6]<20;
        next=neutral?state:[0,0,0,0,0,0,0];
      }
    }
    if(!next)next=[mask|padMask,...(mode==='actions'?[0,0]:xy)];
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
    if(e.code==='Escape'){e.preventDefault();e.stopPropagation();release('stopped');return;}
    // Local shortcuts and modifiers are never game actions. Clear held keys
    // before a shortcut, but only real loss of focus ends the turn.
    if(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey){
      if(mask&~3){mask&=3;report();}
      return;
    }
    if(e.code==='KeyP'&&name==='keydown'&&!e.repeat){
      e.preventDefault();e.stopPropagation();release('manual');return;
    }
    if(e.code==='KeyF'){
      e.preventDefault();e.stopPropagation();
      if(name==='keydown'&&!e.repeat)toggleFullscreen();
      return;
    }
    const flag=actions.get(e.code);
    if(!flag||!['both','actions'].includes(mode))return;
    e.stopPropagation();e.preventDefault();if(e.repeat)return;
    if(name==='keydown')mask|=flag;else mask&=~flag;
    report();
  });
  // A click in keyboard-only mode must not bubble to the video player.
  on('dblclick',e=>{e.preventDefault();e.stopPropagation();});
  on('click',e=>e.stopPropagation());
  if(mode==='pointer'||mode==='both'){
    on('contextmenu',e=>e.preventDefault());
    const neutralPointer=e=>{captured.delete(e.pointerId);if(mask&3){mask&=~3;report();}};
    on('pointercancel',neutralPointer);
    on('lostpointercapture',neutralPointer);
    // Raw movement can precede the compositor's coalesced pointermove.
    // Keep only the newest point and do layout work at most once per sample.
    const raw=window.isSecureContext&&'onpointerrawupdate' in element;
    on(raw?'pointerrawupdate':'pointermove',e=>{
      if(!e.isTrusted)return;
      pointer=[e.clientX,e.clientY];
      scheduleMove();
    });
    for(const name of ['pointerdown','pointerup'])on(name,e=>{
      if(!e.isTrusted||![0,2].includes(e.button))return;
      if(name==='pointerdown'&&(e.altKey||e.ctrlKey||e.metaKey||e.shiftKey))return;
      e.preventDefault();e.stopPropagation();
      const p=point(video,e.clientX,e.clientY),bit=e.button===0?1:2;
      if(name==='pointerdown'){
        if(!p)return;
        try{element.setPointerCapture(e.pointerId);}catch{return;}
        captured.add(e.pointerId);mask|=bit;
      }else mask&=~bit;
      if(!p&&pointer)xy=point(video,...pointer)||xy;
      pointer=null;xy=p||xy;report();
    });
  }
  element.hidden=false;element.focus({preventScroll:true});frame=requestAnimationFrame(refresh);
  // A static game can stop requesting compositor frames. Keep full
  // snapshots flowing only while this exact surface stays active.
  queueMicrotask(report);
  keepAlive=setInterval(()=>{if(mode==='pad'||mapped||performance.now()-last>=45)report();},mode==='pad'||mapped?6:24);
  return close;
}
