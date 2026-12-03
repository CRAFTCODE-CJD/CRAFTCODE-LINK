'use strict';
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const receivedVoice=require('./received-voice.cjs');
const {screen}=require('./group-voice-desktop.cjs');
const {count}=require('./room-controls-desktop.cjs');

// Simulate an endpoint whose network only permits TURN/TCP. No Windows firewall
// or real adapters change. Candidates cannot select a local host or direct path.
function tcpOnly(){
  const Original=window.RTCPeerConnection;
  window.RTCPeerConnection=class extends Original{
    constructor(config){
      super({...config,iceTransportPolicy:'relay',iceServers:config.iceServers.filter(s=>/^turn:.*\?transport=tcp$/.test(s.urls))});
      window.qaPC=this;
    }
    setConfiguration(config){super.setConfiguration({...config,iceTransportPolicy:'relay',iceServers:config.iceServers.filter(s=>/^turn:.*\?transport=tcp$/.test(s.urls))});}
  };
}
async function sample(){
  const stats=await window.qaPC.getStats(),rows=[...stats.values()];
  const pair=stats.get(rows.find(r=>r.type==='transport'&&r.selectedCandidatePairId)?.selectedCandidatePairId);
  const candidate=stats.get(pair?.localCandidateId);
  const voice=rows.find(r=>r.type==='inbound-rtp'&&r.mid==='0'),video=rows.find(r=>r.type==='inbound-rtp'&&r.mid==='1');
  return {candidate:candidate?.candidateType,protocol:candidate?.relayProtocol,
    audio:voice?.bytesReceived||0,frames:video?.framesDecoded||0};
}
module.exports=async(host,guest)=>{
  for(const {page} of [host,guest]){
    await page.evaluate(tcpOnly);await page.evaluate(receivedVoice.installTestVoice);await page.evaluate(screen);
    const result=await page.evaluate(async()=>{const s=await window.craftlink.direct({op:'state'});return window.craftlink.direct({op:'relay-ice',owner:s.me.id});});
    assert.deepEqual(result,[],'TURN credentials must not be issued before entering a call');
  }
  await host.page.click('#dmCall');await guest.page.click('#peerAccept');
  await count(host.page,2);await count(guest.page,2);
  if(await host.page.locator('#micBtn').getAttribute('aria-pressed')==='false')await host.page.click('#micBtn');
  await host.page.click('#shareBtn');await host.page.click('#screenTabBtn');
  await host.page.locator('#sourcesGrid button').first().click();
  if(await host.page.locator('#withSystemAudio').isEnabled())await host.page.uncheck('#withSystemAudio');
  await host.page.click('#startShare');
  await guest.page.locator('.voice-tile[data-slot="0"] .tile-watch').click();
  await guest.page.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0);
  await guest.page.evaluate(()=>{window.qaConnections=[window.qaPC];});await receivedVoice(guest.page,'0');
  const before=await guest.page.evaluate(sample);await wait(1200);const after=await guest.page.evaluate(sample);
  assert.equal(after.candidate,'relay');assert.equal(after.protocol,'tcp');
  assert(after.audio>before.audio);assert(after.frames>before.frames);
  for(const {page,app} of [host,guest]){
    assert(await app.evaluate(()=>globalThis.qaTurnRequests>0),'renderer must obtain TURN through guarded main IPC');
    assert.deepEqual(await page.evaluate(()=>window.craftlink.direct({op:'relay-ice',owner:'different-profile'})),[]);
  }
  console.log('PASS automatic TURN: two isolated LINK clients, no manual settings, TCP relay nominated, received audio bytes',after.audio-before.audio,'decoded video frames',after.frames-before.frames);
};
