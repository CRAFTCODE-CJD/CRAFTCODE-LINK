// Local device/profile helpers and the guest-side system input capture for
// Remote Play 2.0. Input is sent only as validated full snapshots through the
// transport-v2 `sample` operation; the removed window-message 8-key/pointer
// surface is intentionally absent.
import {axes,layouts as padLayouts,actions as permitted,zone} from './input-profiles.mjs';
export {padLayouts};

const PAD_BUTTONS=16,PAD_AXES=4,PAD_TRIGGERS=2;
const KEYBOARD_MAX_KEYS=6,MODIFIER_MASK=0xff,MOUSE_BUTTONS_MASK=0x1f;
const MOUSE_DELTA_MAX=32767,WHEEL_MAX=127;
const KEY_CODE_RE=/^[A-Za-z][A-Za-z0-9]{0,23}$/;
// Browser MouseEvent.button order (0 left, 1 middle, 2 right, 3 back, 4 forward)
// mapped to HID/HIDMaestro button bits (bit0 left, bit1 right, bit2 middle,
// bit3 back, bit4 forward). Sending 1<<button would swap right and middle.
const MOUSE_BUTTON_BITS=Object.freeze([0x01,0x04,0x02,0x08,0x10]);

// Codes the host HidMaestroBackend.MapKey can translate to HMKey. The guest
// only captures and sends these; keep this list in sync with MapKey in
// native/virtual-input/DeviceHost/Backends.cs (tests/play-guest-input.test.mjs
// checks the parity). Modifier codes are handled through MODIFIER_BITS.
export const SUPPORTED_KEY_CODES=Object.freeze(new Set([
  ...'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map(c=>'Key'+c),
  ...'0123456789'.split('').map(c=>'Digit'+c),
  ...Array.from({length:24},(_,i)=>'F'+(i+1)),
  ...'0123456789'.split('').map(c=>'Numpad'+c),
  'NumpadAdd','NumpadSubtract','NumpadMultiply','NumpadDivide','NumpadDecimal',
  'NumpadEnter','NumpadEqual','NumpadComma',
  'Space','Enter','Escape','Tab','Backspace','Delete','Insert','Home','End','PageUp','PageDown',
  'ArrowUp','ArrowDown','ArrowLeft','ArrowRight',
  'Comma','Period','Slash','Semicolon','Quote','BracketLeft','BracketRight','Backslash','Minus',
  'Equal','Backquote','CapsLock','NumLock','ScrollLock','Pause','PrintScreen','ContextMenu',
  'IntlBackslash','IntlRo','IntlYen','Convert','NonConvert','KanaMode','Lang1','Lang2',
  'AudioVolumeMute','AudioVolumeDown','AudioVolumeUp',
  'Help','Undo','Cut','Copy','Paste','Find','Stop','Again','Select','Props',
]));
export const isSupportedKeyCode=value=>typeof value==='string'&&SUPPORTED_KEY_CODES.has(value);
const MODIFIER_BITS=Object.freeze({
  ControlLeft:0x01,ShiftLeft:0x02,AltLeft:0x04,MetaLeft:0x08,
  ControlRight:0x10,ShiftRight:0x20,AltRight:0x40,MetaRight:0x80,
});
const CTRL_MASK=0x01|0x10,SHIFT_MASK=0x02|0x20;

const clampInt=(value,min,max,fallback=0)=>{
  if(typeof value!=='number'||!Number.isFinite(value))return fallback;
  return Math.min(max,Math.max(min,Math.trunc(value)));
};
export const isSafeKeyCode=value=>typeof value==='string'&&KEY_CODE_RE.test(value);
export const isModifierCode=value=>typeof value==='string'&&Object.hasOwn(MODIFIER_BITS,value);

export function neutralSnapshot(type){
  if(type==='pad')return {type:'pad',buttons:Array(PAD_BUTTONS).fill(0),axes:Array(PAD_AXES).fill(0),triggers:Array(PAD_TRIGGERS).fill(0)};
  if(type==='keyboard')return {type:'keyboard',keys:[],modifiers:0};
  if(type==='mouse')return {type:'mouse',buttons:0,dx:0,dy:0,wheel:0};
  return null;
}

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

// Full validated pad snapshot (RP-02 model): buttons 16 x 0|1, axes 4 x -1..1,
// triggers 2 x 0..1. Returns null when the browser gamepad is unusable.
export function padSnapshot(pad,profile){
  const state=gamepadState(pad,profile);
  if(!state)return null;
  const mask=state[0];
  return {
    type:'pad',
    buttons:Array.from({length:PAD_BUTTONS},(_,i)=>mask&(1<<i)?1:0),
    axes:state.slice(1,5).map(value=>Math.max(-1,Math.min(1,value/32767))),
    triggers:state.slice(5,7).map(value=>Math.max(0,Math.min(1,value/255))),
  };
}

// Keyboard snapshot: safe, unique, non-modifier codes (max 6) plus an 8-bit
// modifier mask. Ctrl+Shift+F9 is never allowed into a snapshot.
export function keyboardSnapshot(pressedCodes,modifiers=0){
  const source=Array.isArray(pressedCodes)?pressedCodes
    :(pressedCodes&&typeof pressedCodes[Symbol.iterator]==='function'?[...pressedCodes]:[]);
  const seen=new Set(),keys=[];
  for(const code of source){
    if(!isSafeKeyCode(code)||!isSupportedKeyCode(code)||isModifierCode(code)||seen.has(code))continue;
    seen.add(code);keys.push(code);
    if(keys.length>=KEYBOARD_MAX_KEYS)break;
  }
  let mask=clampInt(modifiers,0,MODIFIER_MASK,0);
  if((mask&CTRL_MASK)!==0&&(mask&SHIFT_MASK)!==0){
    const index=keys.indexOf('F9');
    if(index>=0)keys.splice(index,1);
  }
  return {type:'keyboard',keys,modifiers:mask};
}

export function mouseSnapshot(raw={}){
  const source=raw&&typeof raw==='object'?raw:{};
  return {
    type:'mouse',
    buttons:clampInt(source.buttons,0,MOUSE_BUTTONS_MASK,0),
    dx:clampInt(source.dx,-MOUSE_DELTA_MAX,MOUSE_DELTA_MAX,0),
    dy:clampInt(source.dy,-MOUSE_DELTA_MAX,MOUSE_DELTA_MAX,0),
    wheel:clampInt(source.wheel,-WHEEL_MAX,WHEEL_MAX,0),
  };
}

export function canMapPad(pad){
  return !!pad?.connected&&pad.axes?.length>=2&&pad.buttons?.length>=4;
}
// Local profile preview mapping used by the controller diagram. It does not
// form a wire frame or authorize any legacy remote action.
export function mappedButtons(pad,layout='classic',threshold=.42,held=0,profile){
  if(!canMapPad(pad)||![.28,.42,.6].includes(threshold))return null;
  if(!Object.hasOwn(padLayouts,layout)&&!(layout==='custom'&&profile?.bindings?.length===16))return null;
  let [x,y]=pad.axes;
  if(!Number.isFinite(x)||!Number.isFinite(y)||Math.abs(x)>1||Math.abs(y)>1)return null;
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

// Guest capture controller. It focuses the trusted game surface, builds a full
// snapshot for the granted device type and calls `sample(snapshot)` on changes
// and at a bounded keepalive cadence. Closing it always emits a neutral
// release-all snapshot first, so held keys/buttons are never left stuck.
export function armGuestInput({
  element,video,mode,sample,stop,live=()=>true,profile=null,
  doc=globalThis.document,win=globalThis.window,nav=globalThis.navigator,
  now=()=>performance.now(),
}={}){
  if(!element||typeof element.addEventListener!=='function'||typeof sample!=='function')return null;
  if(!['pad','keyboard','mouse'].includes(mode))return null;
  const d=doc||globalThis.document,w=win||globalThis.window,n=nav||globalThis.navigator;
  const listeners=[];
  const on=(target,type,fn,options)=>{
    if(!target||typeof target.addEventListener!=='function')return;
    target.addEventListener(type,fn,options);
    listeners.push([target,type,fn,options]);
  };
  let disposed=false,timer=null,lastSent=-Infinity,lastKey='',dirty=false;
  let hadPad=false,padIndex=null;
  let pressedKeys=new Set(),modifiers=0,mouseButtons=0,dx=0,dy=0,wheel=0,wheelAccum=0,lastX=null,lastY=null;
  const capturedPointers=new Set();
  function releaseCapture(id){
    try{if(element.hasPointerCapture?.(id))element.releasePointerCapture?.(id);}catch{}
  }
  function clearCaptures(){
    for(const id of capturedPointers)releaseCapture(id);
    capturedPointers.clear();
  }

  function focusOk(){
    if(d?.hidden===true)return false;
    if(typeof d?.hasFocus==='function'&&!d.hasFocus())return false;
    if(d?.activeElement&&d.activeElement!==element)return false;
    return true;
  }
  function findPad(){
    let pads=[];
    try{pads=Array.from(n?.getGamepads?.()||[]);}catch{return null;}
    for(const pad of pads){
      if(!pad?.connected||pad.mapping!=='standard')continue;
      if(pad.axes?.length>=4&&pad.buttons?.length>=16)return pad;
    }
    return null;
  }
  function readPad(){
    const pad=findPad();
    if(!pad){
      if(hadPad){hadPad=false;padIndex=null;release('pad');}
      return neutralSnapshot('pad');
    }
    hadPad=true;padIndex=pad.index;
    const snap=padSnapshot(pad,profile);
    if(!snap)return neutralSnapshot('pad');
    return snap;
  }
  function readMouse(){
    const snap=mouseSnapshot({buttons:mouseButtons,dx,dy,wheel});
    dx=0;dy=0;wheel=0;
    return snap;
  }
  function readCurrent(){
    if(mode==='pad')return readPad();
    if(mode==='keyboard')return keyboardSnapshot(pressedKeys,modifiers);
    return readMouse();
  }
  function send(snapshot){
    if(disposed)return;
    lastSent=now();
    try{sample(snapshot);}catch{/* capture errors never escape the input path */}
  }
  function sampleNow(force=false){
    if(disposed)return;
    if(!live()){release('view');return;}
    if(!focusOk()){release('focus');return;}
    const stamp=now();
    if(!force&&stamp-lastSent<6){dirty=true;return;}
    if(mode==='mouse'){
      const snap=readMouse();dirty=false;lastKey=JSON.stringify({buttons:snap.buttons});send(snap);
      return;
    }
    const snap=readCurrent();dirty=false;lastKey=JSON.stringify(snap);send(snap);
  }
  function tick(){
    if(disposed)return;
    if(!live()){release('view');return;}
    if(!focusOk()){release('focus');return;}
    const stamp=now();
    if(mode==='pad'){
      const snap=readCurrent();const key=JSON.stringify(snap);
      if(key!==lastKey||stamp-lastSent>=40){lastKey=key;send(snap);}
      return;
    }
    if(mode==='mouse'){
      if(dirty||stamp-lastSent>=40){
        const snap=readMouse();dirty=false;lastKey=JSON.stringify({buttons:snap.buttons});send(snap);
      }
      return;
    }
    const snap=readCurrent();const key=JSON.stringify(snap);
    if(dirty||key!==lastKey||stamp-lastSent>=40){dirty=false;lastKey=key;send(snap);}
  }
  function close(){
    if(disposed)return;
    // Release-all first: the host must receive a neutral snapshot even when the
    // stop was caused by focus loss, visibility change or a local emergency.
    mouseButtons=0;dx=0;dy=0;wheel=0;wheelAccum=0;clearCaptures();
    try{sample(neutralSnapshot(mode));}catch{}
    disposed=true;
    if(timer!==null){clearInterval(timer);timer=null;}
    for(const [target,type,fn,options] of listeners.splice(0)){
      try{target.removeEventListener(type,fn,options);}catch{}
    }
    try{element.hidden=true;}catch{}
  }
  function release(reason='focus'){
    if(disposed)return;
    close();
    try{if(typeof stop==='function')stop(reason);}catch{}
  }

  if(mode==='keyboard'){
    on(element,'keydown',event=>{
      if(event?.isTrusted===false)return;
      const code=event?.code;
      if(typeof code!=='string')return;
      if(code==='Escape'){
        event.preventDefault?.();event.stopPropagation?.();release('stopped');return;
      }
      if(code==='F9'&&event.ctrlKey&&event.shiftKey){
        event.preventDefault?.();event.stopPropagation?.();release('INPUT_STOPPED');return;
      }
      // Ctrl/Alt/Meta combinations stay local application shortcuts and never
      // enter the game snapshot; clear anything held so the game is released.
      if(event.ctrlKey||event.altKey||event.metaKey){
        if(pressedKeys.size||modifiers){pressedKeys=new Set();modifiers=0;dirty=true;sampleNow(true);}
        return;
      }
      if(event.repeat)return;
      if(isModifierCode(code)){
        modifiers=(modifiers|(MODIFIER_BITS[code]||0))&MODIFIER_MASK;
        event.preventDefault?.();event.stopPropagation?.();dirty=true;sampleNow(true);return;
      }
      if(!isSupportedKeyCode(code))return;
      event.preventDefault?.();event.stopPropagation?.();
      if(!pressedKeys.has(code)&&pressedKeys.size<KEYBOARD_MAX_KEYS)pressedKeys.add(code);
      dirty=true;sampleNow(true);
    });
    on(element,'keyup',event=>{
      if(event?.isTrusted===false)return;
      const code=event?.code;
      if(typeof code!=='string')return;
      if(isModifierCode(code)){
        modifiers=(modifiers&~(MODIFIER_BITS[code]||0))&MODIFIER_MASK;
        dirty=true;sampleNow(true);return;
      }
      if(pressedKeys.delete(code)){dirty=true;sampleNow(true);}
    });
  }

  if(mode==='mouse'){
    on(element,'contextmenu',event=>event.preventDefault?.());
    on(element,'pointermove',event=>{
      if(event?.isTrusted===false)return;
      const x=Number.isFinite(event?.clientX)?event.clientX:null;
      const y=Number.isFinite(event?.clientY)?event.clientY:null;
      const mx=Number.isFinite(event?.movementX)?event.movementX:(x!==null&&lastX!==null?x-lastX:0);
      const my=Number.isFinite(event?.movementY)?event.movementY:(y!==null&&lastY!==null?y-lastY:0);
      if(x!==null)lastX=x;if(y!==null)lastY=y;
      if(mx||my){
        dx=clampInt(dx+mx,-MOUSE_DELTA_MAX,MOUSE_DELTA_MAX,0);
        dy=clampInt(dy+my,-MOUSE_DELTA_MAX,MOUSE_DELTA_MAX,0);
        dirty=true;sampleNow();
      }
    });
    const pointerButton=event=>{
      if(event?.isTrusted===false)return;
      const button=Number.isInteger(event?.button)?event.button:-1;
      const bit=button>=0&&button<MOUSE_BUTTON_BITS.length?MOUSE_BUTTON_BITS[button]:0;
      if(!bit)return;
      event.preventDefault?.();event.stopPropagation?.();
      const id=event.pointerId;
      if(event.type==='pointerdown'){
        mouseButtons|=bit;
        if(Number.isInteger(id)&&!capturedPointers.has(id)){
          try{if(typeof element.setPointerCapture==='function'){element.setPointerCapture(id);capturedPointers.add(id);}}
          catch{/* capture is best-effort */}
        }
      }else{
        mouseButtons&=~bit;
        // Chorded mouse buttons share one pointerId: keep capture until the
        // last held button is released, otherwise the remaining button would
        // be dropped with a lost pointer capture.
        if(Number.isInteger(id)&&mouseButtons===0){releaseCapture(id);capturedPointers.delete(id);}
      }
      dirty=true;sampleNow(true);
    };
    on(element,'pointerdown',pointerButton);
    on(element,'pointerup',pointerButton);
    on(element,'pointercancel',event=>{
      if(event?.isTrusted===false)return;
      if(Number.isInteger(event?.pointerId)){releaseCapture(event.pointerId);capturedPointers.delete(event.pointerId);}
      mouseButtons=0;dx=0;dy=0;wheel=0;wheelAccum=0;clearCaptures();dirty=true;sampleNow(true);
    });
    on(element,'lostpointercapture',event=>{
      if(event?.isTrusted===false)return;
      if(event?.pointerId!==undefined)capturedPointers.delete(event.pointerId);
      if(capturedPointers.size===0&&mouseButtons!==0){
        mouseButtons=0;dx=0;dy=0;wheel=0;wheelAccum=0;dirty=true;sampleNow(true);
      }
    });
    on(d,'visibilitychange',()=>{
      if(disposed)return;
      if(d?.hidden===true)release('focus');
    });
    on(element,'wheel',event=>{
      if(event?.isTrusted===false)return;
      const delta=Number.isFinite(event?.deltaY)?event.deltaY:0;
      if(!delta)return;
      event.preventDefault?.();event.stopPropagation?.();
      // Browser deltaY is positive when scrolling down; HID wheel is positive
      // up. One Chromium/Windows notch is ~100 px (deltaMode 0), one line
      // (mode 1) or one page (mode 2); accumulate fractions into detents so a
      // single notch is one HID detent instead of 100 (and tiny deltas still
      // scroll once they add up).
      const unit=event?.deltaMode===1?1:event?.deltaMode===2?10:100;
      wheelAccum-=delta/unit;
      const detents=Math.trunc(wheelAccum);
      if(!detents)return;
      wheelAccum-=detents;
      wheel=clampInt(wheel+detents,-WHEEL_MAX,WHEEL_MAX,0);
      dirty=true;sampleNow(true);
    });
  }

  if(mode==='pad'){
    on(w,'gamepaddisconnected',event=>{
      if(hadPad&&event?.gamepad?.index===padIndex)release('pad');
    });
    on(w,'gamepadconnected',()=>{hadPad=true;dirty=true;sampleNow(true);});
  }

  on(element,'blur',event=>{
    if(disposed)return;
    const related=event?.relatedTarget;
    if(related&&typeof element.contains==='function'&&element.contains(related))return;
    release(related&&typeof d?.hasFocus==='function'&&d.hasFocus()?'manual':'focus');
  });

  try{element.hidden=false;element.focus?.({preventScroll:true});}catch{}
  timer=setInterval(tick,mode==='pad'?8:20);
  if(typeof timer?.unref==='function')timer.unref();

  return {
    controller:{mode,get padIndex(){return padIndex;},get active(){return !disposed;}},
    close,
    snapshot:()=>neutralSnapshot(mode),
  };
}
