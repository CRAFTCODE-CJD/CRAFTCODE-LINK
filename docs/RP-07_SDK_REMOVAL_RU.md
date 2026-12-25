# RP-07 — Cutover: полное удаление LINK Gamepad SDK и legacy оконного input backend

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-07 (только этот этап; RP-08 и реальные HIDMaestro runtime/подпись/два ПК не выполнялись)  
**Дата:** 24.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, Go 1.27.5 (portable `tools/go`), Electron 45.2.3, процесс **не elevated**  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Backend (решение владельца, не менялось):** HIDMaestro 2.4.2; `HMContext`/`CreateController`/`hmswd.exe`/`GameInputSvc` не запускались, драйвер/реестр/сертификаты/службы не изменялись, `third-party-sources/HIDMaestro` не изменялся.  
**Связанные документы:** handoff 01/04/05/09/11/12/13, `AGENTS.md`, `docs/RP-01A_POC_RU.md`, `docs/RP-03_DEVICE_HOST_RU.md`, `docs/RP-04_TRANSPORT_RU.md`, `docs/RP-05_HOST_SWITCH_RU.md`, `docs/RP-06_UI_RU.md`. Прошлые отчёты и evidence (RP-00…RP-06) не переписывались; сделаны только пометки в публичных `README*`, `help-content.mjs`, `docs/REMOTE_PLAY_QA_RU.md`, `docs/RELEASE_0.9.0.md`.

> **Граница доказательств:** RP-07 выполнен на уровне **L0 (Node/Go unit + fake clock/mock DeviceHost)**, **сборки native helper**, **portable `pack:win --arch x64`** и **Electron dev smoke** (`tests/play-ui-desktop.cjs`, Electron 45.2.3, приватный AppData-профиль, 800×600, RU/EN). Реальный HIDMaestro runtime/установка драйвера/`HMContext`/`CreateController`/системное перечисление XInput/HID K+M, production-подпись, MSI/EXE, два/три физических ПК, реальная игра (включая Heroes III), эксклюзивный fullscreen с нативным оверлеем и перезапись обучающего видео — **NOT RUN / BLOCKED** (см. §8–9). Приложение в этой сборке честно показывает `HIDMaestro: Не установлен (NEEDS_INSTALL)` и не выдаёт удалённый системный ввод; legacy оконный backend/SDK отсутствуют полностью.

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| **C01** — SDK cleanup: нет `link_pads.hpp`, `native/play/sdk`, `CRAFTCODE.LINK.Pad.v1`, `padMagic`, `padProp`, `WM_COPYDATA`-геймпад-приёмника, `SendMessageTimeoutW`/whitelist в native/play, примеров интеграции | **PASS (L0 + pack/grep audit)** | `tests/play-cutover.test.cjs` (C01), `tests/play-ui.test.mjs`, `native/play/overlay_windows_test.go`; `docs/evidence/RP-07/grep-audit.json`, `pack-audit.json` |
| **C02** — legacy peer (v1 `offer`/actions) не получает grant/ввод; typed отказ/инструкция обновить Remote Play; обычная связь/показ сохранены | **PASS (L0)** | `tests/play-cutover.test.cjs` (C02), `tests/play-session.test.cjs`, `tests/play-ipc.test.cjs`, `tests/play-ui.test.mjs`, `tests/play-transport-v2.test.cjs`, `tests/host-switch.test.cjs` |
| **Native helper** — overlay-only `bin/link-overlay.exe`, без input-режимов/отправки в чужих окна | **PASS (сборка + Go test)** | `npm run build:play` exit 0; `go test ./...` в `native/play` PASS; `main_windows.go` принимает только `{"mode":"overlay"}`; `overlay_windows_test.go` отклоняет `actions/pointer/both/pad/seats/release` и лишние поля |
| **Legacy protocol/session/ipc/device** | **PASS (cutover)** | `protocol.cjs` не экспортирует `input/encode/assignment/decode`, только detection/refusal; `PlaySession` не создаёт grant/seat/device и не вызывает `open`; `device.cjs` только `watchOverlay`; `ipc.cjs` возвращает typed отказы, а не открывает helper; `seats` не запускает probe |
| **UI/UX** — режимы «Геймпад / Клавиатура / Мышь», честные статусы, оверлей только состав/приглашения, профили/лаборатория сохранены | **PASS (L0 + Electron dev smoke)** | `play-panel.mjs`, `index.html`, `play-controller.mjs`, `play-input.mjs`, `overlay.cjs`, `overlay.js`; `tests/play-ui.test.mjs` 8/8; `tests/play-ui-desktop.cjs` PASS, `docs/evidence/RP-07/electron-smoke.json` |
| **RU/EN/help/README/документация** | **PASS (тексты + проверки)** | `help-content.mjs`, `l10n/en.json`, `input-editor.mjs` (метка «Геймпад → системный геймпад»), `README.md`, `README_RU.md`, пометки в `docs/REMOTE_PLAY_QA_RU.md` и `docs/RELEASE_0.9.0.md`; проверки в `tests/play-ui.test.mjs` |
| **Инвентарь установки ≤128** | **PASS** | `src/install-integrity.cjs`: 127 записей + `BUILD-INFO.json` = **128 ≤ 128**; `resources/app/bin/link-overlay.exe`; `link-play.exe` и SDK-пути отсутствуют; `tests/install-integrity.test.cjs`, `tests/library-package.test.cjs` PASS |
| **`node scripts/check.cjs`** | **PASS** | `Syntax OK: 475 JavaScript files.` |
| **Профильные тесты** (play/model/hub/device-host/transport-v2/host-switch/UI/diagnostics/install-integrity/library-package/cutover) | **PASS** | tests **129**, pass **129**, fail **0**, skipped **0**, exit 0 (~3.96 с) |
| **Полный набор тестов** | **PASS** | `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs`: tests **846**, pass **843**, fail **0**, skipped **3** (существующие опциональные), exit 0 (~121.9 с) |
| **Portable packaging + pack audit** | **PASS** | `npm run pack:win -- --arch x64 --output out/CRAFTCODE-LINK-0.9.1-win-x64-rp07` exit 0; `pack-audit.json`: 314 файлов, `sdkMarkersFound=[]`, `link-overlay.exe` без input API/строк, `link-play.exe` отсутствует, каталог 127+1=128 |
| **Реальный HIDMaestro runtime, HM01–HM15/A01–A17, подпись, 2–3 ПК, игра, видео** | **NOT RUN / BLOCKED** | см. §8–9; драйвер не устанавливался, `HMContext` не создавался |

**Соблюдение ограничений:** драйвер/`HMContext`/реестр/сертификаты/службы/`GameInputSvc` не трогались; MSI/EXE не собирались (только portable-каталог, как и раньше); `third-party-sources/HIDMaestro` не изменялся; `package.json`/`package-lock.json`/`node_modules` не изменялись; новые файлы в `src/` не добавлялись; commit/push/публикаций не было; фоновые процессы не оставлены (Electron smoke закрывает приложение и удаляет временный профиль).

---

## 1. Scope и решения cutover

1. **Удалить SDK и legacy input физически, не оставлять fallback.** По решению владельца (handoff 01/04/09) `native/play/sdk/` и весь оконный message-input путь удалены из продукта. Старый клиент не получает grant/ввод и не может «молча» согласиться на v2: он получает typed отказ/совместимый стоп-кадр и инструкцию обновить Remote Play.
2. **Оставить `native/play` только как overlay/hotkey watcher.** Он не отправляет ввод, оконные сообщения или команды в игру; бинарник переименован в `bin/link-overlay.exe`, режим только `overlay`.
3. **Новая архитектура — единственный путь ввода:** `src/play/transport-v2.cjs` + `src/play/device-host.cjs` + `src/play/model/*` + HIDMaestro runtime-only. В live UI/Electron v2 runtime ещё не подключён (долг RP-04/06/08): приложение не подменяет его legacy-путём и возвращает typed `NEEDS_INSTALL`/`V2_RUNTIME_NOT_CONNECTED`.
4. **Обычные подсистемы не ломаются:** звонки/чат/стримы/Game LAN/библиотека/`direct`/медиа не изменялись по логике; все профильные и полные регрессионные тесты зелёные.
5. **История сохраняется:** Git-история и прошлые отчёты RP-00…RP-06 не переписывались; в двух публичных исторических документах (`docs/REMOTE_PLAY_QA_RU.md`, `docs/RELEASE_0.9.0.md`) удалены ссылки-инструкции на SDK и добавлены пометки об удалении.

---

## 2. Что удалено / заменено

### 2.1 Native `native/play` (SDK + оконный backend → overlay-only)

**Удалено:**
- `native/play/sdk/link_pads.hpp`, `native/play/sdk/README.md` (каталог `native/play/sdk/` целиком);
- `native/play/pad_windows.go` (`padMagic=0x314b4c50`, `padProp="CRAFTCODE.LINK.Pad.v1"`, `WM_COPYDATA` 0x004a, `XInputGetState`, `GetPropW`);
- `native/play/pad_windows_test.go`;
- `native/play/turn_windows.go` (`SendMessageTimeoutW`, фиксированные 8 scan-кодов/`directional`/`scan`, `WM_MOUSEMOVE`/`WM_*BUTTON*`/`WM_KEY*`, `clientRect`);
- `native/play/internal/fixture/main_windows.go` (старое синтетическое окно для оконного ввода);
- `tests/play-pads-window.cpp` (собирал `craftcode::LinkPads`), `tests/play-pads.cjs`, `tests/play-windows.cjs`, `tests/play-slow-window.cjs`, `tests/play-godot.cjs`, `tests/play-game/`, `tests/play-desktop.cjs`, `tests/play-browser.cjs`, `tests/play-webrtc.cjs`, `tests/play-network.cjs`, `tests/play-tutorial.cjs` (устаревшие ручные стенды и SDK-зависимые fixtures).

**Переписано (ASCII, overlay-only):**
- `native/play/main_windows.go`:
  - `parseSetup` принимает строго единственное поле `{"mode":"overlay"}`; любые `actions/pointer/both/pad/seats/release`, `slot`/`held`/лишние поля/трейлинг → `"unsupported"`;
  - `surface.valid()` проверяет только `target.Owner.Valid(handle)` + совпадение класса окна (защита от переиспользования HWND), без `gameClass` whitelist и без `Engine`-спецправила;
  - нет `SendMessageTimeoutW`, `GetClientRect`, `GetClassLongW`, `GetWindow`, `WM_COPYDATA`, `GetPropW`, `XInputGetState`; нет кода, отправляющего ввод в чужое окно;
  - `watchOverlay` (`overlay_windows.go`) сохраняет потоковый `RegisterHotKey` (`MOD_NOREPEAT|MOD_SHIFT`, `VK_OEM_3`) только для активного выбранного окна и отдаёт `active <x y w h>`/`toggle`/`busy`/`inactive`; никакого ввода.
- `native/play/overlay_windows_test.go` — новый Go тест: принимается только `{"mode":"overlay"}`; отклоняются все legacy-режимы и лишние поля.
- `scripts/build-play.cjs` — собирает `link-overlay.exe` (имя функции `buildPlay` сохранено для `package-win.cjs`; сообщение «Window overlay helper built.»).
- `src/play/device.cjs` — удалены `openDevice`, `availableSeats`, `releaseAfterCrash`, импорт `protocol.cjs`; остался только `watchOverlay(target, notify, launch)` (спавн `bin/link-overlay.exe`, `{"mode":"overlay"}`, разбор `active/toggle/busy/inactive`).
- `src/play/overlay.cjs`/`overlay.js` — оверлей стал только панелью состава комнаты/приглашений/статуса: `panelModel` не принимает `seats`, `command` разрешает `invite` и `revoke` (для теоретического активного grant), `offer`/legacy-режимы всегда `false`; убраны `availableSeats`, 4 режима, слоты, SVG-иконки режимов, `choice`.
- `src/play/overlay.cjs` использует `watchOverlay`; `partition` переименован в `link-overlay-window`; IPC/песочница/`contextIsolation`/`setContentProtection`/`setWindowOpenHandler` сохранены.
- `src/install-integrity.cjs`, `installer/care/{integrity.go,integrity_test.go,shutdown_windows.go}` — `link-play.exe` → `link-overlay.exe` (метка инвентаря `play-helper` сохранена; число записей не изменилось).

### 2.2 Legacy protocol / session / ipc / device

- **`src/play/protocol.cjs`** переписан:
  - удалены `MODES` (`pointer/actions/both/pad`), `assignment`, `input`, `decode`, `encode`, `knownReason`;
  - оставлены только detection/refusal: `LEGACY_VERSION=1`, `SUPPORTED_VERSION=2`, `LEGACY_CONTROL_LANE/STATE_LANE` (`link-play-control-v1`/`link-play-state-v1`), `legacyLane`, `parseLegacy` (read-only разбор v1-кадра ≤2048 B для отказа), `Rate`;
  - **`legacyUpdateRefusal(extra)`** → замороженный typed объект:
    ```json
    {"ok":false,"code":"UNSUPPORTED","detail":"UPDATE_REQUIRED","reason":"LEGACY_INPUT_REMOVED","minVersion":2,"supported":[2],"message":"REMOTE_PLAY_UPDATE_REQUIRED","legacy":true}
    ```
  - **`systemInputRefusal(extra)`** → `{ok:false,code:'NEEDS_INSTALL',detail:'SYSTEM_INPUT_NOT_READY',reason:'DRIVER_NOT_INSTALLED',status:'NEEDS_INSTALL',message:'REMOTE_PLAY_SYSTEM_INPUT_UNAVAILABLE'}`;
  - **`legacyRefusalFrames(grant)`** → только два v1-совместимых кадра отказа для старого хоста: `{"v":1,"op":"ended","grant":...,"reason":"unsupported"}` и `{"v":1,"op":"stop","grant":...}` (старый декодер завершает grant с существующим reason `unsupported`, новых прав/ввода не получает).
- **`src/play/session.cjs`** переписан как cutover-фасад:
  - больше нет `open`/`detach`/grant/seat/device/turn/pause/repair/v1 input-flow; `peers` содержат только участников/каналы и `updateRequired`;
  - `offer/accept/sample/stop` не создают grant: `offer` всегда возвращает `legacyUpdateRefusal`, `accept/sample/stop` → `false`; `open` не вызывается;
  - `receive` никогда не применяет v1 `state/edge/quick/accept/start/ready`: `offer` от старого хоста новому гостю → отправка `legacyRefusalFrames`, `notify('update', true)`, `updateRequired=true`, diagnostic `legacy`; прочие v1-кадры с grant-id → однократный bounded stop-отказ, затем drop; всё остальное игнорируется; rate-limit сохранён;
  - сохранены: валидация route (room/link/wire/role/card.id/card.device), лимит 7 peers, `select`, `hostState`, `ask` (короткая подсказка «предложить себя» 30 с, rate 0.5/с burst 2, только гость), `poll`, `close`, `notify` (`protocol:2`, `legacyInput:false`).
- **`src/play/ipc.cjs`**:
  - `MODE_PERMISSIONS` только `pad`/`keyboard`/`mouse` (`actions/pointer/both` → `null`); `DEVICE_MODES` только эти три;
  - `HELPER_PATH` → `bin/link-overlay.exe`; `backendStatus()` по-прежнему честно `NEEDS_INSTALL` для driver/pad/keyboard/mouse и `AVAILABLE/UNAVAILABLE` для overlay helper;
  - `offer(peer,channel,mode,slot)` не создаёт grant/device: legacy/неизвестный режим → `legacyUpdateRefusal`, новые системные режимы → `systemInputRefusal` (`code:'NEEDS_INSTALL'`) при `NEEDS_INSTALL`, а при инъецированном `AVAILABLE` → `{ok:false,code:'UNSUPPORTED',detail:'V2_RUNTIME_NOT_CONNECTED',reason:'BACKEND_ERROR'}`; нет fallback на v1; при этом сохраняется проверка активного выбора/`focused()`/shortcut (`'shortcut'` при конфликте);
  - `op:'seats'` больше не запускает helper и возвращает `systemInputRefusal('pad')` (или `null` без активного выбора);
  - `op:'receive'` пропускает only cutover `PlaySession.receive` (refusal/ask); `accept/decline/stop/pause/resume/sample` → `false`; `ask`/`hotkey`/`status`/`share`/`park`/`end`/`emergency` сохранены; `status` добавлен `protocol:{version:2,legacyInput:false}`;
  - diagnostics больше не эмитит фиктивные legacy grant/device события; `session` transition сохранён.
- **`src/play/device.cjs`** — только overlay watcher (см. §2.1), без импорта protocol/openDevice/seat-проб.
- **`src/renderer/play-wire.mjs` / `peer.mjs`**: v1-каналы/`play-capable-v1` оставлены **исключительно как compatibility-listener** для получения v1 `offer` от старого хоста и отправки refusal/ask; комментарии это фиксируют. Ввод через них не проходит (его не принимает `PlaySession`), новых grant/устройств нет. v2-каналы `link-play-control-v2`/`link-play-state-v2` определены в `transport-v2.cjs` (подключение к живому PlayWire — долг RP-04/06/08).

### 2.3 UI / help / localization / docs

- **`src/renderer/play-panel.mjs`**:
  - убран импорт/вызов `armGameSurface` (оконный capture удалён); активный legacy-grant из внешнего snapshot больше не «вооружает» поверхность, а останавливается с сообщением обновления;
  - режимы теперь только `pad`/`keyboard`/`mouse` (подписи «Геймпад / Клавиатура / Мышь»), тексты без «8 клавиш»/«Мышь и клавиши»/«игра с SDK»;
  - typed отказы `offer` показываются понятно: `UPDATE_REQUIRED` → «Обновите Remote Play (LINK) на обоих ПК: старый оконный способ управления удалён», `NEEDS_INSTALL` → сообщение про HIDMaestro `NEEDS_INSTALL`, `V2_RUNTIME_NOT_CONNECTED` → «Системный ввод Remote Play 2.0 ещё не подключён к интерфейсу. Старый оконный ввод удалён»;
  - `seats` возвращает typed system-refusal; панель показывает `HIDMaestro system input: NEEDS_INSTALL`, разрешает нажать «Предложить ход» и получить typed отказ (не имитирует готовность), кнопка принятия legacy-хода скрыта/недоступна, guest-состояние «Предложить себя» сохранено;
  - `permissionChips`/`reasons` обновлены (`update`, `unsupported`, `device`), добавлена метка `updateRequired` в списке участников; helper-статус: «Помощник оверлея LINK» / «Доступен (только оверлей и горячая клавиша)»;
  - вкладки «Игровая сессия / Мои устройства / Участники», hotkey, профили, `inputLab`, RU/EN, доступность сохранены.
- **`src/renderer/index.html`**: radio `playMode` значения `pad` (checked) / `keyboard` / `mouse`; удалены `actions/pointer/both`; подпись `Помощник оверлея LINK`; остальные id/вкладки/ARIA сохранены.
- **`src/renderer/play-input.mjs`**: удалены `actions` (8 клавиш), `point`, `armGameSurface` (pointer/actions/both capture); остались локальные `gamepadState`, `canMapPad`, `mappedButtons`, `padLayouts` для локального редактора/предпросмотра профилей (никуда не отправляют ввод).
- **`src/renderer/play-controller.mjs`**: удалены invitation-only `update`/`required`/`choice`-логика и legacy-режимы; сохранены «Мои устройства», профили, layout/threshold, `openLab`, `refreshDevices`, `deviceSnapshot`, статус геймпада.
- **`src/renderer/input-editor.mjs`**: опция `Геймпад LINK · игра с SDK` заменена на `Геймпад → системный геймпад` / `Controller → system controller`.
- **`src/renderer/l10n/en.json`**: удалены ключи `Оконный помощник LINK` и `Геймпад LINK · игра с SDK`; добавлены `Помощник оверлея LINK` → `LINK overlay helper`, `Геймпад → системный геймпад` → `Controller → system controller`; JSON валиден, `tests/play-ui.test.mjs` проверяет ключи.
- **`src/renderer/help-content.mjs`**: статья «Играть вместе» RU/EN переписана под Remote Play 2.0: системный ввод HIDMaestro (геймпад/клавиатура/мышь), `NEEDS_INSTALL`, отсутствие SDK/оконного ввода/8 клавиш, typed отказ старому клиенту и требование обновить Remote Play, профили/лаборатория, Space как разрешённый ввод, hotkey/оверлей только состав/приглашения, отсутствие инъекций; сохранены проверяемые ключевые слова (RU/EN).
- **`README_RU.md` / `README.md`**: раздел «Играть вместе» переписан (системный ввод HIDMaestro, без SDK/оконного ввода, `NEEDS_INSTALL`, старые клиенты обновляются, ссылка на `docs/RP-07_SDK_REMOVAL_RU.md`); удалена ссылка `native/play/sdk/README.md`.
- **`docs/REMOTE_PLAY_QA_RU.md`**: добавлена шапка «исторический журнал; SDK/оконный ввод удалены в RP-07, записи не являются актуальной инструкцией»; удалены ссылка `link_pads.hpp`, команда сборки `native/play/internal/fixture` и активные инструкции SDK; исторические результаты помечены.
- **`docs/RELEASE_0.9.0.md`**: добавлена пометка «исторические заметки 0.9.0; SDK/оконный ввод удалены в RP-07»; ссылки на `native/play/sdk/README.md` заменены текстом об удалённом SDK.
- **Обучающее видео `src/renderer/assets/tutorials/play.*`**: не перезаписывалось (нужен демо-профиль и запись нового экрана; честный долг/NOT RUN, см. §8). Тексты справки/первые шаги обновлены.

### 2.4 Совместимость и negotiation (C02)

| Ситуация | Поведение после cutover | Доказательство |
|---|---|---|
| Старый хост (v1) шлёт новому гостю `offer` с `mode:'actions'`/`pointer`/`both`/`pad` | `PlaySession.receive` не создаёт grant/seat/device, не вызывает `open`; отправляет только v1-совместимые `ended {reason:'unsupported'}` + `stop`; snapshot получает `reason:'update'`, `remote:true`, `updateRequired:true`, `protocol:2`, `legacyInput:false`; UI показывает «Обновите Remote Play…» | `tests/play-session.test.cjs`, `tests/play-ipc.test.cjs`, `tests/play-ui.test.mjs`, `tests/play-cutover.test.cjs` (C02) |
| Старый гость/хост шлёт v1 `state/edge/quick/accept/start/ready/beat/...` | Кадры не применяются; при наличии grant-id — однократный bounded refusal (`ended`/`stop`), затем drop; rate-limit сохранён; ввода/устройств нет | `tests/play-session.test.cjs`, `tests/play-ipc.test.cjs`, `tests/play-cutover.test.cjs` |
| Новый хост пытается сделать legacy `offer` (`actions/pointer/both`) | `PlaySession.offer`/`playIPC.offer` возвращают `legacyUpdateRefusal` (`UNSUPPORTED/UPDATE_REQUIRED`, `REMOTE_PLAY_UPDATE_REQUIRED`, `minVersion:2`, `supported:[2]`); grant не создаётся | `tests/play-session.test.cjs`, `tests/play-ipc.test.cjs`, `tests/play-ui.test.mjs` |
| Новый хост пытается сделать системный `offer` (`pad/keyboard/mouse`) | При `NEEDS_INSTALL` → typed `systemInputRefusal` (`code/status:'NEEDS_INSTALL'`, `detail:'SYSTEM_INPUT_NOT_READY'`, `reason:'DRIVER_NOT_INSTALLED'`); при инъецированном `AVAILABLE` → `UNSUPPORTED/V2_RUNTIME_NOT_CONNECTED`; grant/device не создаются | `tests/play-ipc.test.cjs`, `tests/play-ui.test.mjs`, `tests/play-cutover.test.cjs` |
| v2 negotiation с v1/неизвестной версией | `negotiateVersion({v:1})` → `UNSUPPORTED/UNSUPPORTED_VERSION`, `minVersion:2`, `supported:[2]`; `decodeV2(v1-кадр)` → `UNSUPPORTED_VERSION`; v1-клиент не получает v2 grant; v2-кадр не декодируется legacy-детектором | `tests/play-transport-v2.test.cjs`, `tests/host-switch.test.cjs`, `tests/play-cutover.test.cjs` |
| Обычные комнаты/трансляции/звонки/чат/Game LAN/библиотека | Не затронуты; `PlaySession.select/hostState` (`sharing`) и `playIPC share/park/end/status/hotkey` работают; полный набор тестов зелёный (846 тестов) | полный прогон, `tests/direct-*`, `tests/peer-media.test.cjs`, `tests/play-cutover.test.cjs` |

---

## 3. Изменённые / удалённые / созданные файлы

**Удалены:**
- `native/play/sdk/link_pads.hpp`, `native/play/sdk/README.md` (каталог `native/play/sdk/`);
- `native/play/pad_windows.go`, `native/play/pad_windows_test.go`, `native/play/turn_windows.go`, `native/play/internal/fixture/main_windows.go` (каталог `native/play/internal/`);
- `tests/play-pads-window.cpp`, `tests/play-pads.cjs`, `tests/play-windows.cjs`, `tests/play-slow-window.cjs`, `tests/play-godot.cjs`, `tests/play-desktop.cjs`, `tests/play-browser.cjs`, `tests/play-webrtc.cjs`, `tests/play-network.cjs`, `tests/play-tutorial.cjs`, `tests/play-game/` (4 файла).

**Изменены (RP-07):**
- `native/play/main_windows.go` (переписан overlay-only), `native/play/overlay_windows_test.go` (создан);
- `scripts/build-play.cjs` (сборка `link-overlay.exe`), `src/install-integrity.cjs` (`bin/link-overlay.exe`);
- `installer/care/integrity.go`, `installer/care/integrity_test.go`, `installer/care/shutdown_windows.go` (`link-overlay.exe`);
- `src/play/protocol.cjs`, `src/play/session.cjs`, `src/play/ipc.cjs`, `src/play/device.cjs`, `src/play/overlay.cjs`, `src/play/overlay.js` (переписаны/существенно сокращены);
- `src/renderer/play-panel.mjs`, `src/renderer/play-input.mjs`, `src/renderer/play-controller.mjs`, `src/renderer/index.html`, `src/renderer/input-editor.mjs`, `src/renderer/l10n/en.json`, `src/renderer/help-content.mjs`, `src/renderer/play-wire.mjs` (комментарий compatibility), `src/renderer/peer.mjs` (комментарии compatibility);
- `tests/play-session.test.cjs`, `tests/play-ipc.test.cjs`, `tests/play-controller.test.mjs`, `tests/play-ui.test.mjs`, `tests/play-cutover.test.cjs` (создан), `tests/play-transport-v2.test.cjs`, `tests/host-switch.test.cjs`, `tests/diagnostics.test.cjs`, `tests/install-integrity.test.cjs`, `tests/private-chat-desktop.cjs`, `tests/room-chat-browser.cjs`;
- `README.md`, `README_RU.md`, `docs/REMOTE_PLAY_QA_RU.md`, `docs/RELEASE_0.9.0.md` (пометки/redaction);
- `docs/RP-07_SDK_REMOVAL_RU.md` (создан), `docs/evidence/RP-07/{grep-audit.json,pack-audit.json,electron-smoke.json,summary.json,README_RU.md}` (созданы).

**Не изменялись (в RP-07):** `third-party-sources/HIDMaestro/*`, `native/virtual-input/*`, `src/play/transport-v2.cjs`, `src/play/device-host.cjs`, `src/play/model/*`, `src/play/input-hub.cjs`, `src/diag/*`, `src/direct/service.cjs`, `src/direct/ipc.cjs`, `src/main.cjs`, `src/preload.cjs`, `src/renderer/app.mjs` (изменения в них в рабочей копии относятся к предыдущим RP-00…RP-06 и не переписывались), `package.json`, `package-lock.json`, `node_modules`, `docs/RP-00_*`…`docs/RP-06_*` (кроме отчёта RP-07).

---

## 4. Что удалено/заменено в тестах

- **SDK-зависимые ручные стенды удалены:** `play-pads-window.cpp` (собирал SDK header), `play-pads.cjs`, `play-windows.cjs`, `play-slow-window.cjs`, `play-godot.cjs`, `play-desktop.cjs`, `play-browser.cjs`, `play-webrtc.cjs`, `play-network.cjs`, `play-tutorial.cjs`, `play-game/`.
- **Сохранены и переработаны полезные тесты безопасности/валидации:**
  - `tests/play-session.test.cjs` — route/link/wire/identity fence, лимит 7 peers, rate limit, `ask` hint (30 с, 0.5/с burst 2), отказ v1 offer/input, типы/границы refusals, отсутствие device/open/grant;
  - `tests/play-ipc.test.cjs` — выбор источника/токен, `focused()`, shortcut, overlay scope/stale callbacks, host-only отказы, `seats` typed refusal без helper, typed offer refusals, compatibility receive, 15 циклов reset без утечек;
  - `tests/play-controller.test.mjs` — диаграммы, профили/dead zones/remap, playback args, Space/`Ctrl+Shift+F9`/snapshot validation, PlayWire close, отсутствие legacy `input/encode/assignment`, `keyboardToPadSnapshot`;
  - `tests/play-ui.test.mjs` — hotkey/конфликты/fallback, overlay model, C02/ask/permissions, UI id/l10n/help, отсутствие legacy-режимов/SDK в HTML/`input-editor`/`en.json`/help, Space;
  - `tests/play-transport-v2.test.cjs` / `tests/host-switch.test.cjs` — v2 negotiation/валидация/отказ v1, transport/DeviceHost model, host switch, 120-мин fake clock, 20 смен;
  - `tests/diagnostics.test.cjs` — схема/менеджер/redaction; тест диагностики PlaySession переписан на cutover (session transition + safe legacy update notice, без фиктивных grant/device);
  - `tests/play-state-machines.test.cjs`, `tests/input-hub.test.cjs`, `tests/device-host.test.cjs` — без регрессий; реальный C# DeviceHost `--selftest` и `--mock` спавн-тесты зелёные (при наличии temp-сборки);
  - `tests/install-integrity.test.cjs` — `link-overlay.exe` обязателен, `link-play.exe` отсутствует;
  - `tests/play-cutover.test.cjs` (новый) — **C01** (отсутствие 18 удалённых артефактов/SDK-маркеров в product scope и helper, overlay-only native, запрет legacy protocol exports, inventory; **+ C01 replacement system API probe**: `PlayCoordinator`+`DeviceHostModelBackend`+`MockDeviceHost`: 3 virtual pad + physical XInput 0 → индексы 1..3, 4-й → `NO_SLOT`, полный pad snapshot/apply, pause→neutral, close→destroy; **C02**: v1 offer/actions → no grant/input, typed refusal + v1 ended/stop, v2 negotiation UNSUPPORTED_VERSION, ordinary `sharing` сохранён);
  - `native/play/overlay_windows_test.go` — Go test overlay-only mode.
- **Всего тестов:** 846 в полном прогоне (843 pass / 0 fail / 3 skip — существующие опциональные skip: 2× optional local archive imports, native bridge loopback credentials). Профильный набор — 129/129 pass.

---

## 5. Фактические команды и результаты (24.12.2026)

Окружение: Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, Go 1.27.5 (portable `tools/go`), Electron 45.2.3, процесс не elevated. Команды из корня рабочей копии, если не указано иное.

| Команда | Результат |
|---|---|
| `. ..\..\tools\env.ps1; go test ./...` в `native/play` | **PASS**, exit 0: `ok craftcode.link/play` (~0.7 с), тест `TestOverlayHelperAcceptsOnlyOverlayMode` PASS |
| `. ..\..\tools\env.ps1; go test ./...` в `installer/care` | **PASS**, exit 0: `ok craftcode.link/installer/care` (~4.8 с) |
| `. ..\..\tools\env.ps1; npm run build:play` | **PASS**, exit 0: `bin/link-overlay.exe`, 2 770 432 B; сообщение «Window overlay helper built.» |
| `node scripts/check.cjs` | **PASS**, exit 0: `Syntax OK: 475 JavaScript files.` |
| `node --test tests/play-cutover.test.cjs` | **PASS**: tests 3, pass 3, fail 0, skip 0 (C01, C01 system probe, C02) |
| `node --test tests/play-ui.test.mjs` | **PASS**: tests 8, pass 8, fail 0, skip 0 |
| `node --test tests/play-session.test.cjs tests/play-ipc.test.cjs` | **PASS**: tests 13, pass 13, fail 0, skip 0 |
| Профильный набор: `node --test tests/play-state-machines.test.cjs tests/play-session.test.cjs tests/play-ipc.test.cjs tests/play-controller.test.mjs tests/play-ui.test.mjs tests/play-transport-v2.test.cjs tests/host-switch.test.cjs tests/device-host.test.cjs tests/input-hub.test.cjs tests/diagnostics.test.cjs tests/install-integrity.test.cjs tests/library-package.test.cjs tests/play-cutover.test.cjs` | **PASS**, exit 0: tests **129**, pass **129**, fail **0**, skipped **0** (~3.96 с) |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | **PASS**, exit 0: tests **846**, pass **843**, fail **0**, skipped **3**, duration ~121 892 мс; 3 skip — существующие опциональные |
| `$env:NODE_PATH='C:\Users\Admin\AppData\Local\Temp\opencode\pw\node_modules'; $env:RP06_EVIDENCE='docs\evidence\RP-07\electron-smoke.json'; node tests/play-ui-desktop.cjs` | **PASS**, exit 0; `passed=true`, `errors=[]`; hotkey `Shift+\`` registered; вкладки RU/EN; `HIDMaestro: Не установлен (NEEDS_INSTALL)`; helper «Доступен (только оверлей и горячая клавиша)»; `inputLab`/редактор без grant; гостевой пустой экран/ask error; 800×600 `horizontalOverflow=0`, `clipped=[]` |
| `. ..\..\tools\env.ps1; npm run pack:win -- --arch x64 --output out/CRAFTCODE-LINK-0.9.1-win-x64-rp07` | **PASS**, exit 0; `Electron SHA-256 verified: 489cd061908e697394b004298bf5ffd345c935d10e8ca197ba819f019ab2dec0`; portable dir ready |
| Аудит поставки (`docs/evidence/RP-07/pack-audit.json`) | **PASS**: 314 файлов; `bin` содержит `link-overlay.exe`, нет `link-play.exe`; helper 2 770 432 B SHA-256 `a69d7659a724a62b86e2fe20a2561c123fcb5d89647b739f267f82a9f6815e63`; в helper есть `GetForegroundWindow/RegisterHotKey/overlay/toggle/active/busy/inactive`, нет `WM_COPYDATA/SendMessageTimeoutW/CRAFTCODE.LINK.Pad.v1/padMagic/padProp/gameClass/XInputGetState`; `sdkMarkersFound=[]`; `BUILD-INFO.integrity.files` = 127 (+BUILD-INFO=128), `hasOverlay=true`, `hasLegacyLinkPlay=false`, `hasSdkPath=false` |
| Аудит grep (`docs/evidence/RP-07/grep-audit.json`) | **PASS** для product scope (`src`, `scripts`, `native/play`, `README*`, `package.json`): `productHitsCount=0`; 18 удалённых артефактов отсутствуют; `native/play` = `go.mod`, `main_windows.go`, `overlay_windows.go`, `overlay_windows_test.go`; легитимный `SendMessageTimeoutW` в `tests/windows-maintenance-ui.py` сохранён |
| `node -e` инвентарь `src/install-integrity.cjs` | **PASS**: 127 записей + BUILD-INFO = 128 ≤ 128; `link-overlay.exe` есть, `link-play.exe` нет |

Журналы прогонов и temp-артефакты — только в `%TEMP%\opencode\` (`rp07-full-final.log`, `rp07-profile-final.log`, `rp07-pack-final.log`, `rp07_pack_audit.json`); бинарники/логи не копировались в репозиторий (кроме evidence JSON). Portable-вывод `out/CRAFTCODE-LINK-0.9.1-win-x64-rp07` — в `.gitignore` (`out/`), не коммитился и не публиковался. Фоновых процессов не осталось.

---

## 6. Аудит ссылок до/после и допустимые упоминания

- **До cutover** `git grep` находил: `native/play/sdk/{link_pads.hpp,README.md}`, `pad_windows.go` (`padMagic`, `padProp`, `CRAFTCODE.LINK.Pad.v1`, `WM_COPYDATA`), `turn_windows.go`/`main_windows.go` (`SendMessageTimeoutW`, `gameClass`, whitelist), `tests/play-pads-window.cpp`/`play-pads.cjs`/`play-windows.cjs`/`play-godot.cjs`/`play-desktop.cjs`/`play-browser.cjs`/`play-webrtc.cjs`/`play-network.cjs`, ссылки в `README*`, `docs/REMOTE_PLAY_QA_RU.md`, `docs/RELEASE_0.9.0.md`, `src/renderer/input-editor.mjs`/`l10n/en.json` («Геймпад LINK · игра с SDK»), `src/install-integrity.cjs`/`installer` (`link-play.exe`).
- **После cutover** product scope чист: `productHits=[]`; удалённые 18 артефактов отсутствуют; `sdkMarkersFound=[]` в распакованной поставке; `native/play` содержит только overlay-only файлы.
- **Оставшиеся допустимые упоминания (классификация):**
  1. `tests/play-cutover.test.cjs`, `tests/play-ui.test.mjs` — строки запрещённых маркеров только внутри assert-проверок отсутствия (C01/UI safety tests), не инструкции и не код продукта;
  2. исторические отчёты/исследование `docs/RP-00_*`…`docs/RP-06_*`, `docs/RP-01A_*`, `docs/evidence/RP-06/*` — не переписывались по условию (в них упоминается старый SDK/`link-play.exe` как состояние до RP-07); этот отчёт и evidence RP-07 также содержат такие термины для аудита;
  3. `docs/RELEASE_0.9.0.md` и `docs/REMOTE_PLAY_QA_RU.md` — исторические публичные заметки/журнал с явной пометкой «SDK/оконный ввод удалены в RP-07»; активные ссылки-инструкции и команды fixture удалены/переписаны;
  4. `tests/windows-maintenance-ui.py` — легитимный `SendMessageTimeoutW` для окна обслуживания Windows (не игровой ввод, не удалялся согласно условию о законных оконных сообщениях);
  5. `third-party-sources/HIDMaestro/*`, `licenses/*`, `native/wgc/capture.cpp` (`D3D11_SDK_VERSION`) — сторонний/лицензионный/системный контекст, не LINK Gamepad SDK;
  6. `src/play/model/adapter.cjs`, `src/play/input-profiles.cjs` (и тесты `play-state-machines.test.cjs`/`input-hub.test.cjs`) — read-only/локальные legacy-совместимые преобразования профилей (миграция `craftlink.controller.v1`, 8 действий в локальном профиле) по требованиям RP-02; **не** сетевой backend, не создают grant/устройство и не отправляют ввод;
  7. `src/renderer/play-wire.mjs`/`peer.mjs` — v1-каналы/`play-capable-v1` оставлены только как compatibility-listener для получения `offer` от старого хоста и отправки refusal/`ask` (см. §2.4); input-ветвей/валидации кадров/grant в них нет.

---

## 7. C01 / C02 — приёмка

| ID | Критерий (05_ACCEPTANCE_MATRIX) | Статус | Доказательство |
|---|---|---|---|
| **C01** | В актуальном продукте нет SDK, header, примеров и зависимостей game integration | **PASS (L0 repo + pack audit)** | `tests/play-cutover.test.cjs` C01 (18 артефактов отсутствуют, product scope 0 маркеров, native/play overlay-only, запрещённые protocol exports отсутствуют, inventory без `link-play.exe`); `native/play/overlay_windows_test.go`; `docs/evidence/RP-07/grep-audit.json`; `pack-audit.json` (`sdkMarkersFound=[]`, helper без input API, `link-play.exe` отсутствует); `tests/play-ui.test.mjs` (HTML/EN/help/input-editor без legacy/SDK-инструкций) |
| **C02** | Legacy peer: понятное требование обновления Remote Play; обычная связь сохранена | **PASS (L0)** | `tests/play-cutover.test.cjs` C02 (v1 `offer/actions` → no grant/input; `ended/unsupported` + `stop`; `negotiateVersion(v1)` → `UNSUPPORTED_VERSION`; `sharing` работает); `tests/play-session.test.cjs`, `tests/play-ipc.test.cjs`, `tests/play-ui.test.mjs`; UI сообщение `reasons.update` и метка `updateRequired`; полный набор регрессии 846 тестов |

**Заменяющие системные fixtures (не просто удаление SDK-тестов):** C01 system API probe (`PlayCoordinator`+`DeviceHostModelBackend`+`MockDeviceHost`, physical XInput 0 + 3 virtual pad → индексы 1..3, 4-й → `NO_SLOT`, полный pad snapshot/apply, pause→neutral, close→destroy) и существующие `tests/device-host.test.cjs` (C# `--selftest`, `--mock` spawn через pipes, watchdog ≤500 мс, typed `NEEDS_INSTALL`), `tests/play-controller.test.mjs` (snapshot validation/Space/reserved hotkey), `tests/play-transport-v2.test.cjs`/`host-switch.test.cjs` (полные снимки pad/keyboard/mouse).

---

## 8. Ограничения, риски и открытые долги

1. **Реальный HIDMaestro runtime — `NOT RUN / BLOCKED`.** Драйвер не установлен, `HMReadOnlyProbe` = `NEEDS_INSTALL`; `HMContext`/`CreateController`/`SubmitState/Keyboard/Mouse`/`hmswd.exe`/`GameInputSvc` не запускались; реальные XInput/HID K+M/Raw Input/neutral/identity/crash watchdog не проверялись. Нужны отдельные согласия владельца: одноразовая ВМ Win10 22H2 + Win11 с snapshot/trust-store только в ВМ (HM01–HM15, A01–A17), затем production-подпись/каталог (A04) и физические ПК.
2. **Live UI/Electron не подключён к v2 transport/DeviceHost/HIDMaestro.** `transport-v2.cjs`/`device-host.cjs`/`model/*` проверены L0/mock; в живом приложении `playIPC`/UI показывают `NEEDS_INSTALL` и возвращают typed отказы (`NEEDS_INSTALL`/`V2_RUNTIME_NOT_CONNECTED`), не используя legacy. Подключение v2-каналов к `PlayWire`/DataChannel/`TransportV2Host`, реальные системные статусы pad/K/M и UI-прогресс/причина/отмена host switch — долг RP-04/06/08. Это осознанный cutover без fallback: старый ввод удалён, новый runtime ещё не активирован.
3. **Compatibility-listener v1 каналов.** `play-wire.mjs`/`peer.mjs` сохраняют v1 метки каналов и `play-capable-v1`, чтобы старый хост мог открыть канал и получить `ended/unsupported` + `stop`; `PlaySession` не принимает/не создаёт grant/input. Это узкая ветка отказа (C02), не backend; удалить её можно только после отказа от поддержки старых клиентов/обновления протокола (отдельное решение).
4. **Production signing / MSI/EXE / clean install.** Portable-каталог `pack:win` собран без подписи (`signedByCRAFTCODE:false`), MSI/EXE не собирались по ограничению; clean install/upgrade/uninstall/rollback и подпись — RP-08/решение владельца. Драйвер/`HIDMaestro` в поставку не входят.
5. **Нативный overlay helper.** Переименован в `link-overlay.exe`, Go test проверяет только overlay-режим; реальный `RegisterHotKey` поверх игры/эксклюзивный fullscreen/хук фокуса с реальным окном — **NOT RUN** (нет игры/стенда в этом прогоне). В Electron smoke helper присутствует (`AVAILABLE`), но in-game watcher не запускался.
6. **Обучающее видео.** `src/renderer/assets/tutorials/play.mp4`/`.vtt`/`.jpg` не перезаписывались (нужен демо-профиль и запись нового UI/панели). Текст справки, первые шаги, README, RU/EN обновлены; по `AGENTS.md` перед выпуском ролик нужно перезаписать — **NOT RUN/DEFERRED**.
7. **Публичные исторические документы.** `docs/REMOTE_PLAY_QA_RU.md` и `docs/RELEASE_0.9.0.md` сохраняют исторические измерения/описания с явными пометками об удалении; прошлые отчёты RP-00…RP-06 не переписывались (по условию). Ссылки на SDK-инструкции удалены/заменены.
8. **Внутренние read-only legacy-совместимые артефакты модели/профилей.** `model/adapter.cjs` (маппинг descriptor `craftlink.play.v1`→модель) и локальные `input-profiles` (8 действий в профиле `craftlink.controller.v1`, режимы «Геймпад → клавиши/системный геймпад») сохранены согласно RP-02; они не являются сетевым backend/оконным вводом и не создают grant/ввод. При желании их можно удалить отдельным этапом после миграции профилей (не требуется для C01).
9. **Два/три физических ПК, игры (Heroes III и др.), реальный LAN/WAN/relay, host switch, античит-границы, 120-минутный прогон** — **NOT RUN / BLOCKED** (RP-08).
10. **Скрипты/документация Jenkins/NSIS/CI** обновлены в части имени helper (`integrity.go`, `integrity_test.go`, `shutdown_windows.go`); полный цикл установщика/MSI/EXE и CI-публикации не запускался. `npm run build:play` по-прежнему собирает overlay helper (имя скрипта сохранено для совместимости команд).

---

## 9. Следующий шаг — RP-08 (external playtest, privacy/security regression, release acceptance)

1. **Реальный runtime-гейт HIDMaestro (после точечного согласия владельца):** одноразовая ВМ Win10 22H2 + Win11, snapshot, read-only probe без `HMContext`, explicit install/trust-store только в ВМ, HM01–HM15/A01–A17; проверить XInput/XInputGetState/Raw Input/DirectInput/HID K+M, нейтрализацию при kill/lease/EMERGENCY, отсутствие зажатых клавиш, отсутствие auto-install при старте. При недоступности стенда — оставить `BLOCKED` и запросить решение, не обходить подпись/безопасность.
2. **Production-подпись/поставка:** решение владельца по доверенной подписи пакета/helper/каталога (A04), SBOM/NOTICE HIDMaestro (MIT) + Microsoft runtime, self-contained DeviceHost x64, clean Win10/11 install/upgrade/uninstall/rollback без изменения trust-store пользователя; MSI/EXE — отдельным согласованным этапом (в RP-07 не собирались).
3. **Подключение v2/DeviceHost к живому рантайму:** `PlayWire`/DataChannel v2 lanes (`link-play-control-v2`/`link-play-state-v2`), `TransportV2Host`/`GameHostAuth`/host switch в UI, `DeviceHostClient`/`HidMaestroBackend` к планировщику/очередям, реальные статусы pad/K/M вместо `NEEDS_INSTALL`, diagnostics события без raw; после этого удалить compatibility-listener при согласованном прекращении поддержки старых клиентов.
4. **RP-08 QA на стендах:** Win10→Win11 и обратно, LAN/WAN/relay, два/три физических ПК, реальные игры (Heroes III версия/режим, XInput co-op, старый DirectInput/HID, Godot/UE без SDK), 120 мин, аварии/фокус/UAC/лок-скрин, host switch A→B→C→A с сохранением voice/chat/media, обычные звонки/чат/стримы/Game LAN/библиотека, RU/EN, справка; перезаписать `play.mp4`/постер/субтитры; собрать подписанный релиз и SHA-256, не публиковать без разрешения владельца.

**Итог:** RP-07 в доступном объёме (L0 + Go + pack + Electron smoke) **выполнен и подтверждён**; C01/C02 PASS; финальный продукт не содержит LINK Gamepad SDK, `link_pads.hpp`, `CRAFTCODE.LINK.Pad.v1`, `padMagic`, `WM_COPYDATA`-геймпад-приёмника, `SendMessageTimeoutW`/whitelist и legacy 8-клавишного/оконного input backend. Реальный системный ввод и релиз остаются `BLOCKED/NOT RUN` до HIDMaestro runtime/подписи/физических стендов (RP-08).
