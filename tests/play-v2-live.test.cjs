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
