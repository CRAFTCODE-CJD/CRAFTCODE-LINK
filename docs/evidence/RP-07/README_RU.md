# RP-07 — evidence: удаление LINK Gamepad SDK и legacy оконного input backend

**Дата:** 24.12.2026  
**Окружение:** Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, Go 1.27.5 (portable `tools/go`), Electron 45.2.3, процесс не elevated.  
**Граница доказательств:** L0 (Node/Go) + сборка helper + portable `pack:win --arch x64` + Electron dev smoke. Реальный HIDMaestro runtime/драйвер/подпись/два ПК/игра — **NOT RUN / BLOCKED** (см. `docs/RP-07_SDK_REMOVAL_RU.md`).

## Файлы

| Файл | Содержание |
|---|---|
| `grep-audit.json` | Проверка продукта (`src`, `scripts`, `native/play`, `README*`, `package.json`) на запрещённые SDK/legacy-маркеры: `productHits=[]`, 18 удалённых артефактов отсутствуют, `native/play` содержит только overlay-only helper (`go.mod`, `main_windows.go`, `overlay_windows.go`, `overlay_windows_test.go`); легитимное `SendMessageTimeoutW` в `tests/windows-maintenance-ui.py` сохранено. |
| `pack-audit.json` | Аудит распакованной portable-поставки `out/CRAFTCODE-LINK-0.9.1-win-x64-rp07` (exit 0): 314 файлов, `sdkMarkersFound=[]`, `bin/link-overlay.exe` (2770432 B, SHA-256 `a69d7659a724a62b86e2fe20a2561c123fcb5d89647b739f267f82a9f6815e63`) содержит `overlay/toggle/active/busy/inactive`, но не содержит `WM_COPYDATA`, `SendMessageTimeoutW`, `CRAFTCODE.LINK.Pad.v1`, `padMagic`, `padProp`, `gameClass`, `XInputGetState`; `bin/link-play.exe` отсутствует; инвентарь 127 + `BUILD-INFO.json` = 128 ≤ 128; `link-overlay.exe` в каталоге есть, SDK-путей нет. |
| `electron-smoke.json` | Фактический вывод `tests/play-ui-desktop.cjs` (Electron 45.2.3, приватный AppData-профиль, 800×600, RU/EN, `errors=[]`, `passed=true`): вкладки, hotkey, профили/редактор без grant, честные статусы `HIDMaestro: Не установлен (NEEDS_INSTALL)`, помощник оверлея, пустые состояния гостя/хоста, отсутствие clipping/overflow. |
| `summary.json` | Сводка статусов, команды/счётчики тестов и список NOT RUN/BLOCKED. |

## Ключевые фактические результаты

- `node scripts/check.cjs` — **PASS**: `Syntax OK: 475 JavaScript files.`
- Профильные тесты (play/model/hub/device-host/transport-v2/host-switch/UI/diagnostics/install-integrity/library-package/play-cutover) — **PASS**: tests **129**, pass **129**, fail **0**, skipped **0**, exit 0.
- Полный набор `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` — **PASS**: tests **846**, pass **843**, fail **0**, skipped **3** (существующие опциональные), exit 0, duration ~121.9 с.
- `go test ./...` в `native/play` — **PASS** (overlay-only `parseSetup` отклоняет legacy-режимы `actions/pointer/both/pad/seats/release`).
- `go test ./...` в `installer/care` — **PASS** (обновлены обязательные имена helper на `link-overlay.exe`).
- `npm run build:play` — **PASS**: собран `bin/link-overlay.exe` (2770432 B).
- `npm run pack:win -- --arch x64 --output out/CRAFTCODE-LINK-0.9.1-win-x64-rp07` — **PASS**, exit 0; `pack-audit.json` — `forbiddenSdkMarkersAbsent=true`.
- C01 (L0 + pack audit) и C02 (legacy peer) — **PASS**; реальные системные/два ПК/подпись/видео — **NOT RUN / BLOCKED**.

## Разрешённые оставшиеся упоминания (вне продукта/истории)

- `tests/play-cutover.test.cjs` и `tests/play-ui.test.mjs` содержат строки запрещённых маркеров только в проверках отсутствия (C01).
- `docs/RP-00_*` … `docs/RP-06_*`, `docs/RP-01A_*`, `docs/RELEASE_0.9.0.md` (с пометкой «SDK удалён в RP-07»), `docs/REMOTE_PLAY_QA_RU.md` (с шапкой «история; SDK/оконный ввод удалены») — исторические отчёты/исследование, не переписывались (кроме пометок).
- `tests/windows-maintenance-ui.py` — легитимный `SendMessageTimeoutW` для окна обслуживания Windows, не геймпад-ввод.
- `third-party-sources/HIDMaestro/*`, `licenses/*`, `native/wgc/capture.cpp` (`D3D11_SDK_VERSION`) — сторонние/лицензионные/системные упоминания, не игровой SDK LINK.
- `src/play/model/adapter.cjs` и `src/play/input-profiles.cjs` — внутренние read-only/локальные legacy-совместимые преобразования профилей (не сетевой backend, не выдают grant/ввод); см. отчёт RP-07.
