'use strict';
const assert = require('node:assert/strict');
const {setTimeout: wait} = require('node:timers/promises');
const {localNat, useTestNetwork} = require('./nat-fixture.cjs');
const receivedVoice = require('./received-voice.cjs');
const {screen} = require('./group-voice-desktop.cjs');
const {count} = require('./room-controls-desktop.cjs');

// Read Chromium's nominated pair and decoded input. The private DHT carries call
// signaling throughout; retiring the first UDP network changes only the media path.
async function sample() {
  const pc = window.qaPC;
  const stats = await pc.getStats(), rows = [...stats.values()];
  const selected = rows.find(s => s.type === 'transport' && s.selectedCandidatePairId);
  const pair = stats.get(selected?.selectedCandidatePairId);
  const voice = rows.find(s => s.type === 'inbound-rtp' && s.mid === '0');
  const video = rows.find(s => s.type === 'inbound-rtp' && s.mid === '1');
  return {
    publicPort: stats.get(pair?.remoteCandidateId)?.port,
    generation: pc.localDescription?.sdp.match(/^a=ice-ufrag:(.+)$/m)?.[1].trim(),
    audio: voice?.bytesReceived || 0, frames: video?.framesDecoded || 0,
    state:pc.connectionState,ice:pc.iceConnectionState,sdp:pc.signalingState,
    track: document.querySelector('#remoteVideo').srcObject?.getVideoTracks()[0]?.id
  };
}
function networkChanged(client,change={added:1,removed:0,changed:0}) {
  return client.app.evaluate(({BrowserWindow},details) => BrowserWindow.getAllWindows()[0].webContents
    .send('craftlink:event', {type:'network-route-changed',...details}),change);
}
async function until(read,timeout,message){
  const end=Date.now()+timeout;
  while(Date.now()<end){const result=await read();if(result)return result;await wait(250);}
  throw Error(message);
}
async function nativeRouteHint(client){
  return client.app.evaluate(()=>{
    const s=globalThis.qaControlService,room=s.roomInfo(),peer=room.role==='host'?room.peers.find(p=>p.id!==room.selfId)?.id:room.hostId;
    const scope=s.roomControlRoute(peer);
    if(!scope)throw Error('Missing fixture control route');
    globalThis.qaOriginalControl={room:scope.room,wire:scope.wire,link:scope.link,seen:scope.link.lastSeen};
    globalThis.qaNativeRouteHints++;
    return {revision:s.routeEventRevision||0,consumed:globalThis.qaNativeRouteConsumed};
  });
}
async function healthyControlAfter(client,before){
  return until(()=>client.app.evaluate((_,expected)=>{
    const s=globalThis.qaControlService,room=s.roomInfo(),peer=room?.role==='host'?room.peers.find(p=>p.id!==room.selfId)?.id:room?.hostId;
    const scope=s.roomControlRoute(peer),original=globalThis.qaOriginalControl;
    if(globalThis.qaNativeRouteConsumed<=expected.consumed||s.routeEventRevision<=expected.revision||s.lastRouteChangeReason!=='route-table')return false;
    if(!scope||scope.room!==original.room||scope.wire!==original.wire||scope.link!==original.link)throw Error('Healthy room control route was replaced');
    return scope.link.lastSeen>original.seen;
  },before),20000,'Native route-only hint was not followed by authenticated contact progress');
}

async function controlRejoin(host,guest){
  // Both ends continue to use actual signed Noise links over the fixture's
  // private DHT and the product's nested TLS room. Only writes to the former
  // connection are suppressed. Model its elapsed idle deadline without
  // closing any socket or changing the OS; the alternate route must be a
  // fresh independently authenticated connection to the exact same device.
  await guest.page.bringToFront();
  await guest.page.evaluate(()=>{window.qaOldControlPC=window.qaPC;});
  try{
    for(const client of [host,guest])await client.app.evaluate(()=>{
    const s=globalThis.qaControlService,room=s.roomInfo(),peer=room.role==='host'?room.peers.find(p=>p.id!==room.selfId)?.id:room.hostId;
    const scope=s.roomControlRoute(peer);if(!scope||scope.link.route!=='dht')throw Error('Expected fixture DHT control route');
    globalThis.qaStalledControl={...scope,write:scope.link.socket.write};
    // Remove only idle duplicate connections inside these synthetic profiles
    // so the normal recovery must authenticate a new path, not just reuse a
    // second connection that happened to have existed before the fault.
    for(const same of s.linksTo(scope.link.card.id))if(same!==scope.link&&same.card.device===scope.link.card.device&&!same.wire)same.socket.destroy();
    scope.link.socket.write=()=>true;
    });
    for(const client of [host,guest])await until(()=>client.app.evaluate(()=>{
    const s=globalThis.qaControlService,old=globalThis.qaStalledControl;
    const same=s.linksTo(old.link.card.id).filter(link=>link.card.device===old.link.card.device);
    return same.length===1&&same[0]===old.link&&!s.network.dialing.has(old.link.card.device);
    }),5000,'Could not isolate one stale fixture control path');
    const started=Date.now();
    for(const client of [host,guest])await client.app.evaluate(()=>{
    const previous=globalThis.qaStalledControl;
    previous.link.lastSeen=performance.now()-26000;
    globalThis.qaNativeRouteHints++;
    });
    await until(()=>guest.app.evaluate(()=>{
      const s=globalThis.qaControlService,room=s.roomInfo(),old=globalThis.qaStalledControl,scope=s.roomControlRoute(room?.hostId);
      if(!scope||scope.wire===old.wire)return false;
      if(scope.room!==old.room||scope.link===old.link||scope.link.card.device!==old.link.card.device||scope.link.card.id!==old.link.card.id||
         !old.wire.destroyed||old.link.socket.destroyed)throw Error('Invalid authenticated room-control migration');
      return true;
    }),40000,'No alternate same-device room control route after deadline');
    await count(host.page,2);await count(guest.page,2);
    await guest.page.waitForFunction(()=>window.qaPC&&window.qaPC!==window.qaOldControlPC&&window.qaPC.connectionState==='connected',null,{timeout:40000});
    await guest.page.waitForFunction(()=>{
      const video=document.querySelector('#remoteVideo');return video&&!video.hidden&&video.videoWidth>0&&video.srcObject?.getVideoTracks().length;
    },null,{timeout:30000});
    const first=await guest.page.evaluate(sample);
    const progress=await until(async()=>{const current=await guest.page.evaluate(sample);return current.frames>first.frames&&current.audio>first.audio?current:false;},20000,
      'Room returned but resumed decoded media not confirmed');
    await guest.page.evaluate(()=>{window.qaConnections=[window.qaPC];});await receivedVoice(guest.page,'0');
    console.log('PASS stale control wire retired only after actual same-device alternate authentication, nested TLS room rejoined in',Date.now()-started,
      'ms including media verification; resumed audio bytes',progress.audio-first.audio,'decoded frames',progress.frames-first.frames,
      'previous screen restored automatically',true);
  }finally{
    for(const client of [host,guest])await client.app.evaluate(()=>{
      const old=globalThis.qaStalledControl;
      if(old&&!old.link.socket.destroyed)old.link.socket.write=old.write;
      delete globalThis.qaStalledControl;
    });
  }
}
module.exports = async (host, guest) => {
  const initial = await localNat();
  let changed;
  try {
    changed = await localNat();
    for (const {page} of [host,guest]) {
      await page.evaluate(useTestNetwork, {port:initial.port});
      await page.evaluate(receivedVoice.installTestVoice);
      await page.evaluate(screen);
    }
    await host.page.click('#dmCall');
    await guest.page.click('#peerAccept');
    await count(host.page,2);
    await count(guest.page,2);
    if(await host.page.locator('#micBtn').getAttribute('aria-pressed')==='false')await host.page.click('#micBtn');
    await host.page.click('#shareBtn');
    await host.page.click('#screenTabBtn');
    await host.page.locator('#sourcesGrid button').first().click();
    if(await host.page.locator('#withSystemAudio').isEnabled())await host.page.uncheck('#withSystemAudio');
    await host.page.click('#startShare');
    await guest.page.locator('.voice-tile[data-slot="0"] .tile-watch').click();
    await guest.page.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0);
    await guest.page.evaluate(()=>{window.qaConnections=[window.qaPC];});
    await receivedVoice(guest.page,'0');
    const before = await guest.page.evaluate(sample);
    assert(before.frames>0 && before.audio>0 && before.track && before.generation && before.publicPort);
    assert(initial.stats().forwarded>0);
    // Simulate a burst of unrelated adapter notifications while both clients
    // are still transmitting normally. No OS VPN/firewall changes are made.
    for(let i=0;i<3;i++){await Promise.all([networkChanged(host),networkChanged(guest)]);await wait(400);}
    // Exercise the real discovery-layer notification independently of the
    // main-process interface hint, on the fixture's private HyperDHT node.
    for(const {app} of [host,guest])await app.evaluate(()=>globalThis.qaNetworks.dht.emit('network-change'));
    await wait(4500);
    const healthy = await guest.page.evaluate(sample);
    assert.equal(healthy.generation,before.generation,'a healthy direct call restarted ICE when another adapter appeared');
    assert(healthy.frames>before.frames && healthy.audio>before.audio);
    console.log('PASS working direct-profile route survives simultaneous adapter-event burst with the same ICE generation, voice and decoded frames');

    // A native NotifyRouteChange2 event can occur with unchanged interface
    // bindings (for example a VPN changes only its split-tunnel routes).
    // Exercise the new anonymous event shape without changing real routes.
    const [hostControl,guestControl]=await Promise.all([nativeRouteHint(host),nativeRouteHint(guest)]);
    await Promise.all([healthyControlAfter(host,hostControl),healthyControlAfter(guest,guestControl)]);
    const routed=await guest.page.evaluate(sample);
    assert.equal(routed.generation,healthy.generation,'healthy media was restarted solely because the route table changed');
    assert.equal(routed.track,healthy.track);
    assert(routed.audio>healthy.audio&&routed.frames>healthy.frames);
    console.log('PASS anonymous native route-table-only hints preserve authenticated control wire, healthy ICE generation, audio, track and decoded input');
    if(process.env.LINK_QA_CONTROL_ROUTE_ONLY==='1'){
      await controlRejoin(host,guest);return;
    }

    // Exercise Electron's OS power notification while bindings remain
    // unchanged. This emits the real application's resume event handler only,
    // without suspending the user's computer or touching its network.
    for (const {app} of [host,guest])await app.evaluate(({powerMonitor})=>powerMonitor.emit('resume'));
    await wait(4500);
    const resumed=await guest.page.evaluate(sample);
    assert.equal(resumed.generation,routed.generation,'healthy media was restarted solely because the OS resumed');
    assert(resumed.audio>routed.audio&&resumed.frames>routed.frames);
    console.log('PASS system resume with unchanged bindings preserves the media route and decoded input');

    // A transient interruption during interface settling must not churn ICE
    // if the old mapping starts delivering packets again before probe expiry.
    initial.shape({offline:true});await Promise.all([networkChanged(host),networkChanged(guest)]);
    await wait(900);initial.shape(null);await wait(4500);
    const transient=await guest.page.evaluate(sample);
    assert.equal(transient.generation,healthy.generation,'brief adapter settling restarted healthy ICE');
    assert(transient.audio>healthy.audio&&transient.frames>healthy.frames);
    console.log('PASS brief simulated route interruption recovers without replacing ICE generation');

    // The adapter can be visible and the first probe succeed well before its
    // route actually changes. Retire the mapping 13s after the notification;
    // do not send a second notification at the moment of failure.
    await networkChanged(guest);
    await wait(13000);
    const beforeFailure=await guest.page.evaluate(sample);
    assert.equal(beforeFailure.generation,transient.generation);
    assert(beforeFailure.audio>transient.audio&&beforeFailure.frames>transient.frames);
    for (const {page} of [host,guest])await page.evaluate(port=>{window.qaStunPort=port;},changed.port);
    initial.shape({offline:true});
    const start = Date.now();
    let next, progress;
    while(Date.now()-start<65000){
      const current=await guest.page.evaluate(sample);
      if(current.publicPort && current.publicPort!==before.publicPort && current.generation!==before.generation &&
          changed.stats().forwarded>0){
        if(next && current.frames>next.frames && current.audio>next.audio){progress=current;break;}
        next=current;
      }
      await wait(250);
    }
    assert(progress,'the same call must deliver audio and decoded frames through a new nominated port');
    assert.equal(progress.track,before.track);
    assert(initial.stats().dropped>0);
    const elapsed=Date.now()-start;
    await receivedVoice(guest.page,'0');
    await count(host.page,2);await count(guest.page,2);
    console.log('PASS delayed route break after adapter notification recovered through new mapping after',elapsed,'ms; new audio bytes',
      progress.audio-next.audio,'decoded frames',progress.frames-next.frames,'old mapping dropped packets',initial.stats().dropped);

    // Switch back to the original live route while the call is still open,
    // modelling tunnel removal. Both clients get a removal event.
    initial.shape(null);
    const restoredForwarded=initial.stats().forwarded;
    for(const {page} of [host,guest])await page.evaluate(port=>{window.qaStunPort=port;},initial.port);
    changed.shape({offline:true});const returnedAt=Date.now();
    await Promise.all([networkChanged(host,{added:0,removed:1,changed:0}),networkChanged(guest,{added:0,removed:1,changed:0})]);
    let returned,previous,reportedAt=0;
    const observations=[];
    while(Date.now()-returnedAt<65000){
      const current=await guest.page.evaluate(sample);
      if(Date.now()-reportedAt>=5000){reportedAt=Date.now();observations.push({ms:Date.now()-returnedAt,changedPair:!!current.publicPort&&current.publicPort!==progress.publicPort,
        changedGeneration:current.generation!==progress.generation,voiceDelta:current.audio-progress.audio,frameDelta:current.frames-progress.frames,state:current.state,ice:current.ice,sdp:current.sdp});}
      // ICE can renominate a previously known working pair without changing
      // the SDP generation. Either path is valid if actual media and the
      // restored fixture prove that the same call has recovered.
      if(current.publicPort&&current.publicPort!==progress.publicPort&&initial.stats().forwarded>restoredForwarded){
        if(previous&&current.frames>previous.frames&&current.audio>previous.audio){returned=current;break;}
        previous=current;
      }
      await wait(250);
    }
    if(!returned){
      console.log('Return route observations (anonymized)',JSON.stringify(observations));
      console.log('Fixture delivery counts',JSON.stringify({initial:initial.stats(),changed:changed.stats()}));
      await guest.page.click('#networkHelpBtn');await guest.page.click('#helpConnectivity');await guest.page.click('#technicalReport summary');
      await guest.page.waitForFunction(()=>document.querySelector('#mediaDiagnostics')?.textContent.includes('Хронология связи'),null,{timeout:10000}).catch(()=>{});
      const report=await guest.page.locator('#mediaDiagnostics').innerText();
      // Only pre-sanitized timeline lines; no peer identity or candidate details.
      console.log('Return timeline',report.split('\n').filter(line=>line.startsWith('+')).join('\n'));
    }
    assert(returned,'the direct call must recover when the simulated tunnel is removed');
    assert.equal(returned.track,before.track);await receivedVoice(guest.page,'0');await count(host.page,2);await count(guest.page,2);
    console.log('PASS simulated tunnel removal restores voice and decoded frames after',Date.now()-returnedAt,'ms; ICE generation',returned.generation===progress.generation?'reused':'renewed');
    await guest.page.click('#networkHelpBtn');await guest.page.click('#helpConnectivity');await guest.page.click('#technicalReport summary');
    await guest.page.waitForFunction(()=>document.querySelector('#mediaDiagnostics')?.textContent.includes('Хронология связи'),null,{timeout:10000});
    const report=await guest.page.locator('#mediaDiagnostics').innerText();
    assert.match(report,/Изменились интерфейсы/);assert.match(report,/Система вышла из сна/);assert.match(report,/Мягкое обновление поиска LINK/);
    assert.match(report,/Восстановление медиа начато/);
    assert.doesNotMatch(report,/127\.0\.0\.1|192\.0\.2\.|credential|password|turn:/i);
    console.log('PASS technical report contains bounded anonymized network timeline');
    if(process.env.LINK_QA_CONTROL_ROUTE_REJOIN==='1'){
      await guest.page.click('#closeNetworkDialog');
      await controlRejoin(host,guest);
    }
  } finally { changed?.close();initial.close(); }
};
