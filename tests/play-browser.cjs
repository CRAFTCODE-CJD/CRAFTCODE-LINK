'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {playIPC}=require('../src/play/ipc.cjs');

module.exports=async function playBrowser(host,guest,lang){
  const native=process.env.LINK_QA_PLAY_WINDOW==='1',record=process.env.LINK_RECORD_PLAY==='1';
  const network=process.env.LINK_QA_PLAY_NETWORK==='1'?await require('./play-network.cjs')():null;
  const tutorial=record?require('./play-tutorial.cjs')():null;
  const game=native?await require('./play-windows.cjs').game():null;
  const target=game?.target||{window:22,process:23,thread:24,started:'25'};
  const token=randomUUID(),bridges=[],writes=[],errors=[],log=[];
  let emergency,hostPanel;
  const shot=async(page,key)=>{
    if(tutorial)await tutorial.shot(page,key);
    if(!tutorial&&!network&&!native&&['source','offer','accept'].includes(key)){
      const size=page.viewportSize();
      try{
        await page.setViewportSize({width:800,height:560});
        const dialog=page.locator(key==='source'?'#sourceDialog':'#playDialog');
        await page.waitForTimeout(160);
        const box=await dialog.evaluate(d=>({
          x:d.scrollWidth-d.clientWidth,
          clipped:[...d.querySelectorAll('button:enabled,input:enabled,select:enabled')].filter(el=>el.offsetWidth&&el.getBoundingClientRect().right>d.getBoundingClientRect().right+1).map(el=>el.id)
        }));
        assert(box.x<=1,key+' dialog must not scroll horizontally');
        assert.deepEqual(box.clipped,[]);
        if(key==='accept'&&!await page.locator('#playTestPad').isHidden()){
          const acceptBox=await page.locator('#playAccept').boundingBox();
          assert.ok(acceptBox.y+acceptBox.height<=page.viewportSize().height-14,'timed decision must be visible without scrolling');
        }
        if(process.env.LINK_UI_QA_IMAGES)await page.screenshot({path:path.join(process.env.LINK_UI_QA_IMAGES,'play-'+lang+'-'+key+'-small.png')});
      }finally{await page.setViewportSize(size);}
    }
    if(!process.env.LINK_UI_QA_IMAGES)return;
    const dest=process.env.LINK_UI_QA_IMAGES;
    await fs.mkdir(dest,{recursive:true});
    await page.waitForTimeout(230);
    await page.screenshot({path:path.join(dest,'play-'+lang+'-'+key+'.png')});
  };
  const display=lane=>host.evaluate(lane=>window.testLane=lane,lane).catch(e=>errors.push(e.message));
  try{
    if(game)require('node:readline').createInterface({input:game.child.stdout}).on('line',line=>{
      const match=/^state (\d+) /.exec(line);
      if(match)void display(Number(match[1]));
    });
    for(const page of [host,guest]){
      const owner=page===host,peer=owner?'guest':'host';
      const endpoint={room:{},link:{card:{id:peer,device:peer}},wire:{},role:owner?'host':'guest'};
      let handler;
      const bridge=playIPC({
        overlay:args=>{
          hostPanel=args;
          if(!game)return {close(){}};
          return require('../src/play/device.cjs').watchGame(target,kind=>{
            if(kind==='active'||kind==='busy'||kind==='inactive')args.foreground(kind!=='inactive');
            if(kind==='unavailable')args.gone();
          });
        },
        seats:async target=>native?require('../src/play/device.cjs').availableSeats(target):'turn',
        handle:(_,fn)=>handler=fn,route:id=>id===peer?endpoint:null,focused:()=>true,
        shortcut:{register:(_,fn)=>{emergency=fn;return true;},unregister:()=>{emergency=null;}},
        emit:event=>{
          if(event.snapshot)log.push([peer,event.snapshot.peers[0]?.phase,event.snapshot.reason]);
          void page.evaluate(event=>roomFixture.emit(event),event).catch(e=>errors.push(e.message));
        },
        open:async args=>{
          assert.deepEqual(args.target,target);
          const device=native?await require('../src/play/device.cjs').openDevice(args):null;
          return {close(){device?.close();},write(frame){
            writes.push(frame);
            if(device)return device.write(frame);
            if(network)network.input(frame,display);
            else if(frame[0]&16)void display(2);
            return true;
          }};
        }
      });
      bridges.push(bridge);
      await page.exposeFunction('playCommand',raw=>handler(raw));
      await page.exposeFunction('chooseGame',request=>{
        assert.ok(owner&&request.play&&request.id==='window:22:0'&&!request.withAudio);
        bridge.selection(token,target);
        return {token};
      });
      if(network)await network.install(page);
      await page.evaluate(demo=>{
        window.qaScreenCapture=true;
        window.craftlink.play=window.playCommand;
        const preview=document.createElement('canvas');preview.width=300;preview.height=165;
        const ctx=preview.getContext('2d');ctx.fillStyle='#111824';ctx.fillRect(0,0,300,165);ctx.fillStyle='#c9dbe8';ctx.font='600 10px sans-serif';ctx.fillText('FIVE LANES',8,25);
        for(let i=0;i<5;i++){ctx.fillStyle=i===1?'#62d8c9':'#1f2c39';ctx.fillRect(8+i*57,40,52,80);}
        window.craftlink.sources=async type=>type==='window'?[{id:'window:22:0',name:'Five lanes',type,verifiedWindow:true,scopedAudio:demo,thumbnail:preview.toDataURL()}]:[];
        window.craftlink.selectSource=window.chooseGame;
        const Native=RTCPeerConnection,pcs=[];
        window.RTCPeerConnection=class extends Native{constructor(...a){super(...a);pcs.push(this);}};
        window.stats=async()=>{
          const reports=await Promise.all(pcs.map(pc=>pc.getStats()));
          return reports.flatMap(report=>Array.from(report.values())).filter(r=>r.type==='inbound-rtp'&&r.kind==='video')
            .reduce((acc,r)=>({bytes:acc.bytes+(r.bytesReceived||0),frames:acc.frames+(r.framesDecoded||0)}),{bytes:0,frames:0});
        };
        window.testLane=1;
        navigator.mediaDevices.getDisplayMedia=async()=>{
          const canvas=document.createElement('canvas');canvas.width=960;canvas.height=528;
          const ctx=canvas.getContext('2d');let tick=0;
          function draw(){
            ctx.fillStyle='#111824';ctx.fillRect(0,0,960,528);ctx.fillStyle='#c9dbe8';ctx.font='600 28px sans-serif';ctx.fillText('FIVE LANES',26,78);
            for(let i=0;i<5;i++){
              ctx.fillStyle=window.testLane===i?'#62d8c9':'#1f2c39';ctx.beginPath();
              ctx.roundRect(24+184*i,128,168,256,15);ctx.fill();
            }
            ctx.fillStyle='#9fbfd8';ctx.fillRect(24,422,24+tick++%72*12,8);
          }
          draw();const stream=canvas.captureStream(30);
          const timer=setInterval(()=>stream.getVideoTracks()[0].readyState==='live'?draw():clearInterval(timer),33);
          return stream;
        };
        window.decodedLane=i=>{
          const v=document.querySelector('#remoteVideo');
          if(!v.videoWidth||v.readyState<2)return false;
          const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
          ctx.drawImage(v,0,0,100,60);
          return ctx.getImageData(11+19*i,30,1,1).data[1]>145;
        };
      },record);
    }
    if(network)await network.source(host);
    await host.bringToFront();await host.click('#linkHost');await guest.evaluate(()=>roomFixture.enter());
    for(const page of [guest,host])await page.evaluate(()=>roomFixture.roster());
    await host.waitForSelector('#playBtn:enabled');await shot(host,'room');
    if(network){
      await host.click('#studioBtn');await host.selectOption('#qualitySelect','1440p60');
      await host.click('#closeSettingsDialog');
    }
    await host.click('#playBtn');await shot(host,'intro');
    if(!network&&!record&&!native){
      await host.evaluate(()=>{
        const get=window.craftlink.sources;
        window.sourceChecks=0;
        window.craftlink.sources=async type=>{
          window.sourceChecks++;
          if(window.sourceChecks===1)return [];
          const windows=await get(type);
          return window.sourceChecks===2?windows.map(s=>({...s,verifiedWindow:false})):windows;
        };
      });
    }
    await host.click('#playChoose');
    if(!network&&!record&&!native){
      await host.waitForSelector('#sourcesGrid .source-card:enabled');
      assert.equal(await host.evaluate(()=>window.sourceChecks),3);
      assert.ok(await host.isDisabled('#startShare'));
    }
    await host.click('#sourcesGrid .source-card');
    if(record)await host.uncheck('#withSystemAudio');await shot(host,'source');
    if(!network&&!record&&!native){
      // A transient capture error must leave the selected window retryable,
      // with no automatic second request or offer before explicit consent.
      await host.evaluate(()=>{
        const devices=navigator.mediaDevices,original=devices.getDisplayMedia;
        devices.getDisplayMedia=async()=>{
          devices.getDisplayMedia=original;
          throw new DOMException('Could not start video source','NotReadableError');
        };
      });
      await host.click('#startShare');
      await host.waitForFunction(()=>/Не удалось получить кадр игры|Could not capture the game/.test(document.querySelector('#toast').textContent),null,{timeout:3500});
      assert(await host.isVisible('#sourceDialog'));
      assert(await host.isEnabled('#startShare'));assert.equal(writes.length,0);
    }
    await host.click('#startShare');
    await host.waitForSelector('#playOfferBtn:enabled');
    assert.equal(writes.length,0);
    const both=host.locator('#playMode input[value="both"]');
    assert(await host.isChecked('#playMode input[value="actions"]'));
    await both.check();await host.keyboard.press('ArrowLeft');
    assert(await host.isChecked('#playMode input[value="pointer"]'));
    await host.keyboard.press('ArrowRight');assert(await both.isChecked());
    await shot(host,'offer');await host.click('#playOfferBtn');
    await guest.bringToFront();await guest.click('#playReview');
    assert.ok(await guest.isDisabled('#playAccept'));
    assert.match(await guest.innerText('#playClock'),/\d+/);
    assert(await guest.isHidden('#playAccept')&&await guest.isHidden('#playPreview'));
    await guest.click('#playDecline');
    await host.waitForSelector('#playOfferBtn:enabled');
    assert.equal(writes.length,0);
    await host.bringToFront();await host.selectOption('#playSlot','2');await host.click('#playOfferBtn');
    await guest.bringToFront();await guest.click('#playReview');await shot(guest,'watch');
    if(!network)await guest.evaluate(()=>{
      const pad={index:0,id:'Xbox Demo',connected:true,mapping:'standard',axes:[0,0,0,0],
        buttons:Array.from({length:16},()=>({pressed:false,value:0}))};
      Object.defineProperty(navigator,'getGamepads',{value:()=>[pad]});
      window.qaPad=pad;
    });
    await guest.click('#playWatch');
    await guest.waitForFunction(()=>decodedLane(1));await guest.waitForSelector('#playAccept:enabled');
    await guest.keyboard.press('ArrowRight');assert.equal(writes.length,0);
    await guest.waitForFunction(()=>{const v=document.querySelector('#playPreview');return v.muted&&v.videoWidth>0&&!v.paused&&!v.srcObject.getAudioTracks().length;});
    if(!network){
      await guest.selectOption('#playPad','0');
      await guest.selectOption('#playLayout','swap');
      await guest.selectOption('#playThreshold','0.28');
      await guest.evaluate(()=>{window.qaPad.buttons[0].pressed=true;});
      await guest.waitForSelector('#playPadLights kbd[data-on]');
      assert.equal(await guest.getAttribute('#playPadLights kbd[data-on]','title'),'A · Enter');
      assert.equal(writes.length,0);
      assert.ok(await guest.locator('#playDiagram [data-button="0"][data-on]').count());
      {
        await guest.click('#playInspect');
        await guest.waitForSelector('#inputLab[open]');
        await guest.evaluate(()=>{
          window.qaPad.axes=[-.8,.5,.5,.7];
          window.qaPad.buttons[6].value=.75;
          window.qaPad.buttons[2].pressed=true;
        });
        for(const layout of ['ps5','ps4','switch','xbox']){
          await guest.selectOption('#inputStyle',layout);
          await guest.waitForSelector('#inputDrawing [data-button="0"][data-on]');
          await guest.waitForSelector('#inputDrawing [data-move]');
          await shot(guest,'test-'+layout);
        }
        if(!record){
          // An extra button has a known meaning only for the matching device.
          await guest.evaluate(()=>{
            window.qaPad.id='DualSense';
            window.qaPad.buttons.push({pressed:false,value:0},{pressed:true,value:1});
          });
          await guest.selectOption('#inputStyle','auto');
          await guest.waitForSelector('#inputDrawing [data-button="17"][data-on]');
          await guest.waitForFunction(()=>document.querySelector('#inputCurrent').textContent.match(/Тачпад|Touchpad/));
          await guest.evaluate(()=>{window.qaPad.id='Nintendo Switch Pro Controller';});
          await guest.waitForFunction(()=>document.querySelector('#inputCurrent').textContent.match(/Снимок|Capture/));
          await guest.evaluate(()=>{window.qaPad.mapping='';});
          await guest.waitForSelector('#inputExtras kbd[data-on]');
          assert.equal(await guest.locator('#inputExtras kbd').count(),18);
          assert.equal(await guest.locator('#inputDrawing [data-button="17"]').count(),0);
          await guest.evaluate(()=>{
            window.qaPad.id='Xbox Demo';
            window.qaPad.mapping='standard';
            window.qaPad.buttons.length=16;
          });
          await guest.waitForSelector('#inputExtras',{state:'hidden'});
        }
        await guest.evaluate(()=>{
          window.qaPad.axes=[0,0,0,0];
          window.qaPad.buttons[6].value=0;
          window.qaPad.buttons[2].pressed=false;
        });
        await guest.click('#inputDrawing [data-button="1"]');
        assert.equal(await guest.inputValue('#inputFrom'),'1');
        await guest.click('#inputAdd');
        await guest.fill('#inputName','Five lanes');
        await guest.click('#inputSave');
        await guest.selectOption('#inputTo','4');
        await guest.waitForFunction(()=>/^(Влево|Left)$/.test(document.querySelector('#inputDrawing [data-callout="1"] .assignment').textContent));
        await guest.click('#inputDrawing [data-callout="4"] .assignment');
        assert.equal(await guest.inputValue('#inputFrom'),'4');
        await guest.click('#inputDrawing [data-callout="1"] .tag');
        assert.equal(await guest.inputValue('#inputFrom'),'1');
        await guest.check('#inputMini');
        await guest.focus('#inputZone0');await guest.keyboard.press('ArrowRight');
        await guest.evaluate(()=>{window.qaPad.axes=[.68,-.44,-.27,.45];});
        await guest.waitForSelector('.zone-track.outside');
        assert.equal(await guest.inputValue('#inputZone0'),'13');
        await shot(guest,'mapping');
        await guest.evaluate(()=>{window.qaPad.axes=[0,0,0,0];});
        await guest.selectOption('#inputProfile','0');
        assert.equal(await guest.isChecked('#inputMini'),false);
        await guest.selectOption('#inputProfile','1');
        assert.equal(await guest.inputValue('#inputTo'),'4');
        assert.equal(await guest.isChecked('#inputMini'),true);
        await guest.click('#inspectKeys');
        assert.equal(await guest.locator('.key-deck kbd').count(),104);
        await guest.keyboard.down('KeyW');await guest.keyboard.down('ArrowLeft');await guest.keyboard.down('Space');
        assert.equal(await guest.locator('.key-deck kbd[data-on]').count(),3);
        await shot(guest,'test-keyboard');
        await guest.keyboard.up('KeyW');await guest.keyboard.up('Space');await guest.keyboard.up('ArrowLeft');
        assert.equal(await guest.locator('.key-deck kbd[data-on]').count(),0);
        await guest.selectOption('#inputStyle','iso');
        assert.equal(await guest.locator('.key-deck kbd').count(),105);
        await guest.keyboard.press('Escape');
        await guest.waitForSelector('#inputLab',{state:'hidden'});
        assert.equal(writes.length,0);
      }
      await shot(guest,'pad');
      await guest.evaluate(()=>{window.qaPad.buttons[0].pressed=false;});
      await guest.waitForSelector('#playPadLights kbd[data-on]',{state:'hidden'});
    }
    const directFull=!network&&!record&&!native;
    if(directFull)await guest.check('#playLarge');
    await shot(guest,'accept');
    if(game){
      game.child.stdin.write('minimize\n');await game.expect(/^minimized$/);
      await guest.waitForTimeout(140);
    }
    await guest.click('#playAccept');
    if(game){
      await guest.waitForFunction(()=>/возврата ведущего|Waiting for host/i.test(document.getElementById('playDetail').textContent));
      assert.equal(writes.length,0);
      game.child.stdin.write('restore\n');await game.expect(/^restored$/);
    }
    await guest.waitForSelector('#playSurface:visible');
    await guest.waitForFunction(()=>!document.querySelector('#playPreview').srcObject);
    if(!network)await guest.waitForSelector('#playMini:not([hidden]) .pad-figure');
    if(directFull){
      await guest.waitForFunction(()=>document.fullscreenElement?.id==='streamStage');
      assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface');
      await guest.keyboard.press('f');await guest.waitForFunction(()=>!document.fullscreenElement);
      await guest.waitForTimeout(330);
    }
    if(network){
      await network.measure(host,guest);
      emergency();await guest.waitForSelector('#playSurface',{state:'hidden'});
      assert.deepEqual(errors,[]);return;
    }
    await guest.waitForTimeout(70);
    await guest.evaluate(()=>{window.qaPad.axes[0]=.36;});
    await guest.waitForFunction(()=>decodedLane(2));
    await guest.evaluate(()=>{window.qaPad.axes[0]=0;});
    await guest.waitForTimeout(100);
    await shot(guest,'turn');
    const stats=await guest.evaluate(()=>stats());assert.ok(stats.bytes>0&&stats.frames>0);
    assert.ok(writes.some(f=>f[0]===16));assert.equal(writes.at(-1)[0],0);
    if(game){await game.expect(/^state 2 2 0$/);await game.expect(/^state 2 0 0$/);}
    if(record){
      await guest.click('#playFullscreen');await guest.waitForFunction(()=>document.fullscreenElement?.id==='streamStage');
      await shot(guest,'full');await guest.keyboard.press('f');await guest.waitForFunction(()=>!document.fullscreenElement);
    }else{
      for(const key of ['Shift','Control','Alt','Shift+ArrowUp']){
        await guest.keyboard.press(key);
        assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface',key);
      }
      await guest.click('#fullscreenBtn');
      await guest.waitForFunction(()=>document.fullscreenElement?.id==='streamStage');
      await guest.waitForTimeout(500);
      assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface','fullscreen must preserve control');
      await guest.mouse.move(600,guest.viewportSize().height-18);
      const volume=guest.locator('#playerVolume');
      if(await volume.isVisible()){
        const before=await volume.inputValue();
        const bounds=await volume.boundingBox();await volume.click({position:{x:12,y:Math.floor(bounds.height/2)}});
        assert.notEqual(await volume.inputValue(),before);
        assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface','volume must preserve control');
      }
      await guest.click('#exitPlayer');
      await guest.waitForFunction(()=>!document.fullscreenElement);
      await guest.waitForTimeout(500);
      assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface','exit must preserve control');
      await guest.keyboard.press('f');await guest.waitForFunction(()=>document.fullscreenElement?.id==='streamStage');
      await shot(guest,'full');
      await guest.click('#playFullscreen');await guest.waitForFunction(()=>!document.fullscreenElement);
      assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface');
    }
    const watchingOnly=async()=>guest.waitForSelector('#playSurface',{state:'hidden'});
    const playing=async()=>guest.waitForSelector('#playSurface:visible');
    const beforePause=hostPanel.read().peers[0].grant;
    const offers=()=>log.filter(entry=>entry[0]==='guest'&&entry[1]==='offered').length;
    const beforeOffers=offers();
    await guest.keyboard.press('p');await watchingOnly();await guest.waitForSelector('#playResume:visible');
    assert(await guest.isVisible('#playDetail'));
    await shot(guest,'pause');
    assert.equal(await guest.locator('#playMini svg').count(),0);
    const n=writes.length;
    await guest.keyboard.press('ArrowRight');await guest.waitForTimeout(425);assert.equal(writes.length,n);
    await guest.click('#playResume');await playing();
    if(!record){
      await guest.click('#playPause');await watchingOnly();await guest.waitForSelector('#playResume:visible');
      await guest.keyboard.press('p');await playing();
      await guest.keyboard.down('ArrowRight');if(game)await game.expect(/^state 3 2 0$/);
      if(game){
        game.child.stdin.write('minimize\n');await game.expect(/^minimized$/);
        await game.expect(/^state 3 0 0$/);
      }else hostPanel.foreground(false);
      await watchingOnly();
      await guest.keyboard.up('ArrowRight');
      await guest.waitForTimeout(500);
      assert.equal(hostPanel.read().peers[0].phase,'paused');
      if(game){game.child.stdin.write('restore\n');await game.expect(/^restored$/);}
      else hostPanel.foreground(true);
      await playing();
      await guest.evaluate(()=>roomFixture.emit({type:'window-hidden'}));await watchingOnly();
      await guest.waitForTimeout(500);
      await guest.evaluate(()=>roomFixture.emit({type:'window-visible'}));await playing();
      await guest.mouse.move(600,guest.viewportSize().height-1);
      const screen=guest.locator('#streamStage');const b=await screen.boundingBox();
      await guest.mouse.move(b.x+b.width/2,b.y+b.height-10);await guest.click('#closeScreenView');
      await watchingOnly();await guest.waitForSelector('#playResume:visible');
      await guest.click('#playResume');await playing();
      assert.equal(hostPanel.read().peers[0].grant,beforePause);
      assert.equal(offers(),beforeOffers);
      if(!game){
        const box=await guest.locator('#remoteVideo').boundingBox();
        const width=Math.min(box.width,box.height*960/528);
        const centerX=box.x+box.width/2,centerY=box.y+box.height/2;
        const start=writes.length;
        await guest.mouse.move(centerX-width*.25,centerY,{steps:10});
        await guest.waitForTimeout(140);
        assert(Math.abs(writes.at(-1)[1]-16384)<350,'unpressed pointer uses latest position');
        await guest.mouse.down();
        await guest.mouse.move(centerX+width*.25,centerY,{steps:6});await guest.mouse.up();
        await guest.waitForTimeout(140);
        const drag=writes.slice(start);
        assert(drag.some(f=>f[0]===1&&Math.abs(f[1]-16384)<350));
        assert.equal(drag.at(-1)[0],0);
        assert(Math.abs(drag.at(-1)[1]-49151)<350,'release uses newest coordinate');
      }
    }
    await guest.keyboard.down('ArrowRight');
    if(game)await game.expect(/^state 4 2 0$/);
    emergency();await guest.waitForSelector('#playSurface',{state:'hidden'});
    if(game)await game.expect(/^state 4 0 0$/);
    await guest.waitForSelector('#playEnded:visible');
    assert.match(await guest.innerText('#playResult'),/ведущим|host/i);
    if(tutorial){await shot(guest,'end');await tutorial.encode();}
    const count=writes.length;
    await guest.keyboard.up('ArrowRight');await guest.keyboard.press('ArrowRight');
    await guest.waitForTimeout(400);assert.equal(writes.length,count);
    assert.equal(emergency,null);assert.deepEqual(errors,[]);
    console.log(JSON.stringify({test:'play',lang,native,video:'canvas feedback',...stats,actions:count}));
  }catch(e){
    console.error(log.slice(-12),errors.slice(-2),{recentTestMasks:writes.slice(-12).map(state=>state[0])});
    for(const page of [host,guest]){
      await shot(page,page===host?'error-host':'error-guest');
      console.error(await page.evaluate(()=>[document.querySelector('#toast').textContent,document.querySelector('#playStatus').textContent,document.querySelector('#playState').textContent,document.querySelector('dialog[open]')?.id]));
    }
    throw e;
  }finally{for(const bridge of bridges)bridge.reset();await game?.close();network?.close();}
};
