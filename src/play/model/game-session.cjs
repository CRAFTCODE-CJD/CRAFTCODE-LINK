'use strict';

// RP-01B — независимая машина состояний игровой сессии (GameSession).
// Idle -> Preparing -> Active -> SwitchingHost -> Active -> Closing -> Closed.
//
// Комната/медиа (Room/Media) сюда не входят: roomRef непрозрачен и не меняется
// при смене GameHost; атрибуты участников (roomOwner/mediaRole) сохраняются.
// Любой участник может предложить нового GameHost; подтверждают оба (старый и
// новый). Старые права отсекаются ростом hostEpoch; при ошибке/таймауте —
// безопасная пауза без автоматического возврата старых прав.

const {randomUUID} = require('node:crypto');
const {
  ok, fail, explicitReason, validId, validTarget, validPositiveInt,
  defaultNow, createEmitter, snapshotData,
} = require('./reasons.cjs');

const GAME_SESSION_STATES = Object.freeze(['Idle', 'Preparing', 'Active', 'SwitchingHost', 'Closing', 'Closed']);
const DIAG_STATES = Object.freeze({
  Idle: 'idle', Preparing: 'preparing', Active: 'active',
  SwitchingHost: 'switching_host', Closing: 'closing', Closed: 'closed',
});
const SWITCH_PHASES = Object.freeze(['Proposed', 'Confirmed', 'Fenced', 'Completed', 'Aborted']);

function normalizeParticipant(entry) {
  if (typeof entry === 'string') {
    if (!validId(entry)) return null;
    return {id: entry, roomOwner: false, mediaRole: null};
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || !validId(entry.id)) return null;
  const role = entry.mediaRole === undefined || entry.mediaRole === null ? null : entry.mediaRole;
  if (role !== null && (typeof role !== 'string' || role.length > 32 || /[\u0000-\u001f\u007f]/.test(role))) return null;
  return {id: entry.id, roomOwner: entry.roomOwner === true, mediaRole: role};
}

class GameSession {
  constructor({sessionId = null, now = defaultNow, onEvent = null, idFactory = randomUUID, switchTimeoutMs = 15000} = {}) {
    this.now = typeof now === 'function' ? now : defaultNow;
    this.idFactory = typeof idFactory === 'function' ? idFactory : randomUUID;
    this.switchTimeoutMs = validPositiveInt(switchTimeoutMs) ? switchTimeoutMs : 15000;
    this.emit = createEmitter(onEvent, this.now);
    this.sessionId = validId(sessionId) ? sessionId : null;
    this.roomRef = null;
    this.hostId = null;
    this.hostEpoch = 0;
    this.revision = 0;
    this.participants = new Map();
    this.gameTarget = null;
    this.targetConsent = null;
    this.inputPaused = false;
    this.pauseReason = '';
    this.lifecycle = 'Idle';
    this.switch = null;
    this.lastSwitch = null;
    this.usedSwitchIds = new Set();
  }

  #has(id) {
    return this.participants.has(id);
  }

  #transition(to, reason) {
    const from = this.lifecycle;
    if (from === to) return;
    this.lifecycle = to;
    this.revision += 1;
    const fields = {
      from: DIAG_STATES[from], to: DIAG_STATES[to],
      sessionId: this.sessionId, hostEpoch: this.hostEpoch, revision: this.revision,
    };
    if (reason !== undefined) fields.reason = explicitReason(reason, 'UNKNOWN');
    this.emit('session.transition', fields);
  }

  // Abort/failed switch: fenced epoch, explicit safe pause, no old rights.
  // Before fence the old host keeps the role, but its epoch is bumped and its
  // target consent is cleared. After fence the new host stays, target is null.
  #abort(reason, now) {
    const sw = this.switch;
    if (!sw) return ok({aborted: false});
    const norm = explicitReason(reason, 'HOST_SWITCH');
    const fenced = sw.phase === 'Fenced';
    const t = typeof now === 'number' ? now : this.now();
    if (!fenced) {
      this.hostEpoch += 1;
      this.targetConsent = null;
    }
    this.inputPaused = true;
    this.pauseReason = norm;
    sw.phase = 'Aborted';
    sw.abortedAt = t;
    sw.abortReason = norm;
    const summary = {
      switchId: sw.id, fromHostId: sw.fromHostId, toHostId: sw.toHostId,
      proposedBy: sw.proposedBy, outcome: 'Aborted', reason: norm, fenced,
      baseEpoch: sw.baseEpoch, hostEpoch: this.hostEpoch, at: t,
    };
    this.lastSwitch = summary;
    this.switch = null;
    this.#transition('Active', norm);
    this.emit('session.host_switch.aborted', {
      switchId: sw.id, fromHostId: sw.fromHostId, toHostId: sw.toHostId,
      hostId: this.hostId, hostEpoch: this.hostEpoch, fenced,
      inputPaused: true, reason: norm,
    });
    return ok({
      aborted: true, fenced, hostId: this.hostId, hostEpoch: this.hostEpoch,
      inputPaused: true, reason: norm, switch: summary,
    });
  }

  #expire(now) {
    if (this.lifecycle !== 'SwitchingHost' || !this.switch) return false;
    const t = typeof now === 'number' ? now : this.now();
    if (t >= this.switch.deadline) {
      this.#abort('HOST_SWITCH', t);
      return true;
    }
    return false;
  }

  #switchSnapshot() {
    const sw = this.switch;
    if (!sw) return null;
    return {
      id: sw.id, phase: sw.phase, fromHostId: sw.fromHostId, toHostId: sw.toHostId,
      proposedBy: sw.proposedBy, baseEpoch: sw.baseEpoch,
      confirmations: [...sw.confirmations], startedAt: sw.startedAt,
      deadline: sw.deadline, fencedEpoch: sw.fencedEpoch,
      confirmedAt: sw.confirmedAt ?? null, fencedAt: sw.fencedAt ?? null,
    };
  }

  prepare({roomRef, hostId, participants, sessionId} = {}) {
    if (this.lifecycle !== 'Idle') return fail('INVALID_STATE', {state: this.lifecycle});
    if (!validId(roomRef)) return fail('INVALID_ARGUMENT', {detail: 'roomRef'});
    if (sessionId !== undefined) {
      if (!validId(sessionId) || (this.sessionId && this.sessionId !== sessionId)) {
        return fail('INVALID_ARGUMENT', {detail: 'sessionId'});
      }
      if (!this.sessionId) this.sessionId = sessionId;
    }
    if (!this.sessionId) this.sessionId = String(this.idFactory());
    if (!Array.isArray(participants) || participants.length < 1 || participants.length > 64) {
      return fail('INVALID_ARGUMENT', {detail: 'participants'});
    }
    const map = new Map();
    for (const entry of participants) {
      const p = normalizeParticipant(entry);
      if (!p || map.has(p.id)) return fail('INVALID_ARGUMENT', {detail: 'participants'});
      map.set(p.id, p);
    }
    if (!validId(hostId) || !map.has(hostId)) return fail('INVALID_ARGUMENT', {detail: 'hostId'});
    this.roomRef = roomRef;
    this.hostId = hostId;
    this.hostEpoch = 0;
    this.participants = map;
    this.gameTarget = null;
    this.targetConsent = null;
    this.inputPaused = false;
    this.pauseReason = '';
    this.lastSwitch = null;
    this.#transition('Preparing');
    return ok({session: this.snapshot()});
  }

  activate({participantId = this.hostId, target, consent} = {}) {
    if (this.lifecycle !== 'Preparing') return fail('INVALID_STATE', {state: this.lifecycle});
    if (participantId !== this.hostId || !this.#has(participantId)) return fail('NOT_AUTHORIZED', {detail: 'HOST'});
    if (consent !== true) return fail('CONSENT_REQUIRED');
    if (!validTarget(target)) return fail('INVALID_ARGUMENT', {detail: 'target'});
    this.hostEpoch = 1;
    this.gameTarget = {id: target.id};
    this.targetConsent = {participantId, hostEpoch: this.hostEpoch, targetId: target.id, acceptedAt: this.now()};
    this.inputPaused = false;
    this.pauseReason = '';
    this.#transition('Active');
    this.emit('session.target.confirmed', {
      hostId: this.hostId, hostEpoch: this.hostEpoch, targetId: target.id, participantId,
    });
    return ok({session: this.snapshot()});
  }

  // Any participant (not only RoomOwner/GameHost) may propose another host.
  // Optional wire switchId must be a fresh valid id (replay rejected).
  proposeHostSwitch({participantId, newHostId, switchId} = {}) {
    this.#expire();
    if (this.lifecycle !== 'Active') return fail('INVALID_STATE', {state: this.lifecycle});
    if (this.inputPaused) return fail('INVALID_STATE', {detail: 'INPUT_PAUSED', reason: this.pauseReason || 'UNKNOWN'});
    if (!this.#has(participantId)) return fail('NOT_AUTHORIZED', {detail: 'PROPOSER'});
    if (!this.#has(newHostId)) return fail('INVALID_ARGUMENT', {detail: 'newHostId'});
    if (newHostId === this.hostId) return fail('INVALID_ARGUMENT', {detail: 'ALREADY_HOST'});
    let id;
    if (switchId !== undefined) {
      if (!validId(switchId)) return fail('INVALID_ARGUMENT', {detail: 'switchId'});
      if (this.usedSwitchIds.has(switchId)) return fail('STALE_GENERATION', {detail: 'SWITCH_REPLAY'});
      id = switchId;
    } else {
      id = String(this.idFactory());
    }
    this.usedSwitchIds.add(id);
    if (this.usedSwitchIds.size > 256) {
      const first = this.usedSwitchIds.values().next().value;
      this.usedSwitchIds.delete(first);
    }
    const t = this.now();
    this.switch = {
      id, phase: 'Proposed', fromHostId: this.hostId, toHostId: newHostId,
      proposedBy: participantId, baseEpoch: this.hostEpoch, confirmations: [],
      startedAt: t, deadline: t + this.switchTimeoutMs, fencedEpoch: null,
    };
    this.#transition('SwitchingHost', 'HOST_SWITCH');
    this.emit('session.host_switch.proposed', {
      switchId, fromHostId: this.switch.fromHostId, toHostId: newHostId,
      proposedBy: participantId, hostEpoch: this.hostEpoch,
      deadline: this.switch.deadline, reason: 'HOST_SWITCH',
    });
    return ok({switch: this.#switchSnapshot()});
  }

  confirmHostSwitch({participantId} = {}) {
    this.#expire();
    if (this.lifecycle !== 'SwitchingHost' || !this.switch) return fail('INVALID_STATE', {state: this.lifecycle});
    const sw = this.switch;
    if (sw.phase !== 'Proposed' && sw.phase !== 'Confirmed') return fail('INVALID_STATE', {detail: sw.phase});
    if (participantId !== sw.fromHostId && participantId !== sw.toHostId) return fail('NOT_AUTHORIZED', {detail: 'CONFIRM'});
    if (sw.confirmations.includes(participantId)) return fail('INVALID_STATE', {detail: 'DUPLICATE_CONFIRM'});
    const t = this.now();
    sw.confirmations.push(participantId);
    this.revision += 1;
    const ready = sw.confirmations.includes(sw.fromHostId) && sw.confirmations.includes(sw.toHostId);
    if (ready) {
      sw.phase = 'Confirmed';
      sw.confirmedAt = t;
      sw.deadline = t + this.switchTimeoutMs;
      this.emit('session.host_switch.confirmed', {
        switchId: sw.id, fromHostId: sw.fromHostId, toHostId: sw.toHostId,
        hostEpoch: this.hostEpoch, deadline: sw.deadline, reason: 'HOST_SWITCH',
      });
    }
    return ok({confirmed: true, ready, phase: sw.phase, switch: this.#switchSnapshot()});
  }

  // Step "old neutral/revoke" is performed by the coordinator before this call.
  fenceHostEpoch({switchId} = {}) {
    this.#expire();
    if (this.lifecycle !== 'SwitchingHost' || !this.switch) return fail('INVALID_STATE', {state: this.lifecycle});
    const sw = this.switch;
    if (sw.phase !== 'Confirmed') return fail('INVALID_STATE', {detail: sw.phase});
    if (switchId !== undefined && switchId !== sw.id) return fail('STALE_GENERATION', {detail: 'SWITCH_ID'});
    const t = this.now();
    const previousEpoch = this.hostEpoch;
    this.hostEpoch += 1;
    this.hostId = sw.toHostId;
    this.gameTarget = null;
    this.targetConsent = null;
    this.inputPaused = true;
    this.pauseReason = 'HOST_SWITCH';
    sw.phase = 'Fenced';
    sw.fencedAt = t;
    sw.fencedEpoch = this.hostEpoch;
    sw.deadline = t + this.switchTimeoutMs;
    this.revision += 1;
    this.emit('session.host_switch.fenced', {
      switchId: sw.id, fromHostId: sw.fromHostId, toHostId: sw.toHostId,
      fromEpoch: previousEpoch, hostEpoch: this.hostEpoch,
      inputPaused: true, deadline: sw.deadline, reason: 'HOST_SWITCH',
    });
    return ok({fenced: true, hostId: this.hostId, hostEpoch: this.hostEpoch, switch: this.#switchSnapshot()});
  }

  commitHostSwitch({participantId, target, consent = true} = {}) {
    this.#expire();
    if (this.lifecycle !== 'SwitchingHost' || !this.switch) return fail('INVALID_STATE', {state: this.lifecycle});
    const sw = this.switch;
    if (sw.phase !== 'Fenced') return fail('INVALID_STATE', {detail: sw.phase});
    if (participantId !== this.hostId) return fail('NOT_AUTHORIZED', {detail: 'NEW_HOST'});
    if (consent !== true) return fail('CONSENT_REQUIRED');
    if (!validTarget(target)) return fail('INVALID_ARGUMENT', {detail: 'target'});
    const t = this.now();
    this.gameTarget = {id: target.id};
    this.targetConsent = {participantId, hostEpoch: this.hostEpoch, targetId: target.id, acceptedAt: t};
    this.inputPaused = false;
    this.pauseReason = '';
    sw.phase = 'Completed';
    sw.completedAt = t;
    sw.targetId = target.id;
    const summary = {
      switchId: sw.id, fromHostId: sw.fromHostId, toHostId: sw.toHostId, proposedBy: sw.proposedBy,
      outcome: 'Completed', reason: 'HOST_SWITCH', baseEpoch: sw.baseEpoch,
      hostEpoch: this.hostEpoch, targetId: target.id, at: t,
    };
    this.lastSwitch = summary;
    this.switch = null;
    this.#transition('Active', 'HOST_SWITCH');
    this.emit('session.host_switch.completed', {
      switchId: summary.switchId, hostId: this.hostId, hostEpoch: this.hostEpoch,
      targetId: target.id, reason: 'HOST_SWITCH',
    });
    return ok({completed: true, session: this.snapshot(), switch: summary});
  }

  rejectHostSwitch({participantId, reason = 'HOST_SWITCH'} = {}) {
    this.#expire();
    if (this.lifecycle !== 'SwitchingHost' || !this.switch) return fail('INVALID_STATE', {state: this.lifecycle});
    const sw = this.switch;
    if (participantId !== sw.fromHostId && participantId !== sw.toHostId) return fail('NOT_AUTHORIZED', {detail: 'REJECT'});
    return this.#abort(explicitReason(reason, 'HOST_SWITCH'));
  }

  abortHostSwitch({reason = 'HOST_SWITCH'} = {}) {
    this.#expire();
    if (this.lifecycle !== 'SwitchingHost' || !this.switch) return fail('INVALID_STATE', {state: this.lifecycle});
    return this.#abort(explicitReason(reason, 'HOST_SWITCH'));
  }

  poll(now) {
    const aborted = this.#expire(now);
    return ok({aborted, session: this.snapshot()});
  }

  // Disconnect/failure of the old or new GameHost (RP-05). Never restores old
  // rights: mid-switch disconnect aborts the transaction into a fenced safe
  // pause (epoch bump if not yet fenced); active host disconnect bumps the
  // epoch, drops target consent and pauses input. Re-entry requires explicit
  // resumeInput with fresh consent.
  hostDisconnected({participantId, reason = 'HOST_SWITCH'} = {}) {
    this.#expire();
    if (!this.#has(participantId)) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    const norm = explicitReason(reason, 'HOST_SWITCH');
    if (this.lifecycle === 'SwitchingHost' && this.switch &&
        (participantId === this.switch.fromHostId || participantId === this.switch.toHostId)) {
      const aborted = this.#abort(norm);
      return ok({...aborted, disconnected: participantId});
    }
    if (this.lifecycle === 'Active' && participantId === this.hostId) {
      const wasPaused = this.inputPaused;
      this.hostEpoch += 1;
      this.targetConsent = null;
      this.inputPaused = true;
      this.pauseReason = norm;
      this.revision += 1;
      this.emit('session.host.disconnected', {
        hostId: this.hostId, hostEpoch: this.hostEpoch, inputPaused: true,
        targetCleared: true, reason: norm,
      });
      if (!wasPaused) this.emit('session.input.paused', {hostId: this.hostId, hostEpoch: this.hostEpoch, reason: norm});
      return ok({
        changed: true, paused: true, hostId: this.hostId, hostEpoch: this.hostEpoch,
        inputPaused: true, pauseReason: this.pauseReason, reason: norm,
      });
    }
    return ok({changed: false, ignored: true, participantId, hostId: this.hostId, hostEpoch: this.hostEpoch});
  }

  // Explicit safe confirmation of input after pause/target/switch failure.
  resumeInput({participantId, target, consent = false} = {}) {
    this.#expire();
    if (this.lifecycle !== 'Active') return fail('INVALID_STATE', {state: this.lifecycle});
    if (participantId !== this.hostId) return fail('NOT_AUTHORIZED', {detail: 'HOST'});
    if (consent !== true) return fail('CONSENT_REQUIRED');
    if (!this.inputPaused) return fail('INVALID_STATE', {detail: 'NOT_PAUSED'});
    let next = this.gameTarget;
    if (target !== undefined) {
      if (!validTarget(target)) return fail('INVALID_ARGUMENT', {detail: 'target'});
      next = {id: target.id};
    }
    if (!next) return fail('INVALID_ARGUMENT', {detail: 'TARGET_REQUIRED'});
    this.gameTarget = next;
    this.targetConsent = {participantId, hostEpoch: this.hostEpoch, targetId: next.id, acceptedAt: this.now()};
    this.inputPaused = false;
    this.pauseReason = '';
    this.revision += 1;
    this.emit('session.input.resumed', {
      hostId: this.hostId, hostEpoch: this.hostEpoch, targetId: next.id, participantId,
    });
    return ok({resumed: true, session: this.snapshot()});
  }

  changeTarget({participantId, target} = {}) {
    this.#expire();
    if (this.lifecycle !== 'Active') return fail('INVALID_STATE', {state: this.lifecycle});
    if (participantId !== this.hostId) return fail('NOT_AUTHORIZED', {detail: 'HOST'});
    if (!validTarget(target)) return fail('INVALID_ARGUMENT', {detail: 'target'});
    if (this.gameTarget && this.gameTarget.id === target.id) return fail('INVALID_STATE', {detail: 'SAME_TARGET'});
    this.gameTarget = {id: target.id};
    this.targetConsent = null;
    this.inputPaused = true;
    this.pauseReason = 'TARGET_CHANGED';
    this.revision += 1;
    this.emit('session.target.changed', {
      hostId: this.hostId, hostEpoch: this.hostEpoch, targetId: target.id,
      inputPaused: true, reason: 'TARGET_CHANGED',
    });
    return ok({changed: true, inputPaused: true, session: this.snapshot()});
  }

  pauseInput({reason = 'USER_REVOKE'} = {}) {
    this.#expire();
    if (this.lifecycle !== 'Active') return fail('INVALID_STATE', {state: this.lifecycle});
    if (this.inputPaused) return fail('INVALID_STATE', {detail: 'ALREADY_PAUSED'});
    const norm = explicitReason(reason, 'UNKNOWN');
    this.inputPaused = true;
    this.pauseReason = norm;
    this.targetConsent = null;
    this.revision += 1;
    this.emit('session.input.paused', {hostId: this.hostId, hostEpoch: this.hostEpoch, reason: norm});
    return ok({paused: true, reason: norm, session: this.snapshot()});
  }

  addParticipant(entry) {
    this.#expire();
    if (this.lifecycle !== 'Preparing' && this.lifecycle !== 'Active') return fail('INVALID_STATE', {state: this.lifecycle});
    const p = normalizeParticipant(entry);
    if (!p) return fail('INVALID_ARGUMENT', {detail: 'participant'});
    if (this.participants.has(p.id)) return fail('CONFLICT', {detail: 'PARTICIPANT_EXISTS'});
    this.participants.set(p.id, p);
    this.revision += 1;
    this.emit('session.participant.added', {participantId: p.id, hostEpoch: this.hostEpoch});
    return ok({participant: {...p}});
  }

  removeParticipant(participantId) {
    this.#expire();
    if (this.lifecycle !== 'Preparing' && this.lifecycle !== 'Active') return fail('INVALID_STATE', {state: this.lifecycle});
    if (!this.participants.has(participantId)) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    if (participantId === this.hostId) return fail('CONFLICT', {detail: 'CURRENT_HOST'});
    this.participants.delete(participantId);
    this.revision += 1;
    this.emit('session.participant.removed', {participantId, hostEpoch: this.hostEpoch});
    return ok({removed: participantId});
  }

  close({reason = 'SESSION_CLOSED'} = {}) {
    if (this.lifecycle === 'Closed') return ok({alreadyClosed: true, session: this.snapshot()});
    if (this.lifecycle === 'Idle') return fail('INVALID_STATE', {state: 'Idle'});
    const norm = explicitReason(reason, 'SESSION_CLOSED');
    if (this.lifecycle === 'Closing') {
      this.#transition('Closed', norm);
      this.emit('session.closed', {sessionId: this.sessionId, hostEpoch: this.hostEpoch, reason: norm});
      return ok({closed: true, session: this.snapshot()});
    }
    if (this.switch) {
      const sw = this.switch;
      this.lastSwitch = {
        switchId: sw.id, fromHostId: sw.fromHostId, toHostId: sw.toHostId, proposedBy: sw.proposedBy,
        outcome: 'Aborted', reason: norm, fenced: sw.phase === 'Fenced',
        baseEpoch: sw.baseEpoch, hostEpoch: this.hostEpoch, at: this.now(),
      };
      this.switch = null;
    }
    this.inputPaused = false;
    this.pauseReason = '';
    this.#transition('Closing', norm);
    this.#transition('Closed', norm);
    this.emit('session.closed', {sessionId: this.sessionId, hostEpoch: this.hostEpoch, reason: norm});
    return ok({closed: true, session: this.snapshot()});
  }

  snapshot() {
    return {
      sessionId: this.sessionId, roomRef: this.roomRef, hostId: this.hostId,
      hostEpoch: this.hostEpoch, revision: this.revision, lifecycle: this.lifecycle,
      diagState: DIAG_STATES[this.lifecycle],
      participants: [...this.participants.values()].map(p => ({...p})),
      gameTarget: this.gameTarget ? {...this.gameTarget} : null,
      targetConsent: this.targetConsent ? {...this.targetConsent} : null,
      inputPaused: this.inputPaused, pauseReason: this.pauseReason,
      switch: this.#switchSnapshot(),
      lastSwitch: this.lastSwitch ? snapshotData(this.lastSwitch) : null,
    };
  }

  isHost(id) {
    return this.lifecycle !== 'Idle' && this.hostId === id;
  }

  isEpoch(epoch) {
    return Number.isInteger(epoch) && epoch === this.hostEpoch;
  }

  getState() {
    return this.lifecycle;
  }
}

module.exports = {GameSession, GAME_SESSION_STATES, GAME_SESSION_DIAG_STATES: DIAG_STATES, SWITCH_PHASES};
