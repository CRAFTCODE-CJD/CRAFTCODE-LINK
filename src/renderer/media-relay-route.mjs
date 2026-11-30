// Credentials for the per-call loopback TURN adapter are never saved or reported.
export function isMediaRelayCandidate(candidate) {
  if(typeof candidate!=='string')return false;
  const parts=candidate.trim().split(/\s+/);
  return /^198\.18\.0\.[12]$/.test(parts[4]) && /^4000[0-3]$/.test(parts[5]);
}

export function mediaRelayDescription(sdp,allowed) {
  if(allowed || typeof sdp!=='string')return sdp;
  return sdp.split(/\r?\n/).filter(line=>
    !(line.startsWith('a=candidate:') && isMediaRelayCandidate(line)) &&
    !(line.startsWith('a=remote-candidates:') && /\b198\.18\.0\.[12]\b/.test(line)))
    .map(line=>/^(c=IN IP4 |a=rtcp:)/.test(line)?line.replace(/\b198\.18\.0\.[12]\b/g,'0.0.0.0'):line).join('\r\n');
}

export function localMediaRelayServers(value) {
  if(!Array.isArray(value) || !value.length || value.length>2)return [];
  const servers=[];
  for(const item of value){
    if(!item || typeof item.urls!=='string' || typeof item.username!=='string' ||
      typeof item.credential!=='string' || !item.username || item.username.length>256 ||
      !item.credential || item.credential.length>256)return [];
    const match=/^turn:127\.0\.0\.1:(\d{1,5})\?transport=tcp$/.exec(item.urls);
    if(!match || +match[1]<1 || +match[1]>65535)return [];
    servers.push({urls:item.urls,username:item.username,credential:item.credential});
  }
  return servers;
}

export class MediaRelayRoute {
  constructor({request,current=()=>true,timeoutMs=8000,now=()=>Date.now()}) {
    Object.assign(this,{request,current,timeoutMs,now});
    this.state='idle';this.attempts=0;this.servers=[];this.nextAttempt=0;this.closed=false;
  }
  async prepare(reason,{force=false}={}) {
    if(this.closed || !this.current() || !['ice-failed','timeout','retry','remote'].includes(reason))return [];
    if(this.pending)return this.pending;
    if(!force && this.now()<this.nextAttempt)return this.state==='unavailable'?[]:this.servers;
    this.reason=reason;this.state='preparing';this.attempts++;this.nextAttempt=this.now()+30000;
    let timer;
    const job=(async()=>{
      try{
        const value=await Promise.race([
          Promise.resolve().then(()=>this.request(reason)),
          new Promise(resolve=>{this.cancel=()=>resolve([]);timer=setTimeout(()=>resolve([]),this.timeoutMs);})
        ]);
        if(this.closed || !this.current())return [];
        const servers=localMediaRelayServers(value);
        if(servers.length){this.servers=servers;this.state='ready';this.nextAttempt=this.now()+10000;}
        else {this.servers=[];this.state='unavailable';}
        return servers;
      }catch{
        if(!this.closed && this.current()){this.servers=[];this.state='unavailable';}
        return [];
      }finally{clearTimeout(timer);this.cancel=null;}
    })();
    this.pending=job;
    try{return await job;}finally{if(this.pending===job)this.pending=null;}
  }
  selected(candidate) {
    if(candidate?.candidateType!=='relay')return false;
    return this.servers.some(server=>typeof candidate.url==='string' &&
      candidate.url.split('?')[0]===server.urls.split('?')[0]);
  }
  reject() {this.state='unavailable';this.servers=[];this.nextAttempt=this.now()+30000;}
  close() {this.closed=true;this.cancel?.();this.servers=[];}
}
