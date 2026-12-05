'use strict';
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const voice=require('./received-voice.cjs');
const {screen}=require('./group-voice-desktop.cjs');
const {count}=require('./room-controls-desktop.cjs');

// Isolated DHT with normal app signalling. Suppress direct ICE paths in QA
// without changing Windows, the system network, the app's transport or its IPC.
// A nominated relay pair must come from each client's real local LINK bridge.
function failDirectIce(){
  const Original=window.RTCPeerConnection;
  const restricted=config=>({...config,iceTransportPolicy:'relay',iceServers:(config.iceServers||[]).filter(s=>
    [].concat(s.urls).every(url=>/^turn:127\.0\.0\.1:\d+\?transport=tcp$/.test(url)))});
  window.qaPathProbes=[];window.qaDirectProbeAllowed=false;window.qaDirectUpgradeAllowed=false;window.qaDirectMediaAllowed=false;
  window.qaUpgradeControls=[];
  window.RTCPeerConnection=class extends Original{
    constructor(config){super(restricted(config));this.qaConfig=config;this.qaMediaBefore=window.qaPC;(window.qaConnections??=[]).push(this);window.qaPC=this;
      this.addEventListener('datachannel',({channel})=>this.observeRoomChannel(channel));}
    observeRoomChannel(channel){
      if(channel.label!=='room-chat')return;
      const send=channel.send.bind(channel);
      channel.send=data=>{
        let control;try{control=typeof data==='string'?JSON.parse(data)?.control:null;}catch{}
        if(control?.kind==='direct-route-upgrade-v1'){
          // A checkpoint-only run represents an older peer that speaks the
          // data check but not the newer media trial protocol.
          if(!window.qaDirectUpgradeAllowed)return;
          window.qaUpgradeControls.push(control.op);
        }
        return send(data);
      };
    }
    markProbe(){
      if(this.qaProbe)return;
      this.qaProbe={closed:false,proof:false,messagesSent:0,messagesReceived:0};window.qaPathProbes.push(this.qaProbe);
      // The room always remains on the restricted bridge. Permit *only* its
      // independent checkpoint's local host candidates for the optional test,
      // without querying external STUN or changing Windows network settings.
      if(window.qaDirectProbeAllowed)super.setConfiguration({...this.qaConfig,iceServers:[],iceTransportPolicy:'all'});
      window.qaPC=this.qaMediaBefore;window.qaConnections=window.qaConnections.filter(pc=>pc!==this);
      this.addEventListener('datachannel',({channel})=>this.observeProbeChannel(channel));
    }
    observeProbeChannel(channel){
      if(!this.qaProbe||channel.label!=='link-direct-path-check-v1')return;
      const send=channel.send.bind(channel);
      channel.send=data=>{if(typeof data==='string'&&/^(ping|pong):[0-9a-f]{32}$/.test(data))this.qaProbe.messagesSent++;return send(data);};
      channel.addEventListener('message',({data})=>{if(typeof data==='string'&&/^(ping|pong):[0-9a-f]{32}$/.test(data))this.qaProbe.messagesReceived++;});
    }
    createDataChannel(label,...args){
      if(label==='link-direct-path-check-v1')this.markProbe();
      const channel=super.createDataChannel(label,...args);this.observeProbeChannel(channel);this.observeRoomChannel(channel);return channel;
    }
    setRemoteDescription(description){
      if(description?.type==='offer'&&/^m=application /m.test(description.sdp)&&!/^m=(audio|video) /m.test(description.sdp))this.markProbe();
      return super.setRemoteDescription(description);
    }
    setConfiguration(config){
      const mixed=window.qaDirectMediaAllowed&&!this.qaProbe&&config.iceTransportPolicy==='all'&&restricted(config).iceServers.length>0;
      super.setConfiguration(this.qaProbe&&window.qaDirectProbeAllowed?{...config,iceServers:[],iceTransportPolicy:'all'}:
        mixed?{...restricted(config),iceTransportPolicy:'all'}:restricted(config));
    }
    get connectionState(){return window.qaDirectFailure&&this===window.qaPC?'failed':super.connectionState;}
    get iceConnectionState(){return window.qaDirectFailure&&this===window.qaPC?'failed':super.iceConnectionState;}
    async getStats(...args){
      const result=await super.getStats(...args);
      if(this.qaProbe){
        const pair=result.get([...result.values()].find(x=>x.type==='transport'&&x.selectedCandidatePairId)?.selectedCandidatePairId);
        const a=result.get(pair?.localCandidateId),b=result.get(pair?.remoteCandidateId);
        if(pair?.state==='succeeded'&&pair.nominated&&pair.bytesSent>0&&pair.bytesReceived>0&&[a,b].every(c=>['host','srflx','prflx'].includes(c?.candidateType)&&c.protocol==='udp'))this.qaProbe.proof=true;
      }
      if(window.qaDirectFailure&&this===window.qaPC&&super.connectionState==='connected'){
        const pair=result.get([...result.values()].find(x=>x.type==='transport'&&x.selectedCandidatePairId)?.selectedCandidatePairId);
        const a=result.get(pair?.localCandidateId),b=result.get(pair?.remoteCandidateId);
        const generation=[this.localDescription,this.remoteDescription].map(desc=>desc?.sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1]?.trim()||'').join('\0');
        const selected=pair?.state==='succeeded'&&pair.nominated&&a?.candidateType==='relay'&&b?.candidateType==='relay'&&generation!==window.qaFailedGeneration;
        const previous=this.qaFailureRelaySample;
        this.qaFailureRelaySample=selected?{id:pair.id,generation,bytes:pair.bytesReceived}:null;
        if(selected&&previous?.id===pair.id&&previous.generation===generation&&pair.bytesReceived>previous.bytes){
          window.qaDirectFailure=false;queueMicrotask(()=>{this.dispatchEvent(new Event('connectionstatechange'));this.dispatchEvent(new Event('iceconnectionstatechange'));});
        }
      }
      return result;
    }
    close(){if(this.qaProbe)this.qaProbe.closed=true;return super.close();}
  };
}
function beginContinuity(audioMid){
  window.qaContinuity=[];window.qaContinuityStart=performance.now();
  let reading=false;
  const tick=async()=>{
    if(reading||window.qaContinuity.length>=128)return;reading=true;
    try{
      const report=await window.qaPC.getStats(),rows=[...report.values()];
      const audio=rows.find(s=>s.type==='inbound-rtp'&&s.mid===audioMid),video=rows.find(s=>s.type==='inbound-rtp'&&s.mid==='1');
      const pair=report.get(rows.find(s=>s.type==='transport'&&s.selectedCandidatePairId)?.selectedCandidatePairId),a=report.get(pair?.localCandidateId),b=report.get(pair?.remoteCandidateId);
      window.qaContinuity.push({ms:performance.now()-window.qaContinuityStart,audio:audio?.bytesReceived||0,frames:video?.framesDecoded||0,
        direct:pair?.nominated===true&&[a,b].every(c=>['host','srflx','prflx'].includes(c?.candidateType)&&c.protocol==='udp')});
    }catch{}finally{reading=false;}
  };
  void tick();window.qaContinuityTimer=setInterval(tick,400);
}
function endContinuity(){
  clearInterval(window.qaContinuityTimer);
  const rows=window.qaContinuity||[];
  const gap=key=>{let previous=null,last=0,maximum=0;for(const row of rows){if(previous===null||row[key]>previous){maximum=Math.max(maximum,row.ms-last);last=row.ms;previous=row[key];}else maximum=Math.max(maximum,row.ms-last);}return Math.round(maximum);};
  return {samples:rows.length,firstSelectedDirectMs:Math.round(rows.find(row=>row.direct)?.ms??-1),audioGapUpperMs:gap('audio'),videoGapUpperMs:gap('frames')};
}
async function sample(options){
  const pc=window.qaPC;if(!pc)return null;
  const stats=await pc.getStats(),rows=[...stats.values()];
  const pair=stats.get(rows.find(s=>s.type==='transport'&&s.selectedCandidatePairId)?.selectedCandidatePairId);
  const local=stats.get(pair?.localCandidateId),remote=stats.get(pair?.remoteCandidateId);
  const audio=rows.find(s=>s.type==='inbound-rtp'&&s.mid===(options?.audioMid||'0'));
  const video=rows.find(s=>s.type==='inbound-rtp'&&s.mid==='1');
  return {state:pc.connectionState,ice:pc.iceConnectionState,local:local?.candidateType,remote:remote?.candidateType,
    protocol:local?.relayProtocol,generation:pc.localDescription?.sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1].trim(),
    audio:audio?.bytesReceived||0,video:video?.bytesReceived||0,frames:video?.framesDecoded||0};
}

// This synthetic fixture may hold opaque RTC IDs and negotiated generations
// in memory to compare the same row. Logs export only anonymous role deltas,
// candidate types, flags, counts and timings. No candidate addresses/SDP.
async function exactSample({audioMid,videoMid=null,sendMids=[]}){
  const pc=window.qaPC;if(!pc)return null;
  const before=[pc.localDescription,pc.remoteDescription].map(desc=>desc?.sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1]?.trim()||'').join('\0');
  const report=await pc.getStats(),rows=[...report.values()];
  const generation=[pc.localDescription,pc.remoteDescription].map(desc=>desc?.sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1]?.trim()||'').join('\0');
  if(before!==generation)return null;
  const transport=rows.filter(s=>s.type==='transport'&&s.selectedCandidatePairId);if(transport.length!==1)return null;
  const pair=report.get(transport[0].selectedCandidatePairId),a=report.get(pair?.localCandidateId),b=report.get(pair?.remoteCandidateId);
  const activeSenders=pc.getTransceivers().filter(t=>sendMids.includes(t.mid)).map(t=>({mid:t.mid,
    live:t.sender.track?.readyState==='live',active:!t.sender.getParameters().encodings?.every(e=>e.active===false)}));
  const tracks=pc.getTransceivers().filter(t=>[audioMid,videoMid].includes(t.mid)).map(t=>({mid:t.mid,live:t.receiver.track?.readyState==='live',muted:!!t.receiver.track?.muted}));
  let rms=0;const meter=window.qaMicMeter;if(meter){meter.analyser.getFloatTimeDomainData(meter.buffer);rms=Math.sqrt(meter.buffer.reduce((sum,n)=>sum+n*n,0)/meter.buffer.length);}
  const incoming=rows.filter(s=>s.type==='inbound-rtp'&&[audioMid,videoMid].includes(s.mid)&&(!s.transportId||s.transportId===transport[0].id))
    .map(s=>({id:s.id,role:s.mid===audioMid?'voice':'video',kind:s.kind,bytes:s.bytesReceived||0,frames:s.framesDecoded||0,duration:s.totalSamplesDuration||0}));
  const outgoing=rows.filter(s=>s.type==='outbound-rtp'&&sendMids.includes(s.mid)&&(!s.transportId||s.transportId===transport[0].id))
    .map(s=>({id:s.id,role:s.kind==='video'?'video':'voice',kind:s.kind,bytes:s.bytesSent||0,frames:s.framesEncoded||0}));
  return {generation,pairId:pair?.id,pairBytes:pair?.bytesReceived||0,pairSent:pair?.bytesSent||0,nominated:pair?.nominated===true&&pair?.state==='succeeded',
    local:a?.candidateType,remote:b?.candidateType,protocol:a?.relayProtocol,state:pc.connectionState,ice:pc.iceConnectionState,sdp:pc.signalingState,
    incoming,outgoing,activeSenders,tracks,rms};
}
const hostLanes={audioMid:'3',sendMids:['0','1']},guestLanes={audioMid:'0',videoMid:'1',sendMids:['3']};
async function bounded(operation,label){
  let timer;try{return await Promise.race([operation,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error(label+' timed out')),5000);})]);}
  finally{clearTimeout(timer);}
}
async function bridgeStats(client){return bounded(client.app.evaluate(()=>({bridges:globalThis.qaMediaBridges.map(b=>b.stats()),families:globalThis.qaMediaDatagrams})),'Isolated bridge stats');}
const relaySelected=row=>!!row&&!!row.pairId&&row.generation.split('\0').every(fragment=>fragment.length>=4)&&row.nominated&&
  row.local==='relay'&&row.remote==='relay'&&row.protocol==='tcp'&&row.state==='connected'&&['connected','completed'].includes(row.ice)&&row.sdp==='stable';
function exactDelta(previous,current){
  const empty={voice:0,voiceDuration:0,video:0,frames:0,sendVoice:0,sendVideo:0,encodedFrames:0,transportBytes:0};
  if(!previous||!current||!relaySelected(previous)||!relaySelected(current)||previous.pairId!==current.pairId||previous.generation!==current.generation)return empty;
  // RTP and transport counters must both advance for the same selected pair.
  if(current.pairBytes<=previous.pairBytes)return empty;
  empty.transportBytes=current.pairBytes-previous.pairBytes;
  const rows=(key,receive)=>{
    const old=new Map(previous[key].map(row=>[row.id,row]));
    for(const row of current[key]){
      const before=old.get(row.id);if(!before||before.kind!==row.kind||before.role!==row.role||row.bytes<=before.bytes)continue;
      if(receive){
        if(row.role==='voice'){empty.voice+=row.bytes-before.bytes;empty.voiceDuration+=Math.max(0,row.duration-before.duration);}
        else {empty.video+=row.bytes-before.bytes;empty.frames+=Math.max(0,row.frames-before.frames);}
      }else if(row.role==='voice')empty.sendVoice+=row.bytes-before.bytes;
      else {empty.sendVideo+=row.bytes-before.bytes;empty.encodedFrames+=Math.max(0,row.frames-before.frames);}
    }
  };rows('incoming',true);rows('outgoing',false);return empty;
}
const sumDeltas=(target,delta)=>{for(const key of Object.keys(delta))target[key]=(target[key]||0)+delta[key];};
function familyDifference(before,after){
  const diff={};for(const direction of ['sent','received'])for(const family of ['stun','dtls','rtpFamily','other']){
    const a=before.families?.[direction]?.[family]||{},b=after.families?.[direction]?.[family]||{};
    diff[direction+'-'+family]={packets:(b.packets||0)-(a.packets||0),bytes:(b.bytes||0)-(a.bytes||0)};
  }return {...diff,activeBridges:after.bridges.filter(b=>!b.closed).length,helperSent:after.bridges.reduce((n,b)=>n+b.sent,0)-before.bridges.reduce((n,b)=>n+b.sent,0),
    helperReceived:after.bridges.reduce((n,b)=>n+b.received,0)-before.bridges.reduce((n,b)=>n+b.received,0),helperDropped:after.bridges.reduce((n,b)=>n+b.dropped,0)-before.bridges.reduce((n,b)=>n+b.dropped,0)};
}
async function proveReturnedMedia(host,guest,{budgetMs=30000,beforeBridges=null}={}){
  const started=performance.now(),baseline=beforeBridges||await Promise.all([bridgeStats(host),bridgeStats(guest)]);
  let previous=[null,null],latest=previous,streak=0,firstRelayMs=null,firstMediaMs=null,samples=0;
  const totals=[{},{}];let lastDelta=[{},{}];
  while(performance.now()-started<budgetMs){
    latest=await bounded(Promise.all([host.page.evaluate(exactSample,hostLanes),guest.page.evaluate(exactSample,guestLanes)]),'Isolated fresh RTP sample');samples++;
    if(latest.every(relaySelected)&&firstRelayMs===null)firstRelayMs=Math.round(performance.now()-started);
    lastDelta=latest.map((row,index)=>exactDelta(previous[index],row));lastDelta.forEach((value,i)=>sumDeltas(totals[i],value));
    const [h,g]=lastDelta,voiceProof=(d,row)=>d.voice>0&&d.voiceDuration>0&&row?.rms>.005;
    const actual=voiceProof(h,latest[0])&&voiceProof(g,latest[1])&&g.video>0&&g.frames>0;
    if(actual&&firstMediaMs===null)firstMediaMs=Math.round(performance.now()-started);
    streak=actual?streak+1:0;previous=latest;
    if(streak>=2)break;
    await wait(500);
  }
  const afterBridges=await Promise.all([bridgeStats(host),bridgeStats(guest)]);
  const summary={samples,firstRelayMs,firstMediaMs,proofMs:streak>=2?Math.round(performance.now()-started):null,totals,lastDelta,
    current:latest.map(row=>row?{local:row.local,remote:row.remote,state:row.state,ice:row.ice,sdp:row.sdp,activeSenders:row.activeSenders,receiverTracks:row.tracks,audible:row.rms>.005}:null),
    bridges:afterBridges.map((after,index)=>familyDifference(baseline[index],after))};
  console.log('Relay media evidence',JSON.stringify(summary));
  assert(streak>=2,'No two consecutive fresh voice/video intervals on both real selected relay media paths');
  assert(summary.bridges.every(bridge=>bridge['sent-rtpFamily'].packets>0&&bridge['received-rtpFamily'].packets>0),'Fresh selected relay proof must traverse the actual bounded media lanes');
  return summary;
}

function checkpointState(){
  const ep=window.qaRoomEndpoint,media=window.qaRoomMedia,route=ep?.routeEvidence;
  return {endpoint:!!ep,state:ep?.pc.connectionState,ice:ep?.pc.iceConnectionState,sdp:ep?.pc.signalingState,
    bridgeActive:!!ep?.linkRelayActive,bridgeSelected:!!ep?.bridgeSelected,channel:ep?.channel?.readyState,
    recovery:!!ep?.recovery,outage:ep?.outageAt!==undefined,restarts:ep?.restartCount,
    expected:ep?.recoveryExpected?.size||0,exactRows:route?.last?.snapshot.media.size||0,
    exactGeneration:!!route?.last?.snapshot.generation,exactProgress:route?.progress.size||0,
    currentGeneration:!!ep?.routeSample?.generation,transportProof:!!ep?.recoveryProof,
    directCheckEligible:!!ep?.directCheck?.eligible(),directCheckPhase:ep?.directCheck?.job?.phase||'none',
    upgradeBaseline:ep?.directUpgrade?.recent?.mids.size||0,probes:window.qaPathProbes,
    upgradeControls:window.qaUpgradeControls,partial:!!ep?.mediaPartial,active:!media?.closed};
}
async function showCheckpointState(host,guest,label){
  const diagnostic=await bounded(Promise.all([host.page.evaluate(checkpointState),guest.page.evaluate(checkpointState)]),'Isolated checkpoint state');
  console.log(label,JSON.stringify(diagnostic));
}
module.exports=async(host,guest)=>{
  const upgrade=process.env.LINK_QA_DIRECT_UPGRADE==='1',checkpoint=upgrade||process.env.LINK_QA_DIRECT_CHECK==='1';
  for(const {page,app} of [host,guest]){
    assert(!await app.evaluate(({app})=>app.commandLine.hasSwitch('allow-loopback-in-peer-connection')));
    await page.evaluate(failDirectIce);await page.evaluate(voice.installTestVoice);await page.evaluate(screen);
    if(checkpoint)await page.evaluate(async enabled=>{
      // Only this isolated test opts into the experimental constructor path;
      // shipping RoomMedia instances retain the prior data-only checkpoint.
      const {RoomMedia}=await import('./peer.mjs'),create=RoomMedia.prototype.createEndpoint;
      RoomMedia.prototype.createEndpoint=function(...args){this.directUpgradeEnabled=enabled;const ep=create.apply(this,args);
        window.qaRoomMedia=this;window.qaRoomEndpoint=ep;return ep;};
    },upgrade);
    assert.deepEqual(await page.evaluate(async()=>{
      const s=await window.craftlink.direct({op:'state'});
      return window.craftlink.direct({op:'media-relay-ice',owner:s.me.id,peerId:'host',reason:'retry'});
    }),[]);
  }
  await host.page.click('#dmCall');await guest.page.click('#peerAccept');
  await count(host.page,2);await count(guest.page,2);
  if(await host.page.locator('#micBtn').getAttribute('aria-pressed')==='false')await host.page.click('#micBtn');
  if(await guest.page.locator('#micBtn').getAttribute('aria-pressed')==='false')await guest.page.click('#micBtn');
  // Do not call any media-relay IPC directly: ICE recovery must initiate this.
  await Promise.all([host,guest].map(({page})=>page.waitForFunction(()=>window.qaPC?.connectionState==='connected',null,{timeout:90000})));
  await Promise.all([voice(host.page,'3'),voice(guest.page,'0')]);
  await host.page.click('#shareBtn');await host.page.click('#screenTabBtn');
  await host.page.locator('#sourcesGrid button').first().click();
  if(await host.page.locator('#withSystemAudio').isEnabled())await host.page.uncheck('#withSystemAudio');
  await host.page.click('#startShare');
  await guest.page.locator('.voice-tile[data-slot="0"] .tile-watch').click();
  await guest.page.waitForFunction(()=>document.querySelector('#remoteVideo')?.videoWidth>0,null,{timeout:40000});
  const before=await guest.page.evaluate(sample);await wait(1800);const after=await guest.page.evaluate(sample);
  assert.equal(after.local,'relay');assert.equal(after.remote,'relay');assert.equal(after.protocol,'tcp');
  assert(after.audio>before.audio&&after.video>before.video&&after.frames>before.frames);
  assert.deepEqual(await guest.page.evaluate(()=>window.craftlink.direct({op:'media-relay-ice',owner:'wrong-profile',peerId:'host',reason:'retry'})),[]);
  console.log('PASS LINK media recovery: nominated local and remote relay candidates, bidirectional decoded audio, received video bytes',after.video-before.video,'decoded frames',after.frames-before.frames);
  if(checkpoint)for(const {page} of [host,guest])await page.evaluate(enabled=>{
    window.qaDirectProbeAllowed=true;window.qaDirectUpgradeAllowed=enabled;window.qaDirectMediaAllowed=enabled;
    window.qaOriginalMedia=window.qaPC;
    window.qaIncomingTracks=window.qaPC.getTransceivers().map(t=>t.receiver.track);
  },upgrade);
  if(checkpoint)try{
    // Do not race a real initial ICE recovery with an independent route
    // probe. A received frame alone need not mean its current generation's
    // route proof already settled.
    await Promise.all([host,guest].map(({page})=>page.waitForFunction(enabled=>{
      const ep=window.qaRoomEndpoint;return !!ep?.directCheck?.eligible()&&(!enabled||!!ep.directUpgrade?.recent?.mids.size);
    },upgrade,{timeout:15000})));
  }catch(error){await showCheckpointState(host,guest,'Checkpoint eligibility timeout');throw error;}
  if(upgrade){await host.page.evaluate(beginContinuity,'3');await guest.page.evaluate(beginContinuity,'0');}
  // Both clients observe unrelated VPN-like adapter changes while their
  // authenticated LINK path remains live. The active bridge must stay usable.
  for(let i=0;i<3;i++){
    await Promise.all([host,guest].map(({app})=>app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents
      .send('craftlink:event',{type:'network-route-changed',added:1,removed:0,changed:0}))));await wait(400);
  }
  await wait(4500);
  if(checkpoint){
    try{for(const {page} of [host,guest]){
      await page.waitForFunction(()=>window.qaPathProbes.length===1&&window.qaPathProbes[0].closed&&window.qaPathProbes[0].proof&&
        window.qaPathProbes[0].messagesSent>0&&window.qaPathProbes[0].messagesReceived>0,null,{timeout:25000});
    }}catch(error){await showCheckpointState(host,guest,'Independent checkpoint timeout');throw error;}
    console.log('PASS separate direct UDP data path exchanged real messages on both peers and closed without replacing the live media route');
  }
  let observed=await guest.page.evaluate(sample);
  if(upgrade){
    // Both clients use real host-only direct UDP, the same primary PC and
    // media track identities. A native connected state alone is not proof.
    await host.page.waitForFunction(()=>window.qaUpgradeControls.includes('commit'),null,{timeout:35000});
    await guest.page.waitForFunction(()=>window.qaUpgradeControls.includes('done'),null,{timeout:35000});
    const directTypes=['host','srflx','prflx'];
    const oldGuest=await guest.page.evaluate(sample),oldHost=await host.page.evaluate(sample,{audioMid:'3'});
    await wait(1800);observed=await guest.page.evaluate(sample);const h=await host.page.evaluate(sample,{audioMid:'3'});
    for(const result of [observed,h])assert(directTypes.includes(result.local)&&directTypes.includes(result.remote));
    assert.notEqual(observed.generation,after.generation);assert(observed.audio>oldGuest.audio&&observed.video>oldGuest.video&&observed.frames>oldGuest.frames&&h.audio>oldHost.audio);
    for(const {page} of [host,guest])assert(await page.evaluate(()=>window.qaOriginalMedia===window.qaPC&&window.qaIncomingTracks.every((track,index)=>window.qaPC.getTransceivers()[index].receiver.track===track)));
    const guestTiming=await guest.page.evaluate(endContinuity),hostTiming=await host.page.evaluate(endContinuity);
    assert(guestTiming.samples>=3&&hostTiming.samples>=3&&guestTiming.firstSelectedDirectMs>=0&&hostTiming.firstSelectedDirectMs>=0);
    console.log('PASS bilateral direct media upgrade: same primary PC and receiver tracks, received voice bytes',observed.audio-oldGuest.audio,'video frames',observed.frames-oldGuest.frames,'reverse voice bytes',h.audio-oldHost.audio);
    console.log('Direct handoff interval measurements',JSON.stringify({guest:guestTiming,host:{samples:hostTiming.samples,firstSelectedDirectMs:hostTiming.firstSelectedDirectMs,audioGapUpperMs:hostTiming.audioGapUpperMs}}));
    // Simulate a confirmed ICE outage *only* at the app's local event/state
    // boundary. Underlying sockets/OS routes are untouched. Restore the real
    // native state only after the actual retained bridge pair is nominated.
    const beforeBridges=await Promise.all([bridgeStats(host),bridgeStats(guest)]);
    for(const {page} of [host,guest])await page.evaluate(()=>{window.qaDirectMediaAllowed=false;window.qaDirectFailure=true;
      window.qaFailedGeneration=[window.qaPC.localDescription,window.qaPC.remoteDescription].map(desc=>desc?.sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1]?.trim()||'').join('\0');
      window.qaPC.dispatchEvent(new Event('connectionstatechange'));window.qaPC.dispatchEvent(new Event('iceconnectionstatechange'));});
    await proveReturnedMedia(host,guest,{budgetMs:35000,beforeBridges});observed=await guest.page.evaluate(sample);
    try{await Promise.all([host,guest].map(({page})=>page.waitForFunction(()=>{
      const ep=window.qaRoomEndpoint;return ep?.bridgeSelected&&!ep.recovery&&ep.outageAt===undefined&&!ep.returningFromDirect;
    },null,{timeout:10000})));}catch(error){await showCheckpointState(host,guest,'Media proof did not settle product recovery');throw error;}
    console.log('PASS simulated confirmed direct ICE outage returned to actual retained relay nomination and decoded media');
  }else{
    assert.equal(observed.generation,after.generation);assert(observed.audio>after.audio&&observed.frames>after.frames);
    console.log('PASS active LINK fallback remains on the same ICE generation after both clients observe adapter changes');
  }
  for(const {app} of [host,guest])assert.equal(await app.evaluate(()=>globalThis.qaMediaBridges.filter(b=>!b.stats().closed).length),1);
  await guest.page.click('#networkHelpBtn');await guest.page.click('#helpConnectivity');
  const retry=guest.page.locator('#retryMedia');assert.equal(await retry.innerText(),'Резервное подключение');
  await retry.focus();await guest.page.keyboard.press('Enter');await guest.page.keyboard.press('Escape');
  if(upgrade)await proveReturnedMedia(host,guest,{budgetMs:20000});
  await guest.page.waitForFunction(()=>window.qaPC?.connectionState==='connected',null,{timeout:40000});
  await wait(1800);const retried=await guest.page.evaluate(sample);
  if(!upgrade)assert(retried.frames>observed.frames&&retried.audio>observed.audio);
  if(upgrade){assert.equal(retried.local,'relay');assert.equal(retried.remote,'relay');}
  console.log('PASS keyboard fallback action in call diagnostics preserves received voice and video');
  // Drop 1 in 25 datagrams in each direction, without altering any OS route.
  for(const {app} of [host,guest])await app.evaluate(()=>{globalThis.qaMediaLossEvery=25;});
  if(upgrade)await proveReturnedMedia(host,guest,{budgetMs:17000});
  await wait(4200);
  const impaired=await guest.page.evaluate(sample);
  if(!upgrade)assert(impaired.audio>retried.audio&&impaired.frames>retried.frames&&impaired.video>retried.video);
  for(const {app} of [host,guest])assert(await app.evaluate(()=>globalThis.qaMediaLost>0));
  console.log('PASS 4% simulated media datagram loss: received audio bytes',impaired.audio-retried.audio,'decoded video frames',impaired.frames-retried.frames);
  await guest.page.click('#leaveBtn');await count(host.page,1);
  await guest.page.locator('#leaveBtn').waitFor({state:'hidden'});
  await wait(1700);
  for(const {app} of [host,guest])assert(await app.evaluate(()=>globalThis.qaMediaBridges.length>0&&globalThis.qaMediaBridges.every(b=>b.stats().closed)));
  assert.deepEqual(await guest.page.evaluate(async()=>{
    const s=await window.craftlink.direct({op:'state'});
    return window.craftlink.direct({op:'media-relay-ice',owner:s.me.id,peerId:'host',reason:'retry'});
  }),[]);
  console.log('PASS leaving the call releases both local media bridges and revokes credentials');
};
