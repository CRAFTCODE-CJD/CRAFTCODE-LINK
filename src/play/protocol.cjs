'use strict';

// Input snapshots contain only fixed actions and a normalized point.
// Discrete keys use a separate ordered lane message with an explicit grant.
const VERSION=1;
const MODES=new Set(['pointer','actions','both','pad']);
const id=value=>typeof value==='string'&&/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value);
const int=(n,min,max)=>Number.isInteger(n)&&n>=min&&n<=max;
const exact=(v,keys)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&
  Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v,k));
function assignment(mode,slot){
  return MODES.has(mode)&&int(slot,1,8);
}
// A pad is only a guest preference. Never open a native pad from a request.
function grantable(mode,slot){
  return mode==='xbox'?int(slot,1,4):mode!=='pad'&&assignment(mode,slot);
}
function input(frame,mode){
  if(!Array.isArray(frame))return false;
  if(mode==='xbox')return frame.length===7&&int(frame[0],0,65535)&&
    int(frame[1],-32767,32767)&&int(frame[2],-32767,32767)&&int(frame[3],-32767,32767)&&int(frame[4],-32767,32767)&&
    int(frame[5],0,255)&&int(frame[6],0,255);
  if(frame.length!==3)return false;
  const [mask,x,y]=frame;
  if(!int(mask,0,1023)||!int(x,0,65535)||!int(y,0,65535))return false;
  if(mode==='actions')return (mask&3)===0&&x===0&&y===0;
  if(mode==='pointer')return mask<=3;
  return mode==='both';
}
// While typing, Space and Enter must use the checked, discrete text path only.
const EDIT_KEYS=64|128;
function heldState(state,text){
  return text&&(state[0]&EDIT_KEYS)?[state[0]&~EDIT_KEYS,state[1],state[2]]:state;
}
function keyInput(state,mode,text=false){
  if(!Array.isArray(state))return false;
  if(state.length===4)return (mode==='pointer'||mode==='both')&&state[0]===4096&&
    (state[1]===-1||state[1]===1)&&int(state[2],0,65535)&&int(state[3],0,65535);
  if(state.length===1)return state[0]===1024&&(mode==='actions'||mode==='both');
  if(state.length!==2||state[0]!==2048||mode!=='both'||text!==true)return false;
  const c=state[1];
  return c===8||c===13||int(c,32,126)||int(c,0x410,0x44f)||c===0x401||c===0x451;
}

const reasons=new Set(['emergency','focus','pad','input','device','timeout','sequence','rate','source','window','view','unsupported','xbox-missing','xbox-untrusted','xbox-unavailable']);
const base=['v','op','grant'],offer=[...base,'mode','slot'],frame=[...base,'seq','edge','state','tick'];
function decode(data,fast=false){
  if(typeof data!=='string'||data.length>256)return null;
  let m;
  try{m=JSON.parse(data);}catch{return null;}
  if(m?.v!==VERSION)return null;
  // Seat preferences are never grants. Only the ordered lane can carry
  // them, and a one-use ticket is scoped to the current authenticated pair.
  if(!fast){
    if(m.op==='seatProbe'||m.op==='seatHello')return exact(m,['v','op','epoch'])&&id(m.epoch)?m:null;
    if(['gameCarry','gameCarried','gameResume','gameResumed','gameResumeReady'].includes(m.op))
      return exact(m,['v','op','ticket','prior'])&&id(m.ticket)&&id(m.prior)?m:null;
    if(m.op==='gameSeries')return exact(m,['v','op','ticket','match','series'])&&
      id(m.ticket)&&id(m.match)&&id(m.series)?m:null;
    if(m.op==='gameTable')return exact(m,['v','op','ticket','match','leader'])&&id(m.ticket)&&id(m.match)&&
      typeof m.leader==='string'&&/^[A-Za-z0-9_-]{16}$/.test(m.leader)?m:null;
    if(m.op==='gameReady'||m.op==='gameBusy')return exact(m,['v','op','ticket','host','guest'])&&
      id(m.ticket)&&id(m.host)&&id(m.guest)?m:null;
    if(['gameAsk','gameCancel','gameSwap','gameLive','gameRecall','gameBack','gameFault','gameCheck','gameClear'].includes(m.op))
      return exact(m,['v','op','ticket'])&&id(m.ticket)?m:null;
    if(m.op==='resumeHello'||m.op==='resumeAck'){
      const grant=m.op==='resumeAck'&&id(m.grant);
      return exact(m,['v','op','ticket','prior',...(grant?['grant']:[])])&&id(m.ticket)&&
        (id(m.prior)||m.prior===''&&!grant)?m:null;
    }
    if(m.op==='turnTake')return exact(m,base)&&id(m.grant)?m:null;
    if(m.op==='turnPass')return exact(m,[...base,'ticket','slot'])&&id(m.grant)&&id(m.ticket)&&int(m.slot,2,8)?m:null;
    if(m.op==='turnBusy'||m.op==='turnOff')return exact(m,['v','op','ticket'])&&id(m.ticket)?m:null;
    if(m.op==='turnHello'||m.op==='seatTicket'||m.op==='keyHello'||m.op==='xboxHello')return exact(m,['v','op','ticket','host','guest'])&&
      id(m.ticket)&&id(m.host)&&id(m.guest)?m:null;
    if(m.op==='seatCancel')
      return exact(m,['v','op','ticket'])&&id(m.ticket)?m:null;
    if(m.op==='seatRequest')return exact(m,['v','op','ticket','mode','slot'])&&
      id(m.ticket)&&assignment(m.mode,m.slot)?m:null;
    if(m.op==='seatOffer')return exact(m,[...offer,'ticket',...(m.text===true&&m.mode==='both'?['text']:[])])&&
      id(m.grant)&&id(m.ticket)&&(m.mode==='xbox'?grantable(m.mode,m.slot):assignment(m.mode,m.slot))?m:null;
    if(m.op==='accept'&&m.xbox===true)return exact(m,[...base,'xbox'])&&id(m.grant)?m:null;
    if(m.op==='accept'&&m.text===true)return exact(m,[...base,'text'])&&id(m.grant)?m:null;
    if(m.op==='key')return exact(m,[...base,'round','tick','seq','state'])&&id(m.grant)&&
      int(m.round,0,0x7fffffff)&&int(m.tick,1,0x7fffffff)&&int(m.seq,1,0x7fffffff)&&keyInput(m.state,'both',true)?m:null;
    if(m.op==='textStatus')return exact(m,[...base,'round','blocked'])&&id(m.grant)&&
      int(m.round,0,0x7fffffff)&&typeof m.blocked==='boolean'?m:null;
  }
  if(!id(m.grant))return null;
  if(m.op==='state'||m.op==='edge'||m.op==='quick'||m.op==='backupState'){
    if(fast!==(m.op==='state'||m.op==='quick')||!exact(m,frame)||!int(m.seq,1,0x7fffffff)||!int(m.edge,0,m.seq)||
      !int(m.tick,1,0x7fffffff)||(!input(m.state,'both')&&!input(m.state,'xbox')))return null;
  }else if(m.op==='stall'){
    if(fast||!exact(m,[...base,'round'])||!int(m.round,0,0x7fffffff))return null;
  }else if(m.op==='beat'||m.op==='backupBeat'){
    if(fast!==(m.op==='beat')||!exact(m,[...base,'round','tick','edge'])||!int(m.round,0,0x7fffffff)||
       !int(m.tick,1,0x7fffffff)||!int(m.edge,0,0x7fffffff))return null;
  }else if(fast)return null;
  else if(m.op==='pause'||m.op==='back'||m.op==='confirmAway'){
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
module.exports={assignment,grantable,decode,encode,input,heldState,keyInput,Rate,knownReason:value=>reasons.has(value)};
