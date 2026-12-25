'use strict';

// RP-01B — независимый менеджер разрешений на ввод (GrantManager).
// None -> Offered -> Accepted -> Active <-> Paused -> Revoked/Expired -> None.
//
// * Каждая выдача получает уникальные grantId и монотонный generation.
// * Привязка: sessionId / hostEpoch / participantId / slot(1..8) / mode(deviceType).
// * Отдельные таймеры: offer deadline (Offered), accept deadline (Accepted),
//   active lease (Active). Paused не имеет active lease и не вводит ввод.
// * Pause/neutralize не уничтожает устройство (это делает координатор/DeviceManager);
//   revoke/expire отсекаются generation/epoch/round, старые события не применяются.
// * K+M эксклюзивны по умолчанию (общий системный ввод хоста); pad уникален по слоту.

const {randomUUID} = require('node:crypto');
const {
  ok, fail, explicitReason, validId, validSlot, validPositiveInt,
  DEVICE_TYPE_SET, defaultNow, createEmitter,
} = require('./reasons.cjs');

const GRANT_STATES = Object.freeze(['None', 'Offered', 'Accepted', 'Active', 'Paused', 'Revoked', 'Expired']);
const DIAG_GRANT_STATES = Object.freeze({
  None: 'none', Offered: 'offered', Accepted: 'accepted',
  Active: 'active', Paused: 'paused', Revoked: 'revoked', Expired: 'expired',
});
const GRANT_DEFAULTS = Object.freeze({offerTtlMs: 40000, acceptTtlMs: 12000, activeLeaseMs: 350});

class GrantManager {
  constructor({
    sessionId, hostEpoch = 0, now = defaultNow, idFactory = randomUUID, onEvent = null,
    offerTtlMs = GRANT_DEFAULTS.offerTtlMs, acceptTtlMs = GRANT_DEFAULTS.acceptTtlMs,
    activeLeaseMs = GRANT_DEFAULTS.activeLeaseMs, exclusiveKeyboardMouse = true,
  } = {}) {
    if (!validId(sessionId)) throw new TypeError('GrantManager requires sessionId');
    this.sessionId = sessionId;
    this.hostEpoch = Number.isInteger(hostEpoch) && hostEpoch >= 0 ? hostEpoch : 0;
    this.now = typeof now === 'function' ? now : defaultNow;
    this.idFactory = typeof idFactory === 'function' ? idFactory : randomUUID;
    this.emit = createEmitter(onEvent, this.now);
    this.offerTtlMs = validPositiveInt(offerTtlMs) ? offerTtlMs : GRANT_DEFAULTS.offerTtlMs;
    this.acceptTtlMs = validPositiveInt(acceptTtlMs) ? acceptTtlMs : GRANT_DEFAULTS.acceptTtlMs;
    this.activeLeaseMs = validPositiveInt(activeLeaseMs) ? activeLeaseMs : GRANT_DEFAULTS.activeLeaseMs;
    this.exclusiveKeyboardMouse = exclusiveKeyboardMouse !== false;
    this.closed = false;
    this.generation = 0;
    this.grants = new Map();
    this.issued = new Set();
    this.history = [];
    this.stats = {issued: 0, accepted: 0, activated: 0, paused: 0, resumed: 0, revoked: 0, expired: 0};
  }

  #snap(g) {
    return {
      grantId: g.grantId, generation: g.generation, sessionId: g.sessionId,
      hostEpoch: g.hostEpoch, participantId: g.participantId, slot: g.slot, mode: g.mode,
      state: g.state, offeredAt: g.offeredAt, offerDeadline: g.offerDeadline,
      acceptDeadline: g.acceptDeadline, leaseDeadline: g.leaseDeadline,
      acceptedAt: g.acceptedAt, activatedAt: g.activatedAt, pausedAt: g.pausedAt,
      pauseReason: g.pauseReason, round: g.round, lastSeq: g.lastSeq,
    };
  }

  #context(sessionId, epoch) {
    if (this.closed || sessionId !== this.sessionId) return fail('STALE_SESSION');
    if (!Number.isInteger(epoch) || epoch !== this.hostEpoch) return fail('STALE_EPOCH', {expected: this.hostEpoch});
    return null;
  }

  #live(grantId, generation) {
    const g = this.grants.get(grantId);
    if (!g || g.generation !== generation) return null;
    return g;
  }

  #transition(g, from, to, reason, trigger) {
    const fields = {
      grantId: g.grantId, generation: g.generation, participantId: g.participantId,
      slot: g.slot, mode: g.mode, from: DIAG_GRANT_STATES[from], to: DIAG_GRANT_STATES[to],
      hostEpoch: g.hostEpoch,
    };
    if (reason !== undefined) fields.reason = explicitReason(reason, 'UNKNOWN');
    if (trigger !== undefined) fields.trigger = trigger;
    this.emit('grant.transition', fields);
  }

  #end(g, to, reason, now, trigger) {
    const from = g.state;
    const norm = explicitReason(reason, 'UNKNOWN');
    g.state = to;
    g.endedAt = now;
    g.endReason = norm;
    this.grants.delete(g.grantId);
    const summary = {
      grantId: g.grantId, generation: g.generation, sessionId: g.sessionId,
      hostEpoch: g.hostEpoch, participantId: g.participantId, slot: g.slot, mode: g.mode,
      from, to, reason: norm, trigger, at: now,
    };
    this.history.push(summary);
    if (this.history.length > 64) this.history.shift();
    if (to === 'Revoked') this.stats.revoked += 1;
    else this.stats.expired += 1;
    this.#transition(g, from, to, norm, trigger);
    return summary;
  }

  #expire(now) {
    const ended = [];
    for (const g of [...this.grants.values()]) {
      if (g.state === 'Offered' && now >= g.offerDeadline) {
        ended.push(this.#end(g, 'Expired', 'OFFER_EXPIRED', now, 'offer'));
      } else if (g.state === 'Accepted' && g.acceptDeadline !== null && now >= g.acceptDeadline) {
        ended.push(this.#end(g, 'Expired', 'HEARTBEAT_TIMEOUT', now, 'accept'));
      } else if (g.state === 'Active' && g.leaseDeadline !== null && now >= g.leaseDeadline) {
        ended.push(this.#end(g, 'Expired', 'HEARTBEAT_TIMEOUT', now, 'lease'));
      }
    }
    return ended;
  }

  // Reject stale target early or report that this exact grant just timed out.
  #expireTarget(grantId, now) {
    const ended = this.#expire(now);
    return ended.find(e => e.grantId === grantId) || null;
  }

  offer({sessionId, epoch, participantId, slot, mode, ttlMs} = {}) {
    const now = this.now();
    this.#expire(now);
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    if (!validId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    if (!validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    if (!DEVICE_TYPE_SET.has(mode)) return fail('UNSUPPORTED', {detail: 'mode'});
    const ttl = ttlMs === undefined ? this.offerTtlMs : ttlMs;
    if (!validPositiveInt(ttl)) return fail('INVALID_ARGUMENT', {detail: 'ttlMs'});
    for (const g of this.grants.values()) {
      if (g.slot === slot && g.participantId !== participantId) {
        return fail('NO_SLOT', {detail: 'SLOT_OCCUPIED', owner: g.participantId});
      }
      if (g.participantId === participantId && g.mode === mode) return fail('CONFLICT', {detail: 'GRANT_EXISTS'});
      if (g.participantId === participantId && g.slot !== slot) {
        return fail('CONFLICT', {detail: 'PARTICIPANT_OTHER_SLOT'});
      }
      if (this.exclusiveKeyboardMouse && g.mode === mode && (mode === 'keyboard' || mode === 'mouse')) {
        return fail('CONFLICT', {detail: mode === 'keyboard' ? 'KEYBOARD_EXCLUSIVE' : 'MOUSE_EXCLUSIVE'});
      }
    }
    const generation = ++this.generation;
    let grantId = String(this.idFactory(generation));
    for (let i = 0; this.issued.has(grantId) && i < 8; i++) grantId = String(this.idFactory(generation));
    if (this.issued.has(grantId)) return fail('CONFLICT', {detail: 'GRANT_ID_COLLISION'});
    this.issued.add(grantId);
    const g = {
      grantId, generation, sessionId: this.sessionId, hostEpoch: this.hostEpoch,
      participantId, slot, mode, state: 'Offered', offeredAt: now,
      offerDeadline: now + ttl, acceptDeadline: null, leaseDeadline: null,
      acceptedAt: null, activatedAt: null, pausedAt: null, pauseReason: '',
      round: 0, lastSeq: 0, lastActivityAt: null, endedAt: null, endReason: '',
    };
    this.grants.set(grantId, g);
    this.stats.issued += 1;
    this.#transition(g, 'None', 'Offered');
    return ok({grant: this.#snap(g)});
  }

  accept({sessionId, epoch, grantId, generation, participantId} = {}) {
    const now = this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    if (!this.#live(grantId, generation)) return fail('STALE_GENERATION', {grantId, generation});
    const hit = this.#expireTarget(grantId, now);
    if (hit) return fail('EXPIRED', {reason: hit.reason, grantId, generation});
    const g = this.grants.get(grantId);
    if (participantId !== g.participantId) return fail('NOT_AUTHORIZED', {detail: 'PARTICIPANT'});
    if (g.state !== 'Offered') return fail('INVALID_STATE', {detail: g.state});
    g.state = 'Accepted';
    g.acceptedAt = now;
    g.acceptDeadline = now + this.acceptTtlMs;
    this.stats.accepted += 1;
    this.#transition(g, 'Offered', 'Accepted');
    return ok({grant: this.#snap(g)});
  }

  activate({sessionId, epoch, grantId, generation} = {}) {
    const now = this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    if (!this.#live(grantId, generation)) return fail('STALE_GENERATION', {grantId, generation});
    const hit = this.#expireTarget(grantId, now);
    if (hit) return fail('EXPIRED', {reason: hit.reason, grantId, generation});
    const g = this.grants.get(grantId);
    if (g.state !== 'Accepted') return fail('INVALID_STATE', {detail: g.state});
    g.state = 'Active';
    g.activatedAt = now;
    g.acceptDeadline = null;
    g.leaseDeadline = now + this.activeLeaseMs;
    g.lastActivityAt = now;
    g.lastSeq = 0;
    this.stats.activated += 1;
    this.#transition(g, 'Accepted', 'Active');
    return ok({grant: this.#snap(g)});
  }

  pause({sessionId, epoch, grantId, generation, reason = 'USER_REVOKE'} = {}) {
    const now = this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    if (!this.#live(grantId, generation)) return fail('STALE_GENERATION', {grantId, generation});
    const hit = this.#expireTarget(grantId, now);
    if (hit) return fail('EXPIRED', {reason: hit.reason, grantId, generation});
    const g = this.grants.get(grantId);
    if (g.state !== 'Active') return fail('INVALID_STATE', {detail: g.state});
    const norm = explicitReason(reason, 'UNKNOWN');
    g.state = 'Paused';
    g.pausedAt = now;
    g.pauseReason = norm;
    g.round += 1;
    g.leaseDeadline = null;
    g.acceptDeadline = null;
    this.stats.paused += 1;
    this.#transition(g, 'Active', 'Paused', norm);
    return ok({grant: this.#snap(g)});
  }

  resume({sessionId, epoch, grantId, generation, participantId, round} = {}) {
    const now = this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    if (!this.#live(grantId, generation)) return fail('STALE_GENERATION', {grantId, generation});
    const hit = this.#expireTarget(grantId, now);
    if (hit) return fail('EXPIRED', {reason: hit.reason, grantId, generation});
    const g = this.grants.get(grantId);
    if (g.state !== 'Paused') return fail('INVALID_STATE', {detail: g.state});
    if (participantId !== g.participantId) return fail('NOT_AUTHORIZED', {detail: 'PARTICIPANT'});
    if (!Number.isInteger(round) || round !== g.round) {
      return fail('STALE_GENERATION', {detail: 'ROUND', expected: g.round});
    }
    g.state = 'Active';
    g.leaseDeadline = now + this.activeLeaseMs;
    g.lastActivityAt = now;
    g.lastSeq = 0;
    g.pauseReason = '';
    g.pausedAt = null;
    this.stats.resumed += 1;
    this.#transition(g, 'Paused', 'Active');
    return ok({grant: this.#snap(g)});
  }

  decline({sessionId, epoch, grantId, generation, participantId} = {}) {
    const now = this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    if (!this.#live(grantId, generation)) return fail('STALE_GENERATION', {grantId, generation});
    const hit = this.#expireTarget(grantId, now);
    if (hit) return fail('EXPIRED', {reason: hit.reason, grantId, generation});
    const g = this.grants.get(grantId);
    if (participantId !== g.participantId) return fail('NOT_AUTHORIZED', {detail: 'PARTICIPANT'});
    if (g.state !== 'Offered' && g.state !== 'Accepted') return fail('INVALID_STATE', {detail: g.state});
    const summary = this.#end(g, 'Revoked', 'USER_REVOKE', now, 'decline');
    return ok({ended: summary});
  }

  revoke({sessionId, epoch, grantId, generation, reason = 'USER_REVOKE'} = {}) {
    const now = this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    if (!this.#live(grantId, generation)) return fail('STALE_GENERATION', {grantId, generation});
    const hit = this.#expireTarget(grantId, now);
    if (hit) return fail('EXPIRED', {reason: hit.reason, grantId, generation});
    const g = this.grants.get(grantId);
    const norm = explicitReason(reason, 'UNKNOWN');
    const summary = this.#end(g, 'Revoked', norm, now, 'revoke');
    return ok({ended: summary});
  }

  revokeAll(reason = 'USER_REVOKE', {trigger = 'bulk', participantId = null, mode = null} = {}) {
    const now = this.now();
    const ended = this.#expire(now);
    const norm = explicitReason(reason, 'UNKNOWN');
    for (const g of [...this.grants.values()]) {
      if (participantId !== null && g.participantId !== participantId) continue;
      if (mode !== null && g.mode !== mode) continue;
      ended.push(this.#end(g, 'Revoked', norm, now, trigger));
    }
    return ended;
  }

  fenceEpoch(newEpoch, {reason = 'HOST_SWITCH'} = {}) {
    if (!Number.isInteger(newEpoch) || newEpoch <= this.hostEpoch) {
      return fail('INVALID_ARGUMENT', {detail: 'epoch', expected: this.hostEpoch});
    }
    const ended = this.revokeAll(reason, {trigger: 'fence'});
    this.hostEpoch = newEpoch;
    return ok({hostEpoch: this.hostEpoch, ended});
  }

  close(reason = 'SESSION_CLOSED') {
    const ended = this.revokeAll(reason, {trigger: 'close'});
    this.closed = true;
    return ok({ended});
  }

  poll(now = this.now()) {
    const t = typeof now === 'number' ? now : this.now();
    return ok({ended: this.#expire(t)});
  }

  // Packet admission for the active grant. Valid traffic renews the active
  // lease; paused/expired/old-epoch/old-grant/old-round/old-seq are rejected
  // without touching state (except an actual deadline expiry).
  //
  // A16: expiry is classified before liveness. A target that just hit its
  // deadline or was already lazily expired by another call is EXPIRED (with
  // the original reason); unknown / wrong generation / revoked targets stay
  // STALE_GENERATION.
  admitInput({sessionId, epoch, grantId, generation, round, seq, now} = {}) {
    const t = typeof now === 'number' ? now : this.now();
    const bad = this.#context(sessionId, epoch);
    if (bad) return bad;
    const hit = this.#expireTarget(grantId, t);
    if (hit && hit.generation === generation) {
      return fail('EXPIRED', {reason: hit.reason, grantId, generation});
    }
    const past = this.expiredTarget(grantId, generation);
    if (past) return fail('EXPIRED', {reason: past.reason, grantId, generation});
    if (!this.#live(grantId, generation)) return fail('STALE_GENERATION', {grantId, generation});
    const g = this.grants.get(grantId);
    // A packet from an old pause/resume round is stale regardless of the
    // current state; only current-round packets are classified by state.
    if (!Number.isInteger(round) || round !== g.round) {
      return fail('STALE_GENERATION', {detail: 'ROUND', expected: g.round});
    }
    if (g.state !== 'Active') return fail('INVALID_STATE', {detail: g.state});
    if (seq !== undefined) {
      if (!Number.isInteger(seq) || seq <= g.lastSeq) return fail('SEQUENCE_ERROR', {expected: g.lastSeq + 1});
      g.lastSeq = seq;
    }
    g.lastActivityAt = t;
    g.leaseDeadline = t + this.activeLeaseMs;
    return ok({grant: this.#snap(g)});
  }

  get(grantId) {
    const g = this.grants.get(grantId);
    return g ? this.#snap(g) : null;
  }

  stateOf(grantId) {
    const g = this.grants.get(grantId);
    return g ? g.state : 'None';
  }

  list() {
    return [...this.grants.values()].map(g => this.#snap(g));
  }

  liveCount() {
    return this.grants.size;
  }

  findByParticipant(participantId) {
    return this.list().filter(g => g.participantId === participantId);
  }

  ended(grantId) {
    for (let i = this.history.length - 1; i >= 0; i--) {
      if (this.history[i].grantId === grantId) return {...this.history[i]};
    }
    return null;
  }

  // A16: classify an already ended target. Only the exact grantId+generation
  // that ended as Expired is EXPIRED; revoked/unknown/other generation are not.
  // History is bounded (64 entries), so an evicted target falls back to stale.
  expiredTarget(grantId, generation) {
    for (let i = this.history.length - 1; i >= 0; i--) {
      const item = this.history[i];
      if (item.grantId !== grantId) continue;
      if (item.generation === generation && item.to === 'Expired') return {...item};
      return null;
    }
    return null;
  }

  snapshot() {
    return {
      sessionId: this.sessionId, hostEpoch: this.hostEpoch, closed: this.closed,
      generation: this.generation, stats: {...this.stats}, grants: this.list(),
    };
  }
}

module.exports = {
  GrantManager, GRANT_STATES, GRANT_DIAG_STATES: DIAG_GRANT_STATES, GRANT_DEFAULTS,
};
