'use strict';

// RP-01B — независимый менеджер ходов (TurnManager).
// NoTurn -> Assigned -> Running -> Expired/Returned -> NoTurn.
//
// Turn lease не зависит от transport/session lease: менеджер не знает о
// GrantManager/транспорте. Истечение хода лишь возвращает Expired(TURN_EXPIRED);
// отзыв ввода/нейтрализацию устройства выполняет координатор. Повторный ход
// тому же участнику (repeat) всегда доступен после завершения предыдущего.

const {randomUUID} = require('node:crypto');
const {
  ok, fail, explicitReason, validId, validSlot, validPositiveInt,
  defaultNow, createEmitter,
} = require('./reasons.cjs');

const TURN_STATES = Object.freeze(['NoTurn', 'Assigned', 'Running', 'Expired', 'Returned']);
const DIAG_TURN_STATES = Object.freeze({
  NoTurn: 'none', Assigned: 'assigned', Running: 'running', Expired: 'expired', Returned: 'returned',
});
const TURN_DEFAULTS = Object.freeze({inviteTtlMs: 15000, turnTtlMs: 30000, maxTurnMs: 600000});

class TurnManager {
  constructor({
    sessionId, hostEpoch = 0, now = defaultNow, idFactory = randomUUID, onEvent = null,
    inviteTtlMs = TURN_DEFAULTS.inviteTtlMs, turnTtlMs = TURN_DEFAULTS.turnTtlMs,
    maxTurnMs = TURN_DEFAULTS.maxTurnMs,
  } = {}) {
    if (!validId(sessionId)) throw new TypeError('TurnManager requires sessionId');
    this.sessionId = sessionId;
    this.hostEpoch = Number.isInteger(hostEpoch) && hostEpoch >= 0 ? hostEpoch : 0;
    this.now = typeof now === 'function' ? now : defaultNow;
    this.idFactory = typeof idFactory === 'function' ? idFactory : randomUUID;
    this.emit = createEmitter(onEvent, this.now);
    this.inviteTtlMs = validPositiveInt(inviteTtlMs) ? inviteTtlMs : TURN_DEFAULTS.inviteTtlMs;
    this.turnTtlMs = validPositiveInt(turnTtlMs) ? turnTtlMs : TURN_DEFAULTS.turnTtlMs;
    this.maxTurnMs = validPositiveInt(maxTurnMs) && maxTurnMs >= this.turnTtlMs ? maxTurnMs : Math.max(TURN_DEFAULTS.maxTurnMs, this.turnTtlMs);
    this.closed = false;
    this.generation = 0;
    this.turn = null;
    this.issued = new Set();
    this.lastEnded = null;
    this.lastParticipantId = null;
    this.lastSlot = null;
    this.stats = {invited: 0, started: 0, extended: 0, returned: 0, expired: 0, repeated: 0, reassigned: 0};
  }

  #snap(t) {
    if (!t) return null;
    return {
      turnId: t.turnId, generation: t.generation, sessionId: t.sessionId,
      hostEpoch: t.hostEpoch, participantId: t.participantId, slot: t.slot,
      state: t.state, assignedAt: t.assignedAt, inviteDeadline: t.inviteDeadline,
      startedAt: t.startedAt, deadline: t.deadline, turnMs: t.turnMs,
      extendedMs: t.extendedMs, maxDeadline: t.maxDeadline,
    };
  }

  #context(sessionId, epoch) {
    if (this.closed || sessionId !== this.sessionId) return fail('STALE_SESSION');
    if (!Number.isInteger(epoch) || epoch !== this.hostEpoch) return fail('STALE_EPOCH', {expected: this.hostEpoch});
    return null;
  }

  #matches(turnId, generation) {
    return !!this.turn && this.turn.turnId === turnId && this.turn.generation === generation;
  }

  // A16: an exact target that just expired or is archived as Expired (lastEnded)
  // is EXPIRED/TURN_EXPIRED; any other missing/wrong-generation target is stale.
  #expiredTarget(ended, turnId, generation) {
    const hit = (ended || []).find(e => e.turnId === turnId && e.generation === generation && e.to === 'Expired');
    if (hit) return hit;
    const last = this.lastEnded;
    if (last && last.to === 'Expired' && last.turnId === turnId && last.generation === generation) return last;
    return null;
  }

  #validate(participantId, slot, ttlMs, turnMs) {
    if (!validId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    if (!validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    if (ttlMs !== undefined && !validPositiveInt(ttlMs)) return fail('INVALID_ARGUMENT', {detail: 'ttlMs'});
    if (turnMs !== undefined) {
      if (!validPositiveInt(turnMs)) return fail('INVALID_ARGUMENT', {detail: 'turnMs'});
      if (turnMs > this.maxTurnMs) return fail('UNSUPPORTED', {detail: 'TURN_LIMIT', maxTurnMs: this.maxTurnMs});
    }
    return null;
  }

  #emitTransition(t, from, to, extra = {}) {
    const fields = {
      turnId: t.turnId, generation: t.generation, participantId: t.participantId,
      slot: t.slot, from: DIAG_TURN_STATES[from], to: DIAG_TURN_STATES[to],
      hostEpoch: t.hostEpoch, ...extra,
    };
    if (fields.reason !== undefined) fields.reason = explicitReason(fields.reason, 'UNKNOWN');
    this.emit('turn.transition', fields);
  }

  #endTurn(to, reason, now, trigger) {
    const t = this.turn;
    if (!t) return null;
    const from = t.state;
    const norm = explicitReason(reason, 'UNKNOWN');
    t.endedAt = now;
    t.endReason = norm;
    this.turn = null;
    this.lastEnded = {
      turnId: t.turnId, generation: t.generation, sessionId: t.sessionId,
      hostEpoch: t.hostEpoch, participantId: t.participantId, slot: t.slot,
      from, to, reason: norm, trigger, at: now,
    };
    this.lastParticipantId = t.participantId;
    this.lastSlot = t.slot;
    if (to === 'Expired') this.stats.expired += 1;
    else this.stats.returned += 1;
    this.#emitTransition(t, from, to, {reason: norm, trigger});
    return {...this.lastEnded};
  }

  #expire(now) {
    const t = this.turn;
    if (!t) return [];
    if (t.state === 'Assigned' && now >= t.inviteDeadline) {
      return [this.#endTurn('Expired', 'TURN_EXPIRED', now, 'invitation')];
    }
    if (t.state === 'Running' && t.deadline !== null && now >= t.deadline) {
      return [this.#endTurn('Expired', 'TURN_EXPIRED', now, 'deadline')];
    }
    return [];
  }

  #create({participantId, slot, ttlMs, turnMs, now}) {
    const generation = ++this.generation;
    let turnId = String(this.idFactory(generation));
    for (let i = 0; this.issued.has(turnId) && i < 8; i++) turnId = String(this.idFactory(generation));
    if (this.issued.has(turnId)) return null;
    this.issued.add(turnId);
    const ttl = ttlMs === undefined ? this.inviteTtlMs : ttlMs;
    const duration = turnMs === undefined ? this.turnTtlMs : turnMs;
    const t = {
      turnId, generation, sessionId: this.sessionId, hostEpoch: this.hostEpoch,
      participantId, slot, state: 'Assigned', assignedAt: now,
      inviteDeadline: now + ttl, startedAt: null, deadline: null,
      turnMs: duration, maxDeadline: now + this.maxTurnMs, extendedMs: 0,
    };
    this.turn = t;
    this.stats.invited += 1;
    this.#emitTransition(t, 'NoTurn', 'Assigned');
    return t;
  }

  invite({sessionId, epoch, participantId, slot, ttlMs, turnMs} = {}) {
    const now = this.now();
    this.#expire(now);
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    const invalid = this.#validate(participantId, slot, ttlMs, turnMs);
    if (invalid) return invalid;
    if (this.turn) return fail('INVALID_STATE', {detail: 'TURN_ACTIVE', state: this.turn.state});
    const t = this.#create({participantId, slot, ttlMs, turnMs, now});
    if (!t) return fail('CONFLICT', {detail: 'TURN_ID_COLLISION'});
    return ok({turn: this.#snap(t)});
  }

  accept({sessionId, epoch, turnId, generation, participantId} = {}) {
    const now = this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    const ended = this.#expire(now);
    if (!this.#matches(turnId, generation)) {
      const expired = this.#expiredTarget(ended, turnId, generation);
      if (expired) return fail('EXPIRED', {reason: expired.reason, turnId, generation});
      return fail('STALE_GENERATION', {turnId, generation});
    }
    const t = this.turn;
    if (participantId !== t.participantId) return fail('NOT_AUTHORIZED', {detail: 'PARTICIPANT'});
    if (t.state !== 'Assigned') return fail('INVALID_STATE', {detail: t.state});
    t.state = 'Running';
    t.startedAt = now;
    t.deadline = now + t.turnMs;
    this.stats.started += 1;
    this.#emitTransition(t, 'Assigned', 'Running', {deadline: t.deadline});
    return ok({turn: this.#snap(t), deadline: t.deadline});
  }

  extend({sessionId, epoch, turnId, generation, extraMs} = {}) {
    const now = this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    const ended = this.#expire(now);
    if (!this.#matches(turnId, generation)) {
      const expired = this.#expiredTarget(ended, turnId, generation);
      if (expired) return fail('EXPIRED', {reason: expired.reason, turnId, generation});
      return fail('STALE_GENERATION', {turnId, generation});
    }
    const t = this.turn;
    if (t.state !== 'Running') return fail('INVALID_STATE', {detail: t.state});
    if (!validPositiveInt(extraMs)) return fail('INVALID_ARGUMENT', {detail: 'extraMs'});
    if (t.deadline + extraMs > t.maxDeadline) {
      return fail('UNSUPPORTED', {detail: 'TURN_LIMIT', remainingMs: Math.max(0, t.maxDeadline - t.deadline)});
    }
    t.deadline += extraMs;
    t.extendedMs += extraMs;
    this.stats.extended += 1;
    this.emit('turn.extended', {
      turnId: t.turnId, generation: t.generation, participantId: t.participantId,
      slot: t.slot, hostEpoch: t.hostEpoch, deadline: t.deadline,
      extendedMs: t.extendedMs, extraMs,
    });
    return ok({turn: this.#snap(t), deadline: t.deadline});
  }

  returnTurn({sessionId, epoch, turnId, generation, participantId, reason = 'USER_REVOKE'} = {}) {
    const now = this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    const ended = this.#expire(now);
    if (!this.#matches(turnId, generation)) {
      const expired = this.#expiredTarget(ended, turnId, generation);
      if (expired) return fail('EXPIRED', {reason: expired.reason, turnId, generation});
      return fail('STALE_GENERATION', {turnId, generation});
    }
    const t = this.turn;
    if (participantId !== undefined && participantId !== t.participantId) {
      return fail('NOT_AUTHORIZED', {detail: 'PARTICIPANT'});
    }
    const summary = this.#endTurn('Returned', reason, now, 'return');
    return ok({ended: summary});
  }

  // New turn for the same (default) participant with a fresh turnId/generation.
  repeat({sessionId, epoch, participantId, slot, ttlMs, turnMs} = {}) {
    const now = this.now();
    this.#expire(now);
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    const who = participantId === undefined ? this.lastParticipantId : participantId;
    const where = slot === undefined ? this.lastSlot : slot;
    if (!who) return fail('NOT_FOUND', {detail: 'NO_PREVIOUS_PARTICIPANT'});
    if (!where) return fail('NOT_FOUND', {detail: 'NO_PREVIOUS_SLOT'});
    const invalid = this.#validate(who, where, ttlMs, turnMs);
    if (invalid) return invalid;
    if (this.turn) return fail('INVALID_STATE', {detail: 'TURN_ACTIVE', state: this.turn.state});
    const previous = this.lastEnded ? this.lastEnded.turnId : null;
    const t = this.#create({participantId: who, slot: where, ttlMs, turnMs, now});
    if (!t) return fail('CONFLICT', {detail: 'TURN_ID_COLLISION'});
    this.stats.repeated += 1;
    this.emit('turn.repeated', {
      turnId: t.turnId, generation: t.generation, previousTurnId: previous,
      participantId: t.participantId, slot: t.slot, hostEpoch: t.hostEpoch,
    });
    return ok({turn: this.#snap(t), repeated: true, previousTurnId: previous});
  }

  // Host reassigns a turn: the current live turn (if any) ends as Returned and a
  // fresh Assigned turn is created for the new participant. No live turn is allowed.
  reassign({sessionId, epoch, toParticipantId, slot, ttlMs, turnMs} = {}) {
    const now = this.now();
    this.#expire(now);
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    const invalid = this.#validate(toParticipantId, slot, ttlMs, turnMs);
    if (invalid) return invalid;
    let ended = null;
    if (this.turn) ended = this.#endTurn('Returned', 'USER_REVOKE', now, 'reassign');
    const t = this.#create({participantId: toParticipantId, slot, ttlMs, turnMs, now});
    if (!t) return fail('CONFLICT', {detail: 'TURN_ID_COLLISION'});
    this.stats.reassigned += 1;
    this.emit('turn.reassigned', {
      turnId: t.turnId, generation: t.generation, participantId: t.participantId,
      slot: t.slot, fromTurnId: ended ? ended.turnId : null,
      fromParticipantId: ended ? ended.participantId : null,
      hostEpoch: t.hostEpoch, reason: 'USER_REVOKE',
    });
    return ok({turn: this.#snap(t), ended, reassigned: true});
  }

  // Explicit cleanup: expire stale deadlines, then clear the ended-turn archive
  // while keeping last participant/slot for repeat().
  cleanup({now = this.now()} = {}) {
    const t = typeof now === 'number' ? now : this.now();
    const expired = this.#expire(t);
    const cleared = !!this.lastEnded;
    this.lastEnded = null;
    return ok({expired, cleared, state: this.turn ? this.turn.state : 'NoTurn'});
  }

  poll(now = this.now()) {
    const t = typeof now === 'number' ? now : this.now();
    return ok({ended: this.#expire(t)});
  }

  fenceEpoch(newEpoch, {reason = 'HOST_SWITCH'} = {}) {
    if (!Number.isInteger(newEpoch) || newEpoch <= this.hostEpoch) {
      return fail('INVALID_ARGUMENT', {detail: 'epoch', expected: this.hostEpoch});
    }
    const now = this.now();
    this.#expire(now);
    let ended = null;
    if (this.turn) ended = this.#endTurn('Returned', reason, now, 'fence');
    this.hostEpoch = newEpoch;
    return ok({hostEpoch: this.hostEpoch, ended});
  }

  close(reason = 'SESSION_CLOSED') {
    const now = this.now();
    this.#expire(now);
    let ended = null;
    if (this.turn) ended = this.#endTurn('Returned', reason, now, 'close');
    this.closed = true;
    return ok({ended});
  }

  current() {
    return this.#snap(this.turn);
  }

  isRunningFor(participantId) {
    return !!this.turn && this.turn.state === 'Running' && this.turn.participantId === participantId;
  }

  status() {
    const t = this.turn;
    return {
      state: t ? t.state : 'NoTurn',
      diagState: t ? DIAG_TURN_STATES[t.state] : 'none',
      turn: this.#snap(t),
      lastEnded: this.lastEnded ? {...this.lastEnded} : null,
      lastParticipantId: this.lastParticipantId,
      lastSlot: this.lastSlot,
    };
  }

  snapshot() {
    return {
      sessionId: this.sessionId, hostEpoch: this.hostEpoch, closed: this.closed,
      generation: this.generation, stats: {...this.stats}, ...this.status(),
    };
  }
}

module.exports = {
  TurnManager, TURN_STATES, TURN_DIAG_STATES: DIAG_TURN_STATES, TURN_DEFAULTS,
};
