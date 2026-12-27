'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs/promises');
const path=require('node:path');
const {roomMix,roomChat,closeRoomMenu}=require('./participant-controls.cjs');

// Supply a chosen test image at the capture boundary; both senders, receivers,
// codecs and the room/stream controls run in the production renderer.
module.exports=async function roomStreamView(host,guest,language,tr){
  for(const page of [guest,host]){
    await page.evaluate(async sound=>{
      window.qaScreenCapture=true;
      if(sound){
        // Inject a test tone at the sender boundary. The receiver, controls,
        // mixer, mute state and WebRTC observations run unchanged.
        const {RoomMedia}=await import('./peer.mjs'),send=RoomMedia.prototype.setLocalVisual;
        let signal,closeSignal;
        RoomMedia.prototype.setLocalVisual=async function(video,system,...options){
          if(!video||this.isHost){
            try{return await send.call(this,video,system,...options);}
            finally{if(!video)closeSignal?.();}
          }
          if(!signal){
            const ctx=new AudioContext(),output=ctx.createMediaStreamDestination();
            const tone=ctx.createOscillator(),level=ctx.createGain();
            tone.frequency.value=720;level.gain.value=.08;tone.connect(level).connect(output);tone.start();
            await ctx.resume();signal=output.stream.getAudioTracks()[0];
            const current=signal;
            closeSignal=()=>{
              if(current!==signal)return;
              current.stop();signal=null;tone.stop();void ctx.close();
            };
            video.addEventListener('ended',closeSignal,{once:true});
          }
          return send.call(this,video,signal,...options);
        };
        window.soundConsumers=[];
        const start=HTMLAudioElement.prototype.play;
        HTMLAudioElement.prototype.play=function(){
          if(this.muted&&this.srcObject?.getAudioTracks().length)soundConsumers.push(this);
          return start.call(this);
        };
      }
      // Feed controlled audio through the actual microphone, codec and remote mixer.
      navigator.mediaDevices.getUserMedia=async()=>{
        const context=new AudioContext(),tone=context.createOscillator(),gain=context.createGain();
        const output=context.createMediaStreamDestination();
        tone.frequency.value=390;gain.gain.value=0;tone.connect(gain).connect(output);tone.start();
        await context.resume();window.qaTalk=enabled=>{gain.gain.value=enabled ? 0.15 : 0;};
        return output.stream;
      };
      const Native=RTCPeerConnection;
      const connections=[];
      window.RTCPeerConnection=class extends Native{constructor(...args){super(...args);connections.push(this);}};
      window.streamConsumer=()=>{
        const track=connections.flatMap(pc=>pc.getTransceivers()).find(t=>t.mid==='5')?.receiver.track;
        return soundConsumers.find(el=>el.srcObject?.getAudioTracks()[0]===track);
      };
      window.receivedScreen=async()=>{
        const reports=await Promise.all(connections.map(pc=>pc.getStats()));
        return reports.flatMap(report=>Array.from(report.values())).filter(r=>r.type==='inbound-rtp'&&r.kind==='video')
          .reduce((sum,r)=>({bytes:sum.bytes+(r.bytesReceived||0),frames:sum.frames+(r.framesDecoded||0)}),{bytes:0,frames:0});
      };
      window.craftlink.sources=async()=>[{id:'screen:qa',type:'screen',name:'LINK QA'}];
      window.craftlink.selectSource=async()=>({token:'qa'});
      navigator.mediaDevices.getDisplayMedia=async()=>{
        const canvas=document.createElement('canvas');canvas.width=640;canvas.height=360;
        const ctx=canvas.getContext('2d');
        let frame=0;
        const draw=()=>{
          const gradient=ctx.createLinearGradient(0,0,canvas.width,canvas.height);
          gradient.addColorStop(0,'#123a55');gradient.addColorStop(1,'#122335');
          ctx.fillStyle=gradient;ctx.fillRect(0,0,640,360);
          ctx.fillStyle='#91dbc4';ctx.font='600 20px sans-serif';ctx.fillText('CRAFTCODE LINK',32,55);
          ctx.font='32px monospace';ctx.fillStyle='#eef7f7';ctx.fillText(String(frame++).padStart(5,'0'),32,115);
          for(let x=0;x<640;x+=8){
            const y=260+36*Math.sin(x/52+frame/10);
            ctx.fillStyle=x%40?'#56b7aa':'#b4f6cb';ctx.fillRect(x,y,4,10);
          }
        };
        draw();const stream=canvas.captureStream(20);
        const timer=setInterval(()=>{if(stream.getVideoTracks()[0].readyState==='ended')clearInterval(timer);else draw();},50);
        return stream;
      };
    },process.env.LINK_QA_STREAM_AUDIO==='1');
  }
  async function share(page){
    await page.click('#shareBtn');await page.click('#sourcesGrid .source-card');await page.click('#startShare');
    await page.waitForFunction(()=>!document.querySelector('#sourceDialog').open);
  }
  if(process.env.LINK_QA_ROOM_TABS==='1'){
    await host.click('#settingsBtn');await host.click('[data-pane=stream]');
    await host.waitForSelector('#settingsDialog:modal #pref-stream');
    assert(await host.locator('#studioSending:first-child').isVisible());
    if(process.env.LINK_UI_QA_IMAGES){
      await fs.mkdir(process.env.LINK_UI_QA_IMAGES,{recursive:true});
      await host.locator('#settingsDialog').screenshot({animations:'disabled',
        path:path.join(process.env.LINK_UI_QA_IMAGES,'settings-stream-'+language+'.png')});
    }
    await host.selectOption('#viewHeight','1080');await host.click('#closeSettingsDialog');
    await host.evaluate(()=>{craftlink.play=async()=>true;});
  }
  await host.click('#linkHost');await guest.evaluate(()=>roomFixture.enter());
  for(const page of [guest,host])await page.evaluate(()=>roomFixture.roster());
  await share(guest);
  const watch=host.locator('.voice-tile[data-slot="1"] .tile-watch');
  await watch.waitFor();
  await new Promise(resolve=>setTimeout(resolve,1500));
  assert.deepEqual(await host.evaluate(()=>receivedScreen()),{bytes:0,frames:0},'no screen RTP before explicit watch');
  await host.bringToFront();await watch.click();
  await host.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0);
  await host.locator('.voice-tile[data-slot="1"] canvas').waitFor();
  if(process.env.LINK_QA_ROOM_TABS==='1'){
    const before=await host.evaluate(()=>{window.originalStream=document.querySelector('#remoteVideo').srcObject;return receivedScreen();});
    await roomChat(host);await host.fill('#chatInput','Local draft');
    await host.click('#studioBtn');
    await host.waitForSelector('#roomSidebar #studioDock #pref-stream');
    await host.waitForSelector('#studioViewing:first-child #studioReceived:visible');
    assert.equal(await host.inputValue('#viewHeight'),'1080');
    assert.equal(await host.textContent('#studioTab'),tr('Трансляция'));
    assert(!await host.isVisible('#settingsDialog'));
    const panel=host.locator('#roomSidebar');
    const shot=async(page,name)=>{
      if(!process.env.LINK_UI_QA_IMAGES)return;
      await fs.mkdir(process.env.LINK_UI_QA_IMAGES,{recursive:true});
      await page.locator('#roomSidebar').screenshot({animations:'disabled',path:path.join(process.env.LINK_UI_QA_IMAGES,name+'-'+language+'.png')});
    };
    for(const width of [1920,1440,1280,1024,840,640,390]){
      await host.setViewportSize({width,height:780});
      await host.waitForTimeout(100);
      await shot(host,'room-stream-'+width);
      const problems=await panel.evaluate(el=>{
        const nodes=[el,...el.querySelectorAll('header,.room-tabs,[role=tab],#studioDock,#pref-stream,#pref-stream .field,#pref-stream .button')];
        return nodes.filter(n=>n.clientWidth&&n.scrollWidth>n.clientWidth+1).map(n=>n.id||n.className);
      });
      assert.deepEqual(problems,[],'stream panel width '+width+' '+JSON.stringify(problems));
    }
    await host.setViewportSize({width:1280,height:720});
    for(const [key,id] of [['ArrowLeft','playTab'],['ArrowLeft','chatHeading'],['End','studioTab'],['ArrowRight','chatHeading'],['ArrowLeft','studioTab']]){
      await host.keyboard.press(key);
      await host.waitForSelector('#'+id+'[aria-selected="true"]:focus');
      assert.equal(await panel.locator('[role=tabpanel]:visible').count(),1);
      assert.equal(await panel.locator('[role=tab][tabindex="0"]').count(),1);
      if(id==='chatHeading')await shot(host,'room-chat');
    }
    await host.selectOption('#viewHeight','720');
    assert.equal(await host.inputValue('#playerQuality'),'720');
    await host.click('#togglePanelBtn');
    assert.equal(await host.inputValue('#chatInput'),'Local draft');
    await host.click('#settingsBtn');await host.click('[data-pane=stream]');
    await host.waitForSelector('#studioTab[aria-selected=true]');
    assert.equal(await host.inputValue('#viewHeight'),'720');
    await host.keyboard.press('Escape');
    await host.waitForSelector('#studioBtn:focus');
    assert(await panel.isHidden());
    await host.click('#studioBtn');await host.click('#closeSettingsDialog');
    assert(await panel.isHidden());
    await host.waitForFunction(async b=>{const r=await receivedScreen();return r.frames>b.frames&&r.bytes>b.bytes;},before);
    assert(await host.evaluate(()=>window.originalStream===document.querySelector('#remoteVideo').srcObject),'switching tabs must preserve the player');
    await host.click('#navFriends');await host.click('#settingsBtn');await host.click('[data-pane=stream]');
    await host.waitForSelector('#settingsDialog:modal #pref-stream');
    assert.equal(await host.inputValue('#viewHeight'),'720');await host.click('#closeSettingsDialog');
    await guest.bringToFront();await guest.click('#studioBtn');
    await guest.waitForSelector('#studioLive:visible');
    assert(await guest.locator('#studioSending:first-child').isVisible());
    await shot(guest,'room-live');
    await guest.keyboard.press('ArrowLeft');await guest.waitForSelector('#chatHeading:focus');
    await host.bringToFront();await host.click('#networkHelpBtn');
    await host.fill('#helpSearch',language==='ru'?'значок с ползунками':'sliders icon');
    await host.press('#helpSearch','Enter');
    await host.locator('[data-help-topic=screen] mark').first().waitFor();
    await host.keyboard.press('Escape');
    await host.click('#helpExamplesTitle');
    for(const [id,caption] of [['call',tr('Трансляция')],['play',language==='ru'?'Динамик внизу':'The speaker at the bottom']]){
      await host.locator('[data-clip='+id+']').press('Enter');
      await host.waitForFunction(text=>{
        const cues=document.querySelector('#helpVideo').textTracks[0]?.cues;
        return Array.from(cues||[]).some(c=>c.text.includes(text));
      },caption);
      const clip=await host.locator('#helpVideo').evaluate(async(video,caption)=>{
        const mark=Array.from(video.textTracks[0].cues).find(c=>c.text.includes(caption));
        if(!mark||video.autoplay||!video.paused)return null;
        // The isolated static fixture does not implement byte ranges.
        await video.play();video.playbackRate=video.duration<50?3:8;
        return (mark.startTime+mark.endTime)/2;
      },caption);
      assert(clip,id+' lesson must include the stream controls');
      await host.waitForFunction(time=>document.querySelector('#helpVideo').currentTime>=time,clip,{timeout:35000}).catch(async error=>{
        console.error(id,clip,await host.locator('#helpVideo').evaluate(el=>({speed:el.playbackRate,time:el.currentTime,duration:el.duration,paused:el.paused})));throw error;
      });
      assert(await host.locator('#helpVideo').evaluate((video,caption)=>{
        video.pause();
        return video.videoWidth>0&&video.getVideoPlaybackQuality().totalVideoFrames>0&&
          Array.from(video.textTracks[0].activeCues).some(c=>c.text.includes(caption));
      },caption),id+' caption and playback must coincide');
      const name=id==='call'?'room-lesson-':'play-lesson-';
      if(process.env.LINK_UI_QA_IMAGES)await host.locator('#helpVideo').screenshot({path:path.join(process.env.LINK_UI_QA_IMAGES,name+language+'.png')});
    }
    console.log('PASS',language,'room tabs, hidden play tab, keyboard, widths, draft, shared stream settings',await host.evaluate(()=>receivedScreen()));
    return;
  }
  if(process.env.LINK_QA_STREAM_AUDIO==='1'){
    const control=host.locator('#recoverStreamSound');
    assert(await guest.locator('#recoverStreamSound').isHidden());
    await control.waitFor();
    assert.equal(await control.getAttribute('aria-label'),tr('Восстановить звук'));
    await host.waitForFunction(()=>streamConsumer()&&!streamConsumer().paused&&!streamConsumer().srcObject.getAudioTracks()[0].muted).catch(async e=>{
      console.log('screen audio QA',await host.evaluate(()=>({consumers:soundConsumers.map(a=>[a.paused,a.srcObject?.getAudioTracks()[0]?.muted]),found:!!streamConsumer()})),
        await guest.evaluate(()=>({status:document.querySelector('#broadcastStatus').dataset.audio,checked:document.querySelector('#withSystemAudio').checked})));
      throw e;
    });
    await host.focus('#playerVolume');await host.keyboard.press('ArrowLeft');
    const previous=await host.inputValue('#playerVolume');
    await host.evaluate(()=>{window.broken=streamConsumer();window.oldVideo=document.querySelector('#remoteVideo').srcObject;broken.pause();});
    await host.waitForFunction(()=>!broken.srcObject&&streamConsumer()&&!streamConsumer().paused,null,{timeout:14500});
    const before=await host.evaluate(()=>{window.repaired=streamConsumer();return receivedScreen();});
    await control.focus();await host.keyboard.press('Enter');
    await host.waitForFunction(()=>!repaired.srcObject&&streamConsumer()&&!streamConsumer().paused);
    await host.waitForSelector('#recoverStreamSound[aria-busy=false]');
    assert(await control.evaluate(el=>document.activeElement===el),'manual recovery keeps keyboard focus');
    let after=before;
    const until=Date.now()+10000;
    while(Date.now()<until&&(after.frames<before.frames+4||after.bytes<=before.bytes)){
      await host.waitForTimeout(200);
      after=await host.evaluate(()=>receivedScreen());
    }
    assert(await host.evaluate(()=>oldVideo===document.querySelector('#remoteVideo').srcObject));
    assert.equal(await host.inputValue('#playerVolume'),previous);
    assert(after.bytes>before.bytes&&after.frames>=before.frames+4,JSON.stringify({before,after}));
    console.log('PASS automatic and keyboard screen sound recovery, stable video and level',language,after.frames-before.frames,after.bytes-before.bytes);
  }
  const speakers=host.locator('#streamSpeakers li');
  const thumb=host.locator('.voice-tile[data-slot="1"]');
  for(const page of [host,guest]){
    if(await page.locator('#micBtn').getAttribute('aria-pressed')!=='true')await page.click('#micBtn');
  }
  await host.bringToFront();await host.click('#fullscreenBtn');await host.waitForFunction(()=>document.fullscreenElement?.id==='streamStage');
  if(process.env.LINK_QA_STREAM_AUDIO==='1'){
    const control=host.locator('#recoverStreamSound');
    assert(await host.locator('#watchBuffer').isEnabled());
    await host.mouse.move(160,90);
    await host.waitForSelector('#streamStage.controls-asleep');
    await host.keyboard.press('Tab');
    await host.waitForSelector('#streamStage:not(.controls-asleep)');
    const limit=host.locator('#playerQuality');
    await limit.focus();
    await host.keyboard.press('ArrowDown');
    const picker=await limit.evaluate(el=>el.contains(document.activeElement)&&document.activeElement!==el);
    if(picker){
      await host.keyboard.press('Escape');
      assert(await limit.evaluate(el=>document.activeElement===el&&document.fullscreenElement?.id==='streamStage'));
      await host.keyboard.press('Space');await host.keyboard.press('ArrowDown');await host.keyboard.press('Enter');
    }
    assert.equal(await host.inputValue('#viewHeight'),'720');
    assert(await limit.evaluate(el=>document.activeElement===el));
    if(picker)await host.keyboard.press('Space');
    await host.keyboard.press('Home');
    if(picker)await host.keyboard.press('Enter');
    assert.equal(await host.inputValue('#viewHeight'),'0');
    const mute=host.locator('#playerMute'),beforeMute=await host.inputValue('#playerVolume');
    assert(await guest.locator('#playerMute').isHidden());
    await mute.press('Space');assert.equal(await mute.getAttribute('aria-pressed'),'true');
    assert(await host.locator('#playerVolume').isDisabled());
    assert(await mute.evaluate(el=>document.activeElement===el));
    await mute.press('Enter');assert.equal(await mute.getAttribute('aria-pressed'),'false');
    assert.equal(await host.inputValue('#playerVolume'),beforeMute);
    assert(await host.locator('#playerVolume').isEnabled());
    assert(await mute.evaluate(el=>document.activeElement===el));
    assert(await host.evaluate(()=>document.fullscreenElement?.id==='streamStage'));
    await host.selectOption('#watchBuffer','500');
    assert.equal(await host.inputValue('#watchBuffer'),'500');
    await host.evaluate(()=>{window.fullscreenSound=streamConsumer();});
    await host.focus('#playerVolume');await host.keyboard.press('Home');
    await control.focus();await host.keyboard.press('Enter');
    await host.waitForFunction(()=>document.querySelector('#playerSoundNotice').textContent.includes(
      document.documentElement.lang==='ru'?'Звук выключен у вас':'Your audio is off'));
    assert(await host.locator('#streamStage #playerSoundNotice').isVisible());
    assert.equal(await host.inputValue('#playerVolume'),'0');
    assert(await host.evaluate(()=>streamConsumer()===fullscreenSound));
    await host.focus('#playerVolume');await host.keyboard.press('ArrowRight');
    await control.focus();
    await host.keyboard.press('Enter');
    await host.waitForFunction(()=>!fullscreenSound.srcObject&&streamConsumer()&&!streamConsumer().paused);
    assert(await host.evaluate(()=>document.fullscreenElement?.id==='streamStage'));
    assert.equal(await host.inputValue('#watchBuffer'),'500');
    await host.selectOption('#watchBuffer','0');assert.equal(await host.inputValue('#watchBuffer'),'0');
    await host.focus('#playerVolume');await host.keyboard.press('Home');
    const volume=host.locator('#playerVolume'),bounds=await volume.boundingBox();
    assert(bounds.height>=20);
    await volume.click({position:{x:bounds.width/2,y:2}});
    assert.equal(await host.inputValue('#playerVolume'),'100');
    await host.mouse.move(160,host.viewportSize().height-36);await host.locator('#playerVolumeLabel').click();
    assert(await host.evaluate(()=>{const r=document.querySelector('#playerBar');return r.scrollWidth<=r.clientWidth+1;}));
    const viewport=host.viewportSize();
    for(const width of [viewport.width,1920,1192,1062,1024,902,840,660,640,520,380]){
      await host.setViewportSize({...viewport,width});
      await host.mouse.move(160,viewport.height-34);
      const layout=await host.locator('#playerBar').evaluate(bar=>{
        const buttons=[...bar.querySelectorAll('button,select,input')].filter(el=>el.offsetWidth);
        const box=el=>el.getBoundingClientRect();
        const inside=el=>box(el).left>=box(bar).left&&box(el).right<=box(bar).right;
        const fit=el=>el.scrollWidth<=el.clientWidth+1;
        return {width:bar.clientWidth,height:bar.offsetHeight,
          ok:fit(bar)&&fit(bar.querySelector('#stageName'))&&fit(bar.querySelector('#playerFormat'))&&
            buttons.length===8&&buttons.every(inside)&&buttons.every((a,i)=>buttons.slice(i+1).every(b=>
              box(a).right<=box(b).left||box(b).right<=box(a).left||box(a).bottom<=box(b).top||box(b).bottom<=box(a).top))};
      });
      if(process.env.LINK_AUDIO_CAPTURE){
        await host.waitForTimeout(200);
        const name='sound-'+language+(width===viewport.width?'':'-'+width)+'.png';
        await host.locator('#playerBar').screenshot({path:path.join(process.env.LINK_AUDIO_CAPTURE,name)});
      }
      assert(layout.ok,JSON.stringify({width,layout}));
      if(width>=660)assert(layout.height<=72,JSON.stringify({width,layout}));
    }
    await host.setViewportSize(viewport);
    const pin=host.locator('#pinPlayer');
    await pin.focus();await host.keyboard.press('Space');assert.equal(await pin.getAttribute('aria-pressed'),'true');
    await host.keyboard.press('Space');assert.equal(await pin.getAttribute('aria-pressed'),'false');
  }
  assert.equal(await speakers.count(),0);
  await guest.evaluate(()=>qaTalk(true));
  await speakers.filter({hasText:'Борис'}).waitFor();
  await host.evaluate(()=>qaTalk(true));await host.waitForFunction(()=>document.querySelectorAll('#streamSpeakers li').length===2);
  assert.equal(await speakers.first().evaluate(el=>getComputedStyle(el).pointerEvents),'none');
  if(process.env.LINK_UI_QA_IMAGES){
    await fs.mkdir(process.env.LINK_UI_QA_IMAGES,{recursive:true});
    await host.screenshot({path:path.join(process.env.LINK_UI_QA_IMAGES,'fullscreen-speakers-'+language+'.png')});
  }
  await guest.evaluate(()=>qaTalk(false));await speakers.filter({hasText:'Борис'}).waitFor({state:'detached'});
  assert.equal(await speakers.count(),1);
  await guest.evaluate(()=>qaTalk(true));await speakers.filter({hasText:'Борис'}).waitFor();
  await guest.click('#micBtn');await speakers.filter({hasText:'Борис'}).waitFor({state:'detached'});
  await host.focus('#exitPlayer');await host.keyboard.press('Enter');
  await host.waitForFunction(()=>!document.fullscreenElement&&!document.querySelector('#streamSpeakers li'));
  await thumb.waitFor();await host.click('#micBtn');
  console.log('PASS fullscreen speakers: silence, simultaneous local and decoded remote voice, mute and keyboard exit');
  await host.evaluate(()=>{
    const draw=CanvasRenderingContext2D.prototype.drawImage;
    window.qaThumbnailDraws=0;
    CanvasRenderingContext2D.prototype.drawImage=function(...args){
      if(this.canvas.classList.contains('tile-screen-image'))window.qaThumbnailDraws++;
      return draw.apply(this,args);
    };
  });
  await host.click('#navChats');await host.locator('#roomPage').waitFor({state:'hidden'});
  const beforeChat=await host.evaluate(()=>qaThumbnailDraws);
  await new Promise(resolve=>setTimeout(resolve,1200));
  const paused=await host.evaluate(()=>receivedScreen());
  await new Promise(resolve=>setTimeout(resolve,1800));
  assert.equal(await host.evaluate(()=>qaThumbnailDraws),beforeChat,'hidden filmstrip rendered while in personal chats');
  assert.deepEqual(await host.evaluate(()=>receivedScreen()),paused,'hidden room received video after pause');
  await host.click('#navRoom');await watch.waitFor();await watch.click();await host.waitForFunction(before=>qaThumbnailDraws>before,beforeChat);
  const first=await host.evaluate(()=>receivedScreen());
  let last=first;
  const deadline=Date.now()+12000;
  while(Date.now()<deadline && (last.bytes<=first.bytes || last.frames<first.frames+4)){
    await new Promise(resolve=>setTimeout(resolve,250));
    last=await host.evaluate(()=>receivedScreen());
  }
  assert(last.bytes>first.bytes && last.frames>=first.frames+4,JSON.stringify({first,last}));
  assert.equal(await host.textContent('#stageTitle'),tr('Экран · ')+'Борис');
  assert.equal(await host.textContent('#stageBadge'),tr('В эфире'));
  assert.equal(await host.locator('.tile-watch:visible').count(),0);
  await host.click('#closeScreenView');await watch.waitFor();
  await host.waitForFunction(()=>document.querySelector('#remoteVideo').srcObject===null);
  await new Promise(resolve=>setTimeout(resolve,1200));const stopped=await host.evaluate(()=>receivedScreen());
  await new Promise(resolve=>setTimeout(resolve,1600));assert.deepEqual(await host.evaluate(()=>receivedScreen()),stopped,'stop watch left screen RTP active');
  await watch.click();await host.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0);
  await host.evaluate(()=>roomFixture.emit({type:'window-hidden'}));
  await watch.waitFor();await host.waitForFunction(()=>document.querySelector('#remoteVideo').srcObject===null);
  await new Promise(resolve=>setTimeout(resolve,1200));const minimized=await host.evaluate(()=>receivedScreen());
  await new Promise(resolve=>setTimeout(resolve,1600));assert.deepEqual(await host.evaluate(()=>receivedScreen()),minimized,'minimized window kept receiving screen RTP');
  await host.evaluate(()=>roomFixture.emit({type:'window-visible'}));
  await watch.waitFor();
  assert(await host.evaluate(()=>document.querySelector('#remoteVideo').srcObject===null));
  await watch.click();await host.waitForFunction(()=>document.querySelector('#remoteVideo').videoWidth>0);
  await host.setViewportSize({width:1426,height:933});await roomChat(host);
  await host.fill('#chatInput','Всё видно');await host.press('#chatInput','Enter');
  await guest.locator('#chatMessages').getByText('Всё видно',{exact:true}).waitFor();
  await roomMix(host,1);await host.focus('#menu-mix-1-system');await host.keyboard.press('Home');await host.keyboard.press('ArrowRight');
  assert.equal(await host.inputValue('#menu-mix-1-system'),'1');
  await closeRoomMenu(host);
  if(process.env.LINK_UI_QA_IMAGES){
    await fs.mkdir(process.env.LINK_UI_QA_IMAGES,{recursive:true});
    await host.locator('#toast').waitFor({state:'hidden'});
    await host.screenshot({path:path.join(process.env.LINK_UI_QA_IMAGES,'live-room-'+language+'.png')});
  }
  await share(host);
  await host.waitForFunction(()=>document.querySelectorAll('.tile-watch:not([hidden])').length===1);
  const remoteScreen=host.getByRole('button',{name:tr('Смотреть трансляцию ')+'Борис',exact:true});
  await remoteScreen.focus();await remoteScreen.press('Enter');
  assert.equal(await watch.getAttribute('aria-pressed'),'true');
  assert.equal(await host.textContent('#stageTitle'),tr('Экран · ')+'Борис');
  await host.click('#stopShareBtn');await guest.click('#stopShareBtn');
  await host.waitForFunction(()=>!document.querySelector('#stageEmpty').hidden||document.querySelector('#streamStage .voice-tile'));
  assert.equal(await host.locator('#roomFilmstrip').isVisible(),false);
  assert.equal(await host.locator('.tile-screen-image').count(),0);
  console.log('PASS room screen, filmstrip, keyboard switch, local mixer and chat',JSON.stringify({language,frames:last.frames-first.frames,bytes:last.bytes-first.bytes}));
};
