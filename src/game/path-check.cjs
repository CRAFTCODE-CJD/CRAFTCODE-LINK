'use strict';
const dgram=require('node:dgram');
const {randomBytes}=require('node:crypto');
const {tr}=require('../native-language.cjs');

// The first port is understood by older LINK versions. Other ports are
// advertised in the authenticated game roster, never inferred from a packet.
const PORT=45879, PORTS=[PORT,39319,32647], MAGIC=Buffer.from('CCLG1');
const SAMPLES=5, INTERVAL=400, WINDOW=3600;
function isProbePort(port){return PORTS.includes(port);}
function isProbe(b){return b.length===22 && b.subarray(0,5).equals(MAGIC) && (b[5]===1 || b[5]===2);}
// Older ready participants advertise no port and listen on the original one.
function peerProbePort(peer){return peer?.ready ? (peer.probePort ?? PORT) : 0;}

class PathCheck{
  constructor({changed,peer,onPort=()=>{},createSocket=()=>dgram.createSocket('udp4')}){
    Object.assign(this,{changed,peer,onPort,createSocket});
    this.result={state:'off'};
  }
  open(address,afterBind=null){
    this.close();
    this.local=address;
    this.result={state:'binding'};
    this.changed();
    this.bind(address,0,0,afterBind);
  }
  bind(address,index,attempt,afterBind){
    const socket=this.socket=this.createSocket(),port=PORTS[index],rates=new Map();
    socket.unref?.();
    socket.on('error',err=>{
      if(this.socket!==socket)return;
      this.clear();
      this.socket=null;
      try{socket.close();}catch{}
      this.port=undefined;
      if((err.code==='EADDRINUSE'||err.code==='EACCES') && index+1<PORTS.length){
        this.bind(address,index+1,0,afterBind);
        return;
      }
      // Windows can finish adding an address before it is available for bind.
      if(err.code==='EADDRNOTAVAIL' && attempt<8){
        this.result={state:'binding'};
        this.bindRetry=setTimeout(()=>this.bind(address,index,attempt+1,afterBind),Math.min(1500,250*(attempt+1)));
        this.bindRetry.unref?.();
      }else{
        this.result={state:'unavailable',code:['EADDRINUSE','EACCES','EADDRNOTAVAIL'].includes(err.code)?err.code:'SOCKET_ERROR'};
        this.onPort(0);
      }
      this.changed();
    });
    socket.on('message',(b,r)=>{
      if(this.socket!==socket || !isProbePort(r.port) || r.address===address || !isProbe(b))return;
      const participant=this.peer(r.address);
      if(peerProbePort(participant)!==r.port)return;
      if(b[5]===1){
        // Network jitter may deliver a whole five-probe run together. Permit that
        // bounded burst while keeping the sustained reply rate at four per second.
        const now=performance.now(),rate=rates.get(r.address)||{at:now,tokens:SAMPLES};
        rate.tokens=Math.min(SAMPLES,rate.tokens+(now-rate.at)/250);rate.at=now;rates.set(r.address,rate);
        if(rate.tokens<1)return;rate.tokens--;
        const reply=Buffer.from(b);reply[5]=2;
        socket.send(reply,r.port,r.address,()=>{});return;
      }
      const p=this.pending;
      if(p?.address!==r.address || p.port!==r.port || participant.device!==p.device)return;
      const nonce=b.subarray(6).toString('hex'),start=p.probes.get(nonce);
      if(start===undefined)return;
      p.probes.delete(nonce); // A duplicate or a response from an older run is not another sample.
      p.samples.push(Math.max(0,performance.now()-start));
      if(p.samples.length===SAMPLES)this.finish('ok');
      else this.progress();
    });
    socket.bind({address,port,exclusive:true},()=>{
      if(this.socket!==socket)return;
      this.port=port;this.result={state:'idle'};this.onPort(port);this.changed();
      const peer=afterBind && this.peer(afterBind.address);
      if(peer?.ready && peer.device===afterBind.device)this.test(afterBind.address);
    });
  }
  test(address){
    const part=this.peer(address);
    if(!part?.ready)throw Error(tr('Проверка сейчас недоступна.'));
    if(this.result.state==='unavailable' && this.local){
      this.open(this.local,{address,device:part.device});return;
    }
    if(!this.socket || !['idle','ok','timeout','error','peer-unavailable','port-compatibility'].includes(this.result.state))throw Error(tr('Проверка сейчас недоступна.'));
    if(part.probePort===0){this.result={state:'peer-unavailable',device:part.device};this.changed();return;}
    const port=isProbePort(part.probePort)?part.probePort:PORT;
    const pending=this.pending={address,device:part.device,port,probes:new Map(),samples:[],sent:0};
    this.progress();
    const send=()=>{
      const p=this.pending,peer=this.peer(address);
      if(p!==pending)return;
      if(peer?.device!==p.device || peerProbePort(peer)!==port){this.finish('error');return;}
      const nonce=randomBytes(16),b=Buffer.concat([MAGIC,Buffer.from([1]),nonce]);
      p.probes.set(nonce.toString('hex'),performance.now());p.sent++;
      if(p.sent===SAMPLES)clearInterval(this.retry);
      this.socket.send(b,port,address,e=>{if(e && this.pending===p)this.finish('error');});
      if(this.pending===p)this.progress();
    };
    this.timer=setTimeout(()=>{
      const peer=this.peer(address);
      if(this.pending!==pending)return;
      if(peer?.device!==pending.device || peerProbePort(peer)!==port){this.finish('error');return;}
      this.finish(pending.samples.length?'ok':this.port!==PORT && peer.probePort===undefined?'port-compatibility':'timeout');
    },WINDOW);
    this.retry=setInterval(send,INTERVAL);send();
  }
  progress(){
    const p=this.pending;if(!p)return;
    this.result={state:'testing',device:p.device,total:SAMPLES,sent:p.sent,received:p.samples.length};this.changed();
  }
  finish(state,extra={}){
    const p=this.pending;if(!p)return;
    const received=p.samples.length;
    const stats={total:SAMPLES,sent:p.sent,received,lossPct:p.sent?Math.round(100*(p.sent-received)/p.sent):0};
    if(received)Object.assign(stats,{ms:Math.round(p.samples.reduce((sum,n)=>sum+n,0)/received),minMs:Math.round(Math.min(...p.samples)),maxMs:Math.round(Math.max(...p.samples))});
    this.clear();this.result={state,device:p.device,...stats,...extra};this.changed();
  }
  clear(){clearInterval(this.retry);clearTimeout(this.timer);this.pending=null;}
  close(){
    clearTimeout(this.bindRetry);this.clear();
    const socket=this.socket;this.local=this.socket=this.port=undefined;this.result={state:'off'};if(socket)try{socket.close();}catch{}
  }
}
module.exports={PathCheck,PORT,isProbePort,isProbe,peerProbePort};
