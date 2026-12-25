# RP-01A.1 — HIDMaestro 2.4.2: pin исходников, лицензии/SBOM и инвентарь сборки

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-01A.1 (только pin/source review/build inventory; RP-01A.2 и RP-01A.3 не выполнялись)  
**Дата:** 23.12.2026  
**Решение владельца:** единственная утверждённая основа — **HIDMaestro 2.4.2** (`hifihedgehog/HIDMaestro`, tag `v2.4.2`, commit `17f87c8c9124943d4c3ca96e86848c240f4d2036`). Альтернативные backend (ViGEmBus, libvirtualhid, VIIPER, SendInput, собственный драйвер) не рассматривались и не подключались.

> **Обновление 26.12.2026: HIDMaestro 2.4.2 → 2.4.3.** Vendored-форк `third-party-sources/HIDMaestro` обновлён до upstream `v2.4.3` (commit `927e13db0d3428ce84150090019405ac383d00fd`, релиз 25.12.2026): upstream-изменения 2.4.2→2.4.3 (104 файла) перенесены merge поверх локальных правок форка (12 файлов: runtime-only, allowlist, `PrewarmGameInputService=false`, `HMReadOnlyProbe`, `InstallDriverExplicit`), конфликтов нет; diff против v2.4.3 = ровно локальные правки форка (+1345/−78). Ключевое из 2.4.3: killed-program reclaim при create (leftover-устройства того же ключа сносятся до create, `ControllerLease`/`OwnerSweep.RemoveLeftover`), security-фикс `valueSources` (запрет `knownFolder.path` вне папки, лимит файла 1 МБ), контейнер мыши #81 (`SWD\VID_…\HM_…` вместо `ROOT`, левые клики не теряются после печати на Win11 26200), `GET_INPUT_REPORT` по ID, `protocol.orientation` Switch 2 Pro. Драйвер в сборке — `2.4.3.0` (INF `DriverVer 12/26/2026,2.4.3.0`, version_gen.h 2.4.3.0); `HIDMaestro.Core.dll` в `bin/devicehost` — SHA-256 `9dd63102a14a948a0f834ca3468720806cb9e335f194bf7f88780b04b1d63996`. `GameInputSvc` в 2.4.3 не менялся; runtime-only guard `if (!runtimeOnly) EnsureGameInputService()` сохранён (DeviceOrchestrator.cs:2284); `SafetyTests` форка: 15 PASS / 2 FAIL — оба падения pre-existing из-за TD-A06 (`service: 1` в тестах при `PrewarmGameInputService=false`). Сборка на 2.4.3 требует обновления установленного драйвера ≥ 2.4.3.0 (probe на 2.4.2 возвращает NEEDS_INSTALL с `embeddedDriverVersion=2.4.3.0`, `installedDriverVersion=2.4.2.2005`). Отчёт merge: `hm243-merge/REPORT_RU.md` (temp).

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Pin upstream-исходников (URL/tag/commit/tree) | **PASS** | `git ls-remote`, GitHub API, локальный clone/checkout, tree `6316416b325a73ff5ad29943694323e47f5bf23a` |
| Pinned source snapshot в репозитории | **PASS** | `third-party-sources/HIDMaestro/`: 1183 файла, 31 295 287 байт, 1183/1183 git-блоба совпадают с commit |
| Проверка лицензий/зависимостей/SBOM | **PASS с открытыми рисками** | MIT/BSD notices разобраны; выявлены GPL-3.0/UNKNOWN-происхождение 26 профилей и неопределённые условия `Microsoft.Windows.SDK.NET.Ref`; см. §4 |
| Сборка upstream (best effort, x64, `HMSkipArm64=true`, `HMSkipUsbip=true`) | **PASS** | `scripts\build_all.cmd` exit code 0, 0 warnings / 0 errors; NuGet WDK и .NET 10 SDK использованы портативно в temp, без установки |
| `HMBuildInfo` / содержимое ресурсов | **PASS** | `DriverArchitectures=X64`, `UsbipArchitectures=` (пусто), `HasOpenVrDriver=True`, `IsComplete=False`; 0 ресурсов ARM64/USBIP, но 5 ресурсов OpenVR присутствуют |
| Побайтовая воспроизводимость сборки | **FAIL** | Два прогона с одинаковыми входами и `HM_STAMP_TIME`: INF идентичны, DLL/EXE/Core различаются; причина не исследовалась |
| Установка драйвера/сертификатов/служб, запуск собранных бинарников | **NOT RUN (запрещено условиями этапа)** | Ничего не устанавливалось и не запускалось |
| Production signing / `signtool verify /kp /v` | **NOT RUN / BLOCKED** | Сборка даёт неподписанные бинарники; подпись/каталоги в upstream создаются при установке самоподписанным сертификатом |
| Runtime-тесты (HM01–HM15, A01–A17) | **NOT RUN** | Следующие этапы; без согласия владельца на изменение ВМ |

**Соблюдение ограничений:** процесс не elevated; драйверы, сертификаты, пакеты, службы не устанавливались; MSI/EXE установщики и собранные бинарники не запускались; trust store, реестр, Test Signing, Secure Boot, Memory Integrity, Defender, UAC, системный PATH не изменялись; `package.json`, `package-lock.json`, `node_modules` и код Electron (`src/`) не изменялись; commit/push/публикации не выполнялись; фоновый процесс `VBCSCompiler` после сборки остановлен.

---

## 1. Изменённые и созданные файлы

| Путь | Что |
|---|---|
| `third-party-sources/HIDMaestro/` | Pinned source snapshot upstream: 1183 файла, 31 295 287 байт. Внутри — точные git-блобы дерева `6316416b...` (LF), без `.git`, без добавленных файлов. |
| `third-party-sources/HIDMaestro-PIN_RU.md` | Краткая карточка pin рядом со снимком (внутрь снимка не добавлялась). |
| `.gitignore` | Добавлены 4 явных отрицания для `third-party-sources/HIDMaestro/profiles/**` и `.../test/probes/gip_persona_check/profiles/**` (+ комментарий), иначе правило `profiles/` скрывало 358 файлов снимка от git. |
| `docs/evidence/RP-01A/hidmaestro-source-manifest.json` | Машиночитаемый манифест/SBOM: source pin, размещение снимка, список всех 1183 файлов с размерами и SHA-256, ключевые файлы, лицензии/зависимости, provenance-риски, список файлов для аудита RP-01A.2, NOT VERIFIED. |
| `docs/evidence/RP-01A/hidmaestro-source-SHA256SUMS.txt` | SHA-256 всех 1183 файлов снимка (формат `sha256  относительный/путь`). |
| `docs/evidence/RP-01A/hidmaestro-build-evidence.json` | Свидетельства сборки: окружение, инструменты, команды, env, прогоны A/B, `HMBuildInfo`, 364 встроенных ресурса, артефакты с хэшами/PE/Authenticode, воспроизводимость, NOT RUN. |
| `docs/evidence/RP-01A/hidmaestro-build-HIDMaestro.Core.deps.json` | Копия `HIDMaestro.Core.deps.json` собранной библиотеки (1099 байт, SHA-256 `01983293...`), фиксирует runtimepack `Microsoft.Windows.SDK.NET.Ref/10.0.26100.57`. |
| `docs/evidence/RP-01A/README_RU.md` | Добавлены строки о новых файлах RP-01A.1 (существующее содержимое сохранено). |
| `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md` | Этот отчёт. |

Рабочие каталоги сборки и загрузок находятся только в `C:\Users\Admin\AppData\Local\Temp\opencode\...` и в репозиторий не входят. Артефакты сборки не коммитились.

---

## 2. Source pin

### 2.1 Подтверждённые параметры

| Параметр | Значение |
|---|---|
| Repository | `https://github.com/hifihedgehog/HIDMaestro` |
| Clone URL | `https://github.com/hifihedgehog/HIDMaestro.git` |
| Tag | `v2.4.2` |
| Тип тега | lightweight: `git ls-remote` вернул `17f87c8c...` прямо для `refs/tags/v2.4.2`, отдельной записи `^{}` нет; GitHub API `object.type=commit` |
| Commit | `17f87c8c9124943d4c3ca96e86848c240f4d2036` |
| Tree | `6316416b325a73ff5ad29943694323e47f5bf23a` |
| Дата коммита | `2026-11-30T18:15:11-05:00` = `2026-11-30T23:15:11Z` |
| Сообщение | `Record the 2.4.2 gate on its four systems` |
| HEAD удалённого репозитория на 23.12.2026 | `5cf231155c50f6d49248d9a23d10c70f7bb30182` — **не использовался** (плавающий main запрещён) |
| Проверка | `git ls-remote`; GitHub API `/git/ref/tags/v2.4.2` и `/commits/17f87c...`; `git fetch --depth 1 origin 17f87c...`; `git checkout --detach 17f87c...`; `git rev-parse HEAD^{tree}`; `git tag --points-at HEAD` → `v2.4.2`; `git status` чистый до экспорта |

### 2.2 Размещение снимка

- Путь: **`third-party-sources/HIDMaestro/`**. Каталог `third-party-sources/` уже используется в проекте (там лежит `ffmpeg` с `SHA256SUMS.txt`), поэтому снимок размещён рядом; служебные файлы pin/хэшей вынесены в `third-party-sources/HIDMaestro-PIN_RU.md` и `docs/evidence/RP-01A/`, чтобы не изменять содержимое upstream-дерева.
- Экспорт: `git -c core.autocrlf=false archive --format=tar -o hidmaestro-242.tar 17f87c...` → `tar.exe -xf` в `third-party-sources/HIDMaestro/`.
- **Важная деталь:** при обычном `core.autocrlf=true` git checkout/archive на Windows даёт CRLF-файлы, и их git-блобы не совпадают с upstream (например, `LICENSE` становится 1455 байт вместо 1428). Снимок пере-экспортирован с `core.autocrlf=false`; проверка «git blob SHA-1 каждого файла против `git ls-tree -r HEAD`» дала **1183/1183 совпадений, 0 отсутствующих, 0 лишних**.
- Source delta: **0** (снимок побайтно равен upstream-дереву; ничего не патчилось и не добавлялось).
- Контрольные суммы: `docs/evidence/RP-01A/hidmaestro-source-SHA256SUMS.txt` (1183 строки), дублируются в `hidmaestro-source-manifest.json` → `pinnedSnapshot.files`.

### 2.3 Состав снимка

| Верхний уровень | Файлов | Байт |
|---|---:|---:|
| `(root)` (`LICENSE`, `README.md`, `Directory.Build.props`, `global.json`, `HIDMaestro.sln`, `.gitignore`, `BRANCH_STATUS.md`, `PERF-DURABILITY-WIP.md`) | 8 | 158 531 |
| `.github/` (шаблоны issue, 2 workflow «Sabbath lock/unlock» — только GitHub API rate-limit, к сборке/продукту не относятся) | 4 | 9 519 |
| `docs/` (включая 5 PNG/3 SVG и investigation-материалы) | 34 | 11 198 507 |
| `driver/` (`driver.c`, `companion.c`, `hmswd/hmswd.c`, 2 INF, OpenVR-исходники, `third_party/openvr`) | 29 | 600 152 |
| `example/SdkDemo/` | 2 | 44 099 |
| `profiles/` (344 профиля + 9 моделей + `schema.json`, `scraped_descriptors.json`, `linux-kernel-fixed-descriptors.json`) | 356 | 738 456 |
| `scripts/` | 48 | 293 677 |
| `sdk/HIDMaestro.Core/` + `sdk/HIDMaestro.KernelGen/` | 141 | 4 105 217 |
| `test/` (исходники тестов/проб + 9 `.gz` golden-файлов) | 549 | 14 093 112 |
| `tools/` (`HIDMaestroProfileCheck`, `HIDMaestroProfileExtractor`, `HIDMaestroUninstall`) | 12 | 54 017 |
| **Итого** | **1183** | **31 295 287** |

- Исполняемых бинарников (`.exe/.dll/.sys/.cat/.msi/.zip/.cer/.pfx/.p12/.key/.pdb`) в снимке: **0**. Драйверных пакетов и сертификатов: **0**.
- В снимке сохранены целиком: `LICENSE` (1428 байт, LF, SHA-256 `1b637c35922ac7a519d208afb8b45e278597d896f7ff799eff375f0753470790`), `README.md` (SHA-256 `1ab996f2...`), `sdk/HIDMaestro.Core/THIRD-PARTY-NOTICES.txt` (SHA-256 `5a888aee...`), исходники, профили, скрипты.
- Крупные не-кодовые файлы (PNG-скриншоты в `docs/`, `.gz` golden-данные в `test/`) оставлены, так как они входят в отслеживаемое дерево upstream; при желании их можно исключить отдельным решением, но тогда снимок перестанет быть побайтно равным commit tree. Это не влияет на сборку.

### 2.4 Release ZIP — не исходники

| Параметр | Значение |
|---|---|
| Файл | `HIDMaestro-v2.4.2.zip` (в temp `rp01a-research\downloads`) |
| Размер | 32 101 064 байт |
| SHA-256 (локально) | `3ad70c8e93a8984eb340faab3cbc72549432971cb8677b9c5eae5faa51a15f36` — совпадает с GitHub release digest |
| Authenticode | ZIP не подписан |
| Содержимое | 26 файлов: `HIDMaestro.Core.dll` (4 846 080 байт), `LICENSE`, `README.md`, `THIRD-PARTY-NOTICES.txt`, `HIDMaestroTest/`, `HIDMaestroProfileCheck/`, `HIDMaestroProfileExtractor/` (включая `Microsoft.Windows.SDK.NET.dll` 26 341 408 байт и `WinRT.Runtime.dll` 528 944 байт), `HIDMaestroUninstall/HIDMaestroUninstall.exe` (13 157 888 байт) |
| Использование | Только как справочный релизный артефакт; **не запускался**, за исходники не выдаётся. Хэш нашей сборки с релизным не сравнивается (полная сборка ≠ `HMSkipArm64`+`HMSkipUsbip`). |

---

## 3. Лицензии, зависимости, SBOM

Машиночитаемая версия — `docs/evidence/RP-01A/hidmaestro-source-manifest.json` → `licensesAndDependencies`.

### 3.1 Сводная таблица

| Компонент | Версия | Лицензия | Источник | В нашей сборке (skip flags) | Комментарий |
|---|---|---|---|---|---|
| HIDMaestro | 2.4.2, commit `17f87c8...` | **MIT** (стандартный текст + религиозный эпиграф; `Copyright (c) 2026 HIDMaestro Contributors`) | github.com/hifihedgehog/HIDMaestro | Да (исходники → `HIDMaestro.Core.dll`, native payload) | Полный `LICENSE` сохранён. GitHub API определяет `NOASSERTION` из-за вводного текста; текст разрешительный MIT, но юридическая проверка формулировки рекомендуется. |
| DsHidMini | — | **BSD-3-Clause** (`Copyright (c) 2020-2025, Benjamin Höglinger-Stelzer`) | github.com/nefarius/DsHidMini | Уведомление встроено в Core (`HIDMaestro.Resources.THIRD-PARTY-NOTICES.txt`); профиль `dualshock-3-full` встроен в каталог | Указано в `THIRD-PARTY-NOTICES.txt` (строки 70–108) и README Credits; используется для дескриптора/отчётов DS3. |
| usbip-win2 | 0.9.8.1 | **BSD-2-Clause** (`Copyright (c) 2021-2026, Vadym Hrynchyshyn`) | github.com/vadimgrn/usbip-win2; ARM64 — static.ossign.org (issue #13) | **Нет** (ни файлы, ни установщик не скачивались и не встраивались) | В official release встраиваются подписанные драйверы; пины SHA-256 в `UsbipPackage.json` и `THIRD-PARTY-NOTICES.txt`. |
| OpenVR SDK header (`openvr_driver.h`) | — | **BSD-3-Clause** (`Copyright (c) 2015, Valve Corporation`) | `driver/openvr/third_party/openvr/LICENSE` | **Да, но вне утверждённого объёма**: `scripts/build_all.cmd` всегда вызывает `build_openvr.cmd`; 5 ресурсов `HIDMaestro.VR.*` встроены | `HasOpenVrDriver=True`. Требует MSVC runtime (`MSVCP140.dll`, `VCRUNTIME140.dll`, `VCRUNTIME140_1.dll`). Должен быть исключён из распространяемого пакета. |
| innounp (InnoUnpacker-Windows-GUI) | 2.71.1 | **MIT** (по GitHub API репозитория `jrathlev/InnoUnpacker-Windows-GUI`) | pinned commit `6fb49264...`, zip SHA-256 `f2f037fd...` в `scripts/prepare_usbip.ps1` | **Нет** (не скачивался и не запускался при `HMSkipUsbip=true`) | Только build-time распаковщик usbip-установщиков; не распространяется. |
| .NET SDK / runtime | SDK 10.0.405, runtime 10.0.16 | В скачанном официальном SDK лежит **`MICROSOFT SOFTWARE LICENSE TERMS — MICROSOFT .NET LIBRARY`** (`LICENSE.txt`), а не текст MIT | `https://dot.net/v1/dotnet-install.ps1` → `builds.dotnet.microsoft.com/dotnet/Sdk/10.0.405/dotnet-sdk-10.0.405-win-x64.zip` (303 609 984 байт) | Только toolchain (портативно в temp), не распространяется | `global.json`: `10.0.100`, `rollForward=latestFeature`, `allowPrerelease=false` → выбран 10.0.405. Для поставки потребуется .NET 10 runtime на машине или self-contained publish с проверкой условий распространения. |
| `Microsoft.Windows.SDK.NET.Ref` | 10.0.26100.57 | **Microsoft Windows SDK license** (`licenseUrl=https://aka.ms/WinSDKLicenseURL`, `requireLicenseAcceptance=true`; файла LICENSE в пакете нет) | NuGet (restore в temp), nupkg SHA-256 `eaa0e3b9...` | Да — compile-time targeting pack; `HIDMaestro.Core.deps.json` объявляет `runtimepack.Microsoft.Windows.SDK.NET.Ref/10.0.26100.57` (`Microsoft.Windows.SDK.NET.dll` 10.0.26100.38, `WinRT.Runtime.dll` 2.2.0.0) | **Условия распространения этих Microsoft-сборок не проверены (NOT VERIFIED)**; official release ZIP кладёт их рядом с инструментами. Нужна юридическая проверка/учёт при упаковке sidecar. |
| `Microsoft.Windows.WDK.x64` (NuGet WDK) | 10.0.26100.6584 | **Microsoft WDK license** (`LICENSE.txt` в пакете: `MICROSOFT PRE-RELEASE SOFTWARE LICENSE TERMS ... WDK for Windows 11`; `requireLicenseAcceptance=true`) | NuGet flatcontainer, nupkg 110 872 506 байт, SHA-256 `c393d03d...` | Только build-time: заголовки `km`, UMDF 2.15, `WdfDriverStubUm.lib` x64, распакованы в temp, **не установлены** | Зависимость nuspec `Microsoft.Windows.SDK.cpp.x64` не скачивалась; SDK-заголовки/библиотеки взяты из установленного Windows SDK 10.0.26100.0 (документированный upstream путь). Не распространяется. |
| Visual Studio 2022 Community / MSVC / Windows SDK | VS 17.14.41; cl/link 19.44.35229 / 14.44.35229.0; SDK 10.0.26100.0; rc 10.0.10011.16384 | Microsoft proprietary | установлены на машине | Только build-time | Не распространяются. `dumpbin /dependents`: `HIDMaestro.dll` и `HMXInput.dll` импортируют только `ntdll.dll`, `KERNEL32.dll`, `ADVAPI32.dll`; `hmswd.exe` — `CFGMGR32.dll`, `ole32.dll`, `newdev.dll`, `KERNEL32.dll` (inbox Windows). |
| Каталог профилей/моделей | 344 профиля + 9 моделей | **UNKNOWN / MIXED PROVENANCE** | `profiles/**` | Да, все 353 JSON встраиваются в `HIDMaestro.Core.dll` | См. §3.2 — не считать MIT; есть совпадения с GPL-3.0 данными. |

### 3.2 Профили и происхождение дескрипторов — существенный риск

- `HIDMaestro.Core.csproj` встраивает **все** `profiles/**/*.json` (кроме `schema.json`, `scraped_descriptors.json`, `linux-kernel-fixed-descriptors.json`) и все `profiles/models/*.json`; флага «только allowlist профилей» в upstream нет. В нашей сборке: **344 профиля + 9 моделей** (проверено по именам ресурсов).
- В каталоге есть **11 профилей с `"backend":"usbip"`** (xbox-one-s-full, gamecube-adapter, joycon-l-usb, joycon-r-usb, switch2-pro-composite, dualsense-composite, dualsense-edge-composite, dualshock-4-v2-composite, steam-controller-2, steam-controller-composite, steam-deck-composite). При `HMSkipUsbip=true` они неработоспособны (SDK должен отказывать до манипуляций с машиной), но их JSON всё равно лежит внутри DLL.
- `profiles/scraped_descriptors.json` (22 дескриптора) сгенерирован `scripts/extract_descriptors.py` из трёх внешних репозиториев:
  - `sonik-br/lgff_wheel_adapter` — GitHub API: **GPL-3.0**;
  - `Kimplul/hid-tmff2` — GitHub API: **GPL-3.0**;
  - `matlo/GIMX-firmwares` — GitHub API: поле лицензии пустое → **UNKNOWN**.
- Побайтное сравнение поля `descriptor` 344 профилей с этими 22 записями дало **26 совпадающих профилей**:
  - `sonik-br/lgff_wheel_adapter` (GPL-3.0), 13 профилей: `profiles/logitech/{driving-force-gt, driving-force-pro, driving-force, g-pro-ps, g25, g27, g29, g923-ps, gt-force, momo-force, momo-racing, speed-force-wireless, wingman-formula-gp}.json`;
  - `Kimplul/hid-tmff2` (GPL-3.0), 7 профилей: `profiles/thrustmaster/{t248, t300rs-ps3-adv, t300rs-ps3, t500rs, ts-pc-racer, ts-xw, tx-xbox}.json`;
  - `matlo/GIMX-firmwares` (UNKNOWN), 6 профилей: `profiles/logitech/g29-ps4.json`, `profiles/sony/dualshock-3.json`, `profiles/thrustmaster/{t-flight-hotas-4, t-flight-hotas-one, t300rs, t80}.json`.
- В `LICENSE` и `THIRD-PARTY-NOTICES.txt` upstream эти источники **не упомянуты**. Нельзя считать чужой GPL-код/данные MIT. Юридический статус HID-дескрипторов как функциональных данных — **UNKNOWN**, решать не нам.
- Дополнительно: `profiles/nintendo/switch2-pro.json` и `switch2-pro-composite.json` в `source`/notes ссылаются на `Alia5/VIIPER` (в таблице README upstream VIIPER указан как GPL-3.0); `profiles/scraped_descriptors.json` и `profiles/linux-kernel-fixed-descriptors.json` в DLL не встраиваются, но в снимке присутствуют.
- Проверенные целевые профили (`profiles/microsoft/xbox-360-wired.json`, `profiles/keychron/q6.json`, `profiles/logitech/g502-hero.json`) не совпали со scraped-дескрипторами; при этом их notes сами ссылаются на публичные источники (Wikipedia, usbhid-dump из issue и т.п.) — происхождение каждого профиля нужно проверять отдельно.
- **Митигация для продукта:** до RP-01A.3/RP-03 ограничить распространяемый набор allowlist-ом профилей (Xbox 360 wired + выбранная клавиатура + относительная мышь) и/или получить юридическое заключение. Это изменение поведения форка (собственный fork-патч), в рамках RP-01A.1 не выполнялось.

### 3.3 Прочее

- **Sunshine/Moonlight**: файлов/кода/бинарников Sunshine или Moonlight в дереве нет; в README они упоминаются только как сторонние проекты/адоптеры (например, foundation-sunshine) и в комментариях к совместимости. В поставку не включались.
- **HIDAPI/SDL3** упомянуты в README Credits как источники идей поведения; README прямо говорит «SDL3 is not a dependency». Кода этих проектов в дереве нет.
- **usbip-win2**: в нашем билде отсутствует (ни установщик, ни распакованные файлы не загружались); в снимке сохранены только `UsbipPackage.json` и `THIRD-PARTY-NOTICES.txt`.
- **Нет NuGet lock-файла**: upstream не содержит `packages.lock.json`/`Directory.Packages.props`; `HIDMaestro.Core.csproj` и `HIDMaestro.KernelGen.csproj` не имеют явных `PackageReference` (только SDK-style `Microsoft.NET.Sdk`). Фактически восстановленные версии зафиксированы в `hidmaestro-build-evidence.json` (`Microsoft.NET.ILLink.Tasks 10.0.16`, `Microsoft.Windows.SDK.NET.Ref 10.0.26100.57`, runtime packs 10.0.16).

---

## 4. Окружение и инструменты (фактически)

| Компонент | Фактическое значение |
|---|---|
| ОС / права | Windows 10 Pro 22H2, 10.0.19045.6456, x64; процесс **не elevated** (`IsAdministrator=False`) |
| PowerShell / cmd | Windows PowerShell 5.1.19041.6456; cmd.exe |
| Visual Studio | Community 2022 17.14.41 (`C:\Program Files\Microsoft Visual Studio\2022\Community`), MSVC tools dir 14.44.35207 |
| MSVC | `cl.exe` 19.44.35229 for x64; `link.exe` 14.44.35229.0 |
| Windows SDK | 10.0.26100.0 установлен: `um`/`shared` headers, `um\x64` libs, `rc.exe` 10.0.10011.16384. `signtool.exe` v10.0.26100.7705 присутствует по пути `C:\Program Files (x86)\Windows Kits\10\bin\10.0.26100.0\x64\signtool.exe`, **не запускался** |
| WDK установленный | **отсутствует** (`km\hidport.h`, `Include\wdf`, `WdfDriverStubUm.lib` не найдены) |
| WDK портативный | NuGet `Microsoft.Windows.WDK.x64 10.0.26100.6584` → распакован в `C:\Users\Admin\AppData\Local\Temp\opencode\wdk-nuget\microsoft.windows.wdk.x64.10.0.26100.6584\c`; проверены `c\Include\10.0.26100.0\km\hidport.h`, `c\Include\wdf\umdf\2.15\wdf.h`, `c\Lib\wdf\umdf\x64\2.15\WdfDriverStubUm.lib`; nupkg SHA-256 `c393d03d...`; **не устанавливался** |
| .NET | портативный **.NET SDK 10.0.405** + runtime **10.0.16** в `C:\Users\Admin\AppData\Local\Temp\opencode\dotnet10`; установлен скриптом `dotnet-install.ps1` (`-Channel 10.0 -Quality GA -NoPath`, SHA-256 скрипта `e8b873e1...`), без изменения PATH/реестра/Program Files. `global.json` (`10.0.100`, `rollForward=latestFeature`) успешно разрешился в 10.0.405 |
| NuGet cache | `C:\Users\Admin\AppData\Local\Temp\opencode\nuget-packages`; `DOTNET_CLI_HOME=C:\Users\Admin\AppData\Local\Temp\opencode\dotnet-home`; профиль пользователя/системный PATH не менялись (проверено: `C:\Users\Admin\.dotnet` и `Roaming\NuGet` имеют старые даты октября 2026) |
| git / python | git 2.56.0.windows.4; Python 3.12 (только статическая проверка/манифест, не сборка) |

---

## 5. Сборка upstream (best effort)

### 5.1 Что проверено в скриптах до запуска

Прочитаны `scripts/build_all.cmd`, `build.cmd`, `build_companion.cmd`, `build_openvr.cmd`, `native_env.cmd`, `stamp_inf.ps1`, `gen_version.ps1`, `prepare_usbip.ps1`, `sdk/HIDMaestro.Core/HIDMaestro.Core.csproj`, `Directory.Build.props`.

- `build_all.cmd` при `HMSkipUsbip=true` не скачивает и не распаковывает usbip-win2/innounp (`_HMWithUsbip=false` → условия download/prepare_usbip пропускаются).
- native-скрипты только вызывают `vcvarsall.bat`, `cl.exe`, `link.exe`, `rc.exe`, PowerShell `gen_version.ps1`/`stamp_inf.ps1` и пишут в `<build>/build`; установки драйвера, сертификатов, служб, `pnputil`, `sc.exe`, `reg.exe`, admin-операций в них нет.
- `build_all.cmd` **всегда** вызывает `build_openvr.cmd` (OpenVR собирается и при skip-флагах).
- `dotnet build HIDMaestro.Core.csproj` запускает `PackResources` (копирует payload из `build/` в `Resources/`), `KernelGen` (сборка/запуск `HIDMaestro.KernelGen` для генерации `Kernels.g.cs`), компиляцию; никаких установок на машину нет.
- Сборка выполнялась в отдельных временных копиях снимка: `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-242-build-lf` (основная) и `...-build-lf2` (повтор для воспроизводимости). Репозиторий и снимок не загрязнялись.

### 5.2 Команды и результат

Переменные окружения процесса сборки (только для дочернего cmd, не системные):

```bat
set HMSkipArm64=true
set HMSkipUsbip=true
set HM_WDK_ROOT=C:\Users\Admin\AppData\Local\Temp\opencode\wdk-nuget\microsoft.windows.wdk.x64.10.0.26100.6584\c
set HM_STAMP_TIME=2026-12-23T20:05
set DOTNET_ROOT=C:\Users\Admin\AppData\Local\Temp\opencode\dotnet10
set PATH=C:\Users\Admin\AppData\Local\Temp\opencode\dotnet10;%PATH%
set DOTNET_CLI_HOME=C:\Users\Admin\AppData\Local\Temp\opencode\dotnet-home
set NUGET_PACKAGES=C:\Users\Admin\AppData\Local\Temp\opencode\nuget-packages
set DOTNET_CLI_TELEMETRY_OPTOUT=1
set DOTNET_NOLOGO=1
cmd.exe /c "scripts\build_all.cmd"
```

- Первичный разведочный прогон (из CRLF-клона, без фиксированного `HM_STAMP_TIME`): exit 0, 0 warnings / 0 errors, ~1 мин 53 с (холодный restore). Не используется как основной инвентарь.
- **Основной прогон A** (из побайтной LF-копии `third-party-sources/HIDMaestro`, `HM_STAMP_TIME=2026-12-23T20:05`): **exit code 0**, 0 warnings / 0 errors, ~32 с (тёплый restore).
- **Прогон B** (отдельный каталог, те же входы и `HM_STAMP_TIME`): exit code 0, 0 warnings / 0 errors.

Фрагменты лога прогона A:
```
SDK  C:\Program Files (x86)\Windows Kits\10 (installed kit)
WDK  C:\Users\Admin\AppData\Local\Temp\opencode\wdk-nuget\microsoft.windows.wdk.x64.10.0.26100.6584\c (HM_WDK_ROOT)
Kit  10.0.26100.0 (default)
VS   C:\Program Files\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvarsall.bat (newest under Program Files)
  version_gen.h -> 2.4.2.0
...
HIDMaestro.KernelGen catalog: 353 files, 30 programs, 9 state programs, 15 layout sets
HIDMaestro.Core -> ...\HIDMaestro.Core.dll
BUILD SUCCEEDED: x64 native payload only, universal HIDMaestro.Core.dll without the USB/IP transport
```
Логи: `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-242-build-lf.log` (SHA-256 `175c6926...`) и `...-build-lf2.log` (SHA-256 `690dad57...`), в репозиторий не копировались; сводка — в `hidmaestro-build-evidence.json`.

### 5.3 `HMBuildInfo` и содержимое встроенных ресурсов

Проверено двумя независимыми способами:
1. `HMBuildInfo` (небольшая собственная probe-программа в temp, ссылающаяся на собранный `HIDMaestro.Core.dll`; `HMBuildInfo.Read` только перечисляет имена manifest-ресурсов, `HMContext` не создавался, устройство не создавалось, драйвер не трогался):
```
DriverArchitectures=X64
UsbipArchitectures=
HasOpenVrDriver=True
IsComplete=False
```
2. `Assembly.LoadFile(...).GetManifestResourceNames()` (только чтение метаданных): всего **364** ресурса:
- 5 native x64: `HIDMaestro.Native.x64.{HIDMaestro.dll, hidmaestro.inf, hidmaestro_xusb.inf, hmswd.exe, HMXInput.dll}`;
- 1 notice: `HIDMaestro.Resources.THIRD-PARTY-NOTICES.txt`;
- 5 OpenVR: `HIDMaestro.VR.bin\win64\driver_hidmaestro.dll`, `...driver.vrdrivermanifest`, 2 JSON, 1 `.vrsettings`;
- 344 профиля (`HIDMaestro.Profiles.*`) + 9 моделей (`HIDMaestro.Models.*`);
- ресурсов с `arm64` или `Usbip` в имени: **0**.

Содержимое `sdk/HIDMaestro.Core/Resources/` после сборки: 11 файлов (x64 payload 5, VR 5, notice 1), без ARM64 и usbip.

**Вывод:** `HMSkipArm64=true`/`HMSkipUsbip=true` реально исключили ARM64 и USB/IP payload; **OpenVR остался в сборке** (ожидаемо по runbook) и подлежит исключению из распространяемого пакета. Каталог профилей также не фильтруется.

### 5.4 Артефакты прогона A (temp; не коммитились)

| Артефакт (в `<build-lf>/`) | Байт | SHA-256 | PE / версия | Authenticode | Примечание |
|---|---:|---|---|---|---|
| `build\HIDMaestro.dll` | 136 192 | `1e008b43ba81ec9719ae84926d88927bce1cd1f6cf1b55d8283b2609cf0a9754` | x64 (`0x8664`), 2.4.2.0 | NotSigned | UMDF2 HID minidriver; импорт: ntdll/kernel32/advapi32 |
| `build\HMXInput.dll` | 120 832 | `1e8be63d0af9e37ce83bd6b5d79be65d4b73ebb8063f7a51bfe1a1aec23551c9` | x64, 2.4.2.0 | NotSigned | XUSB companion; байт-в-байт = `HIDMaestroCompanion.dll` |
| `build\HIDMaestroCompanion.dll` | 120 832 | `1e8be63d0af9e37ce83bd6b5d79be65d4b73ebb8063f7a51bfe1a1aec23551c9` | x64, 2.4.2.0 | NotSigned | промежуточное имя до `copy` в `HMXInput.dll` |
| `build\hmswd.exe` | 148 480 | `fc7ccae1b848a3f807a2cce4994d3a2e9656179cb0430dc44d31b213b3066744` | x64, 2.4.2.0 | NotSigned | SWD helper; импорт: CFGMGR32/ole32/newdev/kernel32 |
| `build\hidmaestro.inf` | 4 816 | `b53984af9ba508d3a8140ed51ca7d28c64cde5f24f352228eb525119d24081d4` | `DriverVer = 12/23/2026,2.4.2.2005` | — | штамп из `HM_STAMP_TIME=2026-12-23T20:05` |
| `build\hidmaestro_xusb.inf` | 5 207 | `f86a4c73a325b11942ac9d1bf18901484001e2cdc53fcd1c0b11ae2f4f39a797` | `DriverVer = 12/23/2026,2.4.2.2005` | — | тот же штамп |
| `build\openvr\hidmaestro\bin\win64\driver_hidmaestro.dll` | 33 792 | `fd73401f2ac88ad0704584c4a359ebe3c4d337d1a6a46350e73985574990bd98` | x64, без FileVersion | NotSigned | **вне объёма**; зависит от `MSVCP140.dll`, `VCRUNTIME140.dll`, `VCRUNTIME140_1.dll`, `api-ms-win-crt-*` |
| `...\build\openvr\hidmaestro\driver.vrdrivermanifest` | 119 | `39afe3df1d902b6db5a3c54bafb26fcd2b35273d871f4e360f54914da9da9490` | — | — | OpenVR, вне объёма |
| `...\resources\input\hidmaestro_controller_profile.json` | 996 | `fd4f48cb23424bb7efe8fc6df1e6ad0b62d8b0a0b53c8e970f9aa6f98b14473a` | — | — | OpenVR |
| `...\resources\input\legacy_bindings_hidmaestro.json` | 5 155 | `682ed56a3055c51178d195ca24a51fffaccc4cf1363b7645ccdf9f59ff79aecf` | — | — | OpenVR |
| `...\resources\settings\default.vrsettings` | 98 | `469f1ca2b324a239ceb3bd3ba4b06fe3a802e7f22e136eb22686c15891140994` | — | — | OpenVR |
| `sdk\HIDMaestro.Core\bin\Release\net10.0-windows10.0.26100.0\HIDMaestro.Core.dll` | 3 956 736 | `0b4d9ee4f1776691f84e9baed6f45a4d358fbcc2c319fc774b805586e4cb9eb6` | AnyCPU IL (`0x014C`), 2.4.2.0 | NotSigned | несёт 364 ресурса (см. §5.3) |
| `...\HIDMaestro.Core.deps.json` | 1 099 | `01983293d84d37fc1e1ed07eab7e2b2463507c8fba50bdf098f41651c4256b7c` | — | — | копия в `docs/evidence/RP-01A/hidmaestro-build-HIDMaestro.Core.deps.json` |
| `...\HIDMaestro.Core.pdb` | 1 095 172 | `850b1648ba023abf2b263fec04da4b13b5ce916a6790f3a1f6ebea92fb535bb2` | — | — | символы; не для поставки |

Промежуточные `.obj/.lib/.exp/.res`, `HIDMaestro.KernelGen`, `Kernels.g.cs`, `Resources/` — build-артефакты, не для поставки. Все собранные бинарники **неподписаны** (в upstream подпись и каталоги создаются при установке `InstallDriver()` самоподписанным `CN=HIDMaestroTestCert`; мы этого не делали).

**Не собрано намеренно / отсутствует:** ARM64 driver/companion/hmswd, usbip-win2 payload (x64/ARM64), установщик/деинсталлятор, сертификаты, каталоги `.cat` (создаются при install-time), тестовое приложение `HIDMaestroTest`, NuGet-пакеты. OpenVR, наоборот, собран и встроен, хотя вне утверждённого объёма.

### 5.5 Воспроизводимость (прогоны A и B)

При одинаковых входах и `HM_STAMP_TIME=2026-12-23T20:05`:

| Артефакт | Прогон A | Прогон B | Совпадение |
|---|---|---|---|
| `hidmaestro.inf` | `b53984af...` | `b53984af...` | **да** |
| `hidmaestro_xusb.inf` | `f86a4c73...` | `f86a4c73...` | **да** |
| `HIDMaestro.dll` | `1e008b43...` | `e15a7462...` | нет |
| `HMXInput.dll` | `1e8be63d...` | `ad107787...` | нет |
| `hmswd.exe` | `fc7ccae1...` | `eff81e8c...` | нет |
| `driver_hidmaestro.dll` (OpenVR) | `fd73401f...` | `2f5ec03e...` | нет |
| `HIDMaestro.Core.dll` | `0b4d9ee4...` | `6fffe228...` | нет |

Полные значения — в `hidmaestro-build-evidence.json` → `reproducibility`. **Статус побайтовой воспроизводимости: FAIL.** Причина не исследовалась: ожидаемо влияют отсутствие `/Brepro` в native link, временные метки/пути PDB и встраивание этих DLL в Core. Для release-gate (A17) потребуется отдельная работа по детерминированной сборке либо явная фиксация ограничения.

### 5.6 Что НЕ выполнялось

- Не запускались `HIDMaestroTest`, `HIDMaestroUninstall`, `HIDMaestroProfileCheck/Extractor`, OpenVR-driver, релизный ZIP, собранные DLL/EXE.
- Не запускались `scripts/pre-tag-validate.cmd`, `test/regression/regression_battery.ps1`, `test/sandbox/*`, `scripts/check_build_layouts.ps1` (требуют elevation/установки/длительного прогона).
- Не выполнялись `signtool verify /kp /v`, подпись, генерация `.cat`, установка драйвера/пакета/сертификата/службы, `pnputil`/`sc`/`reg`.
- Не проверялись Windows 11, чистая машина, реальные устройства и игры.

---

## 6. Перечень файлов для аудита RP-01A.2 (source review list)

Полный список — в `hidmaestro-source-manifest.json` → `sourceReviewForRP01A2`. Приоритет P0 — блокирующий для безопасного runtime/probe.

### 6.1 Подтверждённые статические находки (по pinned исходникам, runtime не проверялся)

1. **`sdk/HIDMaestro.Core/HMContext.cs`, конструктор строки 95–162**: сразу при `new HMContext(...)` запускаются фоновые `Task.Run`:
   - staging (строки 109–148): `EmbeddedManifest.Sha256Hex`, `BackendSelection.Machine`, при UMDF2/Auto-решении и отсутствии fast-path — `MachineClaims.TryEnsureOwner()` и `DriverBuilder.EnsureExtracted()`; затем `DriverBuilder.IsDriverInstalled()`;
   - загрузка каталога профилей (149–152);
   - `DeviceOrchestrator.PrewarmGameInputService()` (153–160).
   То есть **конструктор не является read-only** и может брать owner claim, извлекать/хешировать/стейджить payload и трогать службу. `IsDriverInstalled` на экземпляре безопасным конструктор не делает.
2. **`sdk/HIDMaestro.Core/Internal/DeviceOrchestrator.cs`**: `PrewarmGameInputService() => EnsureGameInputService()` (строка 859); `EnsureGameInputService()` (687–713) при `GameInputSvc` не в состоянии RUNNING и не missing вызывает `RunProcess("sc.exe", "config GameInputSvc start= auto")` и `RunProcess("sc.exe", "start GameInputSvc")`, предварительно записав `Start` в `HKLM\SOFTWARE\HIDMaestroGameInputSvc` (785–786, 809–814). Там же `SetupController`, правки реестра/devnode, вызовы `pnputil`/`reg`/`sc`.
3. **`sdk/HIDMaestro.Core/Internal/DriverDeploy.cs`**: `EnsureForCreate` (строка 377), `AutoAvoidsDriver` (115), `SigningStopsDeploy` (101/120) — политика, через которую create может автоматически установить/обновить драйвер.
4. **`sdk/HIDMaestro.Core/HMContext.cs`**, `CreateController` (817–1006) и комментарии (774: «the create installs this SDK's driver…»), `CreateAtSlot` (841–911), `CreateUnderLease` (923+): `OwnerSweep.SessionSweepOnce()` (894), lease, `SetupDevices` → `DeviceOrchestrator.SetupController` → `DriverDeploy.EnsureForCreate`.
5. **`sdk/HIDMaestro.Core/Internal/DriverBuilder.cs`**: `EnsureExtracted()` (249), `EnsureTestCertificate()` (288/294), `SignDrivers()` (378), `GenerateCatalogs`, `InstallDrivers`, `FullDeploy`.
6. **`sdk/HIDMaestro.Core/Internal/MachineClaims.cs`**: owner-claim через named pipe в `ProtectedPrefix\Administrators`, `TryEnsureOwner` (181), `ClaimBeforeWrite` (196), `EnsureOwner` (111), записи/проверки владельца.
7. **`sdk/HIDMaestro.Core/Internal/BackendSelection.cs`**: выбор `Auto`-backend, `DriverDeploy.AutoAvoidsDriver`, `ProcessElevated`, `ThrowIfSigningStopsDeploy`.
8. **`sdk/HIDMaestro.Core/HMUninstall.cs`** + `Internal/Uninstall/Uninstaller.cs` (и `RemovalGate.cs`, `SafeDelete.cs`, `UninstallEntry.cs`): полное удаление, включая восстановление `GameInputSvc`, удаление пакетов/сертификатов/ключей/OpenVR. `docs/UNINSTALL.md` прямо указывает, что обычный uninstall удаляет общие компоненты всех consumer'ов; `HMUninstall.Run` и `RemoveAllVirtualControllers(Everything)` нельзя вызывать в обычном uninstall LINK.

### 6.2 Список для аудита

| Приоритет | Файл(ы) | Что проверять |
|---|---|---|
| P0 | `sdk/HIDMaestro.Core/HMContext.cs` | prewarm в конструкторе, auto-install в `CreateController`, owner claim, все точки входа до create |
| P0 | `sdk/HIDMaestro.Core/Internal/DeviceOrchestrator.cs` | `PrewarmGameInputService`/`EnsureGameInputService` (`sc.exe` + HKLM), `SetupController`/`TeardownController`, все registry/service/file writes |
| P0 | `sdk/HIDMaestro.Core/Internal/DriverDeploy.cs` | `EnsureForCreate`, `AutoAvoidsDriver`, `SigningStopsDeploy`, политика установки/upgrade/removal |
| P0 | `sdk/HIDMaestro.Core/Internal/DriverBuilder.cs` | `EnsureExtracted`, `EnsureTestCertificate`, `SignDrivers`, каталоги, `pnputil` |
| P0 | `sdk/HIDMaestro.Core/Internal/MachineClaims.cs` | named-pipe claims, owner-записи, ACL, `ClaimBeforeWrite` |
| P0 | `sdk/HIDMaestro.Core/Internal/BackendSelection.cs` | Auto-выбор, elevation, отказ при signing policy |
| P0 | `sdk/HIDMaestro.Core/HMUninstall.cs`, `Internal/Uninstall/*` | полный uninstall/восстановление службы; запрет вызова для обычного uninstall |
| P0 | `sdk/HIDMaestro.Core/Internal/RegistryLedger.cs` | записи/восстановление ключей реестра, OEM/GameInput таблицы |
| P0 | `sdk/HIDMaestro.Core/Internal/AuthenticodeSigner.cs`, `DriverSigningPolicy.cs` | самоподписанный сертификат, `wintrust.dll`/`mssign32.dll`, trust/store изменения |
| P0 | `driver/hidmaestro.inf`, `driver/hidmaestro_xusb.inf` | UMDF 2.15, секции `NTamd64`, каталожные файлы, `DriverVer`, PnP ID |
| P0 | `driver/driver.c`, `driver/companion.c`, `driver/hmswd/hmswd.c` | shared-memory секции, IOCTL/device interface, аргументы helper'а, ACL/безопасность |
| P0 | `sdk/HIDMaestro.Core/HIDMaestro.Core.csproj` | `PackResources` (payloads/profiles/VR/usbip), `HMSkip*`, download-условия |
| P1 | `Internal/ProtectedStaging.cs`, `PnputilHelper.cs`, `DeviceNodeCreator.cs`, `SwdDeviceFactory.cs`, `OwnerSweep.cs`, `OwnerCensus.cs`, `AdminNamespace.cs`, `LedgerLock.cs`, `DriverCatalog.cs` | staging/Program Files, вызовы `pnputil`, PnP/SWD, sweep процессов, блокировки |
| P1 | `Internal/Usbip/UsbipDriverInstaller.cs`, `UsbipBackend.cs` | доказать, что при `HMSkipUsbip` нет скрытых установок и корректный отказ `HMPayloadMissingException` |
| P1 | `docs/UNINSTALL.md`, `docs/design/coexistence.md` | заявленные ограничения/политики upstream (проверять по коду, не доверять на слово) |
| P2 | `Internal/OpenVrPathRegistry.cs`, `VrDriverBuilder.cs`, `HMVR.cs`, `driver/openvr/*`, `Internal/WinUsbBinding.cs`, `Internal/Usbip/*` (остальные), `docs/INTERNALS.md`, `sdk/HIDMaestro.KernelGen/*`, `scripts/*` | вне основного объёма; проверить, что не вызываются, и исключить из поставки |

**Запрещено до завершения RP-01A.2:** создавать `HMContext` в `GetInfo`/`HealthCheck`/при старте LINK, вызывать `InstallDriver`/`CreateController` на рабочей машине, останавливать/менять `GameInputSvc` ради обхода, вызывать `HMUninstall.Run`/`RemoveAllVirtualControllers(Everything)`.

---

## 7. Открытые риски и блокеры

1. **Runtime не подтверждён (NOT RUN).** Ни один драйвер не установлен, устройства не создавались, API не проверялись. Все A/HM runtime-тесты впереди и требуют отдельного согласия владельца на изменение одноразовой ВМ.
2. **Production signing/BLOCKED.** Наша сборка даёт неподписанные бинарники; upstream подписывает их самоподписанным `CN=HIDMaestroTestCert` в `LocalMachine\Root`/`TrustedPublisher`/`My` на 10 лет при установке. Это не проходит production gate A04 (доверенная подпись без импорта тестового корня пользователю). Нужно решение владельца о доверенной подписи/поддерживаемом маршруте; альтернативы не рассматривать. `signtool verify /kp /v` не запускался.
3. **Опасное поведение upstream при `new HMContext` (подтверждено статически).** Prewarm в конструкторе запускает staging/owner claim/`IsDriverInstalled` и `EnsureGameInputService` (`sc.exe config/start GameInputSvc`, запись в `HKLM\SOFTWARE\HIDMaestroGameInputSvc`). Нужен отдельный read-only probe без конструктора/claim и runtime-only режим с `NEEDS_INSTALL`/`INCOMPATIBLE` без скрытой установки; это изменение форка, а не то, что upstream уже умеет.
4. **GPL/UNKNOWN-происхождение 26 профилей + 11 usbip-профилей в DLL.** Не считать MIT; до поставки требуется allowlist профилей или юридическое заключение. `dualshock-3-full` также использует BSD-3-Clause DsHidMini (уведомление сохранено).
5. **OpenVR встроен в нашу сборку.** `HasOpenVrDriver=True`; вне объёма Xbox360/K+M, тянет MSVC runtime. Нужно исключить из распространяемого пакета (сборка без `build_openvr.cmd`/без VR-ресурсов — патч форка или отдельная стадия).
6. **Условия распространения `Microsoft.Windows.SDK.NET.Ref`/`Microsoft.Windows.SDK.NET.dll`/`WinRT.Runtime.dll` не проверены.** Они нужны self-contained/consumer publish (deps.json), их лицензия — Microsoft Windows SDK, не MIT/MIT-подобная. Требуется юридическая проверка.
7. **Побайтовая воспроизводимость сборки FAIL.** Два прогона дали разные DLL/EXE/Core (INF одинаковые). Причина не исследована; для A17/релиз-гейта нужна детерминированная сборка или документированное принятие ограничения.
8. **Совместимость/чистая машина не проверены.** Windows 10 19045 проверен только как среда сборки; Windows 11, чистая машина без SDK/.NET dev tools, self-contained DeviceHost, offline runtime — NOT RUN.
9. **`HMUninstall`/общие компоненты.** По `docs/UNINSTALL.md` upstream обычный uninstall удаляет shared-компоненты всех потребителей; это конфликтует с требованием «удалять только своё». Не использовать; нужен собственный безопасный uninstall-план (оставить общий драйвер или доказывать независимость).
10. **Размер снимка.** ~31,3 МБ (включая 11,2 МБ `docs/` и 14,1 МБ `test/`). Приемлемо для аудита; если политика репозитория ограничивает размер — вынести тесты/скриншоты отдельным решением, зафиксировав это как отклонение от полного tree.

---

## 8. Следующий шаг — RP-01A.2 (без выполнения сейчас)

1. Провести статический аудит перечня §6 (все записи реестра/служб/файлов, `HMContext` prewarm/auto-install, `DriverBuilder`, `MachineClaims`, `DeviceOrchestrator`, `BackendSelection`, `HMUninstall`, INF/companion/helper, `GameInputSvc`).
2. Спроектировать и задокументировать **явную границу установки**: read-only probe без `HMContext`/claim/`sc.exe`/staging; runtime-режим, в котором отсутствующий/неподписанный/устаревший пакет возвращает `NEEDS_INSTALL`/`INCOMPATIBLE` без скрытой установки, ротации сертификата, скачивания и изменения служб; unit + process/registry trace. Оформить как `docs/RP-01A_DRIVER_SAFETY_RU.md` с планом install/rollback.
3. Отдельно решить с владельцем: (a) допустимость OpenVR-исключения и allowlist профилей в форке; (b) условия `Microsoft.Windows.SDK.NET.Ref`; (c) маршрут доверенной подписи; (d) только после этого — запрос согласия на VM-only self-sign POC (одноразовая ВМ, снимок, без основного ПК и без ослабления защиты).
4. До получения согласия на изменение ВМ не запускать установку/создание устройств; можно продолжать mock/state-machine работу (RP-01B) и подготовку harness без реального драйвера.

---

## 9. Приложение — evidence

- `docs/evidence/RP-01A/hidmaestro-source-manifest.json` — SBOM/манифест (source pin, 1183 файла с SHA-256, лицензии, provenance, source-review list, NOT VERIFIED).
- `docs/evidence/RP-01A/hidmaestro-source-SHA256SUMS.txt` — контрольные суммы снимка.
- `docs/evidence/RP-01A/hidmaestro-build-evidence.json` — команды, окружение, артефакты, `HMBuildInfo`, ресурсы, воспроизводимость.
- `docs/evidence/RP-01A/hidmaestro-build-HIDMaestro.Core.deps.json` — deps.json собранной библиотеки.
- `docs/evidence/RP-01A/assets-and-signatures.json`, `security-and-sources.json` — предыдущая статическая проверка релизного ZIP (не перезаписывались).
- `third-party-sources/HIDMaestro-PIN_RU.md` — краткая карточка pin.
- Временные каталоги (не в репозитории): `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-242-src` (clone), `...\hidmaestro-242.tar`, `...\hidmaestro-242-build-lf`, `...\hidmaestro-242-build-lf2`, `...\dotnet10`, `...\wdk-nuget`, `...\nuget-packages`, `...\dotnet-home`, `...\hmbuildinfo-probe`.
- Процессы: `VBCSCompiler` (Roslyn compiler server, запущенный `dotnet build`) остановлен после сборки; фоновых процессов этапа не оставлено.
