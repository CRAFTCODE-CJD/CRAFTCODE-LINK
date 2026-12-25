'use strict';

// RP-04 — Play transport v2: протокол/валидация, доставка/потери, relative mouse,
// stale/fencing, reconnect, watchdog, интеграция с PlayCoordinator + mock DeviceHost
// и ускоренные endurance-сценарии (L0, fake clock, без реальной сети/ОС/драйверов).

const test = require('node:test');
const assert = require('node:assert/strict');
const {randomUUID} = require('node:crypto');

const {
  TransportV2Endpoint, TransportV2Host,
  PROTOCOL_VERSION, RELIABLE_LANE, SNAPSHOT_LANE, MAX_FRAME_BYTES, MAX_CONTROL_BYTES,
  negotiateVersion, validateV2Frame, decodeV2, encodeV2, edgeSignature,
} = require('../src/play/transport-v2.cjs');
const {PlayCoordinator, ManualClock, neutralSnapshot} = require('../src/play/model/index.cjs');
const {DeviceHostModelBackend} = require('../src/play/device-host.cjs');
const {parseLegacy: decodeLegacyV1} = require('../src/play/protocol.cjs');
const encodeLegacyV1 = (op, grant, fields = {}) => JSON.stringify({v: 1, op, grant, ...fields});
const {REASON_CODES: SCHEMA_REASONS, validateEvent} = require('../src/diag/schema.cjs');

const SCHEMA_REASON_SET = new Set(SCHEMA_REASONS);

class RecordingHostBackend extends DeviceHostModelBackend {
  constructor(options = {}) {
    super(options);
    this.applied = [];
  }
  applyInput(handle, options = {}) {
    const res = super.applyInput(handle, options);
    if (res.ok) {
      this.applied.push({
        handle,
        generation: options.generation,
        report: JSON.parse(JSON.stringify(options.report)),
      });
    }
    return res;
  }
}

function pad(buttons = {}, base = neutralSnapshot('pad')) {
  const snap = JSON.parse(JSON.stringify(base));
  for (const [index, value] of Object.entries(buttons)) snap.buttons[Number(index)] = value;
  return snap;
}
function keyboard(overrides = {}) {
  return {...neutralSnapshot('keyboard'), ...JSON.parse(JSON.stringify(overrides || {}))};
}
function mouse(overrides = {}) {
  return {...neutralSnapshot('mouse'), ...JSON.parse(JSON.stringify(overrides || {}))};
}

function makeWorld({
  participants = ['host', 'guest'], activeLeaseMs = 350, sessionId = 'sess-v2',
  offerTtlMs = 40000, acceptTtlMs = 12000, switchTimeoutMs = 15000,
  turnRequired = false, deviceLeaseMs = null, onEvent = null,
} = {}) {
  const clock = new ManualClock(1000);
  const events = [];
  const sink = typeof onEvent === 'function' ? onEvent : event => events.push(event);
  const backend = new RecordingHostBackend({sessionRef: sessionId});
  let id = 0;
  const coordinator = new PlayCoordinator({
    sessionId, backend, now: () => clock.now(), onEvent: event => sink(event),
    idFactory: () => ++id, activeLeaseMs, offerTtlMs, acceptTtlMs, switchTimeoutMs,
    turnRequired, deviceLeaseMs,
  });
  const prepared = coordinator.prepareSession({
    roomRef: 'room-v2', hostId: 'host', participants,
  });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const activated = coordinator.activateSession({target: {id: 'game-v2'}, consent: true});
  assert.equal(activated.ok, true, JSON.stringify(activated));
  return {
    clock, events, sink, backend, coordinator, sessionId,
    hostId: 'host', epoch: coordinator.session.hostEpoch,
  };
}

function connectGuest(world, {
  peerId = 'guest', routeKey = 'route-1', channelId = 'ch-1',
  endpointOptions = {}, bridgeOptions = {}, guestIdFactory = null,
} = {}) {
  const clock = world.clock;
  const onEvent = event => world.sink(event);
  const host = new TransportV2Host({
    coordinator: world.coordinator, now: () => clock.now(), onEvent, ...bridgeOptions,
  });
  const authHost = host.endpoint.authenticate({peerId, routeKey, channelId});
  assert.equal(authHost.ok, true, JSON.stringify(authHost));
  const guest = new TransportV2Endpoint({
    role: 'guest', sessionId: world.sessionId, hostEpoch: world.coordinator.session.hostEpoch,
    now: () => clock.now(), onEvent, idFactory: guestIdFactory, ...endpointOptions,
  });
  const authGuest = guest.authenticate({peerId: 'host', routeKey, channelId});
  assert.equal(authGuest.ok, true, JSON.stringify(authGuest));
  let currentRoute = routeKey;
  let currentChannel = channelId;
  const hostCtx = fast => ({fast: fast === true, peerId, routeKey: currentRoute, channelId: currentChannel});
  const guestCtx = fast => ({fast: fast === true, peerId: 'host', routeKey: currentRoute, channelId: currentChannel});
  function route(nextRoute, nextChannel) {
    currentRoute = nextRoute;
    currentChannel = nextChannel;
    return guest.authenticate({peerId: 'host', routeKey: currentRoute, channelId: currentChannel});
  }

  function toGuest(packet) {
    return guest.receive(packet.raw, guestCtx(packet.fast === true));
  }
  function toHost(packet) {
    return host.receive(packet.raw, hostCtx(packet.fast === true));
  }
  function deliverOutbox(res, allowFail = false) {
    const results = [];
    for (const packet of (res && res.outbox) || []) {
      const r = toGuest(packet);
      results.push(r);
      if (!allowFail) assert.equal(r.ok, true, `outbox packet rejected: ${JSON.stringify({packet: packet.op, r})}`);
    }
    return results;
  }
  function handshake() {
    const hello = guest.startHello();
    assert.equal(hello.ok, true, JSON.stringify(hello));
    const received = toHost(hello);
    assert.equal(received.ok, true, JSON.stringify(received));
    const delivered = deliverOutbox(received);
    assert.equal(delivered.length, 1);
    assert.equal(guest.negotiated, PROTOCOL_VERSION);
    return received;
  }
  function grant({slot = 1, type = 'pad'} = {}) {
    const offered = host.offer({participantId: peerId, slot, type});
    assert.equal(offered.ok, true, JSON.stringify(offered));
    deliverOutbox(offered);
    assert.equal(guest.grant.state, 'offered');
    const accept = guest.sendAccept();
    assert.equal(accept.ok, true, JSON.stringify(accept));
    const accepted = toHost(accept);
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    deliverOutbox(accepted);
    assert.equal(guest.grant.state, 'active');
    return {
      grantId: offered.grant.grantId, generation: offered.grant.generation,
      offered, accepted,
    };
  }
  function drainGuestPackets(packets, {allowFail = false} = {}) {
    const out = [];
    for (const packet of packets || []) {
      const res = toHost(packet);
      if (!allowFail && !res.ok) assert.fail(`host rejected ${packet.op}: ${JSON.stringify(res)}`);
      const outbox = [];
      for (const rep of res.outbox || []) {
        const r = toGuest(rep);
        outbox.push(r);
      }
      out.push({packet, res, outbox});
    }
    return out;
  }
  function sample(snapshot) {
    const s = guest.sample(snapshot);
    assert.equal(s.ok, true, JSON.stringify(s));
    const delivered = drainGuestPackets(s.packets);
    return {sample: s, delivered};
  }
  function heartbeat() {
    const beat = host.heartbeat();
    assert.equal(beat.ok, true, JSON.stringify(beat));
    deliverOutbox(beat);
    return beat;
  }
  function pollHost() {
    const res = host.poll();
    assert.equal(res.ok, true, JSON.stringify(res));
    deliverOutbox(res, true);
    return res;
  }
  return {
    host, guest, peerId, routeKey, channelId, hostCtx, guestCtx, route,
    toGuest, toHost, deliverOutbox, handshake, grant, drainGuestPackets,
    sample, heartbeat, pollHost,
  };
}

function setupPair(worldOptions = {}, pairOptions = {}) {
  const world = makeWorld(worldOptions);
  const pair = connectGuest(world, pairOptions);
  pair.handshake();
  return {world, pair};
}

test('RP-04: версия v2, отказ v1/unknown без fallback, строгая валидация кадров/lane/размера', () => {
  assert.equal(PROTOCOL_VERSION, 2);
  assert.deepEqual(negotiateVersion({v: 2, supported: [2]}), {ok: true, version: 2, negotiated: 2});
  assert.deepEqual(negotiateVersion([2]), {ok: true, version: 2, negotiated: 2});
  for (const offer of [{v: 1}, {v: 1, supported: [1]}, {v: 2, supported: [1]}, {v: 3}, {v: 2, supported: [1, 3]}]) {
    const res = negotiateVersion(offer);
    assert.equal(res.ok, false, JSON.stringify(offer));
    assert.equal(res.code, 'UNSUPPORTED', JSON.stringify(res));
    assert.equal(res.detail, 'UNSUPPORTED_VERSION', JSON.stringify(res));
    assert.deepEqual(res.supported, [2]);
    assert.equal(res.minVersion, 2);
  }
  assert.equal(negotiateVersion({v: 2, supported: [2, 2]}).ok, false);
  assert.equal(negotiateVersion({v: '2'}).code, 'INVALID_ARGUMENT');
  assert.equal(negotiateVersion(null).code, 'INVALID_ARGUMENT');

  const hello = {sessionId: 'sess-v2', hostEpoch: 1, supported: [2], nonce: 'nonce-1'};
  const rawHello = encodeV2('hello', hello);
  assert.equal(decodeV2(rawHello).ok, true);
  assert.equal(decodeV2(rawHello, {fast: true}).detail, 'LANE');
  assert.equal(decodeV2(JSON.stringify({v: 1, op: 'offer', grant: randomUUID()})).detail, 'UNSUPPORTED_VERSION');
  assert.equal(decodeV2(JSON.stringify({v: 1, op: 'offer', grant: randomUUID()})).code, 'UNSUPPORTED');
  assert.equal(decodeV2(JSON.stringify({v: 9, op: 'hello'})).detail, 'UNSUPPORTED_VERSION');
  assert.equal(decodeV2(JSON.stringify({v: '2', op: 'hello'})).detail, 'VERSION');
  assert.equal(decodeV2('{bad json').detail, 'FRAME');
  assert.equal(decodeV2(42).detail, 'FRAME');
  assert.equal(decodeV2(' '.repeat(MAX_FRAME_BYTES + 1)).detail, 'FRAME_TOO_LARGE');

  // v1-декодер не понимает v2 и наоборот: автоматического fallback нет.
  assert.equal(decodeLegacyV1(rawHello, false), null);
  const legacyOffer = encodeLegacyV1('offer', randomUUID(), {mode: 'pad', slot: 1});
  assert.ok(decodeLegacyV1(legacyOffer, false));
  assert.equal(decodeV2(legacyOffer).detail, 'UNSUPPORTED_VERSION');

  // Строгие поля/типы/диапазоны; unknown/forged поля отвергаются.
  const base = {
    v: 2, op: 'edge', sessionId: 'sess-v2', hostEpoch: 1, grantId: 'grant-1', generation: 1,
    round: 0, slot: 1, type: 'pad', seq: 1, edge: 1, tick: 1, snapshot: pad({0: 1}),
  };
  assert.equal(validateV2Frame(base, {fast: false}).ok, true);
  assert.equal(validateV2Frame({...base, extra: 1}, {fast: false}).detail, 'FIELD');
  assert.equal(validateV2Frame({...base, participantId: 'guest'}, {fast: false}).detail, 'FIELD');
  assert.equal(validateV2Frame({...base, slot: 9}, {fast: false}).detail, 'SLOT');
  assert.equal(validateV2Frame({...base, generation: 0}, {fast: false}).detail, 'GENERATION');
  assert.equal(validateV2Frame({...base, seq: 0}, {fast: false}).detail, 'SEQ');
  assert.equal(validateV2Frame({...base, tick: 0}, {fast: false}).detail, 'TICK');
  assert.equal(validateV2Frame({...base, round: -1}, {fast: false}).detail, 'ROUND');
  assert.equal(validateV2Frame({...base, snapshot: {...base.snapshot, extra: 1}}, {fast: false}).ok, false);
  assert.equal(validateV2Frame({...base, snapshot: pad({0: 3})}, {fast: false}).detail, 'SNAPSHOT_BUTTONS');
  assert.equal(validateV2Frame({...base, snapshot: {type: 'mouse', buttons: 0, dx: 1, dy: 0, wheel: 0}}, {fast: false}).detail, 'SNAPSHOT_TYPE');
  assert.equal(validateV2Frame({...base, type: 'keyboard', snapshot: keyboard({keys: ['F9'], modifiers: 0x33})}, {fast: false}).detail, 'RESERVED_HOTKEY');
  assert.equal(validateV2Frame({...base, op: 'state'}, {fast: false}).detail, 'LANE');
  assert.equal(validateV2Frame({...base, op: 'state'}, {fast: true}).ok, true);
  assert.equal(validateV2Frame({...base, op: 'unknown-op'}, {fast: false}).code, 'UNSUPPORTED');
  const pauseBase = {v: 2, op: 'pause', sessionId: 'sess-v2', hostEpoch: 1, grantId: 'grant-1', generation: 1, round: 1, slot: 1, type: 'pad'};
  assert.equal(validateV2Frame({...pauseBase, reason: 'NOT_A_REASON'}, {fast: false}).detail, 'REASON');
  assert.equal(validateV2Frame({...pauseBase, reason: 'HEARTBEAT_TIMEOUT'}, {fast: false}).ok, true);
  assert.throws(() => encodeV2('edge', {...base, v: 2, op: undefined, extra: 1}));
});

test('RP-04: v2 handshake/negotiate, v1/unknown клиент не получает grant; legacy v1-протокол без изменений', () => {
  const world = makeWorld();
  const pair = connectGuest(world);
  const {guest, host} = pair;

  // До hello v2 offer отклоняется как NOT_NEGOTIATED и не создаёт grant в координаторе.
  const early = host.offer({participantId: 'guest', slot: 1, type: 'pad'});
  assert.equal(early.ok, false);
  assert.equal(early.code, 'NOT_AUTHORIZED');
  assert.equal(early.detail, 'NOT_NEGOTIATED');
  assert.equal(world.coordinator.grants.list().length, 0);

  // v1-кадр на v2 endpoint → typed UNSUPPORTED_VERSION, состояние не меняется.
  const legacyOffer = encodeLegacyV1('offer', randomUUID(), {mode: 'pad', slot: 1});
  const v1res = host.receive(legacyOffer, pair.hostCtx(false));
  assert.equal(v1res.ok, false);
  assert.equal(v1res.code, 'UNSUPPORTED');
  assert.equal(v1res.detail, 'UNSUPPORTED_VERSION');
  assert.equal(host.endpoint.grant, null);
  assert.equal(host.endpoint.negotiated, null);

  // hello, где клиент умеет только v1 → отказ без fallback.
  const oldHello = encodeV2('hello', {
    sessionId: world.sessionId, hostEpoch: 1, supported: [1], nonce: 'old-1',
  });
  const oldRes = host.receive(oldHello, pair.hostCtx(false));
  assert.equal(oldRes.code, 'UNSUPPORTED');
  assert.equal(oldRes.detail, 'UNSUPPORTED_VERSION');
  assert.equal(host.endpoint.negotiated, null);
  assert.equal(world.coordinator.grants.list().length, 0);

  // Обычный v2 handshake и grant.
  const hello = guest.startHello();
  const hostHello = pair.toHost(hello);
  assert.equal(hostHello.ok, true);
  assert.equal(hostHello.op, 'hello');
  pair.deliverOutbox(hostHello);
  assert.equal(host.endpoint.negotiated, 2);
  assert.equal(guest.negotiated, 2);
  const granted = pair.grant();
  assert.equal(world.coordinator.grants.list().length, 1);
  assert.equal(granted.grantId, world.coordinator.grants.list()[0].grantId);
  assert.equal(world.coordinator.grants.list()[0].participantId, 'guest');

  // v2 кадр не декодируется legacy v1-протоколом; legacy v1-клиент не получает v2 grant.
  assert.equal(decodeLegacyV1(hello.raw, false), null);
  assert.equal(decodeLegacyV1(encodeV2('offer', {
    sessionId: world.sessionId, hostEpoch: 1, grantId: 'grant-x', generation: 1, round: 0,
    slot: 1, type: 'pad',
  }), false), null);
});

test('RP-04: apply → pause/neutral → resume/reapply → revoke → новый grant → close (DeviceHostModelBackend)', () => {
  const {world, pair} = setupPair({activeLeaseMs: 350});
  const {host, guest} = pair;
  const granted = pair.grant({slot: 1, type: 'pad'});
  const grantId = granted.grantId;
  const generation = granted.generation;
  const device = world.coordinator.devices.list()[0];
  const deviceId = device.deviceId;
  const backendHandle = device.backendHandle;
  assert.equal(device.state, 'ConnectedActive');
  assert.equal(world.backend.peer.devices.get(backendHandle).state, 'neutral');

  // Применение полного снимка (pad) через mock DeviceHost.
  const press = pad({0: 1});
  pair.sample(press);
  assert.equal(world.backend.applied.length, 1);
  assert.deepEqual(world.backend.applied[0].report, press);
  assert.equal(world.backend.peer.devices.get(backendHandle).state, 'active');
  assert.equal(world.backend.peer.devices.get(backendHandle).appliedCount, 1);
  assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedActive');

  // Пауза: neutral (не destroy), identity/handle сохраняются.
  const paused = host.pause({reason: 'VIDEO_UNAVAILABLE'});
  assert.equal(paused.ok, true, JSON.stringify(paused));
  pair.deliverOutbox(paused);
  assert.equal(world.coordinator.grants.get(grantId).state, 'Paused');
  assert.equal(world.coordinator.grants.get(grantId).round, 1);
  assert.equal(guest.grant.state, 'paused');
  assert.equal(guest.grant.round, 1);
  assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedNeutral');
  assert.equal(world.backend.peer.devices.get(backendHandle).state, 'neutral');
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);

  // Ввод во время паузы: локально отклоняется, старый round — stale.
  const pausedSample = guest.sample(press);
  assert.equal(pausedSample.ok, false);
  assert.equal(pausedSample.code, 'INVALID_STATE');
  const pressEdgeRaw = encodeV2('edge', {
    sessionId: world.sessionId, hostEpoch: 1, grantId, generation, round: 0, slot: 1, type: 'pad',
    seq: 99, edge: 1, tick: 1, snapshot: press,
  });
  const stalePaused = pair.toHost({raw: pressEdgeRaw, fast: false});
  assert.equal(stalePaused.ok, false);
  assert.equal(stalePaused.code, 'STALE_GENERATION');
  assert.equal(world.backend.applied.length, 1);

  // Явный resume от гостя: координатор реактивирует устройство, start+beat, полный
  // снимок снова применяется на тот же handle/identity.
  const resumeReq = guest.sendResume();
  assert.equal(resumeReq.ok, true, JSON.stringify(resumeReq));
  const resumeRes = pair.toHost(resumeReq);
  assert.equal(resumeRes.ok, true, JSON.stringify(resumeRes));
  pair.deliverOutbox(resumeRes);
  assert.equal(guest.grant.state, 'active');
  assert.equal(guest.grant.round, 1);
  assert.equal(world.coordinator.grants.get(grantId).state, 'Active');
  assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedActive');

  pair.sample(press);
  assert.equal(world.backend.applied.length, 2);
  assert.equal(world.backend.applied[1].handle, world.backend.applied[0].handle);
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);

  // Старый кадр round 0 после resume (round 1) не применяется.
  const staleAfterResume = pair.toHost({raw: pressEdgeRaw, fast: false});
  assert.equal(staleAfterResume.ok, false);
  assert.equal(staleAfterResume.code, 'STALE_GENERATION');
  assert.equal(world.backend.applied.length, 2);

  // Revoke: stop доставлен гостю, устройство neutral, сессия жива.
  const revoked = host.revoke({reason: 'USER_REVOKE'});
  assert.equal(revoked.ok, true, JSON.stringify(revoked));
  pair.deliverOutbox(revoked);
  assert.equal(guest.grant.state, 'ended');
  assert.equal(world.coordinator.grants.get(grantId), null);
  assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedNeutral');
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);
  assert.equal(guest.sample(press).code, 'STALE_GENERATION');

  // Новый grant: новый grantId/generation, identity/handle прежние.
  const second = pair.grant({slot: 1, type: 'pad'});
  assert.notEqual(second.grantId, grantId);
  assert.ok(second.generation > generation);
  pair.sample(press);
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);
  assert.equal(world.backend.applied.at(-1).handle, world.backend.applied[0].handle);
  assert.equal(world.backend.peer.devices.get(backendHandle).state, 'active');

  // Close: close-кадр, устройства уничтожаются только владельцем сессии.
  const closed = host.close();
  assert.equal(closed.ok, true);
  const closedDelivered = pair.deliverOutbox(closed, true);
  assert.equal(closedDelivered.length, 1);
  assert.equal(guest.closed, true);
  assert.equal(world.coordinator.session.lifecycle, 'Closed');
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 1);
  assert.equal(world.backend.peer.devices.size, 0);

  // События/метрики без сырых снимков/клавиш/координат.
  const serializedEvents = JSON.stringify(world.events);
  assert.equal(serializedEvents.includes('"snapshot"'), false);
  assert.equal(serializedEvents.includes('"buttons"'), false);
  for (const event of world.events) {
    if (event.reason !== undefined) assert.ok(SCHEMA_REASON_SET.has(event.reason), `reason ${event.reason}`);
  }
});

test('RP-04: relative mouse delta/buttons/wheel — ровно один раз, stale/duplicate/reorder не переигрываются', () => {
  const pairOptions = {endpointOptions: {ratePerSec: 1000, rateBurst: 1000, quickRatePerSec: 1000, quickRateBurst: 100}};
  const {world, pair} = setupPair({participants: ['host', 'guest']}, pairOptions);
  const {guest} = pair;
  const granted = pair.grant({slot: 3, type: 'mouse'});
  assert.ok(granted.grantId);

  // state-кадры (delta/колесо не меняют edge): seq 1..2.
  const first = mouse({dx: 10, dy: -5, wheel: 1});
  const second = mouse({dx: -3, dy: 4, wheel: -2});
  const s1 = guest.sample(first);
  assert.equal(s1.ok, true, JSON.stringify(s1));
  assert.equal(s1.packets.length, 1);
  assert.equal(s1.packets[0].op, 'state');
  const rawState1 = s1.packets[0].raw;
  const firstRes = pair.toHost(s1.packets[0]);
  assert.equal(firstRes.ok, true);
  assert.equal(firstRes.applied, true);
  for (const p of firstRes.outbox) pair.toGuest(p);

  // Дубликат seq 1 (тот же raw) — не применяется и не повторяет delta.
  const dup = pair.toHost({raw: rawState1, fast: true});
  assert.equal(dup.ok, true);
  assert.equal(dup.applied, false);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.detail, 'DUPLICATE_SEQ');
  assert.equal(world.backend.applied.length, 1);

  // seq 2 применяется.
  const s2 = guest.sample(second);
  assert.equal(s2.ok, true);
  const rawState2 = s2.packets[0].raw;
  const secondRes = pair.toHost(s2.packets[0]);
  assert.equal(secondRes.ok, true);
  assert.equal(secondRes.applied, true);
  for (const p of secondRes.outbox) pair.toGuest(p);

  // Порядок: seq 4 (delta +7) приходит раньше seq 3 (delta +100) — seq 4
  // применяется, а устаревший seq 3 отбрасывается без повторного применения.
  const third = mouse({dx: 100, dy: 100, wheel: 3});
  const fourth = mouse({dx: 7, dy: 1, wheel: 4});
  const s3 = guest.sample(third);
  const s4 = guest.sample(fourth);
  assert.equal(s3.seq, 3);
  assert.equal(s4.seq, 4);
  const fourthRes = pair.toHost(s4.packets[0]);
  assert.equal(fourthRes.applied, true);
  for (const p of fourthRes.outbox) pair.toGuest(p);
  const lateThird = pair.toHost(s3.packets[0]);
  assert.equal(lateThird.ok, true);
  assert.equal(lateThird.applied, false);
  assert.equal(lateThird.detail, 'STALE_SEQ');

  // Повторная доставка seq 2 после seq 4 — stale, не применяется.
  const replaySecond = pair.toHost({raw: rawState2, fast: true});
  assert.equal(replaySecond.applied, false);
  assert.equal(replaySecond.detail, 'STALE_SEQ');

  assert.equal(world.backend.applied.length, 3);
  const deltas = world.backend.applied.map(entry => entry.report);
  assert.deepEqual(deltas.map(r => [r.type, r.dx, r.dy, r.wheel]), [
    ['mouse', 10, -5, 1],
    ['mouse', -3, 4, -2],
    ['mouse', 7, 1, 4],
  ]);
  assert.equal(deltas.reduce((sum, r) => sum + r.dx, 0), 14);
  assert.equal(deltas.reduce((sum, r) => sum + r.dy, 0), 0);
  assert.equal(deltas.reduce((sum, r) => sum + r.wheel, 0), 3);

  // Клик мышью — edge (reliable + quick), повторный edge не применяется дважды.
  const click = mouse({buttons: 1, dx: 0, dy: 0, wheel: 0});
  const clickSample = guest.sample(click);
  assert.equal(clickSample.ok, true);
  assert.equal(clickSample.op, 'edge');
  const quickPkt = clickSample.packets.find(p => p.op === 'quick');
  const edgePkt = clickSample.packets.find(p => p.op === 'edge');
  assert.ok(quickPkt && edgePkt);
  const quickRes = pair.toHost(quickPkt);
  assert.equal(quickRes.applied, true);
  for (const p of quickRes.outbox) pair.toGuest(p);
  const edgeDup = pair.toHost(edgePkt);
  assert.equal(edgeDup.ok, true);
  assert.equal(edgeDup.applied, false);
  assert.equal(edgeDup.detail, 'DUPLICATE_EDGE');
  for (const p of edgeDup.outbox) pair.toGuest(p);
  assert.equal(world.backend.applied.length, 4);
  assert.equal(world.backend.applied.at(-1).report.buttons, 1);

  // Stale delta от старого seq после клика не применяется.
  const staleAfterClick = pair.toHost({raw: rawState1, fast: true});
  assert.equal(staleAfterClick.applied, false);
  assert.equal(world.backend.applied.length, 4);

  // Отпускание кнопки — следующий edge (sig меняется), не теряется.
  const releaseClick = mouse({buttons: 0});
  const relSample = guest.sample(releaseClick);
  assert.equal(relSample.op, 'edge');
  for (const p of relSample.packets) {
    const r = pair.toHost(p);
    if (r.applied) for (const x of r.outbox) pair.toGuest(x);
  }
  assert.equal(world.backend.applied.length, 5);
  assert.equal(world.backend.applied.at(-1).report.buttons, 0);
  assert.equal(guest.stats().pendingEdges, 0);
});

test('RP-04: защита — unknown/malformed/oversize, forged route/direction/snapshot, stale grant/epoch/round/paused/revoked', () => {
  const pairOptions = {endpointOptions: {ratePerSec: 1000, rateBurst: 1000, quickRatePerSec: 1000, quickRateBurst: 100}};
  const {world, pair} = setupPair({activeLeaseMs: 5000}, pairOptions);
  const {host, guest} = pair;
  const granted = pair.grant({slot: 1, type: 'pad'});
  const scope = {
    sessionId: world.sessionId, hostEpoch: 1,
    grantId: granted.grantId, generation: granted.generation, round: 0, slot: 1, type: 'pad',
  };

  // Malformed / unknown поля / oversize не меняют состояние и не применяются.
  for (const [raw, detail] of [
    [null, 'FRAME'], [42, 'FRAME'], ['{oops', 'FRAME'], ['[]', 'FRAME'], ['"str"', 'FRAME'],
    [' '.repeat(MAX_FRAME_BYTES + 5), 'FRAME_TOO_LARGE'],
  ]) {
    const res = host.receive(raw, pair.hostCtx(false));
    assert.equal(res.ok, false);
    assert.equal(res.code, 'INVALID_ARGUMENT');
    assert.equal(res.detail, detail);
  }

  const validStateRaw = guest.sample(pad({})).packets[0].raw;
  const validState = JSON.parse(validStateRaw);
  // Неизвестное/forged поле.
  const forgedField = host.receive(JSON.stringify({...validState, participantId: 'host'}), pair.hostCtx(true));
  assert.equal(forgedField.ok, false);
  assert.equal(forgedField.detail, 'FIELD');
  // Неверный lane (state на reliable lane).
  const wrongLane = host.receive(validStateRaw, pair.hostCtx(false));
  assert.equal(wrongLane.ok, false);
  assert.equal(wrongLane.detail, 'LANE');
  // Неверный peer/route/channel.
  for (const ctx of [
    {fast: true, peerId: 'other', routeKey: 'route-1', channelId: 'ch-1'},
    {fast: true, peerId: 'guest', routeKey: 'route-x', channelId: 'ch-1'},
    {fast: true, peerId: 'guest', routeKey: 'route-1', channelId: 'ch-x'},
    {fast: true},
  ]) {
    const res = host.receive(validStateRaw, ctx);
    assert.equal(res.ok, false);
    assert.equal(res.code, 'NOT_AUTHORIZED');
    assert.equal(res.detail, 'ROUTE');
  }
  // Неверный sessionId / epoch / generation / slot / type.
  const validFrame = JSON.parse(validStateRaw);
  assert.equal(host.receive(JSON.stringify({...validFrame, sessionId: 'sess-other'}), pair.hostCtx(true)).code, 'STALE_SESSION');
  assert.equal(host.receive(JSON.stringify({...validFrame, hostEpoch: 0}), pair.hostCtx(true)).code, 'STALE_EPOCH');
  assert.equal(host.receive(JSON.stringify({...validFrame, generation: granted.generation + 1}), pair.hostCtx(true)).code, 'STALE_GENERATION');
  assert.equal(host.receive(JSON.stringify({...validFrame, slot: 2}), pair.hostCtx(true)).code, 'STALE_GENERATION');
  assert.equal(host.receive(JSON.stringify({...validFrame, type: 'keyboard'}), pair.hostCtx(true)).ok, false);
  // Неверное направление (host-кадр на host endpoint).
  const wrongDirection = host.receive(encodeV2('beat', {...scope, tick: 1}), pair.hostCtx(false));
  assert.equal(wrongDirection.ok, false);
  assert.equal(wrongDirection.code, 'NOT_AUTHORIZED');
  assert.equal(wrongDirection.detail, 'DIRECTION');
  // guest endpoint до negotiate отклоняет session-кадры.
  const rawGuest = new TransportV2Endpoint({role: 'guest', sessionId: world.sessionId, hostEpoch: 1});
  assert.equal(rawGuest.receive(validStateRaw, {fast: true, peerId: 'host', routeKey: 'r', channelId: 'c'}).detail, 'BINDING');
  rawGuest.authenticate({peerId: 'host', routeKey: 'r', channelId: 'c'});
  const notNeg = rawGuest.send('accept', {grantId: 'grant-1', generation: 1, round: 0, slot: 1, type: 'pad'});
  assert.equal(notNeg.ok, false);
  assert.equal(notNeg.code, 'NOT_AUTHORIZED');
  assert.equal(notNeg.detail, 'NOT_NEGOTIATED');

  // Валидный state применяется (seq 1, нейтральный pad).
  const firstState = host.receive(validStateRaw, pair.hostCtx(true));
  assert.equal(firstState.ok, true, JSON.stringify(firstState));
  assert.equal(firstState.applied, true);
  assert.ok(firstState.outbox.every(p => p.op === 'ack'));
  assert.equal(world.backend.applied.length, 1);

  // Quick с gap отвергается как dropped (fast lane), не применяется.
  const quickGap = encodeV2('quick', {
    ...scope, seq: 5, edge: 5, tick: 1, snapshot: pad({0: 1}),
  });
  const gapRes = host.receive(quickGap, pair.hostCtx(true));
  assert.equal(gapRes.ok, true);
  assert.equal(gapRes.applied, false);
  assert.equal(gapRes.detail, 'EDGE_GAP');
  assert.equal(world.backend.applied.length, 1);

  // Reliable edge с gap — SEQUENCE_ERROR; host fail-closed: revoke/neutral + stop.
  const edgeGap = encodeV2('edge', {...scope, seq: 2, edge: 3, tick: 1, snapshot: pad({0: 1})});
  const edgeGapRes = host.receive(edgeGap, pair.hostCtx(false));
  assert.equal(edgeGapRes.ok, false);
  assert.equal(edgeGapRes.code, 'SEQUENCE_ERROR');
  assert.equal(edgeGapRes.detail, 'EDGE_GAP');
  assert.equal(edgeGapRes.fenced, true);
  assert.ok(edgeGapRes.outbox.some(p => p.op === 'stop'));
  assert.equal(world.backend.applied.length, 1);
  assert.equal(world.coordinator.grants.get(granted.grantId), null);
  assert.equal(world.coordinator.devices.list()[0].state, 'ConnectedNeutral');
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);
  pair.deliverOutbox(edgeGapRes);
  assert.equal(guest.grant.state, 'ended');

  // Новый grant #2: edge без реального изменения кнопок (подмена signature) — отказ.
  const g2 = pair.grant({slot: 1, type: 'pad'});
  const scope2 = {
    sessionId: world.sessionId, hostEpoch: 1,
    grantId: g2.grantId, generation: g2.generation, round: 0, slot: 1, type: 'pad',
  };
  const fakeEdge = encodeV2('edge', {...scope2, seq: 1, edge: 1, tick: 1, snapshot: pad({})});
  const fakeEdgeRes = host.receive(fakeEdge, pair.hostCtx(false));
  assert.equal(fakeEdgeRes.ok, false);
  assert.equal(fakeEdgeRes.code, 'SEQUENCE_ERROR');
  assert.equal(fakeEdgeRes.detail, 'EDGE_MISMATCH');
  assert.equal(world.backend.applied.length, 1);
  pair.deliverOutbox(fakeEdgeRes);
  assert.equal(guest.grant.state, 'ended');

  // Новый grant #3: state с изменённой кнопкой, но тем же edge — fast drop, не применяется.
  const g3 = pair.grant({slot: 1, type: 'pad'});
  const scope3 = {
    sessionId: world.sessionId, hostEpoch: 1,
    grantId: g3.grantId, generation: g3.generation, round: 0, slot: 1, type: 'pad',
  };
  const smuggled = encodeV2('state', {...scope3, seq: 1, edge: 0, tick: 1, snapshot: pad({0: 1})});
  const smuggledRes = host.receive(smuggled, pair.hostCtx(true));
  assert.equal(smuggledRes.ok, true);
  assert.equal(smuggledRes.applied, false);
  assert.equal(smuggledRes.detail, 'EDGE_MISMATCH');
  assert.equal(world.backend.applied.length, 1);

  // Корректное нажатие (edge 1, seq 1) затем отпускание (edge 2, seq 2) применяются.
  const pressEdge = encodeV2('edge', {...scope3, seq: 1, edge: 1, tick: 1, snapshot: pad({0: 1})});
  const pressRes = host.receive(pressEdge, pair.hostCtx(false));
  assert.equal(pressRes.ok, true, JSON.stringify(pressRes));
  assert.equal(pressRes.applied, true);
  assert.ok(pressRes.outbox.every(p => p.op === 'ack'));
  const releaseEdge = encodeV2('edge', {...scope3, seq: 2, edge: 2, tick: 1, snapshot: pad({})});
  const releaseRes = host.receive(releaseEdge, pair.hostCtx(false));
  assert.equal(releaseRes.ok, true, JSON.stringify(releaseRes));
  assert.equal(releaseRes.applied, true);
  assert.ok(releaseRes.outbox.every(p => p.op === 'ack'));
  assert.equal(world.backend.applied.length, 3);
  assert.equal(world.backend.applied.at(-1).report.buttons[0], 0);

  // Повторная доставка press edge (replay после release) — stale, не применяется.
  const replay = host.receive(pressEdge, pair.hostCtx(false));
  assert.equal(replay.ok, true);
  assert.equal(replay.applied, false);
  assert.equal(replay.detail, 'STALE_EDGE');
  assert.ok(replay.outbox.every(p => p.op === 'ack'));
  assert.equal(world.backend.applied.length, 3);

  // Pause: ввод в paused с текущим round → INVALID_STATE; старый round → stale.
  const paused = host.pause({reason: 'HOST_FOCUS_LOST'});
  assert.equal(paused.ok, true, JSON.stringify(paused));
  pair.deliverOutbox(paused);
  const pausedFrame = encodeV2('edge', {
    ...scope3, round: 1, seq: 3, edge: 3, tick: 1, snapshot: pad({0: 1}),
  });
  const pausedRes = host.receive(pausedFrame, pair.hostCtx(false));
  assert.equal(pausedRes.ok, false);
  assert.equal(pausedRes.code, 'INVALID_STATE');
  assert.equal(pausedRes.reason, 'HOST_FOCUS_LOST');
  assert.equal(world.backend.applied.length, 3);
  const oldRoundFrame = encodeV2('edge', {...scope3, round: 0, seq: 3, edge: 3, tick: 1, snapshot: pad({0: 1})});
  const oldRoundRes = host.receive(oldRoundFrame, pair.hostCtx(false));
  assert.equal(oldRoundRes.ok, false);
  assert.equal(oldRoundRes.code, 'STALE_GENERATION');

  // Revoke: после отзыва все старые кадры отвергаются, включая новый grant.
  const revoked = host.revoke({reason: 'USER_REVOKE'});
  assert.equal(revoked.ok, true);
  pair.deliverOutbox(revoked);
  const oldGrantRaw = encodeV2('edge', {...scope3, seq: 4, edge: 3, tick: 1, snapshot: pad({0: 1})});
  const afterRevoke = host.receive(oldGrantRaw, pair.hostCtx(false));
  assert.equal(afterRevoke.ok, false);
  assert.equal(afterRevoke.code, 'STALE_GENERATION');
  // Новый grant с новым generation; старый кадр остаётся stale.
  const second = pair.grant({slot: 1, type: 'pad'});
  const oldAfterNew = host.receive(oldGrantRaw, pair.hostCtx(false));
  assert.equal(oldAfterNew.ok, false);
  assert.equal(oldAfterNew.code, 'STALE_GENERATION');
  const newScope = {
    sessionId: world.sessionId, hostEpoch: 1,
    grantId: second.grantId, generation: second.generation, round: 0, slot: 1, type: 'pad',
  };
  const newEdge = encodeV2('edge', {...newScope, seq: 1, edge: 1, tick: 1, snapshot: pad({0: 1})});
  const newRes = host.receive(newEdge, pair.hostCtx(false));
  assert.equal(newRes.ok, true, JSON.stringify(newRes));
  assert.equal(newRes.applied, true);
  assert.equal(world.backend.applied.length, 4);
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);

  // События не содержат raw snapshot/клавиш/координат; причины нормализованы.
  const serialized = JSON.stringify(world.events);
  assert.equal(serialized.includes('"snapshot"'), false);
  assert.equal(JSON.stringify(world.events.filter(e => e.type === 'transport.rejected')).includes('"buttons"'), false);
  for (const event of world.events) {
    if (event.reason !== undefined) assert.ok(SCHEMA_REASON_SET.has(event.reason), `reason ${event.reason}`);
  }
});

test('RP-04: rate limit, backpressure/queue bounds, repair limits и N04 pause с reason без разрушения сессии', () => {
  // 1) Host inbound rate limit: лишний кадр отклоняется RATE_LIMIT без применения;
  // после восстановления token bucket тот же seq применяется.
  {
    const world = makeWorld({activeLeaseMs: 10000});
    const pair = connectGuest(world, {
      bridgeOptions: {endpointOptions: {ratePerSec: 5, rateBurst: 4, outRatePerSec: 100, outRateBurst: 100}},
      endpointOptions: {ratePerSec: 1000, rateBurst: 1000, quickRatePerSec: 1000, quickRateBurst: 100},
    });
    pair.handshake(); // hello: -1 token (осталось 3)
    const granted = pair.grant({slot: 3, type: 'mouse'}); // accept: -1 token (осталось 2)
    assert.ok(granted.grantId);
    const frames = [];
    for (let i = 0; i < 3; i++) {
      const sample = pair.guest.sample(mouse({dx: 1 + i, dy: 0, wheel: 0}));
      assert.equal(sample.ok, true, JSON.stringify(sample));
      frames.push(sample.packets[0]);
    }
    // 2 кадра проходят (seq 1,2), третий упирается в rate limit.
    assert.equal(pair.toHost(frames[0]).applied, true);
    assert.equal(pair.toHost(frames[1]).applied, true);
    const limited = pair.toHost(frames[2]);
    assert.equal(limited.ok, false);
    assert.equal(limited.code, 'CONFLICT');
    assert.equal(limited.reason, 'RATE_LIMIT');
    assert.equal(world.backend.applied.length, 2);
    assert.ok(world.events.some(e => e.type === 'transport.rate_limited' && e.reason === 'RATE_LIMIT'));
    // token bucket пополнился (1/сек): seq 3 теперь применяется.
    world.clock.advance(1000);
    const retried = pair.toHost(frames[2]);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assert.equal(retried.applied, true);
    assert.equal(world.backend.applied.length, 3);
  }

  // 2) N04: серия rate violations у host-адаптера → безопасная пауза/neutral
  // с reason RATE_LIMIT, сессия остаётся Active.
  {
    const world = makeWorld({activeLeaseMs: 10000});
    const pair = connectGuest(world, {
      bridgeOptions: {
        maxRateViolations: 2,
        endpointOptions: {ratePerSec: 1, rateBurst: 3, outRatePerSec: 100, outRateBurst: 100},
      },
      endpointOptions: {ratePerSec: 1000, rateBurst: 1000, quickRatePerSec: 1000, quickRateBurst: 100},
    });
    pair.handshake(); // -1
    const granted = pair.grant({slot: 3, type: 'mouse'}); // -1 → осталось 1
    assert.ok(granted.grantId);
    const frames = [];
    for (let i = 0; i < 3; i++) {
      const sample = pair.guest.sample(mouse({dx: 5, dy: 0, wheel: 0}));
      assert.equal(sample.ok, true, JSON.stringify(sample));
      frames.push(sample.packets[0]);
    }
    const okFrame = pair.toHost(frames[0]);
    assert.equal(okFrame.applied, true); // токены 0
    const v1 = pair.toHost(frames[1]);
    assert.equal(v1.ok, false);
    assert.equal(v1.reason, 'RATE_LIMIT');
    const v2 = pair.toHost(frames[2]);
    assert.equal(v2.ok, false);
    assert.equal(v2.reason, 'RATE_LIMIT');
    assert.equal(v2.fenced, true);
    assert.ok(v2.outbox.some(p => p.op === 'pause'));
    assert.equal(world.coordinator.grants.get(granted.grantId).state, 'Paused');
    assert.equal(world.coordinator.grants.get(granted.grantId).pauseReason, 'RATE_LIMIT');
    assert.equal(world.coordinator.devices.list()[0].state, 'ConnectedNeutral');
    assert.equal(world.backend.peer.devices.values().next().value.state, 'neutral');
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    for (const p of v2.outbox) assert.equal(pair.toGuest(p).ok, true);
    assert.equal(pair.guest.grant.state, 'paused');
    assert.equal(pair.guest.grant.pauseReason, 'RATE_LIMIT');
  }

  // 3) Guest out-rate: edge не теряется молча (typed RATE_LIMIT), движение skip.
  {
    const world = makeWorld({activeLeaseMs: 10000});
    const pair = connectGuest(world, {
      endpointOptions: {
        ratePerSec: 1000, rateBurst: 1000, outRatePerSec: 1, outRateBurst: 2,
        quickRatePerSec: 1, quickRateBurst: 5, leaseMs: 5000,
      },
    });
    pair.handshake(); // hello -1
    pair.grant({slot: 1, type: 'pad'}); // accept -1 → 0 токенов
    const press = pad({0: 1});
    const rateFail = pair.guest.sample(press);
    assert.equal(rateFail.ok, false);
    assert.equal(rateFail.code, 'CONFLICT');
    assert.equal(rateFail.reason, 'RATE_LIMIT');
    assert.equal(rateFail.detail, 'EDGE_RATE');
    assert.equal(pair.guest.grant.edge, 0);
    assert.equal(pair.guest.stats().pendingEdges, 0);
    world.clock.advance(1000); // +1 токен
    const changed = pair.guest.sample(press);
    assert.equal(changed.ok, true, JSON.stringify(changed));
    assert.equal(changed.op, 'edge');
    assert.equal(changed.edge, 1);
    // Сразу следующий неизменившийся снимок: токена нет → motion skip, edge не растёт.
    const skipped = pair.guest.sample(press);
    assert.equal(skipped.ok, true);
    assert.equal(skipped.dropped, true);
    assert.equal(skipped.reason, 'RATE_LIMIT');
    assert.equal(skipped.packets.length, 0);
    assert.equal(pair.guest.grant.seq, changed.seq);
    world.clock.advance(1000);
    const state = pair.guest.sample(press);
    assert.equal(state.ok, true);
    assert.equal(state.op, 'state');
    assert.equal(state.edge, 1);
    assert.equal(state.seq, changed.seq + 1);
  }

  // 4) Pending edge queue bound + ACK очистка + repair лимиты.
  {
    const world = makeWorld({activeLeaseMs: 10000});
    const pair = connectGuest(world, {
      endpointOptions: {
        maxPendingEdges: 3, repairAfterMs: 1, repairRetryMs: 2, repairWindowMs: 100,
        maxRepairTries: 2, ratePerSec: 1000, rateBurst: 1000, quickRatePerSec: 1000, quickRateBurst: 100,
      },
    });
    pair.handshake();
    pair.grant({slot: 1, type: 'pad'});
    const acks = [];
    const changedSamples = [];
    for (let i = 0; i < 3; i++) {
      const pressed = i % 2 === 0;
      const s = pair.guest.sample(pad({0: pressed ? 1 : 0}));
      assert.equal(s.ok, true, JSON.stringify(s));
      changedSamples.push(s);
      const edgePkt = s.packets.find(p => p.op === 'edge');
      const res = pair.toHost(edgePkt); // ack не доставляем гостю
      assert.equal(res.ok, true, JSON.stringify(res));
      assert.equal(res.applied, true);
      acks.push(res.outbox.find(p => p.op === 'ack'));
    }
    assert.equal(pair.guest.stats().pendingEdges, 3);
    assert.ok(pair.guest.stats().peakQueue <= 3);
    // 4-й edge без ACK → BACKPRESSURE, состояние не меняется.
    const overflowSample = pair.guest.sample(pad({0: 0}));
    assert.equal(overflowSample.ok, false);
    assert.equal(overflowSample.code, 'CONFLICT');
    assert.equal(overflowSample.reason, 'BACKPRESSURE');
    assert.equal(overflowSample.detail, 'EDGE_QUEUE');
    assert.equal(pair.guest.grant.edge, 3);
    assert.equal(pair.guest.stats().pendingEdges, 3);
    assert.ok(world.events.some(e => e.type === 'transport.backpressure' && e.reason === 'BACKPRESSURE'));
    // ACK edge 2 очищает 1..2, оставляя 3; после этого новый edge принят.
    const ack2 = JSON.parse(acks[1].raw);
    assert.equal(ack2.edge, 2);
    assert.equal(pair.toGuest(acks[1]).ok, true);
    assert.equal(pair.guest.stats().pendingEdges, 1);
    // ACK edge 3 освобождает очередь полностью; затем новый edge 4 принят.
    assert.equal(pair.toGuest(acks[2]).ok, true);
    assert.equal(pair.guest.stats().pendingEdges, 0);
    const nextSample = pair.guest.sample(pad({0: 0}));
    assert.equal(nextSample.ok, true, JSON.stringify(nextSample));
    assert.equal(nextSample.edge, 4);
    assert.equal(pair.guest.stats().pendingEdges, 1);
    // Repair: без ACK для edge 4 повторяет не более maxRepairTries раз, затем repair_expired.
    world.clock.advance(1);
    const r1 = pair.guest.repair();
    assert.equal(r1.ok, true);
    assert.equal(r1.packets.length, 1);
    assert.equal(r1.packets[0].op, 'edge');
    assert.equal(r1.packets[0].repaired, true);
    world.clock.advance(2);
    const r2 = pair.guest.repair();
    assert.equal(r2.ok, true);
    assert.equal(r2.packets.length, 1);
    world.clock.advance(2);
    const r3 = pair.guest.repair();
    assert.equal(r3.ok, true);
    assert.equal(r3.packets.length, 0);
    assert.ok(world.events.some(e => e.type === 'transport.repair_expired' && e.reason === 'HEARTBEAT_TIMEOUT'));
    // edge 3 всё ещё pending (не трогали его ACK); edge 4 удалён по лимиту попыток.
    assert.ok(pair.guest.stats().pendingEdges <= 1);
  }
});

function lcg(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function runFaultScenario(lossRate, seed) {
  const world = makeWorld({activeLeaseMs: 1500});
  const pair = connectGuest(world, {
    bridgeOptions: {
      endpointOptions: {
        leaseMs: 1480, ratePerSec: 20000, rateBurst: 20000,
        outRatePerSec: 20000, outRateBurst: 20000,
      },
    },
    endpointOptions: {
      leaseMs: 1500, ratePerSec: 20000, rateBurst: 20000,
      outRatePerSec: 20000, outRateBurst: 20000,
      quickRatePerSec: 20000, quickRateBurst: 20000,
      repairAfterMs: 15, repairRetryMs: 20, repairWindowMs: 400,
      maxRepairTries: 5, maxPendingEdges: 64,
    },
  });
  pair.handshake();
  pair.grant({slot: 1, type: 'pad'});
  const rng = lcg(seed);
  const queue = [];
  let serial = 0;
  const JITTER_MS = 35;
  function enqueue(to, packet, now) {
    if (rng() < lossRate) return; // loss
    const copies = rng() < lossRate * 0.5 ? 2 : 1; // duplicate
    for (let c = 0; c < copies; c++) {
      let delay = Math.floor(rng() * JITTER_MS);
      if (rng() < 0.5) delay += Math.floor(rng() * JITTER_MS); // reorder skew
      queue.push({to, packet, at: now + delay, order: serial++});
    }
  }
  const appliedValues = [];
  const appliedSeqs = [];
  const errors = [];
  function deliverDue(now) {
    const due = queue.filter(item => item.at <= now)
      .sort((a, b) => (a.at - b.at) || (a.order - b.order));
    for (const item of due) {
      const index = queue.indexOf(item);
      if (index >= 0) queue.splice(index, 1);
      const packet = item.packet;
      if (item.to === 'guest') {
        pair.guest.receive(packet.raw, pair.guestCtx(packet.fast === true));
      } else {
        const res = pair.host.receive(packet.raw, pair.hostCtx(packet.fast === true));
        if (res.ok) {
          if (res.applied) {
            const report = world.backend.applied.at(-1).report;
            appliedValues.push(report.buttons[0]);
            appliedSeqs.push(res.seq);
          }
          for (const out of res.outbox || []) enqueue('guest', out, now);
        } else {
          errors.push({code: res.code, detail: res.detail});
          for (const out of res.outbox || []) enqueue('guest', out, now);
        }
      }
    }
  }
  const start = world.clock.now();
  const taps = 12;
  const period = 240;
  const pressMs = 35;
  const firstPress = 60;
  const duration = firstPress + taps * period + 420;
  let lastPressed = false;
  let lastSampleAt = -Infinity;
  let nextBeatAt = 40;
  let repairCalls = 0;
  for (let t = 5; t <= duration; t += 5) {
    world.clock.set(start + t);
    const now = world.clock.now();
    // Heartbeat (ordered control lane) каждые 80 мс.
    if (t >= nextBeatAt) {
      const beat = pair.host.heartbeat();
      if (beat.ok) enqueue('guest', beat.outbox[0], now);
      nextBeatAt += 80;
    }
    // Host poll (watchdog/metrics); outbox → гостю по сети с потерями.
    const polled = pair.host.poll();
    for (const out of (polled.outbox || [])) enqueue('guest', out, now);
    // Guest: taps + keepalive state; edges идут edge+quick, repair при необходимости.
    const tapIndex = Math.floor((t - firstPress) / period);
    const inTap = t >= firstPress && tapIndex >= 0 && tapIndex < taps &&
      ((t - firstPress) % period) < pressMs;
    if (inTap !== lastPressed || (t - lastSampleAt) >= 90) {
      const sample = pair.guest.sample(pad({0: inTap ? 1 : 0}));
      assert.equal(sample.ok, true, JSON.stringify({t, sample}));
      for (const packet of sample.packets) enqueue('host', packet, now);
      lastPressed = inTap;
      lastSampleAt = t;
    }
    const repaired = pair.guest.repair();
    assert.equal(repaired.ok, true);
    if (repaired.packets.length) repairCalls += 1;
    for (const packet of repaired.packets) enqueue('host', packet, now);
    deliverDue(now);
  }
  assert.deepEqual(errors, []);
  assert.equal(pair.guest.grant.state, 'active');
  assert.equal(pair.host.endpoint.grant.state, 'active');
  const transitions = [];
  let previous = 0;
  for (const value of appliedValues) {
    if (value !== previous) {
      transitions.push(value);
      previous = value;
    }
  }
  const expected = [];
  for (let i = 0; i < taps; i++) expected.push(1, 0);
  assert.deepEqual(transitions, expected);
  assert.equal(previous, 0);
  // seq строго монотонны, ни один кадр не применён дважды.
  for (let i = 1; i < appliedSeqs.length; i++) {
    assert.ok(appliedSeqs[i] > appliedSeqs[i - 1], `seq ${appliedSeqs[i - 1]} -> ${appliedSeqs[i]}`);
  }
  assert.equal(pair.guest.stats().pendingEdges, 0);
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);
  assert.ok(repairCalls > 0, 'fault injection must have triggered repair');
  return {applied: appliedValues.length, repairs: repairCalls, lossRate, seed};
}

test('RP-04 N01: reorder/duplicate/loss/jitter 1/5/10% — короткие нажатия/отпускания, порядок edge, нет stale apply', () => {
  for (const rate of [0.01, 0.05, 0.10]) {
    const summary = runFaultScenario(rate, 0x123456 + Math.round(rate * 10000));
    assert.ok(summary.applied > 0);
    assert.ok(summary.repairs > 0);
  }
});

test('RP-04 N01: потеря edge + repair → sequence error → neutral/stop → полный re-sync новым grant на том же устройстве', () => {
  const pairOptions = {
    endpointOptions: {
      ratePerSec: 2000, rateBurst: 2000, outRatePerSec: 2000, outRateBurst: 2000,
      quickRatePerSec: 2000, quickRateBurst: 200,
    },
  };
  const {world, pair} = setupPair({activeLeaseMs: 5000}, pairOptions);
  const {host, guest} = pair;
  const first = pair.grant({slot: 1, type: 'pad'});
  const deviceBefore = world.coordinator.devices.list()[0];
  const handleBefore = deviceBefore.backendHandle;

  // Нажатие потеряно полностью (edge 1 не доставлен), отпускание (edge 2) доходит.
  const pressSample = guest.sample(pad({0: 1}));
  assert.equal(pressSample.op, 'edge');
  assert.equal(pressSample.edge, 1);
  const releaseSample = guest.sample(pad({}));
  assert.equal(releaseSample.op, 'edge');
  assert.equal(releaseSample.edge, 2);
  let gapResult = null;
  for (const packet of releaseSample.packets) {
    const res = pair.toHost(packet);
    if (!res.ok) gapResult = res;
    else if (res.outbox) for (const out of res.outbox) pair.toGuest(out);
  }
  assert.ok(gapResult, 'release edge must hit EDGE_GAP on host');
  assert.equal(gapResult.code, 'SEQUENCE_ERROR');
  assert.equal(gapResult.detail, 'EDGE_GAP');
  assert.equal(gapResult.fenced, true);
  assert.ok(gapResult.outbox.some(p => p.op === 'stop'));
  // Ни один кадр потерянного нажатия не применён; устройство neutral, не destroy.
  assert.equal(world.backend.applied.length, 0);
  assert.equal(world.coordinator.grants.get(first.grantId), null);
  assert.equal(world.coordinator.devices.get(deviceBefore.deviceId).state, 'ConnectedNeutral');
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);
  // Stop доставлен гостю → grant завершён; попытка sample отклоняется.
  pair.deliverOutbox(gapResult);
  assert.equal(guest.grant.state, 'ended');
  assert.equal(guest.sample(pad({0: 1})).ok, false);

  // Полный re-sync: новый grant (новый generation), полный нейтральный снимок.
  const second = pair.grant({slot: 1, type: 'pad'});
  assert.notEqual(second.grantId, first.grantId);
  assert.ok(second.generation > first.generation);
  // Старый потерянный edge/старый grant после нового grant не применяется.
  const oldEdgeRaw = pressSample.packets.find(p => p.op === 'edge').raw;
  const oldResult = pair.toHost({raw: oldEdgeRaw, fast: false});
  assert.equal(oldResult.ok, false);
  assert.equal(oldResult.code, 'STALE_GENERATION');

  const neutral = guest.sample(pad({}));
  assert.equal(neutral.ok, true);
  assert.equal(neutral.op, 'state');
  for (const packet of neutral.packets) {
    const res = pair.toHost(packet);
    assert.equal(res.ok, true);
    for (const out of res.outbox || []) pair.toGuest(out);
  }
  assert.equal(world.backend.applied.length, 1);
  assert.deepEqual(world.backend.applied[0].report, neutralSnapshot('pad'));
  assert.equal(world.backend.applied[0].handle, handleBefore);
  // Новый ввод снова работает; identity/устройство сохранены.
  pair.sample(pad({0: 1}));
  pair.sample(pad({}));
  assert.equal(world.backend.applied.length, 3);
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);
  assert.equal(world.coordinator.devices.list()[0].backendHandle, handleBefore);
  assert.ok(world.events.some(e => e.type === 'transport.rejected' && e.code === 'SEQUENCE_ERROR'));
});

test('RP-04 N02/S01: route replace и ICE reconnect — reauth/remap/neutral, старые права не оживают, сессия/устройство сохранены', () => {
  const {world, pair} = setupPair({activeLeaseMs: 5000});
  const {host, guest} = pair;
  const first = pair.grant({slot: 1, type: 'pad'});
  const device = world.coordinator.devices.list()[0];
  const deviceId = device.deviceId;
  const handle = device.backendHandle;
  pair.sample(pad({0: 1}));
  assert.equal(world.backend.applied.length, 1);
  const oldFrameRaw = encodeV2('edge', {
    sessionId: world.sessionId, hostEpoch: 1, grantId: first.grantId, generation: first.generation,
    round: 0, slot: 1, type: 'pad', seq: 2, edge: 2, tick: 1, snapshot: pad({}),
  });

  // Route replace на хосте: новая аутентифицированная привязка; старый grant
  // нейтрализуется (не destroy), сессия и устройство сохраняются.
  const rebind = host.rebindRoute({peerId: 'guest', routeKey: 'route-2', channelId: 'ch-2'});
  assert.equal(rebind.ok, true, JSON.stringify(rebind));
  assert.equal(rebind.replaced, true);
  assert.equal(rebind.fenced, true);
  assert.equal(rebind.neutralized, true);
  assert.equal(rebind.negotiated, null);
  assert.equal(world.coordinator.grants.get(first.grantId), null);
  const ended = world.coordinator.grants.ended(first.grantId);
  assert.ok(ended);
  assert.equal(ended.reason, 'ROUTE_REPLACED');
  assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedNeutral');
  assert.equal(world.backend.peer.devices.get(handle).state, 'neutral');
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);
  assert.equal(world.coordinator.session.lifecycle, 'Active');
  assert.equal(host.endpoint.negotiated, null);
  assert.ok(rebind.outbox.length === 0);

  // Старый маршрут/канал → NOT_AUTHORIZED ROUTE; новый маршрут без hello → NOT_NEGOTIATED.
  const oldCtxRes = host.receive(oldFrameRaw, pair.hostCtx(false));
  assert.equal(oldCtxRes.ok, false);
  assert.equal(oldCtxRes.code, 'NOT_AUTHORIZED');
  assert.equal(oldCtxRes.detail, 'ROUTE');
  const gAuth = pair.route('route-2', 'ch-2');
  assert.equal(gAuth.ok, true);
  assert.equal(gAuth.replaced, true);
  assert.equal(gAuth.fenced, true);
  assert.equal(guest.grant.state, 'fenced');
  assert.equal(guest.negotiated, null);
  assert.equal(guest.sample(pad({0: 1})).ok, false);
  const preHello = host.receive(oldFrameRaw, pair.hostCtx(false));
  assert.equal(preHello.ok, false);
  assert.equal(preHello.code, 'NOT_AUTHORIZED');
  assert.equal(preHello.detail, 'NOT_NEGOTIATED');

  // Новая авторизация: hello/welcome + новый grant; старые кадры stale.
  pair.handshake();
  const second = pair.grant({slot: 1, type: 'pad'});
  assert.notEqual(second.grantId, first.grantId);
  assert.ok(second.generation > first.generation);
  const oldReplay = pair.toHost({raw: oldFrameRaw, fast: false});
  assert.equal(oldReplay.ok, false);
  assert.equal(oldReplay.code, 'STALE_GENERATION');
  assert.equal(world.backend.applied.length, 1);
  // Полный снимок на новом grant; тот же backend handle/identity, created=1.
  pair.sample(pad({0: 1}));
  assert.equal(world.backend.applied.length, 2);
  assert.equal(world.backend.applied[1].handle, handle);
  assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedActive');
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);

  // ICE disconnect: neutral + stop прав, сессия Active, устройство сохранено.
  const disc = host.disconnect('ICE_DISCONNECTED');
  assert.equal(disc.ok, true);
  assert.equal(disc.fenced, true);
  assert.equal(disc.neutralized, true);
  assert.equal(world.coordinator.grants.get(second.grantId), null);
  assert.equal(world.coordinator.grants.ended(second.grantId).reason, 'ICE_DISCONNECTED');
  assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedNeutral');
  assert.equal(world.backend.peer.devices.get(handle).state, 'neutral');
  assert.equal(world.coordinator.session.lifecycle, 'Active');
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);
  assert.equal(host.endpoint.binding, null);
  const afterDisc = host.receive(oldFrameRaw, pair.hostCtx(false));
  assert.equal(afterDisc.ok, false);
  assert.equal(afterDisc.code, 'NOT_AUTHORIZED');
  assert.equal(afterDisc.detail, 'BINDING');
  const gDisc = guest.disconnect('ICE_DISCONNECTED');
  assert.equal(gDisc.fenced, true);

  // Повторная аутентификация на route-3/ch-3 → новый grant.
  const auth3 = host.rebindRoute({peerId: 'guest', routeKey: 'route-3', channelId: 'ch-3'});
  assert.equal(auth3.ok, true);
  assert.equal(auth3.neutralized, false);
  const gAuth3 = pair.route('route-3', 'ch-3');
  assert.equal(gAuth3.ok, true);
  pair.handshake();
  const third = pair.grant({slot: 1, type: 'pad'});
  assert.ok(third.generation > second.generation);
  pair.sample(pad({0: 1}));
  assert.equal(world.backend.applied.length, 3);
  assert.equal(world.backend.applied[2].handle, handle);
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);

  // Старый epoch (0/1) на новом канале → STALE_EPOCH.
  const epochOld = encodeV2('state', {
    sessionId: world.sessionId, hostEpoch: 0, grantId: third.grantId, generation: third.generation,
    round: 0, slot: 1, type: 'pad', seq: 2, edge: 0, tick: 1, snapshot: pad({}),
  });
  const epochRes = host.receive(epochOld, pair.hostCtx(true));
  assert.equal(epochRes.ok, false);
  assert.equal(epochRes.code, 'STALE_EPOCH');
});

test('RP-04: watchdog/lease (своевременная пауза и поздний expiry), offer expiry, host switch fence (подготовка RP-05)', () => {
  // A) Своевременный poll: endpoint lease (330мс) раньше coordinator (350мс) →
  // pause + neutral (не destroy), затем resume и повторный полный снимок.
  {
    const {world, pair} = setupPair({activeLeaseMs: 350});
    const {guest} = pair;
    const granted = pair.grant({slot: 1, type: 'pad'});
    const deviceId = world.coordinator.devices.list()[0].deviceId;
    const handle = world.coordinator.devices.list()[0].backendHandle;
    pair.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, 1);
    world.clock.advance(330);
    const polled = pair.pollHost();
    assert.equal(polled.expired, true);
    assert.equal(polled.watchdog.reason, 'HEARTBEAT_TIMEOUT');
    assert.equal(polled.watchdog.op, 'input-lease');
    assert.equal(polled.watchdog.action, 'paused');
    assert.ok(polled.outbox.some(p => p.op === 'pause'));
    assert.equal(world.coordinator.grants.get(granted.grantId).state, 'Paused');
    assert.equal(world.coordinator.grants.get(granted.grantId).pauseReason, 'HEARTBEAT_TIMEOUT');
    assert.equal(world.coordinator.grants.get(granted.grantId).round, 1);
    assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedNeutral');
    assert.equal(world.backend.peer.devices.get(handle).state, 'neutral');
    assert.equal(world.backend.peer.stats().created, 1);
    assert.equal(world.backend.peer.stats().destroyed, 0);
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(guest.grant.state, 'paused');
    assert.equal(guest.grant.pauseReason, 'HEARTBEAT_TIMEOUT');
    assert.ok(world.events.some(e => e.type === 'transport.watchdog' && e.reason === 'HEARTBEAT_TIMEOUT'));

    // Resume из paused: новый round (1), полный снимок снова применяется.
    const resume = guest.sendResume();
    assert.equal(resume.ok, true, JSON.stringify(resume));
    const rr = pair.toHost(resume);
    assert.equal(rr.ok, true, JSON.stringify(rr));
    pair.deliverOutbox(rr);
    pair.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, 2);
    assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedActive');
    assert.equal(world.backend.peer.stats().created, 1);
  }

  // B) Поздний poll (после coordinator lease): coordinator завершает grant,
  // bridge нейтрализует/отправляет stop; повторный grant работает.
  {
    const {world, pair} = setupPair({activeLeaseMs: 350});
    const {host, guest} = pair;
    const granted = pair.grant({slot: 1, type: 'pad'});
    const deviceId = world.coordinator.devices.list()[0].deviceId;
    pair.sample(pad({0: 1}));
    world.clock.advance(400);
    const polled = pair.pollHost();
    assert.equal(polled.expired, true);
    assert.ok(polled.outbox.some(p => p.op === 'stop'));
    assert.equal(world.coordinator.grants.get(granted.grantId), null);
    assert.equal(world.coordinator.devices.get(deviceId).state, 'ConnectedNeutral');
    assert.equal(world.backend.peer.stats().created, 1);
    assert.equal(world.backend.peer.stats().destroyed, 0);
    assert.equal(guest.grant.state, 'ended');
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    // Новый grant после watchdog.
    const second = pair.grant({slot: 1, type: 'pad'});
    assert.ok(second.generation > granted.generation);
    pair.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, 2);
    assert.equal(world.backend.peer.stats().created, 1);
  }

  // C) Offer expiry: истечение приглашения без accept → OFFER_EXPIRED, слот
  // свободен, повторный offer/accept тому же участнику работает.
  {
    const {world, pair} = setupPair({activeLeaseMs: 2000, offerTtlMs: 500});
    const {host, guest} = pair;
    const offered = host.offer({participantId: 'guest', slot: 2, type: 'pad'});
    assert.equal(offered.ok, true);
    pair.deliverOutbox(offered);
    assert.equal(guest.grant.state, 'offered');
    assert.equal(world.coordinator.grants.list().length, 1);
    world.clock.advance(500);
    const polled = pair.pollHost();
    assert.equal(polled.expired, true);
    assert.ok(polled.outbox.some(p => p.op === 'stop'));
    assert.equal(guest.grant.state, 'ended');
    assert.equal(world.coordinator.grants.list().length, 0);
    assert.equal(world.coordinator.slots.occupancy(), 0);
    const again = pair.grant({slot: 2, type: 'pad'});
    assert.ok(again.generation > offered.grant.generation);
    pair.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, 1);
  }

  // D) Host switch fence: старый epoch/права не оживают; новый хост после
  // подтверждения target и нового consent выдаёт новый grant в epoch 2.
  {
    const {world, pair} = setupPair({
      participants: ['host', 'host2', 'guest'], activeLeaseMs: 10000, switchTimeoutMs: 1000,
    });
    const {host, guest} = pair;
    const first = pair.grant({slot: 1, type: 'pad'});
    const oldDevice = world.coordinator.devices.list()[0];
    const oldHandle = oldDevice.backendHandle;
    pair.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, 1);
    assert.equal(world.coordinator.session.hostEpoch, 1);

    assert.equal(world.coordinator.proposeHostSwitch({participantId: 'guest', newHostId: 'host2'}).ok, true);
    assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
    // Во время транзакции новый offer запрещён (сессия не Active).
    assert.equal(host.offer({participantId: 'guest', slot: 2, type: 'pad'}).ok, false);

    // Подтверждение обеими сторонами: fence epoch 2, старый ввод neutral/destroy
    // по контракту модели, сессия ещё SwitchingHost и inputPaused.
    assert.equal(world.coordinator.confirmHostSwitch({participantId: 'host'}).ok, true);
    const confirmed = world.coordinator.confirmHostSwitch({participantId: 'host2'});
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    assert.equal(confirmed.fenced, true);
    assert.equal(world.coordinator.session.hostId, 'host2');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.grants.list().length, 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.backend.peer.stats().destroyed, 1);

    // Bridge синхронизирует epoch: endpoint fencing, stop старого epoch.
    const polled = pair.pollHost();
    assert.ok(polled.outbox.some(p => p.op === 'stop'));
    assert.equal(host.endpoint.hostEpoch, 2);
    assert.equal(host.endpoint.negotiated, null);
    // Guest принимает stop в старом epoch и сам переходит на epoch 2.
    assert.equal(guest.grant.state, 'ended');
    const gEpoch = guest.setHostEpoch(2);
    assert.equal(gEpoch.ok, true);
    assert.equal(gEpoch.changed, true);
    assert.equal(guest.hostEpoch, 2);
    assert.equal(guest.negotiated, null);

    // Старый epoch-кадр отвергается STALE_EPOCH (даже после нового hello).
    pair.handshake();
    const oldEpochRaw = encodeV2('state', {
      sessionId: world.sessionId, hostEpoch: 1, grantId: first.grantId, generation: first.generation,
      round: 0, slot: 1, type: 'pad', seq: 2, edge: 0, tick: 1, snapshot: pad({0: 1}),
    });
    const oldEpochRes = host.receive(oldEpochRaw, pair.hostCtx(true));
    assert.equal(oldEpochRes.ok, false);
    assert.equal(oldEpochRes.code, 'STALE_EPOCH');

    // Пока новый хост не подтвердил target/consent — offer запрещён.
    const tooEarly = host.offer({participantId: 'guest', slot: 1, type: 'pad'});
    assert.equal(tooEarly.ok, false);
    assert.equal(tooEarly.code, 'INVALID_STATE');
    assert.equal(world.coordinator.grants.list().length, 0);
    const consent = world.coordinator.acceptHostTarget({participantId: 'host2', target: {id: 'game-2'}, consent: true});
    assert.equal(consent.ok, true, JSON.stringify(consent));
    assert.equal(world.coordinator.session.lifecycle, 'Active');

    // Новый grant в epoch 2 от нового хоста: свежее устройство/identity, старые
    // кадры/права не оживают; roomRef/participants не изменились.
    const second = pair.grant({slot: 1, type: 'pad'});
    assert.ok(second.generation > first.generation);
    const newDevice = world.coordinator.devices.list()[0];
    assert.notEqual(newDevice.deviceId, oldDevice.deviceId);
    assert.notEqual(newDevice.backendHandle, oldHandle);
    assert.equal(newDevice.ownerEpoch, 2);
    pair.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, 2);
    assert.equal(world.backend.peer.stats().created, 2);
    assert.equal(world.backend.peer.stats().destroyed, 1);
    assert.equal(world.coordinator.session.roomRef, 'room-v2');
    assert.equal(world.coordinator.session.hostId, 'host2');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().participants.length, 3);
    // Event старого epoch/switch не содержит сырых снимков.
    assert.equal(JSON.stringify(world.events).includes('"snapshot"'), false);
  }
});

test('RP-04 A16: точная граница tick lease — now - sentAt < leaseMs применяется, == leaseMs → EXPIRED/HEARTBEAT_TIMEOUT, sentTicks чистится', () => {
  const world = makeWorld({activeLeaseMs: 5000});
  const pair = connectGuest(world, {
    bridgeOptions: {
      endpointOptions: {
        leaseMs: 200, ratePerSec: 2000, rateBurst: 2000, outRatePerSec: 2000, outRateBurst: 2000,
      },
    },
    endpointOptions: {
      leaseMs: 5000, ratePerSec: 2000, rateBurst: 2000, outRatePerSec: 2000, outRateBurst: 2000,
      quickRatePerSec: 2000, quickRateBurst: 2000,
    },
  });
  pair.handshake();
  pair.grant({slot: 1, type: 'pad'});
  // Accept flow sent beat tick=1 at t0; both endpoints track tick 1.
  const t0 = world.clock.now();
  assert.equal(pair.host.endpoint.grant.tick, 1);
  assert.equal(pair.guest.grant.tick, 1);
  assert.equal(pair.host.endpoint.grant.sentTicks.get(1), t0);

  // < leaseMs: tick=1 is still valid at t0 + leaseMs - 1.
  world.clock.set(t0 + 199);
  const beforeEdge = world.backend.applied.length;
  pair.sample(pad({0: 1}));
  assert.equal(world.backend.applied.length, beforeEdge + 1);
  assert.equal(pair.host.endpoint.grant.lastSeq, 1);

  // == leaseMs: tick=1 is expired at exactly t0 + 200 (no poll() needed).
  world.clock.set(t0 + 200);
  const appliedBefore = world.backend.applied.length;
  const stale = pair.guest.sample(pad({0: 1})); // unchanged → state frame with tick=1, seq=2
  assert.equal(stale.ok, true, JSON.stringify(stale));
  assert.equal(stale.packets.length, 1);
  assert.equal(stale.packets[0].op, 'state');
  assert.equal(stale.packets[0].frame ? stale.packets[0].frame.tick : JSON.parse(stale.packets[0].raw).tick, 1);
  const rejected = pair.toHost(stale.packets[0]);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'EXPIRED');
  assert.equal(rejected.reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(rejected.detail, 'TICK');
  assert.equal(world.backend.applied.length, appliedBefore, 'expired tick must not reach backend');
  assert.equal(pair.host.endpoint.grant.lastSeq, 1, 'host seq not advanced by expired tick');
  assert.ok(world.events.some(e => e.type === 'transport.rejected' && e.code === 'EXPIRED' && e.reason === 'HEARTBEAT_TIMEOUT'));

  // A fresh beat at the same instant renews the tick lease and cleans expired sentTicks (>= leaseMs).
  const beat = pair.host.heartbeat();
  assert.equal(beat.ok, true, JSON.stringify(beat));
  assert.equal(beat.tick, 2);
  assert.equal(pair.host.endpoint.grant.sentTicks.has(1), false, 'sentTicks cleanup uses the same >= boundary');
  assert.equal(pair.host.endpoint.grant.sentTicks.has(2), true);
  pair.deliverOutbox(beat);
  assert.equal(pair.guest.grant.tick, 2);
  const fresh = pair.guest.sample(pad({0: 1}));
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  const accepted = pair.toHost(fresh.packets[0]);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.applied, true);
  assert.equal(world.backend.applied.length, appliedBefore + 1, 'fresh tick applied exactly once');
  // Guest already advanced its local seq to 2 when the expired frame was rejected, so the fresh state is seq 3.
  assert.equal(pair.host.endpoint.grant.lastSeq, 3);
});

test('RP-04 N03 (L0, 120 мин fake clock): 2 pad + keyboard + mouse, независимые pause video/focus/round, метрики, без утечек', () => {
  const counts = new Map();
  let metricsInvalid = null;
  let metricsCount = 0;
  const onEvent = event => {
    counts.set(event.type, (counts.get(event.type) || 0) + 1);
    if (event.reason !== undefined && !SCHEMA_REASON_SET.has(event.reason)) {
      metricsInvalid = `bad reason ${event.reason}`;
    }
    if (event.type === 'play.input.metrics') {
      metricsCount += 1;
      const {type: _type, at: _at, ...fields} = event;
      const checked = validateEvent({event: 'play.input.metrics', category: 'play/input', fields});
      if (!checked.ok) metricsInvalid = `${checked.code}:${checked.field || ''}`;
    }
  };
  const world = makeWorld({
    participants: ['host', 'pad1', 'pad2', 'kbd', 'mouse'],
    activeLeaseMs: 4000, offerTtlMs: 40000, onEvent,
  });
  const specs = [
    {peerId: 'pad1', slot: 1, type: 'pad'},
    {peerId: 'pad2', slot: 2, type: 'pad'},
    {peerId: 'kbd', slot: 3, type: 'keyboard'},
    {peerId: 'mouse', slot: 4, type: 'mouse'},
  ];
  const clients = [];
  for (const spec of specs) {
    const pair = connectGuest(world, {
      peerId: spec.peerId, routeKey: `route-${spec.peerId}`, channelId: `ch-${spec.peerId}`,
      bridgeOptions: {
        endpointOptions: {
          leaseMs: 3980, ratePerSec: 5000, rateBurst: 5000,
          outRatePerSec: 5000, outRateBurst: 5000,
        },
      },
      endpointOptions: {
        leaseMs: 4000, ratePerSec: 5000, rateBurst: 5000,
        outRatePerSec: 5000, outRateBurst: 5000,
        quickRatePerSec: 5000, quickRateBurst: 5000,
      },
    });
    pair.handshake();
    pair.grant({slot: spec.slot, type: spec.type});
    clients.push({spec, pair, paused: false, resumeStep: -1, pauseReason: ''});
  }
  const pauseReasons = ['VIDEO_UNAVAILABLE', 'HOST_FOCUS_LOST', 'TURN_EXPIRED', 'USER_REVOKE'];
  const STEP_MS = 1000;
  const STEPS = 7200; // 120 минут виртуального времени
  const PAUSE_INTERVAL = 120; // пауза каждые 2 минуты
  const PAUSE_STEPS = 10;
  const start = world.clock.now();
  let pauseCycles = 0;
  let resumeChecks = 0;
  let activeSamples = 0;
  const snapshotFor = (client, step) => {
    const type = client.spec.type;
    if (type === 'pad') return pad({0: (step % 20) < 10 ? 1 : 0});
    if (type === 'keyboard') {
      const keys = (step % 30) < 15 ? ['KeyW'] : [];
      const modifiers = (step % 60) < 30 ? 0x02 : 0;
      return keyboard({keys, modifiers});
    }
    return mouse({
      dx: (step % 2 === 0) ? 3 : -2, dy: 1,
      wheel: (step % 11 === 0) ? 1 : ((step % 17 === 0) ? -1 : 0),
      buttons: (step % 25) < 12 ? 1 : 0,
    });
  };
  for (let step = 1; step <= STEPS; step++) {
    world.clock.set(start + step * STEP_MS);
    // Плановый resume.
    for (const client of clients) {
      if (!client.paused || step < client.resumeStep) continue;
      const {pair} = client;
      const request = pair.guest.sendResume();
      assert.equal(request.ok, true, JSON.stringify({step, peer: client.spec.peerId, request}));
      const result = pair.toHost(request);
      assert.equal(result.ok, true, JSON.stringify({step, peer: client.spec.peerId, result}));
      pair.deliverOutbox(result);
      assert.equal(pair.guest.grant.state, 'active');
      const liveGrant = world.coordinator.grants.get(pair.guest.grant.grantId);
      assert.equal(liveGrant.state, 'Active');
      assert.ok(liveGrant.round >= 1);
      client.paused = false;
      client.resumeStep = -1;
      resumeChecks += 1;
    }
    // Плановая независимая пауза одной цели; остальные устройства остаются Active.
    if (step % PAUSE_INTERVAL === 0 && step < STEPS - PAUSE_STEPS) {
      const cycleIndex = Math.floor(step / PAUSE_INTERVAL);
      const client = clients[cycleIndex % clients.length];
      assert.equal(client.paused, false);
      const reason = pauseReasons[(cycleIndex - 1) % pauseReasons.length];
      const paused = client.pair.host.pause({reason});
      assert.equal(paused.ok, true, JSON.stringify(paused));
      client.pair.deliverOutbox(paused);
      const grant = world.coordinator.grants.get(client.pair.guest.grant.grantId);
      assert.equal(grant.state, 'Paused');
      assert.equal(grant.pauseReason, reason);
      const device = world.coordinator.devices.list().find(d => d.participantId === client.spec.peerId);
      assert.equal(device.state, 'ConnectedNeutral');
      for (const other of clients) {
        if (other === client || other.paused) continue;
        const otherDevice = world.coordinator.devices.list().find(d => d.participantId === other.spec.peerId);
        assert.equal(otherDevice.state, 'ConnectedActive');
      }
      client.paused = true;
      client.resumeStep = step + PAUSE_STEPS;
      client.pauseReason = reason;
      pauseCycles += 1;
    }
    // Heartbeat активным (paused не получают beat).
    for (const client of clients) {
      if (client.paused) continue;
      const beat = client.pair.host.heartbeat();
      assert.equal(beat.ok, true, JSON.stringify({step, peer: client.spec.peerId, beat}));
      client.pair.deliverOutbox(beat);
    }
    // Два активных клиента на шаг: каждый активный обновляется ≤ ~2 c < lease 3 c.
    const activeClients = clients.filter(c => !c.paused);
    const base = (step * 2) % activeClients.length;
    for (let k = 0; k < 2; k++) {
      const client = activeClients[(base + k) % activeClients.length];
      const sampled = client.pair.guest.sample(snapshotFor(client, step));
      assert.equal(sampled.ok, true, JSON.stringify({step, peer: client.spec.peerId, sampled}));
      const delivered = client.pair.drainGuestPackets(sampled.packets, {allowFail: true});
      for (const item of delivered) {
        assert.equal(item.res.ok, true, JSON.stringify({step, peer: client.spec.peerId, res: item.res}));
      }
      activeSamples += 1;
    }
    // Poll/metrics каждые 5 c.
    if (step % 5 === 0) {
      for (const client of clients) {
        const polled = client.pair.pollHost();
        assert.equal(polled.ok, true, JSON.stringify(polled));
        assert.equal(polled.expired, false, JSON.stringify({step, peer: client.spec.peerId, watchdog: polled.watchdog}));
      }
    }
    if ((step % 1440) === 0) {
      assert.equal(world.backend.peer.stats().created, 4);
      assert.equal(world.backend.peer.stats().destroyed, 0);
      assert.equal(world.coordinator.devices.list().length, 4);
      for (const client of clients) {
        assert.equal(client.pair.guest.stats().pendingEdges, 0);
        assert.ok(client.pair.guest.stats().peakQueue <= 64);
      }
    }
  }
  assert.equal(clients.some(c => c.paused), false);
  assert.equal(metricsInvalid, null);
  assert.ok(metricsCount >= 4 * 1400, `metricsCount=${metricsCount}`);
  assert.equal(pauseCycles, 59);
  assert.equal(resumeChecks, 59);
  assert.ok(activeSamples > 10000);
  assert.equal(counts.get('transport.rejected') || 0, 0);
  assert.equal(counts.get('transport.watchdog') || 0, 0);
  assert.equal(world.coordinator.session.lifecycle, 'Active');
  assert.equal(world.coordinator.grants.list().length, 4);
  assert.equal(world.backend.peer.stats().created, 4);
  assert.equal(world.backend.peer.stats().destroyed, 0);
  assert.equal(world.backend.peer.devices.size, 4);
  for (const d of world.coordinator.devices.list()) {
    assert.equal(d.state, 'ConnectedActive');
    assert.equal(d.ownerEpoch, 1);
  }
  assert.ok(world.backend.applied.length > 10000, `applied=${world.backend.applied.length}`);
  for (const client of clients) {
    assert.equal(client.pair.guest.stats().pendingEdges, 0);
    assert.equal(client.pair.guest.negotiated, 2);
  }
  for (const client of clients) {
    const closed = client.pair.host.close();
    assert.equal(closed.ok, true);
    client.pair.deliverOutbox(closed, true);
  }
  assert.equal(world.coordinator.session.lifecycle, 'Closed');
  assert.equal(world.backend.peer.stats().created, 4);
  assert.equal(world.backend.peer.stats().destroyed, 4);
  assert.equal(world.backend.peer.devices.size, 0);
});

test('RP-04 N03 (L0): 60 независимых сессий × 3 цикла grant→pause→resume→revoke→close без накопления состояния', () => {
  let totalApplied = 0;
  for (let session = 0; session < 60; session++) {
    const world = makeWorld({
      participants: ['host', 'guest'], activeLeaseMs: 2000, sessionId: `sess-${session}`,
    });
    const pair = connectGuest(world, {
      bridgeOptions: {
        endpointOptions: {
          ratePerSec: 5000, rateBurst: 5000, outRatePerSec: 5000, outRateBurst: 5000,
        },
      },
      endpointOptions: {
        ratePerSec: 5000, rateBurst: 5000, outRatePerSec: 5000, outRateBurst: 5000,
        quickRatePerSec: 5000, quickRateBurst: 5000,
      },
    });
    pair.handshake();
    for (let cycle = 0; cycle < 3; cycle++) {
      const granted = pair.grant({slot: 1, type: 'pad'});
      assert.ok(granted.grantId);
      pair.sample(pad({0: 1}));
      const paused = pair.host.pause({reason: cycle % 2 ? 'VIDEO_UNAVAILABLE' : 'HOST_FOCUS_LOST'});
      assert.equal(paused.ok, true, JSON.stringify(paused));
      pair.deliverOutbox(paused);
      assert.equal(world.coordinator.devices.list()[0].state, 'ConnectedNeutral');
      const resume = pair.guest.sendResume();
      assert.equal(resume.ok, true, JSON.stringify(resume));
      const resumed = pair.toHost(resume);
      assert.equal(resumed.ok, true, JSON.stringify(resumed));
      pair.deliverOutbox(resumed);
      pair.sample(pad({}));
      const revoked = pair.host.revoke({reason: 'USER_REVOKE'});
      assert.equal(revoked.ok, true, JSON.stringify(revoked));
      pair.deliverOutbox(revoked);
      assert.equal(world.coordinator.devices.list()[0].state, 'ConnectedNeutral');
    }
    assert.equal(world.backend.peer.stats().created, 1);
    assert.equal(world.backend.peer.stats().destroyed, 0);
    assert.equal(world.coordinator.grants.list().length, 0);
    assert.ok(world.coordinator.grants.history.length <= 64);
    assert.equal(pair.guest.stats().pendingEdges, 0);
    totalApplied += world.backend.applied.length;
    const closed = pair.host.close();
    assert.equal(closed.ok, true);
    pair.deliverOutbox(closed, true);
    assert.equal(world.backend.peer.stats().created, 1);
    assert.equal(world.backend.peer.stats().destroyed, 1);
    assert.equal(world.backend.peer.devices.size, 0);
  }
  assert.equal(totalApplied, 60 * 3 * 2);
});
