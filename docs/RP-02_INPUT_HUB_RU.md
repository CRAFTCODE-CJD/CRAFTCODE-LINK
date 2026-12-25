# RP-02 — Input Hub, профили участников, hotplug/remap

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-02 (только этот этап; RP-03+ не начинали)  
**Дата:** 23.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, процесс **не elevated**  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Backend (решение владельца, не менялось):** HIDMaestro 2.4.2 (форк `third-party-sources/HIDMaestro/`); альтернативы не рассматривались и не подключались.  
**Связанные документы:** `docs/RP-01B_STATE_MACHINE_RU.md`, `docs/RP-01A_POC_RU.md`, `docs/RP-01A_DRIVER_SAFETY_RU.md`, `src/diag/schema.cjs`, handoff 01/04/11/13. Прошлые отчёты не переписывались.

> **Граница доказательств:** RP-02 выполнен как независимая детерминированная модель (L0/mock) без Electron, сети, ОС и драйверов. Реальные физические/виртуальные устройства не создавались, HIDMaestro не запускался. Все утверждения о миграции, hotplug, смене профиля/устройства и защите capture подтверждены unit-тестами; реальный runtime остаётся `NOT RUN / BLOCKED` (см. §8–9).

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Модель профилей v2, миграция `craftlink.controller.v1` без потери профилей/привязок, v1-зеркало и чтение обоих форматов | **PASS (L0)** | `src/play/input-profiles.cjs`; тесты миграции реальной фикстуры + чтение зеркала существующим `src/renderer/input-profiles.mjs` (dynamic import) |
| Обратная совместимость записи: правки старого renderer в v1 подхватываются, новые поля сохраняются | **PASS** | `MIRROR_STORAGE_KEY` + `#mergeLegacyV1`; тест `reconciled` |
| Нормализация/строгая валидация профилей: buttons, bindings, threshold, dead zones, radialDeadzone, sensitivity, keyboardToPad, direct, deviceProfile | **PASS** | `normalizeProfile`/`validateProfile`; безопасные пределы, prototype pollution, trigger constraint |
| Per-participant профили локально без приглашения/grant/сессии; CRUD вне grant | **PASS** | `ProfileStore`/`InputHub.profilesFor`/`selectProfile`; тесты alice/bob/carol + xmlns Idle |
| Dead zones/sensitivity/radial deadzone, gamepad remap, keyboard→virtual gamepad, keyboard/mouse direct | **PASS** | `transformStick`, `normalizeGamepad`, `keyboardToPadSnapshot`, `normalizeDirectInput`, `filterKeyboardEvent`; сверка с renderer `axes` |
| PlayCoordinator: `switchProfile` (same-type), `switchDevice` (type change), `applySnapshot`, `validateSnapshot`, `neutralSnapshot` | **PASS (L0/mock)** | `src/play/model/coordinator.cjs`; `src/play/model/snapshot.cjs` |
| Same-type смена в активной сессии: neutralize → полный валидированный snapshot → active; identity сохраняется (`created=1`, `destroyed=0`) | **PASS** | `tests/input-hub.test.cjs`; порядок событий `neutralized → profile.changed → activated → applied` |
| Type change pad↔keyboard/mouse: явный neutralize → destroy(`TYPE_CHANGED`) → create; новый grant; слот/сессия живы | **PASS** | Тест pad→keyboard→pad: `created=3, destroyed=2`, XInput-индекс освобождён/возвращён |
| Stale/revoked/paused/invalid/unsupported grant и профиль отвергаются без применения | **PASS** | `#liveGrantForSwitch` + валидация до мутации; тесты статистики backend/событий |
| Hotplug add/remove, фильтр виртуальных output LINK/HIDMaestro, hotplug не ломает слот/сессию | **PASS** | `attachDevice`/`detachDevice`/`selectDevice`/`requestCapture`; detach активного устройства → grant `Paused`, устройство `ConnectedNeutral`, слот/сессия сохранены; reattach → тот же opaque deviceId, ручной resume |
| Защита от feedback loop (capture loop) и запрет глобального захвата K/M без согласованного режима | **PASS** | Признаки virtual/origin/маркеры/реестр/собственные backendHandle; `requestCapture` требует Active grant + slot permission + выбранное физическое устройство |
| Reserved hotkeys (Ctrl+Shift+F9) исключены из игрового ввода и вызывают локальную нейтрализацию; Space — разрешённый ввод | **PASS** | `filterKeyboardEvent`, `handleKeyEvent`, `hotkey.reserved` без сырых клавиш, `stopAllInput('EMERGENCY_STOP')`; Space не меняет grant/устройство |
| 50 циклов смены профиля + физического устройства без утечек/дублей | **PASS** | 100 переключений: `created=1`, `destroyed=0`, `neutralized=100`, `applied=101`, `armed=101`, 1 grant/слот/устройство |
| Unit-тесты RP-02 | **PASS** | `node --test tests/input-hub.test.cjs`: **16 / 16 pass, 0 fail, 0 skip** |
| Профильные play/input/diagnostics/integrity тесты | **PASS** | 98 / 98 pass, 0 fail, 0 skip |
| Полный набор тестов | **PASS** | `tests 815, pass 812, fail 0, skipped 3, exit 0` (3 skip — существующие опциональные тесты, как в RP-01B) |
| Реальный HIDMaestro runtime, HM01–HM15/A01–A17, установка драйвера, подпись | **NOT RUN / BLOCKED** | Унаследовано от RP-01A/01B: нет согласия владельца на одноразовую ВМ/trust-store; драйверы не устанавливались |
| Интеграция в Electron main/IPC/UI и реальный захват устройств | **NOT RUN (вне RP-02)** | `session.cjs`/`ipc.cjs`/`renderer` не изменялись; подключение — RP-03/04/06 |

**Соблюдение ограничений:** процесс не elevated; драйверы/сертификаты/пакеты/службы не устанавливались; `package.json`, `package-lock.json`, `node_modules`, `third-party-sources/HIDMaestro`, `native/*` не изменялись; commit/push/публикаций не было; фоновые процессы не запускались и не оставлены; прошлые отчёты RP-00/RP-01A/RP-01B не переписывались.

---

## 1. Scope

**Сделано:**
- новая чистая модель профилей `src/play/input-profiles.cjs`: формат v2, миграция/зеркало v1, строгая валидация и нормализация, per-participant store, преобразования ввода (dead zones/sensitivity/radialDeadzone, gamepad remap, keyboard→virtual gamepad, keyboard/mouse direct, фильтр резервных хоткеев);
- новая модель полных снимков `src/play/model/snapshot.cjs` (pad/keyboard/mouse) + экспорт из `src/play/model/index.cjs`;
- расширение `PlayCoordinator`: `validateSnapshot`, `neutralSnapshot`, `applySnapshot`, `switchProfile`, `switchDevice`, внутренний `#liveGrantForSwitch`; нейтрализация/снимок/переактивация только при действующем grant/round/generation; тип-изменение через явный rebuild;
- новый `src/play/input-hub.cjs`: локальные профили всех участников, реестр физических устройств (opaque id), hotplug, фильтр виртуальных output-устройств, выбор устройства/профиля, capture policy, резервные хоткеи/Space, `describe`/`deviceHealth`, нормализованные события `onEvent`;
- устранён коллизионный баг `createEmitter` в `src/play/model/reasons.cjs` (payload-поле `type` перезаписывало имя события у `slot.permission.*`/`device.transition`; теперь имя события и `at` авторитетны, `deviceType` остаётся в payload);
- 16 unit-тестов в `tests/input-hub.test.cjs`;
- 3 новые записи в фиксированном инвентаре `src/install-integrity.cjs` (122 → 125; +`BUILD-INFO.json` = 126 ≤ 128);
- этот отчёт.

**Не делалось (осознанно):**
- не изменялись `src/play/session.cjs`, `ipc.cjs`, `device.cjs`, `protocol.cjs`, `src/main.cjs`, `src/preload.cjs`, renderer-модули (`input-*.mjs`, `play-*.mjs`), CSS, `src/diag/*`: новый Input Hub — параллельная основа, подключаемая на RP-03/04/06; текущий legacy-рантайм и его 41 play-тест не тронуты;
- реальные драйверы/устройства/сеть/Electron не запускались;
- старый LINK Gamepad SDK и legacy-путь не удалялись (RP-07 после cutover).

---

## 2. Модель профилей и миграция

### 2.1 Формат профиля v2

Каждый профиль сохраняет все поля `craftlink.controller.v1` и добавляет новые; значения ограничены safe-limits:

| Поле | Тип / предел | Назначение |
|---|---|---|
| `id` | строка `[A-Za-z0-9_.:-]{1,64}` | стабильный локальный id (у мигрированных `legacy-0…`, новые через `idFactory`) |
| `name` | строка ≤ 40, без control/bidi, trim | имя профиля; индекс 0 — default с пустым именем (инвариант v1) |
| `mode` | `gamepad` \| `remap` \| `direct` | gamepad → virtual pad; keyboard→virtual gamepad; keyboard/mouse direct |
| `preset` | `classic` \| `swap` \| `menu` \| `custom` | выводится из `bindings` (как в v1) |
| `bindings` | 16 значений: `0` или `4,8,16,32,64,128,256,512` | legacy controller→8 keyboard actions (сохранено без потерь) |
| `buttons` | 16 целых `-1..15`, триггеры только `6↔6/7↔7` | remap физического геймпада на виртуальный |
| `threshold` | `0.28` \| `0.42` \| `0.6` | порог стика (детерминированный набор как в v1) |
| `left`, `right` | `0..0.35` | per-stick dead zones (legacy-совместимые, радиальные) |
| `radialDeadzone` | `0..0.35` | дополнительный глобальный радиальный пол (эффективный dead = `max(left/right, radialDeadzone)`) |
| `sensitivity` | `0.25..2.5` | множитель осей (NaN/∞ → 1) |
| `mini` | boolean | legacy-флаг отображения |
| `deviceProfile` | `null` или `[A-Za-z0-9_.-]{1,64}` | опциональный backend-профиль (напр. `xbox-360-alt` в тестах); `null` → default backend по типу |
| `keyboardToPad` | 16 контролов (`a,b,x,y,lb,rb,lt,rt,back,start,l3,r3,up,down,left,right`), каждый ≤4 уникальных кода | keyboard→virtual gamepad; allowlist без модификаторов и F9 |
| `direct` | `{mouseEnabled:boolean, mouseSensitivity:0.25..3, wheel:boolean}` | keyboard/mouse direct |

`normalizeProfile` терпимо чистит/зажимает мусор (включая `__proto__` из JSON — читаются только явные поля, результат без prototype pollution); `validateProfile` строго отвергает выход за пределы/неизвестные поля/невалидные коды и возвращает `{ok:false, code:'INVALID_ARGUMENT', errors:[токены полей]}` (без значений). `LIMITS.maxProfilesPerParticipant=33`, `maxParticipants=64`, `maxProfileBytes=4096`.

### 2.2 Хранилище и миграция

- Канонический ключ: `craftlink.input-profiles.v2`, состояние `{schema:2, participants:{[participantId]:{profiles:[...], selected}}}`.
- `craftlink.controller.v1` остаётся читаемым и записываемым:
  - если v2 отсутствует/повреждён — v1 мигрирует в участника `local` (имена/порядок/`selected`/`preset`/`bindings`/`buttons`/`threshold`/`left`/`right`/`mini` сохраняются; новые поля получают безопасные значения по умолчанию); повреждённый v1 (неверные имена, дубли, >33, битый JSON) → безопасный default `{name:''}` без выдачи прав;
  - при каждой записи v2 дополнительно пишется v1-совместимое зеркало `{games,selected}` в `craftlink.controller.v1` — существующий `src/renderer/input-profiles.mjs` читает его без изменений (проверено dynamic import в тесте);
  - в `craftlink.input-profiles.v2.mirror` хранится последнее записанное зеркало: если старый renderer изменил v1 после записи v2, при следующей загрузке legacy-поля переносятся в `local` с сохранением новых полей по совпадению имени профиля (`reconciled=true`, состояние сохраняется); если v1 не менялся — приоритет у v2.
- Per-participant: `store.profilesFor(participantId)` / `hub.profilesFor(participantId)`; участник создаётся лениво (default профиль), не требует сессии/приглашения/grant. Идентификаторы `__proto__`/`prototype`/`constructor` отклоняются.
- Инварианты v1 сохранены: профиль 0 всегда с пустым именем, остальные с непустыми уникальными именами (case-insensitive), максимум 32 пользовательских профиля; удалить default нельзя (`INVALID_STATE/DEFAULT_PROFILE`); `reset` сохраняет имя/id, сбрасывает поля.

---

## 3. Преобразования ввода (чистые функции)

- `transformStick(x, y, {deadzone, radialDeadzone, sensitivity})`: clamp x/y `[-1,1]`, NaN∞ → 0; эффективный dead = `min(0.35, max(deadzone, radialDeadzone))`; длина ≤ dead → `[0,0]`; иначе масштаб `(min(1,len)-dead)/(len*(1-dead)) * sensitivity`, clamp `[-1,1]`. При `sensitivity=1`, `radialDeadzone=0` совпадает с renderer `axes(x,y,dead)` (проверено тестом).
- `normalizeGamepad(raw, profile)`: remap 16 кнопок (включая триггеры 6/7 и `-1`), triggers max, обе оси через `transformStick`, результат — полный pad-снимок.
- `keyboardToPadSnapshot(pressedCodes, profile)`: D-pad 12–15, A/B/X/Y 0–3, LB/RB 4/5, LT/RT 6/7 + triggers `[1,1]`, Back/Start 8/9, L3/R3 10/11; неизвестные/модификаторы/F9 игнорируются (F9 и модификаторы исключены из allowlist `KEYBOARD_MAP_CODE_RE`).
- `normalizeDirectInput(profile, {keys, modifiers, mouse})`: keyboard-снимок ≤6 уникальных кодов (лимит отчёта `keychron-q6`, RP-01A), модификаторы 8 бит (`& 0xff`), F9 не проходит; mouse: `dx/dy` масштабируются `mouseSensitivity` и clamp `±32767`, `wheel ±127`, кнопки `& 0x1f`; при `mouseEnabled:false` — нейтральная мышь.
- `filterKeyboardEvent(event)`: `Ctrl+Shift+F9` (в т.ч. с доп. модификаторами) → `blocked:true, emergency:true, action:'emergency_stop', reason:'EMERGENCY_STOP'`; другие `Ctrl`/`Alt`/`Meta`-сочетания и `Escape` → локальные неигровые (`blocked:true, localShortcut:true`); `Space` (в т.ч. Shift+Space) → `blocked:false, game:true`; неизвестное событие → `blocked:true, invalid:true`.
- Полные снимки (`src/play/model/snapshot.cjs`), формат и строгая проверка:
  - `pad`: `{type:'pad', buttons:[16×0|1], axes:[4×-1..1], triggers:[2×0..1]}`;
  - `keyboard`: `{type:'keyboard', keys:[≤6 безопасных кодов], modifiers:0..255}`, комбинация Ctrl+Shift+F9 в снимке отвергается;
  - `mouse`: `{type:'mouse', buttons:0..31, dx/dy:-32767..32767, wheel:-127..127}`;
  - запрещены неизвестные/недостающие поля, нецелые числа, NaN, >1024 байт; `neutralSnapshot(type)` — полный нейтральный снимок.

---

## 4. Интеграция с RP-01B (`PlayCoordinator`)

Добавленные методы (`src/play/model/coordinator.cjs`, все возвращают typed `ok()/fail()` и не бросают):

| Метод | Назначение |
|---|---|
| `validateSnapshot(type, snapshot)` / `neutralSnapshot(type)` | строгая проверка/нейтральный снимок (re-export `snapshot.cjs`) |
| `applySnapshot({participantId, epoch, grantId, generation, round, seq, snapshot})` | полный валидированный снимок через активный grant (делегирует в `applyInput`), без мутации при ошибке |
| `switchProfile({participantId, grantId, generation, round, profile, snapshot, seq, reason, epoch})` | **same-type** смена: проверка сессии/паузы/epoch/grant/generation/round/participant/binding → профиль поддержан backend → снимок валиден → `admitInput` (seq, deadline, lease) → `devices.neutralize` → `devices.updateProfile` (тот же handle/identity) → `devices.activate` тем же grant/generation → `devices.applyInput(полный snapshot)` |
| `switchDevice({participantId, grantId, generation, round, type, profile, snapshot, seq, actorId, reason, epoch})` | если `type === device.type` → делегирует `switchProfile`; иначе **type change**: проверки до мутации (grant/round/снимок/профиль/`actorId===hostId`/turn/exclusive K+M/слот) → `neutralize` → `devices.rebuildDevice` (destroy `TYPE_CHANGED` + create нового deviceId/identityKey) → отзыв старого grant → `offerGrant(host)` → `acceptGrant(guest)` → полный snapshot на новом grant/round 0/seq ≥ 1 |

Гарантии:
- **Stale/revoked/paused/чужой grant** отвергаются в `#liveGrantForSwitch` до любой мутации: `STALE_GENERATION` (id/generation/round), `INVALID_STATE` (`Paused`/session), `NOT_AUTHORIZED`, `NOT_FOUND`; backend-счётчики и профиль устройства не меняются.
- **Same-type identity**: `deviceId`, `identityKey`, `backendHandle`, `xinputIndex` сохраняются; backend `created` не растёт, `destroyed=0`; профиль меняется на том же handle; состояние сбрасывается полным снимком (не дельтой), lease обновляется.
- **Fail-closed после `admitInput`**: если neutralize/updateProfile/activate/apply завершились ошибкой — grant отзывается (`#cleanupEnded`/`#reconcile`), устройство остаётся нейтральным/`Failed`, слот/право освобождаются.
- **Type change**: старый XInput-индекс освобождается, новый девайс получает новый `deviceId`/`identityKey`; старый grant отозван (`TARGET_CHANGED`), новый grant — другого режима (`generation+1`), слот остаётся за участником, сессия `Active`. Требуется `actorId === hostId`, т.к. выдаётся разрешение другого типа.
- **События координатора**: `input.profile.applied` (same-type: `fromProfile/toProfile/deviceId/grantId/generation/round/seq/sameType:true/rebuilt:false/reason`) и `input.device.rebuilt` (type change: `fromDeviceId/toDeviceId/fromType/toType/oldGrantId/newGrantId/...`); плюс существующие `device.neutralized`, `device.profile.changed`, `device.destroyed`, `device.created`, `device.activated`, `grant.transition`, `slot.*`.

---

## 5. Input Hub (`src/play/input-hub.cjs`)

### 5.1 Устройства, hotplug, feedback loop

- `attachDevice({key|id, kind, virtual?, origin?, path?, …})` → `{device:{deviceId,kind,connected,virtual,selectable,captureBlocked}, capture, reattached}`. `kind`: `gamepad` \| `keyboard-mouse` \| `keyboard` \| `mouse`; сырой ключ устройства хранится только во внутренних картах и **никогда** не попадает в события/`describe`/`deviceHealth`/`snapshot` (opaque `dev-N`; при повторном подключении того же ключа `dev-N` переиспользуется).
- Виртуальные output-устройства LINK/HIDMaestro определяются по явным признакам: `virtual/emulated/output:true`, `origin/backend` ∈ `{link,hidmaestro,craftcode-link,craftcode,virtual,mock}`, маркер в `key/id/path/handle` (`hidmaestro`, `craftcode link`, `link-virtual`, `virtual gamepad|keyboard|mouse`), реестр `registerVirtualOutput({key/id/handle/identityKey/marker/path})`, а также совпадение ключа с `backendHandle`/`identityKey` собственных логических устройств координатора. Они помечаются `virtual:true, selectable:false, captureBlocked:true`, не попадают в `captureCandidates()`, а попытка `selectDevice`/`requestCapture`/`switchDevice` даёт `CONFLICT/CAPTURE_LOOP` (+`capture.blocked`, `reason:'TARGET_INVALID'`) без влияния на сессию.
  - **Решение:** не блокировать по одному VID/PID: HIDMaestro использует VID/PID реальных устройств (`045E:028E`, `3434:0160`, `046D:C08B`, RP-01A), поэтому такое правило ложно отбрасывало бы физические Xbox 360/G502. Реальный DeviceHost (RP-03) должен передавать стабильные маркеры/container/instance id виртуальных outputs в `registerVirtualOutput`.
- `detachDevice(ref)`: помечает `connected:false`; если устройство было выбрано участником с активным grant, зависящим от этого типа источника, вызывает `coordinator.pauseGrant({participantId, grantId, generation, reason:'INPUT_DEVICE_DISCONNECTED'})` — grant `Paused` (round+1), устройство `ConnectedNeutral` (identity сохранена), слот/право/сессия не теряются; при отказе pause — fallback `revokeGrant`; если устройство не выбрано/не связано с grant — сессия не затрагивается. Событие `device.hotplug {action:'removed', deviceId, kind, wasSelected, neutralized, grantPaused, reason:'INPUT_DEVICE_DISCONNECTED'}`. После повторного `attachDevice` того же ключа выбирается тот же opaque id; авто-resume не выполняется — только явный `resumeInput({participantId, grantId, generation, round})`.
- `selectDevice(participantId, ref)`: разрешён локально (вне активного grant участника); при активном grant требует `switchDevice` (`CONFLICT/ACTIVE_GRANT_USE_SWITCH`), виртуальное устройство — `CAPTURE_LOOP`.
- `describe(participantId)` / `deviceHealth(ref)`: backend info (mock: XInput 0..3, профили), список устройств без сырых ключей, `outputs`, `captureCandidates`, профили участника (count/selectedId/names), выбранное устройство, состояние сессии/grants; health — `{deviceId, kind, connected, virtual, selectable, captureBlocked, healthy}`.

### 5.2 Профили и переключения в сессии

- `profilesFor(participantId)` → фасад `{list, value, index, names, get, select, add, update, change, remove, reset, save}`; `add/update/change/remove/reset` — локальные, работают без сессии/grant и во время активного grant (меняют только сохранённый профиль; активное устройство не трогается), эмитят `profile.updated {participantId, profileId, action}` без содержимого.
- `selectProfile(participantId, ref)` — локальный выбор (настройка/предпросмотр); при наличии Active grant участника отвергается `CONFLICT/ACTIVE_GRANT_USE_SWITCH` (нужен `switchProfile`); эмитит `profile.switched {participantId, profileId, fromProfileId, mode, deviceType, outputType, applied:false, sessionApplied:false, index}`.
- `switchProfile({participantId, profile, device?, grantId, generation, round, snapshot, seq, actorId?, reason?, epoch?})`:
  - выбирает целевой профиль из store участника, вычисляет `outputType` (`gamepad/remap → pad`, `direct → keyboard`) и backend-профиль (`profile.deviceProfile || backend.defaultProfile(outputType)`);
  - если передан физический `device` — проверяет connected/не virtual/совместимость `sourceKind` с `kind` (иначе `INVALID_ARGUMENT/DEVICE_PROFILE_MISMATCH` или `CAPTURE_LOOP`);
  - вызывает `coordinator.switchDevice(...)`; при отказе эмитит `profile.rejected {participantId, profileId, code, detail?, reason?}`, не меняет выбранный профиль/устройство;
  - при успехе обновляет `selected` в store и выбранное физическое устройство, эмитит `profile.switched` с `applied:true, sameType, rebuilt, typeChanged, neutralized:true, snapshotApplied:true, deviceId, grantId, generation, round, seq, reason` и возвращает `{profile, result, grant, device, previous}` (для type change — новые grantId/generation/round).
- `switchDevice({participantId, device, profile?, ...rest})` — обёртка `switchProfile` с обязательным физическим устройством; `resumeInput({participantId, grantId, generation, round})` — явный `coordinator.resumeGrant` после hotplug/паузы с проверкой наличия совместимого выбранного физического устройства.
- `requestCapture({participantId, deviceId, mode})`:
  - `mode:'pad'` для физического `gamepad` — локальный preview разрешён без grant (`coordinated:false`, `capture.granted`), ввод никуда не отправляется;
  - `keyboard`/`mouse`/`keyboard-mouse` — только при `session.lifecycle==='Active'`, `!inputPaused`, наличии Active grant нужного mode у участника, `slot.permissions[mode]===true`, выбранном физическом устройстве подходящего kind; иначе `capture.blocked` (`CONSENT_REQUIRED/ACTIVE_GRANT_REQUIRED`, `PERMISSION_REQUIRED`, `INVALID_STATE/INPUT_PAUSED`, `CONFLICT/CAPTURE_LOOP`, `NOT_AUTHORIZED/DEVICE_NOT_SELECTED`) и typed отказ.
- `handleKeyEvent(participantId, event)`: `Ctrl+Shift+F9` → `hotkey.reserved {action:'emergency_stop', blocked:true, reason:'EMERGENCY_STOP'}` (без кодов клавиш), `coordinator.stopAllInput('EMERGENCY_STOP')`, повтор (`repeat:true`) не эмитит/не отзывает повторно; локальные сочетания → `blocked:true, localShortcut:true`; `Space`/обычные клавиши → `{blocked:false, game:true}` без отзыва grant/устройства.

### 5.3 Нормализованные события

`onEvent` получает замороженный объект `{type, at, ...}`; исключение в хуке проглатывается. События Input Hub/координатора:

| Событие | Ключевые поля | Reason/code |
|---|---|---|
| `profile.switched` | `participantId, profileId, fromProfileId, mode, deviceType, outputType, applied, sameType?, rebuilt?, neutralized?, snapshotApplied?, deviceId?, grantId?, generation?, round?, seq?, reason?` | `TARGET_CHANGED` и др. (валидный REASON_CODE) |
| `profile.rejected` | `participantId, profileId, code, detail?, reason?` | typed code + reason при наличии |
| `profile.updated` | `participantId, profileId, action` | без содержимого профиля |
| `device.hotplug` | `action:'added'\|'removed', deviceId, kind, virtual, selectable, ignored?, reattached?, wasSelected?, neutralized?, grantPaused?, seq, reason?` | `TARGET_INVALID` / `INPUT_DEVICE_DISCONNECTED` |
| `device.selected` | `participantId, deviceId, kind` | — |
| `capture.blocked` | `participantId, deviceId, kind, mode, code, detail, reason?` | `CAPTURE_LOOP`/`CONSENT_REQUIRED`/`NOT_AUTHORIZED`/`INVALID_STATE`/`UNSUPPORTED` |
| `capture.granted` | `participantId, deviceId, kind, mode, coordinated, grantId?/grants?` | — |
| `hotkey.reserved` | `participantId, action:'emergency_stop', blocked:true, game:false` | `EMERGENCY_STOP` |
| `input.resumed` | `participantId, grantId, generation, round, deviceId` | — |
| `input.profile.applied` | `participantId, deviceId, deviceType, fromProfile, toProfile, grantId, generation, round, seq, sameType, rebuilt, neutralized, snapshotApplied, reason` | `TARGET_CHANGED` и др. |
| `input.device.rebuilt` | `participantId, fromDeviceId, toDeviceId, fromType, toType, deviceType, fromProfile, toProfile, oldGrantId, newGrantId, generation, round, seq, rebuilt, reason` | `TARGET_CHANGED` и др. |

События **не содержат** сырых клавиш (`KeyJ`, `F9`), снимков (`buttons/axes/keys/report/snapshot`), координат, серийников, путей и сырых ключей физических устройств; `deviceId` — локальный opaque id. Проверено сериализацией всех событий сценариев в тестах (включая падающий хук).

---

## 6. Изменённые и созданные файлы

| Путь | Действие | Содержание |
|---|---|---|
| `src/play/model/snapshot.cjs` | создан | полные снимки pad/keyboard/mouse: `neutralSnapshot`, `normalizeSnapshot`, `validateSnapshot`, `isReservedKeyboardCombo`, лимиты/константы |
| `src/play/input-profiles.cjs` | создан | профиль v2, `normalizeProfile`, `validateProfile`, `migrateControllerV1`, `toLegacyV1`, `ProfileStore`/`createProfileStore`, `transformStick`, `normalizeGamepad`, `keyboardToPadSnapshot`, `normalizeDirectInput`, `filterKeyboardEvent`, `profileRuntime` |
| `src/play/input-hub.cjs` | создан | `InputHub`: профили участников, реестр/hotplug устройств, feedback-loop фильтр, capture policy, `switchProfile`/`switchDevice`/`resumeInput`, `handleKeyEvent`, `describe`/`deviceHealth`, события |
| `tests/input-hub.test.cjs` | создан | 16 unit-тестов RP-02 (миграция, валидация, transforms, per-participant, hotplug, same-type/type change, stale/revoked, capture/hotkeys/Space, 50 циклов, события) |
| `src/play/model/coordinator.cjs` | изменён | `emit` в конструкторе; `#liveGrantForSwitch`, `validateSnapshot`, `neutralSnapshot`, `applySnapshot`, `switchProfile`, `switchDevice` |
| `src/play/model/reasons.cjs` | изменён | `createEmitter` больше не позволяет payload-полю `type` перезаписывать имя события (`{...fields, type, at}`) |
| `src/play/model/index.cjs` | изменён | экспорт `snapshot.cjs` |
| `src/install-integrity.cjs` | изменён (+3 записи) | `play/model/snapshot.cjs`, `play/input-profiles.cjs`, `play/input-hub.cjs` (122 → 125 записей; +BUILD-INFO = 126 ≤ 128) |
| `docs/RP-02_INPUT_HUB_RU.md` | создан | этот отчёт |

**Не изменялись:** `src/play/session.cjs`, `ipc.cjs`, `device.cjs`, `protocol.cjs`, `src/renderer/input-profiles.mjs`/`input-lab.mjs`/`input-editor.mjs`/`input-diagrams.mjs`/`play-controller.mjs`/`play-input.mjs` и CSS, `src/diag/*`, `src/main.cjs`, `src/preload.cjs`, `package.json`, `package-lock.json`, `node_modules`, `third-party-sources/HIDMaestro/*`, `native/*`, прошлые документы RP-00/01A/01B.

---

## 7. Фактические команды и результаты (23.12.2026)

Окружение: Windows 10 Pro 22H2 x64 (`win32 x64 10.0.19045`), Node `v26.15.0`, процесс не elevated. Команды — из `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`.

| Команда | Результат |
|---|---|
| `node scripts/check.cjs` (baseline до изменений) | `Syntax OK: 472 JavaScript files.` |
| `node scripts/check.cjs` (после) | **PASS**: `Syntax OK: 476 JavaScript files.` (+3 модуля +1 тест) |
| `node --test tests/input-hub.test.cjs` | **PASS**: tests 16, pass 16, fail 0, cancelled 0, skipped 0, todo 0 (~150 мс) |
| `node --test tests/play-state-machines.test.cjs` | **PASS**: tests 16, pass 16, fail 0, skipped 0 |
| `node --test tests/play-session.test.cjs tests/play-ipc.test.cjs tests/play-controller.test.mjs tests/play-state-machines.test.cjs tests/input-hub.test.cjs tests/diagnostics.test.cjs tests/library-package.test.cjs tests/install-integrity.test.cjs` | **PASS**: tests 98, pass 98, fail 0, cancelled 0, skipped 0, todo 0 (~3.0 с) |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | **PASS, exit code 0**: tests 815, pass 812, fail 0, cancelled 0, skipped 3, todo 0, duration ~117 925 мс |
| Природа 3 skipped | существующие опциональные тесты (`optional local archive imports…` ×2, `native bridge exposes only loopback credentials…`), не связаны с RP-02 (совпадает с RP-00/01B) |
| Инвентарь `src/install-integrity.cjs` | 125 записей + `BUILD-INFO.json` = 126 ≤ 128; `library-package.test.cjs`/`install-integrity.test.cjs` PASS |
| Baseline полного набора до RP-02 (из RP-01B) | 799 tests / 796 pass / 0 fail / 3 skipped; после RP-02 +16 тестов = 815 / 812 / 0 / 3 |

Полный журнал прогона — во внешнем temp `C:\Users\Admin\AppData\Local\Temp\opencode\rp02-full-test.log` (в репозиторий не копировался). Фоновых процессов не осталось.

---

## 8. Gate RP-02 — трассировка требований к тестам

| Требование | Тест в `tests/input-hub.test.cjs` | Факт |
|---|---|---|
| Миграция `craftlink.controller.v1` (реальные фикстуры) без потери профилей/привязок; обратная совместимость чтения/записи | `RP-02: миграция craftlink.controller.v1…`; `RP-02: повреждённый/невалидный v1…` | PASS: фикстура из 2 профилей (custom bindings/buttons/0.6/0.2/0.25/mini) сохранена; v2 + v1 зеркало; существующий renderer читает зеркало (names/index/bindings/buttons/threshold/left/right/mini); v2 приоритет; повреждённый v1 → default; правка v1 старым renderer подхвачена (`reconciled`), новые поля сохранены |
| Нормализация/валидация (buttons, axes, dead zones, sensitivity, radialDeadzone, keyboardToGamepad, direct, bindings), безопасные пределы | `RP-02: нормализация и строгая валидация профилей…`; `RP-02: CRUD профилей участника…` | PASS: мусор/NaN/∞/out-of-range/`__proto__` обезврежены; trigger constraint; ≤4 кодов на контрол; F9/модификаторы/мусор не назначаются; strict `validateProfile` отклоняет с токенами ошибок; CRUD, дубли имён, лимит 33, default/reset |
| Dead zones/sensitivity/radial, remap keyboard→virtual gamepad, keyboard/mouse direct | `RP-02: dead zones, sensitivity, radialDeadzone…` | PASS: направление/масштаб/центр/NaN; совпадение с renderer `axes`; remap кнопок и триггеров; Space/стрелки/LT-RT→pad; direct ≤6 клавиш, modifiers 0..255, mouse clamp/масштаб; строгие снимки отвергают неполные/вне диапазонов |
| Профили любому участнику локально, без приглашения/grant/активной сессии; отдельные профили; health/describe | `RP-02: профили доступны любому участнику локально…` | PASS: alice/bob/carol раздельно, без coordinator и при Idle-координаторе; редактирование вне grant; `profile.switched applied:false`; `describe`/`deviceHealth` без сырых ключей/серийников |
| Hotplug add/remove; фильтр виртуальных output LINK/HIDMaestro; не ломает слот/сессию | `RP-02: hotplug add/remove, фильтр виртуальных output…`; `RP-02: клавиатура/мышь не захватываются…` | PASS: physical/virtual add/remove; 5 способов распознавания virtual; `capture.blocked CAPTURE_LOOP`; detach выбранного активного → grant Paused round 1, device ConnectedNeutral (identity та же), slot owner/session Active, `created=1 destroyed=0`; reattach → тот же opaque deviceId, ручной resume, старый round 0 отвергнут |
| Same-type смена профиля/устройства в активной сессии: neutralize → snapshot → active; identity; stale/revoked отказ без применения | `RP-02: смена профиля same-type…`; `RP-02: stale/revoked/paused…`; `RP-02: смена физического устройства same-type…`; `RP-02: PlayCoordinator: validateSnapshot…` | PASS: `created=1 destroyed=0 neutralized=1`, `deviceId/identityKey/backendHandle/xinputIndex` те же, grantId/generation/round те же, lastSeq 2, полный `lastReport`; порядок событий neutralized→profile.changed→activated→applied; invalid/stale/revoked/paused/unsupported/чужой/старый round/generation/sequence отклонены без изменения статистики/профиля/выбора; `rejected` события |
| Type change pad↔keyboard/mouse: явный rebuild после neutralize; слот/сессия живы | `RP-02: type change pad→keyboard/mouse…` | PASS: pad→keyboard→pad; neutralize + destroy `TYPE_CHANGED` + create; `created=3 destroyed=2`; новый deviceId/identityKey/grant (generation 2/3), слот 1 за guest, permissions переключены, XInput-индекс освобождён/возвращён, snapshot keyboard применён; old grant→`STALE_GENERATION`; unauthorized/invalid snapshot/stale до мутации не меняют backend |
| Capture safety: K/M только при активном согласованном режиме; feedback loop | `RP-02: клавиатура/мышь не захватываются…`; `RP-02: hotplug…` | PASS: без grant K/M → `CONSENT_REQUIRED/ACTIVE_GRANT_REQUIRED` + `capture.blocked`; gamepad preview локальный; keyboard grant+permission → capture разрешён; pause/revoke → блок; отдельный mouse grant; `keyboard-mouse` требует оба; virtual → `CAPTURE_LOOP` даже при активных grant |
| Reserved hotkeys (Ctrl+Shift+F9) исключены; Space разрешён и не отзывает | `RP-02: Ctrl+Shift+F9 не попадает…`; `RP-02: dead zones…` | PASS: Ctrl+Shift+F9 blocked/emergency + `hotkey.reserved` без сырых клавиш + `stopAllInput(EMERGENCY_STOP)` (grants 0, device ConnectedNeutral, destroyed 0, session Active); repeat не дублирует; локальные сочетания/Escape blocked; Space `game:true`, grant/device/backend stats не меняются; Space маппится в virtual pad и direct |
| 50 циклов переключения профиля/устройства без утечек/дублей | `RP-02: 50 циклов переключения профиля и физического устройства…` | PASS: 50× (switchProfile + switchDevice) = 100 применённых переключений, 101 уникальный seq; `created=1 destroyed=0 neutralized=100 applied=101 armed=101 rejected=0`; 1 grant/слот/устройство/binding; identity/сессия/слот стабильны; 100 `profile.switched applied:true`; старый seq отвергнут |
| События нормализованы, без сырых клавиш/координат/серийников; падающий хук безопасен | `RP-02: падающий onEvent…` | PASS: throwing onEvent не ломает attach/select/switch/Space/emergency/detach; все типы событий из allowlist; `reason` ∈ `REASON_CODES`; в сериализованных событиях нет raw-ключей, `KeyJ`, `buttons/axes/keys/report/snapshot`-полей |

Все проверки — **L0/mock**; реальные системные устройства, HIDMaestro runtime, Windows XInput/Raw Input, установка драйвера и подпись **не проверялись** (`NOT RUN / BLOCKED`).

---

## 9. Открытые риски и долги

1. **Только mock/L0.** Реальный HIDMaestro DeviceHost, XInput/Raw Input, физические USB/BT-контроллеры и hotplug ОС не проверялись; `MockDeviceBackend` не доказывает runtime. POC HIDMaestro (HM01–HM15/A01–A17) и production signing остаются `BLOCKED` до согласия владельца на одноразовую ВМ/подпись (см. RP-01A).
2. **Нет подключения к Electron/UI.** `InputHub`/новый store не подключены к `main.cjs`/`ipc.cjs`/`renderer`: текущий рантайм использует legacy `PlaySession` и `input-profiles.mjs`; подключение профилей участников, editor/preview и safe switch в UI — RP-06 (частично RP-03/04). До этого двойной источник истины сохраняется; v1-зеркало и reconciliation обеспечивают совместимость.
3. **Direct keyboard/mouse → grants.** Профиль `mode:'direct'` отображается на один `keyboard` grant (outputType `keyboard`); мышь требует отдельного разрешения/grant `mouse` (модель RP-01B раздельная). `requestCapture` поддерживает `keyboard`, `mouse`, `keyboard-mouse` (оба grant); автоматическая выдача/связка «direct-профиль → два grant» — политика RP-03/04/06.
4. **Type-change транзакция.** Требует `actorId === hostId` (новое разрешение другого типа). При позднем отказе после rebuild (например, backend create/accept/apply failure) старый девайс уже уничтожен; выполняется fail-closed отзыв grant, устройство остаётся `ConnectedNeutral`, сессия `Active`, автоматического rollback к старому типу нет — повторная попытка через новый grant. Основные ошибки (stale/revoked/unauthorized/profile/snapshot/conflicts) отсекаются до мутации.
5. **Capture loop в реальной ОС.** Определение виртуальных outputs намеренно не использует VID/PID (реальные Xbox 360/G502 делят их с HIDMaestro). На RP-03 DeviceHost/нативный слой должны регистрировать стабильные маркеры/container/instance id через `registerVirtualOutput`; реальный захват Raw Input/Gamepad API и фокус-политика не реализованы (RP-03/06).
6. **Резервные хоткеи.** `handleKeyEvent` — локальный API фильтрации/аварии; глобальный системный хоткей Ctrl+Shift+F9 независимо от рендера (native helper/overlay) остаётся RP-03/06. Сейчас фильтр покрывает события, переданные в hub, и запрещает назначение F9/модификаторов в `keyboardToPad`, а также отвергает Ctrl+Shift+F9 в keyboard-снимке.
7. **Диагностика.** События `InputHub`/`PlayCoordinator` не подключены к `src/diag` (`DiagnosticsManager`): в схеме RP-00 нет событий `profile.switched`/`device.hotplug`/`capture.blocked`, а `play.grant.transition.mode` всё ещё legacy-enum (долг RP-01B). Маппинг/расширение схемы и эмиттер — RP-03/04 (как и раньше).
8. **Планировщик.** Нет реального таймера: `poll()` координатора и lease/watchdog требуют внешнего интервала (RP-03/04); hub не создаёт фоновых процессов.
9. **Reconciliation по имени.** При правке v1 старым редактором новые поля сохраняются по совпадению имени профиля; если профиль переименован в старом UI, его новые поля (mode/sensitivity/keyboardToPad/direct) теряются (v1 не содержит id). Приемлемо до RP-06, когда единственным редактором станет новый store.
10. **Лимит инвентаря.** `src/install-integrity.cjs` — 125 записей (+`BUILD-INFO.json` = 126 при лимите 128); осталось 2 свободных слота. Новые `src/play/*.cjs` на RP-03 потребуют консолидации файлов или согласованного увеличения лимита в `installer/care/integrity.go` (тест `library-package.test.cjs` проверяет согласие 128).
11. **Фикс `createEmitter`.** События `slot.permission.granted`, `slot.permission.revoked`, `device.transition` ранее эмитились с `type` = значение device type (`pad`/`keyboard`) из-за перезаписи payload-полем; теперь `type` — имя события, `deviceType` сохранён в payload. Существующие RP-01B тесты проходят; до RP-02 эти события в диагностику не писались.

---

## 10. Следующий шаг — RP-03 (нативный DeviceHost, persistent system devices, permissions, watchdog)

Зависимости: RP-01B/02 выполнены (L0/mock); POC HIDMaestro по-прежнему требует отдельного точечного согласия владельца на одноразовую ВМ (RP-01A.3) — не устанавливать драйвер на рабочий ПК.

1. **DeviceHost** (`native/virtual-input/DeviceHost/`, .NET 10 x64 self-contained) как consumer HIDMaestro (allowlist `xbox-360-wired`, `keychron-q6`, `logitech-g502-hero`), без публичного SDK и без `HMContext` в probe/health; typed local IPC (inherited handles/ACL pipe, version/requestId/op/session/epoch/slot/generation, bounds, deadlines, no TCP/raw HID/remote commands).
2. **`HidMaestroBackend`** под тот же контракт, что `MockDeviceBackend` (`info/createDevice/updateProfile/arm/applyInput/neutralize/destroyDevice/health`), заменив mock только для реального запуска; заменить legacy `src/play/device.cjs`/`bin/link-play.exe` после доказанного POC/cutover; `neutralize` ↔ `destroy` раздельно; XInput 0..3 с учётом физических устройств.
3. **Watchdog/lease/emergency**: локальный монотонный lease только по валидному трафику; нейтрализация ≤500 мс после последнего heartbeat (измерить p95/max); аварийная остановка Ctrl+Shift+F9 независимо от Electron; подтверждение фактической нейтрализации (`neutralObserved`), fail-closed.
4. **Физический слой Input Hub**: подключить `registerVirtualOutput` к реальным маркерам DeviceHost/PnP; ограниченный native capture (Gamepad API/Raw Input) с передачей в `InputHub.handleKeyEvent`/`requestCapture`/`switchProfile`; фокус-политика (UAC/лок/смена foreground), запрет глобального K/M без Active grant.
5. **Интеграция с существующим рантаймом**: подключить `PlayCoordinator`/`InputHub` за фасадом `PlaySession`/`PlayIPC` с feature-flag/адаптером, синхронизировать `poll()` с планировщиком (~40 мс), `onEvent` — с диагностикой (маппинг mode/новых событий), не ломая `play-*` тесты; обновить инвентарь/упаковку.
6. **Тесты/отчёт**: интеграционные L0-тесты backend-контракта и hotplug с DeviceHost mock; `docs/RP-03_DEVICE_HOST_RU.md` с фактическими PASS/FAIL/SKIP/BLOCKED; реальные HM01–HM15/A01–A17 — только после согласия владельца на одноразовую ВМ; production signing — отдельный gate.
