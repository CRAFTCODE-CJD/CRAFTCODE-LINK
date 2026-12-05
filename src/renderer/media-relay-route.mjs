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

// A probe is deliberately data-only, separate from the live media connection.
// Its result must NEVER select a route, change the existing ICE configuration,
// reuse relay credentials or authorize any new destination/provider.
const CHECK_KIND='direct-route-check-v1',CHECK_LABEL='link-direct-path-check-v1';
const DIRECT_TYPES=new Set(['host','srflx','prflx']);
const noncePattern=/^[0-9a-f]{32}$/;

export function directCheckServers(servers){
  // Only STUN URLs already authorized by this room's ordinary connection
  // policy. In particular, do not carry the existing bridge's TURN password.
  const urls=[];
  for(const entry of Array.isArray(servers)?servers.slice(0,16):[]){
    for(const url of [].concat(entry?.urls||[]).slice(0,16)){
      if(typeof url==='string'&&url.length<=256&&/^stuns?:[A-Za-z0-9.\[\]:_-]+$/.test(url)&&!urls.includes(url))urls.push(url);
      if(urls.length>=8)return urls.map(urls=>({urls}));
    }
  }
  return urls.map(urls=>({urls}));
}

function directAddress(value){
  if(typeof value!=='string'||value.length>80)return false;
  if(/^[a-f0-9-]{36}\.local$/i.test(value))return true;
  if(/^(?:\d{1,3}\.){3}\d{1,3}$/.test(value)){
    const parts=value.split('.').map(Number);
    // Exclude non-unicast, loopback, link-local and the LINK synthetic relay
    // subnet from this separate, ordinary direct check.
    return parts.every((n,i)=>n<=255&&String(n)===value.split('.')[i])&&parts[0]>0&&parts[0]<224&&parts[0]!==127&&
      !(parts[0]===169&&parts[1]===254)&&!(parts[0]===198&&[18,19].includes(parts[1]));
  }
  // Global-unicast or unique-local IPv6, not mapped v4, link-local or scoped.
  if(!/^(?:[23][a-f0-9]{3}|f[cd][a-f0-9]{2}):[a-f0-9:]+$/i.test(value))return false;
  try{return new URL('http://['+value+']/').hostname.startsWith('[');}catch{return false;}
}

function directCandidate(line){
  const p=line.split(' ');
  if(p.length<8||p.length>26||!/^a=candidate:[A-Za-z0-9+/]{1,32}$/.test(p[0])||p[1]!=='1'||p[2]?.toLowerCase()!=='udp'||
    !/^\d{1,10}$/.test(p[3])||+p[3]<1||+p[3]>0xffffffff||!directAddress(p[4])||!/^\d{1,5}$/.test(p[5])||+p[5]<1||+p[5]>65535||
    p[6]!=='typ'||!['host','srflx'].includes(p[7]))return null;
  const attrs=new Map();
  for(let i=8;i<p.length;i+=2){
    const key=p[i],value=p[i+1];
    if(attrs.has(key)||typeof value!=='string'||!['raddr','rport','generation','ufrag','network-id','network-cost'].includes(key))return null;
    attrs.set(key,value);
  }
  const related=attrs.get('raddr'),port=attrs.get('rport');
  if((related!==undefined)!==(port!==undefined)||related!==undefined&&
    ((!directAddress(related)&&related!=='0.0.0.0'&&related!=='::')||!/^\d{1,5}$/.test(port)||+port>65535))return null;
  if(p[7]==='host'&&related!==undefined)return null;
  // Do not export source-interface metadata or any extension fields.
  return [...p.slice(0,2),'udp',...p.slice(3,8),...(related!==undefined?['raddr',related,'rport',port]:[])].join(' ');
}

// Reuse the check's bounded candidate form for the special mixed ICE trial.
// Trickle ICE still carries its standard m-line/ICE generation separately.
export function directMediaCandidate(candidate){
  if(typeof candidate?.candidate!=='string'||candidate.candidate.length>1000)return null;
  if(isMediaRelayCandidate(candidate.candidate))return candidate;
  const clean=directCandidate('a='+candidate.candidate);
  if(!clean)return null;
  const fragment=candidate.usernameFragment||candidate.candidate.match(/ ufrag (\S+)/)?.[1];
  // An old generation's candidate cannot be applied to a newly restarted PC.
  if(typeof fragment!=='string'||!/^[A-Za-z0-9+/]{4,256}$/.test(fragment))return null;
  const mid=candidate.sdpMid,index=candidate.sdpMLineIndex;
  if(mid!=null&&(typeof mid!=='string'||!/^\d{1,3}$/.test(mid))||index!=null&&(!Number.isInteger(index)||index<0||index>=64)||mid==null&&index==null)return null;
  return {candidate:clean.slice(2),sdpMid:mid??null,sdpMLineIndex:index??null,usernameFragment:fragment};
}
export function directMediaDescription(sdp){
  if(typeof sdp!=='string')return sdp;
  return sdp.split(/\r?\n/).flatMap(line=>{
    if(line.startsWith('a=candidate:')){
      if(isMediaRelayCandidate(line))return [line];
      const clean=directCandidate(line);return clean?[clean]:[];
    }
    return line.startsWith('a=remote-candidates:')?[]:[line];
  }).join('\r\n');
}
export function bridgeOnlyDescription(sdp){
  if(typeof sdp!=='string')return sdp;
  return sdp.split(/\r?\n/).filter(line=>!line.startsWith('a=candidate:')||isMediaRelayCandidate(line)).filter(line=>!line.startsWith('a=remote-candidates:')).join('\r\n');
}

// Build a small canonical, data-only SDP. We never forward a participant's
// arbitrary media SDP, opaque extensions, default non-candidate IP/port,
// TURN relay candidates or TCP candidates into the independent connection.
export function directCheckDescription(value,type,{remote=false}={}){
  if(typeof value!=='string'||value.length>16000||!['offer','answer'].includes(type)||/[\x00-\x09\x0b\x0c\x0e-\x1f\x7f]/.test(value))return null;
  const lines=value.trimEnd().split(/\r?\n/),fields=new Map(),candidates=[];
  if(lines.length>120||lines.filter(line=>line.startsWith('m=')).length!==1)return null;
  const patterns={origin:/^o=- \d{1,24} \d{1,24} IN IP4 127\.0\.0\.1$/,media:/^m=application \d{1,5} UDP\/DTLS\/SCTP webrtc-datachannel$/,
    ufrag:/^a=ice-ufrag:[A-Za-z0-9+/]{4,256}$/,password:/^a=ice-pwd:[A-Za-z0-9+/]{22,256}$/,
    fingerprint:/^a=fingerprint:sha-256 (?:[A-Fa-f0-9]{2}:){31}[A-Fa-f0-9]{2}$/,
    setup:type==='offer'?/^a=setup:actpass$/:/^a=setup:(?:active|passive)$/,mid:/^a=mid:0$/,port:/^a=sctp-port:5000$/};
  for(const line of lines){
    if(line.startsWith('a=candidate:')){
      const candidate=directCandidate(line);if(candidate&&!candidates.includes(candidate)&&candidates.length<16)candidates.push(candidate);
      continue;
    }
    const key=Object.keys(patterns).find(key=>patterns[key].test(line));
    if(key){if(fields.has(key))return null;fields.set(key,line);continue;}
    // Known generated fields are either rebuilt or omitted. Other fields
    // mean this is not the very narrow data-only schema.
    if(!['v=0','s=-','t=0 0','a=group:BUNDLE 0','a=extmap-allow-mixed','a=msid-semantic: WMS','a=msid-semantic: WMS ','a=ice-options:trickle','a=end-of-candidates'].includes(line)&&
      !/^c=IN IP[46] [A-Fa-f0-9:.]{1,80}$/.test(line)&&!/^a=max-message-size:\d{1,10}$/.test(line))return null;
  }
  if(fields.size!==Object.keys(patterns).length||!candidates.length)return null;
  const canonical=['v=0',fields.get('origin'),'s=-','t=0 0','a=group:BUNDLE 0','a=msid-semantic: WMS',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel','c=IN IP4 0.0.0.0',...candidates,
    fields.get('ufrag'),fields.get('password'),'a=ice-options:trickle',fields.get('fingerprint'),fields.get('setup'),fields.get('mid'),fields.get('port'),
    'a=max-message-size:65536','a=end-of-candidates'].join('\r\n')+'\r\n';
  return remote&&canonical!==value?null:canonical;
}

export function directCheckPacket(packet){
  if(!packet||typeof packet!=='object'||Array.isArray(packet)||packet.kind!==CHECK_KIND)return false;
  const fields={hint:['kind','op'],begin:['kind','op','nonce'],ready:['kind','op','nonce'],offer:['kind','op','nonce','sdp'],
    answer:['kind','op','nonce','sdp'],done:['kind','op','nonce']};
  const expected=fields[packet.op];
  if(!Array.isArray(expected)||Object.keys(packet).length!==expected.length||!expected.every(key=>Object.hasOwn(packet,key)))return false;
  return packet.op==='hint'||typeof packet.nonce==='string'&&noncePattern.test(packet.nonce)&&
    (!['offer','answer'].includes(packet.op)||!!directCheckDescription(packet.sdp,packet.op,{remote:true}));
}

export function directPairVerified(report){
  if(!report?.get||!report?.values)return false;
  const transport=[...report.values()].find(row=>row.type==='transport'&&row.selectedCandidatePairId),pair=report.get(transport?.selectedCandidatePairId);
  const a=report.get(pair?.localCandidateId),b=report.get(pair?.remoteCandidateId);
  return pair?.state==='succeeded'&&pair.nominated===true&&pair.bytesSent>0&&pair.bytesReceived>0&&[a,b].every(candidate=>
    DIRECT_TYPES.has(candidate?.candidateType)&&candidate.protocol==='udp'&&(!candidate.address||directAddress(candidate.address)));
}

export class DirectPathCheck {
  constructor({host,send,current,servers,acquire=()=>true,release=()=>{},onResult=()=>{},now=()=>performance.now(),
    nonce=()=>Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join(''),
    factory=config=>new RTCPeerConnection(config),timeoutMs=18000,gatherMs=4500,cooldownMs=120000}){
    Object.assign(this,{host,send,current,servers,acquire,release,onResult,now,nonce,factory,timeoutMs,gatherMs,cooldownMs});
    this.nextAttempt=0;this.nextHint=0;this.closed=false;
  }
  eligible(){return !this.closed&&this.current();}
  live(job){
    if(this.job!==job)return false;
    if(!this.eligible()||job.policy!==JSON.stringify(directCheckServers(this.servers()))){this.finish(job,null);return false;}
    return true;
  }
  signal(op,job,extra={}){return this.send({kind:CHECK_KIND,op,...(job?{nonce:job.nonce}:{}),...extra});}
  startJob(nonce,phase){
    if(!this.eligible()||this.job||this.now()<this.nextAttempt||!noncePattern.test(nonce)||!this.acquire())return null;
    const job={nonce,phase,policy:JSON.stringify(directCheckServers(this.servers()))};this.job=job;this.nextAttempt=this.now()+this.cooldownMs;
    job.deadline=setTimeout(()=>this.finish(job,'unconfirmed'),this.timeoutMs);
    this.onResult('start');return job;
  }
  trigger(){
    if(!this.eligible()){this.cancel();return false;}
    if(this.job)return false;
    if(!this.host){
      if(this.now()<this.nextHint||this.now()<this.nextAttempt)return false;
      this.nextHint=this.now()+this.cooldownMs;return this.signal('hint');
    }
    let nonce;try{nonce=this.nonce();}catch{return false;}
    const job=this.startJob(nonce,'await-ready');if(!job)return false;
    if(!this.signal('begin',job))this.finish(job,'unconfirmed');return true;
  }
  receive(packet){
    if(!this.eligible()){this.cancel();return false;}
    if(!directCheckPacket(packet))return false;
    if(packet.op==='hint'&&this.host)return this.trigger();
    if(packet.op==='begin'&&!this.host){
      const job=this.startJob(packet.nonce,'await-offer');if(!job)return false;
      if(!this.signal('ready',job))this.finish(job,'unconfirmed');return true;
    }
    const job=this.job;if(!job||packet.nonce!==job.nonce||!this.live(job))return false;
    if(packet.op==='ready'&&this.host&&job.phase==='await-ready'){
      job.phase='gathering-offer';void this.offer(job).catch(()=>this.finish(job,'unconfirmed'));return true;
    }
    if(packet.op==='offer'&&!this.host&&job.phase==='await-offer'){
      job.phase='gathering-answer';void this.answer(job,packet.sdp).catch(()=>this.finish(job,'unconfirmed'));return true;
    }
    if(packet.op==='answer'&&this.host&&job.phase==='await-answer'){
      job.phase='connecting';void job.pc.setRemoteDescription({type:'answer',sdp:packet.sdp}).catch(()=>this.finish(job,'unconfirmed'));return true;
    }
    if(packet.op==='done'&&!this.host&&job.phase==='replied'){
      this.finish(job,'verified');return true;
    }
    return false;
  }
  open(job){
    if(!this.live(job))throw Error('Direct check ended');
    const pc=job.pc=this.factory({iceServers:directCheckServers(this.servers()),iceTransportPolicy:'all',bundlePolicy:'max-bundle',rtcpMuxPolicy:'require'});
    pc.onconnectionstatechange=()=>{if((pc.connectionState==='failed'||pc.connectionState==='closed')&&(this.host||job.phase!=='replied'))this.finish(job,'unconfirmed');};
    pc.ondatachannel=({channel})=>{
      if(this.host||!this.live(job)||job.channel||channel.label!==CHECK_LABEL){channel.close();return;}
      this.wire(job,channel);
    };
    return pc;
  }
  wire(job,channel){
    job.channel=channel;
    // The host can close its probe before the independent relay control
    // channel delivers its final confirmation to the guest.
    channel.onclose=()=>{if(this.host||job.phase!=='replied')this.finish(job,'unconfirmed');};
    channel.onerror=()=>this.finish(job,'unconfirmed');
    channel.onopen=()=>{
      if(this.host&&this.live(job)&&job.phase==='connecting'){
        job.phase='await-reply';try{channel.send('ping:'+job.nonce);}catch{this.finish(job,'unconfirmed');}
      }
    };
    channel.onmessage=({data})=>{
      if(!this.live(job)||typeof data!=='string')return;
      if(this.host&&job.phase==='await-reply'&&data==='pong:'+job.nonce){
        job.phase='verifying';void this.prove(job).then(ok=>{
          if(!this.live(job))return;
          this.finish(job,ok&&this.signal('done',job)?'verified':'unconfirmed');
        }).catch(()=>this.finish(job,'unconfirmed'));
      }else if(!this.host&&job.phase==='connecting'&&data==='ping:'+job.nonce){
        job.phase='verifying';void this.prove(job).then(ok=>{
          if(!this.live(job))return;
          if(!ok){this.finish(job,'unconfirmed');return;}
          job.phase='replied';channel.send('pong:'+job.nonce);
        }).catch(()=>this.finish(job,'unconfirmed'));
      }
    };
  }
  async prove(job){
    if(!this.live(job)||job.pc.connectionState!=='connected')return false;
    const report=await job.pc.getStats();return this.live(job)&&directPairVerified(report);
  }
  async gathered(job,type){
    const pc=job.pc;
    if(pc.iceGatheringState!=='complete')await new Promise(resolve=>{
      const done=()=>{clearTimeout(timer);pc.onicegatheringstatechange=null;job.gatherDone=null;resolve();};
      const timer=setTimeout(done,this.gatherMs);job.gatherDone=done;
      pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==='complete')done();};
    });
    if(!this.live(job))return null;
    return directCheckDescription(pc.localDescription?.sdp,type);
  }
  async offer(job){
    const pc=this.open(job);this.wire(job,pc.createDataChannel(CHECK_LABEL));
    const description=await pc.createOffer();if(!this.live(job))return;
    await pc.setLocalDescription(description);if(!this.live(job))return;
    const sdp=await this.gathered(job,'offer');if(!this.live(job))return;
    job.phase='await-answer';if(!sdp||!this.signal('offer',job,{sdp}))this.finish(job,'unconfirmed');
  }
  async answer(job,sdp){
    const pc=this.open(job);await pc.setRemoteDescription({type:'offer',sdp});if(!this.live(job))return;
    const description=await pc.createAnswer();if(!this.live(job))return;
    // The host can open the data channel as soon as the answer reaches it.
    await pc.setLocalDescription(description);if(!this.live(job))return;
    const local=await this.gathered(job,'answer');if(!this.live(job))return;
    job.phase='connecting';if(!local||!this.signal('answer',job,{sdp:local}))this.finish(job,'unconfirmed');
  }
  finish(job,result){
    if(!job||this.job!==job)return;
    this.job=null;clearTimeout(job.deadline);job.gatherDone?.();
    if(job.channel){job.channel.onopen=job.channel.onclose=job.channel.onerror=job.channel.onmessage=null;try{job.channel.close();}catch{}}
    if(job.pc){job.pc.onconnectionstatechange=job.pc.ondatachannel=job.pc.onicegatheringstatechange=null;try{job.pc.close();}catch{}}
    this.release();if(result&&this.eligible())this.onResult(result,job.nonce);
  }
  cancel(){this.finish(this.job,null);}
  close(){this.closed=true;this.cancel();}
}

// After the independent data-only check, both endpoints can opt into one
// bounded dual-candidate ICE trial using the EXISTING relay and authorized
// direct candidates. No new destination, new media lane or new permissions.
// A legacy counterpart never acknowledges the upgrade handshake.
const UPGRADE_KIND='direct-route-upgrade-v1';
const UPGRADE_OPS=new Set(['prepare','ready','proof','commit','done','abort']);
export function directUpgradePacket(packet){
  return !!packet&&typeof packet==='object'&&!Array.isArray(packet)&&Object.keys(packet).length===3&&
    packet.kind===UPGRADE_KIND&&UPGRADE_OPS.has(packet.op)&&typeof packet.nonce==='string'&&noncePattern.test(packet.nonce);
}

// Negotiated ICE generations are only opaque in-memory evidence: never
// publish fragments, credentials or other SDP fields in telemetry.
export function mediaIceGeneration(pc){
  const fragment=desc=>typeof desc?.sdp==='string'?desc.sdp.match(/^a=ice-ufrag:([A-Za-z0-9+/]{4,256})\r?$/m)?.[1]:null;
  const local=fragment(pc?.localDescription),remote=fragment(pc?.remoteDescription);
  return local&&remote?local+'\0'+remote:null;
}

export function directUpgradeSnapshot(report,allowed=()=>true,generation=null,verifyDirect=true){
  if(!report?.get||!report?.values)return null;
  // Only a unique selected ICE transport can prove the route of the media
  // counters in this fully bundled connection. Do not mix multiple pairs.
  const transports=[...report.values()].filter(row=>row.type==='transport'&&row.selectedCandidatePairId);
  if(transports.length!==1)return null;
  const id=transports[0].selectedCandidatePairId,pair=report.get(id);
  if(typeof id!=='string'||id.length>200||!pair||pair.state!=='succeeded'||pair.nominated!==true||!Number.isFinite(pair.bytesReceived)||pair.bytesReceived<0)return null;
  const media=new Map();
  for(const row of report.values()){
    if(row.type!=='inbound-rtp'||typeof row.id!=='string'||row.id.length>200||!/^\d{1,3}$/.test(row.mid)||
      !['audio','video'].includes(row.kind)||!allowed(row.mid,row.kind)||!Number.isFinite(row.bytesReceived)||row.bytesReceived<0||
      row.transportId&&row.transportId!==transports[0].id)continue;
    if(row.kind==='video'&&(!Number.isFinite(row.framesDecoded)||row.framesDecoded<0))continue;
    // Per-SSRC/id counters prevent an old decoder row or newly introduced
    // lifetime total from masquerading as fresh media delivery.
    media.set(row.id,{mid:row.mid,kind:row.kind,bytes:row.bytesReceived,frames:row.kind==='video'?row.framesDecoded:0});
  }
  return {id,generation,direct:verifyDirect&&directPairVerified(report),received:pair.bytesReceived,media};
}

export function receivedMids(before,after){
  const result=new Set();
  if(!before||!after||before.id!==after.id||before.generation!==after.generation||after.received<=before.received)return result;
  for(const [id,row] of after.media){
    const old=before.media.get(id);
    if(old&&old.kind===row.kind&&old.mid===row.mid&&row.bytes>old.bytes&&(row.kind!=='video'||row.frames>old.frames))result.add(row.mid+':'+row.kind);
  }
  return result;
}

// A healthy data channel or consent response does not imply a healthy
// decoder. Track only fresh per-lane RTP deltas on the same nominated ICE
// pair/generation. New SSRCs need two samples; stale rows cannot lend their
// lifetime totals to another row. The outage takes a bounded snapshot of
// recent active lanes; idle calls can continue to rely on transport proof.
export class RouteRecoveryEvidence {
  constructor({maxAge=7000}={}){this.maxAge=maxAge;this.recent=new Map();this.progress=new Map();}
  observe(snapshot,stable,relay,at){
    const previous=this.last;
    this.last=stable&&snapshot?.generation?{snapshot,at,relay:!!relay}:null;
    const current=this.last;
    if(!current||!previous||current.at<=previous.at||current.at-previous.at>this.maxAge||
      current.snapshot.id!==previous.snapshot.id||current.snapshot.generation!==previous.snapshot.generation||current.relay!==previous.relay){
      this.progress.clear();this.interval=null;this.prune(at);return null;
    }
    const mids=receivedMids(previous.snapshot,current.snapshot);
    if(current.snapshot.received>previous.snapshot.received){
      this.interval={since:previous.at,at,id:current.snapshot.id,generation:current.snapshot.generation,relay:current.relay};
      for(const mid of mids){this.recent.set(mid,at);this.progress.set(mid,this.interval);}
    }else this.interval=null;
    this.prune(at);return mids.size?{mids,since:previous.at,at}:null;
  }
  prune(at){
    for(const [mid,when] of this.recent)if(at-when>this.maxAge||when>at)this.recent.delete(mid);
    for(const [mid,proof] of this.progress)if(at-proof.at>this.maxAge||proof.at>at)this.progress.delete(mid);
  }
  expected(at,allowed=()=>true){this.prune(at);return new Set([...this.recent.keys()].filter(allowed));}
  valid(proof,cutoff,now,relay){
    const last=this.last;
    return !!last&&(!relay||last.relay)&&now-last.at<=this.maxAge&&last.at<=now&&!!proof&&proof.since>=cutoff&&proof.at<=now&&now-proof.at<=this.maxAge&&
      proof.id===last.snapshot.id&&proof.generation===last.snapshot.generation&&(!relay||proof.relay);
  }
  confirms(expected,cutoff,now,relay=false){
    if(!expected.size&&!relay)return true;
    if(relay&&!this.valid(this.interval,cutoff,now,relay))return false;
    return [...expected].every(mid=>this.valid(this.progress.get(mid),cutoff,now,relay));
  }
  progresses(expected,cutoff,now,relay=false){return [...expected].some(mid=>this.valid(this.progress.get(mid),cutoff,now,relay));}
  reset(){this.last=this.interval=null;this.recent.clear();this.progress.clear();}
}

export class DirectRouteUpgrade {
  constructor({host,send,current,canStart,servers,acquire=()=>true,release=()=>{},negotiate=()=>{},onResult=()=>{},now=()=>performance.now(),
    proofMs=10000,deadlineMs=28000,maxSampleMs=5000}){
    Object.assign(this,{host,send,current,canStart,servers,acquire,release,negotiate,onResult,now,proofMs,deadlineMs,maxSampleMs});
    this.closed=false;
  }
  policy(){return JSON.stringify(directCheckServers(this.servers()));}
  live(job){
    if(!job||this.job!==job)return false;
    if(this.closed||!this.current()){this.finish(job,'kept',false);return false;}
    if(this.policy()!==job.policy){this.finish(job,'kept',true);return false;}
    return true;
  }
  signal(op,job){return this.send({kind:UPGRADE_KIND,op,nonce:job.nonce});}
  verifyPath(nonce){
    if(this.closed||!this.current()||!noncePattern.test(nonce))return false;
    this.path={nonce,at:this.now(),policy:this.policy()};
    if(!this.host)return true;
    const job=this.start(nonce,'await-ready');if(!job)return false;
    if(!this.signal('prepare',job))this.finish(job,'kept',false);
    return true;
  }
  start(nonce,phase){
    const path=this.path,recent=this.recent;
    if(this.closed||this.job||!this.current()||!this.canStart()||!path||path.nonce!==nonce||
      this.now()-path.at>this.proofMs||path.policy!==this.policy()||!recent?.mids.size||this.now()-recent.at>this.maxSampleMs||recent.id!==this.last?.snapshot.id||recent.generation!==this.last?.snapshot.generation||!this.acquire())return null;
    this.path=null;const job={nonce,phase,policy:path.policy,pathAt:path.at,initialPair:recent.id,initialGeneration:recent.generation,expected:new Set(recent.mids),streak:0,tried:false};this.job=job;
    job.deadline=setTimeout(()=>this.finish(job,'kept',true),this.deadlineMs);
    return job;
  }
  receive(packet){
    if(!directUpgradePacket(packet))return false;
    if(!this.host&&packet.op==='prepare'){
      const job=this.start(packet.nonce,'await-offer');if(!job)return false;
      if(!this.signal('ready',job))this.finish(job,'kept',false);
      return true;
    }
    const job=this.job;if(!job||job.nonce!==packet.nonce||!this.live(job))return false;
    if(packet.op==='abort'){this.finish(job,'kept',false);return true;}
    if(this.host&&packet.op==='ready'&&job.phase==='await-ready'){
      if(!this.canStart()){this.finish(job,'kept',true);return false;}
      job.phase='queued';void Promise.resolve().then(()=>this.negotiate(job)).catch(()=>this.finish(job,'kept',true));return true;
    }
    if(this.host&&packet.op==='proof'&&job.phase==='trial'){
      job.peerProof=true;this.maybeCommit(job);return true;
    }
    if(!this.host&&packet.op==='commit'&&job.phase==='trial'&&job.proofSent&&this.fresh(job)){
      if(this.signal('done',job))this.finish(job,'restored',false);else this.finish(job,'kept',true);
      return true;
    }
    if(this.host&&packet.op==='done'&&job.phase==='committing'&&this.fresh(job)){
      this.finish(job,'restored',false);return true;
    }
    return false;
  }
  begin(job){
    if(!this.live(job)||!this.canStart()||job.phase!==(this.host?'queued':'await-offer')||this.now()-job.pathAt>this.proofMs||
      this.recent?.id!==job.initialPair||this.recent.generation!==job.initialGeneration||this.now()-this.recent.at>this.maxSampleMs){this.finish(job,'kept',true);return false;}
    job.tried=true;job.startedAt=this.now();job.phase='trial';job.last=null;this.onResult('start',job);return true;
  }
  acceptOffer(nonce){const job=this.job;return !this.host&&job?.nonce===nonce&&this.begin(job)?job:null;}
  acceptsAnswer(nonce){const job=this.job;return this.host&&job?.nonce===nonce&&job.phase==='trial'&&this.live(job);}
  fresh(job){return job.streak>=2&&this.now()-job.proofAt<=this.maxSampleMs&&!!job.last?.direct;}
  maybeCommit(job){
    if(this.host&&this.live(job)&&job.phase==='trial'&&job.peerProof&&this.fresh(job)){
      job.phase='committing';if(!this.signal('commit',job))this.finish(job,'kept',true);
    }
  }
  observe(snapshot,stable,relay){
    const at=this.now(),old=this.last;this.last=snapshot?{snapshot,at}:null;
    // Record a fresh *actually received* media baseline on the working
    // fallback, not an idle or merely connected data channel.
    if(stable&&relay&&old&&at-old.at<=this.maxSampleMs&&snapshot){
      const mids=receivedMids(old.snapshot,snapshot);if(mids.size)this.recent={mids,id:snapshot.id,generation:snapshot.generation,at};
    }
    const job=this.job;if(!job||!this.live(job)||!['trial','committing'].includes(job.phase))return;
    if(stable&&relay&&old&&old.at>=job.startedAt&&at-old.at<=this.maxSampleMs&&snapshot&&receivedMids(old.snapshot,snapshot).size)job.lastRelayAt=at;
    else job.lastRelayAt=null;
    const prior=job.last;job.last=stable&&snapshot?.direct&&snapshot.id!==job.initialPair&&
      (!snapshot.generation||snapshot.generation!==job.initialGeneration)?{...snapshot,at}:null;
    const advanced=receivedMids(prior,job.last);
    if(!job.last||!prior||at-prior.at>this.maxSampleMs||![...job.expected].every(mid=>advanced.has(mid))){
      job.streak=0;return;
    }
    job.streak=Math.min(2,job.streak+1);if(job.streak<2)return;
    job.proofAt=at;
    if(this.host)this.maybeCommit(job);
    else if(!job.proofSent){job.proofSent=true;if(!this.signal('proof',job))this.finish(job,'kept',true);}
  }
  finish(job,result,notify){
    if(!job||this.job!==job)return;
    this.job=null;clearTimeout(job.deadline);
    job.keepRelay=Number.isFinite(job.lastRelayAt)&&this.now()-job.lastRelayAt<=this.maxSampleMs;
    if(notify&&!this.closed&&this.current())this.signal('abort',job);
    this.release();if(result&&!this.closed)this.onResult(result,job);
  }
  cancel({notify=true,result='kept'}={}){this.path=null;this.finish(this.job,result,notify);}
  close(){this.closed=true;this.cancel({notify:false,result:null});this.last=this.recent=null;}
}
