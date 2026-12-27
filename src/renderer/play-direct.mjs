import {PlayWire,playLabel} from './play-wire.mjs';
import {isMediaRelayCandidate} from './media-relay-route.mjs';
import {LinkQuality} from './link-quality.mjs';
import {gamePath,selectedGamePair} from './game-path.mjs';
import {activeVideoRows,videoSamples} from './video-stats.mjs';

// Main approves a single direct edge between two guests. No room chat, voice,
// microphone, camera, media forwarding or renegotiation on this PC. Only
// main can approve a replacement PC for a previously accepted seat.
const guest=id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{16}$/.test(id);
const uuid=id=>typeof id==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(id);
const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
const maxCandidates=64;
const videoMids=new Set(['0']);

// Keep per-SSRC baselines private to this receiver. Only video counters cross
// the boundary into presentation and diagnostics, never ICE or transport IDs.
function reception(report,history){
  const {samples,next}=videoSamples(report,history,{freshInbound:true});
  if(!samples.length&&next.size)return {next};
  const [v]=activeVideoRows(samples,'in',videoMids);
  if(!v||!v.frames)return {next,video:null};
  const {codec,width,height,fps,mbps,workMs,bufferMs}=v;
  const path=gamePath(report,selectedGamePair(report));
  return {next,video:{direction:'in',codec,width,height,fps,mbps,workMs,bufferMs,...(path&&{gamePath:path}),
    recent:{lossPct:v.recent?.lossPct??null},
    pipeline:{decodedFps:v.pipeline.decodedFps,droppedFrames:v.pipeline.droppedFrames}}};
}

// During an interface change a bundled connection can still report
// "connected" while its picture is stuck. Look only at this subscription.
// Quiet scenes, cached reports, a new SSRC and a single failed poll aren't
// evidence of a freeze. Never retain a report or candidate address here.
function stalledOnRoute(w,report){
  const pair=selectedGamePair(report);
  const rows=[...report.values()].filter(r=>r.type==='inbound-rtp'&&r.kind==='video'&&r.framesDecoded>0);
  const r=rows[0],last=w.last;
  if(!pair||rows.length!==1||!Number.isFinite(r.timestamp)||
     ![r.bytesReceived,r.framesDecoded,pair.bytesReceived].every(n=>Number.isSafeInteger(n)&&n>=0)){
    w.last=null;return false;
  }
  if(last&&r.timestamp<=last.time)return false;
  const now=w.last={path:pair.id,id:r.id,ssrc:r.ssrc,time:r.timestamp,bytes:r.bytesReceived,
    frames:r.framesDecoded,transport:pair.bytesReceived,misses:0};
  if(!last||last.path!==now.path||last.id!==now.id||last.ssrc!==now.ssrc||
     now.time-last.time>1200||now.frames!==last.frames||now.bytes<last.bytes||now.transport<last.transport){
    w.motion=r.framesPerSecond>=5||(!last?w.motion:last.id===now.id&&last.ssrc===now.ssrc&&now.frames>last.frames);
    return false;
  }
  // An idle game can be sending only the data lanes or RTCP. Require
  // either video without decoded frames or silence on a moving path.
  const reason=now.bytes>last.bytes?'video':w.motion&&now.transport===last.transport?'path':null;
  if(!reason)return false;
  now.reason=reason;
  now.since=last.reason===reason?last.since:last.time;
  now.misses=last.reason===reason?last.misses+1:1;
  return now.misses>=3&&now.time-now.since>=1000;
}

function description(s,offer){
  if(!exact(s,['type','sdp'])||s.type!==(offer?'offer':'answer')||typeof s.sdp!=='string'||
     s.sdp.length>24000||!s.sdp.startsWith('v=0\r\n')||/[^\x20-\x7e\r\n]/.test(s.sdp)||
     /\r(?!\n)|(?<!\r)\n|^a=(?:candidate|remote-candidates):/m.test(s.sdp))return false;
  const sections=s.sdp.split(/^m=/m);
  if(sections.length!==3||!/^video [1-9]\d* UDP\/TLS\/RTP\/SAVPF /.test(sections[1])||
     !/^application \d+ UDP\/DTLS\/SCTP webrtc-datachannel\r\n/.test(sections[2]))return false;
  const directions=s.sdp.match(/^a=(?:sendonly|recvonly|sendrecv|inactive)\r?$/gm);
  return directions?.length===1&&sections[1].includes(offer?'\na=sendonly\r\n':'\na=recvonly\r\n')&&
    sections[1].includes('\na=mid:0\r\n')&&sections[2].includes('\na=mid:1\r\n');
}
function ice(s){
  return exact(s,['type','candidate','sdpMid','sdpMLineIndex'])&&s.type==='candidate'&&
    typeof s.candidate==='string'&&s.candidate.length<=1024&&/^candidate:[!-~][ -~]+$/.test(s.candidate)&&
    (s.sdpMLineIndex===0||s.sdpMLineIndex===1)&&s.sdpMid===String(s.sdpMLineIndex)&&!isMediaRelayCandidate(s.candidate);
}
function preferVideo(tx,host){
  // Keep the entire negotiated fallback set, including retransmissions.
  try{
    const codecs=(host?RTCRtpSender:RTCRtpReceiver).getCapabilities('video').codecs;
    const rank=c=>c.mimeType.toLowerCase()==='video/h264'&&/packetization-mode=1/.test(c.sdpFmtpLine)?0:1;
    tx.setCodecPreferences([...codecs].sort((a,b)=>rank(a)-rank(b)));
  }catch{} // Use the browser default when codec preference is unsupported.
}

export class DirectPlayPairs {
  constructor({config,command,changed=()=>{},height=track=>track?.getSettings?.().height}){
    Object.assign(this,{config,command,changed,height});
    this.pairs=new Map();this.selected=null;this.video=null;this.profile={};
    this.ended=()=>this.source(null);
  }
  has(peer){return this.pairs.has(peer);}
  receivingOn(peer,channel){
    const p=this.pairs.get(peer);
    return !!(channel&&p?.bound&&!p.host&&p.wire.channel===channel&&p.wire.live());
  }
  current(p){return this.pairs.get(p.peer)===p;}
  allowed(p){
    if(!this.current(p))return false;
    try{
      const config=this.config();
      if(config&&(config.iceTransportPolicy!=='relay'||p.relay))return true;
    }catch{}
    this.remove(p);return false;
  }
  async request(raw){
    try{return await this.command(raw)===true;}catch{return false;}
  }
  handle(event){
    if(event?.type!=='play-pair'||!guest(event.peer)||!uuid(event.id)||typeof event.host!=='boolean')return false;
    const {peer,id,host,op,signal,run}=event;
    if(run!==undefined&&!uuid(run))return false;
    const p=this.pairs.get(peer);
    if(op==='start'){
      if(p?.id===id)return p.host===host&&p.run===run;
      if(p)this.remove(p);
      return this.start(peer,id,host,run);
    }
    if(!p||id!==p.id||host!==p.host||run!==p.run)return false;
    if(op==='close'){this.remove(p,false);return true;}
    if(op!=='signal'||!this.allowed(p))return false;
    if(signal?.type==='watch'&&host&&typeof signal.enabled==='boolean'&&
      (exact(signal,['type','enabled'])||signal.enabled&&exact(signal,['type','enabled','height'])&&[720,1080,1440].includes(signal.height))){
      p.watching=signal.enabled;p.limit=signal.height||0;this.publish(p);return true;
    }
    if(ice(signal)&&++p.received<=maxCandidates){
      const {candidate,sdpMid,sdpMLineIndex}=signal;
      const value={candidate,sdpMid,sdpMLineIndex};
      if(p.remote)this.add(p,value);
      else p.pending.push(value);
      return true;
    }
    if(!p.remoteStarted&&description(signal,!host)&&(!host||p.sent)){
      p.remoteStarted=true;
      this.negotiate(p,signal).catch(()=>this.remove(p));return true;
    }
    this.remove(p);return false;
  }
  start(peer,id,host,run){
    let pc,config;
    try{
      config=this.config();
      if(config&&this.pairs.size<6&&(!this.pairs.size||host&&[...this.pairs.values()].every(row=>row.host)))
        pc=new RTCPeerConnection({...config,bundlePolicy:'max-bundle',rtcpMuxPolicy:'require'});
    }catch{}
    if(!pc){void this.request({op:'pairClose',peer,id,...(run&&{run})});return false;}
    const p={pc,peer,id,host,run,relay:config.iceTransportPolicy==='relay',bound:false,
      outgoing:[],pending:[],received:0,gathered:0,watching:false,subscribed:false};
    this.pairs.set(peer,p);
    const lost=()=>this.remove(p);
    const interrupted=()=>this.remove(p,true,!!(p.bound||p.run));
    p.wire=new PlayWire({pc,peer,host,current:()=>this.current(p),
      notify:raw=>this.notify(p,raw),control:()=>false,changed:()=>{
        if(p.wire.closed){if(p.wire.issue==='lost')interrupted();else lost();}
      }});
    pc.onconnectionstatechange=pc.oniceconnectionstatechange=()=>{
      if(!this.allowed(p))return;
      if([pc.connectionState,pc.iceConnectionState].some(s=>['failed','disconnected','closed'].includes(s)))return interrupted();
      p.wire.sync();
    };
    pc.onicecandidate=({candidate:c})=>{
      if(!c||!c.candidate||!this.allowed(p))return;
      const s={type:'candidate',candidate:c.candidate,sdpMid:c.sdpMid,sdpMLineIndex:c.sdpMLineIndex};
      if(!ice(s)||p.relay&&!/ typ relay(?: |$)/.test(s.candidate)||++p.gathered>maxCandidates)return;
      if(p.sent)this.signal(p,s);
      else p.outgoing.push(s);
    };
    pc.ondatachannel=({channel})=>{
      if(!this.allowed(p)||host||!playLabel(channel.label)||channel.protocol){channel.close();return;}
      p.wire.attach(channel);
    };
    pc.ontrack=({track,transceiver,receiver})=>{
      if(!this.allowed(p))return;
      const tx=pc.getTransceivers();
      if(host||p.incoming||!p.remoteStarted||tx.length!==1||tx[0]!==transceiver||
         transceiver.receiver!==receiver||receiver.track!==track||track.kind!=='video')return lost();
      p.incoming=track;p.receiver=receiver;track.enabled=false;
      try{receiver.jitterBufferTarget=0;}catch{}
      track.onended=lost;
      track.onmute=track.onunmute=()=>{
        if(!this.current(p))return;
        this.checkFrames(p);this.changed();
      };
    };
    p.timer=setTimeout(interrupted,30000);
    if(host)this.negotiate(p).catch(lost);
    this.changed();return true;
  }
  async notify(p,raw){
    if(!this.allowed(p))return false;
    if(raw.op==='drop'){
      // close() publishes its reason after sync(). Let changed() distinguish
      // a protocol refusal from an interrupted lane. Explicit removal has
      // already detached this pair before disposing the wire.
      if(!p.wire.closed)this.remove(p,true,p.bound);
      return true;
    }
    const ok=await this.request({...raw,pairId:p.id,...(p.run&&{run:p.run})});
    if(raw.op==='bind'&&this.current(p)&&p.wire.channel===raw.channel){
      if(!ok||!p.wire.live()){this.remove(p);return false;}
      clearTimeout(p.timer);p.bound=true;
      if(p.host)this.publish(p);
      else this.subscribe(p);
      this.changed();
    }
    return ok;
  }
  signal(p,signal){
    if(!this.allowed(p))return;
    void this.request({op:'pairSignal',peer:p.peer,id:p.id,signal,...(p.run&&{run:p.run})}).then(ok=>{if(!ok)this.remove(p);});
  }
  add(p,candidate){
    p.pc.addIceCandidate(candidate).catch(()=>this.remove(p));
  }
  async negotiate(p,remote){
    const {pc,host}=p;
    if(remote){
      await pc.setRemoteDescription(remote);
      if(!this.allowed(p))return;
      const tx=pc.getTransceivers();
      if(tx.length!==1||tx[0].receiver.track.kind!=='video')return this.remove(p);
      p.remote=true;
      for(const value of p.pending)this.add(p,value);
      p.pending=[];
      if(host)return;
      tx[0].direction='recvonly';preferVideo(tx[0],false);
    }else{
      p.video=pc.addTransceiver('video',{direction:'sendonly'});
      preferVideo(p.video,true);p.wire.create();
      if(!this.allowed(p))return;
    }
    const local=host?await pc.createOffer():await pc.createAnswer();
    if(!this.allowed(p))return;
    // Send only the original session description. Trickle candidates through
    // the dedicated validator, never embed gathered endpoints in the SDP.
    const signal={type:local.type,sdp:local.sdp.replace(/^a=(?:candidate|remote-candidates):[^\r\n]*\r\n/gm,'')};
    if(!description(signal,host))return this.remove(p);
    await pc.setLocalDescription(local);
    if(!this.allowed(p))return;
    p.sent=true;this.signal(p,signal);
    for(const s of p.outgoing)this.signal(p,s);
    p.outgoing=[];
  }
  source(track,profile={}){
    if(track?.kind!=='video'||track.readyState!=='live'||track.getSettings?.().facingMode)track=null;
    if(track!==this.video){
      this.video?.removeEventListener('ended',this.ended);
      this.video=track;track?.addEventListener('ended',this.ended);
    }
    this.profile={maxBitrate:Number.isFinite(profile?.bitrate)?Math.max(1,Math.min(32000000,Math.floor(profile.bitrate))):32000000,
      maxFramerate:Number.isFinite(profile?.fps)?Math.max(1,Math.min(60,profile.fps)):60};
    for(const p of this.pairs.values())if(p.host)this.publish(p);
  }
  refreshSize(){
    for(const p of this.pairs.values())if(p.host&&p.watching&&(p.limit||p.transmission?.quality))this.publish(p);
  }
  publish(p){
    if(!p.video||!this.allowed(p))return;
    const track=p.bound&&p.watching&&p.wire.live()&&this.video?.readyState==='live'?this.video:null;
    // A guest has an independent encoder and route. Never resize the shared
    // capture for a single slow viewer, or carry a cap into the next game.
    const limits=track&&track===p.wanted?p.transmission?.quality?.limits('motion','0',true):null;
    const ceiling=Math.min(p.limit||Infinity,limits?.height||Infinity);
    const size=track&&Number.isFinite(ceiling)?this.height(track):0;
    const profile={maxBitrate:Math.min(this.profile.maxBitrate,limits?.bitrate??Infinity),
      maxFramerate:Math.min(this.profile.maxFramerate,limits?.fps??60),
      scaleResolutionDownBy:size>ceiling?size/ceiling:1},sender=p.video.sender;
    if((p.wanted??null)===track&&(!track||
       p.profile?.maxBitrate===profile.maxBitrate&&p.profile?.maxFramerate===profile.maxFramerate&&
       p.profile?.scaleResolutionDownBy===profile.scaleResolutionDownBy))return;
    const changed=p.wanted!==track;
    p.wanted=track;p.profile=profile;
    if(changed){
      clearTimeout(p.transmission?.check);
      p.transmission=null;this.changed();
    }
    // Never queue a revocation behind encoder tuning. RTCRtpSender orders
    // replacements. Re-read the latest request once attachment has finished.
    if(changed){
      try{p.attachment=sender.replaceTrack(track).catch(()=>this.remove(p));}
      catch{return this.remove(p);}
    }
    if(track&&!p.adjusting)void this.tune(p,sender).catch(()=>this.remove(p));
  }
  async tune(p,sender){
    p.adjusting=true;
    try{
      while(p.wanted&&this.allowed(p)){
        const attachment=p.attachment;
        await attachment;
        if(!this.allowed(p)||!p.wanted)return;
        if(attachment!==p.attachment)continue;
        if(sender.track!==p.wanted)return this.remove(p);
        // Only one getParameters/setParameters transaction per viewer.
        // Changes while awaiting a previous transaction coalesce here.
        const profile=p.profile;
        try{
          const params=sender.getParameters();
          if(!params.encodings?.length)return;
          Object.assign(params.encodings[0],profile,{priority:'medium'});
          params.degradationPreference='maintain-resolution';
          await sender.setParameters(params);
        }catch{} // Congestion control remains active on unsupported engines.
        if(profile===p.profile)return;
      }
    }finally{p.adjusting=false;}
  }
  sending(track){
    return !!track&&this.video===track&&[...this.pairs.values()].some(p=>p.host&&p.wanted===track);
  }
  // Reuse the room's statistics cadence. Remote input never initiates a
  // stats call. Keep history per sender and invalidate it even on a quick
  // stop/restart with the same MediaStreamTrack.
  async measureSenders(){
    const tasks=[];
    for(const p of this.pairs.values()){
      if(!p.host||!p.wanted||p.video.sender.track!==p.wanted||!p.wire.live())continue;
      const run=p.transmission??={history:new Map(),quality:new LinkQuality()};
      if(run.pending)continue;
      run.pending=true;
      tasks.push(this.readSender(p,run));
    }
    await Promise.all(tasks);
  }
  async readSender(p,run,followUp=false){
    // A stats outage (for instance during a route change) interrupts both
    // streaks. Keep the current resolution and require fresh evidence before
    // changing it. Never let a late read affect a new subscription.
    const gap=()=>{
      if(!this.current(p)||p.transmission!==run||!p.wanted)return;
      clearTimeout(run.check);
      if(run.quality.sample({active:1,activeMids:['0'],directGame:true,gameTrack:p.wanted,video:[]}))
        this.publish(p);
    };
    try{
      const data=await p.video.sender.getStats();
      if(!this.current(p)||p.transmission!==run)return;
      const {samples,next}=videoSamples(data,run.history);
      const [v]=activeVideoRows(samples,'out',videoMids);
      // A room may report multiple peers back-to-back. Do not consume a
      // fresh loss report, reset the baseline or cancel our halfway check
      // for another callback in the same interval.
      // Old SSRCs may remain visible after a codec change. Only skip
      // when every stream is known and none has a new usable interval.
      if(next.size&&next.size===run.history.size&&[...next].every(([id,row])=>{
        const prev=run.history.get(id);
        if(!prev||prev.ssrc!==row.ssrc||!Number.isFinite(row.time))return false;
        return row.time<=prev.time||
          row.time-prev.time<500&&row.frames>=prev.frames&&row.bytes>=prev.bytes;
      }))return;
      clearTimeout(run.check);
      run.history=next;run.sample=null;
      if(!v?.pipeline.seconds||v.pipeline.seconds>8||!v.width||!v.height)return gap();
      const {codec,width,height,fps,mbps,workMs,reason,sourceFps,fractionLost}=v;
      const {captureFps,encodedFps,sentFps,sendQueueMs}=v.pipeline;
      run.sample={direction:'out',codec,width,height,fps,mbps,workMs,reason,sourceFps,fractionLost,
        pipeline:{captureFps,encodedFps,sentFps,sendQueueMs}};
      run.at=Date.now();
      // One bundled transport, one outbound video track. Use the selected
      // pair only, and never an estimate from the ordinary room connection.
      const route=selectedGamePair(data);
      if(!route||!p.wire.live()||p.video.sender.track!==p.wanted||v.pipeline.seconds>4)return gap();
      run.sample.gamePath=gamePath(data,route,v);
      const rttMs=Number.isFinite(route.currentRoundTripTime)?route.currentRoundTripTime*1000:null;
      const changed=run.quality.sample({active:1,activeMids:['0'],directGame:true,gameTrack:p.wanted,pairId:route.id,
        available:route.availableOutgoingBitrate,rttMs,audioTracks:{voice:0,system:0},
        video:[{...v,fpsLimit:p.profile.maxFramerate}]});
      if(changed)this.publish(p);
      // Catch a capacity drop before a high-rate stream can spend two
      // seconds filling the queue. Never poll more than once between room
      // ticks. A busy long-RTT path gets an earlier look even before its
      // next RTCP loss report. This alone never changes encoder settings.
      const busy=Number.isFinite(mbps)&&mbps*1e6>=route.availableOutgoingBitrate*.6;
      const atRisk=height>=900&&captureFps>=30&&v.reason!=='cpu'&&
        Number.isFinite(route.availableOutgoingBitrate)&&route.availableOutgoingBitrate>0&&
        (sendQueueMs>=30||rttMs>=50&&(fractionLost>=.005||busy));
      if(!followUp&&(atRisk||run.quality.checkingRecovery)&&this.current(p)&&p.transmission===run){
        run.check=setTimeout(()=>{
          if(!this.current(p)||p.transmission!==run||run.pending||!p.wanted||
             !p.wire.live()||p.video.sender.track!==p.wanted)return;
          run.pending=true;
          void this.readSender(p,run,true);
        },atRisk&&sendQueueMs>=50?600:950);
      }
    }catch{run.history=new Map();run.sample=null;gap();}
    finally{run.pending=false;}
  }
  transmission(now=Date.now()){
    let active=false,lowest=null;
    for(const p of this.pairs.values()){
      if(!p.host||!p.wanted||!p.wire.live())continue;
      active=true;
      const run=p.transmission,v=run?.sample;
      if(!v||p.video.sender.track!==p.wanted||now<run.at||now-run.at>8000)continue;
      if(!lowest||v.height<lowest.height||v.height===lowest.height&&v.fps<lowest.fps)lowest=v;
    }
    // null means that a game already has a separate sender, but no current
    // sample. undefined means that only the ordinary call should be reported.
    return active?lowest:undefined;
  }
  watch(peer,height=0){
    this.limit=[720,1080,1440].includes(height)?height:0;
    this.selected=guest(peer)?peer:null;
    for(const p of this.pairs.values())if(!p.host)this.subscribe(p);
  }
  subscribe(p){
    if(!p.bound||!this.allowed(p)||!p.wire.live())return;
    const enabled=this.selected===p.peer;
    const height=enabled?this.limit:0;
    if(p.subscribed===enabled&&(!enabled||p.limit===height))return;
    if(p.subscribed!==enabled){
      p.subscribed=enabled;
      if(p.incoming)p.incoming.enabled=enabled;
      this.checkFrames(p);
    }
    p.limit=height;
    this.signal(p,{type:'watch',enabled,...(height?{height}:{})});this.changed();
  }
  checkRoute(){
    const p=this.pairs.get(this.selected);
    if(p?.decoded&&this.track(p.peer))p.probe?.observe?.();
  }
  // An unmuted receiver can precede its first RTP frame. Keep the existing
  // room video until a fresh frame from this viewing interval is decoded.
  checkFrames(p){
    clearTimeout(p.checkTimer);p.decoded=false;p.videoStats=null;
    const epoch=p.probe={};
    if(!p.subscribed||!p.receiver||p.incoming.muted)return;
    const active=()=>p.probe===epoch&&this.current(p)&&p.subscribed;
    let previous,history=new Map(),startupChecks=0,reading=false,watch=null;
    // Reuse the normal stats reader, with a bounded burst only on a hint.
    // Repeated Windows notifications cannot extend or reset the same burst.
    const schedule=delay=>{
      if(watch&&(Date.now()>=watch.until||--watch.remaining<=0))watch=null;
      p.checkTimer=setTimeout(probe,watch?400:delay);
    };
    epoch.observe=()=>{
      if(watch||!active())return;
      watch={until:Date.now()+5200,remaining:13,motion:p.videoStats?.pipeline.decodedFps>=5};
      if(!reading){clearTimeout(p.checkTimer);void probe();}
    };
    const probe=async()=>{
      if(!active()||!this.allowed(p))return;
      let stats;
      reading=true;
      try{stats=await p.receiver.getStats();}catch{
        if(active()){
          p.videoStats=null;history=new Map();
          if(watch)watch.last=null;
          schedule(2000);
        }
        return;
      }finally{reading=false;}
      if(!active()||!this.allowed(p))return;
      if(watch&&Date.now()<watch.until&&stalledOnRoute(watch,stats)){
        // Restore the room's video subscription immediately. Keep its audio,
        // this peer connection and both input lanes. Only a fresh direct
        // frame can make the game surface eligible for input again.
        this.checkFrames(p);
        this.changed();
        return;
      }
      const {next,video}=reception(stats,history);
      history=next;
      const first=!p.decoded;
      if(first){
        const current=new Map();
        for(const row of stats.values()){
          if(row.type!=='inbound-rtp'||row.kind!=='video'||!Number.isSafeInteger(row.framesDecoded)||row.framesDecoded<0)continue;
          // A cached result, a gap in stats or another SSRC may bring back
          // counters from before a handoff. Require progress on this source.
          const last=previous?.get(row.id);
          if(last&&Number.isFinite(last.time)&&!(row.timestamp>last.time)){
            current.set(row.id,last);continue;
          }
          if(last&&last.ssrc===row.ssrc&&row.bytesReceived>0&&row.framesDecoded>last.frames){p.decoded=true;break;}
          current.set(row.id,{ssrc:row.ssrc,time:row.timestamp,frames:row.framesDecoded});
        }
        previous=current;
        // Keep forwarding until we see a new frame for this subscription.
        // Check promptly on handoff, then back off for a slow or static game.
        if(!p.decoded){schedule(startupChecks++<3?40:startupChecks<30?150:750);return;}
        previous=null;
      }
      // The room already refreshes visible statistics every two seconds.
      if(video!==undefined){
        p.videoStats=video;p.measuredAt=Date.now();
      }
      schedule(2000);
      if(first)this.changed();
    };
    void probe();
  }
  track(peer){
    const p=this.pairs.get(peer);
    return p&&!p.host&&p.bound&&p.subscribed&&this.selected===peer&&this.allowed(p)&&p.wire.live()&&
      p.incoming?.readyState==='live'&&p.incoming.enabled&&!p.incoming.muted?p.incoming:null;
  }
  ready(peer){return !!this.pairs.get(peer)?.decoded&&!!this.track(peer);}
  stats(peer,now=Date.now()){
    const p=this.pairs.get(peer);
    if(!p?.videoStats||!this.ready(peer))return null;
    const age=now-p.measuredAt;
    return age>=0&&age<=8000?p.videoStats:null;
  }
  send(event){
    const p=this.pairs.get(event?.peer);
    if(!p||Object.hasOwn(event,'pairId')&&event.pairId!==p.id||!this.allowed(p))return false;
    // A write can notice the interruption before Chromium emits a state
    // change. Report that loss first, without queuing a superseded sample.
    if(p.bound&&event.channel===p.wire.channel&&!p.wire.live())this.remove(p,true,true);
    return this.current(p)&&p.wire.send(event);
  }
  remove(p,notify=true,retry=false){
    if(!this.current(p))return;
    this.pairs.delete(p.peer);clearTimeout(p.timer);clearTimeout(p.checkTimer);clearTimeout(p.transmission?.check);
    const {pc,incoming}=p;
    pc.onicecandidate=pc.onconnectionstatechange=pc.oniceconnectionstatechange=pc.ontrack=pc.ondatachannel=null;
    p.wire.dispose();pc.close();
    if(incoming){incoming.onended=incoming.onmute=incoming.onunmute=null;incoming.stop();}
    if(notify)void this.request({op:'pairClose',peer:p.peer,id:p.id,...(p.run&&{run:p.run}),...(retry&&{retry:true})});
    this.changed();
  }
  close(){
    this.selected=null;this.source(null);
    for(const p of this.pairs.values())this.remove(p);
  }
}
