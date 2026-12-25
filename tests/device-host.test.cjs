'use strict';

// RP-03 — DeviceHost protocol, Node client/backend, watchdog/emergency и
// интеграция с моделью. L0/mock: реальный драйвер/HMContext не запускаются.
// Интеграционные тесты с собранным C# DeviceHost в temp выполняются, если
// бинарник доступен; иначе используются fake-peer тесты протокола.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {EventEmitter} = require('node:events');
const {spawn, spawnSync} = require('node:child_process');
const {
  PROTOCOL_VERSION, MAX_FRAME_BYTES, DEFAULT_LEASE_MS, HOST_ERROR_CODES,
  validateHostRequest, validateHostReply, validateWatchdogEvent,
  MockDeviceHost, DeviceHostModelBackend, DeviceHostClient, HidMaestroBackend, launchSpec,
  ShadowDeviceBackend, DeviceHostSupervisor, statusUi,
} = require('../src/play/device-host.cjs');
const {
  PlayCoordinator, ManualClock, neutralSnapshot,
  DeviceManager, MockDeviceBackend,
} = require('../src/play/model/index.cjs');

const SESSION = {sessionRef: 'sess-1', hostEpoch: 1};

function resolveTempHost() {
  const temp = os.tmpdir();
  const dotnet = process.env.CRAFTCODE_DOTNET || path.join(temp, 'opencode', 'dotnet10', 'dotnet.exe');
  const dll = process.env.CRAFTCODE_DEVICEHOST_DLL || path.join(temp, 'opencode', 'devicehost-out', 'CraftCodeLink.DeviceHost.dll');
  if (fs.existsSync(dotnet) && fs.existsSync(dll)) return {dotnet, dll};
  return null;
}
const tempHost = resolveTempHost();
const skipNoBinary = tempHost ? false : 'DeviceHost binary not built in temp (L0 fake-peer tests still run)';

function req(peer, id, op, fields = {}) {
  return JSON.parse(peer.handleLine(JSON.stringify({v: PROTOCOL_VERSION, id, op, ...fields})));
}
function createFields(overrides = {}) {
  return {
    sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch, ownerGeneration: 1, leaseId: 'create-1',
    logicalSlot: 1, type: 'gamepad', profile: 'xbox-360-wired', identityKey: 'link-id-1',
    ...overrides,
  };
}
function createPeerDevice(peer, overrides = {}) {
  const res = req(peer, 'c' + Math.random().toString(36).slice(2, 8), 'createDevice', createFields(overrides));
  assert.equal(res.ok, true, `create failed: ${JSON.stringify(res)}`);
  return res;
}
function applyFields(handle, token, report, overrides = {}) {
  return {
    handle, token, sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch,
    ownerGeneration: 1, leaseId: 'lease-1', type: 'gamepad', logicalSlot: 1, report, ...overrides,
  };
}
function withSession(handle, token, overrides = {}) {
  return {handle, token, sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch, ...overrides};
}
function padReport(overrides = {}) {
  const report = {type: 'gamepad', buttons: Array(16).fill(0), axes: [0, 0, 0, 0], triggers: [0, 0], ...overrides};
  return report;
}
function keyboardReport(keys = ['KeyA'], modifiers = 0) {
  return {type: 'keyboard', keys: [...keys], modifiers};
}
function mouseReport(overrides = {}) {
  return {type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: 0, ...overrides};
}
function modelPadReport() {
  return neutralSnapshot('pad');
}
function timeoutAfter(ms, message) {
  return new Promise((_, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    if (timer.unref) timer.unref();
  });
}
async function waitFor(predicate, timeoutMs = 600) {
  const started = Date.now();
  while (Date.now() - started <= timeoutMs) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return null;
}

// ---------------------------------------------------------------- fake spawn

function makeFakeSpawn(handler) {
  const children = [];
  const spawnFn = (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.stdin.destroyed = false;
    child.exitCode = null;
    child.pid = 4242;
    child.killCount = 0;
    child.killed = false;
    child.kill = () => {
      child.killCount += 1;
      child.killed = true;
      if (child.exitCode === null) {
        child.exitCode = 1;
        queueMicrotask(() => {
          child.emit('exit', 1, 'SIGTERM');
          child.emit('close', 1, 'SIGTERM');
        });
      }
    };
    child.stdin.write = data => {
      handler.write(String(data), child);
      return true;
    };
    child.stdin.end = () => {
      if (typeof handler.end === 'function') handler.end(child);
    };
    child.stdin.destroy = () => { child.stdin.destroyed = true; };
    const record = {child, command, args, options};
    children.push(record);
    handler.onSpawn?.(child, record);
    return child;
  };
  return {spawnFn, children};
}

function emitFrame(child, frame) {
  if (child.exitCode !== null) return;
  child.stdout.emit('data', Buffer.from(frame.endsWith('\n') ? frame : frame + '\n'));
}

function normalHandler(peer, options = {}) {
  return {
    mode: 'normal',
    hold: false,
    held: [],
    end(child) {
      if (child.exitCode === null) {
        child.exitCode = 0;
        queueMicrotask(() => { child.emit('exit', 0, null); child.emit('close', 0, null); });
      }
    },
    write(data, child) {
      for (const line of data.split('\n')) {
        if (!line) continue;
        if (this.hold) { this.held.push(line); continue; }
        if (this.mode === 'silent') continue;
        if (this.mode === 'exit') {
          child.exitCode = 7;
          queueMicrotask(() => { child.emit('exit', 7, null); child.emit('close', 7, null); });
          return;
        }
        const reply = peer.handleLine(line);
        if (this.mode === 'stale-id') {
          const obj = JSON.parse(reply);
          obj.id = 'c999';
          queueMicrotask(() => emitFrame(child, JSON.stringify(obj)));
        } else if (this.mode === 'malformed') {
          queueMicrotask(() => emitFrame(child, '{broken json'));
        } else if (this.mode === 'oversize') {
          queueMicrotask(() => emitFrame(child, 'x'.repeat(MAX_FRAME_BYTES + 32)));
        } else if (this.mode === 'extra-field') {
          const obj = JSON.parse(reply);
          obj.evil = true;
          queueMicrotask(() => emitFrame(child, JSON.stringify(obj)));
        } else if (options.chunked) {
          queueMicrotask(() => {
            for (let i = 0; i < reply.length; i += 7) {
              child.stdout.emit('data', Buffer.from(reply.slice(i, i + 7)));
            }
          });
        } else {
          queueMicrotask(() => emitFrame(child, reply));
        }
      }
    },
  };
}

// ----------------------------------------------------------- raw peer tests

test('RP-03: mock DeviceHost lifecycle create neutral -> apply -> neutralize(identity) -> reapply -> destroy', () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const created = createPeerDevice(peer);
  assert.match(created.handle, /^vh-[a-f0-9]{32}$/);
  assert.match(created.token, /^vt-[a-f0-9]{64}$/);
  assert.match(created.identityToken, /^vi-[a-f0-9]{32}$/);
  assert.equal(created.state, 'neutral');
  assert.equal(created.xinputIndex, 1);

  const st0 = req(peer, 's1', 'getDeviceState', withSession(created.handle, created.token));
  assert.equal(st0.ok, true);
  assert.equal(st0.device.state, 'neutral');
  assert.equal(st0.device.armed, false);
  assert.equal(st0.device.leaseId, null);

  const applied = req(peer, 'a1', 'applyInput', applyFields(created.handle, created.token, padReport({buttons: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], axes: [0.25, 0, 0, 0]}), {leaseId: 'lease-1'}));
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(applied.state, 'active');
  assert.equal(applied.appliedCount, 1);

  const neutral = req(peer, 'n1', 'neutralizeInput', withSession(created.handle, created.token));
  assert.equal(neutral.ok, true);
  assert.equal(neutral.state, 'neutral');
  assert.equal(neutral.neutralized, true);
  assert.equal(neutral.unchanged, false);

  const st1 = req(peer, 's2', 'getDeviceState', withSession(created.handle, created.token));
  assert.equal(st1.device.state, 'neutral');
  assert.equal(st1.device.identityToken, created.identityToken);
  assert.equal(st1.device.handle, created.handle);
  assert.equal(st1.device.leaseId, null);

  // Old lease replay after neutralize is fenced; new lease preserves identity.
  const replay = req(peer, 'a2', 'applyInput', applyFields(created.handle, created.token, padReport(), {leaseId: 'lease-1'}));
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'STALE_GENERATION');
  assert.equal(replay.detail, 'LEASE_REPLAY');
  const reapply = req(peer, 'a3', 'applyInput', applyFields(created.handle, created.token, padReport({axes: [0, 0.5, 0, 0]}), {leaseId: 'lease-2'}));
  assert.equal(reapply.ok, true);
  assert.equal(reapply.appliedCount, 2);

  // New owner generation for regrant.
  assert.equal(req(peer, 'n2', 'neutralizeInput', withSession(created.handle, created.token)).ok, true);
  const regrant = req(peer, 'a4', 'applyInput', applyFields(created.handle, created.token, padReport(), {ownerGeneration: 2, leaseId: 'lease-3'}));
  assert.equal(regrant.ok, true);
  assert.equal(regrant.appliedCount, 3);

  const destroyed = req(peer, 'd1', 'destroyDevice', withSession(created.handle, created.token));
  assert.equal(destroyed.ok, true);
  assert.equal(destroyed.state, 'Absent');
  assert.equal(destroyed.neutralObserved, true);
  assert.equal(req(peer, 's3', 'getDeviceState', withSession(created.handle, created.token)).code, 'NOT_FOUND');
  assert.equal(req(peer, 'd2', 'destroyDevice', withSession(created.handle, created.token)).code, 'NOT_FOUND');

  const recreated = req(peer, 'c2', 'createDevice', createFields({leaseId: 'create-2'}));
  assert.equal(recreated.ok, true);
  assert.notEqual(recreated.handle, created.handle);
  assert.notEqual(recreated.token, created.token);
  assert.equal(recreated.identityToken, created.identityToken);
  assert.equal(recreated.xinputIndex, 1);
  const stats = peer.stats();
  assert.equal(stats.created, 2);
  assert.equal(stats.destroyed, 1);
  assert.equal(stats.applied, 3);
});

test('RP-03: протокол/валидация отвергает unknown op/field, malformed, oversize, чужой token, stale fencing, профили и отчёты', () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});

  const rawUnknownOp = JSON.parse(peer.handleLine('{"v":1,"id":"r1","op":"exec"}'));
  assert.equal(rawUnknownOp.code, 'UNSUPPORTED');
  assert.equal(rawUnknownOp.detail, 'OP');
  const malformed = JSON.parse(peer.handleLine('{not json'));
  assert.equal(malformed.code, 'INVALID_ARGUMENT');
  assert.equal(malformed.detail, 'FRAME');
  assert.equal(malformed.id, null);
  const oversize = JSON.parse(peer.handleLine('{"v":1,"id":"r2","op":"hello","x":"' + 'a'.repeat(8300) + '"}'));
  assert.equal(oversize.code, 'FRAME_TOO_LARGE');
  assert.equal(oversize.id, null);

  const unknownField = JSON.parse(peer.handleLine(JSON.stringify({
    v: 1, id: 'r3', op: 'createDevice', ...createFields(), command: 'calc', path: 'C:\\Windows\\System32\\cmd.exe',
  })));
  assert.equal(unknownField.code, 'INVALID_ARGUMENT');
  assert.equal(unknownField.detail, 'FIELD');

  const badVersion = JSON.parse(peer.handleLine(JSON.stringify({v: 2, id: 'r4', op: 'hello'})));
  assert.equal(badVersion.detail, 'VERSION');
  const badProfile = req(peer, 'r5', 'createDevice', createFields({profile: 'xbox-360-alt'}));
  assert.equal(badProfile.code, 'UNSUPPORTED');
  assert.equal(badProfile.detail, 'PROFILE');
  const badType = req(peer, 'r6', 'createDevice', createFields({type: 'pad'}));
  assert.equal(badType.code, 'INVALID_ARGUMENT');
  assert.equal(badType.detail, 'TYPE');
  const badSlot = req(peer, 'r7', 'createDevice', createFields({logicalSlot: 9}));
  assert.equal(badSlot.code, 'INVALID_ARGUMENT');
  assert.equal(badSlot.detail, 'LOGICAL_SLOT');
  const badIdentity = req(peer, 'r8', 'createDevice', createFields({identityKey: 'bad key!'}));
  assert.equal(badIdentity.code, 'INVALID_ARGUMENT');
  assert.equal(badIdentity.detail, 'IDENTITY_KEY');
  assert.equal(peer.stats().created, 0);

  // Strict request validator also refuses raw report/path/command-like fields.
  assert.equal(validateHostRequest({v: 1, id: 'x', op: 'createDevice', ...createFields(), hwnd: 1}).ok, false);
  const badReportField = validateHostRequest({v: 1, id: 'x', op: 'applyInput', ...applyFields('vh-' + '0'.repeat(32), 'vt-' + '0'.repeat(64), {...padReport(), descriptor: '05 01'})});
  assert.equal(badReportField.ok, false);
  assert.equal(badReportField.detail, 'REPORT_FIELD');

  const created = createPeerDevice(peer);
  const h = created.handle, t = created.token;
  const wrongToken = req(peer, 'a1', 'applyInput', applyFields(h, 'vt-' + '0'.repeat(64), padReport()));
  assert.equal(wrongToken.code, 'NOT_AUTHORIZED');
  assert.equal(wrongToken.detail, 'TOKEN');
  const wrongSession = req(peer, 'a2', 'applyInput', applyFields(h, t, padReport(), {sessionRef: 'sess-2'}));
  assert.equal(wrongSession.code, 'STALE_SESSION');
  const wrongEpoch = req(peer, 'a3', 'applyInput', applyFields(h, t, padReport(), {hostEpoch: 2}));
  assert.equal(wrongEpoch.code, 'STALE_EPOCH');
  const wrongType = req(peer, 'a4', 'applyInput', applyFields(h, t, padReport(), {type: 'keyboard', report: keyboardReport()}));
  assert.equal(wrongType.code, 'INVALID_ARGUMENT');
  assert.equal(wrongType.detail, 'TYPE');
  const wrongSlot = req(peer, 'a5', 'applyInput', applyFields(h, t, padReport(), {logicalSlot: 2}));
  assert.equal(wrongSlot.detail, 'LOGICAL_SLOT');

  assert.equal(req(peer, 'a6', 'applyInput', applyFields(h, t, padReport(), {ownerGeneration: 2, leaseId: 'lease-a'})).ok, true);
  const staleLease = req(peer, 'a7', 'applyInput', applyFields(h, t, padReport(), {ownerGeneration: 2, leaseId: 'lease-b'}));
  assert.equal(staleLease.code, 'STALE_GENERATION');
  assert.equal(staleLease.detail, 'LEASE');
  const oldGen = req(peer, 'a8', 'applyInput', applyFields(h, t, padReport(), {ownerGeneration: 1, leaseId: 'lease-c'}));
  assert.equal(oldGen.code, 'STALE_GENERATION');
  assert.equal(req(peer, 'n1', 'neutralizeInput', withSession(h, t)).ok, true);
  const older = req(peer, 'a9', 'applyInput', applyFields(h, t, padReport(), {ownerGeneration: 1, leaseId: 'lease-d'}));
  assert.equal(older.code, 'STALE_GENERATION');
  assert.equal(older.detail, 'OWNER_GENERATION');

  // Report validation.
  const invalidReports = [
    [padReport({buttons: Array(15).fill(0)}), 'REPORT_BUTTONS'],
    [padReport({buttons: [2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]}), 'REPORT_BUTTONS'],
    [padReport({axes: [1.5, 0, 0, 0]}), 'REPORT_AXES'],
    [padReport({triggers: [-0.1, 0]}), 'REPORT_TRIGGERS'],
    [{...padReport(), rawReport: '00ff'}, 'REPORT_FIELD'],
    [keyboardReport(['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG']), 'REPORT_TYPE'],
    [mouseReport({buttons: 32}), 'REPORT_TYPE'],
  ];
  for (const [report, detail] of invalidReports) {
    const res = req(peer, 'ir', 'applyInput', applyFields(h, t, report, {ownerGeneration: 3, leaseId: 'lease-ir'}));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_ARGUMENT');
    assert.equal(res.detail, detail);
  }
  const kb = createPeerDevice(peer, {logicalSlot: 2, type: 'keyboard', profile: 'keychron-q6', identityKey: 'kb-1'});
  for (const [report, detail] of [
    [keyboardReport(['KeyA', 'KeyB', 'KeyC', 'KeyD', 'KeyE', 'KeyF', 'KeyG']), 'REPORT_KEYS'],
    [keyboardReport(['KeyA', 'KeyA']), 'REPORT_KEYS'],
    [keyboardReport(['Key A']), 'REPORT_KEYS'],
    [keyboardReport(['F9'], 0x01 | 0x02), 'RESERVED_HOTKEY'],
    [keyboardReport(['KeyA'], 256), 'REPORT_MODIFIERS'],
  ]) {
    const res = req(peer, 'kr', 'applyInput', applyFields(kb.handle, kb.token, report, {type: 'keyboard', logicalSlot: 2}));
    assert.equal(res.ok, false);
    assert.equal(res.detail, detail);
  }
  const st = req(peer, 'st', 'getDeviceState', withSession(kb.handle, kb.token));
  assert.equal(st.device.state, 'neutral');
  assert.equal(req(peer, 'kv', 'applyInput', applyFields(kb.handle, kb.token, keyboardReport(['KeyA', 'F9'], 0), {type: 'keyboard', logicalSlot: 2})).ok, true);
});

test('RP-03: watchdog по lease нейтрализует устройство и запрещает replay старого lease', () => {
  let now = 1000;
  const peer = new MockDeviceHost({leaseMs: 400, now: () => now});
  const created = createPeerDevice(peer);
  const h = created.handle, t = created.token;
  assert.equal(req(peer, 'a1', 'applyInput', applyFields(h, t, padReport(), {leaseId: 'wd-lease'})).ok, true);
  assert.equal(peer.tick().length, 0);
  now = 1399;
  assert.equal(peer.tick().length, 0);
  assert.equal(req(peer, 's1', 'getDeviceState', withSession(h, t)).device.state, 'active');
  now = 1400;
  const events = peer.tick();
  assert.equal(events.length, 1);
  assert.equal(validateWatchdogEvent(events[0]), true);
  const data = events[0].data;
  assert.equal(data.reason, 'DEVICE_LEASE_EXPIRED');
  assert.equal(data.leaseMs, 400);
  assert.equal(data.atMs, 1400);
  assert.equal(data.overdueMs, 0);
  assert.equal(data.neutralObserved, true);
  assert.equal(data.devices.length, 1);
  assert.equal(data.devices[0].handle, h);
  assert.equal(data.devices[0].neutralObserved, true);
  assert.equal(req(peer, 's2', 'getDeviceState', withSession(h, t)).device.state, 'neutral');
  assert.equal(peer.tick().length, 0);
  const replay = req(peer, 'a2', 'applyInput', applyFields(h, t, padReport(), {leaseId: 'wd-lease'}));
  assert.equal(replay.code, 'STALE_GENERATION');
  assert.equal(req(peer, 'a3', 'applyInput', applyFields(h, t, padReport(), {leaseId: 'wd-lease-2'})).ok, true);
  const health = req(peer, 'h1', 'healthCheck');
  assert.equal(health.watchdog.count, 1);
  assert.equal(health.watchdog.lastAtMs, 1400);
  assert.equal(health.watchdog.lastOverdueMs, 0);
});

test('RP-03 A16: apply после deadline без предварительного tick → EXPIRED, устройство neutral, ввод не применён', () => {
  let now = 1000;
  const peer = new MockDeviceHost({leaseMs: 400, now: () => now});
  const created = createPeerDevice(peer);
  const h = created.handle, t = created.token;
  assert.equal(req(peer, 'a1', 'applyInput', applyFields(h, t, padReport({axes: [0.5, 0, 0, 0]}), {leaseId: 'lazy-1'})).ok, true);
  assert.equal(peer.stats().applied, 1);
  assert.equal(peer.stats().watchdog, 0);
  now = 1399;
  assert.equal(req(peer, 's0', 'getDeviceState', withSession(h, t)).device.state, 'active');
  now = 1400; // exact deadline, no prior tick()
  const late = req(peer, 'a2', 'applyInput', applyFields(h, t, padReport({axes: [0.9, 0, 0, 0]}), {leaseId: 'lazy-2'}));
  assert.equal(late.ok, false);
  assert.equal(late.code, 'EXPIRED');
  assert.equal(late.detail, 'DEVICE_LEASE_EXPIRED');
  assert.equal(late.reason, 'DEVICE_LEASE_EXPIRED');
  assert.equal(late.state, 'neutral');
  assert.equal(late.neutralObserved, true);
  assert.equal(validateHostReply({op: 'applyInput', id: 'a2'}, late).ok, true, 'typed EXPIRED reply is protocol-valid');
  assert.equal(peer.stats().applied, 1, 'expired input was not applied');
  assert.equal(peer.stats().neutralized, 1);
  assert.equal(peer.stats().watchdog, 1, 'lazy expiry updated watchdog stats');
  assert.equal(peer.devices.get(h).appliedCount, 1);
  assert.equal(peer.devices.get(h).state, 'neutral');
  assert.equal(peer.tick().length, 0, 'deadline accounted exactly once');
  assert.equal(req(peer, 's1', 'getDeviceState', withSession(h, t)).device.state, 'neutral');
  const health = req(peer, 'h1', 'healthCheck');
  assert.equal(health.watchdog.count, 1);
  assert.equal(health.watchdog.lastAtMs, 1400);
  // Replay of the old lease after expiry is stale, not applied.
  const replay = req(peer, 'a3', 'applyInput', applyFields(h, t, padReport(), {leaseId: 'lazy-1'}));
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'STALE_GENERATION');
  assert.equal(replay.detail, 'LEASE_REPLAY');
  // A fresh lease works after the device was neutralized.
  const fresh = req(peer, 'a4', 'applyInput', applyFields(h, t, padReport(), {leaseId: 'lazy-3'}));
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  assert.equal(fresh.appliedCount, 2);
});

test('RP-03: emergencyStop(latch/clear) и shutdown(EOF) нейтрализуют все owned-устройства; destroy только своим', () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const pad = createPeerDevice(peer);
  const kb = createPeerDevice(peer, {logicalSlot: 2, type: 'keyboard', profile: 'keychron-q6', identityKey: 'kb-1'});
  assert.equal(req(peer, 'a1', 'applyInput', applyFields(pad.handle, pad.token, padReport(), {leaseId: 'em-1'})).ok, true);
  assert.equal(req(peer, 'a2', 'applyInput', applyFields(kb.handle, kb.token, keyboardReport(['KeyA']), {type: 'keyboard', logicalSlot: 2, leaseId: 'em-2'})).ok, true);

  const emergency = req(peer, 'e1', 'emergencyStop');
  assert.equal(emergency.ok, true);
  assert.equal(emergency.emergency, true);
  assert.equal(emergency.cleared, false);
  assert.equal(emergency.neutralizedCount, 2);
  assert.equal(emergency.neutralObserved, true);
  assert.equal(emergency.devices.length, 2);
  assert.equal(req(peer, 's1', 'getDeviceState', withSession(pad.handle, pad.token)).device.state, 'neutral');
  assert.equal(req(peer, 's2', 'getDeviceState', withSession(kb.handle, kb.token)).device.state, 'neutral');

  const blockedApply = req(peer, 'a3', 'applyInput', applyFields(pad.handle, pad.token, padReport(), {leaseId: 'em-3'}));
  assert.equal(blockedApply.code, 'INVALID_STATE');
  assert.equal(blockedApply.detail, 'EMERGENCY_STOP');
  const blockedCreate = req(peer, 'c2', 'createDevice', createFields({logicalSlot: 3, type: 'mouse', profile: 'logitech-g502-hero', identityKey: 'm-1'}));
  assert.equal(blockedCreate.code, 'INVALID_STATE');
  assert.equal(blockedCreate.detail, 'EMERGENCY_STOP');

  const cleared = req(peer, 'e2', 'emergencyStop', {clear: true});
  assert.equal(cleared.ok, true);
  assert.equal(cleared.emergency, false);
  assert.equal(cleared.cleared, true);
  assert.equal(cleared.neutralizedCount, 0);
  assert.equal(req(peer, 'a4', 'applyInput', applyFields(pad.handle, pad.token, padReport(), {leaseId: 'em-4'})).ok, true);

  // Destroy of another device must not touch the pad.
  const destroyed = req(peer, 'd1', 'destroyDevice', withSession(kb.handle, kb.token));
  assert.equal(destroyed.ok, true);
  assert.equal(req(peer, 's3', 'getDeviceState', withSession(pad.handle, pad.token)).device.state, 'active');

  // EOF/shutdown neutralizes the remaining active device.
  assert.equal(peer.shutdown('EOF'), 1);
  assert.equal(req(peer, 's4', 'getDeviceState', withSession(pad.handle, pad.token)).device.state, 'neutral');
  assert.equal(peer.shutdown('EOF'), 0);
});

test('RP-03: ошибки backend типизированы, применяют neutralization и ведут к fault/recovery', () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  peer.injectFault(null, 'create');
  const createFail = req(peer, 'c1', 'createDevice', createFields());
  assert.equal(createFail.code, 'BACKEND_ERROR');
  assert.equal(createFail.detail, 'CREATE_FAILED');
  assert.equal(peer.stats().devices, 0);
  peer.clearFaults();

  const kb = createPeerDevice(peer, {logicalSlot: 2, type: 'keyboard', profile: 'keychron-q6', identityKey: 'fault-kb'});
  peer.injectFault(kb.handle, 'apply');
  const applyFail = req(peer, 'a1', 'applyInput', applyFields(kb.handle, kb.token, keyboardReport(['KeyA']), {type: 'keyboard', logicalSlot: 2, leaseId: 'f1'}));
  assert.equal(applyFail.code, 'BACKEND_ERROR');
  assert.equal(applyFail.detail, 'APPLY_FAILED');
  assert.equal(applyFail.reason, 'BACKEND_ERROR');
  assert.equal(applyFail.neutralObserved, true);
  assert.equal(applyFail.state, 'neutral');
  assert.equal(req(peer, 's1', 'getDeviceState', withSession(kb.handle, kb.token)).device.state, 'neutral');
  peer.clearFaults(kb.handle);
  assert.equal(req(peer, 'a2', 'applyInput', applyFields(kb.handle, kb.token, keyboardReport(['KeyA']), {type: 'keyboard', logicalSlot: 2, leaseId: 'f2'})).ok, true);

  // Apply failure while neutralize also fails -> fault (fail closed).
  const pad = createPeerDevice(peer, {logicalSlot: 1, type: 'gamepad', profile: 'xbox-360-wired', identityKey: 'fault-pad'});
  peer.injectFault(pad.handle, 'apply');
  peer.injectFault(pad.handle, 'neutralize');
  const applyFault = req(peer, 'a3', 'applyInput', applyFields(pad.handle, pad.token, padReport(), {leaseId: 'f3'}));
  assert.equal(applyFault.code, 'BACKEND_ERROR');
  assert.equal(applyFault.neutralObserved, false);
  assert.equal(applyFault.state, 'fault');
  assert.equal(req(peer, 's2', 'getDeviceState', withSession(pad.handle, pad.token)).device.state, 'fault');
  peer.clearFaults(pad.handle);
  assert.equal(req(peer, 'n1', 'neutralizeInput', withSession(pad.handle, pad.token)).ok, true);
  assert.equal(req(peer, 's3', 'getDeviceState', withSession(pad.handle, pad.token)).device.state, 'neutral');

  peer.injectFault(pad.handle, 'destroy');
  const destroyFail = req(peer, 'd1', 'destroyDevice', withSession(pad.handle, pad.token));
  assert.equal(destroyFail.code, 'BACKEND_ERROR');
  assert.equal(destroyFail.detail, 'DESTROY_FAILED');
  assert.equal(destroyFail.state, 'fault');
  peer.clearFaults(pad.handle);
  assert.equal(req(peer, 'd2', 'destroyDevice', withSession(pad.handle, pad.token)).ok, true);
});

test('RP-03: слоты 1..8, allowlist профилей и XInput capacity 0..3 (physical 0 + 3 virtual)', () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  assert.equal(req(peer, 'p0', 'createDevice', createFields({profile: 'xbox-360-alt'})).code, 'UNSUPPORTED');
  assert.equal(req(peer, 'p1', 'createDevice', createFields({type: 'keyboard', profile: 'xbox-360-wired'})).code, 'UNSUPPORTED');
  assert.equal(req(peer, 'p2', 'createDevice', createFields({logicalSlot: 0})).detail, 'LOGICAL_SLOT');

  const pads = [1, 2, 3].map(slot => createPeerDevice(peer, {logicalSlot: slot, identityKey: 'pad-' + slot}));
  assert.deepEqual(pads.map(p => p.xinputIndex), [1, 2, 3]);
  const fourth = req(peer, 'p3', 'createDevice', createFields({logicalSlot: 4, identityKey: 'pad-4'}));
  assert.equal(fourth.code, 'NO_SLOT');
  assert.equal(fourth.detail, 'NO_XINPUT_SLOT');
  const slotBusy = req(peer, 'p4', 'createDevice', createFields({logicalSlot: 1, type: 'keyboard', profile: 'keychron-q6', identityKey: 'kb-slot'}));
  assert.equal(slotBusy.code, 'NO_SLOT');
  assert.equal(slotBusy.detail, 'SLOT_OCCUPIED');

  const kb = createPeerDevice(peer, {logicalSlot: 5, type: 'keyboard', profile: 'keychron-q6', identityKey: 'kb-1'});
  assert.equal(kb.xinputIndex, null);
  const kb2 = req(peer, 'p5', 'createDevice', createFields({logicalSlot: 6, type: 'keyboard', profile: 'keychron-q6', identityKey: 'kb-2'}));
  assert.equal(kb2.code, 'CONFLICT');
  assert.equal(kb2.detail, 'SHARED_DEVICE_EXISTS');
  const mouse = createPeerDevice(peer, {logicalSlot: 6, type: 'mouse', profile: 'logitech-g502-hero', identityKey: 'mouse-1'});
  assert.equal(mouse.xinputIndex, null);

  const info = req(peer, 'i1', 'getInfo');
  assert.deepEqual(info.xinput.occupied, [0, 1, 2, 3]);
  assert.deepEqual(info.xinput.free, []);
  assert.equal(req(peer, 'd1', 'destroyDevice', withSession(pads[1].handle, pads[1].token)).ok, true);
  const reused = createPeerDevice(peer, {logicalSlot: 4, identityKey: 'pad-4'});
  assert.equal(reused.xinputIndex, 2);
});

// ----------------------------------------------------------- model integration

function makeModelWorld({leaseMs = 400} = {}) {
  const clock = new ManualClock(1000);
  let n = 0;
  const events = [];
  const backend = new DeviceHostModelBackend({sessionRef: 'sess-model', hostEpoch: 0, leaseMs});
  const coordinator = new PlayCoordinator({
    sessionId: 'sess-model', now: () => clock.now(), idFactory: () => ++n, backend,
    activeLeaseMs: 350, onEvent: event => events.push(event),
  });
  assert.equal(coordinator.prepareSession({roomRef: 'room-model', hostId: 'host', participants: ['host', 'guest', 'g2', 'g3', 'g4']}).ok, true);
  assert.equal(coordinator.activateSession({target: {id: 'game-1'}, consent: true}).ok, true);
  return {clock, backend, coordinator, events, host: 'host'};
}

test('RP-03: DeviceHostModelBackend совместим с PlayCoordinator/DeviceManager: pause/resume/revoke/stale/close', () => {
  const world = makeModelWorld();
  const {coordinator, backend, clock, host} = world;
  const offered = coordinator.offerGrant({participantId: 'guest', slot: 1, mode: 'pad', actorId: host});
  assert.equal(offered.ok, true);
  const accepted = coordinator.acceptGrant({participantId: 'guest', grantId: offered.grant.grantId, generation: offered.grant.generation});
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const deviceId = accepted.device.deviceId;
  const backendHandle = accepted.device.backendHandle;
  assert.equal(backend.peer.devices.get(backendHandle).state, 'neutral');

  const snap = modelPadReport();
  snap.buttons[0] = 1;
  const apply = (over = {}) => coordinator.applyInput({
    participantId: 'guest', epoch: 1, grantId: offered.grant.grantId, generation: offered.grant.generation,
    round: 0, seq: 1, report: snap, ...over,
  });
  const first = apply();
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(backend.peer.devices.get(backendHandle).state, 'active');
  assert.equal(backend.peer.stats().applied, 1);

  // Stale/revoked/epoch/sequence/grant checks happen in the model, backend untouched.
  const appliedBefore = backend.peer.stats().applied;
  assert.equal(apply({seq: 2, generation: offered.grant.generation + 1}).ok, false);
  assert.equal(apply({seq: 2, epoch: 2}).code, 'STALE_EPOCH');
  assert.equal(apply({seq: 2, grantId: 'old-grant'}).code, 'STALE_GENERATION');
  assert.equal(apply({seq: 1}).ok, false); // duplicate seq -> rejected (already applied seq 1)
  assert.equal(backend.peer.stats().applied, appliedBefore);

  // Pause neutralizes device and keeps identity; resume requires current round.
  const paused = coordinator.pauseGrant({grantId: offered.grant.grantId, generation: offered.grant.generation, actorId: host, reason: 'USER_REVOKE'});
  assert.equal(paused.ok, true);
  assert.equal(backend.peer.devices.get(backendHandle).state, 'neutral');
  const staleResume = coordinator.resumeGrant({participantId: 'guest', grantId: offered.grant.grantId, generation: offered.grant.generation, round: 0});
  assert.equal(staleResume.ok, false);
  const resumed = coordinator.resumeGrant({participantId: 'guest', grantId: offered.grant.grantId, generation: offered.grant.generation, round: 1});
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(resumed.device.deviceId, deviceId);
  assert.equal(resumed.device.backendHandle, backendHandle);
  assert.equal(backend.peer.devices.get(backendHandle).state, 'neutral');
  const afterResume = apply({round: 1, seq: 1});
  assert.equal(afterResume.ok, true, JSON.stringify(afterResume));
  assert.equal(backend.peer.devices.get(backendHandle).state, 'active');
  assert.equal(backend.peer.stats().created, 1);

  // Revoke neutralizes and frees slot/grant without destroying the device.
  const revoked = coordinator.revokeGrant({grantId: offered.grant.grantId, generation: offered.grant.generation, actorId: host, reason: 'USER_REVOKE'});
  assert.equal(revoked.ok, true);
  assert.equal(backend.peer.devices.get(backendHandle).state, 'neutral');
  assert.equal(backend.peer.stats().destroyed, 0);
  const afterRevoke = apply({round: 1, seq: 2});
  assert.equal(afterRevoke.ok, false);

  // New grant reuses the same logical device identity and host handle.
  const offered2 = coordinator.offerGrant({participantId: 'guest', slot: 1, mode: 'pad', actorId: host});
  assert.equal(offered2.ok, true);
  const accepted2 = coordinator.acceptGrant({participantId: 'guest', grantId: offered2.grant.grantId, generation: offered2.grant.generation});
  assert.equal(accepted2.ok, true);
  assert.equal(accepted2.device.backendHandle, backendHandle);
  assert.equal(backend.peer.stats().created, 1);
  const second = coordinator.applyInput({
    participantId: 'guest', epoch: 1, grantId: offered2.grant.grantId, generation: offered2.grant.generation,
    round: 0, seq: 1, report: snap,
  });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(backend.peer.devices.get(backendHandle).state, 'active');

  // Close session destroys only its own devices on the host.
  const closed = coordinator.closeSession();
  assert.equal(closed.ok, true);
  assert.equal(backend.peer.devices.size, 0);
  assert.equal(backend.peer.stats().destroyed, 1);
  assert.equal(clock.now(), 1000);
});

test('RP-03: модель + DeviceHostModelBackend: XInput ceiling 4 total -> NO_SLOT без вытеснения; keyboard без XInput', () => {
  const world = makeModelWorld();
  const {coordinator, backend, host} = world;
  const devices = [];
  for (const [participantId, slot] of [['guest', 1], ['g2', 2], ['g3', 3]]) {
    const offered = coordinator.offerGrant({participantId, slot, mode: 'pad', actorId: host});
    assert.equal(offered.ok, true);
    const accepted = coordinator.acceptGrant({participantId, grantId: offered.grant.grantId, generation: offered.grant.generation});
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    devices.push(accepted.device);
  }
  assert.deepEqual(devices.map(d => d.xinputIndex), [1, 2, 3]);
  assert.equal(backend.peer.stats().created, 3);

  const offer4 = coordinator.offerGrant({participantId: 'g4', slot: 4, mode: 'pad', actorId: host});
  assert.equal(offer4.ok, true);
  const accept4 = coordinator.acceptGrant({participantId: 'g4', grantId: offer4.grant.grantId, generation: offer4.grant.generation});
  assert.equal(accept4.ok, false);
  assert.equal(accept4.code, 'NO_SLOT');
  assert.equal(accept4.reason, 'NO_XINPUT_SLOT');
  assert.equal(backend.peer.stats().created, 3);
  assert.equal(backend.peer.stats().devices, 3);
  assert.equal(coordinator.session.lifecycle, 'Active');
  assert.deepEqual(devices.map(d => d.backendHandle), [...backend.peer.devices.keys()]);

  // Keyboard uses the same slot without an XInput index.
  const offerKb = coordinator.offerGrant({participantId: 'g4', slot: 4, mode: 'keyboard', actorId: host});
  assert.equal(offerKb.ok, true, JSON.stringify(offerKb));
  const acceptKb = coordinator.acceptGrant({participantId: 'g4', grantId: offerKb.grant.grantId, generation: offerKb.grant.generation});
  assert.equal(acceptKb.ok, true, JSON.stringify(acceptKb));
  assert.equal(acceptKb.device.xinputIndex, null);
  assert.equal(backend.peer.stats().devices, 4);
  assert.equal(coordinator.closeSession().ok, true);
  assert.equal(backend.peer.devices.size, 0);
  assert.equal(backend.peer.stats().destroyed, 4);
});

// ---------------------------------------------------- async client/backend L0

test('RP-03: DeviceHostClient fake transport: handshake, корреляция, фрагментированные ответы, очередь, 1 writer', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const handler = normalHandler(peer, {chunked: true});
  const fake = makeFakeSpawn(handler);
  const events = [];
  const client = new DeviceHostClient({
    launch: {command: 'CraftCodeLink.DeviceHost', args: ['--mock']},
    spawn: fake.spawnFn, requestTimeoutMs: 500, maxPending: 1, onEvent: e => events.push(e),
  });
  const hello = await client.start();
  assert.equal(hello.ok, true, JSON.stringify(hello));
  assert.equal(hello.protocol, 1);
  assert.equal(hello.mode, 'mock');
  assert.equal(fake.children.length, 1);
  assert.deepEqual(fake.children[0].args, ['--mock']);
  assert.equal(fake.children[0].options.shell, false);
  assert.deepEqual(fake.children[0].options.stdio, ['pipe', 'pipe', 'pipe']);

  const backend = new HidMaestroBackend({client, sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch});
  const info = await backend.getInfo();
  assert.equal(info.ok, true);
  assert.equal(info.backend, 'mock');
  assert.equal((await backend.probe()).hmContextCreated, false);
  const created = await backend.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'async-1', logicalSlot: 1});
  assert.equal(created.ok, true, JSON.stringify(created));

  // Hold replies to verify bounded queue and manual correlation.
  handler.hold = true;
  const pending = client.request('healthCheck', {});
  const overflow = await client.request('getInfo', {});
  assert.equal(overflow.ok, false);
  assert.equal(overflow.detail, 'QUEUE_FULL');
  assert.equal(handler.held.length, 1);
  handler.hold = false;
  emitFrame(fake.children[0].child, peer.handleLine(handler.held.shift()));
  const health = await pending;
  assert.equal(health.ok, true, JSON.stringify(health));

  // One writer: sequential mutations on the same device keep exact order.
  const apply = await backend.applyInput({handle: created.handle, report: modelPadReport(), ownerGeneration: 1, leaseId: 'async-lease-1'});
  assert.equal(apply.ok, true, JSON.stringify(apply));
  const denied = await backend.applyInput({handle: created.handle, report: modelPadReport(), ownerGeneration: 1, leaseId: 'async-lease-2'});
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'STALE_GENERATION');
  const neutral = await backend.neutralizeInput({handle: created.handle});
  assert.equal(neutral.ok, true);
  const newLease = backend.newLease(created.handle, {ownerGeneration: 1});
  assert.equal(newLease.ok, true);
  assert.equal((await backend.applyInput({handle: created.handle, report: modelPadReport()})).ok, true);
  assert.equal((await backend.destroyDevice({handle: created.handle})).ok, true);
  await client.close({emergency: true, timeoutMs: 200});
  assert.equal(client.alive, false);
  assert.equal(fake.children.length, 1);
});

test('RP-03: DeviceHostClient отвергает stale/unknown id, malformed, oversize и лишние поля ответа (fail-closed)', async () => {
  for (const [mode, expectedDetail] of [
    ['stale-id', 'UNKNOWN_REPLY_ID'],
    ['malformed', 'MALFORMED_JSON'],
    ['oversize', 'FRAME_TOO_LARGE'],
    ['extra-field', 'REPLY_FIELD'],
  ]) {
    const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
    const handler = normalHandler(peer);
    const fake = makeFakeSpawn(handler);
    const events = [];
    const client = new DeviceHostClient({
      launch: {command: 'CraftCodeLink.DeviceHost', args: ['--mock']},
      spawn: fake.spawnFn, requestTimeoutMs: 500, onEvent: e => events.push(e),
    });
    assert.equal((await client.start()).ok, true, mode);
    handler.mode = mode;
    const res = await client.request('healthCheck', {});
    assert.equal(res.ok, false, mode);
    assert.equal(res.code, 'BACKEND_ERROR', mode);
    assert.equal(res.detail, 'PROTOCOL_ERROR', mode);
    const violation = events.find(e => e.type === 'protocol_error');
    assert.ok(violation, mode);
    assert.equal(violation.detail, expectedDetail, mode);
    assert.equal(client.alive, false, mode);
    const after = await client.request('healthCheck', {});
    assert.equal(after.detail, 'PROTOCOL_ERROR', mode);
    assert.equal(fake.children[0].child.killed, true, mode);
  }
});

test('RP-03: lifecycle create/destroy uses longer timeout than input; slow create succeeds, slow apply still times out', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const base = normalHandler(peer);
  const delayed = {createDevice: 220, destroyDevice: 220, applyInput: 220};
  const handler = {
    ...base,
    write(data, child) {
      for (const line of data.split('\n')) {
        if (!line) continue;
        let op = '';
        try { op = JSON.parse(line).op; } catch { /* let base handle malformed */ }
        const delay = delayed[op];
        if (delay) setTimeout(() => base.write(line + '\n', child), delay);
        else base.write(line + '\n', child);
      }
    },
  };
  const fake = makeFakeSpawn(handler);
  const client = new DeviceHostClient({
    launch: {command: 'CraftCodeLink.DeviceHost', args: ['--mock']},
    spawn: fake.spawnFn, requestTimeoutMs: 80, onEvent: () => {},
  });
  assert.equal((await client.start()).ok, true);
  const backend = new HidMaestroBackend({client, sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch});
  // createDevice reply arrives after requestTimeoutMs (80 ms) but within the
  // lifecycle budget (20000 ms): must succeed instead of killing DeviceHost.
  const started = Date.now();
  const created = await backend.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'slow-create', logicalSlot: 1});
  assert.equal(created.ok, true, JSON.stringify(created));
  assert.ok(Date.now() - started >= 180, 'createDevice was actually delayed past requestTimeoutMs');
  assert.equal(client.alive, true);
  // Data-plane applyInput stays bounded by the caller's requestTimeoutMs.
  const apply = await backend.applyInput({handle: created.handle, report: modelPadReport(), ownerGeneration: 1, leaseId: 'lease-slow'});
  assert.equal(apply.ok, false);
  assert.equal(apply.detail, 'REQUEST_TIMEOUT');
  assert.equal(client.alive, false);
});

test('RP-03: DeviceHostClient timeout и падение child -> typed error, kill/cleanup, без fallback', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const handler = normalHandler(peer);
  const fake = makeFakeSpawn(handler);
  const events = [];
  const client = new DeviceHostClient({
    launch: {command: 'CraftCodeLink.DeviceHost', args: ['--mock']},
    spawn: fake.spawnFn, requestTimeoutMs: 500, onEvent: e => events.push(e),
  });
  assert.equal((await client.start()).ok, true);

  handler.mode = 'silent';
  const slow = client.request('healthCheck', {}, {timeoutMs: 40});
  const other = client.request('getInfo', {});
  const first = await slow;
  assert.equal(first.ok, false);
  assert.equal(first.detail, 'REQUEST_TIMEOUT');
  const second = await other;
  assert.equal(second.ok, false);
  assert.equal(second.code, 'BACKEND_ERROR');
  assert.equal(client.alive, false);
  assert.equal(fake.children[0].child.killed, true);
  assert.ok(events.some(e => e.type === 'closed'));

  // Second client: child exits unexpectedly while a request is pending.
  const handler2 = normalHandler(peer);
  const fake2 = makeFakeSpawn(handler2);
  const events2 = [];
  const client2 = new DeviceHostClient({
    launch: {command: 'CraftCodeLink.DeviceHost', args: ['--mock']},
    spawn: fake2.spawnFn, requestTimeoutMs: 500, onEvent: e => events2.push(e),
  });
  const backend = new HidMaestroBackend({client: client2, sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch});
  assert.equal((await backend.start()).ok, true);
  const created = await backend.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'exit-1', logicalSlot: 1});
  assert.equal(created.ok, true);
  handler2.mode = 'exit';
  const failed = await backend.applyInput({handle: created.handle, report: modelPadReport(), leaseId: 'x1'});
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'BACKEND_ERROR');
  assert.equal(failed.detail, 'DEVICE_HOST_EXIT');
  assert.equal(client2.alive, false);
  assert.ok(events2.some(e => e.type === 'exit' && e.expected === false));
  // No automatic fallback/restart: further calls fail typed and no new process spawns.
  const after = await backend.healthCheck();
  assert.equal(after.ok, false);
  assert.equal(after.detail, 'DEVICE_HOST_EXIT');
  assert.equal(fake2.children.length, 1);
});

test('RP-03: HidMaestroBackend сохраняет typed NEEDS_INSTALL/INCOMPATIBLE и не подменяет backend', async () => {
  const peer = new MockDeviceHost();
  const fake = makeFakeSpawn({
    write(data, child) {
      for (const line of data.split('\n')) {
        if (!line) continue;
        const obj = JSON.parse(line);
        if (obj.op === 'hello') {
          emitFrame(child, peer.handleLine(line));
        } else if (obj.op === 'createDevice') {
          emitFrame(child, JSON.stringify({v: 1, id: obj.id, ok: false, code: 'NEEDS_INSTALL', detail: 'DRIVER_NOT_READY', reason: 'DRIVER_NOT_INSTALLED', status: 'NEEDS_INSTALL'}) + '\n');
        } else {
          emitFrame(child, JSON.stringify({v: 1, id: obj.id, ok: false, code: 'INCOMPATIBLE', detail: 'DRIVER_NOT_READY', reason: 'DRIVER_INCOMPATIBLE', status: 'INCOMPATIBLE'}) + '\n');
        }
      }
    },
  });
  const client = new DeviceHostClient({
    launch: {command: 'host', args: ['--allow-real-backend']}, spawn: fake.spawnFn, requestTimeoutMs: 300,
    elevationCheck: () => false, // test double: non-elevated parent, fake child
  });
  const backend = new HidMaestroBackend({client, sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch});
  assert.equal((await backend.start()).ok, true);
  const created = await backend.createDevice({type: 'gamepad', profile: 'xbox-360-wired', identityKey: 'real-gate', logicalSlot: 1});
  assert.equal(created.ok, false);
  assert.equal(created.code, 'NEEDS_INSTALL');
  assert.equal(created.status, 'NEEDS_INSTALL');
  assert.equal(created.reason, 'DRIVER_NOT_INSTALLED');
  assert.equal(fake.children.length, 1);
  await client.close({emergency: true, timeoutMs: 100});
});

test('RP-03 A03: NOT_ELEVATED — типизированный отказ хоста, HidMaestroBackend сохраняет code/detail/reason', async () => {
  const peer = new MockDeviceHost();
  const fake = makeFakeSpawn({
    write(data, child) {
      for (const line of data.split('\n')) {
        if (!line) continue;
        const obj = JSON.parse(line);
        if (obj.op === 'hello') {
          emitFrame(child, peer.handleLine(line));
        } else {
          emitFrame(child, JSON.stringify({v: 1, id: obj.id, ok: false, code: 'NOT_ELEVATED', detail: 'ELEVATION_REQUIRED', reason: 'NOT_ELEVATED'}) + '\n');
        }
      }
    },
  });
  const client = new DeviceHostClient({
    launch: {command: 'host', args: ['--allow-real-backend']}, spawn: fake.spawnFn, requestTimeoutMs: 300,
    elevationCheck: () => false,
  });
  const backend = new HidMaestroBackend({client, sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch});
  assert.equal((await backend.start()).ok, true);
  assert.equal(HOST_ERROR_CODES.includes('NOT_ELEVATED'), true);
  assert.equal(validateHostReply({op: 'createDevice', id: 'c1'}, {
    v: 1, id: 'c1', ok: false, code: 'NOT_ELEVATED', detail: 'ELEVATION_REQUIRED', reason: 'NOT_ELEVATED',
  }).ok, true);
  const created = await backend.createDevice({type: 'gamepad', profile: 'xbox-360-wired', identityKey: 'real-not-elevated', logicalSlot: 1});
  assert.equal(created.ok, false);
  assert.equal(created.code, 'NOT_ELEVATED');
  assert.equal(created.detail, 'ELEVATION_REQUIRED');
  assert.equal(created.reason, 'NOT_ELEVATED');
  assert.equal(created.status, undefined);
  assert.equal(fake.children.length, 1, 'NOT_ELEVATED is not a spawn/protocol failure');
  const reclaimed = await backend.reclaimIdentity({identityKey: 'reclaim-not-elevated', type: 'pad', profile: 'xbox-360-wired', logicalSlot: 1});
  assert.equal(reclaimed.ok, false);
  assert.equal(reclaimed.code, 'NOT_ELEVATED');
  assert.equal(reclaimed.detail, 'ELEVATION_REQUIRED');
  assert.equal(reclaimed.reason, 'NOT_ELEVATED');
  assert.equal(reclaimed.stage, 'create');
  await client.close({emergency: true, timeoutMs: 100});
});

test('RP-03 A03: elevated parent не наследует admin-токен в real-backend DeviceHost; mock разрешён; явный opt-in', async () => {
  // 1) Real launch + elevated parent + default allowElevatedParent=false → no spawn, typed refusal.
  {
    const fake = makeFakeSpawn(normalHandler(new MockDeviceHost()));
    const events = [];
    const client = new DeviceHostClient({
      launch: {command: 'CraftCodeLink.DeviceHost', args: ['CraftCodeLink.DeviceHost.dll', '--allow-real-backend']},
      spawn: fake.spawnFn, requestTimeoutMs: 300, elevationCheck: () => true, onEvent: e => events.push(e),
    });
    const res = await client.start();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'NOT_ELEVATED');
    assert.equal(res.detail, 'ELEVATED_PARENT_FORBIDDEN');
    assert.equal(res.reason, 'ELEVATION_FORK_REQUIRED');
    assert.equal(fake.children.length, 0, 'real-backend child must not be spawned');
    assert.equal(client.alive, false);
    assert.equal(client.failure, 'ELEVATED_PARENT_FORBIDDEN');
    assert.ok(events.some(e => e.type === 'closed' && e.detail === 'ELEVATED_PARENT_FORBIDDEN'));
    const again = await client.start();
    assert.equal(again.code, 'NOT_ELEVATED');
    assert.equal(again.detail, 'ELEVATED_PARENT_FORBIDDEN');
    assert.equal(fake.children.length, 0);
    const after = await client.request('healthCheck', {});
    assert.equal(after.ok, false);
    assert.equal(after.code, 'BACKEND_ERROR');
    assert.equal(after.detail, 'NOT_STARTED');
  }
  // 1b) Elevation probe failure/throw fails closed (treated as elevated).
  {
    const fake = makeFakeSpawn(normalHandler(new MockDeviceHost()));
    const client = new DeviceHostClient({
      launch: {command: 'host', args: ['--allow-real-backend']}, spawn: fake.spawnFn,
      elevationCheck: () => { throw new Error('probe failed'); },
    });
    const res = await client.start();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'NOT_ELEVATED');
    assert.equal(res.detail, 'ELEVATED_PARENT_FORBIDDEN');
    assert.equal(fake.children.length, 0);
  }
  // 1c) launch.mode==='real' (even without the flag in args) is guarded too.
  {
    const fake = makeFakeSpawn(normalHandler(new MockDeviceHost()));
    const client = new DeviceHostClient({
      launch: {command: 'host', args: ['dll'], mode: 'real'}, spawn: fake.spawnFn,
      elevationCheck: () => true,
    });
    const res = await client.start();
    assert.equal(res.code, 'NOT_ELEVATED');
    assert.equal(fake.children.length, 0);
  }
  // 2) Explicit opt-in allowElevatedParent=true allows the real launch (test-only opt-in).
  {
    const fake = makeFakeSpawn(normalHandler(new MockDeviceHost()));
    const client = new DeviceHostClient({
      launch: {command: 'host', args: ['--allow-real-backend']}, spawn: fake.spawnFn, requestTimeoutMs: 300,
      elevationCheck: () => true, allowElevatedParent: true,
    });
    const res = await client.start();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(fake.children.length, 1);
    await client.close({emergency: true, timeoutMs: 100});
  }
  // 3) Mock mode is allowed even in an elevated parent (guard applies to real backend only).
  {
    const fake = makeFakeSpawn(normalHandler(new MockDeviceHost()));
    const client = new DeviceHostClient({
      launch: {command: 'host', args: ['--mock']}, spawn: fake.spawnFn, requestTimeoutMs: 300,
      elevationCheck: () => true,
    });
    const res = await client.start();
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.mode, 'mock');
    assert.equal(fake.children.length, 1);
    await client.close({emergency: true, timeoutMs: 100});
  }
  // launchSpec cannot smuggle admin/runas or arbitrary flags.
  const realLaunch = launchSpec({
    dotnetPath: 'C:/temp/dotnet.exe', dllPath: 'C:/temp/DeviceHost.dll',
    mode: 'real', allowRealBackend: true, leaseMs: 180,
  });
  assert.deepEqual(realLaunch.args, ['C:/temp/DeviceHost.dll', '--allow-real-backend', '--lease-ms', '180']);
  assert.equal(realLaunch.args.some(a => /runas|admin|elevat/i.test(a)), false);
});

test('RP-03 A05: стабильный identityKey (factory/pool) переиспользуется и валидируется; невалидный ключ → INVALID_ARGUMENT без createDevice', () => {
  // Default behavior unchanged: link-<n>-<token>.
  const plain = new DeviceManager({sessionId: 'sess-id-default', hostEpoch: 1, idFactory: () => 'tok', now: () => 1000});
  const d0 = plain.ensureDevice({type: 'pad', slot: 1, participantId: 'guest', epoch: 1});
  assert.equal(d0.ok, true);
  assert.equal(d0.device.identityKey, 'link-1-tok');
  // Stable factory key is reused across managers sharing a backend (reclaim path).
  const backend = new MockDeviceBackend({physicalXInput: [0]});
  let createdCalls = 0;
  const spyBackend = {
    defaultProfile: type => backend.defaultProfile(type),
    supportsProfile: (type, profile) => backend.supportsProfile(type, profile),
    info: () => backend.info(),
    createDevice: options => { createdCalls += 1; return backend.createDevice(options); },
    arm: (handle, options) => backend.arm(handle, options),
    applyInput: (handle, options) => backend.applyInput(handle, options),
    neutralize: handle => backend.neutralize(handle),
    destroyDevice: handle => backend.destroyDevice(handle),
  };
  const factory = ({type, slot, participantId}) => `link-${participantId}-${type === 'pad' ? 'pad' + slot : type}`;
  const dm1 = new DeviceManager({
    sessionId: 'sess-id-a', hostEpoch: 1, backend: spyBackend, idFactory: () => 'a',
    identityKeyFactory: factory, now: () => 1000,
  });
  const first = dm1.ensureDevice({type: 'pad', slot: 2, participantId: 'guest', epoch: 1});
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.device.identityKey, 'link-guest-pad2');
  const keys = dm1.listIdentityKeys();
  assert.deepEqual(keys, [{
    identityKey: 'link-guest-pad2', deviceId: first.device.deviceId, type: 'pad',
    slot: 2, participantId: 'guest', state: 'ConnectedNeutral', ownerEpoch: 1,
  }]);
  assert.deepEqual(dm1.snapshot().identityKeys, keys);
  assert.deepEqual(dm1.identityKeys(), keys);
  const dm2 = new DeviceManager({
    sessionId: 'sess-id-b', hostEpoch: 1, backend: spyBackend, idFactory: () => 'b',
    identityKeyFactory: factory, now: () => 1000,
  });
  const second = dm2.ensureDevice({type: 'pad', slot: 2, participantId: 'guest', epoch: 1});
  assert.equal(second.ok, true, JSON.stringify(second));
  assert.equal(second.device.identityKey, first.device.identityKey);
  assert.equal(dm2.listIdentityKeys()[0].identityKey, 'link-guest-pad2');
  assert.equal(backend.devices.get(second.device.backendHandle).identityToken,
    backend.devices.get(first.device.backendHandle).identityToken, 'backend reuses identityToken for the same identityKey');
  assert.equal(createdCalls, 2);
  // Invalid factory keys fail closed: no backend.createDevice, no device record.
  let rejectedCalls = 0;
  const rejectSpy = {
    defaultProfile: () => 'xbox-360-wired',
    supportsProfile: () => true,
    info: () => backend.info(),
    createDevice: () => { rejectedCalls += 1; return {ok: true, handle: 'h', identityToken: 't', xinputIndex: 1}; },
  };
  for (const badFactory of [() => 'bad key!', () => 'x'.repeat(65), () => 42, () => { throw new Error('nope'); }]) {
    const dm = new DeviceManager({
      sessionId: 'sess-id-bad', hostEpoch: 1, backend: rejectSpy, identityKeyFactory: badFactory, now: () => 1000,
    });
    const res = dm.ensureDevice({type: 'pad', slot: 1, participantId: 'guest', epoch: 1});
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_ARGUMENT');
    assert.equal(res.detail, 'identityKey');
    assert.equal(dm.list().length, 0);
    assert.equal(dm.listIdentityKeys().length, 0);
    assert.equal(dm.snapshot().identityKeys.length, 0);
  }
  assert.equal(rejectedCalls, 0, 'backend.createDevice must not be called for an invalid identityKey');
  // Pool form (Map keyed by pad:<slot> / shared:<type>) is validated too.
  const poolBackend = new MockDeviceBackend({physicalXInput: [0]});
  const pool = new Map([['pad:3', 'pool-pad-3'], ['shared:keyboard', 'pool-kb']]);
  const poolDm = new DeviceManager({
    sessionId: 'sess-id-pool', hostEpoch: 1, backend: poolBackend, identityKeys: pool,
    idFactory: () => 'p', now: () => 1000,
  });
  const p1 = poolDm.ensureDevice({type: 'pad', slot: 3, participantId: 'guest', epoch: 1});
  assert.equal(p1.ok, true, JSON.stringify(p1));
  assert.equal(p1.device.identityKey, 'pool-pad-3');
  const p2 = poolDm.ensureDevice({type: 'keyboard', slot: 3, participantId: 'guest', epoch: 1});
  assert.equal(p2.ok, true, JSON.stringify(p2));
  assert.equal(p2.device.identityKey, 'pool-kb');
  assert.deepEqual(poolDm.listIdentityKeys().map(k => k.identityKey), ['pool-pad-3', 'pool-kb']);
  const badPoolDm = new DeviceManager({
    sessionId: 'sess-id-pool-bad', hostEpoch: 1, backend: rejectSpy, identityKeys: {'pad:1': 'bad key'},
    now: () => 1000,
  });
  const badPool = badPoolDm.ensureDevice({type: 'pad', slot: 1, participantId: 'guest', epoch: 1});
  assert.equal(badPool.ok, false);
  assert.equal(badPool.code, 'INVALID_ARGUMENT');
  assert.equal(badPool.detail, 'identityKey');
  assert.equal(rejectedCalls, 0);
});

test('RP-03 A05: HidMaestroBackend.reclaimIdentity — валидный ключ создаёт/нейтрализует/удаляет только свой handle; чужой/живой ключ не трогает', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const fake = makeFakeSpawn(normalHandler(peer));
  const client = new DeviceHostClient({
    launch: {command: 'host', args: ['--mock']}, spawn: fake.spawnFn, requestTimeoutMs: 300,
  });
  const backend = new HidMaestroBackend({client, sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch});
  assert.equal((await client.start()).ok, true);
  // Local validation: bad input never reaches the host.
  const createdBefore = peer.stats().created;
  for (const identityKey of ['', 'bad key!', 'x'.repeat(65), null, 42]) {
    const res = await backend.reclaimIdentity({identityKey, type: 'pad', profile: 'xbox-360-wired', logicalSlot: 1});
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_ARGUMENT');
    assert.equal(res.detail, 'IDENTITY_KEY');
  }
  assert.equal((await backend.reclaimIdentity({identityKey: 'ok-key', type: 'nope', profile: 'xbox-360-wired', logicalSlot: 1})).code, 'UNSUPPORTED');
  assert.equal((await backend.reclaimIdentity({identityKey: 'ok-key', type: 'pad', profile: 'keychron-q6', logicalSlot: 1})).code, 'UNSUPPORTED');
  assert.equal((await backend.reclaimIdentity({identityKey: 'ok-key', type: 'pad', profile: 'xbox-360-wired', logicalSlot: 9})).detail, 'LOGICAL_SLOT');
  assert.equal(peer.stats().created, createdBefore, 'invalid reclaim input must not reach createDevice');
  // Seed a stable identity (as a previous session would), then destroy it;
  // the host keeps identityToken per identityKey.
  const seeded = await backend.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'reclaim-pad-2', logicalSlot: 2});
  assert.equal(seeded.ok, true, JSON.stringify(seeded));
  assert.equal((await backend.destroyDevice({handle: seeded.handle})).ok, true);
  const reclaimed = await backend.reclaimIdentity({identityKey: 'reclaim-pad-2', type: 'pad', profile: 'xbox-360-wired', logicalSlot: 2});
  assert.equal(reclaimed.ok, true, JSON.stringify(reclaimed));
  assert.equal(reclaimed.reclaimed, true);
  assert.equal(reclaimed.identityKey, 'reclaim-pad-2');
  assert.equal(reclaimed.identityToken, seeded.identityToken);
  assert.equal(reclaimed.neutralized, true);
  assert.equal(reclaimed.destroyed, true);
  assert.equal(reclaimed.neutralObserved, true);
  assert.equal(peer.devices.size, 0, 'reclaimed handle removed after neutralize');
  assert.equal(backend.contexts.size, 0, 'no leaked backend context');
  // Foreign keyword/device: a foreign session's active device on slot 3.
  const foreign = req(peer, 'f1', 'createDevice', createFields({logicalSlot: 3, identityKey: 'foreign-key', sessionRef: 'sess-other'}));
  assert.equal(foreign.ok, true, JSON.stringify(foreign));
  const foreignSession = {sessionRef: 'sess-other'};
  const foreignApplied = req(peer, 'f2', 'applyInput', applyFields(foreign.handle, foreign.token, padReport({axes: [0.5, 0, 0, 0]}), {
    logicalSlot: 3, leaseId: 'foreign-lease', ...foreignSession,
  }));
  assert.equal(foreignApplied.ok, true, JSON.stringify(foreignApplied));
  // Same slot is occupied by the foreign device → host refuses NO_SLOT, foreign device untouched.
  const blocked = await backend.reclaimIdentity({identityKey: 'foreign-key', type: 'pad', profile: 'xbox-360-wired', logicalSlot: 3});
  assert.equal(blocked.ok, false);
  assert.equal(blocked.code, 'NO_SLOT');
  assert.equal(blocked.stage, 'create');
  assert.equal(req(peer, 'f3', 'getDeviceState', withSession(foreign.handle, foreign.token, foreignSession)).device.state, 'active');
  // Same key on a free slot creates a separate handle; only that handle is destroyed, foreign stays active.
  const other = await backend.reclaimIdentity({identityKey: 'foreign-key', type: 'pad', profile: 'xbox-360-wired', logicalSlot: 4});
  assert.equal(other.ok, true, JSON.stringify(other));
  assert.equal(other.identityToken, foreign.identityToken);
  assert.notEqual(other.handle, foreign.handle);
  assert.equal(peer.devices.has(other.handle), false);
  assert.equal(peer.devices.has(foreign.handle), true);
  assert.equal(req(peer, 'f4', 'getDeviceState', withSession(foreign.handle, foreign.token, foreignSession)).device.state, 'active');
  // A key still live in this backend instance is refused as CONFLICT/IDENTITY_ACTIVE and left untouched.
  const live = await backend.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'live-key', logicalSlot: 5});
  assert.equal(live.ok, true, JSON.stringify(live));
  const self = await backend.reclaimIdentity({identityKey: 'live-key', type: 'pad', profile: 'xbox-360-wired', logicalSlot: 5});
  assert.equal(self.ok, false);
  assert.equal(self.code, 'CONFLICT');
  assert.equal(self.detail, 'IDENTITY_ACTIVE');
  assert.equal(peer.devices.has(live.handle), true);
  assert.equal(backend.contexts.has(live.handle), true);
  await client.close({emergency: true, timeoutMs: 100});
});

test('RP-03: launchSpec принимает только фиксированный режим и не даёт произвольных команд/путей из IPC', () => {
  const launch = launchSpec({dotnetPath: 'C:/temp/dotnet.exe', dllPath: 'C:/temp/DeviceHost.dll', mode: 'mock', leaseMs: 180});
  assert.equal(launch.command, 'C:/temp/dotnet.exe');
  assert.deepEqual(launch.args, ['C:/temp/DeviceHost.dll', '--mock', '--lease-ms', '180']);
  assert.throws(() => launchSpec({dotnetPath: 'dotnet', dllPath: 'dll', mode: 'real'}), /allowRealBackend/);
  assert.throws(() => launchSpec({dotnetPath: 'dotnet', dllPath: 'dll', mode: 'mock', leaseMs: 5}), /leaseMs/);
  assert.throws(() => new DeviceHostClient({launch: {command: '', args: []}}), /launch/);
});

// --------------------------------------------------------- native integration

test('RP-03: native DeviceHost artifact status (explicit, never skipped)', (t) => {
  if (skipNoBinary) {
    t.diagnostic('SKIP_NO_BINARY: ' + skipNoBinary);
    assert.equal(tempHost, null);
    assert.match(String(skipNoBinary), /not built/);
  } else {
    t.diagnostic('NATIVE_DEVICEHOST: available dotnet=' + tempHost.dotnet + ' dll=' + tempHost.dll);
    assert.ok(tempHost && fs.existsSync(tempHost.dotnet) && fs.existsSync(tempHost.dll));
  }
});

test('RP-03: собранный C# DeviceHost --selftest (portable dotnet, temp)', {skip: skipNoBinary}, () => {
  const env = {...process.env, DOTNET_ROOT: path.dirname(tempHost.dotnet), DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1'};
  const result = spawnSync(tempHost.dotnet, [tempHost.dll, '--selftest'], {encoding: 'utf8', timeout: 30000, windowsHide: true, env});
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const stdout = result.stdout || '';
  assert.match(stdout, /SUMMARY passed=14 failed=0 total=14/);
  assert.equal((stdout.match(/^PASS /gm) || []).length, 14);
  assert.match(stdout, /^PASS apply_after_lease_deadline_expired\r?$/m);
  assert.match(stdout, /^PASS not_elevated_contract\r?$/m);
  assert.match(stdout, /^PASS real_identity_token_format\r?$/m);
  assert.equal(/^FAIL /m.test(stdout), false);
});

test('RP-03: реальный DeviceHost --mock (spawn через pipes): lifecycle, capacity, watchdog <=500ms, emergency, EOF', {skip: skipNoBinary}, async () => {
  const leaseMs = 180;
  const events = [];
  const launch = launchSpec({dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs});
  const client = new DeviceHostClient({
    launch, requestTimeoutMs: 1500, onEvent: e => events.push(e),
  });
  const backend = new HidMaestroBackend({client, sessionRef: SESSION.sessionRef, hostEpoch: SESSION.hostEpoch});
  try {
    const hello = await backend.start();
    assert.equal(hello.ok, true, JSON.stringify(hello));
    assert.equal(hello.protocol, PROTOCOL_VERSION);
    assert.equal(hello.host, 'craftcode-devicehost');
    assert.equal(hello.mode, 'mock');
    assert.equal(hello.leaseMs, leaseMs);

    const health = await backend.healthCheck();
    assert.equal(health.ok, true, JSON.stringify(health));
    assert.equal(health.healthy, true);
    assert.equal(health.status, 'READY');
    assert.equal(health.activeDevices, 0);
    assert.equal(health.hmContextCreated, false);
    assert.equal(health.watchdog.leaseMs, leaseMs);

    const info = await backend.getInfo();
    assert.equal(info.ok, true);
    assert.equal(info.backend, 'mock');
    assert.deepEqual(info.xinput.physical, [0]);
    assert.deepEqual(info.xinput.free, [1, 2, 3]);

    const probe = await backend.probe();
    assert.equal(probe.ok, true);
    assert.equal(probe.readOnly, true);
    assert.equal(probe.hmContextCreated, false);
    assert.equal(probe.hmProbeRun, false);

    const pad1 = await backend.createDevice({type: 'gamepad', profile: 'xbox-360-wired', identityKey: 'int-pad-1', logicalSlot: 1});
    const pad2 = await backend.createDevice({type: 'gamepad', profile: 'xbox-360-wired', identityKey: 'int-pad-2', logicalSlot: 2});
    const pad3 = await backend.createDevice({type: 'gamepad', profile: 'xbox-360-wired', identityKey: 'int-pad-3', logicalSlot: 3});
    assert.equal(pad1.ok && pad2.ok && pad3.ok, true, JSON.stringify([pad1, pad2, pad3]));
    assert.deepEqual([pad1.xinputIndex, pad2.xinputIndex, pad3.xinputIndex], [1, 2, 3]);
    const pad4 = await backend.createDevice({type: 'gamepad', profile: 'xbox-360-wired', identityKey: 'int-pad-4', logicalSlot: 4});
    assert.equal(pad4.ok, false);
    assert.equal(pad4.code, 'NO_SLOT');
    assert.equal(pad4.detail, 'NO_XINPUT_SLOT');

    const badProfile = await backend.createDevice({type: 'keyboard', profile: 'xbox-360-wired', identityKey: 'int-bad', logicalSlot: 4});
    assert.equal(badProfile.ok, false);
    assert.equal(badProfile.code, 'UNSUPPORTED');

    // lifecycle + lease replay protection on the real host
    const snap = modelPadReport();
    snap.buttons[0] = 1;
    const applied = await backend.applyInput({handle: pad1.handle, report: snap, ownerGeneration: 1, leaseId: 'int-lease-1'});
    assert.equal(applied.ok, true, JSON.stringify(applied));
    const staleWhileActive = await backend.applyInput({handle: pad1.handle, report: snap, ownerGeneration: 1, leaseId: 'int-lease-2'});
    assert.equal(staleWhileActive.ok, false);
    assert.equal(staleWhileActive.code, 'STALE_GENERATION');
    const neutral = await backend.neutralizeInput({handle: pad1.handle});
    assert.equal(neutral.ok, true);
    assert.equal(neutral.unchanged, false);
    const replay = await backend.applyInput({handle: pad1.handle, report: snap, ownerGeneration: 1, leaseId: 'int-lease-1'});
    assert.equal(replay.ok, false);
    assert.equal(replay.detail, 'LEASE_REPLAY');
    const nextLease = backend.newLease(pad1.handle, {ownerGeneration: 1});
    assert.equal(nextLease.ok, true);
    assert.equal((await backend.applyInput({handle: pad1.handle, report: snap})).ok, true);
    const state1 = await backend.getDeviceState({handle: pad1.handle});
    assert.equal(state1.ok, true);
    assert.equal(state1.device.state, 'active');
    assert.equal(state1.device.handle, pad1.handle);

    // Destroy frees XInput index for a new device.
    assert.equal((await backend.destroyDevice({handle: pad2.handle})).ok, true);
    const pad4b = await backend.createDevice({type: 'gamepad', profile: 'xbox-360-wired', identityKey: 'int-pad-4', logicalSlot: 4});
    assert.equal(pad4b.ok, true, JSON.stringify(pad4b));
    assert.equal(pad4b.xinputIndex, 2);
    // Keyboard/mouse shared devices and reports.
    const kb = await backend.createDevice({type: 'keyboard', profile: 'keychron-q6', identityKey: 'int-kb', logicalSlot: 5});
    assert.equal(kb.ok, true);
    assert.equal(kb.xinputIndex, null);
    const kb2 = await backend.createDevice({type: 'keyboard', profile: 'keychron-q6', identityKey: 'int-kb-2', logicalSlot: 6});
    assert.equal(kb2.ok, false);
    assert.equal(kb2.code, 'CONFLICT');
    const kbSnap = neutralSnapshot('keyboard');
    kbSnap.keys = ['KeyA'];
    kbSnap.modifiers = 0;
    assert.equal((await backend.applyInput({handle: kb.handle, report: kbSnap, leaseId: 'int-kb-lease'})).ok, true);
    const mouse = await backend.createDevice({type: 'mouse', profile: 'logitech-g502-hero', identityKey: 'int-mouse', logicalSlot: 6});
    assert.equal(mouse.ok, true);
    const mouseSnap = neutralSnapshot('mouse');
    mouseSnap.buttons = 1;
    mouseSnap.dx = 12;
    mouseSnap.dy = -7;
    mouseSnap.wheel = 1;
    assert.equal((await backend.applyInput({handle: mouse.handle, report: mouseSnap, leaseId: 'int-mouse-lease'})).ok, true);
    const badHotkey = await backend.applyInput({handle: kb.handle, report: {type: 'keyboard', keys: ['F9'], modifiers: 0x01 | 0x02}, leaseId: 'int-kb-lease-2'});
    assert.equal(badHotkey.ok, false);
    assert.equal(badHotkey.code, 'INVALID_ARGUMENT');
    assert.equal(badHotkey.detail, 'RESERVED_HOTKEY');

    // Cleanup keyboard/mouse before watchdog test on pad4b.
    assert.equal((await backend.neutralizeInput({handle: kb.handle})).ok, true);
    assert.equal((await backend.neutralizeInput({handle: mouse.handle})).ok, true);
    assert.equal((await backend.neutralizeInput({handle: pad1.handle})).ok, true);
    assert.equal((await backend.neutralizeInput({handle: pad3.handle})).ok, true);
    assert.equal((await backend.neutralizeInput({handle: pad4b.handle})).ok, true);

    // Watchdog: last apply at t0, neutral observed via event within 500ms.
    const wdLease = backend.newLease(pad4b.handle, {ownerGeneration: 1});
    assert.equal(wdLease.ok, true);
    const beforeWatchdogs = events.filter(e => e.type === 'watchdog').length;
    const t0 = performance.now();
    const wdApply = await backend.applyInput({handle: pad4b.handle, report: snap});
    assert.equal(wdApply.ok, true, JSON.stringify(wdApply));
    const watchdogEvent = await waitFor(() => events.filter(e => e.type === 'watchdog')[beforeWatchdogs], 600);
    const elapsed = performance.now() - t0;
    assert.ok(watchdogEvent, 'watchdog event not received');
    assert.ok(elapsed <= 500, `watchdog neutralization took ${elapsed.toFixed(1)}ms (>500ms)`);
    assert.equal(watchdogEvent.leaseMs, leaseMs);
    assert.equal(watchdogEvent.reason, 'DEVICE_LEASE_EXPIRED');
    assert.equal(watchdogEvent.neutralObserved, true);
    assert.ok(watchdogEvent.devices.some(d => d.handle === pad4b.handle && d.neutralObserved === true));
    const wdState = await backend.getDeviceState({handle: pad4b.handle});
    assert.equal(wdState.ok, true);
    assert.equal(wdState.device.state, 'neutral');
    const wdHealth = await backend.healthCheck();
    assert.ok(wdHealth.watchdog.count >= 1);
    const wdReplay = await backend.applyInput({handle: pad4b.handle, report: snap, leaseId: wdLease.leaseId});
    assert.equal(wdReplay.ok, false);
    assert.equal(wdReplay.code, 'STALE_GENERATION');

    // Emergency stop + clear on the real host.
    const emLease = backend.newLease(pad4b.handle, {ownerGeneration: 1});
    assert.equal(emLease.ok, true);
    assert.equal((await backend.applyInput({handle: pad4b.handle, report: snap})).ok, true);
    const stopped = await backend.emergencyStop();
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.emergency, true);
    assert.equal(stopped.neutralObserved, true);
    assert.ok(stopped.neutralizedCount >= 1);
    const blocked = await backend.applyInput({handle: pad4b.handle, report: snap, leaseId: 'int-em-2'});
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'INVALID_STATE');
    assert.equal(blocked.detail, 'EMERGENCY_STOP');
    const clear = await backend.emergencyStop({clear: true});
    assert.equal(clear.ok, true);
    assert.equal(clear.emergency, false);
    assert.equal(clear.cleared, true);
    const resumed = backend.newLease(pad4b.handle, {ownerGeneration: 1});
    assert.equal(resumed.ok, true);
    assert.equal((await backend.applyInput({handle: pad4b.handle, report: snap})).ok, true);

    // Active device is neutralized on close; no process remains and no fallback.
    const closed = await client.close({emergency: true, timeoutMs: 400});
    assert.equal(closed.ok, true);
    assert.equal(client.alive, false);
    const afterClose = await backend.healthCheck();
    assert.equal(afterClose.ok, false);
    assert.equal(afterClose.code, 'BACKEND_ERROR');
  } finally {
    await client.close({emergency: true, timeoutMs: 300}).catch(() => {});
  }
});

test('RP-03: реальный DeviceHost --mock (raw pipes): oversize/unknown field отклоняются, EOF -> exit 0', {skip: skipNoBinary}, async () => {
  const launch = launchSpec({dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs: 180});
  const child = spawn(launch.command, launch.args, {
    stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
    env: {...process.env, ...launch.env},
  });
  let buffer = '';
  const lines = [];
  const waiters = [];
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      const waiter = waiters.shift();
      if (waiter) waiter(line); else lines.push(line);
    }
  });
  const nextLine = (ms = 1500) => {
    if (lines.length) return Promise.resolve(lines.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('line timeout')), ms);
      waiters.push(line => { clearTimeout(timer); resolve(line); });
    });
  };
  const exitPromise = new Promise(resolve => child.once('exit', (code, signal) => resolve({code, signal})));
  try {
    child.stdin.write('{"v":1,"id":"x1","op":"hello","pad":"' + 'a'.repeat(8300) + '"}\n');
    const oversize = JSON.parse(await nextLine());
    assert.equal(oversize.code, 'FRAME_TOO_LARGE');
    assert.equal(oversize.id, null);

    child.stdin.write('{"v":1,"id":"x2","op":"hello","command":"calc"}\n');
    const unknownField = JSON.parse(await nextLine());
    assert.equal(unknownField.code, 'INVALID_ARGUMENT');
    assert.equal(unknownField.detail, 'FIELD');
    assert.equal(unknownField.id, 'x2');

    child.stdin.write('{"v":1,"id":"x3","op":"hello"}\n');
    const hello = JSON.parse(await nextLine());
    assert.equal(hello.ok, true);
    assert.equal(hello.protocol, 1);
    assert.equal(hello.mode, 'mock');
    assert.equal(hello.leaseMs, 180);

    child.stdin.end();
    const exited = await Promise.race([exitPromise, timeoutAfter(1500, 'host did not exit on EOF')]);
    assert.equal(exited.code, 0);
  } finally {
    if (child.exitCode === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
  }
});

// ---------------------------------------------- async bridge (shadow/supervisor)

function fakeSupervisor(peer, opts = {}) {
  const handler = opts.handler || normalHandler(peer);
  const fake = makeFakeSpawn(handler);
  const supervisor = new DeviceHostSupervisor({
    launch: opts.launch || {command: 'CraftCodeLink.DeviceHost', args: ['--mock']},
    spawn: fake.spawnFn,
    requestTimeoutMs: opts.requestTimeoutMs || 500,
    allowMock: opts.allowMock === true,
    ...(opts.startTimeoutMs ? {startTimeoutMs: opts.startTimeoutMs} : {}),
    ...(opts.elevationCheck ? {elevationCheck: opts.elevationCheck} : {}),
    ...(opts.onEvent ? {onEvent: opts.onEvent} : {}),
    ...(opts.onFailure ? {onFailure: opts.onFailure} : {}),
    ...(opts.sessionRef ? {sessionRef: opts.sessionRef} : {}),
  });
  return {supervisor, handler, fake};
}

function makeRealFakePeer(overrides = {}) {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const profileInfo = {
    gamepad: 'xbox-360-wired', keyboard: 'keychron-q6', mouse: 'logitech-g502-hero',
  };
  const infoOverrides = {...overrides};
  const info = {
    backend: 'hidmaestro', version: 'test-1', mode: 'real', protocol: PROTOCOL_VERSION,
    profiles: {gamepad: [profileInfo.gamepad], keyboard: [profileInfo.keyboard], mouse: [profileInfo.mouse]},
    capabilities: {gamepad: true, keyboard: true, mouse: true},
    xinput: {limit: 4, physical: [], occupied: [], free: [0, 1, 2, 3]},
    driverInstalled: true, status: 'READY', signatureStatus: 'Valid', elevated: true, hmContextCreated: false,
    ...infoOverrides,
  };
  peer._hello = function hello(id) {
    return this._ok(id, {
      protocol: PROTOCOL_VERSION, host: 'craftcode-devicehost', version: '1.0.0',
      mode: 'real', backend: info.backend, leaseMs: this.leaseMs,
    });
  };
  peer._info = function getInfo(id) {
    return this._ok(id, {
      backend: info.backend, version: info.version, mode: info.mode, protocol: PROTOCOL_VERSION,
      profiles: {...info.profiles}, capabilities: {...info.capabilities}, xinput: {...info.xinput},
      driverInstalled: info.driverInstalled, status: info.status, signatureStatus: info.signatureStatus,
      elevated: info.elevated, hmContextCreated: info.hmContextCreated,
    });
  };
  peer._probe = function probe(id) {
    return this._ok(id, {
      readOnly: true, mode: info.mode, backend: info.backend, status: info.status,
      hmContextCreated: false, allowedProfiles: Object.values(profileInfo),
      hmProbeRun: true, sdkVersion: 'test-1', architecture: 'x64',
      driverInstalled: info.driverInstalled, installedDriverVersion: '1.0',
      embeddedDriverVersion: '1.0', driverOutdated: false, signatureStatus: info.signatureStatus,
      testCertificateInTrustedStores: true, canInstallDriver: false,
      elevated: info.elevated, reason: null,
    });
  };
  peer._health = function health(id) {
    return this._ok(id, {
      healthy: true, mode: info.mode, backend: info.backend, status: info.status,
      activeDevices: 0, emergency: this.emergency, hmContextCreated: false,
      uptimeMs: 1, watchdog: {leaseMs: this.leaseMs, count: 0, lastAtMs: null, lastOverdueMs: null},
    });
  };
  return peer;
}

function realLaunch() {
  return {command: 'CraftCodeLink.DeviceHost', args: ['CraftCodeLink.DeviceHost.dll', '--allow-real-backend']};
}

test('RP-03 bridge: ShadowDeviceBackend без supervisor/до start — typed-отказы, ничего не бросает', () => {
  const bare = new ShadowDeviceBackend();
  assert.equal(bare.defaultProfile('pad'), 'xbox-360-wired');
  assert.equal(bare.supportsProfile('pad', 'xbox-360-wired'), true);
  assert.equal(bare.supportsProfile('pad', 'wrong'), false);
  assert.equal(bare.info().backend, 'devicehost-shadow');
  for (const call of [
    () => bare.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'k1', ownerEpoch: 1, logicalSlot: 1}),
    () => bare.arm('sh-nope', {generation: 1}),
    () => bare.applyInput('sh-nope', {generation: 1, report: modelPadReport()}),
    () => bare.neutralize('sh-nope'),
    () => bare.destroyDevice('sh-nope'),
    () => bare.health('sh-nope'),
    () => bare.emergencyStop(),
    () => bare.createDevice(null),
    () => bare.arm(null, null),
    () => bare.applyInput(null, null),
  ]) {
    let res;
    assert.doesNotThrow(() => { res = call(); });
    assert.equal(res.ok, false);
    assert.equal(typeof res.code, 'string');
  }
  const noSup = bare.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'k1', ownerEpoch: 1, logicalSlot: 1});
  assert.equal(noSup.code, 'INVALID_STATE');
  assert.equal(noSup.detail, 'NO_SUPERVISOR');
  assert.equal(bare.close().ok, true);

  // Real supervisor, but start() has not been called yet (and no spawn needed).
  const sup = new DeviceHostSupervisor({launch: {command: 'host', args: ['--mock']}});
  const shadow = new ShadowDeviceBackend({supervisor: sup});
  const before = shadow.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'k2', ownerEpoch: 1, logicalSlot: 1});
  assert.equal(before.ok, false);
  assert.equal(before.code, 'INVALID_STATE');
  assert.equal(before.detail, 'NOT_STARTED');
  assert.equal(shadow.contexts.size, 0);
  const armBefore = shadow.arm('sh-unknown', {generation: 1});
  assert.equal(armBefore.ok, false);
  assert.equal(armBefore.code, 'NOT_FOUND');
  const applyBefore = shadow.applyInput('sh-unknown', {generation: 1, report: modelPadReport()});
  assert.equal(applyBefore.ok, false);
  assert.equal(applyBefore.code, 'NOT_FOUND');
  assert.equal(sup.status().started, false);
});

test('RP-03 bridge: Shadow lifecycle через fake host — sh-handle, очередь create/newLease/neutralize/destroy, realHandle/context', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const {supervisor} = fakeSupervisor(peer, {allowMock: true, sessionRef: 'sess-shadow'});
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    const started = await supervisor.start();
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.mode, 'mock');
    const created = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'shadow-pad-1', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    assert.match(created.handle, /^sh-/);
    assert.equal(created.xinputIndex, null);
    assert.equal(created.identityToken, null);
    assert.equal(created.backend, 'devicehost-shadow');
    assert.equal(created.profile, 'xbox-360-wired');
    const handle = created.handle;
    assert.equal(shadow.slots.get(1), handle);
    const before = shadow.context(handle);
    assert.equal(before.realHandle, null);
    assert.equal(before.type, 'pad');
    assert.equal(before.hostType, 'gamepad');
    assert.equal(before.logicalSlot, 1);
    assert.equal(before.identityKey, 'shadow-pad-1');
    assert.equal(before.ownerEpoch, 1);
    assert.equal(before.generation, null);
    assert.equal(shadow.realHandle(handle), null);

    const notArmed = shadow.applyInput(handle, {generation: 1, report: modelPadReport(), ownerEpoch: 1});
    assert.equal(notArmed.ok, false);
    assert.equal(notArmed.code, 'STALE_GENERATION');
    assert.equal(shadow.applyInput(handle, {generation: 1, report: modelPadReport(), ownerEpoch: 2}).code, 'STALE_EPOCH');
    assert.equal(shadow.arm(handle, {generation: 1, ownerEpoch: 2}).code, 'STALE_EPOCH');
    assert.equal(shadow.arm(handle, {generation: 0, ownerEpoch: 1}).code, 'INVALID_ARGUMENT');
    assert.equal(shadow.updateProfile(handle, 'xbox-360-wired').ok, true);
    assert.equal(shadow.updateProfile(handle, 'xbox-360-wired').unchanged, true);
    const otherProfile = shadow.updateProfile(handle, 'xbox-360-alt');
    assert.equal(otherProfile.ok, false);
    assert.equal(otherProfile.code, 'UNSUPPORTED');
    assert.equal(otherProfile.reason, 'DEVICE_PROFILE_UNSUPPORTED');
    assert.equal(shadow.updateProfile('sh-missing', 'xbox-360-wired').code, 'NOT_FOUND');

    const armed = shadow.arm(handle, {generation: 1, ownerEpoch: 1});
    assert.equal(armed.ok, true, JSON.stringify(armed));
    assert.equal(armed.state, 'active');
    assert.equal(armed.generation, 1);
    assert.equal(armed.xinputIndex, null);
    assert.equal(shadow.health(handle).state, 'active');
    const localApply = shadow.applyInput(handle, {generation: 1, report: modelPadReport(), ownerEpoch: 1});
    assert.equal(localApply.ok, true, JSON.stringify(localApply));
    assert.equal(localApply.state, 'active');
    assert.equal(localApply.appliedCount, 1);
    // No real backend call happens synchronously from Shadow.applyInput.
    assert.equal(peer.stats().applied, 0);
    assert.equal(shadow.applyInput(handle, {generation: 2, report: modelPadReport(), ownerEpoch: 1}).code, 'STALE_GENERATION');

    const flushed = await supervisor.flush();
    assert.equal(flushed.ok, true, JSON.stringify(flushed));
    const real = shadow.realHandle(handle);
    assert.match(real, /^vh-[a-f0-9]{32}$/);
    assert.equal(supervisor.realHandle(handle), real);
    assert.equal(peer.devices.has(real), true);
    assert.equal(peer.devices.get(real).state, 'neutral');
    const ctx = shadow.context(handle);
    assert.equal(ctx.realHandle, real);
    assert.equal(ctx.generation, 1);
    assert.equal(ctx.ownerEpoch, 1);
    assert.equal(ctx.xinputIndex, 1);
    assert.match(ctx.identityToken, /^vi-/);
    assert.equal(ctx.leaseId, supervisor.placeholderInfo(handle).leaseId);

    const neutral = shadow.neutralize(handle);
    assert.equal(neutral.ok, true);
    assert.equal(neutral.state, 'neutral');
    assert.equal(neutral.neutralized, true);
    assert.equal(shadow.applyInput(handle, {generation: 1, report: modelPadReport(), ownerEpoch: 1}).code, 'STALE_GENERATION');
    await supervisor.flush();
    assert.equal(peer.devices.get(real).state, 'neutral');

    // Re-arm (resume) with the same generation issues a fresh lease.
    assert.equal(shadow.arm(handle, {generation: 1, ownerEpoch: 1}).ok, true);
    await supervisor.flush();
    const applied = await supervisor.applyInput({handle: real, report: modelPadReport(), generation: 1, ownerEpoch: 1});
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.appliedCount, 1);
    assert.equal(peer.devices.get(real).state, 'active');

    const destroyed = shadow.destroyDevice(handle);
    assert.equal(destroyed.ok, true);
    assert.equal(destroyed.state, 'destroyed');
    assert.equal(shadow.context(handle), null);
    assert.equal(shadow.realHandle(handle), null);
    assert.equal(shadow.slots.has(1), false);
    assert.equal(shadow.destroyDevice(handle).code, 'NOT_FOUND');
    await supervisor.flush();
    assert.equal(peer.devices.has(real), false);
    assert.equal(peer.stats().destroyed, 1);
    assert.equal(supervisor.placeholderInfo(handle), null);
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 150});
  }
});

test('RP-03 bridge: Shadow XInput capacity, slot/shared conflict и локальная валидация профиля/identity', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const {supervisor} = fakeSupervisor(peer, {allowMock: true});
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    const pads = [1, 2, 3].map(slot => shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'cap-pad-' + slot, ownerEpoch: 1, logicalSlot: slot,
    }));
    for (const res of pads) assert.equal(res.ok, true, JSON.stringify(res));
    const fourth = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'cap-pad-4', ownerEpoch: 1, logicalSlot: 4,
    });
    assert.equal(fourth.ok, false);
    assert.equal(fourth.code, 'NO_SLOT');
    assert.equal(fourth.reason, 'NO_XINPUT_SLOT');
    const busySlot = shadow.createDevice({
      type: 'keyboard', profile: 'keychron-q6', identityKey: 'cap-kb-busy', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(busySlot.ok, false);
    assert.equal(busySlot.code, 'NO_SLOT');
    const kb = shadow.createDevice({
      type: 'keyboard', profile: 'keychron-q6', identityKey: 'cap-kb', ownerEpoch: 1, logicalSlot: 4,
    });
    assert.equal(kb.ok, true, JSON.stringify(kb));
    const kb2 = shadow.createDevice({
      type: 'keyboard', profile: 'keychron-q6', identityKey: 'cap-kb-2', ownerEpoch: 1, logicalSlot: 5,
    });
    assert.equal(kb2.ok, false);
    assert.equal(kb2.code, 'CONFLICT');
    assert.equal(kb2.detail, 'SHARED_DEVICE_EXISTS');
    const mouse = shadow.createDevice({
      type: 'mouse', profile: 'logitech-g502-hero', identityKey: 'cap-mouse', ownerEpoch: 1, logicalSlot: 5,
    });
    assert.equal(mouse.ok, true, JSON.stringify(mouse));
    assert.equal(shadow.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'bad key!', ownerEpoch: 1, logicalSlot: 6}).code, 'INVALID_ARGUMENT');
    assert.equal(shadow.createDevice({type: 'pad', profile: 'keychron-q6', identityKey: 'bad-profile', ownerEpoch: 1, logicalSlot: 6}).code, 'UNSUPPORTED');
    assert.equal(shadow.createDevice({type: 'nope', profile: 'xbox-360-wired', identityKey: 'bad-type', ownerEpoch: 1, logicalSlot: 6}).code, 'UNSUPPORTED');
    assert.equal((await supervisor.flush()).ok, true);
    assert.equal(peer.stats().created, 5);
    assert.equal(peer.stats().devices, 5);
    assert.equal(shadow.destroyDevice(kb.handle).ok, true);
    const kb3 = shadow.createDevice({
      type: 'keyboard', profile: 'keychron-q6', identityKey: 'cap-kb-3', ownerEpoch: 1, logicalSlot: 4,
    });
    assert.equal(kb3.ok, true, JSON.stringify(kb3));
    assert.equal((await supervisor.flush()).ok, true);
    assert.equal(peer.stats().devices, 5);
    assert.equal(peer.stats().destroyed, 1);
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 150});
  }
});

test('RP-03 bridge: DeviceHostSupervisor.start ленивый и идемпотентный (один spawn), status/statusUi снимок', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const {supervisor, fake} = fakeSupervisor(peer, {allowMock: true});
  const pre = supervisor.status();
  assert.deepEqual(Object.keys(pre).sort(), [
    'backend', 'driverInstalled', 'elevated', 'failed', 'failure', 'info', 'launchMode',
    'mode', 'probe', 'readyForInput', 'readyForSystem', 'started',
  ]);
  assert.equal(pre.started, false);
  assert.equal(pre.failed, false);
  assert.equal(pre.mode, 'mock');
  assert.equal(pre.backend, null);
  assert.equal(pre.driverInstalled, false);
  assert.equal(pre.elevated, false);
  assert.equal(pre.readyForSystem, false);
  assert.equal(pre.readyForInput, false);
  assert.equal(pre.info, null);
  assert.equal(pre.probe, null);
  assert.equal(pre.failure, null);
  assert.equal(pre.launchMode, 'mock');
  assert.equal(fake.children.length, 0);
  const uiPre = supervisor.statusUi();
  assert.deepEqual(uiPre, {driver: 'NEEDS_INSTALL', pad: 'NEEDS_INSTALL', keyboard: 'NEEDS_INSTALL', mouse: 'NEEDS_INSTALL'});

  const p1 = supervisor.start();
  const p2 = supervisor.start();
  assert.equal(p1, p2, 'repeated start returns the same promise');
  const started = await p1;
  assert.equal(started.ok, true, JSON.stringify(started));
  assert.equal(started.mode, 'mock');
  assert.equal(started.info.mode, 'mock');
  assert.equal(started.probe.readOnly, true);
  assert.equal(fake.children.length, 1);
  assert.equal(await supervisor.start(), started, 'resolved result is reused');
  const st = supervisor.status();
  assert.equal(st.started, true);
  assert.equal(st.failed, false);
  assert.equal(st.mode, 'mock');
  assert.equal(st.backend, 'mock');
  assert.equal(st.driverInstalled, false);
  assert.equal(st.elevated, false);
  assert.equal(st.readyForSystem, false);
  assert.equal(st.readyForInput, true);
  assert.equal(st.launchMode, 'mock');
  assert.equal(st.info.backend, 'mock');
  assert.equal(st.probe.mode, 'mock');
  const ui = supervisor.statusUi();
  assert.equal(ui.driver, 'MOCK');
  assert.equal(ui.pad, 'MOCK');
  assert.equal(ui.keyboard, 'MOCK');
  assert.equal(ui.mouse, 'MOCK');
  for (const key of ['driver', 'pad', 'keyboard', 'mouse']) assert.notEqual(ui[key], 'AVAILABLE');
  assert.deepEqual(statusUi(st), {driver: 'MOCK', pad: 'MOCK', keyboard: 'MOCK', mouse: 'MOCK'});
  // statusUi(snapshot) infers mock allowance from readyForInput.
  await supervisor.close({emergency: true, timeoutMs: 150});
});

test('RP-03 bridge: allowMock=false — mock не AVAILABLE, readyForInput=false, Shadow отказывает typed', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const {supervisor} = fakeSupervisor(peer, {allowMock: false});
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    const started = await supervisor.start();
    assert.equal(started.ok, true);
    assert.equal(started.mode, 'mock');
    const st = supervisor.status();
    assert.equal(st.started, true);
    assert.equal(st.failed, false);
    assert.equal(st.mode, 'mock');
    assert.equal(st.readyForSystem, false);
    assert.equal(st.readyForInput, false);
    const ui = supervisor.statusUi();
    assert.equal(ui.driver, 'MOCK');
    assert.equal(ui.pad, 'UNAVAILABLE');
    assert.equal(ui.keyboard, 'UNAVAILABLE');
    assert.equal(ui.mouse, 'UNAVAILABLE');
    for (const key of ['driver', 'pad', 'keyboard', 'mouse']) assert.notEqual(ui[key], 'AVAILABLE');
    const created = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'mock-not-allowed', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, false);
    assert.equal(created.code, 'UNSUPPORTED');
    assert.equal(created.detail, 'MOCK_NOT_ALLOWED');
    assert.equal(shadow.contexts.size, 0);
    assert.equal((await supervisor.flush()).ok, true);
    assert.equal(supervisor.status().failed, false);
    assert.equal(peer.stats().created, 0);
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 150});
  }
});

test('RP-03 bridge: real READY/elevated/driver → readyForSystem + AVAILABLE; NEEDS_INSTALL/INCOMPATIBLE/SIGNATURE/NOT_ELEVATED честны', async () => {
  const cases = [
    {
      name: 'ready', overrides: {},
      expect: {readyForSystem: true, readyForInput: true, ui: 'AVAILABLE', refusal: null},
    },
    {
      name: 'needs-install',
      overrides: {status: 'NEEDS_INSTALL', driverInstalled: false, elevated: false},
      expect: {
        readyForSystem: false, readyForInput: false, ui: 'NEEDS_INSTALL',
        refusal: {code: 'BACKEND_ERROR', status: 'NEEDS_INSTALL', reason: 'DRIVER_NOT_INSTALLED'},
      },
    },
    {
      name: 'incompatible',
      overrides: {status: 'INCOMPATIBLE', driverInstalled: false, elevated: false},
      expect: {
        readyForSystem: false, readyForInput: false, ui: 'INCOMPATIBLE',
        refusal: {code: 'BACKEND_ERROR', status: 'INCOMPATIBLE', reason: 'DRIVER_INCOMPATIBLE'},
      },
    },
    {
      name: 'signature-invalid',
      overrides: {status: 'DRIVER_SIGNATURE_INVALID', driverInstalled: false, elevated: false},
      expect: {
        readyForSystem: false, readyForInput: false, ui: 'DRIVER_SIGNATURE_INVALID',
        refusal: {code: 'BACKEND_ERROR', status: 'DRIVER_SIGNATURE_INVALID', reason: 'DRIVER_SIGNATURE_INVALID'},
      },
    },
    {
      name: 'not-elevated',
      overrides: {status: 'READY', driverInstalled: true, elevated: false},
      expect: {
        readyForSystem: false, readyForInput: false, ui: 'NOT_ELEVATED',
        refusal: {code: 'BACKEND_ERROR', status: 'NOT_ELEVATED', reason: 'ELEVATION_REQUIRED'},
      },
    },
    {
      name: 'missing-mouse-cap',
      overrides: {capabilities: {gamepad: true, keyboard: true, mouse: false}},
      expect: {readyForSystem: false, readyForInput: false, ui: null, refusal: null},
    },
  ];
  for (const item of cases) {
    const peer = makeRealFakePeer(item.overrides);
    const {supervisor} = fakeSupervisor(peer, {
      allowMock: false, launch: realLaunch(), elevationCheck: () => false, sessionRef: 'sess-real',
    });
    const shadow = new ShadowDeviceBackend({supervisor});
    try {
      const started = await supervisor.start();
      assert.equal(started.ok, true, item.name + ': ' + JSON.stringify(started));
      assert.equal(started.mode, 'real', item.name);
      const st = supervisor.status();
      assert.equal(st.mode, 'real', item.name);
      assert.equal(st.backend, 'hidmaestro', item.name);
      assert.equal(st.launchMode, 'real', item.name);
      assert.equal(st.readyForSystem, item.expect.readyForSystem, item.name);
      assert.equal(st.readyForInput, item.expect.readyForInput, item.name);
      const ui = supervisor.statusUi();
      if (item.expect.ui) {
        for (const key of ['driver', 'pad', 'keyboard', 'mouse']) assert.equal(ui[key], item.expect.ui, item.name + '.' + key);
      } else {
        assert.equal(ui.driver, 'AVAILABLE', item.name);
        assert.equal(ui.pad, 'AVAILABLE', item.name);
        assert.equal(ui.keyboard, 'AVAILABLE', item.name);
        assert.equal(ui.mouse, 'UNAVAILABLE', item.name);
      }
      if (item.expect.refusal) {
        const created = shadow.createDevice({
          type: 'pad', profile: 'xbox-360-wired', identityKey: 'real-gate', ownerEpoch: 1, logicalSlot: 1,
        });
        assert.equal(created.ok, false, item.name);
        assert.equal(created.code, item.expect.refusal.code, item.name);
        assert.equal(created.status, item.expect.refusal.status, item.name);
        assert.equal(created.reason, item.expect.refusal.reason, item.name);
        assert.equal(shadow.contexts.size, 0, item.name);
        assert.equal((await supervisor.flush()).ok, true, item.name);
        assert.equal(supervisor.status().failed, false, item.name + ' readiness refusal is not a supervisor failure');
      } else {
        const created = shadow.createDevice({
          type: 'pad', profile: 'xbox-360-wired', identityKey: 'real-ok', ownerEpoch: 1, logicalSlot: 1,
        });
        assert.equal(created.ok, item.name === 'missing-mouse-cap' ? false : true, item.name);
        if (item.name === 'missing-mouse-cap') assert.equal((await supervisor.flush()).ok, true);
        else assert.equal((await supervisor.flush()).ok, true, item.name);
      }
    } finally {
      await supervisor.close({emergency: true, timeoutMs: 100});
    }
  }
});

test('RP-03 bridge: ошибки хоста маппятся (readiness/NOT_ELEVATED/BACKEND_ERROR/known) → flush fail-closed', async () => {
  const failures = [
    {
      raw: {code: 'NEEDS_INSTALL', detail: 'DRIVER_NOT_READY', reason: 'DRIVER_NOT_INSTALLED', status: 'NEEDS_INSTALL'},
      expect: {code: 'BACKEND_ERROR', status: 'NEEDS_INSTALL', reason: 'DRIVER_NOT_INSTALLED', detail: 'DRIVER_NOT_READY'},
    },
    {
      raw: {code: 'NOT_ELEVATED', detail: 'ELEVATION_REQUIRED', reason: 'NOT_ELEVATED'},
      expect: {code: 'BACKEND_ERROR', status: 'NOT_ELEVATED', reason: 'ELEVATION_REQUIRED', detail: 'ELEVATION_REQUIRED'},
    },
    {
      raw: {code: 'BACKEND_ERROR', detail: 'CREATE_FAILED', reason: 'DEVICE_CREATE_FAILED'},
      expect: {code: 'BACKEND_ERROR', reason: 'DEVICE_CREATE_FAILED', detail: 'CREATE_FAILED'},
    },
    {
      raw: {code: 'CONFLICT', detail: 'HANDLE_EXISTS'},
      expect: {code: 'CONFLICT', detail: 'HANDLE_EXISTS'},
    },
  ];
  for (const item of failures) {
    const peer = makeRealFakePeer();
    peer._create = function failCreate(id) {
      return this._error(id, item.raw.code, item.raw.detail, {reason: item.raw.reason, status: item.raw.status});
    };
    const {supervisor, fake} = fakeSupervisor(peer, {
      allowMock: false, launch: realLaunch(), elevationCheck: () => false,
    });
    const shadow = new ShadowDeviceBackend({supervisor});
    try {
      assert.equal((await supervisor.start()).ok, true);
      const created = shadow.createDevice({
        type: 'pad', profile: 'xbox-360-wired', identityKey: 'err-pad', ownerEpoch: 1, logicalSlot: 1,
      });
      assert.equal(created.ok, true, JSON.stringify(created));
      const handle = created.handle;
      const armed = shadow.arm(handle, {generation: 1, ownerEpoch: 1});
      assert.equal(armed.ok, true);
      const first = await supervisor.flush();
      assert.equal(first.ok, false, JSON.stringify(first));
      for (const [key, value] of Object.entries(item.expect)) assert.equal(first[key], value, item.raw.code + '.' + key);
      const st = supervisor.status();
      assert.equal(st.failed, true);
      assert.deepEqual(st.failure, first);
      assert.equal(fake.children.length, 1);
      const stopped = await waitFor(() => supervisor.client.alive === false, 300);
      assert.ok(stopped, 'fail-closed stops the child');
      assert.ok(fake.children[0].child.killed || fake.children[0].child.exitCode !== null);
      // Further shadow ops are refused with the same typed failure; no more requests are sent.
      assert.equal(shadow.arm(handle, {generation: 2, ownerEpoch: 1}).ok, false);
      assert.equal(shadow.applyInput(handle, {generation: 1, report: modelPadReport(), ownerEpoch: 1}).ok, false);
      assert.equal(shadow.neutralize(handle).ok, false);
      assert.equal(shadow.destroyDevice(handle).ok, false);
      assert.equal(shadow.createDevice({type: 'pad', profile: 'xbox-360-wired', identityKey: 'err-pad-2', ownerEpoch: 1, logicalSlot: 2}).ok, false);
      assert.equal(shadow.applyInput(handle, {generation: 1, report: modelPadReport(), ownerEpoch: 1}).code, first.code);
      const queued = await supervisor.queueEffect('neutralize', {placeholder: handle});
      assert.deepEqual(queued, first);
      const second = await supervisor.flush();
      assert.deepEqual(second, first);
      assert.equal(shadow.realHandle(handle), null);
    } finally {
      await supervisor.close({emergency: true, timeoutMs: 100});
    }
  }
});

test('RP-03 bridge: typed UNSUPPORTED apply (unmapped key) is non-fatal — DeviceHost stays alive and next input applies', async () => {
  const peer = makeRealFakePeer();
  const original = peer._apply;
  peer._apply = function applyWithUnsupported(id, req, report) {
    if (report && Array.isArray(report.keys) && report.keys.includes('Numpad1')) {
      return this._error(id, 'UNSUPPORTED', 'KEY_CODE', {state: 'active'});
    }
    return original.call(this, id, req, report);
  };
  const {supervisor, fake} = fakeSupervisor(peer, {
    allowMock: false, launch: realLaunch(), elevationCheck: () => false,
  });
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    const created = shadow.createDevice({
      type: 'keyboard', profile: 'keychron-q6', identityKey: 'kb-unsupported', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const handle = created.handle;
    assert.equal(shadow.arm(handle, {generation: 1, ownerEpoch: 1}).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    const rejected = await supervisor.applyInput({
      handle, report: {type: 'keyboard', keys: ['Numpad1'], modifiers: 0}, generation: 1, ownerEpoch: 1,
    });
    assert.equal(rejected.ok, false, JSON.stringify(rejected));
    assert.equal(rejected.code, 'UNSUPPORTED');
    assert.equal(rejected.detail, 'KEY_CODE');
    const status = supervisor.status();
    assert.equal(status.failed, false, 'typed input rejection must not latch supervisor failure');
    assert.equal(fake.children.length, 1);
    assert.equal(supervisor.client.alive, true, 'DeviceHost child must not be killed');
    assert.equal((await supervisor.flush()).ok, true);
    const applied = await supervisor.applyInput({
      handle, report: {type: 'keyboard', keys: ['KeyA'], modifiers: 0}, generation: 1, ownerEpoch: 1,
    });
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.appliedCount, 1);
    assert.equal(shadow.neutralize(handle).ok, true);
    assert.equal(shadow.destroyDevice(handle).ok, true);
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 100});
  }
});

test('RP-03 bridge: очередь #tail сериализует create→newLease→applyInput и flush ждёт все эффекты', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const base = normalHandler(peer);
  const ops = [];
  const handler = {
    get mode() { return base.mode; },
    set mode(value) { base.mode = value; },
    get hold() { return base.hold; },
    set hold(value) { base.hold = value; },
    get held() { return base.held; },
    set held(value) { base.held = value; },
    end(child) { return base.end(child); },
    write(data, child) {
      for (const line of data.split('\n')) {
        if (!line) continue;
        try { ops.push(JSON.parse(line).op); } catch { /* ignore */ }
      }
      return base.write(data, child);
    },
  };
  const {supervisor} = fakeSupervisor(peer, {allowMock: true, handler});
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    ops.length = 0;
    const created = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'queue-pad', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, true);
    const handle = created.handle;
    assert.equal(shadow.arm(handle, {generation: 1, ownerEpoch: 1}).ok, true);
    assert.equal(ops.length, 0, 'effects are queued synchronously, not sent inline');
    const applyPromise = supervisor.applyInput({handle, report: modelPadReport(), generation: 1, ownerEpoch: 1});
    assert.equal(ops.length, 0, 'applyInput joins the same #tail behind pending effects');
    const applied = await applyPromise;
    assert.equal(applied.ok, true, JSON.stringify(applied));
    assert.equal(applied.placeholder, handle);
    assert.match(applied.handle, /^vh-/);
    assert.equal(applied.state, 'active');
    assert.equal(applied.appliedCount, 1);
    assert.deepEqual(ops, ['createDevice', 'applyInput']);
    const real = applied.handle;
    assert.equal(peer.devices.get(real).state, 'active');
    assert.equal(peer.devices.get(real).appliedCount, 1);
    assert.equal(peer.devices.get(real).ownerGeneration, 1);
    assert.equal(shadow.context(handle).leaseId, peer.devices.get(real).activeLeaseId);
    assert.equal((await supervisor.flush()).ok, true);
    assert.equal(shadow.neutralize(handle).ok, true);
    assert.equal(shadow.destroyDevice(handle).ok, true);
    const flushPromise = supervisor.flush();
    assert.equal(ops.length, 2, 'queued effects have not run before the microtask queue drains');
    assert.equal((await flushPromise).ok, true);
    assert.equal(peer.devices.has(real), false);
    assert.deepEqual(ops, ['createDevice', 'applyInput', 'neutralizeInput', 'destroyDevice']);
    assert.equal(peer.stats().neutralized, 1);
    assert.equal(peer.stats().destroyed, 1);
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 150});
  }
});

test('RP-03 bridge: watchdog сохраняет lastWatchdog и не валит supervisor', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const events = [];
  const failures = [];
  const {supervisor, fake} = fakeSupervisor(peer, {
    allowMock: true, onEvent: e => events.push(e), onFailure: f => failures.push(f),
  });
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    const child = fake.children[0].child;
    emitFrame(child, JSON.stringify({
      v: PROTOCOL_VERSION, event: 'watchdog',
      data: {
        reason: 'DEVICE_LEASE_EXPIRED', leaseMs: 400, atMs: 1200, overdueMs: 0,
        neutralObserved: true, devices: [],
      },
    }));
    assert.equal(supervisor.lastWatchdog.reason, 'DEVICE_LEASE_EXPIRED');
    assert.equal(supervisor.lastWatchdog.leaseMs, 400);
    assert.equal(supervisor.lastWatchdog.atMs, 1200);
    assert.ok(events.some(e => e.type === 'watchdog' && e.reason === 'DEVICE_LEASE_EXPIRED'));
    assert.equal(failures.length, 0);
    const st = supervisor.status();
    assert.equal(st.failed, false);
    assert.equal(st.readyForInput, true);
    const created = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'wd-pad', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, true);
    assert.equal((await supervisor.flush()).ok, true);
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 150});
  }
});

test('RP-03 bridge: unexpected exit/closed → failed, onEvent/onFailure, pending/следующие вызовы отклонены; без unhandled', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const events = [];
  const failures = [];
  const {supervisor, fake} = fakeSupervisor(peer, {
    allowMock: true, onEvent: e => events.push(e), onFailure: f => failures.push(f),
  });
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    assert.equal(shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'exit-pad', ownerEpoch: 1, logicalSlot: 1,
    }).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    const handle = [...shadow.contexts.keys()][0];
    const child = fake.children[0].child;
    child.exitCode = 7;
    child.emit('exit', 7, null);
    child.emit('close', 7, null);
    const st = supervisor.status();
    assert.equal(st.failed, true);
    assert.equal(st.readyForInput, false);
    assert.equal(st.failure.code, 'BACKEND_ERROR');
    assert.equal(st.failure.reason, 'DEVICE_HOST_EXIT');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].reason, 'DEVICE_HOST_EXIT');
    assert.ok(events.some(e => e.type === 'exit' && e.expected === false));
    assert.ok(events.some(e => e.type === 'failure' && e.reason === 'DEVICE_HOST_EXIT'));
    const flush = await supervisor.flush();
    assert.equal(flush.ok, false);
    assert.equal(flush.reason, 'DEVICE_HOST_EXIT');
    const arm = shadow.arm(handle, {generation: 1, ownerEpoch: 1});
    assert.equal(arm.ok, false);
    assert.equal(arm.reason, 'DEVICE_HOST_EXIT');
    const apply = await supervisor.applyInput({handle, report: modelPadReport(), generation: 1, ownerEpoch: 1});
    assert.equal(apply.ok, false);
    assert.equal(apply.reason, 'DEVICE_HOST_EXIT');
    const again = await supervisor.applyInput({handle, report: modelPadReport(), generation: 1, ownerEpoch: 1});
    assert.equal(again.ok, false);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(unhandled.length, 0, 'no unhandled rejections');
    assert.equal(failures.length, 1, 'failure callback fires once');
    const closed = await supervisor.close({emergency: true, timeoutMs: 100});
    assert.equal(closed.ok, true);
    assert.equal(closed.closed, true);
    const closedAgain = await supervisor.close();
    assert.equal(closedAgain.ok, true);
    assert.equal(closedAgain.alreadyClosed, true);
    const startAgain = await supervisor.start();
    assert.equal(startAgain.ok, false);
    assert.equal(startAgain.detail, 'CLOSED');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    await supervisor.close({emergency: true, timeoutMs: 100}).catch(() => {});
  }
});

test('RP-03 bridge: protocol_error → failed; клиентский сбой маппится в typed отказ без исключений', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const events = [];
  const failures = [];
  const {supervisor, handler} = fakeSupervisor(peer, {
    allowMock: true, onEvent: e => events.push(e), onFailure: f => failures.push(f),
  });
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    handler.mode = 'stale-id';
    const res = await supervisor.healthCheck();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'BACKEND_ERROR');
    assert.equal(res.detail, 'PROTOCOL_ERROR');
    const st = supervisor.status();
    assert.equal(st.failed, true);
    assert.equal(st.failure.detail, 'PROTOCOL_ERROR');
    assert.ok(events.some(e => e.type === 'protocol_error' && e.detail === 'UNKNOWN_REPLY_ID'));
    assert.equal(failures.length, 1);
    const created = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'proto-pad', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, false);
    assert.equal(created.detail, 'PROTOCOL_ERROR');
    const flushed = await supervisor.flush();
    assert.equal(flushed.ok, false);
    assert.equal(flushed.detail, 'PROTOCOL_ERROR');
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 100});
  }
});

test('RP-03 bridge: REQUEST_TIMEOUT на applyInput → failed fail-closed, pending отклонены, no unhandled', async () => {
  const unhandled = [];
  const onUnhandled = reason => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const {supervisor, handler, fake} = fakeSupervisor(peer, {allowMock: true, requestTimeoutMs: 70});
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    const created = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'timeout-pad', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, true);
    const handle = created.handle;
    assert.equal(shadow.arm(handle, {generation: 1, ownerEpoch: 1}).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    const real = shadow.realHandle(handle);
    assert.match(real, /^vh-/);
    handler.mode = 'silent';
    const pending = supervisor.applyInput({handle: real, report: modelPadReport(), generation: 1, ownerEpoch: 1});
    const result = await pending;
    assert.equal(result.ok, false);
    assert.equal(result.code, 'BACKEND_ERROR');
    assert.equal(result.detail, 'REQUEST_TIMEOUT');
    const st = supervisor.status();
    assert.equal(st.failed, true);
    assert.equal(st.failure.detail, 'REQUEST_TIMEOUT');
    assert.equal(supervisor.client.alive, false);
    assert.equal(fake.children[0].child.killed, true);
    assert.equal(shadow.applyInput(handle, {generation: 1, report: modelPadReport(), ownerEpoch: 1}).ok, false);
    assert.equal(shadow.neutralize(handle).ok, false);
    const lateEffect = supervisor.queueEffect('neutralize', {placeholder: handle});
    const late = await lateEffect;
    assert.equal(late.ok, false);
    assert.equal(late.detail, 'REQUEST_TIMEOUT');
    const flush = await supervisor.flush();
    assert.equal(flush.ok, false);
    assert.equal(flush.detail, 'REQUEST_TIMEOUT');
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(unhandled.length, 0, 'no unhandled rejections');
  } finally {
    process.removeListener('unhandledRejection', onUnhandled);
    await supervisor.close({emergency: true, timeoutMs: 100});
  }
});

test('RP-03 bridge: start fail-closed — invalid launch, spawn error/timeout, повторный start тот же отказ', async () => {
  // Invalid launch: never throws, typed refusal, repeated calls reuse the promise.
  {
    const sup = new DeviceHostSupervisor({});
    const p1 = sup.start();
    const p2 = sup.start();
    assert.equal(p1, p2);
    const res = await p1;
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_ARGUMENT');
    assert.equal(res.detail, 'LAUNCH');
    const st = sup.status();
    assert.equal(st.failed, true);
    assert.equal(st.started, false);
    assert.equal(st.readyForInput, false);
    assert.equal(st.launchMode, 'unknown');
    assert.equal(sup.statusUi().driver, 'UNAVAILABLE');
    assert.equal(await sup.start(), res);
    const closed = await sup.close();
    assert.equal(closed.ok, true);
    assert.equal((await sup.close()).alreadyClosed, true);
  }
  // Spawn throws synchronously: DeviceHostClient catches and returns SPAWN_FAILED.
  {
    const sup = new DeviceHostSupervisor({
      launch: {command: 'host', args: ['--mock']},
      spawn: () => { throw new Error('spawn boom'); },
    });
    const res = await sup.start();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'BACKEND_ERROR');
    assert.equal(res.detail, 'SPAWN_FAILED');
    assert.equal(sup.status().failed, true);
    assert.equal(sup.status().failure.detail, 'SPAWN_FAILED');
    assert.equal((await sup.applyInput({handle: 'vh-' + '0'.repeat(32), report: modelPadReport(), generation: 1})).detail, 'SPAWN_FAILED');
    await sup.close();
  }
  // Silent host: start timeout -> typed REQUEST_TIMEOUT, child killed, failed latched.
  {
    const peer = new MockDeviceHost();
    const {supervisor: sup, fake} = fakeSupervisor(peer, {
      allowMock: true, startTimeoutMs: 60, requestTimeoutMs: 500,
    });
    const handler = fake.children; // silence handler before start via separate path below
    void handler;
    const handlerObj = normalHandler(peer);
    handlerObj.mode = 'silent';
    const fakeSilent = makeFakeSpawn(handlerObj);
    const silentSup = new DeviceHostSupervisor({
      launch: {command: 'host', args: ['--mock']},
      spawn: fakeSilent.spawnFn, startTimeoutMs: 60, requestTimeoutMs: 500, allowMock: true,
    });
    const res = await silentSup.start();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'BACKEND_ERROR');
    assert.equal(res.detail, 'REQUEST_TIMEOUT');
    const st = silentSup.status();
    assert.equal(st.failed, true);
    assert.equal(st.failure.detail, 'REQUEST_TIMEOUT');
    assert.equal(fakeSilent.children.length, 1);
    assert.equal(fakeSilent.children[0].child.killed, true);
    assert.equal(silentSup.client.alive, false);
    const shadow = new ShadowDeviceBackend({supervisor: silentSup});
    assert.equal(shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'no-start', ownerEpoch: 1, logicalSlot: 1,
    }).ok, false);
    assert.equal(await silentSup.start(), res);
    await silentSup.close({emergency: true, timeoutMs: 100});
  }
});

test('RP-03 bridge: close идемпотентен, дожидает очередь, запрещает новые эффекты и start', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const {supervisor} = fakeSupervisor(peer, {allowMock: true});
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    const created = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'close-pad', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, true);
    const handle = created.handle;
    assert.equal(shadow.arm(handle, {generation: 1, ownerEpoch: 1}).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    assert.equal(shadow.destroyDevice(handle).ok, true);
    const p1 = supervisor.close({emergency: true, timeoutMs: 300});
    const p2 = supervisor.close();
    assert.equal(p1, p2);
    const closed = await p1;
    assert.equal(closed.ok, true);
    assert.equal(closed.closed, true);
    assert.equal(closed.failed, null);
    assert.equal(peer.devices.size, 0, 'queued destroy drained before close');
    assert.equal(peer.stats().destroyed, 1);
    assert.equal(supervisor.client.alive, false);
    const st = supervisor.status();
    assert.equal(st.started, false);
    assert.equal(st.readyForInput, false);
    assert.equal(st.readyForSystem, false);
    const again = await supervisor.close();
    assert.equal(again.ok, true);
    assert.equal(again.alreadyClosed, true);
    const afterCreate = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'after-close', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(afterCreate.ok, false);
    assert.equal(afterCreate.detail, 'CLOSED');
    const queued = await supervisor.queueEffect('emergencyStop', {});
    assert.equal(queued.ok, false);
    assert.equal(queued.detail, 'CLOSED');
    const apply = await supervisor.applyInput({handle, report: modelPadReport(), generation: 1, ownerEpoch: 1});
    assert.equal(apply.ok, false);
    assert.equal(apply.detail, 'CLOSED');
    const startAgain = await supervisor.start();
    assert.equal(startAgain.ok, false);
    assert.equal(startAgain.detail, 'CLOSED');
    assert.equal(supervisor.statusUi().driver, 'UNAVAILABLE');
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 150});
  }
});

// ------------------------------------------ native C# --mock bridge integration

test('RP-03 bridge: native C# --mock через Supervisor+Shadow+PlayCoordinator: create/arm/apply/pause/resume/revoke/destroy/close', {skip: skipNoBinary}, async () => {
  const leaseMs = 2000;
  const launch = launchSpec({dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs});
  const events = [];
  const failures = [];
  const supervisor = new DeviceHostSupervisor({
    launch, allowMock: true, sessionRef: 'sess-bridge-1', requestTimeoutMs: 1500,
    onEvent: e => events.push(e), onFailure: f => failures.push(f),
  });
  try {
    const started = await supervisor.start();
    assert.equal(started.ok, true, JSON.stringify(started));
    assert.equal(started.mode, 'mock');
    assert.equal(started.info.backend, 'mock');
    assert.equal(started.info.status, 'READY');
    assert.equal(started.probe.readOnly, true);
    const st = supervisor.status();
    assert.equal(st.mode, 'mock');
    assert.equal(st.backend, 'mock');
    assert.equal(st.driverInstalled, false);
    assert.equal(st.elevated, false);
    assert.equal(st.readyForSystem, false);
    assert.equal(st.readyForInput, true);
    const ui = supervisor.statusUi();
    assert.equal(ui.driver, 'MOCK');
    assert.equal(ui.pad, 'MOCK');
    assert.equal(ui.keyboard, 'MOCK');
    assert.equal(ui.mouse, 'MOCK');
    for (const key of ['driver', 'pad', 'keyboard', 'mouse']) assert.notEqual(ui[key], 'AVAILABLE');

    const shadow = new ShadowDeviceBackend({supervisor});
    assert.equal(shadow.defaultProfile('pad'), 'xbox-360-wired');
    let idSeq = 0;
    const coordinator = new PlayCoordinator({
      sessionId: 'sess-bridge-1', backend: shadow, activeLeaseMs: 5000, idFactory: () => ++idSeq,
    });
    assert.equal(coordinator.prepareSession({
      roomRef: 'room-bridge', hostId: 'host', participants: ['host', 'guest'],
    }).ok, true);
    assert.equal(coordinator.activateSession({target: {id: 'game-bridge'}, consent: true}).ok, true);
    const offered = coordinator.offerGrant({participantId: 'guest', slot: 1, mode: 'pad', actorId: 'host'});
    assert.equal(offered.ok, true, JSON.stringify(offered));
    const grantId = offered.grant.grantId;
    const generation = offered.grant.generation;
    const accepted = coordinator.acceptGrant({participantId: 'guest', grantId, generation});
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    const placeholder = accepted.device.backendHandle;
    assert.match(placeholder, /^sh-/);
    assert.equal(accepted.device.xinputIndex, null, 'placeholder has no real XInput index yet');
    assert.equal(shadow.realHandle(placeholder), null);
    assert.equal((await supervisor.flush()).ok, true);
    const real = shadow.realHandle(placeholder);
    assert.match(real, /^vh-[a-f0-9]{32}$/);
    assert.equal(supervisor.realHandle(placeholder), real);
    const ctx = shadow.context(placeholder);
    assert.equal(ctx.realHandle, real);
    assert.equal(ctx.type, 'pad');
    assert.equal(ctx.hostType, 'gamepad');
    assert.equal(ctx.profile, 'xbox-360-wired');
    assert.equal(ctx.logicalSlot, 1);
    assert.equal(ctx.ownerEpoch, 1);
    assert.equal(ctx.generation, generation);
    assert.equal(ctx.xinputIndex, 1);
    assert.match(ctx.identityToken, /^vi-/);
    assert.equal(supervisor.backend.contexts.has(real), true);
    const initialState = await supervisor.backend.getDeviceState({handle: real});
    assert.equal(initialState.ok, true, JSON.stringify(initialState));
    assert.equal(initialState.device.state, 'neutral');
    assert.equal(initialState.device.identityKey, ctx.identityKey);

    const snap = modelPadReport();
    snap.buttons[0] = 1;
    snap.axes[0] = 0.25;
    const appliedLocal = coordinator.applySnapshot({
      participantId: 'guest', epoch: 1, grantId, generation, round: 0, seq: 1, snapshot: snap,
    });
    assert.equal(appliedLocal.ok, true, JSON.stringify(appliedLocal));
    const appliedHost = await supervisor.applyInput({
      handle: real, report: snap, generation, logicalSlot: 1, ownerEpoch: 1,
    });
    assert.equal(appliedHost.ok, true, JSON.stringify(appliedHost));
    assert.equal(appliedHost.state, 'active');
    assert.equal(appliedHost.appliedCount, 1);
    const activeState = await supervisor.backend.getDeviceState({handle: real});
    assert.equal(activeState.ok, true);
    assert.equal(activeState.device.state, 'active');
    assert.equal(activeState.device.appliedCount, 1);

    // Pause: coordinator neutralizes the device; host neutralizes on flush.
    const paused = coordinator.pauseGrant({grantId, generation, actorId: 'host', reason: 'USER_REVOKE'});
    assert.equal(paused.ok, true, JSON.stringify(paused));
    assert.equal((await supervisor.flush()).ok, true);
    const neutralState = await supervisor.backend.getDeviceState({handle: real});
    assert.equal(neutralState.ok, true);
    assert.equal(neutralState.device.state, 'neutral');
    assert.equal(neutralState.device.armed, false);
    assert.equal((await supervisor.healthCheck()).activeDevices, 0);

    // Resume (round 1): neutralize -> newLease/arm -> applyInput must pass.
    assert.equal(coordinator.resumeGrant({participantId: 'guest', grantId, generation, round: 0}).ok, false);
    const resumed = coordinator.resumeGrant({participantId: 'guest', grantId, generation, round: 1});
    assert.equal(resumed.ok, true, JSON.stringify(resumed));
    assert.equal(resumed.device.deviceId, accepted.device.deviceId);
    assert.equal(resumed.device.backendHandle, placeholder);
    assert.equal((await supervisor.flush()).ok, true);
    const snap2 = modelPadReport();
    snap2.buttons[1] = 1;
    snap2.axes[1] = 0.5;
    const appliedLocal2 = coordinator.applySnapshot({
      participantId: 'guest', epoch: 1, grantId, generation, round: 1, seq: 1, snapshot: snap2,
    });
    assert.equal(appliedLocal2.ok, true, JSON.stringify(appliedLocal2));
    const appliedHost2 = await supervisor.applyInput({
      handle: real, report: snap2, generation, logicalSlot: 1, ownerEpoch: 1,
    });
    assert.equal(appliedHost2.ok, true, JSON.stringify(appliedHost2));
    assert.notEqual(appliedHost2.code, 'STALE_GENERATION');
    assert.equal(appliedHost2.appliedCount, 2);
    const activeState2 = await supervisor.backend.getDeviceState({handle: real});
    assert.equal(activeState2.ok, true);
    assert.equal(activeState2.device.state, 'active');
    assert.equal(activeState2.device.appliedCount, 2);

    // Revoke neutralizes but keeps the device identity until session close.
    const revoked = coordinator.revokeGrant({grantId, generation, actorId: 'host', reason: 'USER_REVOKE'});
    assert.equal(revoked.ok, true, JSON.stringify(revoked));
    assert.equal((await supervisor.flush()).ok, true);
    const revokedState = await supervisor.backend.getDeviceState({handle: real});
    assert.equal(revokedState.ok, true);
    assert.equal(revokedState.device.state, 'neutral');
    assert.equal((await supervisor.healthCheck()).activeDevices, 0);

    // Close session: destroy effect removes the device on the real host.
    const closedSession = coordinator.closeSession();
    assert.equal(closedSession.ok, true, JSON.stringify(closedSession));
    assert.equal(closedSession.devices.length, 1);
    assert.equal((await supervisor.flush()).ok, true);
    assert.equal(supervisor.backend.contexts.size, 0);
    assert.equal(supervisor.placeholderInfo(placeholder), null);
    assert.equal(shadow.context(placeholder), null);
    const healthAfter = await supervisor.healthCheck();
    assert.equal(healthAfter.ok, true, JSON.stringify(healthAfter));
    assert.equal(healthAfter.healthy, true);
    assert.equal(healthAfter.activeDevices, 0);
    assert.equal(failures.length, 0, 'no supervisor failures: ' + JSON.stringify(failures));
    assert.equal(events.some(e => e.type === 'failure'), false);
    assert.equal(supervisor.client.alive, true);

    const closed = await supervisor.close({emergency: true, timeoutMs: 400});
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.closed, true);
    assert.equal(supervisor.client.alive, false);
    assert.equal(supervisor.status().started, false);
    assert.equal(supervisor.status().readyForInput, false);
    assert.equal(supervisor.client._child && supervisor.client._child.exitCode !== null, true);
    const closedAgain = await supervisor.close({emergency: true, timeoutMs: 400});
    assert.equal(closedAgain.ok, true);
    assert.equal(closedAgain.alreadyClosed, true);
    const restart = await supervisor.start();
    assert.equal(restart.ok, false);
    assert.equal(restart.detail, 'CLOSED');
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 300}).catch(() => {});
  }
});

test('RP-03 bridge: native C# --mock neutralize → newLease/arm → applyInput после resume без STALE_GENERATION/LEASE_REPLAY', {skip: skipNoBinary}, async () => {
  const launch = launchSpec({dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs: 2000});
  const supervisor = new DeviceHostSupervisor({
    launch, allowMock: true, sessionRef: 'sess-resume-1', requestTimeoutMs: 1500,
  });
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    const created = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'resume-pad-1', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, true, JSON.stringify(created));
    const placeholder = created.handle;
    assert.equal(shadow.arm(placeholder, {generation: 1, ownerEpoch: 1}).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    const real = shadow.realHandle(placeholder);
    assert.match(real, /^vh-/);
    const lease1 = supervisor.placeholderInfo(placeholder).leaseId;
    assert.equal(typeof lease1, 'string');
    const first = await supervisor.applyInput({handle: real, report: modelPadReport(), generation: 1, ownerEpoch: 1});
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.appliedCount, 1);
    assert.equal(peerState(await supervisor.backend.getDeviceState({handle: real})), 'active');

    assert.equal(shadow.neutralize(placeholder).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    assert.equal(peerState(await supervisor.backend.getDeviceState({handle: real})), 'neutral');
    assert.equal(shadow.applyInput(placeholder, {generation: 1, report: modelPadReport(), ownerEpoch: 1}).ok, false);

    assert.equal(shadow.arm(placeholder, {generation: 1, ownerEpoch: 1}).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    const lease2 = supervisor.placeholderInfo(placeholder).leaseId;
    assert.notEqual(lease2, lease1, 'newLease issues a fresh leaseId');
    assert.equal(peerState(await supervisor.backend.getDeviceState({handle: real})), 'neutral');
    const snap = modelPadReport();
    snap.axes[1] = 0.5;
    const second = await supervisor.applyInput({handle: real, report: snap, generation: 1, ownerEpoch: 1});
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.notEqual(second.code, 'STALE_GENERATION');
    assert.notEqual(second.detail, 'LEASE_REPLAY');
    assert.equal(second.appliedCount, 2);
    assert.equal(second.leaseId, lease2);
    const state2 = await supervisor.backend.getDeviceState({handle: real});
    assert.equal(state2.ok, true);
    assert.equal(state2.device.state, 'active');
    assert.equal(state2.device.leaseId, lease2);

    assert.equal(shadow.destroyDevice(placeholder).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    assert.equal(supervisor.backend.contexts.size, 0);
    assert.equal((await supervisor.healthCheck()).activeDevices, 0);
    await supervisor.close({emergency: true, timeoutMs: 400});
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 300}).catch(() => {});
  }
});

function peerState(reply) {
  return reply && reply.ok === true && reply.device ? reply.device.state : null;
}

test('RP-03 bridge: native C# --mock watchdog событие сохраняется, supervisor остаётся жив, re-arm/apply после watchdog проходит', {skip: skipNoBinary}, async () => {
  const leaseMs = 250;
  const launch = launchSpec({dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs});
  const events = [];
  const supervisor = new DeviceHostSupervisor({
    launch, allowMock: true, sessionRef: 'sess-wd-1', requestTimeoutMs: 1500,
    onEvent: e => events.push(e),
  });
  const shadow = new ShadowDeviceBackend({supervisor});
  try {
    assert.equal((await supervisor.start()).ok, true);
    const created = shadow.createDevice({
      type: 'pad', profile: 'xbox-360-wired', identityKey: 'wd-native-pad', ownerEpoch: 1, logicalSlot: 1,
    });
    assert.equal(created.ok, true);
    const placeholder = created.handle;
    assert.equal(shadow.arm(placeholder, {generation: 1, ownerEpoch: 1}).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    const real = shadow.realHandle(placeholder);
    const first = await supervisor.applyInput({handle: real, report: modelPadReport(), generation: 1, ownerEpoch: 1});
    assert.equal(first.ok, true, JSON.stringify(first));
    const watchdog = await waitFor(() => supervisor.lastWatchdog, 900);
    assert.ok(watchdog, 'native watchdog event not observed');
    assert.equal(watchdog.reason, 'DEVICE_LEASE_EXPIRED');
    assert.equal(watchdog.leaseMs, leaseMs);
    assert.equal(watchdog.neutralObserved, true);
    assert.equal(supervisor.status().failed, false);
    assert.equal(supervisor.status().readyForInput, true);
    assert.ok(events.some(e => e.type === 'watchdog'));
    assert.equal(peerState(await supervisor.backend.getDeviceState({handle: real})), 'neutral');

    // Watchdog neutralized the host device; explicit neutralize + arm issues a fresh lease.
    assert.equal(shadow.neutralize(placeholder).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    assert.equal(shadow.arm(placeholder, {generation: 1, ownerEpoch: 1}).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    const snap = modelPadReport();
    snap.buttons[2] = 1;
    const second = await supervisor.applyInput({handle: real, report: snap, generation: 1, ownerEpoch: 1});
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(second.appliedCount, 2);
    assert.equal(peerState(await supervisor.backend.getDeviceState({handle: real})), 'active');
    assert.equal(shadow.destroyDevice(placeholder).ok, true);
    assert.equal((await supervisor.flush()).ok, true);
    await supervisor.close({emergency: true, timeoutMs: 400});
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 300}).catch(() => {});
  }
});

test('RP-03 diagnostics: DeviceHost exit code and stderr reach client/supervisor failure without leaking frames', async () => {
  const stderrText = 'Fatal: failed to open HIDMaestro device interface (0x80070005)\n';
  const handler = {
    write() { /* never reply: child dies during hello */ },
    onSpawn(child) {
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from(stderrText));
        child.exitCode = 13;
        child.emit('exit', 13, null);
        child.emit('close', 13, null);
      });
    },
  };
  const fake = makeFakeSpawn(handler);
  const events = [];
  const client = new DeviceHostClient({
    launch: {command: 'host', args: ['--allow-real-backend']},
    spawn: fake.spawnFn, requestTimeoutMs: 400, elevationCheck: () => false, onEvent: e => events.push(e),
  });
  const hello = await client.start();
  assert.equal(hello.ok, false);
  assert.equal(hello.code, 'BACKEND_ERROR');
  assert.equal(hello.detail, 'DEVICE_HOST_EXIT');
  assert.equal(hello.exitCode, 13);
  assert.match(hello.stderr, /failed to open HIDMaestro device interface/);
  assert.equal(events.some(e => e.type === 'exit' && e.expected === false && e.exitCode === 13), true);

  // A fresh supervisor surfaces the same real diagnostics on the typed failure.
  const fake2 = makeFakeSpawn({
    write() {},
    onSpawn(child) {
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from(stderrText));
        child.exitCode = 13;
        child.emit('exit', 13, null);
        child.emit('close', 13, null);
      });
    },
  });
  const failures = [];
  const supervisor = new DeviceHostSupervisor({
    launch: {command: 'host', args: ['--allow-real-backend']},
    spawn: fake2.spawnFn, requestTimeoutMs: 400, elevationCheck: () => false,
    onFailure: failure => failures.push(failure),
  });
  const started = await supervisor.start();
  assert.equal(started.ok, false);
  assert.equal(started.detail, 'DEVICE_HOST_EXIT');
  assert.equal(started.exitCode, 13);
  assert.match(started.stderr, /HIDMaestro device interface/);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].exitCode, 13);
  assert.equal(supervisor.status().failed, true);
  assert.equal(supervisor.status().failure.exitCode, 13);
  assert.equal(supervisor.status().failure.detail, 'DEVICE_HOST_EXIT');
  assert.equal(supervisor.statusUi().driver, 'UNAVAILABLE');
  await supervisor.close({emergency: true, timeoutMs: 100});

  // Synchronous spawn exceptions keep the errno/message for the UI.
  const sup = new DeviceHostSupervisor({
    launch: {command: 'C:/missing/CraftCodeLink.DeviceHost.exe', args: ['--allow-real-backend']},
    spawn: () => { const error = new Error('spawn C:/missing/CraftCodeLink.DeviceHost.exe ENOENT'); error.code = 'ENOENT'; throw error; },
  });
  const spawnFail = await sup.start();
  assert.equal(spawnFail.ok, false);
  assert.equal(spawnFail.detail, 'SPAWN_FAILED');
  assert.match(spawnFail.spawnError, /ENOENT/);
  assert.match(sup.status().failure.spawnError, /ENOENT/);
  await sup.close();
});

test('RP-03 diagnostics: failed start waits briefly for delayed child exit so exitCode/stderr are not lost', async () => {
  const stderrText = 'Fatal: delayed DeviceHost exit after start timeout (0x80070005)\n';
  const handler = {
    write() { /* silent host: hello times out, kill exits slightly later */ },
    onSpawn(child) {
      child.kill = () => {
        child.killCount += 1;
        child.killed = true;
        setTimeout(() => {
          child.stderr.emit('data', Buffer.from(stderrText));
          child.exitCode = 9;
          child.emit('exit', 9, null);
          child.emit('close', 9, null);
        }, 40);
      };
    },
  };
  const fake = makeFakeSpawn(handler);
  const client = new DeviceHostClient({
    launch: {command: 'host', args: ['--allow-real-backend']},
    spawn: fake.spawnFn, requestTimeoutMs: 400, startTimeoutMs: 60, elevationCheck: () => false,
  });
  const hello = await client.start();
  assert.equal(hello.ok, false);
  assert.equal(hello.detail, 'REQUEST_TIMEOUT');
  assert.equal(hello.exitCode, 9);
  assert.match(hello.stderr, /delayed DeviceHost exit/);

  const fake2 = makeFakeSpawn({...handler, onSpawn: handler.onSpawn});
  const supervisor = new DeviceHostSupervisor({
    launch: {command: 'host', args: ['--allow-real-backend']},
    spawn: fake2.spawnFn, requestTimeoutMs: 400, startTimeoutMs: 60, elevationCheck: () => false,
  });
  const started = await supervisor.start();
  assert.equal(started.ok, false);
  assert.equal(started.detail, 'REQUEST_TIMEOUT');
  assert.equal(started.exitCode, 9);
  assert.match(started.stderr, /delayed DeviceHost exit/);
  assert.equal(supervisor.status().failure.exitCode, 9);
  assert.match(supervisor.status().failure.stderr, /delayed DeviceHost exit/);
  await supervisor.close({emergency: true, timeoutMs: 100});
});

test('RP-03 bridge: supervisor.restart relaunches the child cleanly and clears a failed latch', async () => {
  const peer = new MockDeviceHost({leaseMs: 400, now: () => 1000});
  const fake = makeFakeSpawn(normalHandler(peer));
  const events = [];
  const supervisor = new DeviceHostSupervisor({
    launch: {command: 'CraftCodeLink.DeviceHost', args: ['--mock']},
    spawn: fake.spawnFn, requestTimeoutMs: 500, allowMock: true, onEvent: e => events.push(e),
    elevationCheck: () => false,
  });
  try {
    assert.equal((await supervisor.start()).ok, true);
    assert.equal(fake.children.length, 1);
    const restarted = await supervisor.restart();
    assert.equal(restarted.ok, true, JSON.stringify(restarted));
    assert.equal(fake.children.length, 2, 'restart spawns a fresh child once');
    assert.equal(supervisor.status().started, true);
    assert.equal(supervisor.status().failed, false);
    assert.equal(supervisor.client.alive, true);
    assert.equal((await supervisor.healthCheck()).ok, true);
    // A failed start (e.g. stale driver probe path) can be retried explicitly.
    fake.children[1].child.exitCode = 9;
    fake.children[1].child.emit('exit', 9, null);
    fake.children[1].child.emit('close', 9, null);
    assert.equal(supervisor.status().failed, true);
    assert.equal(supervisor.status().failure.exitCode, 9);
    const recovered = await supervisor.restart();
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(fake.children.length, 3);
    assert.equal(supervisor.status().failed, false);
    await supervisor.close({emergency: true, timeoutMs: 100});
  } finally {
    await supervisor.close({emergency: true, timeoutMs: 100}).catch(() => {});
  }
});
