'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
module.exports=async({host,guest,lang,writes,emergency,checkRejoin})=>{
  const en=lang==='en';
  for(const page of [host,guest])page.setDefaultTimeout(7500);
  const shot=async(page,key)=>{
    await page.waitForTimeout(300);
    if(process.env.LINK_UI_QA_IMAGES)await page.screenshot({path:path.join(process.env.LINK_UI_QA_IMAGES,'turns-'+lang+'-'+key+'.png')});
  };
  await host.click('#playBtn');await host.click('#playChoose');
  await host.click('#sourcesGrid .source-card:enabled');await host.click('#startShare');
  await host.click('#turnToggle');await host.click('.turn-player');
  await host.waitForSelector('.turn-player[aria-pressed=true]');
  assert(await host.isHidden('#playGrant'));
  for(const size of [{width:800,height:560},{width:1280,height:720}]){
    await host.setViewportSize(size);await shot(host,'host-'+size.width);
    assert(await host.locator('#playDialog').evaluate(d=>d.clientWidth+1>=d.scrollWidth&&d.getBoundingClientRect().right<=innerWidth+1));
  }
  await guest.bringToFront();await guest.click('#playBtn');await guest.waitForSelector('#turnTake:enabled');
  assert(await guest.isHidden('#playSeatLobby'));
  if(!await guest.isVisible('#playQuickTurn'))await guest.click('#turnTake');
  await guest.waitForFunction(()=>decodedLane(1));
  await guest.waitForSelector('#playQuickTurn:enabled');
  assert.equal(await guest.innerText('#turnTake'),en?'Take turn':'Взять ход');
  assert.equal(writes.length,0);
  await shot(guest,'ready');
  await guest.click('#turnTake');await guest.waitForSelector('#playSurface:visible');
  await guest.keyboard.press('ArrowRight');await guest.waitForFunction(()=>decodedLane(2));
  assert(writes.some(f=>f[0]&16));
  if(checkRejoin){await checkRejoin();if(process.env.LINK_QA_RETURN_CANCEL)return;await checkRejoin(true);}
  await guest.keyboard.press('Control+Shift+F8');await guest.waitForSelector('#playQuickTurn:enabled');
  await guest.waitForSelector('#playSurface',{state:'hidden'});
  await guest.keyboard.press('Control+Shift+F8');await guest.waitForSelector('#playSurface:visible');
  await guest.keyboard.press('F');await guest.waitForFunction(()=>!!document.fullscreenElement);
  await guest.keyboard.press('Control+Shift+F8');await guest.waitForSelector('#playQuickTurn:enabled');
  await guest.click('#playQuickTurn');await guest.waitForSelector('#playSurface:visible');
  await guest.waitForFunction(()=>!!document.fullscreenElement);
  await guest.keyboard.press('F');await guest.waitForFunction(()=>!document.fullscreenElement);
  await host.bringToFront();await host.click('.turn-player[aria-pressed=true]');await host.waitForSelector('.turn-player[aria-pressed=false]');
  await guest.waitForSelector('#playSurface',{state:'hidden'});
  assert(await guest.isHidden('#playQuickTurn'));
  await host.click('.turn-player');await host.waitForSelector('.turn-player[aria-pressed=true]');
  emergency();
  await host.waitForSelector('.turn-player[aria-pressed=false]');
  const total=writes.length;
  await guest.bringToFront();await guest.keyboard.press('Control+Shift+F8');await guest.keyboard.press('ArrowRight');
  await guest.waitForTimeout(150);assert.equal(writes.length,total);
  const stats=await guest.evaluate(()=>window.stats());assert(stats.bytes>0&&stats.frames>0);
  console.log('PASS',lang,'take and return, keyboard, full screen, revoke, emergency',stats);
};
