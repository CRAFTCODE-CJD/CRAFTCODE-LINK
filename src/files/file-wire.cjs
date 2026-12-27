'use strict';
const {randomUUID}=require('node:crypto');
const {tr}=require('../native-language.cjs');
const lost=()=>Error(tr('Связь потеряна.'));
const uuid=id=>typeof id==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
const invalid=()=>Error(tr('Не удалось выполнить операцию с файлом.'));
class FileWire{
  pacing=new Map();
  constructor(kind,allowed,handler,scope=()=>undefined,responseAllowed=()=>true,budget=()=>null){Object.assign(this,{kind,allowed,handler,scope,responseAllowed,budget});this.pending=new Map();this.nextSend=new WeakMap();this.inflight=new WeakMap();}
  async send(link,message,guard=()=>true){
    const now=Date.now(),at=Math.max(now,this.nextSend.get(link)||0);
    if(at-now>1000)throw lost();
    this.nextSend.set(link,at+14);
    if(at>now)await new Promise(resolve=>setTimeout(resolve,at-now));
    if(message.op==='result'&&message.ok&&typeof message.value==='string'&&message.value.length>45000&&link.reserveFile){
      while(!link.reserveFile(message.value.length)){
        if(Date.now()-now>3000||link.socket.destroyed||!this.allowed(link)||this.scope(link)!==message.scope)throw lost();
        await new Promise(resolve=>setTimeout(resolve,5));
      }
    }
    if(!this.allowed(link)||this.scope(link)!==message.scope||link.socket.destroyed||!guard()||!link.send(message))throw lost();
  }
  request(link,op,args,signal){
    if(!link||!this.allowed(link)||this.pending.size>=32)return Promise.reject(lost());
    if(signal?.aborted)return Promise.reject(signal.reason);
    const id=randomUUID();
    return new Promise((resolve,reject)=>{
      const abort=()=>finish(signal.reason);
      const finish=(error,value)=>{
        clearTimeout(timer);signal?.removeEventListener('abort',abort);
        this.pending.delete(id);error?reject(error):resolve(value);
      };
      const timer=setTimeout(()=>finish(lost()),12000);timer.unref();
      this.pending.set(id,{link,finish});
      signal?.addEventListener('abort',abort,{once:true});
      this.send(link,{kind:this.kind,id,op,args,scope:this.scope(link)},()=>this.pending.has(id)).catch(error=>finish(error));
    });
  }
  async receive(link,m){
    if(!this.allowed(link)||this.scope(link)!==m?.scope||!uuid(m?.id))return;
    if(m.op==='result'){
      const p=this.pending.get(m.id);if(p?.link!==link)return;
      p.finish(m.ok===true?null:invalid(),m.value);return;
    }
    if(typeof m.op!=='string'||!m.args||typeof m.args!=='object'||Array.isArray(m.args)||(this.inflight.get(link)||0)>=6)return;
    this.inflight.set(link,(this.inflight.get(link)||0)+1);
    let ok=false,value;
    try{
      try{
        value=await this.handler(link,m.op,m.args);
        const budget=this.budget();
        if(budget?.limit&&typeof value==='string'&&['read','source','live-source'].includes(m.op)){
          if(!this.allowed(link)||this.scope(link)!==m.scope||link.socket.destroyed)return;
          const wait=new AbortController();
          this.pacing.set(wait,link);
          try{await budget.wait(Buffer.byteLength(value,'base64'),wait.signal);}
          catch(error){if(wait.signal.aborted)return;throw error;}
          finally{this.pacing.delete(wait);}
        }
        ok=true;
      }catch{value=undefined;}
      // Keep replies waiting for writable credit within the same six-job bound.
      await this.send(link,{kind:this.kind,id:m.id,op:'result',ok,value,scope:m.scope},()=>!ok||this.responseAllowed(link,m.op,m.args)).catch(()=>{});
    }finally{this.inflight.set(link,this.inflight.get(link)-1);}
  }
  disconnected(link){
    for(const [wait,peer] of this.pacing)if(peer===link)wait.abort();
    for(const p of this.pending.values())if(p.link===link)p.finish(lost());
  }
  close(){
    for(const wait of this.pacing.keys())wait.abort();
    for(const p of this.pending.values())p.finish(lost());
  }
}
module.exports={FileWire,lost,uuid};
