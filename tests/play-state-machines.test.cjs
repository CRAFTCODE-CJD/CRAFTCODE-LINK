'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  REASON_CODES, ERROR_CODES, normalizeReason, ManualClock,
  GameSession, GrantManager, TurnManager, DeviceManager, MockDeviceBackend,
  SlotTable, PlayCoordinator,
  legacyModeDevices, legacyPhaseToState, legacyReasonToModel, fromLegacyPeer, fromLegacySnapshot,
  DEVICE_STATES, GRANT_STATES, TURN_STATES, GAME_SESSION_STATES, neutralSnapshot,
} = require('../src/play/model/index.cjs');
const {REASON_CODES: SCHEMA_REASON_CODES} = require('../src/diag/schema.cjs');

test('RP-01B: reason codes совпадают с RP-00 diagnostics schema, неизвестное -> UNKNOWN, хук не ломает поток', () => {
  assert.deepEqual(REASON_CODES, SCHEMA_REASON_CODES);
  assert.equal(normalizeReason('OFFER_EXPIRED'), 'OFFER_EXPIRED');
  assert.equal(normalizeReason('TURN_EXPIRED'), 'TURN_EXPIRED');
  assert.equal(normalizeReason('USER_REVOKE'), 'USER_REVOKE');
  assert.equal(normalizeReason('HOST_SWITCH'), 'HOST_SWITCH');
  assert.equal(normalizeReason('STALE_GENERATION'), 'STALE_GENERATION');
  assert.equal(normalizeReason('SESSION_CLOSED'), 'SESSION_CLOSED');
  assert.equal(normalizeReason('not-a-reason'), 'UNKNOWN');
  assert.equal(normalizeReason(undefined), 'UNKNOWN');
  for (const code of ['NO_SLOT', 'INVALID_STATE', 'UNSUPPORTED', 'STALE_GENERATION', 'STALE_EPOCH', 'STALE_SESSION', 'CONFLICT', 'NOT_AUTHORIZED', 'TURN_REQUIRED', 'EXPIRED', 'FAILED', 'BACKEND_ERROR']) {
    assert.ok(ERROR_CODES.includes(code), code);
  }
  assert.deepEqual(GAME_SESSION_STATES, ['Idle', 'Preparing', 'Active', 'SwitchingHost', 'Closing', 'Closed']);
  assert.deepEqual(GRANT_STATES, ['None', 'Offered', 'Accepted', 'Active', 'Paused', 'Revoked', 'Expired']);
  assert.deepEqual(TURN_STATES, ['NoTurn', 'Assigned', 'Running', 'Expired', 'Returned']);
  assert.deepEqual(DEVICE_STATES, ['Absent', 'Creating', 'ConnectedNeutral', 'ConnectedActive', 'Destroying', 'Failed']);

  // Throwing diagnostics hook never breaks a transition or input path.
  const clock = new ManualClock(0);
  let n = 0;
  const model = new PlayCoordinator({
    sessionId: 's-hook', now: () => clock.now(), idFactory: () => ++n,
    onEvent: () => { throw new Error('hook failure'); },
  });
  assert.equal(model.prepareSession({roomRef: 'room-1', hostId: 'A', participants: ['A', 'B']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'g1'}, consent: true}).ok, true);
  const offer = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(offer.ok, true);
  assert.equal(model.acceptGrant({participantId: 'B', grantId: offer.grant.grantId, generation: offer.grant.generation}).ok, true);
  assert.equal(model.applyInput({
    participantId: 'B', epoch: 1, grantId: offer.grant.grantId,
    generation: offer.grant.generation, round: 0, seq: 1, report: {mask: 0},
  }).ok, true);
});

test('GameSession: Idle->Preparing->Active->Closing->Closed, consent и target fencing', () => {
  const clock = new ManualClock(10);
  const events = [];
  let n = 0;
  const session = new GameSession({
    sessionId: 'sess-gs', now: () => clock.now(), onEvent: e => events.push(e),
    idFactory: () => `sw${++n}`, switchTimeoutMs: 1000,
  });
  assert.equal(session.getState(), 'Idle');
  assert.equal(session.activate({target: {id: 'g'}, consent: true}).code, 'INVALID_STATE');
  assert.equal(session.prepare({roomRef: 'room-1', hostId: 'Z', participants: ['A']}).code, 'INVALID_ARGUMENT');
  assert.equal(session.prepare({roomRef: 'room-1', hostId: 'A', participants: ['A', 'B']}).ok, true);
  assert.equal(session.getState(), 'Preparing');
  assert.equal(session.activate({participantId: 'A', target: {id: 'g1'}}).code, 'CONSENT_REQUIRED');
  assert.equal(session.activate({participantId: 'B', target: {id: 'g1'}, consent: true}).code, 'NOT_AUTHORIZED');
  assert.equal(session.activate({participantId: 'A', target: {id: 'g1'}, consent: true}).ok, true);
  assert.equal(session.getState(), 'Active');
  assert.equal(session.hostEpoch, 1);
  const rev = session.revision;
  // Target change pauses input and requires explicit fresh consent.
  assert.equal(session.changeTarget({participantId: 'A', target: {id: 'g2'}}).ok, true);
  assert.equal(session.snapshot().inputPaused, true);
  assert.equal(session.snapshot().targetConsent, null);
  assert.equal(session.changeTarget({participantId: 'A', target: {id: 'g2'}}).code, 'INVALID_STATE');
  assert.equal(session.changeTarget({participantId: 'B', target: {id: 'g3'}}).code, 'NOT_AUTHORIZED');
  assert.equal(session.resumeInput({participantId: 'A', consent: true}).ok, true);
  assert.equal(session.snapshot().inputPaused, false);
  assert.equal(session.snapshot().targetConsent.targetId, 'g2');
  assert.equal(session.resumeInput({participantId: 'A', consent: true}).code, 'INVALID_STATE');
  // Pause/resume is explicit; duplicate pause refused.
  assert.equal(session.pauseInput({reason: 'VIDEO_UNAVAILABLE'}).ok, true);
  assert.equal(session.pauseInput({reason: 'VIDEO_UNAVAILABLE'}).code, 'INVALID_STATE');
  assert.equal(session.resumeInput({participantId: 'A', consent: false}).code, 'CONSENT_REQUIRED');
  assert.equal(session.resumeInput({participantId: 'A', consent: true}).ok, true);
  // Participants: add/remove; current host cannot be removed.
  assert.equal(session.addParticipant({id: 'C', mediaRole: 'viewer'}).ok, true);
  assert.equal(session.removeParticipant('A').code, 'CONFLICT');
  assert.equal(session.removeParticipant('C').ok, true);
  // Close chain.
  assert.equal(session.close().ok, true);
  assert.equal(session.getState(), 'Closed');
  assert.equal(session.close().alreadyClosed, true);
  assert.deepEqual(
    events.filter(e => e.type === 'session.transition').map(e => `${e.from}>${e.to}`),
    ['idle>preparing', 'preparing>active', 'active>closing', 'closing>closed'],
  );
  assert.equal(session.prepare({roomRef: 'x', hostId: 'A', participants: ['A']}).code, 'INVALID_STATE');
  assert.ok(session.revision > rev);
  const transitionsWithReason = events.filter(e => e.type === 'session.transition' && e.reason !== undefined);
  assert.equal(transitionsWithReason.every(e => SCHEMA_REASON_CODES.includes(e.reason)), true);
  assert.equal(events.filter(e => e.type === 'session.transition' && e.to === 'closed')[0].reason, 'SESSION_CLOSED');
});

test('GrantManager: граница offer deadline, 20 истечений offer и повторный offer/accept тому же участнику', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const grants = new GrantManager({
    sessionId: 'sess-g', hostEpoch: 1, now: () => clock.now(), onEvent: e => events.push(e),
    idFactory: () => `g${++n}`, offerTtlMs: 1000, acceptTtlMs: 500, activeLeaseMs: 200,
  });
  const ctx = {sessionId: 'sess-g', epoch: 1};
  // Exact boundary: Offered is valid strictly before the deadline.
  const first = grants.offer({...ctx, participantId: 'alice', slot: 2, mode: 'pad'});
  assert.equal(first.ok, true);
  assert.equal(first.grant.state, 'Offered');
  assert.equal(first.grant.offerDeadline, 1000);
  clock.set(999);
  assert.equal(grants.poll().ended.length, 0);
  assert.equal(grants.stateOf(first.grant.grantId), 'Offered');
  clock.set(1000);
  const late = grants.accept({...ctx, grantId: first.grant.grantId, generation: first.grant.generation, participantId: 'alice'});
  assert.equal(late.ok, false);
  assert.equal(late.code, 'EXPIRED');
  assert.equal(late.reason, 'OFFER_EXPIRED');
  assert.equal(grants.stateOf(first.grant.grantId), 'None');
  assert.equal(grants.ended(first.grant.grantId).to, 'Expired');
  assert.equal(grants.ended(first.grant.grantId).reason, 'OFFER_EXPIRED');
  assert.equal(grants.list().length, 0);

  const ids = new Set([first.grant.grantId]);
  let lastGen = first.grant.generation;
  for (let round = 0; round < 20; round++) {
    const offered = grants.offer({...ctx, participantId: 'alice', slot: 2, mode: 'pad'});
    assert.equal(offered.ok, true, `offer ${round}`);
    assert.equal(offered.grant.state, 'Offered');
    assert.equal(ids.has(offered.grant.grantId), false);
    ids.add(offered.grant.grantId);
    assert.ok(offered.grant.generation > lastGen, `generation ${round}`);
    lastGen = offered.grant.generation;
    const t0 = clock.now();
    clock.set(t0 + 999);
    assert.equal(grants.poll().ended.length, 0, `not expired before deadline ${round}`);
    clock.set(t0 + 1000);
    const expired = grants.poll();
    assert.equal(expired.ended.length, 1, `expired at deadline ${round}`);
    assert.equal(expired.ended[0].reason, 'OFFER_EXPIRED');
    assert.equal(expired.ended[0].grantId, offered.grant.grantId);
    assert.equal(grants.list().length, 0);
    // Old grant events are rejected and never applied.
    assert.equal(grants.accept({...ctx, grantId: offered.grant.grantId, generation: offered.grant.generation, participantId: 'alice'}).code, 'STALE_GENERATION');
    assert.equal(grants.revoke({...ctx, grantId: offered.grant.grantId, generation: offered.grant.generation}).code, 'STALE_GENERATION');
    // Repeat offer/accept to the same participant is possible without UI/overlay.
    const again = grants.offer({...ctx, participantId: 'alice', slot: 2, mode: 'pad'});
    assert.equal(again.ok, true, `reoffer ${round}`);
    assert.equal(ids.has(again.grant.grantId), false);
    ids.add(again.grant.grantId);
    assert.ok(again.grant.generation > lastGen);
    lastGen = again.grant.generation;
    assert.equal(grants.accept({...ctx, grantId: again.grant.grantId, generation: again.grant.generation, participantId: 'alice'}).ok, true);
    assert.equal(grants.activate({...ctx, grantId: again.grant.grantId, generation: again.grant.generation}).ok, true);
    const revoked = grants.revoke({...ctx, grantId: again.grant.grantId, generation: again.grant.generation, reason: 'USER_REVOKE'});
    assert.equal(revoked.ok, true);
    assert.equal(revoked.ended.to, 'Revoked');
    assert.equal(revoked.ended.reason, 'USER_REVOKE');
    assert.equal(grants.list().length, 0);
  }
  const expiredEvents = events.filter(e => e.type === 'grant.transition' && e.to === 'expired' && e.reason === 'OFFER_EXPIRED');
  assert.equal(expiredEvents.length, 21); // boundary grant + 20 loop grants
  assert.equal(grants.stats.issued, 41);
  assert.equal(grants.stats.expired, 21);
  assert.equal(grants.stats.revoked, 20);
  assert.equal(grants.stats.accepted, 20);
  assert.equal(grants.stats.activated, 20);
  assert.equal(grants.list().length, 0);
});

test('GrantManager: pause/resume round fencing, active lease deadline, stale/duplicate/old-epoch события и fence', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const grants = new GrantManager({
    sessionId: 'sess-g2', hostEpoch: 1, now: () => clock.now(), onEvent: e => events.push(e),
    idFactory: () => `g${++n}`, offerTtlMs: 1000, acceptTtlMs: 1000, activeLeaseMs: 100,
  });
  const ctx = {sessionId: 'sess-g2', epoch: 1};
  const offer = grants.offer({...ctx, participantId: 'alice', slot: 2, mode: 'pad'});
  assert.equal(offer.ok, true);
  const {grantId, generation} = offer.grant;
  // Stale / wrong context / duplicate accept.
  assert.equal(grants.accept({sessionId: 'other', epoch: 1, grantId, generation, participantId: 'alice'}).code, 'STALE_SESSION');
  assert.equal(grants.accept({sessionId: 'sess-g2', epoch: 0, grantId, generation, participantId: 'alice'}).code, 'STALE_EPOCH');
  assert.equal(grants.accept({...ctx, grantId, generation: generation + 5, participantId: 'alice'}).code, 'STALE_GENERATION');
  assert.equal(grants.accept({...ctx, grantId: 'no-such-grant', generation, participantId: 'alice'}).code, 'STALE_GENERATION');
  assert.equal(grants.accept({...ctx, grantId, generation, participantId: 'bob'}).code, 'NOT_AUTHORIZED');
  assert.equal(grants.stateOf(grantId), 'Offered');
  assert.equal(grants.accept({...ctx, grantId, generation, participantId: 'alice'}).ok, true);
  assert.equal(grants.accept({...ctx, grantId, generation, participantId: 'alice'}).code, 'INVALID_STATE');
  assert.equal(grants.activate({...ctx, grantId, generation}).ok, true);
  assert.equal(grants.activate({...ctx, grantId, generation}).code, 'INVALID_STATE');
  // Active lease + sequence admission.
  const input = fields => grants.admitInput({...ctx, grantId, generation, round: 0, ...fields});
  assert.equal(input({seq: 1}).ok, true); // lease 0 -> 100
  assert.equal(input({seq: 2}).ok, true);
  assert.equal(input({seq: 2}).code, 'SEQUENCE_ERROR');
  assert.equal(input({seq: 1}).code, 'SEQUENCE_ERROR');
  clock.set(99);
  assert.equal(input({seq: 3}).ok, true); // renews lease to 199
  assert.equal(grants.get(grantId).leaseDeadline, 199);
  assert.equal(input({seq: 4, round: 1}).code, 'STALE_GENERATION');
  assert.equal(input({seq: 4, sessionId: 'other'}).code, 'STALE_SESSION');
  // Pause: round increments, duplicate pause rejected, paused has no lease expiry.
  const paused = grants.pause({...ctx, grantId, generation, reason: 'HOST_FOCUS_LOST'});
  assert.equal(paused.ok, true);
  assert.equal(paused.grant.state, 'Paused');
  assert.equal(paused.grant.round, 1);
  assert.equal(grants.pause({...ctx, grantId, generation}).code, 'INVALID_STATE');
  clock.set(5000);
  assert.equal(grants.poll().ended.length, 0);
  assert.equal(grants.stateOf(grantId), 'Paused');
  assert.equal(input({seq: 5, round: 0}).code, 'STALE_GENERATION');
  assert.equal(input({seq: 5, round: 1}).code, 'INVALID_STATE');
  assert.equal(grants.resume({...ctx, grantId, generation, participantId: 'bob', round: 1}).code, 'NOT_AUTHORIZED');
  assert.equal(grants.resume({...ctx, grantId, generation, participantId: 'alice', round: 0}).code, 'STALE_GENERATION');
  const resumed = grants.resume({...ctx, grantId, generation, participantId: 'alice', round: 1});
  assert.equal(resumed.ok, true);
  assert.equal(resumed.grant.state, 'Active');
  assert.equal(resumed.grant.grantId, grantId);
  assert.equal(resumed.grant.generation, generation);
  assert.equal(resumed.grant.leaseDeadline, 5100);
  // Stale round does not renew the lease; new round starts seq from 1.
  assert.equal(input({seq: 1, round: 0}).code, 'STALE_GENERATION');
  assert.equal(grants.get(grantId).leaseDeadline, 5100);
  assert.equal(input({seq: 1, round: 1}).ok, true);
  assert.equal(grants.get(grantId).leaseDeadline, 5100);
  // Exact active lease boundary expires (t >= deadline).
  clock.set(5100);
  const late = input({seq: 2, round: 1});
  assert.equal(late.ok, false);
  assert.equal(late.code, 'EXPIRED');
  assert.equal(late.reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(grants.stateOf(grantId), 'None');
  assert.equal(grants.list().length, 0);
  assert.equal(grants.revoke({...ctx, grantId, generation}).code, 'STALE_GENERATION');
  // Fence epoch revokes live grant; old epoch events rejected; new epoch -> new generation.
  const g2 = grants.offer({...ctx, participantId: 'alice', slot: 3, mode: 'pad'});
  assert.equal(g2.ok, true);
  assert.equal(grants.fenceEpoch(2, {reason: 'HOST_SWITCH'}).ok, true);
  assert.equal(grants.list().length, 0);
  const fencedEvent = events.find(e => e.type === 'grant.transition' && e.grantId === g2.grant.grantId && e.to === 'revoked');
  assert.equal(fencedEvent.reason, 'HOST_SWITCH');
  assert.equal(grants.accept({...ctx, grantId: g2.grant.grantId, generation: g2.grant.generation, participantId: 'alice'}).code, 'STALE_EPOCH');
  const g3 = grants.offer({sessionId: 'sess-g2', epoch: 2, participantId: 'alice', slot: 3, mode: 'pad'});
  assert.equal(g3.ok, true);
  assert.ok(g3.grant.generation > g2.grant.generation);
  // Decline ends Offered as Revoked/USER_REVOKE.
  assert.equal(grants.decline({sessionId: 'sess-g2', epoch: 2, grantId: g3.grant.grantId, generation: g3.grant.generation, participantId: 'alice'}).ok, true);
  assert.equal(grants.ended(g3.grant.grantId).to, 'Revoked');
  assert.equal(grants.ended(g3.grant.grantId).reason, 'USER_REVOKE');
  // Close ends live grants as SESSION_CLOSED and fences the manager.
  const g4 = grants.offer({sessionId: 'sess-g2', epoch: 2, participantId: 'alice', slot: 3, mode: 'pad'});
  assert.equal(g4.ok, true);
  const closed = grants.close();
  assert.equal(closed.ok, true);
  assert.equal(closed.ended.length, 1);
  assert.equal(closed.ended[0].reason, 'SESSION_CLOSED');
  assert.equal(grants.offer({sessionId: 'sess-g2', epoch: 2, participantId: 'alice', slot: 3, mode: 'pad'}).code, 'STALE_SESSION');
});

test('TurnManager: invitation/accept deadline boundary, extend, return, repeat, reassign, cleanup', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const turns = new TurnManager({
    sessionId: 'sess-t', hostEpoch: 1, now: () => clock.now(), onEvent: e => events.push(e),
    idFactory: () => `t${++n}`, inviteTtlMs: 1000, turnTtlMs: 5000, maxTurnMs: 8000,
  });
  const ctx = {sessionId: 'sess-t', epoch: 1};
  // Invitation deadline boundary.
  const i1 = turns.invite({...ctx, participantId: 'alice', slot: 2});
  assert.equal(i1.ok, true);
  assert.equal(i1.turn.state, 'Assigned');
  assert.equal(i1.turn.inviteDeadline, 1000);
  assert.equal(turns.invite({...ctx, participantId: 'bob', slot: 3}).code, 'INVALID_STATE');
  assert.equal(turns.accept({...ctx, turnId: i1.turn.turnId, generation: i1.turn.generation, participantId: 'bob'}).code, 'NOT_AUTHORIZED');
  clock.set(999);
  assert.equal(turns.poll().ended.length, 0);
  clock.set(1000);
  const late = turns.accept({...ctx, turnId: i1.turn.turnId, generation: i1.turn.generation, participantId: 'alice'});
  assert.equal(late.ok, false);
  assert.equal(late.code, 'EXPIRED');
  assert.equal(late.reason, 'TURN_EXPIRED');
  assert.equal(turns.status().state, 'NoTurn');
  // A16: the exact expired target is EXPIRED; a wrong generation stays stale.
  const lateAgain = turns.accept({...ctx, turnId: i1.turn.turnId, generation: i1.turn.generation, participantId: 'alice'});
  assert.equal(lateAgain.ok, false);
  assert.equal(lateAgain.code, 'EXPIRED');
  assert.equal(lateAgain.reason, 'TURN_EXPIRED');
  assert.equal(turns.accept({...ctx, turnId: i1.turn.turnId, generation: i1.turn.generation + 1, participantId: 'alice'}).code, 'STALE_GENERATION');
  assert.equal(turns.accept({...ctx, turnId: 'unknown-turn', generation: i1.turn.generation, participantId: 'alice'}).code, 'STALE_GENERATION');
  assert.equal(turns.invite({sessionId: 'other', epoch: 1, participantId: 'alice', slot: 2}).code, 'STALE_SESSION');
  assert.equal(turns.invite({sessionId: 'sess-t', epoch: 0, participantId: 'alice', slot: 2}).code, 'STALE_EPOCH');
  assert.equal(turns.invite({...ctx, participantId: 'alice', slot: 9}).code, 'INVALID_ARGUMENT');
  assert.equal(turns.invite({...ctx, participantId: 'alice', slot: 2, turnMs: 9000}).code, 'UNSUPPORTED');
  // Invite/accept -> Running.
  const i2 = turns.invite({...ctx, participantId: 'alice', slot: 2, turnMs: 5000});
  assert.equal(i2.ok, true);
  assert.equal(turns.accept({...ctx, turnId: i2.turn.turnId, generation: i2.turn.generation, participantId: 'alice'}).ok, true);
  assert.equal(turns.isRunningFor('alice'), true);
  assert.equal(turns.isRunningFor('bob'), false);
  assert.equal(turns.accept({...ctx, turnId: i2.turn.turnId, generation: i2.turn.generation, participantId: 'alice'}).code, 'INVALID_STATE');
  // Extend before boundary; over-limit refused without mutation.
  assert.equal(turns.extend({...ctx, turnId: i2.turn.turnId, generation: i2.turn.generation, extraMs: 1000}).ok, true);
  assert.equal(turns.current().deadline, 7000);
  assert.equal(turns.current().extendedMs, 1000);
  const over = turns.extend({...ctx, turnId: i2.turn.turnId, generation: i2.turn.generation, extraMs: 2001});
  assert.equal(over.code, 'UNSUPPORTED');
  assert.equal(turns.current().deadline, 7000);
  clock.set(6999);
  assert.equal(turns.poll().ended.length, 0);
  assert.equal(turns.returnTurn({...ctx, turnId: i2.turn.turnId, generation: i2.turn.generation, participantId: 'bob'}).code, 'NOT_AUTHORIZED');
  const ret = turns.returnTurn({...ctx, turnId: i2.turn.turnId, generation: i2.turn.generation, participantId: 'alice'});
  assert.equal(ret.ok, true);
  assert.equal(ret.ended.to, 'Returned');
  assert.equal(ret.ended.reason, 'USER_REVOKE');
  assert.equal(turns.status().state, 'NoTurn');
  // Repeat to the same participant: new turnId/generation, Assigned.
  const rep = turns.repeat({...ctx});
  assert.equal(rep.ok, true);
  assert.equal(rep.repeated, true);
  assert.notEqual(rep.turn.turnId, i2.turn.turnId);
  assert.notEqual(rep.turn.generation, i2.turn.generation);
  assert.equal(rep.turn.participantId, 'alice');
  assert.equal(rep.turn.slot, 2);
  assert.equal(rep.turn.state, 'Assigned');
  assert.equal(turns.accept({...ctx, turnId: rep.turn.turnId, generation: rep.turn.generation, participantId: 'alice'}).ok, true);
  // Running deadline expiry at exact boundary (accepted at 6999 -> deadline 11999).
  clock.set(11999);
  const expired = turns.poll();
  assert.equal(expired.ended.length, 1);
  assert.equal(expired.ended[0].to, 'Expired');
  assert.equal(expired.ended[0].reason, 'TURN_EXPIRED');
  assert.equal(turns.status().state, 'NoTurn');
  // A16: expired target archived in lastEnded is EXPIRED; wrong generation is stale.
  const lateExtendAfterPoll = turns.extend({...ctx, turnId: rep.turn.turnId, generation: rep.turn.generation, extraMs: 10});
  assert.equal(lateExtendAfterPoll.code, 'EXPIRED');
  assert.equal(lateExtendAfterPoll.reason, 'TURN_EXPIRED');
  assert.equal(turns.extend({...ctx, turnId: rep.turn.turnId, generation: rep.turn.generation + 1, extraMs: 10}).code, 'STALE_GENERATION');
  // Repeat after expiry.
  const rep2 = turns.repeat({...ctx});
  assert.equal(rep2.ok, true);
  assert.ok(rep2.turn.generation > rep.turn.generation);
  // Reassign while live: old turn Returned, new turn Assigned to bob/slot 3.
  const re = turns.reassign({...ctx, toParticipantId: 'bob', slot: 3, turnMs: 4000});
  assert.equal(re.ok, true);
  assert.equal(re.reassigned, true);
  assert.equal(re.ended.participantId, 'alice');
  assert.equal(re.ended.to, 'Returned');
  assert.equal(re.turn.participantId, 'bob');
  assert.equal(re.turn.slot, 3);
  assert.equal(re.turn.state, 'Assigned');
  assert.ok(re.turn.generation > rep2.turn.generation);
  assert.notEqual(re.turn.turnId, rep2.turn.turnId);
  // Cleanup clears the ended archive, then repeat defaults to bob/slot 3.
  const cleaned = turns.cleanup();
  assert.equal(cleaned.cleared, true);
  assert.equal(cleaned.state, 'Assigned');
  assert.equal(turns.status().lastEnded, null);
  assert.equal(turns.accept({...ctx, turnId: re.turn.turnId, generation: re.turn.generation, participantId: 'bob'}).ok, true);
  assert.equal(turns.returnTurn({...ctx, turnId: re.turn.turnId, generation: re.turn.generation, participantId: 'bob'}).ok, true);
  assert.equal(turns.cleanup().cleared, true);
  const rep3 = turns.repeat({...ctx});
  assert.equal(rep3.ok, true);
  assert.equal(rep3.turn.participantId, 'bob');
  assert.equal(rep3.turn.slot, 3);
  // Extend at the exact running deadline: expiry wins, extend refused.
  assert.equal(turns.accept({...ctx, turnId: rep3.turn.turnId, generation: rep3.turn.generation, participantId: 'bob'}).ok, true);
  clock.set(turns.current().deadline);
  const lateExtend = turns.extend({...ctx, turnId: rep3.turn.turnId, generation: rep3.turn.generation, extraMs: 100});
  assert.equal(lateExtend.ok, false);
  assert.equal(lateExtend.code, 'EXPIRED');
  assert.equal(lateExtend.reason, 'TURN_EXPIRED');
  assert.equal(turns.status().state, 'NoTurn');
  // Fence epoch / close.
  const i9 = turns.invite({...ctx, participantId: 'alice', slot: 2});
  assert.equal(i9.ok, true);
  assert.equal(turns.fenceEpoch(2, {reason: 'HOST_SWITCH'}).ok, true);
  assert.equal(turns.status().state, 'NoTurn');
  assert.equal(turns.status().lastEnded.reason, 'HOST_SWITCH');
  assert.equal(turns.invite({sessionId: 'sess-t', epoch: 1, participantId: 'alice', slot: 2}).code, 'STALE_EPOCH');
  const i10 = turns.invite({sessionId: 'sess-t', epoch: 2, participantId: 'alice', slot: 2});
  assert.equal(i10.ok, true);
  const closed = turns.close('SESSION_CLOSED');
  assert.equal(closed.ended.reason, 'SESSION_CLOSED');
  assert.equal(turns.poll().ended.length, 0);
});

test('Gate 50 циклов regrant/turn: новые grantId/generation, старые пакеты отвергнуты, нет stale seats/devices', () => {
  const clock = new ManualClock(1000);
  const events = [];
  let n = 0;
  const model = new PlayCoordinator({
    sessionId: 'sess-50', now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
    turnRequired: true, offerTtlMs: 500, acceptTtlMs: 1000, activeLeaseMs: 10000,
    turnInviteTtlMs: 1000, turnTtlMs: 5000, maxTurnMs: 60000,
    backend: new MockDeviceBackend({physicalXInput: [0]}),
  });
  assert.equal(model.prepareSession({roomRef: 'room-50', hostId: 'A', participants: ['A', 'B', 'C']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-50'}, consent: true}).ok, true);
  const guests = ['B', 'C'];
  const seenGrants = new Set();
  const seenTurns = new Set();
  let previousGrant = null;
  let lastGeneration = 0;
  let lastTurnGen = 0;
  let firstDeviceId = null;
  for (let cycle = 0; cycle < 50; cycle++) {
    const guest = guests[cycle % 2];
    const slot = 2;
    const inv = model.inviteTurn({participantId: guest, slot, actorId: 'A', turnMs: 5000});
    assert.equal(inv.ok, true, `invite ${cycle}`);
    assert.equal(inv.turn.state, 'Assigned');
    assert.ok(inv.turn.generation > lastTurnGen);
    lastTurnGen = inv.turn.generation;
    assert.equal(seenTurns.has(inv.turn.turnId), false);
    seenTurns.add(inv.turn.turnId);
    const at = model.acceptTurn({participantId: guest, turnId: inv.turn.turnId, generation: inv.turn.generation});
    assert.equal(at.ok, true, `accept turn ${cycle}`);
    assert.equal(at.turn.state, 'Running');
    const offer = model.offerGrant({participantId: guest, slot, mode: 'pad', actorId: 'A'});
    assert.equal(offer.ok, true, `offer ${cycle}`);
    assert.equal(offer.grant.state, 'Offered');
    assert.equal(seenGrants.has(offer.grant.grantId), false);
    seenGrants.add(offer.grant.grantId);
    assert.ok(offer.grant.generation > lastGeneration);
    lastGeneration = offer.grant.generation;
    const acc = model.acceptGrant({participantId: guest, grantId: offer.grant.grantId, generation: offer.grant.generation});
    assert.equal(acc.ok, true, `accept ${cycle}`);
    assert.equal(acc.grant.state, 'Active');
    if (firstDeviceId === null) firstDeviceId = acc.device.deviceId;
    assert.equal(acc.device.deviceId, firstDeviceId, `pad identity survives owner change ${cycle}`);
    assert.equal(acc.device.xinputIndex, 1); // physical pad occupies XInput 0
    assert.equal(acc.device.participantId, guest);
    const inp = model.applyInput({
      participantId: guest, epoch: 1, grantId: offer.grant.grantId,
      generation: offer.grant.generation, round: 0, seq: 1,
      report: {mask: 1, buttons: [1, 0, 0, 0]},
    });
    assert.equal(inp.ok, true, `input ${cycle}`);
    assert.equal(inp.xinputIndex, 1);
    if (previousGrant) {
      const replay = model.applyInput({
        participantId: previousGrant.participantId, epoch: previousGrant.epoch,
        grantId: previousGrant.grantId, generation: previousGrant.generation,
        round: 0, seq: 99, report: {mask: 1},
      });
      assert.equal(replay.ok, false, `stale replay ${cycle}`);
      assert.ok(['STALE_GENERATION', 'STALE_EPOCH', 'TURN_REQUIRED', 'NOT_AUTHORIZED'].includes(replay.code), replay.code);
    }
    const turnDeadline = model.turns.current().deadline;
    if (cycle % 2 === 0) {
      clock.set(turnDeadline - 1);
      model.poll();
      assert.equal(model.turns.current().state, 'Running');
      assert.equal(model.grants.liveCount(), 1);
      clock.set(turnDeadline);
      const polled = model.poll();
      assert.ok(polled.turns.some(e => e.turnId === inv.turn.turnId && e.reason === 'TURN_EXPIRED'), `turn expired ${cycle}`);
      assert.ok(polled.grants.some(g => g.grantId === offer.grant.grantId && g.reason === 'TURN_EXPIRED'), `grant revoked TURN_EXPIRED ${cycle}`);
      assert.equal(model.grants.ended(offer.grant.grantId).to, 'Revoked');
      assert.equal(model.grants.ended(offer.grant.grantId).reason, 'TURN_EXPIRED');
    } else {
      const ret = model.returnTurn({turnId: inv.turn.turnId, generation: inv.turn.generation, actorId: guest});
      assert.equal(ret.ok, true, `return ${cycle}`);
      assert.equal(ret.ended.to, 'Returned');
      assert.ok(ret.revoked.some(g => g.grantId === offer.grant.grantId && g.reason === 'USER_REVOKE'));
    }
    // No stale grants/turns/seats; device kept neutral (never destroyed).
    assert.equal(model.grants.liveCount(), 0);
    assert.equal(model.grants.list().length, 0);
    assert.equal(model.turns.current(), null);
    assert.equal(model.slots.ownerOf(slot), null);
    const dev = model.devices.get(firstDeviceId);
    assert.ok(dev);
    assert.equal(dev.state, 'ConnectedNeutral');
    assert.equal(dev.deviceId, firstDeviceId);
    assert.equal(model.bindings.size, 0);
    assert.equal(model.devices.list().filter(d => d.state === 'ConnectedActive').length, 0);
    const after = model.applyInput({
      participantId: guest, epoch: 1, grantId: offer.grant.grantId,
      generation: offer.grant.generation, round: 0, seq: 2, report: {mask: 0},
    });
    assert.equal(after.ok, false);
    assert.ok(['STALE_GENERATION', 'TURN_REQUIRED', 'INVALID_STATE'].includes(after.code), after.code);
    previousGrant = {participantId: guest, epoch: 1, grantId: offer.grant.grantId, generation: offer.grant.generation};
  }
  assert.equal(seenGrants.size, 50);
  assert.equal(seenTurns.size, 50);
  assert.equal(model.grants.stats.issued, 50);
  assert.equal(model.devices.stats.created, 1);
  assert.ok(model.devices.stats.neutralized >= 50);
  assert.equal(model.devices.stats.destroyed, 0);
  assert.equal(model.devices.list().length, 1);
  assert.equal(model.slots.occupancy(), 0);
  assert.equal(model.session.lifecycle, 'Active');
  assert.equal(model.session.hostEpoch, 1);
  assert.equal(events.filter(e => e.type === 'turn.transition' && e.to === 'expired' && e.reason === 'TURN_EXPIRED').length, 25);
});

test('20 истечений offer в координаторе: слот освобождается, повторный offer/accept тому же участнику, устройство не создаётся до accept', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const model = new PlayCoordinator({
    sessionId: 'sess-20', now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
    offerTtlMs: 500, acceptTtlMs: 1000, activeLeaseMs: 5000,
  });
  assert.equal(model.prepareSession({roomRef: 'room-20', hostId: 'A', participants: ['A', 'B']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-20'}, consent: true}).ok, true);
  const ids = new Set();
  let firstDeviceId = null;
  let lastGen = 0;
  for (let round = 0; round < 20; round++) {
    const createdBefore = model.devices.stats.created;
    const offer = model.offerGrant({participantId: 'B', slot: 4, mode: 'keyboard', actorId: 'A'});
    assert.equal(offer.ok, true, `offer ${round}`);
    assert.equal(ids.has(offer.grant.grantId), false);
    ids.add(offer.grant.grantId);
    assert.ok(offer.grant.generation > lastGen);
    lastGen = offer.grant.generation;
    assert.equal(model.slots.ownerOf(4), 'B');
    assert.equal(model.slots.hasPermission(4, 'keyboard'), false, 'permission is not granted before guest accept');
    assert.equal(model.devices.stats.created, createdBefore, 'offer never creates a device');
    assert.equal(model.devices.list().filter(d => d.state === 'ConnectedActive').length, 0, 'no active device before accept');
    if (round === 0) assert.equal(model.devices.list().length, 0, 'no device at all before the first accept');
    const deadline = offer.grant.offerDeadline;
    clock.set(deadline - 1);
    model.poll();
    assert.equal(model.grants.stateOf(offer.grant.grantId), 'Offered');
    assert.equal(model.slots.ownerOf(4), 'B');
    clock.set(deadline);
    const polled = model.poll();
    assert.equal(polled.grants.length, 1);
    assert.equal(polled.grants[0].reason, 'OFFER_EXPIRED');
    assert.equal(model.grants.stateOf(offer.grant.grantId), 'None');
    assert.equal(model.slots.ownerOf(4), null, 'seat released after offer expiry');
    assert.equal(model.slots.hasPermission(4, 'keyboard'), false);
    const staleAccept = model.acceptGrant({participantId: 'B', grantId: offer.grant.grantId, generation: offer.grant.generation});
    assert.equal(staleAccept.ok, false);
    assert.equal(staleAccept.code, 'STALE_GENERATION');
    const again = model.offerGrant({participantId: 'B', slot: 4, mode: 'keyboard', actorId: 'A'});
    assert.equal(again.ok, true, `reoffer ${round}`);
    assert.equal(ids.has(again.grant.grantId), false);
    ids.add(again.grant.grantId);
    assert.ok(again.grant.generation > lastGen);
    lastGen = again.grant.generation;
    const acc = model.acceptGrant({participantId: 'B', grantId: again.grant.grantId, generation: again.grant.generation});
    assert.equal(acc.ok, true, `accept ${round}`);
    assert.equal(acc.grant.state, 'Active');
    assert.equal(acc.device.type, 'keyboard');
    assert.equal(acc.device.xinputIndex, null);
    if (firstDeviceId === null) firstDeviceId = acc.device.deviceId;
    assert.equal(acc.device.deviceId, firstDeviceId, 'shared keyboard identity reused across reoffers');
    assert.equal(model.slots.hasPermission(4, 'keyboard'), true);
    assert.equal(model.applyInput({
      participantId: 'B', epoch: 1, grantId: again.grant.grantId,
      generation: again.grant.generation, round: 0, seq: 1, report: {keys: ['Space']},
    }).ok, true);
    const rev = model.revokeGrant({grantId: again.grant.grantId, generation: again.grant.generation, actorId: 'A', reason: 'USER_REVOKE'});
    assert.equal(rev.ok, true);
    assert.equal(model.grants.liveCount(), 0);
    assert.equal(model.slots.ownerOf(4), null);
    assert.equal(model.devices.get(firstDeviceId).state, 'ConnectedNeutral');
  }
  assert.equal(ids.size, 40);
  assert.equal(model.grants.stats.issued, 40);
  assert.equal(model.grants.stats.expired, 20);
  assert.equal(model.grants.stats.revoked, 20);
  assert.equal(model.devices.stats.created, 1);
  assert.equal(model.devices.stats.destroyed, 0);
  assert.equal(events.filter(e => e.type === 'grant.transition' && e.reason === 'OFFER_EXPIRED').length, 20);
});

test('Координатор: duplicate/replay/stale/old-epoch/old-grant пакеты отвергаются без применения', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const model = new PlayCoordinator({
    sessionId: 'sess-stale', now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
    offerTtlMs: 1000, acceptTtlMs: 1000, activeLeaseMs: 5000,
  });
  assert.equal(model.prepareSession({roomRef: 'room-s', hostId: 'A', participants: ['A', 'B', 'C']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-s'}, consent: true}).ok, true);
  const offer = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(offer.ok, true);
  const g = offer.grant;
  assert.equal(model.acceptGrant({participantId: 'C', grantId: g.grantId, generation: g.generation}).code, 'NOT_AUTHORIZED');
  assert.equal(model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'C'}).code, 'NOT_AUTHORIZED');
  assert.equal(model.acceptGrant({participantId: 'B', grantId: g.grantId, generation: g.generation}).ok, true);
  assert.equal(model.acceptGrant({participantId: 'B', grantId: g.grantId, generation: g.generation}).code, 'INVALID_STATE');
  const input = fields => model.applyInput({participantId: 'B', epoch: 1, grantId: g.grantId, generation: g.generation, round: 0, ...fields});
  assert.equal(input({seq: 1, report: {mask: 1}}).ok, true);
  const device = model.devices.list()[0];
  const appliedBefore = model.devices.backend.device(device.backendHandle).appliedCount;
  assert.equal(input({seq: 1, report: {mask: 2}}).code, 'SEQUENCE_ERROR');
  assert.equal(input({seq: 2, epoch: 0, report: {mask: 2}}).code, 'STALE_EPOCH');
  assert.equal(input({seq: 2, report: {mask: 2}, participantId: 'C'}).code, 'NOT_AUTHORIZED');
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: 'old-grant', generation: g.generation, round: 0, seq: 1, report: {}}).code, 'STALE_GENERATION');
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: g.grantId, generation: g.generation + 100, round: 0, seq: 1, report: {}}).code, 'STALE_GENERATION');
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: g.grantId, generation: g.generation, round: 5, seq: 2, report: {}}).code, 'STALE_GENERATION');
  assert.equal(model.devices.backend.device(device.backendHandle).appliedCount, appliedBefore);
  assert.equal(input({seq: 2, report: {mask: 2}}).ok, true);
  assert.equal(model.devices.backend.device(device.backendHandle).appliedCount, appliedBefore + 1);
  // Pause -> round 1, device neutral; replay of old round rejected.
  const paused = model.pauseGrant({grantId: g.grantId, generation: g.generation, actorId: 'A', reason: 'VIDEO_UNAVAILABLE'});
  assert.equal(paused.ok, true);
  assert.equal(paused.grant.state, 'Paused');
  assert.equal(paused.grant.round, 1);
  assert.equal(model.devices.get(device.deviceId).state, 'ConnectedNeutral');
  assert.equal(input({seq: 3, report: {mask: 4}}).code, 'STALE_GENERATION');
  assert.equal(model.grants.get(g.grantId).state, 'Paused');
  assert.equal(model.devices.backend.device(device.backendHandle).appliedCount, appliedBefore + 1);
  assert.equal(model.pauseGrant({grantId: g.grantId, generation: g.generation, actorId: 'A'}).code, 'INVALID_STATE');
  assert.equal(model.resumeGrant({participantId: 'C', grantId: g.grantId, generation: g.generation, round: 1}).code, 'NOT_AUTHORIZED');
  assert.equal(model.resumeGrant({participantId: 'B', grantId: g.grantId, generation: g.generation, round: 0}).code, 'STALE_GENERATION');
  assert.equal(model.resumeGrant({participantId: 'B', grantId: g.grantId, generation: g.generation, round: 1}).ok, true);
  assert.equal(input({seq: 1, round: 0, report: {mask: 8}}).code, 'STALE_GENERATION');
  assert.equal(input({seq: 1, round: 1, report: {mask: 8}}).ok, true);
  // Revoke once; duplicate revoke rejected without a second event.
  const revokedBefore = events.filter(e => e.type === 'grant.transition' && e.to === 'revoked').length;
  assert.equal(model.revokeGrant({grantId: g.grantId, generation: g.generation, actorId: 'A'}).ok, true);
  const dup = model.revokeGrant({grantId: g.grantId, generation: g.generation, actorId: 'A'});
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'STALE_GENERATION');
  assert.equal(events.filter(e => e.type === 'grant.transition' && e.to === 'revoked').length, revokedBefore + 1);
  assert.equal(input({seq: 2, round: 1, report: {mask: 16}}).ok, false);
  // New grant; host switch; old epoch and old grant packets rejected.
  const gB = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(gB.ok, true);
  assert.equal(model.acceptGrant({participantId: 'B', grantId: gB.grant.grantId, generation: gB.grant.generation}).ok, true);
  const oldPacket = {participantId: 'B', epoch: 1, grantId: gB.grant.grantId, generation: gB.grant.generation, round: 0, seq: 1, report: {mask: 1}};
  assert.equal(model.applyInput(oldPacket).ok, true);
  assert.equal(model.proposeHostSwitch({participantId: 'B', newHostId: 'C'}).ok, true);
  const duringSwitch = model.applyInput({...oldPacket, seq: 2});
  assert.equal(duringSwitch.ok, false);
  assert.equal(duringSwitch.code, 'INVALID_STATE');
  assert.equal(model.confirmHostSwitch({participantId: 'A'}).ok, true);
  assert.equal(model.confirmHostSwitch({participantId: 'C'}).ok, true);
  assert.equal(model.acceptHostTarget({participantId: 'C', target: {id: 'game-c'}, consent: true}).ok, true);
  const staleAfterSwitch = model.applyInput({...oldPacket, seq: 3});
  assert.equal(staleAfterSwitch.ok, false);
  assert.equal(staleAfterSwitch.code, 'STALE_EPOCH');
  assert.equal(model.applyInput({...oldPacket, seq: 3, epoch: 2}).code, 'STALE_GENERATION');
});

test('Host switch A->B->C->A: старый ввод остановлен до активации нового, room/media независимы', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const participants = [
    {id: 'A', roomOwner: true, mediaRole: 'streamPublisher'},
    {id: 'B', mediaRole: 'speaker'},
    {id: 'C'},
    {id: 'D'},
  ];
  const model = new PlayCoordinator({
    sessionId: 'sess-sw', now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
    switchTimeoutMs: 2000, offerTtlMs: 5000, acceptTtlMs: 2000, activeLeaseMs: 10000,
  });
  assert.equal(model.prepareSession({roomRef: 'room-sw', hostId: 'A', participants}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-a'}, consent: true}).ok, true);
  const first = model.offerGrant({participantId: 'D', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(first.ok, true);
  const firstAcc = model.acceptGrant({participantId: 'D', grantId: first.grant.grantId, generation: first.grant.generation});
  assert.equal(firstAcc.ok, true);
  const firstDevice = firstAcc.device.deviceId;
  assert.equal(model.applyInput({
    participantId: 'D', epoch: 1, grantId: first.grant.grantId,
    generation: first.grant.generation, round: 0, seq: 1, report: {mask: 1},
  }).ok, true);
  let tracked = {grantId: first.grant.grantId, generation: first.grant.generation, participantId: 'D'};
  const sequence = [['B', 'game-b'], ['C', 'game-c'], ['A', 'game-a']];
  const expectedEpochs = [2, 3, 4];
  for (let i = 0; i < sequence.length; i++) {
    const [nextHost, target] = sequence[i];
    const currentHost = model.session.hostId;
    const before = events.length;
    // Any participant (not RoomOwner/GameHost) may propose.
    assert.equal(model.proposeHostSwitch({participantId: 'D', newHostId: nextHost}).ok, true);
    assert.equal(model.session.lifecycle, 'SwitchingHost');
    // Live pre-switch grant cannot apply input during the transaction.
    const during = model.applyInput({
      participantId: tracked.participantId, epoch: expectedEpochs[i] - 1, grantId: tracked.grantId,
      generation: tracked.generation, round: 0, seq: 5, report: {mask: 1},
    });
    assert.equal(during.ok, false);
    assert.equal(model.confirmHostSwitch({participantId: 'D'}).code, 'NOT_AUTHORIZED');
    assert.equal(model.confirmHostSwitch({participantId: currentHost}).ok, true);
    assert.equal(model.session.hostId, currentHost);
    const done = model.confirmHostSwitch({participantId: nextHost});
    assert.equal(done.ok, true);
    assert.equal(done.fenced, true);
    assert.equal(model.session.hostId, nextHost);
    assert.equal(model.session.hostEpoch, expectedEpochs[i]);
    assert.equal(model.session.lifecycle, 'SwitchingHost');
    assert.equal(model.session.snapshot().inputPaused, true);
    assert.equal(model.grants.liveCount(), 0);
    assert.equal(model.devices.list().filter(d => d.ownerEpoch === expectedEpochs[i] - 1).length, 0);
    assert.equal(model.slots.occupancy(), 0);
    // New host must explicitly confirm game target/consent before Active.
    assert.equal(model.offerGrant({participantId: 'D', slot: 2, mode: 'pad', actorId: nextHost}).ok, false);
    assert.equal(model.confirmHostSwitch({participantId: nextHost}).code, 'INVALID_STATE');
    assert.equal(model.acceptHostTarget({participantId: currentHost, target: {id: target}, consent: true}).code, 'NOT_AUTHORIZED');
    assert.equal(model.acceptHostTarget({participantId: nextHost, target: {id: target}, consent: false}).code, 'CONSENT_REQUIRED');
    assert.equal(model.acceptHostTarget({participantId: nextHost, target: {id: target}, consent: true}).ok, true);
    assert.equal(model.session.lifecycle, 'Active');
    assert.equal(model.session.snapshot().inputPaused, false);
    assert.equal(model.session.snapshot().targetConsent.participantId, nextHost);
    // Old epoch packets are rejected.
    const oldPacket = model.applyInput({
      participantId: tracked.participantId, epoch: expectedEpochs[i] - 1, grantId: tracked.grantId,
      generation: tracked.generation, round: 0, seq: 2, report: {mask: 1},
    });
    assert.equal(oldPacket.ok, false);
    assert.equal(oldPacket.code, 'STALE_EPOCH');
    // New host grants and activates input in the new epoch: fresh device identity.
    const ng = model.offerGrant({participantId: nextHost, slot: 3, mode: 'pad', actorId: nextHost});
    assert.equal(ng.ok, true);
    const na = model.acceptGrant({participantId: nextHost, grantId: ng.grant.grantId, generation: ng.grant.generation});
    assert.equal(na.ok, true);
    assert.notEqual(na.device.deviceId, firstDevice);
    assert.equal(na.device.ownerEpoch, expectedEpochs[i]);
    const applied = model.applyInput({
      participantId: nextHost, epoch: expectedEpochs[i], grantId: ng.grant.grantId,
      generation: ng.grant.generation, round: 0, seq: 1, report: {mask: 2},
    });
    assert.equal(applied.ok, true);
    // Ordering: old input neutral/revoke BEFORE new epoch fence and new grant Active.
    const slice = events.slice(before);
    const oldStop = slice.findIndex(e => (e.type === 'grant.transition' && e.to === 'revoked' && e.reason === 'HOST_SWITCH') ||
      (e.type === 'device.neutralized' && e.reason === 'HOST_SWITCH'));
    const fence = slice.findIndex(e => e.type === 'session.host_switch.fenced');
    const newActive = slice.findIndex(e => e.type === 'grant.transition' && e.to === 'active' && e.participantId === nextHost);
    assert.ok(oldStop >= 0, `old input stopped ${i}`);
    assert.ok(fence > oldStop, `fence after old stop ${i}`);
    assert.ok(newActive > fence, `new grant active only after fence ${i}`);
    // Room/media independence: roomRef and participant attributes are untouched.
    assert.equal(model.session.roomRef, 'room-sw');
    const ps = model.session.snapshot().participants;
    assert.deepEqual(ps.find(p => p.id === 'A'), {id: 'A', roomOwner: true, mediaRole: 'streamPublisher'});
    assert.deepEqual(ps.find(p => p.id === 'B'), {id: 'B', roomOwner: false, mediaRole: 'speaker'});
    assert.equal(events.some(e => /^room\.|^media\./.test(e.type)), false);
    tracked = {grantId: ng.grant.grantId, generation: ng.grant.generation, participantId: nextHost};
  }
  assert.equal(model.session.hostId, 'A');
  assert.equal(model.session.hostEpoch, 4);
});

test('Host switch failure: timeout до fence -> rollback с новым epoch и safe pause; timeout после fence -> safe pause нового хоста; reject', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const model = new PlayCoordinator({
    sessionId: 'sess-fail', now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
    switchTimeoutMs: 1000, offerTtlMs: 5000, acceptTtlMs: 2000, activeLeaseMs: 10000,
  });
  assert.equal(model.prepareSession({roomRef: 'room-f', hostId: 'A', participants: ['A', 'B', 'C']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-a'}, consent: true}).ok, true);
  const g = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(g.ok, true);
  assert.equal(model.acceptGrant({participantId: 'B', grantId: g.grant.grantId, generation: g.grant.generation}).ok, true);
  const oldDevice = model.devices.list()[0].deviceId;
  assert.equal(model.applyInput({
    participantId: 'B', epoch: 1, grantId: g.grant.grantId,
    generation: g.grant.generation, round: 0, seq: 1, report: {mask: 1},
  }).ok, true);

  // Case 1: timeout before both confirmations -> rollback + fenced epoch + safe pause.
  assert.equal(model.proposeHostSwitch({participantId: 'B', newHostId: 'C'}).ok, true);
  assert.equal(model.confirmHostSwitch({participantId: 'A'}).ok, true);
  clock.set(999);
  model.poll();
  assert.equal(model.session.lifecycle, 'SwitchingHost');
  clock.set(1000);
  const p1 = model.poll();
  assert.equal(p1.sessionAborted, true);
  assert.equal(model.session.lifecycle, 'Active');
  assert.equal(model.session.hostId, 'A');
  assert.equal(model.session.hostEpoch, 2);
  assert.equal(model.session.snapshot().inputPaused, true);
  assert.equal(model.session.snapshot().pauseReason, 'HOST_SWITCH');
  assert.equal(model.session.snapshot().targetConsent, null);
  assert.equal(model.grants.liveCount(), 0);
  assert.equal(model.devices.list().length, 0);
  assert.equal(model.slots.occupancy(), 0);
  const aborted = events.filter(e => e.type === 'session.host_switch.aborted');
  assert.equal(aborted.length, 1);
  assert.equal(aborted[0].reason, 'HOST_SWITCH');
  assert.equal(aborted[0].fenced, false);
  assert.equal(model.applyInput({
    participantId: 'B', epoch: 1, grantId: g.grant.grantId,
    generation: g.grant.generation, round: 0, seq: 2, report: {mask: 1},
  }).code, 'STALE_EPOCH');
  assert.equal(model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'}).code, 'INVALID_STATE');
  assert.equal(model.resumeSessionInput({participantId: 'A', consent: false}).code, 'CONSENT_REQUIRED');
  assert.equal(model.resumeSessionInput({participantId: 'B', consent: true}).code, 'NOT_AUTHORIZED');
  assert.equal(model.resumeSessionInput({participantId: 'A', consent: true}).ok, true);
  assert.equal(model.acceptGrant({participantId: 'B', grantId: g.grant.grantId, generation: g.grant.generation}).code, 'STALE_GENERATION');
  const g2 = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(g2.ok, true);
  assert.ok(g2.grant.generation > g.grant.generation);
  const g2acc = model.acceptGrant({participantId: 'B', grantId: g2.grant.grantId, generation: g2.grant.generation});
  assert.equal(g2acc.ok, true);
  assert.notEqual(g2acc.device.deviceId, oldDevice);
  assert.equal(g2acc.device.ownerEpoch, 2);
  assert.equal(model.applyInput({
    participantId: 'B', epoch: 2, grantId: g2.grant.grantId,
    generation: g2.grant.generation, round: 0, seq: 1, report: {mask: 1},
  }).ok, true);

  // Case 2: failure after fence (new host never confirms target) -> safe pause of new host.
  assert.equal(model.proposeHostSwitch({participantId: 'A', newHostId: 'C'}).ok, true);
  assert.equal(model.confirmHostSwitch({participantId: 'A'}).ok, true);
  const fenced = model.confirmHostSwitch({participantId: 'C'});
  assert.equal(fenced.ok, true);
  assert.equal(model.session.hostEpoch, 3);
  assert.equal(model.session.hostId, 'C');
  assert.equal(model.session.snapshot().inputPaused, true);
  assert.equal(model.session.snapshot().gameTarget, null);
  clock.set(clock.now() + 1000);
  const p2 = model.poll();
  assert.equal(p2.sessionAborted, true);
  assert.equal(model.session.lifecycle, 'Active');
  assert.equal(model.session.hostId, 'C');
  assert.equal(model.session.hostEpoch, 3);
  assert.equal(model.session.snapshot().inputPaused, true);
  assert.equal(model.session.snapshot().gameTarget, null);
  assert.equal(model.applyInput({
    participantId: 'B', epoch: 2, grantId: g2.grant.grantId,
    generation: g2.grant.generation, round: 0, seq: 2, report: {mask: 1},
  }).code, 'STALE_EPOCH');
  assert.equal(model.resumeSessionInput({participantId: 'A', target: {id: 'game-a'}, consent: true}).code, 'NOT_AUTHORIZED');
  assert.equal(model.resumeSessionInput({participantId: 'C', consent: true}).code, 'INVALID_ARGUMENT');
  assert.equal(model.resumeSessionInput({participantId: 'C', target: {id: 'game-c'}, consent: true}).ok, true);
  const g3 = model.offerGrant({participantId: 'C', slot: 3, mode: 'pad', actorId: 'C'});
  assert.equal(g3.ok, true);
  assert.equal(model.acceptGrant({participantId: 'C', grantId: g3.grant.grantId, generation: g3.grant.generation}).ok, true);

  // Case 3: explicit reject by new host before fence -> rollback + safe pause.
  assert.equal(model.proposeHostSwitch({participantId: 'B', newHostId: 'C'}).code, 'INVALID_ARGUMENT'); // already host
  assert.equal(model.proposeHostSwitch({participantId: 'C', newHostId: 'B'}).ok, true);
  const epochBefore = model.session.hostEpoch;
  assert.equal(model.rejectHostSwitch({participantId: 'A', reason: 'HOST_SWITCH'}).code, 'NOT_AUTHORIZED');
  assert.equal(model.rejectHostSwitch({participantId: 'B', reason: 'HOST_SWITCH'}).ok, true);
  assert.equal(model.session.lifecycle, 'Active');
  assert.equal(model.session.hostId, 'C');
  assert.equal(model.session.hostEpoch, epochBefore + 1);
  assert.equal(model.session.snapshot().inputPaused, true);
  assert.equal(model.grants.liveCount(), 0);
  assert.equal(model.devices.list().length, 0);
  assert.equal(model.closeSession().ok, true);
  assert.equal(model.session.lifecycle, 'Closed');
});

test('Логические слоты 1..8 vs XInput 0..3: capacity NO_SLOT, физический pad + virtual, эксклюзивные K+M, раздельные права', () => {
  // SlotTable standalone: 8 logical seats, unique owner, capacity refusal.
  const slots = new SlotTable();
  for (let p = 1; p <= 8; p++) {
    const res = slots.allocate({participantId: `P${p}`});
    assert.equal(res.ok, true);
    assert.equal(res.slot.slot, p);
    assert.equal(res.slot.ownerId, `P${p}`);
  }
  const nine = slots.allocate({participantId: 'P9'});
  assert.equal(nine.code, 'NO_SLOT');
  assert.equal(nine.detail, 'ALL_SLOTS_OCCUPIED');
  const occupied = slots.assign({slot: 1, participantId: 'P9'});
  assert.equal(occupied.code, 'NO_SLOT');
  assert.equal(occupied.detail, 'SLOT_OCCUPIED');
  assert.equal(slots.assign({slot: 1, participantId: 'P1'}).ok, true);
  assert.equal(slots.assign({slot: 0, participantId: 'PX'}).code, 'INVALID_ARGUMENT');
  assert.equal(slots.assign({slot: 9, participantId: 'PX'}).code, 'INVALID_ARGUMENT');
  assert.equal(slots.release({slot: 8}).ok, true);
  assert.equal(slots.allocate({participantId: 'P9'}).slot.slot, 8);
  assert.equal(slots.assign({slot: 2, participantId: 'P9'}).code, 'NO_SLOT'); // slot 2 is occupied by P2
  assert.equal(slots.release({slot: 7}).ok, true);
  const otherSlot = slots.assign({slot: 7, participantId: 'P9'});
  assert.equal(otherSlot.code, 'CONFLICT'); // P9 already owns logical slot 8
  assert.equal(otherSlot.detail, 'PARTICIPANT_OTHER_SLOT');

  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const backend = new MockDeviceBackend({physicalXInput: [0]});
  const model = new PlayCoordinator({
    sessionId: 'sess-slots', now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
    backend, offerTtlMs: 5000, acceptTtlMs: 2000, activeLeaseMs: 10000,
  });
  const participants = ['H', 'P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7', 'P8', 'P9'];
  assert.equal(model.prepareSession({roomRef: 'room-slots', hostId: 'H', participants}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-slots'}, consent: true}).ok, true);
  assert.deepEqual(backend.info().xinput, {limit: 4, physical: [0], occupied: [0], free: [1, 2, 3]});
  const grantTo = (participantId, slot, mode) => {
    const off = model.offerGrant({participantId, slot, mode, actorId: 'H'});
    assert.equal(off.ok, true, `offer ${participantId} ${mode} ${off.code || ''} ${off.detail || ''}`);
    const acc = model.acceptGrant({participantId, grantId: off.grant.grantId, generation: off.grant.generation});
    return {off, acc};
  };
  // P1 slot 2: pad + keyboard as separate permissions on the same logical slot.
  const p1pad = grantTo('P1', 2, 'pad');
  assert.equal(p1pad.acc.ok, true);
  assert.equal(p1pad.acc.device.xinputIndex, 1);
  assert.equal(p1pad.acc.device.logicalSlot, 2);
  assert.deepEqual(model.slots.get(2).permissions, {pad: true, keyboard: false, mouse: false});
  const p1kbd = grantTo('P1', 2, 'keyboard');
  assert.equal(p1kbd.acc.ok, true);
  assert.equal(p1kbd.acc.device.type, 'keyboard');
  assert.equal(p1kbd.acc.device.xinputIndex, null);
  assert.deepEqual(model.slots.get(2).permissions, {pad: true, keyboard: true, mouse: false});
  // P2 slot 3: pad + mouse.
  const p2pad = grantTo('P2', 3, 'pad');
  assert.equal(p2pad.acc.ok, true);
  assert.equal(p2pad.acc.device.xinputIndex, 2);
  assert.equal(p2pad.acc.device.logicalSlot, 3);
  const p2mouse = grantTo('P2', 3, 'mouse');
  assert.equal(p2mouse.acc.ok, true);
  assert.equal(p2mouse.acc.device.xinputIndex, null);
  assert.deepEqual(model.slots.get(3).permissions, {pad: true, keyboard: false, mouse: true});
  // K+M exclusive by default (shared system keyboard/mouse), separate from pad.
  const kbdBusy = model.offerGrant({participantId: 'P2', slot: 3, mode: 'keyboard', actorId: 'H'});
  assert.equal(kbdBusy.code, 'CONFLICT');
  assert.equal(kbdBusy.detail, 'KEYBOARD_EXCLUSIVE');
  assert.equal(model.slots.get(3).permissions.keyboard, false);
  const mouseBusy = model.offerGrant({participantId: 'P1', slot: 2, mode: 'mouse', actorId: 'H'});
  assert.equal(mouseBusy.code, 'CONFLICT');
  assert.equal(mouseBusy.detail, 'MOUSE_EXCLUSIVE');
  // Another participant cannot take an owned logical slot.
  const slotBusy = model.offerGrant({participantId: 'P2', slot: 2, mode: 'pad', actorId: 'H'});
  assert.equal(slotBusy.code, 'NO_SLOT');
  assert.equal(slotBusy.detail, 'SLOT_OCCUPIED');
  // Wrong guest cannot confirm someone else's contract.
  assert.equal(model.acceptGrant({participantId: 'P2', grantId: p1kbd.off.grant.grantId, generation: p1kbd.off.grant.generation}).code, 'NOT_AUTHORIZED');
  // P3 slot 4: third virtual pad fills XInput 3 (physical 0 + virtual 1,2,3 = 4 total).
  const p3pad = grantTo('P3', 4, 'pad');
  assert.equal(p3pad.acc.ok, true);
  assert.equal(p3pad.acc.device.xinputIndex, 3);
  assert.deepEqual(backend.info().xinput.free, []);
  // P4 slot 5: XInput capacity exhausted -> typed NO_SLOT/NO_XINPUT_SLOT, rollback, no slot leak.
  const offer4 = model.offerGrant({participantId: 'P4', slot: 5, mode: 'pad', actorId: 'H'});
  assert.equal(offer4.ok, true);
  const acc4 = model.acceptGrant({participantId: 'P4', grantId: offer4.grant.grantId, generation: offer4.grant.generation});
  assert.equal(acc4.ok, false);
  assert.equal(acc4.code, 'NO_SLOT');
  assert.equal(acc4.reason, 'NO_XINPUT_SLOT');
  assert.equal(model.grants.liveCount(), 5);
  assert.equal(model.slots.ownerOf(5), null);
  assert.equal(model.slots.hasPermission(5, 'pad'), false);
  assert.equal(model.devices.list().length, 5);
  assert.deepEqual(model.devices.byType('pad').map(d => d.xinputIndex).sort(), [1, 2, 3]);
  assert.equal(model.devices.byType('pad').every(d => d.state === 'ConnectedActive'), true);
  // Revoke P1 keyboard -> P2 keyboard allowed; shared device identity is preserved.
  const kbdDevice = p1kbd.acc.device.deviceId;
  assert.equal(model.revokeGrant({grantId: p1kbd.off.grant.grantId, generation: p1kbd.off.grant.generation, actorId: 'H'}).ok, true);
  assert.equal(model.slots.get(2).permissions.keyboard, false);
  assert.equal(model.slots.get(2).permissions.pad, true);
  assert.equal(model.devices.get(kbdDevice).state, 'ConnectedNeutral');
  const p2kbd = grantTo('P2', 3, 'keyboard');
  assert.equal(p2kbd.acc.ok, true);
  assert.equal(p2kbd.acc.device.deviceId, kbdDevice);
  assert.equal(p2kbd.acc.device.participantId, 'P2');
  assert.equal(p2kbd.acc.device.logicalSlot, 3);
  assert.deepEqual(model.slots.get(3).permissions, {pad: true, keyboard: true, mouse: true});
  // Logical slot 8 (no XInput index) can hold keyboard; separate permissions.
  assert.equal(model.revokeGrant({grantId: p2kbd.off.grant.grantId, generation: p2kbd.off.grant.generation, actorId: 'H'}).ok, true);
  const p8kbd = grantTo('P8', 8, 'keyboard');
  assert.equal(p8kbd.acc.ok, true);
  assert.equal(p8kbd.acc.device.xinputIndex, null);
  assert.equal(p8kbd.acc.device.logicalSlot, 8);
  assert.deepEqual(model.slots.get(8).permissions, {pad: false, keyboard: true, mouse: false});
  // Two physical pads occupy XInput 0 and 2 -> only indices 1 and 3 remain; third virtual -> NO_SLOT.
  const backend2 = new MockDeviceBackend({physicalXInput: [0, 2]});
  assert.deepEqual(backend2.info().xinput.free, [1, 3]);
  assert.deepEqual(backend2.info().xinput.occupied, [0, 2]);
  const dm = new DeviceManager({sessionId: 'sess-x2', hostEpoch: 1, backend: backend2, now: () => clock.now(), idFactory: () => ++n});
  const a = dm.ensureDevice({type: 'pad', slot: 1, participantId: 'P1', epoch: 1});
  assert.equal(a.ok, true);
  assert.equal(a.device.xinputIndex, 1);
  const b = dm.ensureDevice({type: 'pad', slot: 2, participantId: 'P2', epoch: 1});
  assert.equal(b.ok, true);
  assert.equal(b.device.xinputIndex, 3);
  const c = dm.ensureDevice({type: 'pad', slot: 3, participantId: 'P3', epoch: 1});
  assert.equal(c.ok, false);
  assert.equal(c.code, 'NO_SLOT');
  assert.equal(c.reason, 'NO_XINPUT_SLOT');
  assert.equal(dm.list().length, 2);
  assert.equal(dm.list().some(d => d.logicalSlot === 3), false);
});

test('Смена профиля/владельца/типа: same-type identity сохраняется, type change -> destroy/recreate, сессия жива', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const backend = new MockDeviceBackend({
    physicalXInput: [0],
    profilesByType: {pad: ['xbox-360-wired', 'xbox-360-alt'], keyboard: ['keychron-q6'], mouse: ['logitech-g502-hero']},
  });
  const model = new PlayCoordinator({
    sessionId: 'sess-prof', now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
    backend, offerTtlMs: 5000, acceptTtlMs: 2000, activeLeaseMs: 10000,
  });
  assert.equal(model.prepareSession({roomRef: 'room-prof', hostId: 'A', participants: ['A', 'B', 'C']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-prof'}, consent: true}).ok, true);
  // B gets pad slot 2.
  const g1 = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(g1.ok, true);
  const a1 = model.acceptGrant({participantId: 'B', grantId: g1.grant.grantId, generation: g1.grant.generation});
  assert.equal(a1.ok, true);
  const deviceId = a1.device.deviceId;
  const identityKey = a1.device.identityKey;
  const handle = a1.device.backendHandle;
  assert.equal(a1.device.profile, 'xbox-360-wired');
  assert.equal(a1.device.xinputIndex, 1);
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: g1.grant.grantId, generation: g1.grant.generation, round: 0, seq: 1, report: {mask: 1}}).ok, true);
  // Revoke B -> neutral, identity kept, device not destroyed.
  assert.equal(model.revokeGrant({grantId: g1.grant.grantId, generation: g1.grant.generation, actorId: 'A'}).ok, true);
  let dev = model.devices.get(deviceId);
  assert.equal(dev.state, 'ConnectedNeutral');
  assert.equal(dev.identityKey, identityKey);
  assert.equal(dev.backendHandle, handle);
  assert.equal(backend.stats.created, 1);
  assert.equal(backend.stats.destroyed, 0);
  // New owner C on the same slot/type -> same identity, new generation.
  const g2 = model.offerGrant({participantId: 'C', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(g2.ok, true);
  const a2 = model.acceptGrant({participantId: 'C', grantId: g2.grant.grantId, generation: g2.grant.generation});
  assert.equal(a2.ok, true);
  assert.equal(a2.device.deviceId, deviceId);
  assert.equal(a2.device.identityKey, identityKey);
  assert.equal(a2.device.backendHandle, handle);
  assert.equal(a2.device.participantId, 'C');
  assert.equal(backend.stats.created, 1);
  assert.equal(backend.stats.destroyed, 0);
  assert.equal(backend.applyInput(handle, {generation: g1.grant.generation, report: {mask: 1}}).code, 'STALE_GENERATION');
  assert.equal(model.applyInput({participantId: 'C', epoch: 1, grantId: g2.grant.grantId, generation: g2.grant.generation, round: 0, seq: 1, report: {mask: 2}}).ok, true);
  // Same-type profile change: pause -> updateProfile (no recreate) -> resume keeps identity.
  const paused = model.pauseGrant({grantId: g2.grant.grantId, generation: g2.grant.generation, actorId: 'A', reason: 'USER_REVOKE'});
  assert.equal(paused.ok, true);
  assert.equal(paused.grant.round, 1);
  const prof = model.devices.updateProfile(deviceId, {profile: 'xbox-360-alt'});
  assert.equal(prof.ok, true);
  assert.equal(prof.changed, true);
  assert.equal(prof.device.deviceId, deviceId);
  assert.equal(prof.device.identityKey, identityKey);
  assert.equal(prof.device.backendHandle, handle);
  assert.equal(prof.device.profile, 'xbox-360-alt');
  assert.equal(backend.stats.created, 1);
  assert.equal(backend.stats.destroyed, 0);
  const resumed = model.resumeGrant({participantId: 'C', grantId: g2.grant.grantId, generation: g2.grant.generation, round: 1});
  assert.equal(resumed.ok, true);
  assert.equal(resumed.device.deviceId, deviceId);
  assert.equal(resumed.device.profile, 'xbox-360-alt');
  assert.equal(model.applyInput({participantId: 'C', epoch: 1, grantId: g2.grant.grantId, generation: g2.grant.generation, round: 1, seq: 1, report: {mask: 4}}).ok, true);
  // Unsupported profile or profile of another type rejected without mutation.
  assert.equal(model.devices.updateProfile(deviceId, {profile: 'dualsense'}).code, 'UNSUPPORTED');
  assert.equal(model.devices.updateProfile(deviceId, {profile: 'keychron-q6'}).code, 'UNSUPPORTED');
  assert.equal(model.devices.get(deviceId).profile, 'xbox-360-alt');
  assert.equal(model.devices.get(deviceId).state, 'ConnectedActive');
  assert.equal(model.session.lifecycle, 'Active');
  assert.equal(model.session.hostEpoch, 1);
  // Type change: explicit rebuild pad -> keyboard (destroy TYPE_CHANGED + new identity).
  assert.equal(model.revokeGrant({grantId: g2.grant.grantId, generation: g2.grant.generation, actorId: 'A'}).ok, true);
  const rebuilt = model.devices.rebuildDevice(deviceId, {type: 'keyboard', profile: 'keychron-q6', slot: 2, participantId: 'C', epoch: 1});
  assert.equal(rebuilt.ok, true);
  assert.equal(rebuilt.rebuilt, true);
  assert.equal(rebuilt.previous.deviceId, deviceId);
  assert.equal(rebuilt.previous.destroyReason, 'TYPE_CHANGED');
  assert.equal(rebuilt.previous.reason, 'TARGET_CHANGED');
  assert.notEqual(rebuilt.device.deviceId, deviceId);
  assert.notEqual(rebuilt.device.identityKey, identityKey);
  assert.equal(rebuilt.device.type, 'keyboard');
  assert.equal(rebuilt.device.xinputIndex, null);
  assert.equal(rebuilt.device.state, 'ConnectedNeutral');
  assert.equal(model.devices.get(deviceId), null);
  assert.equal(backend.stats.destroyed, 1);
  assert.equal(backend.stats.created, 2);
  assert.deepEqual(backend.info().xinput.free, [1, 2, 3]);
  assert.equal(model.session.lifecycle, 'Active');
  assert.equal(model.devices.rebuildDevice(rebuilt.device.deviceId, {type: 'keyboard', slot: 2, participantId: 'C', epoch: 1}).code, 'INVALID_ARGUMENT');
  // New keyboard grant reuses the rebuilt keyboard identity.
  const g3 = model.offerGrant({participantId: 'C', slot: 2, mode: 'keyboard', actorId: 'A'});
  assert.equal(g3.ok, true);
  const a3 = model.acceptGrant({participantId: 'C', grantId: g3.grant.grantId, generation: g3.grant.generation});
  assert.equal(a3.ok, true);
  assert.equal(a3.device.deviceId, rebuilt.device.deviceId);
  assert.equal(model.applyInput({participantId: 'C', epoch: 1, grantId: g3.grant.grantId, generation: g3.grant.generation, round: 0, seq: 1, report: {keys: ['Space']}}).ok, true);
  // Direct DeviceManager: updateProfile/assignOwner while ConnectedActive auto-neutralize, identity kept.
  const dmBackend = new MockDeviceBackend({
    profilesByType: {pad: ['xbox-360-wired', 'xbox-360-alt'], keyboard: ['keychron-q6'], mouse: ['logitech-g502-hero']},
  });
  let k = 0;
  const dm = new DeviceManager({sessionId: 'sess-dm', hostEpoch: 1, backend: dmBackend, now: () => clock.now(), idFactory: () => ++k, activeLeaseMs: 1000, onEvent: e => events.push(e)});
  const d = dm.ensureDevice({type: 'pad', slot: 2, participantId: 'B', epoch: 1});
  assert.equal(d.ok, true);
  const dmId = d.device.deviceId;
  assert.equal(dm.activate(dmId, {grantId: 'gr-1', generation: 1, participantId: 'B', epoch: 1, slot: 2}).ok, true);
  const changed = dm.updateProfile(dmId, {profile: 'xbox-360-alt'});
  assert.equal(changed.ok, true);
  assert.equal(changed.neutralized, true);
  assert.equal(changed.device.deviceId, dmId);
  assert.equal(changed.device.state, 'ConnectedNeutral');
  assert.equal(dmBackend.stats.created, 1);
  assert.equal(dmBackend.stats.destroyed, 0);
  assert.equal(dm.activate(dmId, {grantId: 'gr-2', generation: 2, participantId: 'B', epoch: 1, slot: 2}).ok, true);
  const owner = dm.assignOwner(dmId, {participantId: 'C', epoch: 1});
  assert.equal(owner.ok, true);
  assert.equal(owner.neutralized, true);
  assert.equal(owner.device.deviceId, dmId);
  assert.equal(owner.device.participantId, 'C');
  assert.equal(owner.device.state, 'ConnectedNeutral');
  assert.equal(dmBackend.stats.created, 1);
  assert.equal(dmBackend.stats.destroyed, 0);
  assert.equal(dm.assignOwner(dmId, {participantId: 'C', slot: 7, epoch: 1}).code, 'CONFLICT');
});

test('DeviceManager: neutralize сохраняет identity, destroy удаляет; watchdog и failed backend -> neutral/Failed с recovery', () => {
  const clock = new ManualClock(0);
  const events = [];
  const backend = new MockDeviceBackend({physicalXInput: [0]});
  let k = 0;
  const dm = new DeviceManager({
    sessionId: 'sess-dev', hostEpoch: 1, backend, now: () => clock.now(),
    idFactory: () => `d${++k}`, activeLeaseMs: 1000, onEvent: e => events.push(e),
  });
  const ctx = {sessionId: 'sess-dev', epoch: 1};
  const created = dm.ensureDevice({type: 'pad', slot: 2, participantId: 'B', epoch: 1});
  assert.equal(created.ok, true);
  const id = created.device.deviceId;
  assert.equal(created.device.state, 'ConnectedNeutral');
  assert.equal(created.device.xinputIndex, 1);
  assert.equal(created.device.identityKey.startsWith('link-'), true);
  const handle = created.device.backendHandle;
  const identityKey = created.device.identityKey;
  assert.equal(backend.stats.created, 1);
  // Idempotent ensure returns the same identity.
  const again = dm.ensureDevice({type: 'pad', slot: 2, participantId: 'B', epoch: 1});
  assert.equal(again.ok, true);
  assert.equal(again.reused, true);
  assert.equal(again.device.deviceId, id);
  clock.set(100);
  assert.equal(dm.activate(id, {grantId: 'gr-1', generation: 1, participantId: 'B', epoch: 1, slot: 2}).ok, true);
  assert.equal(dm.applyInput(id, {...ctx, grantId: 'gr-1', generation: 1, report: {mask: 1}}).ok, true);
  // Neutralize keeps device/identity and does not destroy it.
  const neut = dm.neutralize(id, {reason: 'USER_REVOKE', generation: 1});
  assert.equal(neut.ok, true);
  assert.equal(neut.neutralized, true);
  assert.equal(dm.get(id).state, 'ConnectedNeutral');
  assert.equal(dm.get(id).deviceId, id);
  assert.equal(dm.get(id).identityKey, identityKey);
  assert.equal(dm.get(id).backendHandle, handle);
  assert.equal(dm.get(id).xinputIndex, 1);
  assert.equal(backend.device(handle).state, 'neutral');
  assert.equal(backend.stats.destroyed, 0);
  assert.equal(dm.list().length, 1);
  const neut2 = dm.neutralize(id, {reason: 'USER_REVOKE', generation: 1});
  assert.equal(neut2.ok, true);
  assert.equal(neut2.unchanged, true);
  // Old generation cannot be applied; backend must be re-armed for the new generation.
  assert.equal(dm.applyInput(id, {...ctx, grantId: 'gr-1', generation: 1, report: {mask: 1}}).code, 'INVALID_STATE');
  assert.equal(backend.applyInput(handle, {generation: 1, report: {mask: 1}}).code, 'INVALID_STATE');
  clock.set(200);
  assert.equal(dm.activate(id, {grantId: 'gr-2', generation: 2, participantId: 'B', epoch: 1, slot: 2}).ok, true);
  assert.equal(dm.applyInput(id, {...ctx, grantId: 'gr-2', generation: 2, report: {mask: 2}}).ok, true);
  assert.equal(backend.applyInput(handle, {generation: 1, report: {mask: 2}}).code, 'STALE_GENERATION');
  // Watchdog: exact lease boundary neutralizes active device, keeps identity.
  const last = clock.now();
  assert.equal(dm.applyInput(id, {...ctx, grantId: 'gr-2', generation: 2, report: {mask: 3}}).ok, true);
  const deadline = dm.get(id).leaseDeadline;
  assert.equal(deadline, last + 1000);
  clock.set(deadline - 1);
  assert.equal(dm.poll().neutralized.length, 0);
  assert.equal(dm.get(id).state, 'ConnectedActive');
  clock.set(deadline);
  const wd = dm.poll();
  assert.equal(wd.neutralized.length, 1);
  assert.equal(wd.neutralized[0].neutralObserved, true);
  assert.equal(wd.neutralized[0].reason, 'DEVICE_LEASE_EXPIRED');
  assert.equal(dm.get(id).state, 'ConnectedNeutral');
  assert.equal(dm.get(id).deviceId, id);
  assert.equal(backend.device(handle).state, 'neutral');
  assert.equal(backend.stats.destroyed, 0);
  const wdEvent = events.findLast(e => e.type === 'device.watchdog');
  assert.equal(wdEvent.reason, 'DEVICE_LEASE_EXPIRED');
  assert.equal(wdEvent.neutralObserved, true);
  assert.equal(wdEvent.generation, 2);
  assert.equal(dm.applyInput(id, {...ctx, grantId: 'gr-2', generation: 2, report: {mask: 1}}).code, 'INVALID_STATE');
  // Failed backend on apply -> Failed + neutralize attempt, identity kept.
  clock.set(5000);
  assert.equal(dm.activate(id, {grantId: 'gr-3', generation: 3, participantId: 'B', epoch: 1, slot: 2}).ok, true);
  backend.injectFault(handle, {apply: true});
  const failed = dm.applyInput(id, {...ctx, grantId: 'gr-3', generation: 3, report: {mask: 1}});
  assert.equal(failed.ok, false);
  assert.equal(failed.code, 'BACKEND_ERROR');
  assert.equal(failed.neutralized, true);
  assert.equal(dm.get(id).state, 'Failed');
  assert.equal(dm.get(id).fault, 'BACKEND_ERROR');
  assert.equal(backend.device(handle).state, 'neutral');
  assert.equal(backend.stats.destroyed, 0);
  assert.equal(dm.get(id).deviceId, id);
  assert.equal(dm.applyInput(id, {...ctx, grantId: 'gr-3', generation: 3, report: {mask: 1}}).code, 'FAILED');
  backend.clearFault(handle);
  const rec = dm.recover(id, {epoch: 1});
  assert.equal(rec.ok, true);
  assert.equal(rec.recovered, true);
  assert.equal(dm.get(id).state, 'ConnectedNeutral');
  assert.equal(dm.get(id).deviceId, id);
  assert.equal(dm.get(id).identityKey, identityKey);
  // Watchdog neutralization failure -> Failed + neutralObserved=false; controlled recovery.
  clock.set(6000);
  assert.equal(dm.activate(id, {grantId: 'gr-4', generation: 4, participantId: 'B', epoch: 1, slot: 2}).ok, true);
  backend.injectFault(handle, {neutralize: true});
  clock.set(dm.get(id).leaseDeadline);
  const wdFail = dm.poll();
  assert.equal(wdFail.neutralized.length, 0);
  assert.equal(wdFail.failed.length, 1);
  assert.equal(wdFail.failed[0].neutralObserved, false);
  assert.equal(dm.get(id).state, 'Failed');
  assert.equal(dm.get(id).fault, 'DEVICE_NEUTRAL_TIMEOUT');
  const wdFailEvent = events.findLast(e => e.type === 'device.watchdog');
  assert.equal(wdFailEvent.neutralObserved, false);
  assert.equal(wdFailEvent.reason, 'DEVICE_LEASE_EXPIRED');
  assert.equal(wdFailEvent.neutralReason, 'DEVICE_NEUTRAL_TIMEOUT');
  assert.equal(dm.get(id).deviceId, id);
  backend.clearFault(handle);
  assert.equal(dm.recover(id, {epoch: 1}).ok, true);
  assert.equal(dm.get(id).state, 'ConnectedNeutral');
  // Destroy: only explicit reasons; removal frees identity/XInput index.
  assert.equal(dm.destroy(id, {reason: 'USER_REVOKE'}).code, 'UNSUPPORTED');
  assert.notEqual(dm.get(id), null);
  const destroyed = dm.destroy(id, {reason: 'BACKEND_FAILURE'});
  assert.equal(destroyed.ok, true);
  assert.equal(destroyed.destroyed, true);
  assert.equal(destroyed.state, 'Absent');
  assert.equal(dm.get(id), null);
  assert.equal(backend.device(handle).state, 'destroyed');
  assert.equal(backend.stats.destroyed, 1);
  assert.deepEqual(backend.info().xinput.free, [1, 2, 3]);
  assert.equal(dm.destroy(id, {reason: 'BACKEND_FAILURE'}).code, 'NOT_FOUND');
  // New device gets new identity and reuses the freed XInput index.
  const next = dm.ensureDevice({type: 'pad', slot: 2, participantId: 'B', epoch: 1});
  assert.equal(next.ok, true);
  assert.notEqual(next.device.deviceId, id);
  assert.notEqual(next.device.identityKey, identityKey);
  assert.equal(next.device.xinputIndex, 1);
  // Destroy while active neutralizes first (explicit neutralization event).
  assert.equal(dm.activate(next.device.deviceId, {grantId: 'gr-5', generation: 5, participantId: 'B', epoch: 1, slot: 2}).ok, true);
  const activeDestroy = dm.destroy(next.device.deviceId, {reason: 'SESSION_CLOSED'});
  assert.equal(activeDestroy.ok, true);
  assert.ok(events.some(e => e.type === 'device.neutralized' && e.deviceId === next.device.deviceId && e.reason === 'SESSION_CLOSED'));
  assert.equal(backend.device(next.device.backendHandle).state, 'destroyed');
});

test('Turn lease независим от transport lease: истечение grant не отзывает ход; ход отзывает ввод, но не удаляет устройство; Space/раунд не отзывают', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const model = new PlayCoordinator({
    sessionId: 'sess-turn', now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
    turnRequired: true, offerTtlMs: 5000, acceptTtlMs: 2000, activeLeaseMs: 1000,
    turnInviteTtlMs: 1000, turnTtlMs: 5000, maxTurnMs: 20000,
  });
  assert.equal(model.prepareSession({roomRef: 'room-turn', hostId: 'A', participants: ['A', 'B', 'C']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-turn'}, consent: true}).ok, true);
  const inv = model.inviteTurn({participantId: 'B', slot: 2, actorId: 'A', turnMs: 2500});
  assert.equal(inv.ok, true);
  const accT = model.acceptTurn({participantId: 'B', turnId: inv.turn.turnId, generation: inv.turn.generation});
  assert.equal(accT.ok, true);
  assert.equal(accT.deadline, 2500);
  const ext = model.extendTurn({turnId: inv.turn.turnId, generation: inv.turn.generation, extraMs: 500, actorId: 'A'});
  assert.equal(ext.ok, true);
  assert.equal(ext.deadline, 3000);
  assert.equal(model.extendTurn({turnId: inv.turn.turnId, generation: inv.turn.generation, extraMs: 10, actorId: 'C'}).code, 'NOT_AUTHORIZED');
  assert.equal(model.extendTurn({turnId: inv.turn.turnId, generation: inv.turn.generation, extraMs: 20000, actorId: 'A'}).code, 'UNSUPPORTED');
  const g1 = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(g1.ok, true);
  const a1 = model.acceptGrant({participantId: 'B', grantId: g1.grant.grantId, generation: g1.grant.generation});
  assert.equal(a1.ok, true);
  const deviceId = a1.device.deviceId;
  // Space is an ordinary game action: it never revokes or pauses input/turn.
  for (let i = 1; i <= 5; i++) {
    const res = model.applyInput({
      participantId: 'B', epoch: 1, grantId: g1.grant.grantId, generation: g1.grant.generation,
      round: 0, seq: i, report: {mask: 64, actions: ['Space'], round: i},
    });
    assert.equal(res.ok, true, `space ${i}`);
  }
  assert.equal(model.grants.get(g1.grant.grantId).state, 'Active');
  assert.equal(model.turns.current().state, 'Running');
  // Transport/grant lease expiry at t=1000 does NOT end the turn.
  clock.set(1000);
  const p1 = model.poll();
  assert.ok(p1.grants.some(g => g.grantId === g1.grant.grantId && g.reason === 'HEARTBEAT_TIMEOUT' && g.trigger === 'lease'));
  assert.equal(model.grants.liveCount(), 0);
  assert.equal(model.turns.current().state, 'Running');
  assert.equal(model.turns.current().deadline, 3000);
  assert.equal(model.devices.get(deviceId).state, 'ConnectedNeutral');
  assert.equal(model.devices.stats.destroyed, 0);
  // A16: expired target is EXPIRED/HEARTBEAT_TIMEOUT (not stale); wrong grant stays stale.
  const afterLease = model.applyInput({
    participantId: 'B', epoch: 1, grantId: g1.grant.grantId, generation: g1.grant.generation,
    round: 0, seq: 6, report: {mask: 64},
  });
  assert.equal(afterLease.ok, false);
  assert.equal(afterLease.code, 'EXPIRED');
  assert.equal(afterLease.reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(model.applyInput({
    participantId: 'B', epoch: 1, grantId: g1.grant.grantId, generation: g1.grant.generation + 1,
    round: 0, seq: 6, report: {mask: 64},
  }).code, 'STALE_GENERATION');
  // New grant inside the same running turn reuses the neutral device identity.
  const g2 = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(g2.ok, true);
  assert.ok(g2.grant.generation > g1.grant.generation);
  const a2 = model.acceptGrant({participantId: 'B', grantId: g2.grant.grantId, generation: g2.grant.generation});
  assert.equal(a2.ok, true);
  assert.equal(a2.device.deviceId, deviceId);
  assert.equal(model.applyInput({
    participantId: 'B', epoch: 1, grantId: g2.grant.grantId, generation: g2.grant.generation,
    round: 0, seq: 1, report: {mask: 64, gameRound: 2},
  }).ok, true);
  assert.equal(model.turns.current().state, 'Running');
  assert.equal(model.grants.liveCount(), 1);
  // Keep g2 lease alive across the running turn while changing game round/Space.
  clock.set(1500);
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: g2.grant.grantId, generation: g2.grant.generation, round: 0, seq: 2, report: {mask: 64, gameRound: 3}}).ok, true);
  clock.set(2400);
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: g2.grant.grantId, generation: g2.grant.generation, round: 0, seq: 3, report: {mask: 64, gameRound: 4}}).ok, true);
  clock.set(2999);
  model.poll();
  assert.equal(model.turns.current().state, 'Running');
  assert.equal(model.grants.get(g2.grant.grantId).state, 'Active');
  // Turn expiry at exact deadline (3000): revokes input, neutralizes device, keeps device.
  clock.set(3000);
  const p2 = model.poll();
  assert.ok(p2.turns.some(t => t.turnId === inv.turn.turnId && t.reason === 'TURN_EXPIRED'));
  assert.ok(p2.grants.some(g => g.grantId === g2.grant.grantId && g.reason === 'TURN_EXPIRED'));
  assert.equal(model.turns.current(), null);
  assert.equal(model.grants.liveCount(), 0);
  assert.equal(model.slots.ownerOf(2), null);
  assert.equal(model.devices.get(deviceId).state, 'ConnectedNeutral');
  assert.equal(model.devices.get(deviceId).deviceId, deviceId);
  assert.equal(model.devices.stats.destroyed, 0);
  assert.equal(model.applyInput({
    participantId: 'B', epoch: 1, grantId: g2.grant.grantId, generation: g2.grant.generation,
    round: 0, seq: 4, report: {mask: 1},
  }).code, 'TURN_REQUIRED');
  // Repeat turn to the same participant; new turnId/generation, accept required.
  const rep = model.repeatTurn({actorId: 'A'});
  assert.equal(rep.ok, true);
  assert.equal(rep.turn.participantId, 'B');
  assert.equal(rep.turn.slot, 2);
  assert.equal(rep.turn.state, 'Assigned');
  assert.notEqual(rep.turn.turnId, inv.turn.turnId);
  assert.ok(rep.turn.generation > inv.turn.generation);
  assert.equal(model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'}).code, 'TURN_REQUIRED');
  assert.equal(model.acceptTurn({participantId: 'B', turnId: rep.turn.turnId, generation: rep.turn.generation}).ok, true);
  // Reassign to C slot 3 while B holds an active grant -> old input revoked, device neutral.
  const g3 = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(g3.ok, true);
  assert.equal(model.acceptGrant({participantId: 'B', grantId: g3.grant.grantId, generation: g3.grant.generation}).ok, true);
  const re = model.reassignTurn({actorId: 'A', toParticipantId: 'C', slot: 3, turnMs: 4000});
  assert.equal(re.ok, true);
  assert.equal(re.ended.participantId, 'B');
  assert.equal(re.ended.reason, 'USER_REVOKE');
  assert.equal(re.turn.participantId, 'C');
  assert.equal(re.turn.slot, 3);
  assert.equal(re.turn.state, 'Assigned');
  assert.equal(model.grants.liveCount(), 0);
  assert.equal(model.devices.get(deviceId).state, 'ConnectedNeutral');
  assert.equal(model.slots.ownerOf(2), null);
  assert.equal(model.slots.ownerOf(3), 'C');
  assert.equal(model.acceptTurn({participantId: 'C', turnId: re.turn.turnId, generation: re.turn.generation}).ok, true);
  // Every pause/revoke/expire/return event carries an explicit known reason, never silent UNKNOWN.
  const ends = events.filter(e => (e.type === 'grant.transition' && ['revoked', 'expired', 'paused'].includes(e.to)) ||
    (e.type === 'turn.transition' && ['expired', 'returned'].includes(e.to)));
  assert.ok(ends.length > 0);
  assert.equal(ends.every(e => typeof e.reason === 'string' && e.reason !== 'UNKNOWN' && REASON_CODES.includes(e.reason)), true);
});

test('Ленивое истечение offer/lease без предварительного poll: typed EXPIRED и очистка слота/устройства при следующей операции', () => {
  const clock = new ManualClock(0);
  const events = [];
  let n = 0;
  const model = new PlayCoordinator({
    sessionId: 'sess-lazy', now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
    offerTtlMs: 500, acceptTtlMs: 1000, activeLeaseMs: 1000,
  });
  assert.equal(model.prepareSession({roomRef: 'room-lazy', hostId: 'A', participants: ['A', 'B', 'C']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'g'}, consent: true}).ok, true);
  // Offer expiry handled lazily by acceptGrant (without poll): EXPIRED + slot released.
  const off = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(off.ok, true);
  clock.set(500);
  const late = model.acceptGrant({participantId: 'B', grantId: off.grant.grantId, generation: off.grant.generation});
  assert.equal(late.ok, false);
  assert.equal(late.code, 'EXPIRED');
  assert.equal(late.reason, 'OFFER_EXPIRED');
  assert.equal(model.slots.ownerOf(2), null);
  assert.equal(model.grants.liveCount(), 0);
  // Active grant/device lease lazy expiry reconciled by the next offerGrant.
  const g = model.offerGrant({participantId: 'B', slot: 2, mode: 'pad', actorId: 'A'});
  assert.equal(g.ok, true);
  const acc = model.acceptGrant({participantId: 'B', grantId: g.grant.grantId, generation: g.grant.generation});
  assert.equal(acc.ok, true);
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: g.grant.grantId, generation: g.grant.generation, round: 0, seq: 1, report: {mask: 1}}).ok, true);
  const devId = acc.device.deviceId;
  clock.set(1500); // exact grant/device lease boundary
  const offC = model.offerGrant({participantId: 'C', slot: 3, mode: 'keyboard', actorId: 'A'});
  assert.equal(offC.ok, true);
  assert.equal(model.grants.stateOf(g.grant.grantId), 'None');
  assert.equal(model.grants.ended(g.grant.grantId).reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(model.devices.get(devId).state, 'ConnectedNeutral');
  assert.equal(model.slots.ownerOf(2), null);
  assert.equal(model.slots.ownerOf(3), 'C');
  assert.equal(model.bindings.size, 0);
  // A16: lazy expiry reconciles cleanup and classifies the old target as EXPIRED.
  const afterLazy = model.applyInput({participantId: 'B', epoch: 1, grantId: g.grant.grantId, generation: g.grant.generation, round: 0, seq: 2, report: {mask: 1}});
  assert.equal(afterLazy.ok, false);
  assert.equal(afterLazy.code, 'EXPIRED');
  assert.equal(afterLazy.reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: g.grant.grantId, generation: g.grant.generation + 1, round: 0, seq: 2, report: {mask: 1}}).code, 'STALE_GENERATION');
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: 'unknown-grant', generation: g.grant.generation, round: 0, seq: 2, report: {mask: 1}}).code, 'STALE_GENERATION');
  assert.equal(model.devices.get(devId).state, 'ConnectedNeutral');
  assert.equal(model.slots.ownerOf(2), null);
  // Safe pause blocks host switch proposals until explicit resume.
  assert.equal(model.pauseSessionInput({reason: 'VIDEO_UNAVAILABLE'}).ok, true);
  assert.equal(model.slots.ownerOf(3), null);
  assert.equal(model.proposeHostSwitch({participantId: 'C', newHostId: 'B'}).code, 'INVALID_STATE');
  assert.equal(model.resumeSessionInput({participantId: 'A', consent: true}).ok, true);
  assert.equal(model.proposeHostSwitch({participantId: 'C', newHostId: 'B'}).ok, true);
});

test('A16 GrantManager: expiredTarget/admitInput — точное и ленивое истечение → EXPIRED, unknown/wrong gen/revoked → STALE_GENERATION, history 64/close/fence', () => {
  // Exact active lease boundary on admitInput: EXPIRED with the lease reason.
  let t = 0;
  let n = 0;
  const grants = new GrantManager({
    sessionId: 'sess-a16-g', hostEpoch: 1, now: () => t,
    idFactory: () => `ag${++n}`, offerTtlMs: 1000, acceptTtlMs: 1000, activeLeaseMs: 100,
  });
  const ctx = {sessionId: 'sess-a16-g', epoch: 1};
  const mk = (manager, c, participantId, slot) => {
    const off = manager.offer({...c, participantId, slot, mode: 'pad'});
    assert.equal(off.ok, true);
    assert.equal(manager.accept({...c, grantId: off.grant.grantId, generation: off.grant.generation, participantId}).ok, true);
    assert.equal(manager.activate({...c, grantId: off.grant.grantId, generation: off.grant.generation}).ok, true);
    return {grantId: off.grant.grantId, generation: off.grant.generation};
  };
  const exact = mk(grants, ctx, 'alice', 1);
  assert.equal(grants.expiredTarget(exact.grantId, exact.generation), null);
  t = 99;
  assert.equal(grants.poll().ended.length, 0);
  t = 100;
  const hit = grants.admitInput({...ctx, ...exact, round: 0, seq: 1});
  assert.equal(hit.ok, false);
  assert.equal(hit.code, 'EXPIRED');
  assert.equal(hit.reason, 'HEARTBEAT_TIMEOUT');
  const endedExact = grants.expiredTarget(exact.grantId, exact.generation);
  assert.ok(endedExact);
  assert.equal(endedExact.to, 'Expired');
  assert.equal(endedExact.reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(grants.expiredTarget(exact.grantId, exact.generation + 1), null);
  assert.equal(grants.admitInput({...ctx, grantId: exact.grantId, generation: exact.generation + 1, round: 0, seq: 1}).code, 'STALE_GENERATION');
  assert.equal(grants.admitInput({...ctx, grantId: 'unknown-grant', generation: 1, round: 0, seq: 1}).code, 'STALE_GENERATION');

  // Lazy expiry triggered by another grant's input: the old target is EXPIRED,
  // not STALE_GENERATION; revoked targets stay STALE_GENERATION.
  let lt = 0;
  let m = 0;
  const lazy = new GrantManager({
    sessionId: 'sess-a16-lazy', hostEpoch: 1, now: () => lt,
    idFactory: () => `lz${++m}`, offerTtlMs: 1000, acceptTtlMs: 1000, activeLeaseMs: 100,
  });
  const lctx = {sessionId: 'sess-a16-lazy', epoch: 1};
  const lA = mk(lazy, lctx, 'alice', 1);
  const lB = mk(lazy, lctx, 'bob', 2);
  lt = 50;
  assert.equal(lazy.admitInput({...lctx, ...lB, round: 0, seq: 1}).ok, true); // B lease → 150
  lt = 100;
  // B's packet lazily expires A (deadline 100) without poll().
  assert.equal(lazy.admitInput({...lctx, ...lB, round: 0, seq: 2}).ok, true);
  assert.equal(lazy.stateOf(lA.grantId), 'None');
  assert.equal(lazy.expiredTarget(lA.grantId, lA.generation).reason, 'HEARTBEAT_TIMEOUT');
  const lateA = lazy.admitInput({...lctx, ...lA, round: 0, seq: 1});
  assert.equal(lateA.ok, false);
  assert.equal(lateA.code, 'EXPIRED');
  assert.equal(lateA.reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(lazy.admitInput({...lctx, ...lA, round: 0, seq: 1, generation: lA.generation + 1}).code, 'STALE_GENERATION');
  assert.equal(lazy.admitInput({...lctx, grantId: 'unknown-grant', generation: 1, round: 0, seq: 1}).code, 'STALE_GENERATION');
  // Revoked grant is not expired.
  assert.equal(lazy.revoke({...lctx, ...lB}).ok, true);
  assert.equal(lazy.expiredTarget(lB.grantId, lB.generation), null);
  assert.equal(lazy.admitInput({...lctx, ...lB, round: 0, seq: 3}).code, 'STALE_GENERATION');
  // Closed manager fences the context first.
  assert.equal(lazy.close().ok, true);
  assert.equal(lazy.admitInput({...lctx, ...lA, round: 0, seq: 1}).code, 'STALE_SESSION');

  // Bounded history (64): once an expired entry is evicted, classification
  // falls back to STALE_GENERATION; newer entries are still EXPIRED.
  let ht = 0;
  let k = 0;
  const hist = new GrantManager({
    sessionId: 'sess-a16-hist', hostEpoch: 1, now: () => ht,
    idFactory: () => `h${++k}`, offerTtlMs: 1000, acceptTtlMs: 1000, activeLeaseMs: 100,
  });
  const hctx = {sessionId: 'sess-a16-hist', epoch: 1};
  const expiredIds = [];
  for (let i = 0; i < 65; i++) {
    const participantId = `p${i % 4}`;
    const off = hist.offer({...hctx, participantId, slot: 1, mode: 'pad'});
    assert.equal(off.ok, true, `offer ${i}`);
    assert.equal(hist.accept({...hctx, grantId: off.grant.grantId, generation: off.grant.generation, participantId}).ok, true, `accept ${i}`);
    assert.equal(hist.activate({...hctx, grantId: off.grant.grantId, generation: off.grant.generation}).ok, true, `activate ${i}`);
    ht += 100;
    assert.equal(hist.poll().ended.length, 1, `expire ${i}`);
    expiredIds.push({grantId: off.grant.grantId, generation: off.grant.generation});
  }
  assert.equal(hist.history.length, 64);
  assert.equal(hist.expiredTarget(expiredIds[0].grantId, expiredIds[0].generation), null);
  assert.equal(hist.ended(expiredIds[0].grantId), null);
  assert.equal(hist.admitInput({...hctx, ...expiredIds[0], round: 0, seq: 1}).code, 'STALE_GENERATION');
  assert.equal(hist.expiredTarget(expiredIds[1].grantId, expiredIds[1].generation).reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(hist.admitInput({...hctx, ...expiredIds[1], round: 0, seq: 1}).code, 'EXPIRED');
  // fenceEpoch revokes live grants (Revoked, not Expired); old epoch is fenced by context.
  assert.equal(hist.fenceEpoch(2, {reason: 'HOST_SWITCH'}).ok, true);
  const hctx2 = {sessionId: 'sess-a16-hist', epoch: 2};
  const fencedOffer = hist.offer({...hctx2, participantId: 'fenced', slot: 1, mode: 'pad'});
  assert.equal(fencedOffer.ok, true);
  assert.equal(hist.accept({...hctx2, grantId: fencedOffer.grant.grantId, generation: fencedOffer.grant.generation, participantId: 'fenced'}).ok, true);
  assert.equal(hist.activate({...hctx2, grantId: fencedOffer.grant.grantId, generation: fencedOffer.grant.generation}).ok, true);
  assert.equal(hist.admitInput({...hctx2, ...expiredIds[2], round: 0, seq: 1}).code, 'EXPIRED');
  assert.equal(hist.fenceEpoch(3, {reason: 'HOST_SWITCH'}).ok, true);
  assert.equal(hist.expiredTarget(fencedOffer.grant.grantId, fencedOffer.grant.generation), null);
  assert.equal(hist.ended(fencedOffer.grant.grantId).to, 'Revoked');
  assert.equal(hist.admitInput({sessionId: 'sess-a16-hist', epoch: 2, grantId: fencedOffer.grant.grantId, generation: fencedOffer.grant.generation, round: 0, seq: 1}).code, 'STALE_EPOCH');
  assert.equal(hist.admitInput({sessionId: 'sess-a16-hist', epoch: 3, grantId: fencedOffer.grant.grantId, generation: fencedOffer.grant.generation, round: 0, seq: 1}).code, 'STALE_GENERATION');
  assert.equal(hist.close().ok, true);
  assert.equal(hist.admitInput({sessionId: 'sess-a16-hist', epoch: 3, ...expiredIds[2], round: 0, seq: 1}).code, 'STALE_SESSION');
});

test('A16 координатор: ленивое истечение A при snapshot/input B на границе lease → applySnapshot A = EXPIRED, устройство neutral, слот свободен', () => {
  function world(prefix) {
    const clock = new ManualClock(0);
    const events = [];
    let n = 0;
    const backend = new MockDeviceBackend({physicalXInput: [0]});
    const model = new PlayCoordinator({
      sessionId: `sess-a16-${prefix}`, now: () => clock.now(), onEvent: e => events.push(e), idFactory: () => ++n,
      backend, offerTtlMs: 5000, acceptTtlMs: 5000, activeLeaseMs: 1000,
    });
    assert.equal(model.prepareSession({roomRef: `room-a16-${prefix}`, hostId: 'H', participants: ['H', 'A', 'B', 'C']}).ok, true);
    assert.equal(model.activateSession({target: {id: 'game-a16'}, consent: true}).ok, true);
    const grantTo = (participantId, slot) => {
      const off = model.offerGrant({participantId, slot, mode: 'pad', actorId: 'H'});
      assert.equal(off.ok, true);
      const acc = model.acceptGrant({participantId, grantId: off.grant.grantId, generation: off.grant.generation});
      assert.equal(acc.ok, true);
      assert.equal(model.applyInput({
        participantId, epoch: 1, grantId: off.grant.grantId, generation: off.grant.generation,
        round: 0, seq: 1, report: neutralSnapshot('pad'),
      }).ok, true);
      return {participantId, grantId: off.grant.grantId, generation: off.grant.generation,
        deviceId: acc.device.deviceId, handle: acc.device.backendHandle};
    };
    const A = grantTo('A', 2);
    const B = grantTo('B', 3);
    // Renew B later so its lease outlives A: A deadline 1000, B deadline 1600.
    clock.set(600);
    assert.equal(model.applyInput({
      participantId: 'B', epoch: 1, grantId: B.grantId, generation: B.generation,
      round: 0, seq: 2, report: neutralSnapshot('pad'),
    }).ok, true);
    return {clock, events, backend, model, A, B};
  }
  const changedSnap = () => {
    const snap = neutralSnapshot('pad');
    snap.buttons[0] = 1;
    return snap;
  };

  // now < A.leaseDeadline: A is still live and its snapshot applies; B snapshot does not expire it.
  {
    const {clock, model, A, B, backend} = world('lt');
    assert.equal(model.grants.get(A.grantId).leaseDeadline, 1000);
    assert.equal(model.grants.get(B.grantId).leaseDeadline, 1600);
    clock.set(999);
    const snapB = model.applySnapshot({participantId: 'B', epoch: 1, grantId: B.grantId, generation: B.generation, round: 0, seq: 3, snapshot: changedSnap()});
    assert.equal(snapB.ok, true, JSON.stringify(snapB));
    assert.equal(model.grants.get(A.grantId).state, 'Active');
    const appliedBefore = backend.device(A.handle).appliedCount;
    const snapA = model.applySnapshot({participantId: 'A', epoch: 1, grantId: A.grantId, generation: A.generation, round: 0, seq: 2, snapshot: changedSnap()});
    assert.equal(snapA.ok, true, JSON.stringify(snapA));
    assert.equal(backend.device(A.handle).appliedCount, appliedBefore + 1);
    assert.equal(model.slots.ownerOf(2), 'A');
    assert.equal(model.devices.get(A.deviceId).state, 'ConnectedActive');
  }

  // now == A.leaseDeadline and now > A.leaseDeadline: B snapshot lazily expires and cleans A;
  // A snapshot/input are EXPIRED/HEARTBEAT_TIMEOUT, never STALE_GENERATION.
  for (const [index, now] of [[0, 1000], [1, 1001]]) {
    const {clock, model, A, B, backend} = world(`boundary${index}`);
    clock.set(now);
    const appliedBBefore = backend.device(B.handle).appliedCount;
    const snapB = model.applySnapshot({participantId: 'B', epoch: 1, grantId: B.grantId, generation: B.generation, round: 0, seq: 3, snapshot: changedSnap()});
    assert.equal(snapB.ok, true, `snapshot B at ${now}: ${JSON.stringify(snapB)}`);
    assert.equal(backend.device(B.handle).appliedCount, appliedBBefore + 1);
    // A was lazily expired and cleaned up by B's snapshot without an explicit poll().
    assert.equal(model.grants.get(A.grantId), null);
    const endedA = model.grants.ended(A.grantId);
    assert.equal(endedA.to, 'Expired');
    assert.equal(endedA.reason, 'HEARTBEAT_TIMEOUT');
    assert.equal(model.grants.expiredTarget(A.grantId, A.generation).to, 'Expired');
    assert.equal(model.cleanedGrants.has(A.grantId), true);
    assert.equal(model.devices.get(A.deviceId).state, 'ConnectedNeutral');
    assert.equal(model.devices.stats.destroyed, 0, 'device is neutralized, not destroyed');
    assert.equal(model.slots.ownerOf(2), null);
    assert.equal(model.slots.hasPermission(2, 'pad'), false);
    assert.equal(model.bindings.has(A.grantId), false);
    const appliedABefore = backend.device(A.handle).appliedCount;
    const lateA = model.applySnapshot({participantId: 'A', epoch: 1, grantId: A.grantId, generation: A.generation, round: 0, seq: 2, snapshot: changedSnap()});
    assert.equal(lateA.ok, false, `now=${now}`);
    assert.equal(lateA.code, 'EXPIRED', `now=${now}`);
    assert.equal(lateA.reason, 'HEARTBEAT_TIMEOUT');
    assert.equal(lateA.grantId, A.grantId);
    assert.equal(lateA.generation, A.generation);
    assert.equal(backend.device(A.handle).appliedCount, appliedABefore, 'expired snapshot must not reach backend');
    // Wrong generation / unknown target stay STALE_GENERATION.
    assert.equal(model.applySnapshot({participantId: 'A', epoch: 1, grantId: A.grantId, generation: A.generation + 1, round: 0, seq: 2, snapshot: changedSnap()}).code, 'STALE_GENERATION');
    assert.equal(model.applySnapshot({participantId: 'A', epoch: 1, grantId: 'unknown-grant', generation: A.generation, round: 0, seq: 2, snapshot: changedSnap()}).code, 'STALE_GENERATION');
    // applyInput classifies the expired target the same way; B stays active.
    const lateInput = model.applyInput({participantId: 'A', epoch: 1, grantId: A.grantId, generation: A.generation, round: 0, seq: 2, report: changedSnap()});
    assert.equal(lateInput.ok, false);
    assert.equal(lateInput.code, 'EXPIRED');
    assert.equal(lateInput.reason, 'HEARTBEAT_TIMEOUT');
    assert.equal(model.grants.get(B.grantId).state, 'Active');
    assert.equal(model.slots.ownerOf(3), 'B');
    assert.equal(model.devices.get(B.deviceId).state, 'ConnectedActive');
  }

  // Single applySnapshot exactly at the lease boundary (no prior poll/snapshot) → EXPIRED + cleanup.
  {
    const {clock, model, A, backend} = world('single');
    clock.set(1000);
    const appliedBefore = backend.device(A.handle).appliedCount;
    const res = model.applySnapshot({participantId: 'A', epoch: 1, grantId: A.grantId, generation: A.generation, round: 0, seq: 2, snapshot: changedSnap()});
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EXPIRED');
    assert.equal(res.reason, 'HEARTBEAT_TIMEOUT');
    assert.equal(backend.device(A.handle).appliedCount, appliedBefore);
    assert.equal(model.devices.get(A.deviceId).state, 'ConnectedNeutral');
    assert.equal(model.slots.ownerOf(2), null);
    assert.equal(model.grants.ended(A.grantId).to, 'Expired');
    assert.equal(model.bindings.has(A.grantId), false);
  }

  // Revoked target → STALE_GENERATION (expiredTarget does not classify Revoked).
  {
    const {model, B} = world('revoked');
    assert.equal(model.revokeGrant({grantId: B.grantId, generation: B.generation, actorId: 'H', reason: 'USER_REVOKE'}).ok, true);
    const res = model.applySnapshot({participantId: 'B', epoch: 1, grantId: B.grantId, generation: B.generation, round: 0, seq: 3, snapshot: changedSnap()});
    assert.equal(res.ok, false);
    assert.equal(res.code, 'STALE_GENERATION');
    assert.equal(model.grants.expiredTarget(B.grantId, B.generation), null);
  }
});

test('A16 координатор: switchProfile/switchDevice после ленивого expiry → EXPIRED, неверный generation → STALE_GENERATION', () => {
  const clock = new ManualClock(0);
  let n = 0;
  const backend = new MockDeviceBackend({physicalXInput: [0]});
  const model = new PlayCoordinator({
    sessionId: 'sess-a16-switch', now: () => clock.now(), idFactory: () => ++n,
    backend, offerTtlMs: 5000, acceptTtlMs: 5000, activeLeaseMs: 1000,
  });
  assert.equal(model.prepareSession({roomRef: 'room-a16-switch', hostId: 'H', participants: ['H', 'A', 'B']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-a16'}, consent: true}).ok, true);
  const grant = (participantId, slot) => {
    const off = model.offerGrant({participantId, slot, mode: 'pad', actorId: 'H'});
    assert.equal(off.ok, true);
    const acc = model.acceptGrant({participantId, grantId: off.grant.grantId, generation: off.grant.generation});
    assert.equal(acc.ok, true);
    return {participantId, grantId: off.grant.grantId, generation: off.grant.generation,
      deviceId: acc.device.deviceId, handle: acc.device.backendHandle};
  };
  const A = grant('A', 2);
  const B = grant('B', 3);
  clock.set(600);
  assert.equal(model.applyInput({participantId: 'B', epoch: 1, grantId: B.grantId, generation: B.generation, round: 0, seq: 1, report: neutralSnapshot('pad')}).ok, true);
  // At A's exact deadline B's snapshot lazily expires and cleans A.
  clock.set(1000);
  assert.equal(model.applySnapshot({participantId: 'B', epoch: 1, grantId: B.grantId, generation: B.generation, round: 0, seq: 2, snapshot: neutralSnapshot('pad')}).ok, true);
  assert.equal(model.devices.get(A.deviceId).state, 'ConnectedNeutral');
  const switchFields = {participantId: 'A', grantId: A.grantId, generation: A.generation, round: 0};
  const switched = model.switchProfile({
    ...switchFields, profile: 'xbox-360-wired', snapshot: neutralSnapshot('pad'), seq: 2,
  });
  assert.equal(switched.ok, false);
  assert.equal(switched.code, 'EXPIRED');
  assert.equal(switched.reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(model.bindings.has(A.grantId), false);
  assert.equal(model.slots.ownerOf(2), null);
  assert.equal(model.switchProfile({
    ...switchFields, generation: A.generation + 1, profile: 'xbox-360-wired', snapshot: neutralSnapshot('pad'), seq: 2,
  }).code, 'STALE_GENERATION');
  assert.equal(model.switchProfile({
    ...switchFields, grantId: 'unknown-grant', profile: 'xbox-360-wired', snapshot: neutralSnapshot('pad'), seq: 2,
  }).code, 'STALE_GENERATION');

  // switchProfile itself triggers lazy expiry at the exact deadline (no prior poll/snapshot).
  const clock2 = new ManualClock(0);
  let m = 0;
  const model2 = new PlayCoordinator({
    sessionId: 'sess-a16-switch2', now: () => clock2.now(), idFactory: () => ++m,
    backend: new MockDeviceBackend({physicalXInput: [0]}), offerTtlMs: 5000, acceptTtlMs: 5000, activeLeaseMs: 1000,
  });
  assert.equal(model2.prepareSession({roomRef: 'room-a16-switch2', hostId: 'H', participants: ['H', 'A']}).ok, true);
  assert.equal(model2.activateSession({target: {id: 'game-a16'}, consent: true}).ok, true);
  const off = model2.offerGrant({participantId: 'A', slot: 2, mode: 'pad', actorId: 'H'});
  assert.equal(off.ok, true);
  const acc = model2.acceptGrant({participantId: 'A', grantId: off.grant.grantId, generation: off.grant.generation});
  assert.equal(acc.ok, true);
  clock2.set(1000);
  const direct = model2.switchProfile({
    participantId: 'A', grantId: off.grant.grantId, generation: off.grant.generation, round: 0,
    profile: 'xbox-360-wired', snapshot: neutralSnapshot('pad'), seq: 1,
  });
  assert.equal(direct.ok, false);
  assert.equal(direct.code, 'EXPIRED');
  assert.equal(direct.reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(model2.devices.get(acc.device.deviceId).state, 'ConnectedNeutral');
  assert.equal(model2.slots.ownerOf(2), null);
  const devSwitch = model2.switchDevice({
    participantId: 'A', grantId: off.grant.grantId, generation: off.grant.generation, round: 0,
    type: 'keyboard', profile: 'keychron-q6', snapshot: {type: 'keyboard', keys: [], modifiers: 0},
    seq: 1, actorId: 'H',
  });
  assert.equal(devSwitch.ok, false);
  assert.equal(devSwitch.code, 'EXPIRED');
  assert.equal(devSwitch.reason, 'HEARTBEAT_TIMEOUT');
});

test('A16 TurnManager/координатор: истёкшая цель (expired/lastEnded) → EXPIRED/TURN_EXPIRED; неверный id/generation/returned/cleanup → STALE_GENERATION', () => {
  const clock = new ManualClock(0);
  let n = 0;
  const turns = new TurnManager({
    sessionId: 'sess-turn-a16', hostEpoch: 1, now: () => clock.now(),
    idFactory: () => `t${++n}`, inviteTtlMs: 1000, turnTtlMs: 2000, maxTurnMs: 10000,
  });
  const ctx = {sessionId: 'sess-turn-a16', epoch: 1};
  // Invitation expiry observed by poll: exact target is EXPIRED for accept/extend/returnTurn.
  const i1 = turns.invite({...ctx, participantId: 'alice', slot: 1});
  clock.set(1000);
  assert.equal(turns.poll().ended.length, 1);
  for (const call of [
    () => turns.accept({...ctx, turnId: i1.turn.turnId, generation: i1.turn.generation, participantId: 'alice'}),
    () => turns.extend({...ctx, turnId: i1.turn.turnId, generation: i1.turn.generation, extraMs: 10}),
    () => turns.returnTurn({...ctx, turnId: i1.turn.turnId, generation: i1.turn.generation, participantId: 'alice'}),
  ]) {
    const res = call();
    assert.equal(res.ok, false);
    assert.equal(res.code, 'EXPIRED');
    assert.equal(res.reason, 'TURN_EXPIRED');
  }
  // Wrong generation / unknown id → STALE_GENERATION.
  assert.equal(turns.accept({...ctx, turnId: i1.turn.turnId, generation: i1.turn.generation + 1, participantId: 'alice'}).code, 'STALE_GENERATION');
  assert.equal(turns.accept({...ctx, turnId: 'no-such-turn', generation: 1, participantId: 'alice'}).code, 'STALE_GENERATION');
  assert.equal(turns.extend({...ctx, turnId: i1.turn.turnId, generation: i1.turn.generation + 1, extraMs: 10}).code, 'STALE_GENERATION');
  assert.equal(turns.returnTurn({...ctx, turnId: 'no-such-turn', generation: i1.turn.generation, participantId: 'alice'}).code, 'STALE_GENERATION');

  // Running deadline: a wrong-target call lazily expires and clears the current turn (STALE for the wrong target);
  // the exact expired target afterwards is EXPIRED.
  const i2 = turns.invite({...ctx, participantId: 'alice', slot: 1});
  assert.equal(turns.accept({...ctx, turnId: i2.turn.turnId, generation: i2.turn.generation, participantId: 'alice'}).ok, true);
  clock.set(turns.current().deadline);
  const wrong = turns.extend({...ctx, turnId: 'other-turn', generation: 1, extraMs: 10});
  assert.equal(wrong.ok, false);
  assert.equal(wrong.code, 'STALE_GENERATION');
  assert.equal(turns.status().state, 'NoTurn');
  assert.equal(turns.status().lastEnded.to, 'Expired');
  assert.equal(turns.status().lastEnded.reason, 'TURN_EXPIRED');
  assert.equal(turns.status().lastEnded.turnId, i2.turn.turnId);
  const lateExtend = turns.extend({...ctx, turnId: i2.turn.turnId, generation: i2.turn.generation, extraMs: 10});
  assert.equal(lateExtend.ok, false);
  assert.equal(lateExtend.code, 'EXPIRED');
  assert.equal(lateExtend.reason, 'TURN_EXPIRED');
  assert.equal(turns.accept({...ctx, turnId: i2.turn.turnId, generation: i2.turn.generation, participantId: 'alice'}).code, 'EXPIRED');

  // Returned turn (not Expired) → STALE_GENERATION.
  const i3 = turns.invite({...ctx, participantId: 'bob', slot: 2});
  assert.equal(turns.accept({...ctx, turnId: i3.turn.turnId, generation: i3.turn.generation, participantId: 'bob'}).ok, true);
  assert.equal(turns.returnTurn({...ctx, turnId: i3.turn.turnId, generation: i3.turn.generation, participantId: 'bob'}).ok, true);
  assert.equal(turns.extend({...ctx, turnId: i3.turn.turnId, generation: i3.turn.generation, extraMs: 10}).code, 'STALE_GENERATION');
  assert.equal(turns.accept({...ctx, turnId: i3.turn.turnId, generation: i3.turn.generation, participantId: 'bob'}).code, 'STALE_GENERATION');

  // cleanup() clears lastEnded: an evicted expired target falls back to STALE_GENERATION.
  const i4 = turns.invite({...ctx, participantId: 'alice', slot: 1});
  clock.set(clock.now() + 1000);
  assert.equal(turns.poll().ended.length, 1);
  assert.equal(turns.cleanup().cleared, true);
  assert.equal(turns.extend({...ctx, turnId: i4.turn.turnId, generation: i4.turn.generation, extraMs: 10}).code, 'STALE_GENERATION');
  assert.equal(turns.accept({...ctx, turnId: i4.turn.turnId, generation: i4.turn.generation, participantId: 'alice'}).code, 'STALE_GENERATION');

  // Coordinator: accept/extend/return classify an already expired turn as EXPIRED,
  // and an expired wrong target as STALE_GENERATION.
  const cclock = new ManualClock(0);
  let c = 0;
  const model = new PlayCoordinator({
    sessionId: 'sess-turn-a16-c', now: () => cclock.now(), idFactory: () => ++c,
    turnRequired: true, offerTtlMs: 5000, acceptTtlMs: 5000, activeLeaseMs: 5000,
    turnInviteTtlMs: 1000, turnTtlMs: 1000, maxTurnMs: 10000,
  });
  assert.equal(model.prepareSession({roomRef: 'room-turn-a16', hostId: 'H', participants: ['H', 'A']}).ok, true);
  assert.equal(model.activateSession({target: {id: 'game-turn-a16'}, consent: true}).ok, true);
  const inv = model.inviteTurn({participantId: 'A', slot: 2, actorId: 'H'});
  assert.equal(inv.ok, true);
  assert.equal(model.acceptTurn({participantId: 'A', turnId: inv.turn.turnId, generation: inv.turn.generation}).ok, true);
  cclock.set(1000);
  assert.equal(model.poll().turns.length, 1);
  const expiredExtend = model.extendTurn({turnId: inv.turn.turnId, generation: inv.turn.generation, extraMs: 100, actorId: 'H'});
  assert.equal(expiredExtend.ok, false);
  assert.equal(expiredExtend.code, 'EXPIRED');
  assert.equal(expiredExtend.reason, 'TURN_EXPIRED');
  assert.equal(model.returnTurn({turnId: inv.turn.turnId, generation: inv.turn.generation, actorId: 'A'}).code, 'EXPIRED');
  assert.equal(model.acceptTurn({participantId: 'A', turnId: inv.turn.turnId, generation: inv.turn.generation}).code, 'EXPIRED');
  assert.equal(model.extendTurn({turnId: inv.turn.turnId, generation: inv.turn.generation + 1, extraMs: 100, actorId: 'H'}).code, 'STALE_GENERATION');
  assert.equal(model.returnTurn({turnId: 'unknown-turn', generation: inv.turn.generation, actorId: 'A'}).code, 'STALE_GENERATION');
});

test('Адаптер craftlink.play.v1 -> модель: только чтение, без изменения PlaySession', () => {
  assert.deepEqual(legacyModeDevices('pad'), ['pad']);
  assert.deepEqual(legacyModeDevices('pointer'), ['mouse']);
  assert.deepEqual(legacyModeDevices('actions'), ['keyboard']);
  assert.deepEqual(legacyModeDevices('both'), ['keyboard', 'mouse']);
  assert.equal(legacyModeDevices('nope'), null);
  assert.equal(legacyPhaseToState('watch'), 'None');
  assert.equal(legacyPhaseToState('offered'), 'Offered');
  assert.equal(legacyPhaseToState('waiting'), 'Accepted');
  assert.equal(legacyPhaseToState('active'), 'Active');
  assert.equal(legacyPhaseToState('paused'), 'Paused');
  assert.equal(legacyPhaseToState('bogus'), null);
  assert.equal(legacyReasonToModel('stopped'), 'USER_REVOKE');
  assert.equal(legacyReasonToModel('timeout'), 'HEARTBEAT_TIMEOUT');
  assert.equal(legacyReasonToModel('OFFER_EXPIRED'), 'OFFER_EXPIRED');
  assert.equal(legacyReasonToModel('mystery'), 'UNKNOWN');
  const snap = {
    sharing: true, reason: 'timeout', remote: false,
    peers: [
      {peer: 'friend-1', channel: 'wire', phase: 'active', grant: '11111111-1111-1111-1111-111111111111', mode: 'pad', slot: 2},
      {peer: 'friend-2', channel: 'wire', phase: 'offered', grant: '22222222-2222-2222-2222-222222222222', mode: 'pointer', slot: 3},
      {peer: 'friend-3', channel: 'wire', phase: 'watch', grant: '', mode: '', slot: 0},
    ],
  };
  const mapped = fromLegacySnapshot(snap, {sessionId: 'sess-legacy', hostEpoch: 1});
  assert.equal(mapped.ok, true);
  assert.equal(mapped.legacy, true);
  assert.equal(mapped.sharing, true);
  assert.equal(mapped.reason, 'HEARTBEAT_TIMEOUT');
  assert.equal(mapped.grants.length, 2);
  assert.deepEqual(mapped.grants[0], {
    source: 'craftlink.play.v1', legacy: true, sessionId: 'sess-legacy', hostEpoch: 1,
    grantId: '11111111-1111-1111-1111-111111111111', participantId: 'friend-1', logicalSlot: 2,
    mode: 'pad', modes: ['pad'], state: 'Active', diagState: 'active',
  });
  assert.equal(mapped.grants[1].state, 'Offered');
  assert.deepEqual(mapped.grants[1].modes, ['mouse']);
  const both = fromLegacyPeer({peer: 'x', phase: 'active', mode: 'both', slot: 1, grant: 'g'}, {sessionId: 's'});
  assert.equal(both.ok, true);
  assert.equal(both.descriptor.modes.length, 2);
  assert.equal(fromLegacyPeer({peer: 'x', phase: 'active', mode: 'both', slot: 9, grant: 'g'}, {sessionId: 's'}).code, 'INVALID_ARGUMENT');
  assert.equal(fromLegacyPeer({peer: 'x', phase: 'weird', mode: 'pad', slot: 1, grant: 'g'}, {sessionId: 's'}).code, 'INVALID_ARGUMENT');
  assert.equal(fromLegacySnapshot(null, {sessionId: 's'}).code, 'INVALID_ARGUMENT');
  // Existing PlaySession runtime remains present and independent.
  const {PlaySession} = require('../src/play/session.cjs');
  assert.equal(typeof PlaySession, 'function');
});
