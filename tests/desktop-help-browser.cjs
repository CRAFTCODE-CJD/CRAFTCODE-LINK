'use strict';
const assert=require('node:assert/strict');
const {roomMix,roomOptions}=require('./participant-controls.cjs');
module.exports=async({host,guest,lang,writes,chromeSearch,reportBlocked,viewOnly})=>{
  const en=lang==='en';
  for(const page of [host,guest]){
    page.setDefaultTimeout(7500);
    await page.evaluate(()=>{
      window.qaAssistance=[];
      window.craftlink.desktopHelp=async action=>{
        window.qaAssistance.push(action);
        return action==='check'?'available':action==='receive'?'cancelled':'manual';
      };
    });
  }
  const receive=async page=>page.evaluate(()=>window.qaAssistance);
  await guest.bringToFront();
  await roomMix(guest,0);await guest.click('#openDesktopHelp');await guest.click('#helpPcDesktop');
  await guest.click('#helpPcGive');await guest.click('#helpPcLaunch');
  assert.match(await guest.innerText('#helpPcStatus'),/msra/);
  assert.deepEqual(await receive(guest),['check','give']);
  await guest.keyboard.press('Escape');
  await host.bringToFront();await roomOptions(host);await host.click('#roomHelp');
  assert.equal(await host.innerText('#helpPcHeading'),en?'Help a friend':'Помощь другу');
  await host.click('#helpPcDesktop');
  await host.waitForSelector('#helpPcLaunch:enabled');
  assert.deepEqual(await receive(host),['check']);
  await host.evaluate(()=>document.querySelector('#helpPcLaunch').click());
  assert.deepEqual(await receive(host),['check']);
  await host.focus('#helpPcLaunch');await host.keyboard.press('Enter');
  assert.deepEqual(await receive(host),['check','receive']);
  assert.match(await host.innerText('#helpPcStatus'),/отменено|cancelled/i);
  for(const size of [{width:800,height:560},{width:1280,height:720}]){
    await host.setViewportSize(size);
    assert(await host.locator('#desktopHelp').evaluate(d=>d.scrollWidth<=d.clientWidth+1&&d.getBoundingClientRect().bottom<=innerHeight+1));
  }
  if(process.env.LINK_UI_QA_IMAGES)await host.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,'desktop-help-'+lang+'.png')});
  await host.click('#helpPcShow');await host.waitForSelector('#sourcesGrid .source-card:enabled');
  assert(await host.isVisible('#sourceTabs'));
  assert(!await host.isChecked('#withSystemAudio'));await host.click('#closeSourceDialog');
  await host.click('#shareBtn');
  await host.focus('#sourceWindowControl');await host.keyboard.press('Enter');
  await host.waitForSelector('#sourcesGrid .source-card:enabled');
  assert(await host.isHidden('#sourceWindowControl'));assert(await host.isHidden('#sourceTabs'));
  assert.equal(writes.length,0);
  await host.click('#closeSourceDialog');
  await roomMix(host,1);await host.click('#openDesktopHelp');await host.click('#helpPcWindow');
  await host.waitForSelector('#sourcesGrid .source-card:enabled');
  assert.equal(await host.innerText('#sourceTitle'),en?'Control one window':'Управление окном');
  assert(await host.isHidden('#sourceTabs'));assert(!await host.isChecked('#withSystemAudio'));
  await host.click('#closeSourceDialog');
  await host.click('#shareBtn');await host.click('#windowTabBtn');
  await host.click('#sourcesGrid .source-card:enabled');await host.click('#startShare');
  await host.waitForSelector('#stageWindowControl:enabled');assert(await guest.isHidden('#stageWindowControl'));
  for(const width of [800,1280]){
    await host.setViewportSize({width,height:width===800?560:720});
    await host.waitForTimeout(170);
    assert(await host.locator('.room-stream-heading').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
    if(process.env.LINK_UI_QA_IMAGES)await host.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,'give-control-'+width+'-'+lang+'.png')});
  }
  assert.equal(writes.length,0);
  await host.focus('#stageWindowControl');await host.keyboard.press('Enter');
  await host.waitForSelector('#sourcesGrid .source-card:enabled');
  assert(await host.isHidden('#sourceTabs'));assert(!await host.isChecked('#withSystemAudio'));
  assert.equal(await host.innerText('#sourceTitle'),en?'Control one window':'Управление окном');
  assert(await host.isDisabled('#startShare'));assert.equal(writes.length,0);
  await host.click('#sourcesGrid .source-card:enabled');await host.click('#startShare');
  await host.waitForSelector('#playGrant:visible');
  assert(await host.inputValue('#playPeer'));assert(await host.isChecked('#playMode input[value=both]'));
  assert(await host.isHidden('#playMode input[value=xbox]'));
  assert(await host.isHidden('#playSlot'));assert(!await host.isChecked('#playText'));
  assert.equal(await host.innerText('#playOfferBtn'),en?'Offer control':'Предложить управление');
  assert.equal(writes.length,0);
  if(process.env.LINK_UI_QA_IMAGES)await host.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,'window-help-'+lang+'.png')});
  assert(await host.isHidden('#playChromeRow'));await host.check('#playText');
  assert.match(await host.innerText('#playPadHint'),/Адресная строка|address bar/);
  if(chromeSearch){
    assert(await host.isVisible('#playChromeRow'));assert(!await host.isChecked('#playChrome'));
    await host.check('#playChrome');
    await host.uncheck('#playText');assert(await host.isHidden('#playChromeRow'));assert(!await host.isChecked('#playChrome'));
    await host.check('#playText');await host.focus('#playChrome');await host.keyboard.press('Space');
    assert(await host.isChecked('#playChrome'));assert.match(await host.innerText('#playPadHint'),/щёлкнуть по адресной строке Chrome|click the Chrome address bar/);
    assert(await host.locator('#playGrant').evaluate(d=>d.scrollWidth<=d.clientWidth+1));
  }else assert(await host.isHidden('#playChromeRow'));
  if(process.env.LINK_UI_QA_IMAGES)await host.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,(chromeSearch?'chrome-':'typing-')+lang+'.png')});
  await host.click('#playOfferBtn');
  await guest.bringToFront();await guest.click('#playReview');
  assert.equal(await guest.innerText('#playWatch'),en?'View window':'Смотреть окно');
  await guest.click('#playWatch');
  await guest.waitForFunction(()=>decodedLane(1));await guest.waitForSelector('#playAccept:enabled');
  assert.equal(writes.length,0);
  assert(await guest.isHidden('#playSeat'));assert(await guest.isHidden('#playPadBox'));
  assert(await guest.isVisible('#playGuest .play-keys'));assert(await guest.isVisible('#playKeyPause'));
  assert((await guest.innerText('#playKeyPause')).includes('Ctrl + Shift + P'));
  if(process.env.LINK_UI_QA_IMAGES)await guest.screenshot({path:require('node:path').join(process.env.LINK_UI_QA_IMAGES,'accept-'+lang+'.png')});
  await guest.click('#playAccept');await guest.waitForSelector('#playSurface:visible');
  await guest.keyboard.press('ArrowRight');await guest.waitForFunction(()=>decodedLane(2));
  assert(writes.some(f=>f[0]&16));
  // The text path must make it through the real ordered data channel to
  // the host device boundary, without setting held Space or Enter bits.
  const start=writes.length;
  const cdp=await guest.context().newCDPSession(guest);
  try{
    await guest.keyboard.press('a');await guest.waitForTimeout(85);
    await guest.keyboard.press('Space');await guest.waitForTimeout(85);
    // Generate a genuine browser key event for the Russian layout without
    // changing the user's keyboard or sending input outside this fixture.
    for(const type of ['keyDown','keyUp'])await cdp.send('Input.dispatchKeyEvent',{type,code:'KeyZ',key:'я',windowsVirtualKeyCode:90});
    for(const name of ['Backspace','Enter','NumpadEnter']){
      await guest.waitForTimeout(85);await guest.keyboard.press(name);
    }
  }finally{await cdp.detach();}
  const expected=[97,32,0x44f,8,13,13].map(c=>[2048,c]);
  const text=()=>writes.slice(start).filter(frame=>frame[0]===2048);
  for(let i=0;i<30&&text().length<expected.length;i++)await guest.waitForTimeout(25);
  assert.deepEqual(text(),expected);
  assert(!writes.slice(start).some(frame=>frame.length===3&&(frame[0]&(64|128))));
  assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface');
  console.log('PASS',lang,'ordered English and Russian text with Space, Backspace and both Enter keys');
  reportBlocked(true);
  await guest.waitForFunction(()=>/Выберите поле|Click a field/.test(document.querySelector('#playDetail').textContent));
  await host.waitForFunction(()=>/Выберите поле|Click a field/.test(document.querySelector('#playGrants').textContent));
  reportBlocked(false);
  await guest.waitForFunction(()=>document.querySelector('#playDetail').textContent.includes('Ctrl + Shift + P'));
  assert.equal(await guest.evaluate(()=>document.activeElement?.id),'playSurface');
  const stats=await guest.evaluate(()=>window.stats());assert(stats.bytes>0&&stats.frames>0);
  await guest.keyboard.press('Control+Shift+F8');await guest.waitForSelector('#playSurface',{state:'hidden'});
  await host.bringToFront();
  if(!await host.isVisible('#playDialog'))await host.click('#playBtn');
  await host.waitForSelector('#playOfferBtn:enabled');
  assert(!await host.isChecked('#playText'),'typing is never preselected on a new invitation');
  assert(!await host.isChecked('#playChrome'));assert(await host.isHidden('#playChromeRow'));
  const end=writes.length;
  viewOnly();await host.waitForSelector('#playHelp:visible');
  assert(await host.isHidden('#playGrant'));assert(await host.isHidden('#playSafety'));assert(await host.isHidden('#playShortcuts'));
  assert.match(await host.innerText('#playSupport'),/Проводника|File Explorer/);
  await host.click('#playHelp');await host.click('#helpPcDesktop');
  assert(await host.isVisible('#helpPcStop'));assert(await host.isHidden('#helpPcLaunch'));
  assert.deepEqual(await receive(host),['check','receive']);
  await host.click('#helpPcStop');await host.waitForSelector('#helpPcLaunch:enabled');
  assert.deepEqual(await receive(host),['check','receive','check']);assert.equal(writes.length,end);console.log(stats);
  await host.keyboard.press('Escape');
  console.log('PASS',lang,'desktop invitation, both roles, cancellation, keyboard, window scope, view-only, stop before launch');
};
