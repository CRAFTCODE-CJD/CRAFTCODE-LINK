'use strict';
const assert=require('node:assert/strict');
const {setTimeout:wait}=require('node:timers/promises');
const voice=require('./received-voice.cjs');
const {screen}=require('./group-voice-desktop.cjs');
const {addFriend,count}=require('./room-controls-desktop.cjs');

// Keep actual admission, signalling, Opus, DTLS/SRTP and the media forwarding
// graph. Only capture devices and candidate availability are replaced in QA.
// No public STUN, network adapter changes or Chromium loopback permission flags.
function candidates(mode){
  const Native=window.RTCPeerConnection;window.qaConnections=[];
  const config=(value,forced)=>({...value,iceTransportPolicy:forced?'relay':'all',iceServers:forced?
    (value.iceServers||[]).filter(row=>[].concat(row.urls).every(url=>/^turn:127\.0\.0\.1:\d+\?transport=tcp$/.test(url))):[]});
  window.RTCPeerConnection=class extends Native{
    constructor(options){
      const forced=mode==='relay'||mode==='mixed'&&window.qaConnections.length>0;
      super(config(options,forced));this.qaForcedRelay=forced;window.qaConnections.push(this);window.qaPC=this;
    }
    setConfiguration(options){super.setConfiguration(config(options,this.qaForcedRelay));}
  };
}
async function samples(){
  const result=[];
  for(const pc of window.qaConnections||[]){
    const stats=await pc.getStats(),rows=[...stats.values()];
    const pair=stats.get(rows.find(row=>row.type==='transport'&&row.selectedCandidatePairId)?.selectedCandidatePairId);
    const local=stats.get(pair?.localCandidateId),remote=stats.get(pair?.remoteCandidateId);
    result.push({state:pc.connectionState,ice:pc.iceConnectionState,forced:pc.qaForcedRelay,
      local:local?.candidateType,remote:remote?.candidateType,protocol:local?.relayProtocol,
      incoming:rows.filter(row=>row.type==='inbound-rtp').map(row=>({mid:row.mid,kind:row.kind,
        bytes:row.bytesReceived||0,frames:row.framesDecoded||0,seconds:row.totalSamplesDuration||0}))});
  }
  return result;
}
async function decoded(page,mid){
  let previous,last;
  const until=performance.now()+45000;
  while(performance.now()<until){
    const rows=await page.evaluate(samples);last=rows.flatMap(row=>row.incoming).find(row=>row.mid===mid&&row.kind==='video');
    if(last?.frames>0&&previous&&last.frames>previous.frames&&last.bytes>previous.bytes)return {frames:last.frames-previous.frames,bytes:last.bytes-previous.bytes};
    if(last?.frames>0)previous=last;await wait(250);
  }
  throw Error('No increasing decoded room video on mid '+mid+': '+JSON.stringify(last));
}
const contact=(page,name)=>page.locator('#workspaceContacts .contact-card').filter({has:page.getByText(name,{exact:true})});
async function microphone(page){if(await page.locator('#micBtn').getAttribute('aria-pressed')==='false')await page.click('#micBtn');}
async function share(page){
  await page.click('#shareBtn');await page.click('#screenTabBtn');await page.locator('#sourcesGrid button').first().click();
  if(await page.locator('#withSystemAudio').isEnabled())await page.uncheck('#withSystemAudio');await page.click('#startShare');
}

module.exports=async({a,b,open,create})=>{
  const c=await open('vera');await create(c,'Вера');await addFriend(a,c,'Вера');
  const everyone=[a,b,c];
  for(const [client,mode] of [[a,'mixed'],[b,'direct'],[c,'relay']]){
    assert(!await client.app.evaluate(({app})=>app.commandLine.hasSwitch('allow-loopback-in-peer-connection')));
    await client.page.evaluate(candidates,mode);await client.page.evaluate(voice.installTestVoice);await client.page.evaluate(screen);
  }
  try{
    await a.page.click('#navFriends');await contact(a.page,'Борис').getByRole('button',{name:'Позвонить',exact:true}).click();
    await b.page.click('#peerAccept');await count(a.page,2);await count(b.page,2);
    await microphone(a.page);await microphone(b.page);
    await b.page.waitForFunction(()=>window.qaPC?.connectionState==='connected',null,{timeout:45000});
    await voice(b.page,'0');await voice(a.page,'3');
    const initial=(await b.page.evaluate(samples))[0];
    assert(initial.local&&initial.remote&&initial.local!=='relay'&&initial.remote!=='relay','first guest must have a real direct candidate pair');
    console.log('PASS ordinary LINK room: first participant uses a nominated direct pair and bidirectional decoded audio');
    await a.page.click('#navFriends');await contact(a.page,'Вера').getByRole('button',{name:'Пригласить',exact:true}).click();
    await c.page.click('#peerAccept');await Promise.all(everyone.map(client=>count(client.page,3)));
    await microphone(c.page);
    await c.page.waitForFunction(()=>window.qaPC?.connectionState==='connected',null,{timeout:90000});
    const relay=(await c.page.evaluate(samples))[0];
    assert.equal(relay.local,'relay');assert.equal(relay.remote,'relay');assert.equal(relay.protocol,'tcp');
    const direct=(await b.page.evaluate(samples))[0];assert.notEqual(direct.local,'relay');assert.notEqual(direct.remote,'relay');
    // The host owns slot0, first guest slot1 and third participant slot2. These
    // are the other guest's receivers, not merely the host's microphone.
    const bFromC=await voice(b.page,'6'),cFromB=await voice(c.page,'3'),cFromHost=await voice(c.page,'0');
    console.log('PASS mixed direct/relay room: guest-to-guest decoded voice forwarded both ways',{
      relayToDirectBytes:bFromC[1].bytes-bFromC[0].bytes,directToRelayBytes:cFromB[1].bytes-cFromB[0].bytes,
      hostToRelayBytes:cFromHost[1].bytes-cFromHost[0].bytes});
    await share(b.page);await c.page.locator('.voice-tile[data-slot="1"] .tile-watch').click();const directScreen=await decoded(c.page,'4');
    console.log('PASS direct guest screen forwarded through the host and decoded by the relay guest',directScreen);
    await share(c.page);await b.page.locator('.voice-tile[data-slot="2"] .tile-watch').click();const relayScreen=await decoded(b.page,'7');
    console.log('PASS relay guest screen forwarded through the host and decoded by the direct guest',relayScreen);
    assert.equal(await b.app.evaluate(()=>globalThis.qaMediaBridges.length),0,'direct guest must not silently use the fallback');
    for(const client of [a,c])assert(await client.app.evaluate(()=>globalThis.qaMediaBridges.some(bridge=>!bridge.stats().closed)));
    await c.page.click('#networkHelpBtn');await c.page.click('#helpConnectivity');await c.page.click('#technicalReport summary');
    await c.page.waitForFunction(()=>document.querySelector('#mediaDiagnostics')?.textContent.includes('Маршрут LINK'),null,{timeout:10000});
    const report=await c.page.locator('#mediaDiagnostics').innerText();
    assert.match(report,/Маршрут LINK/);
    assert(!/198\.18\.0\.[12]|127\.0\.0\.1|credential|password|turn:/i.test(report),'technical report must not expose bridge addresses or credentials');
    await c.page.keyboard.press('Escape');
    console.log('PASS technical call report names the LINK route without local bridge addresses or credentials');
    await c.page.click('#leaveBtn');await count(a.page,2);await count(b.page,2);await wait(1700);
    for(const client of [a,c])assert(await client.app.evaluate(()=>globalThis.qaMediaBridges.every(bridge=>bridge.stats().closed)));
    await voice(b.page,'0');
    console.log('PASS relay participant leaves, its bridges close and the direct participant continues receiving decoded voice');
  }catch(error){
    for(const [label,client] of [['host',a],['direct',b],['relay',c]])console.error('ROOM_QA',label,await client.page.evaluate(samples).catch(()=>[]));
    throw error;
  }
};
