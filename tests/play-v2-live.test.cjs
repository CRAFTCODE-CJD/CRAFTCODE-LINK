'use strict';

// TD-A01/A02 live integration tests: real main playIPC runtime (PlayCoordinator,
// DeviceHostModelBackend or async DeviceHostSupervisor + ShadowDeviceBackend,
// TransportV2Host/Endpoint), real renderer PlayWire v2, and RoomMedia peer
// capability/channelId wiring. No driver, elevation, VM or real network is used.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { playIPC } = require('../src/play/ipc.cjs');
const { DeviceHostModelBackend, DeviceHostSupervisor, launchSpec } = require('../src/play/device-host.cjs');
const { neutralSnapshot } = require('../src/play/model/snapshot.cjs');
const { DiagnosticsManager } = require('../src/diag/manager.cjs');
const { validateEvent } = require('../src/diag/schema.cjs');

const CHANNEL = 'wire-live-test-1';
const TARGET = { window: 4, process: 5, thread: 6, started: '7' };
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(check, { timeout = 2500, interval = 15 } = {}) {
  const until = Date.now() + timeout;
  let last;
  while (Date.now() < until) {
    last = await check();
    if (last) return last;
    await wait(interval);
  }
  throw new Error('waitFor timeout');
}

function resolveTempHost() {
  const temp = os.tmpdir();
  const dotnet = process.env.CRAFTCODE_DOTNET || path.join(temp, 'opencode', 'dotnet10', 'dotnet.exe');
  const dll = process.env.CRAFTCODE_DEVICEHOST_DLL || path.join(temp, 'opencode', 'devicehost-out', 'CraftCodeLink.DeviceHost.dll');
  if (fs.existsSync(dotnet) && fs.existsSync(dll)) return { dotnet, dll };
  return null;
}
const tempHost = resolveTempHost();
const skipNoBinary = tempHost ? false : 'DeviceHost binary not built in temp (sync live tests still run)';

function createPair(t, { hostOptions = {}, guestOptions = {}, hostId = 'host', guestId = 'guest-1', channel = CHANNEL } = {}) {
  let hostHandler = null;
  let guestHandler = null;
  const state = { hostSnap: null, guestSnap: null, hostPackets: [], guestPackets: [], errors: [], routeChannel: { value: channel } };
  const target = { ...TARGET };
  const hostRoute = peer => peer === guestId ? {
    room: {}, role: 'host', link: { route: 'lan', card: { device: 'dev-guest', id: 'person-guest' } }, wire: { wireId: state.routeChannel.value },
  } : null;
  const guestRoute = peer => peer === hostId ? {
    room: {}, role: 'guest', link: { route: 'lan', card: { device: 'dev-host', id: 'person-host' } }, wire: { wireId: state.routeChannel.value },
  } : null;
  const relayToGuest = event => {
    if (event.type === 'play-packet') {
      state.hostPackets.push(event);
      setImmediate(() => {
        try { guestHandler({ op: 'receive', peer: hostId, channel: event.channel, data: event.data, fast: event.fast }); }
        catch (error) { state.errors.push(error); }
      });
    } else if (event.type === 'play-status') state.hostSnap = event.snapshot;
  };
  const relayToHost = event => {
    if (event.type === 'play-packet') {
      state.guestPackets.push(event);
      setImmediate(() => {
        try { hostHandler({ op: 'receive', peer: guestId, channel: event.channel, data: event.data, fast: event.fast }); }
        catch (error) { state.errors.push(error); }
      });
    } else if (event.type === 'play-status') state.guestSnap = event.snapshot;
  };
  const host = playIPC({
    handle: (_, fn) => { hostHandler = fn; },
    route: hostRoute,
    role: () => 'host',
    roomInfo: () => ({ role: 'host', selfId: hostId, hostId, peers: [{ id: hostId }, { id: guestId }] }),
    emit: relayToGuest,
    focused: () => true,
    shortcut: { register: () => true, unregister: () => {} },
    now: () => performance.now(),
    ...hostOptions,
  });
  const guest = playIPC({
    handle: (_, fn) => { guestHandler = fn; },
    route: guestRoute,
    role: () => 'guest',
    roomInfo: () => ({ role: 'guest', selfId: guestId, hostId, peers: [{ id: hostId }, { id: guestId }] }),
    emit: relayToHost,
    focused: () => true,
    shortcut: { register: () => true, unregister: () => {} },
    now: () => performance.now(),
    ...guestOptions,
  });
  t.after(async () => {
    try { await host.close(); } catch {}
    try { await guest.close(); } catch {}
  });
  return {
    host, guest, state, target,
    callHost: raw => hostHandler(raw),
    callGuest: raw => guestHandler(raw),
    bindHost: () => hostHandler({ op: 'bind', peer: guestId, channel }),
    bindGuest: () => guestHandler({ op: 'bind', peer: hostId, channel }),
    share: () => {
      host.selection('tok', target);
      return hostHandler({ op: 'share', token: 'tok' });
    },
    offer: (slot = 2, mode = 'pad') => hostHandler({ op: 'offer', token: 'tok', peer: guestId, channel, slot, mode }),
    accept: () => {
      const row = state.guestSnap?.peers?.find(peer => peer.peer === hostId && peer.grant);
      return row ? guestHandler({ op: 'accept', peer: hostId, channel, grant: row.grant }) : false;
    },
    sample: snapshot => guestHandler({ op: 'sample', peer: hostId, channel, snapshot }),
    stopHost: (reason = 'USER_REVOKE') => hostHandler({ op: 'stop', peer: guestId, channel, reason }),
  };
}

function makeSyncHostOptions() {
  const backend = new DeviceHostModelBackend({ sessionRef: 'live-sync' });
  return {
    backend,
    options: {
      v2Backend: backend,
      v2BackendStatus: () => ({ driver: 'AVAILABLE', pad: 'AVAILABLE', keyboard: 'AVAILABLE', mouse: 'AVAILABLE' }),
      v2AllowMock: false,
    },
  };
}

test('TD-A01/A02 live v2: bind → offer → accept → input → stop/close over real playIPC + sync DeviceHost backend', async t => {
  const { backend, options } = makeSyncHostOptions();
  const pair = createPair(t, { hostOptions: options });
  const { state } = pair;
  assert.deepEqual(pair.callHost({ op: 'v2-route', peer: 'guest-1' }), { protocol: 2, channelId: CHANNEL });
  assert.equal(pair.callHost({ op: 'v2-route', peer: 'stranger' }), null);
  assert.equal(pair.callHost({ op: 'bind', peer: 'guest-1', channel: 'bad-channel' }), false, 'v2 channel must equal route wireId');
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.hostSnap.peers?.some(peer => peer.peer === 'guest-1'));
  assert.equal(await pair.callHost({ op: 'seats', token: 'tok' }), 'turn');
  // Idle watch row carries the authenticated wireId before any grant exists.
  const idle = state.hostSnap.peers.find(peer => peer.peer === 'guest-1');
  assert.equal(idle.grant, ''); assert.equal(idle.channel, CHANNEL);
  const offered = await pair.offer(2, 'pad');
  assert.equal(offered.ok, true, JSON.stringify(offered));
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  const guestRow = state.guestSnap.peers.find(peer => peer.peer === 'host');
  assert.equal(guestRow.channel, CHANNEL);
  assert.equal(guestRow.grant, offered.grant.grantId);
  assert.equal(pair.accept(), true);
  await waitFor(() => state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase === 'active'
    && state.guestSnap.peers.find(peer => peer.peer === 'host')?.phase === 'active');
  assert.equal(state.hostSnap.peers.find(peer => peer.peer === 'guest-1').channel, CHANNEL);
  assert.equal(state.guestSnap.peers.find(peer => peer.peer === 'host').channel, CHANNEL);
  const press = neutralSnapshot('pad'); press.buttons[0] = 1;
  const sampled = pair.sample(press);
  assert.equal(sampled.ok, true, JSON.stringify(sampled));
  await waitFor(() => backend.peer.stats().applied >= 1);
  assert.equal(backend.peer.stats().created, 1);
  assert.equal(await pair.stopHost('USER_REVOKE'), true);
  await waitFor(() => !state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.grant
    && !state.guestSnap.peers.find(peer => peer.peer === 'host')?.grant);
  assert.equal(state.guestSnap.peers.find(peer => peer.peer === 'host').channel, CHANNEL);
  assert.equal(state.errors.length, 0);
  await pair.host.close(); await pair.guest.close();
  assert.equal(backend.peer.stats().destroyed, 1);
  assert.equal(backend.peer.stats().devices, 0);
});

test('TD-A01 default live runtime is honest: unavailable backend → NEEDS_INSTALL, no grant/device and no false READY', async t => {
  const pair = createPair(t, {});
  const { state } = pair;
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
  const status = pair.callHost({ op: 'status' });
  assert.equal(status.backend.driver, 'NEEDS_INSTALL');
  assert.equal(status.backend.pad, 'NEEDS_INSTALL');
  assert.equal(status.backend.keyboard, 'NEEDS_INSTALL');
  assert.equal(status.backend.mouse, 'NEEDS_INSTALL');
  const seats = await pair.callHost({ op: 'seats', token: 'tok' });
  assert.equal(seats.ok, false); assert.equal(seats.code, 'NEEDS_INSTALL');
  const refused = await pair.offer(2, 'pad');
  assert.equal(refused.ok, false); assert.equal(refused.code, 'NEEDS_INSTALL');
  assert.equal(state.hostSnap.peers.find(peer => peer.peer === 'guest-1').grant, '');
  assert.equal(state.guestSnap.peers.some(peer => peer.grant), false);
  // Legacy v1 path still returns an explicit cutover refusal on its random channel.
  const legacy = '00000000-0000-4000-8000-000000000001';
  assert.equal(pair.callHost({ op: 'bind', peer: 'guest-1', channel: legacy }), true);
  const legacyOffer = await pair.offer(2, 'pad');
  assert.equal(legacyOffer.ok, false); assert.equal(legacyOffer.code, 'NEEDS_INSTALL');
  assert.equal(legacyOffer.detail, 'SYSTEM_INPUT_NOT_READY');
});

test('TD-A01/A02 reconnect/reset: drop fences the old grant, re-bind negotiates a new one, close destroys the device', async t => {
  const { backend, options } = makeSyncHostOptions();
  const pair = createPair(t, { hostOptions: options });
  const { state } = pair;
  pair.bindHost(); pair.share(); pair.bindGuest();
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
  assert.equal((await pair.offer(3, 'pad')).ok, true);
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  assert.equal(pair.accept(), true);
  await waitFor(() => state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase === 'active');
  assert.equal(backend.peer.stats().created, 1);
  assert.equal(pair.callHost({ op: 'drop', peer: 'guest-1', channel: CHANNEL }), true);
  assert.equal(pair.callGuest({ op: 'drop', peer: 'host', channel: CHANNEL }), true);
  await waitFor(() => !state.hostSnap?.peers?.some(peer => peer.peer === 'guest-1' && peer.grant));
  assert.equal(pair.bindGuest(), true);
  assert.equal(pair.bindHost(), true);
  await waitFor(() => state.hostPackets.filter(event => String(event.data).includes('"op":"welcome"')).length >= 2);
  await waitFor(async () => (await pair.callHost({ op: 'seats', token: 'tok' })) === 'turn');
  const reoffered = await pair.offer(4, 'keyboard');
  assert.equal(reoffered.ok, true, JSON.stringify(reoffered));
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  assert.equal(pair.accept(), true);
  await waitFor(() => state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase === 'active');
  assert.ok(backend.peer.stats().created >= 2);
  // Reset/new runtime: old runtime must be closed and a new session starts clean.
  assert.equal(pair.callHost({ op: 'drop', peer: 'guest-1', channel: CHANNEL }), true);
  await pair.host.reset();
  assert.equal(pair.callHost({ op: 'bind', peer: 'guest-1', channel: CHANNEL }), true);
  await waitFor(() => state.hostSnap?.runtime === 'v2' && !state.hostSnap.peers.some(peer => peer.grant));
  assert.equal(state.errors.length, 0);
});

test('TD-A02 safety H1: emergency fences already queued input frames before they reach the backend', async t => {
  const { backend, options } = makeSyncHostOptions();
  const pair = createPair(t, { hostOptions: options });
  const { state } = pair;
  pair.bindHost(); pair.share(); pair.bindGuest();
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
  assert.equal((await pair.offer(2, 'pad')).ok, true);
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  assert.equal(pair.accept(), true);
  await waitFor(() => state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase === 'active');
  assert.equal(backend.peer.stats().applied, 0);
  // Queue real guest input frames to the host, then press the emergency stop in
  // the same turn. The stop decision must win over every queued frame.
  state.guestPackets.length = 0;
  for (let i = 0; i < 3; i++) {
    const snapshot = neutralSnapshot('pad');
    snapshot.buttons[0] = i % 2 === 0 ? 1 : 0;
    assert.equal(pair.sample(snapshot).ok, true);
  }
  const queued = state.guestPackets.slice();
  assert.ok(queued.length >= 2);
  for (const packet of queued) {
    pair.callHost({ op: 'receive', peer: 'guest-1', channel: CHANNEL, data: packet.data, fast: packet.fast });
  }
  assert.equal(pair.callHost({ op: 'emergency' }), true);
  await wait(180);
  assert.equal(backend.peer.stats().applied, 0, 'queued input applied after emergency');
  await waitFor(() => !(state.hostSnap?.peers?.find(peer => peer.peer === 'guest-1')?.grant)
    && !(state.guestSnap?.peers?.find(peer => peer.peer === 'host')?.grant));
});

test('TD-A01/A02 async bridge live: real C# DeviceHost --mock through DeviceHostSupervisor; ACK waits for real apply', { skip: skipNoBinary }, async t => {
  const launch = launchSpec({ dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs: 400, allowRealBackend: false });
  const supervisor = new DeviceHostSupervisor({ launch, allowMock: true });
  const spy = { calls: 0, completed: 0, lastResult: null, delay: 80 };
  const originalApply = supervisor.applyInput.bind(supervisor);
  supervisor.applyInput = async options => {
    spy.calls += 1;
    if (spy.delay > 0) await wait(spy.delay);
    const result = await originalApply(options);
    spy.completed += 1;
    spy.lastResult = result;
    return result;
  };
  const pair = createPair(t, {
    hostOptions: {
      v2Supervisor: supervisor,
      v2AllowMock: true,
    },
  });
  const { state } = pair;
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
  assert.equal(await pair.callHost({ op: 'seats', token: 'tok' }), 'turn');
  const backendStatus = pair.callHost({ op: 'status' }).backend;
  assert.equal(backendStatus.driver, 'MOCK');
  assert.notEqual(backendStatus.pad, 'AVAILABLE', 'mock must never claim real driver readiness');
  const offered = await pair.offer(2, 'pad');
  assert.equal(offered.ok, true, JSON.stringify(offered));
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  assert.equal(pair.accept(), true);
  await waitFor(() => state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase === 'active', { timeout: 3000 });
  const ackCount = () => state.hostPackets.filter(event => String(event.data).includes('"op":"ack"')).length;
  const beforeAck = ackCount();
  const press = neutralSnapshot('pad'); press.buttons[0] = 1;
  assert.equal(pair.sample(press).ok, true);
  await waitFor(() => spy.calls >= 1);
  await wait(25);
  assert.equal(spy.completed, 0, 'real apply is still pending');
  assert.equal(ackCount(), beforeAck, 'ACK must not be sent before real applyInput completes');
  await waitFor(() => spy.completed >= 1);
  assert.equal(spy.lastResult?.ok, true, JSON.stringify(spy.lastResult));
  assert.ok((spy.lastResult.appliedCount || 0) >= 1, 'C# mock host applied the real input');
  await waitFor(() => ackCount() > beforeAck, { timeout: 1000 });
  // Keep the lease alive briefly without the artificial apply delay, then stop.
  spy.delay = 0;
  for (let i = 0; i < 2; i++) {
    const snapshot = neutralSnapshot('pad');
    snapshot.buttons[0] = i % 2 === 0 ? 0 : 1;
    assert.equal(pair.sample(snapshot).ok, true);
    await wait(80);
  }
  assert.equal(state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase, 'active');
  assert.equal(await pair.stopHost('USER_REVOKE'), true);
  await waitFor(() => !state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.grant
    && !state.guestSnap.peers.find(peer => peer.peer === 'host')?.grant);
  assert.equal(state.errors.length, 0);
  await pair.host.close(); await pair.guest.close();
});

test('TD-A02 B5: slow real create (> transport lease) stays accepted, activates and applies without HEARTBEAT_TIMEOUT', { skip: skipNoBinary }, async t => {
  const launch = launchSpec({ dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs: 400, allowRealBackend: false });
  const supervisor = new DeviceHostSupervisor({ launch, allowMock: true });
  const originalDoCreate = supervisor._doCreate.bind(supervisor);
  supervisor._doCreate = async payload => {
    await wait(700); // longer than the 350 ms transport lease
    return originalDoCreate(payload);
  };
  const spy = { calls: 0, completed: 0, lastResult: null };
  const originalApply = supervisor.applyInput.bind(supervisor);
  supervisor.applyInput = async options => {
    spy.calls += 1;
    const result = await originalApply(options);
    spy.completed += 1;
    spy.lastResult = result;
    return result;
  };
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, v2AllowMock: true } });
  const { state } = pair;
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
  assert.equal(await pair.callHost({ op: 'seats', token: 'tok' }), 'turn');
  const offered = await pair.offer(2, 'pad');
  assert.equal(offered.ok, true, JSON.stringify(offered));
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  assert.equal(pair.accept(), true);
  // Deferred start: the grant stays "accepted" while createDevice blocks the
  // real backend queue, then start+beat are emitted with a fresh lease.
  await waitFor(() => state.hostSnap?.peers?.find(peer => peer.peer === 'guest-1')?.phase === 'active'
    && state.guestSnap?.peers?.find(peer => peer.peer === 'host')?.phase === 'active', { timeout: 3000 });
  assert.equal(state.hostSnap.peers.find(peer => peer.peer === 'guest-1').channel, CHANNEL);
  const ackCount = () => state.hostPackets.filter(event => String(event.data).includes('"op":"ack"')).length;
  const beforeAck = ackCount();
  const press = neutralSnapshot('pad'); press.buttons[0] = 1;
  assert.equal(pair.sample(press).ok, true);
  await waitFor(() => spy.completed >= 1);
  assert.equal(spy.lastResult?.ok, true, JSON.stringify(spy.lastResult));
  assert.ok((spy.lastResult.appliedCount || 0) >= 1, 'C# mock host applied the real input after slow create');
  await waitFor(() => ackCount() > beforeAck, { timeout: 1000 });
  assert.equal(state.guestSnap?.peers?.find(peer => peer.peer === 'host')?.phase, 'active');
  assert.equal(await pair.stopHost('USER_REVOKE'), true);
  await waitFor(() => !state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.grant
    && !state.guestSnap.peers.find(peer => peer.peer === 'host')?.grant);
  assert.equal(state.errors.length, 0);
  await pair.host.close(); await pair.guest.close();
});

test('TD-A02 safety H2: route replacement fences an in-flight host receive before real apply', { skip: skipNoBinary }, async t => {
  const launch = launchSpec({ dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs: 400, allowRealBackend: false });
  const supervisor = new DeviceHostSupervisor({ launch, allowMock: true });
  const spy = { calls: 0 };
  const originalApply = supervisor.applyInput.bind(supervisor);
  supervisor.applyInput = async options => {
    spy.calls += 1;
    return originalApply(options);
  };
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, v2AllowMock: true } });
  const { state } = pair;
  pair.bindHost(); pair.share(); pair.bindGuest();
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
  assert.equal((await pair.offer(2, 'pad')).ok, true);
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  assert.equal(pair.accept(), true);
  await waitFor(() => state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase === 'active', { timeout: 3000 });
  state.guestPackets.length = 0;
  const press = neutralSnapshot('pad'); press.buttons[0] = 1;
  assert.equal(pair.sample(press).ok, true);
  const packet = state.guestPackets.find(event => /"op":"(edge|state|quick)"/.test(String(event.data)));
  assert.ok(packet, 'guest produced an input packet');
  pair.callHost({ op: 'receive', peer: 'guest-1', channel: CHANNEL, data: packet.data, fast: packet.fast });
  let replaced = false;
  queueMicrotask(() => {
    state.routeChannel.value = 'wire-live-h2-new';
    replaced = pair.callHost({ op: 'bind', peer: 'guest-1', channel: 'wire-live-h2-new' });
  });
  await waitFor(() => replaced === true);
  await wait(220);
  assert.equal(spy.calls, 0, 'stale in-flight input reached real apply after route replacement');
  await waitFor(() => state.hostSnap?.peers?.some(peer => peer.peer === 'guest-1' && peer.channel === 'wire-live-h2-new'));
});

test('TD-A01 renderer RoomMedia v2 wiring: guest advertises v1+v2, host opens v2 lanes, bind uses wireId not random UUID', async t => {
  const { RoomMedia } = await import('../src/renderer/peer.mjs');

  // New host: room-chat opens, old v1 compatibility wire exists, guest capability opens v2 lanes.
  const hostEvents = [];
  const hostChannels = [];
  const hostPc = {
    connectionState: 'connected', iceConnectionState: 'connected', close() {},
    createDataChannel(label, args = {}) {
      const channel = { label, ...args, readyState: 'open', bufferedAmount: 0, sent: [], send(data) { this.sent.push(data); }, close() { this.readyState = 'closed'; } };
      hostChannels.push(channel);
      return channel;
    },
  };
  const hostMedia = new RoomMedia({
    session: { selfId: 'host', hostId: 'host', role: 'host', direct: true, iceServers: [] },
    sendSignal() {}, playEvent: event => hostEvents.push(event),
    playCommand: async () => ({ protocol: 2, channelId: CHANNEL }),
    files: { attach() {}, detach() {}, close() {} },
    peerFactory: () => hostPc,
  });
  t.after(() => hostMedia.close());
  const hostEp = hostMedia.createEndpoint('guest-1', 1);
  await hostEp.playInit;
  assert(hostEp.playLegacy && hostEp.playV2);
  assert.equal(hostEp.play, hostEp.playV2);
  assert.equal(hostEp.playV2.fixedChannel, CHANNEL);
  hostEp.channel.onopen();
  hostEp.channel.onmessage({ data: JSON.stringify({ control: { kind: 'play-capable-v2' } }) });
  const v2labels = hostChannels.filter(channel => channel.label.endsWith('-v2')).map(channel => channel.label).sort();
  assert.deepEqual(v2labels, ['link-play-control-v2', 'link-play-state-v2']);
  const hostBind = hostEvents.find(event => event.op === 'bind');
  assert.ok(hostBind, JSON.stringify(hostEvents));
  assert.equal(hostBind.peer, 'guest-1');
  assert.equal(hostBind.channel, CHANNEL);

  // New guest: advertises v1 compatibility + v2, attaches host-created v2 lanes and binds same wireId.
  const guestEvents = [];
  const guestPc = { connectionState: 'connected', iceConnectionState: 'connected', ondatachannel: null, close() {} };
  const guestMedia = new RoomMedia({
    session: { selfId: 'guest-1', hostId: 'host', role: 'guest', direct: true, iceServers: [] },
    sendSignal() {}, playEvent: event => guestEvents.push(event),
    playCommand: async () => ({ protocol: 2, channelId: CHANNEL }),
    peerFactory: () => guestPc,
  });
  t.after(() => guestMedia.close());
  const guestEp = guestMedia.createEndpoint('host', 1);
  const chat = { label: 'room-chat', readyState: 'open', sent: [], send(data) { this.sent.push(JSON.parse(data).control); }, close() {} };
  guestPc.ondatachannel({ channel: chat });
  chat.onopen();
  await guestEp.playInit;
  const capabilityKinds = chat.sent.filter(control => typeof control.kind === 'string' && control.kind.startsWith('play-capable-')).map(control => control.kind);
  assert.deepEqual(capabilityKinds, ['play-capable-v1', 'play-capable-v2']);
  for (const [label, ordered, maxRetransmits] of [
    ['link-play-control-v2', true, undefined], ['link-play-state-v2', false, 0],
  ]) {
    const lane = { label, ordered, maxRetransmits, maxPacketLifeTime: null, readyState: 'open', bufferedAmount: 0, send() {}, close() {} };
    guestPc.ondatachannel({ channel: lane });
  }
  const guestBind = guestEvents.find(event => event.op === 'bind');
  assert.ok(guestBind, JSON.stringify(guestEvents));
  assert.equal(guestBind.peer, 'host');
  assert.equal(guestBind.channel, CHANNEL);
});

function stubSupervisor({ ready = false, failed = null, readyForInput = null, ui = null, info = null } = {}) {
  const state = {
    ready, failed, restarts: 0,
    readyForInput: readyForInput === null ? ready : readyForInput,
  };
  const supervisor = {
    state,
    start: async () => failed || { ok: true, mode: 'real' },
    status: () => ({
      started: !failed, failed: !!failed,
      mode: 'real', launchMode: 'real', backend: 'hidmaestro',
      readyForInput: state.readyForInput, readyForSystem: state.readyForInput,
      info: info !== null ? info : {
        status: state.ready ? 'READY' : 'NEEDS_INSTALL', driverInstalled: state.ready,
        elevated: state.ready ? state.readyForInput : false,
      },
      probe: { status: state.ready ? 'READY' : 'NEEDS_INSTALL' },
      failure: failed,
    }),
    statusUi: () => ui || (state.ready
      ? { driver: 'AVAILABLE', pad: 'AVAILABLE', keyboard: 'AVAILABLE', mouse: 'AVAILABLE' }
      : { driver: 'NEEDS_INSTALL', pad: 'NEEDS_INSTALL', keyboard: 'NEEDS_INSTALL', mouse: 'NEEDS_INSTALL' }),
    readyRefusal: () => {
      if (failed) return { ...failed };
      if (state.ready && state.readyForInput) return null;
      const current = info !== null ? info : { status: state.ready ? 'READY' : 'NEEDS_INSTALL', elevated: state.ready ? state.readyForInput : false };
      if (current.status === 'READY' && current.elevated !== true) {
        return { ok: false, code: 'BACKEND_ERROR', status: 'NOT_ELEVATED', reason: 'ELEVATION_REQUIRED', detail: 'NOT_ELEVATED' };
      }
      if (current.status === 'READY') return { ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'NOT_READY' };
      return { ok: false, code: 'BACKEND_ERROR', status: current.status, reason: 'DRIVER_NOT_INSTALLED', detail: current.status };
    },
    restart: async () => {
      state.restarts += 1;
      if (failed) return { ...failed };
      state.ready = true;
      state.readyForInput = true;
      return { ok: true, mode: 'real' };
    },
    flush: async () => ({ ok: true }),
    close: async () => ({ ok: true }),
  };
  return supervisor;
}

test('READY regression: driver probe READY + non-elevated DeviceHost → offer refuses NOT_ELEVATED with real code, banner state is honest', async t => {
  const supervisor = stubSupervisor({
    ready: true, readyForInput: false,
    info: { status: 'READY', driverInstalled: true, elevated: false },
    ui: { driver: 'NOT_ELEVATED', pad: 'NOT_ELEVATED', keyboard: 'NOT_ELEVATED', mouse: 'NOT_ELEVATED' },
  });
  const hidmaestro = { status: () => ({ driver: 'READY', pad: 'UNAVAILABLE', keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE' }) };
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, hidmaestro } });
  const { state } = pair;
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.hostSnap.peers?.some(peer => peer.peer === 'guest-1'));
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  const status = pair.callHost({ op: 'status' });
  assert.equal(status.backend.driverProbe, 'READY', 'driver probe stays separately visible');
  assert.equal(status.backend.driver, 'NOT_ELEVATED', 'runtime status is not READY/AVAILABLE');
  assert.equal(status.backend.pad, 'NOT_ELEVATED');
  assert.equal(status.backend.mouse, 'NOT_ELEVATED');
  const seats = await pair.callHost({ op: 'seats', token: 'tok' });
  assert.equal(seats.ok, false);
  assert.equal(seats.status, 'NOT_ELEVATED');
  assert.equal(seats.reason, 'ELEVATION_REQUIRED');
  assert.equal(seats.backendCode, 'NOT_ELEVATED');
  const refused = await pair.offer(2, 'mouse');
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.detail, 'SYSTEM_INPUT_NOT_READY');
  assert.equal(refused.status, 'NOT_ELEVATED');
  assert.equal(refused.reason, 'ELEVATION_REQUIRED');
  assert.equal(refused.backendCode, 'NOT_ELEVATED');
  assert.notEqual(refused.status, 'READY', 'must never report unavailable: Installed (READY)');
  assert.equal(state.hostSnap.peers.find(peer => peer.peer === 'guest-1').grant, '');
});

test('READY regression: DeviceHost start failure shows DEVICE_HOST_EXIT, exit code and stderr; no fake READY grant', async t => {
  const failure = {
    ok: false, code: 'BACKEND_ERROR', reason: 'DEVICE_HOST_EXIT', detail: 'DEVICE_HOST_EXIT',
    exitCode: 13, stderr: 'Fatal: HIDMaestro create failed (0x80070005)',
  };
  const supervisor = stubSupervisor({
    ready: false, failed: failure,
    ui: { driver: 'UNAVAILABLE', pad: 'UNAVAILABLE', keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE' },
  });
  supervisor.restart = async () => ({ ...failure });
  const hidmaestro = { status: () => ({ driver: 'READY', pad: 'UNAVAILABLE', keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE' }) };
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, hidmaestro } });
  const { state } = pair;
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.hostSnap.peers?.some(peer => peer.peer === 'guest-1'));
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  const status = pair.callHost({ op: 'status' });
  assert.equal(status.backend.driverProbe, 'READY');
  assert.equal(status.backend.driver, 'UNAVAILABLE');
  const refused = await pair.offer(2, 'mouse');
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.detail, 'SYSTEM_INPUT_NOT_READY');
  assert.equal(refused.status, 'UNAVAILABLE');
  assert.equal(refused.backendCode, 'DEVICE_HOST_EXIT');
  assert.equal(refused.exitCode, 13);
  assert.match(refused.stderr, /0x80070005/);
  assert.equal(state.hostSnap.peers.find(peer => peer.peer === 'guest-1').grant, '');
});

test('READY regression: driver installed while runtime exists restarts DeviceHost (syncBackend) and offer then succeeds', async t => {
  const supervisor = stubSupervisor({ ready: false });
  let driver = 'NEEDS_INSTALL';
  const hidmaestro = {
    status: () => ({ driver, pad: driver === 'READY' ? 'UNAVAILABLE' : driver, keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE' }),
    probe: async () => { driver = 'READY'; return { ok: true, status: 'READY' }; },
  };
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, hidmaestro } });
  const { state } = pair;
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.hostSnap.peers?.some(peer => peer.peer === 'guest-1'));
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  assert.equal(pair.callHost({ op: 'status' }).backend.driver, 'NEEDS_INSTALL');
  const early = await pair.offer(2, 'mouse');
  assert.equal(early.ok, false);
  assert.equal(early.code, 'NEEDS_INSTALL');
  assert.equal(early.status, 'NEEDS_INSTALL');
  assert.equal(supervisor.state.restarts, 0);
  // Same supervisor, driver installed via UI/OS: driver-probe must refresh DeviceHost before reporting READY.
  const probed = await pair.callHost({ op: 'driver-probe' });
  assert.equal(probed.ok, true);
  assert.equal(probed.status, 'READY');
  assert.equal(supervisor.state.restarts, 1, 'stale NEEDS_INSTALL supervisor was restarted');
  assert.equal(probed.backend.driver, 'AVAILABLE');
  assert.equal(probed.backend.driverProbe, 'READY');
  assert.equal(probed.backend.pad, 'AVAILABLE');
  assert.equal(probed.backend.mouse, 'AVAILABLE');
  const offered = await pair.offer(2, 'mouse');
  assert.equal(offered.ok, true, JSON.stringify(offered));
  assert.equal(supervisor.state.restarts, 1, 'matching probe does not restart again');
  assert.equal(state.hostSnap.peers.find(peer => peer.peer === 'guest-1').grant, offered.grant.grantId);
});

test('RUNTIME_NOT_CONNECTED regression: status/seats create the host runtime and report AVAILABLE before any guest bind', async t => {
  const supervisor = stubSupervisor({ ready: true });
  const hidmaestro = { status: () => ({ driver: 'READY', pad: 'UNAVAILABLE', keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE' }) };
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, hidmaestro } });
  assert.equal(pair.share(), true);
  const status = pair.callHost({ op: 'status' });
  assert.equal(status.backend.driverProbe, 'READY');
  assert.equal(status.backend.driver, 'AVAILABLE', 'host runtime is created without waiting for bind');
  assert.equal(status.backend.pad, 'AVAILABLE');
  assert.equal(status.backend.keyboard, 'AVAILABLE');
  assert.equal(status.backend.mouse, 'AVAILABLE');
  const seats = await pair.callHost({ op: 'seats', token: 'tok' });
  assert.equal(seats.ok, false);
  assert.equal(seats.detail, 'V2_RUNTIME_NOT_CONNECTED', 'no guest channel yet, but runtime is connected');
  assert.equal(seats.status, 'AVAILABLE');
  assert.notEqual(seats.detail, 'SYSTEM_INPUT_NOT_READY');
  assert.equal(seats.backendCode, undefined, 'must not report the old RUNTIME_NOT_CONNECTED backend code');
  assert.equal(pair.callHost({ op: 'status' }).backend.driver, 'AVAILABLE');
});

test('RUNTIME_NOT_CONNECTED regression: driver install without a bound guest creates runtime, restarts DeviceHost and reports AVAILABLE', async t => {
  const supervisor = stubSupervisor({ ready: false });
  let driver = 'NEEDS_INSTALL';
  const hidmaestro = {
    status: () => ({ driver, pad: driver === 'READY' ? 'UNAVAILABLE' : driver, keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE' }),
    install: async () => { driver = 'READY'; return { ok: true, status: 'READY' }; },
    probe: async () => ({ ok: true, status: driver }),
  };
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, hidmaestro } });
  assert.equal(pair.share(), true);
  const early = await pair.callHost({ op: 'seats', token: 'tok' });
  assert.equal(early.ok, false);
  assert.equal(early.code, 'NEEDS_INSTALL');
  const installed = await pair.callHost({ op: 'driver-install' });
  assert.equal(installed.ok, true);
  assert.equal(installed.runtime?.ok, true);
  assert.equal(supervisor.state.restarts, 1, 'driver install restarted the stale DeviceHost');
  assert.equal(installed.backend.driverProbe, 'READY');
  assert.equal(installed.backend.driver, 'AVAILABLE');
  assert.equal(installed.backend.pad, 'AVAILABLE');
  const seats = await pair.callHost({ op: 'seats', token: 'tok' });
  assert.equal(seats.status, 'AVAILABLE');
  assert.equal(seats.detail, 'V2_RUNTIME_NOT_CONNECTED');
  assert.equal(seats.backendCode, undefined);
});

test('DeviceHost reconnect op: returns real exitCode/stderr/backendCode in logs and UI payload, then recovers AVAILABLE', async t => {
  const failure = {
    ok: false, code: 'BACKEND_ERROR', reason: 'DEVICE_HOST_EXIT', detail: 'DEVICE_HOST_EXIT',
    exitCode: 13, stderr: 'Fatal: HIDMaestro create failed (0x80070005)',
  };
  let ready = false, restarts = 0;
  const supervisor = {
    status: () => ({
      started: ready, failed: !ready, mode: 'real', launchMode: 'real', backend: 'hidmaestro',
      readyForInput: ready, readyForSystem: ready,
      info: ready ? { status: 'READY', driverInstalled: true, elevated: true } : null,
      probe: ready ? { status: 'READY' } : null,
      failure: ready ? null : { ...failure },
    }),
    statusUi: () => ready
      ? { driver: 'AVAILABLE', pad: 'AVAILABLE', keyboard: 'AVAILABLE', mouse: 'AVAILABLE' }
      : { driver: 'UNAVAILABLE', pad: 'UNAVAILABLE', keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE' },
    readyRefusal: () => ready ? null : { ...failure },
    start: async () => ready ? { ok: true, mode: 'real' } : { ...failure },
    restart: async () => { restarts += 1; if (restarts === 1) return { ...failure }; ready = true; return { ok: true, mode: 'real' }; },
    flush: async () => ({ ok: true }),
    close: async () => ({ ok: true }),
  };
  const hidmaestro = {
    status: () => ({ driver: 'READY', pad: 'UNAVAILABLE', keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE' }),
    probe: async () => ({ ok: true, status: 'READY' }),
  };
  const logs = [];
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, hidmaestro, logger: { warn: (message, extra) => logs.push({ message, extra }) } } });
  assert.equal(pair.share(), true);
  const first = await pair.callHost({ op: 'devicehost-reconnect' });
  assert.equal(first.ok, false);
  assert.equal(first.backendCode, 'DEVICE_HOST_EXIT');
  assert.equal(first.exitCode, 13);
  assert.match(first.stderr, /0x80070005/);
  assert.equal(first.backend.driver, 'UNAVAILABLE');
  assert.equal(first.backend.failure.backendCode, 'DEVICE_HOST_EXIT');
  assert.equal(first.backend.failure.exitCode, 13);
  assert.match(first.backend.failure.stderr, /0x80070005/);
  const failedLog = logs.find(entry => entry.message === 'manual reconnect failed');
  assert.ok(failedLog, 'reconnect failure is logged');
  assert.equal(failedLog.extra.backendCode, 'DEVICE_HOST_EXIT');
  assert.equal(failedLog.extra.exitCode, 13);
  assert.match(failedLog.extra.stderr, /0x80070005/);
  const status = pair.callHost({ op: 'status' });
  assert.equal(status.backend.failure.exitCode, 13);
  const second = await pair.callHost({ op: 'devicehost-reconnect' });
  assert.equal(second.ok, true);
  assert.equal(second.backend.driver, 'AVAILABLE');
  assert.equal(second.backend.pad, 'AVAILABLE');
  assert.equal(restarts, 2);
  assert.ok(logs.some(entry => entry.message === 'manual reconnect ok' && entry.extra.driver === 'AVAILABLE'));
  assert.equal(pair.bindHost(), true);
  assert.equal(await pair.callHost({ op: 'seats', token: 'tok' }), 'turn');
});

// ---- Guest renderer UI integration: accept → sample → transport v2 → host applyInput ----

class FakeOption {
  constructor(text = '', value = '') {
    this.text = String(text);
    this.textContent = String(text);
    this.value = String(value);
    this.disabled = false;
    this.selected = false;
  }
}
class FakeMediaStream {
  constructor(tracks = []) { this.tracks = tracks; }
  getVideoTracks() { return this.tracks; }
}
class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...values) { for (const value of values) this.set.add(value); }
  remove(...values) { for (const value of values) this.set.delete(value); }
  toggle(value, force) {
    const on = force === undefined ? !this.set.has(value) : !!force;
    if (on) this.set.add(value); else this.set.delete(value);
    return on;
  }
  contains(value) { return this.set.has(value); }
}
class FakeElement {
  constructor(tag, doc) {
    this.tagName = String(tag).toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.options = [];
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.value = '';
    this.textContent = '';
    this.title = '';
    this.dir = '';
    this.className = '';
    this.type = '';
    this.name = '';
    this.placeholder = '';
    this.ariaLabel = '';
    this.spellcheck = true;
    this.scrollTop = 0;
    this.open = false;
    this.parentElement = null;
    this.dataset = {};
    this.style = {};
    this.classList = new FakeClassList();
    this.attributes = new Map();
    this.listeners = new Map();
    this._queryCache = new Map();
    this._queryAll = {};
    this.videoWidth = 0;
    this.paused = true;
    this.ended = false;
    this.srcObject = null;
    this.pointerCaptures = new Set();
    this.pointerCaptureCalls = [];
  }
  addEventListener(type, fn, options) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push({ fn, capture: !!(options === true || options && options.capture) });
  }
  removeEventListener(type, fn, options) {
    const list = this.listeners.get(type);
    if (!list) return;
    const capture = !!(options === true || options && options.capture);
    this.listeners.set(type, list.filter(item => !(item.fn === fn && item.capture === capture)));
  }
  dispatchEvent(event) {
    if (!event) return true;
    if (!event.target) event.target = this;
    for (const { fn } of [...(this.listeners.get(event.type) || [])]) fn.call(this, event);
    return !event.defaultPrevented;
  }
  querySelector(selector) {
    if (this._queryAll[selector] && this._queryAll[selector].length) return this._queryAll[selector][0];
    if (!this._queryCache.has(selector)) {
      const element = new FakeElement('span', this.ownerDocument);
      element.parentElement = this;
      this._queryCache.set(selector, element);
    }
    return this._queryCache.get(selector);
  }
  querySelectorAll(selector) {
    if (this._queryAll[selector]) return this._queryAll[selector];
    const out = [];
    const tags = selector.toUpperCase().split(',');
    const visit = node => {
      for (const child of node.children || []) {
        if (child.tagName && tags.includes(child.tagName)) out.push(child);
        if (child.children) visit(child);
      }
    };
    visit(this);
    return out;
  }
  append(...nodes) { for (const node of nodes) this._add(node); }
  appendChild(node) { this._add(node); return node; }
  _add(node) {
    if (!node) return;
    if (node instanceof FakeOption) { this.options.push(node); this.children.push(node); return; }
    node.parentElement = this;
    this.children.push(node);
    if (this.tagName === 'SELECT') this.options.push(node);
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.options = [];
    this._queryCache.clear();
    for (const node of nodes) this._add(node);
    if (this.tagName === 'SELECT' && this.options.length && !this.value) this.value = this.options[0].value;
  }
  add(node) { this._add(node); }
  remove(index) {
    if (typeof index === 'number') {
      this.children.splice(index, 1);
      this.options.splice(index, 1);
    } else if (this.parentElement) {
      this.parentElement.children = this.parentElement.children.filter(child => child !== this);
      this.parentElement.options = this.parentElement.options.filter(child => child !== this);
    }
  }
  focus() {
    const previous = this.ownerDocument.activeElement;
    if (previous && previous !== this && previous.dispatchEvent) {
      previous.dispatchEvent({ type: 'blur', relatedTarget: this, preventDefault() {}, stopPropagation() {} });
    }
    this.ownerDocument.activeElement = this;
    this.focusCount = (this.focusCount || 0) + 1;
  }
  blur() {
    if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body;
    this.dispatchEvent({ type: 'blur', target: this, preventDefault() {}, stopPropagation() {} });
  }
  click() {
    if (this.disabled) return;
    if (typeof this.onclick === 'function') return this.onclick({ target: this, preventDefault() {}, stopPropagation() {} });
    return this.dispatchEvent({ type: 'click', target: this, preventDefault() {}, stopPropagation() {} });
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === 'hidden') this.hidden = true;
  }
  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }
  hasAttribute(name) { return this.attributes.has(name); }
  removeAttribute(name) {
    this.attributes.delete(name);
    if (name === 'hidden') this.hidden = false;
  }
  toggleAttribute(name, force) {
    const on = force === undefined ? !this.attributes.has(name) : !!force;
    if (on) this.attributes.set(name, ''); else this.attributes.delete(name);
    return on;
  }
  closest() { return null; }
  contains(node) { return node === this || (this.children || []).some(child => child.contains && child.contains(node)); }
  getBoundingClientRect() { return { top: 0, left: 0, bottom: 600, right: 800, width: 800, height: 600 }; }
  getClientRects() { return []; }
  setPointerCapture(id) { this.pointerCaptures.add(id); this.pointerCaptureCalls.push(['set', id]); }
  releasePointerCapture(id) { this.pointerCaptures.delete(id); this.pointerCaptureCalls.push(['release', id]); }
  hasPointerCapture(id) { return this.pointerCaptures.has(id); }
  requestFullscreen() { return Promise.resolve(); }
  requestPointerLock() { return Promise.resolve(); }
  reportValidity() { return true; }
  setCustomValidity() {}
  play() { return Promise.resolve(); }
  showModal() { this.open = true; }
  close() {
    if (!this.open) return;
    this.open = false;
    this.dispatchEvent({ type: 'close', target: this });
  }
}

function createPlayUiDom() {
  const doc = {
    hidden: false, fullscreenElement: null, fullscreenEnabled: true, _focus: true,
    elements: new Map(), listeners: new Map(), body: null, documentElement: null, activeElement: null,
    createElement(tag) { return new FakeElement(tag, doc); },
    createElementNS(ns, tag) { return new FakeElement(tag, doc); },
    getElementById(id) {
      if (!doc.elements.has(id)) {
        const tag = id === 'playDialog' ? 'dialog' : id === 'remoteVideo' ? 'video' : id === 'playMode' ? 'fieldset' : 'div';
        const element = new FakeElement(tag, doc);
        element.id = id;
        doc.elements.set(id, element);
      }
      return doc.elements.get(id);
    },
    querySelector(selector) {
      if (selector === 'dialog[open]') {
        const dialog = doc.getElementById('playDialog');
        return dialog.open ? dialog : null;
      }
      if (selector.startsWith('#')) return doc.getElementById(selector.slice(1));
      return null;
    },
    querySelectorAll() { return []; },
    addEventListener(type, fn) {
      if (!doc.listeners.has(type)) doc.listeners.set(type, []);
      doc.listeners.get(type).push({ fn });
    },
    removeEventListener(type, fn) {
      const list = doc.listeners.get(type);
      if (list) doc.listeners.set(type, list.filter(item => item.fn !== fn));
    },
    dispatchEvent(event) {
      if (!event.target) event.target = doc;
      for (const { fn } of [...(doc.listeners.get(event.type) || [])]) fn(event);
      return !event.defaultPrevented;
    },
    hasFocus() { return doc._focus; },
  };
  doc.body = new FakeElement('body', doc);
  doc.documentElement = new FakeElement('html', doc);
  doc.activeElement = doc.body;
  const store = new Map();
  const win = {
    listeners: new Map(),
    localStorage: {
      getItem: key => store.has(key) ? store.get(key) : null,
      setItem: (key, value) => store.set(key, String(value)),
      removeItem: key => store.delete(key),
    },
    isSecureContext: true,
    confirm: () => true,
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) this.listeners.set(type, []);
      this.listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (list) this.listeners.set(type, list.filter(item => item !== fn));
    },
    dispatchEvent(event) {
      try { if (!event.target) event.target = win; } catch {}
      for (const fn of [...(this.listeners.get(event.type) || [])]) fn(event);
      return true;
    },
  };
  const pad = {
    connected: true, mapping: 'standard', id: 'Xbox', index: 0,
    axes: [0, 0, 0, 0],
    buttons: Array.from({ length: 17 }, () => ({ pressed: false, value: 0 })),
  };
  const nav = { getGamepads: () => [pad] };
  const playMode = doc.getElementById('playMode');
  const modeInput = value => {
    const input = new FakeElement('input', doc);
    input.value = value;
    input.checked = value === 'pad';
    return input;
  };
  playMode._queryAll.input = [modeInput('pad'), modeInput('keyboard'), modeInput('mouse')];
  const video = doc.getElementById('remoteVideo');
  video.hidden = false;
  video.videoWidth = 1280;
  video.paused = false;
  video.ended = false;
  video.srcObject = { getVideoTracks: () => [{ readyState: 'live', muted: false }] };
  doc.getElementById('streamStage').requestFullscreen = () => Promise.resolve();
  return { doc, win, nav, pad };
}

test('UI acceptance → op:sample → transport v2 → host applyInput, release-all on INPUT_STOPPED, diagnostics without rejects', async t => {
  const backend = new DeviceHostModelBackend({ sessionRef: 'live-sync' });
  const appliedReports = [];
  const originalApply = backend.applyInput.bind(backend);
  backend.applyInput = (handle, options) => {
    appliedReports.push(JSON.parse(JSON.stringify(options.report)));
    return originalApply(handle, options);
  };
  const diagDir = fs.mkdtempSync(path.join(os.tmpdir(), 'link-play-diag-'));
  const manager = new DiagnosticsManager({
    directory: diagDir,
    appInfo: { version: '0.9.1', platform: 'win32', arch: 'x64', osBuild: 19045 },
  });
  await manager.init();
  await manager.start();
  const diagEvents = [];
  const diagInvalid = [];
  const diagnostics = {
    record(input) {
      const checked = validateEvent(input);
      if (!checked.ok) diagInvalid.push({ input, code: checked.code, field: checked.field });
      diagEvents.push(input);
      return manager.record(input);
    },
    ref: (kind, raw) => kind === 'dev' ? manager.deviceRef(raw) : manager.grantRef(raw),
  };
  const pair = createPair(t, {
    hostOptions: {
      diagnostics,
      v2Backend: backend,
      v2BackendStatus: () => ({ driver: 'AVAILABLE', pad: 'AVAILABLE', keyboard: 'AVAILABLE', mouse: 'AVAILABLE' }),
      v2AllowMock: false,
    },
    guestOptions: { diagnostics },
  });
  const dom = createPlayUiDom();
  const savedGlobals = {};
  for (const key of ['window', 'document', 'navigator', 'localStorage', 'Option', 'MediaStream']) {
    savedGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }
  const setGlobal = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  let managerStopped = false;
  try {
    setGlobal('window', dom.win);
    setGlobal('document', dom.doc);
    setGlobal('navigator', dom.nav);
    setGlobal('localStorage', dom.win.localStorage);
    setGlobal('Option', FakeOption);
    setGlobal('MediaStream', FakeMediaStream);
    const { state } = pair;
    assert.equal(pair.bindHost(), true);
    assert.equal(pair.share(), true);
    assert.equal(pair.bindGuest(), true);
    await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
    await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
    const offered = await pair.offer(2, 'pad');
    assert.equal(offered.ok, true, JSON.stringify(offered));
    await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));

    const { playPanel } = await import('../src/renderer/play-panel.mjs');
    const calls = [], toasts = [];
    const api = {
      play: raw => {
        calls.push({ op: raw.op, reason: raw.reason, channel: raw.channel, snapshot: raw.snapshot ? JSON.parse(JSON.stringify(raw.snapshot)) : undefined });
        return Promise.resolve(pair.callGuest(raw));
      },
    };
    const pstate = {
      environment: { platform: 'win32' },
      session: { role: 'guest', hostId: 'host', selfId: 'guest-1', direct: true, groupVoice: false },
      selectedPeerId: 'host',
      peers: [{ id: 'host', name: 'Host' }, { id: 'guest-1', name: 'Guest' }],
      sharing: false, ready: true, controlLost: false, playToken: null, captureBusy: false,
    };
    const panel = playPanel({
      $: id => dom.doc.getElementById(id), state: pstate, api,
      toast: message => toasts.push(message), choose() {}, view() {}, visible: () => true,
      invite() {}, gameView() {}, createRoom() {}, joinRoom() {},
    });
    panel.changed(state.guestSnap);
    panel.show('session');
    const acceptButton = dom.doc.getElementById('playAccept');
    assert.equal(acceptButton.hidden, false, 'guest sees the accept action');
    assert.equal(acceptButton.disabled, false);
    await acceptButton.onclick();
    await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'active'));
    panel.changed(state.guestSnap);
    await waitFor(() => dom.doc.activeElement === dom.doc.getElementById('playSurface')
      && calls.some(call => call.op === 'sample'));
    assert.equal(dom.doc.getElementById('playSurface').hidden, false);
    assert.ok(calls.some(call => call.op === 'accept' && call.reason === undefined));
    assert.equal(calls.find(call => call.op === 'accept')?.channel, CHANNEL);

    // Press the controller button: UI capture must produce op:'sample' snapshots
    // that reach the host and are applied through DeviceHostModelBackend.
    dom.pad.buttons[0].pressed = true;
    await waitFor(() => appliedReports.some(report => report.type === 'pad' && report.buttons[0] === 1));
    assert.ok(state.guestPackets.some(event => /"op":"(edge|quick|state)"/.test(String(event.data))));
    // Metrics are emitted by TransportV2Host after its 1 s interval.
    await waitFor(() => diagEvents.some(event => event.event === 'play.input.metrics'
      && event.fields.reportCount > 0), { timeout: 2600 });
    assert.ok(diagEvents.some(event => event.event === 'play.grant.transition'
      && event.reasonCode && event.fields.mode === 'pad'), 'grant transitions carry reasonCode and mode');
    assert.ok(diagEvents.some(event => event.event === 'play.device.created'
      && /^dev-[0-9a-f]{12}$/.test(event.fields.deviceRef) && event.fields.backend === 'mock'));
    assert.ok(diagEvents.some(event => event.event === 'play.input.device'
      && event.fields.action === 'connected' && event.fields.mode === 'pad'));

    // INPUT_STOPPED marker path: panel releases all inputs before stopping the grant.
    dom.win.dispatchEvent(new Event('craftlink:input-stopped'));
    await waitFor(() => calls.some(call => call.op === 'stop' && call.reason === 'INPUT_STOPPED'));
    await waitFor(() => appliedReports.some(report => report.type === 'pad'
      && report.buttons.every(button => button === 0)
      && report.axes.every(axis => axis === 0)
      && report.triggers.every(trigger => trigger === 0)));
    assert.equal(dom.doc.getElementById('playSurface').hidden, true);
    await waitFor(() => !state.hostSnap?.peers?.find(peer => peer.peer === 'guest-1')?.grant
      && !state.guestSnap?.peers?.find(peer => peer.peer === 'host')?.grant);
    assert.equal(state.errors.length, 0);
    assert.equal(diagInvalid.length, 0, JSON.stringify(diagInvalid));
    assert.equal(manager.active.stats.rejectedEvents, 0);
    await pair.host.close();
    await pair.guest.close();
    await manager.stop('user');
    managerStopped = true;
    assert.equal(manager.last?.counts?.rejectedEvents, 0, 'diagnostics manifest has no rejected events');
    assert.equal(manager.last?.partial, false);
    assert.ok(toasts.length === 0 || toasts.every(message => typeof message === 'string'));
  } finally {
    try { await pair.host.close(); } catch {}
    try { await pair.guest.close(); } catch {}
    if (!managerStopped) { try { await manager.stop('user'); } catch {} }
    for (const key of Object.keys(savedGlobals)) {
      if (savedGlobals[key]) Object.defineProperty(globalThis, key, savedGlobals[key]);
      else delete globalThis[key];
    }
    try { fs.rmSync(diagDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  }
});

test('UI mouse session: drag deltas apply, pointer capture releases the button on lost capture and the grant stays active', async t => {
  const backend = new DeviceHostModelBackend({ sessionRef: 'live-sync-mouse' });
  const appliedReports = [];
  const originalApply = backend.applyInput.bind(backend);
  backend.applyInput = (handle, options) => {
    appliedReports.push(JSON.parse(JSON.stringify(options.report)));
    return originalApply(handle, options);
  };
  const pair = createPair(t, {
    hostOptions: {
      v2Backend: backend,
      v2BackendStatus: () => ({ driver: 'AVAILABLE', pad: 'AVAILABLE', keyboard: 'AVAILABLE', mouse: 'AVAILABLE' }),
      v2AllowMock: false,
    },
  });
  const dom = createPlayUiDom();
  const savedGlobals = {};
  for (const key of ['window', 'document', 'navigator', 'localStorage', 'Option', 'MediaStream']) {
    savedGlobals[key] = Object.getOwnPropertyDescriptor(globalThis, key);
  }
  const setGlobal = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  try {
    setGlobal('window', dom.win);
    setGlobal('document', dom.doc);
    setGlobal('navigator', dom.nav);
    setGlobal('localStorage', dom.win.localStorage);
    setGlobal('Option', FakeOption);
    setGlobal('MediaStream', FakeMediaStream);
    const { state } = pair;
    assert.equal(pair.bindHost(), true);
    assert.equal(pair.share(), true);
    assert.equal(pair.bindGuest(), true);
    await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
    await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
    const offered = await pair.offer(2, 'mouse');
    assert.equal(offered.ok, true, JSON.stringify(offered));
    await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));

    const { playPanel } = await import('../src/renderer/play-panel.mjs');
    const calls = [], toasts = [];
    const api = {
      play: raw => {
        calls.push({ op: raw.op, reason: raw.reason, channel: raw.channel, snapshot: raw.snapshot ? JSON.parse(JSON.stringify(raw.snapshot)) : undefined });
        return Promise.resolve(pair.callGuest(raw));
      },
    };
    const pstate = {
      environment: { platform: 'win32' },
      session: { role: 'guest', hostId: 'host', selfId: 'guest-1', direct: true, groupVoice: false },
      selectedPeerId: 'host',
      peers: [{ id: 'host', name: 'Host' }, { id: 'guest-1', name: 'Guest' }],
      sharing: false, ready: true, controlLost: false, playToken: null, captureBusy: false,
    };
    const panel = playPanel({
      $: id => dom.doc.getElementById(id), state: pstate, api,
      toast: message => toasts.push(message), choose() {}, view() {}, visible: () => true,
      invite() {}, gameView() {}, createRoom() {}, joinRoom() {},
    });
    panel.changed(state.guestSnap);
    panel.show('session');
    const acceptButton = dom.doc.getElementById('playAccept');
    assert.equal(acceptButton.hidden, false, 'guest sees the mouse accept action');
    await acceptButton.onclick();
    await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'active'));
    panel.changed(state.guestSnap);
    await waitFor(() => dom.doc.activeElement === dom.doc.getElementById('playSurface')
      && calls.some(call => call.op === 'sample'));

    const surface = dom.doc.getElementById('playSurface');
    const mouse = (type, extra = {}) => surface.dispatchEvent({
      type, pointerId: 1, isTrusted: true, preventDefault() {}, stopPropagation() {}, ...extra,
    });
    const mouseReports = () => appliedReports.filter(report => report.type === 'mouse');

    // Drag with LMB held: capture is acquired, movement applies to the host.
    mouse('pointerdown', { button: 0 });
    assert.equal(surface.hasPointerCapture(1), true);
    await waitFor(() => mouseReports().some(report => (report.buttons & 1) === 1));
    mouse('pointermove', { movementX: 15, movementY: -7 });
    await waitFor(() => mouseReports().some(report => report.buttons === 1 && report.dx === 15 && report.dy === -7),
      { timeout: 1500 });
    mouse('pointerup', { button: 0 });
    assert.equal(surface.hasPointerCapture(1), false);
    await waitFor(() => mouseReports().some(report => report.buttons === 0));
    const afterFirstUp = mouseReports().length;

    // Second press, then simulate capture loss without pointerup (pointer left
    // the surface / capture dropped): the host must receive a neutral report.
    mouse('pointerdown', { button: 0 });
    await waitFor(() => mouseReports().slice(afterFirstUp).some(report => (report.buttons & 1) === 1));
    const beforeLost = mouseReports().length;
    surface.dispatchEvent({ type: 'lostpointercapture', pointerId: 1, isTrusted: true });
    const neutral = await waitFor(() => mouseReports().slice(beforeLost)
      .find(report => report.buttons === 0 && report.dx === 0 && report.dy === 0 && report.wheel === 0));
    assert.deepEqual(neutral, neutralSnapshot('mouse'));
    // Ticks keep flowing but must never carry the stuck button again.
    const settledAt = mouseReports().length;
    await wait(120);
    assert.equal(mouseReports().slice(settledAt).some(report => (report.buttons & 1) !== 0), false,
      'lost capture must not leave the mouse button stuck');
    assert.equal(mouseReports().at(-1).buttons, 0);
    assert.equal(calls.some(call => call.op === 'stop'), false, 'lost capture must not stop the grant');
    assert.equal(state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase, 'active');
    assert.equal(state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.grant, offered.grant.grantId);
    assert.equal(state.guestSnap.peers.find(peer => peer.peer === 'host')?.grant, offered.grant.grantId);
    assert.equal(state.errors.length, 0);
    assert.equal(toasts.length, 0);
  } finally {
    try { await pair.host.close(); } catch {}
    try { await pair.guest.close(); } catch {}
    for (const key of Object.keys(savedGlobals)) {
      if (savedGlobals[key]) Object.defineProperty(globalThis, key, savedGlobals[key]);
      else delete globalThis[key];
    }
  }
});

test('TD-A02 reconnect after a finished grant is not blocked by neutralized devices (ACTIVE_DEVICES regression)', { skip: skipNoBinary }, async t => {
  const launch = launchSpec({ dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs: 400, allowRealBackend: false });
  const supervisor = new DeviceHostSupervisor({ launch, allowMock: true });
  let restarts = 0;
  const originalRestart = supervisor.restart.bind(supervisor);
  supervisor.restart = async () => { restarts += 1; return originalRestart(); };
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, v2AllowMock: true } });
  const { state } = pair;
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
  const offered = await pair.offer(2, 'pad');
  assert.equal(offered.ok, true, JSON.stringify(offered));
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  assert.equal(pair.accept(), true);
  await waitFor(() => state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase === 'active', { timeout: 3000 });
  assert.equal(pair.sample(neutralSnapshot('pad')).ok, true);
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"ack"')));
  assert.equal(await pair.stopHost('USER_REVOKE'), true);
  await waitFor(() => !state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.grant);
  // The neutralized device context stays in shadow.contexts (identity is
  // kept) but is no longer armed. Manual reconnect must restart DeviceHost
  // instead of replying BUSY/ACTIVE_DEVICES forever.
  const reconnected = await pair.callHost({ op: 'devicehost-reconnect' });
  assert.equal(reconnected.ok, true, JSON.stringify(reconnected));
  assert.notEqual(reconnected.detail, 'ACTIVE_DEVICES');
  assert.equal(restarts, 1);
  const again = await pair.offer(2, 'pad');
  assert.equal(again.ok, true, JSON.stringify(again));
  await pair.host.close(); await pair.guest.close();
});

test('V2Runtime: guest role never creates a DeviceHost supervisor; host role does when launched', async () => {
  const { V2Runtime } = require('../src/play/ipc.cjs');
  const launch = { command: process.execPath, args: ['-e', 'process.exit(0)'], mode: 'real', env: {} };
  const guest = new V2Runtime({
    role: 'guest', route: () => null, roomInfo: () => ({ role: 'guest', selfId: 'g', hostId: 'h' }),
    emitPacket: () => {}, emitStatus: () => {}, launch,
    supervisorOptions: { allowMock: true, elevationCheck: () => false },
  });
  assert.equal(guest.supervisor, null, 'guest has no DeviceHost supervisor');
  assert.equal(guest.shadow, null, 'guest has no shadow device backend');
  await guest.close();
  const host = new V2Runtime({
    role: 'host', route: () => null, roomInfo: () => ({ role: 'host', selfId: 'h', hostId: 'h' }),
    emitPacket: () => {}, emitStatus: () => {}, launch,
    supervisorOptions: { allowMock: true, elevationCheck: () => false },
  });
  assert.ok(host.supervisor, 'host owns the DeviceHost supervisor');
  assert.ok(host.shadow, 'host owns the shadow device backend');
  await host.close();
});

test('guest registers the global Ctrl+Shift+F9 safety stop as soon as a grant row exists, and unregisters after revoke', async t => {
  const {backend, options} = makeSyncHostOptions();
  const registered = [], unregistered = [];
  const guestShortcut = {
    register: accelerator => { registered.push(accelerator); return true; },
    unregister: accelerator => { unregistered.push(accelerator); },
  };
  const pair = createPair(t, {hostOptions: options, guestOptions: {shortcut: guestShortcut}});
  const {state} = pair;
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
  assert.equal(registered.length, 0, 'no global stop before any grant exists');
  const offered = await pair.offer(2, 'pad');
  assert.equal(offered.ok, true, JSON.stringify(offered));
  await waitFor(() => registered.includes('Control+Shift+F9'), {timeout: 2000});
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  assert.equal(pair.accept(), true);
  await waitFor(() => state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase === 'active');
  assert.ok(registered.includes('Control+Shift+F9'), 'guest safety stop is registered while the grant is active (pad mode has no local key capture)');
  assert.equal(await pair.stopHost('USER_REVOKE'), true);
  await waitFor(() => !state.guestSnap.peers.find(peer => peer.peer === 'host')?.grant);
  await waitFor(() => unregistered.includes('Control+Shift+F9'), {timeout: 2000});
  await pair.host.close(); await pair.guest.close();
});

test('TD-A02 heartbeat keeps flowing to the guest while a slow real apply blocks the host chain', { skip: skipNoBinary }, async t => {
  const launch = launchSpec({ dotnetPath: tempHost.dotnet, dllPath: tempHost.dll, mode: 'mock', leaseMs: 400, allowRealBackend: false });
  const supervisor = new DeviceHostSupervisor({ launch, allowMock: true });
  let hold = null;
  const originalApply = supervisor.applyInput.bind(supervisor);
  supervisor.applyInput = async options => {
    if (hold) { const gate = hold; hold = null; await gate; }
    return originalApply(options);
  };
  const pair = createPair(t, { hostOptions: { v2Supervisor: supervisor, v2AllowMock: true } });
  const { state } = pair;
  assert.equal(pair.bindHost(), true);
  assert.equal(pair.share(), true);
  assert.equal(pair.bindGuest(), true);
  await waitFor(() => state.hostPackets.some(event => String(event.data).includes('"op":"welcome"')));
  await waitFor(() => state.hostSnap?.runtime === 'v2' && state.guestSnap?.runtime === 'v2');
  assert.equal(await pair.callHost({ op: 'seats', token: 'tok' }), 'turn');
  const offered = await pair.offer(2, 'pad');
  assert.equal(offered.ok, true, JSON.stringify(offered));
  await waitFor(() => state.guestSnap?.peers?.some(peer => peer.peer === 'host' && peer.phase === 'offered'));
  assert.equal(pair.accept(), true);
  await waitFor(() => state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase === 'active', { timeout: 3000 });
  const beats = () => state.hostPackets.filter(event => String(event.data).includes('"op":"beat"')).length;
  const idleBefore = beats();
  await wait(250);
  assert.ok(beats() > idleBefore, 'heartbeat flows while idle');
  // Block the host chain with a slow apply longer than the 350 ms guest beat lease.
  let release;
  hold = new Promise(resolve => { release = resolve; });
  const press = neutralSnapshot('pad'); press.buttons[0] = 1;
  assert.equal(pair.sample(press).ok, true);
  const before = beats();
  // Wait for a heartbeat to arrive while the apply is still blocked (bounded
  // wait shorter than the 320 ms host lease so the grant survives release).
  // With the old hostChain-queued heartbeat the guest got zero beats here.
  const deadline = Date.now() + 300;
  while (beats() === before && Date.now() < deadline) await wait(10);
  const during = beats();
  assert.ok(during > before, 'heartbeat must keep flowing while apply is blocked (' + before + ' -> ' + during + ')');
  release();
  await wait(160);
  const phase = state.hostSnap.peers.find(peer => peer.peer === 'guest-1')?.phase;
  assert.ok(phase === 'active' || phase === 'paused', 'grant survives the short blocked apply (phase=' + phase + ')');
  if (phase === 'active') assert.equal(pair.sample(neutralSnapshot('pad')).ok, true);
  await pair.host.close(); await pair.guest.close();
});
