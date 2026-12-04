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
    const routeOnly={added:0,removed:0,changed:0,reason:'route-table'};
    for(let i=0;i<3;i++){await Promise.all([networkChanged(host,routeOnly),networkChanged(guest,routeOnly)]);await wait(400);}
    await wait(4500);
    const routed=await guest.page.evaluate(sample);
    assert.equal(routed.generation,healthy.generation,'healthy media was restarted solely because the route table changed');
    assert.equal(routed.track,healthy.track);
    assert(routed.audio>healthy.audio&&routed.frames>healthy.frames);
    console.log('PASS anonymous route-table-only hints preserve the healthy ICE generation, audio, track and decoded input');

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
  } finally { changed?.close();initial.close(); }
};
