# RP-00 — полноценная локальная диагностика приложения (статус)

Дата: 23.12.2026. Контрольная точка кода: `596d9914b96d5813d2e40c430827719444621323` (0.9.1), upstream `origin/main` не ушёл вперёд на момент проверки. Изменения не публиковались и не отправлялись в GitHub.

> **Статус приёмки: УСЛОВНО ПРИНЯТО (conditional pass) без живого двухПК-теста.**
> Решение пользователя от 23.12.2026: RP-00 принят условно; живой тест D06 на двух физических ПК и проверки с реальными играми/драйверами отложены. Условность сохраняется до прохождения D06 и полевых проверок; результаты локальных unit/Electron-проверок и переносимой сборки — см. ниже.
>
> Сверка с handoff revision 3 / HIDMaestro, stage ledger RP-01A…RP-08 и отчёт этапа: `docs/RP-00_DIAGNOSTICS_REPORT_RU.md`.

## Что сделано

### Центральный менеджер диагностики (`src/diag/`)

| Файл | Назначение |
|---|---|
| `src/diag/schema.cjs` | Allowlist событий (schemaVersion 1), категории, 33 reasonCode (включая 12 кодов HIDMaestro/DeviceHost из handoff revision 3), поля с типами/диапазонами/шаблонами, запрет неизвестных полей. Без regex-очистки произвольного текста: принимаются только перечисленные поля. |
| `src/diag/manager.cjs` | `DiagnosticsManager`: жизненный цикл `idle → recording → stopping → ready/partial`, атомарная запись JSONL батчами через ограниченную очередь (4096), ротация сегментов по 10 МиБ, лимит 100 МиБ на сеанс, `droppedEventCount`, восстановление незавершённых сеансов, очистка старых сеансов (7 дней / 10 сеансов), ZIP-экспорт, `manifest.json`, `summary.json`, `SUMMARY_RU.md`, `README_RU.txt`, `checksums.sha256`, `snapshots/start.json|end.json`, `markers.jsonl`, `metrics/metrics.jsonl`. |
| `src/diag/zip.cjs` | Собственный минимальный ZIP-writer на `node:zlib` (без новых зависимостей): DEFLATE/STORE, UTF-8 имена, CRC32, защита от `..`/абсолютных путей/дублей, проверяется `yauzl` и Windows `tar`. |
| `src/diag/ipc.cjs` | Узкий IPC-контракт `craftlink:diagnostics`: `status/start/stop/marker/export/open-folder/delete/recover`. Строгая проверка формы команд (никаких путей/URL из renderer), подтверждение удаления через main-диалог. |
| `src/renderer/diagnostics-controls.mjs` | Вкладка «Настройки → Диагностика»: статус, длительность, размер, события/ошибки/отметки, свободное место, ID корреляции, кнопки «Начать запись», «Остановить запись», «Добавить отметку», «Открыть папку логов», «Экспортировать последний отчёт», «Восстановить незавершённый отчёт», «Удалить локальные записи». |

- **Общий ID корреляции для двух ПК:** на первом ПК поле «ID корреляции для второго ПК» оставляют пустым (LINK создаёт токен), на втором вставляют тот же токен до начала записи. Оба независимых сеанса получают один `correlationId` в `manifest.json`; сессии остаются разными.

### Интеграция

- `src/main.cjs`: создаёт `DiagnosticsManager` в `userData/Diagnostics`, подключает IPC, пишет `room.state` при открытии/закрытии комнаты, `resources.metrics` раз в секунду во время записи (CPU/RAM/lag, без идентификаторов), завершает активную запись при штатном выходе (`stop('shutdown')`), передаёт диагностический мост в `playIPC`.
- `src/preload.cjs`: добавлен `window.craftlink.diagnostics(options)` (через существующий доверенный `invoke`).
- `src/play/session.cjs` и `src/play/ipc.cjs`: причинно-следственная цепочка для `play.grant.transition` и `play.device.neutralized` с обязательным `reasonCode`:
  - `offered → expired` → `OFFER_EXPIRED`; `active/paused → revoked` → `USER_REVOKE`/`EMERGENCY_STOP`/`HOST_FOCUS_LOST`/`GUEST_FOCUS_LOST`/`VIDEO_UNAVAILABLE`/`INPUT_DEVICE_DISCONNECTED`/`ICE_DISCONNECTED`/`TARGET_CHANGED`/`RATE_LIMIT`/`SEQUENCE_ERROR`/`SESSION_CLOSED`/`HEARTBEAT_TIMEOUT`/`BACKEND_ERROR`/`UNKNOWN`.
  - `detach()` при наличии устройства отправляет `play.device.neutralized` (устройство/слот нейтрализуются, но не уничтожаются), затем `play.input.device` disconnected/connected. Причины не додумываются: неизвестная причина → `UNKNOWN`.
  - Псевдонимизация: `gameSessionRef`, `grantRef`, `deviceRef` — HMAC-SHA256 с случайной солью сеанса (`sess-…`, `grant-…`, `dev-…`), исходные UUID не попадают в лог.
- `src/renderer/index.html`, `app.mjs`, `styles.css`, `l10n/en.json`, `help-content.mjs`: новая вкладка настроек и статья справки RU/EN (59 новых строк перевода; изменённые файлы проверены `node scripts/check.cjs`).
- `src/install-integrity.cjs`: новые файлы добавлены в фиксированный инвентарь установленных компонентов (107 → 112 записей, лимит 128 соблюдён).
- `.gitignore` не менялся: исходники размещены в `src/diag/`, чтобы не попадать под существующее правило `diagnostics/`.

### Контракт событий: адаптация под handoff revision 3 / HIDMaestro (23.12.2026)

`src/diag/schema.cjs` расширен под обновлённый `06_DIAGNOSTIC_EVENT_CONTRACT.json` (schemaVersion 1) без ослабления allowlist; существующие вызовы `manager.record`, `src/play/session.cjs`, `src/play/ipc.cjs` не менялись и продолжают проходить.

- **Reason codes:** добавлены 12 кодов HIDMaestro/DeviceHost: `DRIVER_NOT_INSTALLED`, `DRIVER_SIGNATURE_INVALID`, `DRIVER_INSTALL_DECLINED`, `DRIVER_INCOMPATIBLE`, `NO_XINPUT_SLOT`, `DEVICE_HOST_EXIT`, `DEVICE_LEASE_EXPIRED`, `DEVICE_NEUTRAL_TIMEOUT`, `IPC_DENIED`, `DEVICE_CREATE_FAILED`, `DEVICE_PROFILE_UNSUPPORTED`, `DRIVER_SHARED_COMPONENT_KEPT` (всего 33).
- **Новые allowlisted события (категория `play/backend`, строгие enum/диапазоны):**
  - `play.backend.probe` — `backend` (`hidmaestro|mock|none`), `version`, `arch` (`x64|arm64`), `status` (`ready|needs_install|incompatible|unavailable|unknown`), `signatureStatus` (`not_checked|valid|invalid|untrusted|trusted|unknown`), `availableSlots` (0–4). Только read-only probe, без создания HMContext и установки.
  - `play.backend.install.transition` — `from`/`to` из enum фаз установки (`idle|needs_install|awaiting_consent|installing|installed|needs_reboot|cancelled|failed|unavailable|rollback`), `changedMachine` (bool), обязательный `reasonCode`.
  - `play.device.watchdog` — `deviceRef` (`dev-<12hex>`), `generation`, `elapsedMs` (0–24 ч), `neutralObserved` (bool), обязательный `reasonCode`; запрос/ACK и фактическое наблюдение нейтрали разделены.
  - `play.device.host.exit` — `exitKind` (`clean|unexpected|crashed|killed|timeout|unknown`), `ownedDevices` (0–64), `safetyDisposition` (`no_devices|pending_observation|neutralized|neutral_failed|unknown`), обязательный `reasonCode`.
- **Расширены существующие события (все новые поля опциональны, старые вызовы не менялись):**
  - `play.device.created`: `logicalSlot` (нужен хотя бы один из `slot`/`logicalSlot`), `xinputIndex` (0–3), `profile` (`xbox-360-wired|keyboard|relative-mouse|absolute-mouse|unknown`), `generation`; `backend` расширен значениями `umdf2|hidmaestro` (плюс прежние `system|mock|none`).
  - `play.device.neutralized`: `durationMs` (0–3 600 000), `generation`; `reasonCode` по-прежнему обязателен.
- **Псевдонимы и запреты:** `deviceRef` остаётся `dev-<12 hex>` (HMAC-псевдоним сеанса), как и в остальных событиях; иллюстративные `dev-1`/`dev-2` из контракта не принимаются. Неизвестные поля (пути PnP, серийники, сертификаты/отпечатки, raw HID, key codes, заголовки окон) отклоняются с `UNKNOWN_FIELD`; неверные enum/диапазоны — `INVALID_FIELD`; отсутствие обязательного `reasonCode` — `MISSING_REASON`. Свободных строк и секретов в схеме нет.
- **Границы:** новые события объявлены и покрыты unit-тестами схемы/менеджера; их **эмиссия** в `src/play/*`, `src/main.cjs`, DeviceHost и UI — задача следующих этапов (RP-01A/01B/03). Интеграция restricted DeviceHost-логов с `correlationId`, раздельный учёт request/ACK и neutral observation, watchdog и package state появятся вместе с DeviceHost (RP-03), не в RP-00.

### Приватность и границы

- В событиях только перечислимые состояния, счётчики, коды причин и числовые метрики. Свободный текст, клавиши, маски кнопок, координаты мыши, HID-отчёты, SDP/ICE, IP/MAC, имена окон, пути, переписка, файлы, аудио/видео и дампы не предусмотрены allowlist'ом; неизвестные поля отклоняются до записи.
- Свободная заметка к отметке пишется в `markers.jsonl` только при явной галочке «Включить заметку в отчёт», помечается `untrustedUserText: true`, в события не попадает; по умолчанию очищается после добавления отметки.
- Экспорт никогда не содержит `appData`, sqlite, сырые логи, дампы и медиа. Экспорт не удаляет исходный сеанс; повторный экспорт возвращает существующий ZIP, если он на месте, и пересобирает его при отсутствии.
- Ошибки записи/диска переводят сеанс в `partial`, не бросаются в игровой путь; при перезапуске незавершённый сеанс не активируется автоматически, доступно восстановление с пометкой `partial/recovered`.

## Изменённые и новые файлы

Сессия сверки RP-00 (23.12.2026): изменены `src/diag/schema.cjs`, `tests/diagnostics.test.cjs`, `docs/RP-00_DIAGNOSTICS_RU.md`; создан `docs/RP-00_DIAGNOSTICS_REPORT_RU.md`. `src/play/*`, `src/main.cjs`, UI, `package.json`/`package-lock.json`, `node_modules` и документы RP-01A не изменялись.

Ранее изменены: `src/main.cjs`, `src/preload.cjs`, `src/play/ipc.cjs`, `src/play/session.cjs`, `src/renderer/app.mjs`, `src/renderer/index.html`, `src/renderer/styles.css`, `src/renderer/l10n/en.json`, `src/renderer/help-content.mjs`, `src/install-integrity.cjs`.

Ранее созданы: `src/diag/{manager,schema,zip,ipc}.cjs`, `src/renderer/diagnostics-controls.mjs`, `tests/diagnostics.test.cjs`, `tests/diagnostics-desktop.cjs`, `native/system-input-poc/*`, `docs/RP-01A_SYSTEM_BACKENDS_RU.md`, `docs/RP-01A_FINAL_BACKEND_RESEARCH_RU.md`, `docs/RP-00_DIAGNOSTICS_RU.md`, `docs/evidence/RP-00/*`, `docs/evidence/RP-01A/*`.

## Фактические проверки

| Команда | Результат |
|---|---|
| `node scripts/check.cjs` | PASS (23.12.2026, после адаптации схемы): `Syntax OK: 461 JavaScript files.` |
| `node --test tests/diagnostics.test.cjs` | PASS: 15/15 (к исходным 12 добавлены 3 теста revision-3: новые события/коды, отклонение запрещённых полей/секретов, запись и ZIP с причинными кодами). |
| `node --test tests/play-session.test.cjs tests/play-ipc.test.cjs` | PASS: 32/32 (существующие вызовы PlaySession/playIPC не затронуты). |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | PASS: 783 теста, 780 passed, 0 failed, 3 skipped (опциональные: импорт локального архива ×2 и native bridge для loopback-credentials — не связаны с RP-00). |
| `NODE_PATH=...\pw\node_modules node tests/diagnostics-desktop.cjs` (Electron 45.2.3, playwright-core отдельно от lock-файла) | PASS (23.12.2026, повторно после адаптации схемы): `{"ok":true,"correlation":"abcdef0123456789","report":"LINK_DIAG_20261223_165544_abcdef01.zip","entries":[...10 файлов...],"events":6}` — реальный Electron main/preload/renderer, приватный AppData: start → marker → stop → ZIP → open folder → export → delete; ZIP проверен `yauzl`, correlation ID совпал, секретная заметка без галочки в ZIP не попала, `resources.metrics` записаны (≥2 сэмпла). |
| `node tests/diagnostics-desktop.cjs` (ранее, до адаптации схемы) | PASS: `{"ok":true,"correlation":"f6763002682a3772","report":"LINK_DIAG_20261223_140657_f6763002.zip",...}` — реальный UI создал ZIP из 10 файлов. |
| Упакованная сборка `out/CRAFTCODE-LINK-0.9.1-win-x64` (ранее) | PASS по `docs/evidence/RP-00/packaged-smoke-result.json`: `packaged:true`, correlation `1234567890abcdef`, 10 файлов, `partial:false`, 6 событий, 2 метрики, checksums true. В этой сессии не перезапускалась. |
| `go test ./...` в `native/system-input-poc` (ранее) | PASS: lifecycle mock-тесты (create-neutral-identity-emergency, fail-closed). |
| `system-input-poc.exe probe` (ранее) | Фактически: Windows 10 Pro 19045, XInput видит 1 физический контроллер, Raw Input 4 клавиатуры/2 мыши, ViGEmBus/FakerInput не установлены → `BLOCKED_DRIVER_NOT_INSTALLED` (исторический legacy-probe; выбор backend изменён на HIDMaestro 2.4.2, см. отчёт). |

### Что НЕ проверено (честно)

- **D06** (два физических ПК, два независимых ZIP) — **ОТЛОЖЕНО пользователем** (conditional pass RP-00, без живого теста пока что); в текущем окружении проверен один ПК.
- Сборка переносимой версии: `out/CRAFTCODE-LINK-0.9.1-win-x64`; упакованный Electron-smoke пройден (`docs/evidence/RP-00/packaged-smoke-result.json`) — общий correlation ID `1234567890abcdef`, ZIP из 10 файлов, `partial:false`.
- Реальный Heroes III / физический геймпад / драйверы (V01–V06, K01–K03) — **BLOCKED/NOT RUN** (см. RP-01A).
- UI-сценарий 40-секундного истечения приглашения через оверлей и повторный оффер — логика проверена unit-тестом `PlaySession` (OFFER_EXPIRED + повторный offer), но **не** прогонялась вживую в двухоконном оверлее; помечено как NOT RUN до живого теста.
- Space/смена раунда и ICE reconnect в реальной сети — **NOT RUN**; reason chain и безопасная нейтрализация покрыты unit-тестами PlaySession.

Санитизированные образцы: `docs/evidence/RP-00/sample/` (manifest, summary, SUMMARY_RU.md, checksums, events, markers, metrics) и `docs/evidence/RP-00/system-input-probe.json`.

Копия дополненного handoff-архива: `C:\Users\Admin\Downloads\CRAFTCODE LINK\DM-e15500080bcf\CRAFTCODE_LINK_REMOTE_PLAY_2_DEEPSEEK_1214_HANDOFF_WITH_RESEARCH.zip` (добавлены `08_BACKEND_RESEARCH_RU.md`, `09_RP00_STATUS_RU.md`, `10_EVIDENCE_RP00/`). Исходный архив не изменялся.

## Следующий шаг

1. Живой тест RP-00 на двух ПК (D06, по согласованию с владельцем): включить запись на обоих, воспроизвести проблему, сравнить ID корреляции, приложить два ZIP; отдельно — D05 overhead benchmark (diagnostics off/on, p95/p99/CPU/RAM/FPS/queue) и реальные disk full/access denied.
2. RP-01A.1 по handoff revision 3 / runbook 11: зафиксировать HIDMaestro v2.4.2 (tag/commit), dependency manifest, SBOM, source review и build inventory; **без установки драйвера**. Прежняя рекомендация ViGEmBus 1.22.0 + FakerInput 0.1.1 (в `docs/RP-01A_SYSTEM_BACKENDS_RU.md` и `docs/RP-01A_FINAL_BACKEND_RESEARCH_RU.md`) считается **superseded** решением владельца от 23.12.2026 (единственный backend — HIDMaestro 2.4.2); существующие документы RP-01A не переписывались.
3. RP-01A.2 — проект install/rollback и read-only probe без HMContext (только после явного согласия владельца на изменения в disposable VM); RP-01A.3 — изолированный harness и POC (HM01–HM08). До функционального POC gate — RP-01B (независимые GameSession/Grant/Turn/Device FSM и логические слоты) можно вести только как mock/state-machine работу без заявления о системном вводе.
