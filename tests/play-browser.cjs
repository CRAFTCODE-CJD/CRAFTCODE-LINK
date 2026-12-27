'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
module.exports=async function playBrowser(host,guest,lang,source=path.resolve(__dirname,'../src/renderer'),delegated=null){
  const {playIPC}=require(path.join(source,'../play/ipc.cjs'));
  const native=process.env.LINK_QA_PLAY_WINDOW==='1',record=process.env.LINK_RECORD_PLAY==='1';
  const network=process.env.LINK_QA_PLAY_NETWORK==='1'?await require('./play-network.cjs')():null;
  const rejoin=process.env.LINK_QA_REJOIN==='1';
  if(delegated)assert(rejoin,'LINK_QA_DELEGATED_RETURN requires LINK_QA_REJOIN=1');
  if(rejoin)assert(!network&&!native&&!record,'Reconnect QA runs on the isolated two-browser fixture');
  const tutorial=record?require('./play-tutorial.cjs')():null;
  const game=native?await require('./play-windows.cjs').game():null;
  const target=game?.target||{window:22,process:23,thread:24,started:'25'};
  const token=randomUUID(),bridges=[],writes=[],errors=[],log=[],routes=[];
  const chromeSearch=process.env.LINK_QA_WINDOW_HELP==='1'&&process.env.LINK_QA_CHROME_SEARCH==='1';
  let emergency,hostPanel,typingStatus,simulatedSeats=chromeSearch?'turn-chrome':'turn';
  const shot=async(page,key)=>{
    if(tutorial)await tutorial.shot(page,key);
    if(!tutorial&&!network&&!native&&['request','intro','source','offer','accept'].includes(key)){
      const size=page.viewportSize();
      try{
        await page.setViewportSize({width:800,height:560});
        const dialog=page.locator(key==='source'?'#sourceDialog':'#playDialog');
        await page.waitForTimeout(160);
        const box=await dialog.evaluate(d=>({
          x:d.scrollWidth-d.clientWidth,
          clipped:[...d.querySelectorAll('button:enabled,input:enabled,select:enabled')].filter(el=>el.offsetWidth&&el.getBoundingClientRect().right>d.getBoundingClientRect().right+1).map(el=>el.id)
        }));
        const inside=await dialog.evaluate(d=>d.getBoundingClientRect().right<=innerWidth+1&&d.getBoundingClientRect().left>=-1);
        assert(inside,key+' panel must fit inside the window');
        assert(box.x<=1,key+' dialog must not scroll horizontally');
        assert.deepEqual(box.clipped,[]);
        if(key==='request'||key==='intro'){
          const primary=key==='request'?'#playAsk':'#playChoose';
          assert(await dialog.evaluate((d,id)=>{
            const r=d.querySelector(id).getBoundingClientRect(),p=d.getBoundingClientRect();
            return r.y>=p.y&&r.bottom<=p.bottom+1;
          },primary),primary+' should fit without scrolling');
        }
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
  let silence=false,holdPause=false,delayedPause=null;
  const tickTimes={sent:0,received:0};
  const markTick=key=>{tickTimes[key]=Math.round(performance.now());};
  // Pixel checks can force GPU readback. Also require an uninterrupted
  // run of acknowledged input after decoding each recovery scene.
  const sustained=async(player=guest)=>{
    const at=log.length;
    const start=writes.length;
    await player.waitForTimeout(800);
    assert(log.slice(at).every(row=>row[1]==='active'),'a second pause interrupted ongoing input');
    assert(bridges.every(b=>b.snapshot().peers[0]?.phase==='active'));
    assert(writes.length>start,'fresh snapshots reached the host');
    assert.equal(await player.evaluate(()=>document.activeElement?.id),'playSurface');
  };
  const checkRejoin=rejoin?async(paused=false)=>{
    if(!paused&&process.env.LINK_QA_ROOM_RETURN==='1')
      await require('./play-room-return.cjs')({host,guest,bridges,writes,display,sustained,mute:value=>{silence=value;}});
    if(process.env.LINK_QA_RETURN_CANCEL)return;
    const active=()=>bridges.map(b=>b.snapshot().peers[0]);
    const prior=active();
    assert.ok(prior.every(p=>p?.resumable&&p.phase==='active'&&p.grant),'both peers negotiated return');
    assert.equal(prior[0].grant,prior[1].grant);
    if(paused){
      await guest.keyboard.press('p');
      await guest.waitForSelector('#playResume:visible');
      await guest.waitForSelector('#playSurface',{state:'hidden'});
    }
    const video=()=>guest.evaluate(async()=>({
      ...await window.stats(),track:document.querySelector('#remoteVideo').srcObject?.getVideoTracks()[0]?.id
    }));
    const before=await video();
    assert.ok(before.track&&before.frames&&before.bytes);
    await guest.evaluate(()=>window.testPlayDrop());
    await guest.waitForSelector('#playSurface',{state:'hidden'});
    if(paused){
      await guest.waitForSelector('#playResume',{state:'hidden'});
      await guest.waitForSelector('#playResume:visible',{timeout:14000});
      const idle=writes.length;
      await display(1);await guest.waitForFunction(()=>decodedLane(1));
      await guest.keyboard.press('ArrowRight');await guest.waitForTimeout(380);
      assert.equal(writes.length,idle,'no control after reconnect during manual pause');
      assert(active().every(p=>p?.phase==='paused'&&p.grant&&p.grant!==prior[0].grant));
      assert(await guest.isHidden('#playSurface'));
      await guest.click('#playResume');
    }
    await guest.waitForSelector('#playSurface:visible',{timeout:14000});
    await guest.waitForFunction(()=>document.activeElement?.id==='playSurface');
    await display(1);
    await guest.waitForFunction(()=>decodedLane(1));
    const next=active();
    for(const [i,p] of next.entries()){
      assert.equal(p.phase,'active');
      assert.notEqual(p.channel,prior[i].channel);
      assert.ok(p.grant&&p.grant!==prior[i].grant);
      assert.equal(p.slot,prior[i].slot);assert.equal(p.mode,prior[i].mode);
      assert.equal(p.sharedTurn,prior[i].sharedTurn);
      assert.equal(p.resumable,true,'a second lane loss must remain recoverable');
      assert.equal(p.turns,prior[i].turns,'turn negotiation survives reconnect');
      assert.equal(p.xbox,prior[i].xbox,'XInput negotiation survives reconnect');
    }
    assert.equal(next[0].grant,next[1].grant);
    await sustained();
    const start=writes.length;
    await guest.keyboard.press('ArrowRight');
    await guest.waitForFunction(()=>decodedLane(2));
    assert(writes.slice(start).some(frame=>frame[0]&16),'fresh input reached the reopened host device');
    const after=await video();
    assert.equal(after.track,before.track);
    assert(after.bytes>before.bytes&&after.frames>before.frames);
    console.log('PASS',lang,prior[0].sharedTurn?'turn':'seat',paused?'manual resume':'automatic resume',
      'new grant, input and video after guest lane loss',
      {bytes:after.bytes-before.bytes,frames:after.frames-before.frames});
  }:null;
  try{
    if(game)require('node:readline').createInterface({input:game.child.stdout}).on('line',line=>{
      const match=/^state (\d+) /.exec(line);
      if(match)void display(Number(match[1]));
    });
    for(const page of [host,guest]){
      const owner=page===host,other=owner?1:0,peer=delegated?.ids[other]??(owner?'guest':'host');
      const card=delegated?.people[other]??{id:peer,device:peer};
      const endpoint={peer,room:{},link:{card},wire:{},role:owner?'host':'guest'};
      routes.push(endpoint);
      if(rejoin)endpoint.continuity={};
      let handler;
      const bridge=playIPC({
        ...(rejoin&&{mayRestore:r=>r.room===endpoint.room&&r.continuity===endpoint.continuity&&
          r.role===endpoint.role&&r.person===card.id&&r.device===card.device}),
        overlay:args=>{
          hostPanel=args;
          if(!game)return {close(){}};
          return require('../src/play/device.cjs').watchGame(target,kind=>{
            if(kind==='active'||kind==='busy'||kind==='inactive')args.foreground(kind!=='inactive');
            if(kind==='unavailable')args.gone();
          });
        },
        checkXbox:async()=>({state:'ready',free:14}),
        seats:async target=>native?require('../src/play/device.cjs').availableSeats(target):simulatedSeats,
        handle:(_,fn)=>handler=fn,route:id=>id===endpoint.peer?endpoint:null,focused:()=>true,
        shortcut:{register:(_,fn)=>{emergency=fn;return true;},unregister:()=>{emergency=null;}},
        emit:event=>{
          if(holdPause&&owner&&event.type==='play-packet'&&!event.fast&&JSON.parse(event.data).op==='pause'){
            delayedPause=()=>page.evaluate(e=>roomFixture.emit(e),event);
            holdPause=false;return;
          }
          if(owner&&silence&&event.type==='play-packet'&&(event.fast||silence==='all'&&JSON.parse(event.data).op==='backupBeat'))return;
          if(rejoin&&owner&&event.fast&&event.type==='play-packet')markTick('sent');
          if(event.snapshot){
            const row=event.snapshot.peers[0];
            log.push([endpoint.peer,row?.phase,event.snapshot.reason,row?.cause,
              ...(rejoin?[Math.round(performance.now()),tickTimes.sent,tickTimes.received]:[])]);
          }
          void page.evaluate(event=>roomFixture.emit(event),event).catch(e=>errors.push(e.message));
        },
        open:async args=>{
          assert.deepEqual(args.target,target);
          if(args.text&&process.env.LINK_QA_WINDOW_HELP==='1'){
            assert.equal(args.addressBar===true,chromeSearch);
            typingStatus=args.textStatus;
          }
          const device=native?await require('../src/play/device.cjs').openDevice(args):null;
          return {...(args.xbox&&{xboxIndex:1}),close(){device?.close();},key(frame){writes.push(frame);return device?device.key(frame):true;},write(frame){
            writes.push(frame);
            if(device)return device.write(frame);
            if(network)network.input(frame,display);
            else if(frame[0]&16)void (owner?display(2):page.evaluate(()=>window.testLane=2));
            return true;
          }};
        }
      });
      bridges.push(bridge);
      await page.exposeFunction('playCommand',raw=>{
        if(rejoin&&!owner&&raw.op==='receive'&&raw.fast)markTick('received');
        return handler(raw);
      });
      await page.exposeFunction('chooseGame',request=>{
        if(process.env.LINK_QA_WINDOW_HELP==='1'&&!request.play){
          assert.equal(request.id,'window:22:0');
          return {token:randomUUID()};
        }
        assert.ok(bridge.captureAuthority(endpoint.role)&&request.play&&request.id==='window:22:0'&&!request.withAudio);
        bridge.selection(token,target);
        return {token};
      });
      if(network)await network.install(page);
      await page.evaluate(({demo,drop,delegated})=>{
        window.qaScreenCapture=true;
        window.craftlink.play=window.playCommand;
        const preview=document.createElement('canvas');preview.width=300;preview.height=165;
        const ctx=preview.getContext('2d');ctx.fillStyle='#111824';ctx.fillRect(0,0,300,165);ctx.fillStyle='#c9dbe8';ctx.font='600 10px sans-serif';ctx.fillText('FIVE LANES',8,25);
        for(let i=0;i<5;i++){ctx.fillStyle=i===1?'#62d8c9':'#1f2c39';ctx.fillRect(8+i*57,40,52,80);}
        window.craftlink.sources=async type=>type==='window'?[{id:'window:22:0',name:'Five lanes',type,verifiedWindow:true,scopedAudio:demo,thumbnail:preview.toDataURL()}]:[];
        window.craftlink.selectSource=window.chooseGame;
        const Native=RTCPeerConnection,pcs=[];
        window.RTCPeerConnection=class extends Native{constructor(...a){
          super(...a);pcs.push(this);
          if(drop)this.addEventListener('datachannel',({channel})=>{
            if(channel.label.startsWith('link-play-control-v1'))window.testPlayDrop=()=>{
              if(channel.readyState!=='open')throw Error('guest control lane is not open');
              channel.close();
            };
          });
        }};
        window.stats=async track=>{
          const reports=await Promise.all(pcs.map(pc=>pc.getStats()));
          return reports.flatMap(report=>Array.from(report.values())).filter(r=>r.type==='inbound-rtp'&&r.kind==='video'&&
            (!track||r.trackIdentifier===track))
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
          if(delegated){
            window.qaSourceTracks??=[];
            window.qaSourceTracks.push(stream.getVideoTracks()[0]);
          }
          const timer=setInterval(()=>stream.getVideoTracks()[0].readyState==='live'?draw():clearInterval(timer),33);
          return stream;
        };
        const pixel=document.createElement('canvas');pixel.width=pixel.height=1;
        const read=pixel.getContext('2d',{willReadFrequently:true});
        window.maxProbe=0;
        window.decodedLane=i=>{
          const v=document.querySelector('#remoteVideo');
          if(!v.videoWidth||v.readyState<2)return false;
          const start=performance.now();
          read.drawImage(v,Math.floor(v.videoWidth*(11+19*i)/100),Math.floor(v.videoHeight/2),1,1,0,0,1,1);
          const hit=read.getImageData(0,0,1,1).data[1]>145;
          window.maxProbe=Math.max(window.maxProbe,performance.now()-start);
          return hit;
        };
      },{demo:record,drop:rejoin&&!owner,delegated:!!delegated});
    }
    if(network)await network.source(host);
    if(rejoin&&(delegated||process.env.LINK_QA_ROOM_RETURN==='1'))
      for(const page of [host,guest])await page.evaluate(()=>window.qaRoomReturn=true);
    const checkWire=!network&&!native&&!record?await require('./play-wire-browser.cjs')(host,guest):null;
    await host.bringToFront();await host.click('#linkHost');await guest.evaluate(()=>roomFixture.enter());
    for(const page of [guest,host])await page.evaluate(()=>roomFixture.roster());
    await host.waitForSelector('#playBtn:enabled');await shot(host,'room');
    if(!delegated&&process.env.LINK_QA_TURNS==='1'){
      await require('./play-turns-browser.cjs')({host,guest,lang,writes,checkRejoin,emergency:()=>emergency()});
      assert.deepEqual(errors,[]);return;
    }
    if(process.env.LINK_QA_WINDOW_HELP==='1'){
      await require('./desktop-help-browser.cjs')({host,guest,lang,writes,chromeSearch,reportBlocked:value=>typingStatus(value),viewOnly:()=>hostPanel.status('view-only')});
      assert.deepEqual(errors,[]);return;
    }
    if(record){
      await require('./participant-controls.cjs').roomOptions(host);await host.click('#roomHelp');
      await shot(host,'assistance');await host.keyboard.press('Escape');
      await guest.bringToFront();await guest.click('#playBtn');
      await guest.waitForSelector('[data-action="gamePropose"]');await shot(guest,'propose');
      await guest.click('[data-action="gamePropose"]');
      await host.bringToFront();await host.click('#playBtn');
      await host.waitForSelector('[data-action="gameApprove"]');await shot(host,'hosting');
      await host.click('[data-action="gameApprove"]');await host.waitForSelector('#playSeatLobby:visible');
      await host.click('#playClose');await guest.bringToFront();
      await guest.waitForSelector('#playChoose:visible');await shot(guest,'delegated');
      await guest.click('[data-action="gameReturn"]');await guest.waitForSelector('#playSeatLobby:visible');
      await guest.click('#playClose');
    }
    if(checkWire){
      await guest.bringToFront();await guest.click('#playBtn');
      await guest.click('[data-action="gamePropose"]');
      await host.bringToFront();await host.click('#playBtn');
      await host.waitForSelector('[data-action="gameApprove"]');await shot(host,'hosting');
      await host.click('[data-action="gameDismiss"]');
      await guest.bringToFront();await guest.click('[data-action="gamePropose"]');
      await host.bringToFront();await host.click('[data-action="gameApprove"]');
      await host.waitForSelector('#playSeatLobby:visible');
      assert(!bridges[0].captureAuthority('host'));
      await guest.bringToFront();await guest.waitForSelector('#playChoose:visible');
      assert(await guest.isHidden('#playInvite'));await shot(guest,'delegated');
      await guest.click('#playChoose');await guest.click('#sourcesGrid .source-card:enabled');
      await guest.click('#startShare');await guest.waitForSelector('#playOfferBtn:enabled');
      // Re-render this delegated game during seat discovery. The controller
      // enforces the same gate in play-seat-recovery.test.cjs.
      const snapshot=bridges[1].snapshot();
      const waiting={...snapshot,peers:snapshot.peers.map(p=>({...p,seatPending:true}))};
      const present=data=>guest.evaluate(snapshot=>roomFixture.emit({type:'play-status',snapshot}),data);
      await present(waiting);
      await guest.waitForSelector('#playOfferBtn:disabled');
      assert.equal(await guest.innerText('#playOfferBtn'),lang==='en'?'Connecting…':'Подключение…');
      await present(snapshot);await guest.waitForSelector('#playOfferBtn:enabled');
      await guest.click('#playOfferBtn');
      await host.bringToFront();
      await host.waitForSelector('#playWatch:visible');await host.click('#playWatch');
      await host.waitForFunction(()=>decodedLane(1));await host.waitForSelector('#playAccept:enabled');
      const inbound=await host.evaluate(()=>stats());
      assert(inbound.bytes>0&&inbound.frames>0);
      assert.equal(writes.length,0);
      await host.click('#playAccept');await host.waitForSelector('#playSurface:visible');
      await host.keyboard.press('ArrowRight');await host.waitForTimeout(140);
      assert(writes.some(frame=>frame[0]===16));
      if(delegated){
        await require('./play-delegated-return.cjs')({host,guest,bridges,writes,sustained,routes});
        assert.deepEqual(errors,[]);return;
      }
      await guest.bringToFront();
      if(!await guest.isVisible('#playDialog'))await guest.click('#playBtn');
      await guest.click('[data-action="gameReturn"]');
      await guest.waitForSelector('#playSeatLobby:visible');await guest.click('#playClose');
      await host.waitForSelector('#playSurface',{state:'hidden'});
      assert(bridges[0].captureAuthority('host'));assert(!bridges[1].captureAuthority('guest'));
      assert(!bridges[1].snapshot().sharing);
      const n=writes.length;
      await host.bringToFront();await host.keyboard.press('ArrowRight');await host.waitForTimeout(150);
      assert.equal(writes.length,n);writes.length=0;
      console.log('PASS | hosted by room guest, transient control, return without redial',inbound);
    }
    if(!network&&!native){
      await guest.bringToFront();await guest.click('#playBtn');
      await guest.waitForSelector('#playSeatLobby:visible');
      await guest.waitForFunction(()=>document.querySelector('#playAsk')?.textContent.includes('P2'),null,{timeout:6500});
      assert(await guest.isHidden('#roomChat'));
      assert.equal(await guest.locator('#roomSidebar #playDialog').count(),1);
      await guest.click('#chatHeading');
      await guest.waitForSelector('#roomChat:visible');
      await guest.fill('#chatInput','Local draft');
      await guest.focus('#chatHeading');await guest.keyboard.press('ArrowRight');
      await guest.waitForSelector('#playSeatLobby:visible');
      assert.equal(await guest.inputValue('#chatInput'),'Local draft');
      if(!record){
        assert.equal(await guest.locator('#playPlaces option').count(),8);
        await guest.focus('#playPlaces');
        assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playPlaces');
        await guest.keyboard.press('Space');await guest.keyboard.press('ArrowDown');await guest.keyboard.press('Enter');
        assert.equal(await guest.inputValue('#playPlaces'),'3');
        assert.match(await guest.innerText('#playAsk'),/P3/);
        await guest.selectOption('#playPlaces','8');
        assert.match(await guest.innerText('#playAsk'),/P8/);
        await guest.selectOption('#playPlaces','2');
        assert.equal(writes.length,0);
        await guest.focus('#playTab');
      }
      await shot(guest,'request');
      await guest.click('#playAsk');
      await host.waitForSelector('#playBtn.has-request');
      assert.equal(writes.length,0);
      if(!record){
        await checkWire();
        await guest.click('#playAsk');
        await host.waitForSelector('#playBtn:not(.has-request)');
        await guest.waitForFunction(()=>document.querySelector('#playAsk').textContent.includes('P2'));
        await guest.click('#playAsk');await host.waitForSelector('#playBtn.has-request');
      }
      await guest.click('#playClose');
      await host.bringToFront();
    }
    if(network){
      await host.click('#studioBtn');await host.selectOption('#qualitySelect','1440p60');
      await host.click('#closeSettingsDialog');
    }
    await host.click('#playBtn');await shot(host,'intro');
    if(record){
      await host.keyboard.press('Shift+Backquote');
      await host.waitForSelector('#playOverlay:modal #playChoose');
      await shot(host,'overlay');
      await host.keyboard.press('Shift+Backquote');
      await host.waitForSelector('#playOverlay',{state:'hidden'});
    }
    if(!network&&!record&&!native){
      for(const page of [guest,host]){
        await page.bringToFront();
        await page.keyboard.press('Shift+Backquote');
        await page.waitForSelector('#playOverlay:modal #playDialog');
        await page.waitForSelector(page===guest?'#playOverlay #playAsk':'#playOverlay #playChoose');
        assert.equal(await page.locator('#playDialog').count(),1);
        assert(await page.evaluate(()=>document.querySelector('#playOverlay').contains(document.activeElement)));
        const cover=page.locator('#playOverlay');
        assert(await cover.evaluate(node=>node.scrollWidth<=node.clientWidth+1&&node.getBoundingClientRect().bottom<=innerHeight+1));
        await shot(page,page===guest?'overlay-guest':'overlay-host');
        await page.keyboard.press(page===guest?'Escape':'Shift+Backquote');
        await page.waitForSelector('#playOverlay',{state:'hidden'});
        assert.equal(await page.locator('#roomSidebar #playDialog').count(),1);
      }
      assert.equal(await guest.inputValue('#chatInput'),'Local draft');
      assert(await host.isVisible('#playChoose'));
      assert.equal(writes.length,0);
    }
    if(!network&&!native){
      assert.equal(await host.locator('#playRequests .button').count(),0);
      assert(await host.isVisible('#playRequests .close-button'));
    }
    if(checkWire||record){
      assert.equal(await host.locator('#playSteam').count(),0);
      assert.match(await host.innerText('#playSafety'),/античита|anti-cheat/);
    }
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
      // Simulate only the native bridge. The real source picker, AbortSignal,
      // game capture track, room and both play panels remain connected.
      for(const dismiss of ['Escape','close']){
        await host.evaluate(()=>{
          const api=window.craftlink,devices=navigator.mediaDevices,display=devices.getDisplayMedia;
          const probe=window.waitProbe={calls:[],displayRequests:0,restore(){
            devices.getDisplayMedia=display;delete api.gameCapture;delete window.waitProbe;
          }};
          devices.getDisplayMedia=async()=>{
            probe.displayRequests++;
            throw new DOMException('Unexpected display request','NotAllowedError');
          };
          api.gameCapture=async({op,token})=>{
            probe.calls.push([op,token]);
            if(op==='start')window.postMessage({kind:'link-wgc',token,waiting:true},'*');
            return true;
          };
        });
        await host.click('#startShare');
        await host.waitForFunction(()=>document.querySelector('#sourceSelection').textContent.includes('Esc'),null,{timeout:3500});
        // The native waiting status extends the normal 2400 ms first-frame budget.
        if(dismiss==='Escape')await host.waitForTimeout(2600);
        assert.equal(await host.innerText('#sourceSelection'),lang==='en'?'Waiting for game window… Esc to cancel':'Ждём окно игры… Esc — отменить');
        assert.equal(await host.getAttribute('#closeSourceDialog','aria-label'),lang==='en'?'Cancel wait':'Отменить ожидание');
        assert(await host.isEnabled('#closeSourceDialog'));
        assert(await host.isDisabled('#startShare'));
        assert(await host.isDisabled('#refreshSourcesBtn'));
        assert(await host.isDisabled('#sourcesGrid .source-card'));
        if(dismiss==='Escape')await host.keyboard.press('Escape');
        else await host.click('#closeSourceDialog');
        await host.waitForSelector('#sourceDialog',{state:'hidden',timeout:3000});
        await host.waitForSelector('#shareBtn:enabled',{timeout:3000});
        const result=await host.evaluate(()=>{
          const {calls,displayRequests,restore}=window.waitProbe;
          restore();return {calls,displayRequests};
        });
        assert.deepEqual(result,{calls:[['start',token],['cancel',token]],displayRequests:0});
        for(const bridge of bridges){
          const state=bridge.snapshot();
          assert(!state.sharing&&!state.peers.some(p=>p.grant));
        }
        assert(await guest.isHidden('#playSurface'));
        assert.equal(writes.length,0);
        await host.click('#playBtn');await host.click('#playChoose');
        await host.waitForSelector('#sourcesGrid .source-card:enabled');
        assert(await host.isDisabled('#startShare'));
        await host.click('#sourcesGrid .source-card');
        assert.equal(await host.innerText('#sourceSelection'),'Five lanes');
      }
      console.log('PASS | native window wait, Escape and close cancel without display fallback or control, fresh selection',lang);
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
      // A nominally live track can still consist solely of an iconic
      // Windows strip. Never open the player panel or keep that track.
      await host.evaluate(()=>{
        const devices=navigator.mediaDevices,original=devices.getDisplayMedia;
        devices.getDisplayMedia=async()=>{
          devices.getDisplayMedia=original;
          const canvas=document.createElement('canvas');canvas.width=160;canvas.height=28;
          const ctx=canvas.getContext('2d'),stream=canvas.captureStream(10);
          const track=window.stripTrack=stream.getVideoTracks()[0];
          const timer=setInterval(()=>track.readyState==='live'?ctx.fillRect(0,0,160,28):clearInterval(timer),90);
          return stream;
        };
      });
      await host.click('#startShare');
      await host.waitForFunction(()=>window.stripTrack?.readyState==='ended',null,{timeout:4500});
      await host.waitForSelector('#startShare:enabled');
      assert(await host.isVisible('#sourceDialog'));assert.equal(writes.length,0);
    }
    if(checkWire)simulatedSeats='privilege';
    await host.click('#startShare');
    if(checkWire){
      // A watchable but higher-integrity window must not expose a grant,
      // including when the guest has already asked for a seat.
      await host.waitForFunction(()=>/без прав администратора|without administrator privileges/.test(
        document.querySelector('#playSupport').textContent),null,{timeout:5000});
      assert(await host.isVisible('#playSupport'));
      assert(await host.isHidden('#playGrant'));
      assert(!bridges[0].snapshot().peers.some(p=>p.grant));
      assert.equal(writes.length,0);
      await host.click('#playClose');
      simulatedSeats='turn';
      await host.waitForTimeout(1100); // Expire the one-second window probe.
      await host.click('#playBtn');
    }
    await host.waitForSelector(checkWire||record?'#playGrant:visible':'#playOfferBtn:enabled');
    assert.equal(writes.length,0);
    if(checkWire){
      assert.equal(await host.locator('#playMode input[value="pad"]').count(),0);
      assert(await host.isVisible('#playMode input[value="xbox"]'));
      assert.equal(await host.locator('#playXboxSetup').count(),0);
      assert.equal(writes.length,0);
    }
    if(!network&&!native){
      if(process.env.LINK_QA_PLAY_VIEW==='1'||process.env.LINK_QA_QUICK_SEAT==='1'||record){
        await host.click('#playPeople summary');
        await host.waitForSelector('#playPeopleList .play-person:visible');
        await host.click('#playPeople summary');
        await host.click('#playOptions summary');
        await host.check('#playNamedCursor');
        await host.waitForFunction(()=>!document.querySelector('#playNamedCursor').disabled&&document.querySelector('#playNamedCursor').checked);
        await host.check('#playQuickSeats');
        await host.waitForFunction(()=>!document.querySelector('#playQuickSeats').disabled&&document.querySelector('#playQuickSeats').checked);
        assert.equal(writes.length,0);
        await host.waitForSelector('#playManual:visible');
        assert(await host.isHidden('#playGrant'));
        await shot(host,'options');
        if(!record){
          await host.click('#playManual');
          assert(await host.isVisible('#playGrant'));
          assert.equal(await host.evaluate(()=>document.activeElement?.id),'playPeer');
          await host.click('#playManual');
          assert(await host.isHidden('#playGrant'));
          assert.equal(writes.length,0);
        }
        if(!record&&process.env.LINK_QA_QUICK_SEAT==='1'){
          const row=bridges[0].snapshot().peers[0];
          assert.equal(row.request.mode,'actions');
          assert.equal(row.suggested,2);
          assert(!row.grant);
          await host.click('#playRequests .button-primary');
          await guest.waitForSelector('#playReview:visible');
          const offered=bridges[1].snapshot().peers[0];
          assert.equal(offered.slot,2);
          assert.equal(offered.mode,'actions');
          assert.equal(offered.phase,'offered');
          assert(!offered.text);
          assert(!writes.length);
          await guest.click('#playReview');await guest.click('#playDecline');
          await host.waitForFunction(()=>!document.querySelector('#playGrants .play-grant'));
          assert(!bridges[0].snapshot().peers[0].grant);
          assert.equal(writes.length,0);
          console.log('PASS | one-click P2 matches keys request, no active input before consent, decline releases seat');
          return;
        }
        await host.uncheck('#playQuickSeats');
        await host.waitForFunction(()=>!document.querySelector('#playQuickSeats').disabled&&!document.querySelector('#playQuickSeats').checked);
        await host.click('#playOptions summary');
      }
      await host.click('#playRequests .button');
      await host.waitForSelector('#playOfferBtn:enabled');
      assert.equal(await host.inputValue('#playSlot'),'2');
      await host.selectOption('#playSlot','3');
      assert.match(await host.innerText('#playOfferBtn'),/P3$/);
      await shot(host,'counter');
    }
    if(!network&&!native){
      await host.check('#playMode input[value="xbox"]');
      await host.waitForSelector('#playXboxConsent:visible');
      assert(await host.isDisabled('#playOfferBtn'));
      assert.equal(await host.locator('#playSlot option').count(),4);
      await shot(host,'xinput');
      await host.check('#playXboxConsent');
      assert(await host.isEnabled('#playOfferBtn'));
      await host.selectOption('#playSlot','2');
      assert(!await host.isChecked('#playXboxConsent'));
      await host.selectOption('#playSlot','3');
      await host.click('#playXboxKeys');
    }
    const both=host.locator('#playMode input[value="both"]');
    assert(await host.isChecked('#playMode input[value="actions"]'));
    await both.check();await host.keyboard.press('ArrowLeft');
    assert(await host.isChecked('#playMode input[value="pointer"]'));
    assert.match(await host.innerText('#playPadHint'),/Esc/);
    await shot(host,'hotseat');
    await host.keyboard.press('ArrowRight');assert(await both.isChecked());
    if(!native&&!network){
      const option=await host.locator('#playTextRow').boundingBox(),button=await host.locator('#playOfferBtn').boundingBox();
      assert(option&&button&&option.y+option.height<=button.y,'permission must not be obscured by the offer action');
    }
    await shot(host,'offer');await host.click('#playOfferBtn');
    await guest.bringToFront();await guest.click('#playReview');
    assert.ok(await guest.isDisabled('#playAccept'));
    assert.ok(await guest.isHidden('#playClock'));
    if(!network&&!native)assert.equal(await guest.innerText('#playSeat'),'P3');
    assert(await guest.isHidden('#playAccept')&&await guest.isHidden('#playPreview'));
    if(!network&&!native)await shot(guest,'counterReply');
    await guest.click('#playDecline');
    await host.waitForSelector('#playOfferBtn:enabled');
    assert.equal(writes.length,0);
    await host.bringToFront();await host.selectOption('#playSlot','2');await host.click('#playOfferBtn');
    await guest.bringToFront();await guest.click('#playReview');await shot(guest,'watch');
    if(!network||network.usePad)await guest.evaluate(()=>{
      const pad={index:0,id:'Xbox Demo',connected:true,mapping:'standard',axes:[0,0,0,0],
        buttons:Array.from({length:16},()=>({pressed:false,value:0}))};
      window.qaPads=[pad];
      Object.defineProperty(navigator,'getGamepads',{value:()=>window.qaPads});
      window.qaPad=pad;
    });
    await guest.click('#playWatch');
    await guest.waitForFunction(()=>decodedLane(1));await guest.waitForSelector('#playAccept:enabled');
    await guest.keyboard.press('ArrowRight');assert.equal(writes.length,0);
    await guest.waitForFunction(()=>{const v=document.querySelector('#playPreview');return v.muted&&v.videoWidth>0&&!v.paused&&!v.srcObject.getAudioTracks().length;});
    if(!network){
      await guest.selectOption('#playPad','0');
      if(!native&&!record){
        // Replacement at the same index, with another controller still
        // present, must not silently select the keyboard or either pad.
        await guest.evaluate(()=>{
          window.qaPads=[{...qaPad,id:'Replacement'},{...qaPad,index:1,id:'Other'}];
          window.dispatchEvent(new Event('gamepadconnected'));
        });
        await guest.waitForSelector('#playAccept:disabled');
        assert.equal(await guest.inputValue('#playPad'),'missing');
        assert(await guest.isHidden('#playTestPad'));
        await guest.evaluate(()=>{window.qaPads=[qaPad];window.dispatchEvent(new Event('gamepadconnected'));});
        assert.equal(await guest.inputValue('#playPad'),'missing');
        await guest.selectOption('#playPad','');
        await guest.waitForSelector('#playAccept:enabled');
        await guest.selectOption('#playPad','0');
        await guest.evaluate(()=>window.dispatchEvent(Object.assign(new Event('gamepaddisconnected'),{gamepad:qaPad})));
        assert.equal(await guest.inputValue('#playPad'),'missing');
        assert(await guest.isDisabled('#playAccept'));
        assert.equal(writes.length,0);
        await guest.selectOption('#playPad','0');
        await guest.waitForSelector('#playAccept:enabled');
      }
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
        if(!record&&!native){
          await guest.click('#inputDrawing .stick-caption[data-editable]');
          assert.equal(await guest.inputValue('#inputFrom'),'sticks');
          assert.equal(await guest.inputValue('#inputTo'),'left');
          await guest.selectOption('#inputTo','right');
          await guest.waitForFunction(()=>document.querySelector('#inputDrawing .stick-caption').textContent.startsWith('R'));
          await guest.selectOption('#inputProfile','0');
          assert.equal(await guest.inputValue('#inputTo'),'left');
          await guest.selectOption('#inputProfile','1');
          assert.equal(await guest.inputValue('#inputTo'),'right');
          await guest.evaluate(()=>{window.qaPad.mapping='';});
          await guest.waitForSelector('#inputTo option[value="right"]:disabled',{state:'attached'});
          assert.equal(await guest.inputValue('#inputTo'),'right');
          await guest.evaluate(()=>{window.qaPad.mapping='standard';});
          await guest.waitForSelector('#inputTo option[value="right"]:enabled',{state:'attached'});
          assert.equal(await guest.inputValue('#inputTo'),'right');
        }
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
    if(network?.usePad){
      await guest.selectOption('#playPad','0');
      await guest.click('#playCustomize');
      await guest.waitForSelector('#inputLab[open]');
      await guest.selectOption('#inputFrom','sticks');
      await guest.selectOption('#inputTo','right');
      await guest.keyboard.press('Escape');
      await guest.waitForSelector('#inputLab',{state:'hidden'});
      await guest.waitForFunction(()=>/Правый стик|Right stick/.test(document.querySelector('#playMapHelp').textContent),null,{timeout:3500});
      assert.equal(writes.length,0);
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
      if(process.env.LINK_QA_PLAY_SPACE==='1')await (await import('./play-input-space.mjs')).checkSpace(guest,bridges,writes);
      const base=writes.length;
      await guest.waitForTimeout(160);
      await guest.keyboard.press('Escape');
      await guest.waitForTimeout(200);
      assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface');
      assert.equal(writes.slice(base).filter(f=>f[0]===1024).length,1,'Esc reaches the game in full screen');
      if(await guest.evaluate(()=>!!document.fullscreenElement)){
        const grant=bridges[0].snapshot().peers[0].grant;
        await guest.keyboard.press('Shift+Backquote');
        await guest.waitForSelector('#playOverlay:modal #playCurrent');
        await guest.waitForSelector('#playSurface',{state:'hidden'});
        await guest.waitForFunction(()=>document.querySelector('#playBar').dataset.state==='paused');
        await guest.click('#playReturn');
        await guest.waitForSelector('#playSurface:visible');
        // Close before the host's pause response arrives. Until it arrives
        // the client must neither re-arm input nor request a new invitation.
        holdPause=true;
        await guest.click('#playBarOverlay');
        await guest.waitForSelector('#playOverlay:modal #playCurrent');
        await guest.waitForFunction(()=>document.querySelector('#playBar').dataset.state==='paused');
        await guest.keyboard.press('Escape');
        await guest.waitForSelector('#playOverlay',{state:'hidden'});
        await guest.waitForTimeout(140);
        assert.equal(bridges[1].snapshot().peers[0].cause,'away');
        assert(await guest.isHidden('#playSurface'));
        assert(delayedPause);
        await delayedPause();delayedPause=null;
        await guest.waitForSelector('#playSurface:visible');
        console.log('PASS | overlay waits for delayed pause acknowledgement, then resumes the same turn');
        assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface');
        assert.equal(await guest.evaluate(()=>document.fullscreenElement?.id),'streamStage');
        assert.equal(bridges[0].snapshot().peers[0].grant,grant);
      }
      if(await guest.evaluate(()=>!!document.fullscreenElement))await guest.keyboard.press('f');
      await guest.waitForFunction(()=>!document.fullscreenElement);
      await guest.waitForTimeout(330);
    }
    if(network){
      await network.measure(host,guest);
      emergency();await guest.waitForSelector('#playSurface',{state:'hidden'});
      assert.deepEqual(errors,[]);return;
    }
    await guest.waitForTimeout(70);
    // Both sticks move in opposite directions. Only the guest's selected
    // stick may reach the ordinary game's shared keyboard slot.
    await guest.evaluate(right=>{window.qaPad.axes=right?[-.65,0,.36,0]:[.36,0,0,0];},directFull);
    await guest.waitForFunction(()=>decodedLane(2));
    await guest.evaluate(()=>{window.qaPad.axes=[0,0,0,0];});
    await guest.waitForTimeout(100);
    await shot(guest,'turn');
    const stats=await guest.evaluate(()=>stats());assert.ok(stats.bytes>0&&stats.frames>0);
    assert.ok(writes.some(f=>f[0]===16));assert.equal(writes.at(-1)[0],0);
    if(checkRejoin){await checkRejoin();await checkRejoin(true);}
    if(game){await game.expect(/^state 2 2 0$/);await game.expect(/^state 2 0 0$/);}
    if(record){
      await guest.click('#playFullscreen');await guest.waitForFunction(()=>document.fullscreenElement?.id==='streamStage');
      await guest.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done()))));
      const stageBox=await guest.locator('#streamStage').boundingBox();
      await guest.mouse.move(stageBox.width/2,stageBox.y+stageBox.height-32,{steps:6});
      await guest.waitForFunction(()=>getComputedStyle(document.querySelector('#playerBar')).opacity==='1');
      const padBox=await guest.locator('#playMini').boundingBox(),barBox=await guest.locator('#playerBar').boundingBox();
      assert(padBox&&barBox&&padBox.y+padBox.height<=barBox.y-5,JSON.stringify({padBox,barBox}));
      await shot(guest,'full');
      await shot(guest,'streamAudio');
      await guest.mouse.move(stageBox.width/2,stageBox.y+14);
      await shot(guest,'inplay');
      await guest.click('#playBarOverlay');
      await guest.waitForSelector('#playOverlay:modal #playCurrent');
      await guest.waitForFunction(()=>document.querySelector('#playBar').dataset.state==='paused');
      await guest.click('#playPeople summary');
      await shot(guest,'roster');
      await guest.keyboard.press('Escape');
      await guest.waitForSelector('#playSurface:visible');
      assert.equal(await guest.evaluate(()=>document.fullscreenElement?.id),'streamStage');
      await guest.keyboard.press('f');await guest.waitForFunction(()=>!document.fullscreenElement);
    }else{
      if(!native){
        const prior=writes.length;
        await guest.keyboard.press('Escape');
        await guest.waitForTimeout(180);
        assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface');
        assert.equal(writes.slice(prior).filter(f=>f[0]===1024).length,1,'Esc reaches only the approved game exactly once');
      }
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
        assert(await guest.locator('#playerQuality').isHidden());
        assert(await guest.locator('#watchBuffer').isHidden());
        const toggle=guest.locator('#playerMute');
        for(const muted of [true,false]){
          await toggle.click();
          assert.equal(await toggle.getAttribute('aria-pressed'),String(muted));
          assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface','mute must preserve control');
        }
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
    if(!record&&!network&&!native){
      await guest.click('#playBarOverlay');
      await guest.waitForSelector('#playOverlay:modal #playCurrent');
      await guest.keyboard.press('Shift+Backquote');
      await guest.waitForSelector('#playOverlay',{state:'hidden'});
      await guest.waitForTimeout(200);
      assert(await guest.isHidden('#playSurface'),'opening an overlay must not undo an explicit pause');
      assert(await guest.isVisible('#playResume'));
    }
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
        if(process.env.LINK_QA_PLAY_VIEW==='1'){
          await guest.waitForSelector('#playDot:visible',{timeout:1400});
          assert.ok(await guest.textContent('#playDot b'),'room alias resolves locally');
          assert.equal(await guest.locator('#playDot').evaluate(e=>getComputedStyle(e).pointerEvents),'none');
          await guest.waitForFunction(()=>document.querySelector('#playLatency').textContent.length>0,undefined,{timeout:5500});
          console.log('PASS | guest cursor, visible label and input round trip');
        }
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
    if(tutorial){
      await guest.keyboard.up('ArrowRight');await shot(guest,'end');
      await host.bringToFront();
      if(!await host.isVisible('#playDialog'))await host.click('#playBtn');
      await shot(host,'shared');await host.click('#turnToggle');await host.click('.turn-player');
      await host.waitForSelector('.turn-player[aria-pressed=true]');await shot(host,'players');
      await guest.bringToFront();await guest.waitForSelector('#playQuickTurn:enabled');
      await shot(guest,'take');
      emergency();await guest.waitForSelector('#playQuickTurn',{state:'hidden'});
      await tutorial.encode();
    }
    const count=writes.length;
    await guest.keyboard.up('ArrowRight');await guest.keyboard.press('ArrowRight');
    await guest.waitForTimeout(400);assert.equal(writes.length,count);
    if(checkWire){
      // A regular window only accepts keys. The new request must work
      // without changing the game, adding a device or granting input yet.
      if(await guest.evaluate(()=>!!document.fullscreenElement))await guest.evaluate(()=>document.exitFullscreen());
      await guest.click('#playBtn');
      await guest.locator('#playMethods input[value="pointer"]').check();
      assert.match(await guest.innerText('#playSeatGuide'),/F8/);
      await guest.locator('#playMethods input[value="pad"]').check();
      assert.match(await guest.innerText('#playSeatGuide'),/XInput/);
      await guest.waitForFunction(()=>document.querySelector('#playAsk').textContent.includes('P2'));
      await guest.click('#playAsk');await guest.click('#playClose');
      await host.bringToFront();
      if(!await host.isVisible('#playDialog'))await host.click('#playBtn');
      await host.waitForSelector('#playGrant:visible');
      await host.click('#playRequests .button');
      await host.waitForSelector('#playOfferBtn:enabled');
      assert.match(await host.innerText('#playOfferBtn'),/Предложить клавиши|Offer keys/);
      await host.click('#playOfferBtn');
      await guest.bringToFront();
      await guest.evaluate(()=>{window.qaPads=[];});
      await guest.click('#playReview');
      if(await guest.isVisible('#playWatch'))await guest.click('#playWatch');
      await guest.waitForSelector('#playAccept:disabled');
      assert.equal(await guest.inputValue('#playPad'),'choose');
      await guest.evaluate(()=>{window.qaPads=[window.qaPad];});
      await guest.waitForSelector('#playAccept:enabled');
      assert.equal(await guest.inputValue('#playPad'),'0');
      await guest.selectOption('#playPad','');
      await guest.evaluate(()=>window.dispatchEvent(new Event('gamepadconnected')));
      assert.equal(await guest.inputValue('#playPad'),'');
      assert.equal(writes.length,count);
      await guest.click('#playDecline');
      await host.bringToFront();
      await host.waitForSelector('#playOfferBtn:enabled');
      await both.check();await host.waitForSelector('#playTextRow:visible');
      assert(!await host.isChecked('#playText'));
      await host.check('#playText');
      await host.selectOption('#playSlot','4');assert(!await host.isChecked('#playText'));
      await host.check('#playText');await host.click('#playOfferBtn');
      await guest.bringToFront();await guest.click('#playReview');
      if(await guest.isVisible('#playWatch'))await guest.click('#playWatch');
      await guest.waitForSelector('#playAccept:enabled');
      assert.match(await guest.innerText('#playConsent'),/печат|typing|type only/i);
      await guest.click('#playAccept');await playing();
      await guest.waitForTimeout(140);await guest.keyboard.press('p');await guest.keyboard.press('f');
      await guest.keyboard.press('Backspace');
      const area=await guest.locator('#playSurface').boundingBox();
      await guest.mouse.move(area.x+area.width/2,area.y+area.height/2);
      await guest.mouse.wheel(0,120);
      await guest.waitForTimeout(160);
      assert.deepEqual(writes.slice(count).filter(f=>f[0]===2048),[[2048,112],[2048,102],[2048,8]]);
      assert(writes.slice(count).some(f=>f.length===4&&f[0]===4096&&f[1]===-1));
      await guest.click('#playBtn');await watchingOnly();
      await guest.waitForSelector('#playCurrent:visible');await guest.click('#playReturn');
      await playing();
      await guest.keyboard.press('a');await guest.waitForTimeout(140);
      assert.equal(writes.slice(count).filter(f=>f[0]===2048).length,3);
      await guest.keyboard.press('Control+Shift+F8');await watchingOnly();
      await guest.waitForTimeout(180);
      assert.equal(bridges[0].snapshot().peers.some(p=>p.grant),false);
      // Exercise the real capability exchange, picker, analog transport and
      // revocation against the isolated fake bus. No XInput target on this PC.
      await host.bringToFront();
      if(!await host.isVisible('#playDialog'))await host.click('#playBtn');
      await host.check('#playMode input[value="xbox"]');
      await host.check('#playXboxConsent');await host.click('#playOfferBtn');
      await guest.bringToFront();await guest.click('#playReview');
      if(await guest.isVisible('#playWatch'))await guest.click('#playWatch');
      await guest.evaluate(()=>{
        window.qaPad.axes.fill(0);
        for(const b of window.qaPad.buttons){b.value=0;b.pressed=false;}
        window.qaPads=[window.qaPad];
      });
      await guest.waitForSelector('#playAccept:enabled');
      assert(!await guest.locator('#playPad option[value=""]').count());
      assert.match(await guest.innerText('#playDevice'),/XInput/);
      const first=writes.length;
      await guest.click('#playAccept');await playing();
      await guest.waitForTimeout(140);
      await guest.evaluate(()=>{
        window.qaPad.axes.splice(0,4,.5,-1,1,-.5);
        Object.assign(window.qaPad.buttons[0],{pressed:true,value:1});
        Object.assign(window.qaPad.buttons[6],{pressed:true,value:.75});
      });
      await guest.waitForTimeout(180);
      assert.deepEqual(writes[first],[0,0,0,0,0,0,0]);
      assert(writes.slice(first).some(f=>f[0]===65&&f[1]===16384&&f[2]===-32767&&f[3]===32767&&f[5]===191));
      await guest.keyboard.press('Control+Shift+F8');await watchingOnly();
      await guest.waitForTimeout(180);
      assert.equal(bridges[0].snapshot().peers.some(p=>p.grant),false);
      const afterReturn=writes.length;
      hostPanel.status('view-only');
      await host.bringToFront();
      if(!await host.isVisible('#playDialog'))await host.click('#playBtn');
      await host.waitForSelector('#playSupport:visible');
      assert.match(await host.innerText('#playSupport'),/Только просмотр|View only/);
      assert(await host.isHidden('#playGrant'));
      assert(await host.isHidden('#playOverlayInfo'));
      assert.equal(writes.length,afterReturn);
    }
    assert.equal(emergency,null);assert.deepEqual(errors,[]);
    console.log(JSON.stringify({test:'play',lang,native,video:'canvas feedback',...stats,actions:count}));
  }catch(e){
    if(rejoin)console.error("Max guest video readback (ms)",await guest.evaluate(()=>window.maxProbe));
    console.error(log.slice(-12),errors.slice(-2),{recentTestMasks:writes.slice(-12).map(state=>state[0])});
    for(const page of [host,guest]){
      await shot(page,page===host?'error-host':'error-guest');
      console.error(await page.evaluate(()=>[document.querySelector('#toast').textContent,document.querySelector('#playStatus').textContent,document.querySelector('#playState').textContent,document.querySelector('dialog[open]')?.id]));
    }
    throw e;
  }finally{for(const bridge of bridges)bridge.reset();await game?.close();network?.close();}
};
