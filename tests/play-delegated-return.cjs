'use strict';
const assert=require('node:assert/strict');

// Two real WebRTC endpoints. The room creator is the player and the guest
// is the game host. Only the roster, desktop capture and OS device are fake.
module.exports=async({host:player,guest:presenter,bridges,writes,sustained,routes})=>{
  const active=()=>bridges.map(b=>b.snapshot().peers[0]);
  const video=()=>player.evaluate(async()=>{
    const track=document.querySelector('#remoteVideo').srcObject?.getVideoTracks()[0]?.id;
    return {...await window.stats(track),track};
  });
  const display=lane=>presenter.evaluate(lane=>window.testLane=lane,lane);
  const capture=()=>presenter.evaluate(()=>window.qaSourceTracks.map(track=>track.readyState));
  const rotate=process.env.LINK_QA_DELEGATED_ROTATE==='1';
  async function checkRoles(){
    const [creator,owner]=active();
    assert.equal(creator.gameRole,'guest');
    assert.equal(owner.gameRole,'host');
    assert.equal(bridges[0].captureAuthority('host'),null);
    assert(bridges[1].captureAuthority('guest'));
    for(const [i,row] of active().entries()){
      assert.equal(row.peer,routes[i].peer);
      assert.equal(bridges[i].snapshot().game.peer,row.peer);
      assert.equal(row.phase,'active');
      assert.equal(row.resumable,true,'delegated control must negotiate a recovery path');
    }
    assert.equal(await player.textContent('#stageName'),routes[0].link.card.name);
    assert.deepEqual(await capture(),['live'],'reuse the same approved capture without a new picker');
    await presenter.waitForFunction(name=>document.querySelector('#playState').title.includes(name),routes[1].link.card.name);
    assert.equal(await player.evaluate(()=>document.activeElement?.id),'playSurface');
    assert.equal(creator.grant,owner.grant);assert(creator.grant);
  }
  await player.waitForFunction(()=>decodedLane(2));
  await checkRoles();
  for(const room of [false,true]){
    const prior=active(),old=await video();
    assert(old.track&&old.bytes>0&&old.frames>0);
    if(room){
      bridges[1].reconnecting();
      await presenter.evaluate(()=>roomFixture.emit({type:'network-reconnecting'}));
      await player.evaluate(()=>roomFixture.hostAlone());
    }else await presenter.evaluate(()=>window.testPlayDrop());
    await player.waitForSelector('#playSurface',{state:'hidden'});
    await display(1);
    if(room){
      await player.waitForTimeout(500);
      assert.deepEqual(await capture(),['live'],'do not lose the sharing track on room disconnect');
      for(const b of bridges)assert.equal(b.snapshot().recovering[0]?.prior,prior[0].grant);
      const idle=writes.length;
      await player.keyboard.press('ArrowRight');await player.waitForTimeout(150);
      assert.equal(writes.length,idle);
      for(const r of routes){r.wire={};r.link={card:{...r.link.card}};}
      if(rotate){
        routes[0].peer='link-room-guest2';
        for(const page of [player,presenter])await page.evaluate(id=>roomFixture.rotateGuest(id),routes[0].peer);
      }
      await presenter.evaluate(()=>roomFixture.rejoined());
      await player.evaluate(()=>roomFixture.roster());
    }
    await player.waitForSelector('#playSurface:visible',{timeout:14000});
    await player.waitForFunction(()=>decodedLane(1));
    await checkRoles();
    for(const [i,row] of active().entries()){
      assert.notEqual(row.channel,prior[i].channel);
      assert.notEqual(row.grant,prior[i].grant);
      assert.equal(row.slot,prior[i].slot);assert.equal(row.mode,prior[i].mode);
    }
    // A replacement RTCPeerConnection reports counters starting at zero.
    // Measure both sides of the simulated input on its actual video track.
    const restored=await video();
    assert(restored.track);
    if(room)assert.notEqual(restored.track,old.track);
    else assert.equal(restored.track,old.track);
    await sustained(player);
    const start=writes.length;
    await player.keyboard.press('ArrowRight');
    await player.waitForFunction(()=>decodedLane(2));
    assert(writes.slice(start).some(frame=>frame[0]&16));
    const next=await video();
    assert.equal(next.track,restored.track);
    assert(next.bytes>restored.bytes&&next.frames>restored.frames);
    console.log('PASS delegated game',room?(rotate?'room return with new peer id':'room return'):'lane repair',
      {bytes:next.bytes-restored.bytes,frames:next.frames-restored.frames});
  }
  await presenter.bringToFront();
  if(!await presenter.isVisible('#playDialog'))await presenter.click('#playBtn');
  await presenter.click('#playGrants button');
  await player.waitForSelector('#playSurface',{state:'hidden'});
  await player.bringToFront();
  await display(1);await player.waitForFunction(()=>decodedLane(1));
  const idle=writes.length;
  await player.keyboard.press('ArrowRight');await player.waitForTimeout(500);
  assert.equal(writes.length,idle);
  assert(active().every(p=>!p.grant&&!p.allowed));
  assert(bridges.every(b=>!b.snapshot().recovering.length));
  await presenter.bringToFront();await presenter.click('[data-action="gameReturn"]');
  await presenter.waitForSelector('#playSeatLobby:visible');
  await player.waitForSelector('#playSurface',{state:'hidden'});
  assert(bridges[0].captureAuthority('host'));assert(!bridges[1].captureAuthority('guest'));
  assert(!bridges[1].snapshot().sharing);
  await presenter.waitForFunction(()=>window.qaSourceTracks[0].readyState==='ended');
  console.log('PASS delegated game, revoked by presenter, no further input, ownership returned');
};
