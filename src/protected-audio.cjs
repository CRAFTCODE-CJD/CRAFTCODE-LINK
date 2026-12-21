'use strict';
const {tr}=require('./native-language.cjs');
const {spawn} = require('node:child_process');
const {helper,validOwner}=require('./window-sources.cjs');

const systemHeader=Buffer.from('CCPCM01\n'),applicationHeader=Buffer.from('CCPCM02\n');
// Keep the latest 30 ms of whole stereo frames if the consumer stalls. If a
// read is already waiting, a late native burst can go directly to that reader
// (up to 80 ms). It is not retained for an absent/slow reader.
const frameBytes=4, maxBytes=1440*frameBytes,maxPendingBytes=3840*frameBytes;
const stopped=()=>new Error(tr('Защищённый захват звука остановлен.'));

// stderr is never surfaced verbatim. The helper's optional, versioned
// diagnostic channel carries a fixed whitelist of cumulative counters only.
const reportFields=['mmcssActive','packetCount','discontinuityCount','timestampErrorCount',
  'positionSamples','positionGapFrames','clockSamples','clockBackstepCount','writePeakUs','slowWriteCount'];
const maxDiagnosticLine=192;
function nativeReport(line, previous) {
  if(!/^CCPCMSTAT1(?: [0-9]{1,16}){10}$/.test(line))return null;
  const values=line.slice(11).split(' ').map(Number);
  if(values.length!==reportFields.length||!values.every(Number.isSafeInteger))return null;
  const report=Object.fromEntries(reportFields.map((field,i)=>[field,values[i]]));
  if(report.mmcssActive>1||report.discontinuityCount>report.packetCount||report.timestampErrorCount>report.packetCount||
    report.positionSamples>report.packetCount||report.clockSamples>report.packetCount||
    report.clockBackstepCount>report.clockSamples||(!report.positionSamples&&report.positionGapFrames)||
    report.slowWriteCount>report.packetCount)return null;
  if(previous&&(previous.mmcssActive!==report.mmcssActive||reportFields.some(key=>report[key]<previous[key])))return null;
  return report;
}

class ProtectedAudio {
  constructor(launch = target => spawn(helper,target?['--window-audio']:[],{
    shell:false, windowsHide:true, stdio:['pipe','pipe','pipe'],
  })) {
    this.launch=launch;
    this.current=null;
  }
  start(token,target=null) {
    this.stop();
    return new Promise((resolve,reject)=>{
      if(target!==null&&!validOwner(target))return reject(stopped());
      const signature=target?applicationHeader:systemHeader;
      const child=this.launch(target);
      const s={token,child,ready:false,buffer:Buffer.alloc(0),partial:Buffer.alloc(0),waiter:null,flush:null,reject,
        peakFrames:0,discardedFrames:0};
      this.current=s;
      const end=()=>{if(this.current===s)this.stop(token);};
      s.timer=setTimeout(end,5500);
      child.on('error',end);child.once('exit',end);child.stdout.on('error',end);child.stdin.on('error',end);
      if(target)child.stdin.write(JSON.stringify(target)+'\n');
      // System and app capture handshakes must never be interchangeable.
      // Over-long or malformed stderr lines are discarded, not buffered or
      // logged. No diagnostics may be associated with a replacement session.
      if(child.stderr){
        const line=Buffer.alloc(maxDiagnosticLine);let size=0,overflow=false;
        child.stderr.on('error',()=>{});
        child.stderr.on('data',data=>{
          if(this.current!==s)return;
          for(const byte of data){
            if(byte===10){
              if(!overflow){const report=nativeReport(line.toString('latin1',0,size),s.wasapi);if(report)s.wasapi=report;}
              size=0;overflow=false;
            }else if(!overflow){if(size<line.length)line[size++]=byte;else overflow=true;}
          }
        });
      }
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
    if(s.wasapi)timing.wasapi={...s.wasapi};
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
