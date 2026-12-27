'use strict';
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {roomMix,closeRoomMenu}=require('./participant-controls.cjs');

// The ordinary two-page room and its real peer connections stay in place.
// Simulate only the native board coordinator, stopping at its window boundary.
module.exports=async function boardEntry(host,guest,peers,language,tr){
  const pages=[host,guest],actions=[];
  const phases=['idle','idle'];
  let ticket=randomUUID();
  const status=i=>phases[i]==='unavailable'?{state:'unavailable',peer:'',name:'',ticket:''}:
    {state:phases[i],peer:peers[1-i].id,name:peers[1-i].name,ticket};
  const update=()=>Promise.all(pages.map(page=>page.evaluate(()=>roomFixture.emit({type:'board-updated'}))));
  for(const [i,page] of pages.entries()){
    await page.exposeFunction('qaBoardCommand',async request=>{
      if(request.op==='status'){
        assert.deepEqual(request,{op:'status'});
        return status(i);
      }
      assert.deepEqual(request,{op:request.op,ticket});
      actions.push([i,request.op]);
      if(request.op==='invite'){
        assert.deepEqual(phases,['idle','idle']);
        ticket=randomUUID();
        phases[i]='outgoing';phases[1-i]='incoming';
      }else if(request.op==='cancel'){
        assert.equal(phases[i],'incoming');
        phases.fill('idle');ticket=randomUUID();
      }else{
        assert.equal(request.op,'join');
        assert.equal(phases[i],'incoming');
        phases.fill('open');
      }
      await update();
      return status(i);
    });
    await page.evaluate(()=>{
      window.qaLanFriends=true;
      window.craftlink.helpBoard=qaBoardCommand;
      const Native=RTCPeerConnection,pcs=[];
      window.RTCPeerConnection=class extends Native{
        constructor(...args){super(...args);pcs.push(this);}
      };
      window.boardCallStats=async()=>{
        const report=await pcs[0]?.getStats();
        let bytes=0,samples=0;
        for(const row of report?.values()||[]){
          if(row.type!=='inbound-rtp'||row.kind!=='audio')continue;
          bytes+=row.bytesReceived||0;samples+=row.totalSamplesReceived||0;
        }
        return {count:pcs.length,connected:pcs[0]?.connectionState==='connected',bytes,samples};
      };
    });
  }
  await host.click('#linkHost');await guest.evaluate(()=>roomFixture.enter());
  for(const page of [guest,host])await page.evaluate(()=>roomFixture.roster());
  for(const page of pages){
    if(await page.getAttribute('#micBtn','aria-pressed')!=='true')await page.click('#micBtn');
  }
  const media=async(page,before={bytes:0,samples:0})=>{
    const limit=Date.now()+10000;
    let m;
    do{
      m=await page.evaluate(()=>boardCallStats());
      if(m.count===1&&m.connected&&m.bytes>before.bytes&&m.samples>before.samples)return m;
      await page.waitForTimeout(100);
    }while(Date.now()<limit);
    assert.fail('Expected new voice bytes and samples on original WebRTC connection '+JSON.stringify({before,m}));
  };
  const initial=await Promise.all(pages.map(p=>media(p)));
  const menu=i=>'.voice-tile[data-slot="'+(1-i)+'"] .tile-sound-menu';
  const focused=(page,selector)=>page.evaluate(sel=>document.activeElement===document.querySelector(sel),selector);
  async function show(i,keyboard=false){
    const page=pages[i];
    await page.bringToFront();
    if(keyboard){
      await page.focus(menu(i));await page.keyboard.press('Shift+F10');
      await page.locator('#participantSoundMenu:popover-open').waitFor();
      for(let k=0;k<12&&!await focused(page,'#openHelpBoard');k++)await page.keyboard.press('Tab');
      assert(await focused(page,'#openHelpBoard'),'Tab must reach Help board');
      await page.keyboard.press('Enter');
    }else{
      await roomMix(page,1-i);
      await page.click('#openHelpBoard');
    }
    await page.locator('#boardDialog[open]').waitFor();
    await page.locator('#boardContinue:enabled').waitFor();
    assert.equal(await page.textContent('#boardFriend'),peers[1-i].name);
    assert.equal(await page.textContent('#boardHeading'),tr('Доска помощи'));
    assert.equal(await page.textContent('#boardBoundary'),tr('Доска не включает показ экрана и не даёт доступа к рабочему столу. При переключении окна доска очистится.'));
    assert.equal(await page.textContent('#boardContinue'),tr(phases[i]==='incoming'?'Открыть доску':'Пригласить на доску'));
    assert(await focused(page,'#boardCancel'),'Focus must start on cancel');
  }
  async function invite(i,keyboard){
    const page=pages[i],other=pages[1-i];
    await other.focus(menu(1-i));
    await show(i,keyboard);
    const old=ticket;
    if(keyboard){
      await page.keyboard.press('Tab');
      assert(await focused(page,'#boardContinue'));
      await page.keyboard.press('Space');
    }else await page.click('#boardContinue');
    await other.locator('#boardInvite').waitFor();
    await page.locator('#boardDialog').waitFor({state:'hidden'});
    assert.notEqual(ticket,old);
    assert.equal(await other.textContent('#boardInviter'),peers[i].name);
    assert.equal(await other.textContent('#boardOpen'),tr('Открыть доску'));
    assert.equal(await other.textContent('#boardDecline'),tr('Отклонить'));
    assert(await other.isHidden('#boardDialog'));
    assert(await focused(other,menu(1-i)),'Incoming board must not steal focus');
    assert.equal(phases[1-i],'incoming');
  }
  await roomMix(host,0);
  assert(await host.isHidden('#openHelpBoard'));
  await closeRoomMenu(host);
  await show(0,true);
  await host.keyboard.press('Escape');
  await host.locator('#boardDialog').waitFor({state:'hidden'});
  assert(await focused(host,menu(0)),'Escape restores the tile menu anchor');
  assert.deepEqual(actions,[]);
  // Version or policy may prevent opening the native sheet despite a valid call.
  phases.fill('unavailable');ticket=randomUUID();await update();
  await roomMix(host,1);await host.click('#openHelpBoard');
  const unavailable=tr('Для доски нужен звонок двух друзей в LINK. Проверьте версии приложения и доступность приглашений у обоих.');
  await host.waitForFunction(text=>document.querySelector('#boardDetails').textContent===text,unavailable);
  assert(await host.isHidden('#boardContinue'));
  assert(await focused(host,'#boardCancel'));
  await host.keyboard.press('Escape');
  phases.fill('idle');ticket=randomUUID();await update();
  await invite(0,false);
  await guest.bringToFront();await guest.focus('#boardDecline');await guest.keyboard.press('Enter');
  await guest.locator('#boardInvite').waitFor({state:'hidden'});
  assert.deepEqual(actions,[[0,'invite'],[1,'cancel']]);
  // Withdraw the second invitation while its details are on screen. The
  // next confirmation must never accept it or silently substitute another.
  await invite(0,true);
  await show(1);
  assert.equal(await guest.textContent('#boardCancel'),tr('Отклонить'));
  phases.fill('idle');ticket=randomUUID();await update();
  await guest.locator('#boardDialog').waitFor({state:'hidden'});
  await guest.locator('#boardInvite').waitFor({state:'hidden'});
  assert.deepEqual(actions,[[0,'invite'],[1,'cancel'],[0,'invite']]);
  await guest.setViewportSize({width:820,height:590});
  await invite(1,true);
  await host.bringToFront();await host.click('#boardOpen');
  await host.locator('#boardInvite').waitFor({state:'hidden'});
  assert.deepEqual(actions,[[0,'invite'],[1,'cancel'],[0,'invite'],[1,'invite'],[0,'join']]);
  const final=await Promise.all(pages.map((p,i)=>media(p,initial[i])));
  assert.deepEqual(phases,['open','open']);
  console.log('PASS Help board entry, keyboard focus, unavailable, decline, withdrawal, reverse invitation; original WebRTC voice',language,JSON.stringify(final));
};
