'use strict';
// A single private loopback DHT, three separately launched Electron profiles.
// Only the synthetic game may be selected by the isolated source picker.
const assert=require('node:assert/strict');
const {addFriend,count}=require('./room-controls-desktop.cjs');
const {game}=require('./play-windows.cjs');
const {localNat,useTestNetwork}=require('./nat-fixture.cjs');
const streamMode=process.env.LINK_QA_PLAY_FHD==='1'?'1080p60':'1440p60';
const routeTest=process.env.LINK_QA_PLAY_TRIO_ROUTE==='1';
const pairFirst=process.env.LINK_QA_PLAY_PAIR_FIRST==='1';
const {setTimeout:wait}=require('node:timers/promises');
const fs=require('node:fs/promises'),path=require('node:path');
async function snapshot(page,name){
  if(process.env.LINK_UI_QA_IMAGES!=='1')return;
  const dir=path.resolve(__dirname,'../out/design/trio-verified');
  await fs.mkdir(dir,{recursive:true});
  assert.equal(await fs.realpath(dir),dir);
  await page.locator('#playDialog').screenshot({animations:'disabled',path:path.join(dir,name+'.png')});
}

const names=['Алиса','Борис','Вера'];
const friend=(page,name)=>page.locator('#workspaceContacts .contact-card[data-online="true"]').filter({has:page.getByText(name,{exact:true})});
const action=(page,name)=>page.locator('[data-action="'+name+'"]');

function instrument(mappedPort){
  const qaConfiguration=options=>({...options,iceServers:mappedPort&&window.initialCall?[{urls:'stun:127.0.0.1:'+mappedPort}]:[]});
  const Base=window.RTCPeerConnection;
  window.qaConnections=[];window.qaLanes=[];
  window.RTCPeerConnection=class extends Base{
    constructor(options){
      super(qaConfiguration(options));
      window.qaConnections.push(this);
      this.addEventListener('datachannel',({channel})=>window.qaLanes.push({pc:this,channel}));
    }
    createDataChannel(...args){
      const channel=super.createDataChannel(...args);
      window.qaLanes.push({pc:this,channel});
      return channel;
    }
    setConfiguration(options){super.setConfiguration(qaConfiguration(options));}
  };
  const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
  window.gameMarker=()=>{
    const video=document.querySelector('#remoteVideo');
    if(!video.videoWidth||video.readyState<2||video.hidden)return -1;
    ctx.drawImage(video,0,0,100,60);
    for(let i=0;i<5;i++)if(ctx.getImageData(11+19*i,30,1,1).data[1]>135)return i;
    return -1;
  };
  window.qaExtra=()=>window.qaConnections.filter(pc=>!window.initialCall.includes(pc));
  window.qaDirectStats=async()=>{
    const video=document.querySelector('#remoteVideo');
    const pc=window.qaExtra().find(pc=>pc.connectionState==='connected');
    if(!pc||video.dataset.playDirect!=='true')return null;
    const inbound=pc.getTransceivers().find(tx=>tx.receiver?.track?.kind==='video')?.receiver;
    if(!inbound||!video.srcObject?.getVideoTracks().includes(inbound.track))return null;
    const stats=await pc.getStats();
    const row=[...stats.values()].find(s=>s.type==='inbound-rtp'&&s.kind==='video'&&s.framesDecoded>0);
    return row?{bytes:row.bytesReceived,frames:row.framesDecoded,width:row.frameWidth,height:row.frameHeight}:null;
  };
  // Record only state transitions in the demo room, without identifiers or payloads.
  window.qaTrace=[];
  const video=document.querySelector('#remoteVideo');
  const log=(event,detail)=>{
    const track=video.srcObject?.getVideoTracks()[0];
    const state=[event,detail,video.dataset.playDirect==='true'?'direct':'room',video.videoWidth,video.videoHeight,
      video.hidden?'hidden':video.paused?'paused':video.readyState,track?.muted?'muted':track?.readyState];
    if(JSON.stringify(state)===JSON.stringify(window.qaTrace.at(-1)?.slice(1)))return;
    window.qaTrace.push([Math.round(performance.now()),...state]);
    if(window.qaTrace.length>20)window.qaTrace.shift();
  };
  window.craftlink.onEvent(({type,snapshot})=>{
    if(type==='play-status'&&snapshot)log('session',[snapshot.game?.phase,snapshot.reason,...snapshot.peers.map(p=>[p.phase,p.cause])]);
  });
  for(const name of ['playing','pause','waiting','resize','emptied','ended','error'])video.addEventListener(name,()=>log(name));
  new MutationObserver(()=>log('render')).observe(video,{attributes:true,attributeFilter:['hidden','data-play-direct']});
  window.qaMicAttempts=0;
  navigator.mediaDevices.getUserMedia=async()=>{
    window.qaMicAttempts++;
    throw new DOMException('No capture in isolated QA','NotAllowedError');
  };
}
async function intact(page){
  await count(page,3);
  assert(await page.evaluate(()=>window.initialCall.every(pc=>pc.connectionState==='connected')));
  assert.equal(await page.evaluate(()=>window.qaMicAttempts),0);
}
async function enter(a,b,c,mappedPort){
  const all=[a,b,c];
  await addFriend(a,c,'Вера');await addFriend(b,c,'Вера');
  await Promise.all(all.map(async(client,index)=>{
    const {page}=client;
    await page.evaluate(instrument,mappedPort);
    await page.click('#navFriends');
    for(const name of names.filter((_,i)=>i!==index)){
      const row=friend(page,name);
      await row.waitFor({timeout:45000});
      assert(await row.getByRole('button',{name:'Позвонить',exact:true}).isEnabled());
    }
    assert.equal(await page.locator('#workspaceContacts .contact-card[data-online="true"]').count(),2);
  }));
  console.log('PASS | all three profiles are mutual friends and each sees two online contacts');
  if(process.env.LINK_QA_PLAY_QHD==='1'){
    await b.page.click('#settingsBtn');await b.page.click('[data-pane=stream]');
    await b.page.selectOption('#qualitySelect',streamMode);
    await b.page.click('#closeSettingsDialog');
  }
  await friend(a.page,'Борис').getByRole('button',{name:'Позвонить',exact:true}).click();
  await b.page.click('#peerAccept');await Promise.all([count(a.page,2),count(b.page,2)]);
  await b.page.waitForFunction(()=>window.qaConnections.some(pc=>pc.connectionState==='connected'));
  await a.page.click('#navFriends');
  await friend(a.page,'Вера').getByRole('button',{name:'Пригласить',exact:true}).click();
  await c.page.click('#peerAccept');
  await Promise.all(all.map(async({page},index)=>{
    await count(page,3);
    await page.click('#navRoom');
    for(const [slot,name] of names.entries()){
      await page.locator('.voice-tile[data-slot="'+slot+'"] .voice-name').filter({hasText:name}).waitFor();
    }
    await page.waitForFunction(total=>window.qaConnections.filter(pc=>pc.connectionState==='connected').length===total,index===0?2:1);
    await page.evaluate(()=>{window.initialCall=window.qaConnections.filter(pc=>pc.connectionState==='connected');});
    await intact(page);
  }));
  console.log('PASS | creator Alice and guests Boris and Vera see all three room cards, connected WebRTC, no microphone started');
}
async function handoff(a,b,c){
  await b.page.click('#playBtn');
  await action(b.page,'gamePropose').click();
  await a.page.click('#playBtn');
  await action(a.page,'gameApprove').waitFor();
  assert(await b.page.isHidden('#playChoose'));
  await action(a.page,'gameApprove').click();
  await a.page.waitForSelector('#playSeatLobby:visible');
  await b.page.waitForSelector('#playChoose:visible');
  await c.page.click('#playBtn');
  await c.page.locator('#playHosting').getByText('Только просмотр',{exact:true}).waitFor();
  assert(await c.page.isHidden('#playChoose'));
  assert(await b.page.isHidden('#playGrant'));
  for(const client of [a,b,c])await intact(client.page);
  await a.page.click('#playClose');
  console.log('PASS | Boris offers a game and Alice delegates hosting, Vera remains a spectator without a turn');
}
async function shareGame(b,c,fixture){
  fixture.child.stdin.write('restore\n');await fixture.expect(/^restored$/);
  await b.app.evaluate((_,id)=>globalThis.gameWindow=id,fixture.target);
  const host=b.page,viewer=c.page;
  await host.click('#playChoose');
  const source=host.locator('#sourcesGrid .source-card:enabled');
  await source.waitFor();assert.equal(await source.count(),1);
  await source.click();
  if(await host.isEnabled('#withSystemAudio'))await host.uncheck('#withSystemAudio');
  await host.click('#startShare');
  await viewer.click('#playClose');
  await viewer.click('.voice-tile[data-slot="1"] .tile-watch');
  await viewer.waitForFunction(()=>window.gameMarker()===1);
  await viewer.keyboard.press('ArrowRight');await wait(180);
  assert.deepEqual(fixture.messages,[]);
  assert.equal(await viewer.isVisible('#playSurface'),false);
  assert((await b.app.evaluate(()=>globalThis.wgcMetrics?.frames))>0);
  if(pairFirst){
    const first=await decoded(viewer);
    await viewer.click('#playBtn');
    await viewer.waitForSelector('#playAsk:visible');
    console.log('PASS | first direct view without input',first);
    return first;
  }
  assert.equal(await viewer.evaluate(()=>document.querySelector('#remoteVideo').dataset.playDirect==='true'),false);
  const initial=await viewer.evaluate(async()=>{
    const report=await window.initialCall[0].getStats();
    const stream=[...report.values()].find(s=>s.type==='inbound-rtp'&&s.kind==='video'&&s.framesDecoded>0);
    return {bytes:stream?.bytesReceived,frames:stream?.framesDecoded};
  });
  assert(initial.bytes>0&&initial.frames>0);
  if(process.env.LINK_QA_PLAY_BUFFER==='1'){
    // Inspect the actual WebRTC receivers, not just the value in the menu.
    await viewer.locator('#watchBuffer').selectOption('2000');
    await viewer.waitForFunction(()=>window.initialCall[0].getTransceivers()[5].receiver.jitterBufferTarget===2000);
    console.log('PASS | selected two seconds for ordinary screen viewing');
  }
  console.log('PASS | Vera sees the relayed Win32 game, no input permitted',initial);
}
// Poll from the controller. An async renderer predicate can yield a truthy
// Promise before its getStats() result contains any decoded frames.
async function decoded(page,prev={frames:0,bytes:0}){
  for(let turn=0;turn<90;turn++){
    const row=await page.evaluate(()=>window.qaDirectStats());
    if(row&&row.frames>prev.frames&&row.bytes>prev.bytes)return row;
    await wait(100);
  }
  const summary=await page.evaluate(async()=>{
    const video=document.querySelector('#remoteVideo'),pc=window.qaExtra().find(p=>p.connectionState==='connected');
    const tracks=pc?.getTransceivers().map(tx=>tx.receiver.track)||[];
    const report=pc&&await pc.getStats();
    return {selected:video.dataset.playDirect==='true',activeTracks:tracks.length,
      matched:video.srcObject?.getVideoTracks().some(track=>tracks.includes(track)),muted:tracks.map(t=>t.muted),
      size:[video.videoWidth,video.videoHeight],
      counters:report&&[...report.values()].filter(r=>r.type==='inbound-rtp').map(r=>[r.bytesReceived,r.framesDecoded])};
  });
  throw Error('No direct video progress: '+JSON.stringify(summary));
}
async function connectPair(a,b,c,fixture){
  const host=b.page,viewer=c.page;
  if(await viewer.isHidden('#playDialog'))await viewer.click('#playBtn');
  await viewer.click('[data-pair="request"]');
  if(await host.isHidden('#playDialog'))await host.click('#playBtn');
  await host.waitForSelector('[data-pair="accept"]:enabled');
  assert.equal(await viewer.isVisible('#playSurface'),false);
  for(const page of [host,viewer]){
    assert.equal(await page.evaluate(()=>window.qaExtra().filter(pc=>pc.connectionState!=='closed').length),0);
  }
  await snapshot(host,'host-incoming');
  await host.click('[data-pair="end"]');
  await viewer.waitForSelector('.play-pair-row[data-phase="declined"]');
  for(const page of [host,viewer]){
    assert.equal(await page.evaluate(()=>window.qaExtra().length),0);
    assert(await page.isHidden('#playSurface'));
    await intact(page);
  }
  console.log('PASS | first direct request explicitly declined, neither guest opened any extra RTC link');
  await viewer.click('[data-pair="request"]');
  await host.click('[data-pair="accept"]');
  await viewer.waitForFunction(()=>document.querySelector('#playAsk:enabled')?.textContent.includes('P2'));
  await viewer.waitForSelector('#playAsk:visible');
  const initial=pairFirst?null:await decoded(viewer);
  for(const [page,direction] of [[host,'sendonly'],[viewer,'recvonly']]){
    const summary=await page.evaluate(()=>{
      const connected=window.qaExtra().filter(pc=>pc.connectionState==='connected');
      const [pc]=connected;
      return {connections:connected.length,directions:pc.getTransceivers().map(t=>t.currentDirection),
        kinds:pc.getTransceivers().map(t=>t.receiver.track.kind),
        ordered:window.qaLanes.filter(r=>r.pc===pc&&r.channel.readyState==='open').map(r=>r.channel.ordered).sort()};
    });
    assert.deepEqual(summary,{connections:1,directions:[direction],kinds:['video'],ordered:[false,true]});
  }
  assert.equal(await a.page.evaluate(()=>window.qaExtra().length),0);
  if(!pairFirst)await viewer.waitForFunction(()=>window.gameMarker()===1);
  if(!pairFirst&&process.env.LINK_QA_PLAY_BUFFER==='1'){
    await viewer.waitForFunction(()=>{
      const tx=window.initialCall[0].getTransceivers();
      return document.querySelector('#watchBufferBox').hidden&&
        tx[4].receiver.jitterBufferTarget===null&&tx[5].receiver.jitterBufferTarget===0;
    },null,{timeout:5500});
    console.log('PASS | direct game released old video and removed the viewer sound buffer');
  }
  assert(await viewer.isHidden('#playSurface'));
  assert.deepEqual(fixture.messages,[]);
  console.log('PASS | Boris and Vera consent to a direct video-only RTC link with two control lanes, Alice stays on the room route',initial);
  return initial;
}
// Isolate a temporary interruption to one existing peer connection. The
// third client still forwards the room video. This fixture owns no input.
async function interruptVideo(a,b,c,fixture,nat){
  const guest=c.page;
  // A pad preference may be countered with keys. A previous selection
  // must not carry over mouse or the optional typing permission.
  const host=b.page;
  await guest.locator('#playMethods label:has(input[value="pad"])').click();
  assert(await guest.isChecked('input[name="seatMethod"][value="pad"]'));
  await guest.click('#playAsk');
  await guest.click('#playClose');
  const req=host.locator('#playRequests .play-seat-person').filter({has:host.getByText('Вера',{exact:true})});
  await req.getByText('P2',{exact:true}).waitFor();
  await host.locator('#playMode label:has(input[value="both"])').click();
  assert(await host.isChecked('#playMode input[value="both"]'));
  await req.locator('button.button').click();
  await host.waitForSelector('#playOfferBtn:enabled');
  assert(await host.isChecked('#playMode input[value="actions"]'));
  assert(await host.isHidden('#playTextRow'));assert(!await host.isChecked('#playText'));
  assert.match(await host.textContent('#playPadHint'),/Геймпад → клавиши/);
  assert.equal(await host.textContent('#playOfferBtn'),'Предложить клавиши · P2');
  await host.click('#playOfferBtn');
  await guest.click('#playReview');
  await guest.waitForSelector('#playAccept:enabled');
  assert.match(await guest.textContent('#playConsent'),/геймпад будет нажимать клавиши/i);
  assert.equal(await guest.inputValue('#playPad'),'');
  assert(await guest.isHidden('#playSurface'));
  await guest.click('#playDecline');
  await host.waitForSelector('#playGrants [data-phase]',{state:'detached'});
  assert.deepEqual(fixture.messages,[]);
  console.log('PASS | pad request to keyboard game, optional keys only, no mouse, no device selected, decline');
  const notify=()=>c.app.evaluate(({BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows().find(w=>w.isFocusable()&&w.webContents.getURL().endsWith('index.html'));
    if(!win)throw Error('Missing isolated guest window');
    win.webContents.send('craftlink:event',{type:'network-route-changed',reason:'route-table',changed:1});
  });
  await b.page.waitForFunction(()=>window.initialCall.every(pc=>pc.getSenders().every(s=>s.track?.kind!=='video')),null,{timeout:8500});
  await guest.evaluate(()=>{
    const [pc]=window.qaExtra();
    window.priorRoute={pc,lanes:window.qaLanes.filter(r=>r.pc===pc),muted:false};
    pc.getTransceivers()[0].receiver.track.addEventListener('mute',()=>{window.priorRoute.muted=true;});
  });
  const healthy=await decoded(guest);
  await notify();await wait(1500);
  const initial=await decoded(guest,healthy);
  assert(await guest.isHidden('#playSurface'));
  const interruptedAt=performance.now(),before=nat.stats();
  nat.shape({offline:true});
  let fallback,muted,received,gap;
  try{
    await notify();
    await guest.waitForFunction(()=>document.querySelector('#remoteVideo').dataset.playDirect!=='true',null,{timeout:3400});
    fallback=Math.round(performance.now()-interruptedAt);
    muted=await guest.evaluate(()=>window.priorRoute.muted);
    fixture.child.stdin.write('advance\n');await fixture.expect(/^advanced 2$/);
    await guest.waitForFunction(()=>{
      const video=document.querySelector('#remoteVideo');
      return video.dataset.playDirect!=='true'&&video.srcObject?.getVideoTracks().includes(
        window.initialCall[0].getTransceivers()[4].receiver.track)&&window.gameMarker()===2;
    },null,{timeout:3600});
    received=Math.round(performance.now()-interruptedAt);
    assert(await guest.isHidden('#playSurface'));
    gap=nat.stats().dropped-before.dropped;
  }finally{nat.shape(null);}
  const resumedAt=performance.now();
  fixture.child.stdin.write('advance\n');await fixture.expect(/^advanced 3$/);
  await guest.waitForFunction(()=>document.querySelector('#remoteVideo').dataset.playDirect==='true'&&window.gameMarker()===3,null,{timeout:12000});
  const end=await decoded(guest,initial),recovered=Math.round(performance.now()-resumedAt);
  assert(gap>0&&end.frames>initial.frames&&end.bytes>initial.bytes);
  assert(await guest.evaluate(()=>{
    const {pc,lanes}=window.priorRoute;
    return window.qaExtra().length===1&&pc===window.qaExtra()[0]&&pc.connectionState==='connected'&&
      lanes.length===2&&lanes.every(({channel})=>channel.readyState==='open');
  }));
  assert(await guest.isHidden('#playSurface'));
  for(const client of [a,b,c])await intact(client.page);
  await b.page.waitForFunction(()=>window.initialCall.every(pc=>pc.getSenders().every(s=>s.track?.kind!=='video')),null,{timeout:8500});
  console.log('PASS | temporary outage, fresh room image, direct image again, same channels',JSON.stringify({
    fallback,muted,received,recovered,dropped:gap,frames:end.frames-initial.frames,bytes:end.bytes-initial.bytes}));
}
async function motion(host,guest,fixture,checkPause){
  const sender=async()=>host.evaluate(async()=>{
    const pc=window.qaExtra().find(p=>p.connectionState==='connected');
    const tx=pc.getSenders().find(s=>s.track?.kind==='video'),settings=tx.track.getSettings();
    const report=await pc.getStats();
    const row=[...report.values()].find(s=>s.type==='outbound-rtp'&&s.kind==='video'&&s.framesEncoded);
    const enc=tx.getParameters().encodings[0],source=report.get(row.mediaSourceId);
    const senderReport=await tx.getStats();
    const pair=senderReport.get(senderReport.get(row.transportId)?.selectedCandidatePairId);
    return {availableKbps:Math.round(pair?.availableOutgoingBitrate/1000),scale:enc.scaleResolutionDownBy,source:[settings.width,settings.height],cap:enc.maxFramerate,bitrateCap:enc.maxBitrate,
      codec:report.get(row.codecId)?.mimeType,sourceFPS:source?.framesPerSecond,
      currentFPS:row.framesPerSecond,limitation:row.qualityLimitationReason,efficient:row.powerEfficientEncoder,
      encodeMs:Math.round(1000*row.totalEncodeTime/row.framesEncoded),queueMs:Math.round(1000*row.totalPacketSendDelay/row.packetsSent)};
  });
  const receiver=async()=>guest.evaluate(async()=>{
    const pc=window.qaExtra().find(p=>p.connectionState==='connected');
    const tracks=document.querySelector('#remoteVideo').srcObject?.getVideoTracks();
    if(!tracks?.includes(pc.getReceivers()[0]?.track)||document.querySelector('#remoteVideo').dataset.playDirect!=='true')return null;
    const report=await pc.getStats();
    const row=[...report.values()].find(s=>s.type==='inbound-rtp'&&s.kind==='video'&&s.framesDecoded>0);
    return {at:row.timestamp,size:[row.frameWidth,row.frameHeight],frames:row.framesDecoded,bytes:row.bytesReceived,
      dropped:row.framesDropped,freezes:row.freezeCount,lost:row.packetsLost,decode:row.totalDecodeTime,
      delay:row.jitterBufferDelay,emitted:row.jitterBufferEmittedCount};
  });
  const stats=(start,last)=>{
    const delta=key=>last[key]-start[key];
    return {size:last.size,seconds:+(delta('at')/1000).toFixed(2),frames:delta('frames'),bytes:delta('bytes'),
      fps:+(1000*delta('frames')/delta('at')).toFixed(2),dropped:delta('dropped'),lost:delta('lost'),
      freezes:delta('freezes'),decodeMs:+(1000*delta('decode')/delta('frames')).toFixed(1),
      bufferMs:+(1000*delta('delay')/delta('emitted')).toFixed(1)};
  };
  await host.waitForFunction(()=>window.initialCall.every(pc=>pc.getSenders().every(s=>s.track?.kind!=='video')),null,{timeout:8500});
  console.log('PASS | Boris stopped encoding a second video for the room while Alice is not watching');
  await wait(4000);
  const tx=await sender();
  console.log('Trio direct '+streamMode+' sender',JSON.stringify(tx));
  assert.deepEqual(tx.source,streamMode==='1080p60'?[1920,1080]:[2560,1440]);
  if(process.env.LINK_QA_PLAY_TRIO_NET==='1')assert(tx.cap>=20&&tx.cap<=60);
  else assert.equal(tx.cap,60);
  const start=await receiver(),samples=[];
  let previous=start;
  for(let i=0;i<8;i++){
    await wait(1000);
    const next=await receiver();
    samples.push([next.size[1],stats(previous,next).fps]);previous=next;
  }
  console.log('Trio direct '+streamMode+' decoded',JSON.stringify({...stats(start,previous),samples}));
  assert(previous.frames>start.frames&&previous.bytes>start.bytes);
  if(checkPause){
    await checkPause();
    previous=await receiver();
  }
  const timings=[],acks=[];
  // The key event and guest video callback use the same local monotonic clock.
  // Stop before pixel-readback overhead. The window is an offscreen client,
  // so this is not physical display latency or a hardware controller test.
  await guest.evaluate(()=>{
    document.addEventListener('keydown',e=>{
      if(!e.isTrusted||e.code!=='ArrowRight'||window.qaTarget==null)return;
      const at=performance.now(),target=window.qaTarget,video=document.querySelector('#remoteVideo');
      window.qaTarget=null;
      window.qaPressed=performance.timeOrigin+at;
      function frame(now,meta){
        if(window.gameMarker()===target){
          window.qaTime=Math.max(now,meta.expectedDisplayTime)-at;
          return;
        }
        video.requestVideoFrameCallback(frame);
      }
      video.requestVideoFrameCallback(frame);
    },true);
  });
  for(let i=0;i<20;i++){
    const lane=(i+3)%5;
    await guest.evaluate(n=>{window.qaTarget=n;window.qaTime=null;},lane);
    fixture.timing.applied=null;
    await guest.keyboard.press('ArrowRight',{delay:15});
    try{
      await fixture.expect(new RegExp("^state "+lane+" 2 0$"));
      await fixture.expect(new RegExp("^state "+lane+" 0 0$"));
    }catch(error){
      console.error('Trio missing fixture acknowledgement',JSON.stringify({completed:i,
        ...await guest.evaluate(()=>({pressed:window.qaTarget===null,focused:document.hasFocus(),
          armed:document.activeElement===document.querySelector('#playSurface'),
          direct:document.querySelector('#remoteVideo').dataset.playDirect==='true'}))}));
      throw error;
    }
    await guest.waitForFunction(()=>window.qaTime>0,null,{timeout:3500,polling:10});
    const {pressed,visible}=await guest.evaluate(()=>({pressed:window.qaPressed,visible:window.qaTime}));
    assert(Number.isFinite(fixture.timing.applied)&&Number.isFinite(pressed));
    acks.push(fixture.timing.applied-pressed);
    timings.push(visible);await wait(80);
  }
  acks.sort((a,b)=>a-b);
  console.log('Trio key to Win32 fixture reply estimate',JSON.stringify({samples:acks.length,
    p50Ms:Math.round((acks[9]+acks[10])/2),p95Ms:Math.round(acks[18]),maxMs:Math.round(acks[19])}));
  timings.sort((a,b)=>a-b);
  console.log('Trio guest key to marker estimate',JSON.stringify({samples:timings.length,p50Ms:Math.round((timings[9]+timings[10])/2),
    p95Ms:Math.round(timings[18]),maxMs:Math.round(timings[19]),duringInput:stats(previous,await receiver()),tx:await sender()}));
  assert.deepEqual(fixture.messages,[]);
}
async function hostCapture(b){
  const native=await b.app.evaluate(()=>({state:globalThis.qaPanelState,metrics:globalThis.wgcMetrics,
    history:globalThis.qaPanelHistory?.map(([,s])=>s)}));
  const view=await b.page.evaluate(async()=>{
    const senders=[];
    for(const pc of window.qaConnections){
      for(const sender of pc.getSenders()){
        if(sender.track?.kind!=='video')continue;
        const {width,height,frameRate}=sender.track.getSettings();
        senders.push({width,height,frameRate,ready:sender.track.readyState,muted:sender.track.muted,direct:!window.initialCall.includes(pc)});
      }
    }
    const visible=id=>!!document.getElementById(id)?.getClientRects().length;
    return {senders,dialog:document.querySelector('dialog[open]')?.id,sharing:visible('stopShareBtn'),grant:visible('playGrant'),
      live:document.querySelector('#playSourceLabel')?.textContent==='В эфире',
      review:document.querySelector('#playRequests .button')?.textContent==='Настроить'};
  });
  return {native,view};
}
async function turn(a,b,c,fixture,initial){
  const host=b.page,guest=c.page;
  await guest.click('#playAsk');
  await guest.click('#playClose');
  const request=host.locator('#playRequests .play-seat-person').filter({has:host.getByText('Вера',{exact:true})});
  await request.getByText('P2',{exact:true}).waitFor();
  if(process.env.LINK_QA_PLAY_QHD==='1')console.log('Trio review capture',JSON.stringify(await probe(hostCapture(b))));
  assert.equal(await request.locator('button.button').textContent(),'Настроить','The current game share should still be active');
  await request.locator('button.button').click();
  await host.waitForSelector('#playOfferBtn:enabled');
  assert.equal(await host.inputValue('#playSlot'),'2');
  assert.equal(await host.textContent('#playPeer option:checked'),'Вера');
  assert(await host.isChecked('#playMode input[value="actions"]'));
  assert(await host.isHidden('#playTextRow'));assert(!await host.isChecked('#playText'));
  await snapshot(host,'assign-p2');
  await host.click('#playOfferBtn');
  await guest.click('#playReview');
  assert.equal(await guest.textContent('#playOffer'),'Борис');
  assert.equal(await guest.textContent('#playSeat'),'P2');
  assert(await guest.isHidden('#playSurface'));
  assert.deepEqual(fixture.messages,[]);
  // Only the test fixture may restore its own HWND. The native foreground
  // guard is mandatory, including when another window has interrupted setup.
  if(await b.app.evaluate(()=>globalThis.qaPanelState==='inactive')){
    console.log('Fixture inactive before consent, restoring fixture window');
    fixture.child.stdin.write('minimize\n');await fixture.expect(/^minimized$/);await wait(180);
    fixture.child.stdin.write('restore\n');await fixture.expect(/^restored$/);
    for(let i=0;i<20&&await b.app.evaluate(()=>globalThis.qaPanelState!=='active');i++)await wait(100);
    assert.equal(await b.app.evaluate(()=>globalThis.qaPanelState),'active','Win32 fixture is not foreground');
  }
  await guest.click('#playAccept');
  await guest.waitForSelector('#playSurface:visible');
  if(await host.isHidden('#playDialog'))await host.click('#playBtn');
  const grant=host.locator('#playGrants .play-grant').filter({has:host.getByText('Вера',{exact:true})});
  await grant.getByText('P2',{exact:true}).waitFor();
  await guest.keyboard.press('ArrowRight',{delay:50});
  await fixture.expect(/^state 2 2 0$/);
  await fixture.expect(/^state 2 0 0$/);
  await guest.waitForFunction(()=>window.gameMarker()===2);
  const latest=await decoded(guest,initial);
  assert(await a.page.isHidden('#playSurface'));
  console.log('PASS | P2 requested, reviewed and accepted, Win32 received a key and the guest saw the resulting marker',
    {bytes:latest.bytes-initial.bytes,frames:latest.frames-initial.frames});
  async function checkPause(){
    const original=await b.app.evaluate(()=>globalThis.wgcMetrics?.starts);
    fixture.child.stdin.write('minimize\n');await fixture.expect(/^minimized$/);
    await guest.waitForSelector('#playSurface',{state:'hidden',timeout:4500});
    await guest.keyboard.press('ArrowRight');await wait(700);
    assert.deepEqual(fixture.messages,[]);
    const prior=await guest.evaluate(()=>window.qaDirectStats());
    fixture.child.stdin.write('restore\n');await fixture.expect(/^restored$/);
    await guest.waitForSelector('#playSurface:visible',{timeout:8500});
    await decoded(guest,prior||latest);
    assert.equal(await b.app.evaluate(()=>globalThis.wgcMetrics?.starts),original);
    await grant.getByText('P2',{exact:true}).waitFor();
    assert.deepEqual(fixture.messages,[]);
    console.log('Trio PASS | P2 suspended with the game minimized, fresh frames on restore, no replay');
  }
  if(process.env.LINK_QA_PLAY_QHD==='1'&&process.env.LINK_QA_PLAY_MOTION==='1')
    await motion(host,guest,fixture,process.env.LINK_QA_PLAY_TRIO_FOCUS==='1'?checkPause:null);
  await guest.keyboard.down('ArrowRight');
  try{
    await fixture.expect(/^state 3 2 0$/);
    await grant.locator('button').click();
    await fixture.expect(/^state 3 0 0$/);
    await guest.waitForSelector('#playSurface',{state:'hidden'});
  }finally{await guest.keyboard.up('ArrowRight');}
  await guest.keyboard.press('ArrowRight');await wait(250);
  assert.deepEqual(fixture.messages,[]);
  await host.waitForSelector('#playGrants .play-grant',{state:'detached'});
  for(const client of [a,b,c])await intact(client.page);
  console.log('PASS | explicit revocation released a held key, subsequent input blocked, no automatic microphone activation');
}
async function videoReports(b,c){
  const {clickPath}=require('./qa-navigation.cjs');
  for(const [page,label] of [[b.page,'Очередь отправки'],[c.page,'Декодирование']]){
    if(await page.isVisible('#playDialog'))await page.click('#playClose');
    await clickPath(page,'#networkHelpBtn');
    assert(await page.locator('#technicalReport').evaluate(el=>el.open));
    await page.waitForFunction(label=>{
      const block=document.querySelector('#mediaDiagnostics').textContent.split('Видео игры идёт по отдельному соединению.')[1];
      return block?.includes(label)&&block.includes('Мбит/с');
    },label,{timeout:13000});
    await page.click('#closeNetworkDialog');
  }
  console.log('PASS | separate sender and receiver metrics in built-in connection reports');
}
async function handBack(a,b,c,fixture){
  if(await b.page.isHidden('#playDialog'))await b.page.click('#playBtn');
  if(!pairFirst&&process.env.LINK_QA_PLAY_BUFFER==='1'){
    await b.page.click('.play-pair-row[data-phase="linked"] [data-pair="end"]');
    await c.page.waitForFunction(()=>{
      const tx=window.initialCall[0].getTransceivers();
      const video=document.querySelector('#remoteVideo');
      return !document.querySelector('#watchBufferBox').hidden&&document.querySelector('#watchBuffer').value==='2000'&&
        tx[5].receiver.jitterBufferTarget===2000&&video.dataset.playDirect!=='true'&&
        video.srcObject?.getVideoTracks().includes(tx[4].receiver.track)&&window.gameMarker()===3;
    },null,{timeout:16000});
    console.log('PASS | manual room buffer restored with a fresh marker when direct playback ends');
  }
  await action(b.page,'gameReturn').click();
  await a.page.click('#playBtn');
  await a.page.waitForSelector('#playChoose:visible');
  await b.page.waitForSelector('#playSeatLobby:visible');
  for(const client of [a,b,c])await intact(client.page);
  for(const page of [b.page,c.page]){
    await page.waitForFunction(()=>window.qaExtra().every(pc=>pc.connectionState==='closed')&&
      window.qaLanes.filter(row=>!window.initialCall.includes(row.pc)).every(row=>row.channel.readyState==='closed'));
    assert.equal(await page.evaluate(()=>document.querySelector('#remoteVideo').dataset.playDirect==='true'),false);
    assert(await page.isHidden('#playSurface'));
  }
  const released=()=>b.app.evaluate(()=>globalThis.wgcMetrics?.stops>0&&globalThis.wgcMetrics.leased===0&&globalThis.wgcIdle());
  for(let i=0;i<100&&!await released();i++)await wait(20);
  assert(await released(),'WGC worker did not retire or a shared texture is still leased');
  assert.deepEqual(fixture.messages,[]);
  console.log('PASS | game handed back to Alice, textures released, original room connections intact, microphones off');
}
// A frozen capture process must not freeze test diagnostics or prevent the
// fixture teardown from regaining control. Retain only bounded native counters.
function probe(task){
  return Promise.race([task.catch(()=>({closed:true})),wait(1700,{unresponsive:true},{ref:false})]);
}
function sampleNative(client){
  const trace=[];
  let pending=false;
  const timer=setInterval(async()=>{
    if(pending)return;
    pending=true;
    const state=await probe(client.app.evaluate(()=>globalThis.wgcMetrics));
    trace.push(state);if(trace.length>10)trace.shift();
    pending=!!state?.unresponsive;
  },1000);
  timer.unref();
  return {trace,stop:()=>clearInterval(timer)};
}
module.exports=async({a,b,open,create,bounded})=>{
  const c=await open('vera');await create(c,'Вера');
  const pages=[a,b,c].map(client=>client.page);
  if(routeTest)assert(!pairFirst&&process.env.LINK_QA_PLAY_BACKGROUND==='1'&&process.env.LINK_QA_PLAY_QHD==='1',
    'This scenario expects the background fixture without game input');
  const nat=routeTest||process.env.LINK_QA_PLAY_TRIO_NET==='1'?await localNat():null;
  try{
    const early=await c.page.evaluate(async()=>(await window.craftlink.graphicsStatus()).early);
    assert.equal(early,process.env.LINK_QA_PLAY_EARLY==='1');
    console.log('Vera early reception',early);
    await enter(a,b,c,nat?.port);
    // Keep room signalling, room playback and the original call unchanged.
    // Impair only the separate guest game path (video and both input lanes).
    if(nat){
      await Promise.all([b,c].map(({page})=>page.evaluate(useTestNetwork,{port:nat.port})));
      if(!routeTest)nat.shape({mbps:1.6,latencyMs:45});
    }
    await handoff(a,b,c);
    const fixture=await game();
    const samples=sampleNative(b);
    try{
      await bounded((async()=>{
        if(pairFirst)await connectPair(a,b,c,fixture);
        const first=await shareGame(b,c,fixture);
        const initial=pairFirst?first:await connectPair(a,b,c,fixture);
        if(routeTest){
          await interruptVideo(a,b,c,fixture,nat);
          await handBack(a,b,c,fixture);
          return;
        }
        const prior=nat?.stats();
        await turn(a,b,c,fixture,initial);
        if(nat){
          const end=nat.stats(),forwarded=end.forwarded-prior.forwarded,dropped=end.dropped-prior.dropped;
          console.log('Trio game UDP 1.6 Mbit/s 45 ms per leg',JSON.stringify({forwarded,dropped,reordered:end.reordered-prior.reordered}));
          assert(forwarded>100&&dropped>0,'Game media must traverse the impaired route');
          nat.shape(null);
          if(process.env.LINK_QA_PLAY_RECOVER==='1'){
            const sizes=[];
            let consecutive=0;
            for(let i=0;i<32&&consecutive<3;i++){
              await wait(1000);
              const row=await c.page.evaluate(async()=>{
                const pc=window.qaExtra().find(p=>p.connectionState==='connected');
                const stats=await pc.getStats();
                const v=[...stats.values()].find(s=>s.type==='inbound-rtp'&&s.kind==='video'&&s.framesDecoded>0);
                return [v.frameHeight,v.framesPerSecond,v.framesDecoded,v.bytesReceived];
              });
              consecutive=row[0]===(streamMode==='1080p60'?1080:1440)&&row[1]>=45?consecutive+1:0;
              sizes.push(row);
            }
            console.log('Trio clean recovery',JSON.stringify({seconds:sizes.length,firstFull:sizes.findIndex(
              row=>row[0]===(streamMode==='1080p60'?1080:1440))+1,final:sizes.at(-1),cadence:sizes.map(row=>row[1])}));
            assert.equal(consecutive,3,'Stream must recover to the selected resolution with a moving image');
          }
        }
        if(process.env.LINK_QA_PLAY_MOTION==='1')await videoReports(b,c);
        await handBack(a,b,c,fixture);
      })(),90000,'Trio game');
    }catch(error){
      console.error('Win32 before closure',JSON.stringify({view:await probe(hostCapture(b)),trace:samples.trace}));
      throw error;
    }finally{samples.stop();await fixture.close();}
  }catch(error){
    for(const page of pages)console.error(JSON.stringify(await probe(page.evaluate(()=>({
      online:document.querySelectorAll('#workspaceContacts [data-online="true"]').length,
      tiles:document.querySelectorAll('.voice-tile').length,
      active:document.querySelector('dialog[open]')?.id,
      actions:Array.from(document.querySelectorAll('#playDialog [data-action]'),b=>b.dataset.action),
      microphones:window.qaMicAttempts,trace:window.qaTrace,
      focused:document.hasFocus(),detail:document.querySelector('#playDetail')?.textContent,
      paused:document.querySelector('#remoteVideo')?.paused,
      video:window.gameMarker?.(),direct:document.querySelector('#remoteVideo')?.dataset.playDirect,
      pairButtons:Array.from(document.querySelectorAll('#playDialog [data-pair]'),b=>b.dataset.pair),
      states:window.qaConnections?.map(pc=>pc.connectionState),
      tracks:window.initialCall&&window.qaExtra?.().map(pc=>pc.getTransceivers().map(tx=>[tx.currentDirection,tx.receiver.track.kind])),
      pairs:Array.from(document.querySelectorAll('.play-pair-row'),el=>el.dataset.phase),
      connectedLanes:window.qaLanes?.filter(({pc})=>!window.initialCall?.includes(pc)).map(({channel})=>channel.readyState),
      activeSeats:document.querySelectorAll('#playGrants [data-phase=active]').length,
      receivedRequests:document.querySelectorAll('#playRequests .play-seat-person').length,
      offer:document.querySelector('#playOffer')?.textContent,
      seat:document.querySelector('#playSeat')?.textContent,
      status:document.querySelector('#playStatus')?.textContent
    })))));
    throw error;
  }finally{nat?.close();}
};
