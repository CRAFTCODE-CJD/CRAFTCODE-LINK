// Local device/profile helpers only. Remote Play 2.0 captures full system
// input through InputHub/DeviceHost; the old window-message 8-key and pointer
// capture surface was removed in RP-07. Nothing here sends input anywhere.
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
