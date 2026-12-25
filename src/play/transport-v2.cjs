'use strict';

// RP-04 — Play transport v2: версионированный контракт, два логических канала
// (ordered/reliable control + unordered/fresh snapshots), строгая валидация,
// fencing grant/epoch/generation/route, ACK/repair, дедупликация relative mouse,
// watchdog/lease, rate limit/backpressure и адаптер к PlayCoordinator/DeviceHost.
//
// Границы:
// * Модуль не зависит от Electron, renderer, сети, ОС и src/diag.
// * Legacy PlaySession/protocol.cjs (v1) не изменяются и не вызываются здесь.
// * v1/неизвестная версия получает typed UNSUPPORTED_VERSION без fallback.
// * В события/метрики не попадают raw snapshot, коды клавиш, координаты/дельты.

const {randomUUID} = require('node:crypto');
const {
  ok, fail, isPlainObject, defaultNow, createEmitter,
  normalizeReason, REASON_SET,
} = require('./model/reasons.cjs');
const {neutralSnapshot, validateSnapshot, SNAPSHOT_MAX_BYTES} = require('./model/snapshot.cjs');
const {GameHostDirectory, authorizeGameRoute} = require('./model/coordinator.cjs');
const {Rate} = require('./protocol.cjs');

const PROTOCOL_VERSION = 2;
const MIN_SUPPORTED_VERSION = 2;
const SUPPORTED_VERSIONS = Object.freeze([2]);

const MAX_FRAME_BYTES = 2048;
const MAX_CONTROL_BYTES = 1024;
const MAX_EPOCH = 2000000000;
const MAX_SEQ = 0x7fffffff;
const MAX_EDGE = 0x7fffffff;
const MAX_TICK = 0x7fffffff;
const MAX_SLOT = 8;
const MAX_SNAPSHOT_BYTES = SNAPSHOT_MAX_BYTES;

const DEFAULT_LEASE_MS = 350;
const DEFAULT_OFFER_TTL_MS = 40000;
const DEFAULT_HEARTBEAT_MS = 80;
const DEFAULT_RATE_PER_SEC = 130;
const DEFAULT_RATE_BURST = 100;
const DEFAULT_QUICK_RATE_PER_SEC = 30;
const DEFAULT_QUICK_RATE_BURST = 12;
const DEFAULT_MAX_PENDING_EDGES = 16;
const DEFAULT_REPAIR_AFTER_MS = 20;
const DEFAULT_REPAIR_RETRY_MS = 25;
const DEFAULT_REPAIR_WINDOW_MS = 300;
const DEFAULT_MAX_REPAIR_TRIES = 2;
const DEFAULT_METRICS_INTERVAL_MS = 1000;
const DEFAULT_MAX_RATE_VIOLATIONS = 3;
const DEFAULT_SWITCH_TIMEOUT_MS = 15000;

const RELIABLE_LANE = 'link-play-control-v2';
const SNAPSHOT_LANE = 'link-play-state-v2';

const DEVICE_TYPES = Object.freeze(['pad', 'keyboard', 'mouse']);
const DEVICE_TYPE_WIRE_SET = new Set(DEVICE_TYPES);
const WIRE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

const RELIABLE_OPS = Object.freeze([
  'hello', 'welcome', 'offer', 'accept', 'start', 'pause', 'resume',
  'revoke', 'stop', 'close', 'edge', 'ack', 'beat',
  'host_propose', 'host_confirm', 'host_fence', 'host_activate', 'host_abort',
]);
const SNAPSHOT_OPS = Object.freeze(['state', 'quick']);
const HOST_SWITCH_OPS = Object.freeze([
  'host_propose', 'host_confirm', 'host_fence', 'host_activate', 'host_abort',
]);
const RELIABLE_OP_SET = new Set(RELIABLE_OPS);
const SNAPSHOT_OP_SET = new Set(SNAPSHOT_OPS);
const HOST_SWITCH_OP_SET = new Set(HOST_SWITCH_OPS);

const GRANT_BASE = Object.freeze([
  'v', 'op', 'sessionId', 'hostEpoch', 'grantId', 'generation', 'round', 'slot', 'type',
]);
const OP_KEYS = Object.freeze({
  hello: Object.freeze(['v', 'op', 'sessionId', 'hostEpoch', 'supported', 'nonce']),
  welcome: Object.freeze(['v', 'op', 'sessionId', 'hostEpoch', 'negotiated', 'nonce']),
  offer: GRANT_BASE,
  accept: GRANT_BASE,
  start: GRANT_BASE,
  pause: Object.freeze([...GRANT_BASE, 'reason']),
  resume: GRANT_BASE,
  revoke: Object.freeze([...GRANT_BASE, 'reason']),
  stop: Object.freeze([...GRANT_BASE, 'reason']),
  close: Object.freeze(['v', 'op', 'sessionId', 'hostEpoch', 'reason']),
  edge: Object.freeze([...GRANT_BASE, 'seq', 'edge', 'tick', 'snapshot']),
  state: Object.freeze([...GRANT_BASE, 'seq', 'edge', 'tick', 'snapshot']),
  quick: Object.freeze([...GRANT_BASE, 'seq', 'edge', 'tick', 'snapshot']),
  ack: Object.freeze([...GRANT_BASE, 'seq', 'edge', 'tick']),
  beat: Object.freeze([...GRANT_BASE, 'tick']),
  host_propose: Object.freeze(['v', 'op', 'sessionId', 'hostEpoch', 'switchId', 'fromHostId', 'toHostId', 'proposedBy']),
  host_confirm: Object.freeze(['v', 'op', 'sessionId', 'hostEpoch', 'switchId', 'participantId', 'fromHostId', 'toHostId']),
  host_fence: Object.freeze(['v', 'op', 'sessionId', 'hostEpoch', 'switchId', 'fromHostId', 'toHostId', 'nextEpoch']),
  host_activate: Object.freeze(['v', 'op', 'sessionId', 'hostEpoch', 'switchId', 'hostId']),
  host_abort: Object.freeze(['v', 'op', 'sessionId', 'hostEpoch', 'switchId', 'fromHostId', 'toHostId', 'by', 'reason', 'nextEpoch']),
});

function intIn(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}

function posInt(value, min, max, fallback) {
  return intIn(value, min, max) ? value : fallback;
}

function wireId(value) {
  return typeof value === 'string' && WIRE_ID_RE.test(value);
}

function exactKeys(value, keys) {
  const own = Object.keys(value);
  if (own.length !== keys.length) return false;
  for (const key of keys) if (!Object.hasOwn(value, key)) return false;
  return true;
}

function reasonValid(value) {
  return typeof value === 'string' && REASON_SET.has(value);
}

function safeReason(value, fallback = 'UNKNOWN') {
  return typeof value === 'string' && REASON_SET.has(value) ? value : fallback;
}

function edgeSignature(type, snapshot) {
  if (type === 'pad') return snapshot.buttons.join('');
  if (type === 'keyboard') return `${[...snapshot.keys].sort().join(',')}|${snapshot.modifiers}`;
  return String(snapshot.buttons);
}

function neutralSignature(type) {
  const neutral = neutralSnapshot(type);
  return neutral ? edgeSignature(type, neutral) : '';
}

function versionRefusal(got) {
  const extra = {detail: 'UNSUPPORTED_VERSION', minVersion: MIN_SUPPORTED_VERSION, supported: [...SUPPORTED_VERSIONS]};
  if (Number.isInteger(got)) extra.got = got;
  return fail('UNSUPPORTED', extra);
}

// Явная версионная переговорка. Возвращает только v2 или typed-отказ;
// никакого автоматического перехода на v1/legacy нет.
function negotiateVersion(offer = {}) {
  let requested;
  let supported;
  if (Array.isArray(offer)) {
    supported = offer;
  } else if (isPlainObject(offer)) {
    requested = offer.v;
    if (requested !== undefined && requested !== PROTOCOL_VERSION) {
      if (Number.isInteger(requested) && requested >= 1 && requested <= 99) return versionRefusal(requested);
      return fail('INVALID_ARGUMENT', {detail: 'VERSION'});
    }
    supported = offer.supported === undefined
      ? (requested === undefined ? [] : [requested])
      : offer.supported;
  } else {
    return fail('INVALID_ARGUMENT', {detail: 'NEGOTIATION'});
  }
  if (!Array.isArray(supported) || supported.length < 1 || supported.length > 8) {
    return fail('INVALID_ARGUMENT', {detail: 'SUPPORTED'});
  }
  const seen = new Set();
  for (const version of supported) {
    if (!Number.isInteger(version) || version < 1 || version > 99 || seen.has(version)) {
      return fail('INVALID_ARGUMENT', {detail: 'SUPPORTED'});
    }
    seen.add(version);
  }
  if (!seen.has(PROTOCOL_VERSION)) {
    return versionRefusal(seen.has(1) ? 1 : undefined);
  }
  return ok({version: PROTOCOL_VERSION, negotiated: PROTOCOL_VERSION});
}

function validateV2Frame(frame, {fast = false} = {}) {
  if (!isPlainObject(frame)) return fail('INVALID_ARGUMENT', {detail: 'FRAME'});
  if (frame.v === 1) return versionRefusal(1);
  if (frame.v !== PROTOCOL_VERSION) {
    if (Number.isInteger(frame.v) && frame.v >= 1 && frame.v <= 99) return versionRefusal(frame.v);
    return fail('INVALID_ARGUMENT', {detail: 'VERSION'});
  }
  if (typeof frame.op !== 'string' || frame.op.length === 0) return fail('INVALID_ARGUMENT', {detail: 'OP'});
  const keys = OP_KEYS[frame.op];
  if (!keys) return fail('UNSUPPORTED', {detail: 'OP'});
  const laneFast = SNAPSHOT_OP_SET.has(frame.op);
  if (fast !== laneFast) return fail('INVALID_ARGUMENT', {detail: 'LANE'});
  if (!exactKeys(frame, keys)) return fail('INVALID_ARGUMENT', {detail: 'FIELD'});

  const op = frame.op;
  const normalized = {v: PROTOCOL_VERSION, op};

  if (op === 'hello' || op === 'welcome' || op === 'close') {
    if (!wireId(frame.sessionId)) return fail('INVALID_ARGUMENT', {detail: 'SESSION_ID'});
    if (!intIn(frame.hostEpoch, 0, MAX_EPOCH)) return fail('INVALID_ARGUMENT', {detail: 'HOST_EPOCH'});
    normalized.sessionId = frame.sessionId;
    normalized.hostEpoch = frame.hostEpoch;
    if (op === 'hello') {
      if (!Array.isArray(frame.supported) || frame.supported.length < 1 || frame.supported.length > 8) {
        return fail('INVALID_ARGUMENT', {detail: 'SUPPORTED'});
      }
      const seen = new Set();
      for (const version of frame.supported) {
        if (!Number.isInteger(version) || version < 1 || version > 99 || seen.has(version)) {
          return fail('INVALID_ARGUMENT', {detail: 'SUPPORTED'});
        }
        seen.add(version);
      }
      if (!wireId(frame.nonce)) return fail('INVALID_ARGUMENT', {detail: 'NONCE'});
      normalized.supported = [...frame.supported];
      normalized.nonce = frame.nonce;
    } else if (op === 'welcome') {
      if (frame.negotiated !== PROTOCOL_VERSION) {
        if (Number.isInteger(frame.negotiated) && frame.negotiated >= 1 && frame.negotiated <= 99) {
          return versionRefusal(frame.negotiated);
        }
        return fail('INVALID_ARGUMENT', {detail: 'NEGOTIATED'});
      }
      if (!wireId(frame.nonce)) return fail('INVALID_ARGUMENT', {detail: 'NONCE'});
      normalized.negotiated = PROTOCOL_VERSION;
      normalized.nonce = frame.nonce;
    } else {
      if (!reasonValid(frame.reason)) return fail('INVALID_ARGUMENT', {detail: 'REASON'});
      normalized.reason = frame.reason;
    }
    return ok({frame: normalized, fast: laneFast});
  }

  // Host switch control frames (RP-05): session-level, reliable lane only,
  // строгие ключи/идентификаторы/эпохи; не содержат grant/snapshot/команд ОС.
  if (HOST_SWITCH_OP_SET.has(op)) {
    if (!wireId(frame.sessionId)) return fail('INVALID_ARGUMENT', {detail: 'SESSION_ID'});
    if (!intIn(frame.hostEpoch, 0, MAX_EPOCH)) return fail('INVALID_ARGUMENT', {detail: 'HOST_EPOCH'});
    normalized.sessionId = frame.sessionId;
    normalized.hostEpoch = frame.hostEpoch;
    const range = {fast: laneFast};
    if (op === 'host_propose') {
      if (!wireId(frame.switchId) || !wireId(frame.fromHostId) || !wireId(frame.toHostId) ||
          !wireId(frame.proposedBy)) return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_FIELD'});
      if (frame.fromHostId === frame.toHostId) return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_SAME'});
      normalized.switchId = frame.switchId;
      normalized.fromHostId = frame.fromHostId;
      normalized.toHostId = frame.toHostId;
      normalized.proposedBy = frame.proposedBy;
      return ok({frame: normalized, ...range});
    }
    if (op === 'host_confirm') {
      if (!wireId(frame.switchId) || !wireId(frame.participantId) ||
          !wireId(frame.fromHostId) || !wireId(frame.toHostId)) {
        return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_FIELD'});
      }
      if (frame.fromHostId === frame.toHostId) return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_SAME'});
      if (frame.participantId !== frame.fromHostId && frame.participantId !== frame.toHostId) {
        return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_PARTICIPANT'});
      }
      normalized.switchId = frame.switchId;
      normalized.participantId = frame.participantId;
      normalized.fromHostId = frame.fromHostId;
      normalized.toHostId = frame.toHostId;
      return ok({frame: normalized, ...range});
    }
    if (op === 'host_fence') {
      if (!wireId(frame.switchId) || !wireId(frame.fromHostId) || !wireId(frame.toHostId)) {
        return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_FIELD'});
      }
      if (frame.fromHostId === frame.toHostId) return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_SAME'});
      if (!intIn(frame.nextEpoch, 1, MAX_EPOCH) || frame.nextEpoch !== frame.hostEpoch + 1 ||
          frame.nextEpoch > MAX_EPOCH) {
        return fail('INVALID_ARGUMENT', {detail: 'NEXT_EPOCH'});
      }
      normalized.switchId = frame.switchId;
      normalized.fromHostId = frame.fromHostId;
      normalized.toHostId = frame.toHostId;
      normalized.nextEpoch = frame.nextEpoch;
      return ok({frame: normalized, ...range});
    }
    if (op === 'host_activate') {
      if (!wireId(frame.switchId) || !wireId(frame.hostId)) {
        return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_FIELD'});
      }
      normalized.switchId = frame.switchId;
      normalized.hostId = frame.hostId;
      return ok({frame: normalized, ...range});
    }
    // host_abort
    if (!wireId(frame.switchId) || !wireId(frame.fromHostId) || !wireId(frame.toHostId) ||
        !wireId(frame.by)) return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_FIELD'});
    if (frame.fromHostId === frame.toHostId) return fail('INVALID_ARGUMENT', {detail: 'HOST_SWITCH_SAME'});
    if (frame.by !== frame.fromHostId && frame.by !== frame.toHostId) {
      return fail('INVALID_ARGUMENT', {detail: 'HOST_ABORT_BY'});
    }
    if (!reasonValid(frame.reason)) return fail('INVALID_ARGUMENT', {detail: 'REASON'});
    if (!intIn(frame.nextEpoch, 1, MAX_EPOCH) ||
        (frame.nextEpoch !== frame.hostEpoch && frame.nextEpoch !== frame.hostEpoch + 1) ||
        frame.nextEpoch > MAX_EPOCH) {
      return fail('INVALID_ARGUMENT', {detail: 'NEXT_EPOCH'});
    }
    normalized.switchId = frame.switchId;
    normalized.fromHostId = frame.fromHostId;
    normalized.toHostId = frame.toHostId;
    normalized.by = frame.by;
    normalized.reason = frame.reason;
    normalized.nextEpoch = frame.nextEpoch;
    return ok({frame: normalized, ...range});
  }

  // Все остальные операции привязаны к grant/session/epoch/слоту/типу.
  if (!wireId(frame.sessionId)) return fail('INVALID_ARGUMENT', {detail: 'SESSION_ID'});
  if (!intIn(frame.hostEpoch, 0, MAX_EPOCH)) return fail('INVALID_ARGUMENT', {detail: 'HOST_EPOCH'});
  if (!wireId(frame.grantId)) return fail('INVALID_ARGUMENT', {detail: 'GRANT_ID'});
  if (!intIn(frame.generation, 1, MAX_EPOCH)) return fail('INVALID_ARGUMENT', {detail: 'GENERATION'});
  if (!intIn(frame.round, 0, MAX_EPOCH)) return fail('INVALID_ARGUMENT', {detail: 'ROUND'});
  if (!intIn(frame.slot, 1, MAX_SLOT)) return fail('INVALID_ARGUMENT', {detail: 'SLOT'});
  if (typeof frame.type !== 'string' || !DEVICE_TYPE_WIRE_SET.has(frame.type)) {
    return fail('INVALID_ARGUMENT', {detail: 'TYPE'});
  }
  Object.assign(normalized, {
    sessionId: frame.sessionId, hostEpoch: frame.hostEpoch, grantId: frame.grantId,
    generation: frame.generation, round: frame.round, slot: frame.slot, type: frame.type,
  });

  if (op === 'pause' || op === 'revoke' || op === 'stop') {
    if (!reasonValid(frame.reason)) return fail('INVALID_ARGUMENT', {detail: 'REASON'});
    normalized.reason = frame.reason;
    return ok({frame: normalized, fast: laneFast});
  }
  if (op === 'offer' || op === 'accept' || op === 'start' || op === 'resume') {
    return ok({frame: normalized, fast: laneFast});
  }
  if (op === 'beat') {
    if (!intIn(frame.tick, 1, MAX_TICK)) return fail('INVALID_ARGUMENT', {detail: 'TICK'});
    normalized.tick = frame.tick;
    return ok({frame: normalized, fast: laneFast});
  }
  if (op === 'ack') {
    if (!intIn(frame.seq, 0, MAX_SEQ)) return fail('INVALID_ARGUMENT', {detail: 'SEQ'});
    if (!intIn(frame.edge, 0, MAX_EDGE)) return fail('INVALID_ARGUMENT', {detail: 'EDGE'});
    if (!intIn(frame.tick, 0, MAX_TICK)) return fail('INVALID_ARGUMENT', {detail: 'TICK'});
    normalized.seq = frame.seq;
    normalized.edge = frame.edge;
    normalized.tick = frame.tick;
    return ok({frame: normalized, fast: laneFast});
  }
  if (op === 'edge' || op === 'state' || op === 'quick') {
    if (!intIn(frame.seq, 1, MAX_SEQ)) return fail('INVALID_ARGUMENT', {detail: 'SEQ'});
    if (!intIn(frame.edge, 0, MAX_EDGE)) return fail('INVALID_ARGUMENT', {detail: 'EDGE'});
    if (!intIn(frame.tick, 1, MAX_TICK)) return fail('INVALID_ARGUMENT', {detail: 'TICK'});
    if (!isPlainObject(frame.snapshot)) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT'});
    const snap = validateSnapshot(frame.type, frame.snapshot);
    if (!snap.ok) return fail(snap.code || 'INVALID_ARGUMENT', {detail: snap.detail || 'SNAPSHOT'});
    let bytes;
    try { bytes = Buffer.byteLength(JSON.stringify(snap.snapshot), 'utf8'); } catch { bytes = Infinity; }
    if (bytes > MAX_SNAPSHOT_BYTES) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_SIZE'});
    normalized.seq = frame.seq;
    normalized.edge = frame.edge;
    normalized.tick = frame.tick;
    normalized.snapshot = snap.snapshot;
    return ok({frame: normalized, fast: laneFast});
  }
  return fail('UNSUPPORTED', {detail: 'OP'});
}

function decodeV2(raw, {fast = false, maxFrameBytes = MAX_FRAME_BYTES, maxControlBytes = MAX_CONTROL_BYTES} = {}) {
  if (typeof raw !== 'string') return fail('INVALID_ARGUMENT', {detail: 'FRAME'});
  if (raw.length > maxFrameBytes) return fail('INVALID_ARGUMENT', {detail: 'FRAME_TOO_LARGE'});
  let bytes;
  try { bytes = Buffer.byteLength(raw, 'utf8'); } catch { return fail('INVALID_ARGUMENT', {detail: 'FRAME'}); }
  if (bytes > maxFrameBytes) return fail('INVALID_ARGUMENT', {detail: 'FRAME_TOO_LARGE'});
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return fail('INVALID_ARGUMENT', {detail: 'FRAME'}); }
  if (!isPlainObject(parsed)) return fail('INVALID_ARGUMENT', {detail: 'FRAME'});
  if (parsed.v === 1) return versionRefusal(1);
  if (parsed.v !== PROTOCOL_VERSION) {
    if (Number.isInteger(parsed.v) && parsed.v >= 1 && parsed.v <= 99) return versionRefusal(parsed.v);
    return fail('INVALID_ARGUMENT', {detail: 'VERSION'});
  }
  const res = validateV2Frame(parsed, {fast: fast === true});
  if (!res.ok) return res;
  if (!res.fast && bytes > maxControlBytes) return fail('INVALID_ARGUMENT', {detail: 'FRAME_TOO_LARGE'});
  return res;
}

function encodeV2(op, fields = {}) {
  if (!isPlainObject(fields)) throw new TypeError('encodeV2 fields must be an object');
  const candidate = {...fields, v: PROTOCOL_VERSION, op};
  const fast = SNAPSHOT_OP_SET.has(op);
  const res = validateV2Frame(candidate, {fast});
  if (!res.ok) throw new TypeError(`invalid v2 frame: ${res.code}/${res.detail || 'FRAME'}`);
  const raw = JSON.stringify(res.frame);
  const limit = fast ? MAX_FRAME_BYTES : MAX_CONTROL_BYTES;
  if (Buffer.byteLength(raw, 'utf8') > limit) throw new TypeError('v2 frame too large');
  return raw;
}

// ---------------------------------------------------------------------------
// Транспортная конечная точка. Одна точка обслуживает одного аутентифицированного
// peer на одном маршруте/канале и один текущий grant (как и PlaySession).
// Для нескольких грантов одного хоста создаётся несколько точек (по одной на
// peer/устройство); так сохраняется простая модель авторизации без смешивания прав.
// ---------------------------------------------------------------------------
class TransportV2Endpoint {
  constructor({
    role, sessionId, hostEpoch = 0, now = defaultNow, onEvent = null, idFactory = null,
    leaseMs = DEFAULT_LEASE_MS, offerTtlMs = DEFAULT_OFFER_TTL_MS, heartbeatMs = DEFAULT_HEARTBEAT_MS,
    ratePerSec = DEFAULT_RATE_PER_SEC, rateBurst = DEFAULT_RATE_BURST,
    outRatePerSec = null, outRateBurst = null,
    quickRatePerSec = DEFAULT_QUICK_RATE_PER_SEC, quickRateBurst = DEFAULT_QUICK_RATE_BURST,
    maxPendingEdges = DEFAULT_MAX_PENDING_EDGES,
    repairAfterMs = DEFAULT_REPAIR_AFTER_MS, repairRetryMs = DEFAULT_REPAIR_RETRY_MS,
    repairWindowMs = DEFAULT_REPAIR_WINDOW_MS, maxRepairTries = DEFAULT_MAX_REPAIR_TRIES,
    maxFrameBytes = MAX_FRAME_BYTES, maxControlBytes = MAX_CONTROL_BYTES,
    switchTimeoutMs = DEFAULT_SWITCH_TIMEOUT_MS,
  } = {}) {
    if (role !== 'host' && role !== 'guest') throw new TypeError('TransportV2Endpoint requires role host|guest');
    if (!wireId(sessionId)) throw new TypeError('TransportV2Endpoint requires a wire sessionId');
    if (!intIn(hostEpoch, 0, MAX_EPOCH)) throw new TypeError('TransportV2Endpoint requires hostEpoch 0..MAX_EPOCH');
    this.role = role;
    this.sessionId = sessionId;
    this.hostEpoch = hostEpoch;
    this.now = typeof now === 'function' ? now : defaultNow;
    this.emit = createEmitter(onEvent, this.now);
    this.idFactory = typeof idFactory === 'function' ? idFactory : null;

    this.leaseMs = posInt(leaseMs, 1, 600000, DEFAULT_LEASE_MS);
    this.offerTtlMs = posInt(offerTtlMs, 1, 600000, DEFAULT_OFFER_TTL_MS);
    this.heartbeatMs = posInt(heartbeatMs, 1, 600000, DEFAULT_HEARTBEAT_MS);
    this.ratePerSec = posInt(ratePerSec, 1, 100000, DEFAULT_RATE_PER_SEC);
    this.rateBurst = posInt(rateBurst, 1, 100000, DEFAULT_RATE_BURST);
    this.outRatePerSec = posInt(outRatePerSec, 1, 100000, this.ratePerSec);
    this.outRateBurst = posInt(outRateBurst, 1, 100000, this.rateBurst);
    this.quickRatePerSec = posInt(quickRatePerSec, 1, 100000, DEFAULT_QUICK_RATE_PER_SEC);
    this.quickRateBurst = posInt(quickRateBurst, 1, 100000, DEFAULT_QUICK_RATE_BURST);
    this.maxPendingEdges = posInt(maxPendingEdges, 1, 1024, DEFAULT_MAX_PENDING_EDGES);
    this.repairAfterMs = posInt(repairAfterMs, 1, 10000, DEFAULT_REPAIR_AFTER_MS);
    this.repairRetryMs = posInt(repairRetryMs, 1, 10000, DEFAULT_REPAIR_RETRY_MS);
    this.repairWindowMs = posInt(repairWindowMs, 1, 60000, DEFAULT_REPAIR_WINDOW_MS);
    this.maxRepairTries = posInt(maxRepairTries, 0, 32, DEFAULT_MAX_REPAIR_TRIES);
    this.maxFrameBytes = posInt(maxFrameBytes, 256, MAX_FRAME_BYTES, MAX_FRAME_BYTES);
    this.maxControlBytes = posInt(maxControlBytes, 256, MAX_CONTROL_BYTES, MAX_CONTROL_BYTES);
    this.switchTimeoutMs = posInt(switchTimeoutMs, 1, 600000, DEFAULT_SWITCH_TIMEOUT_MS);

    this.binding = null;
    this.connected = false;
    this.negotiated = null;
    this.helloNonce = null;
    this.peerNonce = null;
    this.closed = false;
    this.grant = null;
    this.hostSwitch = null;
    this.hostId = null;
    this.seenSwitches = new Set();
    this.seenSwitchOrder = [];
    const start = this.now();
    this.inRate = new Rate(this.ratePerSec, this.rateBurst, start);
    this.outRate = new Rate(this.outRatePerSec, this.outRateBurst, start);
    this.quickRate = new Rate(this.quickRatePerSec, this.quickRateBurst, start);
    this._stats = {
      sent: 0, received: 0, applied: 0, dropped: 0, duplicates: 0, rejected: 0, unauthorized: 0,
      rateLimited: 0, backpressure: 0, repaired: 0, repairExpired: 0, acked: 0, acksSent: 0,
      beatsSent: 0, beatsReceived: 0, watchdogs: 0, routeFences: 0, versionRejected: 0,
      negotiated: 0, sequenceErrors: 0, edgesApplied: 0, quickApplied: 0, stateApplied: 0,
      offers: 0, starts: 0, pauses: 0, ends: 0,
      hostProposals: 0, hostConfirms: 0, hostFences: 0, hostActivations: 0, hostAborts: 0,
    };
    this.peakQueue = 0;
    this._nonceCounter = 0;
  }

  stats() {
    return {
      ...this._stats,
      pendingEdges: this.grant ? this.grant.pendingEdges.size : 0,
      queueDepth: this.queueDepth(),
      peakQueue: this.peakQueue,
      negotiated: this.negotiated,
      bound: !!(this.binding && this.connected),
      grantState: this.grant ? this.grant.state : 'none',
      hostSwitch: this.hostSwitchSummary(),
    };
  }

  hostSwitchSummary() {
    const sw = this.hostSwitch;
    if (!sw) return null;
    return {
      id: sw.id, phase: sw.phase, fromHostId: sw.fromHostId, toHostId: sw.toHostId,
      proposedBy: sw.proposedBy, baseEpoch: sw.baseEpoch, nextEpoch: sw.nextEpoch,
      confirmations: [...sw.confirmations], deadline: sw.deadline,
      abortReason: sw.abortReason || null, expired: sw.expired === true,
    };
  }

  queueDepth() {
    const g = this.grant;
    if (!g) return 0;
    return g.pendingEdges ? g.pendingEdges.size : 0;
  }

  #noteQueue() {
    const depth = this.queueDepth();
    if (depth > this.peakQueue) this.peakQueue = depth;
  }

  bindingInfo() {
    return this.binding ? {...this.binding} : null;
  }

  grantSummary() {
    const g = this.grant;
    if (!g) return null;
    return {
      grantId: g.grantId, generation: g.generation, round: g.round, slot: g.slot, type: g.type,
      state: g.state, pauseReason: g.pauseReason || null, endReason: g.endReason || null,
      fencedReason: g.fencedReason || null, staleReason: g.staleReason || null,
      tick: g.tick, seq: g.seq, edge: g.edge, lastSeq: g.lastSeq, lastEdge: g.lastEdge,
      ackedSeq: g.ackedSeq, ackedEdge: g.ackedEdge, pendingEdges: g.pendingEdges.size,
    };
  }

  currentScopeFields() {
    const g = this.grant;
    if (!g) return null;
    return {grantId: g.grantId, generation: g.generation, round: g.round, slot: g.slot, type: g.type};
  }

  ackFields() {
    const g = this.grant;
    if (!g) return null;
    return {...this.currentScopeFields(), seq: g.lastSeq, edge: g.lastEdge, tick: g.tick};
  }

  beatFields() {
    const g = this.grant;
    if (!g) return null;
    return {...this.currentScopeFields(), tick: g.tick + 1};
  }

  #nextNonce() {
    let raw;
    if (this.idFactory) {
      raw = String(this.idFactory(++this._nonceCounter));
      raw = raw.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 64);
      if (!/^[A-Za-z0-9]/.test(raw)) raw = 'n' + raw;
    } else {
      raw = randomUUID();
    }
    return wireId(raw) ? raw : randomUUID();
  }

  #newGrant({grantId, generation, round, slot, type, state}) {
    return {
      grantId, generation, round, slot, type, state,
      offerDeadline: null, acceptedAt: null, startedAt: null, resumedAt: null,
      pausedAt: null, pauseReason: '', endReason: '', fencedReason: '', staleReason: '',
      endedAt: null, resumeRequestedAt: null,
      tick: 0, sentTicks: new Map(), lastTickAt: null, beatDeadline: null,
      seq: 0, edge: 0, sig: neutralSignature(type),
      lastSeq: 0, lastEdge: 0, lastSig: neutralSignature(type),
      lastAppliedAt: null, leaseDeadline: null, lastTick: 0,
      ackedSeq: 0, ackedEdge: 0, ackedTick: 0,
      pendingEdges: new Map(),
    };
  }

  #rememberSwitch(switchId) {
    if (this.seenSwitches.has(switchId)) return false;
    this.seenSwitches.add(switchId);
    this.seenSwitchOrder.push(switchId);
    while (this.seenSwitchOrder.length > 64) {
      const old = this.seenSwitchOrder.shift();
      if (old !== switchId) this.seenSwitches.delete(old);
    }
    return true;
  }

  #newHostSwitch({id, fromHostId, toHostId, proposedBy = null, baseEpoch, now}) {
    return {
      id, phase: 'proposed', fromHostId, toHostId, proposedBy,
      baseEpoch, nextEpoch: null, confirmations: [],
      deadline: now + this.switchTimeoutMs, proposedAt: now,
      confirmedAt: null, fencedAt: null, completedAt: null, abortedAt: null,
      abortReason: '', expired: false,
    };
  }

  rollbackHostSwitch(switchId, reason = 'HOST_SWITCH') {
    const sw = this.hostSwitch;
    if (!sw || (switchId && sw.id !== switchId)) return ok({aborted: false});
    if (sw.phase !== 'proposed' && sw.phase !== 'confirmed') {
      return fail('INVALID_STATE', {detail: 'SWITCH_STATE'});
    }
    const norm = safeReason(reason, 'HOST_SWITCH');
    sw.phase = 'aborted';
    sw.abortedAt = this.now();
    sw.abortReason = norm;
    this.emit('transport.host_switch.aborted', {
      role: this.role, direction: 'local', switchId: sw.id, fromHostId: sw.fromHostId,
      toHostId: sw.toHostId, hostEpoch: this.hostEpoch, reason: norm, rollback: true,
    });
    return ok({aborted: true, switch: this.hostSwitchSummary()});
  }

  // Локальная аутентификация/привязка к peer+route+channel (вызывается только
  // доверенным локальным слоем после проверки identity). Смена маршрута/канала
  // или peer фехтует старый grant и требует нового hello + нового grant.
  authenticate({peerId, routeKey, channelId} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED'});
    if (!wireId(peerId) || !wireId(routeKey) || !wireId(channelId)) {
      return fail('INVALID_ARGUMENT', {detail: 'AUTH'});
    }
    const now = this.now();
    const next = {peerId, routeKey, channelId, at: now};
    if (this.binding && this.connected) {
      const same = this.binding.peerId === peerId && this.binding.routeKey === routeKey &&
        this.binding.channelId === channelId;
      if (same) {
        return ok({
          unchanged: true, replaced: false, fenced: false, negotiated: this.negotiated,
          binding: {...this.binding},
        });
      }
      const fenced = this.#fenceGrant('ROUTE_REPLACED');
      if (fenced) this._stats.routeFences += 1;
      this.binding = next;
      this.connected = true;
      this.negotiated = null;
      this.helloNonce = null;
      this.peerNonce = null;
      this.inRate = new Rate(this.ratePerSec, this.rateBurst, now);
      this.outRate = new Rate(this.outRatePerSec, this.outRateBurst, now);
      this.quickRate = new Rate(this.quickRatePerSec, this.quickRateBurst, now);
      this.emit('transport.route_replaced', {
        role: this.role, reason: 'ROUTE_REPLACED', hadGrant: !!fenced,
      });
      return ok({
        unchanged: false, replaced: true, fenced: !!fenced, fence: fenced, negotiated: null,
        binding: {...this.binding},
      });
    }
    this.binding = next;
    this.connected = true;
    this.negotiated = null;
    this.helloNonce = null;
    this.peerNonce = null;
    this.inRate = new Rate(this.ratePerSec, this.rateBurst, now);
    this.outRate = new Rate(this.outRatePerSec, this.outRateBurst, now);
    this.quickRate = new Rate(this.quickRatePerSec, this.quickRateBurst, now);
    return ok({
      unchanged: false, replaced: false, fenced: false, negotiated: null, binding: {...this.binding},
    });
  }

  disconnect(reason = 'ICE_DISCONNECTED') {
    const norm = normalizeReason(reason);
    const fenced = this.#fenceGrant(norm);
    const wasBound = !!this.binding;
    this.connected = false;
    this.binding = null;
    this.negotiated = null;
    this.helloNonce = null;
    this.peerNonce = null;
    this.emit('transport.disconnected', {role: this.role, reason: norm, hadGrant: !!fenced});
    return ok({fenced: !!fenced, fence: fenced, reason: norm, wasBound});
  }

  // Смена hostEpoch: старые права/пакеты не оживают, требуется новый hello и grant.
  setHostEpoch(nextEpoch) {
    if (!intIn(nextEpoch, 1, MAX_EPOCH)) return fail('INVALID_ARGUMENT', {detail: 'HOST_EPOCH'});
    if (nextEpoch === this.hostEpoch) return ok({changed: false, fenced: false});
    if (nextEpoch < this.hostEpoch) return fail('STALE_EPOCH', {expected: this.hostEpoch});
    const fenced = this.#fenceGrant('HOST_SWITCH');
    this.hostEpoch = nextEpoch;
    this.negotiated = null;
    this.helloNonce = null;
    this.peerNonce = null;
    this.emit('transport.epoch.fenced', {
      role: this.role, reason: 'HOST_SWITCH', hostEpoch: nextEpoch, hadGrant: !!fenced,
    });
    return ok({changed: true, fenced: !!fenced, fence: fenced, hostEpoch: nextEpoch});
  }

  #fenceGrant(reason) {
    const g = this.grant;
    if (!g || g.state === 'ended' || g.state === 'fenced' || g.state === 'expired') return null;
    const norm = normalizeReason(reason);
    const previous = {grantId: g.grantId, generation: g.generation, round: g.round, slot: g.slot, type: g.type, state: g.state};
    g.state = 'fenced';
    g.fencedReason = norm;
    g.endReason = norm;
    g.pendingEdges.clear();
    g.leaseDeadline = null;
    g.beatDeadline = null;
    this.emit('transport.grant.fenced', {
      role: this.role, reason: norm, grantId: g.grantId, generation: g.generation, from: previous.state,
    });
    return previous;
  }

  forceEnd(reason = 'SEQUENCE_ERROR') {
    const g = this.grant;
    if (!g) return ok({ended: false});
    if (g.state === 'ended' || g.state === 'fenced' || g.state === 'expired') return ok({ended: false});
    const norm = normalizeReason(reason);
    const from = g.state;
    g.state = 'ended';
    g.endReason = norm;
    g.endedAt = this.now();
    g.pendingEdges.clear();
    g.leaseDeadline = null;
    g.beatDeadline = null;
    this._stats.ends += 1;
    this.emit('transport.ended', {
      role: this.role, op: 'force-end', reason: norm, grantId: g.grantId, generation: g.generation, from,
    });
    return ok({ended: true, grantId: g.grantId, generation: g.generation, reason: norm});
  }

  poll() {
    const now = this.now();
    const sw = this.hostSwitch;
    if (sw && ['proposed', 'confirmed', 'fenced'].includes(sw.phase) && now >= sw.deadline) {
      sw.phase = 'aborted';
      sw.abortedAt = now;
      sw.abortReason = 'HOST_SWITCH';
      sw.expired = true;
      const fenced = this.#fenceGrant('HOST_SWITCH');
      this._stats.hostAborts += 1;
      this.emit('transport.host_switch.aborted', {
        role: this.role, direction: 'local', switchId: sw.id, fromHostId: sw.fromHostId,
        toHostId: sw.toHostId, hostEpoch: this.hostEpoch, reason: 'HOST_SWITCH', expired: true,
      });
      return ok({
        expired: true, reason: 'HOST_SWITCH', op: 'host-switch', switchId: sw.id,
        fenced: !!fenced, hostEpoch: this.hostEpoch,
      });
    }
    const g = this.grant;
    if (!g) return ok({expired: false});
    if (g.state === 'offered' && g.offerDeadline !== null && now >= g.offerDeadline) {
      g.state = 'expired';
      g.endReason = 'OFFER_EXPIRED';
      g.offerDeadline = null;
      this.emit('transport.expired', {
        role: this.role, reason: 'OFFER_EXPIRED', op: 'offer-lease',
        grantId: g.grantId, generation: g.generation,
      });
      return ok({
        expired: true, reason: 'OFFER_EXPIRED', op: 'offer-lease',
        grantId: g.grantId, generation: g.generation,
      });
    }
    if (g.state === 'active') {
      const deadline = this.role === 'host' ? g.leaseDeadline : g.beatDeadline;
      if (deadline !== null && deadline !== undefined && now >= deadline) {
        g.state = 'stale';
        g.staleReason = 'HEARTBEAT_TIMEOUT';
        g.leaseDeadline = null;
        g.beatDeadline = null;
        this._stats.watchdogs += 1;
        const leaseOp = this.role === 'host' ? 'input-lease' : 'beat-lease';
        this.emit('transport.watchdog', {
          role: this.role, reason: 'HEARTBEAT_TIMEOUT', op: leaseOp,
          grantId: g.grantId, generation: g.generation, leaseMs: this.leaseMs,
        });
        return ok({
          expired: true, reason: 'HEARTBEAT_TIMEOUT', op: leaseOp,
          grantId: g.grantId, generation: g.generation,
        });
      }
    }
    return ok({expired: false});
  }

  #reject(res, extra = {}) {
    if (res && res.ok === false) {
      this._stats.rejected += 1;
      if (res.code === 'NOT_AUTHORIZED' || res.code === 'STALE_EPOCH' || res.code === 'STALE_SESSION') {
        this._stats.unauthorized += 1;
      }
      if (res.code === 'SEQUENCE_ERROR') this._stats.sequenceErrors += 1;
      const event = {role: this.role, code: res.code, detail: res.detail || 'FRAME', ...extra};
      if (res.reason) event.reason = res.reason;
      this.emit('transport.rejected', event);
    }
    return res;
  }

  #rateLimited(direction, op, detail) {
    this._stats.rateLimited += 1;
    this.emit('transport.rate_limited', {
      role: this.role, direction, reason: 'RATE_LIMIT', op, detail: detail || 'RATE',
    });
    return fail('CONFLICT', {reason: 'RATE_LIMIT', detail: detail || 'RATE'});
  }

  #drop(f, detail, extra = {}) {
    const duplicate = /DUPLICATE|DUPLICATE_EDGE|DUPLICATE_SEQ|DUPLICATE_START|DUPLICATE_PAUSE|DUPLICATE_STOP|DUPLICATE_WELCOME|DUPLICATE_ACCEPT|DUPLICATE_RESUME/.test(detail);
    const stale = /STALE/.test(detail);
    this._stats.dropped += 1;
    if (duplicate) this._stats.duplicates += 1;
    const reason = extra.reason || (stale ? 'STALE_GENERATION'
      : /EDGE|SEQ|MISMATCH|GAP/.test(detail) ? 'SEQUENCE_ERROR' : undefined);
    const event = {
      role: this.role, op: f.op, detail, duplicate, grantId: f.grantId, generation: f.generation,
      ...(f.seq !== undefined ? {seq: f.seq} : {}),
      ...(f.edge !== undefined ? {edge: f.edge} : {}),
      ...(f.tick !== undefined ? {tick: f.tick} : {}),
    };
    if (reason) event.reason = reason;
    this.emit('transport.dropped', event);
    const result = {
      ok: true, op: f.op, applied: false, dropped: true, duplicate, detail,
      frame: f, ...(f.seq !== undefined ? {seq: f.seq} : {}),
      ...(f.edge !== undefined ? {edge: f.edge} : {}),
      ...(f.tick !== undefined ? {tick: f.tick} : {}),
    };
    if (reason) result.reason = reason;
    return {...result, ...extra};
  }

  #directionError() {
    return this.#reject(fail('NOT_AUTHORIZED', {detail: 'DIRECTION'}));
  }

  #notNegotiated(op) {
    return this.#reject(fail('NOT_AUTHORIZED', {detail: 'NOT_NEGOTIATED', op}));
  }

  #matchGrant(g, f, {round = true} = {}) {
    if (!g) return fail('STALE_GENERATION', {detail: 'GRANT'});
    if (f.grantId !== g.grantId || f.generation !== g.generation) {
      return fail('STALE_GENERATION', {detail: 'GRANT_SCOPE'});
    }
    if (f.slot !== g.slot || f.type !== g.type) {
      return fail('STALE_GENERATION', {detail: 'GRANT_SCOPE'});
    }
    if (round && f.round !== g.round) {
      return fail('STALE_GENERATION', {detail: 'ROUND', expected: g.round});
    }
    return null;
  }

  #packet(f, raw, fast) {
    return {
      lane: fast ? SNAPSHOT_LANE : RELIABLE_LANE,
      fast,
      op: f.op,
      raw,
    };
  }

  // Отправка кадров транзакции смены GameHost (RP-05). Направления:
  // propose/confirm/abort — с обеих сторон; fence/activate — только host→guest.
  #sendHostSwitch(f, raw) {
    const op = f.op;
    const now = this.now();
    const sw = this.hostSwitch;
    if ((op === 'host_fence' || op === 'host_activate') && this.role !== 'host') return this.#directionError();
    const packet = this.#packet(f, raw, false);

    if (op === 'host_propose') {
      if (sw && ['proposed', 'confirmed', 'fenced'].includes(sw.phase)) {
        return this.#reject(fail('CONFLICT', {detail: 'SWITCH_EXISTS', reason: 'HOST_SWITCH'}));
      }
      if (this.seenSwitches.has(f.switchId)) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'SWITCH_REPLAY', reason: 'HOST_SWITCH'}));
      }
      if (!this.outRate.take(now)) return this.#rateLimited('out', op, 'SEND_RATE');
      this.#rememberSwitch(f.switchId);
      this.hostSwitch = this.#newHostSwitch({
        id: f.switchId, fromHostId: f.fromHostId, toHostId: f.toHostId,
        proposedBy: f.proposedBy, baseEpoch: this.hostEpoch, now,
      });
      this._stats.sent += 1;
      this._stats.hostProposals += 1;
      this._stats.hostSwitches += 1;
      this.emit('transport.host_switch.proposed', {
        role: this.role, direction: 'out', switchId: f.switchId,
        fromHostId: f.fromHostId, toHostId: f.toHostId, proposedBy: f.proposedBy,
        hostEpoch: this.hostEpoch, deadline: this.hostSwitch.deadline, reason: 'HOST_SWITCH',
      });
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet});
    }

    if (op === 'host_confirm') {
      if (!sw || sw.id !== f.switchId || sw.fromHostId !== f.fromHostId || sw.toHostId !== f.toHostId ||
          sw.baseEpoch !== this.hostEpoch || !['proposed', 'confirmed'].includes(sw.phase)) {
        return this.#reject(fail(sw && this.seenSwitches.has(f.switchId) ? 'STALE_GENERATION' : 'INVALID_STATE', {
          detail: 'SWITCH_STATE', reason: 'HOST_SWITCH',
        }));
      }
      if (sw.confirmations.includes(f.participantId)) {
        return this.#reject(fail('INVALID_STATE', {detail: 'DUPLICATE_CONFIRM', reason: 'HOST_SWITCH'}));
      }
      if (!this.outRate.take(now)) return this.#rateLimited('out', op, 'SEND_RATE');
      sw.confirmations.push(f.participantId);
      const ready = sw.confirmations.includes(sw.fromHostId) && sw.confirmations.includes(sw.toHostId);
      if (ready) {
        sw.phase = 'confirmed';
        sw.confirmedAt = now;
        sw.deadline = now + this.switchTimeoutMs;
      }
      this._stats.sent += 1;
      this._stats.hostConfirms += 1;
      this.emit('transport.host_switch.confirmed', {
        role: this.role, direction: 'out', switchId: sw.id, fromHostId: sw.fromHostId,
        toHostId: sw.toHostId, participantId: f.participantId, ready,
        hostEpoch: this.hostEpoch, deadline: sw.deadline, reason: 'HOST_SWITCH',
      });
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet, ready});
    }

    if (op === 'host_fence') {
      if (!sw || sw.id !== f.switchId || sw.fromHostId !== f.fromHostId || sw.toHostId !== f.toHostId ||
          sw.phase !== 'confirmed' || sw.baseEpoch !== this.hostEpoch) {
        return this.#reject(fail(sw && sw.id !== f.switchId ? 'STALE_GENERATION' : 'INVALID_STATE', {
          detail: 'SWITCH_STATE', reason: 'HOST_SWITCH',
        }));
      }
      if (f.nextEpoch !== this.hostEpoch + 1) return this.#reject(fail('INVALID_ARGUMENT', {detail: 'NEXT_EPOCH'}));
      if (!this.outRate.take(now)) return this.#rateLimited('out', op, 'SEND_RATE');
      const fromEpoch = this.hostEpoch;
      sw.phase = 'fenced';
      sw.nextEpoch = f.nextEpoch;
      sw.fencedAt = now;
      sw.deadline = now + this.switchTimeoutMs;
      const fenced = this.#fenceGrant('HOST_SWITCH');
      this.hostEpoch = f.nextEpoch;
      this.negotiated = null;
      this.helloNonce = null;
      this.peerNonce = null;
      this._stats.sent += 1;
      this._stats.hostFences += 1;
      this._stats.hostSwitches += 1;
      this.emit('transport.epoch.fenced', {
        role: this.role, direction: 'out', reason: 'HOST_SWITCH', hostEpoch: this.hostEpoch,
        fromEpoch, hadGrant: !!fenced,
      });
      this.emit('transport.host_switch.fenced', {
        role: this.role, direction: 'out', switchId: sw.id, fromHostId: sw.fromHostId,
        toHostId: sw.toHostId, fromEpoch, hostEpoch: this.hostEpoch, reason: 'HOST_SWITCH',
      });
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet, hostEpoch: this.hostEpoch});
    }

    if (op === 'host_activate') {
      if (!this.outRate.take(now)) return this.#rateLimited('out', op, 'SEND_RATE');
      if (!sw || ['aborted', 'completed'].includes(sw.phase)) {
        this.#rememberSwitch(f.switchId);
        const fresh = this.#newHostSwitch({
          id: f.switchId, fromHostId: null, toHostId: f.hostId, baseEpoch: this.hostEpoch, now,
        });
        fresh.phase = 'completed';
        fresh.nextEpoch = this.hostEpoch;
        fresh.completedAt = now;
        this.hostSwitch = fresh;
      } else if (sw.phase === 'fenced' && sw.id === f.switchId && sw.nextEpoch === f.hostEpoch &&
                 sw.toHostId === f.hostId) {
        sw.phase = 'completed';
        sw.completedAt = now;
      } else {
        return this.#reject(fail('STALE_GENERATION', {detail: 'SWITCH_STATE', reason: 'HOST_SWITCH'}));
      }
      this.hostId = f.hostId;
      this._stats.sent += 1;
      this._stats.hostActivations += 1;
      this.emit('transport.host_switch.completed', {
        role: this.role, direction: 'out', switchId: f.switchId, hostId: f.hostId,
        hostEpoch: this.hostEpoch, reason: 'HOST_SWITCH',
      });
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet});
    }

    // host_abort
    if (!sw || sw.id !== f.switchId || sw.fromHostId !== f.fromHostId || sw.toHostId !== f.toHostId ||
        !['proposed', 'confirmed', 'fenced'].includes(sw.phase)) {
      return this.#reject(fail('STALE_GENERATION', {detail: 'SWITCH_STATE', reason: 'HOST_SWITCH'}));
    }
    if (f.nextEpoch !== this.hostEpoch && f.nextEpoch !== this.hostEpoch + 1) {
      return this.#reject(fail('INVALID_ARGUMENT', {detail: 'NEXT_EPOCH'}));
    }
    if (!this.outRate.take(now)) return this.#rateLimited('out', op, 'SEND_RATE');
    const fromEpoch = this.hostEpoch;
    sw.phase = 'aborted';
    sw.abortedAt = now;
    sw.abortReason = f.reason;
    const fenced = this.#fenceGrant(f.reason);
    if (f.nextEpoch > this.hostEpoch) {
      sw.nextEpoch = f.nextEpoch;
      this.hostEpoch = f.nextEpoch;
      this.negotiated = null;
      this.helloNonce = null;
      this.peerNonce = null;
      this.emit('transport.epoch.fenced', {
        role: this.role, direction: 'out', reason: f.reason, hostEpoch: this.hostEpoch,
        fromEpoch, hadGrant: !!fenced,
      });
    }
    this._stats.sent += 1;
    this._stats.hostAborts += 1;
    this.emit('transport.host_switch.aborted', {
      role: this.role, direction: 'out', switchId: sw.id, fromHostId: sw.fromHostId,
      toHostId: sw.toHostId, by: f.by, hostEpoch: this.hostEpoch, reason: f.reason,
    });
    return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet, hostEpoch: this.hostEpoch});
  }

  // Отправка/сборка кадра с проверкой lane/привязки/состояния/rate limit.
  send(op, fields = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED'});
    if (!this.binding || !this.connected) return fail('NOT_AUTHORIZED', {detail: 'BINDING'});
    if (!isPlainObject(fields)) return fail('INVALID_ARGUMENT', {detail: 'FIELDS'});
    const candidate = {
      ...fields,
      sessionId: fields.sessionId !== undefined ? fields.sessionId : this.sessionId,
      hostEpoch: fields.hostEpoch !== undefined ? fields.hostEpoch : this.hostEpoch,
      v: PROTOCOL_VERSION,
      op,
    };
    const fast = SNAPSHOT_OP_SET.has(op);
    const validated = validateV2Frame(candidate, {fast});
    if (!validated.ok) return this.#reject(validated);
    const f = validated.frame;
    if (f.sessionId !== this.sessionId) return this.#reject(fail('STALE_SESSION', {detail: 'SESSION'}));
    if (f.hostEpoch !== this.hostEpoch) {
      return this.#reject(fail('STALE_EPOCH', {detail: 'EPOCH', expected: this.hostEpoch}));
    }
    const raw = JSON.stringify(f);
    const bytes = Buffer.byteLength(raw, 'utf8');
    const limit = fast ? this.maxFrameBytes : this.maxControlBytes;
    if (bytes > limit) return this.#reject(fail('INVALID_ARGUMENT', {detail: 'FRAME_TOO_LARGE'}));

    if (op === 'hello') {
      if (this.role !== 'guest') return this.#directionError();
      const g = this.grant;
      if (this.negotiated === PROTOCOL_VERSION && g &&
          ['accepted', 'active', 'paused', 'stale'].includes(g.state)) {
        return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_ACTIVE'}));
      }
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      this.helloNonce = f.nonce;
      this.peerNonce = null;
      this.negotiated = null;
      this._stats.sent += 1;
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
    }

    if (!this.negotiated) return this.#notNegotiated(op);
    if (HOST_SWITCH_OP_SET.has(op)) return this.#sendHostSwitch(f, raw);
    if (op === 'welcome') {
      if (this.role !== 'host') return this.#directionError();
      if (!this.helloNonce || f.nonce !== this.helloNonce) {
        return this.#reject(fail('NOT_AUTHORIZED', {detail: 'NONCE'}));
      }
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      this.negotiated = PROTOCOL_VERSION;
      this._stats.sent += 1;
      this._stats.negotiated += 1;
      this.emit('transport.negotiated', {role: this.role, version: PROTOCOL_VERSION, direction: 'out'});
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
    }

    if (op === 'offer') {
      if (this.role !== 'host') return this.#directionError();
      const g = this.grant;
      if (g && ['offered', 'accepted', 'active', 'paused', 'stale'].includes(g.state)) {
        return this.#reject(fail('CONFLICT', {detail: 'GRANT_EXISTS'}));
      }
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      const grant = this.#newGrant({
        grantId: f.grantId, generation: f.generation, round: f.round,
        slot: f.slot, type: f.type, state: 'offered',
      });
      grant.offerDeadline = this.now() + this.offerTtlMs;
      this.grant = grant;
      this._stats.sent += 1;
      this._stats.offers += 1;
      this.emit('transport.offer', {
        role: this.role, grantId: grant.grantId, generation: grant.generation,
        round: grant.round, slot: grant.slot, deviceType: grant.type,
      });
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
    }

    if (op === 'accept') {
      if (this.role !== 'guest') return this.#directionError();
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad);
      if (g.state === 'fenced') return this.#reject(fail('STALE_GENERATION', {detail: 'FENCED', reason: g.fencedReason}));
      if (g.state === 'ended' || g.state === 'expired') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'ENDED', reason: g.endReason}));
      }
      if (g.state !== 'offered') return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE'}));
      if (this.now() >= g.offerDeadline) {
        g.state = 'expired';
        g.endReason = 'OFFER_EXPIRED';
        g.offerDeadline = null;
        return this.#reject(fail('EXPIRED', {reason: 'OFFER_EXPIRED', detail: 'OFFER'}));
      }
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      g.state = 'accepted';
      g.acceptedAt = this.now();
      this._stats.sent += 1;
      this.emit('transport.control', {
        role: this.role, op: 'accept', grantId: g.grantId, generation: g.generation,
        round: g.round, slot: g.slot, deviceType: g.type,
      });
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
    }

    if (op === 'start') {
      if (this.role !== 'host') return this.#directionError();
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad);
      if (!((g.state === 'accepted' || g.state === 'paused') && g.state !== 'active')) {
        if (g.state === 'active') return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE'}));
        if (g.state === 'offered') return this.#reject(fail('INVALID_STATE', {detail: 'NOT_ACCEPTED'}));
        if (g.state === 'stale') return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE', reason: g.staleReason || 'HEARTBEAT_TIMEOUT'}));
        return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE', ...(g.endReason || g.fencedReason ? {reason: g.endReason || g.fencedReason} : {})}));
      }
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      const from = g.state;
      g.state = 'active';
      g.startedAt = this.now();
      if (from === 'paused') g.resumedAt = this.now();
      g.seq = 0;
      g.edge = 0;
      g.sig = neutralSignature(g.type);
      g.lastSeq = 0;
      g.lastEdge = 0;
      g.lastSig = neutralSignature(g.type);
      g.tick = 0;
      g.sentTicks.clear();
      g.pendingEdges.clear();
      g.lastTickAt = null;
      g.beatDeadline = null;
      g.leaseDeadline = this.now() + this.leaseMs;
      g.lastAppliedAt = this.now();
      g.lastTick = 0;
      g.pauseReason = '';
      g.staleReason = '';
      g.resumeRequestedAt = null;
      this._stats.sent += 1;
      this._stats.starts += 1;
      this.emit('transport.started', {
        role: this.role, from, grantId: g.grantId, generation: g.generation,
        round: g.round, slot: g.slot, deviceType: g.type,
      });
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
    }

    if (op === 'pause') {
      if (this.role !== 'host') return this.#directionError();
      const g = this.grant;
      if (g && f.grantId === g.grantId && f.generation === g.generation &&
          f.slot === g.slot && f.type === g.type) {
        if (g.state === 'active' || g.state === 'stale') {
          if (f.round !== g.round + 1) {
            return this.#reject(fail('STALE_GENERATION', {detail: 'ROUND', expected: g.round + 1}));
          }
          if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
          g.round = f.round;
          g.state = 'paused';
          g.pauseReason = f.reason;
          g.pausedAt = this.now();
          g.pendingEdges.clear();
          g.leaseDeadline = null;
          g.beatDeadline = null;
          g.resumeRequestedAt = null;
          this._stats.sent += 1;
          this._stats.pauses += 1;
          this.emit('transport.paused', {
            role: this.role, reason: f.reason, grantId: g.grantId, generation: g.generation,
            round: g.round, slot: g.slot, deviceType: g.type,
          });
          return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
        }
      }
      const bad = this.#matchGrant(g, f, {round: false});
      if (bad) return this.#reject(bad);
      if (g.state === 'paused' && f.round === g.round) return this.#drop(f, 'DUPLICATE_PAUSE', {ackSuggested: false});
      return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE'}));
    }

    if (op === 'resume') {
      if (this.role !== 'guest') return this.#directionError();
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad);
      if (g.state === 'active') return this.#drop(f, 'DUPLICATE_RESUME');
      if (g.state !== 'paused') return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE'}));
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      g.resumeRequestedAt = this.now();
      this._stats.sent += 1;
      this.emit('transport.control', {
        role: this.role, op: 'resume', grantId: g.grantId, generation: g.generation,
        round: g.round, slot: g.slot, deviceType: g.type,
      });
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
    }

    if (op === 'revoke' || op === 'stop') {
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad);
      if (g.state === 'ended' || g.state === 'fenced') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'ENDED', reason: g.endReason || 'SESSION_CLOSED'}));
      }
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      const from = g.state;
      g.state = 'ended';
      g.endReason = f.reason;
      g.endedAt = this.now();
      g.pendingEdges.clear();
      g.leaseDeadline = null;
      g.beatDeadline = null;
      this._stats.sent += 1;
      this._stats.ends += 1;
      this.emit('transport.ended', {
        role: this.role, op, reason: f.reason, grantId: g.grantId, generation: g.generation, from,
      });
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
    }

    if (op === 'close') {
      if (this.role !== 'host') return this.#directionError();
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      const g = this.grant;
      if (g && !['ended', 'fenced', 'expired'].includes(g.state)) {
        g.state = 'ended';
        g.endReason = f.reason;
        g.endedAt = this.now();
        g.pendingEdges.clear();
        g.leaseDeadline = null;
        g.beatDeadline = null;
      }
      this.closed = true;
      this._stats.sent += 1;
      this._stats.ends += 1;
      this.emit('transport.closed', {role: this.role, reason: f.reason});
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
    }

    if (op === 'beat') {
      if (this.role !== 'host') return this.#directionError();
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad);
      if (g.state !== 'active') {
        const reason = g.state === 'stale' ? 'HEARTBEAT_TIMEOUT' : (g.pauseReason || undefined);
        return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE', ...(reason ? {reason} : {})}));
      }
      if (f.tick !== g.tick + 1) return this.#reject(fail('INVALID_ARGUMENT', {detail: 'TICK'}));
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      const now = this.now();
      g.tick = f.tick;
      g.sentTicks.set(f.tick, now);
      for (const [tick, at] of g.sentTicks) {
        if (now - at >= this.leaseMs || g.sentTicks.size > 64) g.sentTicks.delete(tick);
      }
      this._stats.sent += 1;
      this._stats.beatsSent += 1;
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false), tick: f.tick});
    }

    if (op === 'ack') {
      if (this.role !== 'host') return this.#directionError();
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad);
      if (g.state !== 'active') return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE'}));
      if (f.seq > g.lastSeq) return this.#reject(fail('INVALID_ARGUMENT', {detail: 'ACK_SEQ'}));
      if (f.edge > g.lastEdge) return this.#reject(fail('INVALID_ARGUMENT', {detail: 'ACK_EDGE'}));
      if (!this.outRate.take(this.now())) return this.#rateLimited('out', op, 'SEND_RATE');
      this._stats.sent += 1;
      this._stats.acksSent += 1;
      return ok({op, frame: f, raw, fast: false, lane: RELIABLE_LANE, packet: this.#packet(f, raw, false)});
    }

    if (SNAPSHOT_OP_SET.has(op) || op === 'edge') {
      return this.#reject(fail('INVALID_ARGUMENT', {detail: 'USE_SAMPLE'}));
    }
    return this.#reject(fail('UNSUPPORTED', {detail: 'OP'}));
  }

  startHello() {
    if (this.role !== 'guest') return fail('INVALID_STATE', {detail: 'ROLE'});
    const nonce = this.#nextNonce();
    return this.send('hello', {supported: [...SUPPORTED_VERSIONS], nonce});
  }

  sendAccept() {
    if (this.role !== 'guest') return fail('INVALID_STATE', {detail: 'ROLE'});
    const scope = this.currentScopeFields();
    if (!scope) return fail('STALE_GENERATION', {detail: 'GRANT'});
    return this.send('accept', scope);
  }

  sendResume() {
    if (this.role !== 'guest') return fail('INVALID_STATE', {detail: 'ROLE'});
    const scope = this.currentScopeFields();
    if (!scope) return fail('STALE_GENERATION', {detail: 'GRANT'});
    return this.send('resume', scope);
  }

  sendRevoke(reason = 'USER_REVOKE') {
    const scope = this.currentScopeFields();
    if (!scope) return fail('STALE_GENERATION', {detail: 'GRANT'});
    return this.send('revoke', {...scope, reason: safeReason(reason, 'USER_REVOKE')});
  }

  sendStop(reason = 'USER_REVOKE') {
    const scope = this.currentScopeFields();
    if (!scope) return fail('STALE_GENERATION', {detail: 'GRANT'});
    return this.send('stop', {...scope, reason: safeReason(reason, 'USER_REVOKE')});
  }

  // Сборка входных кадров гостем: полный снимок, seq/edge/tick.
  // Короткое нажатие/отпускание всегда идёт edge (reliable) + quick (fast,
  // если есть отдельный бюджет); движение/оси — state (fast), при
  // переполнении rate пропускается без потери edge.
  sample(snapshot) {
    if (this.role !== 'guest') return fail('INVALID_STATE', {detail: 'ROLE'});
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED'});
    if (!this.binding || !this.connected) return fail('NOT_AUTHORIZED', {detail: 'BINDING'});
    if (!this.negotiated) return fail('NOT_AUTHORIZED', {detail: 'NOT_NEGOTIATED'});
    const g = this.grant;
    if (!g) return fail('STALE_GENERATION', {detail: 'GRANT'});
    if (g.state === 'fenced' || g.state === 'ended' || g.state === 'expired') {
      return this.#reject(fail('STALE_GENERATION', {detail: 'ENDED', reason: g.endReason || undefined}));
    }
    if (g.state === 'stale') {
      return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE', reason: 'HEARTBEAT_TIMEOUT'}));
    }
    if (g.state !== 'active') {
      return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE', reason: g.pauseReason || undefined}));
    }
    const now = this.now();
    if (g.beatDeadline !== null && now >= g.beatDeadline) {
      g.state = 'stale';
      g.staleReason = 'HEARTBEAT_TIMEOUT';
      g.beatDeadline = null;
      this._stats.watchdogs += 1;
      this.emit('transport.watchdog', {
        role: this.role, reason: 'HEARTBEAT_TIMEOUT', op: 'beat-lease',
        grantId: g.grantId, generation: g.generation, leaseMs: this.leaseMs,
      });
      return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE', reason: 'HEARTBEAT_TIMEOUT'}));
    }
    if (!(g.tick > 0)) return this.#reject(fail('INVALID_STATE', {detail: 'NO_BEAT'}));
    const check = validateSnapshot(g.type, snapshot);
    if (!check.ok) return this.#reject(fail('INVALID_ARGUMENT', {detail: check.detail || 'SNAPSHOT'}));
    const snap = check.snapshot;
    const sig = edgeSignature(g.type, snap);
    const changed = sig !== g.sig;
    const scope = this.currentScopeFields();

    if (changed) {
      if (g.pendingEdges.size >= this.maxPendingEdges) {
        this._stats.backpressure += 1;
        this.emit('transport.backpressure', {
          role: this.role, reason: 'BACKPRESSURE', detail: 'EDGE_QUEUE',
          pending: g.pendingEdges.size, max: this.maxPendingEdges,
        });
        return fail('CONFLICT', {reason: 'BACKPRESSURE', detail: 'EDGE_QUEUE'});
      }
      if (!this.outRate.take(now)) return this.#rateLimited('out', 'edge', 'EDGE_RATE');
      const seq = g.seq + 1;
      const edge = g.edge + 1;
      const tick = g.tick;
      const fields = {
        sessionId: this.sessionId, hostEpoch: this.hostEpoch, ...scope,
        seq, edge, tick, snapshot: snap,
      };
      const edgeCheck = validateV2Frame({...fields, v: PROTOCOL_VERSION, op: 'edge'}, {fast: false});
      if (!edgeCheck.ok) return this.#reject(edgeCheck);
      const edgeRaw = JSON.stringify(edgeCheck.frame);
      // edge travels on the reliable lane whose limit is maxControlBytes
      // (PlayWire rejects a larger reliable frame); using maxFrameBytes here
      // let a 1025..2048-byte edge advance seq/pendingEdges and then be
      // dropped by the wire, which ended in EDGE_GAP/SEQUENCE_ERROR.
      if (Buffer.byteLength(edgeRaw, 'utf8') > Math.min(this.maxFrameBytes, this.maxControlBytes)) {
        return this.#reject(fail('INVALID_ARGUMENT', {detail: 'FRAME_TOO_LARGE'}));
      }
      g.seq = seq;
      g.edge = edge;
      g.sig = sig;
      g.pendingEdges.set(edge, {
        raw: edgeRaw, frame: edgeCheck.frame, firstAt: now, at: now,
        nextAt: now + this.repairAfterMs, tries: 0,
      });
      this.#noteQueue();
      this._stats.sent += 1;
      this.emit('transport.sampled', {
        role: this.role, op: 'edge', grantId: g.grantId, generation: g.generation,
        round: g.round, slot: g.slot, deviceType: g.type, seq, edge, tick,
      });
      const packets = [];
      if (this.quickRate.take(now)) {
        const quickCheck = validateV2Frame({...fields, v: PROTOCOL_VERSION, op: 'quick'}, {fast: true});
        if (quickCheck.ok) {
          const quickRaw = JSON.stringify(quickCheck.frame);
          if (Buffer.byteLength(quickRaw, 'utf8') <= this.maxFrameBytes) {
            packets.push({op: 'quick', raw: quickRaw, fast: true, lane: SNAPSHOT_LANE});
          }
        }
      }
      packets.push({op: 'edge', raw: edgeRaw, fast: false, lane: RELIABLE_LANE});
      return ok({op: 'edge', changed: true, seq, edge, tick, packets});
    }

    if (!this.outRate.take(now)) {
      this._stats.rateLimited += 1;
      this.emit('transport.rate_limited', {
        role: this.role, direction: 'out', reason: 'RATE_LIMIT', op: 'state', detail: 'MOTION_SKIP',
      });
      return ok({op: 'state', changed: false, dropped: true, reason: 'RATE_LIMIT', seq: g.seq, edge: g.edge, packets: []});
    }
    const seq = g.seq + 1;
    const tick = g.tick;
    const fields = {
      sessionId: this.sessionId, hostEpoch: this.hostEpoch, ...scope,
      seq, edge: g.edge, tick, snapshot: snap,
    };
    const stateCheck = validateV2Frame({...fields, v: PROTOCOL_VERSION, op: 'state'}, {fast: true});
    if (!stateCheck.ok) return this.#reject(stateCheck);
    const raw = JSON.stringify(stateCheck.frame);
    if (Buffer.byteLength(raw, 'utf8') > this.maxFrameBytes) {
      return this.#reject(fail('INVALID_ARGUMENT', {detail: 'FRAME_TOO_LARGE'}));
    }
    g.seq = seq;
    this._stats.sent += 1;
    return ok({
      op: 'state', changed: false, seq, edge: g.edge, tick,
      packets: [{op: 'state', raw, fast: true, lane: SNAPSHOT_LANE}],
    });
  }

  // Повторная отправка неподтверждённых edge в пределах окна/лимита попыток.
  repair() {
    if (this.role !== 'guest') return fail('INVALID_STATE', {detail: 'ROLE'});
    const g = this.grant;
    if (!g || g.state !== 'active') return ok({op: 'repair', packets: []});
    const now = this.now();
    const packets = [];
    for (const [edge, entry] of [...g.pendingEdges]) {
      if (entry.frame.edge <= g.ackedEdge) {
        g.pendingEdges.delete(edge);
        continue;
      }
      if (now < entry.nextAt) continue;
      if (now - entry.firstAt > this.repairWindowMs || entry.tries >= this.maxRepairTries) {
        g.pendingEdges.delete(edge);
        this._stats.repairExpired += 1;
        this.emit('transport.repair_expired', {
          role: this.role, reason: 'HEARTBEAT_TIMEOUT', grantId: g.grantId,
          generation: g.generation, round: g.round, edge, tries: entry.tries,
        });
        continue;
      }
      if (!this.outRate.take(now)) {
        this._stats.rateLimited += 1;
        this.emit('transport.rate_limited', {
          role: this.role, direction: 'out', reason: 'RATE_LIMIT', op: 'edge', detail: 'REPAIR_RATE',
        });
        break;
      }
      entry.tries += 1;
      entry.at = now;
      entry.nextAt = now + this.repairRetryMs;
      packets.push({
        op: 'edge', raw: entry.raw, fast: false, lane: RELIABLE_LANE,
        repaired: true, edge: entry.frame.edge, seq: entry.frame.seq,
      });
      this._stats.repaired += 1;
      this._stats.sent += 1;
      this.emit('transport.repair', {
        role: this.role, reason: 'SEQUENCE_ERROR', grantId: g.grantId, generation: g.generation,
        round: g.round, edge: entry.frame.edge, tries: entry.tries,
      });
    }
    return ok({op: 'repair', packets});
  }

  // Приём одного кадра. ctx: {fast, peerId, routeKey, channelId}.
  receive(raw, ctx = {}) {
    const now = this.now();
    const fast = ctx.fast === true;
    const decoded = decodeV2(raw, {fast, maxFrameBytes: this.maxFrameBytes, maxControlBytes: this.maxControlBytes});
    if (!decoded.ok) {
      if (decoded.detail === 'UNSUPPORTED_VERSION') {
        this._stats.versionRejected += 1;
        this.emit('transport.unsupported_version', {
          role: this.role, detail: 'UNSUPPORTED_VERSION',
          ...(decoded.got !== undefined ? {got: decoded.got} : {}),
        });
      }
      return this.#reject(decoded);
    }
    const f = decoded.frame;
    if (this.closed) {
      if (f.op === 'close') return this.#drop(f, 'DUPLICATE_CLOSE');
      return this.#reject(fail('INVALID_STATE', {detail: 'CLOSED'}));
    }
    if (!this.binding || !this.connected) return this.#reject(fail('NOT_AUTHORIZED', {detail: 'BINDING'}));
    if (ctx.peerId !== this.binding.peerId || ctx.routeKey !== this.binding.routeKey ||
        ctx.channelId !== this.binding.channelId) {
      return this.#reject(fail('NOT_AUTHORIZED', {detail: 'ROUTE'}));
    }
    if (f.sessionId !== this.sessionId) return this.#reject(fail('STALE_SESSION', {detail: 'SESSION'}));
    if (f.hostEpoch !== this.hostEpoch) {
      return this.#reject(fail('STALE_EPOCH', {detail: 'EPOCH', expected: this.hostEpoch}));
    }
    if (!this.inRate.take(now)) return this.#rateLimited('in', f.op, 'RATE');
    this._stats.received += 1;

    if (f.op === 'hello') {
      if (this.role !== 'host') return this.#directionError();
      const neg = negotiateVersion({v: PROTOCOL_VERSION, supported: f.supported});
      if (!neg.ok) {
        if (neg.code === 'UNSUPPORTED') this._stats.versionRejected += 1;
        const res = fail(neg.code, {
          detail: neg.detail, minVersion: MIN_SUPPORTED_VERSION, supported: [...SUPPORTED_VERSIONS],
        });
        return this.#reject(res, {op: 'hello'});
      }
      this.negotiated = PROTOCOL_VERSION;
      this.helloNonce = f.nonce;
      this.peerNonce = f.nonce;
      this._stats.negotiated += 1;
      this.emit('transport.negotiated', {role: this.role, version: PROTOCOL_VERSION, direction: 'in'});
      return ok({
        op: 'hello', applied: true, frame: f, nonce: f.nonce,
        welcome: {op: 'welcome', negotiated: PROTOCOL_VERSION, nonce: f.nonce},
      });
    }

    if (f.op === 'welcome') {
      if (this.role !== 'guest') return this.#directionError();
      if (!this.helloNonce || f.nonce !== this.helloNonce) {
        return this.#reject(fail('NOT_AUTHORIZED', {detail: 'NONCE'}));
      }
      if (this.negotiated === PROTOCOL_VERSION) return this.#drop(f, 'DUPLICATE_WELCOME');
      this.negotiated = PROTOCOL_VERSION;
      this._stats.negotiated += 1;
      this.emit('transport.negotiated', {role: this.role, version: PROTOCOL_VERSION, direction: 'in'});
      return ok({op: 'welcome', applied: true, frame: f, negotiated: PROTOCOL_VERSION});
    }

    if (!this.negotiated) return this.#notNegotiated(f.op);

    if (HOST_SWITCH_OP_SET.has(f.op)) return this.#receiveHostSwitch(f, now);
    if (this.role === 'host') return this.#receiveHost(f, now);
    return this.#receiveGuest(f, now);
  }

  #receiveHost(f, now) {
    if (f.op === 'accept') {
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad, {op: f.op});
      if (g.state === 'accepted' || g.state === 'active') return this.#drop(f, 'DUPLICATE_ACCEPT');
      if (g.state === 'fenced') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'FENCED', reason: g.fencedReason}), {op: f.op});
      }
      if (g.state === 'ended' || g.state === 'expired') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'ENDED', reason: g.endReason || 'OFFER_EXPIRED'}), {op: f.op});
      }
      if (g.state !== 'offered') return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE'}), {op: f.op});
      if (g.offerDeadline !== null && now >= g.offerDeadline) {
        g.state = 'expired';
        g.endReason = 'OFFER_EXPIRED';
        g.offerDeadline = null;
        this.emit('transport.expired', {
          role: this.role, reason: 'OFFER_EXPIRED', op: 'offer-lease',
          grantId: g.grantId, generation: g.generation,
        });
        return this.#reject(fail('EXPIRED', {reason: 'OFFER_EXPIRED', detail: 'OFFER'}), {op: f.op});
      }
      g.state = 'accepted';
      g.acceptedAt = now;
      this._stats.applied += 1;
      this.emit('transport.control', {
        role: this.role, op: 'accept', grantId: g.grantId, generation: g.generation,
        round: g.round, slot: g.slot, deviceType: g.type,
      });
      return ok({op: 'accept', applied: true, frame: f, grant: this.grantSummary()});
    }

    if (f.op === 'resume') {
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad, {op: f.op});
      if (g.state === 'fenced') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'FENCED', reason: g.fencedReason}), {op: f.op});
      }
      if (g.state === 'ended' || g.state === 'expired') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'ENDED', reason: g.endReason || 'SESSION_CLOSED'}), {op: f.op});
      }
      if (g.state === 'active') return this.#drop(f, 'DUPLICATE_RESUME');
      if (g.state !== 'paused') return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE'}), {op: f.op});
      g.resumeRequestedAt = now;
      this._stats.applied += 1;
      this.emit('transport.control', {
        role: this.role, op: 'resume', grantId: g.grantId, generation: g.generation,
        round: g.round, slot: g.slot, deviceType: g.type,
      });
      return ok({op: 'resume', applied: true, frame: f, grant: this.grantSummary()});
    }

    if (f.op === 'revoke' || f.op === 'stop') {
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad, {op: f.op});
      if (g.state === 'ended' || g.state === 'fenced' || g.state === 'expired') {
        return this.#drop(f, 'DUPLICATE_STOP');
      }
      const from = g.state;
      g.state = 'ended';
      g.endReason = f.reason;
      g.endedAt = now;
      g.pendingEdges.clear();
      g.leaseDeadline = null;
      g.beatDeadline = null;
      this._stats.applied += 1;
      this._stats.ends += 1;
      this.emit('transport.ended', {
        role: this.role, op: f.op, reason: f.reason, grantId: g.grantId, generation: g.generation, from,
      });
      return ok({op: f.op, applied: true, frame: f, ended: true, reason: f.reason});
    }

    if (f.op === 'edge' || f.op === 'state' || f.op === 'quick') return this.#receiveInput(f, now);
    return this.#directionError();
  }

  #receiveInput(f, now) {
    const g = this.grant;
    if (!g) return this.#reject(fail('STALE_GENERATION', {detail: 'GRANT'}), {op: f.op});
    if (f.grantId !== g.grantId || f.generation !== g.generation) {
      return this.#reject(fail('STALE_GENERATION', {detail: 'GRANT_SCOPE'}), {op: f.op});
    }
    if (f.slot !== g.slot || f.type !== g.type) {
      return this.#reject(fail('STALE_GENERATION', {detail: 'GRANT_SCOPE'}), {op: f.op});
    }
    if (g.state === 'fenced') {
      return this.#reject(fail('STALE_GENERATION', {detail: 'FENCED', reason: g.fencedReason}), {op: f.op});
    }
    if (g.state === 'ended' || g.state === 'expired') {
      return this.#reject(fail('STALE_GENERATION', {detail: 'ENDED', reason: g.endReason || 'SESSION_CLOSED'}), {op: f.op});
    }
    if (f.round !== g.round) {
      return this.#reject(fail('STALE_GENERATION', {detail: 'ROUND', expected: g.round}), {op: f.op});
    }
    if (g.state === 'stale') {
      return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE', reason: g.staleReason || 'HEARTBEAT_TIMEOUT'}), {op: f.op});
    }
    if (g.state !== 'active') {
      return this.#reject(fail('INVALID_STATE', {
        detail: 'GRANT_STATE', ...(g.pauseReason ? {reason: g.pauseReason} : {}),
      }), {op: f.op});
    }
    const sentAt = g.sentTicks.get(f.tick);
    // A16: exact boundary matches poll()/sample() (now >= deadline is expired).
    if (sentAt === undefined || now - sentAt >= this.leaseMs) {
      return this.#reject(fail('EXPIRED', {reason: 'HEARTBEAT_TIMEOUT', detail: 'TICK'}), {op: f.op});
    }
    for (const [tick, at] of g.sentTicks) if (now - at >= this.leaseMs) g.sentTicks.delete(tick);

    const sig = edgeSignature(f.type, f.snapshot);
    const op = f.op;
    if (op === 'state') {
      if (f.seq <= g.lastSeq) {
        return this.#drop(f, f.seq === g.lastSeq ? 'DUPLICATE_SEQ' : 'STALE_SEQ', {ackSuggested: true});
      }
      if (f.edge < g.lastEdge) return this.#drop(f, 'STALE_EDGE', {ackSuggested: true});
      if (f.edge > g.lastEdge) return this.#drop(f, 'EDGE_GAP', {ackSuggested: false});
      if (sig !== g.lastSig) return this.#drop(f, 'EDGE_MISMATCH', {ackSuggested: false});
      g.lastSeq = f.seq;
      g.lastTick = f.tick;
      g.lastAppliedAt = now;
      g.leaseDeadline = now + this.leaseMs;
      this._stats.applied += 1;
      this._stats.stateApplied += 1;
      this.emit('transport.applied', {
        role: this.role, op: 'state', grantId: g.grantId, generation: g.generation,
        round: g.round, slot: g.slot, deviceType: g.type, seq: f.seq, edge: f.edge, tick: f.tick,
      });
      return ok({
        op: 'state', applied: true, frame: f, snapshot: f.snapshot,
        seq: f.seq, edge: f.edge, tick: f.tick, ackSuggested: true,
      });
    }

    if (f.edge <= g.lastEdge) {
      const duplicate = f.edge === g.lastEdge;
      return this.#drop(f, duplicate ? 'DUPLICATE_EDGE' : 'STALE_EDGE', {ackSuggested: true});
    }
    if (f.edge !== g.lastEdge + 1) {
      if (op === 'quick') return this.#drop(f, 'EDGE_GAP', {ackSuggested: false});
      return this.#reject(fail('SEQUENCE_ERROR', {detail: 'EDGE_GAP', expected: g.lastEdge + 1}), {op});
    }
    if (f.seq <= g.lastSeq) {
      if (op === 'quick') return this.#drop(f, 'STALE_SEQ', {ackSuggested: true});
      return this.#reject(fail('SEQUENCE_ERROR', {detail: 'SEQ', expected: g.lastSeq + 1}), {op});
    }
    if (sig === g.lastSig) {
      if (op === 'quick') return this.#drop(f, 'EDGE_MISMATCH', {ackSuggested: false});
      return this.#reject(fail('SEQUENCE_ERROR', {detail: 'EDGE_MISMATCH'}), {op});
    }
    g.lastEdge = f.edge;
    g.lastSeq = f.seq;
    g.lastSig = sig;
    g.lastTick = f.tick;
    g.lastAppliedAt = now;
    g.leaseDeadline = now + this.leaseMs;
    this._stats.applied += 1;
    if (op === 'edge') this._stats.edgesApplied += 1;
    else this._stats.quickApplied += 1;
    this.emit('transport.applied', {
      role: this.role, op, grantId: g.grantId, generation: g.generation,
      round: g.round, slot: g.slot, deviceType: g.type, seq: f.seq, edge: f.edge, tick: f.tick,
    });
    return ok({
      op, applied: true, frame: f, snapshot: f.snapshot,
      seq: f.seq, edge: f.edge, tick: f.tick, ackSuggested: true,
    });
  }

  #receiveGuest(f, now) {
    if (f.op === 'offer') {
      const g = this.grant;
      if (g && ['offered', 'accepted', 'active', 'paused'].includes(g.state)) {
        return this.#reject(fail('CONFLICT', {detail: 'GRANT_EXISTS'}), {op: f.op});
      }
      const grant = this.#newGrant({
        grantId: f.grantId, generation: f.generation, round: f.round,
        slot: f.slot, type: f.type, state: 'offered',
      });
      grant.offerDeadline = now + this.offerTtlMs;
      this.grant = grant;
      this._stats.applied += 1;
      this._stats.offers += 1;
      this.emit('transport.offer', {
        role: this.role, grantId: grant.grantId, generation: grant.generation,
        round: grant.round, slot: grant.slot, deviceType: grant.type,
      });
      return ok({op: 'offer', applied: true, frame: f, grant: this.grantSummary()});
    }

    if (f.op === 'start') {
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad, {op: f.op});
      if (g.state === 'fenced') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'FENCED', reason: g.fencedReason}), {op: f.op});
      }
      if (g.state === 'ended' || g.state === 'expired') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'ENDED', reason: g.endReason || 'SESSION_CLOSED'}), {op: f.op});
      }
      if (g.state === 'active') return this.#drop(f, 'DUPLICATE_START');
      if (g.state !== 'accepted' && g.state !== 'paused') {
        return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE'}), {op: f.op});
      }
      const from = g.state;
      g.state = 'active';
      g.startedAt = now;
      if (from === 'paused') g.resumedAt = now;
      g.seq = 0;
      g.edge = 0;
      g.sig = neutralSignature(g.type);
      g.ackedSeq = 0;
      g.ackedEdge = 0;
      g.ackedTick = 0;
      g.pendingEdges.clear();
      g.tick = 0;
      g.lastTickAt = null;
      g.beatDeadline = null;
      g.leaseDeadline = null;
      g.resumeRequestedAt = null;
      g.pauseReason = '';
      g.staleReason = '';
      this._stats.applied += 1;
      this._stats.starts += 1;
      this.emit('transport.started', {
        role: this.role, from, grantId: g.grantId, generation: g.generation,
        round: g.round, slot: g.slot, deviceType: g.type,
      });
      return ok({op: 'start', applied: true, frame: f, grant: this.grantSummary()});
    }

    if (f.op === 'pause') {
      const g = this.grant;
      const bad = this.#matchGrant(g, f, {round: false});
      if (bad) return this.#reject(bad, {op: f.op});
      if (g.state === 'fenced') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'FENCED', reason: g.fencedReason}), {op: f.op});
      }
      if (g.state === 'ended' || g.state === 'expired') {
        return this.#reject(fail('STALE_GENERATION', {detail: 'ENDED', reason: g.endReason || 'SESSION_CLOSED'}), {op: f.op});
      }
      if (g.state === 'paused' && f.round === g.round) return this.#drop(f, 'DUPLICATE_PAUSE');
      if (g.state !== 'active' && g.state !== 'stale') {
        return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE'}), {op: f.op});
      }
      if (f.round !== g.round + 1) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'ROUND', expected: g.round + 1}), {op: f.op});
      }
      g.round = f.round;
      g.state = 'paused';
      g.pauseReason = f.reason;
      g.pausedAt = now;
      g.pendingEdges.clear();
      g.beatDeadline = null;
      g.resumeRequestedAt = null;
      this._stats.applied += 1;
      this._stats.pauses += 1;
      this.emit('transport.paused', {
        role: this.role, reason: f.reason, grantId: g.grantId, generation: g.generation,
        round: g.round, slot: g.slot, deviceType: g.type,
      });
      return ok({op: 'pause', applied: true, frame: f, reason: f.reason, grant: this.grantSummary()});
    }

    if (f.op === 'revoke' || f.op === 'stop') {
      const g = this.grant;
      if (!g) return this.#reject(fail('STALE_GENERATION', {detail: 'GRANT'}), {op: f.op});
      if (f.grantId !== g.grantId || f.generation !== g.generation || f.slot !== g.slot || f.type !== g.type) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'GRANT_SCOPE'}), {op: f.op});
      }
      if (g.state === 'ended' || g.state === 'fenced' || g.state === 'expired') {
        return this.#drop(f, 'DUPLICATE_STOP');
      }
      if (f.round !== g.round) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'ROUND', expected: g.round}), {op: f.op});
      }
      const from = g.state;
      g.state = 'ended';
      g.endReason = f.reason;
      g.endedAt = now;
      g.pendingEdges.clear();
      g.beatDeadline = null;
      g.leaseDeadline = null;
      this._stats.applied += 1;
      this._stats.ends += 1;
      this.emit('transport.ended', {
        role: this.role, op: f.op, reason: f.reason, grantId: g.grantId, generation: g.generation, from,
      });
      return ok({op: f.op, applied: true, frame: f, ended: true, reason: f.reason});
    }

    if (f.op === 'close') {
      this.closed = true;
      const g = this.grant;
      if (g && !['ended', 'fenced', 'expired'].includes(g.state)) {
        g.state = 'ended';
        g.endReason = f.reason;
        g.endedAt = now;
        g.pendingEdges.clear();
        g.beatDeadline = null;
        g.leaseDeadline = null;
      }
      this._stats.applied += 1;
      this._stats.ends += 1;
      this.emit('transport.closed', {role: this.role, reason: f.reason});
      return ok({op: 'close', applied: true, frame: f, closed: true});
    }

    if (f.op === 'beat') {
      const g = this.grant;
      const bad = this.#matchGrant(g, f);
      if (bad) return this.#reject(bad, {op: f.op});
      if (g.state === 'stale') {
        return this.#reject(fail('INVALID_STATE', {detail: 'GRANT_STATE', reason: 'HEARTBEAT_TIMEOUT'}), {op: f.op});
      }
      if (g.state !== 'active') {
        return this.#reject(fail('INVALID_STATE', {
          detail: 'GRANT_STATE', ...(g.pauseReason ? {reason: g.pauseReason} : {}),
        }), {op: f.op});
      }
      if (f.tick <= g.tick) return this.#drop(f, 'STALE_TICK', {reason: 'HEARTBEAT_TIMEOUT'});
      g.tick = f.tick;
      g.lastTickAt = now;
      g.beatDeadline = now + this.leaseMs;
      this._stats.beatsReceived += 1;
      return ok({op: 'beat', applied: true, frame: f, tick: f.tick, heartbeat: true});
    }

    if (f.op === 'ack') {
      const g = this.grant;
      if (!g) return this.#reject(fail('STALE_GENERATION', {detail: 'GRANT'}), {op: f.op});
      if (f.grantId !== g.grantId || f.generation !== g.generation || f.slot !== g.slot || f.type !== g.type) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'GRANT_SCOPE'}), {op: f.op});
      }
      if (g.state === 'fenced' || g.state === 'ended' || g.state === 'expired') {
        return this.#drop(f, 'STALE_ACK', {reason: g.fencedReason || g.endReason || 'STALE_GENERATION'});
      }
      if (f.round !== g.round) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'ROUND', expected: g.round}), {op: f.op});
      }
      if (g.state !== 'active') return this.#drop(f, 'STALE_ACK', {reason: g.pauseReason || 'STALE_GENERATION'});
      if (f.seq > g.seq) return this.#reject(fail('INVALID_ARGUMENT', {detail: 'ACK_SEQ'}), {op: f.op});
      if (f.edge > g.edge) return this.#reject(fail('INVALID_ARGUMENT', {detail: 'ACK_EDGE'}), {op: f.op});
      const prevSeq = g.ackedSeq;
      const prevEdge = g.ackedEdge;
      if (f.seq > g.ackedSeq) g.ackedSeq = f.seq;
      if (f.edge > g.ackedEdge) g.ackedEdge = f.edge;
      if (f.tick > g.ackedTick) g.ackedTick = f.tick;
      let cleared = 0;
      for (const [edge, entry] of [...g.pendingEdges]) {
        if (edge <= g.ackedEdge || entry.frame.edge <= g.ackedEdge) {
          g.pendingEdges.delete(edge);
          cleared += 1;
        }
      }
      if (cleared) this._stats.acked += cleared;
      const advanced = g.ackedSeq > prevSeq || g.ackedEdge > prevEdge || cleared > 0;
      if (advanced) {
        this._stats.applied += 1;
        this.emit('transport.ack', {
          role: this.role, grantId: g.grantId, generation: g.generation, round: g.round,
          ackedSeq: g.ackedSeq, ackedEdge: g.ackedEdge, cleared,
        });
      }
      return ok({
        op: 'ack', applied: advanced, duplicate: !advanced, frame: f,
        ackedSeq: g.ackedSeq, ackedEdge: g.ackedEdge, cleared,
      });
    }

    return this.#directionError();
  }

  // Приём кадров транзакции смены GameHost (RP-05). Права не выдаются:
  // propose/confirm собирают подтверждения, fence бампает epoch и фехтует
  // старый grant, abort — безопасная пауза/откат, activate лишь фиксирует
  // нового хоста в новой эпохе (новые grant-ы всё равно требуют hello+offer).
  #receiveHostSwitch(f, now) {
    const op = f.op;
    const sw = this.hostSwitch;

    if (op === 'host_propose') {
      if (sw && ['proposed', 'confirmed', 'fenced'].includes(sw.phase)) {
        return this.#reject(fail('CONFLICT', {detail: 'SWITCH_EXISTS', reason: 'HOST_SWITCH'}), {op});
      }
      if (this.seenSwitches.has(f.switchId)) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'SWITCH_REPLAY', reason: 'HOST_SWITCH'}), {op});
      }
      this.#rememberSwitch(f.switchId);
      this.hostSwitch = this.#newHostSwitch({
        id: f.switchId, fromHostId: f.fromHostId, toHostId: f.toHostId,
        proposedBy: f.proposedBy, baseEpoch: this.hostEpoch, now,
      });
      this._stats.applied += 1;
      this._stats.hostProposals += 1;
      this._stats.hostSwitches += 1;
      this.emit('transport.host_switch.proposed', {
        role: this.role, direction: 'in', switchId: f.switchId,
        fromHostId: f.fromHostId, toHostId: f.toHostId, proposedBy: f.proposedBy,
        hostEpoch: this.hostEpoch, deadline: this.hostSwitch.deadline, reason: 'HOST_SWITCH',
      });
      return ok({
        op, applied: true, frame: f, proposal: {
          switchId: f.switchId, fromHostId: f.fromHostId, toHostId: f.toHostId,
          proposedBy: f.proposedBy, hostEpoch: this.hostEpoch,
        },
        switch: this.hostSwitchSummary(),
      });
    }

    if (op === 'host_confirm') {
      if (!sw || !['proposed', 'confirmed'].includes(sw.phase)) {
        return this.#reject(fail(this.seenSwitches.has(f.switchId) ? 'STALE_GENERATION' : 'INVALID_STATE', {
          detail: 'SWITCH_STATE', reason: 'HOST_SWITCH',
        }), {op});
      }
      if (sw.id !== f.switchId || sw.fromHostId !== f.fromHostId || sw.toHostId !== f.toHostId ||
          sw.baseEpoch !== this.hostEpoch) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'SWITCH_STATE', reason: 'HOST_SWITCH'}), {op});
      }
      if (sw.confirmations.includes(f.participantId)) {
        return this.#drop(f, 'DUPLICATE_CONFIRM', {reason: 'HOST_SWITCH'});
      }
      sw.confirmations.push(f.participantId);
      const ready = sw.confirmations.includes(sw.fromHostId) && sw.confirmations.includes(sw.toHostId);
      if (ready) {
        sw.phase = 'confirmed';
        sw.confirmedAt = now;
        sw.deadline = now + this.switchTimeoutMs;
      }
      this._stats.applied += 1;
      this._stats.hostConfirms += 1;
      this.emit('transport.host_switch.confirmed', {
        role: this.role, direction: 'in', switchId: sw.id, fromHostId: sw.fromHostId,
        toHostId: sw.toHostId, participantId: f.participantId, ready,
        hostEpoch: this.hostEpoch, deadline: sw.deadline, reason: 'HOST_SWITCH',
      });
      return ok({
        op, applied: true, frame: f, confirmed: true, ready, phase: sw.phase,
        switch: this.hostSwitchSummary(),
      });
    }

    if (op === 'host_fence') {
      if (this.role !== 'guest') return this.#directionError();
      if (!sw || !['proposed', 'confirmed'].includes(sw.phase)) {
        return this.#reject(fail(this.seenSwitches.has(f.switchId) ? 'STALE_GENERATION' : 'INVALID_STATE', {
          detail: 'SWITCH_STATE', reason: 'HOST_SWITCH',
        }), {op});
      }
      if (sw.id !== f.switchId || sw.fromHostId !== f.fromHostId || sw.toHostId !== f.toHostId ||
          sw.baseEpoch !== this.hostEpoch) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'SWITCH_STATE', reason: 'HOST_SWITCH'}), {op});
      }
      if (sw.phase !== 'confirmed') {
        return this.#reject(fail('INVALID_STATE', {detail: 'SWITCH_NOT_CONFIRMED', reason: 'HOST_SWITCH'}), {op});
      }
      if (f.nextEpoch !== this.hostEpoch + 1) return this.#reject(fail('INVALID_ARGUMENT', {detail: 'NEXT_EPOCH'}), {op});
      const fromEpoch = this.hostEpoch;
      const fenced = this.#fenceGrant('HOST_SWITCH');
      sw.phase = 'fenced';
      sw.nextEpoch = f.nextEpoch;
      sw.fencedAt = now;
      sw.deadline = now + this.switchTimeoutMs;
      this.hostEpoch = f.nextEpoch;
      this.negotiated = null;
      this.helloNonce = null;
      this.peerNonce = null;
      this._stats.applied += 1;
      this._stats.hostFences += 1;
      this._stats.hostSwitches += 1;
      if (fenced) this._stats.ends += 1;
      this.emit('transport.epoch.fenced', {
        role: this.role, direction: 'in', reason: 'HOST_SWITCH', hostEpoch: this.hostEpoch,
        fromEpoch, hadGrant: !!fenced,
      });
      this.emit('transport.host_switch.fenced', {
        role: this.role, direction: 'in', switchId: sw.id, fromHostId: sw.fromHostId,
        toHostId: sw.toHostId, fromEpoch, hostEpoch: this.hostEpoch, reason: 'HOST_SWITCH',
      });
      return ok({
        op, applied: true, frame: f, fenced: true, fromEpoch, hostEpoch: this.hostEpoch,
        switch: this.hostSwitchSummary(),
      });
    }

    if (op === 'host_activate') {
      if (this.role !== 'guest') return this.#directionError();
      if (sw) {
        if (sw.id === f.switchId && sw.phase === 'completed' && sw.toHostId === f.hostId) {
          return this.#drop(f, 'DUPLICATE_ACTIVATE');
        }
        if (sw.id === f.switchId && sw.phase === 'fenced' && sw.nextEpoch === this.hostEpoch &&
            sw.toHostId === f.hostId) {
          sw.phase = 'completed';
          sw.completedAt = now;
        } else {
          return this.#reject(fail('STALE_GENERATION', {detail: 'SWITCH_STATE', reason: 'HOST_SWITCH'}), {op});
        }
      } else {
        this.#rememberSwitch(f.switchId);
        const fresh = this.#newHostSwitch({
          id: f.switchId, fromHostId: null, toHostId: f.hostId, baseEpoch: this.hostEpoch, now,
        });
        fresh.phase = 'completed';
        fresh.nextEpoch = this.hostEpoch;
        fresh.completedAt = now;
        this.hostSwitch = fresh;
      }
      this.hostId = f.hostId;
      this._stats.applied += 1;
      this._stats.hostActivations += 1;
      this.emit('transport.host_switch.completed', {
        role: this.role, direction: 'in', switchId: f.switchId, hostId: f.hostId,
        hostEpoch: this.hostEpoch, reason: 'HOST_SWITCH',
      });
      return ok({
        op, applied: true, frame: f, completed: true, hostId: f.hostId,
        hostEpoch: this.hostEpoch, switch: this.hostSwitchSummary(),
      });
    }

    // host_abort
    if (sw) {
      if (!['proposed', 'confirmed', 'fenced'].includes(sw.phase)) {
        return this.#reject(fail(this.seenSwitches.has(f.switchId) ? 'STALE_GENERATION' : 'INVALID_STATE', {
          detail: 'SWITCH_STATE', reason: 'HOST_SWITCH',
        }), {op});
      }
      if (sw.id !== f.switchId || sw.fromHostId !== f.fromHostId || sw.toHostId !== f.toHostId) {
        return this.#reject(fail('STALE_GENERATION', {detail: 'SWITCH_STATE', reason: 'HOST_SWITCH'}), {op});
      }
    } else {
      // Свежий endpoint в новой эпохе (после fence) мог не видеть propose:
      // abort — fail-closed уведомление, прав не выдаёт; фиксируем как aborted.
      this.#rememberSwitch(f.switchId);
      this.hostSwitch = this.#newHostSwitch({
        id: f.switchId, fromHostId: f.fromHostId, toHostId: f.toHostId,
        proposedBy: null, baseEpoch: this.hostEpoch, now,
      });
    }
    const activeSwitch = this.hostSwitch;
    if (f.nextEpoch !== this.hostEpoch && f.nextEpoch !== this.hostEpoch + 1) {
      return this.#reject(fail('INVALID_ARGUMENT', {detail: 'NEXT_EPOCH'}), {op});
    }
    const wasFenced = activeSwitch.phase === 'fenced';
    const fromEpoch = this.hostEpoch;
    const fenced = this.#fenceGrant(f.reason);
    activeSwitch.phase = 'aborted';
    activeSwitch.abortedAt = now;
    activeSwitch.abortReason = f.reason;
    if (f.nextEpoch > this.hostEpoch) {
      activeSwitch.nextEpoch = f.nextEpoch;
      this.hostEpoch = f.nextEpoch;
      this.negotiated = null;
      this.helloNonce = null;
      this.peerNonce = null;
      this.emit('transport.epoch.fenced', {
        role: this.role, direction: 'in', reason: f.reason, hostEpoch: this.hostEpoch,
        fromEpoch, hadGrant: !!fenced,
      });
    }
    this._stats.applied += 1;
    this._stats.hostAborts += 1;
    this.emit('transport.host_switch.aborted', {
      role: this.role, direction: 'in', switchId: activeSwitch.id, fromHostId: activeSwitch.fromHostId,
      toHostId: activeSwitch.toHostId, by: f.by, hostEpoch: this.hostEpoch, reason: f.reason,
      wasFenced,
    });
    return ok({
      op, applied: true, frame: f, aborted: true, fenced: !!fenced,
      hostEpoch: this.hostEpoch, switch: this.hostSwitchSummary(),
    });
  }
}

// ---------------------------------------------------------------------------
// Адаптер хоста: PlayCoordinator + DeviceHost/mock backend + TransportV2Endpoint.
// Один экземпляр обслуживает одного аутентифицированного peer/один текущий grant.
// Для 2+ pad/K+M создаётся по экземпляру на peer поверх общего координатора.
// ---------------------------------------------------------------------------
class TransportV2Host {
  constructor({
    coordinator, endpoint = null, now = null, onEvent = null, leaseMs = null,
    offerTtlMs = null, metricsIntervalMs = DEFAULT_METRICS_INTERVAL_MS,
    maxRateViolations = DEFAULT_MAX_RATE_VIOLATIONS, idFactory = null, endpointOptions = {},
    gameAuth = null,
  } = {}) {
    if (!coordinator || typeof coordinator.offerGrant !== 'function' ||
        typeof coordinator.applySnapshot !== 'function' || typeof coordinator.poll !== 'function') {
      throw new TypeError('TransportV2Host requires PlayCoordinator');
    }
    this.coordinator = coordinator;
    this.sessionId = coordinator.sessionId;
    this.now = typeof now === 'function' ? now
      : (typeof coordinator.now === 'function' ? coordinator.now : defaultNow);
    this.emit = createEmitter(onEvent, this.now);
    const coordLeaseMs = Number.isInteger(coordinator.activeLeaseMs) ? coordinator.activeLeaseMs : DEFAULT_LEASE_MS;
    // The endpoint watchdog runs from a 40 ms poll loop (ipc.cjs). Leaving
    // only 20 ms before the coordinator lease meant a late poll expired the
    // coordinator grant too (~50% of idle timeouts became final stop instead
    // of a resumable pause). Keep two poll steps of margin so the endpoint
    // pause always wins; an explicit leaseMs still overrides it.
    const endpointLeaseMs = Number.isInteger(leaseMs) && leaseMs > 0
      ? leaseMs : Math.max(1, coordLeaseMs - 80);
    const coordOfferTtlMs = coordinator.grants && Number.isInteger(coordinator.grants.offerTtlMs)
      ? coordinator.grants.offerTtlMs : DEFAULT_OFFER_TTL_MS;
    const effectiveOfferTtlMs = posInt(offerTtlMs, 1, 600000, coordOfferTtlMs);
    const coordSwitchTimeoutMs = coordinator.session && Number.isInteger(coordinator.session.switchTimeoutMs)
      ? coordinator.session.switchTimeoutMs : DEFAULT_SWITCH_TIMEOUT_MS;
    this.endpoint = endpoint || new TransportV2Endpoint({
      role: 'host', sessionId: this.sessionId, hostEpoch: coordinator.session.hostEpoch,
      now: this.now, onEvent, leaseMs: endpointLeaseMs, offerTtlMs: effectiveOfferTtlMs, idFactory,
      switchTimeoutMs: coordSwitchTimeoutMs,
      ...endpointOptions,
    });
    if (this.endpoint.role !== 'host' || this.endpoint.sessionId !== this.sessionId) {
      throw new TypeError('TransportV2Host endpoint must be a host endpoint for the same session');
    }
    this.bindings = new Map();
    this.metricsIntervalMs = posInt(metricsIntervalMs, 100, 600000, DEFAULT_METRICS_INTERVAL_MS);
    this.maxRateViolations = posInt(maxRateViolations, 1, 1000, DEFAULT_MAX_RATE_VIOLATIONS);
    this.rateViolations = 0;
    this.gameAuth = gameAuth;
    this.closed = false;
    this.metrics = {
      since: this.now(), reportCount: 0, droppedCount: 0, sequenceGapCount: 0,
      applySamples: [], totalApplied: 0, totalDropped: 0, totalMetrics: 0, outboxPackets: 0,
    };
  }

  #hostId() {
    return this.coordinator.session.hostId;
  }

  #activeBinding() {
    const g = this.endpoint.grant;
    const b = g ? this.bindings.get(g.grantId) : null;
    if (!g || !b) return null;
    if (!['offered', 'accepted', 'active', 'paused', 'stale'].includes(g.state)) return null;
    return {grant: g, binding: b};
  }

  #packetOf(sent) {
    return sent && sent.ok && sent.packet ? sent.packet : null;
  }

  #push(outbox, sent) {
    const packet = this.#packetOf(sent);
    if (!packet) return false;
    outbox.push(packet);
    this.metrics.outboxPackets += 1;
    return true;
  }

  #countDrop(detail) {
    this.metrics.droppedCount += 1;
    this.metrics.totalDropped += 1;
    if (typeof detail === 'string' && /GAP|SEQ|EDGE|MISMATCH/.test(detail)) {
      this.metrics.sequenceGapCount += 1;
    }
  }

  #countReport(durationMs) {
    this.metrics.reportCount += 1;
    this.metrics.totalApplied += 1;
    this.metrics.applySamples.push(durationMs);
    if (this.metrics.applySamples.length > 1024) {
      this.metrics.applySamples.splice(0, this.metrics.applySamples.length - 1024);
    }
  }

  #flushMetrics(now) {
    const m = this.metrics;
    const intervalMs = Math.max(100, now - m.since);
    const samples = [...m.applySamples].sort((a, b) => a - b);
    let p95 = 0;
    if (samples.length) {
      const index = Math.min(samples.length - 1, Math.max(0, Math.ceil(samples.length * 0.95) - 1));
      p95 = Number(samples[index].toFixed(3));
    }
    const payload = {
      intervalMs, reportCount: m.reportCount, droppedCount: m.droppedCount,
      sequenceGapCount: m.sequenceGapCount, queueDepth: this.endpoint.queueDepth(),
      applyP95Ms: p95, sampleCount: samples.length,
    };
    // Нормализованное событие в форме play.input.metrics (schema RP-00).
    this.emit('play.input.metrics', payload);
    m.totalMetrics += 1;
    m.since = now;
    m.reportCount = 0;
    m.droppedCount = 0;
    m.sequenceGapCount = 0;
    m.applySamples = [];
    return payload;
  }

  #abortBySequence(outbox) {
    const live = this.#activeBinding();
    if (live) {
      this.coordinator.revokeGrant({
        grantId: live.binding.grantId, generation: live.binding.generation,
        actorId: this.#hostId(), reason: 'SEQUENCE_ERROR',
      });
      this.bindings.delete(live.binding.grantId);
    }
    const g = this.endpoint.grant;
    if (g && !['ended', 'fenced', 'expired'].includes(g.state)) {
      const scope = this.endpoint.currentScopeFields();
      const sent = this.endpoint.send('stop', {...scope, reason: 'SEQUENCE_ERROR'});
      if (!this.#push(outbox, sent)) this.endpoint.forceEnd('SEQUENCE_ERROR');
    }
  }

  #abortEndpointGrant(outbox, reason) {
    const g = this.endpoint.grant;
    if (!g || ['ended', 'fenced', 'expired'].includes(g.state)) return;
    const norm = safeReason(reason, 'BACKEND_ERROR');
    const scope = this.endpoint.currentScopeFields();
    const sent = this.endpoint.send('stop', {...scope, reason: norm});
    if (!this.#push(outbox, sent)) this.endpoint.forceEnd(norm);
  }

  #revokeCoordinator(grantId, generation, reason) {
    const norm = safeReason(reason, 'BACKEND_ERROR');
    const res = this.coordinator.revokeGrant({
      grantId, generation, actorId: this.#hostId(), reason: norm,
    });
    if (!res.ok) this.coordinator.poll();
    return res;
  }

  #neutralizeForFence(binding, reason) {
    const norm = safeReason(reason, 'ROUTE_REPLACED');
    let neutral = this.coordinator.pauseGrant({
      grantId: binding.grantId, generation: binding.generation, actorId: this.#hostId(), reason: norm,
    });
    if (neutral.ok) {
      this.coordinator.revokeGrant({
        grantId: binding.grantId, generation: binding.generation, actorId: this.#hostId(), reason: norm,
      });
      return {paused: true, neutralized: true};
    }
    const revoked = this.coordinator.revokeGrant({
      grantId: binding.grantId, generation: binding.generation, actorId: this.#hostId(), reason: norm,
    });
    if (!revoked.ok) this.coordinator.poll();
    return {paused: false, neutralized: revoked.ok};
  }

  // Синхронизация hostEpoch с координатором (host switch). Старые права
  // фехтуются; stop старого epoch собирается до смены epoch на endpoint.
  syncEpoch() {
    const target = this.coordinator.session.hostEpoch;
    if (!Number.isInteger(target) || target === this.endpoint.hostEpoch) {
      return ok({changed: false, outbox: []});
    }
    if (target < this.endpoint.hostEpoch) {
      return fail('STALE_EPOCH', {expected: this.endpoint.hostEpoch, outbox: []});
    }
    const outbox = [];
    const oldEpoch = this.endpoint.hostEpoch;
    const g = this.endpoint.grant;
    if (g && !['ended', 'fenced', 'expired'].includes(g.state)) {
      try {
        const scope = this.endpoint.currentScopeFields();
        const raw = encodeV2('stop', {
          ...scope, sessionId: this.sessionId, hostEpoch: oldEpoch, reason: 'HOST_SWITCH',
        });
        outbox.push({op: 'stop', raw, fast: false, lane: RELIABLE_LANE});
        this.metrics.outboxPackets += 1;
      } catch { /* невалидный старый scope просто фехтуется без кадра */ }
    }
    const sw = this.coordinator.session.switch;
    const epSw = this.endpoint.hostSwitch;
    if (sw && sw.phase === 'Fenced' && sw.fencedEpoch === target && epSw &&
        epSw.id === sw.id && epSw.phase === 'confirmed') {
      try {
        const raw = encodeV2('host_fence', {
          sessionId: this.sessionId, hostEpoch: oldEpoch, switchId: sw.id,
          fromHostId: sw.fromHostId, toHostId: sw.toHostId, nextEpoch: target,
        });
        outbox.push({op: 'host_fence', raw, fast: false, lane: RELIABLE_LANE});
        this.metrics.outboxPackets += 1;
      } catch { /* fence-кадр необязателен для самой фехтовки epoch */ }
    }
    const fenced = this.endpoint.setHostEpoch(target);
    if (epSw && sw && epSw.id === sw.id) {
      epSw.phase = 'fenced';
      epSw.nextEpoch = target;
      epSw.fencedAt = this.now();
    }
    this.bindings.clear();
    return ok({
      changed: true, from: oldEpoch, hostEpoch: target, fenced: !!fenced.fenced, outbox,
    });
  }

  #gameAuthCheck(participantId) {
    if (!this.gameAuth) return null;
    const ep = this.endpoint;
    if (!ep.binding || !ep.connected) return fail('NOT_AUTHORIZED', {detail: 'BINDING'});
    const synced = this.gameAuth.syncSession(this.coordinator.session);
    if (!synced.ok) return synced;
    const authorized = this.gameAuth.authorizeEndpoint(participantId, ep, {});
    if (!authorized.ok) {
      return fail(authorized.code, {detail: authorized.detail, reason: authorized.reason});
    }
    return null;
  }

  authenticatePeer({participantId, peerId, routeKey, channelId, deviceId, identityId, relay = false, via = null} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED'});
    const auth = this.endpoint.authenticate({peerId, routeKey, channelId});
    if (!auth.ok) return auth;
    if (!this.gameAuth) return ok({...auth, route: null});
    const synced = this.gameAuth.syncSession(this.coordinator.session);
    if (!synced.ok) return synced;
    const bound = this.gameAuth.bindParticipant({
      participantId, peerId, routeKey, channelId, deviceId, identityId,
      epoch: this.endpoint.hostEpoch, relay, via,
    });
    if (!bound.ok) return bound;
    return ok({...auth, route: bound.route});
  }

  #hostSwitchAbortRaw({switchId, fromHostId, toHostId, by, reason, hostEpoch, nextEpoch}) {
    try {
      const raw = encodeV2('host_abort', {
        sessionId: this.sessionId, hostEpoch, switchId, fromHostId, toHostId, by,
        reason: safeReason(reason, 'HOST_SWITCH'), nextEpoch,
      });
      this.metrics.outboxPackets += 1;
      return {op: 'host_abort', raw, fast: false, lane: RELIABLE_LANE};
    } catch {
      return null;
    }
  }

  #afterAbortOutbox(sw, by, reason) {
    const outbox = [];
    if (!sw) return outbox;
    const oldEpoch = this.endpoint.hostEpoch;
    const nextEpoch = this.coordinator.session.hostEpoch;
    const synced = this.syncEpoch();
    if (synced.ok && synced.outbox) outbox.push(...synced.outbox);
    const safeBy = by === sw.fromHostId || by === sw.toHostId ? by : sw.fromHostId;
    const packet = this.#hostSwitchAbortRaw({
      switchId: sw.id, fromHostId: sw.fromHostId, toHostId: sw.toHostId,
      by: safeBy, reason: safeReason(reason, 'HOST_SWITCH'), hostEpoch: oldEpoch, nextEpoch,
    });
    if (packet) outbox.push(packet);
    const epSw = this.endpoint.hostSwitch;
    if (epSw && epSw.id === sw.id) {
      epSw.phase = 'aborted';
      epSw.abortReason = safeReason(reason, 'HOST_SWITCH');
      epSw.nextEpoch = nextEpoch;
    }
    return outbox;
  }

  // ---- RP-05 host switch transaction (wire + coordinator + endpoint) ----

  proposeHostSwitch({participantId, newHostId} = {}) {
    const outbox = [];
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox});
    const ep = this.endpoint;
    if (!ep.binding || !ep.connected) return fail('NOT_AUTHORIZED', {detail: 'BINDING', outbox});
    if (ep.negotiated !== PROTOCOL_VERSION) return fail('NOT_AUTHORIZED', {detail: 'NOT_NEGOTIATED', outbox});
    const res = this.coordinator.proposeHostSwitch({participantId, newHostId});
    if (!res.ok) return res;
    const sw = res.switch;
    const sent = ep.send('host_propose', {
      switchId: sw.id, fromHostId: sw.fromHostId, toHostId: sw.toHostId, proposedBy: sw.proposedBy,
    });
    if (!sent.ok) {
      this.coordinator.abortHostSwitch({reason: 'HOST_SWITCH'});
      return fail(sent.code || 'CONFLICT', {reason: sent.reason, detail: sent.detail, outbox});
    }
    this.#push(outbox, sent);
    return ok({switch: sw, session: res.session, outbox});
  }

  confirmHostSwitch({participantId} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    const ep = this.endpoint;
    const before = this.coordinator.session.switch ? {
      id: this.coordinator.session.switch.id,
      fromHostId: this.coordinator.session.switch.fromHostId,
      toHostId: this.coordinator.session.switch.toHostId,
    } : null;
    const res = this.coordinator.confirmHostSwitch({participantId});
    if (!res.ok) return {...res, outbox: []};
    const outbox = [];
    if (before && ep.binding && ep.connected && ep.negotiated === PROTOCOL_VERSION && ep.hostSwitch &&
        ep.hostSwitch.id === before.id && ep.hostSwitch.fromHostId === before.fromHostId &&
        ep.hostSwitch.toHostId === before.toHostId) {
      const sent = ep.send('host_confirm', {
        switchId: before.id, participantId, fromHostId: before.fromHostId, toHostId: before.toHostId,
      });
      this.#push(outbox, sent);
    }
    if (res.ready) {
      const synced = this.syncEpoch();
      if (synced.ok && synced.outbox) outbox.push(...synced.outbox);
    }
    return ok({...res, outbox});
  }

  acceptHostTarget({participantId, target, consent = true} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    const synced = this.syncEpoch();
    const outbox = [];
    if (synced.ok && synced.outbox) outbox.push(...synced.outbox);
    const res = this.coordinator.acceptHostTarget({participantId, target, consent});
    if (!res.ok) return {...res, outbox};
    const ep = this.endpoint;
    let activationSent = false;
    if (ep.role === 'host' && ep.binding && ep.connected && ep.negotiated === PROTOCOL_VERSION &&
        ep.hostEpoch === this.coordinator.session.hostEpoch) {
      const sent = ep.send('host_activate', {switchId: res.switch.switchId, hostId: res.session.hostId});
      if (sent.ok) {
        outbox.push(sent.packet);
        this.metrics.outboxPackets += 1;
        activationSent = true;
      }
    }
    return ok({...res, outbox, activationSent});
  }

  announceHostActivation({switchId, hostId} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    const ep = this.endpoint;
    if (!ep.binding || !ep.connected) return fail('NOT_AUTHORIZED', {detail: 'BINDING', outbox: []});
    if (ep.negotiated !== PROTOCOL_VERSION) return fail('NOT_AUTHORIZED', {detail: 'NOT_NEGOTIATED', outbox: []});
    if (ep.role !== 'host') return fail('INVALID_STATE', {detail: 'ROLE', outbox: []});
    const host = hostId || this.coordinator.session.hostId;
    if (!host || host !== this.coordinator.session.hostId) {
      return fail('NOT_AUTHORIZED', {detail: 'HOST', outbox: []});
    }
    const sent = ep.send('host_activate', {switchId, hostId: host});
    if (!sent.ok) return fail(sent.code || 'CONFLICT', {reason: sent.reason, detail: sent.detail, outbox: []});
    this.metrics.outboxPackets += 1;
    return ok({op: 'host_activate', hostId: host, outbox: [sent.packet]});
  }

  rejectHostSwitch({participantId, reason = 'HOST_SWITCH'} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    const swBefore = this.coordinator.session.switch ? {
      id: this.coordinator.session.switch.id,
      fromHostId: this.coordinator.session.switch.fromHostId,
      toHostId: this.coordinator.session.switch.toHostId,
    } : null;
    const norm = safeReason(reason, 'HOST_SWITCH');
    const res = this.coordinator.rejectHostSwitch({participantId, reason: norm});
    if (!res.ok) return {...res, outbox: []};
    return ok({...res, outbox: this.#afterAbortOutbox(swBefore, participantId, norm)});
  }

  abortHostSwitch({reason = 'HOST_SWITCH'} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    const swBefore = this.coordinator.session.switch ? {
      id: this.coordinator.session.switch.id,
      fromHostId: this.coordinator.session.switch.fromHostId,
      toHostId: this.coordinator.session.switch.toHostId,
    } : null;
    const norm = safeReason(reason, 'HOST_SWITCH');
    const res = this.coordinator.abortHostSwitch({reason: norm});
    if (!res.ok) return {...res, outbox: []};
    return ok({...res, outbox: this.#afterAbortOutbox(swBefore, swBefore && swBefore.fromHostId, norm)});
  }

  disconnectParticipant({participantId, reason = 'HOST_SWITCH', epoch} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    const swBefore = this.coordinator.session.switch ? {
      id: this.coordinator.session.switch.id,
      fromHostId: this.coordinator.session.switch.fromHostId,
      toHostId: this.coordinator.session.switch.toHostId,
    } : null;
    const res = this.coordinator.hostDisconnected({participantId, reason, epoch});
    if (!res.ok) return {...res, outbox: []};
    if (!res.changed) return ok({...res, outbox: []});
    let outbox;
    if (res.aborted && swBefore) {
      outbox = this.#afterAbortOutbox(swBefore, participantId, reason);
    } else {
      outbox = [];
      const synced = this.syncEpoch();
      if (synced.ok && synced.outbox) outbox.push(...synced.outbox);
    }
    return ok({...res, outbox});
  }

  offer({participantId, slot, type} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED'});
    this.syncEpoch();
    const ep = this.endpoint;
    if (!ep.binding || !ep.connected) return fail('NOT_AUTHORIZED', {detail: 'BINDING'});
    if (ep.negotiated !== PROTOCOL_VERSION) return fail('NOT_AUTHORIZED', {detail: 'NOT_NEGOTIATED'});
    if (ep.binding.peerId !== participantId) return fail('NOT_AUTHORIZED', {detail: 'PEER'});
    const authError = this.#gameAuthCheck(participantId);
    if (authError) return {...authError, outbox: []};
    const live = this.#activeBinding();
    if (live) return fail('CONFLICT', {detail: 'GRANT_EXISTS'});
    const offered = this.coordinator.offerGrant({
      participantId, slot, mode: type, actorId: this.#hostId(),
    });
    if (!offered.ok) return offered;
    const grant = offered.grant;
    const sent = ep.send('offer', {
      grantId: grant.grantId, generation: grant.generation, round: grant.round,
      slot: grant.slot, type: grant.mode,
    });
    if (!sent.ok) {
      this.#revokeCoordinator(grant.grantId, grant.generation, sent.reason || 'BACKPRESSURE');
      return fail(sent.code, {...sent, outbox: []});
    }
    this.bindings.set(grant.grantId, {
      participantId, grantId: grant.grantId, generation: grant.generation,
      slot: grant.slot, type: grant.mode, round: grant.round, deviceId: null, backendHandle: null,
      peerId: ep.binding?.peerId || participantId, routeKey: ep.binding?.routeKey || null,
      channelId: ep.binding?.channelId || null,
    });
    return ok({grant, outbox: [sent.packet]});
  }

  receive(raw, ctx = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    const epochSync = this.syncEpoch();
    const outbox = [];
    if (epochSync.ok && epochSync.outbox) outbox.push(...epochSync.outbox);
    const res = this.endpoint.receive(raw, ctx);
    if (!res.ok) {
      if (res.code === 'SEQUENCE_ERROR') {
        this.rateViolations = 0;
        this.#abortBySequence(outbox);
        return {...res, fenced: true, outbox};
      }
      if (res.reason === 'RATE_LIMIT') {
        this.rateViolations += 1;
        if (this.rateViolations >= this.maxRateViolations) {
          this.rateViolations = 0;
          const paused = this.#pauseInternal('RATE_LIMIT');
          if (paused.outbox) outbox.push(...paused.outbox);
          return {...res, fenced: paused.ok === true, outbox};
        }
      } else if (res.code !== 'STALE_EPOCH') {
        this.rateViolations = 0;
      }
      return {...res, outbox};
    }
    this.rateViolations = 0;
    const op = res.op;
    const ep = this.endpoint;
    const peer = ep.binding ? ep.binding.peerId : null;

    if (op === 'hello') {
      const sent = ep.send('welcome', {negotiated: PROTOCOL_VERSION, nonce: res.nonce});
      this.#push(outbox, sent);
      return ok({op: 'hello', negotiated: true, outbox});
    }

    if (op === 'host_propose') {
      if (res.dropped) return ok({...res, outbox});
      const f = res.frame;
      const proposed = this.coordinator.proposeHostSwitch({
        participantId: f.proposedBy, newHostId: f.toHostId, switchId: f.switchId,
      });
      if (!proposed.ok) {
        ep.rollbackHostSwitch(f.switchId, proposed.reason || 'HOST_SWITCH');
        const by = f.proposedBy === f.fromHostId || f.proposedBy === f.toHostId ? f.proposedBy : f.fromHostId;
        const abort = this.#hostSwitchAbortRaw({
          switchId: f.switchId, fromHostId: f.fromHostId, toHostId: f.toHostId, by,
          reason: proposed.reason || 'HOST_SWITCH', hostEpoch: ep.hostEpoch, nextEpoch: ep.hostEpoch,
        });
        if (abort) outbox.push(abort);
        return fail(proposed.code || 'INVALID_STATE', {
          reason: proposed.reason, detail: proposed.detail, outbox,
        });
      }
      return ok({op: 'host_propose', applied: true, switch: proposed.switch, outbox});
    }

    if (op === 'host_confirm') {
      if (res.dropped) return ok({...res, outbox});
      const f = res.frame;
      const confirmed = this.coordinator.confirmHostSwitch({participantId: f.participantId});
      if (!confirmed.ok) {
        ep.rollbackHostSwitch(f.switchId, confirmed.reason || 'HOST_SWITCH');
        return fail(confirmed.code || 'INVALID_STATE', {
          reason: confirmed.reason, detail: confirmed.detail, outbox,
        });
      }
      if (confirmed.ready) {
        const synced = this.syncEpoch();
        if (synced.ok && synced.outbox) outbox.push(...synced.outbox);
      }
      return ok({
        op: 'host_confirm', applied: true, confirmed: true, ready: confirmed.ready,
        fenced: !!confirmed.fenced, hostEpoch: this.coordinator.session.hostEpoch, outbox,
      });
    }

    if (op === 'host_abort') {
      if (res.dropped) return ok({...res, outbox});
      const f = res.frame;
      if (this.coordinator.session.lifecycle === 'SwitchingHost') {
        this.coordinator.rejectHostSwitch({participantId: f.by, reason: f.reason});
      }
      const synced = this.syncEpoch();
      if (synced.ok && synced.outbox) outbox.push(...synced.outbox);
      return ok({
        op: 'host_abort', applied: true, aborted: true,
        hostEpoch: this.coordinator.session.hostEpoch, outbox,
      });
    }

    if (op === 'accept') {
      const b = this.bindings.get(res.frame.grantId);
      if (!b || b.participantId !== peer || b.generation !== res.frame.generation ||
          b.slot !== res.frame.slot || b.type !== res.frame.type) {
        this.#abortEndpointGrant(outbox, 'SEQUENCE_ERROR');
        return fail('STALE_GENERATION', {detail: 'BINDING', outbox});
      }
      const authError = this.#gameAuthCheck(peer);
      if (authError) {
        this.#abortEndpointGrant(outbox, authError.reason || 'NOT_AUTHORIZED');
        this.#revokeCoordinator(b.grantId, b.generation, authError.reason || 'NOT_AUTHORIZED');
        this.bindings.delete(b.grantId);
        return {...authError, outbox};
      }
      const deferStart = !!(ctx && ctx.deferStart === true);
      const accepted = deferStart && typeof this.coordinator.prepareAcceptGrant === 'function'
        ? this.coordinator.prepareAcceptGrant({participantId: peer, grantId: b.grantId, generation: b.generation})
        : this.coordinator.acceptGrant({participantId: peer, grantId: b.grantId, generation: b.generation});
      if (!accepted.ok) {
        this.#abortEndpointGrant(outbox, accepted.reason || 'BACKEND_ERROR');
        this.bindings.delete(b.grantId);
        return fail(accepted.code || 'BACKEND_ERROR', {
          reason: accepted.reason, detail: accepted.detail, outbox,
        });
      }
      b.deviceId = accepted.device ? accepted.device.deviceId : null;
      b.backendHandle = accepted.device ? accepted.device.backendHandle : null;
      b.round = accepted.grant.round;
      const pendingStart = {
        grantId: accepted.grant.grantId, generation: accepted.grant.generation,
        round: accepted.grant.round, slot: accepted.grant.slot, type: accepted.grant.type,
      };
      // Async backend path (V2Runtime): hold start/beat until the real local
      // device exists, keeping the endpoint grant in "accepted" (no lease
      // deadline, no heartbeat needed) so a slow real create cannot expire it.
      if (ctx && ctx.deferStart === true) {
        return ok({op: 'accept', applied: true, grant: accepted.grant, device: accepted.device, pendingStart, outbox});
      }
      const started = this.#emitStartPair(outbox);
      if (!started.ok) return started;
      return ok({op: 'accept', applied: true, grant: accepted.grant, device: accepted.device, outbox});
    }

    if (op === 'resume') {
      const b = this.bindings.get(res.frame.grantId);
      if (!b || b.participantId !== peer || b.generation !== res.frame.generation) {
        this.#abortEndpointGrant(outbox, 'SEQUENCE_ERROR');
        return fail('STALE_GENERATION', {detail: 'BINDING', outbox});
      }
      const resumed = this.coordinator.resumeGrant({
        participantId: peer, grantId: b.grantId, generation: b.generation, round: res.frame.round,
      });
      if (!resumed.ok) {
        this.#abortEndpointGrant(outbox, resumed.reason || 'HEARTBEAT_TIMEOUT');
        this.bindings.delete(b.grantId);
        return fail(resumed.code || 'INVALID_STATE', {
          reason: resumed.reason, detail: resumed.detail, outbox,
        });
      }
      b.round = resumed.grant.round;
      if (resumed.device && resumed.device.deviceId) b.deviceId = resumed.device.deviceId;
      const start = ep.send('start', ep.currentScopeFields());
      if (!start.ok) {
        this.#abortEndpointGrant(outbox, start.reason || 'BACKPRESSURE');
        this.#revokeCoordinator(b.grantId, b.generation, start.reason || 'BACKPRESSURE');
        this.bindings.delete(b.grantId);
        return fail(start.code || 'CONFLICT', {reason: start.reason, detail: start.detail, outbox});
      }
      outbox.push(start.packet);
      this.metrics.outboxPackets += 1;
      const beat = ep.send('beat', ep.beatFields());
      this.#push(outbox, beat);
      return ok({op: 'resume', applied: true, grant: resumed.grant, device: resumed.device, outbox});
    }

    if (op === 'revoke' || op === 'stop') {
      const b = this.bindings.get(res.frame.grantId);
      if (!b || b.participantId !== peer || b.generation !== res.frame.generation) {
        return ok({op, applied: true, ended: true, outbox});
      }
      const revoked = this.coordinator.revokeGrant({
        grantId: b.grantId, generation: b.generation, actorId: peer, reason: res.frame.reason,
      });
      this.bindings.delete(b.grantId);
      return ok({op, applied: true, ended: true, result: revoked, outbox});
    }

    if (op === 'edge' || op === 'state' || op === 'quick') {
      if (!res.applied) {
        if (res.dropped) this.#countDrop(res.detail);
        if (res.ackSuggested) {
          const ack = ep.send('ack', ep.ackFields());
          this.#push(outbox, ack);
        }
        const {snapshot: _snapshot, ...safe} = res;
        return ok({...safe, outbox});
      }
      const b = this.bindings.get(res.frame.grantId);
      if (!b || b.participantId !== peer || b.generation !== res.frame.generation) {
        this.#abortEndpointGrant(outbox, 'SEQUENCE_ERROR');
        return fail('STALE_GENERATION', {detail: 'BINDING', outbox});
      }
      const authError = this.#gameAuthCheck(peer);
      if (authError) {
        this.#abortEndpointGrant(outbox, authError.reason || 'NOT_AUTHORIZED');
        this.#revokeCoordinator(b.grantId, b.generation, authError.reason || 'NOT_AUTHORIZED');
        this.bindings.delete(b.grantId);
        this.#countDrop(authError.detail || 'NOT_AUTHORIZED');
        return {...authError, outbox};
      }
      const startedAt = this.now();
      const applied = this.coordinator.applySnapshot({
        participantId: peer, epoch: ep.hostEpoch, grantId: b.grantId,
        generation: b.generation, round: res.frame.round, seq: res.frame.seq,
        snapshot: res.snapshot,
      });
      if (!applied.ok) {
        this.#abortEndpointGrant(outbox, applied.reason || 'BACKEND_ERROR');
        if (this.coordinator.grants && typeof this.coordinator.grants.get === 'function' &&
            this.coordinator.grants.get(b.grantId)) {
          this.#revokeCoordinator(b.grantId, b.generation, applied.reason || 'BACKEND_ERROR');
        }
        this.bindings.delete(b.grantId);
        this.#countDrop(applied.reason || 'BACKEND_ERROR');
        return fail(applied.code || 'BACKEND_ERROR', {
          reason: applied.reason, detail: applied.detail, outbox,
        });
      }
      this.#countReport(Math.max(0, this.now() - startedAt));
      const ack = ep.send('ack', ep.ackFields());
      this.#push(outbox, ack);
      return ok({
        op, applied: true, seq: res.frame.seq, edge: res.frame.edge, tick: res.frame.tick,
        grantId: b.grantId, generation: b.generation, round: res.frame.round,
        deviceId: b.deviceId, xinputIndex: applied.xinputIndex === undefined ? null : applied.xinputIndex,
        outbox,
      });
    }

    return ok({...res, outbox});
  }

  #emitStartPair(outbox) {
    const ep = this.endpoint;
    const scope = ep.currentScopeFields();
    const start = scope ? ep.send('start', scope)
      : fail('STALE_GENERATION', {detail: 'GRANT', reason: 'STALE_GENERATION'});
    if (!start.ok) {
      const reason = start.reason || 'BACKPRESSURE';
      if (scope) {
        this.#abortEndpointGrant(outbox, reason);
        this.#revokeCoordinator(scope.grantId, scope.generation, reason);
        this.bindings.delete(scope.grantId);
      }
      return fail(start.code || 'CONFLICT', {reason: start.reason, detail: start.detail, outbox});
    }
    outbox.push(start.packet);
    this.metrics.outboxPackets += 1;
    const beat = ep.send('beat', ep.beatFields());
    this.#push(outbox, beat);
    return ok({outbox});
  }

  // Completes a deferred accept once the backend create succeeded. Refuses
  // (without touching the transport) when the grant was revoked/stopped or
  // fenced while the device was being created.
  startAccepted(pending = {}) {
    const outbox = [];
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox});
    const grantId = pending && pending.grantId;
    const generation = pending && pending.generation;
    const b = this.bindings.get(grantId);
    const g = this.endpoint.grant;
    if (!b || !g || b.generation !== generation || g.grantId !== grantId || g.generation !== generation) {
      return fail('STALE_GENERATION', {detail: 'GRANT', reason: 'STALE_GENERATION', outbox});
    }
    if (g.state !== 'accepted') {
      return fail('INVALID_STATE', {
        detail: 'GRANT_STATE', ...(g.staleReason ? {reason: g.staleReason} : {}), outbox,
      });
    }
    try {
      const coord = this.coordinator.grants && typeof this.coordinator.grants.get === 'function'
        ? this.coordinator.grants.get(grantId) : null;
      if (!coord || coord.generation !== generation || coord.state !== 'Accepted') {
        return fail('STALE_GENERATION', {detail: 'COORDINATOR_GRANT', reason: 'STALE_GENERATION', outbox});
      }
    } catch {
      return fail('BACKEND_ERROR', {detail: 'COORDINATOR_GRANT', outbox});
    }
    // Start the lease only now that the real device exists: device becomes
    // ConnectedActive (fresh leaseDeadline) and grant becomes Active.
    let activated = null;
    try {
      activated = typeof this.coordinator.activateAcceptedGrant === 'function'
        ? this.coordinator.activateAcceptedGrant({participantId: b.participantId, grantId, generation})
        : fail('UNSUPPORTED', {detail: 'ACTIVATE'});
    } catch {
      activated = fail('BACKEND_ERROR', {detail: 'ACTIVATE'});
    }
    if (!activated || !activated.ok) {
      const why = (activated && activated.reason) || 'BACKEND_ERROR';
      this.#abortEndpointGrant(outbox, why);
      this.bindings.delete(grantId);
      return fail((activated && activated.code) || 'BACKEND_ERROR', {
        reason: why, detail: (activated && activated.detail) || 'ACTIVATE', outbox,
      });
    }
    const started = this.#emitStartPair(outbox);
    if (!started.ok) return started;
    return ok({started: true, grant: this.endpoint.grantSummary(), outbox});
  }

  heartbeat() {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED'});
    const fields = this.endpoint.beatFields();
    if (!fields) return fail('INVALID_STATE', {detail: 'NO_GRANT'});
    const sent = this.endpoint.send('beat', fields);
    if (!sent.ok) return sent;
    return ok({tick: sent.frame.tick, outbox: [sent.packet]});
  }

  #pauseInternal(reason = 'USER_REVOKE') {
    const outbox = [];
    const live = this.#activeBinding();
    if (!live) return fail('STALE_GENERATION', {detail: 'GRANT', outbox});
    const {grant: g, binding: b} = live;
    const norm = safeReason(reason, 'USER_REVOKE');
    const paused = this.coordinator.pauseGrant({
      grantId: b.grantId, generation: b.generation, actorId: this.#hostId(), reason: norm,
    });
    if (!paused.ok) {
      this.#abortEndpointGrant(outbox, paused.reason || norm);
      this.bindings.delete(b.grantId);
      return fail(paused.code || 'INVALID_STATE', {
        reason: paused.reason, detail: paused.detail, outbox,
      });
    }
    b.round = paused.grant.round;
    const scope = this.endpoint.currentScopeFields();
    const sent = this.endpoint.send('pause', {...scope, round: paused.grant.round, reason: paused.grant.pauseReason || norm});
    if (!sent.ok) {
      this.endpoint.forceEnd(sent.reason || norm);
      this.bindings.delete(b.grantId);
      return fail(sent.code || 'CONFLICT', {reason: sent.reason, detail: sent.detail, outbox});
    }
    outbox.push(sent.packet);
    this.metrics.outboxPackets += 1;
    return ok({paused: true, grant: paused.grant, device: paused.device, outbox});
  }

  pause({reason = 'USER_REVOKE'} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    return this.#pauseInternal(reason);
  }

  #endByHost(op, reason) {
    const outbox = [];
    const live = this.#activeBinding();
    if (!live) return fail('STALE_GENERATION', {detail: 'GRANT', outbox});
    const {grant: g, binding: b} = live;
    const norm = safeReason(reason, 'USER_REVOKE');
    const revoked = this.coordinator.revokeGrant({
      grantId: b.grantId, generation: b.generation, actorId: this.#hostId(), reason: norm,
    });
    this.bindings.delete(b.grantId);
    const scope = this.endpoint.currentScopeFields();
    const sent = this.endpoint.send(op, {...scope, round: g.round, reason: norm});
    if (!sent.ok) this.endpoint.forceEnd(norm);
    else {
      outbox.push(sent.packet);
      this.metrics.outboxPackets += 1;
    }
    if (revoked.ok) return ok({ended: revoked.ended, outbox});
    return fail(revoked.code || 'INVALID_STATE', {reason: revoked.reason, detail: revoked.detail, outbox});
  }

  revoke({reason = 'USER_REVOKE'} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    return this.#endByHost('revoke', reason);
  }

  stop({reason = 'USER_REVOKE'} = {}) {
    if (this.closed) return fail('INVALID_STATE', {detail: 'CLOSED', outbox: []});
    return this.#endByHost('stop', reason);
  }

  close({reason = 'SESSION_CLOSED'} = {}) {
    const outbox = [];
    const norm = safeReason(reason, 'SESSION_CLOSED');
    const closed = this.coordinator.closeSession();
    this.closed = true;
    this.bindings.clear();
    if (this.endpoint.binding && !this.endpoint.closed) {
      const sent = this.endpoint.send('close', {reason: norm});
      if (this.#push(outbox, sent)) {
        // endpoint.send('close') already закрыл endpoint
      } else {
        this.endpoint.closed = true;
      }
    } else {
      this.endpoint.closed = true;
    }
    return ok({closed: closed.ok !== false, result: closed, outbox});
  }

  // Новая аутентификация/привязка после ICE reconnect/route replace. Старые
  // права нейтрализуются (pause→neutral→revoke), устройство/сессия сохраняются;
  // для нового ввода нужны hello + новый offer/accept/grant.
  rebindRoute({peerId, routeKey, channelId} = {}) {
    const live = this.#activeBinding();
    const auth = this.endpoint.authenticate({peerId, routeKey, channelId});
    if (!auth.ok) return auth;
    const outbox = [];
    let neutralized = false;
    if (auth.replaced || auth.fenced) {
      if (live) {
        const {grant: g, binding: b} = live;
        const fence = this.#neutralizeForFence(b, 'ROUTE_REPLACED');
        neutralized = fence.neutralized;
        void g;
      }
      this.bindings.clear();
      this.emit('transport.bridge.route_replaced', {
        sessionId: this.sessionId, hostEpoch: this.endpoint.hostEpoch,
        reason: 'ROUTE_REPLACED', neutralized,
      });
    }
    return ok({
      replaced: auth.replaced, fenced: auth.fenced, neutralized,
      negotiated: this.endpoint.negotiated, outbox,
    });
  }

  disconnect(reason = 'ICE_DISCONNECTED') {
    const norm = normalizeReason(reason);
    const live = this.#activeBinding();
    const res = this.endpoint.disconnect(norm);
    let neutralized = false;
    if (live) {
      const fence = this.#neutralizeForFence(live.binding, norm);
      neutralized = fence.neutralized;
    }
    this.bindings.clear();
    this.emit('transport.bridge.disconnected', {
      sessionId: this.sessionId, hostEpoch: this.endpoint.hostEpoch,
      reason: norm, neutralized,
    });
    return ok({fenced: res.fenced, neutralized, reason: norm, outbox: []});
  }

  poll() {
    if (this.closed) return ok({closed: true, outbox: [], report: null, metrics: null});
    const outbox = [];
    const epochSync = this.syncEpoch();
    if (epochSync.ok && epochSync.outbox) outbox.push(...epochSync.outbox);
    const now = this.now();
    const epPoll = this.endpoint.poll();
    let watchdog = null;
    if (epPoll.ok && epPoll.expired) {
      watchdog = {...epPoll};
      if (epPoll.op === 'input-lease') {
        const g = this.endpoint.grant;
        const b = g ? this.bindings.get(g.grantId) : null;
        if (g && b) {
          const paused = this.coordinator.pauseGrant({
            grantId: b.grantId, generation: b.generation, actorId: this.#hostId(),
            reason: 'HEARTBEAT_TIMEOUT',
          });
          if (paused.ok) {
            b.round = paused.grant.round;
            const scope = this.endpoint.currentScopeFields();
            const sent = this.endpoint.send('pause', {
              ...scope, round: paused.grant.round, reason: 'HEARTBEAT_TIMEOUT',
            });
            if (this.#push(outbox, sent)) {
              watchdog.action = 'paused';
            } else {
              this.endpoint.forceEnd('HEARTBEAT_TIMEOUT');
              this.bindings.delete(b.grantId);
              watchdog.action = 'fence-failed';
            }
          } else {
            watchdog.action = 'coordinator-expired';
          }
        }
      } else if (epPoll.op === 'host-switch') {
        watchdog.action = 'host-switch-expired';
      } else {
        watchdog.action = 'offer-expired';
      }
    }
    const report = this.coordinator.poll();
    if (report && report.sessionAborted) {
      const sw = this.coordinator.session.lastSwitch;
      const oldEpoch = this.endpoint.hostEpoch;
      const synced = this.syncEpoch();
      if (synced.ok && synced.outbox) outbox.push(...synced.outbox);
      if (sw && sw.switchId) {
        const nextEpoch = this.coordinator.session.hostEpoch;
        const packet = this.#hostSwitchAbortRaw({
          switchId: sw.switchId, fromHostId: sw.fromHostId, toHostId: sw.toHostId,
          by: sw.fromHostId,
          reason: this.coordinator.session.pauseReason || sw.reason || 'HOST_SWITCH',
          hostEpoch: oldEpoch, nextEpoch,
        });
        if (packet) outbox.push(packet);
      }
      const epSw = this.endpoint.hostSwitch;
      if (sw && epSw && epSw.id === sw.switchId) {
        epSw.phase = 'aborted';
        epSw.abortReason = sw.reason || 'HOST_SWITCH';
      }
    }
    const ended = report && Array.isArray(report.grants) ? report.grants : [];
    for (const item of ended) {
      if (!item || !item.grantId) continue;
      const b = this.bindings.get(item.grantId);
      if (!b) continue;
      this.bindings.delete(item.grantId);
      const g = this.endpoint.grant;
      if (g && g.grantId === item.grantId && !['ended', 'fenced'].includes(g.state)) {
        const reason = safeReason(item.reason, 'HEARTBEAT_TIMEOUT');
        const scope = this.endpoint.currentScopeFields();
        const sent = this.endpoint.send('stop', {...scope, reason});
        if (!this.#push(outbox, sent)) this.endpoint.forceEnd(reason);
      }
    }
    // Координатор мог завершить grant внутри pause/accept и не вернуть его в
    // report.grants: сверяем оставшиеся bindings с живыми grant-ами.
    for (const [grantId] of [...this.bindings]) {
      const live = typeof this.coordinator.grants?.get === 'function'
        ? this.coordinator.grants.get(grantId) : null;
      if (live) continue;
      this.bindings.delete(grantId);
      const g = this.endpoint.grant;
      if (g && g.grantId === grantId && !['ended', 'fenced'].includes(g.state)) {
        const hist = typeof this.coordinator.grants?.ended === 'function'
          ? this.coordinator.grants.ended(grantId) : null;
        const reason = safeReason(hist && hist.reason, 'HEARTBEAT_TIMEOUT');
        const scope = this.endpoint.currentScopeFields();
        const sent = this.endpoint.send('stop', {...scope, reason});
        if (!this.#push(outbox, sent)) this.endpoint.forceEnd(reason);
      }
    }
    let metrics = null;
    if (now - this.metrics.since >= this.metricsIntervalMs) metrics = this.#flushMetrics(now);
    return ok({expired: !!(watchdog && watchdog.expired), watchdog, report, metrics, outbox});
  }

  metricsSummary() {
    return {
      totalApplied: this.metrics.totalApplied, totalDropped: this.metrics.totalDropped,
      totalMetrics: this.metrics.totalMetrics, outboxPackets: this.metrics.outboxPackets,
      queueDepth: this.endpoint.queueDepth(), peakQueue: this.endpoint.peakQueue,
      endpoint: this.endpoint.stats(),
    };
  }

  snapshot() {
    const g = this.endpoint.grant;
    return {
      sessionId: this.sessionId, hostEpoch: this.endpoint.hostEpoch,
      sessionLifecycle: this.coordinator.session.lifecycle,
      negotiated: this.endpoint.negotiated,
      binding: this.endpoint.binding ? {...this.endpoint.binding} : null,
      grant: this.endpoint.grantSummary(),
      activeBinding: g && this.bindings.has(g.grantId) ? {...this.bindings.get(g.grantId)} : null,
      metrics: this.metricsSummary(),
      closed: this.closed,
    };
  }
}

// ---------------------------------------------------------------------------
// RP-05 — транспортный auth-endpoint игры. Оборачивает GameHostDirectory и
// привязывает аутентифицированные TransportV2Endpoint/peer/route/channel +
// device/identity к текущему hostEpoch. Старые маршруты после смены epoch
// требуют новой привязки; управление не адресуется произвольному peer.
// ---------------------------------------------------------------------------
class GameHostAuth {
  constructor({sessionId, hostEpoch = 0, now = defaultNow, onEvent = null} = {}) {
    this.directory = new GameHostDirectory({sessionId, hostEpoch, now, onEvent});
  }

  get sessionId() { return this.directory.sessionId; }
  get hostId() { return this.directory.hostId; }
  get hostEpoch() { return this.directory.hostEpoch; }

  syncSession(source) {
    return this.directory.syncSession(source);
  }

  bindParticipant({participantId, peerId, routeKey, channelId, deviceId, identityId, epoch, relay = false, via = null} = {}) {
    return this.directory.registerRoute({
      participantId, peerId, routeKey, channelId, deviceId, identityId,
      epoch, relay, via,
    });
  }

  bindEndpoint(participantId, endpoint, {deviceId, identityId, relay = false, via = null} = {}) {
    if (!endpoint || !endpoint.binding || !endpoint.connected) {
      return fail('NOT_AUTHORIZED', {detail: 'BINDING'});
    }
    const binding = endpoint.binding;
    return this.bindParticipant({
      participantId, peerId: binding.peerId, routeKey: binding.routeKey,
      channelId: binding.channelId, deviceId, identityId,
      epoch: endpoint.hostEpoch, relay, via,
    });
  }

  authorizeRoute(request = {}) {
    return authorizeGameRoute(this.directory, request);
  }

  authorizeEndpoint(participantId, endpoint, extra = {}) {
    if (!endpoint || !endpoint.binding || !endpoint.connected) {
      return fail('NOT_AUTHORIZED', {detail: 'BINDING'});
    }
    const binding = endpoint.binding;
    return this.authorizeRoute({
      fromParticipantId: participantId, toParticipantId: this.hostId,
      peerId: binding.peerId, routeKey: binding.routeKey, channelId: binding.channelId,
      deviceId: extra.deviceId, identityId: extra.identityId,
      epoch: endpoint.hostEpoch, sessionId: endpoint.sessionId,
      relay: extra.relay === true, via: extra.via,
    });
  }

  revokeRoute(participantId, reason = 'ICE_DISCONNECTED') {
    return this.directory.revokeRoute(participantId, reason);
  }

  revokeAll(reason = 'HOST_SWITCH') {
    return this.directory.revokeAll(reason);
  }

  roleOf(participantId) {
    return this.directory.roleOf(participantId);
  }

  snapshot() {
    return this.directory.snapshot();
  }
}

module.exports = {
  PROTOCOL_VERSION, MIN_SUPPORTED_VERSION, SUPPORTED_VERSIONS,
  MAX_FRAME_BYTES, MAX_CONTROL_BYTES, MAX_EPOCH, MAX_SEQ, MAX_EDGE, MAX_TICK, MAX_SLOT,
  MAX_SNAPSHOT_BYTES, RELIABLE_LANE, SNAPSHOT_LANE,
  RELIABLE_OPS, SNAPSHOT_OPS, HOST_SWITCH_OPS, OP_KEYS, WIRE_ID_RE, DEVICE_TYPES,
  DEFAULT_LEASE_MS, DEFAULT_OFFER_TTL_MS, DEFAULT_HEARTBEAT_MS,
  DEFAULT_RATE_PER_SEC, DEFAULT_RATE_BURST, DEFAULT_MAX_PENDING_EDGES,
  DEFAULT_REPAIR_AFTER_MS, DEFAULT_REPAIR_RETRY_MS, DEFAULT_REPAIR_WINDOW_MS, DEFAULT_MAX_REPAIR_TRIES,
  DEFAULT_METRICS_INTERVAL_MS, DEFAULT_MAX_RATE_VIOLATIONS, DEFAULT_SWITCH_TIMEOUT_MS,
  wireId, edgeSignature, neutralSignature, negotiateVersion,
  validateV2Frame, decodeV2, encodeV2, TransportV2Endpoint, TransportV2Host, GameHostAuth,
};
