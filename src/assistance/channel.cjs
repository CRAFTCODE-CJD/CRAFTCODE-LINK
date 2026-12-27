'use strict';
const {isProxy}=require('node:util/types');
const {validatedSelection}=require('./consent.cjs');
const {trainingDocument,outgoingEdits}=require('./document.cjs');

const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
function decode(frame){
  if(typeof frame!=='string'||frame.length>1024||Buffer.byteLength(frame)>1024)return null;
  let tuple;
  try{tuple=JSON.parse(frame);}catch{return null;}
  if(!Array.isArray(tuple)||tuple[0]!==1||!uuid(tuple[2]))return null;
  const [,op,id,a,b]=tuple;
  const valid=(op==='offer'&&tuple.length===4&&Number.isSafeInteger(a)&&a>0)||
    (op==='reply'&&tuple.length===4&&typeof a==='boolean')||
    (op==='grant'&&tuple.length===4&&uuid(a)&&a!==id)||
    (op==='edit'&&tuple.length===5&&uuid(a)&&typeof b==='string'&&Buffer.byteLength(b)<=256)||
    (op==='stop'&&tuple.length===3);
  return valid?tuple:null;
}

// One private, ordered, authenticated route for one document. The local
// coordinator supplies both ends independently. No discovery, sockets,
// privilege acquisition or automatic resumption in this module.
function documentChannel({role,route,readLocal,onInvalidate,send,close}){
  const hosting=role==='owner';
  if((!hosting&&role!=='helper')||typeof route!=='symbol'||
     ![readLocal,onInvalidate,send,close].every(fn=>typeof fn==='function'))throw TypeError('Local binding required');
  let closed=false,bound=null,turn=null,ordinal=0,unsubscribe=null;
  // The channel owns the sole invalidation subscription. Its dispose()
  // synchronously disposes the document before closing the carrier.
  const model=hosting?trainingDocument(snapshot,()=>()=>{}):null;
  const selection=hosting?model.owner.selection:Object.freeze({receiver:Symbol(),target:Symbol(),document:Symbol()});
  function snapshot(){
    if(closed)return null;
    const now=validatedSelection(()=>{
      const local=readLocal(selection);
      return isProxy(local)?null:local;
    },role);
    if(closed||!now||now.kind!=='window'||now.route!==route||
       !Object.keys(selection).every(k=>selection[k]===now[k]))return null;
    if(bound&&!Object.keys(bound).every(k=>bound[k]===now[k]))return null;
    return now;
  }
  function dispose(){
    if(closed)return;
    closed=true;
    turn=bound=null;
    model?.owner.dispose();
    try{unsubscribe?.();}finally{close(route);}
  }
  function fail(){dispose();return false;}
  function active(){
    if(!snapshot())return fail();
    if(hosting&&turn&&model.owner.state().phase==='idle')return fail();
    return !closed;
  }
  function emit(...data){
    if(!active())return false;
    try{
      if(send(route,JSON.stringify([1,...data]))===true)return !closed;
    }catch{}
    return fail();
  }
  function reset(){
    turn=null;
    model?.owner.stop();
  }
  function stop(){
    if(!active()||!turn)return false;
    const {id}=turn;
    reset();
    return emit('stop',id);
  }
  function requestLocal(){
    if(!active()||turn)return null;
    const id=model.owner.requestLocal(route);
    if(!id||ordinal===Number.MAX_SAFE_INTEGER){dispose();return null;}
    turn={id,phase:'awaiting-peer'};
    return emit('offer',id,++ordinal)?id:null;
  }
  function replyLocal(id,accept){
    if(!active()||turn?.phase!=='awaiting-peer'||id!==turn.id||typeof accept!=='boolean')return false;
    if(accept)turn.phase='awaiting-owner';
    else reset();
    return emit('reply',id,accept);
  }
  function confirmLocal(id){
    if(!active()||turn?.phase!=='awaiting-owner'||id!==turn.id)return false;
    const grant=model.owner.confirmLocal(id);
    if(!grant)return fail();
    turn.phase='agreed';
    return emit('grant',id,grant);
  }
  function editLocal(id,...action){
    if(!active()||turn?.phase!=='agreed'||turn.id!==id)return false;
    const packet=turn.encode(...action);
    return packet!==null&&emit('edit',id,turn.grant,packet);
  }
  function receive(source,frame){
    // source identifies the transport endpoint, never a peer-provided field.
    if(source!==route||!active())return false;
    const tuple=decode(frame);
    if(!tuple)return fail();
    const [,op,id,a,b]=tuple;
    if(op==='offer'){
      if(hosting)return fail();
      if(a<=ordinal)return false;
      if(turn||a!==ordinal+1)return fail();
      ordinal=a;
      turn={id,phase:'awaiting-peer'};
      return true;
    }
    if(!turn||turn.id!==id)return false;
    if(op==='stop'){reset();return true;}
    if(hosting&&op==='reply'){
      if(turn.phase!=='awaiting-peer')return false;
      if(!model.receiver.replyFromPeer(source,id,a))return fail();
      if(!a)reset();
      else turn.phase='awaiting-owner';
      return true;
    }
    if(!hosting&&op==='grant'){
      if(turn.phase!=='awaiting-owner')return false;
      turn={id,phase:'agreed',grant:a,encode:outgoingEdits()};
      return true;
    }
    if(hosting&&op==='edit'){
      if(turn.phase!=='agreed')return false;
      const ok=model.receiver.receive(source,a,b);
      if(!ok&&model.owner.state().phase==='idle')return fail();
      return ok;
    }
    return fail();
  }
  // Subscribe before reading the initial context. Even a momentary loss
  // during setup prevents this route being reused after recovery.
  try{unsubscribe=onInvalidate(dispose);}
  catch(error){dispose();throw error;}
  if(typeof unsubscribe!=='function'){
    unsubscribe=null;
    dispose();
    throw TypeError('Local cancellation subscription required');
  }
  if(closed)unsubscribe();
  bound=snapshot();
  if(!bound)dispose();
  const local=hosting?{requestLocal,confirmLocal,viewLocal(){
    active();
    return model.owner.viewLocal();
  }}:{replyLocal,editLocal};
  return Object.freeze({...local,receive,stop,dispose,
    invitation:()=>active()&&turn?turn.id:null,
    state:()=>({phase:active()?turn?.phase??'idle':'closed',input:false})});
}
module.exports={documentChannel};
