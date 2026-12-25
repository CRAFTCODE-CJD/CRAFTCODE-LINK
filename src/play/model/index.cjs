'use strict';

// RP-01B — публичный вход независимой модели Remote Play 2.0.
// Никаких зависимостей от Electron, сети, ОС или src/diag.
// Текущий PlaySession (src/play/session.cjs) остаётся рабочим фасадом до RP-02/04.

const reasons = require('./reasons.cjs');
const {ManualClock, createManualClock} = require('./clock.cjs');
const {GameSession, GAME_SESSION_STATES, GAME_SESSION_DIAG_STATES, SWITCH_PHASES} = require('./game-session.cjs');
const {GrantManager, GRANT_STATES, GRANT_DIAG_STATES, GRANT_DEFAULTS} = require('./grants.cjs');
const {TurnManager, TURN_STATES, TURN_DIAG_STATES, TURN_DEFAULTS} = require('./turns.cjs');
const {
  MockDeviceBackend, DeviceManager, DEVICE_STATES, DEVICE_DIAG_STATES,
  DESTROY_REASONS, DESTROY_REASON_CODES, DEFAULT_PROFILES, DEVICE_DEFAULT_LEASE_MS,
} = require('./devices.cjs');
const {SlotTable, SLOT_COUNT} = require('./slots.cjs');
const {PlayCoordinator, GameHostDirectory, authorizeGameRoute} = require('./coordinator.cjs');
const adapter = require('./adapter.cjs');
const snapshot = require('./snapshot.cjs');

module.exports = {
  // reasons / typed refusals
  REASON_CODES: reasons.REASON_CODES,
  ERROR_CODES: reasons.ERROR_CODES,
  normalizeReason: reasons.normalizeReason,
  DEVICE_TYPES: reasons.DEVICE_TYPES,
  // deterministic clock
  ManualClock, createManualClock,
  // state machines
  GameSession, GAME_SESSION_STATES, GAME_SESSION_DIAG_STATES, SWITCH_PHASES,
  GrantManager, GRANT_STATES, GRANT_DIAG_STATES, GRANT_DEFAULTS,
  TurnManager, TURN_STATES, TURN_DIAG_STATES, TURN_DEFAULTS,
  DeviceManager, MockDeviceBackend, DEVICE_STATES, DEVICE_DIAG_STATES,
  DESTROY_REASONS, DESTROY_REASON_CODES, DEFAULT_PROFILES, DEVICE_DEFAULT_LEASE_MS,
  SlotTable, SLOT_COUNT,
  PlayCoordinator,
  // RP-05 independent GameHost directory / route authorization
  GameHostDirectory, authorizeGameRoute,
  // RP-02 normalized full snapshots (pad / keyboard / mouse)
  ...snapshot,
  // legacy adapter (read-only, not wired to PlaySession)
  ...adapter,
};
