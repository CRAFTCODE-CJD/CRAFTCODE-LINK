'use strict';

// RP-05 — независимый GameHost/transactions/authorization (L0, fake clock,
// in-process транспорт и mock DeviceHost; без реальной сети/ОС/драйверов).
// H01 A->B->C->A, H02 20 смен хоста, H03 fail/timeout/disconnect, гостевой
// auth-endpoint, v2 host switch команды и 20 циклов без утечек.

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PlayCoordinator, ManualClock, GameHostDirectory, authorizeGameRoute,
  neutralSnapshot, REASON_CODES,
} = require('../src/play/model/index.cjs');
const {
  TransportV2Endpoint, TransportV2Host, GameHostAuth,
  PROTOCOL_VERSION, RELIABLE_LANE, encodeV2, decodeV2, validateV2Frame,
  HOST_SWITCH_OPS,
} = require('../src/play/transport-v2.cjs');
const {DeviceHostModelBackend} = require('../src/play/device-host.cjs');
const {DirectService} = require('../src/direct/service.cjs');
const {parseLegacy: decodeLegacyV1} = require('../src/play/protocol.cjs');
const encodeLegacyV1 = (op, grant, fields = {}) => JSON.stringify({v: 1, op, grant, ...fields});
const {REASON_CODES: SCHEMA_REASONS} = require('../src/diag/schema.cjs');

const REASON_SET = new Set(REASON_CODES);
const SCHEMA_REASON_SET = new Set(SCHEMA_REASONS);
assert.ok([...REASON_SET].every(reason => SCHEMA_REASON_SET.has(reason)));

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

function assertNormalizedEvents(events) {
  for (const e of events) {
    if (Object.hasOwn(e, 'reason')) assert.ok(REASON_SET.has(e.reason), `${e.type}: ${e.reason}`);
  }
  const raw = JSON.stringify(events);
  assert.equal(raw.includes('"snapshot"'), false, 'raw snapshot leaked to events');
  assert.equal(raw.includes('"buttons"'), false, 'raw buttons leaked to events');
  assert.equal(raw.includes('"keys"'), false, 'raw keys leaked to events');
  assert.equal(raw.includes('"axes"'), false, 'raw axes leaked to events');
  assert.equal(raw.includes('"dx"'), false, 'raw mouse deltas leaked to events');
}

function makeWorld({
  participants, hostId = 'A', sessionId = 'sess-hs', roomRef = null,
  activeLeaseMs = 10000, switchTimeoutMs = 1000, offerTtlMs = 5000, acceptTtlMs = 2000,
} = {}) {
  const clock = new ManualClock(1000);
  const events = [];
  const backend = new RecordingHostBackend({sessionRef: sessionId});
  let id = 0;
  const coordinator = new PlayCoordinator({
    sessionId, backend, now: () => clock.now(), onEvent: e => events.push(e),
    idFactory: () => ++id, activeLeaseMs, switchTimeoutMs, offerTtlMs, acceptTtlMs,
  });
  const prepared = coordinator.prepareSession({
    roomRef: roomRef || `room-${sessionId}`, hostId, participants,
  });
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const activated = coordinator.activateSession({
    participantId: hostId, target: {id: 'game-0'}, consent: true,
  });
  assert.equal(activated.ok, true, JSON.stringify(activated));
  return {clock, events, backend, coordinator, sessionId, hostId, epoch: coordinator.session.hostEpoch};
}

function activatePad(world, participantId, {slot = 2, seq = 1} = {}) {
  const hostId = world.coordinator.session.hostId;
  const epoch = world.coordinator.session.hostEpoch;
  const offered = world.coordinator.offerGrant({participantId, slot, mode: 'pad', actorId: hostId});
  assert.equal(offered.ok, true, JSON.stringify(offered));
  const accepted = world.coordinator.acceptGrant({
    participantId, grantId: offered.grant.grantId, generation: offered.grant.generation,
  });
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  const applied = world.coordinator.applyInput({
    participantId, epoch, grantId: accepted.grant.grantId, generation: accepted.grant.generation,
    round: 0, seq, report: pad({0: 1}),
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  const device = world.coordinator.devices.get(accepted.device.deviceId);
  return {
    participantId, epoch, slot, grantId: accepted.grant.grantId,
    generation: accepted.grant.generation, deviceId: device.deviceId, handle: device.backendHandle,
    seq,
  };
}

// ---------------------------------------------------------------------------
// H01 — модель: A->B->C->A, раздельные роли, room/voice/chat/media неизменны
// ---------------------------------------------------------------------------
test('H01: GameHost независим от RoomOwner/Media/Voice; A->B->C->A, room/chat/media не мигрируют, старые права отвергнуты', () => {
  const participants = [
    {id: 'A', roomOwner: true, mediaRole: 'streamPublisher'},
    {id: 'B', roomOwner: false, mediaRole: 'speaker'},
    {id: 'C', roomOwner: false, mediaRole: null},
    {id: 'D', roomOwner: false, mediaRole: 'viewer'},
  ];

  // Роль GameHost не совпадает с RoomOwner: GameHost — обычный гость C.
  {
    const world = makeWorld({participants, hostId: 'C', sessionId: 'sess-role'});
    const directory = new GameHostDirectory({
      sessionId: 'sess-role', now: () => world.clock.now(), onEvent: e => world.events.push(e),
    });
    assert.equal(directory.syncSession(world.coordinator.session).ok, true);
    assert.deepEqual(directory.roleOf('A'), {id: 'A', gameHost: false, roomOwner: true, mediaRole: 'streamPublisher'});
    assert.deepEqual(directory.roleOf('C'), {id: 'C', gameHost: true, roomOwner: false, mediaRole: null});
    // Гость-C как GameHost выдаёт grant RoomOwner-у A: роли комнаты/медиа не участвуют.
    const offered = world.coordinator.offerGrant({participantId: 'A', slot: 1, mode: 'pad', actorId: 'C'});
    assert.equal(offered.ok, true, JSON.stringify(offered));
    assert.equal(world.coordinator.acceptGrant({
      participantId: 'A', grantId: offered.grant.grantId, generation: offered.grant.generation,
    }).ok, true);
  }

  const roomBefore = JSON.stringify({
    roomRef: 'room-h01',
    voice: {owner: 'A', mediaCoordinator: 'A', voiceRoom: 'voice-1', participants: ['A', 'B', 'C', 'D'], muted: false},
    chat: {messages: [{from: 'B', to: 'room', text: 'hello'}]},
    media: {publisher: 'A', streamId: 'stream-1', viewers: ['C', 'D']},
  });
  const room = JSON.parse(roomBefore);
  const world = makeWorld({
    participants, hostId: 'A', sessionId: 'sess-h01', roomRef: room.roomRef,
    activeLeaseMs: 10000, switchTimeoutMs: 2000,
  });
  let tracked = activatePad(world, 'D', {slot: 2, seq: 1});
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);

  const sequence = [['B', 'game-b'], ['C', 'game-c'], ['A', 'game-a']];
  const proposers = ['D', 'A', 'B']; // включая гостя-D (viewer, не RoomOwner/GameHost)
  for (let i = 0; i < sequence.length; i++) {
    const [nextHost, target] = sequence[i];
    const currentHost = world.coordinator.session.hostId;
    assert.notEqual(nextHost, currentHost);
    const beforeEpoch = world.coordinator.session.hostEpoch;
    const beforeEvents = world.events.length;
    const createdBefore = world.backend.peer.stats().created;
    const destroyedBefore = world.backend.peer.stats().destroyed;
    const oldDevice = world.coordinator.devices.get(tracked.deviceId);

    // Любой участник (в т.ч. гость) может предложить нового GameHost.
    const proposed = world.coordinator.proposeHostSwitch({participantId: proposers[i], newHostId: nextHost});
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
    assert.equal(world.coordinator.session.hostId, currentHost);
    const during = world.coordinator.applyInput({
      participantId: tracked.participantId, epoch: beforeEpoch, grantId: tracked.grantId,
      generation: tracked.generation, round: 0, seq: tracked.seq + 1, report: pad({0: 1}),
    });
    assert.equal(during.ok, false);
    assert.equal(during.code, 'INVALID_STATE');
    assert.equal(during.reason, 'HOST_SWITCH');
    assert.equal(world.coordinator.confirmHostSwitch({participantId: 'D'}).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.confirmHostSwitch({participantId: currentHost}).ok, true);
    assert.equal(world.coordinator.session.hostId, currentHost);

    // Подтверждение нового хоста: old neutral/revoke -> fence epoch -> old device destroy.
    const confirmed = world.coordinator.confirmHostSwitch({participantId: nextHost});
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    assert.equal(confirmed.fenced, true);
    assert.equal(world.coordinator.session.hostId, nextHost);
    assert.equal(world.coordinator.session.hostEpoch, beforeEpoch + 1);
    assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.session.gameTarget, null);
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.coordinator.slots.occupancy(), 0);
    assert.equal(world.backend.peer.stats().destroyed, destroyedBefore + 1);
    assert.equal(world.backend.peer.stats().created, createdBefore);
    assert.equal(world.backend.peer.devices.has(oldDevice.backendHandle), false, 'old device handle destroyed');

    const slice = world.events.slice(beforeEvents);
    const oldStop = slice.findIndex(e =>
      (e.type === 'grant.transition' && e.to === 'revoked' && e.reason === 'HOST_SWITCH') ||
      (e.type === 'device.neutralized' && e.reason === 'HOST_SWITCH'));
    const fence = slice.findIndex(e => e.type === 'session.host_switch.fenced');
    assert.ok(oldStop >= 0, `old input neutral/revoke before fence (${i})`);
    assert.ok(fence > oldStop, `fence after old stop (${i})`);
    assert.ok(slice.some(e => e.type === 'device.destroyed' && e.reason === 'HOST_SWITCH' && e.hostEpoch === beforeEpoch));
    assert.equal(slice.some(e => e.type === 'grant.transition' && e.to === 'active'), false,
      'no new grant active before new host target consent');

    // Новый хост обязан сам подтвердить игру и consent; пока SwitchingHost offer запрещён.
    assert.equal(world.coordinator.offerGrant({participantId: 'D', slot: 2, mode: 'pad', actorId: nextHost}).ok, false);
    assert.equal(world.coordinator.acceptHostTarget({participantId: currentHost, target: {id: target}, consent: true}).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.acceptHostTarget({participantId: nextHost, target: {id: target}, consent: false}).code, 'CONSENT_REQUIRED');
    const committed = world.coordinator.acceptHostTarget({participantId: nextHost, target: {id: target}, consent: true});
    assert.equal(committed.ok, true, JSON.stringify(committed));
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(world.coordinator.session.snapshot().inputPaused, false);
    assert.equal(world.coordinator.session.snapshot().targetConsent.participantId, nextHost);

    // Старые пакеты/epoch/grant отвергаются.
    const staleEpoch = world.coordinator.applyInput({
      participantId: tracked.participantId, epoch: beforeEpoch, grantId: tracked.grantId,
      generation: tracked.generation, round: 0, seq: tracked.seq + 1, report: pad({0: 1}),
    });
    assert.equal(staleEpoch.code, 'STALE_EPOCH');
    const staleGrant = world.coordinator.acceptGrant({
      participantId: tracked.participantId, grantId: tracked.grantId, generation: tracked.generation,
    });
    assert.equal(staleGrant.code, 'STALE_GENERATION');

    // Новый grant и новое устройство в новой эпохе.
    const next = activatePad(world, nextHost, {slot: 3, seq: 1});
    assert.equal(next.epoch, beforeEpoch + 1);
    assert.notEqual(next.deviceId, oldDevice.deviceId);
    assert.notEqual(next.handle, oldDevice.backendHandle);
    const newDevice = world.coordinator.devices.get(next.deviceId);
    assert.equal(newDevice.ownerEpoch, beforeEpoch + 1);
    assert.equal(newDevice.state, 'ConnectedActive');
    assert.equal(world.backend.peer.stats().created, createdBefore + 1);
    tracked = next;

    // room/media/chat атрибуты не мигрировали.
    assert.equal(world.coordinator.session.roomRef, room.roomRef);
    assert.deepEqual(world.coordinator.session.snapshot().participants, participants);
  }
  assert.equal(world.coordinator.session.hostId, 'A');
  assert.equal(world.coordinator.session.hostEpoch, 4);
  assert.equal(JSON.stringify(room), roomBefore);
  assert.equal(world.events.some(e => /^(room|media|voice|chat)\./.test(e.type)), false);
  assertNormalizedEvents(world.events);
});

// ---------------------------------------------------------------------------
// H02 — модель: 20 последовательных смен хоста без double-host/stale
// ---------------------------------------------------------------------------
test('H02: 20 последовательных смен GameHost — нет double-host/stale, старые grant/epoch/команды отвергнуты, устройства уничтожены до новых', () => {
  const participants = [
    {id: 'A', roomOwner: true, mediaRole: 'streamPublisher'},
    {id: 'B', mediaRole: 'speaker'},
    {id: 'C'},
    {id: 'D', mediaRole: 'viewer'},
  ];
  const world = makeWorld({
    participants, hostId: 'A', sessionId: 'sess-h02', activeLeaseMs: 10000, switchTimeoutMs: 1000,
  });
  let tracked = activatePad(world, 'D', {slot: 2, seq: 1});
  const nextHosts = ['B', 'C', 'A'];
  const proposers = ['D', 'B', 'C', 'A'];
  const directory = new GameHostDirectory({
    sessionId: 'sess-h02', now: () => world.clock.now(), onEvent: e => world.events.push(e),
  });
  let lastGrantId = tracked.grantId;

  for (let i = 0; i < 20; i++) {
    const nextHost = nextHosts[i % 3];
    const currentHost = world.coordinator.session.hostId;
    assert.notEqual(nextHost, currentHost, `host must change at ${i}`);
    const beforeEpoch = world.coordinator.session.hostEpoch;
    const createdBefore = world.backend.peer.stats().created;
    const destroyedBefore = world.backend.peer.stats().destroyed;
    const oldDeviceId = tracked.deviceId;
    const oldHandle = tracked.handle;
    const beforeEvents = world.events.length;

    const proposed = world.coordinator.proposeHostSwitch({
      participantId: proposers[i % proposers.length], newHostId: nextHost,
    });
    assert.equal(proposed.ok, true, `propose ${i}: ${JSON.stringify(proposed)}`);
    assert.equal(world.coordinator.session.hostId, currentHost);
    assert.equal(world.coordinator.offerGrant({participantId: 'D', slot: 2, mode: 'pad', actorId: nextHost}).ok, false);
    const during = world.coordinator.applyInput({
      participantId: tracked.participantId, epoch: beforeEpoch, grantId: tracked.grantId,
      generation: tracked.generation, round: 0, seq: tracked.seq + 1, report: pad({0: 1}),
    });
    assert.equal(during.ok, false);
    assert.equal(during.reason, 'HOST_SWITCH');

    assert.equal(world.coordinator.confirmHostSwitch({participantId: currentHost}).ok, true);
    const fenced = world.coordinator.confirmHostSwitch({participantId: nextHost});
    assert.equal(fenced.ok, true, `confirm ${i}: ${JSON.stringify(fenced)}`);
    assert.equal(fenced.fenced, true);
    assert.equal(world.coordinator.session.hostId, nextHost);
    assert.equal(world.coordinator.session.hostEpoch, beforeEpoch + 1);
    assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.coordinator.slots.occupancy(), 0);
    assert.equal(world.backend.peer.stats().destroyed, destroyedBefore + 1);
    assert.equal(world.backend.peer.stats().created, createdBefore);
    assert.equal(world.backend.peer.devices.has(oldHandle), false);
    assert.equal(world.coordinator.devices.archive.at(-1).deviceId, oldDeviceId);
    assert.equal(world.coordinator.devices.archive.at(-1).reason, 'HOST_SWITCH');

    // Старый confirm/switchId/эпоха не проходят.
    assert.equal(world.coordinator.confirmHostSwitch({participantId: nextHost}).code, 'INVALID_STATE');
    assert.equal(world.coordinator.acceptHostTarget({participantId: currentHost, target: {id: 'x'}, consent: true}).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.acceptHostTarget({participantId: nextHost, target: {id: 'x'}, consent: false}).code, 'CONSENT_REQUIRED');
    assert.equal(world.coordinator.acceptHostTarget({participantId: nextHost, target: {id: `game-${i + 1}`}, consent: true}).ok, true);
    assert.equal(world.coordinator.session.lifecycle, 'Active');

    // Старые команды/пакеты отвергаются; host ровно один.
    const oldEpoch = world.coordinator.applyInput({
      participantId: tracked.participantId, epoch: beforeEpoch, grantId: tracked.grantId,
      generation: tracked.generation, round: 0, seq: tracked.seq + 1, report: pad({0: 1}),
    });
    assert.equal(oldEpoch.code, 'STALE_EPOCH');
    const oldGrant = world.coordinator.applyInput({
      participantId: tracked.participantId, epoch: beforeEpoch + 1, grantId: tracked.grantId,
      generation: tracked.generation, round: 0, seq: tracked.seq + 1, report: pad({0: 1}),
    });
    assert.equal(oldGrant.code, 'STALE_GENERATION');
    assert.equal(world.coordinator.grants.list().filter(g => g.participantId === tracked.participantId).length, 0);
    assert.equal(world.coordinator.session.hostId, nextHost);
    assert.equal(world.coordinator.session.snapshot().participants.length, 4);

    // Новый grant в новой эпохе; устройство создаётся после уничтожения старого.
    const next = activatePad(world, nextHost, {slot: 3, seq: 1});
    assert.equal(next.epoch, beforeEpoch + 1);
    assert.notEqual(next.deviceId, oldDeviceId);
    assert.notEqual(next.handle, oldHandle);
    assert.equal(world.backend.peer.stats().created, createdBefore + 1);
    const slice = world.events.slice(beforeEvents);
    const destroyedIdx = slice.findIndex(e => e.type === 'device.destroyed' && e.reason === 'HOST_SWITCH');
    const newActiveIdx = slice.findIndex(e => e.type === 'grant.transition' && e.to === 'active' && e.participantId === nextHost);
    assert.ok(destroyedIdx >= 0 && newActiveIdx > destroyedIdx, `destroy before new active at ${i}`);
    tracked = next;
    lastGrantId = next.grantId;

    // Auth-directory: старые маршруты фехтуются вместе с epoch, новый маршрут гостя к хосту валиден.
    assert.equal(directory.syncSession(world.coordinator.session).ok, true);
    assert.equal(directory.hostId, nextHost);
    assert.equal(directory.hostEpoch, beforeEpoch + 1);
    const route = directory.registerRoute({
      participantId: 'D', peerId: nextHost, routeKey: `route-${i}`, channelId: `ch-${i}`,
      deviceId: 'dev-d', identityId: 'person-d', epoch: beforeEpoch + 1,
    });
    assert.equal(route.ok, true, JSON.stringify(route));
    const allowed = authorizeGameRoute(directory, {
      fromParticipantId: 'D', toParticipantId: nextHost, peerId: nextHost,
      routeKey: `route-${i}`, channelId: `ch-${i}`, deviceId: 'dev-d', identityId: 'person-d',
      epoch: beforeEpoch + 1, sessionId: 'sess-h02',
    });
    assert.equal(allowed.ok, true, JSON.stringify(allowed));
    if (i > 0) {
      const staleRoute = directory.authorizeRoute({
        fromParticipantId: 'D', toParticipantId: nextHost, peerId: nextHost,
        routeKey: `route-${i - 1}`, channelId: `ch-${i - 1}`, deviceId: 'dev-d', identityId: 'person-d',
        epoch: beforeEpoch + 1, sessionId: 'sess-h02',
      });
      assert.equal(staleRoute.ok, false);
      assert.equal(staleRoute.code, 'NOT_AUTHORIZED');
      assert.equal(staleRoute.detail, 'ROUTE');
    }
  }
  assert.equal(world.coordinator.session.hostId, 'C');
  assert.equal(world.coordinator.session.hostEpoch, 21);
  assert.ok(lastGrantId);
  assert.ok(world.coordinator.grants.history.length <= 64);
  assert.ok(world.coordinator.devices.archive.length <= 64);
  assert.equal(world.backend.peer.stats().created, 21);
  assert.equal(world.backend.peer.stats().destroyed, 20);
  assert.equal(world.coordinator.closeSession().ok, true);
  assert.equal(world.backend.peer.stats().destroyed, 21);
  assert.equal(world.coordinator.devices.list().length, 0);
  assert.equal(world.coordinator.slots.occupancy(), 0);
  assertNormalizedEvents(world.events);
});

// ---------------------------------------------------------------------------
// H03 — fail/timeout/disconnect: safe pause без возврата старых прав
// ---------------------------------------------------------------------------
test('H03: timeout до/после fence, reject и отключение старого/нового хоста — safe pause, старые права не возвращаются', () => {
  const participants = [
    {id: 'A', roomOwner: true, mediaRole: 'streamPublisher'},
    {id: 'B', mediaRole: 'speaker'},
    {id: 'C'},
    {id: 'D', mediaRole: 'viewer'},
  ];
  const opts = {participants, hostId: 'A', sessionId: 'sess-h03', activeLeaseMs: 10000, switchTimeoutMs: 1000};

  // A) Таймаут до fence: rollback + epoch bump + safe pause, старые права мертвы.
  {
    const world = makeWorld({...opts, sessionId: 'sess-h03-timeout-pre'});
    const tracked = activatePad(world, 'D', {slot: 2});
    const oldHandle = tracked.handle;
    assert.equal(world.coordinator.proposeHostSwitch({participantId: 'D', newHostId: 'B'}).ok, true);
    assert.equal(world.coordinator.confirmHostSwitch({participantId: 'A'}).ok, true);
    world.clock.advance(999);
    assert.equal(world.coordinator.poll().sessionAborted, false);
    world.clock.advance(1);
    const polled = world.coordinator.poll();
    assert.equal(polled.sessionAborted, true);
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(world.coordinator.session.hostId, 'A');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.session.snapshot().pauseReason, 'HOST_SWITCH');
    assert.equal(world.coordinator.session.snapshot().targetConsent, null);
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.backend.peer.devices.has(oldHandle), false);
    assert.equal(world.coordinator.applyInput({
      participantId: 'D', epoch: 1, grantId: tracked.grantId, generation: tracked.generation,
      round: 0, seq: 2, report: pad({0: 1}),
    }).code, 'STALE_EPOCH');
    assert.equal(world.coordinator.offerGrant({participantId: 'D', slot: 2, mode: 'pad', actorId: 'A'}).detail, 'INPUT_PAUSED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a2'}, consent: false}).code, 'CONSENT_REQUIRED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'B', target: {id: 'game-b2'}, consent: true}).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a2'}, consent: true}).ok, true);
    assert.equal(world.coordinator.acceptGrant({participantId: 'D', grantId: tracked.grantId, generation: tracked.generation}).code, 'STALE_GENERATION');
    const next = activatePad(world, 'D', {slot: 2});
    assert.equal(next.epoch, 2);
    assert.notEqual(next.deviceId, tracked.deviceId);
    assert.equal(world.coordinator.session.snapshot().inputPaused, false);
    assertNormalizedEvents(world.events);
  }

  // B) Таймаут после fence: новый хост не подтвердил target → safe pause без возврата старому.
  {
    const world = makeWorld({...opts, sessionId: 'sess-h03-timeout-post'});
    const tracked = activatePad(world, 'D', {slot: 2});
    assert.equal(world.coordinator.proposeHostSwitch({participantId: 'B', newHostId: 'C'}).ok, true);
    assert.equal(world.coordinator.confirmHostSwitch({participantId: 'A'}).ok, true);
    const fenced = world.coordinator.confirmHostSwitch({participantId: 'C'});
    assert.equal(fenced.ok, true);
    assert.equal(world.coordinator.session.hostId, 'C');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
    assert.equal(world.coordinator.session.gameTarget, null);
    world.clock.advance(1000);
    const polled = world.coordinator.poll();
    assert.equal(polled.sessionAborted, true);
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(world.coordinator.session.hostId, 'C');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.session.snapshot().gameTarget, null);
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.coordinator.applyInput({
      participantId: 'D', epoch: 1, grantId: tracked.grantId, generation: tracked.generation,
      round: 0, seq: 2, report: pad({0: 1}),
    }).code, 'STALE_EPOCH');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a'}, consent: true}).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'C', target: {id: 'game-c'}, consent: true}).ok, true);
    const next = activatePad(world, 'C', {slot: 3});
    assert.equal(next.epoch, 2);
    assert.equal(world.coordinator.session.hostId, 'C');
    assertNormalizedEvents(world.events);
  }

  // C) Reject новым хостом до fence; reject чужим участником запрещён.
  {
    const world = makeWorld({...opts, sessionId: 'sess-h03-reject'});
    activatePad(world, 'D', {slot: 2});
    assert.equal(world.coordinator.proposeHostSwitch({participantId: 'C', newHostId: 'B'}).ok, true);
    assert.equal(world.coordinator.rejectHostSwitch({participantId: 'D', reason: 'HOST_SWITCH'}).code, 'NOT_AUTHORIZED');
    const rejected = world.coordinator.rejectHostSwitch({participantId: 'B', reason: 'HOST_SWITCH'});
    assert.equal(rejected.ok, true, JSON.stringify(rejected));
    assert.equal(rejected.aborted, true);
    assert.equal(rejected.fenced, false);
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(world.coordinator.session.hostId, 'A');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'B', target: {id: 'game-b'}, consent: true}).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a'}, consent: true}).ok, true);
    assertNormalizedEvents(world.events);
  }

  // D) Отключение старого хоста mid-switch до fence: abort + safe pause; stale disconnect отвергнут.
  {
    const world = makeWorld({...opts, sessionId: 'sess-h03-disc-old'});
    const tracked = activatePad(world, 'D', {slot: 2});
    assert.equal(world.coordinator.proposeHostSwitch({participantId: 'D', newHostId: 'B'}).ok, true);
    assert.equal(world.coordinator.confirmHostSwitch({participantId: 'A'}).ok, true);
    const dropped = world.coordinator.hostDisconnected({participantId: 'A', reason: 'HOST_SWITCH', epoch: 1});
    assert.equal(dropped.ok, true, JSON.stringify(dropped));
    assert.equal(dropped.changed, true);
    assert.equal(dropped.aborted, true);
    assert.equal(dropped.hostId, 'A');
    assert.equal(dropped.hostEpoch, 2);
    assert.equal(dropped.inputPaused, true);
    assert.equal(dropped.pauseReason, 'HOST_SWITCH');
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.coordinator.applyInput({
      participantId: 'D', epoch: 1, grantId: tracked.grantId, generation: tracked.generation,
      round: 0, seq: 2, report: pad({0: 1}),
    }).code, 'STALE_EPOCH');
    // Старое событие отключения (epoch 1) больше не влияет на сессию.
    const staleDrop = world.coordinator.hostDisconnected({participantId: 'A', reason: 'ICE_DISCONNECTED', epoch: 1});
    assert.equal(staleDrop.code, 'STALE_EPOCH');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    // Чужой участник не может «отключить» хост.
    const ignored = world.coordinator.hostDisconnected({participantId: 'D', epoch: 2});
    assert.equal(ignored.changed, false);
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a2'}, consent: false}).code, 'CONSENT_REQUIRED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a2'}, consent: true}).ok, true);
    assert.equal(activatePad(world, 'D', {slot: 2}).epoch, 2);
    assertNormalizedEvents(world.events);
  }

  // E) Отключение нового хоста mid-switch после fence: safe pause, старый хост не возвращается.
  {
    const world = makeWorld({...opts, sessionId: 'sess-h03-disc-new'});
    activatePad(world, 'D', {slot: 2});
    assert.equal(world.coordinator.proposeHostSwitch({participantId: 'A', newHostId: 'B'}).ok, true);
    assert.equal(world.coordinator.confirmHostSwitch({participantId: 'A'}).ok, true);
    assert.equal(world.coordinator.confirmHostSwitch({participantId: 'B'}).ok, true);
    assert.equal(world.coordinator.session.hostId, 'B');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    const dropped = world.coordinator.hostDisconnected({participantId: 'B', reason: 'HOST_SWITCH', epoch: 2});
    assert.equal(dropped.ok, true, JSON.stringify(dropped));
    assert.equal(dropped.aborted, true);
    assert.equal(dropped.fenced, true);
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(world.coordinator.session.hostId, 'B');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.session.gameTarget, null);
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a'}, consent: true}).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'C', target: {id: 'game-c'}, consent: true}).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'B', target: {id: 'game-b'}, consent: true}).ok, true);
    assert.equal(activatePad(world, 'B', {slot: 3}).epoch, 2);
    assertNormalizedEvents(world.events);
  }

  // F) Отключение нового хоста до fence: abort + epoch bump, старый хост не получает прав автоматически.
  {
    const world = makeWorld({...opts, sessionId: 'sess-h03-disc-new-pre'});
    const tracked = activatePad(world, 'D', {slot: 2});
    assert.equal(world.coordinator.proposeHostSwitch({participantId: 'A', newHostId: 'B'}).ok, true);
    const dropped = world.coordinator.hostDisconnected({participantId: 'B', reason: 'HOST_SWITCH', epoch: 1});
    assert.equal(dropped.ok, true);
    assert.equal(dropped.aborted, true);
    assert.equal(world.coordinator.session.hostId, 'A');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.coordinator.applyInput({
      participantId: 'D', epoch: 1, grantId: tracked.grantId, generation: tracked.generation,
      round: 0, seq: 2, report: pad({0: 1}),
    }).code, 'STALE_EPOCH');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'B', target: {id: 'game-b'}, consent: true}).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a'}, consent: true}).ok, true);
    assertNormalizedEvents(world.events);
  }

  // G) Отключение активного GameHost: epoch bump + safe pause, старая эпоха/права мертвы.
  {
    const world = makeWorld({...opts, sessionId: 'sess-h03-disc-active'});
    const tracked = activatePad(world, 'D', {slot: 2});
    const oldHandle = tracked.handle;
    const dropped = world.coordinator.hostDisconnected({participantId: 'A', reason: 'ICE_DISCONNECTED', epoch: 1});
    assert.equal(dropped.ok, true, JSON.stringify(dropped));
    assert.equal(dropped.paused, true);
    assert.equal(dropped.hostId, 'A');
    assert.equal(dropped.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.session.snapshot().pauseReason, 'ICE_DISCONNECTED');
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.backend.peer.devices.has(oldHandle), false);
    assert.equal(world.coordinator.applyInput({
      participantId: 'D', epoch: 1, grantId: tracked.grantId, generation: tracked.generation,
      round: 0, seq: 2, report: pad({0: 1}),
    }).code, 'STALE_EPOCH');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a2'}, consent: false}).code, 'CONSENT_REQUIRED');
    assert.equal(world.coordinator.resumeSessionInput({participantId: 'A', target: {id: 'game-a2'}, consent: true}).ok, true);
    assert.equal(activatePad(world, 'A', {slot: 3}).epoch, 2);
    assertNormalizedEvents(world.events);
  }
});

// ---------------------------------------------------------------------------
// Guest-to-guest auth endpoint: GameHostDirectory / authorizeGameRoute / GameHostAuth
// ---------------------------------------------------------------------------
test('Guest-to-guest auth: GameHostDirectory/authorizeGameRoute/GameHostAuth привязывают peer/route/device/identity/epoch и отвергают чужих/старый маршрут', () => {
  const participants = [
    {id: 'A', roomOwner: true, mediaRole: 'streamPublisher'},
    {id: 'B', mediaRole: 'speaker'},
    {id: 'C'},
    {id: 'D', mediaRole: 'viewer'},
  ];
  const world = makeWorld({
    participants, hostId: 'B', sessionId: 'sess-auth', activeLeaseMs: 10000, switchTimeoutMs: 1000,
  });
  const events = [];
  const directory = new GameHostDirectory({
    sessionId: 'sess-auth', hostEpoch: 1, now: () => world.clock.now(), onEvent: e => events.push(e),
  });
  assert.equal(directory.syncSession(world.coordinator.session).ok, true);
  assert.equal(directory.hostId, 'B');
  assert.deepEqual(directory.roleOf('A'), {id: 'A', gameHost: false, roomOwner: true, mediaRole: 'streamPublisher'});
  assert.deepEqual(directory.roleOf('B'), {id: 'B', gameHost: true, roomOwner: false, mediaRole: 'speaker'});

  const direct = {
    participantId: 'C', peerId: 'B', routeKey: 'route-c-b', channelId: 'ch-c-b',
    deviceId: 'dev-c', identityId: 'person-c', epoch: 1,
  };
  const registered = directory.registerRoute(direct);
  assert.equal(registered.ok, true, JSON.stringify(registered));
  assert.equal(registered.route.generation, 1);
  assert.equal(registered.route.relay, false);

  const request = {
    fromParticipantId: 'C', toParticipantId: 'B', peerId: 'B', routeKey: 'route-c-b',
    channelId: 'ch-c-b', deviceId: 'dev-c', identityId: 'person-c', epoch: 1,
    sessionId: 'sess-auth',
  };
  const allowed = authorizeGameRoute(directory, request);
  assert.equal(allowed.ok, true, JSON.stringify(allowed));
  assert.equal(allowed.scope.hostId, 'B');
  assert.equal(allowed.scope.fromParticipantId, 'C');
  assert.equal(allowed.scope.toParticipantId, 'B');
  assert.equal(allowed.scope.hostEpoch, 1);
  assert.equal(allowed.scope.relay, false);

  // Отказы: чужой получатель (даже RoomOwner), чужие участники, нет маршрута, неверные поля.
  const denyCases = [
    [{toParticipantId: 'A'}, 'NOT_AUTHORIZED', 'DESTINATION'],
    [{toParticipantId: 'D'}, 'NOT_AUTHORIZED', 'DESTINATION'],
    [{fromParticipantId: 'Z'}, 'NOT_AUTHORIZED', 'PARTICIPANT'],
    [{toParticipantId: 'Z'}, 'NOT_AUTHORIZED', 'DESTINATION_PARTICIPANT'],
    [{fromParticipantId: 'D'}, 'NOT_AUTHORIZED', 'NO_ROUTE'],
    [{routeKey: 'route-old'}, 'NOT_AUTHORIZED', 'ROUTE'],
    [{channelId: 'ch-old'}, 'NOT_AUTHORIZED', 'ROUTE'],
    [{peerId: 'A'}, 'NOT_AUTHORIZED', 'ROUTE'],
    [{deviceId: 'dev-x'}, 'NOT_AUTHORIZED', 'DEVICE'],
    [{identityId: 'person-x'}, 'NOT_AUTHORIZED', 'IDENTITY'],
    [{epoch: 2}, 'STALE_EPOCH', 'ROUTE_EPOCH'],
    [{sessionId: 'other'}, 'STALE_SESSION', 'SESSION'],
    [{relay: true}, 'NOT_AUTHORIZED', 'RELAY'],
    [{fromParticipantId: 'B', toParticipantId: 'B'}, 'NOT_AUTHORIZED', 'SELF'],
  ];
  for (const [patch, code, detail] of denyCases) {
    const res = directory.authorizeRoute({...request, ...patch});
    assert.equal(res.ok, false, JSON.stringify(patch));
    assert.equal(res.code, code, JSON.stringify(patch));
    assert.equal(res.detail, detail, JSON.stringify(patch));
  }

  // Relay-маршрут: та же привязка, только явный relay:true + via.
  const relayRoute = directory.registerRoute({
    participantId: 'D', peerId: 'B', routeKey: 'relay-route', channelId: 'relay-ch',
    deviceId: 'dev-d', identityId: 'person-d', epoch: 1, relay: true, via: 'A',
  });
  assert.equal(relayRoute.ok, true);
  const relayReq = {
    fromParticipantId: 'D', toParticipantId: 'B', peerId: 'B', routeKey: 'relay-route',
    channelId: 'relay-ch', deviceId: 'dev-d', identityId: 'person-d', epoch: 1,
    sessionId: 'sess-auth', relay: true, via: 'A',
  };
  const relayAllowed = directory.authorizeRoute(relayReq);
  assert.equal(relayAllowed.ok, true, JSON.stringify(relayAllowed));
  assert.equal(relayAllowed.scope.relay, true);
  assert.equal(relayAllowed.scope.via, 'A');
  assert.equal(directory.authorizeRoute({...relayReq, via: 'C'}).detail, 'VIA');
  assert.equal(directory.authorizeRoute({...relayReq, relay: false, via: null}).detail, 'RELAY');
  // Relay на чужого получателя по-прежнему запрещён.
  assert.equal(directory.authorizeRoute({...relayReq, toParticipantId: 'A'}).detail, 'DESTINATION');

  // Замена маршрута увеличивает generation и инвалидирует старый routeKey/channel.
  const replaced = directory.registerRoute({...direct, routeKey: 'route-c-b2', channelId: 'ch-c-b2'});
  assert.equal(replaced.ok, true);
  assert.ok(replaced.route.generation > registered.route.generation);
  assert.equal(directory.authorizeRoute(request).detail, 'ROUTE');
  assert.equal(directory.authorizeRoute({...request, routeKey: 'route-c-b2', channelId: 'ch-c-b2'}).ok, true);
  assert.equal(directory.revokeRoute('C', 'ICE_DISCONNECTED').revoked, true);
  assert.equal(directory.authorizeRoute({...request, routeKey: 'route-c-b2', channelId: 'ch-c-b2'}).detail, 'NO_ROUTE');

  // Смена GameHost/epoch фехтует все старые маршруты; комната/роли не меняются.
  assert.equal(world.coordinator.proposeHostSwitch({participantId: 'C', newHostId: 'A'}).ok, true);
  assert.equal(world.coordinator.confirmHostSwitch({participantId: 'B'}).ok, true);
  assert.equal(world.coordinator.confirmHostSwitch({participantId: 'A'}).ok, true);
  assert.equal(directory.syncSession(world.coordinator.session).ok, true);
  assert.equal(directory.hostEpoch, 2);
  assert.equal(directory.hostId, 'A');
  assert.equal(directory.listRoutes().length, 0);
  assert.equal(directory.registerRoute({...direct, epoch: 1}).code, 'STALE_EPOCH');
  assert.equal(directory.authorizeRoute({...relayReq, epoch: 1}).code, 'STALE_EPOCH');
  const aRoute = directory.registerRoute({
    participantId: 'D', peerId: 'A', routeKey: 'route-d-a', channelId: 'ch-d-a',
    deviceId: 'dev-d', identityId: 'person-d', epoch: 2,
  });
  assert.equal(aRoute.ok, true);
  const toA = directory.authorizeRoute({
    fromParticipantId: 'D', toParticipantId: 'A', peerId: 'A', routeKey: 'route-d-a',
    channelId: 'ch-d-a', deviceId: 'dev-d', identityId: 'person-d', epoch: 2, sessionId: 'sess-auth',
  });
  assert.equal(toA.ok, true, JSON.stringify(toA));
  assert.equal(toA.scope.hostId, 'A');
  // RoomOwner A теперь GameHost; старый GameHost B — обычный участник, но не цель.
  assert.equal(directory.roleOf('A').gameHost, true);
  assert.equal(directory.roleOf('B').gameHost, false);
  assert.equal(directory.authorizeRoute({
    fromParticipantId: 'D', toParticipantId: 'B', peerId: 'A', routeKey: 'route-d-a',
    channelId: 'ch-d-a', deviceId: 'dev-d', identityId: 'person-d', epoch: 2, sessionId: 'sess-auth',
  }).detail, 'DESTINATION');

  // GameHostAuth: привязка к реальному TransportV2Endpoint binding (peer/route/channel).
  const auth = new GameHostAuth({sessionId: 'sess-auth', now: () => world.clock.now(), onEvent: e => events.push(e)});
  assert.equal(auth.syncSession(world.coordinator.session).ok, true);
  const endpoint = new TransportV2Endpoint({
    role: 'host', sessionId: 'sess-auth', hostEpoch: 2, now: () => world.clock.now(),
  });
  assert.equal(endpoint.authenticate({peerId: 'D', routeKey: 'route-d-a', channelId: 'ch-d-a'}).ok, true);
  assert.equal(auth.bindEndpoint('D', endpoint, {deviceId: 'dev-d', identityId: 'person-d'}).ok, true);
  const viaEndpoint = auth.authorizeEndpoint('D', endpoint, {deviceId: 'dev-d', identityId: 'person-d'});
  assert.equal(viaEndpoint.ok, true, JSON.stringify(viaEndpoint));
  assert.equal(viaEndpoint.scope.peerId, 'D');
  assert.equal(viaEndpoint.scope.routeKey, 'route-d-a');
  assert.equal(viaEndpoint.scope.channelId, 'ch-d-a');
  assert.equal(auth.authorizeEndpoint('D', endpoint, {deviceId: 'wrong'}).detail, 'DEVICE');
  assert.equal(auth.authorizeEndpoint('Z', endpoint, {deviceId: 'dev-d', identityId: 'person-d'}).detail, 'PARTICIPANT');
  assert.equal(auth.authorizeEndpoint('B', endpoint, {deviceId: 'dev-d', identityId: 'person-d'}).detail, 'NO_ROUTE');
  // Endpoint с другим route/channel не авторизуется.
  const wrongEndpoint = new TransportV2Endpoint({
    role: 'host', sessionId: 'sess-auth', hostEpoch: 2, now: () => world.clock.now(),
  });
  wrongEndpoint.authenticate({peerId: 'D', routeKey: 'route-x', channelId: 'ch-d-a'});
  assert.equal(auth.authorizeEndpoint('D', wrongEndpoint, {deviceId: 'dev-d', identityId: 'person-d'}).detail, 'ROUTE');
  auth.revokeRoute('D', 'ICE_DISCONNECTED');
  assert.equal(auth.authorizeEndpoint('D', endpoint, {deviceId: 'dev-d', identityId: 'person-d'}).detail, 'NO_ROUTE');
  assert.equal(JSON.stringify(events).includes('"snapshot"'), false);
  for (const e of events) if (Object.hasOwn(e, 'reason')) assert.ok(REASON_SET.has(e.reason), e.type + ':' + e.reason);
});

// ---------------------------------------------------------------------------
// service.cjs: gameControlRoute — direct/tunnel/relay, независимость от room.role
// ---------------------------------------------------------------------------
test('gameControlRoute: guest-to-guest direct/tunnel/relay привязан к link/wire/device/identity/epoch; произвольный peer и без authorize отвергаются', () => {
  const wireA = {wireId: '00000000-0000-4000-8000-00000000000a'};
  const wireB = {wireId: '00000000-0000-4000-8000-00000000000b'};
  const socket = {destroyed: false};
  const linkB = {card: {id: 'person-b', device: 'dev-b'}, route: 'dht', socket, wire: wireB};
  const linkA = {card: {id: 'person-a', device: 'dev-a'}, route: 'dht', socket, wire: wireA};
  function makeService(overrides = {}) {
    const base = {
      strict: false, paused: false, profile: {dht: true}, me: {id: 'person-c', device: 'dev-c'},
      guestAppearance: {person: 'person-c', device: 'dev-c', room: 'room-tag'},
      roomsToken: null,
      room: {role: 'guest', selfId: 'C', hostId: 'A', invite: 'inv-1',
        peers: [{id: 'A'}, {id: 'B'}, {id: 'C'}, {id: 'D'}], groupVoice: null},
      scopeToken: {getLinkWire: () => wireA},
      tunnels: new Map(), grants: new Map(),
      links: new Set([linkA, linkB]),
      linksTo: id => id === 'person-b' ? [linkB] : id === 'person-a' ? [linkA] : [],
      roomContacts: () => ({B: 'person-b'}),
      contact: id => id === 'person-b' ? {state: 'friend', devices: ['dev-b'], name: 'B'}
        : id === 'person-a' ? {state: 'friend', devices: ['dev-a'], name: 'A'}
          : id === 'person-c' ? {state: 'friend', devices: ['dev-c'], name: 'C'} : null,
      blocked: () => false,
      roomControlRoute: DirectService.prototype.roomControlRoute,
    };
    const svc = {...base, ...overrides};
    svc.roomInfo = () => svc.room;
    svc.roomToken = () => svc.scopeToken;
    return svc;
  }
  const route = (svc, peer, context) => DirectService.prototype.gameControlRoute.call(svc, peer, context);

  // 1) Direct guest-to-guest (C -> B, где B — новый GameHost, не voice-host A).
  {
    const svc = makeService();
    let seen = null;
    const scope = route(svc, 'B', {
      sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', fromParticipantId: 'C',
      authorize: req => { seen = req; return req.routeKey === 'dht' && req.channelId === wireB.wireId; },
    });
    assert.ok(scope, 'direct guest-to-guest route resolved');
    assert.equal(scope.link, linkB);
    assert.equal(scope.wire, wireB);
    assert.equal(scope.peerId, 'B');
    assert.equal(scope.hostId, 'B');
    assert.equal(scope.hostEpoch, 2);
    assert.equal(scope.sessionId, 'sess-svc');
    assert.equal(scope.deviceId, 'dev-b');
    assert.equal(scope.identityId, 'person-b');
    assert.equal(scope.relay, false);
    assert.equal(scope.role, undefined, 'voice room role is not part of the game route scope');
    assert.deepEqual(seen, {
      sessionId: 'sess-svc', hostEpoch: 2, fromParticipantId: 'C', toParticipantId: 'B',
      peerId: 'B', hostId: 'B', routeKey: 'dht', channelId: wireB.wireId,
      deviceId: 'dev-b', identityId: 'person-b', relay: false, via: null,
    });
    // Нет authorize / отказ / исключение / {ok:false} → null (default deny).
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B'}), null);
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', authorize: () => false}), null);
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', authorize: () => ({ok: false})}), null);
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', authorize: () => { throw new Error('x'); }}), null);
    // Устаревшая эпоха/сессия отвергаются авторизацией.
    assert.equal(route(svc, 'B', {
      sessionId: 'sess-svc', hostEpoch: 1, hostId: 'B',
      authorize: req => req.hostEpoch === 2,
    }), null);
    // Произвольный peer (не GameHost) / чужой участник / неверный hostId.
    assert.equal(route(svc, 'A', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', authorize: () => true}), null);
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'A', authorize: () => true}), null);
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', fromParticipantId: 'B', authorize: () => true}), null);
    assert.equal(route(svc, 'Z', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'Z', authorize: () => true}), null);
    // Заблокированный контакт / неверное устройство / мёртвый wire.
    svc.blocked = id => id === 'person-b';
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', authorize: () => true}), null);
    svc.blocked = () => false;
    wireB.destroyed = true;
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', authorize: () => true}), null);
    wireB.destroyed = false;
  }

  // 2) Relay fallback (нет direct link): только явный relay-scope + authorize.
  {
    const svc = makeService();
    const linkSelf = {card: {id: 'person-c', device: 'dev-c'}, route: 'dht', socket, wire: wireA};
    svc.links = new Set([linkSelf]);
    svc.linksTo = id => id === 'person-c' ? [linkSelf] : [];
    svc.roomContacts = () => ({});
    const scope = route(svc, 'B', {
      sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', fromParticipantId: 'C',
      authorize: req => req.relay === true && req.via === 'A' && req.toParticipantId === 'B',
    });
    assert.ok(scope, 'relay route resolved');
    assert.equal(scope.relay, true);
    assert.equal(scope.via, 'A');
    assert.equal(scope.link, linkSelf);
    assert.equal(scope.wire, wireA);
    assert.equal(scope.deviceId, null);
    assert.equal(scope.identityId, null);
    assert.equal(scope.peerId, 'B');
    // Без одобрения relay / чужой (не участник комнаты) получатель — отказ.
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', authorize: req => !req.relay}), null);
    assert.equal(route(svc, 'D', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'D', authorize: () => false}), null);
    assert.equal(route(svc, 'Z', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'Z', authorize: () => true}), null);
    // Нет authenticated control-канала к voice-host → relay невозможен.
    svc.scopeToken.getLinkWire = () => null;
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', authorize: () => true}), null);
  }

  // 3) Admitted tunnel (voice-host A -> guest B, B — GameHost): роль room.role не проверяется.
  {
    const svc = makeService();
    const tunnel = {
      peer: 'B', id: 'grant-1', invite: 'inv-1', person: 'person-b', device: 'dev-b',
      raw: {destroyed: false}, link: linkB, wire: wireB,
    };
    svc.room = {role: 'guest', selfId: 'A', hostId: 'A', invite: 'inv-1',
      peers: [{id: 'A'}, {id: 'B'}, {id: 'C'}], groupVoice: null}; // роль намеренно не host
    svc.guestAppearance = null;
    svc.tunnels = new Map([[1, tunnel]]);
    svc.grants = new Map([['dev-b', {id: 'grant-1', invite: 'inv-1', person: 'person-b', joined: true}]]);
    svc.linksTo = () => [];
    svc.roomContacts = () => ({});
    svc.roomToken = () => ({});
    svc.roomInfo = () => svc.room;
    const scope = route(svc, 'B', {
      sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', fromParticipantId: 'A', authorize: () => true,
    });
    assert.ok(scope, 'tunnel direct route resolved without room.role check');
    assert.equal(scope.link, linkB);
    assert.equal(scope.wire, wireB);
    assert.equal(scope.deviceId, 'dev-b');
    assert.equal(scope.identityId, 'person-b');
    assert.equal(scope.relay, false);
    // Просроченный/неподтверждённый grant или чужой peer — отказ.
    svc.grants.set('dev-b', {id: 'grant-1', invite: 'inv-1', person: 'person-b', joined: false});
    assert.equal(route(svc, 'B', {sessionId: 'sess-svc', hostEpoch: 2, hostId: 'B', authorize: () => true}), null);
  }
});

// ---------------------------------------------------------------------------
// RP-05 TransportV2 wire harness (in-process fake transport + mock DeviceHost)
// ---------------------------------------------------------------------------
const HS_PARTICIPANTS = [
  {id: 'A', roomOwner: true, mediaRole: 'streamPublisher'},
  {id: 'B', roomOwner: false, mediaRole: 'speaker'},
  {id: 'C', roomOwner: false, mediaRole: null},
];

function makeWireWorld({
  participants = HS_PARTICIPANTS, hostId = 'A', sessionId = 'sess-wire',
  activeLeaseMs = 5000, switchTimeoutMs = 1000, offerTtlMs = 5000, acceptTtlMs = 2000,
} = {}) {
  const clock = new ManualClock(1000);
  const events = [];
  const backend = new RecordingHostBackend({sessionRef: sessionId});
  let id = 0;
  const coordinator = new PlayCoordinator({
    sessionId, backend, now: () => clock.now(), onEvent: e => events.push(e),
    idFactory: () => ++id, activeLeaseMs, switchTimeoutMs, offerTtlMs, acceptTtlMs,
  });
  const prepared = coordinator.prepareSession({roomRef: `room-${sessionId}`, hostId, participants});
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const activated = coordinator.activateSession({participantId: hostId, target: {id: 'game-0'}, consent: true});
  assert.equal(activated.ok, true, JSON.stringify(activated));
  return {clock, events, backend, coordinator, sessionId};
}

function createWireConnection(world, hostId, guestId, {gameAuth = null} = {}) {
  const epoch = world.coordinator.session.hostEpoch;
  const routeKey = `r${epoch}-${hostId}-${guestId}`;
  const channelId = `c${epoch}-${hostId}-${guestId}`;
  const host = new TransportV2Host({
    coordinator: world.coordinator, now: () => world.clock.now(),
    onEvent: e => world.events.push(e), gameAuth,
  });
  assert.equal(host.endpoint.hostEpoch, epoch);
  let authRes;
  if (gameAuth) {
    authRes = host.authenticatePeer({
      participantId: guestId, peerId: guestId, routeKey, channelId,
      deviceId: `dev-${guestId}`, identityId: `person-${guestId}`,
    });
  } else {
    authRes = host.endpoint.authenticate({peerId: guestId, routeKey, channelId});
  }
  assert.equal(authRes.ok, true, `host auth: ${JSON.stringify(authRes)}`);
  const guest = new TransportV2Endpoint({
    role: 'guest', sessionId: world.sessionId, hostEpoch: epoch,
    now: () => world.clock.now(), onEvent: e => world.events.push(e),
    leaseMs: world.coordinator.activeLeaseMs,
    switchTimeoutMs: world.coordinator.session.switchTimeoutMs,
  });
  assert.equal(guest.authenticate({peerId: hostId, routeKey, channelId}).ok, true);
  const hostCtx = fast => ({fast: fast === true, peerId: guestId, routeKey, channelId});
  const guestCtx = fast => ({fast: fast === true, peerId: hostId, routeKey, channelId});

  function deliverOutbox(res, {allowFail = false, target = guest} = {}) {
    const results = [];
    for (const packet of (res && res.outbox) || []) {
      const ctx = target === guest ? guestCtx(packet.fast === true) : hostCtx(packet.fast === true);
      const r = target.receive(packet.raw, ctx);
      results.push(r);
      if (!allowFail) assert.equal(r.ok, true, `outbox ${packet.op}: ${JSON.stringify(r)}`);
    }
    return results;
  }
  function handshake() {
    const hello = guest.startHello();
    assert.equal(hello.ok, true, JSON.stringify(hello));
    const received = host.receive(hello.packet.raw, hostCtx(false));
    assert.equal(received.ok, true, JSON.stringify(received));
    deliverOutbox(received);
    assert.equal(guest.negotiated, PROTOCOL_VERSION);
    assert.equal(host.endpoint.negotiated, PROTOCOL_VERSION);
  }
  function grant({slot = 2, type = 'pad'} = {}) {
    const offered = host.offer({participantId: guestId, slot, type});
    assert.equal(offered.ok, true, JSON.stringify(offered));
    deliverOutbox(offered);
    assert.equal(guest.grant.state, 'offered');
    const accept = guest.sendAccept();
    assert.equal(accept.ok, true, JSON.stringify(accept));
    const accepted = host.receive(accept.packet.raw, hostCtx(false));
    assert.equal(accepted.ok, true, JSON.stringify(accepted));
    deliverOutbox(accepted);
    assert.equal(guest.grant.state, 'active');
    return {grantId: offered.grant.grantId, generation: offered.grant.generation, slot, type};
  }
  function sample(snapshot) {
    const s = guest.sample(snapshot);
    assert.equal(s.ok, true, JSON.stringify(s));
    const results = [];
    for (const packet of s.packets) {
      const r = host.receive(packet.raw, hostCtx(packet.fast === true));
      assert.equal(r.ok, true, `host receive ${packet.op}: ${JSON.stringify(r)}`);
      results.push(r);
      deliverOutbox(r);
    }
    return results;
  }
  handshake();
  return {
    host, guest, hostId, guestId, epoch, routeKey, channelId,
    hostCtx, guestCtx, deliverOutbox, grant, sample, handshake,
  };
}

function makeMesh(world, hostId, guestIds, options = {}) {
  const connections = new Map();
  for (const guestId of guestIds) {
    connections.set(guestId, createWireConnection(world, hostId, guestId, options));
  }
  return {hostId, connections};
}

function oldEpochStateRaw(world, epoch, grantId, slot = 2) {
  return encodeV2('state', {
    sessionId: world.sessionId, hostEpoch: epoch, grantId, generation: 1, round: 0,
    slot, type: 'pad', seq: 2, edge: 0, tick: 1, snapshot: pad({0: 1}),
  });
}

// Grant-scoped кадры (stop/pause/...) доставляются только своему peer;
// session-level host switch кадры (host_confirm/host_fence/host_abort/...) — broadcast.
function deliverSwitchPackets(mesh, packets, primaryConn) {
  const grantScoped = new Set(['stop', 'revoke', 'pause', 'start', 'offer', 'ack', 'beat', 'edge', 'quick', 'state']);
  for (const packet of packets || []) {
    const targets = grantScoped.has(packet.op) ? [primaryConn] : [...mesh.connections.values()];
    for (const conn of targets) {
      const r = conn.guest.receive(packet.raw, conn.guestCtx(packet.fast === true));
      assert.equal(r.ok, true, `${packet.op} -> ${conn.guestId}: ${JSON.stringify(r)}`);
    }
  }
}

// Переключение GameHost поверх TransportV2Host/TransportV2Endpoint/mock DeviceHost.
function meshSwitch(world, mesh, {nextHostId, proposer, target}) {
  const currentHost = mesh.hostId;
  assert.notEqual(nextHostId, currentHost);
  const connNew = mesh.connections.get(nextHostId);
  assert.ok(connNew, `no connection to next host ${nextHostId}`);
  const epochBefore = world.coordinator.session.hostEpoch;
  const createdBefore = world.backend.peer.stats().created;
  const destroyedBefore = world.backend.peer.stats().destroyed;
  const devicesBefore = world.coordinator.devices.list().length;
  const beforeEvents = world.events.length;

  const proposed = connNew.host.proposeHostSwitch({participantId: proposer || currentHost, newHostId: nextHostId});
  assert.equal(proposed.ok, true, `propose: ${JSON.stringify(proposed)}`);
  assert.equal(proposed.outbox.length, 1);
  assert.equal(proposed.outbox[0].op, 'host_propose');
  const switchId = proposed.switch.switchId || proposed.switch.id;
  assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
  assert.equal(world.coordinator.session.hostId, currentHost);
  for (const conn of mesh.connections.values()) {
    for (const packet of proposed.outbox) {
      const r = conn.guest.receive(packet.raw, conn.guestCtx(packet.fast === true));
      assert.equal(r.ok, true, `proposal broadcast: ${JSON.stringify(r)}`);
      assert.equal(r.op, 'host_propose');
    }
  }

  // Новый хост подтверждает по wire (broadcast остальным участникам).
  const confirmNew = connNew.guest.send('host_confirm', {
    switchId, participantId: nextHostId, fromHostId: currentHost, toHostId: nextHostId,
  });
  assert.equal(confirmNew.ok, true, JSON.stringify(confirmNew));
  const gotConfirm = connNew.host.receive(confirmNew.packet.raw, connNew.hostCtx(false));
  assert.equal(gotConfirm.ok, true, `host confirm: ${JSON.stringify(gotConfirm)}`);
  assert.equal(world.coordinator.session.hostId, currentHost);
  assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
  for (const [guestId, conn] of mesh.connections) {
    if (guestId === nextHostId) continue;
    const r = conn.guest.receive(confirmNew.packet.raw, conn.guestCtx(false));
    assert.equal(r.ok, true, `confirm broadcast: ${JSON.stringify(r)}`);
  }

  // Старый хост подтверждает локально: coordinator fences epoch + endpoint
  // отправляет host_confirm(A), stop старой эпохи (если был grant) и host_fence.
  const confirmed = connNew.host.confirmHostSwitch({participantId: currentHost});
  assert.equal(confirmed.ok, true, `old confirm: ${JSON.stringify(confirmed)}`);
  assert.equal(confirmed.ready, true);
  assert.equal(confirmed.fenced, true);
  assert.equal(world.coordinator.session.hostId, nextHostId);
  assert.equal(world.coordinator.session.hostEpoch, epochBefore + 1);
  assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
  assert.equal(world.coordinator.session.gameTarget, null);
  assert.equal(world.coordinator.session.snapshot().inputPaused, true);
  assert.equal(world.coordinator.grants.liveCount(), 0);
  assert.equal(world.coordinator.devices.list().length, 0);
  assert.equal(world.backend.peer.stats().destroyed, destroyedBefore + devicesBefore);
  assert.equal(world.backend.peer.stats().created, createdBefore);
  const fencePackets = [...(confirmed.outbox || [])];
  assert.ok(fencePackets.some(p => p.op === 'host_fence'), 'host_fence emitted on fence');

  // Остальные host-bridge синхронизируют epoch (старые endpoint-ы фехтуются).
  for (const conn of mesh.connections.values()) {
    if (conn === connNew) continue;
    const polled = conn.host.poll();
    assert.equal(polled.ok, true, JSON.stringify(polled));
    assert.equal(conn.host.endpoint.hostEpoch, epochBefore + 1);
  }
  // Fence-пакеты: broadcast session-level (host_confirm/host_fence) всем
  // гостевым endpoint-ам, grant-scoped stop — только своему peer.
  deliverSwitchPackets(mesh, fencePackets, connNew);
  for (const conn of mesh.connections.values()) {
    assert.equal(conn.guest.hostEpoch, epochBefore + 1);
    assert.equal(conn.guest.negotiated, null);
    assert.ok(!conn.guest.grant || ['ended', 'fenced', 'expired'].includes(conn.guest.grant.state));
    assert.equal(conn.guest.stats().pendingEdges, 0);
  }
  // Старый epoch отвергается bridge-ем нового/старого хоста.
  const staleEpoch = connNew.host.receive(
    oldEpochStateRaw(world, epochBefore, 'old-grant'), connNew.hostCtx(true),
  );
  assert.equal(staleEpoch.ok, false);
  assert.equal(staleEpoch.code, 'STALE_EPOCH');

  // Новая эпоха: новый хост поднимает новые bridge-и, подтверждает target и
  // рассылает host_activate; новые grant-ы только после этого.
  const oldGuests = [...mesh.connections.keys()];
  const others = [currentHost, ...oldGuests.filter(id => id !== nextHostId)];
  const newMesh = makeMesh(world, nextHostId, others);
  const firstConn = newMesh.connections.values().next().value;
  const commit = firstConn.host.acceptHostTarget({
    participantId: nextHostId, target: target || {id: `game-${nextHostId}`}, consent: true,
  });
  assert.equal(commit.ok, true, `commit: ${JSON.stringify(commit)}`);
  assert.equal(commit.outbox.some(p => p.op === 'host_activate'), true);
  deliverSwitchPackets(newMesh, commit.outbox, firstConn);
  for (const conn of newMesh.connections.values()) assert.equal(conn.guest.hostId, nextHostId);
  assert.equal(world.coordinator.session.lifecycle, 'Active');
  assert.equal(world.coordinator.session.snapshot().inputPaused, false);
  assert.equal(world.coordinator.session.snapshot().targetConsent.participantId, nextHostId);

  const slice = world.events.slice(beforeEvents);
  assert.ok(slice.some(e => e.type === 'session.host_switch.fenced' && e.reason === 'HOST_SWITCH'));
  assert.ok(slice.some(e => e.type === 'session.host_switch.completed' && e.reason === 'HOST_SWITCH'));
  assert.ok(slice.some(e => e.type === 'transport.host_switch.fenced' && e.reason === 'HOST_SWITCH'));
  assert.ok(slice.some(e => e.type === 'transport.host_switch.completed' && e.reason === 'HOST_SWITCH'));
  for (const e of slice) if (Object.hasOwn(e, 'reason')) assert.ok(REASON_SET.has(e.reason), `${e.type}: ${e.reason}`);
  return {newMesh, switchId, epochBefore, fencePackets};
}

test('v2 host switch protocol: строгая валидация кадров, lane/epoch/участники, legacy v1 без прав и без fallback', () => {
  assert.deepEqual([...HOST_SWITCH_OPS], ['host_propose', 'host_confirm', 'host_fence', 'host_activate', 'host_abort']);
  const proposeFields = {
    sessionId: 'sess-v', hostEpoch: 1, switchId: 'sw-1', fromHostId: 'A', toHostId: 'B', proposedBy: 'C',
  };
  const raw = encodeV2('host_propose', proposeFields);
  const decoded = decodeV2(raw, {fast: false});
  assert.equal(decoded.ok, true, JSON.stringify(decoded));
  assert.equal(decoded.frame.op, 'host_propose');
  assert.equal(decoded.fast, false);
  assert.equal(decoded.frame.switchId, 'sw-1');
  // Неверный lane: host-команды только reliable.
  assert.equal(decodeV2(raw, {fast: true}).code, 'INVALID_ARGUMENT');
  assert.equal(validateV2Frame({...decoded.frame, extra: 1}, {fast: false}).detail, 'FIELD');
  assert.equal(validateV2Frame({...decoded.frame, fromHostId: 'A', toHostId: 'A'}, {fast: false}).detail, 'HOST_SWITCH_SAME');
  const confirmBase = {
    v: 2, op: 'host_confirm', sessionId: 'sess-v', hostEpoch: 1, switchId: 'sw-1',
    participantId: 'C', fromHostId: 'A', toHostId: 'B',
  };
  assert.equal(validateV2Frame(confirmBase, {fast: false}).detail, 'HOST_SWITCH_PARTICIPANT');
  assert.equal(validateV2Frame({...confirmBase, participantId: 'B'}, {fast: false}).ok, true);
  const confirmOk = encodeV2('host_confirm', {
    sessionId: 'sess-v', hostEpoch: 1, switchId: 'sw-1', participantId: 'B', fromHostId: 'A', toHostId: 'B',
  });
  assert.equal(decodeV2(confirmOk, {fast: false}).ok, true);
  const fenceBad = {
    v: 2, op: 'host_fence', sessionId: 'sess-v', hostEpoch: 1, switchId: 'sw-1',
    fromHostId: 'A', toHostId: 'B', nextEpoch: 3,
  };
  assert.equal(validateV2Frame(fenceBad, {fast: false}).detail, 'NEXT_EPOCH');
  assert.equal(validateV2Frame({...fenceBad, nextEpoch: 2}, {fast: false}).ok, true);
  const abortBad = {
    v: 2, op: 'host_abort', sessionId: 'sess-v', hostEpoch: 1, switchId: 'sw-1',
    fromHostId: 'A', toHostId: 'B', by: 'C', reason: 'HOST_SWITCH', nextEpoch: 2,
  };
  assert.equal(validateV2Frame(abortBad, {fast: false}).detail, 'HOST_ABORT_BY');
  assert.equal(validateV2Frame({...abortBad, by: 'A', reason: 'NOT_A_REASON'}, {fast: false}).detail, 'REASON');
  assert.equal(validateV2Frame({...abortBad, by: 'A'}, {fast: false}).ok, true);
  const activateBad = {
    v: 2, op: 'host_activate', sessionId: 'sess-v', hostEpoch: 2, switchId: 'sw-1', hostId: 'bad id',
  };
  assert.equal(validateV2Frame(activateBad, {fast: false}).detail, 'HOST_SWITCH_FIELD');
  assert.equal(validateV2Frame({
    v: 1, op: 'host_propose', sessionId: 'sess-v', hostEpoch: 1, switchId: 'sw-1',
    fromHostId: 'A', toHostId: 'B', proposedBy: 'C',
  }, {fast: false}).code, 'UNSUPPORTED');

  // Legacy v1 не читает v2 host-switch кадры; v2 не читает v1 и не даёт fallback.
  assert.equal(decodeLegacyV1(raw, false), null);
  const v1Offer = encodeLegacyV1('offer', '00000000-0000-4000-8000-000000000001', {mode: 'pad', slot: 1});
  const v1Decoded = decodeV2(v1Offer, {fast: false});
  assert.equal(v1Decoded.ok, false);
  assert.equal(v1Decoded.code, 'UNSUPPORTED');
  assert.equal(v1Decoded.detail, 'UNSUPPORTED_VERSION');

  // v1/legacy клиент не получает v2 grant; host-switch кадры до negotiate отвергнуты.
  const host = new TransportV2Endpoint({role: 'host', sessionId: 'sess-v', hostEpoch: 1});
  host.authenticate({peerId: 'guest', routeKey: 'r1', channelId: 'c1'});
  const legacyHello = JSON.stringify({
    v: 1, op: 'hello', sessionId: 'sess-v', hostEpoch: 1, supported: [1], nonce: 'n-legacy',
  });
  const legacyRes = host.receive(legacyHello, {fast: false, peerId: 'guest', routeKey: 'r1', channelId: 'c1'});
  assert.equal(legacyRes.ok, false);
  assert.equal(legacyRes.code, 'UNSUPPORTED');
  assert.equal(legacyRes.detail, 'UNSUPPORTED_VERSION');
  assert.equal(host.negotiated, null);
  const v2HelloBad = encodeV2('hello', {sessionId: 'sess-v', hostEpoch: 1, supported: [1], nonce: 'n2'});
  const badNeg = host.receive(v2HelloBad, {fast: false, peerId: 'guest', routeKey: 'r1', channelId: 'c1'});
  assert.equal(badNeg.ok, false);
  assert.equal(badNeg.code, 'UNSUPPORTED');
  assert.equal(badNeg.detail, 'UNSUPPORTED_VERSION');
  const hostProposeEarly = host.receive(raw, {fast: false, peerId: 'guest', routeKey: 'r1', channelId: 'c1'});
  assert.equal(hostProposeEarly.ok, false);
  assert.equal(hostProposeEarly.code, 'NOT_AUTHORIZED');
  assert.equal(hostProposeEarly.detail, 'NOT_NEGOTIATED');
  // Направления: host_fence/host_activate нельзя принять/отправить с host-role как guest.
  const hostFenceRaw = encodeV2('host_fence', {
    sessionId: 'sess-v', hostEpoch: 1, switchId: 'sw-1', fromHostId: 'A', toHostId: 'B', nextEpoch: 2,
  });
  const guestEp = new TransportV2Endpoint({role: 'guest', sessionId: 'sess-v', hostEpoch: 1});
  guestEp.authenticate({peerId: 'host', routeKey: 'r1', channelId: 'c1'});
  const guestFence = guestEp.send('host_fence', {
    switchId: 'sw-1', fromHostId: 'A', toHostId: 'B', nextEpoch: 2,
  });
  assert.equal(guestFence.ok, false);
  assert.equal(guestFence.code, 'NOT_AUTHORIZED');
  assert.equal(guestFence.detail, 'NOT_NEGOTIATED');
  // После handshake host_fence от guest-role отвергается направлением.
  const guestHello = encodeV2('hello', {sessionId: 'sess-v', hostEpoch: 1, supported: [2], nonce: 'g1'});
  const hostWelcome = host.receive(guestHello, {fast: false, peerId: 'guest', routeKey: 'r1', channelId: 'c1'});
  assert.equal(hostWelcome.ok, true, JSON.stringify(hostWelcome));
  const welcomePacket = hostWelcome.welcome;
  // guestEp не привязан к welcome этого host; проверим host_fence на отдельной
  // паре host/guest с завершённым hello/welcome и полученным propose.
  const h2 = new TransportV2Endpoint({role: 'host', sessionId: 'sess-w', hostEpoch: 1});
  const g2 = new TransportV2Endpoint({role: 'guest', sessionId: 'sess-w', hostEpoch: 1});
  h2.authenticate({peerId: 'g', routeKey: 'r', channelId: 'c'});
  g2.authenticate({peerId: 'h', routeKey: 'r', channelId: 'c'});
  const hello2 = g2.startHello();
  const hhello2 = h2.receive(hello2.packet.raw, {fast: false, peerId: 'g', routeKey: 'r', channelId: 'c'});
  assert.equal(hhello2.ok, true, JSON.stringify(hhello2));
  const welcome2 = h2.send('welcome', {negotiated: PROTOCOL_VERSION, nonce: hello2.frame.nonce});
  assert.equal(welcome2.ok, true, JSON.stringify(welcome2));
  const guestWelcome2 = g2.receive(welcome2.packet.raw, {fast: false, peerId: 'h', routeKey: 'r', channelId: 'c'});
  assert.equal(guestWelcome2.ok, true, JSON.stringify(guestWelcome2));
  const fenceNoSwitch = h2.send('host_fence', {
    switchId: 'sw-9', fromHostId: 'h', toHostId: 'g', nextEpoch: 2,
  });
  assert.equal(fenceNoSwitch.ok, false);
  assert.equal(fenceNoSwitch.code, 'INVALID_STATE');
  assert.equal(fenceNoSwitch.detail, 'SWITCH_STATE');
  const rawFence = encodeV2('host_fence', {
    sessionId: 'sess-w', hostEpoch: 1, switchId: 'sw-9', fromHostId: 'h', toHostId: 'g', nextEpoch: 2,
  });
  const wrongDir = h2.receive(rawFence, {fast: false, peerId: 'g', routeKey: 'r', channelId: 'c'});
  assert.equal(wrongDir.ok, false);
  assert.equal(wrongDir.code, 'NOT_AUTHORIZED');
  assert.equal(wrongDir.detail, 'DIRECTION');
  assert.ok(welcomePacket);
  assert.ok(hostFenceRaw.length > 0);
});

test('H01 v2: A->B->C->A поверх TransportV2Host + mock DeviceHost — старая эпоха не применяет ввод, устройства уничтожены, новые grant-ы после consent', () => {
  const world = makeWireWorld({sessionId: 'sess-w-h01', activeLeaseMs: 5000, switchTimeoutMs: 2000});
  const roomRef = world.coordinator.session.roomRef;
  const participants = world.coordinator.session.snapshot().participants;
  let mesh = makeMesh(world, 'A', ['B', 'C']);
  mesh.connections.get('C').grant({slot: 2, type: 'pad'});
  mesh.connections.get('C').sample(pad({0: 1}));
  assert.equal(world.backend.applied.length, 1);
  let oldDevice = world.coordinator.devices.list()[0];
  assert.equal(world.backend.peer.stats().created, 1);
  assert.equal(world.backend.peer.stats().destroyed, 0);

  const steps = [
    {next: 'B', proposer: 'C', target: {id: 'game-b'}, grantGuest: 'A', grantSlot: 1},
    {next: 'C', proposer: 'A', target: {id: 'game-c'}, grantGuest: 'B', grantSlot: 3},
    {next: 'A', proposer: 'B', target: {id: 'game-a'}, grantGuest: 'C', grantSlot: 2},
  ];
  let appliedBefore = world.backend.applied.length;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const switched = meshSwitch(world, mesh, {
      nextHostId: step.next, proposer: step.proposer, target: step.target,
    });
    assert.equal(world.backend.peer.stats().destroyed, i + 1);
    assert.equal(world.backend.peer.devices.has(oldDevice.backendHandle), false);
    mesh = switched.newMesh;
    assert.equal(world.coordinator.session.hostId, step.next);
    assert.equal(world.coordinator.session.hostEpoch, i + 2);
    const conn = mesh.connections.get(step.grantGuest);
    assert.ok(conn, `connection to ${step.grantGuest}`);
    conn.grant({slot: step.grantSlot, type: 'pad'});
    conn.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, appliedBefore + 1);
    appliedBefore += 1;
    const device = world.coordinator.devices.list()[0];
    assert.notEqual(device.deviceId, oldDevice.deviceId);
    assert.notEqual(device.backendHandle, oldDevice.backendHandle);
    assert.equal(device.ownerEpoch, i + 2);
    assert.equal(world.backend.peer.stats().created, i + 2);
    assert.equal(world.backend.peer.stats().destroyed, i + 1);
    oldDevice = device;
  }
  assert.equal(world.coordinator.session.hostId, 'A');
  assert.equal(world.coordinator.session.hostEpoch, 4);
  assert.equal(world.coordinator.session.roomRef, roomRef);
  assert.deepEqual(world.coordinator.session.snapshot().participants, participants);
  assert.ok(world.events.some(e => e.type === 'transport.host_switch.proposed' && e.reason === 'HOST_SWITCH'));
  assert.ok(world.events.some(e => e.type === 'transport.host_switch.fenced' && e.reason === 'HOST_SWITCH'));
  assert.ok(world.events.some(e => e.type === 'transport.host_switch.completed' && e.reason === 'HOST_SWITCH'));
  assert.ok(world.events.some(e => e.type === 'device.destroyed' && e.reason === 'HOST_SWITCH'));
  assertNormalizedEvents(world.events);
  const closed = mesh.connections.values().next().value.host.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(world.coordinator.session.lifecycle, 'Closed');
  assert.equal(world.coordinator.devices.list().length, 0);
  assert.equal(world.backend.peer.stats().created, 4);
  assert.equal(world.backend.peer.stats().destroyed, 4);
  assertNormalizedEvents(world.events);
});

test('H02 v2: 20 последовательных смен GameHost на fake transport — без double-host/stale/утечек, старые epoch/grant отвергнуты', () => {
  const world = makeWireWorld({sessionId: 'sess-w-h02', activeLeaseMs: 5000, switchTimeoutMs: 1000});
  const hosts = ['A', 'B', 'C'];
  const guestsByHost = {A: ['B', 'C'], B: ['A', 'C'], C: ['A', 'B']};
  let mesh = makeMesh(world, 'A', ['B', 'C']);
  let host = 'A';
  let createdSeen = 0;
  let destroyedSeen = 0;
  for (let i = 0; i < 20; i++) {
    const nextHost = hosts[(hosts.indexOf(host) + 1) % 3];
    const guests = guestsByHost[host];
    const victim = guests[i % 2];
    const conn = mesh.connections.get(victim);
    conn.grant({slot: 1 + (i % 3), type: 'pad'});
    conn.sample(pad({0: 1}));
    createdSeen += 1;
    assert.equal(world.backend.peer.stats().created, createdSeen, `created ${i}`);
    assert.equal(world.backend.peer.stats().destroyed, destroyedSeen, `destroyed before ${i}`);
    const oldHandle = world.coordinator.devices.list()[0].backendHandle;
    const proposer = guests.find(g => g !== nextHost) || host;
    const switched = meshSwitch(world, mesh, {
      nextHostId: nextHost, proposer, target: {id: `game-${i + 1}`},
    });
    destroyedSeen += 1;
    assert.equal(world.backend.peer.stats().destroyed, destroyedSeen, `destroyed after ${i}`);
    assert.equal(world.backend.peer.stats().created, createdSeen, `created unchanged ${i}`);
    assert.equal(world.backend.peer.devices.has(oldHandle), false);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.slots.occupancy(), 0);
    assert.equal(world.coordinator.session.hostId, nextHost);
    assert.equal(world.coordinator.session.hostEpoch, i + 2);
    // Старый endpoint не может применить ввод или продолжить старую эпоху.
    assert.equal(conn.guest.sample(pad({0: 1})).ok, false);
    const oldFrame = conn.guest.send('host_confirm', {
      switchId: 'sw-old', participantId: victim, fromHostId: host, toHostId: nextHost,
    });
    assert.equal(oldFrame.ok, false);
    assert.equal(conn.guest.stats().pendingEdges, 0);
    mesh = switched.newMesh;
    host = nextHost;
    assert.equal(mesh.connections.size, 2);
    for (const c of mesh.connections.values()) {
      assert.equal(c.host.endpoint.hostEpoch, i + 2);
      assert.equal(c.guest.hostEpoch, i + 2);
      assert.equal(c.guest.stats().pendingEdges, 0);
    }
    assert.ok(world.coordinator.grants.history.length <= 64);
    assert.ok(world.coordinator.devices.archive.length <= 64);
  }
  assert.equal(world.coordinator.session.hostId, 'C');
  assert.equal(world.coordinator.session.hostEpoch, 21);
  assert.equal(createdSeen, 20);
  assert.equal(destroyedSeen, 20);
  const currentConn = mesh.connections.values().next().value;
  const closed = currentConn.host.close();
  assert.equal(closed.ok, true, JSON.stringify(closed));
  assert.equal(world.coordinator.session.lifecycle, 'Closed');
  assert.equal(world.backend.peer.stats().created, 20);
  assert.equal(world.backend.peer.stats().destroyed, 20);
  assert.equal(world.coordinator.grants.liveCount(), 0);
  assert.equal(world.coordinator.devices.list().length, 0);
  assertNormalizedEvents(world.events);
});

test('H03 v2: timeout/отключение старого и нового хоста mid-switch → host_abort/safe pause, старые epoch/права отвергнуты, повторный вход только с consent', () => {
  // A) Таймаут до fence: endpoint host-switch expiry + coordinator abort.
  {
    const world = makeWireWorld({sessionId: 'sess-w-timeout', activeLeaseMs: 5000, switchTimeoutMs: 1000});
    const mesh = makeMesh(world, 'A', ['B', 'C']);
    const connB = mesh.connections.get('B');
    const connC = mesh.connections.get('C');
    connC.grant({slot: 2, type: 'pad'});
    connC.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, 1);
    const oldHandle = world.coordinator.devices.list()[0].backendHandle;
    const proposed = connB.host.proposeHostSwitch({participantId: 'C', newHostId: 'B'});
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    deliverSwitchPackets(mesh, proposed.outbox, connB);
    assert.equal(connB.host.endpoint.hostSwitch.phase, 'proposed');
    world.clock.advance(1000);
    const polled = connB.host.poll();
    assert.equal(polled.ok, true, JSON.stringify(polled));
    assert.equal(polled.expired, true);
    assert.equal(polled.watchdog.action, 'host-switch-expired');
    assert.equal(polled.report.sessionAborted, true);
    assert.ok(polled.outbox.some(p => p.op === 'host_abort'), 'host_abort emitted');
    deliverSwitchPackets(mesh, polled.outbox, connB);
    for (const c of mesh.connections.values()) {
      assert.equal(c.guest.hostEpoch, 2);
      assert.equal(c.guest.negotiated, null);
    }
    const syncC = connC.host.poll();
    assert.equal(syncC.ok, true, JSON.stringify(syncC));
    assert.equal(connC.host.endpoint.hostEpoch, 2);
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(world.coordinator.session.hostId, 'A');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.session.snapshot().pauseReason, 'HOST_SWITCH');
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.backend.peer.devices.has(oldHandle), false);
    assert.equal(world.backend.peer.stats().destroyed, 1);
    const staleOld = connB.host.receive(oldEpochStateRaw(world, 1, 'g-old'), connB.hostCtx(true));
    assert.equal(staleOld.ok, false);
    assert.equal(staleOld.code, 'STALE_EPOCH');
    assert.equal(connB.guest.sample(pad({0: 1})).ok, false);
    assert.equal(world.coordinator.resumeSessionInput({
      participantId: 'A', target: {id: 'game-2'}, consent: false,
    }).code, 'CONSENT_REQUIRED');
    assert.equal(world.coordinator.resumeSessionInput({
      participantId: 'B', target: {id: 'game-2'}, consent: true,
    }).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.resumeSessionInput({
      participantId: 'A', target: {id: 'game-2'}, consent: true,
    }).ok, true);
    const mesh2 = makeMesh(world, 'A', ['B', 'C']);
    const conn2 = mesh2.connections.get('C');
    const g2 = conn2.grant({slot: 2, type: 'pad'});
    conn2.sample(pad({0: 1}));
    assert.ok(g2.generation > 0);
    assert.equal(world.backend.applied.length, 2);
    assert.equal(world.backend.peer.stats().created, 2);
    assert.equal(world.backend.peer.stats().destroyed, 1);
    assert.equal(world.coordinator.devices.list()[0].ownerEpoch, 2);
    assert.equal(world.coordinator.acceptGrant({
      participantId: 'C', grantId: 'old-grant', generation: 1,
    }).code, 'STALE_GENERATION');
    assertNormalizedEvents(world.events);
  }

  // B) Отключение старого хоста mid-switch до fence: host_abort + safe pause.
  {
    const world = makeWireWorld({sessionId: 'sess-w-disc', activeLeaseMs: 5000, switchTimeoutMs: 1000});
    const mesh = makeMesh(world, 'A', ['B', 'C']);
    const connB = mesh.connections.get('B');
    const connC = mesh.connections.get('C');
    connC.grant({slot: 2, type: 'pad'});
    connC.sample(pad({0: 1}));
    const oldHandle = world.coordinator.devices.list()[0].backendHandle;
    const proposed = connB.host.proposeHostSwitch({participantId: 'C', newHostId: 'B'});
    assert.equal(proposed.ok, true, JSON.stringify(proposed));
    deliverSwitchPackets(mesh, proposed.outbox, connB);
    const dropped = connB.host.disconnectParticipant({participantId: 'A', reason: 'HOST_SWITCH', epoch: 1});
    assert.equal(dropped.ok, true, JSON.stringify(dropped));
    assert.equal(dropped.changed, true);
    assert.equal(dropped.aborted, true);
    assert.ok(dropped.outbox.some(p => p.op === 'host_abort'));
    deliverSwitchPackets(mesh, dropped.outbox, connB);
    for (const c of mesh.connections.values()) {
      assert.equal(c.guest.hostEpoch, 2);
      assert.equal(c.guest.negotiated, null);
    }
    const syncC = connC.host.poll();
    assert.equal(syncC.ok, true, JSON.stringify(syncC));
    assert.equal(connC.host.endpoint.hostEpoch, 2);
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(world.coordinator.session.hostId, 'A');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.backend.peer.devices.has(oldHandle), false);
    const staleDrop = connB.host.disconnectParticipant({participantId: 'A', epoch: 1});
    assert.equal(staleDrop.ok, false);
    assert.equal(staleDrop.code, 'STALE_EPOCH');
    const staleOld = connB.host.receive(oldEpochStateRaw(world, 1, 'g-old'), connB.hostCtx(true));
    assert.equal(staleOld.code, 'STALE_EPOCH');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.resumeSessionInput({
      participantId: 'A', target: {id: 'game-2'}, consent: false,
    }).code, 'CONSENT_REQUIRED');
    assert.equal(world.coordinator.resumeSessionInput({
      participantId: 'B', target: {id: 'game-2'}, consent: true,
    }).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.resumeSessionInput({
      participantId: 'A', target: {id: 'game-2'}, consent: true,
    }).ok, true);
    const mesh2 = makeMesh(world, 'A', ['B', 'C']);
    const conn2 = mesh2.connections.get('C');
    conn2.grant({slot: 2, type: 'pad'});
    conn2.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, 2);
    assert.equal(world.backend.peer.stats().created, 2);
    assert.equal(world.backend.peer.stats().destroyed, 1);
    assertNormalizedEvents(world.events);
  }

  // C) Отключение нового хоста после fence: safe pause, старый хост не возвращается.
  {
    const world = makeWireWorld({sessionId: 'sess-w-disc2', activeLeaseMs: 5000, switchTimeoutMs: 1000});
    const mesh = makeMesh(world, 'A', ['B', 'C']);
    const connB = mesh.connections.get('B');
    const connC = mesh.connections.get('C');
    connC.grant({slot: 2, type: 'pad'});
    connC.sample(pad({0: 1}));
    const proposed = connB.host.proposeHostSwitch({participantId: 'C', newHostId: 'B'});
    assert.equal(proposed.ok, true);
    deliverSwitchPackets(mesh, proposed.outbox, connB);
    const switchId = proposed.switch.switchId || proposed.switch.id;
    const confirmNew = connB.guest.send('host_confirm', {
      switchId, participantId: 'B', fromHostId: 'A', toHostId: 'B',
    });
    assert.equal(confirmNew.ok, true, JSON.stringify(confirmNew));
    const gotConfirm = connB.host.receive(confirmNew.packet.raw, connB.hostCtx(false));
    assert.equal(gotConfirm.ok, true, JSON.stringify(gotConfirm));
    for (const [guestId, c] of mesh.connections) {
      if (guestId === 'B') continue;
      const r = c.guest.receive(confirmNew.packet.raw, c.guestCtx(false));
      assert.equal(r.ok, true, JSON.stringify(r));
    }
    const confirmed = connB.host.confirmHostSwitch({participantId: 'A'});
    assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
    const fencePackets = [...confirmed.outbox];
    const pollC = connC.host.poll();
    assert.equal(pollC.ok, true, JSON.stringify(pollC));
    deliverSwitchPackets(mesh, fencePackets, connB);
    assert.equal(world.coordinator.session.hostId, 'B');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
    // Новый хост B поднимает bridge-и в epoch 2; до consent target он отключается.
    const newMesh = makeMesh(world, 'B', ['A', 'C']);
    const connBC = newMesh.connections.get('C');
    const dropped = connBC.host.disconnectParticipant({participantId: 'B', reason: 'HOST_SWITCH', epoch: 2});
    assert.equal(dropped.ok, true, JSON.stringify(dropped));
    assert.equal(dropped.aborted, true);
    assert.equal(dropped.fenced, true);
    assert.ok(dropped.outbox.some(p => p.op === 'host_abort'));
    deliverSwitchPackets(newMesh, dropped.outbox, connBC);
    for (const c of newMesh.connections.values()) {
      assert.equal(c.guest.hostEpoch, 2);
      assert.equal(c.guest.hostSwitch.phase, 'aborted');
    }
    assert.equal(world.coordinator.session.lifecycle, 'Active');
    assert.equal(world.coordinator.session.hostId, 'B');
    assert.equal(world.coordinator.session.hostEpoch, 2);
    assert.equal(world.coordinator.session.snapshot().inputPaused, true);
    assert.equal(world.coordinator.session.snapshot().gameTarget, null);
    assert.equal(world.coordinator.grants.liveCount(), 0);
    assert.equal(world.coordinator.devices.list().length, 0);
    assert.equal(world.coordinator.resumeSessionInput({
      participantId: 'A', target: {id: 'game-a'}, consent: true,
    }).code, 'NOT_AUTHORIZED');
    assert.equal(world.coordinator.resumeSessionInput({
      participantId: 'B', target: {id: 'game-b'}, consent: true,
    }).ok, true);
    const conn2 = newMesh.connections.get('C');
    conn2.grant({slot: 2, type: 'pad'});
    conn2.sample(pad({0: 1}));
    assert.equal(world.backend.applied.length, 2);
    assert.equal(world.backend.peer.stats().created, 2);
    assert.equal(world.backend.peer.stats().destroyed, 1);
    assertNormalizedEvents(world.events);
  }
});

test('GameHostAuth + TransportV2Host: offer/input только по привязанному маршруту; отзыв и смена epoch требуют новой привязки', () => {
  const world = makeWireWorld({sessionId: 'sess-auth-wire', activeLeaseMs: 5000, switchTimeoutMs: 1000});
  const authEvents = [];
  const gameAuth = new GameHostAuth({
    sessionId: 'sess-auth-wire', now: () => world.clock.now(), onEvent: e => authEvents.push(e),
  });
  let mesh = makeMesh(world, 'A', ['B', 'C'], {gameAuth});
  const connC = mesh.connections.get('C');
  assert.equal(gameAuth.hostId, 'A');
  assert.equal(gameAuth.hostEpoch, 1);
  assert.equal(gameAuth.snapshot().routes.length, 2);
  connC.grant({slot: 2, type: 'pad'});
  connC.sample(pad({0: 1}));
  assert.equal(world.backend.applied.length, 1);

  // Отзыв маршрута: ввод больше не применяется, grant отзывается/нейтрализуется.
  assert.equal(gameAuth.revokeRoute('C', 'ICE_DISCONNECTED').revoked, true);
  const s = connC.guest.sample(pad({1: 1}));
  assert.equal(s.ok, true);
  const statePacket = s.packets.find(p => p.op === 'edge') || s.packets[0];
  const rejected = connC.host.receive(statePacket.raw, connC.hostCtx(statePacket.fast === true));
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'NOT_AUTHORIZED');
  connC.deliverOutbox(rejected, {allowFail: true});
  assert.equal(world.backend.applied.length, 1, 'revoked route input not applied');
  assert.equal(world.coordinator.grants.liveCount(), 0);
  assert.equal(world.coordinator.devices.list()[0].state, 'ConnectedNeutral');
  // Без маршрута новый offer запрещён; после явной привязки — снова разрешён.
  const deniedOffer = connC.host.offer({participantId: 'C', slot: 2, type: 'pad'});
  assert.equal(deniedOffer.ok, false);
  assert.equal(deniedOffer.code, 'NOT_AUTHORIZED');
  const rebound = gameAuth.bindParticipant({
    participantId: 'C', peerId: 'C', routeKey: connC.routeKey, channelId: connC.channelId,
    deviceId: 'dev-C', identityId: 'person-C', epoch: 1,
  });
  assert.equal(rebound.ok, true, JSON.stringify(rebound));
  const offered = connC.host.offer({participantId: 'C', slot: 2, type: 'pad'});
  assert.equal(offered.ok, true, JSON.stringify(offered));
  connC.deliverOutbox(offered);
  const accept = connC.guest.sendAccept();
  const accepted = connC.host.receive(accept.packet.raw, connC.hostCtx(false));
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  connC.deliverOutbox(accepted);
  connC.sample(pad({0: 1}));
  assert.equal(world.backend.applied.length, 2);

  // Смена GameHost фехтует маршруты GameHostAuth; старые/непривязанные отвергаются.
  const switched = meshSwitch(world, mesh, {nextHostId: 'B', proposer: 'C', target: {id: 'game-b'}});
  const synced = gameAuth.syncSession(world.coordinator.session);
  assert.equal(synced.ok, true, JSON.stringify(synced));
  assert.equal(gameAuth.hostEpoch, 2);
  assert.equal(gameAuth.hostId, 'B');
  assert.equal(gameAuth.snapshot().routes.length, 0);
  assert.equal(gameAuth.authorizeRoute({
    fromParticipantId: 'C', toParticipantId: 'B', peerId: 'C', routeKey: connC.routeKey,
    channelId: connC.channelId, deviceId: 'dev-C', identityId: 'person-C', epoch: 1,
    sessionId: 'sess-auth-wire',
  }).code, 'STALE_EPOCH');
  // Новый хост B: bridge с gameAuth, но endpoint аутентифицирован без bindParticipant.
  const unbound = new TransportV2Host({
    coordinator: world.coordinator, now: () => world.clock.now(),
    onEvent: e => world.events.push(e), gameAuth,
  });
  const routeKey = 'r2-B-A';
  const channelId = 'c2-B-A';
  assert.equal(unbound.endpoint.authenticate({peerId: 'A', routeKey, channelId}).ok, true);
  const guestA = new TransportV2Endpoint({
    role: 'guest', sessionId: 'sess-auth-wire', hostEpoch: 2, now: () => world.clock.now(),
    onEvent: e => world.events.push(e), leaseMs: 5000, switchTimeoutMs: 1000,
  });
  assert.equal(guestA.authenticate({peerId: 'B', routeKey, channelId}).ok, true);
  const ctxA = fast => ({fast: fast === true, peerId: 'B', routeKey, channelId});
  const hostCtxA = fast => ({fast: fast === true, peerId: 'A', routeKey, channelId});
  const helloA = guestA.startHello();
  const hWelcome = unbound.receive(helloA.packet.raw, hostCtxA(false));
  assert.equal(hWelcome.ok, true, JSON.stringify(hWelcome));
  for (const p of hWelcome.outbox) assert.equal(guestA.receive(p.raw, ctxA(p.fast === true)).ok, true);
  const noRoute = unbound.offer({participantId: 'A', slot: 1, type: 'pad'});
  assert.equal(noRoute.ok, false);
  assert.equal(noRoute.code, 'NOT_AUTHORIZED');
  // Явная привязка маршрута в epoch 2 открывает offer.
  const bound = unbound.authenticatePeer({
    participantId: 'A', peerId: 'A', routeKey, channelId,
    deviceId: 'dev-A', identityId: 'person-A',
  });
  assert.equal(bound.ok, true, JSON.stringify(bound));
  const offerBound = unbound.offer({participantId: 'A', slot: 1, type: 'pad'});
  assert.equal(offerBound.ok, true, JSON.stringify(offerBound));
  assert.ok(switched.newMesh);
  assertNormalizedEvents(world.events);
  assertNormalizedEvents(authEvents);
  // Auth-события не содержат сырого ввода/снимков.
  assert.equal(JSON.stringify(authEvents).includes('"snapshot"'), false);
});

test('v2: guest инициирует host_propose по wire; abort до fence → host_abort/safe pause; старые epoch/grant отвергнуты', () => {
  const world = makeWireWorld({sessionId: 'sess-guest-propose', activeLeaseMs: 5000, switchTimeoutMs: 1000});
  const mesh = makeMesh(world, 'A', ['B', 'C']);
  const connC = mesh.connections.get('C');
  connC.grant({slot: 2, type: 'pad'});
  connC.sample(pad({0: 1}));
  assert.equal(world.backend.applied.length, 1);
  const oldHandle = world.coordinator.devices.list()[0].backendHandle;
  // Гость C (не хост) предлагает B как нового GameHost; кадр идёт на bridge A.
  const proposeFrame = connC.guest.send('host_propose', {
    switchId: 'sw-guest-1', fromHostId: 'A', toHostId: 'B', proposedBy: 'C',
  });
  assert.equal(proposeFrame.ok, true, JSON.stringify(proposeFrame));
  assert.equal(proposeFrame.packet.op, 'host_propose');
  const gotPropose = connC.host.receive(proposeFrame.packet.raw, connC.hostCtx(false));
  assert.equal(gotPropose.ok, true, JSON.stringify(gotPropose));
  assert.equal(world.coordinator.session.lifecycle, 'SwitchingHost');
  assert.equal(world.coordinator.session.hostId, 'A');
  assert.equal(connC.host.endpoint.hostSwitch.phase, 'proposed');
  // Повторный/старый propose с тем же switchId отвергается (replay/switch state).
  const replay = connC.host.receive(proposeFrame.packet.raw, connC.hostCtx(false));
  assert.equal(replay.ok, false);
  assert.equal(replay.code, 'CONFLICT');
  // Отмена до fence: abortHostSwitch → stop старой эпохи + host_abort, epoch 2, pause.
  const aborted = connC.host.abortHostSwitch({reason: 'HOST_SWITCH'});
  assert.equal(aborted.ok, true, JSON.stringify(aborted));
  assert.equal(aborted.aborted, true);
  assert.ok(aborted.outbox.some(p => p.op === 'host_abort'));
  deliverSwitchPackets(mesh, aborted.outbox, connC);
  assert.equal(world.coordinator.session.lifecycle, 'Active');
  assert.equal(world.coordinator.session.hostId, 'A');
  assert.equal(world.coordinator.session.hostEpoch, 2);
  assert.equal(world.coordinator.session.snapshot().inputPaused, true);
  assert.equal(world.coordinator.session.snapshot().pauseReason, 'HOST_SWITCH');
  assert.equal(world.coordinator.grants.liveCount(), 0);
  assert.equal(world.coordinator.devices.list().length, 0);
  assert.equal(world.backend.peer.devices.has(oldHandle), false);
  for (const c of mesh.connections.values()) {
    assert.equal(c.guest.hostEpoch, 2);
    assert.equal(c.guest.negotiated, null);
    assert.equal(c.guest.stats().pendingEdges, 0);
  }
  assert.equal(connC.host.receive(oldEpochStateRaw(world, 1, 'g-old'), connC.hostCtx(true)).code, 'STALE_EPOCH');
  assert.equal(world.coordinator.resumeSessionInput({
    participantId: 'A', target: {id: 'game-a2'}, consent: false,
  }).code, 'CONSENT_REQUIRED');
  assert.equal(world.coordinator.resumeSessionInput({
    participantId: 'A', target: {id: 'game-a2'}, consent: true,
  }).ok, true);
  const mesh2 = makeMesh(world, 'A', ['B', 'C']);
  const conn2 = mesh2.connections.get('C');
  conn2.grant({slot: 2, type: 'pad'});
  conn2.sample(pad({0: 1}));
  assert.equal(world.backend.applied.length, 2);
  assert.equal(world.coordinator.devices.list()[0].ownerEpoch, 2);
  assertNormalizedEvents(world.events);
});

