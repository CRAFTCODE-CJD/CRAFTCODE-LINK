'use strict';

// RP-02 — Input Hub: миграция профилей, валидация/нормализация, hotplug/remap,
// безопасная смена профиля/устройства через PlayCoordinator, защита от
// capture loop, резервные хоткеи и Space. Только L0/mock, без ОС/драйверов.

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  PlayCoordinator, MockDeviceBackend, ManualClock, neutralSnapshot, validateSnapshot,
} = require('../src/play/model/index.cjs');
const {InputHub} = require('../src/play/input-hub.cjs');
const {
  PROFILE_STORAGE_KEY, LEGACY_STORAGE_KEY, LIMITS, createProfileStore, migrateControllerV1,
  normalizeProfile, validateProfile, toLegacyV1, normalizeKeyboardToPad,
  transformStick, normalizeGamepad, keyboardToPadSnapshot, filterKeyboardEvent,
  normalizeDirectInput, profileRuntime,
} = require('../src/play/input-profiles.cjs');

// ------------------------------------------------------------------ helpers

function makeStorage(initial = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem(key) { return data.has(key) ? data.get(key) : null; },
    setItem(key, value) { data.set(key, String(value)); },
    removeItem(key) { data.delete(key); },
    raw() { return Object.fromEntries(data); },
  };
}

const CLASSIC_BINDINGS = [64, 128, 256, 512, 0, 0, 0, 0, 0, 0, 0, 0, 8, 32, 4, 16];
const DEFAULT_BUTTONS = Array.from({length: 16}, (_, i) => i);

function legacyGame(overrides = {}) {
  return {
    preset: 'classic', bindings: [...CLASSIC_BINDINGS], buttons: [...DEFAULT_BUTTONS],
    threshold: 0.42, left: 0.12, right: 0.12, mini: false, ...overrides,
  };
}

// Реальная фикстура, соответствующая тому, что пишет существующий
// renderer input-profiles.mjs (craftlink.controller.v1).
function legacyFixture() {
  return {
    games: [
      {name: '', ...legacyGame()},
      {
        name: 'Platformer',
        ...legacyGame({
          preset: 'custom',
          bindings: [64, 0, 256, 512, 64, 0, 0, 0, 0, 0, 0, 0, 8, 32, 4, 16],
          buttons: [0, 1, 2, 3, 4, 5, 7, 6, 8, 9, 10, 11, 12, 13, 14, -1],
          threshold: 0.6, left: 0.2, right: 0.25, mini: true,
        }),
      },
    ],
    selected: 1,
  };
}

const DEFAULT_PROFILES_BY_TYPE = {
  pad: ['xbox-360-wired', 'xbox-360-alt'],
  keyboard: ['keychron-q6', 'keyboard-alt'],
  mouse: ['logitech-g502-hero'],
};

function createWorld({profilesByType = DEFAULT_PROFILES_BY_TYPE, activeLeaseMs = 500, now = 1000} = {}) {
  const clock = new ManualClock(now);
  let n = 0;
  const events = [];
  const hubEvents = [];
  const backend = new MockDeviceBackend({physicalXInput: [0], profilesByType});
  const coordinator = new PlayCoordinator({
    sessionId: 'sess-rp02', now: () => clock.now(), idFactory: () => ++n,
    backend, onEvent: event => events.push(event), activeLeaseMs,
  });
  const storage = makeStorage();
  let idCounter = 0;
  const hub = new InputHub({
    storage, coordinator, onEvent: event => hubEvents.push(event),
    idFactory: () => `pid${++idCounter}`,
  });
  return {clock, backend, coordinator, hub, storage, events, hubEvents, host: 'host', guest: 'guest'};
}

function startActive(world) {
  assert.equal(world.coordinator.prepareSession({roomRef: 'room-rp02', hostId: world.host, participants: ['host', 'guest']}).ok, true);
  assert.equal(world.coordinator.activateSession({target: {id: 'game-rp02'}, consent: true}).ok, true);
  assert.equal(world.coordinator.session.hostEpoch, 1);
}

function grantFor(world, {participantId = 'guest', slot = 1, mode = 'pad'} = {}) {
  const offered = world.coordinator.offerGrant({participantId, slot, mode, actorId: world.host});
  assert.equal(offered.ok, true, `offer: ${JSON.stringify(offered)}`);
  const accepted = world.coordinator.acceptGrant({
    participantId, grantId: offered.grant.grantId, generation: offered.grant.generation,
  });
  assert.equal(accepted.ok, true, `accept: ${JSON.stringify(accepted)}`);
  return {grantId: offered.grant.grantId, generation: offered.grant.generation, device: accepted.device};
}

function applyInput(world, ctx, {participantId = 'guest', round = 0, seq, report, epoch = 1} = {}) {
  return world.coordinator.applyInput({
    participantId, epoch, grantId: ctx.grantId, generation: ctx.generation,
    round, seq, report,
  });
}

function padSnapshot(overrides = {}) {
  const snap = neutralSnapshot('pad');
  snap.buttons[0] = 1;
  snap.axes[0] = 0.25;
  return Object.assign(snap, overrides);
}

// ------------------------------------------------- 1. migration v1 <-> v2

test('RP-02: миграция craftlink.controller.v1 (реальная фикстура) без потери профилей/привязок; запись v2 + v1-зеркало', async () => {
  const fixture = legacyFixture();
  const storage = makeStorage({[LEGACY_STORAGE_KEY]: JSON.stringify(fixture)});
  const store = createProfileStore({storage});
  assert.equal(store.migrated, true);
  const local = store.snapshot('local');
  assert.equal(local.profiles.length, 2);
  assert.equal(local.selected, 1);
  assert.deepEqual(local.profiles.map(profile => profile.name), ['', 'Platformer']);
  for (const profile of local.profiles) {
    assert.equal(validateProfile(profile).ok, true, JSON.stringify(validateProfile(profile).errors));
  }
  const migrated = local.profiles[1];
  assert.deepEqual(migrated.bindings, fixture.games[1].bindings);
  assert.deepEqual(migrated.buttons, fixture.games[1].buttons);
  assert.equal(migrated.preset, 'custom');
  assert.equal(migrated.threshold, 0.6);
  assert.equal(migrated.left, 0.2);
  assert.equal(migrated.right, 0.25);
  assert.equal(migrated.mini, true);
  // Новые поля получили безопасные значения по умолчанию, старые не потеряны.
  assert.equal(migrated.mode, 'gamepad');
  assert.equal(migrated.radialDeadzone, 0);
  assert.equal(migrated.sensitivity, 1);
  assert.equal(migrated.deviceProfile, null);
  assert.deepEqual(migrated.direct, {mouseEnabled: true, mouseSensitivity: 1, wheel: true});
  assert.deepEqual(migrated.keyboardToPad.a, ['KeyJ']);
  assert.deepEqual(local.profiles[0].bindings, CLASSIC_BINDINGS);
  assert.equal(local.profiles[0].preset, 'classic');

  // Редактирование новых полей и запись: v2 канонический + v1 зеркало.
  const view = store.profilesFor('local');
  const updated = view.change({
    mode: 'remap', sensitivity: 1.5, radialDeadzone: 0.2,
    keyboardToPad: {a: ['Space', 'KeyJ'], up: ['KeyW', 'ArrowUp']},
    direct: {mouseEnabled: true, mouseSensitivity: 1.75, wheel: false},
  });
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.saved, true);
  const raw = storage.raw();
  assert.ok(raw[PROFILE_STORAGE_KEY]);
  assert.ok(raw[LEGACY_STORAGE_KEY]);
  const v2 = JSON.parse(raw[PROFILE_STORAGE_KEY]);
  assert.equal(v2.schema, 2);
  assert.equal(v2.participants.local.selected, 1);
  const v1 = JSON.parse(raw[LEGACY_STORAGE_KEY]);
  assert.deepEqual(Object.keys(v1).sort(), ['games', 'selected']);
  assert.equal(v1.games.length, 2);
  assert.equal(v1.games[1].name, 'Platformer');
  assert.deepEqual(v1.games[1].bindings, fixture.games[1].bindings);
  assert.deepEqual(v1.games[1].buttons, fixture.games[1].buttons);
  assert.equal(v1.games[1].threshold, 0.6);
  assert.equal(v1.games[1].left, 0.2);
  assert.equal(v1.games[1].right, 0.25);
  assert.equal(v1.games[1].mini, true);

  // Существующий renderer читает v1-зеркало без изменений.
  const legacy = await import('../src/renderer/input-profiles.mjs');
  const legacyView = legacy.profiles({
    getItem: key => storage.getItem(key),
    setItem: (key, value) => storage.setItem(key, value),
  });
  assert.deepEqual(legacyView.names, ['', 'Platformer']);
  assert.equal(legacyView.index, 1);
  assert.equal(legacyView.value.preset, 'custom');
  assert.deepEqual(legacyView.value.bindings, fixture.games[1].bindings);
  assert.deepEqual(legacyView.value.buttons, fixture.games[1].buttons);
  assert.equal(legacyView.value.threshold, 0.6);
  assert.equal(legacyView.value.left, 0.2);
  assert.equal(legacyView.value.right, 0.25);
  assert.equal(legacyView.value.mini, true);

  // Новый store перечитывает v2 и сохраняет новые поля.
  const reloaded = createProfileStore({storage});
  assert.equal(reloaded.migrated, false);
  const reloadedProfile = reloaded.getProfile('local', local.profiles[1].id);
  assert.equal(reloadedProfile.mode, 'remap');
  assert.equal(reloadedProfile.sensitivity, 1.5);
  assert.equal(reloadedProfile.radialDeadzone, 0.2);
  assert.deepEqual(reloadedProfile.keyboardToPad.a, ['Space', 'KeyJ']);
  assert.deepEqual(reloadedProfile.keyboardToPad.up, ['KeyW', 'ArrowUp']);
  assert.deepEqual(reloadedProfile.direct, {mouseEnabled: true, mouseSensitivity: 1.75, wheel: false});
  assert.deepEqual(reloadedProfile.bindings, fixture.games[1].bindings);
  assert.deepEqual(toLegacyV1(reloaded.snapshot()).games[1].buttons, fixture.games[1].buttons);

  // Если старый renderer изменил v1 после записи v2, новый store переносит
  // legacy-поля и сохраняет новые поля по совпадению имени профиля.
  const legacyEditor = legacy.profiles({
    getItem: key => storage.getItem(key),
    setItem: (key, value) => storage.setItem(key, value),
  });
  assert.equal(legacyEditor.select(0), true);
  const swapBindings = [128, 64, 512, 256, 0, 0, 0, 0, 0, 0, 0, 0, 8, 32, 4, 16];
  assert.equal(legacyEditor.change({bindings: swapBindings, threshold: 0.28}), true);
  const reconciled = createProfileStore({storage});
  assert.equal(reconciled.reconciled, true);
  const rec = reconciled.snapshot('local');
  assert.equal(rec.selected, 0);
  assert.deepEqual(rec.profiles[0].bindings, swapBindings);
  assert.equal(rec.profiles[0].preset, 'swap');
  assert.equal(rec.profiles[0].threshold, 0.28);
  assert.equal(rec.profiles[1].name, 'Platformer');
  assert.equal(rec.profiles[1].mode, 'remap');
  assert.equal(rec.profiles[1].sensitivity, 1.5);
  assert.deepEqual(rec.profiles[1].keyboardToPad.a, ['Space', 'KeyJ']);
  assert.deepEqual(rec.profiles[1].bindings, fixture.games[1].bindings);
  // Повторная загрузка без новых правок legacy не запускает merge.
  const stable = createProfileStore({storage});
  assert.equal(stable.reconciled, false);
  assert.equal(stable.snapshot('local').profiles.length, 2);
});

test('RP-02: повреждённый/невалидный v1 и приоритет v2; безопасный fallback без выдачи прав', () => {
  for (const corrupt of ['{', 'null', '[]', JSON.stringify({games: []}),
    JSON.stringify({games: [{name: 'x', ...legacyGame()}], selected: 0}),
    JSON.stringify({games: [{name: '', ...legacyGame()}, {name: '', ...legacyGame()}], selected: 1}),
    JSON.stringify({games: [{name: '', ...legacyGame()}, {name: 'Dup', ...legacyGame()}, {name: 'dup', ...legacyGame()}], selected: 2}),
    JSON.stringify({games: Array.from({length: 40}, (_, i) => ({name: i ? 'g' + i : '', ...legacyGame()})), selected: 0})]) {
    const storage = makeStorage({[LEGACY_STORAGE_KEY]: corrupt});
    const store = createProfileStore({storage});
    assert.equal(store.migrated, false, corrupt.slice(0, 32));
    const local = store.snapshot('local');
    assert.equal(local.profiles.length, 1);
    assert.equal(local.profiles[0].name, '');
    assert.equal(local.selected, 0);
    assert.deepEqual(local.profiles[0].bindings, CLASSIC_BINDINGS);
  }
  assert.equal(migrateControllerV1('{').ok, false);
  assert.equal(migrateControllerV1('{').code, 'INVALID_ARGUMENT');
  assert.equal(migrateControllerV1({games: [{name: '', ...legacyGame()}, {name: 'A', ...legacyGame()}], selected: 5}).ok, true);
  assert.equal(migrateControllerV1({games: [{name: '', ...legacyGame()}, {name: 'A', ...legacyGame()}], selected: 5}).selected, 0);

  // Валидный v2 имеет приоритет над v1.
  const fixture = legacyFixture();
  const v2State = {
    schema: 2,
    participants: {
      local: {profiles: [{...normalizeProfile({id: 'v2-main', name: '', sensitivity: 2}), selected: 0}], selected: 0},
    },
  };
  const storage = makeStorage({
    [LEGACY_STORAGE_KEY]: JSON.stringify(fixture),
    [PROFILE_STORAGE_KEY]: JSON.stringify(v2State),
  });
  const store = createProfileStore({storage});
  assert.equal(store.migrated, false);
  assert.equal(store.snapshot('local').profiles.length, 1);
  assert.equal(store.snapshot('local').profiles[0].id, 'v2-main');
  assert.equal(store.snapshot('local').profiles[0].sensitivity, 2);
});

// ------------------------------------------- 2. normalization / validation

test('RP-02: нормализация и строгая валидация профилей — безопасные пределы и отсутствие prototype pollution', () => {
  const polluted = JSON.parse('{"__proto__":{"polluted":true},"name":"\\u0000  Bad\\u202eName  ","mode":"evil","threshold":0.5,"left":9,"right":-1,"radialDeadzone":99,"sensitivity":999,"deviceProfile":"bad profile!","bindings":[1,2,3],"buttons":[6,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0],"keyboardToPad":{"a":["F9","KeyJ","KeyJ","Nope","Space","KeyK"],"up":"bad","lt":["Digit1","Digit1"]},"direct":{"mouseEnabled":"yes","mouseSensitivity":100,"wheel":0}}');
  const profile = normalizeProfile(polluted, {fallbackId: 'fallback'});
  assert.equal(({}).polluted, undefined);
  assert.equal(Object.hasOwn(profile, '__proto__'), false);
  assert.equal(profile.id, 'fallback');
  assert.equal(profile.name, 'BadName');
  assert.equal(profile.mode, 'gamepad');
  assert.equal(profile.threshold, 0.42);
  assert.equal(profile.left, 0.12);
  assert.equal(profile.right, 0.12);
  assert.equal(profile.radialDeadzone, 0.35);
  assert.equal(profile.sensitivity, 2.5);
  assert.equal(profile.deviceProfile, null);
  assert.deepEqual(profile.bindings, CLASSIC_BINDINGS);
  // Нарушение trigger-ограничения (source 0 -> dest 6) отбрасывается целиком.
  assert.deepEqual(profile.buttons, DEFAULT_BUTTONS);
  assert.deepEqual(profile.keyboardToPad.a, ['KeyJ', 'Space', 'KeyK']);
  assert.deepEqual(profile.keyboardToPad.up, ['ArrowUp']);
  assert.deepEqual(profile.keyboardToPad.lt, ['Digit1']);
  assert.deepEqual(profile.direct, {mouseEnabled: true, mouseSensitivity: 3, wheel: true});
  assert.equal(JSON.stringify(profile).length <= LIMITS.maxProfileBytes, true);
  assert.equal(validateProfile(profile).ok, true);
  assert.equal(validateProfile(Object.assign({}, profile, {sensitivity: 10})).ok, false);
  const bad = validateProfile({
    ...profile, threshold: 0.5, left: 0.9, radialDeadzone: 0.9, sensitivity: 10,
    buttons: [6, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
    bindings: [1, 2, 3],
    keyboardToPad: {...profile.keyboardToPad, a: ['F9', 'KeyJ', 'KeyK', 'KeyU', 'KeyI']},
    direct: {...profile.direct, mouseSensitivity: 9},
    unknownField: true,
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, 'INVALID_ARGUMENT');
  for (const token of ['unknown:unknownField', 'threshold', 'buttons', 'bindings', 'left', 'radialDeadzone', 'sensitivity', 'keyboardToPad.a', 'direct.mouseSensitivity']) {
    assert.ok(bad.errors.includes(token), `missing validation error ${token}: ${JSON.stringify(bad.errors)}`);
  }
  // Слишком длинное имя обрезается, управляющие/направленные символы удаляются.
  const long = normalizeProfile({name: '\u202e' + 'x'.repeat(100)});
  assert.equal(long.name.length, LIMITS.maxNameLength);
  assert.equal(/[\u202e\u0000-\u001f]/.test(long.name), false);
  // keyboardToPad: пустой массив явно отключает контроль, отсутствие — default.
  const custom = normalizeKeyboardToPad({a: [], b: ['Space']});
  assert.deepEqual(custom.a, []);
  assert.deepEqual(custom.b, ['Space']);
  assert.deepEqual(custom.x, ['KeyU']);
  // Недопустимые коды (модификаторы, F9, мусор) не назначаются.
  for (const code of ['F9', 'ControlLeft', 'ShiftLeft', 'AltLeft', 'MetaLeft', 'NotAKey', '__proto__']) {
    const p = normalizeProfile({keyboardToPad: {a: [code]}});
    assert.deepEqual(p.keyboardToPad.a, [], code);
  }
});

test('RP-02: CRUD профилей участника — имена, лимит 33, default/reset, сохранение вне grant', () => {
  const storage = makeStorage();
  const store = createProfileStore({storage});
  const view = store.profilesFor('alice');
  assert.equal(view.names.length, 1);
  assert.equal(view.value.name, '');
  assert.equal(view.select(0).ok, true);
  assert.equal(view.remove(0).code, 'INVALID_STATE');
  assert.equal(view.remove(0).detail, 'DEFAULT_PROFILE');
  const added = view.add('  RPG  ', {mode: 'remap', sensitivity: 1.25, left: 0.2});
  assert.equal(added.ok, true);
  assert.equal(added.profile.name, 'RPG');
  assert.equal(added.profile.mode, 'remap');
  assert.equal(added.profile.left, 0.2);
  assert.equal(view.index, 1);
  assert.equal(view.add('rpg').code, 'CONFLICT');
  assert.equal(view.add('rpg').detail, 'PROFILE_NAME');
  assert.equal(view.add('').code, 'INVALID_ARGUMENT');
  const renamed = view.change({name: 'RPG Hard', sensitivity: 2});
  assert.equal(renamed.ok, true);
  assert.equal(renamed.profile.name, 'RPG Hard');
  assert.equal(renamed.profile.sensitivity, 2);
  assert.equal(view.change({name: ''}).code, 'INVALID_ARGUMENT');
  const reset = view.reset();
  assert.equal(reset.ok, true);
  assert.equal(reset.profile.name, 'RPG Hard');
  assert.equal(reset.profile.sensitivity, 1);
  assert.equal(reset.profile.mode, 'gamepad');
  for (let i = 2; i <= 32; i++) {
    const res = view.add(`P${i}`, {mode: i % 2 ? 'remap' : 'direct'});
    assert.equal(res.ok, true, `profile ${i}: ${JSON.stringify(res)}`);
  }
  assert.equal(view.list.length, 33);
  const overflow = view.add('P33');
  assert.equal(overflow.ok, false);
  assert.equal(overflow.code, 'UNSUPPORTED');
  assert.equal(overflow.detail, 'PROFILE_LIMIT');
  // Удаление среднего профиля корректирует selected; default остаётся первым.
  const selectedBefore = view.index;
  const removed = view.remove(2);
  assert.equal(removed.ok, true);
  assert.equal(view.list.length, 32);
  assert.equal(view.index, selectedBefore - 1);
  assert.equal(view.names[0], '');
  assert.equal(store.profilesFor('bob').names.length, 1);
});

// -------------------------------------- 3. deadzones / sensitivity / remap

test('RP-02: dead zones, sensitivity, radialDeadzone; gamepad remap; keyboard→virtual gamepad; keyboard/mouse direct', async () => {
  // radial deadzone + sensitivity: направление сохраняется, центр глушится.
  assert.deepEqual(transformStick(0.1, 0.1, {deadzone: 0.2}), [0, 0]);
  assert.deepEqual(transformStick(NaN, Infinity, {deadzone: 0.2, sensitivity: 2}), [0, 0]);
  const [x, y] = transformStick(0.5, 0.5, {deadzone: 0.2, radialDeadzone: 0, sensitivity: 1});
  assert.ok(Math.abs(x - y) < 1e-12 && x > 0);
  const len = Math.hypot(0.5, 0.5);
  assert.ok(Math.abs(Math.hypot(x, y) - (len - 0.2) / (1 - 0.2)) < 1e-12);
  // radialDeadzone действует как глобальный пол поверх per-stick deadzone.
  assert.deepEqual(transformStick(0.25, 0, {deadzone: 0.1, radialDeadzone: 0.3, sensitivity: 1}), [0, 0]);
  // sensitivity ограничена безопасным пределом 2.5 и clamp по осям.
  assert.deepEqual(transformStick(1, 0, {deadzone: 0, sensitivity: 2.5}), [1, 0]);
  assert.deepEqual(transformStick(-1, 0, {deadzone: 0, sensitivity: 100}), [-1, 0]);
  // Совпадает с существующей renderer-функцией axes при sensitivity=1/radialDeadzone=0.
  const legacy = await import('../src/renderer/input-profiles.mjs');
  const [ax, ay] = transformStick(1, 1, {deadzone: 0.25, radialDeadzone: 0, sensitivity: 1});
  const [lx, ly] = legacy.axes(1, 1, 0.25);
  assert.ok(Math.abs(ax - lx) < 1e-12 && Math.abs(ay - ly) < 1e-12);

  // Gamepad remap: buttons (вкл. trigger constraint), deadzone/sensitivity на осях.
  const gamepadProfile = normalizeProfile({
    mode: 'gamepad', buttons: [1, 0, 2, 3, 4, 5, 7, 6, 8, 9, 10, 11, 12, 13, 14, -1],
    left: 0.2, right: 0.1, radialDeadzone: 0.1, sensitivity: 1.5, threshold: 0.42,
  });
  const rawButtons = Array.from({length: 16}, () => ({pressed: false, value: 0}));
  rawButtons[0] = {pressed: true, value: 1};
  rawButtons[1] = {pressed: true, value: 1}; // dest 0
  rawButtons[6] = {pressed: true, value: 0.75}; // -> dest 7 (RT), triggers[1]
  rawButtons[7] = {pressed: false, value: 1}; // -> dest 6 (LT), triggers[0]
  rawButtons[15] = {pressed: true, value: 1}; // disabled (-1)
  const mapped = normalizeGamepad({buttons: rawButtons, axes: [0.8, 0.2, 0.5, 0]}, gamepadProfile);
  assert.equal(validateSnapshot('pad', mapped).ok, true);
  assert.equal(mapped.buttons[1], 1); // source 0 -> dest 1
  assert.equal(mapped.buttons[0], 1); // source 1 -> dest 0
  assert.equal(mapped.buttons[7], 1);
  assert.equal(mapped.buttons[6], 0);
  assert.equal(mapped.triggers[0], 1);
  assert.equal(mapped.triggers[1], 0.75);
  for (let i = 8; i < 16; i++) assert.equal(mapped.buttons[i], 0, `button ${i}`);
  const leftExpected = transformStick(0.8, 0.2, {deadzone: 0.2, radialDeadzone: 0.1, sensitivity: 1.5});
  const rightExpected = transformStick(0.5, 0, {deadzone: 0.1, radialDeadzone: 0.1, sensitivity: 1.5});
  assert.ok(Math.abs(mapped.axes[0] - leftExpected[0]) < 1e-12 && Math.abs(mapped.axes[1] - leftExpected[1]) < 1e-12);
  assert.ok(Math.abs(mapped.axes[2] - rightExpected[0]) < 1e-12 && Math.abs(mapped.axes[3] - rightExpected[1]) < 1e-12);

  // Keyboard → virtual gamepad: Space разрешён, мусор/модификаторы игнорируются.
  const remapProfile = normalizeProfile({
    mode: 'remap',
    keyboardToPad: {
      a: ['Space', 'KeyJ'], b: ['KeyK'], up: ['KeyW', 'ArrowUp'], left: ['KeyA'],
      lt: ['Digit1'], rt: ['Digit3'], start: ['Enter'],
    },
  });
  assert.equal(profileRuntime(remapProfile).outputType, 'pad');
  assert.equal(profileRuntime(remapProfile).sourceKind, 'keyboard-mouse');
  const padFromKeys = keyboardToPadSnapshot(['Space', 'ArrowUp', 'Digit1', 'Digit3', 'KeyA', 'Unmapped', 'F9', 'ControlLeft'], remapProfile);
  assert.equal(validateSnapshot('pad', padFromKeys).ok, true);
  assert.equal(padFromKeys.buttons[0], 1); // a (Space)
  assert.equal(padFromKeys.buttons[12], 1); // up
  assert.equal(padFromKeys.buttons[14], 1); // left
  assert.equal(padFromKeys.buttons[6], 1); // lt
  assert.equal(padFromKeys.buttons[7], 1); // rt
  assert.equal(padFromKeys.buttons[1], 0);
  assert.deepEqual(padFromKeys.triggers, [1, 1]);
  assert.deepEqual(keyboardToPadSnapshot([], remapProfile).buttons, Array(16).fill(0));

  // Keyboard/mouse direct: ≤6 клавиш, модификаторы 8 бит, мышь clamp/масштаб.
  const directProfile = normalizeProfile({
    mode: 'direct',
    direct: {mouseEnabled: true, mouseSensitivity: 1.5, wheel: true},
  });
  assert.equal(profileRuntime(directProfile).outputType, 'keyboard');
  const direct = normalizeDirectInput(directProfile, {
    keys: ['KeyW', 'KeyW', 'F9', 'ControlLeft', 'Space', 'KeyA', 'KeyS', 'KeyD', 'KeyF', 'KeyG'],
    modifiers: 0x03,
    mouse: {dx: 30000, dy: -30000, wheel: 999, buttons: 0xff},
  });
  assert.deepEqual(direct.keyboard.keys, ['KeyW', 'Space', 'KeyA', 'KeyS', 'KeyD', 'KeyF']);
  assert.equal(direct.keyboard.modifiers, 3);
  assert.equal(direct.keyboard.keys.includes('F9'), false);
  assert.equal(validateSnapshot('keyboard', direct.keyboard).ok, true);
  assert.equal(validateSnapshot('mouse', direct.mouse).ok, true);
  assert.equal(direct.mouse.dx, 32767);
  assert.equal(direct.mouse.dy, -32767);
  assert.equal(direct.mouse.wheel, 127);
  assert.equal(direct.mouse.buttons, 31);
  const noMouse = normalizeDirectInput({mode: 'direct', direct: {mouseEnabled: false}}, {
    keys: ['Space'], mouse: {dx: 100, dy: 100, wheel: 10, buttons: 3},
  });
  assert.deepEqual(noMouse.mouse, {type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: 0});
  assert.deepEqual(noMouse.keyboard.keys, ['Space']);
  // Снимки, нарушающие контракт, строго отвергаются.
  assert.equal(validateSnapshot('pad', {type: 'pad', buttons: [0], axes: [0, 0, 0, 0], triggers: [0, 0]}).ok, false);
  assert.equal(validateSnapshot('pad', {type: 'pad', buttons: Array(16).fill(0), axes: [2, 0, 0, 0], triggers: [0, 0]}).ok, false);
  assert.equal(validateSnapshot('pad', {type: 'keyboard', keys: [], modifiers: 0}).ok, false);
  assert.equal(validateSnapshot('keyboard', {type: 'keyboard', keys: ['F9'], modifiers: 0x03}).ok, false);
  assert.equal(validateSnapshot('keyboard', {type: 'keyboard', keys: ['KeyW'], modifiers: 0}).ok, true);
  assert.equal(validateSnapshot('keyboard', {type: 'keyboard', keys: ['KeyW'], modifiers: 256}).ok, false);
  assert.equal(validateSnapshot('mouse', {type: 'mouse', buttons: 0, dx: 1.5, dy: 0, wheel: 0}).ok, false);
  assert.equal(validateSnapshot('mouse', {type: 'mouse', buttons: 0, dx: 0, dy: 0, wheel: 0, extra: 1}).ok, false);
});

// --------------------------------------- 4. local profiles without session

test('RP-02: профили доступны любому участнику локально без приглашения/grant/сессии; health/describe устройств', () => {
  const storage = makeStorage();
  let id = 0;
  const hub = new InputHub({storage, idFactory: () => `loc${++id}`});
  assert.equal(hub.coordinator, null);
  const alice = hub.profilesFor('alice');
  const bob = hub.profilesFor('bob');
  assert.equal(alice.list.length, 1);
  assert.equal(bob.list.length, 1);
  const aliceRpg = alice.add('RPG', {mode: 'remap', sensitivity: 1.2, keyboardToPad: {a: ['Space']}});
  assert.equal(aliceRpg.ok, true);
  const bobShooter = bob.add('Shooter', {mode: 'direct', direct: {mouseSensitivity: 2}});
  assert.equal(bobShooter.ok, true);
  assert.deepEqual(alice.names, ['', 'RPG']);
  assert.deepEqual(bob.names, ['', 'Shooter']);
  assert.equal(alice.value.mode, 'remap');
  assert.equal(bob.value.mode, 'direct');
  assert.equal(alice.change({sensitivity: 1.8}).ok, true);
  assert.equal(alice.get(alice.index).sensitivity, 1.8);
  assert.equal(bob.get(bob.index).sensitivity, 1, 'изменения alice не затрагивают bob');
  const aliceShooter = alice.add('Shooter', {mode: 'direct'});
  assert.equal(aliceShooter.ok, true);
  assert.equal(alice.index, 2);
  assert.equal(bob.add('Shooter').code, 'CONFLICT');
  // selectProfile вне grant/сессии работает локально и эмитит нормализованное событие.
  const events = [];
  const hub2 = new InputHub({storage, onEvent: event => events.push(event), idFactory: () => `x${++id}`});
  const alice2 = hub2.profilesFor('alice');
  assert.deepEqual(alice2.names, ['', 'RPG', 'Shooter']);
  const selected = hub2.selectProfile('alice', 0);
  assert.equal(selected.ok, true);
  assert.equal(selected.applied, false);
  const switched = events.find(event => event.type === 'profile.switched');
  assert.ok(switched);
  assert.equal(switched.participantId, 'alice');
  assert.equal(switched.profileId, alice2.list[0].id);
  assert.equal(switched.applied, false);
  assert.equal(switched.sessionApplied, false);
  assert.equal(switched.mode, 'gamepad');
  assert.equal(JSON.stringify(events).includes('KeyJ'), false);
  // Профили доступны и при существующем, но не активном координаторе (сессия Idle).
  const idleCoord = new PlayCoordinator({sessionId: 'sess-idle', now: () => 0});
  const idleHub = new InputHub({storage, coordinator: idleCoord, idFactory: () => `y${++id}`});
  const carol = idleHub.profilesFor('carol');
  assert.equal(carol.add('Carol Pad', {mode: 'gamepad'}).ok, true);
  assert.equal(idleHub.selectProfile('carol', 0).ok, true);
  // Валидация идентификатора участника.
  assert.equal(hub.profilesFor('__proto__'), null);
  assert.equal(hub.selectProfile('constructor', 0).code, 'INVALID_ARGUMENT');

  // describe / device health без активной сессии; сырые ключи не попадают в события/описание.
  const attached = hub.attachDevice({key: 'raw-serial-PAD-0001', kind: 'gamepad'});
  assert.equal(attached.ok, true);
  assert.equal(attached.capture, true);
  const kb = hub.attachDevice({key: 'raw-serial-KBM-0002', kind: 'keyboard-mouse'});
  assert.equal(kb.ok, true);
  const virt = hub.attachDevice({key: 'HIDMAESTRO-VIRTUAL-PAD-77', kind: 'gamepad', origin: 'hidmaestro', virtual: true});
  assert.equal(virt.ok, true);
  assert.equal(virt.capture, false);
  assert.equal(virt.device.virtual, true);
  assert.equal(virt.device.selectable, false);
  const described = hub.describe('alice');
  assert.equal(described.ok, true);
  assert.equal(described.devices.length, 3);
  assert.equal(described.outputs, 1);
  assert.equal(described.captureCandidates.length, 2);
  assert.equal(described.backend, null);
  assert.equal(described.session, null);
  assert.equal(described.profiles.participantId, 'alice');
  assert.equal(described.profiles.count, 3);
  assert.deepEqual(described.profiles.names, ['', 'RPG', 'Shooter']);
  const describedText = JSON.stringify(described);
  assert.equal(describedText.includes('raw-serial-PAD-0001'), false);
  assert.equal(describedText.includes('raw-serial-KBM-0002'), false);
  assert.equal(describedText.includes('HIDMAESTRO-VIRTUAL-PAD-77'), false);
  const health = hub.deviceHealth(attached.device.deviceId);
  assert.equal(health.ok, true);
  assert.equal(health.healthy, true);
  assert.equal(health.selectable, true);
  assert.equal(health.virtual, false);
  assert.equal(hub.deviceHealth(virt.device.deviceId).selectable, false);
  assert.equal(hub.deviceHealth('dev-unknown').code, 'NOT_FOUND');
});

// --------------------------------- 5. hotplug + feedback loop + session keep

test('RP-02: hotplug add/remove, фильтр виртуальных output LINK/HIDMaestro, события без сырых ключей; hotplug не ломает слот/сессию', () => {
  const world = createWorld();
  const {hub, coordinator, backend} = world;
  startActive(world);
  // Выбор физического устройства до выдачи активного grant.
  const padAttached = hub.attachDevice({key: 'serial-SECRET-pad-9f3a', kind: 'gamepad'});
  assert.equal(padAttached.ok, true);
  assert.equal(hub.selectDevice('guest', padAttached.device.deviceId).ok, true);
  const localCapture = hub.requestCapture({participantId: 'guest', deviceId: padAttached.device.deviceId, mode: 'pad'});
  assert.equal(localCapture.ok, true);
  assert.equal(localCapture.coordinated, false);

  // Виртуальные output-устройства распознаются по флагу/origin/маркеру/реестру.
  const virtuals = [
    hub.attachDevice({key: 'HIDMAESTRO-VIRTUAL-PAD-77', kind: 'gamepad', origin: 'hidmaestro', virtual: true}),
    hub.attachDevice({key: 'CRAFTCODE LINK Virtual Gamepad', kind: 'gamepad'}),
  ];
  assert.equal(hub.registerVirtualOutput({key: 'link-virtual-pad-7'}).ok, true);
  virtuals.push(hub.attachDevice({key: 'link-virtual-pad-7', kind: 'gamepad'}));
  for (const attached of virtuals) {
    assert.equal(attached.ok, true);
    assert.equal(attached.capture, false);
    assert.equal(attached.device.virtual, true);
    assert.equal(attached.device.selectable, false);
  }
  assert.equal(hub.captureCandidates().length, 1);
  assert.equal(hub.captureCandidates()[0].deviceId, padAttached.device.deviceId);
  const hotplugEvents = world.hubEvents.filter(event => event.type === 'device.hotplug');
  assert.ok(hotplugEvents.some(event => event.action === 'added' && event.virtual === true && event.ignored === true && event.reason === 'TARGET_INVALID'));
  // Попытка выбрать/захватить виртуальное устройство блокируется.
  for (const attached of virtuals) {
    const blockedSelect = hub.selectDevice('guest', attached.device.deviceId);
    assert.equal(blockedSelect.ok, false);
    assert.equal(blockedSelect.code, 'CONFLICT');
    assert.equal(blockedSelect.detail, 'CAPTURE_LOOP');
    const blockedCapture = hub.requestCapture({participantId: 'guest', deviceId: attached.device.deviceId, mode: 'pad'});
    assert.equal(blockedCapture.ok, false);
    assert.equal(blockedCapture.detail, 'CAPTURE_LOOP');
  }
  const blockedEvents = world.hubEvents.filter(event => event.type === 'capture.blocked');
  assert.ok(blockedEvents.length >= 6);
  assert.ok(blockedEvents.every(event => event.detail === 'CAPTURE_LOOP' && event.reason === 'TARGET_INVALID'));
  assert.equal(hub.selectedDeviceId('guest'), padAttached.device.deviceId, 'блокировка не меняет выбранное устройство');

  // Выдаём активный grant; виртуальные устройства не ломают сессию.
  const grant = grantFor(world, {mode: 'pad', slot: 1});
  assert.equal(coordinator.grants.get(grant.grantId).state, 'Active');
  // Virtual output, совпадающий с backendHandle/identityKey собственного
  // логического устройства, тоже игнорируется (feedback loop).
  const logical = coordinator.devices.list()[0];
  const ownOutput = hub.attachDevice({key: logical.backendHandle, kind: 'gamepad'});
  assert.equal(ownOutput.ok, true);
  assert.equal(ownOutput.device.virtual, true);
  assert.equal(ownOutput.device.selectable, false);
  // Посторонний hotplug не влияет на слот/сессию/grant.
  const other = hub.attachDevice({key: 'other-physical-pad', kind: 'gamepad'});
  assert.equal(other.ok, true);
  const otherDetach = hub.detachDevice(other.device.deviceId);
  assert.equal(otherDetach.ok, true);
  assert.equal(otherDetach.wasSelected, false);
  assert.equal(otherDetach.neutralized, false);
  assert.equal(coordinator.grants.get(grant.grantId).state, 'Active');
  assert.equal(coordinator.devices.list()[0].state, 'ConnectedActive');
  assert.equal(coordinator.session.lifecycle, 'Active');
  assert.equal(coordinator.slots.ownerOf(1), 'guest');

  // Извлечение выбранного физического устройства: grant → Paused, устройство
  // нейтрализовано (не destroy), слот/сессия сохранены, identity сохранена.
  const beforeDevice = coordinator.devices.list()[0];
  const detached = hub.detachDevice(padAttached.device.deviceId);
  assert.equal(detached.ok, true);
  assert.equal(detached.wasSelected, true);
  assert.equal(detached.neutralized, true);
  assert.equal(detached.grantPaused, 1);
  assert.equal(detached.sessionIntact, true);
  const pausedGrant = coordinator.grants.get(grant.grantId);
  assert.equal(pausedGrant.state, 'Paused');
  assert.equal(pausedGrant.generation, grant.generation);
  assert.equal(pausedGrant.round, 1);
  assert.equal(pausedGrant.pauseReason, 'INPUT_DEVICE_DISCONNECTED');
  const neutralDevice = coordinator.devices.list()[0];
  assert.equal(neutralDevice.state, 'ConnectedNeutral');
  assert.equal(neutralDevice.deviceId, beforeDevice.deviceId);
  assert.equal(neutralDevice.identityKey, beforeDevice.identityKey);
  assert.equal(neutralDevice.backendHandle, beforeDevice.backendHandle);
  assert.equal(neutralDevice.xinputIndex, beforeDevice.xinputIndex);
  assert.equal(coordinator.session.lifecycle, 'Active');
  assert.equal(coordinator.slots.ownerOf(1), 'guest');
  assert.equal(coordinator.slots.hasPermission(1, 'pad'), true);
  assert.equal(backend.stats.created, 1);
  assert.equal(backend.stats.destroyed, 0);
  assert.equal(hub.selectedDeviceId('guest'), null);
  const removeEvent = world.hubEvents.findLast(event => event.type === 'device.hotplug' && event.action === 'removed');
  assert.equal(removeEvent.wasSelected, true);
  assert.equal(removeEvent.neutralized, true);
  assert.equal(removeEvent.grantPaused, 1);
  assert.equal(removeEvent.reason, 'INPUT_DEVICE_DISCONNECTED');

  // Повторное подключение того же устройства переиспользует opaque deviceId.
  const reattached = hub.attachDevice({key: 'serial-SECRET-pad-9f3a', kind: 'gamepad'});
  assert.equal(reattached.ok, true);
  assert.equal(reattached.reattached, true);
  assert.equal(reattached.device.deviceId, padAttached.device.deviceId);
  assert.equal(hub.selectedDeviceId('guest'), padAttached.device.deviceId);
  assert.equal(coordinator.grants.get(grant.grantId).state, 'Paused', 'нет автоматического resume без действия');
  // Явный resume возобновляет тот же grant/устройство (round 1).
  const resumed = hub.resumeInput({participantId: 'guest', grantId: grant.grantId, generation: grant.generation, round: 1});
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(coordinator.grants.get(grant.grantId).state, 'Active');
  assert.equal(coordinator.devices.list()[0].state, 'ConnectedActive');
  assert.equal(coordinator.devices.list()[0].deviceId, beforeDevice.deviceId);
  assert.equal(backend.stats.created, 1);
  assert.equal(backend.stats.destroyed, 0);
  // Старый round 0 после pause/resume отвергается, новый round 1 применяется.
  const staleRound = applyInput(world, grant, {round: 0, seq: 2, report: padSnapshot()});
  assert.equal(staleRound.ok, false);
  assert.equal(staleRound.code, 'STALE_GENERATION');
  assert.equal(staleRound.detail, 'ROUND');
  assert.equal(applyInput(world, grant, {round: 1, seq: 2, report: padSnapshot()}).ok, true);

  // Ни одно событие не содержит сырых ключей/серийников.
  const allEvents = JSON.stringify([...world.events, ...world.hubEvents]);
  for (const secret of ['serial-SECRET-pad-9f3a', 'HIDMAESTRO-VIRTUAL-PAD-77', 'CRAFTCODE LINK Virtual Gamepad', 'link-virtual-pad-7', 'other-physical-pad', 'raw-serial']) {
    assert.equal(allEvents.includes(secret), false, `leaked ${secret}`);
  }
});

test('RP-02: PlayCoordinator: validateSnapshot/neutralSnapshot/applySnapshot — полный снимок валидируется до применения', () => {
  const world = createWorld();
  startActive(world);
  const grant = grantFor(world, {mode: 'pad', slot: 1});
  assert.deepEqual(world.coordinator.neutralSnapshot('pad'), neutralSnapshot('pad'));
  assert.equal(world.coordinator.neutralSnapshot('unknown'), null);
  assert.equal(world.coordinator.validateSnapshot('pad', neutralSnapshot('pad')).ok, true);
  assert.equal(world.coordinator.validateSnapshot('pad', {type: 'pad'}).ok, false);
  const report = padSnapshot();
  const applied = world.coordinator.applySnapshot({
    participantId: 'guest', epoch: 1, grantId: grant.grantId, generation: grant.generation,
    round: 0, seq: 1, snapshot: report,
  });
  assert.equal(applied.ok, true, JSON.stringify(applied));
  assert.equal(world.backend.stats.applied, 1);
  assert.deepEqual(world.backend.device(world.coordinator.devices.list()[0].backendHandle).lastReport, report);
  const statsBefore = {...world.backend.stats};
  const invalid = world.coordinator.applySnapshot({
    participantId: 'guest', epoch: 1, grantId: grant.grantId, generation: grant.generation,
    round: 0, seq: 2, snapshot: {...report, axes: [9, 0, 0, 0]},
  });
  assert.equal(invalid.ok, false);
  assert.equal(invalid.code, 'INVALID_ARGUMENT');
  assert.equal(invalid.detail, 'SNAPSHOT');
  assert.deepEqual(world.backend.stats, statsBefore);
  const stale = world.coordinator.applySnapshot({
    participantId: 'guest', epoch: 1, grantId: grant.grantId, generation: grant.generation,
    round: 3, seq: 2, snapshot: report,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_GENERATION');
  assert.equal(world.coordinator.grants.get(grant.grantId).lastSeq, 1);
});

// --------------------------- 6. active same-type switch & stale/revoked

test('RP-02: смена профиля same-type в активной сессии — neutralize → полный snapshot → active; identity сохраняется, created=1, destroy=0', () => {
  const world = createWorld();
  const {hub, coordinator, backend} = world;
  startActive(world);
  const pad = hub.attachDevice({key: 'physical-pad-A', kind: 'gamepad'});
  assert.equal(hub.selectDevice('guest', pad.device.deviceId).ok, true);
  const guest = hub.profilesFor('guest');
  const alt = guest.add('Alt pad', {mode: 'gamepad', deviceProfile: 'xbox-360-alt', sensitivity: 1.25});
  assert.equal(alt.ok, true);
  assert.equal(hub.selectProfile('guest', 0).ok, true);
  const grant = grantFor(world, {mode: 'pad', slot: 1});
  const initial = neutralSnapshot('pad');
  initial.buttons[2] = 1;
  assert.equal(applyInput(world, grant, {seq: 1, report: initial}).ok, true);
  const beforeDevice = coordinator.devices.list()[0];
  assert.equal(beforeDevice.profile, 'xbox-360-wired');
  assert.equal(backend.stats.created, 1);
  assert.equal(backend.stats.destroyed, 0);
  const beforeEvents = world.events.length;
  const fullSnapshot = padSnapshot();
  fullSnapshot.buttons[3] = 1;
  fullSnapshot.triggers = [0.5, 1];
  fullSnapshot.axes = [-0.5, 0.25, 0, 0.75];
  const switched = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: fullSnapshot, seq: 2, reason: 'TARGET_CHANGED',
  });
  assert.equal(switched.ok, true, JSON.stringify(switched));
  assert.equal(switched.sameType, true);
  assert.equal(switched.rebuilt, false);
  assert.equal(switched.grant.grantId, grant.grantId);
  assert.equal(switched.grant.generation, grant.generation);
  assert.equal(switched.grant.state, 'Active');
  assert.equal(switched.grant.round, 0);
  assert.equal(switched.grant.lastSeq, 2);
  assert.equal(switched.grant.leaseDeadline, world.clock.now() + 500);
  assert.equal(switched.device.deviceId, beforeDevice.deviceId);
  assert.equal(switched.device.identityKey, beforeDevice.identityKey);
  assert.equal(switched.device.backendHandle, beforeDevice.backendHandle);
  assert.equal(switched.device.xinputIndex, beforeDevice.xinputIndex);
  assert.equal(switched.device.profile, 'xbox-360-alt');
  assert.equal(switched.device.state, 'ConnectedActive');
  assert.equal(backend.stats.created, 1);
  assert.equal(backend.stats.destroyed, 0);
  assert.equal(backend.stats.neutralized, 1);
  assert.equal(backend.stats.applied, 2);
  assert.equal(backend.stats.armed, 2);
  const backendDevice = backend.device(beforeDevice.backendHandle);
  assert.equal(backendDevice.profile, 'xbox-360-alt');
  assert.deepEqual(backendDevice.lastReport, fullSnapshot, 'полный снимок заменяет состояние, а не дельту');
  assert.equal(coordinator.session.lifecycle, 'Active');
  assert.equal(coordinator.slots.ownerOf(1), 'guest');
  assert.deepEqual(coordinator.slots.get(1).permissions, {pad: true, keyboard: false, mouse: false});
  assert.equal(hub.profilesFor('guest').index, 1);
  assert.equal(hub.profilesFor('guest').value.id, alt.profile.id);
  // Порядок событий: neutralized → profile.changed → activated → applied.
  const slice = world.events.slice(beforeEvents);
  const types = slice.map(event => event.type);
  const iNeutral = types.indexOf('device.neutralized');
  const iChanged = types.indexOf('device.profile.changed');
  const iActivated = types.indexOf('device.activated');
  const iApplied = types.indexOf('input.profile.applied');
  assert.ok(iNeutral >= 0 && iChanged > iNeutral && iActivated > iChanged && iApplied > iActivated, types.join(','));
  const appliedEvent = slice[iApplied];
  assert.equal(appliedEvent.sameType, true);
  assert.equal(appliedEvent.rebuilt, false);
  assert.equal(appliedEvent.fromProfile, 'xbox-360-wired');
  assert.equal(appliedEvent.toProfile, 'xbox-360-alt');
  assert.equal(appliedEvent.reason, 'TARGET_CHANGED');
  assert.equal(JSON.stringify(slice).includes('"buttons"'), false, 'события не содержат сырой снимок');
  const hubSwitched = world.hubEvents.findLast(event => event.type === 'profile.switched');
  assert.equal(hubSwitched.sameType, true);
  assert.equal(hubSwitched.rebuilt, false);
  assert.equal(hubSwitched.neutralized, true);
  assert.equal(hubSwitched.snapshotApplied, true);
  assert.equal(hubSwitched.applied, true);
  assert.equal(hubSwitched.profileId, alt.profile.id);
  assert.equal(hubSwitched.deviceId, beforeDevice.deviceId);
  assert.equal(hubSwitched.reason, 'TARGET_CHANGED');
  // Старый seq отвергается, новый применяется на том же grant/identity.
  assert.equal(applyInput(world, grant, {seq: 2, report: initial}).code, 'SEQUENCE_ERROR');
  assert.equal(applyInput(world, grant, {seq: 3, report: padSnapshot()}).ok, true);
});

test('RP-02: stale/revoked/paused/invalid/unsupported grant и профиль отвергаются без применения (neutralize/selection не меняются)', () => {
  const world = createWorld();
  const {hub, coordinator, backend} = world;
  startActive(world);
  const guest = hub.profilesFor('guest');
  const alt = guest.add('Alt pad', {mode: 'gamepad', deviceProfile: 'xbox-360-alt'});
  const badProfile = guest.add('Unknown backend', {mode: 'gamepad', deviceProfile: 'not-a-real-profile'});
  assert.equal(alt.ok && badProfile.ok, true);
  assert.equal(hub.selectProfile('guest', 0).ok, true);
  const grant = grantFor(world, {mode: 'pad', slot: 1});
  assert.equal(applyInput(world, grant, {seq: 1, report: padSnapshot()}).ok, true);
  const deviceBefore = coordinator.devices.list()[0];
  const statsBefore = {...backend.stats};
  const hubEventsBefore = world.hubEvents.length;

  // Невалидный снимок (не полный) — отказ до нейтрализации.
  const badSnapshot = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: {type: 'pad', buttons: [0]}, seq: 2,
  });
  assert.equal(badSnapshot.ok, false);
  assert.equal(badSnapshot.code, 'INVALID_ARGUMENT');
  assert.deepEqual(backend.stats, statsBefore);
  assert.equal(coordinator.devices.list()[0].state, 'ConnectedActive');
  assert.equal(coordinator.devices.list()[0].profile, 'xbox-360-wired');
  assert.equal(hub.profilesFor('guest').index, 0);
  const rejectedEvent = world.hubEvents.slice(hubEventsBefore).find(event => event.type === 'profile.rejected');
  assert.equal(rejectedEvent.code, 'INVALID_ARGUMENT');
  assert.equal(rejectedEvent.profileId, alt.profile.id);

  // Неподдерживаемый backend-профиль.
  const unsupported = hub.switchProfile({
    participantId: 'guest', profile: badProfile.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: neutralSnapshot('pad'), seq: 2,
  });
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.code, 'UNSUPPORTED');
  assert.equal(unsupported.reason, 'DEVICE_PROFILE_UNSUPPORTED');
  assert.deepEqual(backend.stats, statsBefore);
  assert.equal(hub.profilesFor('guest').index, 0);

  // Чужой участник / неверный round / поколение / sequence.
  const wrongParticipant = coordinator.switchProfile({
    participantId: 'host', grantId: grant.grantId, generation: grant.generation,
    round: 0, profile: 'xbox-360-alt', snapshot: neutralSnapshot('pad'), seq: 2,
  });
  assert.equal(wrongParticipant.ok, false);
  assert.equal(wrongParticipant.code, 'NOT_AUTHORIZED');
  const wrongRound = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 1, snapshot: neutralSnapshot('pad'), seq: 2,
  });
  assert.equal(wrongRound.ok, false);
  assert.equal(wrongRound.code, 'STALE_GENERATION');
  assert.equal(wrongRound.detail, 'ROUND');
  const wrongGeneration = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: grant.grantId,
    generation: grant.generation + 5, round: 0, snapshot: neutralSnapshot('pad'), seq: 2,
  });
  assert.equal(wrongGeneration.ok, false);
  assert.equal(wrongGeneration.code, 'STALE_GENERATION');
  const wrongSeq = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: neutralSnapshot('pad'), seq: 1,
  });
  assert.equal(wrongSeq.ok, false);
  assert.equal(wrongSeq.code, 'SEQUENCE_ERROR');
  assert.deepEqual(backend.stats, statsBefore);
  assert.equal(coordinator.devices.list()[0].deviceId, deviceBefore.deviceId);
  assert.equal(coordinator.devices.list()[0].state, 'ConnectedActive');
  assert.equal(coordinator.devices.list()[0].profile, 'xbox-360-wired');
  assert.equal(hub.profilesFor('guest').index, 0);

  // Paused grant — смена профиля отвергается без мутации.
  const paused = coordinator.pauseGrant({grantId: grant.grantId, generation: grant.generation, actorId: 'host', reason: 'VIDEO_UNAVAILABLE'});
  assert.equal(paused.ok, true);
  const statsPaused = {...backend.stats};
  const onPaused = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: paused.grant.round, snapshot: neutralSnapshot('pad'), seq: 2,
  });
  assert.equal(onPaused.ok, false);
  assert.equal(onPaused.code, 'INVALID_STATE');
  assert.equal(onPaused.detail, 'Paused');
  assert.deepEqual(backend.stats, statsPaused);
  assert.equal(coordinator.devices.list()[0].state, 'ConnectedNeutral');

  // Отозванный grant: смена профиля отвергается без применения.
  const resumed = coordinator.resumeGrant({participantId: 'guest', grantId: grant.grantId, generation: grant.generation, round: paused.grant.round});
  assert.equal(resumed.ok, true);
  const revoked = coordinator.revokeGrant({grantId: grant.grantId, generation: grant.generation, actorId: 'host', reason: 'USER_REVOKE'});
  assert.equal(revoked.ok, true);
  const statsAfterRevoke = {...backend.stats};
  const eventCountAfterRevoke = world.events.length;
  const onRevoked = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: padSnapshot(), seq: 10,
  });
  assert.equal(onRevoked.ok, false);
  assert.equal(onRevoked.code, 'STALE_GENERATION');
  assert.deepEqual(backend.stats, statsAfterRevoke);
  assert.equal(world.events.length, eventCountAfterRevoke);
  assert.equal(coordinator.devices.list()[0].state, 'ConnectedNeutral');
  assert.equal(coordinator.devices.list()[0].profile, 'xbox-360-wired');
  assert.equal(hub.profilesFor('guest').index, 0);
  const rejectRevoked = world.hubEvents.findLast(event => event.type === 'profile.rejected');
  assert.equal(rejectRevoked.code, 'STALE_GENERATION');

  // Новая выдача (generation 2) — старый grant/generation всё ещё отвергается.
  const regrant = grantFor(world, {mode: 'pad', slot: 1});
  assert.ok(regrant.generation > grant.generation);
  const statsAfterRegrant = {...backend.stats};
  const staleGrant = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: padSnapshot(), seq: 1,
  });
  assert.equal(staleGrant.ok, false);
  assert.equal(staleGrant.code, 'STALE_GENERATION');
  assert.deepEqual(backend.stats, statsAfterRegrant);
  assert.equal(hub.profilesFor('guest').index, 0);
  // Актуальный grant работает и сохраняет identity.
  const okSwitch = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: regrant.grantId,
    generation: regrant.generation, round: 0, snapshot: padSnapshot(), seq: 1,
  });
  assert.equal(okSwitch.ok, true, JSON.stringify(okSwitch));
  assert.equal(okSwitch.sameType, true);
  assert.equal(okSwitch.device.deviceId, deviceBefore.deviceId);
  assert.equal(backend.stats.created, 1);
  assert.equal(backend.stats.destroyed, 0);
});

test('RP-02: смена физического устройства same-type через switchDevice сохраняет identity; несовместимый/виртуальный device отвергаются', () => {
  const world = createWorld();
  const {hub, coordinator, backend} = world;
  startActive(world);
  const padA = hub.attachDevice({key: 'physical-pad-A', kind: 'gamepad'});
  const padB = hub.attachDevice({key: 'physical-pad-B', kind: 'gamepad'});
  const kbm = hub.attachDevice({key: 'physical-kbm-A', kind: 'keyboard-mouse'});
  const virtual = hub.attachDevice({key: 'link-virtual-pad', kind: 'gamepad', virtual: true});
  assert.equal(hub.selectDevice('guest', padA.device.deviceId).ok, true);
  const guest = hub.profilesFor('guest');
  assert.equal(guest.add('Default pad', {mode: 'gamepad'}).ok, true);
  assert.equal(hub.selectProfile('guest', 0).ok, true);
  const grant = grantFor(world, {mode: 'pad', slot: 1});
  assert.equal(applyInput(world, grant, {seq: 1, report: padSnapshot()}).ok, true);
  const deviceBefore = coordinator.devices.list()[0];
  const statsBefore = {...backend.stats};

  const switched = hub.switchDevice({
    participantId: 'guest', device: padB.device.deviceId, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: padSnapshot(), seq: 2,
  });
  assert.equal(switched.ok, true, JSON.stringify(switched));
  assert.equal(switched.sameType, true);
  assert.equal(switched.rebuilt, false);
  assert.equal(switched.device.deviceId, deviceBefore.deviceId);
  assert.equal(switched.device.identityKey, deviceBefore.identityKey);
  assert.equal(hub.selectedDeviceId('guest'), padB.device.deviceId);
  assert.equal(backend.stats.created, statsBefore.created);
  assert.equal(backend.stats.destroyed, 0);
  assert.equal(coordinator.grants.get(grant.grantId).state, 'Active');
  assert.equal(coordinator.session.lifecycle, 'Active');

  // Виртуальное устройство — capture loop, без мутации.
  const statsAfterSwitch = {...backend.stats};
  const toVirtual = hub.switchDevice({
    participantId: 'guest', device: virtual.device.deviceId, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: padSnapshot(), seq: 3,
  });
  assert.equal(toVirtual.ok, false);
  assert.equal(toVirtual.code, 'CONFLICT');
  assert.equal(toVirtual.detail, 'CAPTURE_LOOP');
  assert.deepEqual(backend.stats, statsAfterSwitch);
  assert.equal(hub.selectedDeviceId('guest'), padB.device.deviceId);
  assert.ok(world.hubEvents.some(event => event.type === 'capture.blocked' && event.detail === 'CAPTURE_LOOP'));

  // Несовместимый тип физического устройства с профилем (gamepad-профиль + kb/mouse).
  const mismatch = hub.switchDevice({
    participantId: 'guest', device: kbm.device.deviceId, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: padSnapshot(), seq: 3,
  });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.code, 'INVALID_ARGUMENT');
  assert.equal(mismatch.detail, 'DEVICE_PROFILE_MISMATCH');
  assert.deepEqual(backend.stats, statsAfterSwitch);
  assert.equal(hub.selectedDeviceId('guest'), padB.device.deviceId);
});

// ---------------------------------- 7. type change pad <-> keyboard/mouse

test('RP-02: type change pad→keyboard/mouse — явный neutralize + rebuild (destroy/recreate), новый grant, слот/сессия сохранены', () => {
  const world = createWorld();
  const {hub, coordinator, backend} = world;
  startActive(world);
  const pad = hub.attachDevice({key: 'physical-pad-A', kind: 'gamepad'});
  const kbm = hub.attachDevice({key: 'physical-kbm-A', kind: 'keyboard-mouse'});
  assert.equal(hub.selectDevice('guest', pad.device.deviceId).ok, true);
  const guest = hub.profilesFor('guest');
  const direct = guest.add('Direct KB/M', {mode: 'direct', direct: {mouseEnabled: true, mouseSensitivity: 1.5}});
  assert.equal(direct.ok, true);
  assert.equal(hub.selectProfile('guest', 0).ok, true);
  const grant = grantFor(world, {mode: 'pad', slot: 1});
  assert.equal(applyInput(world, grant, {seq: 1, report: padSnapshot()}).ok, true);
  const oldDevice = coordinator.devices.list()[0];
  assert.equal(oldDevice.type, 'pad');
  assert.equal(oldDevice.xinputIndex, 1);
  const kbSnapshot = {type: 'keyboard', keys: ['KeyW', 'Space'], modifiers: 0};
  const statsBefore = {...backend.stats};

  // До любой мутации: не хост / невалидный снимок / stale generation.
  const noHost = hub.switchProfile({
    participantId: 'guest', profile: direct.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: kbSnapshot, seq: 2,
  });
  assert.equal(noHost.ok, false);
  assert.equal(noHost.code, 'NOT_AUTHORIZED');
  assert.equal(noHost.detail, 'HOST');
  const badSnapshot = hub.switchProfile({
    participantId: 'guest', profile: direct.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: padSnapshot(), seq: 2, actorId: 'host',
  });
  assert.equal(badSnapshot.ok, false);
  assert.equal(badSnapshot.code, 'INVALID_ARGUMENT');
  const stale = hub.switchProfile({
    participantId: 'guest', profile: direct.profile.id, grantId: grant.grantId,
    generation: grant.generation + 1, round: 0, snapshot: kbSnapshot, seq: 2, actorId: 'host',
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, 'STALE_GENERATION');
  assert.deepEqual(backend.stats, statsBefore);
  assert.equal(coordinator.devices.list()[0].deviceId, oldDevice.deviceId);
  assert.equal(coordinator.devices.list()[0].state, 'ConnectedActive');
  assert.equal(coordinator.devices.list()[0].type, 'pad');
  assert.equal(hub.profilesFor('guest').index, 0);

  // Успешный type change: neutralize → destroy(TYPE_CHANGED) → create → new grant → snapshot.
  const switched = hub.switchProfile({
    participantId: 'guest', profile: direct.profile.id, device: kbm.device.deviceId,
    grantId: grant.grantId, generation: grant.generation, round: 0,
    snapshot: kbSnapshot, seq: 2, actorId: 'host', reason: 'TARGET_CHANGED',
  });
  assert.equal(switched.ok, true, JSON.stringify(switched));
  assert.equal(switched.sameType, false);
  assert.equal(switched.rebuilt, true);
  assert.notEqual(switched.device.deviceId, oldDevice.deviceId);
  assert.notEqual(switched.device.identityKey, oldDevice.identityKey);
  assert.equal(switched.device.type, 'keyboard');
  assert.equal(switched.device.profile, 'keychron-q6');
  assert.equal(switched.device.state, 'ConnectedActive');
  assert.equal(switched.device.xinputIndex, null);
  assert.equal(switched.previous.type, 'pad');
  assert.equal(switched.previous.deviceId, oldDevice.deviceId);
  assert.equal(backend.stats.created, 2);
  assert.equal(backend.stats.destroyed, 1);
  assert.equal(backend.stats.applied, 2);
  // Старый XInput-индекс освобождён (physical XInput 0 остаётся).
  assert.equal(backend.freeXInput().includes(oldDevice.xinputIndex), true);
  assert.equal(switched.grant.grantId !== grant.grantId, true);
  assert.ok(switched.grant.generation > grant.generation);
  assert.equal(switched.grant.mode, 'keyboard');
  assert.equal(switched.grant.state, 'Active');
  assert.equal(switched.grant.round, 0);
  assert.equal(switched.grant.lastSeq, 2);
  assert.equal(coordinator.session.lifecycle, 'Active');
  assert.equal(coordinator.slots.ownerOf(1), 'guest');
  assert.deepEqual(coordinator.slots.get(1).permissions, {pad: false, keyboard: true, mouse: false});
  assert.equal(coordinator.slots.ownerOf(1), 'guest');
  assert.equal(hub.profilesFor('guest').index, 1);
  assert.equal(hub.selectedDeviceId('guest'), kbm.device.deviceId);
  // Backend получил полный keyboard-снимок нового устройства.
  const newBackendDevice = backend.device(switched.device.backendHandle);
  assert.deepEqual(newBackendDevice.lastReport, kbSnapshot);
  // События rebuild: destroyed(TYPE_CHANGED) → created → input.device.rebuilt.
  const rebuiltEvent = world.events.findLast(event => event.type === 'input.device.rebuilt');
  assert.equal(rebuiltEvent.rebuilt, true);
  assert.equal(rebuiltEvent.fromDeviceId, oldDevice.deviceId);
  assert.equal(rebuiltEvent.toDeviceId, switched.device.deviceId);
  assert.equal(rebuiltEvent.fromType, 'pad');
  assert.equal(rebuiltEvent.toType, 'keyboard');
  assert.equal(rebuiltEvent.newGrantId, switched.grant.grantId);
  assert.equal(rebuiltEvent.reason, 'TARGET_CHANGED');
  assert.ok(world.events.some(event => event.type === 'device.destroyed' && event.deviceId === oldDevice.deviceId && event.reason === 'TARGET_CHANGED'));
  const hubSwitched = world.hubEvents.findLast(event => event.type === 'profile.switched');
  assert.equal(hubSwitched.sameType, false);
  assert.equal(hubSwitched.rebuilt, true);
  assert.equal(hubSwitched.typeChanged, true);
  assert.equal(hubSwitched.deviceType, 'keyboard');
  assert.equal(hubSwitched.mode, 'direct');
  assert.equal(hubSwitched.grantId, switched.grant.grantId);
  assert.equal(hubSwitched.generation, switched.grant.generation);
  assert.equal(hubSwitched.snapshotApplied, true);
  // Старый grant и старые пакеты отвергаются; новый grant принимает ввод.
  const oldPacket = applyInput(world, grant, {seq: 3, report: padSnapshot()});
  assert.equal(oldPacket.ok, false);
  assert.equal(oldPacket.code, 'STALE_GENERATION');
  assert.equal(coordinator.grants.get(grant.grantId), null);
  const nextReport = {type: 'keyboard', keys: ['KeyA'], modifiers: 2};
  assert.equal(applyInput(world, {grantId: switched.grant.grantId, generation: switched.grant.generation}, {seq: 3, report: nextReport}).ok, true);

  // Обратный type change keyboard → pad: снова новый deviceId/grant, XInput возвращён.
  const backSnapshot = neutralSnapshot('pad');
  backSnapshot.buttons[0] = 1;
  const back = hub.switchProfile({
    participantId: 'guest', profile: 0, device: pad.device.deviceId,
    grantId: switched.grant.grantId, generation: switched.grant.generation, round: 0,
    snapshot: backSnapshot, seq: 1, actorId: 'host',
  });
  assert.equal(back.ok, true, JSON.stringify(back));
  assert.equal(back.sameType, false);
  assert.equal(back.rebuilt, true);
  assert.equal(back.device.type, 'pad');
  assert.equal(back.device.profile, 'xbox-360-wired');
  assert.equal(back.device.xinputIndex, oldDevice.xinputIndex);
  assert.equal(backend.stats.created, 3);
  assert.equal(backend.stats.destroyed, 2);
  assert.equal(coordinator.session.lifecycle, 'Active');
  assert.equal(coordinator.slots.ownerOf(1), 'guest');
  assert.deepEqual(coordinator.slots.get(1).permissions, {pad: true, keyboard: false, mouse: false});
  assert.equal(coordinator.slots.get(1).grants.pad.grantId, back.grant.grantId);
  assert.equal(backend.freeXInput().includes(oldDevice.xinputIndex), false);
  assert.equal(applyInput(world, {grantId: back.grant.grantId, generation: back.grant.generation}, {seq: 2, report: backSnapshot}).ok, true);
});

// ------------------------ 8. capture policy / reserved hotkeys / Space

test('RP-02: клавиатура/мышь не захватываются без активного согласованного режима; capture loop; grant/permission проверяются', () => {
  // Без координатора: клавиатура/мышь заблокированы, gamepad preview разрешён.
  const standaloneEvents = [];
  const standalone = new InputHub({onEvent: event => standaloneEvents.push(event)});
  const kbm = standalone.attachDevice({key: 'phys-kbm-1', kind: 'keyboard-mouse'});
  const pad = standalone.attachDevice({key: 'phys-pad-1', kind: 'gamepad'});
  assert.equal(standalone.selectDevice('guest', kbm.device.deviceId).ok, true);
  assert.equal(standalone.selectDevice('paduser', pad.device.deviceId).ok, true);
  for (const mode of ['keyboard', 'mouse', 'keyboard-mouse']) {
    const blocked = standalone.requestCapture({participantId: 'guest', deviceId: kbm.device.deviceId, mode});
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'CONSENT_REQUIRED');
    assert.equal(blocked.detail, 'ACTIVE_GRANT_REQUIRED');
  }
  const padCapture = standalone.requestCapture({participantId: 'paduser', deviceId: pad.device.deviceId, mode: 'pad'});
  assert.equal(padCapture.ok, true);
  assert.equal(padCapture.coordinated, false);
  assert.equal(standaloneEvents.filter(event => event.type === 'capture.blocked').length, 3);
  assert.ok(standaloneEvents.filter(event => event.type === 'capture.blocked').every(event =>
    event.code === 'CONSENT_REQUIRED' && event.detail === 'ACTIVE_GRANT_REQUIRED' && event.mode));
  assert.equal(JSON.stringify(standaloneEvents).includes('phys-kbm-1'), false);

  // С координатором: активный согласованный grant + permission.
  const world = createWorld();
  const {hub, coordinator} = world;
  startActive(world);
  const device = hub.attachDevice({key: 'physical-kbm-A', kind: 'keyboard-mouse'});
  assert.equal(hub.selectDevice('guest', device.device.deviceId).ok, true);
  // Только pad grant — клавиатура/мышь всё ещё заблокированы.
  const padGrant = grantFor(world, {mode: 'pad', slot: 1});
  const noKeyboardGrant = hub.requestCapture({participantId: 'guest', deviceId: device.device.deviceId, mode: 'keyboard'});
  assert.equal(noKeyboardGrant.ok, false);
  assert.equal(noKeyboardGrant.code, 'CONSENT_REQUIRED');
  assert.equal(noKeyboardGrant.detail, 'ACTIVE_GRANT_REQUIRED');
  // Выдаём keyboard grant (тот же слот, отдельное право).
  const keyboardGrant = grantFor(world, {mode: 'keyboard', slot: 1});
  assert.equal(coordinator.slots.hasPermission(1, 'keyboard'), true);
  const kbCapture = hub.requestCapture({participantId: 'guest', deviceId: device.device.deviceId, mode: 'keyboard'});
  assert.equal(kbCapture.ok, true, JSON.stringify(kbCapture));
  assert.equal(kbCapture.coordinated, true);
  assert.equal(kbCapture.grants[0].grantId, keyboardGrant.grantId);
  const grantedEvent = world.hubEvents.findLast(event => event.type === 'capture.granted');
  assert.equal(grantedEvent.mode, 'keyboard');
  assert.equal(grantedEvent.grantId, keyboardGrant.grantId);
  assert.equal(grantedEvent.generation, keyboardGrant.generation);
  assert.equal(grantedEvent.slot, 1);
  // Пауза keyboard grant блокирует capture с причиной.
  const paused = coordinator.pauseGrant({grantId: keyboardGrant.grantId, generation: keyboardGrant.generation, actorId: 'host', reason: 'VIDEO_UNAVAILABLE'});
  assert.equal(paused.ok, true);
  const whilePaused = hub.requestCapture({participantId: 'guest', deviceId: device.device.deviceId, mode: 'keyboard'});
  assert.equal(whilePaused.ok, false);
  assert.equal(whilePaused.code, 'CONSENT_REQUIRED'); // активного grant нет (Paused)
  const pausedDeviceBlocked = world.hubEvents.findLast(event => event.type === 'capture.blocked');
  assert.equal(pausedDeviceBlocked.detail, 'ACTIVE_GRANT_REQUIRED');
  assert.equal(coordinator.resumeGrant({participantId: 'guest', grantId: keyboardGrant.grantId, generation: keyboardGrant.generation, round: paused.grant.round}).ok, true);

  // Отдельный mouse grant (K+M direct) + keyboard-mouse требует оба.
  const mouseGrant = grantFor(world, {mode: 'mouse', slot: 1});
  assert.equal(coordinator.slots.hasPermission(1, 'mouse'), true);
  const both = hub.requestCapture({participantId: 'guest', deviceId: device.device.deviceId, mode: 'keyboard-mouse'});
  assert.equal(both.ok, true, JSON.stringify(both));
  assert.equal(both.grants.length, 2);
  assert.equal(both.grants.some(item => item.grantId === keyboardGrant.grantId), true);
  assert.equal(both.grants.some(item => item.grantId === mouseGrant.grantId), true);
  const bothEvent = world.hubEvents.findLast(event => event.type === 'capture.granted');
  assert.equal(bothEvent.mode, 'keyboard-mouse');
  assert.equal(bothEvent.grants.length, 2);
  // Отзыв mouse grant → keyboard-mouse блокируется, keyboard остаётся доступен.
  assert.equal(coordinator.revokeGrant({grantId: mouseGrant.grantId, generation: mouseGrant.generation, actorId: 'host'}).ok, true);
  const missingMouse = hub.requestCapture({participantId: 'guest', deviceId: device.device.deviceId, mode: 'keyboard-mouse'});
  assert.equal(missingMouse.ok, false);
  assert.equal(missingMouse.detail, 'ACTIVE_GRANT_REQUIRED');
  assert.equal(hub.requestCapture({participantId: 'guest', deviceId: device.device.deviceId, mode: 'keyboard'}).ok, true, 'keyboard permission остаётся');
  // Виртуальное устройство: capture loop даже при активных grant.
  const virtual = hub.attachDevice({key: 'HIDMAESTRO-VIRTUAL-KBD', kind: 'keyboard-mouse', origin: 'hidmaestro', virtual: true});
  const loop = hub.requestCapture({participantId: 'guest', deviceId: virtual.device.deviceId, mode: 'keyboard'});
  assert.equal(loop.ok, false);
  assert.equal(loop.code, 'CONFLICT');
  assert.equal(loop.detail, 'CAPTURE_LOOP');
  assert.equal(loop.reason, 'TARGET_INVALID');
  assert.ok(padGrant.grantId.length > 0);
});

test('RP-02: Ctrl+Shift+F9 не попадает в игровой ввод и вызывает локальную нейтрализацию; Space — разрешённый ввод, не отзыв', () => {
  // Классификация событий.
  const emergency = filterKeyboardEvent({code: 'F9', ctrlKey: true, shiftKey: true, type: 'keydown'});
  assert.deepEqual(
    {blocked: emergency.blocked, emergency: emergency.emergency, game: emergency.game, action: emergency.action, reason: emergency.reason},
    {blocked: true, emergency: true, game: false, action: 'emergency_stop', reason: 'EMERGENCY_STOP'});
  assert.equal(filterKeyboardEvent({code: 'F9', ctrlKey: true, shiftKey: true, altKey: true}).emergency, true);
  for (const combo of [
    {code: 'KeyC', ctrlKey: true}, {code: 'Tab', altKey: true}, {code: 'KeyX', metaKey: true},
    {code: 'F9', ctrlKey: true}, {code: 'Escape'},
  ]) {
    const verdict = filterKeyboardEvent(combo);
    assert.equal(verdict.blocked, true, JSON.stringify(combo));
    assert.equal(verdict.emergency, false, JSON.stringify(combo));
    assert.equal(verdict.game, false, JSON.stringify(combo));
  }
  const space = filterKeyboardEvent({code: 'Space', type: 'keydown'});
  assert.deepEqual({blocked: space.blocked, emergency: space.emergency, game: space.game}, {blocked: false, emergency: false, game: true});
  assert.equal(filterKeyboardEvent({code: 'Space', shiftKey: true}).game, true);
  assert.equal(filterKeyboardEvent(null).game, false);
  assert.equal(filterKeyboardEvent(null).invalid, true);

  // Активная сессия: Space не отзывает grant/устройство.
  const world = createWorld();
  const {hub, coordinator, backend} = world;
  startActive(world);
  const pad = hub.attachDevice({key: 'physical-pad-A', kind: 'gamepad'});
  assert.equal(hub.selectDevice('guest', pad.device.deviceId).ok, true);
  const grant = grantFor(world, {mode: 'pad', slot: 1});
  assert.equal(applyInput(world, grant, {seq: 1, report: padSnapshot()}).ok, true);
  const statsBefore = {...backend.stats};
  const spaceResult = hub.handleKeyEvent('guest', {code: 'Space', type: 'keydown'});
  assert.equal(spaceResult.ok, true);
  assert.equal(spaceResult.blocked, false);
  assert.equal(spaceResult.game, true);
  assert.equal(spaceResult.emergency, false);
  assert.equal(coordinator.grants.get(grant.grantId).state, 'Active');
  assert.equal(coordinator.grants.get(grant.grantId).generation, grant.generation);
  assert.equal(coordinator.devices.list()[0].state, 'ConnectedActive');
  assert.equal(coordinator.session.lifecycle, 'Active');
  assert.deepEqual(backend.stats, statsBefore);
  assert.equal(world.hubEvents.some(event => event.type === 'hotkey.reserved'), false);
  const localShortcut = hub.handleKeyEvent('guest', {code: 'KeyC', ctrlKey: true, type: 'keydown'});
  assert.equal(localShortcut.blocked, true);
  assert.equal(localShortcut.game, false);
  assert.equal(localShortcut.localShortcut, true);
  assert.equal(coordinator.grants.get(grant.grantId).state, 'Active');

  // Ctrl+Shift+F9: блокируется, эмитит hotkey.reserved без сырых клавиш,
  // отзывает/нейтрализует ввод, но не уничтожает устройство и не закрывает сессию.
  const beforeReserved = world.hubEvents.length;
  const stop = hub.handleKeyEvent('guest', {code: 'F9', ctrlKey: true, shiftKey: true, type: 'keydown'});
  assert.equal(stop.ok, true);
  assert.equal(stop.blocked, true);
  assert.equal(stop.emergency, true);
  assert.equal(stop.game, false);
  assert.equal(stop.reason, 'EMERGENCY_STOP');
  assert.ok(stop.revokedCount >= 1);
  const reservedEvents = world.hubEvents.slice(beforeReserved).filter(event => event.type === 'hotkey.reserved');
  assert.equal(reservedEvents.length, 1);
  assert.equal(reservedEvents[0].action, 'emergency_stop');
  assert.equal(reservedEvents[0].blocked, true);
  assert.equal(reservedEvents[0].reason, 'EMERGENCY_STOP');
  const reservedText = JSON.stringify(reservedEvents);
  assert.equal(/F9|Control|Shift|ctrlKey|shiftKey/.test(reservedText), false);
  assert.equal(coordinator.grants.list().length, 0);
  assert.equal(coordinator.session.lifecycle, 'Active');
  assert.equal(coordinator.slots.ownerOf(1), null);
  assert.equal(coordinator.devices.list()[0].state, 'ConnectedNeutral');
  assert.equal(coordinator.devices.list()[0].deviceId, coordinator.devices.list()[0].deviceId);
  assert.equal(coordinator.devices.list().length, 1);
  assert.equal(backend.stats.destroyed, 0);
  // Повтор (repeat) не эмитит новое событие и ничего не меняет.
  const eventsAfterStop = world.hubEvents.length;
  const duplicate = hub.handleKeyEvent('guest', {code: 'F9', ctrlKey: true, shiftKey: true, type: 'keydown', repeat: true});
  assert.equal(duplicate.ok, true);
  assert.equal(duplicate.blocked, true);
  assert.equal(duplicate.repeated, true);
  assert.equal(world.hubEvents.length, eventsAfterStop);
});

// ------------------------------ 9. 50 циклов переключения без утечек

test('RP-02: 50 циклов переключения профиля и физического устройства (same-type) — без утечек/дублей, identity и сессия стабильны', () => {
  const world = createWorld();
  const {hub, coordinator, backend} = world;
  startActive(world);
  const padA = hub.attachDevice({key: 'physical-pad-A', kind: 'gamepad'});
  const padB = hub.attachDevice({key: 'physical-pad-B', kind: 'gamepad'});
  assert.equal(hub.selectDevice('guest', padA.device.deviceId).ok, true);
  const guest = hub.profilesFor('guest');
  const alt = guest.add('Alt pad', {mode: 'gamepad', deviceProfile: 'xbox-360-alt', sensitivity: 1.5});
  assert.equal(alt.ok, true);
  assert.equal(hub.selectProfile('guest', 0).ok, true);
  const grant = grantFor(world, {mode: 'pad', slot: 1});
  const initial = padSnapshot();
  assert.equal(applyInput(world, grant, {seq: 1, report: initial}).ok, true);
  const deviceBefore = coordinator.devices.list()[0];
  const seqs = new Set([1]);
  let seq = 1;
  for (let i = 0; i < 50; i++) {
    const profileRef = i % 2 === 0 ? alt.profile.id : 0;
    const profileSnapshot = padSnapshot();
    profileSnapshot.buttons[i % 16] = 1;
    const profileSwitch = hub.switchProfile({
      participantId: 'guest', profile: profileRef, grantId: grant.grantId,
      generation: grant.generation, round: 0, snapshot: profileSnapshot, seq: ++seq,
      reason: 'TARGET_CHANGED',
    });
    assert.equal(profileSwitch.ok, true, `profile cycle ${i}: ${JSON.stringify(profileSwitch)}`);
    assert.equal(profileSwitch.sameType, true);
    assert.equal(profileSwitch.device.deviceId, deviceBefore.deviceId);
    seqs.add(seq);
    const deviceRef = i % 2 === 0 ? padB.device.deviceId : padA.device.deviceId;
    const deviceSnapshot = padSnapshot();
    deviceSnapshot.buttons[(i + 1) % 16] = 1;
    const deviceSwitch = hub.switchDevice({
      participantId: 'guest', device: deviceRef, grantId: grant.grantId,
      generation: grant.generation, round: 0, snapshot: deviceSnapshot, seq: ++seq,
    });
    assert.equal(deviceSwitch.ok, true, `device cycle ${i}: ${JSON.stringify(deviceSwitch)}`);
    assert.equal(deviceSwitch.sameType, true);
    assert.equal(deviceSwitch.device.deviceId, deviceBefore.deviceId);
    assert.equal(hub.selectedDeviceId('guest'), deviceRef);
    seqs.add(seq);
    assert.equal(coordinator.devices.list().length, 1);
    assert.equal(coordinator.grants.list().length, 1);
    assert.equal(coordinator.slots.occupancy(), 1);
  }
  assert.equal(seqs.size, 101);
  assert.equal(backend.stats.created, 1);
  assert.equal(backend.stats.destroyed, 0);
  assert.equal(backend.stats.neutralized, 100);
  assert.equal(backend.stats.applied, 101);
  assert.equal(backend.stats.armed, 101);
  assert.equal(backend.stats.rejected, 0);
  const finalDevice = coordinator.devices.list()[0];
  assert.equal(finalDevice.deviceId, deviceBefore.deviceId);
  assert.equal(finalDevice.identityKey, deviceBefore.identityKey);
  assert.equal(finalDevice.state, 'ConnectedActive');
  assert.equal(finalDevice.profile, 'xbox-360-wired');
  assert.equal(finalDevice.xinputIndex, deviceBefore.xinputIndex);
  assert.equal(coordinator.session.lifecycle, 'Active');
  assert.equal(coordinator.session.hostEpoch, 1);
  assert.equal(coordinator.slots.ownerOf(1), 'guest');
  assert.deepEqual(coordinator.slots.get(1).permissions, {pad: true, keyboard: false, mouse: false});
  assert.equal(coordinator.slots.get(1).grants.pad.grantId, grant.grantId);
  assert.equal(coordinator.bindings.size, 1);
  const liveGrant = coordinator.grants.get(grant.grantId);
  assert.equal(liveGrant.state, 'Active');
  assert.equal(liveGrant.generation, grant.generation);
  assert.equal(liveGrant.lastSeq, seq);
  assert.equal(hub.profilesFor('guest').index, 0);
  assert.equal(hub.selectedDeviceId('guest'), padA.device.deviceId);
  const profileSwitched = world.hubEvents.filter(event => event.type === 'profile.switched' && event.applied === true);
  assert.equal(profileSwitched.length, 100);
  assert.equal(profileSwitched.every(event => event.neutralized === true && event.snapshotApplied === true), true);
  assert.equal(new Set(profileSwitched.map(event => event.seq)).size, 100);
  // Старые seq/round отвергаются, следующий seq применяется тем же устройством.
  assert.equal(applyInput(world, grant, {seq: 2, report: padSnapshot()}).code, 'SEQUENCE_ERROR');
  assert.equal(applyInput(world, grant, {seq: seq + 1, report: padSnapshot()}).ok, true);
  assert.equal(backend.stats.applied, 102);
});

// --------------------------------------- 10. hook safety & event hygiene

test('RP-02: падающий onEvent не ломает InputHub/координатор; события нормализованы без raw-полей', () => {
  const clock = new ManualClock(0);
  let n = 0;
  const backend = new MockDeviceBackend({physicalXInput: [0], profilesByType: DEFAULT_PROFILES_BY_TYPE});
  const coordinator = new PlayCoordinator({
    sessionId: 'sess-throw', now: () => clock.now(), idFactory: () => ++n, backend,
    onEvent: () => { throw new Error('hook'); },
  });
  const hub = new InputHub({coordinator, onEvent: () => { throw new Error('hub hook'); }, idFactory: () => `t${++n}`});
  assert.equal(coordinator.prepareSession({roomRef: 'room', hostId: 'host', participants: ['host', 'guest']}).ok, true);
  assert.equal(coordinator.activateSession({target: {id: 'game'}, consent: true}).ok, true);
  const attached = hub.attachDevice({key: 'raw-serial-xyz', kind: 'gamepad'});
  assert.equal(attached.ok, true);
  assert.equal(hub.selectDevice('guest', attached.device.deviceId).ok, true);
  const guest = hub.profilesFor('guest');
  const alt = guest.add('Alt', {mode: 'gamepad', deviceProfile: 'xbox-360-alt'});
  assert.equal(alt.ok, true);
  const grant = grantFor(worldLike({coordinator, host: 'host'}), {});
  assert.equal(applyInput({coordinator, host: 'host', guest: 'guest'}, grant, {seq: 1, report: padSnapshot()}).ok, true);
  const switched = hub.switchProfile({
    participantId: 'guest', profile: alt.profile.id, grantId: grant.grantId,
    generation: grant.generation, round: 0, snapshot: padSnapshot(), seq: 2,
  });
  assert.equal(switched.ok, true);
  assert.equal(hub.handleKeyEvent('guest', {code: 'Space', type: 'keydown'}).game, true);
  assert.equal(hub.handleKeyEvent('guest', {code: 'F9', ctrlKey: true, shiftKey: true}).emergency, true);
  assert.equal(hub.detachDevice(attached.device.deviceId).ok, true);

  // События другого прогона: нет сырых клавиш/координат/снимков/report.
  const world = createWorld();
  startActive(world);
  const pad = world.hub.attachDevice({key: 'physical-pad-secret', kind: 'gamepad'});
  assert.equal(world.hub.selectDevice('guest', pad.device.deviceId).ok, true);
  const profile = world.hub.profilesFor('guest').add('Remap', {mode: 'remap', keyboardToPad: {a: ['Space', 'KeyJ']}});
  const g = grantFor(world, {mode: 'pad', slot: 1});
  assert.equal(world.hub.switchProfile({
    participantId: 'guest', profile: profile.profile.id, grantId: g.grantId, generation: g.generation,
    round: 0, snapshot: padSnapshot(), seq: 1,
  }).ok, true);
  const all = JSON.stringify([...world.events, ...world.hubEvents]);
  for (const forbidden of ['physical-pad-secret', 'KeyJ', '"buttons"', '"axes"', '"keys"', '"report"', '"snapshot"', 'serial']) {
    assert.equal(all.includes(forbidden), false, `event payload leaked ${forbidden}`);
  }
  const allowedTypes = new Set([
    'session.transition', 'session.target.confirmed', 'slot.assigned', 'slot.released',
    'slot.permission.granted', 'slot.permission.revoked', 'grant.transition', 'device.transition',
    'device.created', 'device.activated', 'device.neutralized', 'device.profile.changed',
    'device.destroyed', 'device.selected', 'device.hotplug', 'capture.blocked', 'capture.granted',
    'hotkey.reserved', 'profile.switched', 'profile.updated', 'profile.rejected', 'input.profile.applied',
    'input.device.rebuilt', 'input.resumed',
  ]);
  for (const event of [...world.events, ...world.hubEvents]) {
    assert.ok(allowedTypes.has(event.type), `unexpected event type ${event.type}`);
    assert.equal(typeof event.at, 'number');
    if (event.reason !== undefined) {
      assert.ok(require('../src/diag/schema.cjs').REASON_SET.has(event.reason), `unnormalized reason ${event.reason}`);
    }
  }
});

// Вспомогательная обёртка для теста с падающим хуком (минимальный интерфейс).
function worldLike({coordinator, host}) {
  return {coordinator, host};
}
