'use strict';

// RP-01B — таблица логических слотов участников 1..8 (отдельно от XInput 0..3).
// Слот имеет единственного владельца; хост назначает слот и права, гость
// подтверждает право через принятие grant (grantPermission вызывается после
// accept). Права pad / keyboard / mouse независимы.

const {
  ok, fail, validId, validSlot, DEVICE_TYPE_SET, DIAG_DEVICE_TYPES,
  defaultNow, createEmitter,
} = require('./reasons.cjs');

const SLOT_COUNT = 8;

class SlotTable {
  constructor({now = defaultNow, onEvent = null} = {}) {
    this.now = typeof now === 'function' ? now : defaultNow;
    this.emit = createEmitter(onEvent, this.now);
    this.slots = new Map();
    for (let slot = 1; slot <= SLOT_COUNT; slot++) {
      this.slots.set(slot, {
        slot, ownerId: null, permissions: {pad: false, keyboard: false, mouse: false},
        grants: {pad: null, keyboard: null, mouse: null}, updatedAt: null,
      });
    }
    this.ownerByParticipant = new Map();
  }

  #snap(row) {
    return {
      slot: row.slot, ownerId: row.ownerId,
      permissions: {...row.permissions},
      grants: {
        pad: row.grants.pad ? {...row.grants.pad} : null,
        keyboard: row.grants.keyboard ? {...row.grants.keyboard} : null,
        mouse: row.grants.mouse ? {...row.grants.mouse} : null,
      },
      updatedAt: row.updatedAt,
    };
  }

  assign({slot, participantId, byParticipantId = null} = {}) {
    if (!validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    if (!validId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    const row = this.slots.get(slot);
    if (row.ownerId && row.ownerId !== participantId) {
      return fail('NO_SLOT', {detail: 'SLOT_OCCUPIED', slot, owner: row.ownerId});
    }
    const existing = this.ownerByParticipant.get(participantId);
    if (existing !== undefined && existing !== slot) {
      return fail('CONFLICT', {detail: 'PARTICIPANT_OTHER_SLOT', slot: existing});
    }
    if (row.ownerId === participantId) return ok({slot: this.#snap(row), unchanged: true});
    row.ownerId = participantId;
    row.permissions = {pad: false, keyboard: false, mouse: false};
    row.grants = {pad: null, keyboard: null, mouse: null};
    row.updatedAt = this.now();
    this.ownerByParticipant.set(participantId, slot);
    this.emit('slot.assigned', {slot, participantId, byParticipantId});
    return ok({slot: this.#snap(row), unchanged: false});
  }

  // Host-side allocation of the lowest free logical slot 1..8.
  allocate({participantId, byParticipantId = null} = {}) {
    if (!validId(participantId)) return fail('INVALID_ARGUMENT', {detail: 'participantId'});
    const existing = this.ownerByParticipant.get(participantId);
    if (existing !== undefined) return ok({slot: this.#snap(this.slots.get(existing)), unchanged: true});
    for (let slot = 1; slot <= SLOT_COUNT; slot++) {
      if (!this.slots.get(slot).ownerId) return this.assign({slot, participantId, byParticipantId});
    }
    return fail('NO_SLOT', {detail: 'ALL_SLOTS_OCCUPIED'});
  }

  release({slot, participantId = null, reason} = {}) {
    if (!validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    const row = this.slots.get(slot);
    if (!row.ownerId) return fail('INVALID_STATE', {detail: 'SLOT_FREE', slot});
    if (participantId !== null && row.ownerId !== participantId) {
      return fail('NOT_AUTHORIZED', {detail: 'SLOT_OWNER', owner: row.ownerId});
    }
    const previous = row.ownerId;
    row.ownerId = null;
    row.permissions = {pad: false, keyboard: false, mouse: false};
    row.grants = {pad: null, keyboard: null, mouse: null};
    row.updatedAt = this.now();
    this.ownerByParticipant.delete(previous);
    const fields = {slot, participantId: previous};
    if (reason !== undefined) fields.reason = reason;
    this.emit('slot.released', fields);
    return ok({slot: this.#snap(row), released: previous});
  }

  // Guest confirmation of a host-assigned permission (after grant accept).
  grantPermission({slot, participantId, type, grantId, generation} = {}) {
    if (!validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    if (!DEVICE_TYPE_SET.has(type)) return fail('UNSUPPORTED', {detail: 'type'});
    if (!validId(grantId) || !Number.isInteger(generation) || generation <= 0) {
      return fail('INVALID_ARGUMENT', {detail: 'grant'});
    }
    const row = this.slots.get(slot);
    if (!row.ownerId) return fail('NO_SLOT', {detail: 'SLOT_FREE', slot});
    if (row.ownerId !== participantId) return fail('NOT_AUTHORIZED', {detail: 'SLOT_OWNER', owner: row.ownerId});
    const current = row.grants[type];
    if (row.permissions[type] && current && current.grantId !== grantId) {
      return fail('CONFLICT', {detail: 'PERMISSION_EXISTS', type});
    }
    if (row.permissions[type] && current && current.grantId === grantId) {
      return ok({slot: this.#snap(row), unchanged: true});
    }
    row.permissions[type] = true;
    row.grants[type] = {grantId, generation};
    row.updatedAt = this.now();
    this.emit('slot.permission.granted', {
      slot, participantId, type, deviceType: DIAG_DEVICE_TYPES[type], grantId, generation,
    });
    return ok({slot: this.#snap(row), unchanged: false});
  }

  revokePermission({slot, type, grantId = null} = {}) {
    if (!validSlot(slot)) return fail('INVALID_ARGUMENT', {detail: 'slot'});
    if (!DEVICE_TYPE_SET.has(type)) return fail('UNSUPPORTED', {detail: 'type'});
    const row = this.slots.get(slot);
    const current = row.grants[type];
    if (grantId !== null && current && current.grantId !== grantId) {
      return fail('STALE_GENERATION', {detail: 'PERMISSION_GRANT'});
    }
    if (!row.permissions[type]) return ok({slot: this.#snap(row), unchanged: true});
    const previousGrant = current ? current.grantId : null;
    row.permissions[type] = false;
    row.grants[type] = null;
    row.updatedAt = this.now();
    this.emit('slot.permission.revoked', {
      slot, participantId: row.ownerId, type, deviceType: DIAG_DEVICE_TYPES[type], grantId: previousGrant,
    });
    return ok({slot: this.#snap(row), unchanged: false});
  }

  clearAll(reason = 'SESSION_CLOSED') {
    const released = [];
    for (const row of this.slots.values()) {
      if (!row.ownerId) continue;
      const res = this.release({slot: row.slot, reason});
      if (res.ok) released.push(res.slot);
    }
    return ok({released});
  }

  ownerOf(slot) {
    const row = this.slots.get(slot);
    return row ? row.ownerId : null;
  }

  slotOf(participantId) {
    const slot = this.ownerByParticipant.get(participantId);
    return slot === undefined ? null : slot;
  }

  hasPermission(slot, type) {
    const row = this.slots.get(slot);
    return !!row && row.permissions[type] === true;
  }

  get(slot) {
    const row = this.slots.get(slot);
    return row ? this.#snap(row) : null;
  }

  occupancy() {
    return [...this.slots.values()].filter(row => row.ownerId !== null).length;
  }

  snapshot() {
    return [...this.slots.values()].map(row => this.#snap(row));
  }
}

module.exports = {SlotTable, SLOT_COUNT};
