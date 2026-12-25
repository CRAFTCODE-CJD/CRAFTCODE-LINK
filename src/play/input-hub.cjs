'use strict';

// RP-02 — Input Hub: локальные профили участников, физические устройства,
// hotplug, защита от capture loop и безопасная смена профиля/устройства в
// активной сессии через PlayCoordinator (RP-01B).
//
// * Профили доступны любому участнику локально, без приглашения, grant и
//   активной сессии; редактирование профиля не требует разрешения.
// * Смена профиля/устройства в активной сессии выполняется только через
//   coordinator.switchDevice: neutralize → полный валидированный snapshot →
//   active при действующем grant/round/generation. Same-type сохраняет
//   identity устройства; type change делает явный rebuild.
// * Физический capture никогда не берёт собственные виртуальные output-
//   устройства LINK/HIDMaestro; клавиатура/мышь не захватываются без
//   активного согласованного режима.
// * Резервная комбинация Ctrl+Shift+F9 не попадает в игровой ввод и вызывает
//   локальную нейтрализацию; Space — разрешённый игровой ввод.
// * События onEvent нормализованы: без сырых клавиш, координат, серийников и
//   сырых ключей физических устройств (deviceId — локальный непрозрачный id).

const {
  ok, fail, explicitReason, validId, isPlainObject, defaultNow, createEmitter,
} = require('./model/reasons.cjs');
const {
  createProfileStore, cloneProfile, profileRuntime, filterKeyboardEvent,
} = require('./input-profiles.cjs');

const CAPTURE_MODES = Object.freeze(['pad', 'keyboard', 'mouse', 'keyboard-mouse']);
const VIRTUAL_ORIGINS = new Set(['link', 'hidmaestro', 'craftcode-link', 'craftcode', 'virtual', 'mock']);
const VIRTUAL_MARKER_RE = /(hidmaestro|craftcode[-_ ]?link|link[-_ ]?(?:virtual|output)|virtual[-_ ]?(?:gamepad|keyboard|mouse))/i;

function safeParticipantId(value) {
  return validId(value) && !['__proto__', 'prototype', 'constructor'].includes(value);
}

function canonicalKind(kind) {
  const value = typeof kind === 'string' ? kind.trim().toLowerCase() : '';
  if (['gamepad', 'pad', 'controller'].includes(value)) return 'gamepad';
  if (['keyboard-mouse', 'kb+mouse', 'keyboard+mouse', 'kbm', 'keyboard_mouse'].includes(value)) return 'keyboard-mouse';
  if (value === 'keyboard') return 'keyboard';
  if (value === 'mouse') return 'mouse';
  return null;
}

class InputHub {
  constructor({
    storage = null, profiles = null, coordinator = null, onEvent = null,
    now = defaultNow, defaultParticipantId = 'local', idFactory = null,
  } = {}) {
    this.now = typeof now === 'function' ? now : defaultNow;
    this.emit = createEmitter(onEvent, this.now);
    this.defaultParticipantId = safeParticipantId(defaultParticipantId) ? defaultParticipantId : 'local';
    this.store = profiles || createProfileStore({storage, idFactory});
    this.coordinator = coordinator || null;
    this.devices = new Map();
    this.keyToId = new Map();
    this.rawKeyByDevice = new Map();
    this.selectedByParticipant = new Map();
    this.virtualMarkers = new Set();
    this.deviceCounter = 0;
    this.hotplugSeq = 0;
  }

  get profileStore() {
    return this.store;
  }

  // ------------------------------------------------------- virtual outputs

  registerVirtualOutput(marker) {
    const values = [];
    if (typeof marker === 'string') values.push(marker);
    else if (isPlainObject(marker)) {
      for (const field of ['key', 'id', 'handle', 'identityKey', 'marker', 'path']) {
        if (typeof marker[field] === 'string' && marker[field].length > 0 && marker[field].length <= 256) {
          values.push(marker[field]);
        }
      }
    }
    for (const value of values) this.virtualMarkers.add(value);
    return ok({registered: values.length > 0, count: this.virtualMarkers.size});
  }

  #detectVirtual(descriptor, rawKey) {
    if (descriptor.virtual === true || descriptor.emulated === true || descriptor.output === true) return 'VIRTUAL_FLAG';
    const origin = String(descriptor.origin ?? descriptor.backend ?? '').toLowerCase();
    if (VIRTUAL_ORIGINS.has(origin)) return 'VIRTUAL_ORIGIN';
    for (const field of [rawKey, descriptor.id, descriptor.key, descriptor.path, descriptor.marker, descriptor.handle]) {
      if (typeof field !== 'string') continue;
      if (this.virtualMarkers.has(field)) return 'VIRTUAL_REGISTERED';
      if (VIRTUAL_MARKER_RE.test(field)) return 'VIRTUAL_MARKER';
    }
    if (this.coordinator && this.coordinator.devices && typeof this.coordinator.devices.list === 'function') {
      for (const d of this.coordinator.devices.list()) {
        if ((d.backendHandle && d.backendHandle === rawKey) || (d.identityKey && d.identityKey === rawKey)) {
          return 'VIRTUAL_OWN_OUTPUT';
        }
      }
    }
    return null;
  }

  // ------------------------------------------------------------ devices

  #publicDevice(entry) {
    return {
      deviceId: entry.deviceId, kind: entry.kind, connected: entry.connected,
      virtual: entry.virtual, selectable: entry.selectable && entry.connected,
      captureBlocked: entry.captureBlocked,
    };
  }

  #resolveEntry(ref) {
    if (typeof ref !== 'string' || ref.length === 0 || ref.length > 256) return null;
    if (this.devices.has(ref)) return this.devices.get(ref) || null;
    const id = this.keyToId.get(ref);
    return id ? (this.devices.get(id) || null) : null;
  }

  #emitBlocked(participantId, entry, mode, code, detail, reason) {
    const fields = {
      participantId, deviceId: entry ? entry.deviceId : null,
      kind: entry ? entry.kind : null, mode: mode ?? null, code, detail,
    };
    if (reason !== undefined) fields.reason = reason;
    this.emit('capture.blocked', fields);
  }

  attachDevice(descriptor) {
    if (!isPlainObject(descriptor)) return fail('INVALID_ARGUMENT', {detail: 'device'});
    const rawKey = typeof descriptor.key === 'string' && descriptor.key.length > 0
      ? descriptor.key
      : (typeof descriptor.id === 'string' && descriptor.id.length > 0 ? descriptor.id : null);
    if (!rawKey || rawKey.length > 256) return fail('INVALID_ARGUMENT', {detail: 'device.key'});
    const kind = canonicalKind(descriptor.kind);
    if (!kind) return fail('UNSUPPORTED', {detail: 'device.kind'});
    const virtualReason = this.#detectVirtual(descriptor, rawKey);
    let deviceId = this.keyToId.get(rawKey) || null;
    let reattached = false;
    if (deviceId) {
      const existing = this.devices.get(deviceId);
      if (existing && existing.connected) {
        return ok({device: this.#publicDevice(existing), duplicate: true, capture: !existing.virtual, reattached: false});
      }
      reattached = !!existing;
      const entry = existing || {deviceId};
      entry.kind = kind;
      entry.connected = true;
      entry.virtual = !!virtualReason;
      entry.captureBlocked = !!virtualReason;
      entry.selectable = !virtualReason;
      entry.blockReason = virtualReason;
      if (!existing) this.devices.set(deviceId, entry);
    } else {
      deviceId = `dev-${++this.deviceCounter}`;
      this.devices.set(deviceId, {
        deviceId, kind, connected: true, virtual: !!virtualReason,
        captureBlocked: !!virtualReason, selectable: !virtualReason, blockReason: virtualReason,
      });
      this.keyToId.set(rawKey, deviceId);
      this.rawKeyByDevice.set(deviceId, rawKey);
    }
    const entry = this.devices.get(deviceId);
    const seq = ++this.hotplugSeq;
    const event = {
      action: 'added', deviceId, kind, virtual: entry.virtual, selectable: entry.selectable,
      ignored: entry.virtual, reattached, seq,
    };
    if (entry.virtual) event.reason = 'TARGET_INVALID';
    this.emit('device.hotplug', event);
    return ok({
      device: this.#publicDevice(entry), capture: !entry.virtual, duplicate: false, reattached,
    });
  }

  detachDevice(ref) {
    const entry = this.#resolveEntry(ref);
    if (!entry) return fail('NOT_FOUND', {detail: 'deviceId'});
    if (!entry.connected) {
      return ok({device: this.#publicDevice(entry), unchanged: true, wasSelected: false, neutralized: false, grantPaused: 0});
    }
    const wasSelectedBy = [];
    for (const [participantId, id] of [...this.selectedByParticipant]) {
      if (id === entry.deviceId) wasSelectedBy.push(participantId);
    }
    entry.connected = false;
    let neutralized = false;
    let grantPaused = 0;
    const pausedGrants = [];
    if (this.coordinator && !entry.virtual && typeof this.coordinator.pauseGrant === 'function') {
      for (const participantId of wasSelectedBy) {
        const live = typeof this.coordinator.grants?.findByParticipant === 'function'
          ? this.coordinator.grants.findByParticipant(participantId) : [];
        for (const g of live) {
          if (g.state !== 'Active') continue;
          if (!this.#deviceSupportsMode(entry.kind, g.mode)) continue;
          const res = this.coordinator.pauseGrant({
            grantId: g.grantId, generation: g.generation, actorId: participantId,
            reason: 'INPUT_DEVICE_DISCONNECTED',
          });
          if (res.ok) {
            grantPaused += 1;
            pausedGrants.push({grantId: g.grantId, generation: g.generation, round: res.grant?.round ?? null});
            if (res.device && res.device.state === 'ConnectedNeutral') neutralized = true;
          } else if (typeof this.coordinator.revokeGrant === 'function') {
            const revoked = this.coordinator.revokeGrant({
              grantId: g.grantId, generation: g.generation, actorId: participantId,
              reason: 'INPUT_DEVICE_DISCONNECTED',
            });
            if (revoked && revoked.ok) neutralized = true;
          }
        }
      }
    }
    const seq = ++this.hotplugSeq;
    this.emit('device.hotplug', {
      action: 'removed', deviceId: entry.deviceId, kind: entry.kind, virtual: entry.virtual,
      selectable: false, wasSelected: wasSelectedBy.length > 0, neutralized, grantPaused, seq,
      reason: 'INPUT_DEVICE_DISCONNECTED',
    });
    return ok({
      device: this.#publicDevice(entry), wasSelected: wasSelectedBy.length > 0,
      neutralized, grantPaused, pausedGrants, sessionIntact: true,
    });
  }

  listDevices() {
    return [...this.devices.values()].map(entry => this.#publicDevice(entry));
  }

  captureCandidates() {
    return [...this.devices.values()]
      .filter(entry => entry.connected && entry.selectable && !entry.virtual)
      .map(entry => this.#publicDevice(entry));
  }

  selectedDeviceId(participantId) {
    if (!safeParticipantId(participantId)) return null;
    const id = this.selectedByParticipant.get(participantId);
    if (!id) return null;
    const entry = this.devices.get(id);
    if (!entry || !entry.connected || !entry.selectable || entry.virtual) return null;
    return entry.deviceId;
  }

  deviceHealth(ref) {
    const entry = this.#resolveEntry(ref);
    if (!entry) return fail('NOT_FOUND', {detail: 'DEVICE'});
    return ok({
      deviceId: entry.deviceId, kind: entry.kind, connected: entry.connected,
      virtual: entry.virtual, selectable: entry.selectable && entry.connected,
      captureBlocked: entry.captureBlocked, healthy: entry.connected,
    });
  }

  #deviceSupportsMode(kind, mode) {
    if (mode === 'pad') return kind === 'gamepad';
    if (mode === 'keyboard') return kind === 'keyboard-mouse' || kind === 'keyboard';
    if (mode === 'mouse') return kind === 'keyboard-mouse' || kind === 'mouse';
    return false;
  }

  #deviceSupportsProfile(entry, runtime) {
    if (runtime.sourceKind === 'gamepad') return entry.kind === 'gamepad';
    if (runtime.sourceKind === 'keyboard-mouse') return entry.kind === 'keyboard-mouse' || entry.kind === 'keyboard';
    return false;
  }

  selectDevice(participantId, ref) {
    if (!safeParticipantId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    const entry = this.#resolveEntry(ref);
    if (!entry || !entry.connected) return fail('NOT_FOUND', {detail: 'DEVICE'});
    if (entry.virtual || entry.captureBlocked) {
      this.#emitBlocked(participantId, entry, null, 'CONFLICT', 'CAPTURE_LOOP', 'TARGET_INVALID');
      return fail('CONFLICT', {detail: 'CAPTURE_LOOP', reason: 'TARGET_INVALID'});
    }
    if (this.#activeGrantsFor(participantId).length > 0) {
      return fail('CONFLICT', {detail: 'ACTIVE_GRANT_USE_SWITCH'});
    }
    this.selectedByParticipant.set(participantId, entry.deviceId);
    this.emit('device.selected', {participantId, deviceId: entry.deviceId, kind: entry.kind});
    return ok({device: this.#publicDevice(entry)});
  }

  // Глобальный захват клавиатуры/мыши разрешён только при активном
  // согласованном grant/round/permission; gamepad можно проверять локально
  // (preview), не отправляя ввод. Виртуальные output-устройства запрещены.
  requestCapture({participantId, deviceId, mode} = {}) {
    if (!safeParticipantId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    const entry = this.#resolveEntry(deviceId);
    if (!entry || !entry.connected) {
      if (entry) this.#emitBlocked(participantId, entry, mode ?? null, 'NOT_FOUND', 'DEVICE_DISCONNECTED', 'INPUT_DEVICE_DISCONNECTED');
      return fail('NOT_FOUND', {detail: 'DEVICE'});
    }
    const requested = mode === undefined || mode === null
      ? (entry.kind === 'gamepad' ? 'pad' : entry.kind)
      : mode;
    if (!CAPTURE_MODES.includes(requested)) {
      this.#emitBlocked(participantId, entry, requested, 'UNSUPPORTED', 'CAPTURE_MODE');
      return fail('UNSUPPORTED', {detail: 'CAPTURE_MODE'});
    }
    if (entry.virtual || entry.captureBlocked) {
      this.#emitBlocked(participantId, entry, requested, 'CONFLICT', 'CAPTURE_LOOP', 'TARGET_INVALID');
      return fail('CONFLICT', {detail: 'CAPTURE_LOOP', reason: 'TARGET_INVALID'});
    }
    if (this.selectedDeviceId(participantId) !== entry.deviceId) {
      this.#emitBlocked(participantId, entry, requested, 'NOT_AUTHORIZED', 'DEVICE_NOT_SELECTED');
      return fail('NOT_AUTHORIZED', {detail: 'DEVICE_NOT_SELECTED'});
    }
    if (requested === 'pad') {
      if (entry.kind !== 'gamepad') {
        this.#emitBlocked(participantId, entry, requested, 'UNSUPPORTED', 'DEVICE_KIND');
        return fail('UNSUPPORTED', {detail: 'DEVICE_KIND'});
      }
      this.emit('capture.granted', {
        participantId, deviceId: entry.deviceId, kind: entry.kind, mode: 'pad', coordinated: false,
      });
      return ok({capture: true, mode: 'pad', coordinated: false, deviceId: entry.deviceId});
    }
    if (!this.coordinator || !this.coordinator.session) {
      this.#emitBlocked(participantId, entry, requested, 'CONSENT_REQUIRED', 'ACTIVE_GRANT_REQUIRED');
      return fail('CONSENT_REQUIRED', {detail: 'ACTIVE_GRANT_REQUIRED'});
    }
    const s = this.coordinator.session;
    if (s.lifecycle !== 'Active') {
      this.#emitBlocked(participantId, entry, requested, 'CONSENT_REQUIRED', 'ACTIVE_GRANT_REQUIRED');
      return fail('CONSENT_REQUIRED', {detail: 'ACTIVE_GRANT_REQUIRED'});
    }
    if (s.inputPaused) {
      const reason = explicitReason(s.pauseReason, 'UNKNOWN');
      this.#emitBlocked(participantId, entry, requested, 'INVALID_STATE', 'INPUT_PAUSED', reason);
      return fail('INVALID_STATE', {detail: 'INPUT_PAUSED', reason});
    }
    const needed = requested === 'keyboard-mouse' ? ['keyboard', 'mouse'] : [requested];
    const live = typeof this.coordinator.grants?.findByParticipant === 'function'
      ? this.coordinator.grants.findByParticipant(participantId) : [];
    const grants = [];
    for (const type of needed) {
      const grant = live.find(g => g.mode === type && g.state === 'Active');
      if (!grant) {
        this.#emitBlocked(participantId, entry, requested, 'CONSENT_REQUIRED', 'ACTIVE_GRANT_REQUIRED');
        return fail('CONSENT_REQUIRED', {detail: 'ACTIVE_GRANT_REQUIRED'});
      }
      const slot = typeof this.coordinator.slots?.get === 'function' ? this.coordinator.slots.get(grant.slot) : null;
      if (!slot || slot.permissions?.[type] !== true) {
        this.#emitBlocked(participantId, entry, requested, 'CONSENT_REQUIRED', 'PERMISSION_REQUIRED');
        return fail('CONSENT_REQUIRED', {detail: 'PERMISSION_REQUIRED'});
      }
      if (!this.#deviceSupportsMode(entry.kind, type)) {
        this.#emitBlocked(participantId, entry, requested, 'UNSUPPORTED', 'DEVICE_KIND');
        return fail('UNSUPPORTED', {detail: 'DEVICE_KIND'});
      }
      grants.push({grantId: grant.grantId, generation: grant.generation, slot: grant.slot, round: grant.round});
    }
    const fields = {
      participantId, deviceId: entry.deviceId, kind: entry.kind, mode: requested, coordinated: true,
    };
    if (grants.length === 1) {
      fields.grantId = grants[0].grantId;
      fields.generation = grants[0].generation;
      fields.slot = grants[0].slot;
    } else fields.grants = grants;
    this.emit('capture.granted', fields);
    return ok({capture: true, mode: requested, coordinated: true, deviceId: entry.deviceId, grants});
  }

  // ------------------------------------------------------- participant profiles

  #activeGrantsFor(participantId) {
    if (!this.coordinator || typeof this.coordinator.grants?.findByParticipant !== 'function') return [];
    return this.coordinator.grants.findByParticipant(participantId).filter(g => g.state === 'Active');
  }

  profilesFor(participantId) {
    if (!safeParticipantId(participantId)) return null;
    const base = this.store.profilesFor(participantId);
    if (!base) return null;
    const hub = this;
    return {
      participantId,
      get list() { return base.list; },
      get value() { return base.value; },
      get index() { return base.index; },
      get names() { return base.names; },
      get(ref) { return base.get(ref); },
      select(ref) { return hub.selectProfile(participantId, ref); },
      add(name, fields) {
        const res = base.add(name, fields);
        if (res.ok) hub.emit('profile.updated', {participantId, profileId: res.profile.id, action: 'added'});
        return res;
      },
      update(ref, changes) {
        const res = changes === undefined ? base.update(ref) : base.update(ref, changes);
        if (res.ok) hub.emit('profile.updated', {participantId, profileId: res.profile.id, action: 'updated'});
        return res;
      },
      change(changes, ref) {
        const res = base.change(changes, ref);
        if (res.ok) hub.emit('profile.updated', {participantId, profileId: res.profile.id, action: 'updated'});
        return res;
      },
      remove(ref) {
        const res = base.remove(ref);
        if (res.ok) hub.emit('profile.updated', {participantId, profileId: res.removed.id, action: 'removed'});
        return res;
      },
      reset(ref) {
        const res = base.reset(ref);
        if (res.ok) hub.emit('profile.updated', {participantId, profileId: res.profile.id, action: 'reset'});
        return res;
      },
      save() { return base.save(); },
    };
  }

  // Локальный выбор профиля (настройка/предпросмотр). В активном grant
  // выбор профиля не применяется напрямую — нужен switchProfile со снимком.
  selectProfile(participantId, ref) {
    if (!safeParticipantId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    const base = this.store.profilesFor(participantId);
    if (!base) return fail('CONFLICT', {detail: 'PARTICIPANTS_LIMIT'});
    const target = base.get(ref === undefined ? base.index : ref);
    if (!target) return fail('NOT_FOUND', {detail: 'PROFILE'});
    if (this.#activeGrantsFor(participantId).length > 0) {
      return fail('CONFLICT', {detail: 'ACTIVE_GRANT_USE_SWITCH'});
    }
    const previousId = base.value?.id || null;
    const res = this.store.setSelected(participantId, target.id);
    if (!res.ok) return res;
    const runtime = profileRuntime(res.profile);
    this.emit('profile.switched', {
      participantId, profileId: res.profile.id, fromProfileId: previousId,
      mode: res.profile.mode, deviceType: runtime.deviceType, outputType: runtime.outputType,
      applied: false, active: false, sessionApplied: false, index: res.index,
    });
    return ok({profile: cloneProfile(res.profile), index: res.index, applied: false, saved: res.saved});
  }

  // Смена профиля (и опционально физического устройства) в активной сессии.
  // Только через coordinator.switchDevice: stale/revoked grant отвергается до
  // любой мутации; выбор в store меняется только после успешного применения.
  switchProfile({
    participantId, profile, device, grantId, generation, round, snapshot, seq,
    actorId, reason = 'TARGET_CHANGED', epoch,
  } = {}) {
    if (!safeParticipantId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    if (!this.coordinator || typeof this.coordinator.switchDevice !== 'function') {
      return fail('INVALID_STATE', {detail: 'NO_COORDINATOR'});
    }
    const base = this.store.profilesFor(participantId);
    if (!base) return fail('CONFLICT', {detail: 'PARTICIPANTS_LIMIT'});
    const ref = profile === undefined || profile === null ? base.index : profile;
    const target = base.get(ref);
    if (!target) return fail('NOT_FOUND', {detail: 'PROFILE'});
    const runtime = profileRuntime(target);
    let deviceEntry = null;
    if (device !== undefined && device !== null) {
      deviceEntry = this.#resolveEntry(device);
      if (!deviceEntry || !deviceEntry.connected) return fail('NOT_FOUND', {detail: 'DEVICE'});
      if (deviceEntry.virtual || deviceEntry.captureBlocked) {
        this.#emitBlocked(participantId, deviceEntry, runtime.deviceType, 'CONFLICT', 'CAPTURE_LOOP', 'TARGET_INVALID');
        return fail('CONFLICT', {detail: 'CAPTURE_LOOP', reason: 'TARGET_INVALID'});
      }
      if (!this.#deviceSupportsProfile(deviceEntry, runtime)) {
        return fail('INVALID_ARGUMENT', {detail: 'DEVICE_PROFILE_MISMATCH'});
      }
    }
    const backend = this.coordinator.devices?.backend;
    const backendProfile = target.deviceProfile
      || (backend && typeof backend.defaultProfile === 'function' ? backend.defaultProfile(runtime.outputType) : null)
      || (runtime.outputType === 'pad' ? 'xbox-360-wired'
        : runtime.outputType === 'keyboard' ? 'keychron-q6' : 'logitech-g502-hero');
    const result = this.coordinator.switchDevice({
      participantId, grantId, generation, round, type: runtime.outputType, profile: backendProfile,
      snapshot, seq, actorId, reason, epoch,
    });
    if (!result.ok) {
      const rejected = {
        participantId, profileId: target.id, code: result.code || 'FAILED',
        detail: result.detail ?? result.snapshotDetail ?? null,
      };
      if (result.reason !== undefined) rejected.reason = result.reason;
      this.emit('profile.rejected', rejected);
      return result;
    }
    const previousId = base.value?.id || null;
    const selected = this.store.setSelected(participantId, target.id);
    if (deviceEntry) this.selectedByParticipant.set(participantId, deviceEntry.deviceId);
    this.emit('profile.switched', {
      participantId, profileId: target.id, fromProfileId: previousId,
      mode: target.mode, deviceType: runtime.deviceType, outputType: runtime.outputType,
      sameType: result.sameType === true, rebuilt: result.rebuilt === true,
      typeChanged: result.sameType === false, neutralized: true, snapshotApplied: true, applied: true,
      deviceId: result.device?.deviceId ?? null,
      grantId: result.grant?.grantId ?? grantId,
      generation: result.grant?.generation ?? generation,
      round: result.grant?.round ?? round,
      seq, index: selected.ok ? selected.index : base.index,
      reason: result.reason || explicitReason(reason, 'TARGET_CHANGED'),
    });
    return ok({
      switched: true, profile: cloneProfile(target), sameType: result.sameType === true,
      rebuilt: result.rebuilt === true, result, grant: result.grant, device: result.device,
      previous: result.previous, selectedIndex: selected.ok ? selected.index : base.index,
    });
  }

  switchDevice({participantId, device, profile, ...rest} = {}) {
    if (!safeParticipantId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    if (device === undefined || device === null) return fail('INVALID_ARGUMENT', {detail: 'device'});
    const entry = this.#resolveEntry(device);
    if (!entry || !entry.connected) return fail('NOT_FOUND', {detail: 'DEVICE'});
    if (entry.virtual || entry.captureBlocked) {
      this.#emitBlocked(participantId, entry, null, 'CONFLICT', 'CAPTURE_LOOP', 'TARGET_INVALID');
      return fail('CONFLICT', {detail: 'CAPTURE_LOOP', reason: 'TARGET_INVALID'});
    }
    const base = this.store.profilesFor(participantId);
    if (!base) return fail('CONFLICT', {detail: 'PARTICIPANTS_LIMIT'});
    const targetRef = profile === undefined || profile === null ? base.index : profile;
    return this.switchProfile({...rest, participantId, profile: targetRef, device});
  }

  resumeInput({participantId, grantId, generation, round} = {}) {
    if (!this.coordinator || typeof this.coordinator.resumeGrant !== 'function') {
      return fail('INVALID_STATE', {detail: 'NO_COORDINATOR'});
    }
    if (!safeParticipantId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    const g = typeof this.coordinator.grants?.get === 'function' ? this.coordinator.grants.get(grantId) : null;
    if (!g || g.generation !== generation) return fail('STALE_GENERATION', {grantId, generation});
    if (g.participantId !== participantId) return fail('NOT_AUTHORIZED', {detail: 'GRANT_PARTICIPANT'});
    if (this.devices.size > 0) {
      const selectedId = this.selectedDeviceId(participantId);
      const entry = selectedId ? this.devices.get(selectedId) : null;
      if (!entry || !entry.connected || entry.virtual || !this.#deviceSupportsMode(entry.kind, g.mode)) {
        return fail('INVALID_STATE', {detail: 'DEVICE_UNAVAILABLE'});
      }
    }
    const res = this.coordinator.resumeGrant({participantId, grantId, generation, round});
    if (!res.ok) return res;
    this.emit('input.resumed', {
      participantId, grantId, generation, round: res.grant?.round ?? round,
      deviceId: res.device?.deviceId ?? null,
    });
    return ok({grant: res.grant, device: res.device});
  }

  // ------------------------------------------------- reserved hotkeys / Space

  // Возвращает нормализованный вердикт без эха сырых кодов клавиш. Резервная
  // комбинация Ctrl+Shift+F9 блокируется, эмитит hotkey.reserved и локально
  // останавливает ввод (stopAllInput EMERGENCY_STOP). Space — обычный game input.
  handleKeyEvent(participantId, event) {
    if (!safeParticipantId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    const verdict = filterKeyboardEvent(event);
    if (verdict.emergency) {
      if (isPlainObject(event) && event.repeat === true) {
        return ok({blocked: true, emergency: true, game: false, repeated: true, reason: 'EMERGENCY_STOP'});
      }
      this.emit('hotkey.reserved', {
        participantId, action: 'emergency_stop', blocked: true, game: false, reason: 'EMERGENCY_STOP',
      });
      let revokedCount = 0;
      if (this.coordinator && typeof this.coordinator.stopAllInput === 'function') {
        const revoked = this.coordinator.stopAllInput('EMERGENCY_STOP');
        revokedCount = Array.isArray(revoked) ? revoked.length : 0;
      }
      return ok({blocked: true, emergency: true, game: false, reason: 'EMERGENCY_STOP', revokedCount});
    }
    if (verdict.blocked) {
      return ok({
        blocked: true, emergency: false, game: false,
        localShortcut: verdict.localShortcut === true, invalid: verdict.invalid === true,
      });
    }
    return ok({blocked: false, emergency: false, game: true});
  }

  // --------------------------------------------------------- describe / health

  describe(participantId = this.defaultParticipantId) {
    const devices = this.listDevices();
    const base = safeParticipantId(participantId) ? this.store.profilesFor(participantId) : null;
    const coord = this.coordinator;
    let session = null;
    if (coord && coord.session) {
      const grants = typeof coord.grants?.list === 'function'
        ? coord.grants.list().map(g => ({
          grantId: g.grantId, generation: g.generation, participantId: g.participantId,
          mode: g.mode, slot: g.slot, state: g.state, round: g.round,
        })) : [];
      session = {
        lifecycle: coord.session.lifecycle, inputPaused: coord.session.inputPaused,
        hostEpoch: coord.session.hostEpoch, grants,
      };
    }
    return {
      ok: true,
      devices,
      outputs: devices.filter(device => device.virtual).length,
      captureCandidates: devices.filter(device => device.selectable && device.connected).map(device => device.deviceId),
      profiles: base ? {
        participantId, count: base.list.length, selectedId: base.value?.id || null, names: base.names,
      } : null,
      selectedDeviceId: safeParticipantId(participantId) ? this.selectedDeviceId(participantId) : null,
      backend: coord?.devices?.backend?.info?.() || null,
      session,
    };
  }

  snapshot() {
    const selected = {};
    for (const [participantId, deviceId] of this.selectedByParticipant) {
      if (safeParticipantId(participantId)) selected[participantId] = deviceId;
    }
    return {
      devices: this.listDevices(), selected, virtualOutputs: this.virtualMarkers.size,
      hotplugSeq: this.hotplugSeq, profiles: this.store.snapshot(),
    };
  }
}

module.exports = {
  InputHub, CAPTURE_MODES, canonicalKind,
};
