'use strict';
// Live Electron UI smoke for the diagnostics pane (RP-00 gate).
// Uses a private AppData tree and the real main/preload/renderer. The only
// stubs are native OS dialogs/folder opener and network discovery, so the test
// can verify the produced ZIP without touching the user's real profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const yauzl = require('yauzl');
const { testRuntime } = require('./electron-runtime.cjs');
let electron;
try { electron = require('playwright-core'); } catch { electron = require('playwright'); }
const { _electron } = electron;
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'link-diag-ui-'));
const appData = path.join(temp, 'AppData');
const opened = path.join(temp, 'opened-folder.txt');
fs.mkdirSync(appData, { recursive: true });
const launcher = path.join(temp, 'launch.cjs');
fs.writeFileSync(launcher, `
  const {app,dialog,shell}=require('electron'),fs=require('node:fs');
  shell.openPath=async folder=>{fs.writeFileSync(${JSON.stringify(opened)},String(folder));return '';};
  const ownRequire=require('node:module').createRequire(${JSON.stringify(path.join(root, 'package.json'))});
  app.setPath('appData',${JSON.stringify(appData)});
  app.getVersion=()=>ownRequire('./package.json').version;
  app.getAppPath=()=>${JSON.stringify(root)};
  app.on('browser-window-created',(_,win)=>{win.show=()=>{};win.showInactive=()=>{};win.focus=()=>{};});
  dialog.showMessageBox=async()=>({response:1});
  dialog.showErrorBox=(title,message)=>{fs.writeFileSync(${JSON.stringify(path.join(temp, 'startup-error'))},title+' '+message);};
  globalThis.fetch=async()=>new Response('',{status:404});
  const {Networks}=ownRequire('./src/direct/networks.cjs');Networks.prototype.publishDht=()=>{};Networks.prototype.startLan=async()=>{};
  ownRequire('./src/entry.cjs');
`);

function readZip(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error) return reject(error);
      const files = new Map();
      let remaining = 0, ended = false, done = false;
      const finish = () => { if (!done && ended && remaining === 0) { done = true; resolve(files); } };
      zip.on('error', e => { if (!done) { done = true; reject(e); } });
      zip.on('entry', entry => {
        zip.readEntry();
        if (/\/$/.test(entry.fileName)) return;
        remaining += 1;
        zip.openReadStream(entry, (se, stream) => {
          if (se) { remaining -= 1; finish(); return reject(se); }
          const chunks = [];
          stream.on('data', c => chunks.push(c));
          stream.on('error', reject);
          stream.on('end', () => { files.set(entry.fileName, Buffer.concat(chunks)); remaining -= 1; finish(); });
        });
      });
      zip.on('end', () => { ended = true; finish(); });
      zip.readEntry();
    });
  });
}

(async () => {
  let app;
  try {
    app = await _electron.launch({
      executablePath: testRuntime(), args: [launcher, '--craftlink-profile=diag-ui', '--mute-audio', '--no-error-dialogs'],
      env: { ...process.env }, timeout: 40000,
    });
    const page = await app.firstWindow({ timeout: 30000 });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.waitForFunction(() => typeof document.querySelector('#diagStart')?.onclick === 'function', null, { timeout: 25000 });
    if (await page.locator('#profileWelcome').isVisible().catch(() => false)) await page.click('#welcomeSkip');
    await page.waitForTimeout(400);
    if (await page.evaluate(() => !!document.querySelector('#internetDialog')?.open)) await page.click('#closeInternet');
    await page.click('#settingsBtn');
    await page.click('[data-pane="diagnostics"]');
    await page.waitForFunction(() => document.querySelector('#diagState')?.dataset.state, null, { timeout: 10000 });

    assert.equal(await page.evaluate(() => document.querySelector('#diagStart').hidden), false);
    assert.equal(await page.evaluate(() => document.querySelector('#diagStop').hidden), true);
    // Search integration: diagnostics pane is discoverable in Settings.
    await page.fill('#settingsSearch', 'Запись');
    assert.equal(await page.locator('[data-pane="diagnostics"]').isVisible(), true);
    await page.fill('#settingsSearch', '');

    const shared = 'abcdef0123456789';
    await page.fill('#diagCorrelationInput', shared);
    await page.click('#diagStart');
    await page.waitForFunction(() => document.querySelector('#diagState')?.dataset.state === 'recording', null, { timeout: 10000 });
    const correlation = (await page.textContent('#diagCorrelation')).replace(/^.*:\s*/, '').trim();
    assert.equal(correlation, shared, 'shared correlation ID is used for two-PC joining');
    assert.equal(await page.evaluate(() => document.querySelector('#diagStart').hidden), true);
    assert.equal(await page.evaluate(() => document.querySelector('#diagMarker').disabled), false);

    // A note typed without the explicit opt-in checkbox must not reach the ZIP.
    await page.fill('#diagMarkerNote', 'ZERO-NOTE-SECRET-991');
    await page.click('#diagMarker');
    await page.waitForFunction(() => document.querySelector('#diagMarkers').textContent === '1', null, { timeout: 10000 });
    assert.match(await page.textContent('#diagFeedback'), /Отметка добавлена/);

    await page.click('#diagStop');
    await page.waitForFunction(() => document.querySelector('#diagState')?.dataset.state === 'ready', null, { timeout: 15000 });
    assert.match(await page.textContent('#diagReportInfo'), /LINK_DIAG_\d{8}_\d{6}_[a-f0-9]{8}\.zip/);
    assert.equal(await page.evaluate(() => document.querySelector('#diagExport').disabled), false);

    const userData = await app.evaluate(({ app }) => app.getPath('userData'));
    const reportsDir = path.join(userData, 'Diagnostics', 'reports');
    const reports = fs.readdirSync(reportsDir).filter(n => n.endsWith('.zip'));
    assert.equal(reports.length, 1);
    const files = await readZip(fs.readFileSync(path.join(reportsDir, reports[0])));
    const manifest = JSON.parse(files.get('manifest.json').toString());
    assert.equal(manifest.correlationId, correlation);
    assert.equal(manifest.partial, false);
    assert.equal(manifest.complete, true);
    assert.ok(files.has('events/events-0001.jsonl'));
    assert.ok(files.has('metrics/metrics.jsonl'));
    assert.ok(files.has('snapshots/start.json'));
    assert.ok(files.has('SUMMARY_RU.md'));
    const events = files.get('events/events-0001.jsonl').toString();
    assert.match(events, /"event":"diagnostics\.started"/);
    assert.match(events, /"event":"diagnostics\.marker"/);
    assert.match(events, /"event":"diagnostics\.stopped"/);
    const metrics = files.get('metrics/metrics.jsonl').toString();
    assert.match(metrics, /"kind":"resources"/, 'background metrics should be recorded while recording');
    assert.ok(metrics.trim().split('\n').length >= 2, 'at least two one-second metric samples');
    const everything = Buffer.concat([...files.values()]).toString('utf8');
    assert.doesNotMatch(everything, /ZERO-NOTE-SECRET-991/);

    await page.click('#diagOpen');
    await page.waitForFunction(() => document.querySelector('#diagFeedback').textContent.includes('открыта'), null, { timeout: 10000 });
    assert.equal(fs.realpathSync(fs.readFileSync(opened, 'utf8')), fs.realpathSync(path.join(userData, 'Diagnostics')));

    await page.click('#diagExport');
    await page.waitForFunction(() => document.querySelector('#diagFeedback').textContent.includes('Отчёт готов'), null, { timeout: 10000 });
    assert.equal(fs.readdirSync(reportsDir).filter(n => n.endsWith('.zip')).length, 1, 're-export is atomic and does not duplicate');

    await page.click('#diagDelete');
    await page.waitForFunction(() => document.querySelector('#diagFeedback').textContent.includes('Локальные записи удалены'), null, { timeout: 10000 });
    assert.equal(fs.readdirSync(reportsDir).filter(n => n.endsWith('.zip')).length, 0);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ ok: true, correlation, report: reports[0], entries: [...files.keys()].sort(), events: events.trim().split('\n').length }));
  } finally {
    if (app) await app.close().catch(() => {});
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
