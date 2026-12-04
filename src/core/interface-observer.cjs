'use strict';

// The snapshot is process-local and never serialized. A change notification
// exposes only counts, not interface names, addresses, masks or route guesses.
function snapshot(interfaces) {
  if(!interfaces||typeof interfaces!=='object')return null;
  const result=new Map();
  for(const [name,entries] of Object.entries(interfaces)){
    if(!Array.isArray(entries))continue;
    const bindings=entries.filter(a=>a&&!a.internal&&typeof a.address==='string')
      .map(a=>JSON.stringify([a.family,a.address,a.netmask,a.scopeid??null])).sort();
    if(bindings.length)result.set(name,JSON.stringify(bindings));
  }
  return result;
}
function compare(previous,next){
  if(!previous||!next)return null;
  let added=0,removed=0,changed=0;
  for(const [key,value] of next)if(!previous.has(key))added++;else if(previous.get(key)!==value)changed++;
  for(const key of previous.keys())if(!next.has(key))removed++;
  if(!added&&!removed&&!changed)return null;
  return {added:Math.min(64,added),removed:Math.min(64,removed),changed:Math.min(64,changed)};
}
class InterfaceObserver {
  constructor(read,routes){this.read=read;this.routes=routes;this.previous=null;this.session=null;this.routeHint=false;}
  sample(){try{return snapshot(this.read());}catch{return null;}}
  start(){
    this.stop();
    const session={};this.session=session;this.previous=this.sample();
    // Hints may arrive concurrently with a room switch. Do not retain route
    // details, queue every notification, or allow old callbacks into a room.
    try{this.routes?.start(()=>{if(this.session===session)this.routeHint=true;});}catch{}
  }
  stop(){
    const active=this.session;this.session=null;this.previous=null;this.routeHint=false;
    if(active)try{this.routes?.stop();}catch{}
  }
  poll(){
    if(!this.session)return null;
    const route=this.routeHint;this.routeHint=false;
    const next=this.sample();let result=null;
    if(next){result=compare(this.previous,next);this.previous=next;}
    // Route-only changes do not invent interface counts. Coalesce them into
    // the same poll used for an address change; the owner still verifies its
    // connection and keeps healthy media untouched.
    return route?{...(result||{added:0,removed:0,changed:0}),reason:'route-table'}:result;
  }
}
module.exports={InterfaceObserver};
