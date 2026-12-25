# RP-00 — отчёт о сверке и завершении этапа (reconciliation, handoff revision 3 / HIDMaestro)

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-00 (только RP-00; RP-01A и последующие этапы не начинали)  
**Дата:** 23.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 19045 x64, без прав администратора  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Git:** ветка `feature/remote-play`, HEAD `596d9914b96d5813d2e40c430827719444621323` (Release 0.9.1), `package.json` = 0.9.1. Коммитов, push и публикаций в этой сессии не было.  
**Handoff:** `C:\Users\Admin\AppData\Local\Temp\opencode\handoff_1214_v2` (revision 3 / HIDMaestro selected, 13 файлов).

**Связанные документы:** `docs/RP-00_DIAGNOSTICS_RU.md` (обновлён), `docs/RP-01A_FINAL_BACKEND_RESEARCH_RU.md` и `docs/RP-01A_SYSTEM_BACKENDS_RU.md` (не переписывались), `docs/evidence/RP-00/*`, `docs/evidence/RP-01A/*`.

---

## 1. Фактический статус RP-00

**Статус: УСЛОВНО ПРИНЯТ (conditional pass) без живого двухПК-теста.** Решение пользователя от 23.12.2026; условность сохраняется до прохождения D06 на двух физических ПК и полевых проверок.

| Проверка | Статус | Основание / ограничение |
|---|---|---|
| Реализация диагностики (менеджер, ZIP, schema, IPC, UI, reason chain) | **PASS** | Реализовано ранее; в этой сессии схема адаптирована под 06 revision 3, регрессий нет. |
| D01 Start → marker → stop (ZIP, open folder, summary, checksums) | **PASS** (локально, один ПК) | `tests/diagnostics.test.cjs`, Electron desktop smoke (23.12.2026 повторно), упакованный smoke ранее (`packaged-smoke-result.json`). |
| D02 Два start/stop, краш/перезапуск | **PASS unit / NOT RUN field** | Unit: идемпотентность start/stop, recovery брошенного сеанса → `partial/recovered`, авто-включения нет. Реальное убийство процесса Electron/перезагрузка через UI не прогонялись. |
| D03 Disk full / access denied / queue flood | **частично PASS / NOT RUN** | Unit: переполнение очереди (4096) → `droppedEventCount`, partial; лимит размера/ротация сегментов. Реальные disk full и access denied на уровне ОС не воспроизводились. |
| D04 Privacy fixtures | **PASS** (unit) | Синтетические секреты/IP/пути отклоняются; заметка только по явному opt-in и помечается `untrustedUserText`; в этой сессии добавлены тесты отклонения путей PnP, серийников, сертификатов, raw HID, key codes, заголовков окон. |
| D05 Diagnostics off vs on (overhead benchmark) | **NOT RUN** | Нет замера p95/p99 input processing, CPU/RAM/FPS/queue off/on и согласованного бюджета с baseline. |
| D06 Два ПК, marker/correlation | **NOT RUN / BLOCKED** | Нужны два физических ПК и согласие владельца; в текущем окружении проверен один ПК. |
| Реальные игры, драйверы, HIDMaestro POC | **NOT RUN / BLOCKED** | Драйверы не устанавливались, MSI/EXE не запускались, сертификаты/реестр не менялись; см. `docs/RP-01A_FINAL_BACKEND_RESEARCH_RU.md` и runbook 11–12. |

---

## 2. Что было сделано ранее (до этой сессии)

- **Центральная диагностика** (`src/diag/`):
  - `schema.cjs` — allowlist schemaVersion 1 (до этой сессии: 21 reason code, без событий HIDMaestro);
  - `manager.cjs` — `DiagnosticsManager`: жизненный цикл `idle → recording → stopping → ready/partial`, очередь 4096, сегменты по 10 МиБ, лимит 100 МиБ на сеанс, `droppedEventCount`, recovery незавершённых сеансов, retention (7 дней / 10 сеансов), ZIP-экспорт, `manifest.json`, `summary.json`, `SUMMARY_RU.md`, `README_RU.txt`, `checksums.sha256`, snapshots, `markers.jsonl`, `metrics/metrics.jsonl`;
  - `zip.cjs` — собственный ZIP-writer на `node:zlib`, защита от traversal;
  - `ipc.cjs` — узкий IPC `craftlink:diagnostics`: `status/start/stop/marker/export/open-folder/delete/recover`, без путей/URL из renderer, подтверждение удаления в main.
- **Интеграция:** `src/main.cjs` (создание менеджера в `userData/Diagnostics`, `room.state`, `resources.metrics` раз в секунду, `stop('shutdown')` при выходе, мост в `playIPC`), `src/preload.cjs`, `src/play/session.cjs` и `src/play/ipc.cjs` (reason chain для `play.grant.transition` и `play.device.neutralized`, HMAC-псевдонимы `sess-…`, `grant-…`, `dev-…`), `src/renderer/diagnostics-controls.mjs`, `src/renderer/{app.mjs,index.html,styles.css,help-content.mjs,l10n/en.json}`, `src/install-integrity.cjs` (107 → 112 записей).
- **Тесты и доказательства:** `tests/diagnostics.test.cjs`, `tests/diagnostics-desktop.cjs`, `docs/evidence/RP-00/{packaged-smoke-result.json, system-input-probe.json, sample/*}`. Ранее зафиксировано: `diagnostics.test` 12/12, full suite 779 тестов (776 pass / 0 fail / 3 skipped), Electron desktop smoke PASS, portable build `out/CRAFTCODE-LINK-0.9.1-win-x64` + packaged smoke PASS. Эти файлы/каталоги лежат в рабочем дереве **без коммита** (10 изменённых отслеживаемых файлов + новые untracked `src/diag/`, `tests/diagnostics*`, `docs/*`, `native/system-input-poc/`).
- **RP-01A (статика, ранее):** `docs/RP-01A_SYSTEM_BACKENDS_RU.md`, `docs/RP-01A_FINAL_BACKEND_RESEARCH_RU.md`, `docs/evidence/RP-01A/{assets-and-signatures.json,security-and-sources.json,README_RU.md}`; `native/system-input-poc/` (Go mock lifecycle + read-only probe, `BLOCKED_DRIVER_NOT_INSTALLED`, ViGEmBus/FakerInput не установлены). Драйверы не устанавливались, установщики не запускались.

---

## 3. Расхождения с обновлённым handoff (revision 3 / HIDMaestro) и что доделано в RP-00

| Требование handoff | Факт до этой сессии | Действие в этой сессии |
|---|---|---|
| 06: 33 reason code (21 прежний + 12 HIDMaestro/DeviceHost) | В `schema.cjs` было 21 | Добавлены все 12 кодов: `DRIVER_NOT_INSTALLED`, `DRIVER_SIGNATURE_INVALID`, `DRIVER_INSTALL_DECLINED`, `DRIVER_INCOMPATIBLE`, `NO_XINPUT_SLOT`, `DEVICE_HOST_EXIT`, `DEVICE_LEASE_EXPIRED`, `DEVICE_NEUTRAL_TIMEOUT`, `IPC_DENIED`, `DEVICE_CREATE_FAILED`, `DEVICE_PROFILE_UNSUPPORTED`, `DRIVER_SHARED_COMPONENT_KEPT`. |
| 06: новые события `play.backend.probe`, `play.backend.install.transition`, `play.device.watchdog`, `play.device.host.exit` | Отсутствовали | Добавлены с строгими enum/диапазонами; для `install.transition`, `device.watchdog`, `device.host.exit` `reasonCode` обязателен. |
| 06: расширить `play.device.created` и `play.device.neutralized` | Старые наборы полей | `created`: опциональные `logicalSlot`, `xinputIndex`, `profile`, `generation`; `backend` расширен `umdf2|hidmaestro`; сохранена совместимость со старым `slot` (нужен хотя бы один из `slot`/`logicalSlot`). `neutralized`: опциональные `durationMs`, `generation`; старые вызовы валидны. |
| 06: allowlist, без raw input/путей/серийников/сертификатов, неизвестные поля отклонять | Allowlist уже был строгим, но новых тестов не было | Добавлены 3 unit-теста (новые события/коды; отклонение запрещённых полей и неверных enum/диапазонов; запись в менеджер + ZIP + `rejectedEvents`). Свободных строк/секретов не добавлено. |
| 03 (дополнение HIDMaestro): restricted DeviceHost logs к `correlationId`, раздельно request/ACK и neutral observation, watchdog, package state, typed errors; probe без HMContext/установки; start/stop диагностики не меняют разрешения и не включают драйвер | Диагностика уже не трогает драйверы/разрешения; DeviceHost ещё не существует | Схема теперь поддерживает типизированные поля (`status`, `signatureStatus`, `availableSlots`, `changedMachine`, `neutralObserved`, `durationMs`, `generation`, `exitKind`, `safetyDisposition`). Эмиссия и DeviceHost-интеграция — следующие этапы (RP-01A/01B/03), не RP-00. |
| 09 / START_HERE: единственный backend — HIDMaestro 2.4.2; не выбирать альтернативы | В `docs/RP-00_DIAGNOSTICS_RU.md` «Следующий шаг» ссылался на ViGEmBus 1.22.0 + FakerInput 0.1.1; `docs/RP-01A_SYSTEM_BACKENDS_RU.md` предлагал эту пару; `docs/RP-01A_FINAL_BACKEND_RESEARCH_RU.md` условно рекомендует A (HIDMaestro) с запасными B/C | В RP-00 документах рекомендация ViGEmBus/FakerInput помечена **superseded** решением владельца от 23.12.2026. Документы RP-01A не переписывались и не удалялись (требование tracker 13: сохранить отчёт и evidence, отметить superseded). |
| 13: создать `docs/RP-00_DIAGNOSTICS_REPORT_RU.md` со scope/decisions/changed files/commands/results/blockers/next stage | Документа не было | Создан (этот файл). |

**Основные расхождения-долги (не блокируют условный RP-00, вынесены в открытые пункты):**

1. Новые события revision 3 **объявлены и протестированы в схеме**, но их **эмиссия** в `src/play/*`, `src/main.cjs`, будущем DeviceHost и UI не реализована — это работа RP-01A/01B/03.
2. В `src/` фактически эмитятся: `diagnostics.*` (менеджер/IPC), `ui.action`, `app.stopping`, `room.state`, `resources.metrics`, `play.grant.transition`, `play.device.neutralized`, `play.session.transition`, `play.input.device`. Остальные категории/события схемы (network, audio, stream, chat/files, game-lan, library, update, ui.responsiveness, `play.device.created`, `play.backend.*` и др.) объявлены, но ещё не подключены к компонентам. Это общий долг полноты покрытия диагностики, а не регрессия этой сессии.
3. Контрактный пример `deviceRef: "dev-1"` иллюстративен: фактический формат — псевдоним `dev-<12 hex>` (как `sess-…`/`grant-…`), чтобы не ослаблять allowlist. Принято решение сохранить строгий формат.
4. D05/D06 и реальные D02/D03-сценарии остаются невыполненными (см. раздел 8).

---

## 4. Stage ledger RP-01A…RP-08 (без изменения других этапов)

| Stage | Deliverable / артефакты в репозитории | Фактический статус | Примечание |
|---|---|---|---|
| **RP-00** | `docs/RP-00_DIAGNOSTICS_RU.md`, этот отчёт, `src/diag/*`, UI-вкладка, тесты, `docs/evidence/RP-00/*`, portable build `out/CRAFTCODE-LINK-0.9.1-win-x64` | **УСЛОВНО ПРИНЯТ**; D01/D04 PASS локально; D02/D03 частично; D05/D06 NOT RUN/BLOCKED | Схема адаптирована под 06 revision 3; live two-PC тест отложен. |
| **RP-01A** (общий) | `docs/RP-01A_SYSTEM_BACKENDS_RU.md`, `docs/RP-01A_FINAL_BACKEND_RESEARCH_RU.md`, `docs/evidence/RP-01A/*`, `native/system-input-poc/*` | **Статическое исследование завершено; POC/production gates NOT RUN / BLOCKED** | Старые рекомендации (ViGEmBus 1.22.0 + FakerInput 0.1.1; условный выбор A/B/C) superseded решением владельца: HIDMaestro 2.4.2 only. Go-мок и read-only probe — legacy, не HIDMaestro; `BLOCKED_DRIVER_NOT_INSTALLED`. |
| **RP-01A.1** | Нет `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md` / dependency manifest | **NOT RUN** | Нужны pin HIDMaestro v2.4.2 (commit `17f87c8c9124943d4c3ca96e86848c240f4d2036`), LICENSE/SBOM/build inventory/source review; без установки драйвера. |
| **RP-01A.2** | Нет `docs/RP-01A_DRIVER_SAFETY_RU.md` | **NOT RUN** | Read-only probe без HMContext, explicit install boundary, install/rollback design; изменения в disposable VM — только с явным согласием владельца. |
| **RP-01A.3** | Нет `docs/RP-01A_POC_RU.md` / harness | **NOT RUN / BLOCKED** | Нет одобрения на VM/trust-store change, драйвер не устанавливался; HM01–HM08 не выполнялись. |
| **RP-01B** | Нет `docs/RP-01B_STATE_MACHINE_RU.md` | **NOT RUN** | Существующие `src/play/session.cjs`/`ipc.cjs` и 32 unit-теста — legacy-база; разделения Session/Turn/Offer/Grant/Seat/Device/Transport нет. Допустима только mock/state-machine работа до POC gate. |
| **RP-02** | Нет `docs/RP-02_INPUT_HUB_RU.md` | **NOT RUN** | Input Hub, профили участников, миграция `craftlink.controller.v1`, hotplug не начинались. |
| **RP-03** | Нет `docs/RP-03_DEVICE_HOST_RU.md` | **NOT RUN** | DeviceHost/DeviceManager/backend abstraction не реализованы; схема диагностики готова принимать типизированные события. |
| **RP-04** | Нет `docs/RP-04_TRANSPORT_RU.md` | **NOT RUN** | Play transport v2, fault injection, N01–N04/S01 не начинались. |
| **RP-05** | Нет `docs/RP-05_HOST_SWITCH_RU.md` | **NOT RUN** | Независимый GameHost и host switch не начинались. |
| **RP-06** | Нет `docs/RP-06_UI_RU.md` | **NOT RUN** | Новый UI/UX, оверлей, Shift+Ё не начинались. |
| **RP-07** | Нет `docs/RP-07_SDK_REMOVAL_RU.md` | **NOT RUN** | Старый LINK Gamepad SDK/legacy path ещё в репозитории; удаление только после доказанного cutover. |
| **RP-08** | Нет `docs/RP-08_RELEASE_QA_RU.md` | **NOT RUN / BLOCKED** | Нет двух физических ПК/Win11/подписанного пакета/игровых плейтестов. |

---

## 5. Изменения этой сессии

**Scope:** только RP-00: адаптация `src/diag/schema.cjs` под 06 revision 3, unit-тесты схемы/менеджера, обновление `docs/RP-00_DIAGNOSTICS_RU.md`, создание этого отчёта. `src/play/*`, `src/main.cjs`, UI, `package.json`, `package-lock.json`, `node_modules`, документы RP-01A и прочие подсистемы не изменялись. Драйверы/пакеты/сертификаты не устанавливались, MSI/EXE не запускались, git commit/push/публикаций не было, фоновых процессов не оставлено.

**Изменённые/созданные файлы:**

| Файл | Изменение |
|---|---|
| `src/diag/schema.cjs` | +12 reason code (всего 33); новые enum (`DEVICE_BACKENDS`, `DEVICE_PROFILES`, `PROBE_BACKENDS`, `PROBE_STATUSES`, `SIGNATURE_STATUSES`, `INSTALL_STATES`, `HOST_EXIT_KINDS`, `SAFETY_DISPOSITIONS`); события `play.backend.probe`, `play.backend.install.transition`, `play.device.watchdog`, `play.device.host.exit`; опциональные поля в `play.device.created`/`play.device.neutralized`; `REASON_REQUIRED_EVENTS`; правило «`slot` или `logicalSlot`» для `play.device.created`. |
| `tests/diagnostics.test.cjs` | Импорт `REASON_CODES`, `EVENTS`; +3 теста (итого 15): приём revision-3 событий и всех 12 кодов (включая legacy-формы), отклонение неизвестных/запрещённых полей и неверных enum/диапазонов/путей/ref, запись событий менеджером в ZIP с проверкой `reasonCode`, псевдонимов и `rejectedEvents`. |
| `docs/RP-00_DIAGNOSTICS_RU.md` | Ссылка на этот отчёт; строка схемы (33 reason code); новый раздел о контракте revision 3; обновлённая таблица фактических проверок; следующий шаг без устаревшей рекомендации ViGEmBus/FakerInput (помечена superseded). |
| `docs/RP-00_DIAGNOSTICS_REPORT_RU.md` | Новый отчёт о сверке (этот файл). |

**Решения (decisions):**

- Сохранить строгий формат псевдонимов `ref('dev')` = `dev-<12 hex>`; иллюстративные `dev-1`/`dev-2` из 06 не принимать.
- Новые поля `play.device.created`/`play.device.neutralized` — опциональные; `slot` сохранён для существующих вызовов, для новых допустим `logicalSlot`; без обоих событие отклоняется (`MISSING_FIELD`).
- Обязательный `reasonCode` для `play.grant.transition`, `play.device.neutralized`, `play.backend.install.transition`, `play.device.watchdog`, `play.device.host.exit`; значение — только из `REASON_CODES`.
- Все новые поля — только enum/числовые диапазоны/bool/ref; свободные строки, сертификаты, пути, серийники, raw HID, key codes не допускаются.
- Эмиссию новых событий в этом этапе не добавлять (чтобы не трогать `src/play/*`, `src/main.cjs`, UI); она выполняется на RP-01A/01B/03.
- Старые документы RP-01A не переписывать; пометка superseded — только в RP-00 документах.

---

## 6. Команды и фактические результаты

Окружение: Windows 10 Pro 19045 x64, Node v26.15.0, Electron 45.2.3, playwright-core взят из `C:\Users\Admin\AppData\Local\Temp\opencode\pw\node_modules` (в проект не устанавливался).

| Команда | Результат |
|---|---|
| `node scripts/check.cjs` (до и после изменений) | **PASS**: `Syntax OK: 461 JavaScript files.` |
| `node --test tests/diagnostics.test.cjs` (до изменений) | **PASS**: 12/12. |
| `node --test tests/diagnostics.test.cjs` (после изменений) | **PASS**: 15/15 (pass 15, fail 0, skipped 0). |
| `node --test tests/play-session.test.cjs tests/play-ipc.test.cjs` (до и после) | **PASS**: 32/32 (pass 32, fail 0, skipped 0). |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | **PASS**: tests 783, pass 780, fail 0, skipped 3, exit code 0 (3 skipped — существующие опциональные тесты: импорт локального архива ×2 и native bridge для loopback-credentials, не связаны с RP-00). |
| `$env:NODE_PATH='C:\Users\Admin\AppData\Local\Temp\opencode\pw\node_modules'; node tests/diagnostics-desktop.cjs` | **PASS**, exit code 0: `{"ok":true,"correlation":"abcdef0123456789","report":"LINK_DIAG_20261223_165544_abcdef01.zip","entries":["README_RU.txt","SUMMARY_RU.md","checksums.sha256","events/events-0001.jsonl","manifest.json","markers.jsonl","metrics/metrics.jsonl","snapshots/end.json","snapshots/start.json","summary.json"],"events":6}`. |
| `go test ./...` в `native/system-input-poc` | **NOT RUN** в этой сессии (ранее PASS по `docs/RP-00_DIAGNOSTICS_RU.md`). |
| Упакованная сборка `out/CRAFTCODE-LINK-0.9.1-win-x64` | **NOT RUN** в этой сессии; ранее PASS (`docs/evidence/RP-00/packaged-smoke-result.json`), сборка не пересобиралась. |

---

## 7. Evidence

- `docs/evidence/RP-00/packaged-smoke-result.json` — packaged smoke ранее: `ok:true`, `packaged:true`, `version:0.9.1`, correlation `1234567890abcdef`, 10 файлов, `partial:false`, 6 событий, 2 метрики, checksums true.
- `docs/evidence/RP-00/sample/` — санитизированный образец состава ZIP: `manifest.json`, `summary.json`, `SUMMARY_RU.md`, `checksums.sha256`, `events/events-0001.jsonl`, `markers.jsonl`, `metrics/metrics.jsonl`.
- `docs/evidence/RP-00/system-input-probe.json` — исторический read-only probe (Win10 19045.6456; XInput: 1 физический контроллер в слоте 1; Raw Input: 4 клавиатуры/2 мыши; ViGEmBus/FakerInput не установлены; `BLOCKED_DRIVER_NOT_INSTALLED`). Не является доказательством HIDMaestro POC.
- `docs/evidence/RP-01A/assets-and-signatures.json`, `docs/evidence/RP-01A/security-and-sources.json`, `docs/evidence/RP-01A/README_RU.md` — статическая проверка кандидатов RP-01A (без установки).
- Новые доказательства этой сессии: результаты команд в разделе 6 и новые тесты в `tests/diagnostics.test.cjs`; отдельных бинарных артефактов не создавалось.
- Переносимая сборка: `out/CRAFTCODE-LINK-0.9.1-win-x64` присутствует в рабочем дереве (не пересобиралась).

---

## 8. Открытые блокеры и долги

1. **D06 (два физических ПК)** — NOT RUN/BLOCKED: нужны два ПК, согласие владельца, одинаковый `correlationId`, два независимых ZIP, проверка причинной цепочки с учётом несинхронизированных часов.
2. **D05 (overhead benchmark)** — NOT RUN: нет сравнения diagnostics off/on (p95/p99 input processing, CPU/RAM/FPS/queue) и согласованного бюджета с baseline.
3. **D02/D03 field-сценарии** — реальное аварийное завершение процесса/перезагрузка через UI, реальные disk full и access denied не проверялись (unit-покрытие есть; `write_error` → partial реализовано, но ОС-инъекция не выполнялась).
4. **Неполное покрытие эмиттерами** — большинство категорий схемы и все новые события revision 3 пока не эмитятся компонентами; restricted DeviceHost-логи, привязанные к `correlationId`, раздельный учёт request/ACK и neutral observation, watchdog, package state появятся с DeviceHost (RP-03).
5. **HIDMaestro POC и production gate** — NOT RUN/BLOCKED: нет явного согласия владельца на изменения в disposable VM (установка пакета/trust-store, snapshot), драйвер не устанавливался; production-подпись/доверенная поставка без импорта тестового корня не подтверждена, стоимость/маршрут подписи — открытый вопрос владельцу.
6. **Документы RP-01A содержат superseded-рекомендации** (ViGEmBus 1.22.0 + FakerInput 0.1.1; условный выбор A/B/C). По tracker 13 они сохранены как история и не переписывались; актуальное решение — 09 (HIDMaestro 2.4.2 only). Новые deliverables RP-01A.1–3 ещё не созданы.
7. **Версия продукта** остаётся 0.9.1; предложение handoff 0.10.0 не применялось (вне RP-00).

---

## 9. Следующий шаг

**RP-01A.1 — upstream и воспроизводимость HIDMaestro v2.4.2** (без установки драйвера и без изменения продукта):

- зафиксировать pin: `hifihedgehog/HIDMaestro` tag `v2.4.2`, commit `17f87c8c9124943d4c3ca96e86848c240f4d2036` (не плавающий main);
- подготовить `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md` + dependency manifest/lock manifest/SBOM: LICENSE (MIT целиком), сторонние notices, проверка встраиваемых зависимостей, source delta/review list, build inventory (VS2022+, WDK 10.0.26100.0, .NET 10 по README тега), offline runtime;
- проверить и записать отдельно hash/signature/size/source upstream-ассетов (`HIDMaestro-v2.4.2.zip` SHA-256 `3ad70c8e93a8984eb340faab3cbc72549432971cb8677b9c5eae5faa51a15f36`), не запуская непроверенные бинарники;
- `RP-01A.2` (read-only probe без HMContext, explicit install boundary, install/rollback design) и `RP-01A.3` (isolated harness, HM01–HM08) — только после явного согласия владельца на изменения в disposable VM; иначе зафиксировать BLOCKED без обхода безопасности;
- RP-00 D05/D06 и реальные D02/D03-сценарии планируются отдельно по согласованию с владельцем; условная приёмка RP-00 сохраняется до их прохождения.
