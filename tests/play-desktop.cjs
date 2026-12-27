'use strict';
const assert=require('node:assert/strict');
const {game}=require('./play-windows.cjs');
const {localNat,useTestNetwork}=require('./nat-fixture.cjs');
const voice=require('./received-voice.cjs');
const {count}=require('./room-controls-desktop.cjs');
const {setTimeout:wait}=require('node:timers/promises');

function instrument(forceCodec){
  const Base=window.RTCPeerConnection;
  const local=c=>({...c,iceServers:[]});
  window.RTCPeerConnection=class extends Base{
    constructor(c){super(local(c));window.pc=this;}
    setConfiguration(c){super.setConfiguration(local(c));}
    addTransceiver(track,init){
      const tr=super.addTransceiver(track,init);
      if(forceCodec&&(track==='video'||track?.kind==='video')){
        const allowed=RTCRtpReceiver.getCapabilities('video').codecs.filter(c=>
          c.mimeType.toUpperCase()==='VIDEO/'+forceCodec.toUpperCase()||/^video\/(rtx|red|ulpfec|flexfec-03)$/i.test(c.mimeType));
        tr.setCodecPreferences(allowed);
      }
      return tr;
    }
  };
  window.summary=async()=>{
    const report=await window.pc.getStats();
    const row=[...report.values()].find(r=>r.type==='inbound-rtp'&&r.kind==='video'&&r.bytesReceived>0);
    if(!row)return {};
    const {bytesReceived,framesDecoded,frameWidth,frameHeight,jitterBufferDelay,jitterBufferEmittedCount,packetsLost,freezeCount}=row;
    const {jitterBufferMinimumDelay,jitterBufferTargetDelay,totalProcessingDelay,totalDecodeTime,
      totalAssemblyTime,framesAssembledFromMultiplePackets,framesDropped,framesReceived}=row;
    return {bytesReceived,framesDecoded,frameWidth,frameHeight,jitterBufferDelay,jitterBufferEmittedCount,packetsLost,freezeCount,
      jitterBufferMinimumDelay,jitterBufferTargetDelay,totalProcessingDelay,totalDecodeTime,totalAssemblyTime,
      framesAssembledFromMultiplePackets,framesDropped,framesReceived};
  };
  const ctx=document.createElement('canvas').getContext('2d',{willReadFrequently:true});
  window.cadence={raf:0,timer:0};
  setInterval(()=>window.cadence.timer++,40);
  requestAnimationFrame(function tick(){window.cadence.raf++;requestAnimationFrame(tick);});
  window.position=()=>{
    const v=document.querySelector('#remoteVideo');
    if(!v.videoWidth||v.readyState<2)return -1;
    ctx.drawImage(v,0,0,100,60);
    for(let i=0;i<5;i++){
      const data=ctx.getImageData(11+19*i,30,1,1).data;
      if(data[1]>135)return i;
    }
    return -1;
  };
  window.addEventListener('keydown',e=>{if(e.code==='ArrowRight')window.pressedAt=performance.now();},true);
  window.nextMarker=target=>{
    const v=document.querySelector('#remoteVideo');
    window.observed=null;
    const frame=(_,info)=>{
      if(window.position()===target){
        const displayed=Math.max(performance.now(),info.expectedDisplayTime);
        window.observed=displayed-window.pressedAt;
        if(Number.isFinite(info.receiveTime)){
          window.delaySamples??=[];
          window.delaySamples.push([info.receiveTime-window.pressedAt,displayed-info.receiveTime,1000*info.processingDuration,info.captureTime-window.pressedAt]);
        }
        return;
      }
      v.requestVideoFrameCallback(frame);
    };
    v.requestVideoFrameCallback(frame);
  };
}
module.exports=async function playDesktop(a,b){
  const qhd=process.env.LINK_QA_PLAY_QHD==='1';
  const shaped=process.env.LINK_QA_PLAY_SLOW==='1';

  if(shaped)assert(qhd,'Use LINK_QA_PLAY_QHD with network shaping');
  const nat=shaped?await localNat():null;
  try{await run(a,b,nat,qhd);}finally{nat?.close();}
};

async function run(a,b,nat,qhd){
  const reverse=process.env.LINK_QA_PLAY_HANDOFF==='1';
  const roomOwner=a.page,roomGuest=b.page;
  if(reverse)[a,b]=[b,a];
  const host=a.page,guest=b.page;
  const playback=await guest.evaluate(()=>window.craftlink.graphicsStatus());
  assert.equal(playback.early,process.env.LINK_QA_PLAY_EARLY==='1');
  console.log('Early reception requested by guest:',playback.early);
  for(const page of [host,guest]){
    await page.evaluate(voice.installTestVoice);
    if(nat)await page.evaluate(useTestNetwork,{port:nat.port});
    await page.evaluate(instrument,process.env.LINK_QA_PLAY_CODEC);
    page.setDefaultTimeout(13000);
  }
  const fixture=process.env.LINK_QA_PLAY_GODOT==='1'?await require('./play-godot.cjs')():await game();
  try{
    if(fixture.child&&process.env.LINK_QA_WGC){
      fixture.child.stdin.write('restore\n');await fixture.expect(/^restored$/);
    }
    await a.app.evaluate((_,id)=>globalThis.gameWindow=id,fixture.target);
    if(reverse)await roomOwner.click('#navFriends');
    await host.click('#navFriends');
    if(qhd){
      await host.click('#settingsBtn');await host.click('[data-pane=stream]');
      await host.selectOption('#qualitySelect','1440p60');
      await host.click('#closeSettingsDialog');
    }
    const inviteFromGame=process.env.LINK_QA_PLAY_INVITE==='1';
    if(reverse)assert(!inviteFromGame);
    if(inviteFromGame)await host.click('#linkHost');
    else{
      await roomOwner.locator('#workspaceContacts .contact-card').filter({has:roomOwner.getByText('Борис',{exact:true})})
        .getByRole('button',{name:'Позвонить',exact:true}).click();
      console.log('Room call requested');
      await roomGuest.click('#peerAccept');await count(host,2);await count(guest,2);
      await roomGuest.waitForFunction(()=>window.pc?.connectionState==='connected');
      if(reverse){
        const cycles=process.env.LINK_QA_PLAY_SWAPS==='1'?20:1;
        await roomGuest.click('#playBtn');
        await roomOwner.click('#playBtn');
        const viaPanel=process.env.LINK_QA_PLAY_LAUNCHER==='1';
        if(viaPanel){
          await roomOwner.check('#playLauncherKey');
          await roomOwner.waitForSelector('#playLauncherKey:checked:enabled');
          await roomOwner.click('#playClose');
        }
        for(const page of [roomOwner,roomGuest])await page.evaluate(()=>window.initialCall=window.pc);
        for(let i=0;i<cycles;i++){
          await roomGuest.click('[data-action="gamePropose"]');
          if(i===0&&viaPanel){
            await roomOwner.waitForSelector('#playBtn.has-request');
            const opened=b.app.waitForEvent('window',{timeout:5000});
            await b.app.evaluate(()=>globalThis.qaLauncher());
            const popup=await opened;
            await popup.waitForSelector('.proposal button:enabled');
            const win=await b.app.browserWindow(popup);
            assert(await win.evaluate(w=>!w.isFocusable()&&!w.isFocused()&&w.isVisible()));
            assert(await roomOwner.isHidden('#playDialog'));
            if(process.env.LINK_UI_QA_IMAGES)await popup.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,'play-overlay-hosting.png')});
            await popup.click('.proposal button');
            await roomOwner.waitForSelector('[data-action="gameApprove"]');
            assert(await roomGuest.isHidden('#playChoose'));
            console.log('PASS | overlay opens review, no approval or focus change on receipt');
          }
          await roomOwner.click('[data-action="gameApprove"]');
          await roomOwner.waitForSelector('#playSeatLobby:visible');
          await roomGuest.waitForSelector('#playChoose:visible');
          assert(await roomGuest.isHidden('#playGrant'));
          if(i===cycles-1)break;
          await (i%2?roomGuest:roomOwner).click('[data-action="gameReturn"]');
          await roomOwner.waitForSelector('#playChoose:visible');
          await roomGuest.waitForSelector('[data-action="gamePropose"]:visible');
          assert(await roomOwner.isHidden('#playGrant'));
          await wait(510); // Respect the same request rate limit as the real clients.
        }
        console.log('PASS | accepted hosting offers in one call:',cycles);
        await roomOwner.click('#playClose');
        await roomGuest.waitForSelector('#playChoose:visible');
        assert(await roomGuest.isHidden('#playInvite'));
        await roomGuest.click('#playClose');
        console.log('PASS | host a game as the room guest, no room privileges');
      }
    }
    const launcher=process.env.LINK_QA_PLAY_LAUNCHER==='1';
    if(launcher){
      assert(!inviteFromGame&&process.env.LINK_QA_PLAY_OVERLAY==='1');
      await guest.click('#playBtn');
      await guest.waitForFunction(()=>document.querySelector('#playAsk').textContent.includes('P2'));
      await guest.click('#playAsk');await guest.click('#playClose');
      await host.waitForSelector('#playBtn.has-request');
    }
    await host.click('#playBtn');
    if(launcher){
      await host.check('#playLauncherKey');await host.waitForSelector('#playLauncherKey:checked:enabled');
      await host.click('#playClose');
      const opened=a.app.waitForEvent('window',{timeout:5000});
      await a.app.evaluate(()=>globalThis.qaLauncher());
      const popup=await opened;
      await popup.waitForSelector('#openRoom');
      assert.equal(await popup.innerText('.preference span'),'P2');
      const win=await a.app.browserWindow(popup);
      assert(await win.evaluate(w=>!w.isFocusable()&&!w.isFocused()&&w.isVisible()));
      assert.equal(await popup.evaluate(()=>window.gamePanel.act({op:'offer',slot:2,mode:'actions'})),false);
      if(process.env.LINK_UI_QA_IMAGES)await popup.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,'play-overlay-launcher.png')});
      await popup.click('#openRoom');
      await host.waitForSelector('#playDialog[open]');
      assert.equal(await host.isVisible('#playGrant'),false);
      console.log('PASS | Pre-share overlay sees P2 and opens the room without granting input');
    }
    await host.click('#playChoose');
    await host.click('#sourcesGrid .source-card:enabled');
    if(await host.isEnabled('#withSystemAudio'))await host.uncheck('#withSystemAudio');
    await host.click('#startShare');
    if(inviteFromGame){
      await host.waitForSelector('#playOverlayInfo:visible');
      // Opening the room can leave the test game in the background. Exercise
      // the normal return to this fixture, without bypassing foreground checks.
      if(fixture.child&&await a.app.evaluate(()=>globalThis.qaPanelState!=='active')){
        fixture.child.stdin.write('minimize\n');await fixture.expect(/^minimized$/);
        await wait(180);
        fixture.child.stdin.write('restore\n');await fixture.expect(/^restored$/);
      }
      const menu=await panel(true);
      await menu.click('#invite');
      if(process.env.LINK_UI_QA_IMAGES)await menu.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,'play-overlay-invite.png')});
      await menu.click('.row button');
      await guest.click('#peerAccept');await count(host,2);await count(guest,2);
      await guest.waitForFunction(()=>window.pc?.connectionState==='connected');
      await menu.click('#room');await menu.waitForSelector('#list .row .primary');
      await a.app.evaluate(()=>globalThis.qaToggle());
      console.log('PASS | Invite from overlay, accept in LINK, room remains view-only');
    }
    if(launcher)await host.click('#playRequests .button');
    await host.waitForSelector('#playOfferBtn:enabled');
    if(launcher)assert(await a.app.evaluate(()=>globalThis.qaLauncher===null));
    await guest.click(reverse?'.voice-tile[data-slot="1"] .tile-watch':'.voice-tile[data-slot="0"] .tile-watch');
    if(qhd&&fixture.child&&process.env.LINK_QA_PLAY_RESIZE==='1'){
      await guest.waitForFunction(()=>document.querySelector('#remoteVideo')?.videoWidth===1280);
      fixture.child.stdin.write('qhd\n');await fixture.expect(/^resized$/);
      await guest.waitForFunction(()=>document.querySelector('#remoteVideo')?.videoWidth===2560);
      console.log('PASS | resize game while sharing from 1280x720 to 2560x1440');
    }
    await guest.waitForFunction(()=>position()===1);
    await guest.keyboard.press('ArrowRight');await wait(100);
    assert.deepEqual(fixture.rows?await fixture.rows():fixture.messages,[]);
    console.log('Window decoded, spectator cannot play');
    async function panel(empty=false){
      let state;
      for(let i=0;i<20;i++){
        state=await a.app.evaluate(()=>globalThis.qaPanelState);
        if(state==='active')break;
        await wait(100);
      }
      assert.equal(state,'active','test game must be in foreground with Shift+Backquote bound');
      const opened=a.app.waitForEvent('window',{timeout:5000});
      await a.app.evaluate(()=>globalThis.qaToggle());
      const popup=await opened;
      await popup.waitForSelector(empty?'#list .note':'#list .row',{timeout:4000});
      const win=await a.app.browserWindow(popup);
      assert.ok(await win.evaluate(w=>!w.isFocusable()&&!w.isFocused()&&w.isVisible()));
      if(!empty&&process.env.LINK_UI_QA_IMAGES)await popup.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,'play-overlay.png')});
      return popup;
    }
    const overlay=process.env.LINK_QA_PLAY_OVERLAY==='1';
    if(overlay){
      await host.click('#playClose');
      if(fixture.child&&await a.app.evaluate(()=>globalThis.qaPanelState!=='active')){
        fixture.child.stdin.write('minimize\n');await fixture.expect(/^minimized$/);
        await wait(180);
        fixture.child.stdin.write('restore\n');await fixture.expect(/^restored$/);
      }
      const menu=await panel();
      if(reverse)assert(await menu.isHidden('#invite'));
      else{await menu.click('#invite');await menu.click('#room');}
      await menu.click('.row .primary');
      if(fixture.child&&process.env.LINK_QA_PLAY_FOCUS==='1'){
        const win=await a.app.browserWindow(menu);
        const initial=(await menu.locator('#panel').boundingBox()).x;
        const bounds=await win.evaluate(w=>w.getBounds());
        await menu.click('#side');await wait(240);
        assert((await menu.locator('#panel').boundingBox()).x<initial);
        assert.deepEqual(await win.evaluate(w=>w.getBounds()),bounds);
        await menu.click('#side');
        fixture.child.stdin.write('minimize\n');await fixture.expect(/^minimized$/);await wait(250);
        assert.equal(await win.evaluate(w=>w.isVisible()),false);
        await wait(3200);
        assert.equal(await win.evaluate(w=>w.isVisible()),false);
        assert.equal(await menu.evaluate(()=>window.gamePanel.act({op:'side',left:true})),false);
        fixture.child.stdin.write('restore\n');await fixture.expect(/^restored$/);
        for(let i=0;i<20&&!await win.evaluate(w=>w.isVisible());i++)await wait(100);
        assert(await win.evaluate(w=>w.isVisible()&&!w.isFocused()&&!w.isFocusable()));
        assert(await menu.isVisible('#offer'));
        console.log('PASS | side change and foreground restore keep pending choice without granting a turn');
      }
      await menu.waitForFunction(()=>document.querySelector('#offer')?.getBoundingClientRect().bottom<=document.querySelector('footer').getBoundingClientRect().top,null,{timeout:1600});
      if(process.env.LINK_UI_QA_IMAGES)await menu.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,'play-overlay-assign.png')});
      await menu.click('#offer');
      await menu.waitForSelector('.row .danger');
      await a.app.evaluate(()=>globalThis.qaToggle());
    }else{
      await host.check('#playMode input[value="both"]');
      await host.click('#playOfferBtn');
    }
    const mapped=process.env.LINK_QA_PLAY_MAPPED==='1';
    if(mapped)await guest.evaluate(()=>{
      const pad={index:0,id:'Demo',connected:true,mapping:'standard',axes:[0,0,0,0],
        buttons:Array.from({length:16},()=>({pressed:false,value:0}))};
      Object.defineProperty(navigator,'getGamepads',{value:()=>[pad]});
      window.qaPad=pad;
    });
    await guest.click('#playReview');
    if(mapped){
      await guest.selectOption('#playPad','0');
      await guest.waitForSelector('#playTestPad:visible');
      await guest.evaluate(()=>{window.qaPad.axes[0]=1;});
      await guest.waitForSelector('#playPadLights kbd[data-on]');
      assert.deepEqual(fixture.rows?await fixture.rows():fixture.messages,[]);
      await guest.evaluate(()=>{window.qaPad.axes[0]=0;});
    }
    const acceptInBackground=fixture.child&&!overlay&&process.env.LINK_QA_PLAY_PAUSE==='1';
    if(acceptInBackground){
      fixture.child.stdin.write('minimize\n');await fixture.expect(/^minimized$/);await wait(180);
    }
    await guest.click('#playAccept');
    if(acceptInBackground){
      await guest.waitForFunction(()=>/возврата ведущего|Waiting for host/i.test(document.getElementById('playDetail').textContent));
      fixture.child.stdin.write('restore\n');await fixture.expect(/^restored$/);
    }
    await guest.waitForSelector('#playSurface:visible');
    if(process.env.LINK_QA_PLAY_FULL==='1'){
      await guest.click('#fullscreenBtn');
      await guest.waitForFunction(()=>document.fullscreenElement?.id==='streamStage');
      await guest.keyboard.press('Shift');
      await guest.waitForTimeout(3000);
      assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface');
      await guest.keyboard.press('f');
      await guest.waitForFunction(()=>!document.fullscreenElement);
      assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface');
      console.log('PASS | full screen, Shift, static video, back to window, same turn');
    }
    if(qhd){
      if(process.env.LINK_QA_PLAY_CADENCE==='1'){
        const rates=await host.evaluate(async()=>{
          const track=pc.getSenders().find(s=>s.track?.kind==='video').track;
          const values=[],original=track.getConstraints();
          for(const rate of [60,90,120,60]){
            try{await track.applyConstraints({...original,frameRate:{ideal:rate,max:rate}});}catch{continue;}
            await new Promise(resolve=>setTimeout(resolve,3000));
            const rows=[...await pc.getStats()].map(([,row])=>row);
            const tx=rows.find(s=>s.type==='outbound-rtp'&&s.kind==='video'&&s.framesEncoded);
            const source=rows.find(s=>s.id===tx?.mediaSourceId);
            values.push([rate,track.getSettings().frameRate,source?.framesPerSecond,tx?.framesPerSecond]);
          }
          await track.applyConstraints(original);
          return values;
        });
        console.log('Requested, capture setting, actual source, encoded',JSON.stringify(rates));
      }
      const size=await host.evaluate(()=>{const t=pc.getSenders().find(s=>s.track?.kind==='video')?.track?.getSettings();
        return [t?.width,t?.height,t?.frameRate];});
      console.log('Source',size);assert.deepEqual(size.slice(0,2),[2560,1440]);
      // Generator settings report observed cadence (including the minimize
      // above), while display capture reports its configured constraint.
      if(await host.evaluate(()=>pc.getSenders().some(s=>s.track instanceof MediaStreamTrackGenerator)))
        assert(size[2]>0);
      else assert(size[2]>=60);
      assert.equal(await host.evaluate(()=>pc.getSenders().find(s=>s.track?.kind==='video').getParameters().encodings[0].maxFramerate),60);
      if(process.env.LINK_QA_PLAY_TRACE==='1')await host.evaluate(()=>{
        window.encodeTrace=[];
        const timer=setInterval(async()=>{
          if(window.encodeTrace.length>=65||window.pc.connectionState==='closed')return clearInterval(timer);
          const sender=pc.getSenders().find(s=>s.track?.kind==='video');
          if(!sender)return;
          const all=await pc.getStats();
          const tx=[...all.values()].find(s=>s.type==='outbound-rtp'&&s.kind==='video'&&s.framesEncoded);
          if(!tx)return;
          const source=all.get(tx.mediaSourceId),pair=all.get(all.get(tx.transportId)?.selectedCandidatePairId);
          const p=sender.getParameters(),e=p.encodings[0],kbps=n=>Math.round((n||0)/1000);
          window.encodeTrace.push([Math.round(performance.now()),source?.framesPerSecond,tx.framesPerSecond,
            tx.frameHeight,tx.qualityLimitationReason,p.degradationPreference,e.scaleResolutionDownBy,e.maxFramerate,
            kbps(e.maxBitrate),kbps(tx.targetBitrate),kbps(pair?.availableOutgoingBitrate),all.get(tx.codecId)?.mimeType,tx.encoderImplementation?.split(' ')[0]]);
        },500);
      });
      if(nat){assert(nat.stats().forwarded>0);nat.shape({mbps:8,latencyMs:32,ordered:true});}
      await wait(2300);
      if(process.env.LINK_UI_QA_IMAGES&&process.env.LINK_QA_PLAY_FOCUS==='1'){
        const signal=guest.locator('#playSignal');
        await signal.waitFor({state:'visible',timeout:4500});
        assert.match(await signal.textContent(),/\d+p · \d+ FPS/);
        const box=await guest.locator('#streamStage').boundingBox();
        await guest.mouse.move(box.x+box.width/2,box.y+5);
        await wait(240);
        await guest.locator('#streamStage').screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,
          nat?'play-stage-shaped.png':'play-stage-direct.png')});
      }
      const quiet=await guest.evaluate(()=>summary()),at=performance.now();
      await wait(process.env.LINK_QA_PLAY_LONG==='1'?20000:2400);
      const end=await guest.evaluate(()=>summary());
      console.log('Warm interval',JSON.stringify({seconds:Math.round((performance.now()-at)/100)/10,
        bytes:end.bytesReceived-quiet.bytesReceived,frames:end.framesDecoded-quiet.framesDecoded,
        freezes:end.freezeCount-quiet.freezeCount,loss:end.packetsLost-quiet.packetsLost,size:[end.frameWidth,end.frameHeight]}));
      console.log('FPS before input, decoded',Math.round((end.framesDecoded-quiet.framesDecoded)*10000/(performance.now()-at))/10);
    }
    const nativeStart=process.env.LINK_QA_WGC?await a.app.evaluate(()=>globalThis.wgcMetrics?.frames):0;
    const before=await guest.evaluate(()=>summary()),start=performance.now();
    const timings=[],reaction=[];
    for(let index=0;index<24;index++){
      const lane=(index+2)%5;
      await guest.evaluate(n=>nextMarker(n),lane);
      const sent=performance.now();
      if(mapped)await guest.evaluate(()=>{
        window.pressedAt=performance.now();
        window.qaPad.axes[0]=1;
      });
      else await guest.keyboard.press('ArrowRight');
      await fixture.expect(new RegExp('^state '+lane+' 2 0$'));
      if(mapped)await guest.evaluate(()=>{window.qaPad.axes[0]=0;});
      reaction.push(performance.now()-sent);
      await fixture.expect(new RegExp('^state '+lane+' 0 0$'));
      await guest.waitForFunction(()=>window.observed>0,null,{timeout:2500,polling:10});
      timings.push(await guest.evaluate(()=>window.observed));if(!index)console.log('First result in ms',timings[0]);await wait(65);
    }
    timings.sort((a,b)=>a-b);reaction.sort((a,b)=>a-b);
    if(mapped)console.log('PASS | mapped stick -> keys, 24 game responses without controller SDK');
    console.log('Command to guest display (ms)',Math.round((timings[11]+timings[12])/2),'p95',Math.round(timings[22]),'p99 (24 samples, maximum)',Math.round(timings[23]));
    const rx=await guest.evaluate(()=>summary());
    const change=k=>rx[k]-before[k];
    const mean=(key,divisor='framesDecoded')=>change(divisor)>0&&Number.isFinite(change(key))?
      Math.round(10000*change(key)/change(divisor))/10:null;
    console.log('Guest interval (overlapping, ms)',JSON.stringify({
      assembly:mean('totalAssemblyTime','framesAssembledFromMultiplePackets'),
      minimum:mean('jitterBufferMinimumDelay','jitterBufferEmittedCount'),
      target:mean('jitterBufferTargetDelay','jitterBufferEmittedCount'),
      buffer:mean('jitterBufferDelay','jitterBufferEmittedCount'),processing:mean('totalProcessingDelay'),
      decode:mean('totalDecodeTime'),dropped:change('framesDropped'),received:change('framesReceived')}));
    console.log('Command to game observation including test IPC/polling (ms)',Math.round((reaction[11]+reaction[12])/2),'p95',Math.round(reaction[22]));
    console.log('Medians: command to last received video packet, receive to compositor, decode, estimated command to capture (ms)',
      await guest.evaluate(()=>window.delaySamples?.[0]?.map((_,i)=>Math.round(window.delaySamples.map(s=>s[i]).sort((a,b)=>a-b)[12]*10)/10)));
    console.log('Capture and encode',await host.evaluate(async()=>{
      const rows=[...await window.pc.getStats()].map(([,row])=>row);
      const tx=rows.find(v=>v.type==='outbound-rtp'&&v.kind==='video'&&v.framesEncoded);
      const track=window.pc.getSenders().find(s=>s.track?.kind==='video')?.track;
      return {fps:rows.find(v=>v.type==='media-source'&&v.kind==='video')?.framesPerSecond,
        cap:track?.getSettings()?.frameRate,content:track?.contentHint,codec:rows.find(row=>row.id===tx?.codecId)?.mimeType,encoder:tx?.encoderImplementation,
        encodeMs:Math.round(1000*tx?.totalEncodeTime/tx?.framesEncoded),queueMs:Math.round(1000*tx?.totalPacketSendDelay/tx?.packetsSent)};
    }));
    if(process.env.LINK_QA_PLAY_CODEC){
      const codec=await guest.evaluate(async()=>{
        const report=await window.pc.getStats();
        const video=[...report.values()].find(s=>s.type==='inbound-rtp'&&s.kind==='video'&&s.framesDecoded>0);
        return report.get(video.codecId)?.mimeType;
      });
      assert.equal(codec.toLowerCase(),'video/'+process.env.LINK_QA_PLAY_CODEC.toLowerCase());
      console.log('Confirmed codec',codec);
    }
    const stats=await guest.evaluate(()=>summary());
    assert.ok(stats.framesDecoded>=24&&stats.bytesReceived>0);
    if(qhd)console.log('Guest window',JSON.stringify({fps:Math.round((stats.framesDecoded-before.framesDecoded)*10000/(performance.now()-start))/10,
      freezes:stats.freezeCount-before.freezeCount,loss:stats.packetsLost-before.packetsLost,
      bytes:stats.bytesReceived-before.bytesReceived,frames:stats.framesDecoded-before.framesDecoded,size:[stats.frameWidth,stats.frameHeight],network:nat?.stats()}));
    if(process.env.LINK_QA_WGC){
      const metrics=await a.app.evaluate(()=>globalThis.wgcMetrics);
      metrics.measuredFps=Math.round((metrics.frames-nativeStart)*10000/(performance.now()-start))/10;
      console.log('Native capture',JSON.stringify(metrics));
      if(process.env.LINK_QA_WGC==='1')assert.ok(metrics.frames>=24&&!metrics.stops);
      if(process.env.LINK_QA_WGC==='off')assert.ok(metrics.starts===1&&metrics.frames===0);
    }
    console.log('Compositor cadence',await guest.evaluate(()=>window.cadence));
    if(nat&&process.env.LINK_QA_PLAY_RECOVER==='1'){
      nat.shape(null);
      const recovery=[];
      let previous=stats,last=performance.now();
      for(let i=0;i<8;i++){
        await wait(3000);
        const row=await guest.evaluate(()=>summary()),now=performance.now();
        recovery.push([row.frameHeight,Math.round((row.framesDecoded-previous.framesDecoded)*10000/(now-last))/10,
          row.freezeCount-previous.freezeCount,row.bytesReceived-previous.bytesReceived]);
        previous=row;last=now;
      }
      console.log('After clearing the route, 3s intervals [height,fps,freezes,bytes]',JSON.stringify(recovery));
      assert.ok(recovery.at(-1)[1]>0&&recovery.at(-1)[3]>0);
    }
    let endLane=1;
    if(process.env.LINK_QA_PLAY_PAUSE==='1'){
      const watch=()=>guest.waitForSelector('#playSurface',{state:'hidden',timeout:4500});
      const control=()=>guest.waitForSelector('#playSurface:visible',{timeout:8500});
      await guest.keyboard.down('ArrowRight');await fixture.expect(/^state 1 2 0$/);
      await guest.keyboard.press('p');await watch();
      await fixture.expect(/^state 1 0 0$/);
      await guest.keyboard.up('ArrowRight');await guest.keyboard.press('ArrowRight');
      await wait(450);assert.deepEqual(fixture.rows?await fixture.rows():fixture.messages,[]);
      await guest.click('#playResume');await control();
      console.log('PASS | manual pause, release, input blocked, resume');
      if(nat&&process.env.LINK_QA_PLAY_STALL==='1'){
        nat.shape({offline:true});
        await watch();
        await wait(340);
        assert(await guest.isHidden('#playSurface'));
        assert.deepEqual(fixture.rows?await fixture.rows():fixture.messages,[]);
        nat.shape(null);
        await control();
        await guest.waitForFunction(()=>document.activeElement?.id==='playSurface');
        assert.deepEqual(fixture.rows?await fixture.rows():fixture.messages,[]);
        console.log('PASS | short interruption releases inputs, then automatic return',reverse?'with delegated host':'with room creator hosting');
      }
      if(fixture.child){
        const cycles=process.env.LINK_QA_PLAY_RESTORE==='1'?4:1;
        for(let i=0;i<cycles;i++){
          fixture.child.stdin.write('minimize\n');await fixture.expect(/^minimized$/);
          await watch();await wait(1000);
          fixture.child.stdin.write('restore\n');await fixture.expect(/^restored$/);
          await control();
          if(process.env.LINK_QA_WGC==='1'){
            const resumed=await guest.evaluate(()=>summary());
            await guest.waitForFunction(async previous=>(await summary()).framesDecoded>=previous+3,resumed.framesDecoded);
            const state=await a.app.evaluate(()=>globalThis.wgcMetrics);
            assert.equal(state.starts,1);assert.equal(state.stops,0);
          }
          console.log('PASS | minimize and restore the same Win32 game',i+1);
        }
      }
      await host.click('#stopShareBtn');await watch();await host.waitForSelector('#playResume:visible');
      await wait(1000);
      if(process.env.LINK_QA_WGC==='1'){
        const stopped=await a.app.evaluate(()=>globalThis.wgcMetrics);
        assert.equal(stopped.stops,1);
        console.log('Leases after stop',stopped.leased);
        assert.equal(stopped.leased,0);
      }
      await host.click('#playResume');
      await host.click('#sourcesGrid .source-card:enabled');
      if(await host.isEnabled('#withSystemAudio'))await host.uncheck('#withSystemAudio');
      await host.click('#startShare');
      await control();
      console.log('PASS | stop sharing, reselect same window, auto resume without invitation');
      endLane=2;
    }
    if(process.env.LINK_QA_PLAY_STRESS==='1'){
      // Exact ordered down/up pairs after multiple resumptions. A full cycle
      // leaves the marker in the same lane for the emergency-stop assertion.
      for(let i=0;i<60;i++){
        const lane=(endLane+i)%5;
        await guest.keyboard.press('ArrowRight',{delay:i%10===0?100:4});
        await fixture.expect(new RegExp('^state '+lane+' 2 0$'));
        await fixture.expect(new RegExp('^state '+lane+' 0 0$'));
        await wait(55);
      }
      assert.deepEqual(fixture.rows?await fixture.rows():fixture.messages,[]);
      console.log('PASS | 60 exact down/up pairs after resume, no duplicate, missing or held keys');
    }
    const handBack=reverse&&process.env.LINK_QA_PLAY_HELD==='1';
    if(handBack&&await host.isHidden('#playDialog'))await host.click('#playBtn');
    const revoke=overlay&&!handBack?await panel():null;
    await guest.keyboard.down('ArrowRight');await fixture.expect(new RegExp('^state '+endLane+' 2 0$'));
    if(handBack)await host.click('[data-action="gameReturn"]');
    else if(overlay)await revoke.click('.row .danger');
    else await host.click('#playStop');
    await fixture.expect(new RegExp('^state '+endLane+' 0 0$'));
    await guest.waitForSelector('#playSurface',{state:'hidden'});
    await guest.keyboard.up('ArrowRight');await guest.keyboard.press('ArrowRight');await wait(250);
    assert.deepEqual(fixture.rows?await fixture.rows():fixture.messages,[]);
    if(reverse){
      if(!handBack){
        if(overlay)await a.app.evaluate(()=>globalThis.qaToggle());
        if(await host.isHidden('#playDialog'))await host.click('#playBtn');
        await host.click('[data-action="gameReturn"]');
      }
      await host.waitForSelector('#playSeatLobby:visible');
      await guest.click('#playBtn');await guest.waitForSelector('#playChoose:visible');
      assert(await guest.isHidden('#playGrant'));assert(await host.isHidden('#playSurface'));
      for(const page of [roomOwner,roomGuest])assert(await page.evaluate(()=>window.initialCall===window.pc&&window.pc.connectionState==='connected'));
      if(process.env.LINK_QA_WGC==='1'){
        const stopped=await a.app.evaluate(()=>globalThis.wgcMetrics);
        assert(stopped.stops>0);assert.equal(stopped.leased,0);
      }
      console.log('PASS | hand back, native key released, textures returned, call connected, held during handoff:',handBack);
    }
    console.log(JSON.stringify({test:'real window, LINK room, two local Electron clients',game:fixture.engine||'Win32',samples:timings.length,
      medianMs:Math.round((timings[11]+timings[12])/2),p95Ms:Math.round(timings[22]),...stats}));
  }catch(e){
    if(process.env.LINK_QA_WGC)console.log('Native state',await a.app.evaluate(()=>globalThis.wgcMetrics).catch(()=>null));
    if(process.env.LINK_QA_PLAY_OVERLAY==='1'||process.env.LINK_QA_WGC){
      const events=await a.app.evaluate(()=>globalThis.qaPanelHistory).catch(()=>null);
      console.error('Game foreground events (ms, state)',events);
    }
    for(const page of [host,guest])console.error(await page.evaluate(async()=>({
      reason:document.querySelector('#playResult')?.textContent,
      dialog:document.querySelector('dialog[open]')?.id,phase:document.querySelector('#playBar:not([hidden]) #playState')?.textContent,
      detail:document.querySelector('#playBar:not([hidden]) #playDetail')?.textContent,
      source:document.querySelectorAll('.source-card').length,ice:window.pc?.connectionState,
      error:document.querySelector('#toast').textContent.slice(0,100),
      cadence:window.cadence,vis:document.visibilityState,stats:window.pc?await summary():{},lane:window.position()
    })));
    throw e;
  }finally{
    await fixture.close();
    if(process.env.LINK_QA_PLAY_TRACE==='1'){
      const trace=await host.evaluate(()=>window.encodeTrace).catch(()=>null);
      if(trace)for(const row of trace)console.log('ENC',row.join(' '));
    }
  }
}
