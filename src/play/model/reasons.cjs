'use strict';

// RP-01B — общие нормализованные причины, typed-отказы и утилиты модели.
// Список REASON_CODES повторяет контракт диагностики RP-00
// (src/diag/schema.cjs). Модель НЕ импортирует src/diag: хук диагностики —
// необязательный callback onEvent, а неизвестные причины сводятся к UNKNOWN.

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

// Typed refusals are API error codes, not diagnostic reasons. Every refusal is
// explicit and leaves the state machines unchanged.
const ERROR_CODES = Object.freeze([
  'INVALID_ARGUMENT', 'INVALID_STATE', 'STALE_SESSION', 'STALE_EPOCH',
  'STALE_GENERATION', 'NOT_AUTHORIZED', 'CONSENT_REQUIRED', 'NO_SLOT',
  'UNSUPPORTED', 'CONFLICT', 'NOT_FOUND', 'EXPIRED', 'TURN_REQUIRED',
  'SEQUENCE_ERROR', 'FAILED', 'BACKEND_ERROR',
]);
const ERROR_SET = new Set(ERROR_CODES);

// Логический тип устройства/права. pad — только один из типов; XInput-индексы
// 0..3 живут отдельно в DeviceManager/MockBackend.
const DEVICE_TYPES = Object.freeze(['pad', 'keyboard', 'mouse']);
const DEVICE_TYPE_SET = new Set(DEVICE_TYPES);
const DIAG_DEVICE_TYPES = Object.freeze({pad: 'gamepad', keyboard: 'keyboard', mouse: 'mouse'});

function normalizeReason(value) {
  return typeof value === 'string' && REASON_SET.has(value) ? value : 'UNKNOWN';
}

function explicitReason(value, fallback) {
  const resolved = normalizeReason(value);
  if (resolved !== 'UNKNOWN') return resolved;
  return typeof fallback === 'string' && REASON_SET.has(fallback) ? fallback : 'UNKNOWN';
}

function ok(fields = {}) {
  return {ok: true, ...fields};
}

function fail(code, fields = {}) {
  return {ok: false, code: ERROR_SET.has(code) ? code : 'INVALID_ARGUMENT', ...fields};
}

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function validId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);
}

function validSlot(slot) {
  return Number.isInteger(slot) && slot >= 1 && slot <= 8;
}

function validTarget(target) {
  return isPlainObject(target) && validId(target.id) && Object.keys(target).length <= 8;
}

function validPositiveInt(value) {
  return Number.isInteger(value) && value > 0 && value <= 24 * 3600 * 1000;
}

function defaultNow() {
  return Date.now();
}

// Diagnostics hook: best-effort, frozen payload, normalized reason, never throws
// into control flow. Events never contain raw input reports or device paths.
function createEmitter(onEvent, now) {
  if (typeof onEvent !== 'function') return () => {};
  return (type, fields = {}) => {
    try {
      // Event name and timestamp are authoritative: a payload field named
      // `type` (device type in slot/device events) must not overwrite the event
      // type. `deviceType` carries the normalized device type in payloads.
      const event = {...fields, type, at: now()};
      if (Object.hasOwn(event, 'reason')) {
        if (event.reason === undefined) delete event.reason;
        else event.reason = normalizeReason(event.reason);
      }
      onEvent(Object.freeze(event));
    } catch { /* Diagnostics never affect control flow. */ }
  };
}

function snapshotData(value) {
  if (Array.isArray(value)) return value.map(snapshotData);
  if (isPlainObject(value)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = snapshotData(item);
    return out;
  }
  return value;
}

module.exports = {
  REASON_CODES, REASON_SET, ERROR_CODES, ERROR_SET,
  DEVICE_TYPES, DEVICE_TYPE_SET, DIAG_DEVICE_TYPES,
  normalizeReason, explicitReason, ok, fail,
  isPlainObject, validId, validSlot, validTarget, validPositiveInt,
  defaultNow, createEmitter, snapshotData,
};
