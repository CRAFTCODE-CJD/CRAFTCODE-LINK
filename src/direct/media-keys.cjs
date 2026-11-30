'use strict';
const {randomBytes}=require('node:crypto');

// Use the already authenticated, encrypted *reliable* LINK control channel to
// agree an independent random key. No key is exposed to WebRTC or its renderer.
// A remote key request can only obtain a key for its currently admitted wire;
// receiving one never starts a media adapter or grants access to a device.
class MediaKeys {
  constructor({resolve}){this.resolve=resolve;this.keys=new WeakMap();}
  state(scope){
    const {wire,role}=scope;
    let state=this.keys.get(wire);if(state)return state;
    state={key:role==='host'?randomBytes(32):null,waiters:new Set(),lastSend:0};
    this.keys.set(wire,state);
    wire.once('close',()=>{
      state.key?.fill(0);state.key=null;
      for(const finish of state.waiters)finish(null);
      this.keys.delete(wire);
    });
    return state;
  }
  post(scope,state,op){
    const {link,wire}=scope;
    if(link.socket.destroyed||wire.destroyed||link.wire!==wire||link.writeBlocked||
      link.socket.writableLength>64*1024||Date.now()-state.lastSend<250)return false;
    state.lastSend=Date.now();
    try{return link.send({kind:'media-key',wire:wire.wireId,op,...(op==='key'?{key:state.key.toString('hex')}:{})});}catch{return false;}
  }
  receive(link,message){
    if(!['request','key'].includes(message.op)||typeof message.wire!=='string'||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(message.wire)||
      Object.keys(message).length!==(message.op==='key'?4:3)||
      (message.op==='key'&&(typeof message.key!=='string'||!/^[a-f0-9]{64}$/.test(message.key))))return;
    const scope=this.resolve(link,message.wire);if(!scope)return;
    if(scope.role==='host'&&message.op==='request'){
      const state=this.state(scope);this.post(scope,state,'key');
    }else if(scope.role==='guest'&&message.op==='key'){
      const state=this.state(scope);
      if(state.key)return; // A late/repeated control frame cannot rotate a live key.
      state.key=Buffer.from(message.key,'hex');
      for(const finish of state.waiters)finish(state.key);
    }
  }
  async get(scope,{signal,valid}){
    if(signal?.aborted||!valid())return null;
    const state=this.state(scope);
    if(scope.role==='host'){
      this.post(scope,state,'key');return state.key;
    }
    if(state.key)return state.key;
    return new Promise(resolve=>{
      let timer,repeat;
      const finish=key=>{
        clearTimeout(timer);clearInterval(repeat);state.waiters.delete(finish);
        signal?.removeEventListener('abort',cancel);
        resolve(!signal?.aborted&&valid()?key:null);
      };
      const cancel=()=>finish(null);
      state.waiters.add(finish);signal?.addEventListener('abort',cancel,{once:true});
      const request=()=>{if(signal?.aborted||!valid())cancel();else this.post(scope,state,'request');};
      timer=setTimeout(cancel,3500);timer.unref?.();
      repeat=setInterval(request,700);repeat.unref?.();request();
    });
  }
}
module.exports={MediaKeys};
