# RP-08 — финальная QA, матрица приёмки и honest-отчёт о блокерах

> **SUPERSEDED по L1:** отчёт/evidence датированы до RP-01A.4; L1 explicit-install/POC выполнен 24.12.2026, см. `docs/RP-01A_VM_POC_RU.md` и `docs/evidence/RP-01A/vm-l1/`; L2 не использовалась; production gate остаётся BLOCKED (уточнение 24.12.2026). Исходный текст отчёта и `docs/evidence/RP-08/**` не переписывались.

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-08 (финальная QA / release acceptance; только проверки, документы и evidence)  
**Дата:** 24.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent)  
**Окружение:** Windows 10 Pro 22H2 x64 (10.0.19045; buildNumber 19045; по RP-01A read-only probe 19045.6456), Node v26.15.0, Go 1.27.5 (portable `tools/go`), Electron 45.2.3, процесс **не elevated** (read-only snapshot `elevated=false`).  
**Git:** ветка `feature/remote-play`, HEAD `596d9914b96d5813d2e40c430827719444621323` (Release 0.9.1), `package.json` = 0.9.1. Коммитов, push и публикаций в этой сессии не было.  
**Backend (решение владельца, не менялось):** HIDMaestro 2.4.2; драйвер/runtime не устанавливались и не запускались, `HMContext`/`CreateController`/`hmswd.exe`/`GameInputSvc` не запускались, trust store/реестр/сертификаты/службы не изменялись.  
**Связанные документы:** `AGENTS.md`, handoff `05_ACCEPTANCE_MATRIX_RU.md`, `04_IMPLEMENTATION_ROADMAP_RU.md`, `09_BACKEND_INTEGRATION_AND_DECISION_RU.md`, `11_HIDMAESTRO_INTEGRATION_RUNBOOK_RU.md`, `12_HIDMAESTRO_QA_AND_RELEASE_RU.md`, `13_DEEPSEEK_STAGE_TRACKER_RU.md`, `docs/RP-00_DIAGNOSTICS_REPORT_RU.md`, `docs/RP-01A_POC_RU.md`, `docs/RP-01A_DRIVER_SAFETY_RU.md`, `docs/RP-03_DEVICE_HOST_RU.md`, `docs/RP-04_TRANSPORT_RU.md`, `docs/RP-05_HOST_SWITCH_RU.md`, `docs/RP-06_UI_RU.md`, `docs/RP-07_SDK_REMOVAL_RU.md`, `docs/evidence/RP-00..RP-07/*`.

> **Граница доказательств:** RP-08 выполнен на уровне **L0 (Node/Go unit + mock/portable pack)**, **pack audit**, **Electron packaged smoke** (реальный `CRAFTCODE-LINK.exe` из новой сборки, временный именованный профиль, один ПК) и **read-only машинного снимка до/после**. Реальный HIDMaestro runtime (`HMContext`/`CreateController`/`hmswd.exe`), установка драйвера/сертификатов, production-подпись/каталог, MSI/EXE-установщик, чистые Win10/11, два/три физических ПК, реальные сети LAN/WAN/relay/WebRTC, реальные игры (Heroes III и др.), нативный оверлей в игре, перезапись обучающего видео и live-подключение v2/DeviceHost к UI — **NOT RUN / BLOCKED**. L0/mock PASS не является доказательством системного ввода.

---

## 1. Итоговый вердикт

**Release НЕ готов к публичной поставке.**  
**Переносимая сборка `out/CRAFTCODE-LINK-0.9.1-win-x64-rp08` пригодна только для ограниченного локального тестирования/демо** на доступном L0/portable/Electron уровне; она не подписана (`signedByCRAFTCODE:false`), не содержит драйвера HIDMaestro и не должна представляться как production-ready/release-кандидат.

**Что фактически PASS:**
- `node scripts/check.cjs` — **PASS** (`Syntax OK: 475 JavaScript files.`).
- Полный набор тестов `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` — **PASS**, exit 0: **846 tests, 843 pass, 0 fail, 3 skipped** (3 существующих опциональных skip), duration ~177 с.
- Профильный набор из 13 файлов — **PASS**: **129/129** (fail 0, skip 0). Профильные приёмочные тесты: `diagnostics.test.cjs` **15/15**, `play-cutover.test.cjs` **3/3**, `library-package.test.cjs` **2/2**, `install-integrity.test.cjs` **8/8**, `play-ui.test.mjs` **8/8**.
- `go test -count=1 ./...` в `native/play` — **PASS** (`ok craftcode.link/play 0.656s`, overlay-only тест); в `installer/care` — **PASS** (`ok craftcode.link/installer/care 4.690s`).
- `npm run build:play` — **PASS**: `bin/link-overlay.exe` 2 770 432 Б, SHA-256 `a69d7659a724a62b86e2fe20a2561c123fcb5d89647b739f267f82a9f6815e63`.
- `npm run pack:win -- --arch x64 --output out/CRAFTCODE-LINK-0.9.1-win-x64-rp08` — **PASS**, exit 0; portable-каталог `out/CRAFTCODE-LINK-0.9.1-win-x64-rp08`: **988 файлов, 408 796 188 байт**; `CRAFTCODE-LINK.exe` 249 850 368 Б SHA-256 `6d5ee96252d41e82c7733385b5de5915d4136cf9de335a02bac7950f1ec2caa1`; `BUILD-INFO.json` 22 430 Б SHA-256 `3f95dd338a357a9502a4e240ef28f7a42e43b74f4087ad658badd9b92e4c678c`; `signedByCRAFTCODE=false`.
- Pack audit (`docs/evidence/RP-08/pack-audit.json`) — **PASS**: `sdkMarkersFound=[]`; `link_pads`/`link_pads.hpp`/`CRAFTCODE.LINK.Pad.v1`/`padMagic`/`WM_COPYDATA`-геймпад-код/`link-play.exe` отсутствуют; `resources/app/bin/link-overlay.exe` (2 770 432 Б, тот же SHA-256) — overlay-only (нет `WM_COPYDATA`, `SendMessageTimeoutW`, `CRAFTCODE.LINK.Pad.v1`, `padMagic`, `padProp`, `gameClass`, `XInputGetState`, `SendInput`, `link-play`; есть `GetForegroundWindow`, `RegisterHotKey`, `overlay`, `toggle`, `active`, `busy`, `inactive`); `src/diag/*` (4), `src/play/model/*` (11), `device-host.cjs`, `transport-v2.cjs`, `input-hub.cjs`, `input-profiles.cjs` в поставке есть; инвентарь **127 записей + BUILD-INFO.json = 128 ≤ 128**, все 127 хэшей сверены (`allHashesMatch=true`, `mismatches=[]`).
- Electron packaged smoke (`docs/evidence/RP-08/electron-packaged-smoke.json`) — **PASS**: запуск реального `CRAFTCODE-LINK.exe` из `rp08` с временным именованным профилем `rp08-pkg-my0nnbwqpusb` (без стабов, без реального DeviceHost/HMContext/hmswd): версия 0.9.1, есть кнопка «Играть вместе» и вкладка «Диагностика»; панель «Играть вместе» открывается без комнаты (вкладки «Игровая сессия / Мои устройства / Участники», пустое состояние), статусы честные (`HIDMaestro: Не установлен (NEEDS_INSTALL)...`, hotkey «Активна: Shift + Ё...»); диагностика start → marker → stop → ZIP `LINK_DIAG_20261223_213852_abcdef01.zip` (10 записей, 6 событий, 2 метрики, `partial:false`, `complete:true`, checksums, correlation `abcdef0123456789`, секретная заметка без opt-in в ZIP не попала, export enabled); `pageerror=0`; приложение закрыто, временный профиль удалён (`profileRemoved=true`).
- Privacy/security regression и машинный снимок — **PASS**: redaction/legacy-negotiation/C01/C02/инвентарь проходят; read-only snapshot before/after **идентичны** (`changedFields=[]`): нет `%ProgramFiles%\HIDMaestro`, `%ProgramData%\HIDMaestro`, ключей `HKLM\SOFTWARE\HIDMaestro*`, сертификатов `CN=HIDMaestroTestCert`/HIDMaestro, служб/DriverStore HIDMaestro; `GameInputSvc=Stopped|Manual` (registryStart=3) не изменена; список процессов совпадает (только 6 предсуществовавших установленных `CRAFTCODE-LINK.exe`, запущенных 23.12.2026 13:34 локально); новых фоновых процессов и временных профилей не осталось.

**Что FAIL / BLOCKED / NOT RUN (не заявляется как PASS):**
- **A17 — FAIL (унаследовано из RP-01A.1/2):** побайтовая воспроизводимость native DLL/EXE/Core не достигнута; INF совпадают. Нужна детерминированная сборка (`/Brepro` и т.п.) или явно принятое ограничение владельцем.
- **A04 / production signing — BLOCKED:** неподписанная сборка; подтверждённого бесплатного доверенного маршрута подписи нет; self-signed `CN=HIDMaestroTestCert` недопустим для пользователей; публичный каталог/IDE-подпись не проверялись.
- **Реальный HIDMaestro runtime/POC (HM01–HM15, A01–A17, `poc`), L1 Win10 22H2 VM и L2 Win11 VM — NOT RUN / BLOCKED:** нет явного согласия владельца на одноразовую ВМ, установку драйвера/тестового сертификата и изменение trust store только в ВМ; `HMContext`/`CreateController`/`Submit*`/`hmswd.exe` на реальном драйвере не исполнялись; реальные XInput/Raw Input/DirectInput/HID K+M, neutral/identity, watchdog при kill, сосуществование с другим consumer и удаление не проверялись.
- **MSI/EXE-установщики, clean install/upgrade/uninstall/rollback на Win10/11 (V06, L5) — NOT RUN:** установщики не собирались и не запускались; проверен только неподписанный portable-каталог.
- **Два/три физических ПК (L3/L4), LAN/WAN/relay/WebRTC, реальные голос/видео/чат/Game LAN/библиотека, host switch H01–H03 и 120 мин N03 вживую — NOT RUN / BLOCKED.**
- **Реальные игры K01–K03 / A07** (Heroes III с версией/режимом окна, XInput co-op, DirectInput/HID, Raw Input, UE/Godot) — **NOT RUN / BLOCKED.**
- **D05** (overhead off/on), **D06** (два ПК, marker/correlation), реальные OS disk full/access denied и реальное аварийное завершение/перезагрузка — **NOT RUN / BLOCKED**.
- **S02** (UAC/лок-скрин/чужое foreground-окно), реальное глобальное нажатие **S03** в игре, реальные **V01–V05**, **U01** live room на 2 ПК, **U02** нативный оверлей в реальной игре, **U03** DPI 125–150% — **NOT RUN / BLOCKED**.
- **Live-интеграция `transport-v2` / `DeviceHostClient` / HIDMaestro с Electron UI/PlayWire — NOT DONE:** живой UI честно возвращает `NEEDS_INSTALL` / `V2_RUNTIME_NOT_CONNECTED`; это осознанный cutover без legacy fallback.
- **Перезапись обучающего ролика `src/renderer/assets/tutorials/play.*` — NOT RUN / DEFERRED** (тексты справки/первые шаги обновлены в RP-06/07; ролик требует демо-профиля и записи).
- **Юридическое решение** по 3 allowlist-профилям (`xbox-360-wired`, `keychron-q6`, `logitech-g502-hero`) + `xusb-companion` и условиям распространения `Microsoft.Windows.SDK.NET.Ref`/`WinRT.Runtime` — **NOT VERIFIED / требуется решение владельца**.

Не заявляется production-ready, системный ввод, универсальная совместимость со всеми играми/античитами или релизная готовность.

---

## 2. Фактически выполненные команды и результаты (24.12.2026)

Окружение: Windows 10 Pro 22H2 x64 (10.0.19045), процесс не elevated, Node v26.15.0, Go 1.27.5 (portable `tools/go`), Electron 45.2.3. Команды — из `E:\Voice и mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`, если не указано иное.

| Команда | Результат |
|---|---|
| `node scripts/check.cjs` | **PASS**, exit 0: `Syntax OK: 475 JavaScript files.` |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | **PASS**, exit 0: tests **846**, pass **843**, fail **0**, cancelled **0**, skipped **3**, todo **0**, duration **177 071 мс** (~177 с). 3 skip — существующие опциональные: `optional local archive imports without modifying original`, `optional local archive publishes, installs, moves twice and uninstalls without running its executable`, `native bridge exposes only loopback credentials and revocation closes its listener`. |
| Профильный набор (13 файлов: `play-state-machines`, `play-session`, `play-ipc`, `play-controller`, `play-ui`, `play-transport-v2`, `host-switch`, `device-host`, `input-hub`, `diagnostics`, `install-integrity`, `library-package`, `play-cutover`) | **PASS**, exit 0: tests **129**, pass **129**, fail **0**, skipped **0**, duration 4 932 мс. |
| `node --test --test-reporter=tap tests/diagnostics.test.cjs` | **PASS**: tests 15, pass 15, fail 0, skipped 0. |
| `node --test --test-reporter=tap tests/play-cutover.test.cjs` | **PASS**: tests 3, pass 3, fail 0, skipped 0 (C01, C01 system API probe, C02). |
| `node --test --test-reporter=tap tests/library-package.test.cjs` | **PASS**: tests 2, pass 2, fail 0, skipped 0. |
| `node --test --test-reporter=tap tests/install-integrity.test.cjs` | **PASS**: tests 8, pass 8, fail 0, skipped 0. |
| `node --test --test-reporter=tap tests/play-ui.test.mjs` | **PASS**: tests 8, pass 8, fail 0, skipped 0. |
| `. tools/env.ps1; go test -count=1 ./...` в `native/play` | **PASS**, exit 0: `ok craftcode.link/play 0.656s`; `TestOverlayHelperAcceptsOnlyOverlayMode` (принимается только `{"mode":"overlay"}`, отклоняются `actions/pointer/both/pad/seats/release`, лишние поля, trailing, malformed). |
| `. tools/env.ps1; go test -count=1 ./...` в `installer/care` | **PASS**, exit 0: `ok craftcode.link/installer/care 4.690s`. |
| `. tools/env.ps1; npm run build:play` | **PASS**, exit 0: `Window overlay helper built.`; `bin/link-overlay.exe` 2 770 432 Б, SHA-256 `a69d7659a724a62b86e2fe20a2561c123fcb5d89647b739f267f82a9f6815e63`. |
| `. tools/env.ps1; npm run pack:win -- --arch x64 --output out/CRAFTCODE-LINK-0.9.1-win-x64-rp08` | **PASS**, exit 0; `Electron SHA-256 verified: 489cd061908e697394b004298bf5ffd345c935d10e8ca197ba819f019ab2dec0`; `Portable application ready: ...out\CRAFTCODE-LINK-0.9.1-win-x64-rp08`. |
| Pack audit (`rp08_pack_audit.cjs` → `docs/evidence/RP-08/pack-audit.json`) | **PASS**: 988 файлов; 127+1=128; `sdkMarkersFound=[]`; helper overlay-only; `link-play.exe` отсутствует; все 127 хэшей совпали. |
| Electron packaged smoke (`rp08_packaged_smoke.cjs` → `docs/evidence/RP-08/electron-packaged-smoke.json`) | **PASS**, exit 0: `ok=true`, `started=true`, `packaged=true`, version 0.9.1, profile `rp08-pkg-my0nnbwqpusb`, 10 записей ZIP, 6 событий, 2 метрики, `pageerror=0`, профиль удалён. |
| Read-only snapshot before/after (`rp08_snapshot.ps1`, `rp08_snapshot_compare.cjs` → `docs/evidence/RP-08/machine-snapshot-before-after.json`) | **PASS**: `identical=true`, `changedFields=[]`; `GameInputSvc=Stopped|Manual`; нет HIDMaestro-путей/ключей/сертификатов/служб; процессы до/после совпадают. |

Журналы/временные файлы — только в `%TEMP%\opencode` (`rp08-full-tests.txt`, `rp08-pack.log`, `rp08_snapshot*.json/.ps1`, `rp08_*audit*.cjs`, `rp08_*smoke*.cjs`); в репозиторий бинарники и логи не копировались (только evidence JSON). Portable-вывод `out/` не коммитился и не публиковался.

---

## 3. Финальная переносимая сборка и pack audit

**Путь:** `out/CRAFTCODE-LINK-0.9.1-win-x64-rp08` (version 0.9.1, Electron 45.2.3, win32 x64).  
**Состав:** 988 файлов, 408 796 188 байт; portable-каталог без установщика, без драйвера HIDMaestro, без `native/` исходников; `resources/app/bin` содержит `Peer-TURN-LICENSES.txt`, `Wintun-LICENSE.txt`, `link-audio.exe`, `link-game.exe`, `link-overlay.exe`, `link-peer-turn.exe`, `link-route-watch.exe`, `link-wgc.node`, `wintun.dll` (и **не** содержит `link-play.exe`).  
**Подпись:** `BUILD-INFO.json` → `signedByCRAFTCODE:false`; сборка не подписана.

Ключевые файлы (полный список — в `docs/evidence/RP-08/pack-audit.json`):

| Файл | Байт | SHA-256 |
|---|---:|---|
| `CRAFTCODE-LINK.exe` | 249 850 368 | `6d5ee96252d41e82c7733385b5de5915d4136cf9de335a02bac7950f1ec2caa1` |
| `BUILD-INFO.json` | 22 430 | `3f95dd338a357a9502a4e240ef28f7a42e43b74f4087ad658badd9b92e4c678c` |
| `resources/app/package.json` | 471 | `8dc74020a920e420473c848992d2cb6573fd3e617be7c4737078f0c99fc830f8` |
| `resources/app/bin/link-overlay.exe` | 2 770 432 | `a69d7659a724a62b86e2fe20a2561c123fcb5d89647b739f267f82a9f6815e63` |
| `resources/app/src/diag/manager.cjs` | 53 322 | `34b00da18d7752ca0670c94fb49c16023e3e154a173639c2f61f313081752e45` |
| `resources/app/src/play/device-host.cjs` | 71 715 | `ce9397e9babe07bf7bdd51fdbf99b095241791c11fcb6f22565e9fba6dead5ca` |
| `resources/app/src/play/transport-v2.cjs` | 140 263 | `9071608a3b2ef19ec4e306220d08376a09dd2d315f71447ef2ed7ae38f69b932` |

**Pack audit — факты:**
- `sdkMarkersFound=[]`; `forbiddenSdkMarkersAbsent=true`; проверялись `link_pads`, `LinkPads`, `CRAFTCODE.LINK.Pad.v1`, `padMagic`, `padProp`, `WM_COPYDATA`, `SendMessageTimeoutW`, `gameClass`, `link-play.exe`, `actions-only`, `SDK game`, `игра с SDK`, `native/play/sdk`, `link_pads.hpp` (текст + бинарные `.exe`).
- `forbiddenPaths`: `sdkDirPresent=false`, `linkPadsHeaderPresent=false`, `actionsOnlyModeInSource=false`, `nativePlaySourcePackaged=false`.
- `link-overlay.exe`: отсутствуют `WM_COPYDATA`, `SendMessageTimeoutW`, `CRAFTCODE.LINK.Pad.v1`, `padMagic`, `padProp`, `gameClass`, `XInputGetState`, `SendInput`, `link-play`; присутствуют `GetForegroundWindow`, `RegisterHotKey`, `overlay`, `toggle`, `active`, `busy`, `inactive` → helper overlay-only; Go-тест `TestOverlayHelperAcceptsOnlyOverlayMode` PASS; исходники `native/play` — только `go.mod`, `main_windows.go`, `overlay_windows.go`, `overlay_windows_test.go`.
- Обязательные артефакты в поставке: `resources/app/src/diag/{ipc,manager,schema,zip}.cjs` (4), `resources/app/src/play/model/*` (11), `device-host.cjs`, `transport-v2.cjs`, `input-hub.cjs`, `input-profiles.cjs`; `BUILD-INFO.json` актуален (mtime 2026-12-23T21:36:20Z, 22 430 Б, SHA-256 выше).
- Integrity: `entries=127`, `withBuildInfo=128`, `limit=128`; `verifiedEntries=127`, `allHashesMatch=true`, `mismatches=[]`; `hasOverlay=true`, `hasLegacyLinkPlay=false`, `hasSdkPath=false`, `diagEntryCount=4`, `modelEntryCount=11`.

---

## 4. Electron packaged smoke (реальный упакованный exe, временный профиль)

Запуск: `out/CRAFTCODE-LINK-0.9.1-win-x64-rp08/CRAFTCODE-LINK.exe` с `--craftlink-profile=rp08-pkg-my0nnbwqpusb --mute-audio --no-error-dialogs` через Playwright-core (отдельная установка в `%TEMP%\opencode\pw\node_modules`, в проект не устанавливалась). Никакие native DeviceHost/HMContext/hmswd.exe не запускались; использовался временный именованный профиль `%APPDATA%\CRAFTCODE LINK\profiles\rp08-pkg-my0nnbwqpusb`, удалён после закрытия. Это запуск portable-приложения, **не** MSI/EXE-установщика.

Факты (`docs/evidence/RP-08/electron-packaged-smoke.json`):
- `started=true`, `ok=true`, `packaged=true`, version `0.9.1`, `errors=[]`, `pageerror=0`.
- UI: кнопка «Играть вместе» существует (`text="Играть вместе"`; скрыта вне комнаты), вкладка настроек «Диагностика» существует (`[data-pane="diagnostics"]`); панель «Играть вместе» открывается без комнаты (тем же main-событием `play-hotkey`, что и глобальный хоткей): вкладки **«Игровая сессия / Мои устройства / Участники»**, видимо пустое состояние `#playNoRoom`; `#playHotkeyStatus` = «Активна: Shift + Ё. Открывает и закрывает панель и не запускает показ.»; `#playDriverStatus` = «HIDMaestro: Не установлен (NEEDS_INSTALL). Системный ввод Remote Play 2.0 не подключён в этой сборке; старый оконный ввод удалён.».
- Диагностика: Settings → «Диагностика» → correlation `abcdef0123456789` → Start → Marker (заметка `RP08-ZERO-NOTE-SECRET-991` без opt-in) → Stop → `ready`; отчёт `LINK_DIAG_20261223_213852_abcdef01.zip`, 10 записей (`README_RU.txt`, `SUMMARY_RU.md`, `checksums.sha256`, `events/events-0001.jsonl`, `manifest.json`, `markers.jsonl`, `metrics/metrics.jsonl`, `snapshots/end.json`, `snapshots/start.json`, `summary.json`), 6 событий, 2 метрики, `checksums=true`, `partial=false`, `complete=true`; секретная заметка в ZIP отсутствует (`secretInZip=false`); `diagExportEnabled=true`; feedback «Запись остановлена. Отчёт готов.».
- Cleanup: `appClosed=true`, `profileRemoved=true`; новых процессов `CRAFTCODE-LINK`/`electron`/`link-overlay`/`hmswd`/`DeviceHost` не осталось. В системе до и после присутствуют только 6 предсуществовавших процессов установленного `C:\Users\Admin\AppData\Local\Programs\CRAFTCODE LINK\CRAFTCODE-LINK.exe` (запущены 23.12.2026 13:34 локально, не трогались).

Не повторялось в упакованном smoke (покрыто ранее RP-00 dev smoke, см. `docs/evidence/RP-00/packaged-smoke-result.json` и `docs/RP-00_DIAGNOSTICS_RU.md`): open-folder, export-клик, delete, реальное переключение RU/EN в этой сборке; 800×600 layout — проверен в RP-06/07 Electron dev smoke. В RP-08 packaged smoke эти пункты не заявляются как перепроверенные.

---

## 5. Privacy/security regression и read-only снимок машины

- Профильные тесты redaction/legacy-negotiation/C01/C02/инвентаря — **PASS** (см. §2): `diagnostics.test.cjs` 15/15, `play-cutover.test.cjs` 3/3, `library-package.test.cjs` 2/2, `install-integrity.test.cjs` 8/8, `play-ui.test.mjs` 8/8; профильный набор 129/129; полный набор 846/843/0/3.
- В упакованном smoke подтверждена redaction: заметка `RP08-ZERO-NOTE-SECRET-991` без явного opt-in отсутствует во всём ZIP.
- **Read-only snapshot до/после** (`docs/evidence/RP-08/machine-snapshot-before-after.json`; before `2026-12-23T21:35:47Z` — сразу после L0-тестов и сборки helper, до упаковки/packaged smoke; after `2026-12-23T21:39:13Z` — после packaged smoke): `identical=true`, `changedFields=[]`:
  - `%ProgramFiles%\HIDMaestro` — **нет**; `%ProgramData%\HIDMaestro` — **нет**;
  - `HKLM\SOFTWARE\HIDMaestro*` и `HKLM\SOFTWARE\WOW6432Node\HIDMaestro*` — **нет**;
  - сертификаты HIDMaestro (`LocalMachine\My/Root/TrustedPublisher`, в т.ч. `CN=HIDMaestroTestCert`) — **0**;
  - службы HIDMaestro/`hmswd` — **0**; DriverStore/`pnputil /enum-drivers` с `hidmaestro` — **0**;
  - `GameInputSvc`: `Stopped`, `StartType=Manual`, registry `Start=3`, `ImagePath=C:\Windows\System32\GameInputSvc.exe` — без изменений;
  - процессы до/после совпадают: 6 предсуществовавших установленных `CRAFTCODE-LINK.exe` (PID 2092, 4428, 5068, 6648, 10760, 13696; start 13:34 локально); новых фоновых процессов нет;
  - `elevated=false`; `testSigning=false`; `secureBoot=null` (read-only запрос без прав/на текущей конфигурации недоступен, не менялся).
- Ограничения RP-08 соблюдены: драйверы/сертификаты/пакеты/службы не устанавливались; MSI/EXE-установщики не запускались; trust store/реестр/`GameInputSvc`/Test Signing/Secure Boot/Defender/UAC не менялись; `third-party-sources/HIDMaestro`, `package.json`, `package-lock.json`, `node_modules` не изменялись; новые файлы в `src/` не добавлялись (инвентарь 127+1=128 ≤ 128); commit/push/публикаций не было; прошлые отчёты/evidence не переписывались.

---

## 6. Матрица приёмки (05 / 10 / 12)

Обозначения: **PASS (L0/локально)** — проверено unit/mock/Electron/pack/локальным smoke, не системный ввод; **NOT RUN / BLOCKED** — реальные условия/стенды/согласия отсутствуют; **FAIL** — зафиксированный провал. Для смешанных пунктов указаны обе границы. Полная машиночитаемая версия — `docs/evidence/RP-08/acceptance-matrix.json`.

### 6.1 `05_ACCEPTANCE_MATRIX_RU.md` — D, V, K, T, N, H, U, S, C, R

| ID | Критерий (кратко) | Фактический статус | Evidence / граница |
|---|---|---|---|
| **D01** | Start → marker → stop; ZIP, open folder, summary, checksums | **PASS (L0 + локально, один ПК)** | `tests/diagnostics.test.cjs` 15/15; RP-08 packaged smoke (10 записей, 6 событий, 2 метрики, checksums, marker, correlation); open-folder/export/delete — RP-00 `diagnostics-desktop` PASS, в RP-08 не повторялись |
| **D02** | Два start/stop, закрытие/краш, partial recovery | **PASS (L0 unit) / NOT RUN (реальный crash/reboot)** | `tests/diagnostics.test.cjs` (идемпотентность, recovery partial); реальное убийство процесса/перезагрузка через UI не прогонялись |
| **D03** | Disk full / access denied / queue flood | **PASS (L0 bounds) / NOT RUN (реальные OS-ошибки)** | Unit: очередь 4096, лимит/ротация сегментов, write-error → partial; реальный disk full/access denied не воспроизводились |
| **D04** | Privacy fixtures (нет секретов/IP/paths/raw input) | **PASS (L0 + packaged smoke)** | `tests/diagnostics.test.cjs`; packaged smoke: `secretInZip=false` |
| **D05** | Diagnostics off vs on (p95/p99, CPU/RAM/FPS/queue) | **NOT RUN** | Замер overhead не выполнялся; бюджет с baseline не согласован |
| **D06** | Два ПК, marker/correlation, причинная цепочка | **NOT RUN / BLOCKED** | Нужны два физических ПК и согласие; в RP-08 один ПК |
| **V01** | Gamepad enumeration, стандартный API, без SDK | **BLOCKED / NOT RUN** (реальный runtime); L0 mock/API-probe fixture PASS — не системный ввод | `docs/RP-01A_POC_RU.md`; `tests/play-cutover.test.cjs` C01 replacement probe (MockDeviceHost); реальные `HMContext`/XInput/joy.cpl не запускались |
| **V02** | 1 physical + 2 virtual, нет коллизий | **BLOCKED / NOT RUN** (реальный runtime); L0 slot model PASS (mock) | RP-01B/03: `SlotTable`/`MockDeviceBackend` (XInput 0..3, ceiling 4, `NO_SLOT`); реальные устройства не создавались |
| **V03** | USB/BT disconnect/reconnect, профиль, stable identity | **BLOCKED / NOT RUN** (реальный runtime); L0 hotplug/remap PASS (mock) | RP-02 `tests/input-hub.test.cjs`; реальный USB/BT hotplug не проверялся |
| **V04** | Таймер/focus/video/round → neutral/resume | **BLOCKED / NOT RUN** (реальный runtime); L0 timer/focus/video/round PASS (mock) | RP-01B/04 `tests/play-state-machines.test.cjs`, `tests/play-transport-v2.test.cjs`; реальный фокус/лок/видео/раунд не проверялись |
| **V05** | Crash helper/host/guest, emergency → нет зажатых вводов | **BLOCKED / NOT RUN** (реальный runtime); L0 watchdog/neutral PASS (mock) | RP-03: mock watchdog max 441.04 мс при lease 400 мс; реальный драйвер/убийство процессов не проверялись |
| **V06** | Win10/11 install/upgrade/remove, подписанный backend, rollback | **NOT RUN / BLOCKED** | Нет подписанного backend, MSI/EXE не собирались/не запускались; только неподписанный portable pack |
| **K01** | Heroes III (версия/режим) — мышь, клики, колесо, клавиши | **NOT RUN / BLOCKED** | Реальная игра и стенд отсутствуют; версия/режим не заданы |
| **K02** | FPS/relative mouse, absolute UI, DPI/letterbox | **BLOCKED / NOT RUN** (реальный runtime); L0 relative mouse PASS (model) | RP-02/04 snapshot/dedup/apply-once tests; реальные FPS/DPI/letterbox не проверялись |
| **K03** | Клавиатура в игре, полная раскладка, key-up, запрет системных команд | **BLOCKED / NOT RUN** (реальный runtime); L0 keyboard PASS (model) | RP-02/06 snapshot/allowlist/reserved hotkeys tests; реальная игра не проверялась |
| **T01** | 20 истечений invitation, повторный offer тому же участнику | **PASS (L0) / NOT RUN (реальные 2 ПК)** | RP-01B: `tests/play-state-machines.test.cjs` (20 offer expiry/reoffer, fake clock) |
| **T02** | 50 последовательных regrant/turn, новые grantId | **PASS (L0) / NOT RUN (реальные 2 ПК)** | RP-01B: 50 циклов, уникальные id/generation, stale отвергнут |
| **T03** | Space и смена раунда без необоснованного отзыва | **PASS (L0) / NOT RUN (реальная игра)** | RP-01B/06: `play-state-machines`, `play-ui.test.mjs`; реальная игра не проверялась |
| **T04** | Видео stop/restart → безопасная пауза/neutral | **PASS (L0) / NOT RUN (реальное видео)** | RP-04: virtual video pause/lease/fence в `play-transport-v2.test.cjs`; реальный WebRTC-поток не проверялся |
| **N01** | Reorder/duplicate/loss/jitter, короткие нажатия | **PASS (L0) / NOT RUN (реальная сеть)** | RP-04: 1/5/10% loss/dup/reorder/jitter, repair/resync, no stale apply; реальная сеть/2 ПК — NOT RUN |
| **N02** | ICE reconnect/route replace, reauth/remap/neutral | **PASS (L0) / NOT RUN (реальная сеть)** | RP-04: reconnect/rebind/route replace на fake transport; реальный ICE/relay — NOT RUN |
| **N03** | 120 мин на двух ПК без утечек/отзывов | **PASS (L0 fake clock 120 мин) / NOT RUN (реальные 120 мин)** | RP-04: 7200 шагов × 1 с fake clock, 60 сессий × 3 цикла; реальные 2 ПК/устройства/игра — NOT RUN |
| **N04** | Rate/buffer overflow, bounded нейтрализация | **PASS (L0) / NOT RUN (реальная нагрузка)** | RP-04: rate limits/queue bounds/repair limits, safe pause; реальный bufferedAmount — NOT RUN |
| **H01** | A→B→C→A, voice/chat/media сохранены, новый хост подтверждает | **PASS (L0) / NOT RUN (реальные 3 ПК)** | RP-05: H01 model + v2 fake transport (`tests/host-switch.test.cjs`); live UI/3 ПК — NOT RUN / BLOCKED |
| **H02** | 20 смен хоста без double-host/stale/утечек | **PASS (L0) / NOT RUN (реальные 3 ПК)** | RP-05: H02 model (20) + v2 wire (20); реальная сеть/soak — NOT RUN |
| **H03** | Fail mid switch / disconnect → safe pause, без авто-прав | **PASS (L0) / NOT RUN (реальные 3 ПК)** | RP-05: H03 timeout/reject/disconnect old/new/active, stale epoch; реальные обрывы/драйвер — NOT RUN |
| **U01** | Кнопка «Играть вместе» у всех до трансляции, профили доступны | **PASS (L0 + Electron smoke, локально) / NOT RUN (живая комната 2 ПК)** | RP-06: `play-ui.test.mjs` 8/8, Electron dev smoke; RP-08 packaged smoke: кнопка/панель/пустое состояние без комнаты; живая комната — NOT RUN |
| **U02** | Shift+Ё до стрима, выбор игры/подтверждение/приглашение | **PASS (L0 + Electron hotkey/panel) / NOT RUN (нативный оверлей в игре)** | RP-06/07 dev smoke: `Shift+\`` зарегистрирован, панель без комнаты; RP-08 packaged smoke: панель открывается по main-событию; реальный `link-overlay.exe` в игре/оверлей — NOT RUN |
| **U03** | RU/EN, малые размеры, клавиатура, реальные статусы | **PASS (L0 + Electron 800×600 RU/EN) / NOT RUN (DPI 125–150%, ролик)** | RP-06/07 Electron dev smoke: RU/EN, клавиатура, overflow=0/clipped=[]; RP-08 packaged: RU UI/статусы; DPI 125–150% и перезапись `play.*` — NOT RUN |
| **U04** | Отдельный доступ pad/K/M, проверка backend, права через UI/IPC | **PASS (L0 права/IPC) / BLOCKED (реальные pad/K/M)** | RP-06: `play-ui.test.mjs`, `play-ipc.test.cjs`, `input-hub.test.cjs`; реальный системный ввод HIDMaestro — BLOCKED / NOT RUN |
| **S01** | Unauthenticated/junk/replay/stale peer | **PASS (L0) / NOT RUN (реальный peer/identity)** | RP-04: `tests/play-transport-v2.test.cjs`; реальные identity/сертификаты/сеть — NOT RUN |
| **S02** | UAC/лок-скрин/чувствительные окна → neutral, без обхода OS | **NOT RUN / BLOCKED** (реальный runtime) | Нет установленного драйвера/стенда; L0-модель не заявляет защиту фокуса/UAC; обход не применялся |
| **S03** | Emergency Ctrl+Shift+F9 независимо от renderer | **PASS (L0 regression) / NOT RUN (реальная игра)** | RP-06: `tests/play-ipc.test.cjs`, `tests/play-ui.test.mjs` (резерв клавиши/local emergency stop); реальное нажатие в игре с драйвером — NOT RUN |
| **S04** | Диагностика не меняет права/не даёт network send | **PASS (L0 + packaged local smoke)** | `tests/diagnostics.test.cjs`; диагностика не создаёт grant/device/сеть; packaged start/stop, snapshot без изменений |
| **C01** | SDK cleanup: нет SDK/header/примеров/зависимостей | **PASS (L0 repo + pack audit)** | RP-08 `pack-audit.json`: `sdkMarkersFound=[]`, `link-overlay.exe` overlay-only, `link-play.exe`/`sdk/`/`link_pads.hpp` отсутствуют, инвентарь 128/128; `tests/play-cutover.test.cjs`, `play-ui.test.mjs`, `install-integrity.test.cjs`; Go overlay-only test |
| **C02** | Legacy peer: понятное требование обновления; обычная связь сохранена | **PASS (L0)** | `tests/play-cutover.test.cjs` C02 (v1 offer/actions → no grant/input, typed refusal, v2 negotiation rejects v1; ordinary `sharing`), `play-session`/`play-ipc`/`play-ui`; реальный старый клиент на 2 ПК — NOT RUN |
| **R01** | Обычная voice/screen/camera/chat/files/LAN/library — регрессия | **PASS (L0 automated) / NOT RUN (реальное поле)** | Полный набор 846/843/0/3; профильные direct/media/game/library тесты зелёные; реальные звонки/экран/чат/LAN/библиотека на 2 ПК — NOT RUN / BLOCKED |

### 6.2 `10` / `12` — HM01–HM15 и A01–A17 (кратко/группами)

| ID / группа | Фактический статус | Evidence / граница |
|---|---|---|
| **HM01** | **PASS только read-only harness-часть на хосте / NOT RUN (ВМ/ETW trace и обычный LINK после интеграции)** | RP-01A.2/3: `probe` → `NEEDS_INSTALL`, snapshot до/после идентичен, `poc` без гейтов → `NOT_APPROVED`/`NEEDS_INSTALL` до `HMContext`, `watch` 2 с smoke; полный process/registry/ETW trace и проверка обычного LINK после интеграции — NOT RUN / BLOCKED |
| **HM02–HM15** | **NOT RUN / BLOCKED** (ВМ L1 Win10 22H2 x64 + L2 Win11 x64 + согласие владельца); статическая часть HM03 — PASS | RP-01A.1/2/3: сборка/allowlist x64 UMDF2, `HasUsbipTransport=false`, `HasOpenVrDriver=false`, 0 USBIP/ARM64/VR payload; реальные HM02–HM15 (установка/отказ consent, catalog signature runtime, Xbox360/XInput, K+M Raw Input, physical+virtual, 50/20/100 циклов, coexistence, 120 мин, offline, IPC fuzz, snapshot rollback) — **NOT RUN / BLOCKED** |
| **A01** | **PASS (статика source pin) / NOT RUN (подписанный пакет, signtool)** | RP-01A.1: upstream tag `v2.4.2`, commit `17f87c8c9124943d4c3ca96e86848c240f4d2036`, source/hash/license/SBOM static; `signtool verify /kp /v` на подписанном пакете — NOT RUN |
| **A02** | **NOT RUN / BLOCKED** | Чистые Win10 22H2 x64 и Win11 x64 ВМ (L1/L2) с неизменёнными защитными настройками — не предоставлены/не разрешены |
| **A03** | **PASS (статика: UMDF2-only allowlist) / NOT RUN (runtime)** | RP-01A.2: `HMSkipArm64/Usbip/OpenVr`, 0 USBIP/ARM64/VR, allowlist 3 профиля; runtime установка/использование — NOT RUN / BLOCKED |
| **A04** | **BLOCKED** | Production signing/доверенный пакет/каталог без импорта тестового корня; сборка `signedByCRAFTCODE=false`; self-signed `CN=HIDMaestroTestCert` недопустим для пользователей; маршрут/бюджет — решение владельца |
| **A05–A16** | **NOT RUN / BLOCKED** | Реальные device enumeration/input correctness/games/physical+virtual/lifecycle/crash/no-input-escape/privileged IPC/coexistence/Health при `GameInputSvc`/latency/rollback — требуются ВМ и физические ПК; mock/model evidence не является runtime PASS |
| **A17** | **FAIL (унаследовано)** | RP-01A.1/2: `HIDMaestro.Core.dll`/native DLL/EXE различаются между прогонами (INF совпадают); нужна детерминированная сборка или принятое ограничение; в RP-08 не перепроверялось и не исправлялось |
| **LEGAL** | **NOT VERIFIED / требуется решение владельца** | 3 allowlist-профиля (`xbox-360-wired`, `keychron-q6`, `logitech-g502-hero`) + `xusb-companion` и условия распространения `Microsoft.Windows.SDK.NET.Ref`/`WinRT.Runtime` — юридическое заключение/решение не получено |

**Полосы стендов (12):** L0 — PASS в объёме реализованных Node/Go/mock/pack/packaged local smoke; **L1 — NOT RUN / BLOCKED** (Win10 22H2 x64 ВМ: установка/тест-сертификат/trust store только в ВМ); **L2 — NOT RUN / BLOCKED** (Win11 x64 ВМ); **L3 — NOT RUN / BLOCKED** (два физических ПК Win10/Win11, LAN/WAN, реальные устройства/игры); **L4 — NOT RUN / BLOCKED** (три клиента, host switch, voice/stream); **L5 — NOT RUN / BLOCKED** (чистые Win10/11, подписанный installer/update/uninstall/rollback).

---

## 7. Что требуется от владельца для снятия блокеров

- **(a) Явное согласие на одноразовую ВМ L1 Win10 22H2 x64 + L2 Win11 x64:** снимок ВМ до/после, установка драйвера HIDMaestro, self-signed тестовый сертификат и изменение trust store **только в ВМ**, локальный контроль клавиатуры/мыши — для `HM01–HM15`, `A01–A17` и `poc` (RP-01A.3). Без согласия — остаётся `BLOCKED`; на основном ПК установка запрещена и в RP-08 не выполнялась.
- **(b) Маршрут и бюджет production signing:** доверенный издатель/пакет/каталог/helper без runtime-импорта self-signed корня и без изменения trust store пользователя (A04), либо явное решение о блокировке релиза system input. Не подменять backend и не обходить подпись.
- **(c) Юридическое решение:** по 3 allowlist-профилям + `xusb-companion` и по условиям распространения `Microsoft.Windows.SDK.NET.Ref`/`WinRT.Runtime` (и notices/SBOM).
- **(d) Детерминированная сборка / A17:** решение о маршруте (`/Brepro`, стабильные пути PDB и т.п.) либо письменное принятие ограничения недетерминированности для release-gate.
- **(e) Физические стенды:** два ПК (Win10 и Win11), три клиента для host switch, реальные игры (Heroes III с точной версией/режимом окна; современная XInput-игра; DirectInput/HID; Raw Input; UE/Godot-тест без SDK), реальная сеть LAN/WAN/relay, 120-минутный прогон; отдельное тестирование UAC/лок-скрина/фокуса.
- **(f) Перезапись обучающего ролика:** `src/renderer/assets/tutorials/play.mp4`, `play.ru.vtt`, `play.en.vtt`, `play.jpg` на демонстрационных профилях под обновлённый UI/справку (тексты обновлены ранее; ролик не перезаписывался).
- **(g) Live-подключение v2/DeviceHost к UI:** соединить `transport-v2`/`DeviceHostClient`/`HidMaestro` с Electron UI/PlayWire (реальные статусы pad/K/M, прогресс/причина/отмена host switch, диагностические события без raw); сейчас живой UI честно сообщает `NEEDS_INSTALL` / `V2_RUNTIME_NOT_CONNECTED`. После этого — перепроверка live-комнаты, C02/legacy и решение по compatibility-listener.

---

## 8. Изменения RP-08, ограничения и следующие шаги

> **SUPERSEDED по L1:** отчёт/evidence датированы до RP-01A.4; L1 explicit-install/POC выполнен 24.12.2026, см. `docs/RP-01A_VM_POC_RU.md` и `docs/evidence/RP-01A/vm-l1/`; L2 не использовалась; production gate остаётся BLOCKED (уточнение 24.12.2026). Пункты ниже про L1/L2-прогон «не выполнялся» относятся к состоянию на дату RP-08 (до RP-01A.4); `docs/evidence/RP-08/**` не переписывалось.

**Созданные файлы (только docs/evidence; `src/`, `package.json`, lock-файлы, `third-party-sources/HIDMaestro`, прошлые отчёты не изменялись):**
- `docs/RP-08_RELEASE_QA_RU.md` — этот отчёт;
- `docs/evidence/RP-08/summary.json` — окружение, команды, счётчики, вердикт, блокеры;
- `docs/evidence/RP-08/acceptance-matrix.json` — машиночитаемая матрица статусов;
- `docs/evidence/RP-08/pack-audit.json` — аудит portable-сборки `rp08` (хэши/маркеры/инвентарь);
- `docs/evidence/RP-08/electron-packaged-smoke.json` — фактический packaged smoke;
- `docs/evidence/RP-08/machine-snapshot-before-after.json` — read-only снимок до/после;
- `docs/evidence/RP-08/README_RU.md` — индекс evidence и воспроизведение.

Корневой `docs/evidence/README` отсутствует, поэтому он не создавался и не изменялся; прошлые `docs/evidence/RP-00..RP-07` не переписывались. Portable-сборка `out/CRAFTCODE-LINK-0.9.1-win-x64-rp08` находится в игнорируемом `out/`, не коммитилась и не публиковалась.

**Следующий шаг — после получения точечных согласий/решений владельца (a)–(g):**
1. Выполнить L1/L2 ВМ-прогон HIDMaestro (`HM01–HM15`, `A01–A17`, `poc`, snapshot до/после, откат снимком) и зафиксировать evidence с точными версиями ОС/сборки/подписи; при любом FAIL/BLOCKED не объявлять POC пройденным.
2. По решению (b)/(c)/(d) — закрыть production-подпись, юридические условия профилей/runtime и детерминированную сборку; только затем собирать подписанный installer/portable release, проверять L5 и clean install/upgrade/uninstall/rollback.
3. На физических ПК (e) пройти V/K/T/N/H/U/S/R-сценарии, реальные игры и сети, 120-минутный прогон; перезаписать ролик (f); подключить live v2/DeviceHost (g).
4. Пересобрать релиз, приложить SHA-256/хэши, обновить матрицу и получить отдельное разрешение владельца на публикацию. Без этого публикация запрещена.

---

## 9. Evidence

- `docs/evidence/RP-08/summary.json`
- `docs/evidence/RP-08/acceptance-matrix.json`
- `docs/evidence/RP-08/pack-audit.json`
- `docs/evidence/RP-08/electron-packaged-smoke.json`
- `docs/evidence/RP-08/machine-snapshot-before-after.json`
- `docs/evidence/RP-08/README_RU.md`
