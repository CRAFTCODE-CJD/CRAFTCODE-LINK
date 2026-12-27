'use strict';
const assert=require('node:assert/strict');

module.exports=async function checkStorageCleanup(client,english){
  const page=client.page;
  const open=async()=>{await page.click('#settingsBtn');await page.click('#settingsDialog [data-pane=storage]');};
  await open();
  const button=page.locator('#storageClearPartials'),summary=page.locator('#storagePendingDownloads');
  await button.scrollIntoViewIfNeeded();
  await page.waitForFunction(()=>document.querySelector('#storagePendingDownloads').textContent!=='—');
  assert.equal(await button.innerText(),english?'Delete unfinished downloads':'Удалить незавершённые загрузки');
  assert.equal(await summary.innerText(),english?'No known unfinished downloads.':'Нет известных незавершённых загрузок.');
  assert(await button.isDisabled(),'clean profile must not offer destructive cleanup');
  // On the English pass also leave an unrecognized, unowned receipt behind:
  // it must remain a visible reason not to erase the profile.
  await client.app.evaluate((_,unresolved)=>globalThis.qaSeedPendingCleanup(unresolved),english);
  await page.click('#storageRefresh');
  const pendingCount=english?'Unresolved download records: 2':'Незавершённые записи загрузок: 1';
  await page.waitForFunction(expected=>document.querySelector('#storagePendingDownloads').textContent===expected,pendingCount);
  assert(!await button.isDisabled());
  const before=await client.app.evaluate(()=>globalThis.qaPendingCleanupFiles());
  assert.equal(before.part,'owned unfinished');assert.ok(before.receipt);
  const waitIdle=()=>page.waitForFunction(()=>document.querySelector('#pref-storage').getAttribute('aria-busy')==='false');
  const prompt=english?'Delete unfinished downloads on this device?':'Удалить незавершённые загрузки на этом устройстве?';
  const cancel=english?'Cancel':'Отмена',confirm=english?'Delete unfinished downloads':'Удалить незавершённые загрузки';
  const prompts=()=>client.app.evaluate((_,message)=>globalThis.qaCleanupPrompts.filter(p=>p.message===message),prompt);
  const state=()=>page.evaluate(()=>window.craftlink.direct({op:'state'}));
  const game=(await state()).game;
  if(english&&process.env.LINK_QA_STORAGE==='1')assert(game?.room,'Active LAN cleanup check requires an open room');
  if(game?.room){
    // The dedicated storage check leaves the synthetic LAN open. Cleanup
    // must be blocked before confirmation even when the adapter is off.
    await button.click();await waitIdle();
    assert.match(await page.locator('#storageStatus').innerText(),english?/End the call, leave Game LAN/:/Завершите звонок, выйдите из игровой LAN/);
    assert.equal((await prompts()).length,0);
    assert.deepEqual(await client.app.evaluate(()=>globalThis.qaPendingCleanupFiles()),before);
    await page.click('#closeSettingsDialog');await page.click('#navGame');await page.click('#gameLeave');
    if(await page.locator('#confirmYesBtn').isVisible())await page.click('#confirmYesBtn');
    await page.waitForFunction(()=>document.querySelector('#gameLobby').hidden===false);
    await open();await waitIdle();assert.equal(await summary.innerText(),pendingCount);
    console.log('PASS cleanup refused before confirmation while the independent Game LAN room was active; all bytes preserved.');
  }
  // Drive the real keyboard-accessible button; native dialog choice is the
  // only mocked part. Cancel must preserve every fixture file byte-for-byte.
  await button.focus();await page.keyboard.press('Enter');await waitIdle();
  assert.deepEqual(await client.app.evaluate(()=>globalThis.qaPendingCleanupFiles()),before);
  assert.equal(await summary.innerText(),pendingCount);
  let shown=await prompts();assert.equal(shown.length,1);assert.deepEqual(shown[0].buttons,[cancel,confirm]);
  assert.equal(shown[0].defaultId,0);assert.equal(shown[0].cancelId,0);
  assert.match(shown[0].detail,english?/Completed attachments and chats are kept/:/Готовые вложения и переписка/);
  await client.app.evaluate(()=>{globalThis.qaCleanupChoice=1;});
  await button.click();await waitIdle();
  shown=await prompts();assert.equal(shown.length,2);
  const after=await client.app.evaluate(()=>globalThis.qaPendingCleanupFiles());
  assert.deepEqual(after,{...before,part:null,receipt:null},'only journal-owned partial removed');
  if(english){
    assert.equal(await summary.innerText(),'Unresolved download records: 1');
    assert.match(await page.locator('#storageStatus').innerText(),/Some cleanup records remain/);
    assert(!await button.isDisabled(),'unresolved receipt stays retryable');
  }else{
    assert.equal(await summary.innerText(),'Нет известных незавершённых загрузок.');
    assert.equal(await page.locator('#storageStatus').innerText(),'Незавершённые загрузки отменены, записи очистки проверены.');
    assert(await button.isDisabled());
  }
  await page.click('#closeSettingsDialog');
  assert(!await page.locator('#settingsDialog').evaluate(el=>el.open));
  console.log(`PASS ${english?'EN':'RU'} storage cleanup UI: keyboard Cancel preserves all bytes, confirmed cleanup removes only journal-owned partial${english?', unresolved receipt preserved and retryable':''}.`);
};
