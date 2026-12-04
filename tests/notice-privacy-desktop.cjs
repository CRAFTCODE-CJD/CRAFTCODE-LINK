'use strict';
const assert=require('node:assert/strict');
const {count}=require('./room-controls-desktop.cjs');
const {screen}=require('./group-voice-desktop.cjs');
const {setTimeout:wait}=require('node:timers/promises');

module.exports=async({a,b})=>{
  const receiver=a.page,sender=b.page;
  for(const client of [a,b]){
    if(await client.page.locator('#welcomeSkip').isVisible())await client.page.click('#welcomeSkip');
    await client.page.evaluate(()=>{
      window.testChimes=0;
      const play=Audio.prototype.play;
      Audio.prototype.play=function(){if(this.src.endsWith('/message.wav'))window.testChimes++;return play.call(this);};
      const Peer=window.RTCPeerConnection;
      window.RTCPeerConnection=class extends Peer{
        constructor(options){super({...options,iceServers:[]});}
        setConfiguration(options){super.setConfiguration({...options,iceServers:[]});}
      };
    });
  }
  const notificationCount=()=>a.app.evaluate(()=>globalThis.testNotifications.filter(n=>n.title==='Личное сообщение').length);
  const mail=async text=>{await sender.fill('#dmInput',text);await sender.press('#dmInput','Enter');};
  const unread=count=>receiver.waitForFunction(n=>!document.querySelector('#dmBadge').hidden&&document.querySelector('#dmBadge').textContent===String(n),count);
  async function mute(mode){
    const menu=receiver.locator('#dmActions summary');
    if(!await receiver.locator('#dmActions').evaluate(el=>el.open)){await menu.focus();await receiver.keyboard.press('Enter');}
    await receiver.locator('#dmMuteChoice').waitFor();
    await menu.focus();await receiver.keyboard.press('Tab');
    assert(await receiver.locator('#dmMuteChoice').evaluate(el=>document.activeElement===el),'mute control must be keyboard reachable');
    await receiver.selectOption('#dmMuteChoice',mode);
  }
  await receiver.click('#settingsBtn');await receiver.click('[data-pane=connection]');
  await receiver.check('#hideNoticeNames');await receiver.check('#streamerPrivacy');await receiver.click('#closeSettingsDialog');
  await mute('hour');
  await receiver.waitForFunction(()=>document.querySelector('#dmMuteStatus').textContent.startsWith('Без звука до '));
  await receiver.locator('.dm-entry .dm-muted').waitFor();
  await receiver.click('#navFriends');await receiver.focus('#bookQuery');
  await a.app.evaluate(({BrowserWindow})=>{
    const win=BrowserWindow.getAllWindows()[0];
    win.isVisible=win.isFocused=()=>false;
    globalThis.testNotifications=[];
  });
  await sender.click('#quickPeople button');
  await mail('Тестовое сообщение без уведомления');await unread(1);
  assert.equal(await notificationCount(),0);assert.equal(await receiver.evaluate(()=>window.testChimes),0);
  assert(await receiver.locator('#bookQuery').evaluate(el=>document.activeElement===el));
  console.log('PASS keyboard mute, background unread message, no notification or sound, preserved focus');
  // Muting messages does not affect incoming call invitations.
  await sender.click('#dmCall');await receiver.locator('#peerAccept').waitFor();
  await receiver.click('#peerAccept');await count(receiver,2);await count(sender,2);
  console.log('PASS incoming call remains available while personal chat is muted');
  // A local clock fixture expires the mute without altering the real clock.
  await a.app.evaluate(()=>{
    const service=globalThis.qaNoticeService,id=service.profile.friends[0].id;
    service.profile.chatMutes[id]=Date.now()-1;service.tick();
  });
  await receiver.waitForFunction(async()=>!(await window.craftlink.direct({op:'state'})).friends[0].chat.mutedUntil);
  await receiver.evaluate(screen);
  await receiver.click('#shareBtn');await receiver.click('#screenTabBtn');await receiver.locator('#sourcesGrid button').first().click();
  if(await receiver.locator('#withSystemAudio').isEnabled())await receiver.uncheck('#withSystemAudio');
  await receiver.click('#startShare');await receiver.locator('#stopShareBtn').waitFor();
  await sender.click('#quickPeople button');await mail('Сообщение во время показа');await unread(2);
  assert.equal(await notificationCount(),0);assert.equal(await receiver.evaluate(()=>window.testChimes),0);
  // A real invitation to the separate LAN session remains in its inbox but
  // neither a private Windows notice nor an in-app invitation banner appears.
  await sender.click('#navGame');await sender.fill('#gameTitle','Тестовый матч');await sender.click('#gameCreate button');
  await sender.click('#gameSendInvite');await receiver.locator('#gameInvites .invite-card').waitFor({state:'attached'});
  const gameNotices=await a.app.evaluate(()=>globalThis.testNotifications.filter(n=>n.title==='Приглашение в игровую LAN').length);
  assert.equal(gameNotices,0);
  assert.equal(await receiver.locator('#toast button').count(),0);
  console.log('PASS active screen privacy after mute expiry preserves the unread DM and LAN invitation without notices');
  await receiver.click('#stopShareBtn');
  await receiver.locator('#stopShareBtn').waitFor({state:'hidden'});
  await sender.click('#quickPeople button');await mail('Сообщение после показа');await unread(3);
  for(let i=0;i<20&&await notificationCount()===0;i++)await wait(100);
  assert.equal(await notificationCount(),1);
  const redacted=await a.app.evaluate(()=>globalThis.testNotifications.findLast(n=>n.title==='Личное сообщение')?.body);
  assert.equal(redacted,'Открыть переписку');
  assert.equal(await a.app.evaluate(({BrowserWindow})=>BrowserWindow.getAllWindows()[0].isFocused()),false);
  console.log('PASS stopped screen restores new generic native notification without foreground activation');
  // Resume notifications without replay, then verify the exact mute preference
  // acquired through the UI is restored after changing the local UI language.
  await receiver.click('#leaveBtn');
  if(await receiver.locator('#confirmYesBtn').isVisible())await receiver.click('#confirmYesBtn');
  await receiver.locator('#leaveBtn').waitFor({state:'hidden'});
  await receiver.click('#navChats');await receiver.locator('#dmList button').first().click();await mute('forever');
  await receiver.waitForFunction(()=>document.querySelector('#dmMuteStatus').textContent==='Без звука до ручного включения');
  await receiver.click('#networkHelpBtn');await receiver.fill('#helpSearch','Тихий режим при трансляции');
  assert(await receiver.locator('[data-help-topic=notifications]').isVisible());
  await receiver.click('#closeNetworkDialog');
  await receiver.evaluate(()=>localStorage.setItem('craftcode.language','en'));
  await receiver.reload();await receiver.click('#navChats');await receiver.locator('#dmList button').first().click();
  await receiver.click('#dmActions summary');await receiver.waitForFunction(()=>document.querySelector('#dmMuteStatus').textContent==='Muted indefinitely');
  await receiver.selectOption('#dmMuteChoice','off');
  await receiver.waitForFunction(()=>document.querySelector('#dmMuteStatus').textContent==='Notifications enabled');
  await receiver.click('#settingsBtn');await receiver.click('[data-pane=connection]');
  assert(await receiver.isChecked('#hideNoticeNames')&&await receiver.isChecked('#streamerPrivacy'));
  await receiver.click('#closeSettingsDialog');await receiver.click('#networkHelpBtn');
  await receiver.fill('#helpSearch','Quiet mode while sharing');
  assert(await receiver.locator('[data-help-topic=notifications]').isVisible());
  console.log('PASS isolated two-client notice privacy: keyboard mute, unread and call retained, synthetic expiry, actual sharing with quiet chat/LAN invite, redacted notices restored, persisted RU/EN settings and Help; no external capture, game adapter or real profile.');
};
