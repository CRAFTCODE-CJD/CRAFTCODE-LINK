'use strict';

// RP-03 вЂ” DeviceHost protocol, Node client/backend adapter and in-process
// mock host for L0 tests. No Electron, network, driver or machine access.
//
// Production path: DeviceHostClient spawns the native C# DeviceHost with
// private inherited stdin/stdout pipes and talks only strict bounded framed
// JSON. HidMaestroBackend is the async VirtualInputBackend adapter over it.
// DeviceHostModelBackend + MockDeviceHost are test doubles/adapters for the
// synchronous DeviceManager/PlayCoordinator model; they are never an automatic
// fallback for the real host or for the legacy src/play/device.cjs helper.

const fs = require('node:fs');
const path = require('node:path');
const {spawn, spawnSync} = require('node:child_process');
const {randomBytes, timingSafeEqual, createHash} = require('node:crypto');
const {validateSnapshot} = require('./model/snapshot.cjs');
const {ERROR_CODES} = require('./model/reasons.cjs');

const PROTOCOL_VERSION = 1;
const MAX_FRAME_BYTES = 8192;
const DEFAULT_LEASE_MS = 400;
const MIN_LEASE_MS = 50;
const MAX_LEASE_MS = 5000;
const MAX_PENDING = 32;
const DEFAULT_REQUEST_TIMEOUT_MS = 1500;
// PnP create/destroy (first WUDF host cold start, teardown) can exceed the
// 1500 ms input/control request budget on a slow 2-vCPU host; lifecycle
// operations use their own bounded timeout instead of killing DeviceHost.
const LIFECYCLE_REQUEST_TIMEOUT_MS = 20000;
const MAX_REPORT_BYTES = 1024;
const MAX_EPOCH = 2000000000;
const XINPUT_LIMIT = 4;

const HOST_TYPES = Object.freeze(['gamepad', 'keyboard', 'mouse']);
const HOST_TYPE_SET = new Set(HOST_TYPES);
const HOST_PROFILE_BY_TYPE = Object.freeze({
  gamepad: 'xbox-360-wired', keyboard: 'keychron-q6', mouse: 'logitech-g502-hero',
});
const HOST_PROFILES_BY_TYPE = Object.freeze({
  gamepad: Object.freeze(['xbox-360-wired']),
  keyboard: Object.freeze(['keychron-q6']),
  mouse: Object.freeze(['logitech-g502-hero']),
});
const HOST_PROFILE_SET = new Set(HOST_PROFILES_BY_TYPE.gamepad.concat(HOST_PROFILES_BY_TYPE.keyboard, HOST_PROFILES_BY_TYPE.mouse));
const HOST_TYPE_BY_MODEL = Object.freeze({pad: 'gamepad', gamepad: 'gamepad', keyboard: 'keyboard', mouse: 'mouse'});
const MODEL_TYPE_BY_HOST = Object.freeze({gamepad: 'pad', keyboard: 'keyboard', mouse: 'mouse'});

const HOST_OPS = Object.freeze([
  'hello', 'healthCheck', 'getInfo', 'probe',
  'createDevice', 'applyInput', 'neutralizeInput', 'destroyDevice',
  'emergencyStop', 'getDeviceState',
]);
const HOST_OP_SET = new Set(HOST_OPS);
const OP_FIELDS = Object.freeze({
  hello: Object.freeze([]),
  healthCheck: Object.freeze([]),
  getInfo: Object.freeze([]),
  probe: Object.freeze([]),
  createDevice: Object.freeze([
    'sessionRef', 'hostEpoch', 'ownerGeneration', 'leaseId',
    'logicalSlot', 'type', 'profile', 'identityKey',
  ]),
  applyInput: Object.freeze([
    'handle', 'token', 'sessionRef', 'hostEpoch', 'ownerGeneration',
    'leaseId', 'type', 'logicalSlot', 'report',
  ]),
  neutralizeInput: Object.freeze(['handle', 'token', 'sessionRef', 'hostEpoch']),
  destroyDevice: Object.freeze(['handle', 'token', 'sessionRef', 'hostEpoch']),
  emergencyStop: Object.freeze(['clear']),
  getDeviceState: Object.freeze(['handle', 'token', 'sessionRef', 'hostEpoch']),
});

const HOST_ERROR_CODES = Object.freeze([
  'INVALID_ARGUMENT', 'UNSUPPORTED', 'NOT_FOUND', 'INVALID_STATE',
  'NOT_AUTHORIZED', 'STALE_SESSION', 'STALE_EPOCH', 'STALE_GENERATION',
  'NO_SLOT', 'CONFLICT', 'EXPIRED', 'BACKEND_ERROR',
  'NEEDS_INSTALL', 'NOT_ELEVATED', 'INCOMPATIBLE', 'DRIVER_SIGNATURE_INVALID', 'FRAME_TOO_LARGE',
]);
const HOST_ERROR_SET = new Set(HOST_ERROR_CODES);
const HOST_STATUSES = Object.freeze(['READY', 'NEEDS_INSTALL', 'INCOMPATIBLE', 'DRIVER_SIGNATURE_INVALID']);
const HOST_STATUS_SET = new Set(HOST_STATUSES);
const HOST_DEVICE_STATES = Object.freeze(['neutral', 'active', 'fault']);
const HOST_MODE_SET = new Set(['mock', 'real', 'probe']);
const HOST_BACKEND_SET = new Set(['mock', 'hidmaestro']);
const READINESS_REASON = Object.freeze({
  NEEDS_INSTALL: 'DRIVER_NOT_INSTALLED',
  INCOMPATIBLE: 'DRIVER_INCOMPATIBLE',
  DRIVER_SIGNATURE_INVALID: 'DRIVER_SIGNATURE_INVALID',
});

const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const IDENTITY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const HANDLE_RE = /^vh-[a-f0-9]{32}$/;
const TOKEN_RE = /^vt-[a-f0-9]{64}$/;
const IDENTITY_TOKEN_RE = /^vi-[a-f0-9]{32}$/;
const DETAIL_RE = /^[A-Z0-9_]{1,48}$/;
const REASON_RE = /^[A-Z0-9_]{1,48}$/;
const STRING_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

const OP_OK_KEYS = Object.freeze({
  hello: ['v', 'id', 'ok', 'protocol', 'host', 'version', 'mode', 'backend', 'leaseMs'],
  healthCheck: ['v', 'id', 'ok', 'healthy', 'mode', 'backend', 'status', 'activeDevices', 'emergency', 'hmContextCreated', 'uptimeMs', 'watchdog'],
  getInfo: ['v', 'id', 'ok', 'backend', 'version', 'mode', 'protocol', 'profiles', 'capabilities', 'xinput', 'driverInstalled', 'status', 'signatureStatus', 'elevated', 'hmContextCreated'],
  probe: ['v', 'id', 'ok', 'readOnly', 'mode', 'backend', 'status', 'hmContextCreated', 'allowedProfiles', 'hmProbeRun', 'sdkVersion', 'architecture', 'driverInstalled', 'installedDriverVersion', 'embeddedDriverVersion', 'driverOutdated', 'signatureStatus', 'testCertificateInTrustedStores', 'canInstallDriver', 'elevated', 'reason'],
  createDevice: ['v', 'id', 'ok', 'handle', 'token', 'type', 'profile', 'logicalSlot', 'xinputIndex', 'state', 'identityKey', 'identityToken'],
  applyInput: ['v', 'id', 'ok', 'handle', 'state', 'ownerGeneration', 'leaseId', 'appliedCount', 'xinputIndex'],
  neutralizeInput: ['v', 'id', 'ok', 'handle', 'state', 'neutralized', 'unchanged'],
  destroyDevice: ['v', 'id', 'ok', 'handle', 'destroyed', 'state', 'neutralObserved'],
  emergencyStop: ['v', 'id', 'ok', 'emergency', 'cleared', 'neutralizedCount', 'neutralObserved', 'devices'],
  getDeviceState: ['v', 'id', 'ok', 'handle', 'device'],
});
const ERROR_REPLY_KEYS = new Set(['v', 'id', 'ok', 'code', 'detail', 'reason', 'status', 'state', 'neutralObserved']);
const DEVICE_STATE_KEYS = ['handle', 'type', 'profile', 'logicalSlot', 'xinputIndex', 'state', 'identityKey', 'identityToken', 'sessionRef', 'hostEpoch', 'ownerGeneration', 'leaseId', 'armed', 'appliedCount', 'neutralCount', 'lastFault'];
const WATCHDOG_EVENT_KEYS = ['reason', 'leaseMs', 'atMs', 'overdueMs', 'neutralObserved', 'devices'];

function isPlain(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function validInt(value, min, max) {
  return Number.isInteger(value) && value >= min && value <= max;
}
function exactKeys(obj, keys) {
  if (!isPlain(obj)) return false;
  const own = Object.keys(obj);
  if (own.length !== keys.length) return false;
  for (const key of own) if (!keys.includes(key)) return false;
  return true;
}
function hostTypeOf(type) {
  return typeof type === 'string' && HOST_TYPE_BY_MODEL[type] ? HOST_TYPE_BY_MODEL[type] : null;
}
function failHost(code, detail, extra) {
  const out = {ok: false, code: HOST_ERROR_SET.has(code) ? code : 'INVALID_ARGUMENT'};
  if (detail) out.detail = detail;
  if (extra) Object.assign(out, extra);
  return out;
}
function mapSnapshotDetail(detail) {
  switch (detail) {
    case 'SNAPSHOT_TYPE': return 'REPORT_TYPE';
    case 'SNAPSHOT_FIELD':
    case 'SNAPSHOT_INCOMPLETE': return 'REPORT_FIELD';
    case 'SNAPSHOT_BUTTONS': return 'REPORT_BUTTONS';
    case 'SNAPSHOT_AXES': return 'REPORT_AXES';
    case 'SNAPSHOT_TRIGGERS': return 'REPORT_TRIGGERS';
    case 'SNAPSHOT_KEYS': return 'REPORT_KEYS';
    case 'SNAPSHOT_MODIFIERS': return 'REPORT_MODIFIERS';
    case 'SNAPSHOT_MOUSE_BUTTONS': return 'REPORT_MOUSE_BUTTONS';
    case 'SNAPSHOT_MOUSE_DELTA': return 'REPORT_MOUSE_DELTA';
    case 'SNAPSHOT_MOUSE_WHEEL': return 'REPORT_MOUSE_WHEEL';
    case 'SNAPSHOT_SIZE': return 'REPORT_SIZE';
    case 'RESERVED_HOTKEY': return 'RESERVED_HOTKEY';
    default: return 'REPORT';
  }
}

function validateHostReport(type, report) {
  if (!HOST_TYPE_SET.has(type)) return failHost('INVALID_ARGUMENT', 'TYPE');
  if (!isPlain(report)) return failHost('INVALID_ARGUMENT', 'REPORT');
  if (report.type !== type) return failHost('INVALID_ARGUMENT', 'REPORT_TYPE');
  let encoded;
  try { encoded = JSON.stringify(report); } catch { return failHost('INVALID_ARGUMENT', 'REPORT'); }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > MAX_REPORT_BYTES) {
    return failHost('INVALID_ARGUMENT', 'REPORT_SIZE');
  }
  const modelType = MODEL_TYPE_BY_HOST[type];
  const input = type === 'gamepad' ? {...report, type: 'pad'} : report;
  const checked = validateSnapshot(modelType, input);
  if (!checked.ok) {
    const detail = checked.detail === 'UNSUPPORTED' ? 'TYPE' : mapSnapshotDetail(checked.detail);
    return failHost('INVALID_ARGUMENT', detail);
  }
  const snapshot = checked.snapshot;
  const normalized = type === 'gamepad'
    ? {type: 'gamepad', buttons: [...snapshot.buttons], axes: [...snapshot.axes], triggers: [...snapshot.triggers]}
    : type === 'keyboard'
      ? {type: 'keyboard', keys: [...snapshot.keys], modifiers: snapshot.modifiers}
      : {type: 'mouse', buttons: snapshot.buttons, dx: snapshot.dx, dy: snapshot.dy, wheel: snapshot.wheel};
  return {ok: true, report: normalized};
}

function validateHostRequest(req) {
  if (!isPlain(req)) return failHost('INVALID_ARGUMENT', 'FRAME');
  if (req.v !== PROTOCOL_VERSION) return failHost('INVALID_ARGUMENT', 'VERSION');
  if (typeof req.id !== 'string' || !ID_RE.test(req.id)) return failHost('INVALID_ARGUMENT', 'ID');
  if (typeof req.op !== 'string' || !HOST_OP_SET.has(req.op)) return failHost('UNSUPPORTED', 'OP');
  const allowed = ['v', 'id', 'op', ...OP_FIELDS[req.op]];
  for (const key of Object.keys(req)) if (!allowed.includes(key)) return failHost('INVALID_ARGUMENT', 'FIELD');
  const fields = OP_FIELDS[req.op];
  for (const key of fields) {
    if (key === 'clear' && req.op === 'emergencyStop') continue;
    if (!Object.hasOwn(req, key)) return failHost('INVALID_ARGUMENT', fieldDetail(key));
  }
  if (req.op === 'createDevice') {
    if (!ID_RE.test(req.sessionRef)) return failHost('INVALID_ARGUMENT', fieldDetail('sessionRef'));
    if (!validInt(req.hostEpoch, 0, MAX_EPOCH)) return failHost('INVALID_ARGUMENT', fieldDetail('hostEpoch'));
    if (!validInt(req.ownerGeneration, 1, MAX_EPOCH)) return failHost('INVALID_ARGUMENT', fieldDetail('ownerGeneration'));
    if (!ID_RE.test(req.leaseId)) return failHost('INVALID_ARGUMENT', fieldDetail('leaseId'));
    if (!validInt(req.logicalSlot, 1, 8)) return failHost('INVALID_ARGUMENT', fieldDetail('logicalSlot'));
    if (!HOST_TYPE_SET.has(req.type)) return failHost('INVALID_ARGUMENT', fieldDetail('type'));
    if (typeof req.profile !== 'string' || !HOST_PROFILE_SET.has(req.profile) ||
        HOST_PROFILE_BY_TYPE[req.type] !== req.profile) {
      return failHost('UNSUPPORTED', 'PROFILE');
    }
    if (typeof req.identityKey !== 'string' || !IDENTITY_RE.test(req.identityKey)) {
      return failHost('INVALID_ARGUMENT', fieldDetail('identityKey'));
    }
    return {ok: true};
  }
  if (req.op === 'applyInput') {
    if (typeof req.handle !== 'string' || !HANDLE_RE.test(req.handle)) return failHost('INVALID_ARGUMENT', fieldDetail('handle'));
    if (typeof req.token !== 'string' || !TOKEN_RE.test(req.token)) return failHost('INVALID_ARGUMENT', fieldDetail('token'));
    if (!ID_RE.test(req.sessionRef)) return failHost('INVALID_ARGUMENT', fieldDetail('sessionRef'));
    if (!validInt(req.hostEpoch, 0, MAX_EPOCH)) return failHost('INVALID_ARGUMENT', fieldDetail('hostEpoch'));
    if (!validInt(req.ownerGeneration, 1, MAX_EPOCH)) return failHost('INVALID_ARGUMENT', fieldDetail('ownerGeneration'));
    if (!ID_RE.test(req.leaseId)) return failHost('INVALID_ARGUMENT', fieldDetail('leaseId'));
    if (!HOST_TYPE_SET.has(req.type)) return failHost('INVALID_ARGUMENT', fieldDetail('type'));
    if (!validInt(req.logicalSlot, 1, 8)) return failHost('INVALID_ARGUMENT', fieldDetail('logicalSlot'));
    if (!isPlain(req.report)) return failHost('INVALID_ARGUMENT', fieldDetail('report'));
    const checked = validateHostReport(req.type, req.report);
    if (!checked.ok) return checked;
    return {ok: true, report: checked.report};
  }
  if (req.op === 'neutralizeInput' || req.op === 'destroyDevice' || req.op === 'getDeviceState') {
    if (typeof req.handle !== 'string' || !HANDLE_RE.test(req.handle)) return failHost('INVALID_ARGUMENT', fieldDetail('handle'));
    if (typeof req.token !== 'string' || !TOKEN_RE.test(req.token)) return failHost('INVALID_ARGUMENT', fieldDetail('token'));
    if (!ID_RE.test(req.sessionRef)) return failHost('INVALID_ARGUMENT', fieldDetail('sessionRef'));
    if (!validInt(req.hostEpoch, 0, MAX_EPOCH)) return failHost('INVALID_ARGUMENT', fieldDetail('hostEpoch'));
    return {ok: true};
  }
  if (req.op === 'emergencyStop') {
    if (Object.hasOwn(req, 'clear') && typeof req.clear !== 'boolean') return failHost('INVALID_ARGUMENT', 'CLEAR');
    return {ok: true};
  }
  return {ok: true};
}

function fieldDetail(key) {
  switch (key) {
    case 'sessionRef': return 'SESSION_REF';
    case 'hostEpoch': return 'HOST_EPOCH';
    case 'ownerGeneration': return 'OWNER_GENERATION';
    case 'leaseId': return 'LEASE_ID';
    case 'logicalSlot': return 'LOGICAL_SLOT';
    case 'type': return 'TYPE';
    case 'profile': return 'PROFILE';
    case 'identityKey': return 'IDENTITY_KEY';
    case 'handle': return 'HANDLE';
    case 'token': return 'TOKEN';
    case 'clear': return 'CLEAR';
    case 'report': return 'REPORT';
    default: return 'FIELD';
  }
}

function validateWatchdogEvent(msg) {
  if (!exactKeys(msg, ['v', 'event', 'data'])) return false;
  if (msg.v !== PROTOCOL_VERSION || msg.event !== 'watchdog' || !isPlain(msg.data)) return false;
  const data = msg.data;
  if (!exactKeys(data, WATCHDOG_EVENT_KEYS)) return false;
  if (data.reason !== 'DEVICE_LEASE_EXPIRED') return false;
  if (!validInt(data.leaseMs, MIN_LEASE_MS, MAX_LEASE_MS)) return false;
  if (typeof data.atMs !== 'number' || !Number.isFinite(data.atMs) || data.atMs < 0) return false;
  if (typeof data.overdueMs !== 'number' || !Number.isFinite(data.overdueMs) || data.overdueMs < 0) return false;
  if (typeof data.neutralObserved !== 'boolean') return false;
  if (!Array.isArray(data.devices) || data.devices.length > 32) return false;
  for (const entry of data.devices) {
    if (!exactKeys(entry, ['handle', 'type', 'logicalSlot', 'neutralObserved'])) return false;
    if (typeof entry.handle !== 'string' || !HANDLE_RE.test(entry.handle)) return false;
    if (!HOST_TYPE_SET.has(entry.type)) return false;
    if (!validInt(entry.logicalSlot, 1, 8)) return false;
    if (typeof entry.neutralObserved !== 'boolean') return false;
  }
  return true;
}

function validateHostReply(request, reply) {
  if (!isPlain(reply)) return {ok: false, detail: 'REPLY_NOT_OBJECT'};
  if (reply.v !== PROTOCOL_VERSION) return {ok: false, detail: 'REPLY_VERSION'};
  if (reply.id !== request.id) return {ok: false, detail: 'REPLY_ID'};
  if (typeof reply.ok !== 'boolean') return {ok: false, detail: 'REPLY_OK'};
  if (!reply.ok) {
    for (const key of Object.keys(reply)) if (!ERROR_REPLY_KEYS.has(key)) return {ok: false, detail: 'REPLY_FIELD'};
    if (!HOST_ERROR_SET.has(reply.code)) return {ok: false, detail: 'REPLY_CODE'};
    if (reply.detail !== undefined && (typeof reply.detail !== 'string' || !DETAIL_RE.test(reply.detail))) return {ok: false, detail: 'REPLY_DETAIL'};
    if (reply.reason !== undefined && (typeof reply.reason !== 'string' || !REASON_RE.test(reply.reason))) return {ok: false, detail: 'REPLY_REASON'};
    if (reply.status !== undefined && !HOST_STATUS_SET.has(reply.status)) return {ok: false, detail: 'REPLY_STATUS'};
    if (reply.state !== undefined && !HOST_DEVICE_STATES.includes(reply.state)) return {ok: false, detail: 'REPLY_STATE'};
    if (reply.neutralObserved !== undefined && typeof reply.neutralObserved !== 'boolean') return {ok: false, detail: 'REPLY_NEUTRAL'};
    return {ok: true, reply};
  }
  const keys = OP_OK_KEYS[request.op];
  if (!exactKeys(reply, keys)) return {ok: false, detail: 'REPLY_FIELD'};
  const bad = (detail) => ({ok: false, detail});
  if (request.op === 'hello') {
    if (reply.protocol !== PROTOCOL_VERSION || reply.host !== 'craftcode-devicehost') return bad('REPLY_HELLO');
    if (typeof reply.version !== 'string' || reply.version.length < 1 || reply.version.length > 64) return bad('REPLY_VERSION');
    if (!HOST_MODE_SET.has(reply.mode) || !HOST_BACKEND_SET.has(reply.backend)) return bad('REPLY_MODE');
    if (!validInt(reply.leaseMs, MIN_LEASE_MS, MAX_LEASE_MS)) return bad('REPLY_LEASE');
    return {ok: true, reply};
  }
  if (request.op === 'healthCheck') {
    if (typeof reply.healthy !== 'boolean' || typeof reply.emergency !== 'boolean' || typeof reply.hmContextCreated !== 'boolean') return bad('REPLY_BOOL');
    if (!HOST_MODE_SET.has(reply.mode) || !HOST_BACKEND_SET.has(reply.backend) || !HOST_STATUS_SET.has(reply.status)) return bad('REPLY_MODE');
    if (!validInt(reply.activeDevices, 0, 1024) || typeof reply.uptimeMs !== 'number' || !Number.isFinite(reply.uptimeMs) || reply.uptimeMs < 0) return bad('REPLY_COUNT');
    const w = reply.watchdog;
    if (!exactKeys(w, ['leaseMs', 'count', 'lastAtMs', 'lastOverdueMs'])) return bad('REPLY_WATCHDOG');
    if (!validInt(w.leaseMs, MIN_LEASE_MS, MAX_LEASE_MS) || !validInt(w.count, 0, 1000000)) return bad('REPLY_WATCHDOG');
    if (w.lastAtMs !== null && (typeof w.lastAtMs !== 'number' || !Number.isFinite(w.lastAtMs) || w.lastAtMs < 0)) return bad('REPLY_WATCHDOG');
    if (w.lastOverdueMs !== null && (typeof w.lastOverdueMs !== 'number' || !Number.isFinite(w.lastOverdueMs) || w.lastOverdueMs < 0)) return bad('REPLY_WATCHDOG');
    return {ok: true, reply};
  }
  if (request.op === 'getInfo') {
    if (!HOST_BACKEND_SET.has(reply.backend) || !HOST_MODE_SET.has(reply.mode) || reply.protocol !== PROTOCOL_VERSION) return bad('REPLY_INFO');
    if (typeof reply.version !== 'string' || reply.version.length < 1 || reply.version.length > 64) return bad('REPLY_INFO');
    if (!isPlain(reply.profiles) || !exactKeys(reply.profiles, ['gamepad', 'keyboard', 'mouse'])) return bad('REPLY_PROFILES');
    for (const type of HOST_TYPES) {
      const list = reply.profiles[type];
      if (!Array.isArray(list) || list.length !== 1 || list[0] !== HOST_PROFILE_BY_TYPE[type]) return bad('REPLY_PROFILES');
    }
    if (!isPlain(reply.capabilities) || !exactKeys(reply.capabilities, ['gamepad', 'keyboard', 'mouse'])) return bad('REPLY_CAP');
    for (const type of HOST_TYPES) if (typeof reply.capabilities[type] !== 'boolean') return bad('REPLY_CAP');
    const x = reply.xinput;
    if (!isPlain(x) || !exactKeys(x, ['limit', 'physical', 'occupied', 'free'])) return bad('REPLY_XINPUT');
    if (!validInt(x.limit, 1, 4)) return bad('REPLY_XINPUT');
    for (const key of ['physical', 'occupied', 'free']) {
      if (!Array.isArray(x[key]) || x[key].length > 16) return bad('REPLY_XINPUT');
      if (!x[key].every(v => validInt(v, 0, 3))) return bad('REPLY_XINPUT');
    }
    if (typeof reply.driverInstalled !== 'boolean' || typeof reply.elevated !== 'boolean' || typeof reply.hmContextCreated !== 'boolean') return bad('REPLY_BOOL');
    if (!HOST_STATUS_SET.has(reply.status) || typeof reply.signatureStatus !== 'string' || reply.signatureStatus.length > 40) return bad('REPLY_INFO');
    return {ok: true, reply};
  }
  if (request.op === 'probe') {
    if (reply.readOnly !== true || reply.hmContextCreated !== false) return bad('REPLY_PROBE');
    if (!HOST_MODE_SET.has(reply.mode) || !HOST_BACKEND_SET.has(reply.backend) || !HOST_STATUS_SET.has(reply.status)) return bad('REPLY_PROBE');
    if (!Array.isArray(reply.allowedProfiles) || reply.allowedProfiles.length !== 3 ||
        !reply.allowedProfiles.every(p => HOST_PROFILE_SET.has(p))) return bad('REPLY_PROBE');
    if (typeof reply.hmProbeRun !== 'boolean') return bad('REPLY_PROBE');
    const nullableString = (v, max) => v === null || (typeof v === 'string' && v.length <= max);
    const nullableBool = (v) => v === null || typeof v === 'boolean';
    if (!nullableString(reply.sdkVersion, 64) || !nullableString(reply.architecture, 32) ||
        !nullableString(reply.installedDriverVersion, 64) || !nullableString(reply.embeddedDriverVersion, 64) ||
        !nullableString(reply.signatureStatus, 40) || !nullableString(reply.reason, 160)) return bad('REPLY_PROBE');
    if (!nullableBool(reply.driverInstalled) || !nullableBool(reply.driverOutdated) ||
        !nullableBool(reply.testCertificateInTrustedStores) || !nullableBool(reply.canInstallDriver) ||
        !nullableBool(reply.elevated)) return bad('REPLY_PROBE');
    return {ok: true, reply};
  }
  if (request.op === 'createDevice') {
    if (typeof reply.handle !== 'string' || !HANDLE_RE.test(reply.handle)) return bad('REPLY_HANDLE');
    if (typeof reply.token !== 'string' || !TOKEN_RE.test(reply.token)) return bad('REPLY_TOKEN');
    if (reply.type !== request.type || reply.profile !== request.profile || reply.logicalSlot !== request.logicalSlot) return bad('REPLY_BINDING');
    if (reply.xinputIndex !== null && !validInt(reply.xinputIndex, 0, 3)) return bad('REPLY_XINPUT');
    if (reply.state !== 'neutral' || reply.identityKey !== request.identityKey) return bad('REPLY_BINDING');
    if (typeof reply.identityToken !== 'string' || !IDENTITY_TOKEN_RE.test(reply.identityToken)) return bad('REPLY_IDENTITY');
    return {ok: true, reply};
  }
  if (request.op === 'applyInput') {
    if (reply.handle !== request.handle || reply.state !== 'active') return bad('REPLY_APPLY');
    if (reply.ownerGeneration !== request.ownerGeneration || reply.leaseId !== request.leaseId) return bad('REPLY_APPLY');
    if (!validInt(reply.appliedCount, 1, 1000000000)) return bad('REPLY_APPLY');
    if (reply.xinputIndex !== null && !validInt(reply.xinputIndex, 0, 3)) return bad('REPLY_APPLY');
    return {ok: true, reply};
  }
  if (request.op === 'neutralizeInput') {
    if (reply.handle !== request.handle || reply.state !== 'neutral' || reply.neutralized !== true || typeof reply.unchanged !== 'boolean') return bad('REPLY_NEUTRALIZE');
    return {ok: true, reply};
  }
  if (request.op === 'destroyDevice') {
    if (reply.handle !== request.handle || reply.destroyed !== true || reply.state !== 'Absent' || reply.neutralObserved !== true) return bad('REPLY_DESTROY');
    return {ok: true, reply};
  }
  if (request.op === 'emergencyStop') {
    if (typeof reply.emergency !== 'boolean' || typeof reply.cleared !== 'boolean' ||
        !validInt(reply.neutralizedCount, 0, 1024) || typeof reply.neutralObserved !== 'boolean') return bad('REPLY_EMERGENCY');
    if (!Array.isArray(reply.devices) || reply.devices.length > 32) return bad('REPLY_EMERGENCY');
    for (const entry of reply.devices) {
      if (!exactKeys(entry, ['handle', 'type', 'logicalSlot', 'neutralObserved'])) return bad('REPLY_EMERGENCY');
      if (typeof entry.handle !== 'string' || !HANDLE_RE.test(entry.handle)) return bad('REPLY_EMERGENCY');
      if (!HOST_TYPE_SET.has(entry.type) || !validInt(entry.logicalSlot, 1, 8) || typeof entry.neutralObserved !== 'boolean') return bad('REPLY_EMERGENCY');
    }
    return {ok: true, reply};
  }
  if (request.op === 'getDeviceState') {
    if (reply.handle !== request.handle) return bad('REPLY_STATE');
    const d = reply.device;
    if (!exactKeys(d, DEVICE_STATE_KEYS)) return bad('REPLY_STATE');
    if (d.handle !== request.handle || !HOST_TYPE_SET.has(d.type) || !HOST_PROFILE_SET.has(d.profile) || !validInt(d.logicalSlot, 1, 8)) return bad('REPLY_STATE');
    if (d.xinputIndex !== null && !validInt(d.xinputIndex, 0, 3)) return bad('REPLY_STATE');
    if (!HOST_DEVICE_STATES.includes(d.state)) return bad('REPLY_STATE');
    if (typeof d.identityKey !== 'string' || !IDENTITY_RE.test(d.identityKey)) return bad('REPLY_STATE');
    if (typeof d.identityToken !== 'string' || !IDENTITY_TOKEN_RE.test(d.identityToken)) return bad('REPLY_STATE');
    if (d.sessionRef !== request.sessionRef || d.hostEpoch !== request.hostEpoch) return bad('REPLY_STATE');
    if (!validInt(d.ownerGeneration, 1, MAX_EPOCH)) return bad('REPLY_STATE');
    if (d.leaseId !== null && (typeof d.leaseId !== 'string' || !ID_RE.test(d.leaseId))) return bad('REPLY_STATE');
    if (typeof d.armed !== 'boolean' || d.armed !== (d.state === 'active')) return bad('REPLY_STATE');
    if (!validInt(d.appliedCount, 0, 1000000000) || !validInt(d.neutralCount, 0, 1000000000)) return bad('REPLY_STATE');
    if (d.lastFault !== null && (typeof d.lastFault !== 'string' || !DETAIL_RE.test(d.lastFault))) return bad('REPLY_STATE');
    return {ok: true, reply};
  }
  return bad('REPLY_OP');
}

function buildRequest(op, fields = {}, id) {
  return {v: PROTOCOL_VERSION, id, op, ...fields};
}
function frameOf(message) {
  return JSON.stringify(message) + '\n';
}
function randomHandle() { return 'vh-' + randomBytes(16).toString('hex'); }
function randomToken() { return 'vt-' + randomBytes(32).toString('hex'); }
function randomIdentityToken() { return 'vi-' + randomBytes(16).toString('hex'); }
function tokensEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  return ba.length === bb.length && timingSafeEqual(ba, bb);
}

// ---------------------------------------------------------------------------
// In-process protocol peer (test double / fake host). Implements the exact
// framed JSON ops, bounds and fencing used by the native DeviceHost. It never
// touches the OS or HIDMaestro and is not selected automatically in production.
// ---------------------------------------------------------------------------
class MockDeviceHost {
  constructor({leaseMs = DEFAULT_LEASE_MS, now = () => Date.now(), physicalXInput = [0], xinputLimit = XINPUT_LIMIT} = {}) {
    this.leaseMs = validInt(leaseMs, MIN_LEASE_MS, MAX_LEASE_MS) ? leaseMs : DEFAULT_LEASE_MS;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.xinputLimit = validInt(xinputLimit, 1, 4) ? xinputLimit : XINPUT_LIMIT;
    const physical = Array.isArray(physicalXInput) ? [...new Set(physicalXInput)] : [];
    this.physical = physical.filter(i => validInt(i, 0, this.xinputLimit - 1)).sort((a, b) => a - b);
    this.startedAtMs = this.now();
    this.devices = new Map();
    this.identities = new Map();
    this.slots = new Map();
    this.emergency = false;
    this.closed = false;
    this.faultCreate = false;
    this.watchdogCount = 0;
    this.lastWatchdogAtMs = null;
    this.lastWatchdogOverdueMs = null;
    this._seq = 0;
    this._stats = {created: 0, destroyed: 0, neutralized: 0, applied: 0, rejected: 0, watchdog: 0, emergency: 0};
  }

  stats() {
    return {...this._stats, devices: this.devices.size, emergency: this.emergency, closed: this.closed};
  }

  injectFault(handle, kind) {
    if (handle === null || handle === undefined) {
      if (kind === 'create') this.faultCreate = true;
      return;
    }
    const d = this.devices.get(handle);
    if (!d) return;
    if (['apply', 'neutralize', 'destroy', 'health'].includes(kind)) d.fault[kind] = true;
  }

  clearFaults(handle = null) {
    if (handle === null || handle === undefined) {
      this.faultCreate = false;
      for (const d of this.devices.values()) d.fault = {apply: false, neutralize: false, destroy: false, health: false};
      return;
    }
    const d = this.devices.get(handle);
    if (d) d.fault = {apply: false, neutralize: false, destroy: false, health: false};
  }

  _error(id, code, detail, extra = {}) {
    this._stats.rejected += 1;
    const out = {v: PROTOCOL_VERSION, id: typeof id === 'string' && ID_RE.test(id) ? id : null, ok: false, code: HOST_ERROR_SET.has(code) ? code : 'INVALID_ARGUMENT'};
    if (detail) out.detail = detail;
    if (extra.reason) out.reason = extra.reason;
    if (extra.status) out.status = extra.status;
    if (extra.state) out.state = extra.state;
    if (extra.neutralObserved !== undefined) out.neutralObserved = !!extra.neutralObserved;
    return out;
  }

  _ok(id, fields) {
    return {v: PROTOCOL_VERSION, id, ok: true, ...fields};
  }

  handleLine(line) {
    if (typeof line !== 'string') return frameOf(this._error(null, 'INVALID_ARGUMENT', 'FRAME'));
    if (Buffer.byteLength(line, 'utf8') > MAX_FRAME_BYTES) return frameOf(this._error(null, 'FRAME_TOO_LARGE', 'FRAME'));
    let req;
    try { req = JSON.parse(line); } catch { return frameOf(this._error(null, 'INVALID_ARGUMENT', 'FRAME')); }
    const reply = this.handleRequest(req);
    return frameOf(reply);
  }

  handleRequest(req) {
    const id = isPlain(req) && typeof req.id === 'string' && ID_RE.test(req.id) ? req.id : null;
    const valid = validateHostRequest(req);
    if (!valid.ok) return this._error(id, valid.code, valid.detail);
    switch (req.op) {
      case 'hello': return this._hello(id);
      case 'healthCheck': return this._health(id);
      case 'getInfo': return this._info(id);
      case 'probe': return this._probe(id);
      case 'createDevice': return this._create(id, req);
      case 'applyInput': return this._apply(id, req, valid.report);
      case 'neutralizeInput': return this._neutralize(id, req);
      case 'destroyDevice': return this._destroy(id, req);
      case 'emergencyStop': return this._emergency(id, req);
      case 'getDeviceState': return this._state(id, req);
      default: return this._error(id, 'UNSUPPORTED', 'OP');
    }
  }

  _hello(id) {
    return this._ok(id, {protocol: PROTOCOL_VERSION, host: 'craftcode-devicehost', version: '1.0.0', mode: 'mock', backend: 'mock', leaseMs: this.leaseMs});
  }

  _health(id) {
    let active = 0;
    for (const d of this.devices.values()) if (d.state === 'active') active++;
    return this._ok(id, {
      healthy: !this.closed, mode: 'mock', backend: 'mock', status: 'READY', activeDevices: active,
      emergency: this.emergency, hmContextCreated: false, uptimeMs: Math.max(0, this.now() - this.startedAtMs),
      watchdog: {leaseMs: this.leaseMs, count: this.watchdogCount, lastAtMs: this.lastWatchdogAtMs, lastOverdueMs: this.lastWatchdogOverdueMs},
    });
  }

  _occupiedXInput() {
    const used = new Set(this.physical);
    for (const d of this.devices.values()) if (d.xinputIndex !== null) used.add(d.xinputIndex);
    return [...used].sort((a, b) => a - b);
  }

  _info(id) {
    const occupied = this._occupiedXInput();
    const free = [];
    for (let i = 0; i < this.xinputLimit; i++) if (!occupied.includes(i)) free.push(i);
    return this._ok(id, {
      backend: 'mock', version: 'mock-1.0', mode: 'mock', protocol: PROTOCOL_VERSION,
      profiles: {gamepad: [...HOST_PROFILES_BY_TYPE.gamepad], keyboard: [...HOST_PROFILES_BY_TYPE.keyboard], mouse: [...HOST_PROFILES_BY_TYPE.mouse]},
      capabilities: {gamepad: true, keyboard: true, mouse: true},
      xinput: {limit: this.xinputLimit, physical: [...this.physical], occupied, free},
      driverInstalled: false, status: 'READY', signatureStatus: 'NOT_APPLICABLE', elevated: false, hmContextCreated: false,
    });
  }

  _probe(id) {
    return this._ok(id, {
      readOnly: true, mode: 'mock', backend: 'mock', status: 'READY', hmContextCreated: false,
      allowedProfiles: [...HOST_PROFILE_SET], hmProbeRun: false,
      sdkVersion: null, architecture: null, driverInstalled: null, installedDriverVersion: null,
      embeddedDriverVersion: null, driverOutdated: null, signatureStatus: null,
      testCertificateInTrustedStores: null, canInstallDriver: null, elevated: null, reason: null,
    });
  }

  _slotInUse(slot) {
    for (const d of this.devices.values()) if (d.logicalSlot === slot) return true;
    return false;
  }

  _backendFailure(id, code, detail, reason, status, extra = {}) {
    return this._error(id, code, detail, {reason, status, ...extra});
  }

  _create(id, req) {
    if (this.emergency) return this._error(id, 'INVALID_STATE', 'EMERGENCY_STOP');
    if (this._slotInUse(req.logicalSlot)) return this._error(id, 'NO_SLOT', 'SLOT_OCCUPIED');
    if (req.type !== 'gamepad') {
      for (const d of this.devices.values()) if (d.type === req.type) return this._error(id, 'CONFLICT', 'SHARED_DEVICE_EXISTS');
    }
    let handle = randomHandle();
    while (this.devices.has(handle)) handle = randomHandle();
    const token = randomToken();
    if (this.faultCreate) return this._backendFailure(id, 'BACKEND_ERROR', 'CREATE_FAILED', 'BACKEND_ERROR');
    let xinputIndex = null;
    if (req.type === 'gamepad') {
      const occupied = new Set(this.physical);
      for (const d of this.devices.values()) if (d.xinputIndex !== null) occupied.add(d.xinputIndex);
      for (let i = 0; i < this.xinputLimit; i++) {
        if (!occupied.has(i)) { xinputIndex = i; break; }
      }
      if (xinputIndex === null) return this._error(id, 'NO_SLOT', 'NO_XINPUT_SLOT', {reason: 'NO_XINPUT_SLOT'});
    }
    let identityToken = this.identities.get(req.identityKey);
    if (!identityToken) {
      identityToken = randomIdentityToken();
      this.identities.set(req.identityKey, identityToken);
    }
    const d = {
      handle, token, type: req.type, profile: req.profile, logicalSlot: req.logicalSlot,
      xinputIndex, identityKey: req.identityKey, identityToken, sessionRef: req.sessionRef, hostEpoch: req.hostEpoch,
      ownerGeneration: req.ownerGeneration, lastLeaseId: null, activeLeaseId: null,
      state: 'neutral', armed: false, leaseDeadlineMs: 0, appliedCount: 0, neutralCount: 0, lastFault: null,
      fault: {apply: false, neutralize: false, destroy: false, health: false},
    };
    this.devices.set(handle, d);
    this._stats.created += 1;
    return this._ok(id, {
      handle, token, type: d.type, profile: d.profile, logicalSlot: d.logicalSlot, xinputIndex: d.xinputIndex,
      state: 'neutral', identityKey: d.identityKey, identityToken: d.identityToken,
    });
  }

  _auth(id, req) {
    if (typeof req.handle !== 'string' || !HANDLE_RE.test(req.handle)) return {error: this._error(id, 'INVALID_ARGUMENT', 'HANDLE')};
    if (typeof req.token !== 'string' || !TOKEN_RE.test(req.token)) return {error: this._error(id, 'INVALID_ARGUMENT', 'TOKEN')};
    const d = this.devices.get(req.handle);
    if (!d) return {error: this._error(id, 'NOT_FOUND', 'HANDLE')};
    if (!tokensEqual(req.token, d.token)) return {error: this._error(id, 'NOT_AUTHORIZED', 'TOKEN')};
    if (req.sessionRef !== d.sessionRef) return {error: this._error(id, 'STALE_SESSION', 'SESSION')};
    if (req.hostEpoch !== d.hostEpoch) return {error: this._error(id, 'STALE_EPOCH', 'EPOCH')};
    return {device: d};
  }

  _apply(id, req, report) {
    const auth = this._auth(id, req);
    if (auth.error) return auth.error;
    const d = auth.device;
    if (req.type !== d.type) return this._error(id, 'INVALID_ARGUMENT', 'TYPE');
    if (req.logicalSlot !== d.logicalSlot) return this._error(id, 'INVALID_ARGUMENT', 'LOGICAL_SLOT');
    if (this.emergency) return this._error(id, 'INVALID_STATE', 'EMERGENCY_STOP');
    if (d.state === 'fault') return this._backendFailure(id, 'BACKEND_ERROR', 'DEVICE_FAULT', d.lastFault || 'BACKEND_ERROR', null, {state: 'fault'});
    // A16: an apply that arrives after the active lease deadline must not
    // silently mistake the expired lease for a stale/replayed one. Expire it
    // first (same neutralization/stats as the watchdog tick) and report EXPIRED.
    if (d.state === 'active' && d.leaseDeadlineMs > 0 && this.now() >= d.leaseDeadlineMs) {
      const now = this.now();
      this.tick(now);
      return this._error(id, 'EXPIRED', 'DEVICE_LEASE_EXPIRED', {
        reason: 'DEVICE_LEASE_EXPIRED', state: d.state, neutralObserved: d.state === 'neutral',
      });
    }
    if (d.state === 'active') {
      if (req.ownerGeneration !== d.ownerGeneration || req.leaseId !== d.activeLeaseId) {
        return this._error(id, 'STALE_GENERATION', 'LEASE');
      }
    } else {
      if (req.ownerGeneration < d.ownerGeneration) return this._error(id, 'STALE_GENERATION', 'OWNER_GENERATION');
      if (req.ownerGeneration === d.ownerGeneration && d.lastLeaseId !== null && req.leaseId === d.lastLeaseId) {
        return this._error(id, 'STALE_GENERATION', 'LEASE_REPLAY');
      }
    }
    if (d.fault.apply) {
      const fault = 'BACKEND_ERROR';
      d.ownerGeneration = req.ownerGeneration;
      d.lastLeaseId = req.leaseId;
      d.activeLeaseId = null;
      d.armed = false;
      d.leaseDeadlineMs = 0;
      d.lastFault = fault;
      if (d.fault.neutralize) {
        d.state = 'fault';
        d.lastFault = 'DEVICE_NEUTRAL_TIMEOUT';
      } else {
        d.state = 'neutral';
        d.neutralCount += 1;
        this._stats.neutralized += 1;
      }
      this._stats.rejected += 1;
      return this._error(id, 'BACKEND_ERROR', 'APPLY_FAILED', {reason: fault, state: d.state, neutralObserved: d.state === 'neutral'});
    }
    d.ownerGeneration = req.ownerGeneration;
    d.lastLeaseId = req.leaseId;
    d.activeLeaseId = req.leaseId;
    d.state = 'active';
    d.armed = true;
    d.lastFault = null;
    d.leaseDeadlineMs = this.now() + this.leaseMs;
    d.appliedCount += 1;
    this._stats.applied += 1;
    return this._ok(id, {
      handle: d.handle, state: 'active', ownerGeneration: d.ownerGeneration, leaseId: d.activeLeaseId,
      appliedCount: d.appliedCount, xinputIndex: d.xinputIndex,
    });
  }

  _neutralize(id, req) {
    const auth = this._auth(id, req);
    if (auth.error) return auth.error;
    const d = auth.device;
    const wasNeutral = d.state === 'neutral';
    d.activeLeaseId = null;
    d.armed = false;
    d.leaseDeadlineMs = 0;
    if (d.fault.neutralize) {
      d.state = 'fault';
      d.lastFault = 'DEVICE_NEUTRAL_TIMEOUT';
      this._stats.rejected += 1;
      return this._error(id, 'BACKEND_ERROR', 'NEUTRAL_FAILED', {reason: d.lastFault, state: 'fault', neutralObserved: false});
    }
    d.state = 'neutral';
    d.lastFault = null;
    d.neutralCount += 1;
    this._stats.neutralized += 1;
    return this._ok(id, {handle: d.handle, state: 'neutral', neutralized: true, unchanged: wasNeutral});
  }

  _destroy(id, req) {
    const auth = this._auth(id, req);
    if (auth.error) return auth.error;
    const d = auth.device;
    if (d.state === 'active' || d.state === 'fault') {
      d.activeLeaseId = null;
      d.armed = false;
      d.leaseDeadlineMs = 0;
      if (d.fault.neutralize) {
        d.state = 'fault';
        d.lastFault = 'DEVICE_NEUTRAL_TIMEOUT';
        this._stats.rejected += 1;
        return this._error(id, 'BACKEND_ERROR', 'DESTROY_NEUTRAL_FAILED', {reason: d.lastFault, state: 'fault', neutralObserved: false});
      }
      d.state = 'neutral';
      d.neutralCount += 1;
      this._stats.neutralized += 1;
    }
    if (d.fault.destroy) {
      d.state = 'fault';
      d.lastFault = 'BACKEND_ERROR';
      this._stats.rejected += 1;
      return this._error(id, 'BACKEND_ERROR', 'DESTROY_FAILED', {reason: 'BACKEND_ERROR', state: 'fault', neutralObserved: true});
    }
    this.devices.delete(d.handle);
    this._stats.destroyed += 1;
    return this._ok(id, {handle: d.handle, destroyed: true, state: 'Absent', neutralObserved: true});
  }

  _emergency(id, req) {
    const clear = req.clear === true;
    const wasEmergency = this.emergency;
    if (!clear) {
      this.emergency = true;
      this._stats.emergency += 1;
    }
    const entries = [];
    let observed = true;
    for (const d of this.devices.values()) {
      if (d.state !== 'active' && !(clear && d.state === 'fault')) continue;
      d.activeLeaseId = null;
      d.armed = false;
      d.leaseDeadlineMs = 0;
      const ok = !d.fault.neutralize;
      if (ok) {
        d.state = 'neutral';
        d.lastFault = null;
        d.neutralCount += 1;
        this._stats.neutralized += 1;
      } else {
        d.state = 'fault';
        d.lastFault = 'DEVICE_NEUTRAL_TIMEOUT';
        observed = false;
      }
      entries.push({handle: d.handle, type: d.type, logicalSlot: d.logicalSlot, neutralObserved: ok});
    }
    if (clear && !observed) {
      this._stats.rejected += 1;
      return this._error(id, 'BACKEND_ERROR', 'CLEAR_FAILED', {reason: 'DEVICE_NEUTRAL_TIMEOUT', neutralObserved: false});
    }
    const cleared = clear ? wasEmergency : false;
    if (clear) this.emergency = false;
    return this._ok(id, {emergency: this.emergency, cleared, neutralizedCount: entries.length, neutralObserved: observed, devices: entries});
  }

  _state(id, req) {
    const auth = this._auth(id, req);
    if (auth.error) return auth.error;
    const d = auth.device;
    return this._ok(id, {
      handle: d.handle,
      device: {
        handle: d.handle, type: d.type, profile: d.profile, logicalSlot: d.logicalSlot, xinputIndex: d.xinputIndex,
        state: d.state, identityKey: d.identityKey, identityToken: d.identityToken, sessionRef: d.sessionRef,
        hostEpoch: d.hostEpoch, ownerGeneration: d.ownerGeneration, leaseId: d.state === 'active' ? d.activeLeaseId : null,
        armed: d.state === 'active', appliedCount: d.appliedCount, neutralCount: d.neutralCount, lastFault: d.lastFault,
      },
    });
  }

  tick(now = this.now()) {
    if (this.closed) return [];
    const expired = [];
    for (const d of this.devices.values()) {
      if (d.state === 'active' && d.leaseDeadlineMs > 0 && now >= d.leaseDeadlineMs) expired.push(d);
    }
    if (!expired.length) return [];
    let earliest = Infinity;
    let observedAll = true;
    const entries = [];
    for (const d of expired) {
      if (d.leaseDeadlineMs < earliest) earliest = d.leaseDeadlineMs;
      d.activeLeaseId = null;
      d.armed = false;
      d.leaseDeadlineMs = 0;
      const ok = !d.fault.neutralize;
      if (ok) {
        d.state = 'neutral';
        d.lastFault = null;
        d.neutralCount += 1;
        this._stats.neutralized += 1;
      } else {
        d.state = 'fault';
        d.lastFault = 'DEVICE_NEUTRAL_TIMEOUT';
        observedAll = false;
      }
      entries.push({handle: d.handle, type: d.type, logicalSlot: d.logicalSlot, neutralObserved: ok});
    }
    const overdueMs = Math.max(0, now - earliest);
    this.watchdogCount += 1;
    this._stats.watchdog += 1;
    this.lastWatchdogAtMs = now;
    this.lastWatchdogOverdueMs = overdueMs;
    return [{
      v: PROTOCOL_VERSION, event: 'watchdog',
      data: {reason: 'DEVICE_LEASE_EXPIRED', leaseMs: this.leaseMs, atMs: now, overdueMs, neutralObserved: observedAll, devices: entries},
    }];
  }

  shutdown() {
    if (this.closed) return 0;
    this.closed = true;
    this.emergency = true;
    let count = 0;
    for (const d of this.devices.values()) {
      if (d.state !== 'active' && d.state !== 'fault') continue;
      d.activeLeaseId = null;
      d.armed = false;
      d.leaseDeadlineMs = 0;
      if (!d.fault.neutralize) {
        d.state = 'neutral';
        d.lastFault = null;
        d.neutralCount += 1;
        this._stats.neutralized += 1;
      } else {
        d.state = 'fault';
        d.lastFault = 'DEVICE_NEUTRAL_TIMEOUT';
      }
      count++;
    }
    return count;
  }
}

// ---------------------------------------------------------------------------
// Synchronous VirtualInputBackend adapter for the model (DeviceManager /
// PlayCoordinator). It drives the in-process MockDeviceHost via framed JSON
// and maps typed outcomes into the model error contract. It is L0-only: it
// never spawns a process and is never an automatic fallback.
// ---------------------------------------------------------------------------
function toHostReport(report) {
  if (!isPlain(report)) return report;
  if (report.type === 'pad' || report.type === 'gamepad') {
    return {
      type: 'gamepad',
      buttons: Array.isArray(report.buttons) ? [...report.buttons] : report.buttons,
      axes: Array.isArray(report.axes) ? [...report.axes] : report.axes,
      triggers: Array.isArray(report.triggers) ? [...report.triggers] : report.triggers,
    };
  }
  if (report.type === 'keyboard') {
    return {type: 'keyboard', keys: Array.isArray(report.keys) ? [...report.keys] : report.keys, modifiers: report.modifiers};
  }
  if (report.type === 'mouse') {
    return {type: 'mouse', buttons: report.buttons, dx: report.dx, dy: report.dy, wheel: report.wheel};
  }
  return {...report};
}

class DeviceHostModelBackend {
  constructor({sessionRef = 'model-session', hostEpoch = 0, leaseMs = DEFAULT_LEASE_MS, peer = null} = {}) {
    this.sessionRef = typeof sessionRef === 'string' && ID_RE.test(sessionRef) ? sessionRef : 'model-session';
    this.hostEpoch = validInt(hostEpoch, 0, MAX_EPOCH) ? hostEpoch : 0;
    this.peer = peer || new MockDeviceHost({leaseMs});
    this.tokens = new Map();
    this.contexts = new Map();
    this.slots = new Map();
    this._seq = 0;
    this._reqSeq = 0;
    this._slotFallback = 0;
  }

  _request(op, fields = {}) {
    const req = buildRequest(op, fields, 'm' + (++this._reqSeq));
    let reply;
    try {
      reply = JSON.parse(this.peer.handleLine(JSON.stringify(req)));
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'MOCK_PEER'};
    }
    return reply;
  }

  _mapError(reply) {
    const code = reply && typeof reply.code === 'string' ? reply.code : 'BACKEND_ERROR';
    if (READINESS_REASON[code]) {
      return {ok: false, code: 'BACKEND_ERROR', status: code, reason: READINESS_REASON[code], detail: reply.detail || code};
    }
    if (code === 'BACKEND_ERROR') {
      const out = {ok: false, code: 'BACKEND_ERROR', reason: reply.reason || 'BACKEND_ERROR', detail: reply.detail || 'BACKEND_ERROR'};
      if (reply.neutralObserved !== undefined) out.neutralObserved = !!reply.neutralObserved;
      return out;
    }
    const mapped = ERROR_CODES.includes(code) ? code : 'BACKEND_ERROR';
    const out = {ok: false, code: mapped, detail: reply.detail || code};
    if (reply.reason) out.reason = reply.reason;
    if (reply.status) out.status = reply.status;
    if (reply.state) out.state = reply.state;
    if (reply.neutralObserved !== undefined) out.neutralObserved = !!reply.neutralObserved;
    return out;
  }

  supportsProfile(type, profile) {
    const hostType = hostTypeOf(type);
    return !!hostType && HOST_PROFILE_BY_TYPE[hostType] === profile;
  }

  defaultProfile(type) {
    const hostType = hostTypeOf(type);
    return hostType ? HOST_PROFILE_BY_TYPE[hostType] : null;
  }

  info() {
    const reply = this._request('getInfo');
    if (!reply.ok) {
      return {
        backend: 'devicehost-mock', version: 'unavailable',
        capabilities: {gamepad: false, keyboard: false, mouse: false},
        xinput: {limit: XINPUT_LIMIT, physical: [], occupied: [], free: []},
        profiles: {pad: [], keyboard: [], mouse: []},
      };
    }
    return {
      backend: 'devicehost-mock', version: reply.version, capabilities: {...reply.capabilities},
      xinput: {
        limit: reply.xinput.limit, physical: [...reply.xinput.physical],
        occupied: [...reply.xinput.occupied], free: [...reply.xinput.free],
      },
      profiles: {
        pad: [...reply.profiles.gamepad], keyboard: [...reply.profiles.keyboard], mouse: [...reply.profiles.mouse],
      },
    };
  }

  _resolveSlot(requested) {
    if (validInt(requested, 1, 8)) return requested;
    for (let i = 1; i <= 8; i++) if (!this.slots.has(i)) return i;
    return null;
  }

  createDevice({type, profile, identityKey, ownerEpoch, logicalSlot, slot} = {}) {
    const hostType = hostTypeOf(type);
    if (!hostType) return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'type'};
    const chosen = profile === undefined || profile === null ? this.defaultProfile(type) : profile;
    if (!this.supportsProfile(type, chosen)) {
      return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'};
    }
    const wantedSlot = this._resolveSlot(logicalSlot !== undefined ? logicalSlot : slot);
    if (wantedSlot === null) return {ok: false, code: 'NO_SLOT', reason: 'NO_XINPUT_SLOT', detail: 'SLOT'};
    const epoch = ownerEpoch === undefined ? this.hostEpoch : ownerEpoch;
    const leaseId = 'init-' + (++this._seq);
    const reply = this._request('createDevice', {
      sessionRef: this.sessionRef, hostEpoch: epoch, ownerGeneration: 1, leaseId,
      logicalSlot: wantedSlot, type: hostType, profile: chosen, identityKey,
    });
    if (!reply.ok) return this._mapError(reply);
    const context = {
      handle: reply.handle, token: reply.token, sessionRef: this.sessionRef, hostEpoch: epoch,
      hostType, profile: chosen, logicalSlot: wantedSlot, identityKey,
      ownerGeneration: 1, generation: null, leaseId, armed: false, xinputIndex: reply.xinputIndex,
    };
    this.contexts.set(reply.handle, context);
    this.tokens.set(reply.handle, reply.token);
    this.slots.set(wantedSlot, reply.handle);
    return {
      ok: true, handle: reply.handle, xinputIndex: reply.xinputIndex, identityToken: reply.identityToken,
      backend: 'devicehost-mock', profile: reply.profile,
    };
  }

  updateProfile(handle, profile) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    if (!this.supportsProfile(context.hostType, profile)) {
      return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'};
    }
    if (profile !== context.profile) {
      return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'};
    }
    return {ok: true, handle, unchanged: true};
  }

  arm(handle, {generation, ownerEpoch} = {}) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    if (!validInt(generation, 1, MAX_EPOCH)) return {ok: false, code: 'INVALID_ARGUMENT', detail: 'generation'};
    if (ownerEpoch !== undefined && ownerEpoch !== context.hostEpoch) {
      return {ok: false, code: 'STALE_EPOCH', detail: 'EPOCH'};
    }
    context.generation = generation;
    context.ownerGeneration = generation;
    context.leaseId = 'lease-' + (++this._seq);
    context.armed = true;
    return {ok: true, handle, state: 'active', generation, xinputIndex: context.xinputIndex};
  }

  applyInput(handle, {generation, report, ownerEpoch} = {}) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    if (ownerEpoch !== undefined && ownerEpoch !== context.hostEpoch) {
      return {ok: false, code: 'STALE_EPOCH', detail: 'EPOCH'};
    }
    if (!context.armed || !Number.isInteger(generation) || generation !== context.generation) {
      return {ok: false, code: 'STALE_GENERATION', reason: 'STALE_GENERATION', detail: 'ARMED_GENERATION'};
    }
    const reply = this._request('applyInput', {
      handle: context.handle, token: context.token, sessionRef: context.sessionRef, hostEpoch: context.hostEpoch,
      ownerGeneration: context.ownerGeneration, leaseId: context.leaseId, type: context.hostType,
      logicalSlot: context.logicalSlot, report: toHostReport(report),
    });
    if (!reply.ok) {
      if (reply.code === 'BACKEND_ERROR' || reply.code === 'STALE_GENERATION' || reply.code === 'STALE_EPOCH' ||
          reply.code === 'STALE_SESSION' || reply.code === 'INVALID_STATE' || reply.code === 'NOT_AUTHORIZED' ||
          reply.code === 'NOT_FOUND' || reply.code === 'FRAME_TOO_LARGE') {
        if (reply.code === 'BACKEND_ERROR') context.armed = false;
        return this._mapError(reply);
      }
      return this._mapError(reply);
    }
    return {
      ok: true, handle: reply.handle, state: 'active', generation, appliedCount: reply.appliedCount,
      xinputIndex: reply.xinputIndex,
    };
  }

  neutralize(handle) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    const reply = this._request('neutralizeInput', {
      handle: context.handle, token: context.token, sessionRef: context.sessionRef, hostEpoch: context.hostEpoch,
    });
    context.armed = false;
    if (!reply.ok) return this._mapError(reply);
    return {ok: true, handle, state: 'neutral', unchanged: reply.unchanged, neutralized: true};
  }

  destroyDevice(handle) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    const reply = this._request('destroyDevice', {
      handle: context.handle, token: context.token, sessionRef: context.sessionRef, hostEpoch: context.hostEpoch,
    });
    if (!reply.ok) return this._mapError(reply);
    this.contexts.delete(handle);
    this.tokens.delete(handle);
    if (this.slots.get(context.logicalSlot) === handle) this.slots.delete(context.logicalSlot);
    return {ok: true, handle, state: 'destroyed', unchanged: false};
  }

  health(handle) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    const reply = this._request('getDeviceState', {
      handle: context.handle, token: context.token, sessionRef: context.sessionRef, hostEpoch: context.hostEpoch,
    });
    if (!reply.ok) return this._mapError(reply);
    return {ok: true, healthy: reply.device.state !== 'fault', state: reply.device.state, handle};
  }

  emergencyStop({clear = false} = {}) {
    const reply = this._request('emergencyStop', clear === true ? {clear: true} : {});
    if (!reply.ok) return this._mapError(reply);
    if (reply.emergency || clear === true) {
      for (const context of this.contexts.values()) context.armed = false;
    }
    return {
      ok: true, emergency: reply.emergency, cleared: reply.cleared,
      neutralizedCount: reply.neutralizedCount, neutralObserved: reply.neutralObserved,
      devices: reply.devices.map(d => ({...d})),
    };
  }

  close() {
    return this.peer.shutdown('CLOSE');
  }
}

// ---------------------------------------------------------------------------
// A03 elevation guard. A full runtime privilege split (broker/service vs
// elevated DeviceHost) requires an explicit owner decision; this helper only
// detects whether the current process already runs with an elevated token
// (High/System integrity level) so the real-backend child cannot silently
// inherit the admin token. Uses only a local `whoami /groups` probe, cached;
// fails closed (true) when the probe cannot prove a non-elevated token.
// ---------------------------------------------------------------------------
let parentElevationCache = null;
function isParentElevated() {
  if (parentElevationCache !== null) return parentElevationCache;
  if (process.platform !== 'win32') {
    parentElevationCache = false;
    return parentElevationCache;
  }
  try {
    const result = spawnSync('whoami', ['/groups'], {
      encoding: 'utf8', timeout: 3000, windowsHide: true, shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (!result || result.error || result.status !== 0 || typeof result.stdout !== 'string') {
      parentElevationCache = true;
      return parentElevationCache;
    }
    parentElevationCache = /\bS-1-16-(?:12288|16384)\b/.test(result.stdout);
    return parentElevationCache;
  } catch {
    parentElevationCache = true;
    return parentElevationCache;
  }
}

// ---------------------------------------------------------------------------
// Async DeviceHostClient: spawns the trusted local DeviceHost executable with
// private stdin/stdout pipes, correlates request/reply ids, enforces bounded
// frames, deadlines and pending limits, validates every reply/event, and
// fails closed (typed error, kill, no restart, no legacy fallback) on any
// protocol violation or child exit.
//
// Runtime privilege split needs an owner decision (broker/service vs elevated
// DeviceHost). Until then the client refuses to spawn a real-backend child
// from an elevated parent unless allowElevatedParent is explicitly opted in for
// an approved test/flow; mock mode is allowed regardless of elevation.
// ---------------------------------------------------------------------------
class DeviceHostClient {
  constructor({
    launch, spawn: spawnFn = spawn, requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    startTimeoutMs = 2000, maxPending = MAX_PENDING, maxFrameBytes = MAX_FRAME_BYTES, onEvent = null,
    elevationCheck = null, allowElevatedParent = false,
  } = {}) {
    if (!launch || typeof launch.command !== 'string' || launch.command.length < 1 ||
        !Array.isArray(launch.args) || !launch.args.every(a => typeof a === 'string')) {
      throw new TypeError('DeviceHostClient requires {command,args} launch');
    }
    if (typeof spawnFn !== 'function') throw new TypeError('spawn must be a function');
    if (elevationCheck !== null && typeof elevationCheck !== 'function') {
      throw new TypeError('elevationCheck must be a function');
    }
    this.launch = {
      command: launch.command, args: [...launch.args], cwd: launch.cwd,
      env: launch.env ? {...launch.env} : undefined,
    };
    this.spawnFn = spawnFn;
    this.elevationCheck = elevationCheck || isParentElevated;
    this.allowElevatedParent = allowElevatedParent === true;
    this.realBackend = launch.mode === 'real' || this.launch.args.includes('--allow-real-backend');
    this.requestTimeoutMs = validInt(requestTimeoutMs, 10, 60000) ? requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS;
    this.startTimeoutMs = validInt(startTimeoutMs, 10, 60000) ? startTimeoutMs : 2000;
    this.maxPending = validInt(maxPending, 1, 256) ? maxPending : MAX_PENDING;
    this.maxFrameBytes = validInt(maxFrameBytes, 256, MAX_FRAME_BYTES) ? maxFrameBytes : MAX_FRAME_BYTES;
    this.onEvent = typeof onEvent === 'function' ? onEvent : null;
    this._child = null;
    this._alive = false;
    this._failed = null;
    this._exited = false;
    this._closing = false;
    this._pending = new Map();
    this._seq = 0;
    this._buffer = Buffer.alloc(0);
    this._stderrBytes = 0;
    this._stderr = '';
    this._exitInfo = null;
    this._spawnError = null;
    this._lastWatchdog = null;
    this._exitWaiters = [];
  }

  get alive() { return this._alive && !this._failed; }
  get lastWatchdog() { return this._lastWatchdog ? JSON.parse(JSON.stringify(this._lastWatchdog)) : null; }
  get failure() { return this._failed; }

  // Bounded child diagnostics for UI/logs: process exit code/signal and the
  // last stderr text (for example a missing runtime or an HIDMaestro error).
  // Never contains stdin/stdout protocol frames.
  diagnostics() {
    const out = {};
    if (this._exitInfo) {
      if (this._exitInfo.code !== null) out.exitCode = this._exitInfo.code;
      if (this._exitInfo.signal) out.signal = this._exitInfo.signal;
    }
    const stderr = sanitizeHostStderr(this._stderr);
    if (stderr) out.stderr = stderr;
    if (this._spawnError) out.spawnError = this._spawnError.slice(0, 240);
    return out;
  }

  _resetDiagnostics() {
    this._stderr = '';
    this._exitInfo = null;
    this._spawnError = null;
  }

  // A failed hello/start often kills the child just before its exit event
  // arrives. Wait briefly so the real exit code and stderr reach the typed
  // failure instead of reporting only a generic HELLO_FAILED/REQUEST_TIMEOUT.
  _awaitExit(timeoutMs = 250) {
    if (this._exited || !this._child) return Promise.resolve();
    const waitMs = validInt(timeoutMs, 10, 2000) ? timeoutMs : 250;
    return new Promise(resolve => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, waitMs);
      if (timer.unref) timer.unref();
      this._exitWaiters.push(finish);
      if (this._exited) finish();
    });
  }

  _appendStderr(chunk) {
    if (!chunk || typeof chunk.length !== 'number' || chunk.length === 0) return;
    this._stderr += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
    if (this._stderr.length > 8192) this._stderr = this._stderr.slice(-8192);
  }

  _emit(event) {
    if (!this.onEvent) return;
    try { this.onEvent(Object.freeze({...event})); } catch { /* diagnostics never affect control flow */ }
  }

  _pendingDetail(detail) {
    if (detail === 'REQUEST_TIMEOUT') return 'REQUEST_TIMEOUT';
    if (detail === 'DEVICE_HOST_EXIT' || detail === 'HOST_EXIT') return 'DEVICE_HOST_EXIT';
    if (detail === 'ELEVATED_PARENT_FORBIDDEN') return 'NOT_STARTED';
    if (['SPAWN_FAILED', 'SPAWN_ERROR', 'STDIN_ERROR', 'NOT_STARTED'].includes(detail)) return detail === 'NOT_STARTED' ? 'NOT_STARTED' : 'HOST_UNAVAILABLE';
    return 'PROTOCOL_ERROR';
  }

  _rejectPending(detail) {
    const entries = [...this._pending.values()];
    this._pending.clear();
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.resolve({ok: false, code: 'BACKEND_ERROR', detail});
    }
  }

  _killChild() {
    if (!this._child) return;
    try {
      if (this._child.exitCode === null || this._child.exitCode === undefined) this._child.kill();
    } catch { /* ignore */ }
  }

  _failClosed(detail, {emit = true} = {}) {
    if (this._failed) return;
    this._failed = detail;
    this._alive = false;
    const pendingDetail = this._pendingDetail(detail);
    this._rejectPending(pendingDetail);
    const child = this._child;
    this._killChild();
    if (emit) this._emit({type: 'closed', detail: pendingDetail});
    if (child && child.exitCode === null && this._closing) {
      // waiters are resolved by the child exit event or close() timeout
    }
  }

  _protocolViolation(detail) {
    if (this._failed) return;
    this._failClosed('PROTOCOL_ERROR', {emit: false});
    this._emit({type: 'protocol_error', detail: String(detail).slice(0, 64)});
    this._emit({type: 'closed', detail: 'PROTOCOL_ERROR'});
  }

  _onExit(code, signal) {
    if (this._exited) return;
    this._exited = true;
    const expected = this._closing;
    this._alive = false;
    this._exitInfo = {code: Number.isInteger(code) ? code : null, signal: signal ? String(signal) : null};
    this._rejectPending('DEVICE_HOST_EXIT');
    this._emit({type: 'exit', code: code ?? null, signal: signal || null, expected, ...this.diagnostics()});
    this._emit({type: 'closed', detail: 'DEVICE_HOST_EXIT'});
    const waiters = this._exitWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  _onData(chunk) {
    if (this._failed) return;
    this._buffer = Buffer.concat([this._buffer, chunk]);
    while (true) {
      const nl = this._buffer.indexOf(0x0a);
      if (nl < 0) {
        if (this._buffer.length > this.maxFrameBytes) this._protocolViolation('FRAME_TOO_LARGE');
        return;
      }
      const lineBuf = this._buffer.subarray(0, nl);
      this._buffer = this._buffer.subarray(nl + 1);
      if (lineBuf.length > this.maxFrameBytes) {
        this._protocolViolation('FRAME_TOO_LARGE');
        return;
      }
      let line = lineBuf.toString('utf8');
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) {
        this._protocolViolation('EMPTY_FRAME');
        return;
      }
      this._onLine(line);
      if (this._failed) return;
    }
  }

  _onLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch { this._protocolViolation('MALFORMED_JSON'); return; }
    if (!isPlain(msg)) { this._protocolViolation('MALFORMED_FRAME'); return; }
    if (Object.hasOwn(msg, 'event')) {
      if (!validateWatchdogEvent(msg)) { this._protocolViolation('INVALID_EVENT'); return; }
      this._lastWatchdog = {...msg.data, devices: msg.data.devices.map(d => ({...d}))};
      this._emit({type: 'watchdog', ...msg.data});
      return;
    }
    if (!Object.hasOwn(msg, 'id')) { this._protocolViolation('UNKNOWN_FRAME'); return; }
    if (typeof msg.id !== 'string') { this._protocolViolation('INVALID_ID'); return; }
    const entry = this._pending.get(msg.id);
    if (!entry) { this._protocolViolation('UNKNOWN_REPLY_ID'); return; }
    this._pending.delete(msg.id);
    if (entry.timer) clearTimeout(entry.timer);
    const checked = validateHostReply(entry.req, msg);
    if (!checked.ok) {
      entry.resolve({ok: false, code: 'BACKEND_ERROR', detail: 'PROTOCOL_ERROR'});
      this._protocolViolation(checked.detail || 'INVALID_REPLY');
      return;
    }
    entry.resolve(checked.reply);
  }

  _spawn() {
    this._resetDiagnostics();
    this._child = this.spawnFn(this.launch.command, this.launch.args, {
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false,
      cwd: this.launch.cwd, env: {...process.env, ...(this.launch.env || {})},
    });
    this._alive = true;
    this._exited = false;
    this._failed = null;
    this._closing = false;
    this._buffer = Buffer.alloc(0);
    this._stderrBytes = 0;
    const child = this._child;
    if (child.stdout) {
      child.stdout.on('data', chunk => this._onData(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
      child.stdout.on('error', () => this._protocolViolation('STDOUT_ERROR'));
    }
    if (child.stderr) {
      child.stderr.on('data', chunk => {
        this._stderrBytes += chunk && chunk.length ? chunk.length : 0;
        this._appendStderr(chunk);
      });
      child.stderr.on('error', () => {});
    }
    if (child.stdin) {
      child.stdin.on('error', () => {
        if (!this._failed) this._failClosed('STDIN_ERROR');
      });
    }
    child.on('error', error => {
      const code = error && typeof error === 'object' && error.code ? String(error.code).slice(0, 48) : '';
      const message = error && typeof error === 'object' && error.message ? String(error.message) : String(error || '');
      this._spawnError = [code, message].filter(Boolean).join(': ').slice(0, 240) || 'SPAWN_ERROR';
      this._failClosed('SPAWN_ERROR');
    });
    child.on('exit', (code, signal) => this._onExit(code, signal));
    child.on('close', (code, signal) => this._onExit(code, signal));
  }

  async start() {
    if (this._child) {
      if (this._failed) return {ok: false, code: 'BACKEND_ERROR', detail: this._pendingDetail(this._failed)};
      return this.request('hello', {});
    }
    // A03: never inherit an elevated admin token into the real-backend child
    // silently. The mock host is safe and stays allowed in an elevated shell.
    if (this.realBackend && !this.allowElevatedParent) {
      let elevated = true;
      try { elevated = this.elevationCheck() === true; } catch { elevated = true; }
      if (elevated) {
        this._failed = 'ELEVATED_PARENT_FORBIDDEN';
        this._alive = false;
        this._emit({type: 'closed', detail: 'ELEVATED_PARENT_FORBIDDEN'});
        return {ok: false, code: 'NOT_ELEVATED', detail: 'ELEVATED_PARENT_FORBIDDEN', reason: 'ELEVATION_FORK_REQUIRED'};
      }
    }
    try {
      this._spawn();
    } catch (error) {
      const code = error && typeof error === 'object' && error.code ? String(error.code).slice(0, 48) : '';
      const message = error && typeof error === 'object' && error.message ? String(error.message) : String(error || '');
      this._spawnError = [code, message].filter(Boolean).join(': ').slice(0, 240) || 'SPAWN_FAILED';
      this._failed = 'SPAWN_FAILED';
      this._alive = false;
      return {ok: false, code: 'BACKEND_ERROR', detail: 'SPAWN_FAILED', spawnError: this._spawnError};
    }
    const hello = await this.request('hello', {}, {timeoutMs: this.startTimeoutMs});
    if (!hello.ok) {
      const early = this.diagnostics();
      this._failClosed('HELLO_FAILED');
      await this._awaitExit(250);
      return {...hello, ...early, ...this.diagnostics()};
    }
    if (hello.protocol !== PROTOCOL_VERSION) {
      this._failClosed('HELLO_PROTOCOL');
      return {ok: false, code: 'BACKEND_ERROR', detail: 'PROTOCOL_ERROR'};
    }
    return hello;
  }

  request(op, fields = {}, {timeoutMs} = {}) {
    return new Promise(resolve => {
      try {
        if (!this._child || this._failed || !this._alive) {
          const detail = this._failed ? this._pendingDetail(this._failed)
            : this._exited ? 'DEVICE_HOST_EXIT' : 'NOT_STARTED';
          resolve({ok: false, code: 'BACKEND_ERROR', detail});
          return;
        }
        const id = 'c' + (++this._seq);
        const req = buildRequest(op, fields, id);
        const checked = validateHostRequest(req);
        if (!checked.ok) {
          resolve({ok: false, code: checked.code, detail: checked.detail});
          return;
        }
        const line = JSON.stringify(req);
        if (Buffer.byteLength(line, 'utf8') > this.maxFrameBytes) {
          resolve({ok: false, code: 'FRAME_TOO_LARGE', detail: 'FRAME'});
          return;
        }
        if (this._pending.size >= this.maxPending) {
          resolve({ok: false, code: 'BACKEND_ERROR', detail: 'QUEUE_FULL'});
          return;
        }
        const ttl = validInt(timeoutMs, 10, 60000) ? timeoutMs : this.requestTimeoutMs;
        const entry = {req, resolve, timer: null};
        entry.timer = setTimeout(() => {
          if (!this._pending.has(id)) return;
          this._pending.delete(id);
          resolve({ok: false, code: 'BACKEND_ERROR', detail: 'REQUEST_TIMEOUT'});
          this._failClosed('REQUEST_TIMEOUT');
        }, ttl);
        this._pending.set(id, entry);
        try {
          this._child.stdin.write(line + '\n');
        } catch {
          this._pending.delete(id);
          clearTimeout(entry.timer);
          resolve({ok: false, code: 'BACKEND_ERROR', detail: 'STDIN_ERROR'});
          this._failClosed('STDIN_ERROR');
        }
      } catch {
        resolve({ok: false, code: 'BACKEND_ERROR', detail: 'CLIENT_ERROR'});
      }
    });
  }

  async close({emergency = true, timeoutMs = 350} = {}) {
    if (!this._child) {
      this._alive = false;
      return {ok: true, alreadyClosed: true};
    }
    this._closing = true;
    let stopReply = null;
    if (this._alive && !this._failed && emergency) {
      stopReply = await this.request('emergencyStop', {}, {timeoutMs: Math.min(Math.max(50, timeoutMs), this.requestTimeoutMs)});
    }
    const child = this._child;
    if (child && !this._exited) {
      try { if (child.stdin && !child.stdin.destroyed) child.stdin.end(); } catch { /* ignore */ }
      const waitMs = validInt(timeoutMs, 50, 5000) ? timeoutMs : 350;
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (done) return; done = true; clearTimeout(timer); resolve(); };
        const timer = setTimeout(() => {
          if (child.exitCode === null || child.exitCode === undefined) {
            try { child.kill(); } catch { /* ignore */ }
          }
          finish();
        }, waitMs);
        this._exitWaiters.push(finish);
        if (this._exited) finish();
      });
    }
    this._alive = false;
    this._rejectPending('DEVICE_HOST_EXIT');
    if (child && (child.exitCode === null || child.exitCode === undefined)) {
      try { child.kill(); } catch { /* ignore */ }
    }
    this._exited = true;
    return {ok: true, emergency: stopReply};
  }
}

// ---------------------------------------------------------------------------
// Async VirtualInputBackend adapter over DeviceHostClient. Operations mirror
// MockDeviceBackend/VirtualInputBackend names and return typed results; raw
// host codes (including NEEDS_INSTALL/INCOMPATIBLE) are preserved so callers
// can distinguish readiness from faults. No automatic fallback to mock/legacy.
// ---------------------------------------------------------------------------
class HidMaestroBackend {
  constructor({client, sessionRef = 'session-1', hostEpoch = 0} = {}) {
    if (!client || typeof client.request !== 'function') throw new TypeError('HidMaestroBackend requires a DeviceHostClient');
    this.client = client;
    this.sessionRef = typeof sessionRef === 'string' && ID_RE.test(sessionRef) ? sessionRef : 'session-1';
    this.hostEpoch = validInt(hostEpoch, 0, MAX_EPOCH) ? hostEpoch : 0;
    this.contexts = new Map();
    this._leaseSeq = 0;
  }

  _request(op, fields = {}, opts) {
    return this.client.request(op, fields, opts);
  }

  async start(opts) { return this.client.start(opts); }
  hello() { return this._request('hello'); }
  healthCheck() { return this._request('healthCheck'); }
  async health() { return this.healthCheck(); }
  getInfo() { return this._request('getInfo'); }
  probe() { return this._request('probe'); }

  _defaultLease() { return 'lease-' + (++this._leaseSeq); }

  newLease(handle, {ownerGeneration} = {}) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    if (ownerGeneration !== undefined && !validInt(ownerGeneration, 1, MAX_EPOCH)) {
      return {ok: false, code: 'INVALID_ARGUMENT', detail: 'OWNER_GENERATION'};
    }
    if (ownerGeneration !== undefined) context.ownerGeneration = ownerGeneration;
    context.leaseId = this._defaultLease();
    return {ok: true, handle, ownerGeneration: context.ownerGeneration, leaseId: context.leaseId};
  }

  async createDevice({
    type, profile, identityKey, logicalSlot,
    sessionRef = this.sessionRef, hostEpoch = this.hostEpoch, ownerGeneration = 1, leaseId,
  } = {}) {
    const hostType = hostTypeOf(type);
    const chosen = profile === undefined || profile === null ? (hostType ? HOST_PROFILE_BY_TYPE[hostType] : profile) : profile;
    const lease = leaseId === undefined ? 'init-' + (++this._leaseSeq) : leaseId;
    const reply = await this._request('createDevice', {
      sessionRef, hostEpoch, ownerGeneration, leaseId: lease,
      logicalSlot, type: hostType || type, profile: chosen, identityKey,
    }, {timeoutMs: LIFECYCLE_REQUEST_TIMEOUT_MS});
    if (!reply.ok) return reply;
    this.contexts.set(reply.handle, {
      handle: reply.handle, token: reply.token, sessionRef, hostEpoch, hostType: reply.type,
      profile: reply.profile, logicalSlot: reply.logicalSlot, identityKey: reply.identityKey,
      ownerGeneration, leaseId: lease, armed: false, xinputIndex: reply.xinputIndex,
    });
    return reply;
  }

  async applyInput({
    handle, report, ownerGeneration, leaseId, sessionRef, hostEpoch, type, logicalSlot,
  } = {}) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    const generation = ownerGeneration === undefined ? context.ownerGeneration : ownerGeneration;
    const lease = leaseId === undefined ? context.leaseId : leaseId;
    const reply = await this._request('applyInput', {
      handle: context.handle, token: context.token,
      sessionRef: sessionRef === undefined ? context.sessionRef : sessionRef,
      hostEpoch: hostEpoch === undefined ? context.hostEpoch : hostEpoch,
      ownerGeneration: generation, leaseId: lease,
      type: type === undefined ? context.hostType : (hostTypeOf(type) || type),
      logicalSlot: logicalSlot === undefined ? context.logicalSlot : logicalSlot,
      report: toHostReport(report),
    });
    if (reply.ok) {
      context.ownerGeneration = reply.ownerGeneration;
      context.leaseId = reply.leaseId;
      context.armed = true;
    }
    return reply;
  }

  async neutralizeInput({handle} = {}) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    const reply = await this._request('neutralizeInput', {
      handle: context.handle, token: context.token, sessionRef: context.sessionRef, hostEpoch: context.hostEpoch,
    });
    if (reply.ok) context.armed = false;
    return reply;
  }

  async destroyDevice({handle} = {}) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    const reply = await this._request('destroyDevice', {
      handle: context.handle, token: context.token, sessionRef: context.sessionRef, hostEpoch: context.hostEpoch,
    }, {timeoutMs: LIFECYCLE_REQUEST_TIMEOUT_MS});
    if (reply.ok) this.contexts.delete(handle);
    return reply;
  }

  async getDeviceState({handle} = {}) {
    const context = this.contexts.get(handle);
    if (!context) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    return this._request('getDeviceState', {
      handle: context.handle, token: context.token, sessionRef: context.sessionRef, hostEpoch: context.hostEpoch,
    });
  }

  // A05: stable-key reclaim of an orphaned virtual device. Input is validated
  // locally (bad keys never reach the host), a key still live in this backend
  // instance is refused as CONFLICT/IDENTITY_ACTIVE, and only the newly created
  // handle is neutralized and destroyed; other handles (even with the same key
  // in a foreign session) are never touched. This method is exercised only
  // against the mock/fake host in tests; it is not a driver installer/repair.
  async reclaimIdentity({
    identityKey, type, profile, logicalSlot,
    sessionRef = this.sessionRef, hostEpoch = this.hostEpoch, ownerGeneration = 1,
  } = {}) {
    if (typeof identityKey !== 'string' || !IDENTITY_RE.test(identityKey)) {
      return {ok: false, code: 'INVALID_ARGUMENT', detail: 'IDENTITY_KEY'};
    }
    const hostType = hostTypeOf(type);
    if (!hostType) return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'type'};
    const chosen = profile === undefined || profile === null ? HOST_PROFILE_BY_TYPE[hostType] : profile;
    if (typeof chosen !== 'string' || !HOST_PROFILE_SET.has(chosen) || HOST_PROFILE_BY_TYPE[hostType] !== chosen) {
      return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'};
    }
    if (!validInt(logicalSlot, 1, 8)) return {ok: false, code: 'INVALID_ARGUMENT', detail: 'LOGICAL_SLOT'};
    if (!validInt(ownerGeneration, 1, MAX_EPOCH)) return {ok: false, code: 'INVALID_ARGUMENT', detail: 'OWNER_GENERATION'};
    for (const context of this.contexts.values()) {
      if (context.identityKey === identityKey) {
        return {ok: false, code: 'CONFLICT', detail: 'IDENTITY_ACTIVE', reason: 'CONFLICT'};
      }
    }
    const created = await this.createDevice({
      type: hostType, profile: chosen, identityKey, logicalSlot, sessionRef, hostEpoch, ownerGeneration,
    });
    if (!created.ok) {
      return {
        ok: false, code: created.code || 'BACKEND_ERROR', detail: created.detail,
        reason: created.reason, stage: 'create',
      };
    }
    const handle = created.handle;
    const neutral = await this.neutralizeInput({handle});
    if (!neutral.ok) {
      return {
        ok: false, code: neutral.code || 'BACKEND_ERROR', detail: neutral.detail,
        reason: neutral.reason, stage: 'neutralize', handle, identityKey,
      };
    }
    const destroyed = await this.destroyDevice({handle});
    if (!destroyed.ok) {
      return {
        ok: false, code: destroyed.code || 'BACKEND_ERROR', detail: destroyed.detail,
        reason: destroyed.reason, stage: 'destroy', handle, identityKey,
      };
    }
    return {
      ok: true, reclaimed: true, handle, identityKey, identityToken: created.identityToken,
      type: hostType, profile: chosen, logicalSlot, neutralized: true, destroyed: true,
      neutralObserved: destroyed.neutralObserved === true,
    };
  }

  async emergencyStop({clear = false} = {}) {
    const reply = await this._request('emergencyStop', clear === true ? {clear: true} : {});
    if (reply.ok) {
      for (const context of this.contexts.values()) context.armed = false;
    }
    return reply;
  }

  close(opts) { return this.client.close(opts); }
}

// ---------------------------------------------------------------------------
// Model-facing host error mapping. Mirrors DeviceHostModelBackend._mapError
// and adds the typed NOT_ELEVATED contract (BACKEND_ERROR + status/reason)
// so synchronous callers never lose the readiness/elevation distinction.
// ---------------------------------------------------------------------------
function sanitizeHostStderr(value) {
  if (typeof value !== 'string') return '';
  const text = value
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > 480 ? '…' + text.slice(-479) : text;
}

function copyHostDiagnostics(source, out) {
  if (!source || typeof source !== 'object') return out;
  if (Number.isInteger(source.exitCode)) out.exitCode = source.exitCode;
  if (typeof source.signal === 'string' && /^[A-Za-z0-9_+.-]{1,32}$/.test(source.signal)) out.signal = source.signal;
  const stderr = sanitizeHostStderr(source.stderr);
  if (stderr) out.stderr = stderr;
  if (typeof source.spawnError === 'string' && source.spawnError.trim()) out.spawnError = source.spawnError.trim().slice(0, 240);
  return out;
}

function mapHostFailure(reply) {
  const code = reply && typeof reply.code === 'string' ? reply.code : 'BACKEND_ERROR';
  if (READINESS_REASON[code]) {
    return copyHostDiagnostics(reply, {
      ok: false, code: 'BACKEND_ERROR', status: code, reason: READINESS_REASON[code],
      detail: (reply && reply.detail) || code,
    });
  }
  if (code === 'NOT_ELEVATED') {
    return copyHostDiagnostics(reply, {
      ok: false, code: 'BACKEND_ERROR', status: 'NOT_ELEVATED', reason: 'ELEVATION_REQUIRED',
      detail: (reply && reply.detail) || 'ELEVATION_REQUIRED',
    });
  }
  if (code === 'BACKEND_ERROR') {
    const out = {
      ok: false, code: 'BACKEND_ERROR',
      reason: (reply && reply.reason) || 'BACKEND_ERROR',
      detail: (reply && reply.detail) || 'BACKEND_ERROR',
    };
    if (reply && typeof reply.status === 'string') out.status = reply.status;
    if (reply && reply.state !== undefined) out.state = reply.state;
    if (reply && reply.neutralObserved !== undefined) out.neutralObserved = !!reply.neutralObserved;
    return copyHostDiagnostics(reply, out);
  }
  const mapped = ERROR_CODES.includes(code) ? code : 'BACKEND_ERROR';
  const out = {ok: false, code: mapped, detail: (reply && reply.detail) || code};
  if (reply && reply.reason) out.reason = reply.reason;
  if (reply && reply.status) out.status = reply.status;
  if (reply && reply.state) out.state = reply.state;
  if (reply && reply.neutralObserved !== undefined) out.neutralObserved = !!reply.neutralObserved;
  return copyHostDiagnostics(reply, out);
}

function copyPlain(value) {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;
  try { return JSON.parse(JSON.stringify(value)); } catch {
    return Array.isArray(value) ? [...value] : {...value};
  }
}

function launchModeOf(launch) {
  if (!launch || typeof launch !== 'object') return 'unknown';
  const args = Array.isArray(launch.args) ? launch.args : [];
  if (launch.mode === 'mock' || args.includes('--mock')) return 'mock';
  if (launch.mode === 'real' || args.includes('--allow-real-backend')) return 'real';
  return 'unknown';
}

function normalizeHostMode(...modes) {
  for (const mode of modes) {
    if (mode === 'mock' || mode === 'real') return mode;
  }
  return 'unknown';
}

function failureFromClosedDetail(detail) {
  if (detail === 'ELEVATED_PARENT_FORBIDDEN') {
    return {
      ok: false, code: 'BACKEND_ERROR', status: 'NOT_ELEVATED',
      reason: 'ELEVATION_REQUIRED', detail: 'ELEVATED_PARENT_FORBIDDEN',
    };
  }
  if (detail === 'DEVICE_HOST_EXIT') {
    return {ok: false, code: 'BACKEND_ERROR', reason: 'DEVICE_HOST_EXIT', detail: 'DEVICE_HOST_EXIT'};
  }
  if (detail === 'PROTOCOL_ERROR') {
    return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'PROTOCOL_ERROR'};
  }
  const value = typeof detail === 'string' && detail.length > 0 ? detail : 'BACKEND_ERROR';
  return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: value};
}

// ---------------------------------------------------------------------------
// Synchronous "shadow" backend for PlayCoordinator/DeviceManager. It keeps
// the model's synchronous FSM intact: each mutating call records a local
// placeholder context (sh-...) and enqueues an effect on DeviceHostSupervisor
// without awaiting. Real host operations are serialized by the supervisor;
// the actual applyInput is sent by the runtime after transport.receive so the
// ACK is held until the host confirmed the report. Errors are always typed;
// nothing is thrown out of the model contract.
// ---------------------------------------------------------------------------
class ShadowDeviceBackend {
  constructor({supervisor} = {}) {
    this.supervisor = supervisor || null;
    this.contexts = new Map();
    this.slots = new Map();
  }

  supportsProfile(type, profile) {
    const hostType = hostTypeOf(type);
    return !!hostType && HOST_PROFILE_BY_TYPE[hostType] === profile;
  }

  defaultProfile(type) {
    const hostType = hostTypeOf(type);
    return hostType ? HOST_PROFILE_BY_TYPE[hostType] : null;
  }

  _mapError(reply) {
    return mapHostFailure(reply);
  }

  _statusSnapshot() {
    try {
      if (this.supervisor && typeof this.supervisor.status === 'function') return this.supervisor.status();
    } catch { /* diagnostics must not throw */ }
    return null;
  }

  _readyFailure() {
    const sup = this.supervisor;
    if (!sup || typeof sup !== 'object') {
      return {ok: false, code: 'INVALID_STATE', reason: 'BACKEND_ERROR', detail: 'NO_SUPERVISOR'};
    }
    try {
      if (typeof sup.readyRefusal === 'function') {
        const refusal = sup.readyRefusal();
        return refusal ? copyPlain(refusal) : null;
      }
      if (typeof sup.status === 'function') {
        const st = sup.status();
        if (!st || typeof st !== 'object') {
          return {ok: false, code: 'INVALID_STATE', reason: 'BACKEND_ERROR', detail: 'NOT_STARTED'};
        }
        if (st.failed) {
          return st.failure && typeof st.failure === 'object'
            ? mapHostFailure(st.failure)
            : {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'FAILED'};
        }
        if (!st.started) return {ok: false, code: 'INVALID_STATE', reason: 'BACKEND_ERROR', detail: 'NOT_STARTED'};
        if (st.readyForInput === true) return null;
        const info = st.info && typeof st.info === 'object' ? st.info : {};
        if (st.mode === 'mock') return {ok: false, code: 'UNSUPPORTED', reason: 'BACKEND_ERROR', detail: 'MOCK_NOT_ALLOWED'};
        if (READINESS_REASON[info.status]) {
          return {
            ok: false, code: 'BACKEND_ERROR', status: info.status,
            reason: READINESS_REASON[info.status], detail: info.status,
          };
        }
        if (info.status === 'READY' && info.elevated !== true) {
          return {
            ok: false, code: 'BACKEND_ERROR', status: 'NOT_ELEVATED',
            reason: 'ELEVATION_REQUIRED', detail: 'NOT_ELEVATED',
          };
        }
        return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'NOT_READY'};
      }
      const usable = ['queueEffect', 'create', 'arm', 'neutralize', 'destroy', 'emergencyStop']
        .some(name => typeof sup[name] === 'function');
      if (!usable) {
        return {ok: false, code: 'INVALID_STATE', reason: 'BACKEND_ERROR', detail: 'NO_SUPERVISOR'};
      }
      return null;
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SUPERVISOR_ERROR'};
    }
  }

  _enqueue(op, payload) {
    const sup = this.supervisor;
    try {
      if (!sup || typeof sup !== 'object') return null;
      let pending = null;
      if (typeof sup.queueEffect === 'function') pending = sup.queueEffect(op, payload);
      else if (typeof sup[op] === 'function') pending = sup[op](payload);
      if (pending && typeof pending.then === 'function') {
        // Shadow is synchronous and does not await effects; swallow rejections
        // defensively so a custom/fake supervisor cannot leak one.
        Promise.resolve(pending).catch(() => {});
        return pending;
      }
      return pending === undefined ? Promise.resolve() : pending;
    } catch {
      return null;
    }
  }

  _resolveSlot(requested) {
    if (requested !== undefined && requested !== null) {
      if (validInt(requested, 1, 8)) {
        if (this.slots.has(requested)) return {slot: null, detail: 'SLOT_OCCUPIED'};
        return {slot: requested};
      }
    }
    for (let i = 1; i <= 8; i++) if (!this.slots.has(i)) return {slot: i};
    return {slot: null, detail: 'SLOT'};
  }

  info() {
    try {
      const st = this._statusSnapshot();
      const info = st && st.info && typeof st.info === 'object' ? st.info : null;
      const capabilities = info && info.capabilities && typeof info.capabilities === 'object'
        ? {
          gamepad: info.capabilities.gamepad === true,
          keyboard: info.capabilities.keyboard === true,
          mouse: info.capabilities.mouse === true,
        }
        : {gamepad: false, keyboard: false, mouse: false};
      const profiles = info && info.profiles && typeof info.profiles === 'object'
        ? {
          pad: Array.isArray(info.profiles.gamepad) ? [...info.profiles.gamepad] : [],
          keyboard: Array.isArray(info.profiles.keyboard) ? [...info.profiles.keyboard] : [],
          mouse: Array.isArray(info.profiles.mouse) ? [...info.profiles.mouse] : [],
        }
        : {
          pad: [...HOST_PROFILES_BY_TYPE.gamepad],
          keyboard: [...HOST_PROFILES_BY_TYPE.keyboard],
          mouse: [...HOST_PROFILES_BY_TYPE.mouse],
        };
      const xinput = info && info.xinput && typeof info.xinput === 'object'
        ? {
          limit: validInt(info.xinput.limit, 1, 4) ? info.xinput.limit : XINPUT_LIMIT,
          physical: Array.isArray(info.xinput.physical) ? [...info.xinput.physical] : [],
          occupied: Array.isArray(info.xinput.occupied) ? [...info.xinput.occupied] : [],
          free: Array.isArray(info.xinput.free) ? [...info.xinput.free] : [],
        }
        : {limit: XINPUT_LIMIT, physical: [], occupied: [], free: []};
      return {
        backend: 'devicehost-shadow',
        version: info && typeof info.version === 'string' ? info.version : 'unavailable',
        mode: st && typeof st.mode === 'string' ? st.mode : 'unknown',
        ready: !!(st && st.readyForInput === true),
        capabilities,
        xinput,
        profiles,
      };
    } catch {
      return {
        backend: 'devicehost-shadow', version: 'unavailable', mode: 'unknown', ready: false,
        capabilities: {gamepad: false, keyboard: false, mouse: false},
        xinput: {limit: XINPUT_LIMIT, physical: [], occupied: [], free: []},
        profiles: {pad: [], keyboard: [], mouse: []},
      };
    }
  }

  createDevice(options = {}) {
    try {
      const ready = this._readyFailure();
      if (ready) return ready;
      const opts = options && typeof options === 'object' ? options : {};
      const {type, identityKey} = opts;
      const hostType = hostTypeOf(type);
      if (!hostType) return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'type'};
      const chosen = opts.profile === undefined || opts.profile === null ? this.defaultProfile(type) : opts.profile;
      if (!this.supportsProfile(type, chosen)) {
        return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'};
      }
      if (typeof identityKey !== 'string' || !IDENTITY_RE.test(identityKey)) {
        return {ok: false, code: 'INVALID_ARGUMENT', detail: 'identityKey'};
      }
      if (opts.ownerEpoch !== undefined && !validInt(opts.ownerEpoch, 0, MAX_EPOCH)) {
        return {ok: false, code: 'INVALID_ARGUMENT', detail: 'ownerEpoch'};
      }
      const ownerEpoch = opts.ownerEpoch === undefined ? 0 : opts.ownerEpoch;
      const slotRequested = opts.logicalSlot !== undefined ? opts.logicalSlot : opts.slot;
      const resolved = this._resolveSlot(slotRequested);
      if (resolved.slot === null) {
        return {
          ok: false, code: 'NO_SLOT', detail: resolved.detail,
          ...(resolved.detail === 'SLOT_OCCUPIED' ? {} : {reason: 'NO_XINPUT_SLOT'}),
        };
      }
      const logicalSlot = resolved.slot;
      if (hostType !== 'gamepad') {
        for (const ctx of this.contexts.values()) {
          if (ctx.hostType === hostType) {
            return {ok: false, code: 'CONFLICT', reason: 'CONFLICT', detail: 'SHARED_DEVICE_EXISTS'};
          }
        }
      } else {
        const st = this._statusSnapshot();
        const info = st && st.info && typeof st.info === 'object' ? st.info : null;
        const xin = info && info.xinput && typeof info.xinput === 'object' ? info.xinput : null;
        const limit = xin && validInt(xin.limit, 1, 4) ? xin.limit : XINPUT_LIMIT;
        const occupied = new Set();
        if (xin && Array.isArray(xin.occupied)) {
          for (const index of xin.occupied) if (validInt(index, 0, 3)) occupied.add(index);
        }
        if (xin && Array.isArray(xin.physical)) {
          for (const index of xin.physical) if (validInt(index, 0, 3)) occupied.add(index);
        }
        if (!xin) occupied.add(0);
        let livePads = 0;
        for (const ctx of this.contexts.values()) if (ctx.hostType === 'gamepad') livePads += 1;
        if (occupied.size + livePads >= limit) {
          return {ok: false, code: 'NO_SLOT', reason: 'NO_XINPUT_SLOT', detail: 'NO_XINPUT_SLOT'};
        }
      }
      let handle = 'sh-' + randomBytes(12).toString('hex');
      while (this.contexts.has(handle)) handle = 'sh-' + randomBytes(12).toString('hex');
      const ctx = {
        handle, type, hostType, profile: chosen, identityKey, logicalSlot, ownerEpoch,
        generation: null, ownerGeneration: 1, armed: false, appliedCount: 0,
        realHandle: null, xinputIndex: null, identityToken: null, leaseId: null,
      };
      this.contexts.set(handle, ctx);
      this.slots.set(logicalSlot, handle);
      const pending = this._enqueue('create', {
        placeholder: handle, type: hostType, modelType: type, profile: chosen, identityKey,
        logicalSlot, ownerEpoch, ownerGeneration: 1,
        onCreated: reply => {
          if (!this.contexts.has(handle)) return;
          ctx.realHandle = typeof reply.handle === 'string' ? reply.handle : null;
          ctx.xinputIndex = reply.xinputIndex === undefined ? null : reply.xinputIndex;
          ctx.identityToken = reply.identityToken || null;
        },
      });
      if (!pending) {
        this.contexts.delete(handle);
        if (this.slots.get(logicalSlot) === handle) this.slots.delete(logicalSlot);
        return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'NO_SUPERVISOR'};
      }
      return {ok: true, handle, xinputIndex: null, identityToken: null, backend: 'devicehost-shadow', profile: chosen};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SHADOW_ERROR'};
    }
  }

  updateProfile(handle, profile) {
    try {
      const ctx = this.contexts.get(handle);
      if (!ctx) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
      const ready = this._readyFailure();
      if (ready) return ready;
      if (!this.supportsProfile(ctx.type, profile) || profile !== ctx.profile) {
        return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'};
      }
      return {ok: true, handle, unchanged: true};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SHADOW_ERROR'};
    }
  }

  arm(handle, options = {}) {
    try {
      const {generation, ownerEpoch} = options && typeof options === 'object' ? options : {};
      const ctx = this.contexts.get(handle);
      if (!ctx) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
      const ready = this._readyFailure();
      if (ready) return ready;
      if (!validInt(generation, 1, MAX_EPOCH)) return {ok: false, code: 'INVALID_ARGUMENT', detail: 'generation'};
      if (ownerEpoch !== undefined && ownerEpoch !== ctx.ownerEpoch) {
        return {ok: false, code: 'STALE_EPOCH', detail: 'EPOCH'};
      }
      ctx.generation = generation;
      ctx.ownerGeneration = generation;
      ctx.armed = true;
      const pending = this._enqueue('arm', {
        placeholder: handle, realHandle: ctx.realHandle || null, generation, ownerEpoch: ctx.ownerEpoch,
        onLease: reply => {
          if (!this.contexts.has(handle)) return;
          ctx.leaseId = reply.leaseId || null;
          if (reply.ownerGeneration !== undefined) ctx.ownerGeneration = reply.ownerGeneration;
        },
      });
      if (!pending) {
        ctx.armed = false;
        return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'NO_SUPERVISOR'};
      }
      return {ok: true, handle, state: 'active', generation, xinputIndex: null};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SHADOW_ERROR'};
    }
  }

  applyInput(handle, options = {}) {
    try {
      const {generation, report, ownerEpoch} = options && typeof options === 'object' ? options : {};
      const ctx = this.contexts.get(handle);
      if (!ctx) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
      const ready = this._readyFailure();
      if (ready) return ready;
      if (ownerEpoch !== undefined && ownerEpoch !== ctx.ownerEpoch) {
        return {ok: false, code: 'STALE_EPOCH', detail: 'EPOCH'};
      }
      if (!ctx.armed || !Number.isInteger(generation) || generation !== ctx.generation) {
        return {ok: false, code: 'STALE_GENERATION', reason: 'STALE_GENERATION', detail: 'ARMED_GENERATION'};
      }
      if (!isPlain(report)) return {ok: false, code: 'INVALID_ARGUMENT', detail: 'report'};
      ctx.appliedCount += 1;
      return {ok: true, handle, state: 'active', generation, appliedCount: ctx.appliedCount};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SHADOW_ERROR'};
    }
  }

  neutralize(handle) {
    try {
      const ctx = this.contexts.get(handle);
      if (!ctx) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
      const ready = this._readyFailure();
      if (ready) return ready;
      const pending = this._enqueue('neutralize', {placeholder: handle, realHandle: ctx.realHandle || null});
      if (!pending) return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'NO_SUPERVISOR'};
      ctx.armed = false;
      return {ok: true, handle, state: 'neutral', neutralized: true};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SHADOW_ERROR'};
    }
  }

  destroyDevice(handle) {
    try {
      const ctx = this.contexts.get(handle);
      if (!ctx) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
      const ready = this._readyFailure();
      if (ready) return ready;
      const pending = this._enqueue('destroy', {placeholder: handle, realHandle: ctx.realHandle || null});
      if (!pending) return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'NO_SUPERVISOR'};
      this.contexts.delete(handle);
      if (this.slots.get(ctx.logicalSlot) === handle) this.slots.delete(ctx.logicalSlot);
      return {ok: true, handle, state: 'destroyed'};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SHADOW_ERROR'};
    }
  }

  health(handle) {
    try {
      const ctx = this.contexts.get(handle);
      if (!ctx) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
      const ready = this._readyFailure();
      if (ready) return ready;
      return {ok: true, healthy: true, state: ctx.armed ? 'active' : 'neutral', handle};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SHADOW_ERROR'};
    }
  }

  emergencyStop(options = {}) {
    try {
      const ready = this._readyFailure();
      if (ready) return ready;
      const clear = !!(options && options.clear === true);
      const pending = this._enqueue('emergencyStop', {clear});
      if (!pending) return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'NO_SUPERVISOR'};
      for (const ctx of this.contexts.values()) ctx.armed = false;
      return {ok: true, queued: true, emergency: !clear};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SHADOW_ERROR'};
    }
  }

  close() {
    return {ok: true, noop: true};
  }

  realHandle(placeholderHandle) {
    if (typeof placeholderHandle !== 'string') return null;
    const ctx = this.contexts.get(placeholderHandle);
    if (!ctx) return null;
    if (typeof ctx.realHandle === 'string' && ctx.realHandle) return ctx.realHandle;
    try {
      if (this.supervisor && typeof this.supervisor.realHandle === 'function') {
        const real = this.supervisor.realHandle(placeholderHandle);
        if (typeof real === 'string' && real) return real;
      }
    } catch { /* ignore */ }
    return null;
  }

  context(placeholderHandle) {
    const ctx = this.contexts.get(placeholderHandle);
    if (!ctx) return null;
    let binding = null;
    try {
      if (this.supervisor && typeof this.supervisor.placeholderInfo === 'function') {
        binding = this.supervisor.placeholderInfo(placeholderHandle);
      }
    } catch { binding = null; }
    return {
      handle: ctx.handle, type: ctx.type, hostType: ctx.hostType, profile: ctx.profile,
      logicalSlot: ctx.logicalSlot, identityKey: ctx.identityKey,
      generation: ctx.generation, ownerGeneration: ctx.ownerGeneration,
      ownerEpoch: ctx.ownerEpoch, armed: ctx.armed, appliedCount: ctx.appliedCount,
      realHandle: this.realHandle(placeholderHandle),
      xinputIndex: binding && binding.xinputIndex !== undefined ? binding.xinputIndex : ctx.xinputIndex,
      identityToken: binding && binding.identityToken ? binding.identityToken : ctx.identityToken,
      leaseId: binding && binding.leaseId ? binding.leaseId : ctx.leaseId,
    };
  }
}

// ---------------------------------------------------------------------------
// Async DeviceHost supervisor: owns DeviceHostClient + HidMaestroBackend and a
// single serial effect queue (#tail). Shadow calls enqueue effects
// synchronously (no await); flush() waits for all queued effects and reports
// the first typed refusal. Any effect/apply/host failure fails closed: the
// supervisor latches failed, rejects further effects with the same typed
// refusal and stops the child. No promise returned from queue/flush/apply/close
// rejects, so callers can fire-and-forget effects without unhandled rejections.
// ---------------------------------------------------------------------------
class DeviceHostSupervisor {
  #tail = Promise.resolve();

  constructor({
    launch, spawn: spawnFn, requestTimeoutMs, startTimeoutMs, onEvent, onFailure,
    elevationCheck, allowElevatedParent, allowMock = false, sessionRef = 'play-host',
    logger = null,
  } = {}) {
    this.launch = launch || null;
    this._spawn = spawnFn;
    this._requestTimeoutMs = validInt(requestTimeoutMs, 10, 60000) ? requestTimeoutMs : undefined;
    this._startTimeoutMs = validInt(startTimeoutMs, 10, 60000) ? startTimeoutMs : undefined;
    this._elevationCheck = typeof elevationCheck === 'function' ? elevationCheck : null;
    this._allowElevatedParent = allowElevatedParent === true;
    this.allowMock = allowMock === true;
    this.sessionRef = typeof sessionRef === 'string' && ID_RE.test(sessionRef) ? sessionRef : 'play-host';
    this._onEvent = typeof onEvent === 'function' ? onEvent : null;
    this._onFailure = typeof onFailure === 'function' ? onFailure : null;
    this._logger = logger && typeof logger === 'object' ? logger : null;
    this._launchMode = launchModeOf(launch);
    this.client = null;
    this.backend = null;
    this._startPromise = null;
    this._startResult = null;
    this._starting = false;
    this._started = false;
    this._failed = null;
    this._closed = false;
    this._closing = false;
    this._closePromise = null;
    this._closeResult = null;
    this._terminating = false;
    this._terminatePromise = null;
    this._mode = this._launchMode;
    this._backendName = null;
    this._hello = null;
    this._info = null;
    this._probe = null;
    this._health = null;
    this._lastWatchdog = null;
    this._placeholders = new Map();
    this._initSeq = 0;
    this._effectCount = 0;
    this._restarting = false;
    this._restartPromise = null;
  }

  get closed() { return this._closed === true; }
  get failed() { return !!this._failed; }
  get lastWatchdog() { return this._lastWatchdog ? copyPlain(this._lastWatchdog) : null; }

  _log(level, message, extra) {
    const logger = this._logger;
    if (!logger) return;
    try {
      const fn = typeof logger[level] === 'function' ? logger[level]
        : typeof logger.log === 'function' ? logger.log : null;
      if (fn) fn.call(logger, message, extra);
    } catch { /* logging must not affect control flow */ }
  }

  _closedRefusal() {
    return {ok: false, code: 'INVALID_STATE', reason: 'SESSION_CLOSED', detail: 'CLOSED', closed: true};
  }

  _forwardEvent(event) {
    if (!this._onEvent) return;
    try { this._onEvent(Object.freeze({...event})); } catch { /* diagnostics never affect control flow */ }
  }

  _notifyFailure(failure) {
    if (this._onFailure) {
      try { this._onFailure(copyPlain(failure)); } catch { /* ignore */ }
    }
    this._forwardEvent({
      type: 'failure',
      failure: copyPlain(failure),
      code: failure.code || 'BACKEND_ERROR',
      reason: failure.reason || 'BACKEND_ERROR',
      detail: failure.detail || 'BACKEND_ERROR',
    });
  }

  _markFailed(cause, {terminate = true} = {}) {
    if (this._closed) return this._closedRefusal();
    if (this._failed) return copyPlain(this._failed);
    const failure = mapHostFailure(cause && typeof cause === 'object' ? cause : {code: 'BACKEND_ERROR', detail: String(cause || 'BACKEND_ERROR')});
    this._failed = failure;
    this._log('warn', 'device-host supervisor failed', copyPlain(failure));
    this._notifyFailure(failure);
    if (terminate && this.client && !this._terminating && !this._closing) this._terminateClient(250);
    return copyPlain(failure);
  }

  _terminateClient(timeoutMs = 250) {
    if (!this.client || this._terminating) return this._terminatePromise || Promise.resolve();
    this._terminating = true;
    let pending;
    try {
      pending = this.client.close({
        emergency: true,
        timeoutMs: validInt(timeoutMs, 50, 5000) ? timeoutMs : 250,
      });
    } catch {
      pending = Promise.resolve();
    }
    this._terminatePromise = Promise.resolve(pending)
      .catch(() => {})
      .then(() => { this._terminating = false; return undefined; });
    return this._terminatePromise;
  }

  _onClientEvent(event) {
    try {
      if (this._restarting) return;
      if (!event || typeof event !== 'object') return;
      const ev = {...event};
      if (ev.type === 'watchdog') {
        const data = {...ev};
        delete data.type;
        this._lastWatchdog = copyPlain(data);
      }
      this._forwardEvent(ev);
      // During startup the start promise owns failure classification.
      if (this._starting && !this._started) return;
      if (this._closed || this._closing) return;
      if (ev.type === 'protocol_error') {
        this._markFailed({
          ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'PROTOCOL_ERROR',
        }, {terminate: true});
        return;
      }
      if (ev.type === 'exit') {
        if (ev.expected === true) return;
        this._markFailed({
          ok: false, code: 'BACKEND_ERROR', reason: 'DEVICE_HOST_EXIT', detail: 'DEVICE_HOST_EXIT',
          exitCode: ev.exitCode, signal: ev.signal, stderr: ev.stderr,
        }, {terminate: true});
        return;
      }
      if (ev.type === 'closed') {
        this._markFailed(failureFromClosedDetail(ev.detail), {terminate: true});
      }
    } catch { /* never throw into client callbacks */ }
  }

  _startFail(failure) {
    const stored = this._markFailed(failure && typeof failure === 'object' ? failure : {code: 'BACKEND_ERROR', detail: 'START_FAILED'});
    this._startResult = stored;
    return stored;
  }

  start() {
    if (this._closed || this._closing) return Promise.resolve(this._closedRefusal());
    if (this._startPromise) return this._startPromise;
    if (this._failed) {
      const failure = copyPlain(this._failed);
      this._startPromise = Promise.resolve(failure);
      this._startResult = failure;
      return this._startPromise;
    }
    this._starting = true;
    this._startPromise = this._doStart();
    return this._startPromise;
  }

  async _doStart() {
    try {
      const launch = this.launch;
      if (!launch || typeof launch !== 'object' || typeof launch.command !== 'string' || launch.command.length < 1 ||
          !Array.isArray(launch.args) || !launch.args.every(arg => typeof arg === 'string')) {
        return this._startFail({ok: false, code: 'INVALID_ARGUMENT', reason: 'BACKEND_ERROR', detail: 'LAUNCH'});
      }
      if (this._spawn !== undefined && typeof this._spawn !== 'function') {
        return this._startFail({ok: false, code: 'INVALID_ARGUMENT', reason: 'BACKEND_ERROR', detail: 'SPAWN'});
      }
      let client;
      let backend;
      try {
        const options = {
          launch,
          requestTimeoutMs: this._requestTimeoutMs === undefined ? DEFAULT_REQUEST_TIMEOUT_MS : this._requestTimeoutMs,
          startTimeoutMs: this._startTimeoutMs === undefined ? 2000 : this._startTimeoutMs,
          onEvent: event => this._onClientEvent(event),
          allowElevatedParent: this._allowElevatedParent,
        };
        if (this._spawn !== undefined) options.spawn = this._spawn;
        if (this._elevationCheck) options.elevationCheck = this._elevationCheck;
        client = new DeviceHostClient(options);
        backend = new HidMaestroBackend({client, sessionRef: this.sessionRef, hostEpoch: 0});
      } catch {
        return this._startFail({ok: false, code: 'INVALID_ARGUMENT', reason: 'BACKEND_ERROR', detail: 'LAUNCH'});
      }
      this.client = client;
      this.backend = backend;
      const hello = await client.start();
      if (!hello || hello.ok !== true) {
        return this._startFail(mapHostFailure(hello || {code: 'BACKEND_ERROR', detail: 'HELLO_FAILED'}));
      }
      this._hello = copyPlain(hello);
      this._mode = normalizeHostMode(hello.mode);
      this._backendName = typeof hello.backend === 'string' ? hello.backend : null;
      const info = await backend.getInfo();
      if (!info || info.ok !== true) {
        return this._startFail(mapHostFailure(info || {code: 'BACKEND_ERROR', detail: 'INFO_FAILED'}));
      }
      const probe = await backend.probe();
      if (!probe || probe.ok !== true) {
        return this._startFail(mapHostFailure(probe || {code: 'BACKEND_ERROR', detail: 'PROBE_FAILED'}));
      }
      const health = await backend.healthCheck();
      if (!health || health.ok !== true || health.healthy !== true) {
        const cause = health && health.ok === true
          ? {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'HOST_UNHEALTHY'}
          : (health || {ok: false, code: 'BACKEND_ERROR', detail: 'HEALTH_FAILED'});
        return this._startFail(mapHostFailure(cause));
      }
      if (this._closed || this._closing) {
        try { await client.close({emergency: false, timeoutMs: 150}); } catch { /* ignore */ }
        return this._closedRefusal();
      }
      if (!client.alive) {
        return this._startFail(failureFromClosedDetail(client.failure || 'DEVICE_HOST_EXIT'));
      }
      this._info = copyPlain(info);
      this._probe = copyPlain(probe);
      this._health = copyPlain(health);
      this._mode = normalizeHostMode(hello.mode, info.mode);
      this._backendName = typeof info.backend === 'string' ? info.backend
        : (typeof hello.backend === 'string' ? hello.backend : null);
      this._started = true;
      const result = {ok: true, mode: this._mode, info: copyPlain(info), probe: copyPlain(probe)};
      this._startResult = result;
      return result;
    } catch {
      return this._startFail({ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'START_ERROR'});
    } finally {
      this._starting = false;
    }
  }

  // Restart the trusted child with the same launch spec and a fresh read-only
  // probe. Used only when the driver state changed (install/uninstall) and no
  // virtual device exists; it never runs while active devices are held.
  restart() {
    if (this._closed || this._closing) return Promise.resolve(this._closedRefusal());
    if (this._restartPromise) return this._restartPromise;
    this._restarting = true;
    this._restartPromise = (async () => {
      try {
        const oldClient = this.client;
        if (oldClient) {
          try { await oldClient.close({emergency: true, timeoutMs: 300}); } catch { /* ignore */ }
        }
        if (this._terminatePromise) { try { await this._terminatePromise; } catch { /* ignore */ } }
        if (this._startPromise) { try { await this._startPromise; } catch { /* ignore */ } }
        if (this._closed || this._closing) return this._closedRefusal();
        this.client = null;
        this.backend = null;
        this._startPromise = null;
        this._startResult = null;
        this._starting = false;
        this._started = false;
        this._failed = null;
        this._mode = this._launchMode;
        this._backendName = null;
        this._hello = null;
        this._info = null;
        this._probe = null;
        this._health = null;
        this._lastWatchdog = null;
        this._placeholders.clear();
        this._terminating = false;
        this._terminatePromise = null;
        this._restarting = false;
        return this.start();
      } finally {
        this._restarting = false;
      }
    })().finally(() => { this._restartPromise = null; });
    return this._restartPromise;
  }

  status() {
    const info = this._info ? copyPlain(this._info) : null;
    const probe = this._probe ? copyPlain(this._probe) : null;
    const started = !!(this._started && !this._closed);
    const failed = !!this._failed;
    const driverInstalled = !!(info && info.driverInstalled === true);
    const elevated = !!(info && info.elevated === true);
    const caps = info && info.capabilities && typeof info.capabilities === 'object' ? info.capabilities : null;
    const readyForSystem = !!(
      started && !failed && this._mode === 'real' && this._backendName === 'hidmaestro' &&
      info && info.status === 'READY' && driverInstalled && elevated &&
      caps && caps.gamepad === true && caps.keyboard === true && caps.mouse === true
    );
    const readyForInput = !!(
      started && !failed && (readyForSystem || (this.allowMock === true && this._mode === 'mock'))
    );
    return {
      started, failed, mode: this._mode, backend: this._backendName,
      driverInstalled, elevated, readyForSystem, readyForInput,
      info, probe,
      failure: this._failed ? copyPlain(this._failed) : null,
      launchMode: this._launchMode,
    };
  }

  statusUi() {
    return statusUi(this);
  }

  readyRefusal() {
    try {
      if (this._closed || this._closing) return this._closedRefusal();
      if (this._failed) return copyPlain(this._failed);
      if (!this._started) return {ok: false, code: 'INVALID_STATE', reason: 'BACKEND_ERROR', detail: 'NOT_STARTED'};
      const snapshot = this.status();
      if (snapshot.readyForInput) return null;
      if (this._mode === 'mock' && !this.allowMock) {
        return {ok: false, code: 'UNSUPPORTED', reason: 'BACKEND_ERROR', detail: 'MOCK_NOT_ALLOWED'};
      }
      const info = this._info || {};
      const state = typeof info.status === 'string' ? info.status : null;
      if (state && READINESS_REASON[state]) {
        return {
          ok: false, code: 'BACKEND_ERROR', status: state,
          reason: READINESS_REASON[state], detail: state,
        };
      }
      if (this._mode === 'real' && state === 'READY' && info.elevated !== true) {
        return {
          ok: false, code: 'BACKEND_ERROR', status: 'NOT_ELEVATED',
          reason: 'ELEVATION_REQUIRED', detail: 'NOT_ELEVATED',
        };
      }
      if (this._mode === 'real' && info.driverInstalled !== true) {
        return {
          ok: false, code: 'BACKEND_ERROR', status: 'NEEDS_INSTALL',
          reason: 'DRIVER_NOT_INSTALLED', detail: 'NEEDS_INSTALL',
        };
      }
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'NOT_READY'};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'SUPERVISOR_ERROR'};
    }
  }

  _enqueueEffect(op, payload, task) {
    const run = async () => {
      try {
        if (this._closed) return this._closedRefusal();
        if (this._starting && this._startPromise) {
          try { await this._startPromise; } catch { /* start never rejects */ }
        }
        if (this._failed) return copyPlain(this._failed);
        if (this._closed) return this._closedRefusal();
        if (!this._started || !this.backend) {
          return this._markFailed({ok: false, code: 'INVALID_STATE', reason: 'BACKEND_ERROR', detail: 'NOT_STARTED'}, {terminate: false});
        }
        this._effectCount += 1;
        const result = await task();
        if (!result || result.ok !== true) {
          // A typed UNSUPPORTED apply is an input rejection (e.g. a key code
          // the HIDMaestro backend cannot map), not a device/process fault.
          // Return it to the caller without latching failed or killing the
          // child: one bad snapshot must never take down DeviceHost.
          if (op === 'applyInput' && result && result.code === 'UNSUPPORTED') return result;
          return this._markFailed(result || {ok: false, code: 'BACKEND_ERROR', detail: 'BACKEND_ERROR'}, {terminate: true});
        }
        return result;
      } catch {
        return this._markFailed({ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'EFFECT_ERROR'}, {terminate: true});
      }
    };
    const promise = this.#tail.then(run, run);
    this.#tail = promise.then(() => undefined, () => undefined);
    return promise;
  }

  queueEffect(op, payload = {}) {
    try {
      if (this._closed || this._closing) return Promise.resolve(this._closedRefusal());
      const data = payload && typeof payload === 'object' ? payload : {};
      switch (op) {
        case 'create': return this._enqueueEffect('create', data, () => this._doCreate(data));
        case 'arm': case 'newLease': return this._enqueueEffect('arm', data, () => this._doArm(data));
        case 'neutralize': return this._enqueueEffect('neutralize', data, () => this._doNeutralize(data));
        case 'destroy': return this._enqueueEffect('destroy', data, () => this._doDestroy(data));
        case 'emergencyStop': return this._enqueueEffect('emergencyStop', data, () => this._doEmergencyStop(data));
        case 'applyInput': return this._enqueueEffect('applyInput', data, () => this._doApplyInput(data));
        default: return Promise.resolve({ok: false, code: 'UNSUPPORTED', reason: 'BACKEND_ERROR', detail: 'OP'});
      }
    } catch {
      return Promise.resolve({ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'QUEUE_ERROR'});
    }
  }

  create(payload) { return this.queueEffect('create', payload); }
  arm(payload) { return this.queueEffect('arm', payload); }
  neutralize(payload) { return this.queueEffect('neutralize', payload); }
  destroy(payload) { return this.queueEffect('destroy', payload); }
  emergencyStop(payload) { return this.queueEffect('emergencyStop', payload); }

  _resolveRealHandle(payload = {}) {
    if (payload && typeof payload === 'object') {
      if (typeof payload.placeholder === 'string' && this._placeholders.has(payload.placeholder)) {
        const binding = this._placeholders.get(payload.placeholder);
        if (binding && typeof binding.realHandle === 'string' && binding.realHandle) return binding.realHandle;
      }
      if (typeof payload.handle === 'string' && payload.handle) {
        if (this._placeholders.has(payload.handle)) {
          const binding = this._placeholders.get(payload.handle);
          if (binding && typeof binding.realHandle === 'string' && binding.realHandle) return binding.realHandle;
        }
        return payload.handle;
      }
      if (typeof payload.realHandle === 'string' && payload.realHandle) return payload.realHandle;
    }
    return null;
  }

  async _doCreate(payload = {}) {
    const hostType = hostTypeOf(payload.type);
    if (!hostType) return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'type'};
    const profile = payload.profile === undefined || payload.profile === null ? HOST_PROFILE_BY_TYPE[hostType] : payload.profile;
    if (!HOST_PROFILE_SET.has(profile) || HOST_PROFILE_BY_TYPE[hostType] !== profile) {
      return {ok: false, code: 'UNSUPPORTED', reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'};
    }
    const identityKey = payload.identityKey;
    if (typeof identityKey !== 'string' || !IDENTITY_RE.test(identityKey)) {
      return {ok: false, code: 'INVALID_ARGUMENT', detail: 'IDENTITY_KEY'};
    }
    const logicalSlot = payload.logicalSlot;
    if (!validInt(logicalSlot, 1, 8)) return {ok: false, code: 'INVALID_ARGUMENT', detail: 'LOGICAL_SLOT'};
    const rawEpoch = payload.ownerEpoch !== undefined ? payload.ownerEpoch : payload.hostEpoch;
    const ownerEpoch = rawEpoch === undefined ? 0 : rawEpoch;
    if (!validInt(ownerEpoch, 0, MAX_EPOCH)) return {ok: false, code: 'INVALID_ARGUMENT', detail: 'HOST_EPOCH'};
    const ownerGeneration = validInt(payload.ownerGeneration, 1, MAX_EPOCH) ? payload.ownerGeneration : 1;
    const leaseId = typeof payload.leaseId === 'string' && ID_RE.test(payload.leaseId)
      ? payload.leaseId : 'init-' + (++this._initSeq);
    const sessionRef = typeof payload.sessionRef === 'string' && ID_RE.test(payload.sessionRef)
      ? payload.sessionRef : this.sessionRef;
    const reply = await this.backend.createDevice({
      type: hostType, profile, identityKey, logicalSlot, sessionRef,
      hostEpoch: ownerEpoch, ownerGeneration, leaseId,
    });
    if (!reply || reply.ok !== true) return reply || {ok: false, code: 'BACKEND_ERROR', detail: 'CREATE_FAILED'};
    const placeholder = typeof payload.placeholder === 'string' ? payload.placeholder : null;
    if (placeholder) {
      const previous = this._placeholders.get(placeholder) || {};
      this._placeholders.set(placeholder, {
        ...previous, placeholder,
        realHandle: reply.handle,
        xinputIndex: reply.xinputIndex === undefined ? null : reply.xinputIndex,
        identityToken: reply.identityToken || null,
        type: hostType, profile: reply.profile || profile,
        logicalSlot: reply.logicalSlot === undefined ? logicalSlot : reply.logicalSlot,
        ownerGeneration, leaseId,
      });
    }
    if (typeof payload.onCreated === 'function') {
      try { payload.onCreated(reply); } catch { /* callback must not affect control flow */ }
    }
    return {
      ok: true, handle: reply.handle, realHandle: reply.handle, placeholder,
      xinputIndex: reply.xinputIndex, identityToken: reply.identityToken, state: reply.state,
    };
  }

  _doArm(payload = {}) {
    const realHandle = this._resolveRealHandle(payload);
    if (!realHandle) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    if (!validInt(payload.generation, 1, MAX_EPOCH)) {
      return {ok: false, code: 'INVALID_ARGUMENT', detail: 'OWNER_GENERATION'};
    }
    const reply = this.backend.newLease(realHandle, {ownerGeneration: payload.generation});
    if (!reply || reply.ok !== true) {
      return reply || {ok: false, code: 'BACKEND_ERROR', detail: 'NEW_LEASE_FAILED'};
    }
    if (typeof payload.placeholder === 'string' && this._placeholders.has(payload.placeholder)) {
      const binding = this._placeholders.get(payload.placeholder);
      binding.leaseId = reply.leaseId;
      binding.ownerGeneration = reply.ownerGeneration;
    }
    if (typeof payload.onLease === 'function') {
      try { payload.onLease(reply); } catch { /* ignore */ }
    }
    return {ok: true, handle: realHandle, ownerGeneration: reply.ownerGeneration, leaseId: reply.leaseId};
  }

  async _doNeutralize(payload = {}) {
    const realHandle = this._resolveRealHandle(payload);
    if (!realHandle) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    return this.backend.neutralizeInput({handle: realHandle});
  }

  async _doDestroy(payload = {}) {
    const realHandle = this._resolveRealHandle(payload);
    if (!realHandle) return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    const reply = await this.backend.destroyDevice({handle: realHandle});
    if (reply && reply.ok === true && typeof payload.placeholder === 'string') {
      this._placeholders.delete(payload.placeholder);
    }
    return reply;
  }

  async _doEmergencyStop(payload = {}) {
    return this.backend.emergencyStop({clear: payload && payload.clear === true});
  }

  async _doApplyInput(payload = {}) {
    if (!this.backend) return {ok: false, code: 'BACKEND_ERROR', detail: 'NOT_STARTED'};
    const requestedHandle = payload.handle;
    if (typeof requestedHandle !== 'string' || requestedHandle.length < 1) {
      return {ok: false, code: 'INVALID_ARGUMENT', detail: 'HANDLE'};
    }
    let realHandle = requestedHandle;
    let placeholder = null;
    if (this._placeholders.has(requestedHandle)) {
      const binding = this._placeholders.get(requestedHandle);
      realHandle = binding && typeof binding.realHandle === 'string' ? binding.realHandle : null;
      placeholder = requestedHandle;
    }
    if (typeof realHandle !== 'string' || realHandle.length < 1) {
      return {ok: false, code: 'NOT_FOUND', detail: 'HANDLE'};
    }
    const request = {
      handle: realHandle,
      report: payload.report,
      ownerGeneration: payload.generation,
    };
    if (typeof payload.sessionRef === 'string') request.sessionRef = payload.sessionRef;
    if (payload.ownerEpoch !== undefined) request.hostEpoch = payload.ownerEpoch;
    else if (payload.hostEpoch !== undefined) request.hostEpoch = payload.hostEpoch;
    if (payload.leaseId !== undefined) request.leaseId = payload.leaseId;
    if (payload.type !== undefined) request.type = payload.type;
    if (payload.logicalSlot !== undefined) request.logicalSlot = payload.logicalSlot;
    const reply = await this.backend.applyInput(request);
    if (!reply || reply.ok !== true) return reply || {ok: false, code: 'BACKEND_ERROR', detail: 'APPLY_FAILED'};
    if (placeholder && this._placeholders.has(placeholder)) {
      this._placeholders.get(placeholder).lastAppliedCount = reply.appliedCount;
    }
    return {
      ok: true,
      handle: reply.handle || realHandle,
      placeholder,
      state: reply.state || 'active',
      generation: reply.ownerGeneration !== undefined ? reply.ownerGeneration : payload.generation,
      leaseId: reply.leaseId,
      appliedCount: reply.appliedCount,
      xinputIndex: reply.xinputIndex,
    };
  }

  applyInput(options = {}) {
    try {
      return this.queueEffect('applyInput', options && typeof options === 'object' ? options : {});
    } catch {
      return Promise.resolve({ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'QUEUE_ERROR'});
    }
  }

  async flush() {
    try {
      await this.#tail;
      if (this._closed) return this._closedRefusal();
      if (this._failed) return copyPlain(this._failed);
      return {ok: true};
    } catch {
      return this._failed
        ? copyPlain(this._failed)
        : {ok: false, code: 'BACKEND_ERROR', reason: 'BACKEND_ERROR', detail: 'FLUSH_ERROR'};
    }
  }

  realHandle(placeholderHandle) {
    if (typeof placeholderHandle !== 'string') return null;
    const binding = this._placeholders.get(placeholderHandle);
    return binding && typeof binding.realHandle === 'string' && binding.realHandle ? binding.realHandle : null;
  }

  placeholderInfo(placeholderHandle) {
    if (typeof placeholderHandle !== 'string') return null;
    const binding = this._placeholders.get(placeholderHandle);
    return binding ? copyPlain(binding) : null;
  }

  async healthCheck() {
    try {
      if (!this.backend || !this._started || this._closed) return this._closed ? this._closedRefusal() : this.readyRefusal() || {ok: false, code: 'BACKEND_ERROR', detail: 'NOT_STARTED'};
      const reply = await this.backend.healthCheck();
      return reply || {ok: false, code: 'BACKEND_ERROR', detail: 'HEALTH_FAILED'};
    } catch {
      return {ok: false, code: 'BACKEND_ERROR', detail: 'HEALTH_FAILED'};
    }
  }

  close(options = {}) {
    if (this._closePromise) {
      if (this._closed && this._closeResult) return Promise.resolve({...copyPlain(this._closeResult), alreadyClosed: true});
      return this._closePromise;
    }
    if (this._closed) {
      this._closeResult = {ok: true, closed: true, alreadyClosed: true};
      this._closePromise = Promise.resolve(copyPlain(this._closeResult));
      return this._closePromise;
    }
    const opts = options && typeof options === 'object' ? options : {};
    const emergency = opts.emergency !== false;
    const timeoutMs = validInt(opts.timeoutMs, 50, 5000) ? opts.timeoutMs : 350;
    this._closing = true;
    this._closePromise = (async () => {
      let clientResult = null;
      try {
        const tail = this.#tail;
        await new Promise(resolve => {
          let settled = false;
          const finish = value => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          };
          const timer = setTimeout(() => finish(false), timeoutMs);
          if (timer.unref) timer.unref();
          tail.then(() => finish(true), () => finish(true));
        });
        if (this._terminating && this._terminatePromise) {
          try { await this._terminatePromise; } catch { /* ignore */ }
        }
        if (this.client) {
          try { clientResult = await this.client.close({emergency, timeoutMs}); } catch { clientResult = null; }
        }
      } catch { /* close is idempotent and never throws */ }
      this._closed = true;
      this._closing = false;
      this._closeResult = {
        ok: true, closed: true, alreadyClosed: false,
        failed: this._failed ? copyPlain(this._failed) : null,
        client: clientResult ? copyPlain(clientResult) : null,
      };
      return copyPlain(this._closeResult);
    })();
    return this._closePromise;
  }
}

function statusUi(supervisorOrStatus) {
  const out = {driver: 'NEEDS_INSTALL', pad: 'NEEDS_INSTALL', keyboard: 'NEEDS_INSTALL', mouse: 'NEEDS_INSTALL'};
  const unavailable = () => ({driver: 'UNAVAILABLE', pad: 'UNAVAILABLE', keyboard: 'UNAVAILABLE', mouse: 'UNAVAILABLE'});
  const uniform = value => ({driver: value, pad: value, keyboard: value, mouse: value});
  let owner = null;
  let st = null;
  try {
    if (supervisorOrStatus && typeof supervisorOrStatus === 'object') {
      if (typeof supervisorOrStatus.status === 'function') {
        owner = supervisorOrStatus;
        st = supervisorOrStatus.status();
      } else if (Object.hasOwn(supervisorOrStatus, 'mode') || Object.hasOwn(supervisorOrStatus, 'started')) {
        st = supervisorOrStatus;
      }
    }
  } catch { st = null; }
  if (!st || typeof st !== 'object') return out;
  if (owner && owner.closed === true) return unavailable();
  if (st.failed) return unavailable();
  if (!st.started) return out;
  if (st.mode === 'mock') {
    const allowMock = owner && typeof owner === 'object' && 'allowMock' in owner
      ? owner.allowMock === true
      : st.readyForInput === true;
    out.driver = 'MOCK';
    const value = allowMock ? 'MOCK' : 'UNAVAILABLE';
    out.pad = value;
    out.keyboard = value;
    out.mouse = value;
    return out;
  }
  if (st.mode === 'real') {
    const info = st.info && typeof st.info === 'object' ? st.info : {};
    const probe = st.probe && typeof st.probe === 'object' ? st.probe : {};
    const state = typeof info.status === 'string' ? info.status
      : (typeof probe.status === 'string' ? probe.status : null);
    if (state === 'NEEDS_INSTALL' || state === 'INCOMPATIBLE' || state === 'DRIVER_SIGNATURE_INVALID') {
      return uniform(state);
    }
    if (st.backend !== 'hidmaestro' || state !== 'READY') return unavailable();
    if (info.driverInstalled !== true) return uniform('NEEDS_INSTALL');
    if (info.elevated !== true) return uniform('NOT_ELEVATED');
    const caps = info.capabilities && typeof info.capabilities === 'object' ? info.capabilities : {};
    return {
      driver: 'AVAILABLE',
      pad: caps.gamepad === true ? 'AVAILABLE' : 'UNAVAILABLE',
      keyboard: caps.keyboard === true ? 'AVAILABLE' : 'UNAVAILABLE',
      mouse: caps.mouse === true ? 'AVAILABLE' : 'UNAVAILABLE',
    };
  }
  return out;
}

function launchSpec({
  dotnetPath, dllPath, executablePath, mode = 'mock', leaseMs, allowRealBackend = false, env = {},
} = {}) {
  const direct = typeof executablePath === 'string' && executablePath.length > 0;
  if (!direct && (typeof dotnetPath !== 'string' || !dotnetPath || typeof dllPath !== 'string' || !dllPath)) {
    throw new TypeError('launchSpec requires executablePath or dotnetPath and dllPath');
  }
  if (mode !== 'mock' && mode !== 'real') throw new TypeError('mode must be mock or real');
  if (mode === 'real' && allowRealBackend !== true) throw new TypeError('real mode requires explicit allowRealBackend');
  const flag = mode === 'mock' ? '--mock' : '--allow-real-backend';
  const args = direct ? [flag] : [dllPath, flag];
  if (leaseMs !== undefined) {
    if (!validInt(leaseMs, MIN_LEASE_MS, MAX_LEASE_MS)) throw new TypeError('leaseMs must be 50..5000');
    args.push('--lease-ms', String(leaseMs));
  }
  if (direct) {
    return {
      command: executablePath, args, mode,
      env: { DOTNET_CLI_TELEMETRY_OPTOUT: '1', DOTNET_NOLOGO: '1', ...env },
    };
  }
  return {
    command: dotnetPath, args, mode,
    env: {
      DOTNET_ROOT: path.dirname(dotnetPath),
      DOTNET_CLI_TELEMETRY_OPTOUT: '1',
      DOTNET_NOLOGO: '1',
      ...env,
    },
  };
}

// ---- Packaged DeviceHost launch (HIDMaestro real backend) ----
// The self-contained DeviceHost executable is published under
// resources/app/bin/devicehost in the portable/installed app. Unlike the dev
// env override below it is not user-controlled. Real DeviceHost needs an
// elevated token to create HMContext devices, so LINK's interim direct launch
// opts in to allowElevatedParent:true (TD-A03 privilege split remains open).
// When LINK is not elevated the host starts normally, probes READY, reports
// elevated:false and refuses creates with typed NOT_ELEVATED/ELEVATION_REQUIRED.
const DEVICEHOST_EXE = 'CraftCodeLink.DeviceHost.exe';

function packagedDeviceHostPaths(appRoot) {
  if (typeof appRoot !== 'string' || !appRoot) throw new TypeError('appRoot is required');
  const directory = path.join(appRoot, 'bin', 'devicehost');
  return { directory, executable: path.join(directory, DEVICEHOST_EXE) };
}

function packagedDeviceHostLaunch({ appRoot, leaseMs = DEFAULT_LEASE_MS } = {}) {
  const files = packagedDeviceHostPaths(appRoot);
  return {
    files,
    launch: launchSpec({
      executablePath: files.executable, mode: 'real', leaseMs, allowRealBackend: true,
    }),
  };
}

// Single decision point for main.cjs: packaged builds always use the bundled
// self-contained DeviceHost; only a non-packaged dev checkout may opt in via
// CRAFTCODE_PLAY_DEVICEHOST_{DOTNET,DLL,MODE}. Packaged builds ignore env.
function resolveDeviceHostLaunch({
  isPackaged = false, platform = process.platform, appRoot, env = process.env, leaseMs = DEFAULT_LEASE_MS,
} = {}) {
  if (isPackaged) {
    if (platform !== 'win32' || typeof appRoot !== 'string' || !appRoot) {
      return { launch: null, allowMock: false, supervisorOptions: {}, source: 'none' };
    }
    const packaged = packagedDeviceHostLaunch({ appRoot, leaseMs });
    return {
      launch: packaged.launch, allowMock: false,
      supervisorOptions: { allowElevatedParent: true }, source: 'packaged',
    };
  }
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const dotnetPath = sourceEnv.CRAFTCODE_PLAY_DOTNET;
  const dllPath = sourceEnv.CRAFTCODE_PLAY_DEVICEHOST_DLL;
  const mode = sourceEnv.CRAFTCODE_PLAY_DEVICEHOST_MODE;
  if (platform === 'win32' && typeof dotnetPath === 'string' && dotnetPath &&
      typeof dllPath === 'string' && dllPath && (mode === 'mock' || mode === 'real')) {
    try {
      const launch = launchSpec({
        dotnetPath, dllPath, mode, leaseMs: 400, allowRealBackend: mode === 'real',
      });
      return {
        launch, allowMock: mode === 'mock',
        supervisorOptions: mode === 'mock' ? { allowMock: true } : { allowElevatedParent: true },
        source: 'dev-env',
      };
    } catch { /* fall through to the honest unavailable backend */ }
  }
  return { launch: null, allowMock: false, supervisorOptions: {}, source: 'none' };
}

// ---- HIDMaestro installer bridge helpers (used by main.cjs and tests) ----
// The explicit installer and uninstaller are packaged under bin/hidmaestro in
// both the source checkout (npm start) and the portable/installed app.
const HIDMAESTRO_INSTALLER_EXE = 'CraftCodeLink.HIDMaestro.Installer.exe';
const HIDMAESTRO_UNINSTALLER_PS1 = 'uninstall-hidmaestro.ps1';

function hidmaestroInstallerPaths(appRoot) {
  if (typeof appRoot !== 'string' || !appRoot) throw new TypeError('appRoot is required');
  const directory = path.join(appRoot, 'bin', 'hidmaestro');
  return {
    directory,
    installer: path.join(directory, HIDMAESTRO_INSTALLER_EXE),
    uninstaller: path.join(directory, HIDMAESTRO_UNINSTALLER_PS1),
  };
}

function summarizeDriverProbe(payload) {
  const raw = payload && typeof payload === 'object' ? payload : null;
  const probe = raw && raw.probe && typeof raw.probe === 'object' ? raw.probe : raw;
  if (!probe || typeof probe !== 'object') return null;
  const status = typeof probe.status === 'string' ? probe.status.toUpperCase() : '';
  const allowed = new Set(['READY', 'NEEDS_INSTALL', 'INCOMPATIBLE', 'DRIVER_SIGNATURE_INVALID']);
  return {
    status: allowed.has(status) ? status : 'UNKNOWN',
    driverInstalled: probe.driverInstalled === true,
    installedDriverVersion: typeof probe.installedDriverVersion === 'string' ? probe.installedDriverVersion : null,
    signatureStatus: typeof probe.signatureStatus === 'string' ? probe.signatureStatus : null,
  };
}

// Driver probe tells only whether the kernel driver is installed/trusted. It
// never proves that the DeviceHost runtime has opened HIDMaestro and can
// accept input, so pad/keyboard/mouse stay NEEDS_INSTALL or UNAVAILABLE until
// the real DeviceHost supervisor reports AVAILABLE.
function backendStatusFromProbe(payload) {
  const probe = summarizeDriverProbe(payload);
  if (!probe) return null;
  let state = 'NEEDS_INSTALL';
  if (probe.status === 'READY' && probe.driverInstalled) {
    // Fail closed: READY requires an explicitly trusted/valid signature.
    // A missing signatureStatus (probe hiccup) must not be read as trusted.
    const sig = typeof probe.signatureStatus === 'string' ? probe.signatureStatus.toUpperCase() : '';
    state = ['TRUSTED', 'VALID'].includes(sig) ? 'READY' : 'DRIVER_SIGNATURE_INVALID';
  } else if (probe.status === 'INCOMPATIBLE') state = 'INCOMPATIBLE';
  else if (probe.status === 'DRIVER_SIGNATURE_INVALID') state = 'DRIVER_SIGNATURE_INVALID';
  const input = state === 'READY' ? 'UNAVAILABLE' : state;
  return {driver: state, pad: input, keyboard: input, mouse: input};
}

function powerShellLiteral(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function powerShellEncoded(script) {
  return Buffer.from(String(script), 'utf16le').toString('base64');
}

function validConsentReference(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length >= 1 && trimmed.length <= 120 && !/[\x00-\x1f\x7f]/.test(trimmed);
}

// Inner script runs in an elevated PowerShell child. The installer is invoked
// only in its explicit mode with the mandatory gate flags and HM_INSTALL_VM=1;
// Program.cs itself forces PrewarmGameInputService=false and records it in the
// JSON result. The uninstaller is the checked-in uninstall-hidmaestro.ps1.
// The elevated inner script verifies the installer/uninstaller bytes against
// the SHA-256 computed before UAC. A portable build lives in a user-writable
// folder, so a file swapped between the click and the UAC consent must not run
// elevated: mismatch exits 21 (INTEGRITY_MISMATCH) before anything executes.
function sha256File(filePath) {
  try { return createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'); } catch { return null; }
}

function buildHidmaestroInnerScript({
  action, installerPath, uninstallerPath, consentRef, resultPath, powerShellPath = 'powershell.exe',
  installerSha256 = null, uninstallerSha256 = null,
} = {}) {
  if (!['install', 'uninstall'].includes(action)) throw new TypeError('action must be install or uninstall');
  if (typeof resultPath !== 'string' || !resultPath) throw new TypeError('resultPath is required');
  const q = powerShellLiteral;
  const hashGate = (pathValue, expected) => expected && /^[a-f0-9]{64}$/.test(expected)
    ? [
        `$expectedSha = '${expected}'`,
        `$actualSha = (Get-FileHash -LiteralPath ${q(pathValue)} -Algorithm SHA256).Hash.ToLowerInvariant()`,
        "if ($actualSha -ne $expectedSha) { [Console]::Error.WriteLine('INTEGRITY_MISMATCH'); exit 21 }",
      ]
    : [];
  if (action === 'install') {
    if (typeof installerPath !== 'string' || !installerPath) throw new TypeError('installerPath is required');
    if (!validConsentReference(consentRef)) throw new TypeError('consentRef is invalid');
    return [
      "$ErrorActionPreference = 'Stop'",
      ...hashGate(installerPath, installerSha256),
      "$env:HM_INSTALL_VM = '1'",
      `& ${q(installerPath)} install --vm-install-approved --consent-ref ${q(consentRef)} --result-path ${q(resultPath)}`,
      'exit $LASTEXITCODE',
      '',
    ].join('\n');
  }
  if (typeof uninstallerPath !== 'string' || !uninstallerPath) throw new TypeError('uninstallerPath is required');
  return [
    "$ErrorActionPreference = 'Stop'",
    ...hashGate(uninstallerPath, uninstallerSha256),
    `& ${q(powerShellPath)} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${q(uninstallerPath)} -ResultPath ${q(resultPath)}`,
    'exit $LASTEXITCODE',
    '',
  ].join('\n');
}

// Outer script runs in the non-elevated PowerShell helper and triggers exactly
// one UAC prompt via Start-Process -Verb RunAs. Error 1223 (UAC cancelled by
// the user) is propagated as exit code 1223 so the UI can report cancellation.
function buildHidmaestroLauncherScript({innerScript, powerShellPath = 'powershell.exe'} = {}) {
  if (typeof innerScript !== 'string' || !innerScript) throw new TypeError('innerScript is required');
  const q = powerShellLiteral;
  const encoded = powerShellEncoded(innerScript);
  return [
    "$ErrorActionPreference = 'Stop'",
    'try {',
    `  $p = Start-Process -FilePath ${q(powerShellPath)} -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-WindowStyle','Hidden','-EncodedCommand',${q(encoded)}) -Verb RunAs -Wait -PassThru -WindowStyle Hidden`,
    '  exit $p.ExitCode',
    '} catch {',
    '  $ex = $_.Exception',
    '  if ($null -ne $ex.InnerException -and $null -ne $ex.InnerException.NativeErrorCode) { $ex = $ex.InnerException }',
    "  if ($ex.NativeErrorCode -eq 1223 -or [string]$ex.Message -match 'canceled|cancelled') { exit 1223 }",
    '  exit 1',
    '}',
    '',
  ].join('\n');
}

function buildHidmaestroActionScript(options = {}) {
  const installerSha256 = options.installerSha256 !== undefined ? options.installerSha256
    : (options.action === 'install' ? sha256File(options.installerPath) : null);
  const uninstallerSha256 = options.uninstallerSha256 !== undefined ? options.uninstallerSha256
    : (options.action === 'uninstall' ? sha256File(options.uninstallerPath) : null);
  const innerScript = buildHidmaestroInnerScript({...options, installerSha256, uninstallerSha256});
  const powerShellPath = options.powerShellPath || 'powershell.exe';
  const launcherScript = buildHidmaestroLauncherScript({innerScript, powerShellPath});
  return {innerScript, launcherScript};
}

function summarizeHidmaestroOperation({action, exitCode, result = null, probe = null} = {}) {
  const backend = backendStatusFromProbe(probe) || undefined;
  const probeSummary = summarizeDriverProbe(probe) || undefined;
  const status = backend ? backend.driver : (action === 'install' ? 'NEEDS_INSTALL' : 'NEEDS_INSTALL');
  const payload = result && typeof result === 'object' ? result : null;
  const base = {exitCode: Number.isInteger(exitCode) ? exitCode : null, status, ...(backend ? {backend} : {}), ...(probeSummary ? {probe: probeSummary} : {})};
  if (exitCode === 21) return {...base, ok: false, code: 'INTEGRITY_MISMATCH'};
  if (exitCode === 1223) return {...base, ok: false, code: 'UAC_CANCELLED'};
  if (action === 'install') {
    const details = payload ? {
      prewarmGameInputService: payload.prewarmGameInputService === false ? false : payload.prewarmGameInputService === true ? true : null,
      installOutcome: typeof payload.installOutcome === 'string' ? payload.installOutcome : null,
      probeStatus: typeof payload.probeAfter?.status === 'string' ? payload.probeAfter.status : null,
      statusCode: typeof payload.statusCode === 'string' && /^[A-Z0-9_]{1,48}$/.test(payload.statusCode) ? payload.statusCode : null,
      gameInputSvcChanged: payload.deviations?.gameInputSvc?.changed === true,
      gameInputSvcStartChanged: payload.deviations?.gameInputSvcStartRecord?.changed === true,
    } : undefined;
    const gameInputClean = !!payload && payload.deviations?.gameInputSvc?.changed === false &&
      payload.deviations?.gameInputSvcStartRecord?.changed === false;
    if (exitCode === 0 && payload?.status === 'PASS' && payload.prewarmGameInputService === false &&
        backend?.driver === 'READY' && gameInputClean) {
      return {...base, ok: true, code: 'INSTALLED', ...(details ? {details} : {})};
    }
    if (payload?.status === 'REFUSED' && payload.statusCode === 'CONSENT_DECLINED') return {...base, ok: false, code: 'CONSENT_DECLINED', ...(details ? {details} : {})};
    if (payload?.status === 'REFUSED' && payload.statusCode === 'NOT_APPROVED') return {...base, ok: false, code: 'NOT_APPROVED', ...(details ? {details} : {})};
    if (payload?.deviations?.gameInputSvc?.changed === true || payload?.deviations?.gameInputSvcStartRecord?.changed === true) {
      return {...base, ok: false, code: 'GAMEINPUT_CHANGED', ...(details ? {details} : {})};
    }
    return {...base, ok: false, code: 'INSTALL_FAILED', ...(details ? {details} : {})};
  }
  if (action === 'uninstall') {
    const errors = Array.isArray(payload?.errors) ? payload.errors.length : null;
    const details = {
      verified: payload?.verified === true,
      errors: Number.isInteger(errors) ? Math.min(errors, 99) : null,
      probeStatus: probeSummary?.status || null,
    };
    if (exitCode === 0 && payload?.verified === true && backend?.driver === 'NEEDS_INSTALL') {
      return {...base, ok: true, code: 'UNINSTALLED', details};
    }
    return {...base, ok: false, code: 'UNINSTALL_FAILED', details};
  }
  return {...base, ok: false, code: 'INVALID_ACTION'};
}

module.exports = {
  PROTOCOL_VERSION, MAX_FRAME_BYTES, DEFAULT_LEASE_MS, MIN_LEASE_MS, MAX_LEASE_MS,
  HOST_TYPES, HOST_PROFILE_BY_TYPE, HOST_PROFILES_BY_TYPE, HOST_OPS, HOST_ERROR_CODES,
  HOST_STATUSES, READINESS_REASON,
  validateHostRequest, validateHostReply, validateHostReport, validateWatchdogEvent,
  MockDeviceHost, DeviceHostModelBackend, DeviceHostClient, HidMaestroBackend, launchSpec,
  ShadowDeviceBackend, DeviceHostSupervisor, statusUi,
  isParentElevated, DEVICEHOST_EXE, packagedDeviceHostPaths, packagedDeviceHostLaunch,
  resolveDeviceHostLaunch, sanitizeHostStderr,
  HIDMAESTRO_INSTALLER_EXE, HIDMAESTRO_UNINSTALLER_PS1, hidmaestroInstallerPaths,
  summarizeDriverProbe, backendStatusFromProbe, powerShellLiteral, powerShellEncoded,
  sha256File, validConsentReference, buildHidmaestroInnerScript, buildHidmaestroLauncherScript,
  buildHidmaestroActionScript, summarizeHidmaestroOperation,
};
