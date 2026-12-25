'use strict';

// RP-01B — жизненный цикл логических устройств и mock-backend.
// Absent -> Creating -> ConnectedNeutral <-> ConnectedActive -> Destroying -> Absent;
// Failed -> нейтрализация/диагностика/управляемое восстановление (recover/destroy).
//
// * neutralize/release НЕ уничтожает устройство: identity (deviceId/identityKey/
//   handle/xinputIndex) сохраняется при паузе, отзыве, смене владельца и профиля
//   в пределах одного типа и hostEpoch.
// * destroy — только явные причины: SESSION_CLOSED / TYPE_CHANGED / HOST_SWITCH
//   (fence эпохи) / BACKEND_FAILURE.
// * mock-backend симулирует XInput-ёмкость 0..3 с учётом физических геймпадов и
//   общий системный keyboard/mouse; реальный backend (HIDMaestro DeviceHost)
//   подключается на RP-03 через тот же контракт.

const {randomUUID} = require('node:crypto');
const {
  ok, fail, explicitReason, validId, validSlot, validPositiveInt,
  DEVICE_TYPES, DEVICE_TYPE_SET, DIAG_DEVICE_TYPES, isPlainObject,
  defaultNow, createEmitter,
} = require('./reasons.cjs');

const DEFAULT_PROFILES = Object.freeze({
  pad: Object.freeze(['xbox-360-wired']),
  keyboard: Object.freeze(['keychron-q6']),
  mouse: Object.freeze(['logitech-g502-hero']),
});
// A05: same allowlist as DeviceHost identityKey (1..64, [A-Za-z0-9_.:-]).
const IDENTITY_KEY_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const DEVICE_STATES = Object.freeze(['Absent', 'Creating', 'ConnectedNeutral', 'ConnectedActive', 'Destroying', 'Failed']);
const DIAG_DEVICE_STATES = Object.freeze({
  Absent: 'absent', Creating: 'creating', ConnectedNeutral: 'connected_neutral',
  ConnectedActive: 'connected_active', Destroying: 'destroying', Failed: 'failed',
});
const DESTROY_REASONS = Object.freeze(['SESSION_CLOSED', 'TYPE_CHANGED', 'HOST_SWITCH', 'BACKEND_FAILURE']);
const DESTROY_REASON_SET = new Set(DESTROY_REASONS);
// Destroy action -> normalized RP-00 diagnostic reason code.
const DESTROY_REASON_CODES = Object.freeze({
  SESSION_CLOSED: 'SESSION_CLOSED', TYPE_CHANGED: 'TARGET_CHANGED',
  HOST_SWITCH: 'HOST_SWITCH', BACKEND_FAILURE: 'BACKEND_ERROR',
});
const DEVICE_DEFAULT_LEASE_MS = 5000;

class MockDeviceBackend {
  constructor({xinputLimit = 4, physicalXInput = [0], profilesByType = DEFAULT_PROFILES, prefix = 'mock'} = {}) {
    this.xinputLimit = Number.isInteger(xinputLimit) && xinputLimit >= 1 && xinputLimit <= 4 ? xinputLimit : 4;
    const physical = Array.isArray(physicalXInput) ? [...new Set(physicalXInput)] : [];
    this.physical = physical
      .filter(i => Number.isInteger(i) && i >= 0 && i < this.xinputLimit)
      .sort((a, b) => a - b);
    this.profilesByType = {};
    for (const type of DEVICE_TYPES) {
      const list = profilesByType && Array.isArray(profilesByType[type])
        ? profilesByType[type].filter(p => typeof p === 'string' && p.length > 0 && p.length <= 64)
        : [];
      this.profilesByType[type] = list.length ? [...list] : [...DEFAULT_PROFILES[type]];
    }
    this.prefix = prefix;
    this.devices = new Map();
    this.identities = new Map();
    this.counter = 0;
    this.identityCounter = 0;
    this.faults = {create: false};
    this.stats = {created: 0, destroyed: 0, neutralized: 0, applied: 0, rejected: 0, armed: 0};
  }

  defaultProfile(type) {
    return this.profilesByType[type]?.[0] || null;
  }

  supportsProfile(type, profile) {
    return DEVICE_TYPE_SET.has(type) && typeof profile === 'string' && (this.profilesByType[type] || []).includes(profile);
  }

  occupiedXInput() {
    const used = new Set(this.physical);
    for (const d of this.devices.values()) {
      if (d.type === 'pad' && d.state !== 'destroyed' && d.xinputIndex !== null) used.add(d.xinputIndex);
    }
    return [...used].sort((a, b) => a - b);
  }

  freeXInput() {
    const used = new Set(this.occupiedXInput());
    const free = [];
    for (let i = 0; i < this.xinputLimit; i++) if (!used.has(i)) free.push(i);
    return free;
  }

  info() {
    return {
      backend: 'mock', version: 'mock-1',
      capabilities: {gamepad: true, keyboard: true, mouse: true},
      xinput: {limit: this.xinputLimit, physical: [...this.physical], occupied: this.occupiedXInput(), free: this.freeXInput()},
      profiles: {pad: [...this.profilesByType.pad], keyboard: [...this.profilesByType.keyboard], mouse: [...this.profilesByType.mouse]},
    };
  }

  createDevice({type, profile, identityKey, ownerEpoch} = {}) {
    if (!DEVICE_TYPE_SET.has(type)) {
      this.stats.rejected += 1;
      return fail('UNSUPPORTED', {reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'type'});
    }
    const chosen = profile === undefined || profile === null ? this.defaultProfile(type) : profile;
    if (!this.supportsProfile(type, chosen)) {
      this.stats.rejected += 1;
      return fail('UNSUPPORTED', {reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'});
    }
    if (typeof identityKey !== 'string' || identityKey.length < 1 || identityKey.length > 64 || !/^[A-Za-z0-9_.:-]+$/.test(identityKey)) {
      this.stats.rejected += 1;
      return fail('INVALID_ARGUMENT', {detail: 'identityKey'});
    }
    if (this.faults.create) {
      this.stats.rejected += 1;
      return fail('BACKEND_ERROR', {reason: 'DEVICE_CREATE_FAILED'});
    }
    for (const d of this.devices.values()) {
      if (d.state === 'destroyed') continue;
      if (type !== 'pad' && d.type === type) {
        this.stats.rejected += 1;
        return fail('CONFLICT', {detail: 'SHARED_DEVICE_EXISTS'});
      }
    }
    let xinputIndex = null;
    if (type === 'pad') {
      const free = this.freeXInput();
      if (!free.length) {
        this.stats.rejected += 1;
        return fail('NO_SLOT', {reason: 'NO_XINPUT_SLOT', detail: 'XINPUT_CAPACITY'});
      }
      xinputIndex = free[0];
    }
    const handle = `${this.prefix}-dev-${++this.counter}`;
    let identityToken = this.identities.get(identityKey);
    if (!identityToken) {
      identityToken = `${this.prefix}-id-${++this.identityCounter}`;
      this.identities.set(identityKey, identityToken);
    }
    const record = {
      handle, type, profile: chosen, identityKey, identityToken, ownerEpoch,
      state: 'neutral', xinputIndex, armedGeneration: null, armedOwnerEpoch: null,
      lastReport: null, neutralCount: 0, appliedCount: 0,
      fault: {apply: false, neutralize: false, health: false, destroy: false},
    };
    this.devices.set(handle, record);
    this.stats.created += 1;
    return ok({handle, identityToken, xinputIndex, backend: 'mock', profile: chosen});
  }

  updateProfile(handle, profile) {
    const d = this.devices.get(handle);
    if (!d || d.state === 'destroyed') return fail('NOT_FOUND', {detail: 'HANDLE'});
    if (!this.supportsProfile(d.type, profile)) return fail('UNSUPPORTED', {reason: 'DEVICE_PROFILE_UNSUPPORTED'});
    d.profile = profile;
    return ok({handle, profile});
  }

  arm(handle, {generation, ownerEpoch} = {}) {
    const d = this.devices.get(handle);
    if (!d || d.state === 'destroyed') return fail('NOT_FOUND', {detail: 'HANDLE'});
    if (!Number.isInteger(generation) || generation <= 0) return fail('INVALID_ARGUMENT', {detail: 'generation'});
    if (d.state === 'active') {
      if (d.armedGeneration === generation) return ok({handle, state: 'active', generation, unchanged: true});
      return fail('INVALID_STATE', {detail: 'ALREADY_ARMED'});
    }
    d.state = 'active';
    d.armedGeneration = generation;
    d.armedOwnerEpoch = ownerEpoch ?? d.ownerEpoch;
    d.lastReport = null;
    this.stats.armed += 1;
    return ok({handle, state: 'active', generation, xinputIndex: d.xinputIndex});
  }

  applyInput(handle, {generation, report} = {}) {
    const d = this.devices.get(handle);
    if (!d || d.state === 'destroyed') {
      this.stats.rejected += 1;
      return fail('NOT_FOUND', {detail: 'HANDLE'});
    }
    if (d.fault.apply) {
      this.stats.rejected += 1;
      return fail('BACKEND_ERROR', {reason: 'BACKEND_ERROR'});
    }
    if (d.state !== 'active') {
      this.stats.rejected += 1;
      return fail('INVALID_STATE', {detail: 'NOT_ARMED'});
    }
    if (!Number.isInteger(generation) || generation !== d.armedGeneration) {
      this.stats.rejected += 1;
      return fail('STALE_GENERATION', {detail: 'ARMED_GENERATION'});
    }
    if (!isPlainObject(report)) {
      this.stats.rejected += 1;
      return fail('INVALID_ARGUMENT', {detail: 'report'});
    }
    let encoded;
    try {
      encoded = JSON.stringify(report);
    } catch {
      this.stats.rejected += 1;
      return fail('INVALID_ARGUMENT', {detail: 'report'});
    }
    if (typeof encoded !== 'string' || encoded.length > 1024) {
      this.stats.rejected += 1;
      return fail('INVALID_ARGUMENT', {detail: 'report'});
    }
    d.lastReport = JSON.parse(encoded);
    d.appliedCount += 1;
    this.stats.applied += 1;
    return ok({handle, state: 'active', generation, appliedCount: d.appliedCount, xinputIndex: d.xinputIndex});
  }

  neutralize(handle) {
    const d = this.devices.get(handle);
    if (!d || d.state === 'destroyed') return fail('NOT_FOUND', {detail: 'HANDLE'});
    if (d.fault.neutralize) {
      this.stats.rejected += 1;
      return fail('BACKEND_ERROR', {reason: 'DEVICE_NEUTRAL_TIMEOUT'});
    }
    const unchanged = d.state === 'neutral' && d.lastReport === null;
    d.state = 'neutral';
    d.armedGeneration = null;
    d.armedOwnerEpoch = null;
    d.lastReport = null;
    d.neutralCount += 1;
    this.stats.neutralized += 1;
    return ok({handle, state: 'neutral', unchanged});
  }

  destroyDevice(handle) {
    const d = this.devices.get(handle);
    if (!d) return fail('NOT_FOUND', {detail: 'HANDLE'});
    if (d.state === 'destroyed') return ok({handle, state: 'destroyed', unchanged: true});
    if (d.fault.destroy) {
      this.stats.rejected += 1;
      return fail('BACKEND_ERROR', {reason: 'BACKEND_ERROR'});
    }
    // Contract: guarantee neutral before removing the device.
    d.armedGeneration = null;
    d.armedOwnerEpoch = null;
    d.lastReport = null;
    d.state = 'destroyed';
    d.neutralCount += 1;
    this.stats.destroyed += 1;
    return ok({handle, state: 'destroyed', unchanged: false});
  }

  health(handle) {
    const d = this.devices.get(handle);
    if (!d) return fail('NOT_FOUND', {detail: 'HANDLE'});
    if (d.fault.health) return fail('BACKEND_ERROR', {reason: 'DEVICE_HOST_EXIT'});
    return ok({healthy: true, state: d.state, handle});
  }

  injectFault(handle, fault = {}) {
    if (handle === null || handle === undefined) {
      if (Object.hasOwn(fault, 'create')) this.faults.create = !!fault.create;
      return;
    }
    const d = this.devices.get(handle);
    if (!d) return;
    for (const key of ['apply', 'neutralize', 'health', 'destroy']) {
      if (Object.hasOwn(fault, key)) d.fault[key] = !!fault[key];
    }
  }

  clearFault(handle) {
    if (handle === null || handle === undefined) {
      this.faults.create = false;
      return;
    }
    const d = this.devices.get(handle);
    if (!d) return;
    d.fault = {apply: false, neutralize: false, health: false, destroy: false};
  }

  device(handle) {
    const d = this.devices.get(handle);
    if (!d) return null;
    return {
      handle: d.handle, type: d.type, profile: d.profile, identityKey: d.identityKey,
      identityToken: d.identityToken, state: d.state, xinputIndex: d.xinputIndex,
      armedGeneration: d.armedGeneration, neutralCount: d.neutralCount,
      appliedCount: d.appliedCount, lastReport: d.lastReport ? {...d.lastReport} : null,
      fault: {...d.fault},
    };
  }

  allDevices() {
    return [...this.devices.keys()].map(h => this.device(h));
  }
}

class DeviceManager {
  constructor({
    sessionId, hostEpoch = 0, now = defaultNow, onEvent = null, backend = null,
    idFactory = randomUUID, activeLeaseMs = DEVICE_DEFAULT_LEASE_MS,
    identityKeyFactory = null, identityKeys = null,
  } = {}) {
    if (!validId(sessionId)) throw new TypeError('DeviceManager requires sessionId');
    this.sessionId = sessionId;
    this.hostEpoch = Number.isInteger(hostEpoch) && hostEpoch >= 0 ? hostEpoch : 0;
    this.now = typeof now === 'function' ? now : defaultNow;
    this.backend = backend || new MockDeviceBackend();
    this.idFactory = typeof idFactory === 'function' ? idFactory : randomUUID;
    this.emit = createEmitter(onEvent, this.now);
    this.activeLeaseMs = validPositiveInt(activeLeaseMs) ? activeLeaseMs : DEVICE_DEFAULT_LEASE_MS;
    // A05: optional stable identity source. identityKeyFactory({type, slot,
    // participantId, n}) -> key; identityKeys may be a function, a Map/object
    // keyed by `pad:<slot>` / `shared:<type>` (or by n), or an array indexed by n-1.
    // Invalid keys fail closed: ensureDevice returns INVALID_ARGUMENT without
    // creating a device record or calling backend.createDevice.
    this.identityKeyFactory = typeof identityKeyFactory === 'function' ? identityKeyFactory
      : typeof identityKeys === 'function' ? identityKeys : null;
    this._identityKeyPool = this.identityKeyFactory ? null
      : (identityKeys && typeof identityKeys === 'object' ? identityKeys : null);
    this.closed = false;
    this.devices = new Map();
    this.identitySlots = new Map();
    this.counter = 0;
    this.archive = [];
    this.stats = {created: 0, neutralized: 0, destroyed: 0, failed: 0, recovered: 0};
  }

  #nextIdentity({type = null, slot = null, participantId = null} = {}) {
    const token = String(this.idFactory()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 28) || 'x';
    const n = this.counter + 1;
    const slotKey = type === 'pad' ? `pad:${slot}` : `shared:${type}`;
    let identityKey = null;
    if (this.identityKeyFactory) {
      let candidate;
      try {
        candidate = this.identityKeyFactory({type, slot, participantId, n});
      } catch {
        return null;
      }
      if (typeof candidate !== 'string' || !IDENTITY_KEY_RE.test(candidate)) return null;
      identityKey = candidate;
    } else if (this._identityKeyPool) {
      let candidate;
      try {
        if (Array.isArray(this._identityKeyPool)) candidate = this._identityKeyPool[n - 1];
        else if (this._identityKeyPool instanceof Map) {
          candidate = this._identityKeyPool.has(slotKey) ? this._identityKeyPool.get(slotKey)
            : (this._identityKeyPool.has(n) ? this._identityKeyPool.get(n) : undefined);
        } else {
          candidate = Object.hasOwn(this._identityKeyPool, slotKey) ? this._identityKeyPool[slotKey]
            : (Object.hasOwn(this._identityKeyPool, String(n)) ? this._identityKeyPool[String(n)] : undefined);
        }
      } catch {
        return null;
      }
      if (candidate !== undefined) {
        if (typeof candidate !== 'string' || !IDENTITY_KEY_RE.test(candidate)) return null;
        identityKey = candidate;
      }
    }
    if (identityKey === null) identityKey = `link-${n}-${token}`.slice(0, 64);
    this.counter = n;
    return {
      deviceId: `dev-${n}-${token}`.slice(0, 64),
      identityKey,
    };
  }

  #snap(d) {
    if (!d) return null;
    return {
      deviceId: d.deviceId, identityKey: d.identityKey, identityToken: d.identityToken,
      type: d.type, profile: d.profile, ownerEpoch: d.ownerEpoch, logicalSlot: d.logicalSlot,
      participantId: d.participantId, state: d.state, diagState: DIAG_DEVICE_STATES[d.state],
      backendHandle: d.backendHandle, xinputIndex: d.xinputIndex,
      activeGrantId: d.activeGrantId, activeGeneration: d.activeGeneration,
      leaseDeadline: d.leaseDeadline, leaseMs: d.leaseMs, fault: d.fault,
      faultDetail: d.faultDetail, neutralCount: d.neutralCount, updatedAt: d.updatedAt,
    };
  }

  #transition(d, from, to, extra = {}) {
    const fields = {
      deviceId: d.deviceId, identityKey: d.identityKey, deviceType: DIAG_DEVICE_TYPES[d.type],
      type: d.type, profile: d.profile, logicalSlot: d.logicalSlot,
      slot: d.logicalSlot === null ? 0 : d.logicalSlot, xinputIndex: d.xinputIndex,
      from: DIAG_DEVICE_STATES[from], to: DIAG_DEVICE_STATES[to], hostEpoch: d.ownerEpoch, ...extra,
    };
    if (fields.reason !== undefined) fields.reason = explicitReason(fields.reason, 'UNKNOWN');
    this.emit('device.transition', fields);
  }

  #key(type, slot) {
    return type === 'pad' ? `pad:${slot}` : `shared:${type}`;
  }

  // Create or reuse the logical device for (type, slot/shared) in this epoch.
  // Same type + same identity key => same deviceId/identityKey/handle/xinputIndex.
  ensureDevice({type, profile, slot, participantId, epoch, reason = 'TARGET_CHANGED'} = {}) {
    if (this.closed) return fail('STALE_SESSION');
    if (!Number.isInteger(epoch) || epoch !== this.hostEpoch) return fail('STALE_EPOCH', {expected: this.hostEpoch});
    if (!DEVICE_TYPE_SET.has(type)) return fail('UNSUPPORTED', {detail: 'type'});
    if (!validId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    if (type === 'pad' && !validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    if (slot !== undefined && slot !== null && !validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    const wantedProfile = profile === undefined || profile === null ? this.backend.defaultProfile(type) : profile;
    if (!this.backend.supportsProfile(type, wantedProfile)) {
      return fail('UNSUPPORTED', {reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'});
    }
    const logicalSlot = slot === undefined ? null : slot;
    const key = this.#key(type, logicalSlot);
    const existingId = this.identitySlots.get(key);
    const existing = existingId ? this.devices.get(existingId) : null;
    if (existing) {
      if (existing.state === 'Failed') return fail('FAILED', {deviceId: existing.deviceId, reason: existing.fault || 'BACKEND_ERROR'});
      if (existing.state === 'Creating' || existing.state === 'Destroying') {
        return fail('INVALID_STATE', {detail: existing.state, deviceId: existing.deviceId});
      }
      const sameOwner = existing.participantId === participantId;
      const sameProfile = existing.profile === wantedProfile;
      const sameSlot = existing.logicalSlot === logicalSlot;
      if (existing.state === 'ConnectedActive' && (!sameOwner || !sameProfile || !sameSlot)) {
        const neutral = this.neutralize(existing.deviceId, {reason, generation: existing.activeGeneration});
        if (!neutral.ok) return neutral;
      }
      let changed = false;
      if (!sameProfile) {
        const previous = existing.profile;
        const res = typeof this.backend.updateProfile === 'function' ? this.backend.updateProfile(existing.backendHandle, wantedProfile) : ok({});
        if (!res.ok) return fail(res.code || 'BACKEND_ERROR', {reason: res.reason, deviceId: existing.deviceId});
        existing.profile = wantedProfile;
        changed = true;
        this.emit('device.profile.changed', {
          deviceId: existing.deviceId, deviceType: DIAG_DEVICE_TYPES[existing.type],
          logicalSlot: existing.logicalSlot, xinputIndex: existing.xinputIndex,
          from: previous, to: wantedProfile, hostEpoch: existing.ownerEpoch,
        });
      }
      if (!sameOwner) { existing.participantId = participantId; changed = true; }
      if (!sameSlot) { existing.logicalSlot = logicalSlot; changed = true; }
      existing.updatedAt = this.now();
      return ok({device: this.#snap(existing), reused: true, changed, created: false});
    }
    const identity = this.#nextIdentity({type, slot: logicalSlot, participantId});
    if (!identity) return fail('INVALID_ARGUMENT', {detail: 'identityKey'});
    const {deviceId, identityKey} = identity;
    const now = this.now();
    const d = {
      deviceId, identityKey, identityToken: null, type, profile: wantedProfile,
      ownerEpoch: epoch, logicalSlot, participantId, state: 'Creating',
      backendHandle: null, xinputIndex: null, activeGrantId: null, activeGeneration: null,
      leaseDeadline: null, leaseMs: null, lastActivityAt: null, fault: null,
      faultDetail: null, neutralCount: 0, updatedAt: now,
    };
    this.devices.set(deviceId, d);
    this.identitySlots.set(key, deviceId);
    this.#transition(d, 'Absent', 'Creating');
    const created = this.backend.createDevice({type, profile: wantedProfile, identityKey, ownerEpoch: epoch, logicalSlot});
    if (!created.ok) {
      const reason = explicitReason(
        created.reason,
        created.code === 'NO_SLOT' ? 'NO_XINPUT_SLOT'
          : created.code === 'UNSUPPORTED' ? 'DEVICE_PROFILE_UNSUPPORTED' : 'DEVICE_CREATE_FAILED',
      );
      if (created.code === 'NO_SLOT' || created.code === 'UNSUPPORTED' || created.code === 'CONFLICT') {
        // Capacity/profile refusal: leave no Failed record and free the identity slot.
        this.#transition(d, 'Creating', 'Absent', {reason});
        this.devices.delete(deviceId);
        if (this.identitySlots.get(key) === deviceId) this.identitySlots.delete(key);
        return fail(created.code, {
          reason, detail: created.detail || created.reason || reason,
        });
      }
      d.state = 'Failed';
      d.fault = reason;
      d.faultDetail = 'CREATE_FAILED';
      d.updatedAt = now;
      this.stats.failed += 1;
      this.#transition(d, 'Creating', 'Failed', {reason});
      this.emit('device.failed', {
        deviceId, identityKey, deviceType: DIAG_DEVICE_TYPES[type], logicalSlot,
        failure: 'create', neutralized: true, reason,
      });
      return fail('BACKEND_ERROR', {reason, deviceId, failed: true});
    }
    d.backendHandle = created.handle;
    d.identityToken = created.identityToken ?? null;
    d.xinputIndex = created.xinputIndex ?? null;
    d.state = 'ConnectedNeutral';
    d.updatedAt = now;
    this.stats.created += 1;
    this.#transition(d, 'Creating', 'ConnectedNeutral');
    this.emit('device.created', {
      deviceId, identityKey, deviceType: DIAG_DEVICE_TYPES[type], profile: wantedProfile,
      logicalSlot, slot: logicalSlot === null ? 0 : logicalSlot, xinputIndex: d.xinputIndex,
      backend: 'mock', hostEpoch: epoch,
    });
    return ok({device: this.#snap(d), reused: false, changed: true, created: true});
  }

  #neutralizeInternal(d, reason, {generation = d.activeGeneration, now = this.now(), watchdog = false} = {}) {
    const from = d.state;
    const prevGeneration = generation ?? d.activeGeneration ?? 0;
    const norm = explicitReason(reason, 'UNKNOWN');
    const t = now;
    const elapsedMs = Math.max(0, Math.round(t - (d.lastActivityAt ?? t)));
    const res = this.backend.neutralize(d.backendHandle);
    if (!res.ok) {
      const failReason = explicitReason(res.reason, 'DEVICE_NEUTRAL_TIMEOUT');
      d.state = 'Failed';
      d.fault = failReason;
      d.faultDetail = 'NEUTRAL_FAILED';
      d.activeGrantId = null;
      d.activeGeneration = null;
      d.leaseDeadline = null;
      d.updatedAt = t;
      this.stats.failed += 1;
      this.#transition(d, from, 'Failed', {reason: failReason, generation: prevGeneration});
      this.emit('device.failed', {
        deviceId: d.deviceId, identityKey: d.identityKey, deviceType: DIAG_DEVICE_TYPES[d.type],
        logicalSlot: d.logicalSlot, failure: 'neutralize', neutralized: false,
        generation: prevGeneration, reason: failReason,
      });
      if (watchdog) {
        this.emit('device.watchdog', {
          deviceId: d.deviceId, deviceType: DIAG_DEVICE_TYPES[d.type], logicalSlot: d.logicalSlot,
          generation: prevGeneration, elapsedMs, neutralObserved: false,
          neutralReason: failReason, reason: 'DEVICE_LEASE_EXPIRED',
        });
      }
      return fail('BACKEND_ERROR', {
        reason: failReason, deviceId: d.deviceId, neutralized: false, state: 'Failed',
      });
    }
    if (from === 'ConnectedNeutral') {
      d.updatedAt = t;
      return ok({device: this.#snap(d), unchanged: true, neutralized: true, generation: prevGeneration});
    }
    d.state = 'ConnectedNeutral';
    d.activeGrantId = null;
    d.activeGeneration = null;
    d.leaseDeadline = null;
    d.updatedAt = t;
    d.neutralCount += 1;
    this.stats.neutralized += 1;
    this.#transition(d, from, 'ConnectedNeutral', {reason: norm, generation: prevGeneration});
    this.emit('device.neutralized', {
      deviceId: d.deviceId, identityKey: d.identityKey, deviceType: DIAG_DEVICE_TYPES[d.type],
      profile: d.profile, logicalSlot: d.logicalSlot,
      slot: d.logicalSlot === null ? 0 : d.logicalSlot, xinputIndex: d.xinputIndex,
      success: true, generation: prevGeneration, hostEpoch: d.ownerEpoch, reason: norm,
    });
    if (watchdog) {
      this.emit('device.watchdog', {
        deviceId: d.deviceId, deviceType: DIAG_DEVICE_TYPES[d.type], logicalSlot: d.logicalSlot,
        generation: prevGeneration, elapsedMs, neutralObserved: true, reason: 'DEVICE_LEASE_EXPIRED',
      });
    }
    return ok({device: this.#snap(d), unchanged: false, neutralized: true, generation: prevGeneration});
  }

  neutralize(deviceId, {reason = 'USER_REVOKE', generation} = {}) {
    const d = this.devices.get(deviceId);
    if (!d) return fail('NOT_FOUND', {detail: 'deviceId'});
    if (d.state === 'Failed') return fail('FAILED', {deviceId, reason: d.fault || 'BACKEND_ERROR'});
    if (d.state === 'ConnectedNeutral') return this.#neutralizeInternal(d, reason, {generation});
    if (d.state !== 'ConnectedActive') return fail('INVALID_STATE', {detail: d.state, deviceId});
    if (generation !== undefined && d.activeGeneration !== generation) {
      return fail('STALE_GENERATION', {detail: 'DEVICE_GENERATION', deviceId});
    }
    return this.#neutralizeInternal(d, reason, {generation});
  }

  release(deviceId, options = {}) {
    return this.neutralize(deviceId, options);
  }

  activate(deviceId, {grantId, generation, participantId, epoch, slot, leaseMs, now} = {}) {
    const t = typeof now === 'number' ? now : this.now();
    if (this.closed) return fail('STALE_SESSION');
    if (!Number.isInteger(epoch) || epoch !== this.hostEpoch) return fail('STALE_EPOCH', {expected: this.hostEpoch});
    const d = this.devices.get(deviceId);
    if (!d) return fail('NOT_FOUND', {detail: 'deviceId'});
    if (d.ownerEpoch !== this.hostEpoch) return fail('STALE_EPOCH', {detail: 'DEVICE_EPOCH'});
    if (!validId(grantId) || !Number.isInteger(generation) || generation <= 0) {
      return fail('INVALID_ARGUMENT', {detail: 'grant'});
    }
    if (participantId !== undefined && d.participantId !== participantId) {
      return fail('NOT_AUTHORIZED', {detail: 'DEVICE_OWNER'});
    }
    if (slot !== undefined && d.logicalSlot !== null && slot !== d.logicalSlot) {
      return fail('CONFLICT', {detail: 'SLOT_MISMATCH'});
    }
    if (d.state === 'Failed') return fail('FAILED', {deviceId, reason: d.fault || 'BACKEND_ERROR'});
    if (d.state !== 'ConnectedNeutral') return fail('INVALID_STATE', {detail: d.state, deviceId});
    const lease = leaseMs === undefined ? this.activeLeaseMs : leaseMs;
    if (!validPositiveInt(lease)) return fail('INVALID_ARGUMENT', {detail: 'leaseMs'});
    const armed = this.backend.arm(d.backendHandle, {generation, ownerEpoch: d.ownerEpoch, logicalSlot: d.logicalSlot});
    if (!armed.ok) {
      const reason = explicitReason(armed.reason, 'BACKEND_ERROR');
      d.state = 'Failed';
      d.fault = reason;
      d.faultDetail = 'ARM_FAILED';
      d.updatedAt = t;
      this.stats.failed += 1;
      this.#transition(d, 'ConnectedNeutral', 'Failed', {reason, generation});
      this.emit('device.failed', {
        deviceId: d.deviceId, identityKey: d.identityKey, deviceType: DIAG_DEVICE_TYPES[d.type],
        logicalSlot: d.logicalSlot, failure: 'arm', neutralized: true, generation, reason,
      });
      return fail('BACKEND_ERROR', {reason, deviceId: d.deviceId});
    }
    d.state = 'ConnectedActive';
    d.activeGrantId = grantId;
    d.activeGeneration = generation;
    d.leaseMs = lease;
    d.leaseDeadline = t + lease;
    d.lastActivityAt = t;
    d.updatedAt = t;
    this.#transition(d, 'ConnectedNeutral', 'ConnectedActive', {generation});
    this.emit('device.activated', {
      deviceId: d.deviceId, deviceType: DIAG_DEVICE_TYPES[d.type], logicalSlot: d.logicalSlot,
      slot: d.logicalSlot === null ? 0 : d.logicalSlot, xinputIndex: d.xinputIndex,
      grantId, generation, leaseDeadline: d.leaseDeadline, hostEpoch: d.ownerEpoch,
    });
    return ok({device: this.#snap(d)});
  }

  applyInput(deviceId, {sessionId, epoch, grantId, generation, report, now} = {}) {
    const t = typeof now === 'number' ? now : this.now();
    if (this.closed || sessionId !== this.sessionId) return fail('STALE_SESSION');
    if (!Number.isInteger(epoch) || epoch !== this.hostEpoch) return fail('STALE_EPOCH', {expected: this.hostEpoch});
    const d = this.devices.get(deviceId);
    if (!d) return fail('NOT_FOUND', {detail: 'deviceId'});
    if (d.ownerEpoch !== epoch) return fail('STALE_EPOCH', {detail: 'DEVICE_EPOCH'});
    if (d.state === 'Failed') return fail('FAILED', {deviceId, reason: d.fault || 'BACKEND_ERROR'});
    if (d.state !== 'ConnectedActive') return fail('INVALID_STATE', {detail: d.state, deviceId});
    if (d.activeGrantId !== grantId || d.activeGeneration !== generation) {
      return fail('STALE_GENERATION', {detail: 'DEVICE_GRANT', deviceId});
    }
    if (d.leaseDeadline !== null && t >= d.leaseDeadline) {
      const wd = this.#neutralizeInternal(d, 'DEVICE_LEASE_EXPIRED', {generation, now: t, watchdog: true});
      return fail('EXPIRED', {reason: 'DEVICE_LEASE_EXPIRED', deviceId, neutralized: wd.ok, state: d.state});
    }
    const res = this.backend.applyInput(d.backendHandle, {generation, report, logicalSlot: d.logicalSlot, ownerEpoch: d.ownerEpoch});
    if (!res.ok) {
      const reason = explicitReason(res.reason, 'BACKEND_ERROR');
      const prevGeneration = d.activeGeneration;
      d.state = 'Failed';
      d.fault = reason;
      d.faultDetail = 'APPLY_FAILED';
      d.activeGrantId = null;
      d.activeGeneration = null;
      d.leaseDeadline = null;
      d.updatedAt = t;
      const neutral = this.backend.neutralize(d.backendHandle);
      this.stats.failed += 1;
      this.#transition(d, 'ConnectedActive', 'Failed', {reason, generation: prevGeneration});
      this.emit('device.failed', {
        deviceId: d.deviceId, identityKey: d.identityKey, deviceType: DIAG_DEVICE_TYPES[d.type],
        logicalSlot: d.logicalSlot, failure: 'apply', neutralized: neutral.ok,
        generation: prevGeneration, reason,
      });
      return fail('BACKEND_ERROR', {reason, deviceId, neutralized: neutral.ok, state: 'Failed'});
    }
    d.leaseDeadline = t + d.leaseMs;
    d.lastActivityAt = t;
    d.updatedAt = t;
    return ok({
      deviceId, grantId, generation, xinputIndex: d.xinputIndex,
      applied: true, appliedCount: res.appliedCount,
    });
  }

  poll(now = this.now()) {
    const t = typeof now === 'number' ? now : this.now();
    const neutralized = [];
    const failed = [];
    if (this.closed) return ok({neutralized, failed});
    for (const d of [...this.devices.values()]) {
      if (d.state !== 'ConnectedActive' || d.leaseDeadline === null || t < d.leaseDeadline) continue;
      const generation = d.activeGeneration;
      const res = this.#neutralizeInternal(d, 'DEVICE_LEASE_EXPIRED', {generation, now: t, watchdog: true});
      const summary = {
        deviceId: d.deviceId, type: d.type, logicalSlot: d.logicalSlot,
        generation, reason: 'DEVICE_LEASE_EXPIRED', state: d.state, neutralObserved: res.ok,
      };
      if (res.ok) neutralized.push(summary);
      else failed.push(summary);
    }
    return ok({neutralized, failed});
  }

  // Same-type profile change keeps identity. Active device is neutralized first;
  // incorrect profile or type change (rebuildDevice) is rejected explicitly.
  updateProfile(deviceId, {profile, reason = 'TARGET_CHANGED'} = {}) {
    const d = this.devices.get(deviceId);
    if (!d) return fail('NOT_FOUND', {detail: 'deviceId'});
    if (!this.backend.supportsProfile(d.type, profile)) {
      return fail('UNSUPPORTED', {reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'});
    }
    if (d.state === 'Failed') return fail('FAILED', {deviceId, reason: d.fault || 'BACKEND_ERROR'});
    if (d.profile === profile) return ok({device: this.#snap(d), changed: false, neutralized: false});
    let neutralized = false;
    if (d.state === 'ConnectedActive') {
      const neutral = this.neutralize(deviceId, {reason, generation: d.activeGeneration});
      if (!neutral.ok) return neutral;
      neutralized = true;
    } else if (d.state !== 'ConnectedNeutral') {
      return fail('INVALID_STATE', {detail: d.state, deviceId});
    }
    const previous = d.profile;
    if (typeof this.backend.updateProfile === 'function') {
      const res = this.backend.updateProfile(d.backendHandle, profile);
      if (!res.ok) return fail('BACKEND_ERROR', {reason: res.reason || 'BACKEND_ERROR', deviceId});
    }
    d.profile = profile;
    d.updatedAt = this.now();
    this.emit('device.profile.changed', {
      deviceId: d.deviceId, deviceType: DIAG_DEVICE_TYPES[d.type], logicalSlot: d.logicalSlot,
      xinputIndex: d.xinputIndex, from: previous, to: profile, hostEpoch: d.ownerEpoch,
    });
    return ok({device: this.#snap(d), changed: true, neutralized});
  }

  // Owner change within same type/epoch keeps device identity. Active device is
  // neutralized first; pad stays on its logical slot, shared K/M follows owner slot.
  assignOwner(deviceId, {participantId, slot, epoch, reason = 'USER_REVOKE'} = {}) {
    if (this.closed) return fail('STALE_SESSION');
    if (epoch !== undefined && (!Number.isInteger(epoch) || epoch !== this.hostEpoch)) {
      return fail('STALE_EPOCH', {expected: this.hostEpoch});
    }
    if (!validId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    const d = this.devices.get(deviceId);
    if (!d) return fail('NOT_FOUND', {detail: 'deviceId'});
    if (d.ownerEpoch !== this.hostEpoch) return fail('STALE_EPOCH', {detail: 'DEVICE_EPOCH'});
    if (d.state === 'Failed') return fail('FAILED', {deviceId, reason: d.fault || 'BACKEND_ERROR'});
    if (slot !== undefined && !validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    if (d.type === 'pad' && slot !== undefined && slot !== d.logicalSlot) {
      return fail('CONFLICT', {detail: 'PAD_SLOT_FIXED', logicalSlot: d.logicalSlot});
    }
    if (d.state !== 'ConnectedNeutral' && d.state !== 'ConnectedActive') {
      return fail('INVALID_STATE', {detail: d.state, deviceId});
    }
    let neutralized = false;
    if (d.state === 'ConnectedActive' && (d.participantId !== participantId || (slot !== undefined && d.logicalSlot !== slot))) {
      const neutral = this.neutralize(deviceId, {reason, generation: d.activeGeneration});
      if (!neutral.ok) return neutral;
      neutralized = true;
    }
    const fromParticipantId = d.participantId;
    const fromSlot = d.logicalSlot;
    if (slot !== undefined && d.type !== 'pad') d.logicalSlot = slot;
    d.participantId = participantId;
    d.updatedAt = this.now();
    const changed = fromParticipantId !== participantId || fromSlot !== d.logicalSlot;
    if (changed) {
      this.emit('device.owner.changed', {
        deviceId: d.deviceId, deviceType: DIAG_DEVICE_TYPES[d.type],
        fromParticipantId, toParticipantId: participantId, logicalSlot: d.logicalSlot,
        xinputIndex: d.xinputIndex, hostEpoch: d.ownerEpoch,
      });
    }
    return ok({device: this.#snap(d), changed, neutralized});
  }

  // Controlled recovery from Failed: health check + idempotent neutralization
  // (or create retry if backend handle never existed). Identity is preserved.
  recover(deviceId, {epoch} = {}) {
    if (this.closed) return fail('STALE_SESSION');
    if (epoch !== undefined && (!Number.isInteger(epoch) || epoch !== this.hostEpoch)) {
      return fail('STALE_EPOCH', {expected: this.hostEpoch});
    }
    const d = this.devices.get(deviceId);
    if (!d) return fail('NOT_FOUND', {detail: 'deviceId'});
    if (d.state !== 'Failed') return fail('INVALID_STATE', {detail: d.state, deviceId});
    if (d.ownerEpoch !== this.hostEpoch) return fail('STALE_EPOCH', {detail: 'DEVICE_EPOCH'});
    const reason = explicitReason(d.fault, 'BACKEND_ERROR');
    if (!d.backendHandle) {
      const created = this.backend.createDevice({type: d.type, profile: d.profile, identityKey: d.identityKey, ownerEpoch: d.ownerEpoch});
      if (!created.ok) {
        return fail(created.code || 'BACKEND_ERROR', {
          reason: explicitReason(created.reason, 'DEVICE_CREATE_FAILED'), deviceId, state: 'Failed',
        });
      }
      d.backendHandle = created.handle;
      d.identityToken = created.identityToken ?? d.identityToken;
      d.xinputIndex = created.xinputIndex ?? null;
    } else {
      const health = typeof this.backend.health === 'function' ? this.backend.health(d.backendHandle) : ok({healthy: true});
      if (!health.ok) {
        return fail('BACKEND_ERROR', {reason: explicitReason(health.reason, 'BACKEND_ERROR'), deviceId, state: 'Failed'});
      }
      const neutral = this.backend.neutralize(d.backendHandle);
      if (!neutral.ok) {
        d.fault = explicitReason(neutral.reason, 'DEVICE_NEUTRAL_TIMEOUT');
        d.faultDetail = 'NEUTRAL_FAILED';
        return fail('BACKEND_ERROR', {reason: d.fault, deviceId, state: 'Failed'});
      }
    }
    d.state = 'ConnectedNeutral';
    d.fault = null;
    d.faultDetail = null;
    d.activeGrantId = null;
    d.activeGeneration = null;
    d.leaseDeadline = null;
    d.updatedAt = this.now();
    this.stats.recovered += 1;
    this.#transition(d, 'Failed', 'ConnectedNeutral', {reason});
    this.emit('device.recovered', {
      deviceId: d.deviceId, identityKey: d.identityKey, deviceType: DIAG_DEVICE_TYPES[d.type],
      logicalSlot: d.logicalSlot, xinputIndex: d.xinputIndex, hostEpoch: d.ownerEpoch, reason,
    });
    return ok({device: this.#snap(d), recovered: true});
  }

  // Destroy is explicit: end of session / type change / epoch fence (host switch) /
  // backend failure. Active device is neutralized first; backend destroy also
  // guarantees neutral. Identity is retired and XInput index is freed.
  destroy(deviceId, {reason, epoch, now} = {}) {
    const t = typeof now === 'number' ? now : this.now();
    if (!DESTROY_REASON_SET.has(reason)) {
      return fail('UNSUPPORTED', {detail: 'DESTROY_REASON', allowed: DESTROY_REASONS});
    }
    if (epoch !== undefined && (!Number.isInteger(epoch) || epoch !== this.hostEpoch)) {
      return fail('STALE_EPOCH', {expected: this.hostEpoch});
    }
    const d = this.devices.get(deviceId);
    if (!d) return fail('NOT_FOUND', {detail: 'deviceId'});
    if (d.state === 'Destroying') return fail('INVALID_STATE', {detail: 'Destroying', deviceId});
    // Keep the explicit destroy action and emit only normalized diagnostic codes.
    const destroyReason = reason;
    const norm = DESTROY_REASON_CODES[reason];
    let from = d.state;
    if (d.state === 'ConnectedActive') {
      const neutral = this.#neutralizeInternal(d, norm, {generation: d.activeGeneration, now: t});
      from = neutral.ok ? 'ConnectedNeutral' : 'Failed';
    }
    d.state = 'Destroying';
    d.updatedAt = t;
    this.#transition(d, from, 'Destroying', {reason: norm});
    let destroyed = ok({unchanged: true});
    if (d.backendHandle) destroyed = this.backend.destroyDevice(d.backendHandle);
    if (!destroyed.ok) {
      const reasonCode = explicitReason(destroyed.reason, 'BACKEND_ERROR');
      d.state = 'Failed';
      d.fault = reasonCode;
      d.faultDetail = 'DESTROY_FAILED';
      d.updatedAt = t;
      this.stats.failed += 1;
      this.#transition(d, 'Destroying', 'Failed', {reason: reasonCode});
      this.emit('device.failed', {
        deviceId: d.deviceId, identityKey: d.identityKey, deviceType: DIAG_DEVICE_TYPES[d.type],
        logicalSlot: d.logicalSlot, failure: 'destroy', neutralized: false, reason: reasonCode,
      });
      return fail('BACKEND_ERROR', {reason: reasonCode, deviceId, state: 'Failed'});
    }
    this.devices.delete(deviceId);
    for (const [key, id] of this.identitySlots) if (id === deviceId) this.identitySlots.delete(key);
    this.stats.destroyed += 1;
    const summary = {
      deviceId: d.deviceId, identityKey: d.identityKey, type: d.type, profile: d.profile,
      logicalSlot: d.logicalSlot, participantId: d.participantId, xinputIndex: d.xinputIndex,
      reason: norm, destroyReason, hostEpoch: d.ownerEpoch, at: t,
    };
    this.archive.push(summary);
    if (this.archive.length > 64) this.archive.shift();
    this.#transition(d, 'Destroying', 'Absent', {reason: norm});
    this.emit('device.destroyed', {
      deviceId: d.deviceId, identityKey: d.identityKey, deviceType: DIAG_DEVICE_TYPES[d.type],
      logicalSlot: d.logicalSlot, slot: d.logicalSlot === null ? 0 : d.logicalSlot,
      xinputIndex: d.xinputIndex, hostEpoch: d.ownerEpoch, reason: norm,
    });
    return ok({device: {...summary}, destroyed: true, state: 'Absent'});
  }

  // Explicit type rebuild: destroy old type (TYPE_CHANGED) and create a new
  // device of the new type with a new deviceId/identityKey.
  rebuildDevice(deviceId, {type, profile, slot, participantId, epoch} = {}) {
    if (this.closed) return fail('STALE_SESSION');
    if (!Number.isInteger(epoch) || epoch !== this.hostEpoch) return fail('STALE_EPOCH', {expected: this.hostEpoch});
    const d = this.devices.get(deviceId);
    if (!d) return fail('NOT_FOUND', {detail: 'deviceId'});
    if (!DEVICE_TYPE_SET.has(type)) return fail('UNSUPPORTED', {detail: 'type'});
    if (type === d.type) return fail('INVALID_ARGUMENT', {detail: 'SAME_TYPE'});
    const wantedProfile = profile === undefined || profile === null ? this.backend.defaultProfile(type) : profile;
    if (!this.backend.supportsProfile(type, wantedProfile)) {
      return fail('UNSUPPORTED', {reason: 'DEVICE_PROFILE_UNSUPPORTED', detail: 'profile'});
    }
    if (!validId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    if (type === 'pad' && !validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    const old = this.destroy(deviceId, {reason: 'TYPE_CHANGED', epoch});
    if (!old.ok) return old;
    const next = this.ensureDevice({type, profile: wantedProfile, slot, participantId, epoch});
    if (!next.ok) return fail(next.code, {...next, previous: old.device, rebuilt: false});
    return ok({device: next.device, previous: old.device, rebuilt: true});
  }

  fenceEpoch(newEpoch, {reason = 'HOST_SWITCH'} = {}) {
    if (!Number.isInteger(newEpoch) || newEpoch <= this.hostEpoch) {
      return fail('INVALID_ARGUMENT', {detail: 'epoch', expected: this.hostEpoch});
    }
    const now = this.now();
    const ended = [];
    for (const d of [...this.devices.values()]) {
      const res = this.destroy(d.deviceId, {reason: 'HOST_SWITCH', epoch: this.hostEpoch, now});
      ended.push(res.ok ? res.device : {deviceId: d.deviceId, destroyed: false, code: res.code, reason: res.reason});
    }
    this.hostEpoch = newEpoch;
    return ok({hostEpoch: this.hostEpoch, ended});
  }

  closeSession(reason = 'SESSION_CLOSED') {
    const now = this.now();
    const ended = [];
    const failed = [];
    for (const d of [...this.devices.values()]) {
      const res = this.destroy(d.deviceId, {reason: 'SESSION_CLOSED', now});
      if (res.ok) ended.push(res.device);
      else failed.push({deviceId: d.deviceId, code: res.code, reason: res.reason});
    }
    this.closed = true;
    return ok({ended, failed});
  }

  get(deviceId) {
    return this.#snap(this.devices.get(deviceId));
  }

  list() {
    return [...this.devices.values()].map(d => this.#snap(d));
  }

  bySlot(slot) {
    return this.list().filter(d => d.logicalSlot === slot);
  }

  byType(type) {
    return this.list().filter(d => d.type === type);
  }

  // A05: current stable identities (for reclaim/diagnostics without raw paths).
  listIdentityKeys() {
    return this.list().map(d => ({
      identityKey: d.identityKey, deviceId: d.deviceId, type: d.type,
      slot: d.logicalSlot, participantId: d.participantId, state: d.state, ownerEpoch: d.ownerEpoch,
    }));
  }

  identityKeys() {
    return this.listIdentityKeys();
  }

  xinput() {
    return this.backend.info().xinput;
  }

  snapshot() {
    return {
      sessionId: this.sessionId, hostEpoch: this.hostEpoch, closed: this.closed,
      stats: {...this.stats}, backend: this.backend.info(),
      devices: this.list(), identityKeys: this.listIdentityKeys(),
      archive: this.archive.map(a => ({...a})),
    };
  }
}

module.exports = {
  MockDeviceBackend, DeviceManager, DEVICE_STATES, DEVICE_DIAG_STATES: DIAG_DEVICE_STATES,
  DESTROY_REASONS, DESTROY_REASON_CODES, DEFAULT_PROFILES, DEVICE_DEFAULT_LEASE_MS,
};
