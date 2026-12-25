# RP-03 — нативный локальный DeviceHost, IPC, backend-адаптер и watchdog

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-03 (только этот этап; RP-04+ не начинали)  
**Дата:** 23.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 22H2 x64 (10.0.19045), процесс **не elevated**, Node v26.15.0  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Backend (решение владельца, не менялось):** HIDMaestro 2.4.2 (runtime-only форк `third-party-sources/HIDMaestro/`); альтернативы не рассматривались и не подключались.  
**Связанные документы:** `docs/RP-01B_STATE_MACHINE_RU.md`, `docs/RP-02_INPUT_HUB_RU.md`, `docs/RP-01A_POC_RU.md`, `docs/RP-01A_DRIVER_SAFETY_RU.md`, handoff 04/09/11/12/13. Прошлые отчёты не переписывались.

> **Граница доказательств:** RP-03 выполнен как **L0/mock + сборка нативного DeviceHost в temp**. Реальный `HMContext`, `CreateController`, `hmswd.exe`, установка драйвера, trust-store/реестр/службы/`GameInputSvc` не запускались и не изменялись; процесс не elevated. C# DeviceHost собран и проверен self-тестами и интеграционными тестами в режиме `--mock`; реальный backend на этом ПК возвращает типизированный `NEEDS_INSTALL` без создания `HMContext`. HM01–HM15/A01–A17, реальные системные устройства и production-подпись остаются `NOT RUN / BLOCKED` (см. §8–9).

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Нативный `DeviceHost` C# .NET 10 x64 (`native/virtual-input/DeviceHost/`) | **PASS (сборка + L0)** | `build.ps1`: exit 0, `dotnet` 10.0.405, артефакты только в `%TEMP%\opencode\devicehost-out`; исходники в `HostProtocol.cs`, `Backends.cs`, `HostEngine.cs`, `Program.cs`, `SelfTest.cs` |
| Framed JSON IPC только через private inherited stdin/stdout | **PASS** | Нет TCP/сокетов/путей/команд; лимит кадра 8192 байта; C# selftest `frame_validation`; Node raw-pipe тест (`FRAME_TOO_LARGE`, `INVALID_ARGUMENT FIELD`, EOF → exit 0) |
| Allowlist операций `hello/healthCheck/getInfo/probe/createDevice/applyInput/neutralizeInput/destroyDevice/emergencyStop/getDeviceState` | **PASS** | C# `HostOps`/`HostEngine`; Node `validateHostRequest`/`MockDeviceHost`; unknown op → `UNSUPPORTED/OP` |
| Строгая валидация: fencing `sessionRef/hostEpoch/ownerGeneration/leaseId`, `logicalSlot` 1..8, типы `gamepad\|keyboard\|mouse`, профили только `xbox-360-wired`/`keychron-q6`/`logitech-g502-hero`, отчёты в диапазонах, запрет raw HID/descriptors/путей/команд/HWND/сырых keycodes, отказ при unknown fields/op/oversize | **PASS** | C# selftest `protocol_and_info`, `frame_validation`, `fencing_token_session`, `report_validation`, `slots_profiles_capacity`; Node тесты `протокол/валидация…`, `слоты 1..8…` |
| `MockDeviceBackend` (C#) и `MockDeviceHost` (Node L0): lifecycle, счётчики, fault injection, identity, XInput capacity 0..3 | **PASS (mock)** | create neutral → apply → neutralize (identity сохраняется) → reapply (новый lease) → destroy; физический XInput 0 + 3 виртуальных (индексы 1,2,3), 4-й → `NO_SLOT/NO_XINPUT_SLOT` |
| `HidMaestroBackend` (C#): runtime-only гейт до создания `HMContext` | **PASS (гейт, без runtime)** | `HidMaestroBackend` без `--allow-real-backend` → `NOT_AUTHORIZED/REAL_BACKEND_NOT_ALLOWED`; с флагом на этом ПК `HMReadOnlyProbe` = `NEEDS_INSTALL`, `createDevice` → `NEEDS_INSTALL`/`DRIVER_NOT_READY`, `hmContextCreated=false`; `--probe-only` — read-only JSON |
| `DeviceHostClient` (Node): spawn с private pipes, request/reply correlation, deadlines, bounded queue, отклонение stale/malformed/oversize/лишних полей, typed ошибки, kill/cleanup при timeout/exit, без auto-fallback | **PASS** | Node тесты на fake transport (4 сценария нарушений + timeout + exit + `QUEUE_FULL` + фрагментированные ответы) и интеграционный spawn C# `--mock` |
| `HidMaestroBackend` (Node async-адаптер): `start/hello/healthCheck/getInfo/probe/createDevice/applyInput/neutralizeInput/destroyDevice/getDeviceState/emergencyStop/newLease/close` | **PASS (L0 + mock spawn)** | Fake transport (включая typed `NEEDS_INSTALL`) + реальный C# `--mock` через pipes |
| Совместимость с `PlayCoordinator`/`DeviceManager` через небольшой адаптер без переписывания модели | **PASS (L0)** | `DeviceHostModelBackend` (in-process `MockDeviceHost` поверх framed JSON) + `PlayCoordinator`: offer/accept/apply/pause/resume/revoke/re-apply/close, stale/revoked/epoch/sequence отклоняются до backend, XInput ceiling без вытеснения; см. §9 о async-подключении реального spawn |
| Watchdog/lease (монотонный, 400 мс по умолчанию, `--lease-ms` 50..5000) | **PASS (mock/измерено)** | Истечение lease → neutral всех активных owned-устройств + событие `watchdog` (`reason`, `leaseMs`, `atMs`, `overdueMs`, `neutralObserved`, `devices`); измерено: lease 400 мс → max **441.04 мс**, lease 180 мс → max **218.71 мс** (все ≤500 мс, `neutralObserved=true`) |
| EmergencyStop + EOF/stdin close / shutdown → немедленная нейтрализация | **PASS (mock)** | C# selftest `emergency_and_shutdown`; Node тесты emergency/latch/clear, `shutdown`, raw-pipe EOF → exit 0; latch запрещает create/apply до явного `clear:true` |
| Ошибки backend → typed отказ + нейтрализация/fault | **PASS (mock fault injection)** | create/apply/neutralize/destroy faults; apply failure → neutral (или `fault`, если neutralize тоже не удался), typed `BACKEND_ERROR` с `detail`/`reason`/`state`/`neutralObserved` |
| C# selftest (`--selftest`) | **PASS** | `SUMMARY passed=11 failed=0 total=11` |
| Node-тесты RP-03 (`tests/device-host.test.cjs`) | **PASS** | **16 / 16 pass, 0 fail, 0 skip** (включая интеграционные с собранным C# DeviceHost) |
| Профильные play/model/input-hub/diagnostics/install-integrity тесты | **PASS** | 114 / 114 pass, 0 fail, 0 skip |
| Полный набор тестов | **PASS** | `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs`: **tests 831, pass 828, fail 0, skipped 3, exit 0** (3 skip — существующие опциональные тесты, как в RP-01B/02) |
| Инвентарь установки | **PASS** | `src/install-integrity.cjs`: 125 → **126** записей (+ `BUILD-INFO.json` = **127 ≤ 128**); добавлен только `resources/app/src/play/device-host.cjs` |
| Реальный HIDMaestro runtime, HM01–HM15, A01–A17, установка драйвера | **NOT RUN / BLOCKED** | Нет согласия владельца на одноразовую ВМ/trust-store/установку; на этом ПК `HMReadOnlyProbe` = `NEEDS_INSTALL`; `HMContext` не создавался |
| Production-подпись/упаковка бинарников DeviceHost в `resources/app/bin` | **NOT RUN (RP-07/08)** | Бинарники только в temp; инвентарь/упаковка/подпись/self-contained поставка — RP-07/08 |

**Соблюдение ограничений:** процесс не elevated; драйверы/сертификаты/пакеты/службы/реестр/trust store/`GameInputSvc` не изменялись; реальный `HMContext`/`CreateController`/`hmswd.exe` не запускались; `package.json`, `package-lock.json`, `node_modules`, `third-party-sources/HIDMaestro` не изменялись; commit/push/публикаций не было; фоновые процессы не запускались и не оставлены; бинарники не добавлялись в репозиторий.

---

## 1. Scope

**Сделано:**
- нативный C# DeviceHost в `native/virtual-input/DeviceHost/` (исходники, `.csproj`, `build.ps1`, `run.ps1`, `README_RU.md`) — консоль .NET 10 x64 с framed JSON IPC, двумя backend-ами, watchdog, emergencyStop, shutdown и self-тестами;
- `src/play/device-host.cjs` — строгий протокол/валидаторы, in-process `MockDeviceHost` (L0 fake peer), синхронный `DeviceHostModelBackend` для `PlayCoordinator`/`DeviceManager`, `DeviceHostClient` (реальный spawn), async `HidMaestroBackend` и `launchSpec`;
- минимальная правка `src/play/model/devices.cjs`: backend-вызовы `createDevice`/`arm`/`applyInput` получают `logicalSlot` (и `ownerEpoch` в apply), чтобы DeviceHost-адаптер мог передавать реальный логический слот; `MockDeviceBackend` игнорирует дополнительные поля;
- запись `resources/app/src/play/device-host.cjs` в `src/install-integrity.cjs` (126 записей, 127 с `BUILD-INFO.json` ≤128);
- 16 Node-тестов в `tests/device-host.test.cjs` (fake-peer L0 + fake transport + реальный C# `--mock` при наличии бинарника в temp);
- этот отчёт и evidence JSON в `docs/evidence/RP-03/`.

**Не делалось (осознанно):**
- не изменялись `src/play/session.cjs`, `ipc.cjs`, `device.cjs`, `protocol.cjs`, renderer, `src/main.cjs`, `src/preload.cjs`, `src/play/input-hub.cjs`, `input-profiles.cjs`, `src/diag/*` — legacy-рантайм и его тесты не тронуты;
- реальный `HidMaestroBackend` не активирован: драйвер не установлен, `HMContext` не создавался, `InstallDriver`/`ExplicitInstall`/`SubmitRawReport`/загрузка профилей из каталогов не вызываются;
- глобальный хоткей Ctrl+Shift+F9 не переносился и не дублировался в DeviceHost (DeviceHost предоставляет метод `emergencyStop`; остальное — уровень LINK/overlay, RP-06);
- старый LINK Gamepad SDK и legacy `device.cjs`/`link-play.exe` не удалялись (RP-07 после cutover);
- бинарники DeviceHost и `HIDMaestro.Core.dll` не добавлялись в `resources/app/bin` и не подписывались (RP-07/08);
- не выполнялась установка/VM-POC, не менялись `package.json`/`package-lock.json`/`node_modules`.

---

## 2. Архитектура

```
LINK main / будущий PlaySession v2 (RP-04/06)
        │  (только локально, доверенный запуск)
        ▼
HidMaestroBackend (async, Node) ── DeviceHostClient (Node)
        │  framed JSON, private inherited stdin/stdout pipes
        │  newline-delimited, max 8192 B, request/reply id, watchdog events
        ▼
CraftCodeLink.DeviceHost (C# .NET 10 x64, minimal local process)
        ├─ HostEngine: allowlist ops, validation, fencing, lease/watchdog,
        │              emergency latch, stdin-EOF shutdown, device state
        ├─ MockDeviceBackend   (L0 tests only; --mock; never touches HIDMaestro)
        └─ HidMaestroBackend   (runtime-only HIDMaestro.Core; explicit flag;
                                HMReadOnlyProbe first; HMContext only if READY)

L0 model path (this stage, sync):
PlayCoordinator/DeviceManager ── DeviceHostModelBackend
        └─ MockDeviceHost (in-process framed JSON peer) — тот же протокол/валидация
```

- **Границы:** DeviceHost работает только локально, без TCP/сокетов/файловых путей из запросов; родитель запускает его с `stdio: ['pipe','pipe','pipe']` (`windowsHide:true`, `shell:false`). Удалённая сторона не имеет доступа к DeviceHost напрямую.
- **Синхронная модель:** `PlayCoordinator`/`DeviceManager` из RP-01B/02 синхронные. Для L0 они получают `DeviceHostModelBackend`, который синхронно прогоняет **те же** framed JSON запросы/ответы через `MockDeviceHost` (строгая валидация, слоты, lease, отчёты). Реальный `HidMaestroBackend` — асинхронный контракт; его подключение к синхронному планировщику/Electron — RP-04/06 (см. §9, долг 2).
- **Fallback отсутствуют:** нет автоматического переключения на `MockDeviceHost`, `MockDeviceBackend` или legacy `device.cjs`/`link-play.exe` при сбое реального хоста; клиент/адаптер возвращают typed-ошибку и завершают процесс.

---

## 3. Контракт DeviceHost

### 3.1 Транспорт и кадры

- Только stdin/stdout, UTF-8, newline-delimited JSON. Максимум **8192 байта** JSON-кадра (без `\n`).
- C# `FrameReader`: строка >8192 байт до `\n` отбрасывается (drain) с ответом `FRAME_TOO_LARGE` (`id:null`); строка >64 КиБ без `\n` → `FRAME_TOO_LARGE` + shutdown/exit. `HostEngine.ProcessFrame` дополнительно проверяет UTF-8 размер кадра и отклоняет oversize до разбора.
- Node `DeviceHostClient`: ограничивает исходящий кадр 8192 байтами; входящая строка >8192 → protocol violation (`PROTOCOL_ERROR`), процесс убивается, все pending получают typed-отказ; буфер не растёт неограниченно.
- `maxPending` (по умолчанию 32; в тесте 1): при переполнении — `BACKEND_ERROR/QUEUE_FULL` без записи в канал. C# обрабатывает запросы последовательно (очереди нет).
- Запрос: `{"v":1,"id":"<1..64 [A-Za-z0-9_.:-]>","op":"<allowlist>", ...}`. Любые лишние/неизвестные/дублирующиеся поля → `INVALID_ARGUMENT/FIELD` (или специфичный detail) без применения.
- Успешный ответ: `{"v":1,"id":...,"ok":true,...}`; ошибка: `{"v":1,"id":...,"ok":false,"code":"<HOST_ERROR>","detail?":"TOKEN","reason?":"REASON","status?":"READINESS","state?":"neutral|active|fault","neutralObserved?":bool}`. `id` всегда эхо запроса (кроме ошибок разбора кадра, где `id:null`).
- Событие (без запроса): `{"v":1,"event":"watchdog","data":{"reason":"DEVICE_LEASE_EXPIRED","leaseMs":N,"atMs":N,"overdueMs":N,"neutralObserved":bool,"devices":[{"handle","type","logicalSlot","neutralObserved"}]}}`.
- Коды ошибок (закрытый набор): `INVALID_ARGUMENT`, `UNSUPPORTED`, `NOT_FOUND`, `INVALID_STATE`, `NOT_AUTHORIZED`, `STALE_SESSION`, `STALE_EPOCH`, `STALE_GENERATION`, `NO_SLOT`, `CONFLICT`, `EXPIRED`, `BACKEND_ERROR`, `NEEDS_INSTALL`, `INCOMPATIBLE`, `DRIVER_SIGNATURE_INVALID`, `FRAME_TOO_LARGE`.

### 3.2 Операции

| Операция | Обязательные поля (кроме `v/id/op`) | Успешный ответ (ключи) | Основные отказы |
|---|---|---|---|
| `hello` | — | `protocol:1, host:"craftcode-devicehost", version, mode:"mock\|real", backend:"mock\|hidmaestro", leaseMs` | `INVALID_ARGUMENT` |
| `healthCheck` | — | `healthy, mode, backend, status, activeDevices, emergency, hmContextCreated, uptimeMs, watchdog{leaseMs,count,lastAtMs,lastOverdueMs}` | — |
| `getInfo` | — | `backend, version, mode, protocol, profiles{gamepad,keyboard,mouse}, capabilities{gamepad,keyboard,mouse}, xinput{limit,physical,occupied,free}, driverInstalled, status, signatureStatus, elevated, hmContextCreated` | — |
| `probe` | — | `readOnly:true, mode, backend, status, hmContextCreated:false, allowedProfiles, hmProbeRun, sdkVersion, architecture, driverInstalled, installedDriverVersion, embeddedDriverVersion, driverOutdated, signatureStatus, testCertificateInTrustedStores, canInstallDriver, elevated, reason` | — |
| `createDevice` | `sessionRef, hostEpoch, ownerGeneration, leaseId, logicalSlot, type, profile, identityKey` | `handle, token, type, profile, logicalSlot, xinputIndex, state:"neutral", identityKey, identityToken` | `UNSUPPORTED/PROFILE`, `NO_SLOT` (`SLOT_OCCUPIED`, `NO_XINPUT_SLOT`), `CONFLICT/SHARED_DEVICE_EXISTS`, `INVALID_STATE/EMERGENCY_STOP`, readiness-коды, `BACKEND_ERROR` |
| `applyInput` | `handle, token, sessionRef, hostEpoch, ownerGeneration, leaseId, type, logicalSlot, report` | `handle, state:"active", ownerGeneration, leaseId, appliedCount, xinputIndex` | `NOT_FOUND/HANDLE`, `NOT_AUTHORIZED/TOKEN`, `STALE_SESSION`, `STALE_EPOCH`, `STALE_GENERATION` (`LEASE`, `OWNER_GENERATION`, `LEASE_REPLAY`), `INVALID_ARGUMENT` (`TYPE`, `LOGICAL_SLOT`, `REPORT_*`, `RESERVED_HOTKEY`), `INVALID_STATE/EMERGENCY_STOP`, `BACKEND_ERROR` (`APPLY_FAILED`, `DEVICE_FAULT`) |
| `neutralizeInput` | `handle, token, sessionRef, hostEpoch` | `handle, state:"neutral", neutralized:true, unchanged` | auth/fencing; `BACKEND_ERROR/NEUTRAL_FAILED` → `state:"fault"`, `neutralObserved:false` |
| `destroyDevice` | `handle, token, sessionRef, hostEpoch` | `handle, destroyed:true, state:"Absent", neutralObserved:true` | auth/fencing; `BACKEND_ERROR/DESTROY_NEUTRAL_FAILED`/`DESTROY_FAILED` → `fault` |
| `emergencyStop` | опционально `clear:boolean` | `emergency, cleared, neutralizedCount, neutralObserved, devices[{handle,type,logicalSlot,neutralObserved}]` | `INVALID_ARGUMENT/CLEAR`; при `clear` и неудачной нейтрализации → `BACKEND_ERROR/CLEAR_FAILED` |
| `getDeviceState` | `handle, token, sessionRef, hostEpoch` | `handle, device{handle,type,profile,logicalSlot,xinputIndex,state,identityKey,identityToken,sessionRef,hostEpoch,ownerGeneration,leaseId,armed,appliedCount,neutralCount,lastFault}` | auth/fencing |

### 3.3 Валидация и fencing

- `handle` = `vh-<32 hex>`, `token` = `vt-<64 hex>` (генерируются только DeviceHost, 128-bit случайные; токен не возвращается в `getDeviceState` и не пишется в события). `identityToken` = `vi-<32 hex>` (durable identity mock backend по `identityKey`; сохраняется при neutralize/recreate в рамках процесса).
- `type` ∈ `gamepad|keyboard|mouse`. `profile` строго соответствует типу: `xbox-360-wired`, `keychron-q6`, `logitech-g502-hero`; иное → `UNSUPPORTED/PROFILE`.
- `logicalSlot` 1..8; один живой девайс на слот (`NO_SLOT/SLOT_OCCUPIED`); keyboard и mouse — общие одиночные устройства (`CONFLICT/SHARED_DEVICE_EXISTS`); gamepad XInput-ёмкость: `limit=4`, `physical=[0]` (mock) → индексы 1,2,3; 4-й → `NO_SLOT/NO_XINPUT_SLOT`; занятые слоты/индексы не вытесняются.
- `sessionRef` и `hostEpoch` неизменяемы на время жизни устройства: несовпадение → `STALE_SESSION` / `STALE_EPOCH`.
- `ownerGeneration` (1..2e9) и `leaseId`:
  - активное устройство: `applyInput` требует точного совпадения пары `(ownerGeneration, leaseId)` с активной арендой, иначе `STALE_GENERATION/LEASE`;
  - нейтральное устройство: `ownerGeneration < device.ownerGeneration` → `STALE_GENERATION/OWNER_GENERATION`; повтор пары `(ownerGeneration, lastLeaseId)` после нейтрализации → `STALE_GENERATION/LEASE_REPLAY`; новая пара (в том числе тот же generation с новым leaseId или новый generation) принимается и «вооружает» устройство;
  - `neutralizeInput`/`destroyDevice`/`getDeviceState` требуют валидные `handle/token/sessionRef/hostEpoch`, но не блокируются устаревшим grant/lease (безопасное направление — очистка всегда возможна владельцем сессии).
- `report` полный снимок (не дельта), строгие ключи/типы/диапазоны, сериализованный размер ≤1024 байта:
  - `gamepad`: `{type:"gamepad", buttons:[16×(0|1)], axes:[4×(-1..1) finite], triggers:[2×(0..1) finite]}`;
  - `keyboard`: `{type:"keyboard", keys:[≤6 уникальных строк ^[A-Za-z][A-Za-z0-9]{0,23}$], modifiers:0..255}`; `Ctrl+Shift+F9` (любые Ctrl+Shift биты + `F9`) → `RESERVED_HOTKEY`;
  - `mouse`: `{type:"mouse", buttons:0..31, dx/dy int -32767..32767, wheel int -127..127}`.
  - Node-валидатор использует те же правила через `src/play/model/snapshot.cjs` (тип `pad` ↔ `gamepad`); C# реализует независимую проверку тех же диапазонов.
- `emergencyStop`: без `clear` (или `clear:false`) взводит latch `emergency=true`, нейтрализует все активные owned-устройства, увеличивает счётчик; пока latch взведён, `createDevice`/`applyInput` → `INVALID_STATE/EMERGENCY_STOP`; `neutralizeInput`/`destroyDevice`/`getDeviceState` работают. `clear:true` пытается нейтрализовать оставшиеся active/fault устройства, снимает latch только при `neutralObserved=true`, возвращает `cleared` (был ли latch взведён).
- Состояния устройства: `neutral` → `active` → `neutral`/`fault`; `fault` после неудачной нейтрализации/apply/destroy; повторный `neutralizeInput` при живом backend переводит `fault`→`neutral`. `neutralize` не уничтожает identity/устройство; `destroyDevice` удаляет только своё устройство и освобождает слот/XInput.
- Отчёт/ошибки backend: при ошибке `apply` хост пытается немедленно нейтрализовать устройство; если neutralize удался — состояние `neutral`, иначе `fault`; ответ `BACKEND_ERROR` содержит `detail`, `reason`, `state`, `neutralObserved`.

### 3.4 Watchdog, lease, emergency, EOF

- Локальный монотонный таймер (`Stopwatch` в C#, `performance`/`Date.now` в mock) — не зависит от Electron/сети. Lease по умолчанию **400 мс** (диапазон `--lease-ms` 50..5000); успешный `applyInput` обновляет `leaseDeadline = now + leaseMs`.
- Фоновый поток в `Program` проверяет lease с шагом `clamp(leaseMs/8, 5..20) мс`; C# selftest и Node `MockDeviceHost.tick(now)` позволяют детерминированную проверку. При истечении: все активные устройства нейтрализуются через backend, формируется событие `watchdog` (`atMs`, `overdueMs = now - earliestDeadline`, `neutralObserved`, список устройств); повторного события для тех же устройств нет до нового `applyInput`.
- `emergencyStop` (IPC) — немедленная нейтрализация + latch (см. §3.3). Глобальный Ctrl+Shift+F9 остаётся на уровне LINK/overlay/native helper (RP-06); DeviceHost предоставляет только `emergencyStop`.
- `EOF`/закрытие stdin или ошибка записи в stdout: `HostEngine.Shutdown("STDIN_EOF"|"STDOUT_CLOSED"|...)` нейтрализует все active/fault устройства (и backend.Dispose в C#), затем процесс завершается с кодом 0. При падении/убийстве родителя Windows закрывает его конец pipe → EOF → та же нейтрализация. Принудительное `TerminateProcess` самого DeviceHost не даёт выполнить код очистки — см. §9.

---

## 4. C# DeviceHost (`native/virtual-input/DeviceHost/`)

| Файл | Содержимое |
|---|---|
| `CraftCodeLink.DeviceHost.csproj` | .NET 10 x64 (`net10.0-windows10.0.26100.0`), `Nullable`, `HIDMaestroCoreProject` property для temp-ссылки на `HIDMaestro.Core.csproj` |
| `HostProtocol.cs` | константы лимитов, коды/статусы/профили, `HostFormat` (Ok/Error/Event + regex-валидаторы), `NormalizedReport`, `HostValidation` (строгий разбор snapshot-отчётов) |
| `Backends.cs` | `BackendOutcome`, `IDeviceBackend`, `MockDeviceBackend` (XInput limit 4, physical [0], identity-токены, fault injection), `HidMaestroBackend` (runtime-only гейт, маппинг отчётов на `SubmitState`/`SubmitKeyboard`/`SubmitMouse`, neutral-снимки, dispose) |
| `HostEngine.cs` | allowlist операций, парсинг конверта/unknown fields, device state/fencing, lease/watchdog (`CheckWatchdog`), `EmergencyStop`, `Shutdown`, статистика |
| `Program.cs` | CLI (`--mock`, `--allow-real-backend`, `--probe-only`, `--selftest`, `--lease-ms`), `FrameReader` (8192/64 КиБ), IPC loop, watchdog-поток, обработка EOF/ошибок stdout |
| `SelfTest.cs` | 11 офлайн self-тестов (`--selftest`) |
| `build.ps1` / `run.ps1` / `README_RU.md` | staging/сборка/запуск только в temp; документация |

**`HidMaestroBackend` (C#) — границы безопасности:**
- конструктор не создаёт `HMContext`; при `allowRealBackend=true` вызывается только `HMReadOnlyProbe.GetInfo()` (read-only; проверено в RP-01A);
- `Create` при `!allow` → `NOT_AUTHORIZED/REAL_BACKEND_NOT_ALLOWED`; при `StatusCode != READY` → `NEEDS_INSTALL`/`INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID` (`detail=DRIVER_NOT_READY`, `reason` из allowlist `DRIVER_NOT_INSTALLED`/`DRIVER_INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID`) **до** создания `HMContext`;
- только при `READY`: `new HMContext(new HMContextOptions { Backend = HMBackend.Umdf2, Mode = HMRuntimeMode.RuntimeOnly })` → `LoadDefaultProfiles()` → `GetProfile(id)` → `CreateController(profile, identityKey, HMBackend.Umdf2)`; проверка `IsRuntimeOnly`, `Backend==Umdf2`, `controller.Backend==Umdf2`, `controller.IdentityKey==identityKey`;
- не вызываются: `InstallDriver*`, `ExplicitInstall`, `RemoveAllVirtualControllers`, `HMUninstall`, `LoadProfilesFromDirectory`, `SubmitRawReport`, `SubmitRawExtendedReport`, `sc.exe`/`GameInputSvc`/реестр/сертификаты/службы;
- `Apply`: gamepad → `HMGamepadStateHelpers.StandardAxes(profile, …)` + маппинг 16 кнопок (A/B/X/Y/LB/RB/Back/Start/L3/R3; dpad 12..15 → `HMHat`; триггеры из `triggers`) + `SubmitState`; keyboard → `SubmitKeyboard(modifiers, keys)` с allowlist-маппингом браузерных кодов (`KeyA..`, `Digit0..`, named, `F1..F12`) и отказом `UNSUPPORTED/KEY_CODE` для неизвестных; mouse → `SubmitMouse(HMMouseState)` только 5 стандартных кнопок/`X/Y/Wheel`, `Pan=0`;
- `Neutralize`: gamepad — все кнопки `None`, `Hat=None`, стики 0.5, триггеры 0; keyboard — пустой список/`None`; mouse — нули; `HMController` не уничтожается, `identityKey`/backend identity сохраняются; `Destroy` = neutral → `controller.Dispose()`; при `Dispose` backend-а — только свои controllers/context;
- `XInputIndex` реального backend = `null` (OS-перечисление XInput не реализовано; `HMController.TransportIndex` намеренно не выдаётся за системный XInput index).

**Selftest (`--selftest`, 11/11 PASS):** `protocol_and_info`, `frame_validation`, `lifecycle_identity`, `fencing_token_session`, `report_validation`, `slots_profiles_capacity`, `watchdog_manual_clock`, `watchdog_real_timer_bounded`, `emergency_and_shutdown`, `backend_faults_typed`, `real_backend_gate_without_context`. В последнем тесте на этом ПК подтверждено: `allowReal=false` → `NOT_AUTHORIZED`; `allowReal=true` → `StatusCode=NEEDS_INSTALL`, `CreateDevice` → `NEEDS_INSTALL`/`DRIVER_NOT_READY`, `hmContextCreated=false`, запись об устройстве не создаётся; при гипотетическом `READY` selftest не создаёт устройство/HMContext.

---

## 5. Node-модуль `src/play/device-host.cjs`

- **Константы/валидаторы:** `PROTOCOL_VERSION=1`, `MAX_FRAME_BYTES=8192`, `DEFAULT_LEASE_MS=400`, allowlist типов/профилей/операций, `validateHostRequest`, `validateHostReport` (через `model/snapshot.cjs`), `validateHostReply` (точные наборы ключей и типы для каждой операции; ошибки — только известные коды/статусы), `validateWatchdogEvent`. Ответы с чужим/неизвестным `id`, лишними полями, неверными типами, oversize или невалидным событием отклоняются как protocol violation.
- **`MockDeviceHost`** — in-process fake peer: `handleLine()` принимает/возвращает ровно те же framed JSON строки; `handleRequest`, `tick(now)` (watchdog), `shutdown()`, `injectFault/clearFaults` (только тестовый API, не по IPC), `stats()`. Не является production backend и не выбирается автоматически.
- **`DeviceHostModelBackend`** — синхронный адаптер контракта `MockDeviceBackend`/`VirtualInputBackend` для `DeviceManager`/`PlayCoordinator` поверх `MockDeviceHost`: `info`, `supportsProfile`, `defaultProfile`, `createDevice`, `updateProfile`, `arm`, `applyInput`, `neutralize`, `destroyDevice`, `health`, `emergencyStop`, `close`. Маппит типы `pad↔gamepad`, `logicalSlot`, leaseId нового поколения на `arm`/`applyInput`, ошибки хоста → коды модели (`NO_SLOT`, `UNSUPPORTED`, `CONFLICT`, `STALE_*`, `BACKEND_ERROR` + `status`/`reason` для readiness: `DRIVER_NOT_INSTALLED`/`DRIVER_INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID`). `updateProfile` поддерживает только фиксированный allowlist (смена на другой профиль → `UNSUPPORTED`).
- **`DeviceHostClient`** — асинхронный клиент поверх `child_process.spawn`:
  - конструктор принимает только доверенный `{command,args,cwd?,env?}` (проверка типов) и `spawn`-функцию (подменяется в тестах); `shell:false`, `windowsHide:true`, `stdio:['pipe','pipe','pipe']`; stderr только считается по байтам, не логируется;
  - `start()` → spawn + `hello` (проверка `protocol===1`); `request(op, fields, {timeoutMs})` → Promise с typed-результатом (никогда не reject); локальная валидация запроса до отправки; лимит pending; per-request timeout (по умолчанию 1500 мс);
  - парсинг stdout: сборка строк из Buffer-чанков, лимит кадра, пустые/битые/oversize строки → `_protocolViolation` → `_failClosed`: reject всех pending с `BACKEND_ERROR/PROTOCOL_ERROR` (или `REQUEST_TIMEOUT`/`DEVICE_HOST_EXIT`), `child.kill()`, события `protocol_error`/`closed`; неизвестный `id` ответа → `PROTOCOL_ERROR`, fail-closed;
  - watchdog-события проходят `validateWatchdogEvent`, обновляют `lastWatchdog`, вызываются через `onEvent({type:'watchdog',...})`;
  - `exit`/`close`/`error` child: reject pending с `BACKEND_ERROR/DEVICE_HOST_EXIT`, событие `exit {code,signal,expected}`, без перезапуска и без fallback; `close({emergency:true})` пытается `emergencyStop`, закрывает stdin, ждёт выхода ≤timeout, затем kill; таймеры очищаются.
- **`HidMaestroBackend`** (Node, async) — контракт `VirtualInputBackend`: `start/hello/healthCheck/getInfo/probe/createDevice/applyInput/neutralizeInput/destroyDevice/getDeviceState/emergencyStop/newLease/close`; хранит `handle→token/context` только в памяти, передаёт fencing-поля в каждом запросе; `newLease(handle,{ownerGeneration})` выдаёт новый `leaseId` для regrant после neutral/watchdog; health/readiness-коды (`NEEDS_INSTALL`, `INCOMPATIBLE`, `DRIVER_SIGNATURE_INVALID`) возвращаются как есть (typed), без подмены на mock/legacy.
- **`launchSpec({dotnetPath,dllPath,mode:'mock'|'real',leaseMs,allowRealBackend})`** — формирует только фиксированные argv (`--mock` или `--allow-real-backend`, `--lease-ms N`), отклоняет `real` без явного `allowRealBackend:true` и не принимает произвольные команды/аргументы из IPC.
- **Правка `src/play/model/devices.cjs`:** `createDevice({...,logicalSlot})`, `arm({...,logicalSlot})`, `applyInput({...,logicalSlot, ownerEpoch})` — дополнительные поля; `MockDeviceBackend` их игнорирует; все существующие 34 play/model/input-hub теста проходят.

---

## 6. Интеграция с `PlayCoordinator`/`DeviceManager` (L0)

`DeviceHostModelBackend` подставляется в `PlayCoordinator({backend})` без изменения state machines:

- `acceptGrant` → `ensureDevice` → `DeviceHostModelBackend.createDevice` (framed `createDevice` через mock peer) → `arm` (локальный lease) → `applyInput` → framed `applyInput`; при отказе ёмкости (`NO_SLOT`) координатор отзывает grant, устройство не создаётся, существующие не затрагиваются;
- `pauseGrant`/`revokeGrant`/истечение хода → `neutralize` → framed `neutralizeInput` (identity/handle сохраняются, `destroyDevice` не вызывается);
- `resumeGrant` → `arm` выдаёт новый `leaseId` → повторный `applyInput` принимается; старый lease отклоняется;
- `switchProfile` с same-type allowlisted профилем → `updateProfile` (`unchanged`), с неразрешённым профилем → `UNSUPPORTED`; альтернативные профили (`xbox-360-alt` и т.п.) намеренно доступны только `MockDeviceBackend`, не DeviceHost;
- `closeSession` → `destroyDevice` → framed `destroyDevice` (нейтрализация + удаление), слот/XInput освобождаются;
- тесты: полный цикл offer/accept/apply → pause → resume (round 1) → revoke → новый grant (тот же handle, `created=1`) → close (`destroyed=1`, `devices=0`); stale/revoked/epoch/sequence/grant отклоняются до backend (счётчик `applied` не растёт); XInput ceiling: 3 virtual pad + physical 0 = 4, 4-й grant → `NO_SLOT/NO_XINPUT_SLOT`, keyboard на слоте 4 принимается с `xinputIndex=null`.

---

## 7. Файлы

| Путь | Действие | Содержание |
|---|---|---|
| `native/virtual-input/DeviceHost/CraftCodeLink.DeviceHost.csproj` | создан | C# .NET 10 x64 проект |
| `native/virtual-input/DeviceHost/HostProtocol.cs` | создан | лимиты, коды, форматирование, валидация отчётов |
| `native/virtual-input/DeviceHost/Backends.cs` | создан | `MockDeviceBackend`, `HidMaestroBackend` (runtime-only) |
| `native/virtual-input/DeviceHost/HostEngine.cs` | создан | IPC-диспетчер, fencing, lease/watchdog, emergency, shutdown |
| `native/virtual-input/DeviceHost/Program.cs` | создан | CLI, `FrameReader`, IPC loop, watchdog-поток, probe-only |
| `native/virtual-input/DeviceHost/SelfTest.cs` | создан | 11 self-тестов |
| `native/virtual-input/DeviceHost/build.ps1` | создан | staging/сборка в temp через портативный .NET 10 |
| `native/virtual-input/DeviceHost/run.ps1` | создан | запуск собранного DeviceHost из temp |
| `native/virtual-input/DeviceHost/README_RU.md` | создан | краткая документация режимов/протокола/ограничений |
| `src/play/device-host.cjs` | создан | протокол/валидаторы, `MockDeviceHost`, `DeviceHostModelBackend`, `DeviceHostClient`, `HidMaestroBackend`, `launchSpec` |
| `src/play/model/devices.cjs` | изменён (3 строки) | передача `logicalSlot`/`ownerEpoch` в backend-вызовы |
| `src/install-integrity.cjs` | изменён (+1 запись) | `resources/app/src/play/device-host.cjs` (126; +BUILD-INFO = 127 ≤ 128) |
| `tests/device-host.test.cjs` | создан | 16 Node-тестов RP-03 (L0 + fake transport + C# `--mock`/`--selftest` при наличии бинарника) |
| `docs/RP-03_DEVICE_HOST_RU.md` | создан | этот отчёт |
| `docs/evidence/RP-03/device-host-evidence.json` | создан | машиночитаемые свидетельства (без бинарников) |
| `docs/evidence/RP-03/README_RU.md` | создан | индекс evidence RP-03 |

**Не изменялись:** `src/play/session.cjs`, `ipc.cjs`, `device.cjs`, `protocol.cjs`, `input-hub.cjs`, `input-profiles.cjs`, renderer, `src/main.cjs`, `src/preload.cjs`, `src/diag/*`, `package.json`, `package-lock.json`, `node_modules`, `third-party-sources/HIDMaestro/*`, прошлые отчёты/evidence. Коммитов/push не было.

---

## 8. Фактические команды и результаты (23.12.2026)

Окружение: Windows 10 Pro 22H2 x64 (19045), Node v26.15.0, портативный .NET SDK **10.0.405** (`%TEMP%\opencode\dotnet10`), процесс не elevated. Команды из `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`.

| Команда | Результат |
|---|---|
| `node scripts/check.cjs` | **PASS**: `Syntax OK: 478 JavaScript files.` (было 476 + `device-host.cjs` + `device-host.test.cjs`) |
| `powershell -File native\virtual-input\DeviceHost\build.ps1` | **PASS**: `BUILD OK`, exit 0, dotnet 10.0.405, `nativeBuildSkipped=true` (использован staged temp-форк RP-01A), leftover compiler processes 0; артефакты только в `%TEMP%\opencode\devicehost-out`; `CraftCodeLink.DeviceHost.dll` 81 408 B SHA-256 `19e704f34afd8fb7ef64cf7021020e87536e2dffa0a1a027086b21fc369bb994`; `CraftCodeLink.DeviceHost.exe` 162 304 B; `HIDMaestro.Core.dll` 3 259 904 B SHA-256 `0edc0eee6e2685b6ec5824845aa721eadc53facc80e06be8b96a0e3a5d40dd9d` |
| `dotnet CraftCodeLink.DeviceHost.dll --selftest` | **PASS**: `SUMMARY passed=11 failed=0 total=11`, exit 0 (повтор через `run.ps1 --selftest` — тот же результат) |
| `dotnet CraftCodeLink.DeviceHost.dll --probe-only` | **PASS (read-only)**: `status=NEEDS_INSTALL`, `hmContextCreated=false`, `hmProbeRun=true`, `sdkVersion=2.4.2.0`, `architecture=X64`, `driverInstalled=false`, `signatureStatus=NotSigned`, `elevated=false`, allowlist 3 профиля; exit 0 |
| `node --test tests/device-host.test.cjs` | **PASS**: tests 16, pass 16, fail 0, skipped 0 (~1.1 s; включая C# `--selftest` и spawn `--mock` интеграционные тесты) |
| `node --test tests/device-host.test.cjs tests/play-state-machines.test.cjs tests/input-hub.test.cjs tests/play-session.test.cjs tests/play-ipc.test.cjs tests/play-controller.test.mjs tests/diagnostics.test.cjs tests/library-package.test.cjs tests/install-integrity.test.cjs` | **PASS**: tests 114, pass 114, fail 0, skipped 0 |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | **PASS, exit 0**: tests **831**, pass **828**, fail **0**, skipped **3** (~118.7 s); 3 skip — существующие опциональные тесты (`optional local archive imports…` ×2, `native bridge exposes only loopback credentials…`), как в RP-01B/02 |
| Измерение watchdog (`DeviceHost --mock`, private pipes, 3 прогона на lease) | lease 180 мс: 218.71 / 211.95 / 218.49 мс (`eventOverdueMs` 16..25); lease 400 мс: 437.87 / 441.04 / 437.50 мс (`eventOverdueMs` 22..26); **max 441.04 мс ≤ 500 мс**, `neutralObserved=true`, состояние после — `neutral` |
| `node -e` инвентарь `src/install-integrity.cjs` | **PASS**: `inventory=126`, `withBuildInfo=127`, `limit=128`; `library-package.test.cjs` зелёный |

Журналы прогонов и temp-артефакты — только в `%TEMP%\opencode` (`rp03-focused-test.log`, `rp03-full-test.log`, `rp03-watchdog-measure.json`, `devicehost-build`, `devicehost-out`, `devicehost-probe-out.json`); в репозиторий бинарники и логи не копировались. Фоновых процессов после прогонов не осталось. Сборка не создала `bin/obj/Resources` в `third-party-sources/HIDMaestro` (проверено: отсутствуют), `third-party-sources/HIDMaestro` не изменялся.

---

## 9. Ограничения, риски и долги

1. **Реальный HIDMaestro runtime — `NOT RUN / BLOCKED`.** На этом ПК драйвер не установлен (`HMReadOnlyProbe` = `NEEDS_INSTALL`); `HMContext`/`CreateController`/`Submit*`/реальные XInput/Raw Input/K+M/neutral/identity на ОС не проверялись. Нужны отдельное согласие владельца на одноразовую ВМ (Win10 22H2 + Win11 x64), снимок до/после, trust-store/установка только в ВМ; production-подпись (A04) — отдельное решение владельца. `HidMaestroBackend` (C#) написан и компилируется, но его READY-ветка не исполнялась.
2. **Async-клиент ещё не подключён к синхронному `PlayCoordinator`/Electron.** `PlayCoordinator`/`DeviceManager` синхронны; L0-интеграция проверена через `DeviceHostModelBackend` (in-process `MockDeviceHost`, тот же framed JSON/валидация). Реальный `DeviceHostClient`/`HidMaestroBackend` асинхронны и проверены напрямую с fake transport и с реальным C# `--mock`; подключение к планировщику/транспорту/UI (await/очередь, `poll()` ~40 мс, диагностика) — RP-04/06. До этого нельзя считать реальный системный ввод интегрированным в приложение.
3. **Жёсткое убийство DeviceHost (`TerminateProcess`)** не выполняет код нейтрализации в процессе; для mock это означает потерю состояния, для реального драйвера требуется доказанный внешний owner-lease/driver fail-safe. Внешний watchdog/VM-проверка — `NOT RUN/BLOCKED` до ВМ. Штатные пути (EOF stdin, закрытие pipe, `emergencyStop`, истечение lease) нейтрализуют.
4. **OS-перечисление XInput/физических устройств.** DeviceHost не вызывает XInput/PnP-перечисление; мок-ёмкость фиксирована (`limit=4, physical=[0]`); реальный backend возвращает `xinputIndex=null` и не выдаёт `HMController.TransportIndex` за системный индекс. Реальное сопоставление слотов/XInput 0..3 с физическими контроллерами и hotplug — RP-03/ВМ + RP-04/06.
5. **Нет операции `updateProfile` в IPC.** DeviceHost поддерживает только три фиксированных профиля; same-type смена на альтернативный профиль через `switchProfile` возможна только с `MockDeviceBackend`; для DeviceHost `switchDevice` (type change) выполняется через destroy/recreate, а смена профиля того же типа ограничена allowlist. Расширение протокола — при реальной необходимости (RP-04/06).
6. **Глобальный Ctrl+Shift+F9** остаётся на уровне LINK/overlay/native helper; DeviceHost предоставляет только `emergencyStop`. Связка «глобальный хоткей → InputHub.stopAllInput → DeviceHost.emergencyStop» в Electron/нативном helper не реализовывалась (RP-06); `InputHub`/legacy не тронуты.
7. **`HMReadOnlyProbe` в real-режиме.** При `--allow-real-backend`/selftest выполняется read-only probe (драйвер store/trust store только читаются); `HMContext` не создаётся при `NEEDS_INSTALL`/`INCOMPATIBLE`. Никаких `sc.exe`/`GameInputSvc`/реестра/сертификатов/установки нет; `HMRuntimeMode.ExplicitInstall` не используется.
8. **Упаковка и поставка бинарников.** DeviceHost и `HIDMaestro.Core.dll`/WinRT-зависимости (~30 МБ) остаются в temp; в `resources/app/bin`/`install-integrity.cjs` не добавлены. Нужны решение по self-contained/размеру, лицензионные notices (MIT HIDMaestro, Microsoft runtime), подпись/каталог и проверка на чистой Win10/11 — RP-07/08. Лимит инвентаря 128: занято 127 (126 файлов + BUILD-INFO), свободен 1 слот; новые `src/play/*.cjs` потребуют консолидации или согласованного изменения лимита. **[уточнение 24.12.2026]:** строка «занято 127 (126 файлов + BUILD-INFO), свободен 1 слот» устарела. Актуальный подсчёт: **128/128** — 127 записей + `BUILD-INFO.json`, свободных слотов нет (подтверждено `docs/evidence/RP-08/pack-audit.json`, WIP-коммит `e26037962186983e995bf01ee200d30deb0aca91`; см. `docs/TECH_DEBT_REGISTER_RU.md`, TD-A18). Исходный текст пункта сохранён как исторический.
9. **Fault injection реального backend не проверялся** (только mock backend C# и Node mock peer). Ошибки `HMDriverStatusException`/`HMBackendNotSupportedException`/etc. обработаны в коде, но не исполнялись на реальном драйвере.
10. **`--lease-ms` и тайминги.** Измерения 441 мс при lease 400 мс включают шаг watchdog-потока до 20 мс + планирование Node/pipe; для реального драйвера и загруженной машины требуется замер p95/max в ВМ и, при необходимости, уменьшение lease/шага (без превышения 500 мс). Таймаут запроса клиента (1500 мс) намеренно больше lease; при таймауте клиент fail-closed убивает хост.
11. **Legacy-путь не удалён.** `src/play/device.cjs`, `bin/link-play.exe`, старый SDK остаются до RP-07; DeviceHost их не вызывает и не подменяет.

---

## 10. Следующий шаг — RP-04 (Play transport v2, стабильная связь и расширенный ввод)

Зависимости: RP-03 L0 завершён; реальный HIDMaestro POC (`HM01–HM15`, `A01–A17`) остаётся `BLOCKED` до отдельного согласия владельца на одноразовую ВМ и решения по production-подписи (A04).

1. **Транспорт v2:** `sessionId/hostEpoch/grantId/generation/slot/seq`, полный разрешённый ввод (pad/keyboard/mouse снимки), сохранение коротких нажатий, аккумуляция/дедупликация relative mouse delta без replay stale delta, ACK/repair, flow control, bounds, watchdog, диагностика; старые/дублирующие/чужие пакеты отвергаются до применения.
2. **Async-мост DeviceHost → планировщик/сессия:** подключить `DeviceHostClient`/`HidMaestroBackend` к новому асинхронному/пошаговому слою (или очередям) без блокировки main; `emergencyStop` из локального контроллера/хоткея; интеграция с `PlayCoordinator`/`InputHub` и диагностикой (события DeviceHost/watchdog/ошибки без сырых отчётов/клавиш/координат).
3. **Реальный backend и OS-перечисление:** после ВМ-гейта — проверить `HidMaestroBackend` READY-ветку, XInput-индексы/физические контроллеры, neutral/regrant identity, K+M Raw Input, hotplug; при недоступности ВМ — оставить `BLOCKED` и не заявлять runtime PASS.
4. **Безопасность:** проверить IPC ACL/привилегированный split (DeviceHost не elevated; установка драйвера — отдельный согласованный компонент), запрет доступа чужих процессов/пользователей, fuzzing протокола (oversize/malformed/unknown fields), отсутствие auto-install/fallback.
5. **Cutover legacy — только RP-07** после доказанных RP-03/04/05/06: удалить SDK, `device.cjs`/`link-play.exe` и старые окна-сообщения; не раньше.
6. **Отчёт/evidence:** `docs/RP-04_*`, обновление трекера/инвентаря, полный прогон тестов; реальные ВМ/физические тесты — `NOT RUN/BLOCKED`, пока нет согласия/стенда.
