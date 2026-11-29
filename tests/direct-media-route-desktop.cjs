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
    track: document.querySelector('#remoteVideo').srcObject?.getVideoTracks()[0]?.id
  };
}
function networkChanged(client) {
  return client.app.evaluate(({BrowserWindow}) => BrowserWindow.getAllWindows()[0].webContents
    .send('craftlink:event', {type:'network-route-changed'}));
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
    await guest.page.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0);
    await guest.page.evaluate(()=>{window.qaConnections=[window.qaPC];});
    await receivedVoice(guest.page,'0');
    const before = await guest.page.evaluate(sample);
    assert(before.frames>0 && before.audio>0 && before.track && before.generation && before.publicPort);
    assert(initial.stats().forwarded>0);
    await networkChanged(guest);
    await wait(4500); // The path probe times out after 3.5s if it did not reach the host.
    const healthy = await guest.page.evaluate(sample);
    assert.equal(healthy.generation,before.generation,'a healthy direct call restarted ICE when another adapter appeared');
    assert(healthy.frames>before.frames && healthy.audio>before.audio);
    console.log('PASS working direct-profile route survives adapter event with the same ICE generation, voice and decoded frames');

    for (const {page} of [host,guest])await page.evaluate(port=>{window.qaStunPort=port;},changed.port);
    initial.shape({offline:true});
    const start = Date.now();
    await networkChanged(guest);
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
    console.log('PASS direct-profile call recovered through a new mapping, after',elapsed,'ms; new audio bytes',
      progress.audio-next.audio,'decoded frames',progress.frames-next.frames,'old mapping dropped packets',initial.stats().dropped);
  } finally { changed?.close();initial.close(); }
};
