'use strict';

// RP-01B — координатор независимых FSM: GameSession + SlotTable +
// GrantManager + TurnManager + DeviceManager (mock backend).
//
// Он не заменяет текущий PlaySession (фасад/сеть остаются до RP-04/05), а
// связывает модели в детерминированные транзакции: host switch с остановкой
// старого ввода до активации нового, turn expiry -> revoke -> neutral (без
// destroy), per-slot разрешения pad/keyboard/mouse, K+M эксклюзивность.

const {randomUUID} = require('node:crypto');
const {
  ok, fail, explicitReason, normalizeReason, validId, validSlot, validPositiveInt,
  DEVICE_TYPE_SET, defaultNow, createEmitter,
} = require('./reasons.cjs');
const {validateSnapshot, neutralSnapshot} = require('./snapshot.cjs');
const {GameSession} = require('./game-session.cjs');
const {GrantManager} = require('./grants.cjs');
const {TurnManager} = require('./turns.cjs');
const {DeviceManager, MockDeviceBackend} = require('./devices.cjs');
const {SlotTable} = require('./slots.cjs');

class PlayCoordinator {
  constructor({
    sessionId, now = defaultNow, onEvent = null, backend = null, idFactory = null,
    turnRequired = false, offerTtlMs = 40000, acceptTtlMs = 12000, activeLeaseMs = 350,
    turnInviteTtlMs = 15000, turnTtlMs = 30000, maxTurnMs = 600000,
    switchTimeoutMs = 15000, exclusiveKeyboardMouse = true, deviceLeaseMs = null,
  } = {}) {
    this.now = typeof now === 'function' ? now : defaultNow;
    this.emit = createEmitter(onEvent, this.now);
    const rawId = typeof idFactory === 'function' ? idFactory : randomUUID;
    let local = 0;
    const nextId = () => {
      const value = rawId();
      return value === undefined || value === null ? `id${++local}` : String(value);
    };
    this.sessionId = validId(sessionId) ? sessionId : `sess-${nextId()}`.slice(0, 64);
    this.turnRequired = turnRequired === true;
    this.activeLeaseMs = validPositiveInt(activeLeaseMs) ? activeLeaseMs : 350;
    const prefix = tag => () => `${tag}-${nextId()}`.slice(0, 64);
    this.session = new GameSession({sessionId: this.sessionId, now: this.now, onEvent, idFactory: prefix('switch'), switchTimeoutMs});
    this.grants = new GrantManager({
      sessionId: this.sessionId, hostEpoch: 0, now: this.now, onEvent,
      idFactory: prefix('grant'), offerTtlMs, acceptTtlMs, activeLeaseMs: this.activeLeaseMs,
      exclusiveKeyboardMouse,
    });
    this.turns = new TurnManager({
      sessionId: this.sessionId, hostEpoch: 0, now: this.now, onEvent,
      idFactory: prefix('turn'), inviteTtlMs: turnInviteTtlMs, turnTtlMs, maxTurnMs,
    });
    const lease = deviceLeaseMs === null || deviceLeaseMs === undefined ? this.activeLeaseMs : deviceLeaseMs;
    this.devices = new DeviceManager({
      sessionId: this.sessionId, hostEpoch: 0, now: this.now, onEvent,
      backend: backend || new MockDeviceBackend(), idFactory: prefix('dev'), activeLeaseMs: lease,
    });
    this.slots = new SlotTable({now: this.now, onEvent});
    this.epoch = 0;
    this.bindings = new Map();
    this.cleanedGrants = new Set();
  }

  // ---------------------------------------------------------------- session

  prepareSession({sessionId, roomRef, hostId, participants} = {}) {
    const res = this.session.prepare({sessionId, roomRef, hostId, participants});
    if (!res.ok) return res;
    return ok({session: res.session});
  }

  activateSession({participantId, target, consent = true} = {}) {
    const res = this.session.activate({participantId, target, consent});
    if (!res.ok) return res;
    const synced = this.#syncEpoch();
    if (!synced.ok) return synced;
    return ok({session: this.session.snapshot()});
  }

  // Fence local managers to the session hostEpoch. Old grants/turns/devices
  // never survive an epoch change; devices are neutralized and destroyed.
  #syncEpoch() {
    const target = this.session.hostEpoch;
    if (target === this.epoch) return ok({changed: false});
    if (target < this.epoch) return fail('STALE_EPOCH', {expected: this.epoch});
    const grants = this.grants.fenceEpoch(target, {reason: 'HOST_SWITCH'});
    if (!grants.ok) return grants;
    const turns = this.turns.fenceEpoch(target, {reason: 'HOST_SWITCH'});
    if (!turns.ok) return turns;
    const devices = this.devices.fenceEpoch(target, {reason: 'HOST_SWITCH'});
    if (!devices.ok) return devices;
    this.#reconcile();
    this.epoch = target;
    this.bindings.clear();
    this.slots.clearAll('HOST_SWITCH');
    return ok({
      changed: true, hostEpoch: target, grants: grants.ended,
      turns: turns.ended ? [turns.ended] : [], devices: devices.ended,
    });
  }

  #releaseSlotIfIdle(slot) {
    const busy = this.grants.list().some(g => g.slot === slot);
    if (!busy && this.slots.ownerOf(slot) !== null) this.slots.release({slot});
  }

  // Grant ended (revoked/expired/turn ended): neutralize device (keep identity,
  // never destroy), clear permission, free seat if no live grants remain.
  #cleanupEnded(summaries) {
    for (const summary of summaries || []) {
      if (!summary || !summary.grantId) continue;
      if (this.cleanedGrants.has(summary.grantId)) continue;
      this.cleanedGrants.add(summary.grantId);
      const binding = this.bindings.get(summary.grantId);
      if (binding) {
        const device = this.devices.get(binding.deviceId);
        if (device && device.state === 'ConnectedActive') {
          this.devices.neutralize(binding.deviceId, {reason: summary.reason, generation: summary.generation});
        }
        this.bindings.delete(summary.grantId);
      }
      if (summary.slot !== undefined && DEVICE_TYPE_SET.has(summary.mode)) {
        this.slots.revokePermission({slot: summary.slot, type: summary.mode, grantId: summary.grantId});
        this.#releaseSlotIfIdle(summary.slot);
      }
    }
  }

  #cleanupExpiredFrom(res) {
    if (!res || res.ok || res.code !== 'EXPIRED' || !res.grantId) {
      this.#reconcile();
      return;
    }
    const ended = this.grants.ended(res.grantId);
    if (ended && ended.to === 'Expired') this.#cleanupEnded([ended]);
    this.#reconcile();
  }

  // GrantManager can lazily expire an unrelated grant inside a mutating call
  // (offer, accept, etc.). Reconcile history so every ended grant is cleaned
  // up exactly once: device neutralized (not destroyed), permission/slot freed.
  #reconcile() {
    for (const summary of this.grants.history) {
      if (!this.cleanedGrants.has(summary.grantId)) this.#cleanupEnded([summary]);
    }
  }

  stopAllInput(reason = 'USER_REVOKE') {
    const revoked = this.grants.revokeAll(reason, {trigger: 'stop-all'});
    this.#cleanupEnded(revoked);
    return revoked;
  }

  // ------------------------------------------------------------------ grants

  offerGrant({participantId, slot, mode, actorId} = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (s.inputPaused) return fail('INVALID_STATE', {detail: 'INPUT_PAUSED', reason: s.pauseReason || 'UNKNOWN'});
    if (actorId !== s.hostId) return fail('NOT_AUTHORIZED', {detail: 'HOST'});
    if (!s.participants.has(participantId)) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    if (!validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    if (!DEVICE_TYPE_SET.has(mode)) return fail('UNSUPPORTED', {detail: 'mode'});
    if (this.turnRequired) {
      const turn = this.turns.current();
      if (!turn || turn.state !== 'Running' || turn.participantId !== participantId) {
        return fail('TURN_REQUIRED', {detail: 'RUNNING_TURN'});
      }
      if (turn.slot !== slot) return fail('CONFLICT', {detail: 'TURN_SLOT', expected: turn.slot});
    }
    const slotRes = this.slots.assign({slot, participantId, byParticipantId: actorId});
    if (!slotRes.ok) return slotRes;
    const createdSlot = slotRes.unchanged === false;
    const res = this.grants.offer({
      sessionId: this.sessionId, epoch: s.hostEpoch, participantId, slot, mode,
    });
    this.#reconcile();
    if (!res.ok) {
      if (createdSlot && !this.grants.list().some(g => g.slot === slot)) this.slots.release({slot});
      return res;
    }
    return ok({grant: res.grant, slot: slotRes.slot});
  }

  acceptGrant({participantId, grantId, generation} = {}) {
    const prepared = this.prepareAcceptGrant({participantId, grantId, generation});
    if (!prepared.ok) return prepared;
    return this.activateAcceptedGrant({participantId, grantId, generation});
  }

  // Phase 1 of accept (async real-backend path): grant -> Accepted and the
  // device record is created/ensured in ConnectedNeutral (no lease deadline).
  // A slow real DeviceHost create can run while poll()/heartbeats stay live;
  // phase 2 starts the lease only when the device actually exists.
  prepareAcceptGrant({participantId, grantId, generation} = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (s.inputPaused) return fail('INVALID_STATE', {detail: 'INPUT_PAUSED', reason: s.pauseReason || 'UNKNOWN'});
    const accepted = this.grants.accept({
      sessionId: this.sessionId, epoch: s.hostEpoch, grantId, generation, participantId,
    });
    if (!accepted.ok) {
      this.#cleanupExpiredFrom(accepted);
      return accepted;
    }
    this.#reconcile();
    const g = accepted.grant;
    if (this.turnRequired && !this.turns.isRunningFor(g.participantId)) {
      const ended = this.grants.revoke({
        sessionId: this.sessionId, epoch: s.hostEpoch, grantId, generation, reason: 'TURN_EXPIRED',
      });
      if (ended.ok) this.#cleanupEnded([ended.ended]);
      this.#reconcile();
      return fail('TURN_REQUIRED', {detail: 'RUNNING_TURN'});
    }
    this.slots.grantPermission({
      slot: g.slot, participantId: g.participantId, type: g.mode, grantId: g.grantId, generation: g.generation,
    });
    const ensured = this.devices.ensureDevice({
      type: g.mode, slot: g.slot, participantId: g.participantId, epoch: s.hostEpoch,
    });
    if (!ensured.ok) {
      const reason = ensured.reason || 'BACKEND_ERROR';
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: s.hostEpoch, grantId, generation, reason,
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{
        grantId, generation, slot: g.slot, mode: g.mode, reason,
      }]);
      this.#reconcile();
      return fail(ensured.code || 'BACKEND_ERROR', {
        reason, detail: ensured.detail, grantId, generation,
      });
    }
    const device = ensured.device;
    this.bindings.set(grantId, {
      deviceId: device.deviceId, participantId: g.participantId, slot: g.slot,
      mode: g.mode, generation: g.generation,
    });
    return ok({grant: g, device, slot: this.slots.get(g.slot)});
  }

  // Phase 2 of accept: device ConnectedNeutral -> ConnectedActive (fresh
  // leaseDeadline = now + activeLeaseMs) and grant Accepted -> Active.
  activateAcceptedGrant({participantId, grantId, generation} = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (s.inputPaused) return fail('INVALID_STATE', {detail: 'INPUT_PAUSED', reason: s.pauseReason || 'UNKNOWN'});
    this.#expireAndCleanup();
    const g = this.grants.get(grantId);
    if (!g || g.generation !== generation) return this.#missingGrantFailure(grantId, generation);
    if (g.participantId !== participantId) return fail('NOT_AUTHORIZED', {detail: 'GRANT_PARTICIPANT'});
    if (g.state !== 'Accepted') {
      if (g.state === 'Active') return fail('INVALID_STATE', {detail: 'GRANT_STATE'});
      return fail('STALE_GENERATION', {reason: g.endReason || 'STALE_GENERATION', detail: 'GRANT_STATE'});
    }
    if (this.turnRequired && !this.turns.isRunningFor(g.participantId)) {
      const ended = this.grants.revoke({
        sessionId: this.sessionId, epoch: s.hostEpoch, grantId, generation, reason: 'TURN_EXPIRED',
      });
      if (ended.ok) this.#cleanupEnded([ended.ended]);
      this.#reconcile();
      return fail('TURN_REQUIRED', {detail: 'RUNNING_TURN'});
    }
    const binding = this.bindings.get(grantId);
    const device = binding ? this.devices.get(binding.deviceId) : null;
    if (!binding || !device) {
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: s.hostEpoch, grantId, generation, reason: 'NO_DEVICE_BINDING',
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{
        grantId, generation, slot: g.slot, mode: g.mode, reason: 'NO_DEVICE_BINDING',
      }]);
      this.#reconcile();
      return fail('STALE_GENERATION', {reason: 'STALE_GENERATION', detail: 'BINDING', grantId, generation});
    }
    const activated = this.devices.activate(device.deviceId, {
      grantId, generation, participantId: g.participantId, epoch: s.hostEpoch,
      slot: g.slot, leaseMs: this.activeLeaseMs,
    });
    if (!activated.ok) {
      this.bindings.delete(grantId);
      const reason = activated.reason || 'BACKEND_ERROR';
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: s.hostEpoch, grantId, generation, reason,
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{
        grantId, generation, slot: g.slot, mode: g.mode, reason,
      }]);
      this.#reconcile();
      return fail(activated.code || 'BACKEND_ERROR', {reason, grantId, generation});
    }
    const active = this.grants.activate({sessionId: this.sessionId, epoch: s.hostEpoch, grantId, generation});
    if (!active.ok) {
      this.devices.neutralize(device.deviceId, {reason: 'UNKNOWN', generation});
      this.bindings.delete(grantId);
      this.slots.revokePermission({slot: g.slot, type: g.mode, grantId});
      this.#releaseSlotIfIdle(g.slot);
      this.#reconcile();
      return active;
    }
    return ok({grant: active.grant, device: activated.device, slot: this.slots.get(g.slot)});
  }

  declineGrant({participantId, grantId, generation} = {}) {
    const res = this.grants.decline({
      sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, participantId,
    });
    if (!res.ok) {
      this.#cleanupExpiredFrom(res);
      return res;
    }
    this.#cleanupEnded([res.ended]);
    this.#reconcile();
    return ok({ended: res.ended});
  }

  revokeGrant({grantId, generation, actorId, reason = 'USER_REVOKE'} = {}) {
    const s = this.session;
    const g = this.grants.get(grantId);
    if (!g || g.generation !== generation) return fail('STALE_GENERATION', {grantId, generation});
    if (actorId !== s.hostId && actorId !== g.participantId) return fail('NOT_AUTHORIZED', {detail: 'REVOKE'});
    const res = this.grants.revoke({
      sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason,
    });
    if (!res.ok) {
      this.#cleanupExpiredFrom(res);
      return res;
    }
    this.#cleanupEnded([res.ended]);
    this.#reconcile();
    return ok({ended: res.ended});
  }

  pauseGrant({grantId, generation, actorId, reason = 'USER_REVOKE'} = {}) {
    const s = this.session;
    const g = this.grants.get(grantId);
    if (!g || g.generation !== generation) return fail('STALE_GENERATION', {grantId, generation});
    if (actorId !== s.hostId && actorId !== g.participantId) return fail('NOT_AUTHORIZED', {detail: 'PAUSE'});
    const paused = this.grants.pause({
      sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason,
    });
    if (!paused.ok) {
      this.#cleanupExpiredFrom(paused);
      return paused;
    }
    const binding = this.bindings.get(grantId);
    let device = null;
    if (binding) {
      const neutral = this.devices.neutralize(binding.deviceId, {reason: paused.grant.pauseReason, generation});
      if (!neutral.ok) {
        const why = neutral.reason || 'BACKEND_ERROR';
        const revoked = this.grants.revoke({
          sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason: why,
        });
        this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{
          grantId, generation, slot: g.slot, mode: g.mode, reason: why,
        }]);
        this.#reconcile();
        return fail('BACKEND_ERROR', {reason: why, grantId, generation, revoked: revoked.ok});
      }
      device = neutral.device;
    }
    this.#reconcile();
    return ok({grant: paused.grant, device});
  }

  resumeGrant({participantId, grantId, generation, round} = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (s.inputPaused) return fail('INVALID_STATE', {detail: 'INPUT_PAUSED', reason: s.pauseReason || 'UNKNOWN'});
    if (this.turnRequired) {
      const turn = this.turns.current();
      if (!turn || turn.state !== 'Running' || turn.participantId !== participantId) {
        return fail('TURN_REQUIRED', {detail: 'RUNNING_TURN'});
      }
    }
    const resumed = this.grants.resume({
      sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, participantId, round,
    });
    if (!resumed.ok) {
      this.#cleanupExpiredFrom(resumed);
      return resumed;
    }
    const g = resumed.grant;
    const binding = this.bindings.get(grantId);
    if (!binding) {
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason: 'BACKEND_ERROR',
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{
        grantId, generation, slot: g.slot, mode: g.mode, reason: 'BACKEND_ERROR',
      }]);
      this.#reconcile();
      return fail('INVALID_STATE', {detail: 'NO_DEVICE_BINDING', grantId});
    }
    const current = this.devices.get(binding.deviceId);
    if (current && current.state === 'Failed') {
      const recovered = this.devices.recover(binding.deviceId, {epoch: s.hostEpoch});
      if (!recovered.ok) {
        const why = recovered.reason || 'BACKEND_ERROR';
        const revoked = this.grants.revoke({
          sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason: why,
        });
        this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{
          grantId, generation, slot: g.slot, mode: g.mode, reason: why,
        }]);
        this.#reconcile();
        return fail('BACKEND_ERROR', {reason: why, grantId, generation});
      }
    }
    const activated = this.devices.activate(binding.deviceId, {
      grantId, generation, participantId, epoch: s.hostEpoch, slot: g.slot, leaseMs: this.activeLeaseMs,
    });
    if (!activated.ok) {
      const why = activated.reason || 'BACKEND_ERROR';
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason: why,
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{
        grantId, generation, slot: g.slot, mode: g.mode, reason: why,
      }]);
      this.#reconcile();
      return activated;
    }
    this.#reconcile();
    return ok({grant: g, device: activated.device});
  }

  applyInput({participantId, epoch, grantId, generation, round, seq, report} = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') {
      const reason = s.lifecycle === 'SwitchingHost' ? 'HOST_SWITCH'
        : s.lifecycle === 'Closed' ? 'SESSION_CLOSED' : (s.pauseReason || 'UNKNOWN');
      return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle, reason});
    }
    if (!Number.isInteger(epoch) || epoch !== s.hostEpoch) return fail('STALE_EPOCH', {expected: s.hostEpoch});
    if (s.inputPaused) return fail('INVALID_STATE', {detail: 'INPUT_PAUSED', reason: s.pauseReason || 'UNKNOWN'});
    if (this.turnRequired) {
      const turn = this.turns.current();
      if (!turn || turn.state !== 'Running' || turn.participantId !== participantId) {
        return fail('TURN_REQUIRED', {detail: 'RUNNING_TURN'});
      }
    }
    const known = this.grants.get(grantId);
    if (known && known.generation === generation && known.participantId !== participantId) {
      return fail('NOT_AUTHORIZED', {detail: 'GRANT_PARTICIPANT'});
    }
    const admitted = this.grants.admitInput({
      sessionId: this.sessionId, epoch, grantId, generation, round, seq, now: this.now(),
    });
    if (!admitted.ok) {
      this.#cleanupExpiredFrom(admitted);
      return admitted;
    }
    this.#reconcile();
    const g = admitted.grant;
    const binding = this.bindings.get(grantId);
    if (!binding || binding.generation !== generation) {
      return fail('STALE_GENERATION', {detail: 'BINDING', grantId, generation});
    }
    const applied = this.devices.applyInput(binding.deviceId, {
      sessionId: this.sessionId, epoch, grantId, generation, report, now: this.now(),
    });
    if (!applied.ok) {
      const why = applied.reason || 'BACKEND_ERROR';
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch, grantId, generation, reason: why,
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{
        grantId, generation, slot: g.slot, mode: g.mode, reason: why,
      }]);
      return fail(applied.code || 'BACKEND_ERROR', {
        reason: why, deviceId: binding.deviceId, grantId, generation,
      });
    }
    return ok({
      applied: true, grantId, generation, deviceId: binding.deviceId,
      xinputIndex: applied.xinputIndex,
    });
  }

  // ------------------------------------------------------------------- turns

  #endTurnInput(ended) {
    if (!ended) return [];
    const revoked = this.grants.revokeAll(ended.reason, {
      trigger: 'turn', participantId: ended.participantId,
    });
    this.#cleanupEnded(revoked);
    this.#reconcile();
    return revoked;
  }

  inviteTurn({participantId, slot, actorId, turnMs, ttlMs} = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (actorId !== s.hostId) return fail('NOT_AUTHORIZED', {detail: 'HOST'});
    if (!s.participants.has(participantId)) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    if (!validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    const slotRes = this.slots.assign({slot, participantId, byParticipantId: actorId});
    if (!slotRes.ok) return slotRes;
    const createdSlot = slotRes.unchanged === false;
    const res = this.turns.invite({
      sessionId: this.sessionId, epoch: this.turns.hostEpoch, participantId, slot, ttlMs, turnMs,
    });
    if (!res.ok) {
      if (createdSlot) this.slots.release({slot});
      return res;
    }
    return ok({turn: res.turn, slot: slotRes.slot});
  }

  acceptTurn({participantId, turnId, generation} = {}) {
    const res = this.turns.accept({
      sessionId: this.sessionId, epoch: this.turns.hostEpoch, turnId, generation, participantId,
    });
    if (!res.ok) return res;
    return ok({turn: res.turn, deadline: res.deadline});
  }

  extendTurn({turnId, generation, extraMs, actorId} = {}) {
    const live = this.turns.current();
    if (!live || live.turnId !== turnId || live.generation !== generation) {
      return this.#expiredTurnFailure(turnId, generation);
    }
    if (actorId !== this.session.hostId && actorId !== live.participantId) {
      return fail('NOT_AUTHORIZED', {detail: 'EXTEND'});
    }
    const res = this.turns.extend({
      sessionId: this.sessionId, epoch: this.turns.hostEpoch, turnId, generation, extraMs,
    });
    if (!res.ok) return res;
    return ok({turn: res.turn, deadline: res.deadline});
  }

  returnTurn({turnId, generation, actorId, reason = 'USER_REVOKE'} = {}) {
    const live = this.turns.current();
    if (!live || live.turnId !== turnId || live.generation !== generation) {
      return this.#expiredTurnFailure(turnId, generation);
    }
    if (actorId !== this.session.hostId && actorId !== live.participantId) {
      return fail('NOT_AUTHORIZED', {detail: 'RETURN'});
    }
    const res = this.turns.returnTurn({
      sessionId: this.sessionId, epoch: this.turns.hostEpoch, turnId, generation,
      participantId: actorId === live.participantId ? actorId : undefined, reason,
    });
    if (!res.ok) return res;
    const revoked = this.#endTurnInput(res.ended);
    return ok({ended: res.ended, revoked});
  }

  repeatTurn({actorId, participantId, slot, turnMs, ttlMs} = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (actorId !== s.hostId) return fail('NOT_AUTHORIZED', {detail: 'HOST'});
    const who = participantId === undefined ? this.turns.lastParticipantId : participantId;
    const where = slot === undefined ? this.turns.lastSlot : slot;
    if (!who) return fail('NOT_FOUND', {detail: 'NO_PREVIOUS_PARTICIPANT'});
    if (!s.participants.has(who)) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    if (!validSlot(where)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    if (this.turns.current()) return fail('INVALID_STATE', {detail: 'TURN_ACTIVE', state: this.turns.current().state});
    const slotRes = this.slots.assign({slot: where, participantId: who, byParticipantId: actorId});
    if (!slotRes.ok) return slotRes;
    const createdSlot = slotRes.unchanged === false;
    const res = this.turns.repeat({
      sessionId: this.sessionId, epoch: this.turns.hostEpoch, participantId: who, slot: where, ttlMs, turnMs,
    });
    if (!res.ok) {
      if (createdSlot) this.slots.release({slot: where});
      return res;
    }
    return ok({turn: res.turn, repeated: true, previousTurnId: res.previousTurnId, slot: slotRes.slot});
  }

  reassignTurn({actorId, toParticipantId, slot, turnMs, ttlMs} = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (actorId !== s.hostId) return fail('NOT_AUTHORIZED', {detail: 'HOST'});
    if (!s.participants.has(toParticipantId)) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    if (!validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    const current = this.turns.current();
    if (current) {
      const ownerOld = current.participantId;
      const oldSlot = current.slot;
      const owner = this.slots.ownerOf(slot);
      if (owner !== null && owner !== toParticipantId && !(owner === ownerOld && oldSlot === slot)) {
        return fail('NO_SLOT', {detail: 'SLOT_OCCUPIED', slot, owner});
      }
      const existingSlot = this.slots.slotOf(toParticipantId);
      if (existingSlot !== null && existingSlot !== slot && !(toParticipantId === ownerOld && existingSlot === oldSlot)) {
        return fail('CONFLICT', {detail: 'PARTICIPANT_OTHER_SLOT', slot: existingSlot});
      }
      const oldGrants = this.grants.revokeAll('USER_REVOKE', {trigger: 'reassign', participantId: ownerOld});
      this.#cleanupEnded(oldGrants);
      if (this.slots.ownerOf(oldSlot) === ownerOld) this.slots.release({slot: oldSlot});
    } else {
      const owner = this.slots.ownerOf(slot);
      if (owner !== null && owner !== toParticipantId) return fail('NO_SLOT', {detail: 'SLOT_OCCUPIED', slot, owner});
      const existingSlot = this.slots.slotOf(toParticipantId);
      if (existingSlot !== null && existingSlot !== slot) {
        return fail('CONFLICT', {detail: 'PARTICIPANT_OTHER_SLOT', slot: existingSlot});
      }
    }
    const slotRes = this.slots.assign({slot, participantId: toParticipantId, byParticipantId: actorId});
    if (!slotRes.ok) return slotRes;
    const res = this.turns.reassign({
      sessionId: this.sessionId, epoch: this.turns.hostEpoch, toParticipantId, slot, ttlMs, turnMs,
    });
    if (!res.ok) {
      if (slotRes.unchanged === false) this.slots.release({slot});
      return res;
    }
    return ok({turn: res.turn, ended: res.ended, reassigned: true, slot: slotRes.slot});
  }

  // -------------------------------------------------------------- host switch

  proposeHostSwitch({participantId, newHostId, switchId} = {}) {
    const res = this.session.proposeHostSwitch({participantId, newHostId, switchId});
    if (!res.ok) return res;
    return ok({switch: res.switch, session: this.session.snapshot()});
  }

  confirmHostSwitch({participantId} = {}) {
    const res = this.session.confirmHostSwitch({participantId});
    if (!res.ok) return res;
    if (!res.ready) return ok({confirmed: true, ready: false, phase: res.phase, switch: res.switch});
    // Both parties confirmed: old input is stopped/neutralized BEFORE new epoch.
    const revoked = this.grants.revokeAll('HOST_SWITCH', {trigger: 'switch'});
    this.#cleanupEnded(revoked);
    const fenced = this.session.fenceHostEpoch({switchId: res.switch.id});
    if (!fenced.ok) return fenced;
    const synced = this.#syncEpoch();
    if (!synced.ok) return synced;
    return ok({
      confirmed: true, ready: true, fenced: true, hostId: this.session.hostId,
      hostEpoch: this.session.hostEpoch, revoked, session: this.session.snapshot(),
    });
  }

  acceptHostTarget({participantId, target, consent = true} = {}) {
    const res = this.session.commitHostSwitch({participantId, target, consent});
    if (!res.ok) return res;
    return ok({session: res.session, switch: res.switch});
  }

  #afterAbort(res) {
    const reason = this.session.pauseReason || 'HOST_SWITCH';
    const revoked = this.grants.revokeAll(reason, {trigger: 'switch-abort'});
    this.#cleanupEnded(revoked);
    this.#syncEpoch();
    this.#reconcile();
    return ok({
      aborted: true, fenced: res.fenced, hostId: this.session.hostId,
      hostEpoch: this.session.hostEpoch, inputPaused: this.session.inputPaused,
      pauseReason: this.session.pauseReason, revoked, session: this.session.snapshot(),
    });
  }

  rejectHostSwitch({participantId, reason = 'HOST_SWITCH'} = {}) {
    const res = this.session.rejectHostSwitch({participantId, reason});
    if (!res.ok) return res;
    return this.#afterAbort(res);
  }

  abortHostSwitch({reason = 'HOST_SWITCH'} = {}) {
    const res = this.session.abortHostSwitch({reason});
    if (!res.ok) return res;
    return this.#afterAbort(res);
  }

  // Old/new host disconnect or failure (RP-05). Fenced by the caller's current
  // epoch: a stale disconnect event from an old epoch cannot abort a newer
  // switch or pause the new host. All live grants are revoked/neutralized and
  // old-epoch devices destroyed before the safe pause result is returned.
  hostDisconnected({participantId, reason = 'HOST_SWITCH', epoch} = {}) {
    const s = this.session;
    if (!validId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    if (epoch !== undefined && (!Number.isInteger(epoch) || epoch !== s.hostEpoch)) {
      return fail('STALE_EPOCH', {expected: s.hostEpoch});
    }
    const before = s.hostEpoch;
    const res = s.hostDisconnected({participantId, reason});
    if (!res.ok) return res;
    if (res.changed !== true && res.aborted !== true && res.paused !== true) {
      return ok({
        changed: false, ignored: true, participantId, hostId: s.hostId, hostEpoch: s.hostEpoch,
        revoked: [], session: s.snapshot(),
      });
    }
    const pauseReason = explicitReason(s.pauseReason || reason, 'HOST_SWITCH');
    const revoked = this.grants.revokeAll(pauseReason, {trigger: 'host-disconnect'});
    this.#cleanupEnded(revoked);
    const synced = this.#syncEpoch();
    if (!synced.ok) return synced;
    this.#reconcile();
    return ok({
      changed: true, aborted: res.aborted === true, paused: res.paused === true,
      fenced: res.fenced === true, hostId: s.hostId, hostEpoch: s.hostEpoch,
      previousEpoch: before, inputPaused: s.inputPaused, pauseReason: s.pauseReason,
      reason: pauseReason, revoked, devices: synced.devices || [], session: s.snapshot(),
    });
  }

  resumeSessionInput({participantId, target, consent} = {}) {
    const res = this.session.resumeInput({participantId, target, consent});
    if (!res.ok) return res;
    const synced = this.#syncEpoch();
    if (!synced.ok) return synced;
    return ok({session: this.session.snapshot()});
  }

  changeTarget({participantId, target} = {}) {
    const res = this.session.changeTarget({participantId, target});
    if (!res.ok) return res;
    const revoked = this.stopAllInput('TARGET_CHANGED');
    return ok({changed: true, inputPaused: true, revoked, session: this.session.snapshot()});
  }

  pauseSessionInput({reason = 'USER_REVOKE'} = {}) {
    const res = this.session.pauseInput({reason});
    if (!res.ok) return res;
    const revoked = this.stopAllInput(res.reason);
    return ok({paused: true, reason: res.reason, revoked, session: this.session.snapshot()});
  }

  // ------------------------------------------------------- RP-02 input switch

  validateSnapshot(type, snapshot) {
    return validateSnapshot(type, snapshot);
  }

  neutralSnapshot(type) {
    return neutralSnapshot(type);
  }

  // A16: lazily expire deadlines and reconcile cleanup before a grant lookup
  // so an expired target is classified EXPIRED (with its original reason) and
  // its device/slot/permission are released even without an explicit poll().
  #expireAndCleanup() {
    const expired = this.grants.poll(this.now());
    if (expired.ok && expired.ended.length) {
      this.#cleanupEnded(expired.ended);
      this.#reconcile();
    }
  }

  #missingGrantFailure(grantId, generation) {
    const past = typeof this.grants.expiredTarget === 'function'
      ? this.grants.expiredTarget(grantId, generation) : null;
    if (past) return fail('EXPIRED', {reason: past.reason, grantId, generation});
    return fail('STALE_GENERATION', {grantId, generation});
  }

  #expiredTurnFailure(turnId, generation) {
    const ended = this.turns.lastEnded;
    if (ended && ended.to === 'Expired' && ended.turnId === turnId && ended.generation === generation) {
      return fail('EXPIRED', {reason: ended.reason || 'TURN_EXPIRED', turnId, generation});
    }
    return fail('STALE_GENERATION', {turnId, generation});
  }

  // Проверка живого grant для смены профиля/устройства: без мутации
  // устройства; истёкшие grant сначала лениво закрываются и чистятся.
  #liveGrantForSwitch({participantId, grantId, generation, round}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (s.inputPaused) return fail('INVALID_STATE', {detail: 'INPUT_PAUSED', reason: s.pauseReason || 'UNKNOWN'});
    this.#expireAndCleanup();
    const now = this.now();
    const g = this.grants.get(grantId);
    if (!g || g.generation !== generation) return this.#missingGrantFailure(grantId, generation);
    if (g.participantId !== participantId) return fail('NOT_AUTHORIZED', {detail: 'GRANT_PARTICIPANT'});
    if (g.state !== 'Active') return fail('INVALID_STATE', {detail: g.state, grantId});
    if (!Number.isInteger(round) || round !== g.round) {
      return fail('STALE_GENERATION', {detail: 'ROUND', expected: g.round, grantId, generation});
    }
    if (!s.participants.has(participantId)) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    const binding = this.bindings.get(grantId);
    if (!binding || binding.generation !== generation) {
      return fail('STALE_GENERATION', {detail: 'BINDING', grantId, generation});
    }
    const device = this.devices.get(binding.deviceId);
    if (!device) return fail('NOT_FOUND', {detail: 'DEVICE'});
    return ok({grant: g, binding, device, now});
  }

  // Полный валидированный снимок через активный grant (тот же grant/round).
  applySnapshot({participantId, epoch, grantId, generation, round, seq, snapshot} = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (!Number.isInteger(epoch) || epoch !== s.hostEpoch) return fail('STALE_EPOCH', {expected: s.hostEpoch});
    if (s.inputPaused) return fail('INVALID_STATE', {detail: 'INPUT_PAUSED', reason: s.pauseReason || 'UNKNOWN'});
    // Expiry/cleanup before lookup: a lazily expired grant (for example because
    // another grant's snapshot triggered poll) must be EXPIRED, not stale.
    this.#expireAndCleanup();
    const g = this.grants.get(grantId);
    if (!g || g.generation !== generation) return this.#missingGrantFailure(grantId, generation);
    if (g.participantId !== participantId) return fail('NOT_AUTHORIZED', {detail: 'GRANT_PARTICIPANT'});
    const check = validateSnapshot(g.mode, snapshot);
    if (!check.ok) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT', snapshotDetail: check.detail});
    return this.applyInput({participantId, epoch, grantId, generation, round, seq, report: check.snapshot});
  }

  // Same-type профиль: устройство НЕ пересоздаётся. Порядок:
  // validate grant/round/generation/profile/snapshot → neutralize → updateProfile
  // (identity сохраняется) → activate тем же grant/generation → полный snapshot
  // на тот же lease. Любой отказ после neutralize отзывает grant (fail closed).
  switchProfile({
    participantId, grantId, generation, round, profile, snapshot, seq,
    reason = 'TARGET_CHANGED', epoch,
  } = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (epoch !== undefined && (!Number.isInteger(epoch) || epoch !== s.hostEpoch)) {
      return fail('STALE_EPOCH', {expected: s.hostEpoch});
    }
    if (typeof profile !== 'string' || profile.length < 1 || profile.length > 64) {
      return fail('INVALID_ARGUMENT', {detail: 'profile'});
    }
    const live = this.#liveGrantForSwitch({participantId, grantId, generation, round});
    if (!live.ok) return live;
    const {grant: g, device} = live;
    if (device.type !== g.mode) return fail('CONFLICT', {detail: 'DEVICE_MODE_MISMATCH'});
    if (device.state === 'Failed') return fail('FAILED', {deviceId: device.deviceId, reason: device.fault || 'BACKEND_ERROR'});
    if (device.state !== 'ConnectedActive') return fail('INVALID_STATE', {detail: device.state, deviceId: device.deviceId});
    const backend = this.devices.backend;
    if (typeof backend.supportsProfile === 'function' && !backend.supportsProfile(device.type, profile)) {
      return fail('UNSUPPORTED', {reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'});
    }
    const snap = validateSnapshot(g.mode, snapshot);
    if (!snap.ok) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT', snapshotDetail: snap.detail});
    if (!Number.isInteger(seq) || seq <= 0) return fail('INVALID_ARGUMENT', {detail: 'seq'});
    const admitted = this.grants.admitInput({
      sessionId: this.sessionId, epoch: s.hostEpoch, grantId, generation, round, seq, now: this.now(),
    });
    if (!admitted.ok) {
      this.#cleanupExpiredFrom(admitted);
      return admitted;
    }
    const normReason = explicitReason(reason, 'TARGET_CHANGED');
    const fromProfile = device.profile;
    const previous = {
      deviceId: device.deviceId, identityKey: device.identityKey, backendHandle: device.backendHandle,
      xinputIndex: device.xinputIndex, profile: fromProfile, type: device.type,
    };
    const failClosed = (code, why, extra = {}) => {
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason: why,
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{grantId, generation, slot: g.slot, mode: g.mode, reason: why}]);
      this.#reconcile();
      return fail(code || 'BACKEND_ERROR', {
        reason: explicitReason(why, 'BACKEND_ERROR'), deviceId: device.deviceId,
        grantId, generation, neutralized: true, ...extra,
      });
    };
    // 1) neutralize (identity сохраняется, backend destroy не вызывается)
    const neutral = this.devices.neutralize(device.deviceId, {reason: normReason, generation});
    if (!neutral.ok) {
      const why = neutral.reason || 'BACKEND_ERROR';
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason: why,
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{grantId, generation, slot: g.slot, mode: g.mode, reason: why}]);
      this.#reconcile();
      return fail(neutral.code || 'BACKEND_ERROR', {
        reason: explicitReason(why, 'BACKEND_ERROR'), deviceId: device.deviceId,
        grantId, generation, neutralized: false,
      });
    }
    // 2) обновление профиля на том же backend handle
    const updated = this.devices.updateProfile(device.deviceId, {profile, reason: normReason});
    if (!updated.ok) return failClosed(updated.code, updated.reason || 'BACKEND_ERROR');
    // 3) повторная активация тем же grant/generation
    const activated = this.devices.activate(device.deviceId, {
      grantId, generation, participantId, epoch: s.hostEpoch, slot: g.slot, leaseMs: this.activeLeaseMs,
    });
    if (!activated.ok) return failClosed(activated.code, activated.reason || 'BACKEND_ERROR');
    // 4) полный снимок (не дельта) заменяет состояние backend
    const applied = this.devices.applyInput(device.deviceId, {
      sessionId: this.sessionId, epoch: s.hostEpoch, grantId, generation,
      report: snap.snapshot, now: this.now(),
    });
    if (!applied.ok) return failClosed(applied.code, applied.reason || 'BACKEND_ERROR', {snapshotApplied: false});
    this.#reconcile();
    const finalDevice = this.devices.get(device.deviceId);
    const grantNow = this.grants.get(grantId);
    this.emit('input.profile.applied', {
      participantId, deviceId: device.deviceId, deviceType: g.mode === 'pad' ? 'gamepad' : g.mode,
      fromProfile, toProfile: profile, grantId, generation, round: g.round, seq,
      sameType: true, rebuilt: false, neutralized: true, snapshotApplied: true,
      hostEpoch: s.hostEpoch, reason: normReason,
    });
    return ok({
      switched: true, sameType: true, rebuilt: false, typeChanged: false,
      neutralized: true, snapshotApplied: true, grant: grantNow, device: finalDevice,
      previous, appliedCount: applied.appliedCount, seq, reason: normReason,
    });
  }

  // Смена типа устройства (pad ↔ keyboard/mouse): neutral → destroy(TYPE_CHANGED)
  // → create нового устройства (новый deviceId/identityKey) → отзыв старого
  // grant → новый grant (offer/accept/activate) → полный snapshot. Требует
  // хоста (actorId === hostId), т.к. выдаётся новое разрешение другого типа.
  // Тот же тип делегируется в switchProfile без пересоздания устройства.
  switchDevice({
    participantId, grantId, generation, round, type, profile, snapshot, seq,
    actorId, reason = 'TARGET_CHANGED', epoch,
  } = {}) {
    const s = this.session;
    if (s.lifecycle !== 'Active') return fail('INVALID_STATE', {detail: 'SESSION_NOT_ACTIVE', state: s.lifecycle});
    if (epoch !== undefined && (!Number.isInteger(epoch) || epoch !== s.hostEpoch)) {
      return fail('STALE_EPOCH', {expected: s.hostEpoch});
    }
    if (!DEVICE_TYPE_SET.has(type)) return fail('UNSUPPORTED', {detail: 'type'});
    const live = this.#liveGrantForSwitch({participantId, grantId, generation, round});
    if (!live.ok) return live;
    const {grant: g, device} = live;
    if (type === device.type) {
      return this.switchProfile({
        participantId, grantId, generation, round,
        profile: profile === undefined || profile === null ? device.profile : profile,
        snapshot, seq, reason, epoch,
      });
    }
    // Validation before any mutation (stale/revoked/unauthorized/invalid
    // profile/snapshot leave the old device, grant and slot untouched).
    if (actorId !== s.hostId) return fail('NOT_AUTHORIZED', {detail: 'HOST'});
    if (!s.participants.has(participantId)) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    if (typeof profile !== 'string' || profile.length < 1 || profile.length > 64) {
      return fail('INVALID_ARGUMENT', {detail: 'profile'});
    }
    if (!Number.isInteger(seq) || seq <= 0) return fail('INVALID_ARGUMENT', {detail: 'seq'});
    if (device.state === 'Failed') return fail('FAILED', {deviceId: device.deviceId, reason: device.fault || 'BACKEND_ERROR'});
    if (device.state !== 'ConnectedActive') return fail('INVALID_STATE', {detail: device.state, deviceId: device.deviceId});
    const backend = this.devices.backend;
    if (typeof backend.supportsProfile === 'function' && !backend.supportsProfile(type, profile)) {
      return fail('UNSUPPORTED', {reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'});
    }
    const snap = validateSnapshot(type, snapshot);
    if (!snap.ok) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT', snapshotDetail: snap.detail});
    if (this.turnRequired) {
      const turn = this.turns.current();
      if (!turn || turn.state !== 'Running' || turn.participantId !== participantId) {
        return fail('TURN_REQUIRED', {detail: 'RUNNING_TURN'});
      }
      if (turn.slot !== g.slot) return fail('CONFLICT', {detail: 'TURN_SLOT', expected: turn.slot});
    }
    for (const other of this.grants.list()) {
      if (other.grantId === grantId) continue;
      if (other.slot === g.slot && other.participantId !== participantId) {
        return fail('NO_SLOT', {detail: 'SLOT_OCCUPIED', slot: g.slot, owner: other.participantId});
      }
      if (other.participantId === participantId && other.mode === type) {
        return fail('CONFLICT', {detail: 'GRANT_EXISTS'});
      }
      if (this.grants.exclusiveKeyboardMouse && other.mode === type && (type === 'keyboard' || type === 'mouse')) {
        return fail('CONFLICT', {detail: type === 'keyboard' ? 'KEYBOARD_EXCLUSIVE' : 'MOUSE_EXCLUSIVE'});
      }
    }
    const normReason = explicitReason(reason, 'TARGET_CHANGED');
    const oldSlot = g.slot;
    const previous = {
      deviceId: device.deviceId, identityKey: device.identityKey, backendHandle: device.backendHandle,
      xinputIndex: device.xinputIndex, profile: device.profile, type: device.type,
      grantId, generation,
    };
    // 1) явная нейтрализация до rebuild
    const neutral = this.devices.neutralize(device.deviceId, {reason: normReason, generation});
    if (!neutral.ok) {
      const why = neutral.reason || 'BACKEND_ERROR';
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason: why,
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{grantId, generation, slot: oldSlot, mode: g.mode, reason: why}]);
      this.#reconcile();
      return fail(neutral.code || 'BACKEND_ERROR', {
        reason: explicitReason(why, 'BACKEND_ERROR'), deviceId: device.deviceId,
        grantId, generation, neutralized: false, rebuilt: false,
      });
    }
    // 2) destroy(TYPE_CHANGED) + create нового устройства того же слота
    const rebuilt = this.devices.rebuildDevice(device.deviceId, {
      type, profile, slot: oldSlot, participantId, epoch: s.hostEpoch,
    });
    if (!rebuilt.ok) {
      const why = rebuilt.reason || 'BACKEND_ERROR';
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason: why,
      });
      this.#cleanupEnded(revoked.ok ? [revoked.ended] : [{grantId, generation, slot: oldSlot, mode: g.mode, reason: why}]);
      this.#reconcile();
      return fail(rebuilt.code || 'BACKEND_ERROR', {
        reason: explicitReason(why, 'BACKEND_ERROR'), detail: rebuilt.detail,
        deviceId: device.deviceId, grantId, generation, neutralized: true, rebuilt: false,
      });
    }
    const newDevice = rebuilt.device;
    // 3) отзыв старого grant (binding указывает на удалённое устройство)
    const revoked = this.grants.revoke({
      sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation, reason: normReason,
    });
    if (revoked.ok) this.#cleanupEnded([revoked.ended]);
    this.#reconcile();
    // 4) новая выдача: offer(host) → accept(guest) → ensureDevice(reuse) → activate
    const offered = this.offerGrant({participantId, slot: oldSlot, mode: type, actorId});
    if (!offered.ok) {
      return fail(offered.code || 'CONFLICT', {
        detail: offered.detail, reason: offered.reason, rebuilt: true, previous,
        device: this.devices.get(newDevice.deviceId), grantId: null,
      });
    }
    const accepted = this.acceptGrant({participantId, grantId: offered.grant.grantId, generation: offered.grant.generation});
    if (!accepted.ok) {
      const why = accepted.reason || 'BACKEND_ERROR';
      const cleanup = this.grants.revoke({
        sessionId: this.sessionId, epoch: this.grants.hostEpoch,
        grantId: offered.grant.grantId, generation: offered.grant.generation, reason: why,
      });
      if (cleanup.ok) this.#cleanupEnded([cleanup.ended]);
      this.#reconcile();
      return fail(accepted.code || 'BACKEND_ERROR', {
        reason: explicitReason(why, 'BACKEND_ERROR'), detail: accepted.detail, rebuilt: true, previous,
        device: this.devices.get(newDevice.deviceId), grantId: null,
      });
    }
    const newGrant = accepted.grant;
    // 5) полный снимок уже на новом grant (round 0, seq с 1)
    const applied = this.applyInput({
      participantId, epoch: s.hostEpoch, grantId: newGrant.grantId, generation: newGrant.generation,
      round: newGrant.round, seq, report: snap.snapshot,
    });
    if (!applied.ok) {
      return fail(applied.code || 'BACKEND_ERROR', {
        reason: applied.reason, detail: applied.detail, rebuilt: true, previous,
        device: this.devices.get(newDevice.deviceId), grantId: newGrant.grantId, generation: newGrant.generation,
      });
    }
    const finalDevice = this.devices.get(newDevice.deviceId);
    const finalGrant = this.grants.get(newGrant.grantId);
    this.emit('input.device.rebuilt', {
      participantId, fromDeviceId: previous.deviceId, toDeviceId: finalDevice.deviceId,
      fromType: previous.type, toType: type, deviceType: type === 'pad' ? 'gamepad' : type,
      fromProfile: previous.profile, toProfile: profile,
      oldGrantId: grantId, newGrantId: newGrant.grantId, generation: newGrant.generation,
      round: newGrant.round, seq, hostEpoch: s.hostEpoch, sameType: false, rebuilt: true,
      neutralized: true, snapshotApplied: true, reason: normReason,
    });
    return ok({
      switched: true, sameType: false, rebuilt: true, typeChanged: true,
      neutralized: true, snapshotApplied: true, grant: finalGrant, device: finalDevice,
      previous, appliedCount: applied.appliedCount, seq, reason: normReason,
    });
  }

  // -------------------------------------------------------------------- poll

  poll() {
    const t = this.now();
    const report = {sessionAborted: false, turns: [], grants: [], devices: [], failedDevices: []};
    const sres = this.session.poll();
    if (sres.aborted) {
      report.sessionAborted = true;
      const reason = this.session.pauseReason || 'HOST_SWITCH';
      const revoked = this.grants.revokeAll(reason, {trigger: 'session'});
      this.#cleanupEnded(revoked);
      this.#syncEpoch();
      report.grants.push(...revoked);
    }
    const tres = this.turns.poll(t);
    for (const ended of tres.ended) {
      report.turns.push(ended);
      report.grants.push(...this.#endTurnInput(ended));
    }
    const gres = this.grants.poll(t);
    for (const ended of gres.ended) {
      report.grants.push(ended);
      this.#cleanupEnded([ended]);
    }
    const dres = this.devices.poll(t);
    for (const item of dres.neutralized) {
      report.devices.push(item);
      this.#revokeForDevice(item, report);
    }
    for (const item of dres.failed) {
      report.devices.push(item);
      report.failedDevices.push(item);
      this.#revokeForDevice(item, report);
    }
    this.#reconcile();
    for (let slot = 1; slot <= 8; slot++) this.#releaseSlotIfIdle(slot);
    return ok(report);
  }

  #revokeForDevice(item, report) {
    for (const [grantId, binding] of [...this.bindings]) {
      if (binding.deviceId !== item.deviceId) continue;
      const g = this.grants.get(grantId);
      if (!g) {
        this.bindings.delete(grantId);
        continue;
      }
      const reason = item.reason || 'DEVICE_LEASE_EXPIRED';
      const revoked = this.grants.revoke({
        sessionId: this.sessionId, epoch: this.grants.hostEpoch, grantId, generation: g.generation, reason,
      });
      if (revoked.ok) {
        report.grants.push(revoked.ended);
        this.#cleanupEnded([revoked.ended]);
      } else {
        this.#cleanupEnded([{grantId, generation: g.generation, slot: g.slot, mode: g.mode, reason}]);
      }
    }
  }

  // ------------------------------------------------------------------- close

  closeSession() {
    if (this.session.lifecycle === 'Idle') return fail('INVALID_STATE', {detail: 'NOT_PREPARED'});
    if (this.session.lifecycle === 'Closed') return ok({alreadyClosed: true, session: this.session.snapshot()});
    const revoked = this.grants.revokeAll('SESSION_CLOSED', {trigger: 'close'});
    this.#cleanupEnded(revoked);
    this.#reconcile();
    const closedTurns = this.turns.close('SESSION_CLOSED');
    const closedDevices = this.devices.closeSession('SESSION_CLOSED');
    this.bindings.clear();
    this.slots.clearAll('SESSION_CLOSED');
    const res = this.session.close({reason: 'SESSION_CLOSED'});
    return ok({
      revoked, turn: closedTurns.ended, devices: closedDevices.ended,
      failedDevices: closedDevices.failed, session: res.session,
    });
  }

  snapshot() {
    return {
      sessionId: this.sessionId, epoch: this.epoch, turnRequired: this.turnRequired,
      session: this.session.snapshot(), grants: this.grants.snapshot(),
      turns: this.turns.snapshot(), devices: this.devices.snapshot(),
      slots: this.slots.snapshot(),
      bindings: [...this.bindings.values()].map(b => ({...b})),
    };
  }
}

// ---------------------------------------------------------------------------
// RP-05 — независимый GameHost / auth-endpoint.
//
// RoomOwner, MediaCoordinator/VoiceRoom и GameHost — разные роли: участник
// хранит атрибуты комнаты (roomOwner/mediaRole) только для отображения и
// никогда не используется для игровой авторизации. Любой участник (в т.ч.
// гость) может быть предложен и подтвердить GameHost; игровой маршрут
// (direct или relay) привязан к аутентифицированному peer/route/channel,
// устройству, identity и текущему hostEpoch. Управление не пересылается
// произвольному peer: пункт назначения обязан совпадать с текущим GameHost.
// ---------------------------------------------------------------------------
const ROUTE_FIELD_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

function routeField(value) {
  return typeof value === 'string' && ROUTE_FIELD_RE.test(value);
}

function routeDenyReason(res) {
  if (!res || res.ok !== false) return 'UNKNOWN';
  if (res.code === 'STALE_SESSION') return 'SESSION_CLOSED';
  if (res.code === 'STALE_EPOCH' || res.code === 'STALE_GENERATION') return 'STALE_GENERATION';
  if (res.code === 'NOT_AUTHORIZED' && res.detail === 'ROUTE') return 'ROUTE_REPLACED';
  if (res.code === 'NOT_AUTHORIZED' && res.detail === 'NO_ROUTE') return 'ICE_DISCONNECTED';
  return 'UNKNOWN';
}

// Чистая проверка запроса к маршруту игры. Вынесена отдельно, чтобы её можно
// было использовать и без класса (directory обязан предоставить authorizeRoute
// либо интерфейс, совместимый с GameHostDirectory).
function authorizeGameRoute(directory, request = {}) {
  if (!directory || typeof directory.authorizeRoute !== 'function') {
    return fail('INVALID_ARGUMENT', {detail: 'DIRECTORY'});
  }
  return directory.authorizeRoute(request);
}

class GameHostDirectory {
  constructor({sessionId, hostEpoch = 0, now = defaultNow, onEvent = null} = {}) {
    if (!validId(sessionId)) throw new TypeError('GameHostDirectory requires sessionId');
    this.sessionId = sessionId;
    this.now = typeof now === 'function' ? now : defaultNow;
    this.emit = createEmitter(onEvent, this.now);
    this.hostEpoch = Number.isInteger(hostEpoch) && hostEpoch >= 0 ? hostEpoch : 0;
    this.hostId = null;
    this.roomRef = null;
    this.participants = new Map();
    this.routes = new Map();
    this.ended = [];
    this.routeGeneration = 0;
    this.stats = {registered: 0, revoked: 0, authorized: 0, denied: 0, fenced: 0};
  }

  #endRoute(route, reason) {
    const norm = normalizeReason(reason) === 'UNKNOWN' ? 'ROUTE_REPLACED' : normalizeReason(reason);
    this.ended.push({
      participantId: route.participantId, generation: route.generation, epoch: route.epoch,
      reason: norm, at: this.now(),
    });
    if (this.ended.length > 64) this.ended.shift();
    this.emit('game.route.revoked', {
      participantId: route.participantId, generation: route.generation,
      hostEpoch: this.hostEpoch, reason: norm,
    });
  }

  // Синхронизация с GameSession/PlayCoordinator (session или snapshot).
  // При росте hostEpoch все старые маршруты фехтуются и требуют новой привязки.
  syncSession(source) {
    if (!source) return fail('INVALID_ARGUMENT', {detail: 'SESSION'});
    let snap = source;
    if (typeof source.snapshot === 'function') snap = source.snapshot();
    else if (source.session && typeof source.session.snapshot === 'function') snap = source.session.snapshot();
    if (!snap || snap.sessionId !== this.sessionId) return fail('STALE_SESSION', {detail: 'SESSION'});
    if (!Number.isInteger(snap.hostEpoch) || snap.hostEpoch < this.hostEpoch) {
      return fail('STALE_EPOCH', {expected: this.hostEpoch});
    }
    if (snap.hostEpoch > this.hostEpoch) {
      const fromEpoch = this.hostEpoch;
      for (const [participantId, route] of [...this.routes]) {
        this.routes.delete(participantId);
        this.#endRoute(route, 'HOST_SWITCH');
      }
      this.hostEpoch = snap.hostEpoch;
      this.stats.fenced += 1;
      this.emit('game.route.fenced', {
        fromEpoch, hostEpoch: this.hostEpoch, reason: 'HOST_SWITCH',
      });
    }
    const next = new Map();
    for (const entry of Array.isArray(snap.participants) ? snap.participants : []) {
      if (!entry || !validId(entry.id)) continue;
      next.set(entry.id, {
        id: entry.id, roomOwner: entry.roomOwner === true,
        mediaRole: entry.mediaRole === undefined ? null : entry.mediaRole,
      });
    }
    const hostId = validId(snap.hostId) ? snap.hostId : null;
    if (hostId && !next.has(hostId)) return fail('INVALID_ARGUMENT', {detail: 'HOST'});
    this.hostId = hostId;
    this.roomRef = snap.roomRef === undefined ? this.roomRef : snap.roomRef;
    this.participants = next;
    return ok({
      hostId: this.hostId, hostEpoch: this.hostEpoch, participants: this.participants.size,
      roomRef: this.roomRef,
    });
  }

  // Доверенный локальный транспортный слой регистрирует аутентифицированный
  // маршрут участника (peer/route/channel + device/identity) для текущей эпохи.
  registerRoute({participantId, peerId, routeKey, channelId, deviceId, identityId, epoch, relay = false, via = null} = {}) {
    if (!this.participants.has(participantId)) return fail('NOT_AUTHORIZED', {detail: 'PARTICIPANT'});
    if (!routeField(peerId) || !routeField(routeKey) || !routeField(channelId) ||
        !validId(deviceId) || !validId(identityId)) {
      return fail('INVALID_ARGUMENT', {detail: 'ROUTE'});
    }
    const atEpoch = epoch === undefined ? this.hostEpoch : epoch;
    if (!Number.isInteger(atEpoch) || atEpoch !== this.hostEpoch) {
      return fail('STALE_EPOCH', {expected: this.hostEpoch});
    }
    if (relay === true && via !== null && via !== undefined && !validId(via)) {
      return fail('INVALID_ARGUMENT', {detail: 'VIA'});
    }
    const prev = this.routes.get(participantId);
    if (prev) {
      this.routes.delete(participantId);
      this.#endRoute(prev, 'ROUTE_REPLACED');
    }
    this.routeGeneration += 1;
    const route = Object.freeze({
      participantId, peerId, routeKey, channelId, deviceId, identityId,
      epoch: atEpoch, generation: this.routeGeneration,
      relay: relay === true, via: relay === true && via !== undefined ? via : null,
      registeredAt: this.now(),
    });
    this.routes.set(participantId, route);
    this.stats.registered += 1;
    this.emit('game.route.registered', {
      participantId, hostEpoch: atEpoch, generation: route.generation, relay: route.relay,
    });
    return ok({route: {...route}});
  }

  revokeRoute(participantId, reason = 'ICE_DISCONNECTED') {
    const route = this.routes.get(participantId);
    if (!route) return ok({revoked: false});
    this.routes.delete(participantId);
    this.#endRoute(route, reason);
    this.stats.revoked += 1;
    return ok({revoked: true, participantId, hostEpoch: this.hostEpoch});
  }

  revokeAll(reason = 'HOST_SWITCH') {
    const ended = [];
    for (const [participantId, route] of [...this.routes]) {
      this.routes.delete(participantId);
      this.#endRoute(route, reason);
      ended.push(participantId);
    }
    this.stats.revoked += ended.length;
    return ok({ended, hostEpoch: this.hostEpoch});
  }

  // Авторизация игрового маршрута от участника к GameHost. roomOwner/mediaRole
  // сознательно не участвуют в решении. Relay-маршрут (relay:true + via)
  // проверяется по тем же аутентифицированным полям и не позволяет выбрать
  // произвольного получателя.
  authorizeRoute({
    fromParticipantId, toParticipantId, peerId, routeKey, channelId,
    deviceId, identityId, epoch, sessionId, relay = false, via = null,
  } = {}) {
    const deny = (code, extra = {}) => {
      this.stats.denied += 1;
      const res = fail(code, extra);
      this.emit('game.route.denied', {
        code: res.code, detail: res.detail || null,
        fromParticipantId: typeof fromParticipantId === 'string' ? fromParticipantId : null,
        toParticipantId: typeof toParticipantId === 'string' ? toParticipantId : null,
        hostEpoch: this.hostEpoch, reason: routeDenyReason(res),
      });
      return res;
    };
    if (sessionId !== undefined && sessionId !== this.sessionId) return deny('STALE_SESSION', {detail: 'SESSION'});
    if (!Number.isInteger(epoch) || epoch !== this.hostEpoch) {
      return deny('STALE_EPOCH', {detail: 'ROUTE_EPOCH', expected: this.hostEpoch});
    }
    if (!this.hostId) return deny('INVALID_STATE', {detail: 'NO_HOST'});
    if (!this.participants.has(fromParticipantId)) return deny('NOT_AUTHORIZED', {detail: 'PARTICIPANT'});
    if (!this.participants.has(toParticipantId)) return deny('NOT_AUTHORIZED', {detail: 'DESTINATION_PARTICIPANT'});
    if (toParticipantId !== this.hostId) return deny('NOT_AUTHORIZED', {detail: 'DESTINATION'});
    if (fromParticipantId === toParticipantId) return deny('NOT_AUTHORIZED', {detail: 'SELF'});
    const route = this.routes.get(fromParticipantId);
    if (!route) return deny('NOT_AUTHORIZED', {detail: 'NO_ROUTE'});
    if (route.epoch !== epoch) return deny('STALE_GENERATION', {detail: 'ROUTE_EPOCH', expected: route.epoch});
    if (route.peerId !== peerId || route.routeKey !== routeKey || route.channelId !== channelId) {
      return deny('NOT_AUTHORIZED', {detail: 'ROUTE'});
    }
    if (deviceId !== undefined && route.deviceId !== deviceId) return deny('NOT_AUTHORIZED', {detail: 'DEVICE'});
    if (identityId !== undefined && route.identityId !== identityId) return deny('NOT_AUTHORIZED', {detail: 'IDENTITY'});
    if ((relay === true) !== (route.relay === true)) return deny('NOT_AUTHORIZED', {detail: 'RELAY'});
    if (via !== null && via !== undefined && via !== route.via) return deny('NOT_AUTHORIZED', {detail: 'VIA'});
    this.stats.authorized += 1;
    const scope = Object.freeze({
      sessionId: this.sessionId, hostId: this.hostId, hostEpoch: this.hostEpoch,
      fromParticipantId, toParticipantId, peerId: route.peerId, routeKey: route.routeKey,
      channelId: route.channelId, deviceId: route.deviceId, identityId: route.identityId,
      routeGeneration: route.generation, relay: route.relay, via: route.via,
    });
    this.emit('game.route.authorized', {
      fromParticipantId, toParticipantId, hostEpoch: this.hostEpoch,
      generation: route.generation, relay: route.relay,
    });
    return ok({scope});
  }

  roleOf(participantId) {
    const p = this.participants.get(participantId);
    if (!p) return null;
    return {id: p.id, gameHost: participantId === this.hostId, roomOwner: p.roomOwner, mediaRole: p.mediaRole};
  }

  listRoutes() {
    return [...this.routes.values()].map(route => ({...route}));
  }

  snapshot() {
    return {
      sessionId: this.sessionId, hostId: this.hostId, hostEpoch: this.hostEpoch,
      roomRef: this.roomRef, routeGeneration: this.routeGeneration,
      participants: [...this.participants.values()].map(p => ({...p})),
      routes: this.listRoutes(),
      ended: this.ended.map(e => ({...e})),
      stats: {...this.stats},
    };
  }
}

module.exports = {PlayCoordinator, GameHostDirectory, authorizeGameRoute};
