'use strict';

// A bridge belongs to one admitted LINK call endpoint and one live wire.
// No credential, address, socket or permission from the game LAN is reused.
class PeerMedia {
  constructor({authorize, getKey, createLane, createBridge}) {
    this.authorize=authorize;
    this.getKey=getKey;
    this.createLane=createLane;
    this.createBridge=createBridge;
    this.entries=new Map();
    this.closing=new Set();
  }
  valid(entry) {
    if(entry.closed)return false;
    const current=this.authorize(entry.peer);
    return !!current&&current.room===entry.scope.room&&current.link===entry.scope.link&&
      current.wire===entry.scope.wire&&current.role===entry.scope.role;
  }
  remove(entry) {
    if(entry.closed)return;
    entry.closed=true;
    if(this.entries.get(entry.peer)===entry)this.entries.delete(entry.peer);
    entry.abort.abort();
    entry.lane?.close();
    const pending=Promise.allSettled([entry.ready,entry.bridge?.close()]);
    this.closing.add(pending);void pending.then(()=>this.closing.delete(pending));
  }
  reconcile() {
    for(const entry of this.entries.values())if(!this.valid(entry))this.remove(entry);
  }
  close() {
    for(const entry of this.entries.values())this.remove(entry);
    return Promise.allSettled([...this.closing]);
  }
  async servers(peer) {
    this.reconcile();
    const scope=this.authorize(peer);
    if(!scope)return [];
    const old=this.entries.get(peer);
    if(old)return old.ready;
    if(this.entries.size>=7)return [];
    const entry={peer,scope,closed:false,abort:new AbortController()};
    this.entries.set(peer,entry);
    entry.ready=this.open(entry);
    return entry.ready;
  }
  async open(entry) {
    try {
      const {link,wire,role}=entry.scope;
      const key=await this.getKey(entry.scope,{signal:entry.abort.signal,valid:()=>this.valid(entry)});
      if(!key||!this.valid(entry)){this.remove(entry);return [];}
      const lane=entry.lane=this.createLane({socket:link.socket,wire,remoteDevice:link.card.device,key,role,
        authorized:()=>this.valid(entry),
        onMessage:bytes=>{if(this.valid(entry))entry.bridge?.receive(bytes);},
        onClose:()=>this.remove(entry)});
      if(!this.valid(entry)){lane.close();this.remove(entry);return [];}
      const bridge=await this.createBridge({role,signal:entry.abort.signal,send:bytes=>this.valid(entry)&&lane.send(bytes),
        onClose:()=>this.remove(entry)});
      if(!this.valid(entry)){
        await bridge.close();this.remove(entry);return [];
      }
      entry.bridge=bridge;
      return bridge.iceServers;
    } catch {
      // A missing helper or an unavailable route must not end ordinary WebRTC.
      this.remove(entry);return [];
    }
  }
}

module.exports={PeerMedia};
