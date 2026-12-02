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
  constructor(read){this.read=read;this.previous=null;}
  sample(){try{return snapshot(this.read());}catch{return null;}}
  start(){this.previous=this.sample();}
  stop(){this.previous=null;}
  poll(){
    const next=this.sample();if(!next)return null;
    const result=compare(this.previous,next);this.previous=next;return result;
  }
}
module.exports={InterfaceObserver};
