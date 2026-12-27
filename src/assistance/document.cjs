'use strict';
const {randomUUID}=require('node:crypto');
const {isProxy}=require('node:util/types');
const {AssistanceConsent}=require('./consent.cjs');

// A synthetic document only. Neither endpoint has an OS, DOM or network sink.
const fresh=()=>({lines:['LINK','',''],selected:null,point:null});
const inside=(n,limit)=>Number.isInteger(n)&&n>=0&&n<limit;
function apply(doc,seq,packet){
  // Tuples avoid duplicate property names. Never inspect a peer's object.
  if(typeof packet!=='string'||packet.length>256||Buffer.byteLength(packet)>256)return false;
  let tuple;
  try{tuple=JSON.parse(packet);}catch{return false;}
  if(!Array.isArray(tuple)||tuple[0]!==seq)return false;
  const [,op,a,b]=tuple;
  if(op==='point'&&tuple.length===4&&inside(a,1024)&&inside(b,256)){
    doc.point={x:a,y:b};
    return true;
  }
  if(tuple.length!==3)return false;
  if(op==='line'&&inside(a,doc.lines.length)){
    doc.selected=a;
    return true;
  }
  if(op!=='append'||doc.selected===null||typeof a!=='string'||a.length>64||
     !/^[\p{L}\p{Nd} .,!?-]+$/u.test(a)||doc.lines[doc.selected].length+a.length>256)return false;
  doc.lines[doc.selected]+=a;
  return true;
}

// Validate the helper's own outgoing edits with exactly the same rules as
// the receiver. This private copy is never populated by a remote readback.
function outgoingEdits(){
  const doc=fresh();
  let seq=0;
  const encode=(...action)=>{
    if(seq>=0xffffffff||action.length>3||!action.every(v=>Number.isInteger(v)||
      (typeof v==='string'&&v.length<=64)))return null;
    const packet=JSON.stringify([seq+1,...action]);
    if(!apply(doc,seq+1,packet))return null;
    seq++;
    return packet;
  };
  // Only edits produced on this device. No readback from a remote window.
  encode.preview=()=>({lines:doc.lines.slice(),selected:doc.selected,point:doc.point&&{...doc.point}});
  return encode;
}

// The coordinator supplies a trusted local snapshot and synchronous invalidation
// events. A fresh route or document must never inherit an existing agreement.
function trainingDocument(readLocal,onInvalidate){
  if(typeof readLocal!=='function'||typeof onInvalidate!=='function')throw TypeError('Local coordinator required');
  const selection=Object.freeze({receiver:Symbol(),target:Symbol(),document:Symbol()});
  let disposed=false,epoch=0,turn=null,doc=fresh();
  const consent=new AssistanceConsent(()=>{
    const before=epoch,source=readLocal();
    if(disposed||before!==epoch||!source||typeof source!=='object'||isProxy(source))return null;
    const value=key=>Object.getOwnPropertyDescriptor(source,key)?.value;
    if(value('kind')!=='window'||value('receiver')!==selection.receiver)return null;
    return source;
  });
  function stop(){
    epoch++;
    consent.stop();
    turn=null;
    doc=fresh();
  }
  function state(){
    const current=consent.state();
    if(current.phase==='idle'&&turn)stop();
    return current;
  }
  const unsubscribe=onInvalidate(stop);
  if(typeof unsubscribe!=='function')throw TypeError('Local cancellation subscription required');
  const owner=Object.freeze({
    selection,state,stop,
    requestLocal(route){
      if(disposed||state().phase!=='idle')return null;
      const id=consent.requestLocal(selection.target,selection.document,route);
      if(id)turn={route,grant:null,seq:0,recent:[]};
      return id;
    },
    confirmLocal(id){
      if(state().phase!=='awaiting-owner'||!consent.confirmLocal(id))return null;
      // The invitation identifier cannot authorize a pre-queued edit.
      turn.grant=randomUUID();
      return turn.grant;
    },
    viewLocal(){
      state();
      return {lines:doc.lines.slice(),selected:doc.selected,point:doc.point&&{...doc.point}};
    },
    dispose(){
      if(disposed)return;
      disposed=true;
      stop();
      unsubscribe();
    }
  });
  // route is a local handle supplied by the coordinator, never a packet field.
  const receiver=Object.freeze({
    replyFromPeer(route,id,accept){
      const ok=consent.replyFromPeer(route,id,accept);
      if(ok&&accept===false)stop();
      else if(!ok)state();
      return ok;
    },
    receive(route,grant,packet){
      if(state().phase!=='agreed'||!turn?.grant||grant!==turn.grant||route!==turn.route)return false;
      const now=performance.now();
      while(turn.recent.length&&now-turn.recent[0]>=1000)turn.recent.shift();
      if(turn.recent.length>=60||turn.seq>=0xffffffff||!apply(doc,turn.seq+1,packet)){
        stop();
        return false;
      }
      turn.seq++;
      turn.recent.push(now);
      return true;
    }
  });
  return Object.freeze({owner,receiver});
}
module.exports={trainingDocument,outgoingEdits};
