'use strict';

// Only game actions cross the wire. No virtual keys, commands, device ids,
// paths, window handles, text or host slot choices can arrive in input frames.
const VERSION=1;
const MODES=new Set(['pointer','actions','both','pad']);
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const int=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
const exact=(v,keys)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&
  Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
function assignment(mode,slot){
  return MODES.has(mode)&&int(slot,1,mode==='pad'?4:8);
}
function input(frame,mode){
  // Masks are restricted to primary/secondary pointer and eight game actions.
  // Gamepad buttons use the standard browser mapping, excluding Guide.
  if(!Array.isArray(frame)||frame.length!==(mode==='pad'?7:3))return false;
  const [mask,x,y]=frame;
  if(mode==='pad')return int(mask,0,65535)&&int(x,-32767,32767)&&int(y,-32767,32767)&&
    int(frame[3],-32767,32767)&&int(frame[4],-32767,32767)&&int(frame[5],0,255)&&int(frame[6],0,255);
  if(!int(mask,0,1023)||!int(x,0,65535)||!int(y,0,65535))return false;
  if(mode==='actions')return (mask&3)===0&&x===0&&y===0;
  if(mode==='pointer')return mask<=3;
  return mode==='both';
}

const reasons=new Set(['emergency','focus','pad','input','device','timeout','sequence','rate','source','window','view','unsupported']);
const base=['v','op','grant'],offer=[...base,'mode','slot'],frame=[...base,'seq','edge','state','tick'];
function decode(data,fast=false){
  if(typeof data!=='string'||data.length>256)return null;
  let m;
  try{m=JSON.parse(data);}catch{return null;}
  if(m?.v!==VERSION||!id(m.grant))return null;
  if(m.op==='state'||m.op==='edge'||m.op==='quick'){
    if(fast!==(m.op!=='edge')||!exact(m,frame)||!int(m.seq,1,0x7fffffff)||!int(m.edge,0,m.seq)||
      !int(m.tick,1,0x7fffffff)||!Array.isArray(m.state))return null;
  }else if(m.op==='stall'){
    if(fast||!exact(m,[...base,'round'])||!int(m.round,0,0x7fffffff))return null;
  }else if(m.op==='beat'){
    if(!fast||!exact(m,[...base,'round','tick','edge'])||!int(m.round,0,0x7fffffff)||
       !int(m.tick,1,0x7fffffff)||!int(m.edge,0,0x7fffffff))return null;
  }else if(fast)return null;
  else if(m.op==='pause'||m.op==='back'){
    if(!int(m.round,1,0x7fffffff))return null;
    if(m.op==='pause'){
      if(!exact(m,[...base,'round','cause'])||!['host','screen','guest','network'].includes(m.cause))return null;
    }else if(!exact(m,[...base,'round']))return null;
  }else if(m.op==='ended'){
    if(!exact(m,[...base,'reason'])||!reasons.has(m.reason))return null;
  }else if(m.op==='offer'){
    if(!exact(m,offer)||!assignment(m.mode,m.slot))return null;
  }else if(m.op==='pulse'){
    if(!exact(m,[...base,'tick'])||!int(m.tick,1,0x7fffffff))return null;
  }else if(!['accept','decline','start','stop','ready','retain','away','realtime','recover'].includes(m.op)||!exact(m,base))return null;
  return m;
}
function encode(op,grant,fields={}){
  return JSON.stringify({v:VERSION,op,grant,...fields});
}

// Leaky bucket per authenticated endpoint, independent of other room traffic.
class Rate {
  constructor(perSecond,burst,now){
    this.perSecond=perSecond;this.burst=burst;this.tokens=burst;this.time=now;
  }
  take(now){
    this.tokens=Math.min(this.burst,this.tokens+Math.max(0,now-this.time)*this.perSecond/1000);
    this.time=now;
    if(this.tokens<1)return false;
    this.tokens--;return true;
  }
}
module.exports={assignment,decode,encode,input,Rate,knownReason:value=>reasons.has(value)};
