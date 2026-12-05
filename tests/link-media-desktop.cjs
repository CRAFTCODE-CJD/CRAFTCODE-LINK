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
        if(pair?.state==='succeeded'&&pair.nominated&&pair.bytesReceived>0&&a?.candidateType==='relay'&&b?.candidateType==='relay'){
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
module.exports=async(host,guest)=>{
  const upgrade=process.env.LINK_QA_DIRECT_UPGRADE==='1',checkpoint=upgrade||process.env.LINK_QA_DIRECT_CHECK==='1';
  for(const {page,app} of [host,guest]){
    assert(!await app.evaluate(({app})=>app.commandLine.hasSwitch('allow-loopback-in-peer-connection')));
    await page.evaluate(failDirectIce);await page.evaluate(voice.installTestVoice);await page.evaluate(screen);
    if(upgrade)await page.evaluate(async()=>{
      // Only this isolated test opts into the experimental constructor path;
      // shipping RoomMedia instances retain the prior data-only checkpoint.
      const {RoomMedia}=await import('./peer.mjs'),create=RoomMedia.prototype.createEndpoint;
      RoomMedia.prototype.createEndpoint=function(...args){this.directUpgradeEnabled=true;return create.apply(this,args);};
    });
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
  if(upgrade){await host.page.evaluate(beginContinuity,'3');await guest.page.evaluate(beginContinuity,'0');}
  // Both clients observe unrelated VPN-like adapter changes while their
  // authenticated LINK path remains live. The active bridge must stay usable.
  for(let i=0;i<3;i++){
    await Promise.all([host,guest].map(({app})=>app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].webContents
      .send('craftlink:event',{type:'network-route-changed',added:1,removed:0,changed:0}))));await wait(400);
  }
  await wait(4500);
  if(checkpoint){
    for(const {page} of [host,guest]){
      await page.waitForFunction(()=>window.qaPathProbes.length===1&&window.qaPathProbes[0].closed&&window.qaPathProbes[0].proof&&
        window.qaPathProbes[0].messagesSent>0&&window.qaPathProbes[0].messagesReceived>0,null,{timeout:25000});
    }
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
    for(const {page} of [host,guest])await page.evaluate(()=>{window.qaDirectMediaAllowed=false;window.qaDirectFailure=true;
      window.qaPC.dispatchEvent(new Event('connectionstatechange'));window.qaPC.dispatchEvent(new Event('iceconnectionstatechange'));});
    await Promise.all([host,guest].map(({page})=>page.waitForFunction(async()=>{
      if(window.qaDirectFailure)return false;
      const report=await window.qaPC.getStats(),pair=report.get([...report.values()].find(s=>s.type==='transport'&&s.selectedCandidatePairId)?.selectedCandidatePairId);
      return window.qaPC.connectionState==='connected'&&report.get(pair?.localCandidateId)?.candidateType==='relay'&&report.get(pair?.remoteCandidateId)?.candidateType==='relay';
    },null,{timeout:40000})));
    const returned=await guest.page.evaluate(sample);await wait(1800);observed=await guest.page.evaluate(sample);
    assert(observed.audio>returned.audio&&observed.frames>returned.frames&&observed.local==='relay'&&observed.remote==='relay');
    console.log('PASS simulated confirmed direct ICE outage returned to actual retained relay nomination and decoded media');
  }else{
    assert.equal(observed.generation,after.generation);assert(observed.audio>after.audio&&observed.frames>after.frames);
    console.log('PASS active LINK fallback remains on the same ICE generation after both clients observe adapter changes');
  }
  for(const {app} of [host,guest])assert.equal(await app.evaluate(()=>globalThis.qaMediaBridges.filter(b=>!b.stats().closed).length),1);
  await guest.page.click('#networkHelpBtn');await guest.page.click('#helpConnectivity');
  const retry=guest.page.locator('#retryMedia');assert.equal(await retry.innerText(),'Резервное подключение');
  await retry.focus();await guest.page.keyboard.press('Enter');await guest.page.keyboard.press('Escape');
  await guest.page.waitForFunction(()=>window.qaPC?.connectionState==='connected',null,{timeout:40000});
  await wait(1800);const retried=await guest.page.evaluate(sample);
  assert(retried.frames>observed.frames&&retried.audio>observed.audio);
  if(upgrade){assert.equal(retried.local,'relay');assert.equal(retried.remote,'relay');}
  console.log('PASS keyboard fallback action in call diagnostics preserves received voice and video');
  // Drop 1 in 25 datagrams in each direction, without altering any OS route.
  for(const {app} of [host,guest])await app.evaluate(()=>{globalThis.qaMediaLossEvery=25;});
  await wait(4200);
  const impaired=await guest.page.evaluate(sample);
  assert(impaired.audio>retried.audio&&impaired.frames>retried.frames&&impaired.video>retried.video);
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
