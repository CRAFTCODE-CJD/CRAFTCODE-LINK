'use strict';
const {randomUUID}=require('node:crypto');

// Owner-side consent only. The local coordinator mints fresh, anonymous
// symbols for identities. No message can supply these handles or trust flags.
const bindings=['session','owner','ownerDevice','peer','peerDevice','route','receiver','target','document'];
const checks={role:'owner',authenticated:true,trusted:true,sharing:true,focused:true,peerFocused:true,sensitive:false,system:false};
const fields=['kind',...bindings,...Object.keys(checks)];
function selection(read,role='owner'){
  try{
    if(role!=='owner'&&role!=='helper')return null;
    const raw=read();
    if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
    const props=Object.getOwnPropertyDescriptors(raw);
    if(Reflect.ownKeys(props).length!==fields.length||!fields.every(k=>Object.hasOwn(props[k]??{},'value')))return null;
    const c=Object.fromEntries(fields.map(k=>[k,props[k].value]));
    const {kind}=c;
    if(kind!=='window'&&kind!=='tab')return null;
    if(!Object.entries(checks).every(([k,v])=>c[k]===(k==='role'?role:v)))return null;
    const handles=bindings.map(k=>c[k]);
    if(handles.some(h=>typeof h!=='symbol'||h.description!==undefined)||new Set(handles).size!==handles.length)return null;
    return c;
  }catch{return null;}
}

class AssistanceConsent {
  #read;
  #request=null;
  constructor(read){this.#read=read;}

  #current(){
    const request=this.#request;
    if(!request)return null;
    const now=selection(this.#read);
    if(!now||!Object.keys(now).every(k=>now[k]===request.bound[k]))this.stop();
    return this.#request;
  }

  // Local action on the exact selection the owner was shown. A second
  // request must never silently replace the first.
  requestLocal(target,document,route){
    if(this.#request){this.#current();return null;}
    const bound=selection(this.#read);
    if(!bound||bound.target!==target||bound.document!==document||bound.route!==route)return null;
    const id=randomUUID();
    this.#request={id,bound,phase:'awaiting-peer'};
    return id;
  }

  // route is the authenticated receiving endpoint, never a field from a peer.
  replyFromPeer(route,id,accept){
    const r=this.#current();
    if(!r||route!==r.bound.route||id!==r.id)return false;
    if(accept===false){this.stop();return true;}
    if(accept!==true||r.phase!=='awaiting-peer')return false;
    r.phase='awaiting-owner';
    return true;
  }
  confirmLocal(id){
    const r=this.#current();
    if(!r||id!==r.id||r.phase!=='awaiting-owner')return false;
    r.phase='agreed';
    return true;
  }

  // Stop immediately on invalidation events, even if a later read might
  // already see the old window focused again. No pause, resume or input API.
  stop(){this.#request=null;}
  state(){return {phase:this.#current()?.phase??'idle',input:false};}
}
module.exports={AssistanceConsent,validatedSelection:selection};
