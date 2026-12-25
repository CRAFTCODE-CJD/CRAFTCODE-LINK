'use strict';

// RP-01B — read-only адаптер от текущего PlaySession (craftlink play v1) к
// терминам новой модели. Он НЕ подключён к сетевому рантайму и не меняет
// поведение src/play/session.cjs; используется для миграции/тестов RP-02/04.

const {ok, fail, validId, validSlot, normalizeReason, REASON_SET} = require('./reasons.cjs');

const LEGACY_MODE_DEVICES = Object.freeze({
  pad: Object.freeze(['pad']),
  pointer: Object.freeze(['mouse']),
  actions: Object.freeze(['keyboard']),
  both: Object.freeze(['keyboard', 'mouse']),
});
const LEGACY_PHASE_STATES = Object.freeze({
  watch: 'None', offered: 'Offered', waiting: 'Accepted',
  starting: 'Accepted', active: 'Active', paused: 'Paused',
});
const LEGACY_REASON_MAP = Object.freeze({
  emergency: 'EMERGENCY_STOP', stopped: 'USER_REVOKE', declined: 'USER_REVOKE', decline: 'USER_REVOKE',
  disconnected: 'ICE_DISCONNECTED', source: 'TARGET_CHANGED', screen: 'VIDEO_UNAVAILABLE',
  device: 'INPUT_DEVICE_DISCONNECTED', pad: 'BACKEND_ERROR', unsupported: 'BACKEND_ERROR',
  window: 'TARGET_CHANGED', view: 'VIDEO_UNAVAILABLE', rate: 'RATE_LIMIT', sequence: 'SEQUENCE_ERROR',
  closed: 'SESSION_CLOSED', host: 'HOST_FOCUS_LOST', guest: 'GUEST_FOCUS_LOST',
  network: 'ICE_DISCONNECTED', away: 'GUEST_FOCUS_LOST', stall: 'HEARTBEAT_TIMEOUT',
  timeout: 'HEARTBEAT_TIMEOUT', focus: 'HOST_FOCUS_LOST',
});

function legacyModeDevices(mode) {
  const list = LEGACY_MODE_DEVICES[mode];
  return list ? [...list] : null;
}

function legacyPhaseToState(phase) {
  return Object.prototype.hasOwnProperty.call(LEGACY_PHASE_STATES, phase) ? LEGACY_PHASE_STATES[phase] : null;
}

function legacyReasonToModel(reason) {
  if (typeof reason === 'string' && REASON_SET.has(reason)) return reason;
  if (typeof reason === 'string' && Object.prototype.hasOwnProperty.call(LEGACY_REASON_MAP, reason)) {
    return normalizeReason(LEGACY_REASON_MAP[reason]);
  }
  return 'UNKNOWN';
}

function fromLegacyPeer(row, {sessionId, hostEpoch = 0} = {}) {
  if (!validId(sessionId)) return fail('INVALID_ARGUMENT', {detail: 'sessionId'});
  if (!row || typeof row !== 'object' || Array.isArray(row)) return fail('INVALID_ARGUMENT', {detail: 'peer'});
  if (!validId(row.peer)) return fail('INVALID_ARGUMENT', {detail: 'peer'});
  if (!validSlot(row.slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
  const state = legacyPhaseToState(row.phase);
  if (!state) return fail('INVALID_ARGUMENT', {detail: 'phase'});
  const modes = legacyModeDevices(row.mode);
  if (!modes && row.phase !== 'watch') return fail('UNSUPPORTED', {detail: 'mode'});
  return ok({
    descriptor: {
      source: 'craftlink.play.v1', legacy: true, sessionId,
      hostEpoch: Number.isInteger(hostEpoch) && hostEpoch >= 0 ? hostEpoch : 0,
      grantId: typeof row.grant === 'string' && row.grant.length > 0 ? row.grant : null,
      participantId: row.peer, logicalSlot: row.slot, mode: row.mode || 'none',
      modes: modes || [], state, diagState: state === 'None' ? 'none' : state.toLowerCase(),
    },
  });
}

function fromLegacySnapshot(snapshot, {sessionId, hostEpoch = 0} = {}) {
  if (!validId(sessionId)) return fail('INVALID_ARGUMENT', {detail: 'sessionId'});
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) || !Array.isArray(snapshot.peers)) {
    return fail('INVALID_ARGUMENT', {detail: 'snapshot'});
  }
  const grants = [];
  for (const row of snapshot.peers) {
    const mapped = fromLegacyPeer(row, {sessionId, hostEpoch});
    if (mapped.ok) grants.push(mapped.descriptor);
  }
  return ok({
    legacy: true, sessionId, hostEpoch, sharing: snapshot.sharing === true,
    reason: snapshot.reason ? legacyReasonToModel(snapshot.reason) : 'UNKNOWN',
    remote: snapshot.remote === true, grants,
  });
}

module.exports = {
  LEGACY_MODE_DEVICES, LEGACY_PHASE_STATES, LEGACY_REASON_MAP,
  legacyModeDevices, legacyPhaseToState, legacyReasonToModel,
  fromLegacyPeer, fromLegacySnapshot,
};
