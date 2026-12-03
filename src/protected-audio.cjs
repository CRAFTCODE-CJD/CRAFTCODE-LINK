'use strict';
const {tr}=require('./native-language.cjs');
const {spawn} = require('node:child_process');
const path = require('node:path');

const signature=Buffer.from('CCPCM01\n');
// Keep the latest 30 ms of whole stereo frames if the consumer stalls. If a
// read is already waiting, a late native burst can go directly to that reader
// (up to 80 ms). It is not retained for an absent/slow reader.
const frameBytes=4, maxBytes=1440*frameBytes,maxPendingBytes=3840*frameBytes;
const stopped=()=>new Error(tr('Защищённый захват звука остановлен.'));

class ProtectedAudio {
  constructor(launch = () => spawn(path.join(__dirname,'..','bin','link-audio.exe'),[],{
    shell:false, windowsHide:true, stdio:['pipe','pipe','ignore'],
  })) {
    this.launch=launch;
    this.current=null;
  }
  start(token) {
    this.stop();
    return new Promise((resolve,reject)=>{
      const child=this.launch();
      const s={token,child,ready:false,buffer:Buffer.alloc(0),partial:Buffer.alloc(0),waiter:null,flush:null,reject,
        peakFrames:0,discardedFrames:0};
      this.current=s;
      const end=()=>{if(this.current===s)this.stop(token);};
      s.timer=setTimeout(end,5500);
      child.on('error',end);child.once('exit',end);child.stdout.on('error',end);child.stdin.on('error',end);
      child.stdout.on('data',data=>{
        if(this.current!==s)return;
        if(!s.ready) {
          data=Buffer.concat([s.partial,data]);s.partial=Buffer.alloc(0);
          if(data.length<signature.length){s.partial=data;return;}
          if(!data.subarray(0,signature.length).equals(signature)){end();return;}
          s.ready=true;clearTimeout(s.timer);s.reject=null;resolve(true);
          data=data.subarray(signature.length);
        }
        if(!data.length)return;
        const queue=Buffer.concat([s.buffer,data]);
        const drop=Math.max(0,Math.ceil((queue.length-(s.waiter?maxPendingBytes:maxBytes))/frameBytes)*frameBytes);
        s.buffer=queue.subarray(drop);
        s.discardedFrames=Math.min(Number.MAX_SAFE_INTEGER,s.discardedFrames+drop/frameBytes);
        s.peakFrames=Math.max(s.peakFrames,Math.floor(s.buffer.length/frameBytes));
        if(s.waiter && s.buffer.length>=frameBytes && !s.flush){
          // Several native writes can arrive in the same event-loop turn.
          // Deliver them together to the pending reader, with the same bound.
          const waiter=s.waiter;
          s.flush=setImmediate(()=>{s.flush=null;if(this.current===s&&s.waiter===waiter)waiter();});
        }
      });
    });
  }
  read(token) {
    const s=this.current;
    if(!s?.ready || s.token!==token || s.waiter)throw stopped();
    const take=()=>{const length=s.buffer.length-s.buffer.length%frameBytes;
      const result=Uint8Array.from(s.buffer.subarray(0,length));s.buffer=s.buffer.subarray(length);return result;};
    if(s.buffer.length>=frameBytes)return take();
    return new Promise(resolve=>{
      const finish=()=>{clearTimeout(timer);if(s.flush)clearImmediate(s.flush);s.flush=null;s.waiter=null;resolve(take());};
      const timer=setTimeout(finish,80);
      s.waiter=finish;
    });
  }
  async readWithTiming(token) {
    const s=this.current,bytes=await this.read(token);
    if(this.current!==s)throw stopped();
    // Piggyback on an ordinary scoped read. No capture contents are retained
    // for diagnostics and no periodic extra IPC request is needed.
    const timing={peakFrames:s.peakFrames,discardedFrames:s.discardedFrames};
    s.peakFrames=Math.floor(s.buffer.length/frameBytes);
    return {bytes,timing};
  }
  stop(token) {
    const s=this.current;
    if(!s || (token!==undefined && token!==s.token))return;
    this.current=null;clearTimeout(s.timer);
    s.buffer=Buffer.alloc(0);s.waiter?.();s.reject?.(stopped());
    s.child.stdin.destroy();s.child.kill();
  }
}
module.exports={ProtectedAudio};
