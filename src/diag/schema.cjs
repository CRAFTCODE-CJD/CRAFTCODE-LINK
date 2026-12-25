'use strict';

// Allowlisted diagnostics contract (schemaVersion 1).
// This module is the single source of truth for what a diagnostics event may
// contain. Validation is schema-first: unknown events, unknown fields and
// values of a wrong type/range are rejected before anything is written.
// Nothing here may accept free-form user text, paths, addresses, payloads,
// key codes, button masks or raw HID/input reports.

const SCHEMA_VERSION = 1;

const CATEGORIES = Object.freeze([
  'app', 'ui', 'auth/room', 'network', 'voice/audio', 'stream/video',
  'play/session', 'play/input', 'play/backend', 'chat/files', 'game-lan',
  'library', 'storage/update', 'resources',
]);
const CATEGORY_SET = new Set(CATEGORIES);

const SEVERITIES = Object.freeze(['debug', 'info', 'warn', 'error']);
const SEVERITY_SET = new Set(SEVERITIES);

const REASON_CODES = Object.freeze([
  'USER_REVOKE', 'EMERGENCY_STOP', 'TURN_EXPIRED', 'OFFER_EXPIRED',
  'HOST_FOCUS_LOST', 'GUEST_FOCUS_LOST', 'VIDEO_UNAVAILABLE', 'TARGET_CHANGED',
  'TARGET_INVALID', 'INPUT_DEVICE_DISCONNECTED', 'BACKEND_ERROR', 'BACKPRESSURE',
  'RATE_LIMIT', 'SEQUENCE_ERROR', 'HEARTBEAT_TIMEOUT', 'ICE_DISCONNECTED',
  'ROUTE_REPLACED', 'STALE_GENERATION', 'HOST_SWITCH', 'SESSION_CLOSED', 'UNKNOWN',
  // HIDMaestro / DeviceHost lifecycle (handoff 06, revision 3).
  'DRIVER_NOT_INSTALLED', 'DRIVER_SIGNATURE_INVALID', 'DRIVER_INSTALL_DECLINED',
  'DRIVER_INCOMPATIBLE', 'NO_XINPUT_SLOT', 'DEVICE_HOST_EXIT',
  'DEVICE_LEASE_EXPIRED', 'DEVICE_NEUTRAL_TIMEOUT', 'IPC_DENIED',
  'DEVICE_CREATE_FAILED', 'DEVICE_PROFILE_UNSUPPORTED', 'DRIVER_SHARED_COMPONENT_KEPT',
  'ELEVATION_REQUIRED',
]);
const REASON_SET = new Set(REASON_CODES);

// Events that must always carry an explicit causal reasonCode.
const REASON_REQUIRED_EVENTS = new Set([
  'play.grant.transition', 'play.device.neutralized',
  'play.backend.install.transition', 'play.device.watchdog', 'play.device.host.exit',
]);

const MARKER_KINDS = Object.freeze([
  'INPUT_STOPPED', 'SCREEN_FROZEN', 'AUDIO_ISSUE', 'CONNECTION_ISSUE', 'OTHER',
]);
const MARKER_KIND_SET = new Set(MARKER_KINDS);

const LIMITS = Object.freeze({
  maxSessionBytes: 100 * 1024 * 1024,
  segmentBytes: 10 * 1024 * 1024,
  queueEvents: 4096,
  metricsIntervalMs: 1000,
  maxEventBytes: 2048,
  maxReportBytes: 128 * 1024 * 1024,
  retentionDays: 7,
  maxCompletedSessions: 10,
  maxNoteLength: 200,
});

// Small schema DSL. Every helper returns a plain descriptor that is checked by
// validateField(). No dynamic code, no coercion of arbitrary values.
const int = (min, max) => ({ type: 'integer', min, max });
const num = (min, max) => ({ type: 'number', min, max });
const bool = () => ({ type: 'boolean' });
const oneOf = (...values) => ({ type: 'enum', values: Object.freeze(values) });
const text = (maxLength, pattern) => ({ type: 'string', maxLength, pattern });
const ref = kind => ({ type: 'reference', kind, pattern: new RegExp(`^${kind}-[0-9a-f]{12}$`) });

const GAME_STATES = ['idle', 'preparing', 'active', 'switching_host', 'closing', 'closed'];
const GRANT_STATES = ['none', 'offered', 'accepted', 'active', 'paused', 'revoked', 'expired'];
const TURN_STATES = ['none', 'assigned', 'running', 'expired', 'returned'];
const ROLES = ['host', 'guest', 'internet', 'none'];
const DEVICE_TYPES = ['gamepad', 'keyboard', 'mouse', 'keyboardMouse', 'unknown'];
const BACKENDS = ['system', 'mock', 'none'];
// Typed enums for the HIDMaestro backend contract (never free-form strings).
const DEVICE_BACKENDS = ['umdf2', 'hidmaestro', 'system', 'mock', 'none'];
const DEVICE_PROFILES = ['xbox-360-wired', 'keyboard', 'relative-mouse', 'absolute-mouse', 'unknown'];
const PROBE_BACKENDS = ['hidmaestro', 'mock', 'none'];
const PROBE_STATUSES = ['ready', 'needs_install', 'incompatible', 'unavailable', 'unknown'];
const SIGNATURE_STATUSES = ['not_checked', 'valid', 'invalid', 'untrusted', 'trusted', 'unknown'];
const INSTALL_STATES = [
  'idle', 'needs_install', 'awaiting_consent', 'installing', 'installed',
  'needs_reboot', 'cancelled', 'failed', 'unavailable', 'rollback',
];
const HOST_EXIT_KINDS = ['clean', 'unexpected', 'crashed', 'killed', 'timeout', 'unknown'];
const SAFETY_DISPOSITIONS = ['no_devices', 'pending_observation', 'neutralized', 'neutral_failed', 'unknown'];
const ROUTE_KINDS = ['direct', 'relay', 'lan', 'none'];
const MODES = ['pad', 'pointer', 'actions', 'both', 'keyboard', 'mouse', 'none'];
const CODE = text(32, /^[A-Z0-9_]{1,32}$/);
const VERSION = text(32, /^\d{1,4}(?:\.\d{1,4}){1,3}$/);

function event(category, fields, required, severity = 'info') {
  return Object.freeze({ category, fields: Object.freeze(fields), required: Object.freeze(required), severity });
}

const EVENTS = Object.freeze({
  // Application lifecycle and diagnostics itself.
  'diagnostics.started': event('app', {
    recordingMode: oneOf('extended'), maxBytes: int(1024, 1024 ** 4),
    retentionDays: int(1, 365), categoryCount: int(1, 64),
  }, ['recordingMode', 'maxBytes']),
  'diagnostics.stopped': event('app', {
    durationMs: int(0, 30 * 24 * 3600 * 1000), droppedEventCount: int(0, 2 ** 31 - 1),
    complete: bool(), stopReason: oneOf('user', 'shutdown', 'size_limit', 'write_error', 'recovered'),
  }, ['durationMs', 'droppedEventCount', 'complete', 'stopReason']),
  'diagnostics.marker': event('ui', {
    markerKind: oneOf(...MARKER_KINDS), noteIncluded: bool(),
  }, ['markerKind']),
  'diagnostics.recovered': event('app', {
    complete: bool(), files: int(0, 100000), droppedEventCount: int(0, 2 ** 31 - 1),
  }, ['complete', 'files']),
  'diagnostics.exported': event('app', {
    result: oneOf('ok', 'partial'), files: int(0, 100000), bytes: int(0, 1024 ** 4),
  }, ['result', 'files', 'bytes']),
  'diagnostics.error': event('app', {
    component: oneOf('manager', 'writer', 'archive', 'retention', 'ipc', 'export'),
    code: CODE, recoverable: bool(),
  }, ['component', 'code', 'recoverable'], 'error'),
  'diagnostics.deleted': event('app', {
    sessions: int(0, 100000), reports: int(0, 100000), bytes: int(0, 1024 ** 5),
  }, ['sessions', 'reports', 'bytes']),
  'app.started': event('app', {
    version: VERSION, platform: oneOf('win32', 'linux', 'darwin'),
    arch: oneOf('x64', 'arm64', 'ia32', 'arm'), osBuild: int(0, 999999),
    electronMajor: int(0, 999), nodeMajor: int(0, 999),
  }, ['version', 'platform', 'arch']),
  'app.stopping': event('app', {
    reason: oneOf('quit', 'update', 'reload'), durationMs: int(0, 30 * 24 * 3600 * 1000),
  }, ['reason']),
  'ui.action': event('ui', {
    action: oneOf('diagnostics.start', 'diagnostics.stop', 'diagnostics.marker',
      'diagnostics.export', 'diagnostics.open_folder', 'diagnostics.delete', 'diagnostics.recover'),
    result: oneOf('ok', 'error', 'denied', 'cancelled'),
  }, ['action', 'result']),

  // Room/voice/network — counts and states only, never identities or addresses.
  'room.state': event('auth/room', {
    state: oneOf('opened', 'joined', 'closed'), role: oneOf(...ROLES), peers: int(0, 64),
  }, ['state', 'role']),
  'room.peer.metrics': event('auth/room', {
    peers: int(0, 64), connected: int(0, 64),
  }, ['peers', 'connected']),
  'network.route.transition': event('network', {
    from: oneOf('direct', 'relay', 'recovering', 'disconnected', 'standby', 'none'),
    to: oneOf('direct', 'relay', 'recovering', 'disconnected', 'standby', 'none'),
    routeKind: oneOf(...ROUTE_KINDS),
  }, ['from', 'to', 'routeKind']),
  'network.ice.metrics': event('network', {
    intervalMs: int(100, 600000), state: oneOf('new', 'connecting', 'connected', 'disconnected', 'failed', 'closed'),
    routeKind: oneOf(...ROUTE_KINDS), rttMs: num(0, 600000), reconnects: int(0, 1000000),
    candidateCount: int(0, 1024), iceErrors: int(0, 1000000),
  }, ['intervalMs', 'state']),
  'audio.state': event('voice/audio', {
    direction: oneOf('input', 'output', 'system'),
    state: oneOf('started', 'stopped', 'muted', 'unmuted', 'failed', 'paused', 'resumed'),
    devices: int(0, 64),
  }, ['direction', 'state']),
  'audio.metrics': event('voice/audio', {
    intervalMs: int(100, 600000), underruns: int(0, 2 ** 31 - 1), droppedMs: num(0, 600000),
    sampleRate: int(8000, 384000),
  }, ['intervalMs', 'underruns']),
  'stream.state': event('stream/video', {
    sourceKind: oneOf('window', 'screen', 'camera', 'game', 'none'),
    state: oneOf('selecting', 'starting', 'live', 'paused', 'stopped', 'failed'),
  }, ['sourceKind', 'state']),
  // Display-media selection/capture attempts with the original constraints,
  // sourceId and Chromium/Electron error (bounded, no titles or paths). The
  // envelope carries the active diagnostics correlationId.
  'stream.capture': event('stream/video', {
    sourceKind: oneOf('window', 'screen', 'camera', 'game', 'none'),
    stage: oneOf('select', 'wgc', 'display-media', 'fallback', 'handler', 'commit'),
    result: oneOf('ok', 'fallback', 'failed'),
    errorName: oneOf('none', 'AbortError', 'NotAllowedError', 'NotReadableError', 'OverconstrainedError', 'NotSupportedError', 'TypeError', 'InvalidCaptureConstraints', 'Unknown'),
    handlerReason: oneOf('none', 'ok', 'untrusted_frame', 'not_requested', 'no_selection', 'expired', 'source_missing', 'owner_mismatch', 'owner_unverified', 'state_changed', 'exception'),
    error: text(120, /^[A-Za-z0-9 _.:()\-]{0,120}$/),
    constraints: text(240, /^[A-Za-z0-9_{}":,.\-\[\]\/ ]{0,240}$/),
    sourceId: text(96, /^(?:none|(?:window|screen):[A-Za-z0-9_:.\-]{1,80})$/),
    width: int(0, 16384), height: int(0, 16384), fps: int(0, 240), together: bool(),
  }, ['sourceKind', 'stage', 'result']),
  'stream.metrics': event('stream/video', {
    intervalMs: int(100, 600000), fps: num(0, 1000), bitrateKbps: num(0, 1000000),
    droppedFrames: int(0, 2 ** 31 - 1), width: int(0, 16384), height: int(0, 16384),
  }, ['intervalMs']),

  // Remote Play state machines with explicit causal reason codes.
  'play.session.transition': event('play/session', {
    from: oneOf(...GAME_STATES), to: oneOf(...GAME_STATES), hostEpoch: int(0, 1000000000),
  }, ['from', 'to']),
  'play.grant.transition': event('play/session', {
    from: oneOf(...GRANT_STATES), to: oneOf(...GRANT_STATES), mode: oneOf(...MODES), slot: int(0, 8),
  }, ['from', 'to']),
  'play.turn.transition': event('play/session', {
    from: oneOf(...TURN_STATES), to: oneOf(...TURN_STATES), slot: int(0, 8),
  }, ['from', 'to']),
  'play.host.transition': event('play/session', {
    fromRole: oneOf('host', 'guest', 'none'), toRole: oneOf('host', 'guest', 'none'),
    hostEpoch: int(0, 1000000000), result: oneOf('proposed', 'confirmed', 'cancelled', 'failed'),
  }, ['fromRole', 'toRole', 'result']),
  'play.input.metrics': event('play/input', {
    intervalMs: int(100, 600000), reportCount: int(0, 2 ** 31 - 1), droppedCount: int(0, 2 ** 31 - 1),
    sequenceGapCount: int(0, 2 ** 31 - 1), queueDepth: int(0, 1000000),
    applyP95Ms: num(0, 600000), sampleCount: int(0, 2 ** 31 - 1), mode: oneOf(...MODES),
  }, ['intervalMs', 'reportCount', 'droppedCount', 'sequenceGapCount', 'queueDepth']),
  'play.input.device': event('play/input', {
    deviceType: oneOf(...DEVICE_TYPES),
    action: oneOf('connected', 'disconnected', 'profile_changed'), mode: oneOf(...MODES),
  }, ['deviceType', 'action']),
  'play.device.created': event('play/backend', {
    deviceType: oneOf(...DEVICE_TYPES), deviceRef: ref('dev'),
    // `slot` is kept for existing callers; new HIDMaestro emitters use
    // `logicalSlot` (validated below: at least one of the two is required).
    slot: int(0, 8), logicalSlot: int(0, 8), xinputIndex: int(0, 3),
    backend: oneOf(...DEVICE_BACKENDS), profile: oneOf(...DEVICE_PROFILES),
    generation: int(0, 1000000000),
  }, ['deviceType', 'deviceRef', 'backend']),
  'play.device.neutralized': event('play/backend', {
    deviceType: oneOf(...DEVICE_TYPES), deviceRef: ref('dev'), slot: int(0, 8), success: bool(),
    durationMs: num(0, 3600000), generation: int(0, 1000000000),
  }, ['deviceType', 'deviceRef', 'slot', 'success']),
  'play.device.destroyed': event('play/backend', {
    deviceType: oneOf(...DEVICE_TYPES), deviceRef: ref('dev'), slot: int(0, 8),
  }, ['deviceType', 'deviceRef', 'slot']),
  'play.backend.health': event('play/backend', {
    backend: oneOf(...BACKENDS), state: oneOf('ok', 'starting', 'degraded', 'failed', 'unavailable'),
    helperExitCode: int(-1000000, 1000000),
  }, ['backend', 'state']),
  // Read-only backend probe: never creates HMContext, installs or elevates.
  'play.backend.probe': event('play/backend', {
    backend: oneOf(...PROBE_BACKENDS), version: VERSION, arch: oneOf('x64', 'arm64'),
    status: oneOf(...PROBE_STATUSES), signatureStatus: oneOf(...SIGNATURE_STATUSES),
    availableSlots: int(0, 4),
  }, ['backend', 'version', 'arch', 'status', 'signatureStatus', 'availableSlots']),
  // Explicit-consent driver install phases; `changedMachine` records whether
  // the transition actually touched the machine (false for refusal/probe).
  'play.backend.install.transition': event('play/backend', {
    from: oneOf(...INSTALL_STATES), to: oneOf(...INSTALL_STATES), changedMachine: bool(),
  }, ['from', 'to', 'changedMachine']),
  // Lease watchdog: `neutralObserved` separates request ACK from actual
  // neutral observation; a missing ACK is a separate fault, not "safe".
  'play.device.watchdog': event('play/backend', {
    deviceRef: ref('dev'), generation: int(0, 1000000000),
    elapsedMs: int(0, 24 * 3600 * 1000), neutralObserved: bool(),
  }, ['deviceRef', 'generation', 'elapsedMs', 'neutralObserved']),
  // DeviceHost process exit and the resulting safety disposition.
  'play.device.host.exit': event('play/backend', {
    exitKind: oneOf(...HOST_EXIT_KINDS), ownedDevices: int(0, 64),
    safetyDisposition: oneOf(...SAFETY_DISPOSITIONS),
  }, ['exitKind', 'ownedDevices', 'safetyDisposition']),

  // Remaining product subsystems: operation + result counters only.
  'files.transfer': event('chat/files', {
    direction: oneOf('send', 'receive'), result: oneOf('ok', 'cancelled', 'failed'),
    bytes: int(0, 10 ** 12), retries: int(0, 100000),
  }, ['direction', 'result']),
  'chat.state': event('chat/files', {
    state: oneOf('connected', 'disconnected', 'reconnecting'),
  }, ['state']),
  'game-lan.state': event('game-lan', {
    state: oneOf('off', 'starting', 'active', 'stopped', 'failed'), peers: int(0, 64), adapterPresent: bool(),
  }, ['state']),
  'game-lan.error': event('game-lan', { code: CODE }, ['code']),
  'library.operation': event('library', {
    op: oneOf('install', 'update', 'verify', 'remove', 'import', 'export'),
    result: oneOf('ok', 'failed', 'cancelled'),
  }, ['op', 'result']),
  'storage.operation': event('storage/update', {
    operation: oneOf('write', 'move', 'clear_cache', 'delete'),
    result: oneOf('ok', 'failed', 'cancelled'), freeMb: int(0, 10000000), code: CODE,
  }, ['operation', 'result']),
  'update.state': event('storage/update', {
    state: oneOf('idle', 'checking', 'available', 'downloading', 'ready', 'installing', 'failed'), version: VERSION,
  }, ['state']),
  'resources.metrics': event('resources', {
    intervalMs: int(500, 600000), cpuPct: num(0, 100), memoryMb: num(0, 1048576),
    queueLagMs: num(0, 600000), gpuPct: num(0, 100), sampleCount: int(0, 1000000),
  }, ['intervalMs']),
  'ui.responsiveness': event('resources', {
    intervalMs: int(100, 600000), maxLagMs: num(0, 600000), samples: int(0, 1000000),
  }, ['intervalMs', 'maxLagMs']),
});

const ENVELOPE_OPTIONAL = Object.freeze({
  correlationId: text(32, /^[a-f0-9]{16,32}$/),
  causalEventId: text(36, /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/),
  reasonCode: oneOf(...REASON_CODES),
  gameSessionRef: ref('sess'),
  grantRef: ref('grant'),
  hostEpoch: int(0, 1000000000),
});
const ENVELOPE_OPTIONAL_KEYS = new Set(Object.keys(ENVELOPE_OPTIONAL));

const FORBIDDEN_FIELD_CLASSES = Object.freeze([
  'credentials', 'tokens', 'privateKeys', 'rawInput', 'keyCodes', 'buttonMasks',
  'mouseCoordinates', 'HIDReports', 'rawNetworkPayload', 'IP', 'MAC', 'SDP',
  'ICECandidates', 'chatContent', 'fileContent', 'personalPaths', 'windowTitles',
  'rawCrashDumps', 'audio', 'video', 'images',
]);

function validField(descriptor, value) {
  switch (descriptor.type) {
    case 'integer':
      return Number.isSafeInteger(value) && value >= descriptor.min && value <= descriptor.max;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value) && value >= descriptor.min && value <= descriptor.max;
    case 'boolean':
      return typeof value === 'boolean';
    case 'enum':
      return typeof value === 'string' && descriptor.values.includes(value);
    case 'string':
      return typeof value === 'string' && value.length > 0 && value.length <= descriptor.maxLength &&
        (!descriptor.pattern || descriptor.pattern.test(value));
    case 'reference':
      return typeof value === 'string' && descriptor.pattern.test(value);
    default:
      return false;
  }
}

// Validate one caller-supplied event description (without envelope metadata).
// Returns {ok:true, spec} or {ok:false, code, field}. Error codes never contain
// the rejected value, so a caller can log them safely.
function validateEvent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, code: 'INVALID_EVENT' };
  for (const key of Object.keys(input)) {
    if (!['event', 'category', 'severity', 'fields', 'reasonCode', 'causalEventId', 'gameSessionRef', 'grantRef', 'hostEpoch', 'refs'].includes(key)) {
      return { ok: false, code: 'UNKNOWN_EVENT_PROPERTY' };
    }
  }
  if (input.refs !== undefined) {
    if (!input.refs || typeof input.refs !== 'object' || Array.isArray(input.refs)) return { ok: false, code: 'INVALID_REFS' };
    for (const key of Object.keys(input.refs)) {
      if (!['gameSession', 'grant', 'sessionRef', 'grantRef'].includes(key)) return { ok: false, code: 'INVALID_REFS' };
      if (input.refs[key] !== undefined && input.refs[key] !== null && typeof input.refs[key] !== 'string') return { ok: false, code: 'INVALID_REFS' };
    }
  }
  if (typeof input.event !== 'string' || !Object.hasOwn(EVENTS, input.event)) return { ok: false, code: 'UNKNOWN_EVENT' };
  const spec = EVENTS[input.event];
  if (input.category !== undefined && input.category !== spec.category) return { ok: false, code: 'CATEGORY_MISMATCH' };
  if (input.severity !== undefined && !SEVERITY_SET.has(input.severity)) return { ok: false, code: 'INVALID_SEVERITY' };
  const fields = input.fields ?? {};
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) return { ok: false, code: 'INVALID_FIELDS' };
  for (const key of Object.keys(fields)) {
    if (!Object.hasOwn(spec.fields, key)) return { ok: false, code: 'UNKNOWN_FIELD', field: key.slice(0, 48) };
    if (!validField(spec.fields[key], fields[key])) return { ok: false, code: 'INVALID_FIELD', field: key.slice(0, 48) };
  }
  for (const key of spec.required) {
    if (!Object.hasOwn(fields, key)) return { ok: false, code: 'MISSING_FIELD', field: key };
  }
  if (input.event === 'play.device.created' &&
      !Object.hasOwn(fields, 'slot') && !Object.hasOwn(fields, 'logicalSlot')) {
    return { ok: false, code: 'MISSING_FIELD', field: 'logicalSlot' };
  }
  for (const key of Object.keys(ENVELOPE_OPTIONAL)) {
    if (input[key] === undefined || input[key] === null) continue;
    if (!validField(ENVELOPE_OPTIONAL[key], input[key])) return { ok: false, code: 'INVALID_ENVELOPE_FIELD', field: key };
  }
  if (REASON_REQUIRED_EVENTS.has(input.event)) {
    if (!REASON_SET.has(input.reasonCode)) return { ok: false, code: 'MISSING_REASON' };
  }
  if (input.event === 'play.grant.transition' || input.event === 'play.device.neutralized') {
    const from = input.event === 'play.grant.transition' ? (input.fields?.from || 'none') : 'none';
    const to = input.event === 'play.grant.transition' ? (input.fields?.to || 'none') : 'none';
    if (!GRANT_STATES.includes(from) || !GRANT_STATES.includes(to)) return { ok: false, code: 'INVALID_FIELD', field: 'from' };
  }
  return { ok: true, spec, fields };
}

// Strip control characters from optional user-authored marker text. The text
// is never put into structured events; the manager stores it only in
// markers.jsonl when the user explicitly opted to include it.
function sanitizeUserNote(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, LIMITS.maxNoteLength);
}

module.exports = {
  SCHEMA_VERSION, CATEGORIES, CATEGORY_SET, SEVERITIES, SEVERITY_SET,
  REASON_CODES, REASON_SET, MARKER_KINDS, MARKER_KIND_SET, LIMITS,
  EVENTS, ENVELOPE_OPTIONAL, FORBIDDEN_FIELD_CLASSES,
  validateEvent, validField, sanitizeUserNote, MARKER_LABELS_RU: Object.freeze({
    INPUT_STOPPED: 'Ввод в игре остановился', SCREEN_FROZEN: 'Изображение зависло',
    AUDIO_ISSUE: 'Проблема со звуком', CONNECTION_ISSUE: 'Проблема со связью', OTHER: 'Другое',
  }),
};
