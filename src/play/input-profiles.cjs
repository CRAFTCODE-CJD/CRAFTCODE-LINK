'use strict';

// RP-02 — модель профилей ввода участников (Input Hub).
//
// * Чистый CommonJS без Electron/сети/ОС; локальное хранилище передаётся
//   адаптером storage {getItem,setItem}.
// * Канонический формат: craftlink.input-profiles.v2
//     {schema:2, participants:{[participantId]:{profiles:[...], selected}}}
//   Каждый профиль сохраняет все поля craftlink.controller.v1 (name, preset,
//   bindings, buttons, threshold, left, right, mini) и добавляет mode,
//   radialDeadzone, sensitivity, deviceProfile, keyboardToPad, direct.
// * Обратная совместимость: v1 читается и мигрирует без потери профилей и
//   привязок; при каждой записи v2 дублируется v1-совместимое зеркало
//   craftlink.controller.v1 (его читает существующий renderer input-profiles.mjs).
// * Профили доступны любому участнику локально, без сессии/grant/приглашения.
// * Все значения ограничены безопасными пределами; normalize* терпимы к
//   мусору, validate* — строгие.

const {ok, fail, isPlainObject, validId} = require('./model/reasons.cjs');
const {
  MODIFIER_MASK, CTRL_MASK, SHIFT_MASK, KEYBOARD_MAX_KEYS, MOUSE_BUTTONS_MASK,
  MOUSE_DELTA_MAX, WHEEL_MAX, isSafeKeyCode,
  normalizeSnapshot, neutralSnapshot,
} = require('./model/snapshot.cjs');

const PROFILE_SCHEMA = 2;
const PROFILE_STORAGE_KEY = 'craftlink.input-profiles.v2';
const LEGACY_STORAGE_KEY = 'craftlink.controller.v1';
const MIRROR_STORAGE_KEY = 'craftlink.input-profiles.v2.mirror';

const PROFILE_MODES = Object.freeze(['gamepad', 'remap', 'direct']);
const OUTPUT_TYPE_BY_MODE = Object.freeze({gamepad: 'pad', remap: 'pad', direct: 'keyboard'});
const SOURCE_KIND_BY_MODE = Object.freeze({gamepad: 'gamepad', remap: 'keyboard-mouse', direct: 'keyboard-mouse'});
const PRESETS = Object.freeze(['classic', 'swap', 'menu', 'custom']);

const LAYOUTS = Object.freeze({
  classic: Object.freeze([64, 128, 256, 512]),
  swap: Object.freeze([128, 64, 512, 256]),
  menu: Object.freeze([128, 512, 64, 256]),
});
const ACTIONS = Object.freeze([4, 8, 16, 32, 64, 128, 256, 512]);
const DIRECTIONS = Object.freeze([8, 32, 4, 16]);
const THRESHOLDS = Object.freeze([0.28, 0.42, 0.6]);

const LIMITS = Object.freeze({
  maxProfilesPerParticipant: 33,
  maxParticipants: 64,
  maxNameLength: 40,
  maxIdLength: 64,
  deadzoneMax: 0.35,
  radialDeadzoneMax: 0.35,
  sensitivityMin: 0.25,
  sensitivityMax: 2.5,
  mouseSensitivityMin: 0.25,
  mouseSensitivityMax: 3,
  maxKeysPerControl: 4,
  maxProfileBytes: 4096,
});

// Клавиши, которые можно назначать в keyboard → virtual gamepad. Модификаторы
// и F9 исключены на уровне allowlist: резервная комбинация Ctrl+Shift+F9 не
// может быть переназначена в игровой ввод.
const KEYBOARD_MAP_CODE_RE = /^(?:Key[A-Z]|Digit[0-9]|Arrow(?:Up|Down|Left|Right)|Space|Enter|Escape|Tab|Backspace|Home|End|PageUp|PageDown|Insert|Delete|Numpad[0-9]|F(?:1[0-2]|[1-8])|Comma|Period|Slash|Semicolon|Quote|BracketLeft|BracketRight|Backslash|Minus|Equal|Backquote)$/;

const PAD_KEY_CONTROLS = Object.freeze([
  'a', 'b', 'x', 'y', 'lb', 'rb', 'lt', 'rt', 'back', 'start', 'l3', 'r3',
  'up', 'down', 'left', 'right',
]);
const PAD_CONTROL_INDEX = Object.freeze({
  a: 0, b: 1, x: 2, y: 3, lb: 4, rb: 5, lt: 6, rt: 7,
  back: 8, start: 9, l3: 10, r3: 11, up: 12, down: 13, left: 14, right: 15,
});
const DEFAULT_KEYBOARD_TO_PAD = Object.freeze({
  a: Object.freeze(['KeyJ']), b: Object.freeze(['KeyK']), x: Object.freeze(['KeyU']), y: Object.freeze(['KeyI']),
  lb: Object.freeze(['KeyQ']), rb: Object.freeze(['KeyE']), lt: Object.freeze(['Digit1']), rt: Object.freeze(['Digit3']),
  back: Object.freeze(['Backspace']), start: Object.freeze(['Enter']), l3: Object.freeze([]), r3: Object.freeze([]),
  up: Object.freeze(['ArrowUp']), down: Object.freeze(['ArrowDown']),
  left: Object.freeze(['ArrowLeft']), right: Object.freeze(['ArrowRight']),
});

const PROFILE_KEYS = new Set([
  'id', 'name', 'mode', 'preset', 'bindings', 'buttons', 'threshold', 'left', 'right',
  'radialDeadzone', 'sensitivity', 'mini', 'deviceProfile', 'keyboardToPad', 'direct',
]);

function clampNumber(value, min, max, fallback) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function cleanName(value) {
  return typeof value === 'string'
    ? value.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, LIMITS.maxNameLength)
    : '';
}

function validProfileId(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= LIMITS.maxIdLength && /^[A-Za-z0-9_.:-]+$/.test(value);
}

function validDeviceProfile(value) {
  return typeof value === 'string' && value.length >= 1 && value.length <= LIMITS.maxIdLength && /^[A-Za-z0-9_.-]+$/.test(value);
}

function safeParticipantId(value) {
  return validId(value) && !['__proto__', 'prototype', 'constructor'].includes(value);
}

function cloneProfile(profile) {
  if (!profile || typeof profile !== 'object') return null;
  const keyboardToPad = {};
  for (const control of PAD_KEY_CONTROLS) keyboardToPad[control] = [...(profile.keyboardToPad?.[control] || [])];
  return {
    id: profile.id,
    name: profile.name,
    mode: profile.mode,
    preset: profile.preset,
    bindings: [...(profile.bindings || [])],
    buttons: [...(profile.buttons || [])],
    threshold: profile.threshold,
    left: profile.left,
    right: profile.right,
    radialDeadzone: profile.radialDeadzone,
    sensitivity: profile.sensitivity,
    mini: profile.mini === true,
    deviceProfile: profile.deviceProfile ?? null,
    keyboardToPad,
    direct: {
      mouseEnabled: profile.direct?.mouseEnabled !== false,
      mouseSensitivity: profile.direct?.mouseSensitivity ?? 1,
      wheel: profile.direct?.wheel !== false,
    },
  };
}

function legacyDefaultBindings() {
  return [...LAYOUTS.classic, 0, 0, 0, 0, 0, 0, 0, 0, ...DIRECTIONS];
}

function zone(value, fallback = 0.12) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= LIMITS.deadzoneMax
    ? value : fallback;
}

function validBindings(value) {
  return Array.isArray(value) && value.length === 16 &&
    value.every(entry => entry === 0 || ACTIONS.includes(entry));
}

function derivePreset(bindings) {
  for (const key of Object.keys(LAYOUTS)) {
    const layout = [...LAYOUTS[key], 0, 0, 0, 0, 0, 0, 0, 0, ...DIRECTIONS];
    if (layout.every((entry, i) => entry === bindings[i])) return key;
  }
  return 'custom';
}

function validButtons(value) {
  return Array.isArray(value) && value.length === 16 && value.every((entry, i) =>
    Number.isInteger(entry) && entry >= -1 && entry < 16 &&
    (entry === -1 || ([6, 7].includes(i) === [6, 7].includes(entry))));
}

function normalizeKeyboardToPad(raw) {
  const out = {};
  const source = isPlainObject(raw) ? raw : null;
  for (const control of PAD_KEY_CONTROLS) {
    const fallback = [...DEFAULT_KEYBOARD_TO_PAD[control]];
    if (!source || !Object.hasOwn(source, control)) {
      out[control] = fallback;
      continue;
    }
    const list = source[control];
    if (!Array.isArray(list)) {
      out[control] = fallback;
      continue;
    }
    const seen = new Set();
    const codes = [];
    for (const code of list) {
      if (typeof code !== 'string' || !KEYBOARD_MAP_CODE_RE.test(code) || seen.has(code)) continue;
      seen.add(code);
      codes.push(code);
      if (codes.length >= LIMITS.maxKeysPerControl) break;
    }
    out[control] = codes;
  }
  return out;
}

function normalizeDirect(raw) {
  const source = isPlainObject(raw) ? raw : {};
  return {
    mouseEnabled: source.mouseEnabled !== false,
    mouseSensitivity: clampNumber(source.mouseSensitivity, LIMITS.mouseSensitivityMin, LIMITS.mouseSensitivityMax, 1),
    wheel: source.wheel !== false,
  };
}

function normalizeProfile(value, options = {}) {
  const v = isPlainObject(value) ? value : {};
  const bindings = validBindings(v.bindings) ? [...v.bindings] : legacyDefaultBindings();
  const buttons = validButtons(v.buttons) ? [...v.buttons] : Array.from({length: 16}, (_, i) => i);
  const fallbackId = validProfileId(options.fallbackId) ? options.fallbackId : 'p-1';
  return {
    id: validProfileId(v.id) ? v.id : fallbackId,
    name: cleanName(v.name !== undefined ? v.name : options.name),
    mode: PROFILE_MODES.includes(v.mode) ? v.mode : 'gamepad',
    preset: derivePreset(bindings),
    bindings,
    buttons,
    threshold: THRESHOLDS.includes(v.threshold) ? v.threshold : 0.42,
    left: zone(v.left, 0.12),
    right: zone(v.right, 0.12),
    radialDeadzone: clampNumber(v.radialDeadzone, 0, LIMITS.radialDeadzoneMax, 0),
    sensitivity: clampNumber(v.sensitivity, LIMITS.sensitivityMin, LIMITS.sensitivityMax, 1),
    mini: v.mini === true,
    deviceProfile: validDeviceProfile(v.deviceProfile) ? v.deviceProfile : null,
    keyboardToPad: normalizeKeyboardToPad(v.keyboardToPad),
    direct: normalizeDirect(v.direct),
  };
}

function validateProfile(value) {
  if (!isPlainObject(value)) return fail('INVALID_ARGUMENT', {errors: ['profile']});
  const errors = [];
  for (const key of Object.keys(value)) if (!PROFILE_KEYS.has(key)) errors.push('unknown:' + key.slice(0, 32));
  if (!validProfileId(value.id)) errors.push('id');
  if (typeof value.name !== 'string' || value.name.length > LIMITS.maxNameLength || cleanName(value.name) !== value.name) errors.push('name');
  if (!PROFILE_MODES.includes(value.mode)) errors.push('mode');
  if (!validBindings(value.bindings)) errors.push('bindings');
  else if (!PRESETS.includes(value.preset) || derivePreset(value.bindings) !== value.preset) errors.push('preset');
  if (!validButtons(value.buttons)) errors.push('buttons');
  if (!THRESHOLDS.includes(value.threshold)) errors.push('threshold');
  if (typeof value.left !== 'number' || !Number.isFinite(value.left) || value.left < 0 || value.left > LIMITS.deadzoneMax) errors.push('left');
  if (typeof value.right !== 'number' || !Number.isFinite(value.right) || value.right < 0 || value.right > LIMITS.deadzoneMax) errors.push('right');
  if (typeof value.radialDeadzone !== 'number' || !Number.isFinite(value.radialDeadzone) ||
      value.radialDeadzone < 0 || value.radialDeadzone > LIMITS.radialDeadzoneMax) errors.push('radialDeadzone');
  if (typeof value.sensitivity !== 'number' || !Number.isFinite(value.sensitivity) ||
      value.sensitivity < LIMITS.sensitivityMin || value.sensitivity > LIMITS.sensitivityMax) errors.push('sensitivity');
  if (typeof value.mini !== 'boolean') errors.push('mini');
  if (value.deviceProfile !== null && !validDeviceProfile(value.deviceProfile)) errors.push('deviceProfile');
  if (!isPlainObject(value.keyboardToPad)) errors.push('keyboardToPad');
  else {
    for (const key of Object.keys(value.keyboardToPad)) {
      if (!PAD_KEY_CONTROLS.includes(key)) errors.push('keyboardToPad.unknown');
    }
    for (const control of PAD_KEY_CONTROLS) {
      const list = value.keyboardToPad[control];
      if (!Array.isArray(list) || list.length > LIMITS.maxKeysPerControl) {
        errors.push('keyboardToPad.' + control);
        continue;
      }
      const seen = new Set();
      for (const code of list) {
        if (typeof code !== 'string' || !KEYBOARD_MAP_CODE_RE.test(code) || seen.has(code)) {
          errors.push('keyboardToPad.' + control);
          break;
        }
        seen.add(code);
      }
    }
  }
  if (!isPlainObject(value.direct)) errors.push('direct');
  else {
    for (const key of Object.keys(value.direct)) {
      if (!['mouseEnabled', 'mouseSensitivity', 'wheel'].includes(key)) errors.push('direct.unknown');
    }
    if (typeof value.direct.mouseEnabled !== 'boolean') errors.push('direct.mouseEnabled');
    if (typeof value.direct.wheel !== 'boolean') errors.push('direct.wheel');
    if (typeof value.direct.mouseSensitivity !== 'number' || !Number.isFinite(value.direct.mouseSensitivity) ||
        value.direct.mouseSensitivity < LIMITS.mouseSensitivityMin || value.direct.mouseSensitivity > LIMITS.mouseSensitivityMax) {
      errors.push('direct.mouseSensitivity');
    }
  }
  let encoded = '';
  try {
    encoded = JSON.stringify(value);
  } catch {
    errors.push('size');
  }
  if (typeof encoded !== 'string' || encoded.length > LIMITS.maxProfileBytes) errors.push('size');
  if (errors.length) return fail('INVALID_ARGUMENT', {errors: [...new Set(errors)]});
  return ok({profile: cloneProfile(value)});
}

// ------------------------------------------------------------------ migration v1

function migrateControllerV1(raw) {
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      return fail('INVALID_ARGUMENT', {detail: 'LEGACY_JSON'});
    }
  }
  if (!isPlainObject(value) || !Array.isArray(value.games) ||
      value.games.length < 1 || value.games.length > LIMITS.maxProfilesPerParticipant) {
    return fail('INVALID_ARGUMENT', {detail: 'LEGACY_SHAPE'});
  }
  const seen = new Set();
  const profiles = [];
  for (let i = 0; i < value.games.length; i++) {
    const game = value.games[i];
    if (!isPlainObject(game)) return fail('INVALID_ARGUMENT', {detail: 'LEGACY_GAME'});
    const name = cleanName(game.name);
    if ((i && !name) || (!i && name) || seen.has(name.toLowerCase())) {
      return fail('INVALID_ARGUMENT', {detail: 'LEGACY_NAMES'});
    }
    seen.add(name.toLowerCase());
    profiles.push(normalizeProfile({...game, name}, {fallbackId: `legacy-${i}`}));
  }
  const selected = Number.isInteger(value.selected) && profiles[value.selected] ? value.selected : 0;
  return ok({profiles, selected, migrated: true, source: LEGACY_STORAGE_KEY});
}

function toLegacyV1(stateOrParticipant, participantId = 'local') {
  let ps;
  if (Array.isArray(stateOrParticipant)) ps = {profiles: stateOrParticipant, selected: 0};
  else if (isPlainObject(stateOrParticipant) && isPlainObject(stateOrParticipant.participants)) {
    ps = isPlainObject(stateOrParticipant.participants[participantId])
      ? stateOrParticipant.participants[participantId]
      : {profiles: [], selected: 0};
  } else ps = isPlainObject(stateOrParticipant) ? stateOrParticipant : {profiles: [], selected: 0};
  const profiles = Array.isArray(ps.profiles) ? ps.profiles : [];
  const selected = Number.isInteger(ps.selected) && profiles[ps.selected] ? ps.selected : 0;
  return {
    games: profiles.map(profile => ({
      name: profile.name,
      preset: profile.preset,
      bindings: [...profile.bindings],
      buttons: [...profile.buttons],
      threshold: profile.threshold,
      left: profile.left,
      right: profile.right,
      mini: profile.mini === true,
    })),
    selected,
  };
}

function normalizeParticipantState(raw, options = {}) {
  if (!isPlainObject(raw) || !Array.isArray(raw.profiles) ||
      raw.profiles.length < 1 || raw.profiles.length > LIMITS.maxProfilesPerParticipant) {
    return fail('INVALID_ARGUMENT', {detail: 'PARTICIPANT_STATE'});
  }
  const seenNames = new Set();
  const seenIds = new Set();
  const profiles = [];
  for (let i = 0; i < raw.profiles.length; i++) {
    const entry = raw.profiles[i];
    if (!isPlainObject(entry)) return fail('INVALID_ARGUMENT', {detail: 'PROFILE_ENTRY'});
    const name = cleanName(entry.name);
    if ((i && !name) || (!i && name) || seenNames.has(name.toLowerCase())) {
      return fail('INVALID_ARGUMENT', {detail: 'PROFILE_NAMES'});
    }
    seenNames.add(name.toLowerCase());
    let profile = normalizeProfile({...entry, name}, {fallbackId: `p-${i + 1}`});
    if (seenIds.has(profile.id)) {
      let candidate = `p-${i + 1}`;
      let suffix = 1;
      while (seenIds.has(candidate)) candidate = `p-${i + 1}-${++suffix}`;
      profile = normalizeProfile({...profile, id: candidate.slice(0, LIMITS.maxIdLength)}, {fallbackId: candidate});
    }
    seenIds.add(profile.id);
    profiles.push(profile);
  }
  const selected = Number.isInteger(raw.selected) && profiles[raw.selected] ? raw.selected : 0;
  return ok({profiles, selected});
}

function createDefaultProfile(fallbackId = 'p-1', name = '') {
  return normalizeProfile({name}, {fallbackId});
}

function createDefaultState(participantId = 'local', fallbackId = 'p-1') {
  const state = {schema: PROFILE_SCHEMA, participants: {}};
  state.participants[participantId] = {profiles: [createDefaultProfile(fallbackId, '')], selected: 0};
  return state;
}

function normalizeState(raw) {
  if (!isPlainObject(raw) || raw.schema !== PROFILE_SCHEMA || !isPlainObject(raw.participants)) {
    return fail('INVALID_ARGUMENT', {detail: 'STATE'});
  }
  const participants = {};
  let count = 0;
  for (const participantId of Object.keys(raw.participants)) {
    if (!safeParticipantId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'PARTICIPANT_ID'});
    if (++count > LIMITS.maxParticipants) return fail('INVALID_ARGUMENT', {detail: 'PARTICIPANTS_LIMIT'});
    const normalized = normalizeParticipantState(raw.participants[participantId]);
    if (!normalized.ok) return normalized;
    participants[participantId] = {profiles: normalized.profiles, selected: normalized.selected};
  }
  if (count === 0) return fail('INVALID_ARGUMENT', {detail: 'STATE_EMPTY'});
  return ok({state: {schema: PROFILE_SCHEMA, participants}});
}

// ------------------------------------------------------------------ profile store

class ProfileStore {
  constructor({storage = null, idFactory = null, legacyParticipantId = 'local'} = {}) {
    this.storage = storage && typeof storage.getItem === 'function' && typeof storage.setItem === 'function' ? storage : null;
    this.legacyParticipantId = safeParticipantId(legacyParticipantId) ? legacyParticipantId : 'local';
    this.idFactory = typeof idFactory === 'function' ? idFactory : null;
    this.counter = 0;
    this.migrated = false;
    this.reconciled = false;
    this.state = createDefaultState(this.legacyParticipantId, 'p-1');
    this.load();
  }

  #read(key) {
    if (!this.storage) return null;
    try {
      const value = this.storage.getItem(key);
      return typeof value === 'string' ? value : null;
    } catch {
      return null;
    }
  }

  #nextProfileId(profiles = []) {
    for (let i = 0; i < 64; i++) {
      const raw = this.idFactory ? this.idFactory() : `p-${++this.counter}`;
      const id = String(raw === undefined || raw === null ? '' : raw).replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, LIMITS.maxIdLength);
      if (validProfileId(id) && !profiles.some(profile => profile.id === id)) return id;
    }
    let fallback = `p-${++this.counter}`;
    while (profiles.some(profile => profile.id === fallback)) fallback = `p-${++this.counter}`;
    return fallback.slice(0, LIMITS.maxIdLength);
  }

  // Обратная совместимость записи: если существующий renderer (v1) изменил
  // craftlink.controller.v1 после нашей записи, переносим его legacy-поля в
  // local-участника, сохраняя новые поля (mode/sensitivity/...) по совпадению
  // имени профиля. Приоритет v2 сохраняется, если v1 не менялся.
  #mergeLegacyV1(state, v1Raw) {
    const migrated = migrateControllerV1(v1Raw);
    if (!migrated.ok) return false;
    const local = state.participants[this.legacyParticipantId];
    const byName = new Map();
    if (local && Array.isArray(local.profiles)) {
      for (const profile of local.profiles) byName.set(profile.name.toLowerCase(), profile);
    }
    const seenIds = new Set();
    const profiles = [];
    for (let i = 0; i < migrated.profiles.length; i++) {
      const incoming = migrated.profiles[i];
      const existing = byName.get(incoming.name.toLowerCase());
      const extras = existing ? {
        id: existing.id, mode: existing.mode, sensitivity: existing.sensitivity,
        radialDeadzone: existing.radialDeadzone, deviceProfile: existing.deviceProfile,
        keyboardToPad: existing.keyboardToPad, direct: existing.direct,
      } : {};
      let profile = normalizeProfile({
        name: incoming.name, bindings: incoming.bindings, buttons: incoming.buttons,
        threshold: incoming.threshold, left: incoming.left, right: incoming.right, mini: incoming.mini,
        ...extras,
      }, {fallbackId: existing ? existing.id : `legacy-${i}`});
      if (seenIds.has(profile.id)) {
        let candidate = `p-${i + 1}`;
        let suffix = 1;
        while (seenIds.has(candidate)) candidate = `p-${i + 1}-${++suffix}`;
        profile = normalizeProfile({...profile, id: candidate}, {fallbackId: candidate});
      }
      seenIds.add(profile.id);
      profiles.push(profile);
    }
    state.participants[this.legacyParticipantId] = {profiles, selected: migrated.selected};
    return true;
  }

  load() {
    this.migrated = false;
    this.reconciled = false;
    let state = null;
    const v2 = this.#read(PROFILE_STORAGE_KEY);
    if (v2 !== null) {
      try {
        const normalized = normalizeState(JSON.parse(v2));
        if (normalized.ok) state = normalized.state;
      } catch { /* Corrupt v2 falls back to v1/default. */ }
    }
    if (state) {
      const v1 = this.#read(LEGACY_STORAGE_KEY);
      const mirror = this.#read(MIRROR_STORAGE_KEY);
      if (v1 !== null && mirror !== null && v1 !== mirror) {
        this.reconciled = this.#mergeLegacyV1(state, v1);
      }
    } else {
      const v1 = this.#read(LEGACY_STORAGE_KEY);
      if (v1 !== null) {
        const migrated = migrateControllerV1(v1);
        if (migrated.ok) {
          state = {schema: PROFILE_SCHEMA, participants: {}};
          state.participants[this.legacyParticipantId] = {profiles: migrated.profiles, selected: migrated.selected};
          this.migrated = true;
        }
      }
    }
    this.state = state || createDefaultState(this.legacyParticipantId, this.#nextProfileId([]));
    if (!this.state.participants[this.legacyParticipantId]) {
      this.state.participants[this.legacyParticipantId] = {profiles: [createDefaultProfile(this.#nextProfileId([]), '')], selected: 0};
    }
    // Persist the reconciled state so the next load does not re-merge the same
    // legacy snapshot (best-effort; read-only storage keeps the in-memory state).
    if (this.reconciled) this.save();
    return this;
  }

  save() {
    const normalized = normalizeState(this.state);
    if (!normalized.ok) return false;
    this.state = normalized.state;
    if (!this.storage) return true;
    try {
      const legacy = JSON.stringify(toLegacyV1(this.state, this.legacyParticipantId));
      this.storage.setItem(PROFILE_STORAGE_KEY, JSON.stringify(this.state));
      this.storage.setItem(LEGACY_STORAGE_KEY, legacy);
      this.storage.setItem(MIRROR_STORAGE_KEY, legacy);
      return true;
    } catch {
      return false;
    }
  }

  #participantState(participantId, create = true) {
    if (!safeParticipantId(participantId)) return null;
    let ps = this.state.participants[participantId];
    if (!ps && create) {
      if (Object.keys(this.state.participants).length >= LIMITS.maxParticipants) return null;
      ps = {profiles: [createDefaultProfile(this.#nextProfileId([]), '')], selected: 0};
      this.state.participants[participantId] = ps;
    }
    return ps || null;
  }

  #resolveIndex(participantId, ref) {
    const ps = this.#participantState(participantId, false);
    if (!ps) return -1;
    if (ref === undefined || ref === null) return ps.selected;
    if (Number.isInteger(ref)) return ref >= 0 && ref < ps.profiles.length ? ref : -1;
    if (isPlainObject(ref) && validProfileId(ref.id)) ref = ref.id;
    if (typeof ref === 'string') {
      let index = ps.profiles.findIndex(profile => profile.id === ref);
      if (index < 0 && ref.length > 0) index = ps.profiles.findIndex(profile => profile.name === ref);
      return index;
    }
    return -1;
  }

  snapshot(participantId) {
    if (participantId === undefined) return JSON.parse(JSON.stringify(this.state));
    const ps = this.#participantState(participantId, false);
    return ps ? JSON.parse(JSON.stringify(ps)) : null;
  }

  stateOf(participantId) {
    return this.snapshot(participantId);
  }

  getProfile(participantId, ref) {
    const ps = this.#participantState(participantId, false);
    const index = this.#resolveIndex(participantId, ref);
    if (!ps || index < 0) return null;
    return cloneProfile(ps.profiles[index]);
  }

  addProfile(participantId, input) {
    if (!safeParticipantId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    const ps = this.#participantState(participantId, true);
    if (!ps) return fail('CONFLICT', {detail: 'PARTICIPANTS_LIMIT'});
    const data = typeof input === 'string' ? {name: input} : input;
    if (!isPlainObject(data)) return fail('INVALID_ARGUMENT', {detail: 'profile'});
    const name = cleanName(data.name);
    if (!name) return fail('INVALID_ARGUMENT', {detail: 'PROFILE_NAME'});
    if (ps.profiles.length >= LIMITS.maxProfilesPerParticipant) return fail('UNSUPPORTED', {detail: 'PROFILE_LIMIT'});
    if (ps.profiles.some(profile => profile.name.toLowerCase() === name.toLowerCase())) {
      return fail('CONFLICT', {detail: 'PROFILE_NAME'});
    }
    const id = validProfileId(data.id) && !ps.profiles.some(profile => profile.id === data.id)
      ? data.id : this.#nextProfileId(ps.profiles);
    const profile = normalizeProfile({...data, name, id}, {fallbackId: id});
    ps.profiles.push(profile);
    ps.selected = ps.profiles.length - 1;
    const saved = this.save();
    return ok({profile: cloneProfile(profile), index: ps.selected, saved});
  }

  updateProfile(participantId, ref, changes) {
    const ps = this.#participantState(participantId, false);
    if (!ps) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    const index = this.#resolveIndex(participantId, ref);
    if (index < 0) return fail('NOT_FOUND', {detail: 'PROFILE'});
    if (!isPlainObject(changes)) return fail('INVALID_ARGUMENT', {detail: 'changes'});
    const current = ps.profiles[index];
    const name = index === 0 ? '' : cleanName(changes.name !== undefined ? changes.name : current.name);
    if (index > 0 && !name) return fail('INVALID_ARGUMENT', {detail: 'PROFILE_NAME'});
    if (index > 0 && ps.profiles.some((profile, i) => i !== index && profile.name.toLowerCase() === name.toLowerCase())) {
      return fail('CONFLICT', {detail: 'PROFILE_NAME'});
    }
    const profile = normalizeProfile({...current, ...changes, id: current.id, name}, {fallbackId: current.id});
    ps.profiles[index] = profile;
    const saved = this.save();
    return ok({profile: cloneProfile(profile), index, saved});
  }

  removeProfile(participantId, ref) {
    const ps = this.#participantState(participantId, false);
    if (!ps) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    const index = this.#resolveIndex(participantId, ref);
    if (index < 0) return fail('NOT_FOUND', {detail: 'PROFILE'});
    if (index === 0) return fail('INVALID_STATE', {detail: 'DEFAULT_PROFILE'});
    const [removed] = ps.profiles.splice(index, 1);
    if (ps.selected === index) ps.selected = 0;
    else if (ps.selected > index) ps.selected -= 1;
    if (ps.selected >= ps.profiles.length) ps.selected = 0;
    const saved = this.save();
    return ok({removed: {id: removed.id, index}, selected: ps.selected, saved});
  }

  resetProfile(participantId, ref) {
    const ps = this.#participantState(participantId, false);
    if (!ps) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    const index = this.#resolveIndex(participantId, ref);
    if (index < 0) return fail('NOT_FOUND', {detail: 'PROFILE'});
    const current = ps.profiles[index];
    const profile = normalizeProfile({id: current.id, name: current.name}, {fallbackId: current.id});
    ps.profiles[index] = profile;
    const saved = this.save();
    return ok({profile: cloneProfile(profile), index, saved});
  }

  setSelected(participantId, ref) {
    const ps = this.#participantState(participantId, false);
    if (!ps) return fail('NOT_FOUND', {detail: 'PARTICIPANT'});
    const index = this.#resolveIndex(participantId, ref);
    if (index < 0) return fail('NOT_FOUND', {detail: 'PROFILE'});
    ps.selected = index;
    const saved = this.save();
    return ok({index, profile: cloneProfile(ps.profiles[index]), saved});
  }

  profilesFor(participantId) {
    if (!safeParticipantId(participantId)) return null;
    const store = this;
    const ensure = () => store.#participantState(participantId, true);
    return {
      participantId,
      get list() {
        const ps = ensure();
        return ps ? ps.profiles.map(cloneProfile) : [];
      },
      get value() {
        const ps = ensure();
        return ps ? cloneProfile(ps.profiles[ps.selected]) : null;
      },
      get index() {
        const ps = ensure();
        return ps ? ps.selected : -1;
      },
      get names() {
        const ps = ensure();
        return ps ? ps.profiles.map(profile => profile.name) : [];
      },
      get(ref) { return store.getProfile(participantId, ref); },
      select(ref) { return store.setSelected(participantId, ref); },
      add(name, fields = {}) {
        const input = typeof name === 'string' ? {...(isPlainObject(fields) ? fields : {}), name} : name;
        return store.addProfile(participantId, input);
      },
      update(ref, changes) {
        if (changes === undefined) return store.updateProfile(participantId, undefined, ref);
        return store.updateProfile(participantId, ref, changes);
      },
      change(changes, ref) { return store.updateProfile(participantId, ref, changes); },
      remove(ref) { return store.removeProfile(participantId, ref); },
      reset(ref) { return store.resetProfile(participantId, ref); },
      save() { return store.save(); },
    };
  }
}

function createProfileStore(options = {}) {
  return new ProfileStore(options);
}

// ------------------------------------------------------------------ input transforms

function transformStick(x, y, {deadzone = 0, radialDeadzone = 0, sensitivity = 1} = {}) {
  const xv = typeof x === 'number' && Number.isFinite(x) ? Math.min(1, Math.max(-1, x)) : 0;
  const yv = typeof y === 'number' && Number.isFinite(y) ? Math.min(1, Math.max(-1, y)) : 0;
  const dead = Math.min(LIMITS.deadzoneMax, Math.max(0,
    typeof deadzone === 'number' && Number.isFinite(deadzone) ? deadzone : 0,
    typeof radialDeadzone === 'number' && Number.isFinite(radialDeadzone) ? radialDeadzone : 0));
  const sens = clampNumber(sensitivity, LIMITS.sensitivityMin, LIMITS.sensitivityMax, 1);
  const length = Math.hypot(xv, yv);
  if (!Number.isFinite(length) || length === 0 || length <= dead) return [0, 0];
  const scale = ((Math.min(1, length) - dead) / (length * (1 - dead))) * sens;
  return [
    Math.max(-1, Math.min(1, xv * scale)),
    Math.max(-1, Math.min(1, yv * scale)),
  ];
}

function normalizeGamepad(raw, profile) {
  const p = normalizeProfile(isPlainObject(profile) ? profile : {});
  const source = isPlainObject(raw) ? raw : {};
  const sourceButtons = Array.isArray(source.buttons) ? source.buttons : [];
  const buttons = Array(16).fill(0);
  const triggers = [0, 0];
  for (let i = 0; i < 16; i++) {
    const dest = p.buttons[i];
    if (dest === -1 || dest === undefined) continue;
    const entry = sourceButtons[i];
    let pressed = false;
    let value = 0;
    if (entry && typeof entry === 'object') {
      pressed = entry.pressed === true;
      value = clampNumber(entry.value, 0, 1, pressed ? 1 : 0);
    } else if (typeof entry === 'number') {
      value = clampNumber(entry, 0, 1, 0);
      pressed = value >= 0.5;
    } else if (entry === true) {
      pressed = true;
      value = 1;
    }
    if (dest === 6 || dest === 7) {
      const slot = dest - 6;
      triggers[slot] = Math.max(triggers[slot], value);
    }
    if (pressed) buttons[dest] = 1;
  }
  if (Array.isArray(source.triggers)) {
    for (let slot = 0; slot < 2; slot++) {
      const value = clampNumber(source.triggers[slot], 0, 1, 0);
      triggers[slot] = Math.max(triggers[slot], value);
    }
  }
  const sourceAxes = Array.isArray(source.axes) ? source.axes : [];
  const left = transformStick(sourceAxes[0], sourceAxes[1], {
    deadzone: p.left, radialDeadzone: p.radialDeadzone, sensitivity: p.sensitivity,
  });
  const right = transformStick(sourceAxes[2], sourceAxes[3], {
    deadzone: p.right, radialDeadzone: p.radialDeadzone, sensitivity: p.sensitivity,
  });
  return normalizeSnapshot('pad', {type: 'pad', buttons, axes: [...left, ...right], triggers});
}

function keyboardToPadSnapshot(pressedCodes, profile) {
  const p = normalizeProfile(isPlainObject(profile) ? profile : {});
  const pressed = new Set(Array.isArray(pressedCodes)
    ? pressedCodes.filter(code => typeof code === 'string') : []);
  const buttons = Array(16).fill(0);
  const triggers = [0, 0];
  for (const control of PAD_KEY_CONTROLS) {
    const codes = p.keyboardToPad[control] || [];
    if (!codes.some(code => pressed.has(code))) continue;
    const index = PAD_CONTROL_INDEX[control];
    buttons[index] = 1;
    if (control === 'lt') triggers[0] = 1;
    else if (control === 'rt') triggers[1] = 1;
  }
  return normalizeSnapshot('pad', {type: 'pad', buttons, axes: [0, 0, 0, 0], triggers});
}

// Классификация клавиатурного события до попадания в игровой ввод.
// Ctrl+Shift+F9 — зарезервированная локальная аварийная комбинация; другие
// сочетания с Ctrl/Alt/Meta и Escape — локальные, не игровые. Space — обычный
// разрешённый игровой ввод.
function filterKeyboardEvent(event) {
  if (!isPlainObject(event) || typeof event.code !== 'string') {
    return {blocked: true, emergency: false, localShortcut: false, game: false, invalid: true};
  }
  const ctrl = event.ctrlKey === true;
  const shift = event.shiftKey === true;
  const alt = event.altKey === true;
  const meta = event.metaKey === true;
  if (event.code === 'F9' && ctrl && shift) {
    return {
      blocked: true, emergency: true, localShortcut: false, game: false,
      action: 'emergency_stop', reason: 'EMERGENCY_STOP',
    };
  }
  if (ctrl || alt || meta) {
    return {blocked: true, emergency: false, localShortcut: true, game: false};
  }
  if (event.code === 'Escape') {
    return {blocked: true, emergency: false, localShortcut: true, game: false};
  }
  return {blocked: false, emergency: false, localShortcut: false, game: true};
}

function isReservedHotkey(event) {
  return filterKeyboardEvent(event).emergency === true;
}

function normalizeDirectInput(profile, raw = {}) {
  const p = normalizeProfile(isPlainObject(profile) ? profile : {});
  const source = isPlainObject(raw) ? raw : {};
  const seen = new Set();
  const keys = [];
  for (const code of Array.isArray(source.keys) ? source.keys : []) {
    if (typeof code !== 'string' || !KEYBOARD_MAP_CODE_RE.test(code) || seen.has(code)) continue;
    seen.add(code);
    keys.push(code);
    if (keys.length >= KEYBOARD_MAX_KEYS) break;
  }
  const modifiers = Number.isInteger(source.modifiers) ? (source.modifiers & MODIFIER_MASK) : 0;
  // Резервная комбинация не должна попасть в снимок даже при прямом вводе.
  if (((modifiers & CTRL_MASK) !== 0) && ((modifiers & SHIFT_MASK) !== 0)) {
    const index = keys.indexOf('F9');
    if (index >= 0) keys.splice(index, 1);
  }
  const keyboard = normalizeSnapshot('keyboard', {type: 'keyboard', keys, modifiers});
  let mouse;
  if (p.direct.mouseEnabled) {
    const m = isPlainObject(source.mouse) ? source.mouse : {};
    const sensitivity = p.direct.mouseSensitivity;
    const dx = clampNumber(Math.round(clampNumber(m.dx, -MOUSE_DELTA_MAX, MOUSE_DELTA_MAX, 0) * sensitivity), -MOUSE_DELTA_MAX, MOUSE_DELTA_MAX, 0);
    const dy = clampNumber(Math.round(clampNumber(m.dy, -MOUSE_DELTA_MAX, MOUSE_DELTA_MAX, 0) * sensitivity), -MOUSE_DELTA_MAX, MOUSE_DELTA_MAX, 0);
    const wheel = p.direct.wheel ? Math.trunc(clampNumber(m.wheel, -WHEEL_MAX, WHEEL_MAX, 0)) : 0;
    const rawButtons = typeof m.buttons === 'number' && Number.isFinite(m.buttons) ? Math.trunc(m.buttons) : 0;
    const buttons = rawButtons & MOUSE_BUTTONS_MASK;
    mouse = normalizeSnapshot('mouse', {type: 'mouse', buttons, dx, dy, wheel});
  } else {
    mouse = normalizeSnapshot('mouse', neutralSnapshot('mouse'));
  }
  return {keyboard, mouse};
}

function profileRuntime(profile) {
  const mode = PROFILE_MODES.includes(profile?.mode) ? profile.mode : 'gamepad';
  const outputType = OUTPUT_TYPE_BY_MODE[mode];
  const sourceKind = SOURCE_KIND_BY_MODE[mode];
  return {
    mode,
    outputType,
    sourceKind,
    deviceType: outputType === 'pad' ? 'gamepad' : 'keyboard',
    mouseEnabled: mode === 'direct' && profile?.direct?.mouseEnabled !== false,
  };
}

module.exports = {
  PROFILE_SCHEMA, PROFILE_STORAGE_KEY, LEGACY_STORAGE_KEY, MIRROR_STORAGE_KEY,
  PROFILE_MODES, OUTPUT_TYPE_BY_MODE, SOURCE_KIND_BY_MODE, PRESETS,
  LAYOUTS, ACTIONS, DIRECTIONS, THRESHOLDS, LIMITS,
  KEYBOARD_MAP_CODE_RE, PAD_KEY_CONTROLS, PAD_CONTROL_INDEX, DEFAULT_KEYBOARD_TO_PAD,
  cleanName, zone, validProfileId, validDeviceProfile, derivePreset,
  cloneProfile, normalizeKeyboardToPad, normalizeDirect, normalizeProfile, validateProfile,
  migrateControllerV1, toLegacyV1, normalizeParticipantState, normalizeState,
  createDefaultProfile, createDefaultState, ProfileStore, createProfileStore,
  transformStick, normalizeGamepad, keyboardToPadSnapshot,
  filterKeyboardEvent, isReservedHotkey, normalizeDirectInput, profileRuntime,
};
