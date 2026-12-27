'use strict';
const {createHash,randomUUID}=require('node:crypto');
const {isProxy}=require('node:util/types');
const {security}=require('../direct/identity-verification.cjs');
const {TokenBucket}=require('../core/protocol.cjs');
const {documentChannel}=require('./channel.cjs');

const uuid=s=>typeof s==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(s);
const rank={lan:0,dht:1,relay:2};
const PULSE=5000,STALE=20000;
function visible(link){
  const age=performance.now()-link.lastSeen;
  return ['online','away','busy'].includes(link.contactStatus)&&Number.isFinite(link.lastSeen)&&age>=0&&age<55000;
}
const contextKeys=['receiver','target','document','session','kind','sharing','focused','peerFocused','sensitive','system'];
function snapshot(local){
  if(!local||typeof local!=='object'||isProxy(local)||Array.isArray(local))return null;
  const props=Object.getOwnPropertyDescriptors(local);
  if(Reflect.ownKeys(props).length!==contextKeys.length||
     !contextKeys.every(key=>Object.hasOwn(props[key]??{},'value')))return null;
  return Object.fromEntries(contextKeys.map(key=>[key,props[key].value]));
}

// Pin the authenticated ContactLink itself. A new connection, even from the
// same device, must never inherit an active grant. No contact data on the wire.
function pin(service,peer,device,exact){
  const link=service.linksTo(peer).filter(l=>(!exact||l===exact)&&l.card.device===device&&visible(l))
    .sort((a,b)=>rank[a.route]-rank[b.route]||a.binding.localeCompare(b.binding))[0];
  if(!link)return null;
  const {socket,binding,route}=link,{id:local,device:localDevice}=service.me;
  const identity=()=>{
    try{
      if(service.strict||service.hidden||service.paused||service.me?.id!==local||service.me.device!==localDevice||
         !(route==='lan'?service.profile?.lan:service.profile?.dht)||
         link.localIdentity?.id!==local||link.localIdentity.device!==localDevice||
         !service.links.has(link)||!visible(link)||link.socket!==socket||socket.destroyed||
         link.binding!==binding||link.route!==route||link.card.id!==peer||link.card.device!==device)return null;
      const state=security(service,peer);
      if(state.connection!=='encrypted'||state.devicesChanged||state.peerId!==peer||
         !state.devices.some(d=>d.id===device&&d.active&&d.transports.length))return null;
      return JSON.stringify([state.verifiedAt,state.devices.map(d=>d.id).sort()]);
    }catch{return null;}
  };
  const initial=identity();
  return initial?{link,socket,binding,valid:()=>identity()===initial,
    // A changed device list ends the grant. If the original authenticated
    // endpoint is *still trusted*, it may receive the old invite's revocation.
    // Never use this predicate to open, confirm or edit a document.
    mayNotifyRevocation:()=>identity()!==null}:null;
}

class AssistanceContacts {
  #service;
  #sessions=new Map();
  #limits=new WeakMap();
  constructor(service){this.#service=service;}
  open({peer,device,sessionId,role,readLocal,onInvalidate,board}){
    if(!uuid(sessionId)||!['owner','helper'].includes(role)||
       typeof readLocal!=='function'||typeof onInvalidate!=='function')return null;
    if(board&&(!board.link||typeof board.tag!=='string'||!/^[a-f0-9]{64}$/.test(board.tag)||
       typeof board.closed!=='function'||typeof board.changed!=='function'))return null;
    let path;
    try{path=pin(this.#service,peer,device,board?.link);}catch{return null;}
    if(!path)return null;
    const {link,socket,binding,valid}=path;
    // Both coordinators independently select the same existing session.
    // Its identifier is never transmitted as an invitation or credential.
    const scope=createHash('sha256').update('LINK training document v1\n'+binding+'\n'+sessionId+
      (board?'\n'+board.tag:'')).digest('hex');
    for(const entry of this.#sessions.values())if(entry.sessionId===sessionId)return null;
    if(!this.#limits.has(link))this.#limits.set(link,{inbound:new TokenBucket(70,70),outbound:new TokenBucket(70,70)});
    const {inbound,outbound}=this.#limits.get(link),sender=randomUUID(),route=Symbol();
    const handles={owner:Symbol(),ownerDevice:Symbol(),peer:Symbol(),peerDevice:Symbol(),role,route,authenticated:true,trusted:true};
    let channel,remote=null,closed=false,notify=true,heard=performance.now(),sent=0;
    function write(target,frame){
      if(socket.writableLength>128*1024||!valid()||frame!==null&&(link.writeBlocked||!outbound.take()))return false;
      try{
        sent=performance.now();
        return link.send({kind:'assist-doc',v:1,scope,role,sender,target,frame})===true;
      }
      catch{return false;}
    }
    const close=()=>{
      if(closed)return;
      closed=true;
      this.#sessions.delete(scope);
      socket.removeListener('close',dispose);
      if(remote&&notify)write(remote,null);
      board?.closed();
    };
    function dispose(){
      try{channel?.dispose();}catch{}finally{close();}
      return false;
    }
    function active(){
      try{return !closed&&!!channel&&channel.state().phase!=='closed';}
      catch{return dispose();}
    }
    // Contact pings can keep the socket alive after the other document is
    // gone. Keep this liveness check separate and use the service tick.
    function reconcile(){
      if(active()&&remote&&performance.now()-sent>=PULSE&&!write(remote,0))dispose();
    }
    function receive(source,m){
      if(source!==link||!active())return false;
      if(m.kind!=='assist-doc'||m.v!==1||m.role!==(role==='owner'?'helper':'owner')||
         !uuid(m.sender)||m.sender===sender||Object.keys(m).length!==7)return false;
      // Initial rendezvous, then a reciprocal acknowledgement of fresh
      // nonces. Neither message creates a document, request or permission.
      if(m.target===''&&m.frame===''){
        if(remote)return false;
        return inbound.take()&&write(m.sender,'')||dispose();
      }
      if(m.target!==sender||remote&&remote!==m.sender)return false;
      if(!inbound.take())return dispose();
      if(m.frame===''){
        if(remote)return false;
        heard=performance.now();
        remote=m.sender;
        return write(remote,'')||dispose();
      }
      if(!remote)return false;
      if(m.frame===null){notify=false;dispose();return true;}
      heard=performance.now();
      if(m.frame===0)return true;
      return channel.receive(route,m.frame);
    }
    this.#sessions.set(scope,{sessionId,receive,dispose,reconcile});
    socket.once('close',dispose);
    try{
      channel=documentChannel({role,route,onInvalidate,close,
        readLocal(selection){
          const local=snapshot(readLocal(selection));
          const waiting=board&&!remote;
          return local&&!closed&&(waiting||performance.now()-heard<STALE)&&valid()?{...local,...handles}:null;
        },
        send:(source,frame)=>{
          if(closed||source!==route||!remote||!write(remote,frame))return false;
          board?.changed();
          return true;
        }});
    }catch{dispose();return null;}
    if(!active()||!write('','')){dispose();return null;}
    const ready=()=>active()&&!!remote;
    const local=role==='owner'?{
      requestLocal:()=>ready()?channel.requestLocal():null,
      confirmLocal:channel.confirmLocal,viewLocal:channel.viewLocal
    }:{replyLocal:channel.replyLocal,editLocal:channel.editLocal};
    return Object.freeze({...local,ready,invitation:channel.invitation,stop:channel.stop,state:channel.state,dispose});
  }
  receive(link,m){
    if(!m||typeof m.scope!=='string'||m.scope.length!==64)return false;
    const session=this.#sessions.get(m.scope);
    if(!session)return false;
    try{return session.receive(link,m);}catch{return session.dispose();}
  }
  reconcile(){for(const session of this.#sessions.values())session.reconcile();}
  clear(){for(const session of this.#sessions.values())session.dispose();}
}
module.exports={AssistanceContacts,pinContact:pin};
