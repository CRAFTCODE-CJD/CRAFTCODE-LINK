'use strict';
// RP-06 live Electron UI smoke: private AppData profile, real main/preload/renderer.
// Covers: global panel hotkey status, tabbed «Играть вместе» panel, host/guest
// role rendering from play-status snapshots, personal devices/lab, honest
// backend statuses, RU/EN, 800x600 layout and keyboard navigation.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { testRuntime } = require('./electron-runtime.cjs');
let electron;
try { electron = require('playwright-core'); } catch { electron = require('playwright'); }
const { _electron } = electron;
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'link-play-ui-'));
const appData = path.join(temp, 'AppData');
fs.mkdirSync(appData, { recursive: true });
const launcher = path.join(temp, 'launch.cjs');
fs.writeFileSync(launcher, `
  const {app,dialog}=require('electron'),fs=require('node:fs');
  const ownRequire=require('node:module').createRequire(${JSON.stringify(path.join(root, 'package.json'))});
  app.setPath('appData',${JSON.stringify(appData)});
  app.getVersion=()=>ownRequire('./package.json').version;
  app.getAppPath=()=>${JSON.stringify(root)};
  dialog.showErrorBox=(title,message)=>{fs.writeFileSync(${JSON.stringify(path.join(temp, 'startup-error'))},title+' '+message);};
  dialog.showMessageBox=async()=>({response:0});
  globalThis.fetch=async()=>new Response('',{status:404});
  const {Networks}=ownRequire('./src/direct/networks.cjs');Networks.prototype.publishDht=()=>{};Networks.prototype.startLan=async()=>{};
  ownRequire('./src/entry.cjs');
`);
const facts = { started: false, hotkey: {}, steps: [], errors: [] };
let app;
async function sendEvent(type, payload) {
  await app.evaluate(({ BrowserWindow }, event) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('craftlink:event', event);
  }, { type, ...payload });
}
async function openPanel(page) {
  await sendEvent('play-hotkey', {});
  await page.waitForSelector('#playDialog[open]', { timeout: 8000 });
}
async function tabState(page) {
  return page.evaluate(() => ({
    tabs: [...document.querySelectorAll('#playDialog [role=tab]')].map(el => ({ id: el.id, text: el.textContent, selected: el.getAttribute('aria-selected') })),
    panes: [...document.querySelectorAll('#playDialog [role=tabpanel]')].map(el => ({ id: el.id, hidden: el.hidden })),
  }));
}
async function fitCheck(page, label) {
  const result = await page.evaluate(() => {
    const dialog = document.querySelector('#playDialog');
    const box = dialog.getBoundingClientRect();
    const visible = el => el.getClientRects().length > 0;
    const clipped = [...dialog.querySelectorAll('button,select,input,summary')].filter(visible)
      .filter(el => {
        const r = el.getBoundingClientRect();
        return r.left < box.left - 1 || r.right > box.right + 1 || r.width < 1 || r.height < 1;
      }).map(el => el.id || el.textContent.trim().slice(0, 30));
    return { horizontalOverflow: dialog.scrollWidth - dialog.clientWidth, clipped, width: Math.round(box.width), height: Math.round(box.height), viewport: [innerWidth, innerHeight] };
  });
  assert.ok(result.horizontalOverflow <= 1, label + ': horizontal overflow ' + result.horizontalOverflow);
  assert.deepEqual(result.clipped, [], label + ': clipped controls');
  facts.steps.push({ check: 'layout-' + label, ...result });
}

(async () => {
  try {
    app = await _electron.launch({
      executablePath: testRuntime(),
      args: [launcher, '--craftlink-profile=play-ui', '--mute-audio', '--no-error-dialogs'],
      env: { ...process.env }, timeout: 40000,
    });
    const page = await app.firstWindow({ timeout: 30000 });
    page.setDefaultTimeout(15000);
    const pageErrors = [];
    page.on('pageerror', error => pageErrors.push(error.message));
    await page.waitForFunction(() => typeof document.querySelector('#playBtn')?.onclick === 'function' && !!window.craftlink?.play, null, { timeout: 25000 });
    if (await page.locator('#profileWelcome').isVisible().catch(() => false)) await page.click('#welcomeSkip');
    await page.waitForTimeout(600);
    if (await page.locator('#internetDialog').evaluate(el => el.open).catch(() => false)) await page.click('#closeInternet');
    facts.started = true;

    // 1. Global panel hotkey is registered in the real Electron main process.
    facts.hotkey = await app.evaluate(({ globalShortcut }) => {
      let registered = false, error = '';
      try { registered = globalShortcut.isRegistered('Shift+`'); } catch (e) { error = String(e.message); }
      return { registered, error };
    });
    facts.steps.push({ check: 'hotkey-registered', ...facts.hotkey });

    // 2. Global hotkey event opens the panel without any room or stream.
    await openPanel(page);
    let tabs = await tabState(page);
    assert.deepEqual(tabs.tabs.map(t => t.id), ['playTabSession', 'playTabDevices', 'playTabPeople']);
    assert.deepEqual(tabs.tabs.map(t => t.text), ['Игровая сессия', 'Мои устройства', 'Участники']);
    assert.equal(tabs.tabs[0].selected, 'true');
    assert.equal(await page.locator('#playNoRoom').isVisible(), true, 'no-room state has create/join/devices actions');
    assert.equal(await page.locator('#playHost').isVisible(), false);
    assert.equal(await page.locator('#playCreateRoom').isVisible(), true);
    assert.equal(await page.locator('#playJoinRoom').isVisible(), true);
    facts.steps.push({ check: 'panel-opens-from-global-hotkey-without-room', tabs: tabs.tabs.map(t => t.text) });

    // 3. Keyboard tab navigation (Arrow/Home/End), focus stays inside the dialog.
    await page.focus('#playTabSession');
    await page.keyboard.press('ArrowRight');
    assert.equal(await page.getAttribute('#playTabDevices', 'aria-selected'), 'true');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'playTabDevices');
    assert.equal(await page.locator('#playDevicesPane').isVisible(), true);
    await page.keyboard.press('End');
    assert.equal(await page.getAttribute('#playTabPeople', 'aria-selected'), 'true');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'playTabPeople');
    await page.keyboard.press('Home');
    assert.equal(await page.getAttribute('#playTabSession', 'aria-selected'), 'true');
    await page.focus('#playTabDevices');
    await page.keyboard.press('ArrowRight');
    await page.focus('#playTabDevices');
    await page.keyboard.press('Enter');
    assert.equal(await page.getAttribute('#playTabDevices', 'aria-selected'), 'true');
    facts.steps.push({ check: 'keyboard-tab-navigation' });

    // 4. Devices tab: always-available profiles/lab, honest backend statuses, hotkey status.
    const deviceTexts = await page.evaluate(() => ({
      hotkey: document.querySelector('#playHotkeyStatus').textContent,
      hotkeyValue: document.querySelector('#playHotkey').value,
      driver: document.querySelector('#playDriverStatus').textContent,
      pad: document.querySelector('#playPadStatus').textContent,
      keyboard: document.querySelector('#playKeyboardStatus').textContent,
      mouse: document.querySelector('#playMouseStatus').textContent,
      helper: document.querySelector('#playHelperStatus').textContent,
      profiles: [...document.querySelector('#playProfile').options].map(o => o.textContent),
      layouts: [...document.querySelector('#playMyLayout').options].map(o => o.value),
      thresholds: [...document.querySelector('#playMyThreshold').options].map(o => o.value),
    }));
    assert.equal(deviceTexts.hotkeyValue, 'Shift+`');
    assert.match(deviceTexts.hotkey, /Активна|занято|недоступна|оверлей/i);
    const hostDriverInstalled = /READY/.test(deviceTexts.driver);
    if (hostDriverInstalled) {
      // A host with the real HIDMaestro driver installed: the read-only probe is
      // READY while the runtime input column stays UNAVAILABLE outside a room.
      assert.match(deviceTexts.driver, /драйвер Установлен \(READY\); системный ввод (Недоступен \(UNAVAILABLE\)|Требуются права администратора \(NOT_ELEVATED\)|Доступен)/);
      assert.match(deviceTexts.pad, /UNAVAILABLE|NOT_ELEVATED|AVAILABLE/);
      assert.match(deviceTexts.keyboard, /UNAVAILABLE|NOT_ELEVATED|AVAILABLE/);
      assert.match(deviceTexts.mouse, /UNAVAILABLE|NOT_ELEVATED|AVAILABLE/);
    } else {
      assert.match(deviceTexts.driver, /NEEDS_INSTALL/);
      assert.match(deviceTexts.pad, /NEEDS_INSTALL/);
      assert.match(deviceTexts.keyboard, /NEEDS_INSTALL/);
      assert.match(deviceTexts.mouse, /NEEDS_INSTALL/);
    }
    assert.match(deviceTexts.helper, /Доступен|Недоступен/);
    assert.ok(deviceTexts.profiles.length >= 1);
    assert.deepEqual(deviceTexts.layouts, ['classic', 'swap', 'menu']);
    assert.deepEqual(deviceTexts.thresholds, ['0.42', '0.28', '0.6']);
    const driverSetup = await page.evaluate(() => ({
      setupVisible: document.querySelector('#playDriverSetup').getClientRects().length > 0,
      installText: document.querySelector('#playDriverInstall').textContent,
      installVisible: document.querySelector('#playDriverInstall').getClientRects().length > 0,
      uninstallVisible: document.querySelector('#playDriverUninstall').getClientRects().length > 0,
    }));
    assert.equal(driverSetup.setupVisible, true, 'driver setup block is shown for NEEDS_INSTALL or READY');
    assert.equal(driverSetup.installVisible, !hostDriverInstalled, 'install button is shown only when the driver is missing');
    assert.equal(driverSetup.installText, 'Установить системный ввод');
    assert.equal(driverSetup.uninstallVisible, hostDriverInstalled, 'uninstall button is shown only when the driver is READY');
    facts.steps.push({ check: 'devices-statuses', hotkey: deviceTexts.hotkey, driver: deviceTexts.driver, helper: deviceTexts.helper, driverSetup });

    // A live probe/status update switches the UI to READY and swaps install/uninstall actions.
    const baseSnapshot = { peers: [], sharing: false, role: 'none' };
    const hotkeyState = { accelerator: 'Shift+`', registered: false, reason: 'conflict', presets: ['Shift+`'], default: 'Shift+`' };
    await sendEvent('play-status', { snapshot: { ...baseSnapshot, hotkey: hotkeyState,
      backend: { driver: 'READY', pad: 'READY', keyboard: 'READY', mouse: 'READY', helper: 'AVAILABLE' } } });
    await page.waitForFunction(() => /READY/.test(document.querySelector('#playDriverStatus').textContent));
    const readySetup = await page.evaluate(() => ({
      status: document.querySelector('#playDriverStatus').textContent,
      installVisible: document.querySelector('#playDriverInstall').getClientRects().length > 0,
      uninstallText: document.querySelector('#playDriverUninstall').textContent,
      uninstallVisible: document.querySelector('#playDriverUninstall').getClientRects().length > 0,
    }));
    assert.match(readySetup.status, /READY/);
    assert.equal(readySetup.installVisible, false, 'install button hides when READY');
    assert.equal(readySetup.uninstallVisible, true, 'uninstall button is shown when READY');
    assert.equal(readySetup.uninstallText, 'Удалить драйвер ввода');
    await sendEvent('play-status', { snapshot: { ...baseSnapshot, hotkey: hotkeyState,
      backend: { driver: 'NEEDS_INSTALL', pad: 'NEEDS_INSTALL', keyboard: 'NEEDS_INSTALL', mouse: 'NEEDS_INSTALL', helper: 'AVAILABLE' } } });
    await page.waitForFunction(() => /NEEDS_INSTALL/.test(document.querySelector('#playDriverStatus').textContent));
    facts.steps.push({ check: 'driver-ready-uninstall-action', ...readySetup });

    // Profile/layout editing is local and available without an invitation.
    await page.selectOption('#playMyLayout', 'swap');
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('craftlink.controller.v1') || '{}').games?.[0]?.preset === 'swap');
    await page.selectOption('#playMyLayout', 'classic');
    await page.click('#playOpenLab');
    await page.waitForSelector('#inputLab[open]', { timeout: 8000 });
    assert.equal(await page.locator('#inputEditor').isVisible(), true, 'Test and customize opens the profile editor');
    assert.ok(await page.locator('#inputProfile option').count() >= 1);
    await page.keyboard.press('Escape');
    await page.waitForSelector('#inputLab', { state: 'hidden' });
    assert.equal(await page.locator('#playDialog').evaluate(el => el.open), true, 'closing the lab keeps the play panel open');
    facts.steps.push({ check: 'devices-lab-without-grant' });

    // 5. Guest role snapshot: empty/self-offer state with no host-only actions.
    await page.click('#playTabSession');
    const guestSnapshot = {
      peers: [{ peer: 'host', channel: '11111111-1111-4111-8111-111111111111', phase: 'watch', grant: '', mode: '', slot: 0, retain: false, round: 0, cause: '', recoveryMs: 0, offerMs: 0, askMs: 0 }],
      sharing: false, overlay: '', role: 'guest', hotkey: { accelerator: 'Shift+`', registered: facts.hotkey.registered, reason: facts.hotkey.registered ? 'ok' : 'conflict' },
    };
    await sendEvent('play-status', { snapshot: guestSnapshot });
    await page.waitForFunction(() => !document.querySelector('#playGuestIdle').hidden);
    assert.equal(await page.locator('#playHost').isVisible(), false, 'guest has no host controls');
    assert.equal(await page.locator('#playChoose').isVisible(), false);
    assert.equal(await page.locator('#playOfferBtn').isVisible(), false);
    assert.equal(await page.locator('#playAskBtn').isVisible(), true, 'guest can offer themselves');
    assert.match(await page.innerText('#playGuestIdleText'), /предложить себя|Предложить себя|смотрите/i);
    // Asking without a bound channel fails honestly instead of pretending success.
    await page.click('#playAskBtn');
    await page.waitForFunction(() => document.querySelector('#playAskStatus').textContent.length > 0);
    assert.match(await page.innerText('#playAskStatus'), /Не удалось предложить себя/);
    facts.steps.push({ check: 'guest-empty-state', message: await page.innerText('#playGuestIdleText'), askError: await page.innerText('#playAskStatus') });

    // 6. Host role snapshot: session controls and participants list (no guest-only idle block).
    const hostSnapshot = {
      peers: [guestSnapshot.peers[0], { peer: 'room-guest', channel: '22222222-2222-4222-8222-222222222222', phase: 'watch', grant: '', mode: '', slot: 0, retain: false, round: 0, cause: '', recoveryMs: 0, offerMs: 0, askMs: 12000 }],
      sharing: false, overlay: 'unavailable', role: 'host', hotkey: guestSnapshot.hotkey,
    };
    await sendEvent('play-status', { snapshot: hostSnapshot });
    await page.waitForFunction(() => !document.querySelector('#playHost').hidden);
    assert.equal(await page.locator('#playHost').isVisible(), true);
    assert.equal(await page.locator('#playGuestIdle').isVisible(), false);
    assert.equal(await page.locator('#playChoose').isVisible(), true);
    assert.match(await page.innerText('#playIntro'), /Запустите игру|Выберите/);
    facts.steps.push({ check: 'host-empty-state', intro: await page.innerText('#playIntro') });

    await page.click('#playTabPeople');
    assert.equal(await page.locator('#playPeoplePane').isVisible(), true);
    // room participants come from state.peers; without a session the list is honestly empty.
    assert.equal(await page.locator('#playPeopleEmpty').isVisible(), true);
    facts.steps.push({ check: 'people-tab-empty', hint: await page.innerText('#playPeopleHint') });

    // 7. 800x600: no horizontal overflow or clipped interactive controls in every tab.
    await app.evaluate(({ BrowserWindow }) => { const win = BrowserWindow.getAllWindows()[0]; win.setSize(800, 600); });
    await page.waitForTimeout(350);
    for (const tab of ['playTabSession', 'playTabDevices', 'playTabPeople']) {
      await page.click('#' + tab);
      await page.waitForTimeout(120);
      await fitCheck(page, 'host-' + tab);
    }
    // Guest idle state at 800x600 too.
    await page.click('#playTabSession');
    await sendEvent('play-status', { snapshot: guestSnapshot });
    await page.waitForFunction(() => !document.querySelector('#playGuestIdle').hidden);
    await fitCheck(page, 'guest-session');
    facts.steps.push({ check: 'viewport-800x600', viewport: await page.evaluate(() => [innerWidth, innerHeight]) });

    // 8. RU/EN switch through the real language flow (localStorage + applyLanguage reload).
    await page.evaluate(async () => { localStorage.setItem('craftcode.language', 'en'); await window.craftlink.setLanguage('en'); });
    await Promise.all([page.waitForNavigation({ timeout: 15000 }).catch(() => {}), page.evaluate(() => window.craftlink.applyLanguage())]);
    await page.waitForFunction(() => typeof document.querySelector('#playBtn')?.onclick === 'function' && !!window.craftlink?.play, null, { timeout: 25000 });
    await page.waitForTimeout(500);
    await openPanel(page);
    tabs = await tabState(page);
    assert.deepEqual(tabs.tabs.map(t => t.text), ['Game session', 'My devices', 'Participants']);
    await page.click('#playTabDevices');
    const en = await page.evaluate(() => ({
      hotkey: document.querySelector('#playHotkeyStatus').textContent,
      driver: document.querySelector('#playDriverStatus').textContent,
      install: document.querySelector('#playDriverInstall').textContent,
      layoutLabel: document.querySelector('#playMyLayout').closest('label').querySelector('span').textContent,
      capture: document.querySelector('#playHotkeyCapture').textContent,
    }));
    const enDriverInstalled = /READY/.test(en.driver);
    if (enDriverInstalled) assert.match(en.driver, /driver Installed \(READY\); system input/);
    else assert.match(en.driver, /NEEDS_INSTALL/);
    assert.match(en.driver, /System input|HIDMaestro/);
    assert.equal(en.install, 'Install system input');
    assert.match(en.hotkey, /Active|in use|unavailable|overlay/i);
    assert.match(en.hotkey, /panel|shortcut|combination/i);
    facts.steps.push({ check: 'english-ui', tabs: tabs.tabs.map(t => t.text), hotkey: en.hotkey, driver: en.driver });
    await page.click('#playTabDevices');
    await page.click('#playTabSession');
    await sendEvent('play-status', { snapshot: guestSnapshot });
    await page.waitForFunction(() => !document.querySelector('#playGuestIdle').hidden);
    assert.match(await page.innerText('#playGuestIdleText'), /host|offer yourself|watching/i);
    assert.equal(await page.innerText('#playAskBtn'), 'Offer yourself');
    facts.steps.push({ check: 'english-guest-empty', message: await page.innerText('#playGuestIdleText') });

    // 9. Escape closes the panel; the page stays free of uncaught errors.
    await page.keyboard.press('Escape');
    await page.waitForSelector('#playDialog', { state: 'hidden' });
    await page.waitForTimeout(200);
    assert.deepEqual(pageErrors, [], 'renderer page errors');
    assert.equal(fs.existsSync(path.join(temp, 'startup-error')), false);
    facts.passed = true;
    console.log('PASS play-ui-desktop ' + JSON.stringify(facts));
  } catch (error) {
    facts.failed = String(error && error.stack || error);
    console.error('FAIL play-ui-desktop', facts.failed);
    process.exitCode = 1;
  } finally {
    if (app) await app.close().catch(() => {});
    if (process.env.RP06_EVIDENCE) {
      try { fs.mkdirSync(path.dirname(process.env.RP06_EVIDENCE), { recursive: true }); fs.writeFileSync(process.env.RP06_EVIDENCE, JSON.stringify(facts, null, 2)); } catch {}
    }
    try { fs.rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
})();
