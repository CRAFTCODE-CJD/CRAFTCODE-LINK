'use strict';
const {tr}=require('../native-language.cjs');

// One FIFO per running client. Reserve the actual file bytes (not base64 or
// metadata) before a read request or reply. Never bank long idle periods.
class ChatBandwidth {
  constructor(){this.limit=0;this.queue=[];this.timer=null;}
  set(value){
    if(![0,1,2,5,10,20,50,100].includes(value))throw Error(tr('Некорректная команда.'));
    this.advance();
    this.limit=value;
    this.repliedAt=undefined;
    this.schedule();
    return value;
  }
  wait(bytes,signal){
    if(signal?.aborted)return Promise.reject(signal.reason);
    if(!this.limit||!bytes)return Promise.resolve();
    if(this.queue.length>=128)return Promise.reject(Error(tr('Не удалось выполнить операцию с файлом.')));
    return new Promise((resolve,reject)=>{
      const job={bytes,resolve,signal,abort:()=>{
        const index=this.queue.indexOf(job);
        if(index<0)return;
        if(!index)this.advance();
        this.queue.splice(index,1);
        reject(signal.reason);
        if(!index)this.schedule();
      }};
      signal?.addEventListener('abort',job.abort,{once:true});
      this.queue.push(job);
      if(this.queue.length===1){
        this.last=performance.now();
        // A request and its reply are sequential. Count time spent waiting
        // for the other end, otherwise two equal caps halve throughput.
        // At most one frame/grant; a fresh transfer has no starting credit.
        const gap=this.last-this.repliedAt;
        if(gap>0&&gap<=300)job.bytes=Math.max(0,bytes-gap*this.limit*1048576/1000);
        this.repliedAt=undefined;
        this.schedule();
      }
    });
  }
  advance(){
    const now=performance.now();
    if(this.queue.length)this.queue[0].bytes-=(now-this.last)*this.limit*1048576/1000;
    this.last=now;
  }
  schedule(){
    clearTimeout(this.timer);
    this.timer=null;
    while(this.queue.length){
      const job=this.queue[0];
      if(this.limit&&job.bytes>0){
        this.timer=setTimeout(()=>{this.advance();this.schedule();},job.bytes*1000/(this.limit*1048576));
        return;
      }
      this.queue.shift();
      job.signal?.removeEventListener('abort',job.abort);
      job.resolve();
      if(!this.queue.length&&this.limit)this.repliedAt=this.last;
      // Compensate for timer granularity only while work is backlogged.
      if(this.queue.length&&this.limit)this.queue[0].bytes+=Math.max(job.bytes,-this.limit*1048576*.01);
    }
  }
}
module.exports={ChatBandwidth};
