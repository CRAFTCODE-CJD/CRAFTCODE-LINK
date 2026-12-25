'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const yauzl = require('yauzl');
const { DiagnosticsManager } = require('../src/diag/manager.cjs');
const { createDiagnostics } = require('../src/diag/ipc.cjs');
const { createZip, crc32 } = require('../src/diag/zip.cjs');
const { validateEvent, LIMITS, CATEGORIES, REASON_CODES, EVENTS } = require('../src/diag/schema.cjs');
const { PlaySession } = require('../src/play/session.cjs');

function tempDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), 'craftlink-diag-'));
}

function readZip(buffer) {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(buffer, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error) return reject(error);
      const files = new Map();
      let remaining = 0, ended = false, done = false;
      const finish = () => {
        if (!done && ended && remaining === 0) { done = true; resolve(files); }
      };
      zip.on('error', error => { if (!done) { done = true; reject(error); } });
      zip.on('entry', (entry) => {
        zip.readEntry();
        if (/\/$/.test(entry.fileName)) return;
        remaining += 1;
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) { remaining -= 1; finish(); return reject(streamError); }
          const chunks = [];
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('error', reject);
          stream.on('end', () => {
            files.set(entry.fileName, Buffer.concat(chunks));
            remaining -= 1;
            finish();
          });
        });
      });
      zip.on('end', () => { ended = true; finish(); });
      zip.readEntry();
    });
  });
}

async function readJson(file) { return JSON.parse(await fs.readFile(file, 'utf8')); }

function managerFor(directory, options = {}) {
  return new DiagnosticsManager({
    directory,
    appInfo: { version: '0.9.1', platform: 'win32', arch: 'x64', osBuild: 22631, electron: '45.2.3', node: '26.15.0' },
    now: options.now || (() => 1766500000000),
    monotonic: options.monotonic || (() => 1000),
    limits: options.limits,
  });
}

function findReports(dir) {
  const reports = path.join(dir, 'reports');
  if (!fsSync.existsSync(reports)) return [];
  return fsSync.readdirSync(reports).filter(n => n.endsWith('.zip')).sort();
}

test('diagnostic schema accepts contract examples and rejects unknown events, fields and secrets', () => {
  for (const input of [
    { event: 'diagnostics.started', fields: { recordingMode: 'extended', maxBytes: 104857600 } },
    { event: 'play.grant.transition', reasonCode: 'OFFER_EXPIRED', fields: { from: 'offered', to: 'expired', slot: 2, mode: 'both' } },
    { event: 'play.device.neutralized', reasonCode: 'HOST_FOCUS_LOST', fields: { deviceType: 'gamepad', deviceRef: 'dev-0123456789ab', slot: 2, success: true } },
    { event: 'play.input.metrics', fields: { intervalMs: 1000, reportCount: 83, droppedCount: 0, sequenceGapCount: 0, queueDepth: 1, applyP95Ms: 1.8, sampleCount: 83 } },
    { event: 'network.route.transition', fields: { from: 'direct', to: 'recovering', routeKind: 'relay' } },
    { event: 'diagnostics.marker', fields: { markerKind: 'INPUT_STOPPED' } },
    { event: 'diagnostics.stopped', fields: { durationMs: 62000, droppedEventCount: 0, complete: true, stopReason: 'user' } },
  ]) {
    assert.equal(validateEvent(input).ok, true, JSON.stringify(input));
  }
  assert.equal(validateEvent({ event: 'diagnostics.started', fields: { recordingMode: 'extended', maxBytes: 1, secret: 'x' } }).ok, false);
  assert.equal(validateEvent({ event: 'chat.message', fields: {} }).ok, false);
  assert.equal(validateEvent({ event: 'play.grant.transition', reasonCode: 'NOT_A_REASON', fields: { from: 'none', to: 'offered' } }).ok, false);
  assert.equal(validateEvent({ event: 'play.grant.transition', fields: { from: 'none', to: 'offered' } }).code, 'MISSING_REASON');
  assert.equal(validateEvent({ event: 'play.grant.transition', reasonCode: 'UNKNOWN', fields: { from: 'none', to: 'offered' } }).ok, true);
  assert.equal(validateEvent({ event: 'play.device.neutralized', reasonCode: 'UNKNOWN', fields: { deviceType: 'gamepad', deviceRef: 'not-a-ref', slot: 1, success: true } }).ok, false);
  assert.equal(validateEvent({ event: 'ui.action', fields: { action: 'diagnostics.start', result: 'ok', note: 'secret' } }).ok, false);
  assert.equal(validateEvent({ event: 'diagnostics.marker', fields: { markerKind: 'INPUT_STOPPED', note: 'secret' } }).ok, false);
});

test('diagnostic schema accepts revision-3 HIDMaestro events and all new reason codes', () => {
  const newReasonCodes = [
    'DRIVER_NOT_INSTALLED', 'DRIVER_SIGNATURE_INVALID', 'DRIVER_INSTALL_DECLINED',
    'DRIVER_INCOMPATIBLE', 'NO_XINPUT_SLOT', 'DEVICE_HOST_EXIT',
    'DEVICE_LEASE_EXPIRED', 'DEVICE_NEUTRAL_TIMEOUT', 'IPC_DENIED',
    'DEVICE_CREATE_FAILED', 'DEVICE_PROFILE_UNSUPPORTED', 'DRIVER_SHARED_COMPONENT_KEPT',
    'ELEVATION_REQUIRED',
  ];
  assert.equal(REASON_CODES.length, 34);
  for (const code of newReasonCodes) {
    assert.ok(REASON_CODES.includes(code), 'reason code missing: ' + code);
    const checked = validateEvent({
      event: 'play.device.watchdog', reasonCode: code,
      fields: { deviceRef: 'dev-0123456789ab', generation: 1, elapsedMs: 351, neutralObserved: false },
    });
    assert.equal(checked.ok, true, 'watchdog rejected reason code ' + code);
  }
  for (const name of ['play.backend.probe', 'play.backend.install.transition', 'play.device.watchdog', 'play.device.host.exit']) {
    assert.equal(EVENTS[name].category, 'play/backend');
  }
  const examples = [
    { event: 'play.backend.probe', fields: { backend: 'hidmaestro', version: '2.4.2', arch: 'x64', status: 'needs_install', signatureStatus: 'not_checked', availableSlots: 3 } },
    { event: 'play.backend.install.transition', reasonCode: 'DRIVER_INSTALL_DECLINED', fields: { from: 'awaiting_consent', to: 'cancelled', changedMachine: false } },
    { event: 'play.device.created', fields: { deviceRef: 'dev-0123456789ab', deviceType: 'gamepad', logicalSlot: 2, xinputIndex: 1, backend: 'umdf2', profile: 'xbox-360-wired', generation: 1 } },
    // Existing caller shape (slot/backend=system) keeps working.
    { event: 'play.device.created', fields: { deviceRef: 'dev-0123456789ab', deviceType: 'keyboardMouse', slot: 2, backend: 'system' } },
    { event: 'play.device.watchdog', reasonCode: 'DEVICE_LEASE_EXPIRED', fields: { deviceRef: 'dev-0123456789ab', generation: 1, elapsedMs: 351, neutralObserved: false } },
    { event: 'play.device.neutralized', reasonCode: 'DEVICE_NEUTRAL_TIMEOUT', fields: { deviceRef: 'dev-0123456789ab', deviceType: 'gamepad', slot: 2, success: false, durationMs: 2.1, generation: 1 } },
    // Existing play/ipc.cjs shape without the new optional fields keeps working.
    { event: 'play.device.neutralized', reasonCode: 'HOST_FOCUS_LOST', fields: { deviceType: 'gamepad', deviceRef: 'dev-0123456789ab', slot: 2, success: true } },
    { event: 'play.device.host.exit', reasonCode: 'DEVICE_HOST_EXIT', fields: { exitKind: 'unexpected', ownedDevices: 2, safetyDisposition: 'pending_observation' } },
  ];
  for (const input of examples) {
    const checked = validateEvent(input);
    assert.equal(checked.ok, true, JSON.stringify(input) + ' -> ' + JSON.stringify(checked));
    assert.equal(checked.spec.category, 'play/backend');
  }
});

test('revision-3 schema rejects unknown fields, raw input, paths, serials and certificate data', () => {
  const probe = { backend: 'hidmaestro', version: '2.4.2', arch: 'x64', status: 'needs_install', signatureStatus: 'not_checked', availableSlots: 3 };
  const unknown = (event, fields, field) => {
    const checked = validateEvent({ event, fields });
    assert.equal(checked.ok, false, event + ' accepted forbidden field ' + field);
    assert.equal(checked.code, 'UNKNOWN_FIELD');
    assert.equal(checked.field, field);
  };
  const invalid = (input, code, field) => {
    const checked = validateEvent(input);
    assert.equal(checked.ok, false, 'expected rejection: ' + JSON.stringify(input));
    if (code) assert.equal(checked.code, code);
    if (field) assert.equal(checked.field, field);
  };
  unknown('play.backend.probe', { ...probe, certificateThumbprint: 'AB CD EF' }, 'certificateThumbprint');
  unknown('play.backend.probe', { ...probe, pnpInstancePath: 'HID\\VID_045E&PID_028E' }, 'pnpInstancePath');
  unknown('play.backend.probe', { ...probe, rawHidReport: '00 01 02' }, 'rawHidReport');
  invalid({ event: 'play.backend.probe', fields: { ...probe, status: 'installed' } }, 'INVALID_FIELD', 'status');
  invalid({ event: 'play.backend.probe', fields: { ...probe, signatureStatus: 'CN=HIDMaestroTestCert' } }, 'INVALID_FIELD', 'signatureStatus');
  invalid({ event: 'play.backend.probe', fields: { ...probe, availableSlots: 5 } }, 'INVALID_FIELD', 'availableSlots');
  invalid({ event: 'play.backend.probe', fields: { ...probe, version: 'C:\\HIDMaestro' } }, 'INVALID_FIELD', 'version');

  const install = { from: 'awaiting_consent', to: 'cancelled', changedMachine: false };
  invalid({ event: 'play.backend.install.transition', fields: install }, 'MISSING_REASON');
  invalid({ event: 'play.backend.install.transition', reasonCode: 'NOT_A_REASON', fields: install });
  invalid({ event: 'play.backend.install.transition', reasonCode: 'DRIVER_INSTALL_DECLINED', fields: { ...install, changedMachine: 'no' } }, 'INVALID_FIELD', 'changedMachine');
  invalid({ event: 'play.backend.install.transition', reasonCode: 'DRIVER_INSTALL_DECLINED', fields: { ...install, to: 'silently_installed' } }, 'INVALID_FIELD', 'to');
  unknown('play.backend.install.transition', { ...install, installLog: 'verbose vendor log' }, 'installLog');

  const created = { deviceRef: 'dev-0123456789ab', deviceType: 'gamepad', logicalSlot: 2, xinputIndex: 1, backend: 'umdf2', profile: 'xbox-360-wired', generation: 1 };
  unknown('play.device.created', { ...created, serialNumber: 'ABC123' }, 'serialNumber');
  unknown('play.device.created', { ...created, rawReport: '01 02 03' }, 'rawReport');
  invalid({ event: 'play.device.created', fields: { ...created, profile: 'C:\\profiles\\xbox-360-wired' } }, 'INVALID_FIELD', 'profile');
  invalid({ event: 'play.device.created', fields: { ...created, xinputIndex: 4 } }, 'INVALID_FIELD', 'xinputIndex');
  invalid({ event: 'play.device.created', fields: { ...created, deviceRef: 'HID\\VID_045E' } }, 'INVALID_FIELD', 'deviceRef');
  invalid({ event: 'play.device.created', fields: { deviceRef: 'dev-0123456789ab', deviceType: 'gamepad', backend: 'umdf2' } }, 'MISSING_FIELD', 'logicalSlot');

  const watchdog = { deviceRef: 'dev-0123456789ab', generation: 1, elapsedMs: 351, neutralObserved: false };
  invalid({ event: 'play.device.watchdog', fields: watchdog }, 'MISSING_REASON');
  invalid({ event: 'play.device.watchdog', reasonCode: 'DEVICE_LEASE_EXPIRED', fields: { ...watchdog, neutralObserved: 'yes' } }, 'INVALID_FIELD', 'neutralObserved');
  unknown('play.device.watchdog', { ...watchdog, keyCode: 65 }, 'keyCode');

  invalid({ event: 'play.device.neutralized', fields: { deviceRef: 'dev-0123456789ab', deviceType: 'gamepad', slot: 2, success: true, certificate: '-----BEGIN CERTIFICATE-----' } }, 'UNKNOWN_FIELD', 'certificate');
  invalid({ event: 'play.device.neutralized', reasonCode: 'NOT_A_REASON', fields: { deviceRef: 'dev-0123456789ab', deviceType: 'gamepad', slot: 2, success: true } });

  const hostExit = { exitKind: 'unexpected', ownedDevices: 2, safetyDisposition: 'pending_observation' };
  invalid({ event: 'play.device.host.exit', fields: hostExit }, 'MISSING_REASON');
  invalid({ event: 'play.device.host.exit', reasonCode: 'DEVICE_HOST_EXIT', fields: { ...hostExit, exitKind: 'hacked' } }, 'INVALID_FIELD', 'exitKind');
  invalid({ event: 'play.device.host.exit', reasonCode: 'DEVICE_HOST_EXIT', fields: { ...hostExit, safetyDisposition: 'safe' } }, 'INVALID_FIELD', 'safetyDisposition');
  unknown('play.device.host.exit', { ...hostExit, windowTitle: 'Secret Game' }, 'windowTitle');
});

test('play diagnostics from V2Runtime use system modes and required causal reason codes', () => {
  for (const mode of ['pad', 'keyboard', 'mouse']) {
    const checked = validateEvent({
      event: 'play.grant.transition', reasonCode: 'UNKNOWN',
      fields: { from: 'offered', to: 'accepted', mode, slot: 2 },
    });
    assert.equal(checked.ok, true, mode + ': ' + JSON.stringify(checked));
  }
  assert.equal(validateEvent({
    event: 'play.device.created',
    fields: { deviceType: 'gamepad', deviceRef: 'dev-0123456789ab', backend: 'hidmaestro', profile: 'xbox-360-wired', logicalSlot: 2, slot: 2, xinputIndex: 0 },
  }).ok, true);
  assert.equal(validateEvent({
    event: 'play.input.device', fields: { deviceType: 'gamepad', action: 'connected', mode: 'pad' },
  }).ok, true);
  assert.equal(validateEvent({
    event: 'play.input.metrics',
    fields: { intervalMs: 1000, reportCount: 3, droppedCount: 0, sequenceGapCount: 0, queueDepth: 1, mode: 'mouse' },
  }).ok, true);
  assert.equal(validateEvent({
    event: 'play.device.watchdog', reasonCode: 'DEVICE_LEASE_EXPIRED',
    fields: { deviceRef: 'dev-0123456789ab', generation: 0, elapsedMs: 400, neutralObserved: true },
  }).ok, true);
  assert.equal(validateEvent({
    event: 'play.device.host.exit', reasonCode: 'DEVICE_HOST_EXIT',
    fields: { exitKind: 'unexpected', ownedDevices: 0, safetyDisposition: 'no_devices' },
  }).ok, true);
  assert.equal(validateEvent({
    event: 'play.device.watchdog', reasonCode: 'DEVICE_LEASE_EXPIRED',
    fields: { deviceRef: 'dev-host', generation: 0, elapsedMs: 400, neutralObserved: true },
  }).ok, false, 'non-pseudonymous deviceRef is rejected');
});

test('manager records revision-3 backend events with reason codes and rejects forbidden fields', async () => {
  const dir = await tempDir();
  const m = managerFor(dir);
  await m.init();
  const started = await m.start();
  const dev = m.deviceRef('device:grant-1');
  assert.match(dev, /^dev-[0-9a-f]{12}$/);
  assert.equal(m.record({ event: 'play.backend.probe', fields: { backend: 'hidmaestro', version: '2.4.2', arch: 'x64', status: 'needs_install', signatureStatus: 'not_checked', availableSlots: 3 } }), true);
  assert.equal(m.record({ event: 'play.backend.install.transition', reasonCode: 'DRIVER_INSTALL_DECLINED', fields: { from: 'awaiting_consent', to: 'cancelled', changedMachine: false } }), true);
  assert.equal(m.record({ event: 'play.device.created', fields: { deviceRef: dev, deviceType: 'gamepad', logicalSlot: 2, xinputIndex: 1, backend: 'umdf2', profile: 'xbox-360-wired', generation: 1 } }), true);
  assert.equal(m.record({ event: 'play.device.watchdog', reasonCode: 'DEVICE_LEASE_EXPIRED', fields: { deviceRef: dev, generation: 1, elapsedMs: 351, neutralObserved: false } }), true);
  assert.equal(m.record({
    event: 'play.device.neutralized', reasonCode: 'DEVICE_NEUTRAL_TIMEOUT',
    fields: { deviceRef: dev, deviceType: 'gamepad', slot: 2, success: false, durationMs: 2.1, generation: 1 },
    refs: { gameSession: 'game-1', grant: 'grant-1' },
  }), true);
  assert.equal(m.record({ event: 'play.device.host.exit', reasonCode: 'DEVICE_HOST_EXIT', fields: { exitKind: 'unexpected', ownedDevices: 2, safetyDisposition: 'pending_observation' } }), true);
  // Forbidden fields/secrets are rejected before anything reaches disk.
  assert.equal(m.record({ event: 'play.backend.probe', fields: { backend: 'hidmaestro', version: '2.4.2', arch: 'x64', status: 'needs_install', signatureStatus: 'not_checked', availableSlots: 3, pnpInstancePath: 'HID\\VID_045E', certificate: '-----BEGIN CERTIFICATE-----' } }), false);
  assert.equal(m.record({ event: 'play.device.created', fields: { deviceRef: dev, deviceType: 'gamepad', logicalSlot: 2, backend: 'umdf2', serialNumber: 'SERIAL-ABC123' } }), false);
  assert.equal(m.record({ event: 'play.device.neutralized', fields: { deviceRef: dev, deviceType: 'gamepad', slot: 2, success: true, rawHidReport: 'RAW-SECRET-00' } }), false);
  assert.equal(m.record({ event: 'play.device.watchdog', fields: { deviceRef: dev, generation: 1, elapsedMs: 10, neutralObserved: false } }), false);
  const stopped = await m.stop('user');
  assert.equal(stopped.state, 'ready');
  assert.equal(stopped.complete, true);
  assert.equal(stopped.lastReport.partial, false);
  const [report] = findReports(dir);
  const files = await readZip(await fs.readFile(path.join(dir, 'reports', report)));
  const events = files.get('events/events-0001.jsonl').toString().trim().split('\n').map(JSON.parse);
  const byName = name => events.filter(e => e.event === name);
  for (const name of ['play.backend.probe', 'play.backend.install.transition', 'play.device.created', 'play.device.watchdog', 'play.device.neutralized', 'play.device.host.exit']) {
    const found = byName(name);
    assert.equal(found.length, 1, 'expected one ' + name);
    assert.equal(found[0].schemaVersion, 1);
    assert.equal(found[0].sessionId, started.sessionId);
    assert.equal(found[0].category, 'play/backend');
  }
  assert.equal(byName('play.backend.install.transition')[0].reasonCode, 'DRIVER_INSTALL_DECLINED');
  assert.equal(byName('play.device.watchdog')[0].reasonCode, 'DEVICE_LEASE_EXPIRED');
  assert.equal(byName('play.device.watchdog')[0].fields.neutralObserved, false);
  assert.equal(byName('play.device.neutralized')[0].reasonCode, 'DEVICE_NEUTRAL_TIMEOUT');
  assert.equal(byName('play.device.neutralized')[0].fields.durationMs, 2.1);
  assert.equal(byName('play.device.neutralized')[0].fields.generation, 1);
  assert.match(byName('play.device.neutralized')[0].gameSessionRef, /^sess-[0-9a-f]{12}$/);
  assert.match(byName('play.device.neutralized')[0].grantRef, /^grant-[0-9a-f]{12}$/);
  assert.equal(byName('play.device.host.exit')[0].reasonCode, 'DEVICE_HOST_EXIT');
  assert.equal(byName('play.device.created')[0].fields.logicalSlot, 2);
  assert.equal(byName('play.device.created')[0].fields.xinputIndex, 1);
  const manifest = JSON.parse(files.get('manifest.json').toString());
  assert.equal(manifest.counts.rejectedEvents, 4);
  assert.equal(manifest.counts.events, events.length);
  const everything = Buffer.concat([...files.values()]).toString('utf8');
  assert.doesNotMatch(everything, /VID_045E|BEGIN CERTIFICATE|SERIAL-ABC123|RAW-SECRET-00/);
});

test('zip writer produces a valid archive readable by yauzl and rejects traversal names', async () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926);
  const zip = createZip([
    { name: 'a.txt', data: Buffer.from('hello '.repeat(100)) },
    { name: 'dir/b.json', data: Buffer.from(JSON.stringify({ ok: true })) },
  ]);
  const files = await readZip(zip);
  assert.equal(files.get('a.txt').toString(), 'hello '.repeat(100));
  assert.deepEqual(JSON.parse(files.get('dir/b.json').toString()), { ok: true });
  assert.throws(() => createZip([{ name: '../evil.txt', data: Buffer.from('x') }]));
  assert.throws(() => createZip([{ name: 'C:/evil.txt', data: Buffer.from('x') }]));
});

test('start -> events -> marker -> stop creates a verifiable local ZIP without secrets', async () => {
  const dir = await tempDir();
  const m = managerFor(dir);
  await m.init();
  const started = await m.start();
  assert.equal(started.recording, true);
  assert.match(started.correlationId, /^[a-f0-9]{16}$/);
  assert.equal((await m.start()).sessionId, started.sessionId, 'double start is idempotent');

  assert.equal(m.record({ event: 'app.started', fields: { version: '0.9.1', platform: 'win32', arch: 'x64' } }), true);
  assert.equal(m.record({ event: 'room.state', fields: { state: 'joined', role: 'host', peers: 2 } }), true);
  // Synthetic secrets are rejected by the allowlist and never reach disk.
  const secret = 'SUPERSECRET-192.0.2.77-C:\\Users\\Alice\\private-chat';
  assert.equal(m.record({ event: 'room.state', fields: { state: 'joined', role: 'host', peers: 2, note: secret } }), false);
  assert.equal(m.record({ event: 'chat.message', fields: { text: secret } }), false);
  const marker = await m.marker('INPUT_STOPPED', { note: secret, includeNote: false });
  assert.equal(marker.ok, true);
  assert.equal(marker.noteIncluded, false);
  assert.equal(m.recordMetric('resources', { intervalMs: 1000, memoryMb: 120.5, cpuPct: 3.2, queueLagMs: 1.1, sampleCount: 1 }), true);

  const stopped = await m.stop('user');
  assert.equal(stopped.recording, false);
  assert.equal(stopped.state, 'ready');
  assert.equal(stopped.complete, true);
  assert.equal(stopped.lastReport.partial, false);
  assert.equal((await m.stop('user')).lastReport.name, stopped.lastReport.name, 'double stop is idempotent');
  const reports = findReports(dir);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /^LINK_DIAG_\d{8}_\d{6}_[a-f0-9]{8}\.zip$/);

  const buffer = await fs.readFile(path.join(dir, 'reports', reports[0]));
  const files = await readZip(buffer);
  for (const name of ['README_RU.txt', 'manifest.json', 'summary.json', 'SUMMARY_RU.md', 'checksums.sha256',
    'events/events-0001.jsonl', 'metrics/metrics.jsonl', 'markers.jsonl', 'snapshots/start.json', 'snapshots/end.json']) {
    assert.ok(files.has(name), 'missing ' + name);
  }
  const manifest = JSON.parse(files.get('manifest.json').toString());
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.partial, false);
  assert.equal(manifest.recordingMode, undefined);
  assert.equal(manifest.correlationId, started.correlationId);
  assert.equal(manifest.categories.length, CATEGORIES.length);
  assert.equal(manifest.counts.events >= 4, true);
  assert.equal(manifest.counts.markers, 1);
  assert.equal(manifest.files.every(f => /^[a-z0-9_-]+\.(?:json|txt|md|jsonl)$/i.test(f.path) || f.path.includes('/')), true);
  // Verify every checksum listed in checksums.sha256 and manifest.files.
  const listed = files.get('checksums.sha256').toString().trim().split('\n').map(line => {
    const [sha, ...rest] = line.split('  ');
    return { sha, path: rest.join('  ') };
  });
  assert.equal(listed.length, manifest.files.length);
  for (const item of listed) {
    const data = files.get(item.path);
    assert.ok(data, 'checksummed file missing: ' + item.path);
    assert.equal(crypto.createHash('sha256').update(data).digest('hex'), item.sha, item.path);
  }
  const everything = Buffer.concat([...files.values()]).toString('utf8');
  assert.doesNotMatch(everything, /SUPERSECRET|192\.0\.2\.77|Users\\\\Alice|private-chat/);
  const events = files.get('events/events-0001.jsonl').toString().trim().split('\n').map(JSON.parse);
  const grant = events.find(e => e.event === 'room.state');
  assert.equal(grant.schemaVersion, 1);
  assert.equal(typeof grant.eventId, 'string');
  assert.equal(grant.sessionId, started.sessionId);
  assert.equal(grant.processInstanceId.length, 16);
  for (const e of events) assert.ok(JSON.stringify(e).length <= LIMITS.maxEventBytes);
  const markerRow = JSON.parse(files.get('markers.jsonl').toString().trim());
  assert.equal(markerRow.markerKind, 'INPUT_STOPPED');
  assert.equal(markerRow.userNote, undefined);
  assert.equal('userNote' in markerRow, false);
});

test('user note is included only on explicit opt-in and is marked as untrusted text', async () => {
  const dir = await tempDir();
  const m = managerFor(dir);
  await m.init();
  await m.start();
  await m.marker('OTHER', { note: '  window froze\u0000 after map load  ', includeNote: true });
  await m.stop('user');
  const [report] = findReports(dir);
  const files = await readZip(await fs.readFile(path.join(dir, 'reports', report)));
  const row = JSON.parse(files.get('markers.jsonl').toString().trim());
  assert.equal(row.untrustedUserText, true);
  assert.equal(row.noteIncluded, true);
  assert.equal(row.userNote, 'window froze after map load');
  const events = files.get('events/events-0001.jsonl').toString();
  assert.doesNotMatch(events, /window froze|map load/);
});

test('two PCs can join one report session through a shared correlation ID', async () => {
  const dirA = await tempDir(), dirB = await tempDir();
  const shared = 'abcdef0123456789';
  const a = managerFor(dirA), b = managerFor(dirB);
  await a.init(); await b.init();
  const sa = await a.start({ correlationId: shared });
  const sb = await b.start({ correlationId: shared });
  assert.equal(sa.correlationId, shared);
  assert.equal(sb.correlationId, shared);
  assert.notEqual(sa.sessionId, sb.sessionId, 'sessions stay independent per PC');
  await a.stop('user'); await b.stop('user');
  for (const dir of [dirA, dirB]) {
    const [report] = findReports(dir);
    const files = await readZip(await fs.readFile(path.join(dir, 'reports', report)));
    assert.equal(JSON.parse(files.get('manifest.json').toString()).correlationId, shared);
  }
  const dirC = await tempDir(), c = managerFor(dirC);
  await c.init();
  assert.equal((await c.start()).correlationId.length, 16);
  await c.stop('user');
  assert.equal(await c.start({ correlationId: 'not-valid' }).then(s => s.correlationId.length), 16);
  await c.stop('user');
});

test('crash recovery detects an unfinished session and exports it marked partial', async () => {
  const dir = await tempDir();
  const first = managerFor(dir);
  await first.init();
  await first.start();
  first.record({ event: 'room.state', fields: { state: 'joined', role: 'host' } });
  // Simulate a process kill: flush pending lines and abandon the manager.
  if (first.active) { await first._scheduleFlush(); if (first.flushing) await first.flushing; }
  assert.equal(findReports(dir).length, 0);

  const second = managerFor(dir, { now: () => 1766500100000 });
  await second.init();
  const state = await second.status();
  assert.equal(state.incomplete.length, 1);
  assert.equal(state.recording, false);
  const recovered = await second.recover();
  assert.equal(recovered.state, 'partial');
  assert.equal(recovered.lastReport.partial, true);
  assert.equal(recovered.lastReport.recovered, true);
  const reports = findReports(dir);
  assert.equal(reports.length, 1);
  assert.match(reports[0], /_RECOVERED_PARTIAL\.zip$/);
  const files = await readZip(await fs.readFile(path.join(dir, 'reports', reports[0])));
  const manifest = JSON.parse(files.get('manifest.json').toString());
  assert.equal(manifest.partial, true);
  assert.equal(manifest.recovered, true);
  assert.equal(manifest.complete, false);
  assert.equal(manifest.stopReason, 'recovered');
  const events = files.get('events/events-0001.jsonl').toString();
  assert.match(events, /diagnostics\.recovered/);
  const exported = await second.exportLatest();
  assert.equal(exported.ok, true);
  assert.ok(fsSync.existsSync(path.join(dir, 'reports', exported.name)));
});

test('bounded queue records dropped events and produces a partial report instead of unbounded memory', async () => {
  const dir = await tempDir();
  const m = managerFor(dir, { limits: { queueEvents: 16, maxSessionBytes: 1024 * 1024 } });
  await m.init();
  await m.start();
  // Synchronous burst beats the async writer and exceeds the queue cap.
  for (let i = 0; i < 500; i++) m.record({ event: 'ui.action', fields: { action: 'diagnostics.marker', result: 'ok' } });
  const stopped = await m.stop('user');
  assert.equal(stopped.droppedEventCount > 0, true);
  assert.equal(stopped.state, 'partial');
  assert.equal(stopped.lastReport.partial, true);
  const [report] = findReports(dir);
  const files = await readZip(await fs.readFile(path.join(dir, 'reports', report)));
  const manifest = JSON.parse(files.get('manifest.json').toString());
  assert.equal(manifest.partial, true);
  assert.equal(manifest.truncated, true);
  assert.equal(manifest.counts.droppedEvents > 0, true);
  assert.equal(manifest.complete, false);
});

test('session size limit stops recording gracefully with a partial archive', async () => {
  const dir = await tempDir();
  const m = managerFor(dir, { limits: { maxSessionBytes: 64 * 1024, segmentBytes: 16 * 1024 } });
  await m.init();
  await m.start();
  for (let i = 0; i < 6000; i++) m.record({ event: 'ui.action', fields: { action: 'diagnostics.marker', result: 'ok' } });
  // Size limit schedules stop asynchronously; wait until it finishes.
  for (let i = 0; i < 100 && m.state === 'recording'; i++) await new Promise(r => setTimeout(r, 10));
  if (m.state === 'recording') await m.stop('user');
  const state = await m.status();
  assert.equal(state.state, 'partial');
  assert.equal(state.lastReport.partial, true);
  const [report] = findReports(dir);
  const files = await readZip(await fs.readFile(path.join(dir, 'reports', report)));
  const manifest = JSON.parse(files.get('manifest.json').toString());
  assert.equal(manifest.stopReason, 'size_limit');
  assert.equal(manifest.complete, false);
  const segments = [...files.keys()].filter(n => /^events\/events-\d{4}\.jsonl$/.test(n));
  assert.equal(segments.length > 1, true);
});

test('retention prunes old sessions but never deletes explicit reports, and delete removes only completed data', async () => {
  const dir = await tempDir();
  let clock = 1766500000000;
  const m = managerFor(dir, { limits: { maxCompletedSessions: 2 }, now: () => clock });
  await m.init();
  for (let i = 0; i < 4; i++) {
    await m.start();
    m.record({ event: 'room.state', fields: { state: 'closed', role: 'none' } });
    await m.stop('user');
    clock += 1000;
  }
  assert.equal(findReports(dir).length, 4, 'reports are kept until explicit deletion');
  const sessions = await fs.readdir(path.join(dir, 'sessions'));
  assert.equal(sessions.length <= 2, true);

  // Active session must survive delete.
  await m.start();
  const active = (await m.status()).sessionId;
  const deleted = await m.deleteRecordings();
  assert.equal(deleted.ok, true);
  assert.equal(deleted.reports, 4);
  assert.equal(findReports(dir).length, 0);
  const remaining = await fs.readdir(path.join(dir, 'sessions'));
  assert.deepEqual(remaining, [active]);
  assert.equal((await m.status()).recording, true);
  await m.stop('user');
});

test('exportLatest re-exports a completed session without starting a new recording', async () => {
  const dir = await tempDir();
  const m = managerFor(dir);
  await m.init();
  await m.start();
  await m.stop('user');
  const before = findReports(dir);
  const exported = await m.exportLatest();
  assert.equal(exported.ok, true);
  assert.equal(exported.name, before[0]);
  const files = await readZip(await fs.readFile(path.join(dir, 'reports', exported.name)));
  assert.ok(files.has('manifest.json'));
  await m.start();
  await assert.rejects(() => m.exportLatest(), /RECORDING_ACTIVE/);
  await m.stop('user');
});

test('IPC command surface rejects unknown options and paths, and delete requires confirmation', async () => {
  const dir = await tempDir();
  const opened = [];
  const service = createDiagnostics({
    directory: dir, appInfo: { version: '0.9.1', platform: 'win32', arch: 'x64' },
    openFolder: async folder => { opened.push(folder); return ''; },
    confirmDelete: async () => false,
  });
  await service.init();
  assert.equal((await service.command({ op: 'status' })).ok, true);
  await assert.rejects(() => service.command({ op: 'open-folder', path: 'C:\\Windows' }), /INVALID_COMMAND/);
  await assert.rejects(() => service.command({ op: 'nope' }), /INVALID_COMMAND/);
  await assert.rejects(() => service.command({ op: 'marker', markerKind: 'OTHER' }), /NOT_RECORDING/);
  await service.command({ op: 'open-folder' });
  assert.deepEqual(opened, [dir]);
  const started = await service.command({ op: 'start', correlationId: '0123456789abcdef' });
  assert.equal(started.status.recording, true);
  assert.equal(started.status.correlationId, '0123456789abcdef');
  await assert.rejects(() => service.command({ op: 'marker', markerKind: 'UNKNOWN' }), /INVALID_MARKER/);
  const marked = await service.command({ op: 'marker', markerKind: 'AUDIO_ISSUE', note: 'x', includeNote: false });
  assert.equal(marked.ok, true);
  const stopped = await service.command({ op: 'stop' });
  assert.equal(stopped.status.state, 'ready');
  const deleteResult = await service.command({ op: 'delete' });
  assert.equal(deleteResult.cancelled, true);
  assert.equal(findReports(dir).length, 1);
  assert.equal((await service.command({ op: 'export' })).report.ok, true);
  await assert.rejects(() => service.command({ op: 'start', correlationId: 'bad id' }), /INVALID_CORRELATION_ID/);
});

test('RP-07 PlaySession diagnostics: session transition is recorded, legacy peer refusal emits a safe update notice and no fake grant/device events', async () => {
  const events = [];
  let time = 10;
  const hostRoute = { room: {}, wire: {}, link: {}, role: 'host' };
  const guestRoute = { room: {}, wire: {}, link: {}, role: 'guest' };
  const out = [];
  const diag = side => (kind, data) => events.push({ side, kind, ...data });
  const host = new PlaySession({ now: () => time, route: () => hostRoute, changed: () => {}, diag: diag('host'),
    send: (peer, channel, raw, fast) => { out.push({ to: 'guest', raw }); return true; } });
  const guest = new PlaySession({ now: () => time, route: () => guestRoute, focused: () => true, changed: () => {}, diag: diag('guest'),
    send: (peer, channel, raw) => { out.push({ to: 'host', raw }); return true; } });
  host.bind('friend', 'h'); guest.bind('creator', 'g'); host.select({ window: 1 });
  assert.ok(events.some(e => e.kind === 'session' && e.from === 'idle' && e.to === 'active'));
  // Legacy v1 offer/actions is rejected without grant/device diagnostics.
  const grant = '11111111-1111-4111-8111-111111111111';
  const legacy = JSON.stringify({ v: 1, op: 'offer', grant, mode: 'actions', slot: 2 });
  guest.receive('creator', 'g', legacy, false);
  assert.equal(out.length, 2);
  assert.ok(out.every(p => JSON.parse(p.raw).op === 'ended' || JSON.parse(p.raw).op === 'stop'));
  const refusal = events.find(e => e.side === 'guest' && e.kind === 'legacy');
  assert.deepEqual({ op: refusal.op, mode: refusal.mode }, { op: 'offer', mode: 'update_required' });
  assert.equal(events.some(e => e.kind === 'grant' || e.kind === 'device'), false, 'no legacy grant/device lifecycle is emitted');
  // Real new-model diagnostics remain in the coordinator/model layer (checked in play-state-machines),
  // and the diagnostics manager never writes raw legacy frames.
  assert.equal(JSON.stringify(events).includes('state'), false);
  // Guest self-offer hint is not a grant either.
  assert.equal(guest.ask(), true);
  host.receive('friend', 'h', out.at(-1).raw, false);
  assert.equal(host.peers.get('friend').grant, null);
});
