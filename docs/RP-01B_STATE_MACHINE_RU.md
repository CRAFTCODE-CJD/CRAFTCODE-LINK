# RP-01B — независимые state machines, логические слоты и mock-жизненный цикл устройств

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-01B (только этот этап; RP-02+ не начинали)  
**Дата:** 23.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 22H2 x64, процесс **не elevated**  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Backend (решение владельца, не менялось):** HIDMaestro 2.4.2 (форк `third-party-sources/HIDMaestro/`); альтернативы не рассматривались и не подключались.  
**Связанные документы:** `docs/RP-00_DIAGNOSTICS_REPORT_RU.md`, `docs/RP-01A_POC_RU.md`, `docs/RP-01A_DRIVER_SAFETY_RU.md`, `src/diag/schema.cjs`, handoff 01/04/09/11/13.

> **Граница доказательств:** RP-01B выполнен как независимая детерминированная модель (L0/mock) без Electron, сети и ОС. Драйверы не устанавливались, реальные устройства не создавались, электрические/игровые тесты не выполнялись. Все утверждения о переходах подтверждены unit-тестами с `ManualClock`; реальный runtime HIDMaestro остаётся `NOT RUN / BLOCKED` (см. §7–8).

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Независимые FSM: `GameSession`, `GrantManager`, `TurnManager`, `SlotTable`, `DeviceManager` + `MockDeviceBackend`, координатор `PlayCoordinator` | **PASS (L0/mock)** | 10 новых модулей в `src/play/model/*.cjs`, без зависимостей от Electron/сети/ОС/`src/diag` |
| Нормализованные причины и typed-отказы, согласованные с RP-00 | **PASS** | `REASON_CODES` совпадает с `src/diag/schema.cjs` (33 кода, проверяется тестом); отказы `NO_SLOT`, `INVALID_STATE`, `UNSUPPORTED`, `STALE_GENERATION`, `STALE_EPOCH`, `STALE_SESSION`, `CONFLICT`, `NOT_AUTHORIZED`, `CONSENT_REQUIRED`, `TURN_REQUIRED`, `EXPIRED`, `SEQUENCE_ERROR`, `FAILED`, `BACKEND_ERROR` |
| Gate 50 циклов regrant/turn | **PASS** | `tests/play-state-machines.test.cjs`: 50 циклов, 50 уникальных `grantId`/`turnId`, монотонные `generation`, старые пакеты отвергнуты, 1 pad сохранён (`created=1, destroyed=0`), `stale` слотов/устройств нет |
| Gate 20 истечений offer + повторный offer/accept | **PASS** | Отдельный тест `GrantManager` (20 циклов + граничный offer) и тест координатора (20 истечений `OFFER_EXPIRED`, освобождение слота, повторный offer/accept тому же участнику, без UI/overlay) |
| Gate stale/duplicate/replayed/old-epoch/old-grant | **PASS** | Тесты `GrantManager`, `TurnManager`, координатора, host switch: все старые/дублирующие события отвергаются без применения и без повторных событий |
| Gate host switch A→B→C→A | **PASS (модель)** | Старый ввод остановлен/нейтрализован до fence и до активации нового; `roomRef` и атрибуты участников (`roomOwner`/`mediaRole`) не меняются; fail до/после fence и reject → safe pause без старых прав |
| Gate слоты 1..8 vs XInput 0..3, physical pad + virtual, capacity `NO_SLOT`, K+M эксклюзивность, раздельные права | **PASS** | `SlotTable` + координатор + `MockDeviceBackend`: physical 0 + virtual 1,2,3 → 4 total; следующий pad → `NO_SLOT`/`NO_XINPUT_SLOT` без вытеснения; K/M эксклюзивны по умолчанию; права pad/keyboard/mouse раздельные |
| Gate neutralize/destroy/watchdog/failed backend | **PASS** | neutralize сохраняет `deviceId`/`identityKey`/handle/XInput index; destroy удаляет и освобождает индекс; watchdog → neutral; ошибка backend → `Failed` + нейтрализация + `recover()` |
| Смена профиля/владельца/типа | **PASS** | same-type профиль/владелец → тот же `deviceId`/`identityKey` (backend `created` не растёт); смена типа → `rebuildDevice`: destroy `TYPE_CHANGED` + новый `deviceId`; сессия остаётся `Active` |
| Совместимость с текущим PlaySession | **PASS** | `src/play/session.cjs`, `ipc.cjs`, `device.cjs`, `protocol.cjs`, renderer не изменялись; все `play-*` тесты проходят; `src/play/model/*` добавлены в фиксированный инвентарь `src/install-integrity.cjs` (обязательное требование `package-win`/`library-package.test.cjs`) |
| Unit-тесты RP-01B | **PASS** | `node --test tests/play-state-machines.test.cjs`: **16 / 16 pass, 0 fail, 0 skip** |
| Полный набор тестов | **PASS** | `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs`: **tests 799, pass 796, fail 0, skipped 3, exit 0** (3 skip — существующие опциональные тесты, не связаны с RP-01B) |
| Реальный HIDMaestro runtime, HM01–HM15/A01–A17, установка драйвера, подпись | **NOT RUN / BLOCKED** | Унаследовано от RP-01A: нет согласия владельца на одноразовую ВМ/trust-store; драйверы не устанавливались |

**Соблюдение ограничений:** процесс не elevated; драйверы/сертификаты/пакеты/службы не устанавливались; `package.json`, `package-lock.json`, `node_modules`, `third-party-sources/HIDMaestro`, `native/*` не изменялись; commit/push/публикаций не было; фоновые процессы не запускались и не оставлены (Node-процессы `context7-mcp` в системе существовали до начала работы и не трогались).

---

## 1. Scope

**Сделано:**
- независимые детерминированные state machines в `src/play/model/`: `GameSession`, `GrantManager`, `TurnManager`, `SlotTable`, `DeviceManager` + `MockDeviceBackend`, композиция `PlayCoordinator`, read-only адаптер `adapter.cjs`;
- необязательный хук диагностики `onEvent` с нормализованными событиями/причинами (без импорта `src/diag`);
- 16 unit-тестов в `tests/play-state-machines.test.cjs`, покрывающих gate RP-01B и граничные случаи;
- добавление 10 новых файлов в фиксированный инвентарь `src/install-integrity.cjs` (112 → 122 записи; лимит 128 с учётом `BUILD-INFO.json` не нарушен), иначе падал существующий `tests/library-package.test.cjs`;
- этот отчёт.

**Не делалось (осознанно):**
- не переписывались `src/play/session.cjs`, `ipc.cjs`, `device.cjs`, `protocol.cjs` и renderer: они остаются рабочим фасадом/сетевым рантаймом до RP-02/04; рискованной миграции в этом этапе нет;
- не подключались новые FSM к Electron `main.cjs`, UI, диагностическому менеджеру и реальному DeviceHost;
- не устанавливались пакеты, драйверы, сертификаты; не запускались реальные HIDMaestro/игровые тесты;
- не удалялся старый LINK Gamepad SDK/legacy window helper (это RP-07 после cutover).

---

## 2. Архитектура, модули и контракты

```
src/play/model/
  reasons.cjs        — REASON_CODES (1:1 с RP-00 schema), ERROR_CODES, typed ok()/fail(), валидаторы, createEmitter
  clock.cjs          — ManualClock (детерминированные часы; реальных таймеров нет)
  game-session.cjs   — GameSession: Idle/Preparing/Active/SwitchingHost/Closing/Closed + транзакция смены хоста
  grants.cjs         — GrantManager: None/Offered/Accepted/Active/Paused/Revoked/Expired
  turns.cjs          — TurnManager: NoTurn/Assigned/Running/Expired/Returned
  slots.cjs          — SlotTable: логические слоты 1..8, владелец, права pad/keyboard/mouse
  devices.cjs        — DeviceManager + MockDeviceBackend: устройства, XInput 0..3, identity, watchdog, Failed/recover
  coordinator.cjs    — PlayCoordinator: связывает FSM в транзакции (host switch, turn expiry, capacity, cleanup)
  adapter.cjs        — read-only адаптер craftlink.play.v1 -> модель (не подключён к рантайму)
  index.cjs          — единая точка экспорта
```

Модули не требуют Electron, сети, ОС и `src/diag`; единственная внешняя зависимость — `node:crypto.randomUUID` для id по умолчанию (в тестах и координаторе подменяется детерминированным счётчиком). Время передаётся функцией `now`; все deadline проверяются явными вызовами методов/`poll()` при текущем `now`. Любой метод возвращает `{ok:true,...}` либо `{ok:false, code, ...}`; ожидаемые отказы не бросают исключений и не меняют состояние.

### 2.1 Нормализация причин и диагностический хук

- `REASON_CODES` (33 значения) полностью совпадают с `REASON_CODES` из `src/diag/schema.cjs` (проверяется тестом). Неизвестная/пустая причина → `UNKNOWN`.
- `ERROR_CODES` (16 typed-отказов): `INVALID_ARGUMENT`, `INVALID_STATE`, `STALE_SESSION`, `STALE_EPOCH`, `STALE_GENERATION`, `NOT_AUTHORIZED`, `CONSENT_REQUIRED`, `NO_SLOT`, `UNSUPPORTED`, `CONFLICT`, `NOT_FOUND`, `EXPIRED`, `TURN_REQUIRED`, `SEQUENCE_ERROR`, `FAILED`, `BACKEND_ERROR`.
- Хук: `onEvent(event)` получает замороженный объект `{type, at, ...}`; `reason` нормализуется; исключение в хуке проглатывается и не влияет на переход (проверено тестом). События не содержат raw input reports, кодов клавиш, координат, путей и окон.
- Основные события: `session.transition`, `session.target.confirmed/changed`, `session.input.paused/resumed`, `session.host_switch.proposed/confirmed/fenced/completed/aborted`, `session.participant.added/removed`, `session.closed`, `grant.transition`, `turn.transition/extended/repeated/reassigned`, `slot.assigned/released`, `slot.permission.granted/revoked`, `device.transition/created/activated/neutralized/failed/recovered/profile.changed/owner.changed/watchdog/destroyed`.
- Состояния в событиях используют диагностические имена (`idle`, `preparing`, `switching_host`, `none`, `offered`, `assigned`, `running`, `connected_neutral` и т.д.); в FSM/снимках — имена из задания (`Idle`, `Preparing`, `SwitchingHost`, `NoTurn`, `ConnectedNeutral`, …). `deviceType` в событиях: `pad → gamepad`, `keyboard → keyboard`, `mouse → mouse`.
- **Долг согласования:** в `src/diag/schema.cjs` поле `mode` события `play.grant.transition` до сих пор использует legacy-enum `pad|pointer|actions|both|none`, а модель — device-type режимы `pad|keyboard|mouse`. Модель в `src/diag` пока не эмитит; адаптер/расширение схемы — RP-02/04 (см. §8).

### 2.2 GameSession (`game-session.cjs`)

- Состояния: `Idle → Preparing → Active → SwitchingHost → Active → Closing → Closed`.
- Поля снимка: `sessionId`, `roomRef`, `hostId`, `hostEpoch`, `revision`, `participants[{id, roomOwner, mediaRole}]`, `gameTarget{id}`, `targetConsent{participantId, hostEpoch, targetId, acceptedAt}`, `inputPaused`, `pauseReason`, `switch`, `lastSwitch`.
- `prepare({roomRef, hostId, participants})`: только из `Idle`; проверка участников/уникальности/хоста; `hostEpoch=0`.
- `activate({participantId, target, consent:true})`: только из `Preparing`; без `consent===true` → `CONSENT_REQUIRED`; `hostEpoch=1`, фиксируется согласие на цель.
- Смена GameHost (транзакция):
  1. `proposeHostSwitch({participantId, newHostId})` — предложить может **любой участник** (не обязательно RoomOwner/GameHost); запрещено при `inputPaused`; `newHostId===hostId` → `INVALID_ARGUMENT`; `Active → SwitchingHost`, фаза `Proposed`.
  2. `confirmHostSwitch({participantId})` — подтверждают только старый и новый хост; дубликат/посторонний отвергаются; когда подтвердили оба → фаза `Confirmed`, deadline фазы перезапускается.
  3. Координатор между `confirm` и `fence` отзывает/нейтрализует старый ввод (`grant.transition → revoked`, `device.neutralized`).
  4. `fenceHostEpoch({switchId})` — только из `Confirmed`: `hostEpoch++`, `hostId=newHostId`, `gameTarget=null`, `targetConsent=null`, `inputPaused=true`, фаза `Fenced`, deadline на цель/согласие.
  5. `commitHostSwitch({participantId, target, consent:true})` — только новый хост, только с явным согласием: задаёт цель/согласие, `inputPaused=false`, `Active`; `switch` уходит в `lastSwitch`.
- Ошибка/таймаут (`abortHostSwitch`, `rejectHostSwitch`, `poll` по deadline):
  - до fence: rollback к старому хосту, но **epoch всё равно увеличивается** (`hostEpoch++`), `targetConsent=null`, `inputPaused=true`, `pauseReason=HOST_SWITCH` — старые права недействительны;
  - после fence: остаётся новый хост, `inputPaused=true`, `gameTarget=null`, `targetConsent=null`; старый хост прав не получает;
  - выход из safe pause — только `resumeInput({participantId: hostId, consent:true, target?})` (после pre-fence rollback можно без повторной цели, consent обязателен; после post-fence нужна цель).
- `changeTarget`: смена цели активным хостом → `inputPaused=true` (`TARGET_CHANGED`), согласие на цель сбрасывается; повторный ввод только через `resumeInput(consent:true)`. `pauseInput(reason)` — явная пауза с причиной.
- `close({reason})`: `Closing → Closed`, идемпотентно для `Closed`, из `Idle` → `INVALID_STATE`.
- Room/Media не входят в FSM: `roomRef` и атрибуты участников неизменны при смене хоста.

### 2.3 GrantManager (`grants.cjs`)

- Состояния: `None → Offered → Accepted → Active ↔ Paused → Revoked/Expired → None` (`None` = отсутствие живого grant; завершённые записи в `history`, `stateOf()` возвращает `None`).
- Привязка: `sessionId`, `hostEpoch`, `participantId`, `slot` (1..8), `mode` (`pad|keyboard|mouse`). Каждая выдача: `grantId` (уникальный, с проверкой коллизий) и монотонный `generation` (не сбрасывается при expiry/revoke/fence).
- Таймеры (по умолчанию как в текущем PlaySession `WAIT/START/LIVE`, переопределяются): `offerTtlMs=40000` (только `Offered`), `acceptTtlMs=12000` (только `Accepted`), `activeLeaseMs=350` (только `Active`; продлевается только валидным `admitInput`). `Paused` не имеет active lease и не истекает по времени. Граница: `now >= deadline` — истечение (строго до deadline — ещё валидно).
- Методы: `offer`, `accept`, `activate`, `pause`, `resume`, `decline`, `revoke`, `revokeAll`, `fenceEpoch`, `close`, `poll`, `admitInput`, `get/stateOf/list/findByParticipant/ended`.
- Fencing: `admitInput` проверяет `sessionId → epoch → живой grant/generation → deadline → round → state → seq`. Старый `grantId`/`generation` → `STALE_GENERATION`, старый `epoch` → `STALE_EPOCH`, чужая/закрытая сессия → `STALE_SESSION`, пакет прошлого pause-раунда → `STALE_GENERATION(detail:'ROUND')` даже в `Paused`, неповторяющийся `seq` → `SEQUENCE_ERROR`, повторный `accept`/`activate`/`pause` → `INVALID_STATE` без мутации.
- `pause`: `Active→Paused`, `round++`, lease сбрасывается; `resume`: только сам участник и только с текущим `round`, `round` не меняется, `seq` начинается заново; `grantId`/`generation` сохраняются (пауза — не новая выдача).
- `decline` — Offered/Accepted → `Revoked(USER_REVOKE)`; `revokeAll(reason, {participantId?, mode?})` — массовый отзыв с одной причиной; `fenceEpoch(newEpoch, {reason})` — отзыв всех живых grant и смена epoch; `close` — `SESSION_CLOSED` + закрытие менеджера.
- Ёмкость/владелец: один владелец слота (живые grant на слот от другого участника → `NO_SLOT/SLOT_OCCUPIED`); один участник — один слот (`CONFLICT/PARTICIPANT_OTHER_SLOT`); один живой grant на `(participant, mode)` (`CONFLICT/GRANT_EXISTS`); K+M эксклюзивны по умолчанию (`CONFLICT/KEYBOARD_EXCLUSIVE|MOUSE_EXCLUSIVE`), отключается опцией `exclusiveKeyboardMouse:false`.
- **Границы ответственности:** GrantManager не создаёт/не удаляет устройства. Нейтрализация/освобождение устройства выполняются координатором при `Paused/Revoked/Expired`; destroy — только в DeviceManager по явным причинам.

### 2.4 TurnManager (`turns.cjs`)

- Состояния: `NoTurn → Assigned → Running → Expired/Returned → NoTurn`.
- Методы: `invite({participantId, slot, ttlMs?, turnMs?})`, `accept({participantId, turnId, generation})`, `extend({extraMs})`, `returnTurn({participantId?, reason})`, `repeat({participantId?, slot?})`, `reassign({toParticipantId, slot})`, `cleanup()`, `poll()`, `fenceEpoch()`, `close()`, `current/isRunningFor/status`.
- `Assigned`: таймер invitation (`inviteTtlMs=15000`). `accept` (только сам участник, строго до deadline) → `Running`, `deadline = now + turnMs` (по умолчанию `turnTtlMs=30000`). `extend` только в `Running` и до deadline, с потолком `maxTurnMs` (`UNSUPPORTED/TURN_LIMIT`); на границе deadline расширение уже отвергается (`EXPIRED/TURN_EXPIRED`).
- `returnTurn` → `Returned` (по умолчанию `USER_REVOKE`); `poll` на deadline → `Expired(TURN_EXPIRED)`; `repeat` после завершения создаёт новый `Assigned` с новым `turnId`/`generation` тому же участнику (по умолчанию последнему); `reassign` завершает живой ход (`Returned/USER_REVOKE`) и создаёт новый `Assigned` другому участнику; `cleanup` истекает просроченный ход и очищает архив `lastEnded`, сохраняя `lastParticipantId/lastSlot` для `repeat`.
- Turn lease не зависит от transport/session lease: менеджер не знает о GrantManager/транспорте. Отзыв ввода при истечении/возврате хода делает координатор; устройство при этом только нейтрализуется.

### 2.5 SlotTable (`slots.cjs`)

- ровно 8 логических слотов 1..8 (отдельно от XInput 0..3); слот имеет одного владельца; один участник — не более одного слота;
- `assign` (назначение хоста) → `NO_SLOT/SLOT_OCCUPIED` или `CONFLICT/PARTICIPANT_OTHER_SLOT`/`INVALID_ARGUMENT`; `allocate` — первый свободный слот или `NO_SLOT/ALL_SLOTS_OCCUPIED`; `release`;
- права `pad`, `keyboard`, `mouse` раздельные: `grantPermission({slot, participantId, type, grantId, generation})` вызывается координатором только после принятия grant гостем; `revokePermission({slot, type, grantId})` отвергает отзыв с чужим `grantId` (`STALE_GENERATION`), чтобы старое событие не сняло новое право; `clearAll(reason)`.

### 2.6 DeviceManager и MockDeviceBackend (`devices.cjs`)

- Состояния устройства: `Absent → Creating → ConnectedNeutral ↔ ConnectedActive → Destroying → Absent`; `Failed` (нейтрализация/диагностика/управляемое восстановление).
- Запись устройства: `deviceId`, `identityKey` (стабильный ключ для backend; формат `link-…`, ≤64 символов), `type`, `profile`, `ownerEpoch`, `logicalSlot`, `participantId`, `backendHandle`, `xinputIndex` (только pad, 0..3), `activeGrantId`, `activeGeneration`, `leaseDeadline`, `fault`.
- Identity: ключ переиспользования `(hostEpoch, type, pad:slot | shared:keyboard/mouse)`:
  - одинаковый тип + epoch + слот (для pad) / общий K/M → тот же `deviceId`, `identityKey`, handle, `xinputIndex`; смена владельца или same-type профиля не пересоздаёт устройство;
  - `rebuildDevice(oldId, {type:newType,...})` — только смена типа: `destroy(TYPE_CHANGED)` → новое устройство с новым `deviceId`/`identityKey`; тот же тип → `INVALID_ARGUMENT/SAME_TYPE`;
  - epoch fence (`fenceEpoch`, host switch) и `closeSession` уничтожают устройства старой эпохи (`HOST_SWITCH`/`SESSION_CLOSED`), освобождая XInput-индексы.
- `ensureDevice({type, profile?, slot, participantId, epoch})`: создаёт (`Absent→Creating→ConnectedNeutral`) или переиспользует; отказы профиля/типа → `UNSUPPORTED/DEVICE_PROFILE_UNSUPPORTED`; нет XInput-индекса → `NO_SLOT/NO_XINPUT_SLOT` **без** оставления `Failed`-записи и без вытеснения чужих устройств; backend-ошибка создания → `Failed` (`DEVICE_CREATE_FAILED`), `recover()` повторяет создание.
- `activate(deviceId, {grantId, generation, participantId, epoch, slot, leaseMs})`: `ConnectedNeutral→ConnectedActive`; проверяет epoch/владельца/слот; backend `arm(handle, generation)`. `applyInput`: проверяет `sessionId/epoch/grantId/generation`, lease (на границе — watchdog-нейтрализация и `EXPIRED`), передаёт backend только `generation` + нормализованный report (≤1024 байт JSON); backend-сбой → `Failed` + попытка `neutralize`.
- `neutralize(deviceId, {reason, generation})` / `release`: `ConnectedActive→ConnectedNeutral` или идемпотентно для `ConnectedNeutral`; сохраняет device identity; backend `neutralize` очищает armed generation и lastReport; ошибка нейтрализации → `Failed` (`DEVICE_NEUTRAL_TIMEOUT`/`NEUTRAL_FAILED`), диагностика `device.failed`/`device.watchdog(neutralObserved:false)`.
- `poll`: watchdog по `leaseDeadline` (`now >= deadline`): активное устройство нейтрализуется (`DEVICE_LEASE_EXPIRED`, событие `device.watchdog`), **не** уничтожается. `recover(deviceId)`: `Failed → ConnectedNeutral` (health + neutralize или повтор create), identity сохраняется.
- `destroy(deviceId, {reason})`: разрешённые причины только `SESSION_CLOSED`, `TYPE_CHANGED`, `HOST_SWITCH`, `BACKEND_FAILURE` (иначе `UNSUPPORTED/DESTROY_REASON`); активное устройство сначала нейтрализуется; backend `destroyDevice` гарантирует neutral; запись удаляется, XInput-индекс и identity-slot освобождаются; повторный destroy → `NOT_FOUND`. Для диагностики `TYPE_CHANGED → TARGET_CHANGED`, `BACKEND_FAILURE → BACKEND_ERROR`; исходная причина действия сохраняется в `destroyReason`.
- `MockDeviceBackend`: `xinputLimit=4`, `physicalXInput=[0]` по умолчанию (физический pad занимает XInput 0), `profilesByType` по allowlist HIDMaestro (`xbox-360-wired`, `keychron-q6`, `logitech-g502-hero`), один общий экземпляр keyboard/mouse, счётчики/статистика, точки отказа `injectFault(handle,{apply,neutralize,health,destroy})`, `injectFault(null,{create})`, `clearFault`, `health`, `device`, `info`. Контракт совпадает с будущим HIDMaestro DeviceHost (`probe/info`, `create`, `arm/apply`, `neutralize`, `destroy`, `health`), но это **mock**, не доказательство реального драйвера.

### 2.7 PlayCoordinator (`coordinator.cjs`)

Композиция FSM для детерминированных сквозных сценариев (хост-сторона):

- `prepareSession`, `activateSession` → синхронизируют `hostEpoch` всех менеджеров (`#syncEpoch`).
- `offerGrant({participantId, slot, mode, actorId})`: только `Active` и не `inputPaused`; `actorId === hostId`; при `turnRequired` нужен `Running`-ход этого участника с тем же слотом; `SlotTable.assign` (назначение хоста) → `GrantManager.offer`; при отказе назначенный слот освобождается; право не выдаётся до `accept`.
- `acceptGrant({participantId, grantId, generation})`: `GrantManager.accept` → `SlotTable.grantPermission` → `DeviceManager.ensureDevice` → `DeviceManager.activate` → `GrantManager.activate`; при отказе устройства (`NO_SLOT/NO_XINPUT_SLOT`, backend) grant отзывается, право и слот освобождаются, существующие устройства не затрагиваются.
- `applyInput({participantId, epoch, grantId, generation, round, seq, report})`: проверка сессии/паузы/epoch/хода → `GrantManager.admitInput` → `DeviceManager.applyInput`; ошибка устройства → grant отзывается (`BACKEND_ERROR`/`DEVICE_LEASE_EXPIRED`), устройство нейтрализуется/`Failed`.
- `pauseGrant` / `resumeGrant` / `revokeGrant` / `declineGrant`: пауза и отзыв нейтрализуют устройство (identity сохраняется), отзыв освобождает право и слот; resume восстанавливает устройство (при `Failed` — `recover`), требуется текущий `round`; при `pause` сбой нейтрализации → grant отзывается.
- Ходы: `inviteTurn` / `acceptTurn` / `extendTurn` / `returnTurn` / `repeatTurn` / `reassignTurn`; завершение/истечение хода → `revokeAll(TURN_EXPIRED|USER_REVOKE, participant)` → нейтрализация устройств → освобождение слота; устройства не уничтожаются. При `reassign` старый ввод отзывается до назначения нового слота.
- Host switch: `proposeHostSwitch` → `confirmHostSwitch` (при готовности обоих: `revokeAll(HOST_SWITCH)` + нейтрализация → `session.fenceHostEpoch` → `#syncEpoch`: fence/fence/fence grant/turn/device + очистка слотов) → `acceptHostTarget` (коммит цели/согласия) → `Active`; `rejectHostSwitch` / `abortHostSwitch` / таймаут в `poll` → `#afterAbort`: отзыв ввода, нейтрализация, fence эпохи (destroy старых устройств), `inputPaused=true`.
- `resumeSessionInput`, `changeTarget`, `pauseSessionInput`, `stopAllInput`: смена цели/пауза сессии отзывают весь ввод с указанной причиной и освобождают слоты; устройства остаются `ConnectedNeutral` в той же эпохе; `resumeSessionInput` требует явного `consent:true`.
- `poll()` (детерминированный планировщик): `session.poll` → при abort очистка/fence; `turns.poll` → revoke/neutral; `grants.poll` → cleanup; `devices.poll` → watchdog-нейтрализация + отзыв связанного grant; финальная очистка idle-слотов. Ленивые истечения внутри `GrantManager` подхватываются `#reconcile()` по истории grant, поэтому «забытые» места/активные устройства не остаются.
- `closeSession()`: `revokeAll(SESSION_CLOSED)` + нейтрализация → `turns.close` → `devices.closeSession` (destroy всех) → `slots.clearAll` → `session.close` (Closed).
- `#cleanupEnded` идемпотентен (множество обработанных `grantId`), повторно не эмитит события.

### 2.8 Адаптер `adapter.cjs`

Read-only преобразование текущего `PlaySession`-снимка (`craftlink.play.v1`) в термины модели: `legacyModeDevices` (`pad→[pad]`, `pointer→[mouse]`, `actions→[keyboard]`, `both→[keyboard,mouse]`), `legacyPhaseToState` (`watch→None`, `offered→Offered`, `waiting/starting→Accepted`, `active→Active`, `paused→Paused`), `legacyReasonToModel`, `fromLegacyPeer`, `fromLegacySnapshot`. Адаптер **не подключён** к `session.cjs`/`ipc.cjs` и не меняет сетевое поведение; предназначен для RP-02/04.

---

## 3. Решения и причины

1. **Отдельные FSM + координатор, без смешивания состояний.** `GameSession`, `GrantManager`, `TurnManager`, `SlotTable`, `DeviceManager` не вызывают друг друга напрямую; транзакции (host switch, turn expiry → revoke → neutral, capacity rollback) живут в `PlayCoordinator`. Это соответствует границам ответственности handoff 01 и позволяет тестировать каждый FSM изолированно.
2. **Детерминированное время и явный `poll()`.** Никаких `setTimeout`/`performance.now`/Electron: `ManualClock` + deadline-проверки. Это даёт точные граничные тесты (`now === deadline` — истечение) и исключает скрытые фоновые таймеры; реальный планировщик (интервал ~40 мс, как в `ipc.cjs`) подключается на RP-02/03.
3. **`generation` — глобальный монотонный счётчик менеджера.** Не сбрасывается при expiry/revoke/fence/новой эпохе, поэтому повторная выдача и новый epoch всегда получают новый `grantId`/`generation`, а старые события отвергаются как `STALE_GENERATION`. `grantId` дополнительно проверяется на коллизии.
4. **Pause не равен revoke.** `Paused` сохраняет `grantId`/`generation` и слот, не имеет active lease, но вводит `round+1`; `resume` требует текущий `round` и участника-владельца. Так кратковременная пауза (фокус/видео) не уничтожает устройство и не плодит новые grant, но старые пакеты ввода отсекаются по `round`.
5. **Отдельные таймеры.** Offer deadline, accept deadline, active lease и turn deadline — независимые поля/таймеры; turn lease не зависит от transport/grant lease. Истечение grant не завершает ход; истечение хода отзывает grant (end state `Revoked`, причина `TURN_EXPIRED`) и нейтрализует устройство, но не удаляет его.
6. **Host switch — согласованная транзакция.** Подтверждают старый и новый хост; любой участник может предложить (не только RoomOwner/GameHost); старый ввод отзывается/нейтрализуется до `fence` и до новых grant; при сбое до fence epoch всё равно увеличивается (rollback без старых прав), при сбое после fence остаётся новый хост в safe pause; выход из паузы только явным `resume` с согласием.
7. **Единый источник идентичности устройства.** Ключ `(epoch, type, pad:slot | shared:keyboard/mouse)`: смена владельца и same-type профиля сохраняют `deviceId/identityKey/handle/xinputIndex`; смена типа — только явный `rebuildDevice` (destroy `TYPE_CHANGED` + create). Смена epoch (host switch) и конец сессии уничтожают устройства (согласно runbook 11 RP-03 «destroy at close/type change/host change»), при этом обычные pause/revoke/expire/watchdog делают только `neutralize`.
8. **Логические слоты 1..8 отдельно от XInput 0..3.** `SlotTable` хранит места/владельцев/права; `MockDeviceBackend` — реальную ёмкость XInput с учётом физических геймпадов (по умолчанию 1 физический + максимум 3 виртуальных). Слот 8 может владеть keyboard/mouse без XInput-индекса; XInput-ёмкость проверяется при создании pad и даёт `NO_SLOT/NO_XINPUT_SLOT` с откатом слота/права.
9. **K+M эксклюзивны по умолчанию.** Один общий системный keyboard/mouse на хост; отдельные разрешения `pad`, `keyboard`, `mouse`; `keyboard` и `mouse` — независимые эксклюзивные ресурсы (например, P1 держит keyboard, P2 — mouse). Опция `exclusiveKeyboardMouse:false` оставлена для будущих явных политик, по умолчанию выключена.
10. **Диагностический хук без зависимости от `src/diag`.** Модель не импортирует диагностический модуль; причины нормализуются по копии списка RP-00, совпадение контролируется тестом. Это позволяет использовать модель в изоляции и подключить эмиттер на RP-03/04 без циклических зависимостей.
11. **Минимальная интеграция с существующим кодом.** `PlaySession`/`PlayIPC`/`device.cjs`/renderer не изменялись, чтобы не ломать сложную сетевую логику (realtime/pending/repair), авторизацию и текущие 41 play-тест. Новые модули — параллельная основа; `adapter.cjs` готовит миграцию. Единственное изменение существующего файла — `src/install-integrity.cjs`: существующий тест `library-package.test.cjs` требует, чтобы каждый `src/play/**/*.cjs` входил в фиксированный инвентарь установки (иначе упаковка/тест падают).

---

## 4. Изменённые и созданные файлы

| Путь | Действие | Содержание |
|---|---|---|
| `src/play/model/reasons.cjs` | создан | `REASON_CODES` (1:1 с RP-00), `ERROR_CODES`, `ok/fail`, валидаторы, `createEmitter`, `snapshotData` |
| `src/play/model/clock.cjs` | создан | `ManualClock` / `createManualClock` |
| `src/play/model/game-session.cjs` | создан | `GameSession` FSM + транзакция смены хоста + safe pause |
| `src/play/model/grants.cjs` | создан | `GrantManager` FSM, таймеры, fencing, K+M/слот-эксклюзивность |
| `src/play/model/turns.cjs` | создан | `TurnManager` FSM: invite/accept/extend/return/repeat/reassign/cleanup |
| `src/play/model/slots.cjs` | создан | `SlotTable`: слоты 1..8, владелец, раздельные права |
| `src/play/model/devices.cjs` | создан | `DeviceManager` + `MockDeviceBackend`, identity, watchdog, `Failed/recover`, destroy |
| `src/play/model/coordinator.cjs` | создан | `PlayCoordinator`: сквозные транзакции и `poll()` |
| `src/play/model/adapter.cjs` | создан | read-only адаптер `craftlink.play.v1 → модель` |
| `src/play/model/index.cjs` | создан | публичный экспорт модели |
| `tests/play-state-machines.test.cjs` | создан | 16 unit-тестов (1461 строк) по gate RP-01B |
| `src/install-integrity.cjs` | изменён (+10 строк) | 10 новых `resources/app/src/play/model/*.cjs` добавлены в фиксированный инвентарь (112 → 122 записи; +`BUILD-INFO.json` = 123 ≤ 128) |
| `docs/RP-01B_STATE_MACHINE_RU.md` | создан | этот отчёт |

**Не изменялись:** `src/play/session.cjs`, `ipc.cjs`, `device.cjs`, `protocol.cjs`, `overlay*`, renderer, `src/main.cjs`, `src/diag/*`, `package.json`, `package-lock.json`, `node_modules`, `third-party-sources/HIDMaestro/*`, `native/*`, документы RP-00/RP-01A. (Изменения `session.cjs`/`ipc.cjs`/`main.cjs`/renderer в `git status` относятся к ранее выполненному RP-00 и не затрагивались.) Коммитов/push не было.

---

## 5. Фактические команды и результаты (23.12.2026)

Окружение: Windows 10 Pro 22H2 x64, Node v26.15.0 (по выводу `node --test`), процесс не elevated. Все команды — из `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`.

| Команда | Результат |
|---|---|
| `node scripts/check.cjs` (до изменений) | `Syntax OK: 461 JavaScript files.` |
| `node scripts/check.cjs` (после) | **PASS**: `Syntax OK: 472 JavaScript files.` (10 модулей + 1 тест) |
| `node --test tests/play-session.test.cjs tests/play-ipc.test.cjs tests/play-controller.test.mjs` (baseline) | **PASS**: 41 / 41 (pass 41, fail 0, skipped 0) |
| `node --test tests/play-state-machines.test.cjs` | **PASS**: tests 16, pass 16, fail 0, cancelled 0, skipped 0, todo 0 (~113 мс) |
| `node --test tests/play-session.test.cjs tests/play-ipc.test.cjs tests/play-controller.test.mjs tests/diagnostics.test.cjs` | **PASS**: tests 56, pass 56, fail 0, skipped 0 |
| `node --test tests/library-package.test.cjs tests/install-integrity.test.cjs tests/play-state-machines.test.cjs` | **PASS**: tests 26, pass 26, fail 0, skipped 0 |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` (первый прогон) | **FAIL 1**: `library-package.test.cjs` → `Source file missing from installation inventory: model/adapter.cjs` (новые файлы `src/play/model/*.cjs` отсутствовали в фиксированном инвентаре `src/install-integrity.cjs`) |
| после добавления 10 записей в `src/install-integrity.cjs`: `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | **PASS, exit code 0**: tests 799, pass 796, fail 0, cancelled 0, skipped 3, todo 0, duration ~168 878 мс |
| Природа 3 skipped | существующие опциональные тесты: `optional local archive imports…` ×2 и `native bridge exposes only loopback credentials…`; не связаны с RP-01B (совпадает с RP-00) |
| Базовый полный набор до RP-01B (из RP-00) | 783 tests / 780 pass / 0 fail / 3 skipped; после RP-01B +16 тестов = 799 / 796 / 0 / 3 |

Временные журналы прогонов — только в `C:\Users\Admin\AppData\Local\Temp\opencode\` (`rp01b-full-test.log`); в репозиторий не копировались. Фоновых процессов RP-01B не осталось (два `node.exe` `context7-mcp` в системе существовали до начала работы).

---

## 6. Gate RP-01B — трассировка требований к тестам

| Требование gate | Тест в `tests/play-state-machines.test.cjs` | Факт |
|---|---|---|
| 50 последовательных regrant/turn циклов; новые `grantId`/`generation`; старые события не применяются; нет stale seats | `Gate 50 циклов regrant/turn: …` | PASS: 50 циклов (B/C чередуются на слоте 2; чётные — истечение хода на точной границе, нечётные — возврат гостем), 50 уникальных `grantId`/`turnId`, `generation` строго возрастают, replay прошлого цикла отвергнут, `liveCount=0`, слот свободен, `bindings=0`, pad один и тот же (`created=1`, `neutralized≥50`, `destroyed=0`) |
| 20 истечений offer + повторный offer/accept тому же участнику, UI/overlay-независимо | `GrantManager: граница offer deadline, 20 истечений offer…`; `20 истечений offer в координаторе…` | PASS: граничный offer (`t=deadline-1` жив, `t=deadline` → `EXPIRED/OFFER_EXPIRED`); 20 циклов offer→expiry→reoffer→accept→activate→revoke в `GrantManager` (41 выдача, 21 expiry, 20 accept/activate/revoke, 40+ уникальных id); в координаторе 20 `OFFER_EXPIRED`, слот освобождается, устройство не создаётся до accept, повторный accept использует ту же identity keyboard |
| Смена профиля/устройства без потери сессии; same-type identity сохраняется; type change → destroy/recreate | `Смена профиля/владельца/типа: …` | PASS: смена владельца B→C (pad slot 2) и same-type профиль (`xbox-360-wired`→`xbox-360-alt`) сохраняют `deviceId/identityKey/backendHandle`, `backend.stats.created=1`, `destroyed=0`; неподдерживаемый/чужой профиль → `UNSUPPORTED` без мутации; `rebuildDevice` pad→keyboard: `destroyReason=TYPE_CHANGED`, новый `deviceId/identityKey`, XInput-индекс освобождён, сессия `Active`; прямой `DeviceManager.updateProfile/assignOwner` из `ConnectedActive` авто-нейтрализуют с сохранением identity |
| Stale/duplicate/replayed/old-epoch/old-grant пакеты отвергаются | `GrantManager: pause/resume round fencing…`; `Координатор: duplicate/replay/stale…`; `TurnManager: …` | PASS: `STALE_SESSION`, `STALE_EPOCH`, `STALE_GENERATION` (id/generation/round), `SEQUENCE_ERROR`, `INVALID_STATE` на дубликаты accept/activate/pause/revoke; счётчик `appliedCount` backend не растёт; повторный revoke не эмитит второе событие; после host switch старый epoch → `STALE_EPOCH`, старый grant → `STALE_GENERATION` |
| Таймеры на границе deadline; extend/repeat/reassign; Space/раунд не отзывают без причины | `TurnManager: …`; `Turn lease независим от transport lease…`; `Ленивое истечение…` | PASS: invite deadline (`t=999` жив, `t=1000` → `EXPIRED/TURN_EXPIRED`), running deadline (`return` до границы; `extend` на границе → `EXPIRED`), `extend +1000`/over-limit `UNSUPPORTED/TURN_LIMIT`, `repeat` после return/expiry, `reassign` во время live-хода, `cleanup`; Space (mask 64) и смена игрового `gameRound` — обычный ввод, grant/turn остаются Active/Running; pause/resume меняет только `round`, без новых `grantId/generation`; все end-события имеют явную причину из `REASON_CODES` (не `UNKNOWN`) |
| Host switch A→B→C→A: старый ввод прекращён до активации нового; voice/room независимы; fail mid-switch → safe pause | `Host switch A->B->C->A…`; `Host switch failure: …` | PASS: 3 перехода (A→B→C→A, epoch 1→2→3→4), предлагает участник D (не RoomOwner/GameHost), подтверждают старый и новый хост; во время `SwitchingHost` ввод отвергается, после confirm старые grant отозваны/устройства нейтрализованы и уничтожены до `session.host_switch.fenced`, новые grant активны только после fence; `roomRef='room-sw'`, атрибуты `roomOwner/mediaRole` сохранены, событий `room.*`/`media.*` нет; timeout до confirm → rollback к A, epoch+1, `inputPaused=true`, старые пакеты `STALE_EPOCH`, слоты/устройства очищены, resume только с consent; timeout после fence → остаётся C, epoch без изменений, `gameTarget=null`, `inputPaused=true`, resume только C с новой целью; reject новым хостом → rollback + safe pause |
| Слоты 1..8 vs XInput 0..3; physical pad + 2 virtual; capacity `NO_SLOT`; эксклюзивные K+M; раздельные права | `Логические слоты 1..8 vs XInput 0..3…` | PASS: `SlotTable` 8 слотов, 9-й → `NO_SLOT/ALL_SLOTS_OCCUPIED`, занятый слот → `NO_SLOT/SLOT_OCCUPIED`, второй слот участнику → `CONFLICT/PARTICIPANT_OTHER_SLOT`; physical XInput 0 + 2 виртуальных (индексы 1,2), третий виртуальный занимает 3 (4 total), четвёртый → `NO_SLOT/NO_XINPUT_SLOT` с откатом слота/права, существующие 3 pad не тронуты; K+M: P2 keyboard при P1 keyboard → `CONFLICT/KEYBOARD_EXCLUSIVE`, P1 mouse при P2 mouse → `CONFLICT/MOUSE_EXCLUSIVE`, после отзыва keyboard P1 → P2 keyboard получает тот же общий keyboard device; права pad/keyboard/mouse раздельные; слот 8 без XInput может владеть keyboard; `physicalXInput=[0,2]` → только индексы 1,3, третий pad → `NO_SLOT/NO_XINPUT_SLOT` без `Failed`-записи |
| Neutralize сохраняет identity; destroy удаляет; watchdog/failed backend → neutral | `DeviceManager: neutralize сохраняет identity…` | PASS: neutralize → `ConnectedNeutral`, те же `deviceId/identityKey/handle/xinputIndex`, backend не destroyed, повторный neutralize идемпотентен, старый generation не применяется (backend `STALE_GENERATION`/`INVALID_STATE`); watchdog на точной границе lease → neutral + `device.watchdog(neutralObserved:true, DEVICE_LEASE_EXPIRED)`, identity сохранена; ошибка backend при apply → `Failed/BACKEND_ERROR` + успешная нейтрализация, `recover()` → `ConnectedNeutral`; ошибка нейтрализации при watchdog → `Failed/DEVICE_NEUTRAL_TIMEOUT`, `device.watchdog(neutralObserved:false)`, `recover()`; `destroy('USER_REVOKE')` → `UNSUPPORTED/DESTROY_REASON`; `destroy('BACKEND_FAILURE')` → `Absent`, backend destroyed, XInput-индекс свободен, повторный destroy → `NOT_FOUND`, новое устройство получает новый `deviceId/identityKey` и тот же освобождённый индекс; destroy активного устройства сначала нейтрализует |
| Ленивое истечение без `poll()` не оставляет stale-состояний | `Ленивое истечение offer/lease…` | PASS: `acceptGrant` на границе offer → `EXPIRED/OFFER_EXPIRED` и слот освобождён; истёкший active grant подхватывается следующим `offerGrant`: `HEARTBEAT_TIMEOUT`, устройство `ConnectedNeutral`, слоты/привязки очищены; `proposeHostSwitch` при `inputPaused` → `INVALID_STATE` |
| Причины/хук согласованы с RP-00 | `RP-01B: reason codes совпадают…`; `Адаптер craftlink.play.v1…` | PASS: `REASON_CODES` deep-equal `src/diag/schema.cjs`; неизвестная причина → `UNKNOWN`; throwing hook не ломает переходы; read-only адаптер корректно отображает legacy-снимок, `PlaySession` остаётся доступным |

Все проверки — **L0/mock**; реальные системные устройства, HIDMaestro runtime, Windows XInput/Raw Input, установка драйвера и подпись **не проверялись** (`NOT RUN / BLOCKED`).

---

## 7. Что интегрировано в PlaySession и что осталось на RP-02/03

**Интегрировано минимально и безопасно:**
- новые модули доступны через `require('./src/play/model/index.cjs')` (CommonJS) и добавлены в `src/install-integrity.cjs`, чтобы упаковочный инвентарь и `library-package.test.cjs` принимали их;
- `adapter.cjs` даёт read-only мост от снимков текущего `PlaySession` к модели;
- **в рантайм `PlaySession`/`PlayIPC` новые FSM не подключены**: `src/play/session.cjs`, `ipc.cjs`, `device.cjs`, `protocol.cjs`, `renderer/*` не изменялись; текущее сетевое поведение, авторизация, PlayWire, overlay и приватность не затронуты. Это осознанное решение: полная замена `PlaySession` (realtime/pending/repair/legacy negotiation) в RP-01B была бы рискованной и относится к RP-02/04.

**Осталось на RP-02 (Input Hub, профили участников, hotplug):**
- подключить `PlayCoordinator`/FSM как основу хостовой и гостевой модели в `main.cjs`/`ipc.cjs` (с адаптером и поэтапной заменой legacy-путей);
- Input Hub: профили всех участников, миграция `craftlink.controller.v1` с тестами, выбор физического устройства/мэппинга/чувствительности/мёртвых зон без invitation/capture, смена профиля на активном ходе через pause→neutral→новый полный snapshot (через координатор, не прямой мутацией DeviceManager);
- hotplug/remap физических устройств и виртуальных выходов, защита от capture loop (не захватывать собственные виртуальные устройства LINK), резервирование хоткеев, политика фокуса/overlay;
- связать `poll()` с реальным планировщиком (интервал как в текущем `ipc.cjs` 40 мс) и события `onEvent` — с диагностическим эмиттером (с маппингом `mode` или расширением схемы, см. §8);
- UI-интеграция слотов/прав/таймеров и reason chain.

**Осталось на RP-03 (нативный DeviceHost):**
- реализовать `HidMaestroBackend` (C# .NET 10 DeviceHost) под тот же контракт, что `MockDeviceBackend` (`info/probe` без `HMContext`, `createDevice`, `arm/applyInput`, `neutralize`, `destroyDevice`, `health`), с allowlist профилей `xbox-360-wired`/`keychron-q6`/`logitech-g502-hero`;
- restricted local IPC (ACL/private pipe, без TCP/произвольных путей/команд), lease/watchdog, neutralization ACK и наблюдение нейтрализации, emergency stop независимо от Electron, реальное перечисление XInput 0..3 и физических геймпадов/hotplug;
- заменить legacy `src/play/device.cjs` (оконный helper `bin/link-play.exe`) на DeviceManager-фасад после доказанного POC/cutover; реальные HM01–HM15/A01–A17 и production signing остаются BLOCKED до согласия владельца и одноразовой ВМ.

**Дальше по плану (не RP-01B):** RP-04 transport v2 (sessionId/hostEpoch/grantId/generation/seq, stale-фильтрация, ACK/repair, watchdog); RP-05 сетевой host switch/топология; RP-06 UI/overlay; RP-07 удаление LINK SDK/legacy; RP-08 полевые испытания.

---

## 8. Открытые риски и долги

1. **Только mock/L0.** Поведение реального HIDMaestro (XInput enumeration, физические контроллеры, K+M, драйвер, watchdog при падении DeviceHost) не проверялось; `MockDeviceBackend` не доказывает runtime. HIDMaestro POC и production signing — `NOT RUN / BLOCKED` (нужно согласие владельца на одноразовую ВМ; см. RP-01A).
2. **Несоответствие enum `mode` в диагностической схеме.** `src/diag/schema.cjs` `play.grant.transition.mode` принимает legacy `pad|pointer|actions|both|none`, а модель использует `pad|keyboard|mouse`. До подключения эмиттера (RP-02/04) нужен маппинг в адаптере (`keyboard→actions`, `mouse→pointer`, комбинация→`both`) или расширение схемы с миграцией; сейчас события модели в `DiagnosticsManager` не пишутся.
3. **Дефолтные таймеры не измерены.** `offer 40 с / accept 12 с / active lease 350 мс` взяты из текущего `PlaySession` (`WAIT/START/LIVE`), а turn — 15 с/30 с/10 мин. Для RP-03/04 нужны измерения RTT/jitter и согласованный watchdog-бюджет (≤500 мс после последнего валидного heartbeat в контролируемом тесте).
4. **Нет реального планировщика.** Модель требует периодического `poll()`; координатор подчищает ленивые истечения при следующей операции (`#reconcile`), но без внешнего таймера события истечения/таймаута host switch не возникнут самопроизвольно. Подключение к таймеру — RP-02/03.
5. **Прямые мутации `DeviceManager` вне координатора.** `updateProfile`/`assignOwner`/`rebuildDevice` в обход `PlayCoordinator` могут рассинхронизировать состояние grant (устройство станет `ConnectedNeutral`, а grant останется `Active`, из-за чего следующий `applyInput` безопасно отзовёт grant как `BACKEND_ERROR`). В тестах и будущем UI это нужно делать через координатор (pause/revoke → mutate → resume/new grant); стоит закрыть на RP-02 явным API координатора.
6. **Epoch fence уничтожает устройства.** По runbook 11 (RP-03) смена host epoch уничтожает устройства старой эпохи (`HOST_SWITCH`); identity сохраняется только внутри одной эпохи. Если позже потребуется переносить физическую identity HIDMaestro через смену хоста, это отдельное решение/тест на RP-03/05.
7. **Лимит фиксированного инвентаря.** `src/install-integrity.cjs` теперь содержит 122 записи (+`BUILD-INFO.json` = 123 при лимите `installer/care/integrity.go` 128). Осталось 5 свободных слотов; новые `src/play/*.cjs` или `src/library/*.cjs` потребуют либо увеличения лимита в Go-helper (согласованно с приложением), либо консолидации файлов — учитывать на RP-02/03.
8. **Незавершённая миграция PlaySession.** Текущий рантайм по-прежнему использует legacy `PlaySession` и оконный helper `bin/link-play.exe` (и старый LINK Gamepad SDK в репозитории); новые FSM работают параллельно. Двойной источник истины сохраняется до RP-02/04 и удаления legacy на RP-07; это ожидаемый долг, не регрессия.
9. **Семантика `Paused` и `turnRequired`.** В hot-seat режиме (`turnRequired:true`) grant можно получить только при `Running`-ходе этого участника и совпадающем слоте; в локальном мультиплеере (`turnRequired:false`, по умолчанию) turns не ограничивают grants. При переключении режимов в UI (RP-06) нужно явно выбирать политику и не смешивать её с media/room.

---

## 9. Следующий шаг — RP-02 (Input Hub, профили участников, hotplug)

Зависимости: RP-01B выполнен (L0); POC HIDMaestro по-прежнему требует отдельного согласия владельца на одноразовую ВМ и не является частью RP-02.

1. **Input Hub на основе модели:** подключить `PlayCoordinator`/FSM к `main.cjs`/`ipc.cjs` за существующим фасадом (feature-flag/адаптер), не ломая текущие `play-*` тесты; синхронизировать `poll()` с планировщиком и `onEvent` — с диагностикой (с маппингом режимов).
2. **Профили участников:** перенести/расширить `input-profiles.mjs` и `craftlink.controller.v1` (миграция с тестами), редактирование профилей без invitation/capture, смена физического устройства/мэппинга/deadzone/sensitivity, preview; смена профиля на активном ходе — только через `pause → neutralize → новый полный snapshot` с проверкой `grantId/generation/round`.
3. **Hotplug и разделение physical/virtual:** обнаружение физических контроллеров (browser Gamepad API, при необходимости ограниченный native capture на RP-03), резервирование хоткеев, защита от захвата собственных виртуальных выходов LINK, обновление `SlotTable`/`DeviceManager` без stale-слотов.
4. **API координатора для Input Hub:** добавить безопасные обёртки смены профиля/владельца (pause/neutral/re-arm) и явную политику `turnRequired`/режимов (Local Multiplayer / Hot Seat / Remote Control / Spectator).
5. **Тесты и отчёт:** unit-тесты миграции профилей, hotplug/remap, смены профиля без потери сессии и без stale-пакетов; `docs/RP-02_INPUT_HUB_RU.md` с фактическими PASS/FAIL/SKIP/BLOCKED и честной границей L0/мок.
6. **Параллельно (вне RP-02):** запросить у владельца точечное согласие на одноразовую ВМ для HM01–HM15/A01–A17 (RP-01A.3), не устанавливая драйвер на рабочий ПК.
