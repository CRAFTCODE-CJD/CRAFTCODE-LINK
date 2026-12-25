'use strict';

// RP-02 — полные нормализованные снимки ввода для трёх типов устройств.
// Снимок описывает полное состояние (не дельту), ограничен по размеру и
// диапазонам. Backend получает только провалидированные значения; события
// никогда не содержат сырых клавиш, координат или отчётов.
//
// Форматы:
//   pad      {type:'pad', buttons:[16 x 0|1], axes:[4 x -1..1], triggers:[2 x 0..1]}
//   keyboard {type:'keyboard', keys:[<=6 уникальных кодов], modifiers:0..255}
//   mouse    {type:'mouse', buttons:0..31, dx:-32767..32767, dy:-32767..32767, wheel:-127..127}

const {ok, fail, isPlainObject, DEVICE_TYPE_SET} = require('./reasons.cjs');

const PAD_BUTTONS = 16;
const PAD_AXES = 4;
const PAD_TRIGGERS = 2;
const KEYBOARD_MAX_KEYS = 6;
const MODIFIER_MASK = 0xff;
const CTRL_MASK = 0x01 | 0x10;
const SHIFT_MASK = 0x02 | 0x20;
const MOUSE_BUTTONS_MASK = 0x1f;
const MOUSE_DELTA_MAX = 32767;
const WHEEL_MAX = 127;
const SNAPSHOT_MAX_BYTES = 1024;
// Безопасные коды клавиш (без модификаторов и F9 — резервной клавиши аварии).
const KEY_CODE_RE = /^[A-Za-z][A-Za-z0-9]{0,23}$/;

function isSafeKeyCode(value) {
  return typeof value === 'string' && KEY_CODE_RE.test(value);
}

function clampNumber(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function clampInt(value, min, max, fallback = 0) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

function neutralSnapshot(type) {
  if (type === 'pad') {
    return {type: 'pad', buttons: Array(PAD_BUTTONS).fill(0), axes: Array(PAD_AXES).fill(0), triggers: Array(PAD_TRIGGERS).fill(0)};
  }
  if (type === 'keyboard') return {type: 'keyboard', keys: [], modifiers: 0};
  if (type === 'mouse') return {type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: 0};
  return null;
}

function cloneSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object') return snapshot;
  if (snapshot.type === 'pad') {
    return {
      type: 'pad',
      buttons: [...(snapshot.buttons || [])],
      axes: [...(snapshot.axes || [])],
      triggers: [...(snapshot.triggers || [])],
    };
  }
  if (snapshot.type === 'keyboard') {
    return {type: 'keyboard', keys: [...(snapshot.keys || [])], modifiers: snapshot.modifiers};
  }
  if (snapshot.type === 'mouse') {
    return {type: 'mouse', buttons: snapshot.buttons, dx: snapshot.dx, dy: snapshot.dy, wheel: snapshot.wheel};
  }
  return null;
}

function encodedSize(snapshot) {
  try {
    const encoded = JSON.stringify(snapshot);
    return typeof encoded === 'string' ? encoded.length : Infinity;
  } catch {
    return Infinity;
  }
}

// Резервная комбинация Ctrl+Shift+F9 не должна попасть в backend даже в
// составе полного keyboard-снимка.
function isReservedKeyboardCombo(modifiers, keys) {
  if (!Number.isInteger(modifiers)) return false;
  if ((modifiers & CTRL_MASK) === 0 || (modifiers & SHIFT_MASK) === 0) return false;
  return Array.isArray(keys) && keys.includes('F9');
}

function validateSnapshot(type, snapshot) {
  if (!DEVICE_TYPE_SET.has(type)) return fail('UNSUPPORTED', {detail: 'type'});
  if (!isPlainObject(snapshot)) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_NOT_OBJECT'});
  if (snapshot.type !== type) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_TYPE'});
  const keys = Object.keys(snapshot);
  let normalized;
  if (type === 'pad') {
    const allowed = new Set(['type', 'buttons', 'axes', 'triggers']);
    for (const key of keys) if (!allowed.has(key)) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_FIELD'});
    for (const key of allowed) if (!Object.hasOwn(snapshot, key)) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_INCOMPLETE'});
    const {buttons, axes, triggers} = snapshot;
    if (!Array.isArray(buttons) || buttons.length !== PAD_BUTTONS) {
      return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_BUTTONS'});
    }
    for (const value of buttons) {
      if (!Number.isInteger(value) || (value !== 0 && value !== 1)) {
        return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_BUTTONS'});
      }
    }
    if (!Array.isArray(axes) || axes.length !== PAD_AXES ||
        !axes.every(value => typeof value === 'number' && Number.isFinite(value) && value >= -1 && value <= 1)) {
      return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_AXES'});
    }
    if (!Array.isArray(triggers) || triggers.length !== PAD_TRIGGERS ||
        !triggers.every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)) {
      return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_TRIGGERS'});
    }
    normalized = {type: 'pad', buttons: [...buttons], axes: [...axes], triggers: [...triggers]};
  } else if (type === 'keyboard') {
    const allowed = new Set(['type', 'keys', 'modifiers']);
    for (const key of keys) if (!allowed.has(key)) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_FIELD'});
    for (const key of allowed) if (!Object.hasOwn(snapshot, key)) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_INCOMPLETE'});
    const {keys: codes, modifiers} = snapshot;
    if (!Array.isArray(codes) || codes.length > KEYBOARD_MAX_KEYS) {
      return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_KEYS'});
    }
    const seen = new Set();
    for (const code of codes) {
      if (!isSafeKeyCode(code) || seen.has(code)) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_KEYS'});
      seen.add(code);
    }
    if (!Number.isInteger(modifiers) || modifiers < 0 || modifiers > MODIFIER_MASK) {
      return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_MODIFIERS'});
    }
    if (isReservedKeyboardCombo(modifiers, codes)) {
      return fail('INVALID_ARGUMENT', {detail: 'RESERVED_HOTKEY'});
    }
    normalized = {type: 'keyboard', keys: [...codes], modifiers};
  } else {
    const allowed = new Set(['type', 'buttons', 'dx', 'dy', 'wheel']);
    for (const key of keys) if (!allowed.has(key)) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_FIELD'});
    for (const key of allowed) if (!Object.hasOwn(snapshot, key)) return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_INCOMPLETE'});
    const {buttons, dx, dy, wheel} = snapshot;
    if (!Number.isInteger(buttons) || buttons < 0 || buttons > MOUSE_BUTTONS_MASK) {
      return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_MOUSE_BUTTONS'});
    }
    for (const value of [dx, dy]) {
      if (!Number.isInteger(value) || value < -MOUSE_DELTA_MAX || value > MOUSE_DELTA_MAX) {
        return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_MOUSE_DELTA'});
      }
    }
    if (!Number.isInteger(wheel) || wheel < -WHEEL_MAX || wheel > WHEEL_MAX) {
      return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_MOUSE_WHEEL'});
    }
    normalized = {type: 'mouse', buttons, dx, dy, wheel};
  }
  if (encodedSize(normalized) > SNAPSHOT_MAX_BYTES) {
    return fail('INVALID_ARGUMENT', {detail: 'SNAPSHOT_SIZE'});
  }
  return ok({snapshot: normalized});
}

function normalizeSnapshot(type, raw) {
  if (!DEVICE_TYPE_SET.has(type)) return null;
  if (!isPlainObject(raw)) return neutralSnapshot(type);
  if (type === 'pad') {
    const rawButtons = Array.isArray(raw.buttons) ? raw.buttons : [];
    const buttons = Array.from({length: PAD_BUTTONS}, (_, i) => {
      const entry = rawButtons[i];
      if (entry === true) return 1;
      if (typeof entry === 'number' && Number.isFinite(entry) && entry >= 0.5) return 1;
      return 0;
    });
    const rawAxes = Array.isArray(raw.axes) ? raw.axes : [];
    const axes = Array.from({length: PAD_AXES}, (_, i) => clampNumber(rawAxes[i], -1, 1, 0));
    const rawTriggers = Array.isArray(raw.triggers) ? raw.triggers : [];
    const triggers = Array.from({length: PAD_TRIGGERS}, (_, i) => clampNumber(rawTriggers[i], 0, 1, 0));
    return {type: 'pad', buttons, axes, triggers};
  }
  if (type === 'keyboard') {
    const seen = new Set();
    const keys = [];
    for (const code of Array.isArray(raw.keys) ? raw.keys : []) {
      if (!isSafeKeyCode(code) || seen.has(code)) continue;
      seen.add(code);
      keys.push(code);
      if (keys.length >= KEYBOARD_MAX_KEYS) break;
    }
    const modifiers = clampInt(raw.modifiers, 0, MODIFIER_MASK, 0);
    if (isReservedKeyboardCombo(modifiers, keys)) {
      const index = keys.indexOf('F9');
      if (index >= 0) keys.splice(index, 1);
    }
    return {type: 'keyboard', keys, modifiers};
  }
  return {
    type: 'mouse',
    buttons: clampInt(raw.buttons, 0, MOUSE_BUTTONS_MASK, 0),
    dx: clampInt(raw.dx, -MOUSE_DELTA_MAX, MOUSE_DELTA_MAX, 0),
    dy: clampInt(raw.dy, -MOUSE_DELTA_MAX, MOUSE_DELTA_MAX, 0),
    wheel: clampInt(raw.wheel, -WHEEL_MAX, WHEEL_MAX, 0),
  };
}

function isNeutralSnapshot(type, snapshot) {
  const neutral = neutralSnapshot(type);
  if (!neutral || !snapshot || snapshot.type !== type) return false;
  try {
    return JSON.stringify(neutral) === JSON.stringify(cloneSnapshot(snapshot));
  } catch {
    return false;
  }
}

module.exports = {
  PAD_BUTTONS, PAD_AXES, PAD_TRIGGERS, KEYBOARD_MAX_KEYS,
  MODIFIER_MASK, CTRL_MASK, SHIFT_MASK,
  MOUSE_BUTTONS_MASK, MOUSE_DELTA_MAX, WHEEL_MAX, SNAPSHOT_MAX_BYTES,
  KEY_CODE_RE, isSafeKeyCode, isReservedKeyboardCombo,
  neutralSnapshot, cloneSnapshot, validateSnapshot, normalizeSnapshot, isNeutralSnapshot,
};
