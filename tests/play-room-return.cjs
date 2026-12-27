'use strict';
const assert=require('node:assert/strict');

// Real renderer and peer connections, deterministic direct room events.
// No OS input. The fake device reflects each key in the captured canvas.
module.exports=async({host,guest,bridges,writes,display,sustained,mute})=>{
  const active=()=>bridges.map(b=>b.snapshot().peers[0]);
  const grant=active()[0].grant;
  const track=()=>guest.evaluate(()=>document.querySelector('#remoteVideo').srcObject?.getVideoTracks()[0]?.id);
  const old=await track();
  assert(old&&grant);
  // Brief one-way loss of low-latency input beats without closing RTC.
  const before=active()[0].round;
  mute('fast');
  try{
    await guest.waitForTimeout(720);
    assert(active().every(p=>p?.phase==='active'&&p.round===before&&p.grant===grant));
    assert(await guest.isVisible('#playSurface'));
    console.log('PASS 720 ms without fast beats, control uninterrupted on ordered backup');
  }finally{mute(false);}
  await guest.waitForTimeout(180);
  mute('all');
  try{
    await guest.waitForSelector('#playSurface',{state:'hidden',timeout:3000});
  }finally{mute(false);}
  await guest.waitForSelector('#playSurface:visible');
  await guest.waitForFunction(()=>document.activeElement?.id==='playSurface');
  assert.equal(active()[0].grant,grant);
  assert(active()[0].round>before);
  console.log('PASS missed heartbeat on open connection, same turn recovered');
  bridges[1].reconnecting();
  await guest.evaluate(()=>roomFixture.emit({type:'network-reconnecting'}));
  await host.evaluate(()=>roomFixture.hostAlone());
  await guest.waitForSelector('#playSurface',{state:'hidden'});
  await guest.waitForTimeout(500);
  for(const bridge of bridges)assert.equal(bridge.snapshot().recovering[0]?.prior,grant);
  const cancel=process.env.LINK_QA_RETURN_CANCEL;
  await host.waitForSelector('#playGrants [data-phase=returning] button');
  if(cancel==='host'){
    await host.bringToFront();
    await host.click('#playGrants [data-phase=returning] button');
    await guest.bringToFront();
  }else if(cancel==='guest')await guest.keyboard.press('Control+Shift+F8');
  const idle=writes.length;
  await guest.keyboard.press('ArrowRight');await guest.waitForTimeout(120);
  assert.equal(writes.length,idle);
  await display(1);
  await guest.evaluate(()=>roomFixture.rejoined());
  await host.evaluate(()=>roomFixture.roster());
  if(cancel){
    await guest.waitForFunction(()=>decodedLane(1));
    await guest.keyboard.press('ArrowRight');await guest.waitForTimeout(500);
    assert(await guest.isHidden('#playSurface'));
    assert.equal(writes.length,idle);
    assert(active().every(p=>p?.phase==='watch'&&!p.grant&&!p.allowed));
    console.log('PASS cancellation during room outage by',cancel,'video returned without input');
    return;
  }
  await guest.waitForSelector('#playSurface:visible',{timeout:14000});
  await guest.waitForFunction(()=>document.activeElement?.id==='playSurface'&&decodedLane(1));
  assert.notEqual(await track(),old);
  const [a,b]=active();
  assert.ok(a.grant&&a.grant!==grant&&a.grant===b.grant);
  assert.equal(a.phase,'active');assert.equal(b.phase,'active');
  await sustained();
  const start=writes.length;
  await guest.keyboard.press('ArrowRight');
  await guest.waitForFunction(()=>decodedLane(2));
  assert(writes.slice(start).some(frame=>frame[0]&16));
  const stats=await guest.evaluate(()=>window.stats());
  assert(stats.bytes>0&&stats.frames>0);
  console.log('PASS guest room rejoin, new video track, new grant and input without invitation',stats);
};
