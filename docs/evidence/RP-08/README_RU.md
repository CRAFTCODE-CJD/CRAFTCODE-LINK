# Evidence RP-08 — финальная QA, portable build `rp08` и честные блокеры

**Дата:** 24.12.2026  
**Окружение:** Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, Go 1.27.5 (portable `tools/go`), Electron 45.2.3, процесс **не elevated**.  
**Граница доказательств:** L0 (Node/Go/mock) + portable pack + Electron packaged smoke (один ПК, временный профиль) + read-only snapshot. Реальный HIDMaestro runtime/драйвер/подпись/2–3 ПК/игры/видео — **NOT RUN / BLOCKED** (см. `docs/RP-08_RELEASE_QA_RU.md`).

## Файлы

| Файл | Содержание |
|---|---|
| `summary.json` | Сводка: окружение, команды/exit-коды, счётчики тестов, ключевые хэши сборки, результаты аудита/smoke/снимка, вердикт, NOT RUN/BLOCKED и решения владельца. |
| `acceptance-matrix.json` | Машиночитаемая матрица по 05/10/12: D01–D06, V01–V06, K01–K03, T01–T04, N01–N04, H01–H03, U01–U04, S01–S04, C01–C02, R01, HM/A-группы и LEGAL; для каждого пункта раздельно `l0Status` и `realStatus`. |
| `pack-audit.json` | Аудит `out/CRAFTCODE-LINK-0.9.1-win-x64-rp08`: 988 файлов, 408 796 188 байт; 127+1=128 записей инвентаря, все 127 хэшей сверены; `sdkMarkersFound=[]`, helper overlay-only (`link-overlay.exe` 2 770 432 Б, SHA-256 `a69d...e63`), `link-play.exe`/`sdk`/`link_pads.hpp` отсутствуют; `src/diag/*`, `src/play/model/*`, `device-host.cjs`, `transport-v2.cjs` присутствуют; `signedByCRAFTCODE=false`; хэши `CRAFTCODE-LINK.exe`, `BUILD-INFO.json` и ключевых файлов. |
| `electron-packaged-smoke.json` | Реальный запуск `CRAFTCODE-LINK.exe` 0.9.1 из `rp08` с временным именованным профилем `rp08-pkg-my0nnbwqpusb`: «Играть вместе»/«Диагностика», панель без комнаты и вкладки, честный статус `NEEDS_INSTALL`, диагностика start→marker→stop → ZIP (10 записей, 6 событий, 2 метрики, checksums, redaction), `pageerror=0`, приложение закрыто, временный профиль удалён. |
| `machine-snapshot-before-after.json` | Read-only снимок до/после: `identical=true`, `changedFields=[]`; нет `%ProgramFiles%/%ProgramData%\HIDMaestro`, `HKLM\SOFTWARE\HIDMaestro*`, сертификатов/служб/DriverStore HIDMaestro; `GameInputSvc=Stopped/Manual/Start=3`; процессы до/после совпадают (6 предсуществовавших установленных `CRAFTCODE-LINK.exe`). |
| `README_RU.md` | Этот индекс. |

Бинарников, логов и секретов в evidence нет; только санитизированные JSON и этот README. Полный отчёт — `docs/RP-08_RELEASE_QA_RU.md`.

## Как воспроизвести (из корня рабочей копии)

```powershell
node scripts/check.cjs
node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs

# профильные / фокусные
node --test --test-reporter=tap tests/diagnostics.test.cjs
node --test --test-reporter=tap tests/play-cutover.test.cjs
node --test --test-reporter=tap tests/library-package.test.cjs
node --test --test-reporter=tap tests/install-integrity.test.cjs
node --test --test-reporter=tap tests/play-ui.test.mjs

# Go
. 'E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\tools\env.ps1'
Push-Location native\play; go test -count=1 ./...; Pop-Location
Push-Location installer\care; go test -count=1 ./...; Pop-Location

# сборка portable rp08 (новый путь, не перезаписывает rp07)
npm run build:play
npm run pack:win -- --arch x64 --output out/CRAFTCODE-LINK-0.9.1-win-x64-rp08
```

Pack audit и packaged smoke в RP-08 выполнялись временными скриптами из `%TEMP%\opencode` (в репозиторий не добавлялись): `rp08_pack_audit.cjs` → `pack-audit.json`, `rp08_packaged_smoke.cjs` (Playwright-core из `%TEMP%\opencode\pw\node_modules`; профиль `rp08-pkg-...`; удаляется в `finally`) → `electron-packaged-smoke.json`, read-only `rp08_snapshot.ps1` до/после → `machine-snapshot-before-after.json`. Никакие установщики MSI/EXE, драйверы, сертификаты, службы и реестр не запускались/не изменялись.

## Фактические итоги (24.12.2026)

- `node scripts/check.cjs` — **PASS**: `Syntax OK: 475 JavaScript files.`
- Полный набор — **PASS**, exit 0: **846 tests / 843 pass / 0 fail / 3 skipped** (3 существующих опциональных skip), duration 177 071 мс.
- Профильный набор 13 файлов — **PASS**: **129/129** (0 fail, 0 skip); фокусные: diagnostics 15/15, play-cutover 3/3, library-package 2/2, install-integrity 8/8, play-ui 8/8.
- Go: `native/play` — **PASS** (0.656 s, overlay-only test); `installer/care` — **PASS** (4.690 s).
- `npm run build:play` — **PASS**: `bin/link-overlay.exe` 2 770 432 Б SHA-256 `a69d7659a724a62b86e2fe20a2561c123fcb5d89647b739f267f82a9f6815e63`.
- `npm run pack:win -- --arch x64 --output out/CRAFTCODE-LINK-0.9.1-win-x64-rp08` — **PASS**, exit 0: 988 файлов, 408 796 188 байт; `CRAFTCODE-LINK.exe` SHA-256 `6d5ee96252d41e82c7733385b5de5915d4136cf9de335a02bac7950f1ec2caa1`; `BUILD-INFO.json` SHA-256 `3f95dd338a357a9502a4e240ef28f7a42e43b74f4087ad658badd9b92e4c678c`; `signedByCRAFTCODE=false`.
- Pack audit — **PASS**: `sdkMarkersFound=[]`, helper overlay-only, `link-play.exe`/SDK отсутствуют, `127+1=128`, `allHashesMatch=true`.
- Packaged smoke — **PASS**: `ok=true`, 10 записей ZIP, 6 событий, 2 метрики, `secretInZip=false`, `profileRemoved=true`, `pageerror=0`.
- Read-only snapshot — **PASS**: `identical=true`, `changedFields=[]`, `GameInputSvc=Stopped/Manual`, без HIDMaestro-артефактов; новых процессов/профилей не осталось.

## NOT RUN / BLOCKED (не заявляется как PASS)

- Реальный HIDMaestro runtime/POC: `HMContext`/`CreateController`/`Submit*`/`hmswd.exe`, `HM01–HM15`, `A01–A17`, disposable VM L1 Win10 22H2 + L2 Win11 (нужно согласие владельца на ВМ/драйвер/тест-сертификат/trust store только в ВМ).
- Production signing A04 (доверенный пакет/каталог/подпись; текущая сборка не подписана; self-signed `CN=HIDMaestroTestCert` недопустим пользователям).
- MSI/EXE, clean install/upgrade/uninstall/rollback (L5/V06); физические 2 ПК (L3), 3 клиента/host switch (L4), реальные сети/медиа/120 мин N03; реальные игры K01–K03/A07; D05/D06; S02/S03 в игре; V01–V05; U01 live/ U02 нативный оверлей в игре / U03 DPI/видео; live-подключение v2/DeviceHost к UI (`NEEDS_INSTALL`/`V2_RUNTIME_NOT_CONNECTED`); перезапись `play.*`; юридическое решение по 3 профилям + `xusb-companion` + `Microsoft.Windows.SDK.NET.Ref`.
- **A17 — FAIL (унаследовано):** недетерминированная сборка native/Core (см. `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md`, `docs/RP-01A_DRIVER_SAFETY_RU.md`).

**Вердикт:** релиз **не готов к публичной поставке**; `out/CRAFTCODE-LINK-0.9.1-win-x64-rp08` пригодна только для ограниченного локального тестирования/демо. Требуются решения владельца (a)–(g) из `docs/RP-08_RELEASE_QA_RU.md` §7.
