# RP-01A.4 — explicit-installer HIDMaestro и POC HM01–HM15 / A01–A17 в L1 (Win10 22H2)

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-01A.4 (отдельный elevated explicit-installer `HMRuntimeMode.ExplicitInstall` + `InstallDriverExplicit`; реальный POC в одноразовой ВМ **L1**)  
**Дата:** 24.12.2026  
**Окружение:** хост Windows 10 Pro 22H2 19045.6456 x64 (не изменялся); ВМ **L1** — Windows 10 Pro 22H2 19045.2965 x64, QEMU 11.2.0 portable, WHPX (`-accel whpx,kernel-irqchip=off`, Westmere, 2 vCPU, 5120 МБ), снапшот `clean-os`. **L2 (Win11 LTSC 2024) в этом этапе не использовалась.**  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Fork:** `third-party-sources/HIDMaestro/` (pin `17f87c8c9124943d4c3ca96e86848c240f4d2036`, в этом этапе **не изменялся**).  
**Связанные документы:** `docs/RP-01A_POC_RU.md` (RP-01A.3), `docs/RP-01A_DRIVER_SAFETY_RU.md` (RP-01A.2), `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md` (RP-01A.1), `docs/evidence/RP-01A/vm-l1/*`, `vm/README_RU.md`, `vm/evidence/poc-l1/*`.

> Все изменения машины (драйвер, self-signed `CN=HIDMaestroTestCert` в `LocalMachine\My/Root/TrustedPublisher`, staging, DriverStore, реестр) выполнены **только внутри одноразовой ВМ L1** после отката на `clean-os`. Хост не изменён: `vm/evidence/host-state-check-after-poc.json` — путей/ключей/сертификатов/служб/драйверов HIDMaestro нет, `GameInputSvc=Stopped|Manual`, процессов QEMU нет. L1 остановлена; текущее состояние диска — `clean-os` (проверено), сохранён дополнительный снапшот `after-poc-install`. L2 не запускалась.

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Explicit-installer `native/virtual-input/hidmaestro-installer/` (`HMRuntimeMode.ExplicitInstall` + `InstallDriverExplicit`) | **PASS** | сборка exit 0, 0 warnings/0 errors; `selftest` 9/9 PASS; в L1: `CONSENT_DECLINED`/`NOT_APPROVED` до probe и `HMContext`, затем установка `outcome=Installed`, `probe` READY/Trusted 2.4.2.2005 |
| Установка в L1 | **PASS** | 11 разрешённых изменений снимка (сертификаты 0→1 в My/Root/TrustedPublisher, 2 пакета DriverStore, `%ProgramFiles%\HIDMaestro` staging 10 файлов, ключи `HKLM\SOFTWARE\HIDMaestro*`); `GameInputSvc` на L1 отсутствует (`not-installed`) → отклонений prewarm нет |
| `poc` (HM04/HM05-база): pad + keyboard + mouse, все `Submit*`, neutral, identity, dispose, reissue | **PASS** | `poc-vm.json`: `status=PASS`, 30/30 шагов, transport index 0/1/2; observer: XInput 0→1→0, PnP xbox360 0→2→0 |
| Независимое наблюдение в интерактивной сессии 1 (Raw Input: устройства и события) | **PASS** | `session1-observe-while-hold.json`: 5 устройств (2 keyboard, 2 mouse, gamepad `045E:028E`), после dispose — 2; `session1-watch.json`: 200 keyboard events (100 down/100 up), 400 mouse button, 200 wheel, 196 move — совпадает с синтетическим сценарием `stress` (100 итераций) |
| `stress` (HM08): 100 итераций / 1100 `Submit*` | **PASS** | `stress.json`: `submitted=1100/1100`, `submitFailures=0`, neutral в конце, observer XInput/PnP 1/2→0/0 |
| `capacity`: 5 подписок, потолок XInput | **PASS** | `capacity.json`: transport index 0..4, XInput connected 1,2,3,4,4 (потолок XInput = 4; 5-я подписка живёт на transport index 4), после dispose 0 |
| `cycle`: 50 pad + 10 keyboard + 10 mouse | **PASS** | `cycle-*.json`: 0 ошибок, `identityStable=true`, PnP/XInput чисты после каждого блока |
| Crash-тест (`Stop-Process -Force`) | **PARTIAL / FINDING** | после kill «призрачное» устройство остаётся в системе (XInput connected, PnP hidmaestro=1/xbox360=2); следующий create с тем же `identityKey` переиспользует index 0/1/2 и вычищает; авто-нейтрализации при аварийной смерти процесса нет |
| Reboot + повторная установка | **PASS** | `probe-after-reboot` READY/Trusted; `poc-after-reboot` PASS 30/30; `reinstall-idempotent` `outcome=AlreadyCurrent`, `snapshotDiff=[]` |
| HM13 офлайн после установки/ребута | **PASS** | default route удалён (интернет недоступен), `probe` READY, `poc` PASS за 10 с; маршрут восстановлен |
| HM15 / A16 откат на `clean-os` | **PASS** | `probe-after-rollback` NEEDS_INSTALL/NotSigned, сертификаты 0/0/0, DriverStore 0, `%ProgramFiles%\HIDMaestro` отсутствует; `snapshot-after-rollback.json` **побайтно равен** `snapshot-before.json` (SHA-256 `78e542568c9b1cc4ff74e8fedf652aab57d5eeefc989392851fec2d8b5cafec9`) |
| HM01–HM15 / A01–A17 (полная матрица) | **частично PASS, часть NOT TESTED** | см. §4 и §5; честные вердикты по каждому ID, VM-PASS ≠ production gate |
| L2 (Win11 LTSC 2024) | **NOT RUN** | по указанию владельца в этом этапе L2 не используется |
| Production signing (A04) | **BLOCKED** (унаследовано) | self-signed `CN=HIDMaestroTestCert` (thumbprint `582C29115D4F9E1ABFB0DF96CCE518B7DEF49D8F`, 10 лет, ключ в My/Root/TrustedPublisher) — только тестовый стенд |
| A17 воспроизводимость | **FAIL** (унаследовано) | байтовая недетерминированность native/Core сборки не решена |
| Юр. статус 3 профилей + `xusb-companion`, `Microsoft.Windows.SDK.NET.Ref`/`WinRT.Runtime` | **NOT VERIFIED** (унаследовано) | — |

---

## 1. Изменённые и созданные файлы

| Путь | Что |
|---|---|
| `native/virtual-input/hidmaestro-installer/CraftCodeLink.HIDMaestro.Installer.csproj` | Консольный проект x64 .NET 10, `ProjectReference` на форк (в сборке — temp-копия) |
| `native/virtual-input/hidmaestro-installer/Program.cs` | Режимы `plan`, `install`, `selftest`; единственное место, где создаётся `HMContext(HMRuntimeMode.ExplicitInstall)` и вызывается `InstallDriverExplicit`; снимки до/после, diff, фиксация `GameInputSvc` как отклонения |
| `native/virtual-input/hidmaestro-installer/InstallGate.cs` | Гейты: `--vm-install-approved` + env `HM_INSTALL_VM=1` + `--consent-ref` (1..120 символов без control) + `--decline`; чистые функции для selftest |
| `native/virtual-input/hidmaestro-installer/InstallerFacts.cs` | Read-only снимок (пути, реестр, сертификаты, DriverStore, службы, процессы) и diff |
| `native/virtual-input/hidmaestro-installer/run.ps1`, `README_RU.md` | Запуск собранного установщика из temp и краткое описание |
| `native/virtual-input/hidmaestro-poc/VmMatrixScenarios.cs` | Новые VM-режимы harness: `hold`, `capacity`, `stress`, `cycle` (те же жёсткие гейты, только allowlist, только синтетический fixture) |
| `native/virtual-input/hidmaestro-poc/Program.cs` | Регистрация новых режимов и справка |
| `native/virtual-input/hidmaestro-poc/PocScenario.cs` | Добавлен `PocRun.Fail(name, ex)` для сценариев матрицы |
| `native/virtual-input/hidmaestro-poc/build.ps1` | Собирает harness и explicit-installer в temp (`hidmaestro-poc-out`, `hidmaestro-installer-out`), пишет артефакты обоих в `build-info.json` |
| `docs/RP-01A_VM_POC_RU.md` | Этот отчёт |
| `docs/evidence/RP-01A/vm-l1/` | 141 файл свидетельств из L1 (JSON/exit-коды, шаги и скрипты прогона, `vm-l1-summary.json`, `build-info.json`, `host-state-check-after-poc.json`) |
| `docs/evidence/RP-01A/README_RU.md` | Добавлен раздел RP-01A.4 |
| `vm/evidence/poc-l1/`, `vm/evidence/host-state-check-after-poc.json`, `vm/README_RU.md`, `vm/evidence/README_RU.md` | Копия свидетельств в лаборатории и обновление статуса ВМ |

**Не изменялись:** `third-party-sources/HIDMaestro/` (форк без изменений), `src/`, `package.json`, `package-lock.json`, `node_modules`, прежние evidence RP-01A.1–.3. Артефакты сборки — только в temp; в репозиторий бинарники не копировались.

---

## 2. Explicit-installer: устройство и результаты

### 2.1 Гейты и границы

- `plan` — read-only `HMReadOnlyProbe.GetInfo()` + снимок + план шагов; `HMContext` не создаётся, изменений нет.
- `install --decline` → `CONSENT_DECLINED` (exit 2) **до** probe и `HMContext`; без `--vm-install-approved`/`HM_INSTALL_VM=1`/`--consent-ref` → `NOT_APPROVED` (exit 2) так же до probe.
- `install` с полными гейтами: проверка probe (x64, Umdf2, `HasUmdf2Driver`, без USB/IP), затем elevation (exit 4), затем:
  `new HMContext(new HMContextOptions { Backend = HMBackend.Umdf2, Mode = HMRuntimeMode.ExplicitInstall })` → `InstallDriverExplicit(new HMInstallRequest { Backend = HMBackend.Umdf2, ExplicitUserConsent = true, ConsentReference = "vm-lab:L1:2026-12-24:owner-approved-explicit-install" })` → `Dispose()` → `probe`/снимок после → diff.
- Установщик не вызывает `HMUninstall.Run`/`RemoveAllVirtualControllers`/`InstallDriver()` (только `InstallDriverExplicit`), USB/IP и OpenVR исключены сборкой.

### 2.2 Фактические результаты в L1

| Проверка | Результат |
|---|---|
| `selftest` установщика (хост и L1) | 9/9 PASS (`gate.*`, `request.default_has_no_consent`, отказ `InstallDriverExplicit`/`InstallDriver` в RuntimeOnly) |
| `install --decline` / `install` без гейтов в L1 | exit 2 (`CONSENT_DECLINED` / `NOT_APPROVED`), `hmContextCreated=false`, `machineChanges=none`; снимок после отказов побайтно равен снимку до (`snapshot-before.json` = `snapshot-after-refusals.json`) |
| `install --vm-install-approved --consent-ref …` (`HM_INSTALL_VM=1`) | **exit 0, PASS**, `installOutcome=Installed`; шаги `context.explicit_install_mode=PASS`, `install_driver_explicit=PASS`, `context.dispose=PASS` |
| `probe` после установки | `READY`, `DriverInstalled=true`, `SignatureStatus=Trusted`, `InstalledDriverVersion=2.4.2.2005`, `Elevated=true` |
| Diff снимка до/после (11 записей) | `certificates.my/root/trustedPublisher` 0→1; `driverStoreHidMaestro` → `hidmaestro.inf_amd64_77fff1ca1437d1c0`, `hidmaestro_xusb.inf_amd64_7277ce1e6e1bc930`; `hklmHidMaestroKeys` → `HIDMaestro`, `HIDMaestroOwners`; `programFilesHidMaestro` exists False→True, entries 0→2 |
| `GameInputSvc` (prewarm `ExplicitInstall`) | на L1 служба **отсутствует** (`not-installed`; `HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start` отсутствует) → prewarm — no-op, отклонений нет. Для систем, где `GameInputSvc` есть, изменение службы остаётся задокументированным риском production-установщика (RP-03: минимальный установщик без prewarm) |
| Инвентарь пакета (`install-inventory.json`) | `pnputil /enum-drivers`: 2 пакета — `oem2.inf` (`hidmaestro.inf`, HID, 2.4.2.2005, Signer `HIDMaestroTestCert`) и `oem3.inf` (`hidmaestro_xusb.inf`, System devices, 2.4.2.2005, Signer `HIDMaestroTestCert`); staging `Staging\2.4.2-9f0ce9d5450b2394\driver` (2 dll + 2 inf, pre-sign staging «NotSigned») и `...\package` (3 файла + 2 `.cat` — `Get-AuthenticodeSignature` = `Valid`, `CN=HIDMaestroTestCert`); `HKLM\SOFTWARE\HIDMaestro\InstalledManifestSha256=9f0ce9d5450b2394…`; сертификат `CN=HIDMaestroTestCert` в My/Root/TrustedPublisher (hasPrivateKey=true, notAfter 2036-12-24) |

---

## 3. POC в L1: что именно выполнено

### 3.1 `poc` (runtime-only, elevated, гейты `--vm-poc-approved` + `HM_POC_VM=1`)

`poc-vm.json`: `status=PASS`, exit 0, **30/30** шагов: `context.runtime_only_default`, профили allowlist (3), `resolve_backend.umdf2`, `create.pad/keyboard/mouse` (`backend=Umdf2`, ключи `link-poc-pad/kbd/mouse`, transport index **0/1/2**), все синтетические `SubmitState` (кнопки, плечи, стики/триггеры, 8 направлений D-pad, короткое нажатие), `SubmitKeyboard` (1 клавиша, Shift+2, Ctrl+Alt+1, 6 клавиш+Shift, neutral), `SubmitMouse` (5 кнопок, wheel ±1, Pan ±1 — SDK игнорирует Pan для `logitech-g502-hero`, дельты ±, neutral), повторный neutral, неизменность identity, dispose, reissue с тем же `identityKey`, dispose контекста. Observer: baseline XInput=0/PnP xbox360=0 → during XInput=1/PnP xbox360=2 → afterDispose 0/0. `rawReportOrDescriptorSubmitted=false`, коды/координаты не логировались.

### 3.2 Независимое наблюдение (A05/A06)

- `watch` из SSH-сессии 0 видит XInput (slot 0: connected, `connectionChanges=4`, `buttonChanges=21`, `axisChanges=10`, neutral samples 165), но **Raw Input в сессии 0 недоступен** (`GetRawInputDeviceList` → size 0) — особенность Windows: Raw Input привязан к интерактивной сессии. Это зафиксировано как ограничение методики.
- Для Raw Input использована **интерактивная сессия 1** (console, Administrator Active): одноразовая задача `schtasks /IT` запускает `observe`/`watch` в сессии 1.
  - `session1-observe-while-hold.json` (во время `hold` с pad+keyboard+mouse): XInput `0:true`; Raw Input `keyboard=2, mouse=2, gamepad=1` (итого 5 устройств; gamepad `usagePage=0x01 usage=0x05 vid=0x045E pid=0x028E`); PnP `hidmaestro=1, xbox360=2`. После dispose (`session1-observe-after-hold.json`): Raw Input снова 1 keyboard + 1 mouse (2), PnP 0.
  - `session1-watch.json` во время `stress`: `keyboardEvents=200` (`keyDown=100`, `keyUp=100`), `mouseButtonEvents=400`, `mouseWheelEvents=200`, `mouseMoveEvents=196`, `hidEvents=0`, `skipped=0`; XInput slot 0 `connectedObserved=true`, `connectionChanges=2`. Синтетический сценарий: 100 итераций × (A down/up, key A down/up, mouse left down/up, wheel +1/−1, move +17/−9, −17/+9, neutral) → ожидаемые 100 keyDown + 100 keyUp, 200 wheel-событий, ~200 mouse-move (196 из-за коалесценции), button-флаги 400 (left down/up + wheel-события несут buttonFlags). Совпадение счётчиков с fixture — подтверждение доставки ввода.

### 3.3 Матричные режимы

| Режим | Факт | Файл |
|---|---|---|
| `hold --seconds 22` | PASS; 3 контроллера (pad@0, kbd@1, mouse@2), ready-file, observer during XInput=1/PnP xbox360=2, after 0/0 | `hold.json`, `hold-ready.json`, `observe-while-hold.json` |
| `stress --iterations 100 --delay-ms 30` | PASS; 1100/1100 submits, 0 ошибок; observer during XInput=1/PnP=2, after 0/0 | `stress.json`, `session1-watch.json` |
| `capacity --pads 5` | PASS; попытки 1..5: transport 0,1,2,3,4; XInput connected 1,2,3,4,**4**; PnP xbox360 2,4,6,8,10; после dispose XInput 0, PnP 0 | `capacity.json` |
| `cycle --cycles 50 --profile pad` | PASS; 50/50, failures=0, identityStable=true, duration 60.8 с, PnP samples на 10/20/30/40/50 циклах: xbox=0, xi=0 | `cycle-pad-50.json` |
| `cycle` keyboard 10 / mouse 10 | PASS; 10/10 и 10/10, identityStable=true, чисто | `cycle-keyboard-10.json`, `cycle-mouse-10.json` |
| Crash: `hold` → `Stop-Process -Force` | **FINDING**: через 3 с и позже (повторный `observe`) устройство ещё живо: XInput `0:true`, PnP `hidmaestro=1, xbox360=2`; `hmswd`/`HIDMaestro*` процессов нет (устройство держит WUDFHost). Следующий `poc` с теми же `identityKey` **переиспользует index 0/1/2** (`poc-after-crash-reclaim.json`: baseline xinput=1 → during=1 → after=0), после dispose чисто. Т.е. runtime-only create не делает maintenance sweep; призрак снимается только новым create с тем же ключом (или явным `InstallDriver*`/`HMUninstall` в upstream, которые LINK запрещены) | `observe-after-kill.json`, `observe-late-after-kill.json`, `poc-after-crash-reclaim.json`, `snapshot-after-crash*.json` |
| Reboot | QEMU `-no-reboot` завершился, ВМ поднята заново; `probe` READY/Trusted 2.4.2.2005; `poc` PASS 30/30; `observe-after-reboot` чисто | `probe-after-reboot.json`, `poc-after-reboot.json`, `system-facts-after-reboot.json` |
| Reinstall | `install` повторно → exit 0, `outcome=AlreadyCurrent`, `snapshotDiff=[]` | `reinstall-idempotent.json` |
| Offline (HM13) | default route удалён, TCP 1.1.1.1:443 и 8.8.8.8:53 недоступны; `probe` READY; `poc` PASS за 10 с; маршрут восстановлен | `probe-offline.json`, `poc-offline.json`, `14-offline.out.txt` |
| Rollback (HM15/A16) | `after-poc-install` снапшот создан, применён `clean-os`, ВМ поднята: `probe` NEEDS_INSTALL/NotSigned, сертификаты 0/0/0, DriverStore 0, `%ProgramFiles%\HIDMaestro` False; `snapshot-after-rollback.json` = `snapshot-before.json` (SHA-256 `78e54256…`), `poc` без гейтов exit 2 | `probe-after-rollback.json`, `snapshot-after-rollback.json`, `system-facts-after-rollback.json` |

---

## 4. Матрица HM01–HM15 (L1, 24.12.2026)

| ID | Вердикт | Что подтверждено / чего не хватает |
|---|---|---|
| HM01 | **PASS** (harness/installer) | `probe` NEEDS_INSTALL; `poc` без гейтов → NOT_APPROVED (exit 2); `poc` с гейтами без драйвера → NEEDS_INSTALL (exit 3); `installer plan`/`decline`/`nogates` — без `HMContext`; `snapshot-before` == `snapshot-after-refusals`. Обычный LINK после интеграции — NOT TESTED (RP-03/06) |
| HM02 | **PASS** (harness-level) | `--decline` → `CONSENT_DECLINED` (exit 2), нет гейтов → `NOT_APPROVED` (exit 2), `hmContextCreated=false`, изменений нет; после согласия (`--consent-ref`) установка PASS. Реальный UAC-диалог не показывался (SSH elevated); отказ пользователя сымитирован флагом |
| HM03 | **PASS** (тестовый пакет) | x64 UMDF2 only; `pnputil`: 2 пакета `hidmaestro.inf` + `hidmaestro_xusb.inf` 2.4.2.2005; build flags `hasUmdf2Driver=true, hasUsbipTransport=false, hasOpenVrDriver=false`; package-файлы/каталоги `Valid` от `CN=HIDMaestroTestCert`; секретов/лишних payload нет. Production-подпись — A04 BLOCKED |
| HM04 | **PASS** (API + observer) | 1 virtual Xbox360: XInput index 0 connected subtype 1, PnP xbox360 matches 2, observer `buttonChanges=21`, `axisChanges=10`, neutral samples 165; после dispose 0/0. Визуальная проверка joy.cpl/Device Manager и независимая игра не выполнялись |
| HM05 | **PASS** | virtual keyboard+relative mouse: session-1 Raw Input +1 keyboard, +1 mouse во время `hold`; `watch` в сессии 1 поймал 200 key events (100 down/100 up), 200 wheel, 196 move; после dispose — исходные 2 устройства; физические клавиатура/мышь не затронуты |
| HM06 | **PARTIAL** | Потолок XInput подтверждён: 4 virtual pad → XInput 1..4; 5-я подписка создана на transport index 4, XInput остаётся 4; логический transport index ≠ XInput index; dispose чист. Физического геймпада в ВМ нет (1 physical + 2 virtual не проверялось), hotplug USB/BT не проверялся |
| HM07 | **PARTIAL** | 50 циклов create/neutral/dispose одного слота (pad) + 10 keyboard + 10 mouse: identity stable, PnP/XInput чисты. 20 истечений offer и 20 смен профиля — логика RP-01B (L0, mock), в ВМ на реальном устройстве не комбинировались |
| HM08 | **PASS** | 100 итераций = 1100 `Submit*`, 0 ошибок; независимый session-1 `watch` дал точные ожидаемые счётчики (см. §3.2); neutral после цикла; observer after 0/0 |
| HM09 | **NOT TESTED** | Второй HIDMaestro consumer, другие virtual-HID приложения, завершение LINK — вне L1-прогона |
| HM10 | **PARTIAL** | Чистая установка PASS; повторная установка `AlreadyCurrent` (diff 0) PASS; перезагрузка → `probe` READY, `poc` 30/30 PASS. Upgrade/rollback версий драйвера (старый/новый) не проверялись; откат через снапшот ВМ — PASS (§3.3) |
| HM11 | **NOT TESTED** | Политика запрета установки, отсутствующий пакет, неверная архитектура, старый драйвер — статически исключены USBIP/OpenVR/ARM64; политики блокировки не создавались |
| HM12 | **NOT TESTED** | 120-минутный soak (2 virtual pad + physical) не выполнялся; были короткие stress/capacity/cycle |
| HM13 | **PASS** | После установки и перезагрузки при удалённом default route (интернет недоступен): `probe` READY, `poc` PASS 10 с; восстановление сети выполнено |
| HM14 | **NOT TESTED** | Локальный IPC/чужой пользователь/oversize/malformed/replay — DeviceHost, этап RP-03 |
| HM15 | **PASS** | Снимок до == после отказов; install diff = 11 разрешённых записей; `GameInputSvc` не менялась (отсутствует на L1); откат на `clean-os` вернул состояние, побайтно равное исходному снимку; `HMUninstall` не вызывался |

## 5. Матрица A01–A17 (L1, 24.12.2026)

| ID | Вердикт | Что подтверждено / чего не хватает |
|---|---|---|
| A01 | **PARTIAL** | Source/tag/SHA-256 — RP-01A.1/2 (без изменений); в ВМ package-файлы и `.cat` — `Get-AuthenticodeSignature = Valid`, signer `CN=HIDMaestroTestCert` (self-signed, thumbprint `582C…`). `signtool verify /kp` и доверенная цепочка — только после production-подписи (A04) |
| A02 | **PASS (L1) / NOT RUN (L2)** | L1 Win10 Pro 22H2 19045.2965 из `clean-os`: Defender активен (real-time on), UAC on (`EnableLUA=1`), VBS off, Test Signing отсутствует, Secure Boot недоступен (BIOS). L2 не использовалась по указанию владельца |
| A03 | **PASS** | `probe.build`: `hasUmdf2Driver=true, hasUsbipTransport=false, hasOpenVrDriver=false`; установлены только UMDF2-пакеты `hidmaestro*.inf`; usbip/OpenVR/ARM64 не устанавливались и не вызывались |
| A04 | **BLOCKED** | Self-signed тестовый сертификат; production-подпись и доверенная политика не решены |
| A05 | **PASS (API-level) / visual NOT TESTED** | XInput `index 0 connected subtype 1`; PnP `xbox360_045E_028E=2`, `hidmaestro=1` во время `hold`; session-1 Raw Input: 2 keyboard, 2 mouse, 1 gamepad `045E:028E`; после dispose 0/2. Скриншоты Device Manager/joy.cpl в интерактивной сессии не снимались |
| A06 | **PASS (harness-level)** | `poc` 30/30; session-1 `watch`: точные счётчики 100/100 keyboard down/up, 200 wheel, 196 move, 400 button flags; neutral; 6-key rollover принят; Pan игнорируется профилем (как задокументировано). Побайтовая сверка HID-отчётов и независимая игра/API (DirectInput/SDL) не выполнялись |
| A07 | **NOT TESTED** | Heroes III/XInput/DirectInput/Godot/UE — L3 (2 ПК), вне L1 |
| A08 | **PARTIAL** | Потолок 4 XInput и transport index 4 для 5-й подписки (capacity); физического пада в ВМ нет, hotplug не проверялся |
| A09 | **PARTIAL** | 50+10+10 циклов create/dispose с одной identity, reissue того же ключа; offer expiry/смена контроллера/фокус/видеостоп — RP-03/L0 |
| A10 | **PARTIAL / FINDING** | После `Stop-Process -Force` устройство остаётся (XInput connected, PnP 1/2) — авто-нейтрализации и авто-удаления нет; нейтрализация снимается следующим create с тем же ключом (reclaim index 0/1/2), после dispose чисто. Убийство с зажатой кнопкой не проверялось; физические клавиши n/a |
| A11 | **NOT TESTED** | Потеря фокуса, UAC, чужая сессия, revoke/истёкший токен — RP-03 |
| A12 | **NOT TESTED** | Привилегированный IPC/чужой процесс/malformed/replay/allowlist — DeviceHost RP-03 |
| A13 | **NOT TESTED** | Сосуществование с другим virtual-HID/смешанными версиями; в ВМ только физические клавиатура/мышь, они продолжали работать |
| A14 | **NOT TESTED** | Штатный активный `GameInputSvc` отсутствует на L1 (Win10 19045.2965: `not-installed`); 120-минутный health не выполнялся |
| A15 | **NOT TESTED** | Latency capture→apply→ack, input-to-game/photon, 2 ПК — L3/L4 |
| A16 | **PASS (VM rollback)** | `snapshot-after-rollback.json` побайтно равен `snapshot-before.json`; сертификаты/DriverStore/пути/ключи/службы вернулись к исходным; `HMUninstall` не вызывался; сирот/зажатых клавиш нет (устройств нет) |
| A17 | **FAIL** (унаследовано) | Детерминированная сборка не решена; `HIDMaestro.Core.dll` в текущей temp-сборке `0edc0eee…` (как в RP-01A.3), но native/Core воспроизводимость не гарантируется |

**Минимальный POC gate RP-01A** (A01–A03, A05–A08, A10, A11, A13, A16 + HM01–HM08): в L1 закрыты/частично закрыты HM01–HM08, HM10, HM13, HM15, A01–A03, A05, A06, A08, A16; **не закрыты** A10 (finding), A11, A13, а также A04, A07, A09, A12, A14, A15, A17. **VM-PASS не равен production gate.**

---

## 6. Находки, отклонения и риски

1. **Prewarm `ExplicitInstall` и `GameInputSvc`.** На L1 (Win10 19045.2965) служба `GameInputSvc` отсутствует, поэтому `EnsureGameInputService` — no-op, отклонений нет (`deviations.gameInputSvc.changed=false`). На системах с существующей `GameInputSvc` конструктор `ExplicitInstall` переведёт её в auto/start и запишет `HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start`; для production-установщика (RP-03) нужен минимальный путь без prewarm.
2. **Crash/force-kill (A10).** В RuntimeOnly create не делает maintenance sweep; после аварийной смерти процесса устройство остаётся в системе (XInput connected, PnP hidmaestro=1/xbox360=2) и занимает XInput/transport index до следующего create с тем же `identityKey` (reclaim) или иного внешнего очистителя. Нужны DeviceHost/watchdog и нейтрализация при разрыве (RP-03). В прогоне устройства в момент kill были в neutral, поэтому «зажатые» кнопки не проверялись.
3. **Raw Input только в интерактивной сессии.** SSH-сессия 0 не видит Raw Input-устройства (`GetRawInputDeviceList` size 0); наблюдение выполнено через `schtasks /IT` в console-сессии 1. Для будущих прогонов использовать session-1 наблюдатель.
4. **PnP-идентификаторы keyboard/mouse.** При активном `hold` PnP-совпадения `VID_3434&PID_0160` и `VID_046D&PID_C08B` = 0, при этом session-1 Raw Input видит добавленные keyboard+mouse, а PnP `hidmaestro=1`. Точные instance ID не логировались (по дизайну — без сырых путей); для A05 достаточно Raw Input + XInput + PnP-счётчиков.
5. **Нагрузка на ВМ.** После первого старта из `clean-os` Windows Update/Defender сильно загружали 2 vCPU (SSH местами отвечал таймаутом banner exchange); в одноразовой ВМ на время прогона остановлены `wuauserv`/`UsoSvc` (после отката на `clean-os` изменение исчезло). Защитные настройки (Defender, UAC, VBS) не ослаблялись.
6. **Сертификат.** `CN=HIDMaestroTestCert` создан в `LocalMachine\My/Root/TrustedPublisher` с приватным ключом (hasPrivateKey=true), срок 10 лет — только тестовый стенд; на хост не переносился.
7. **Staging `driver\` vs `package\`.** `Staging\...\driver\*.dll` — NotSigned (pre-sign копии), `Staging\...\package\*` и `.cat` — Valid; в DriverStore установлены только пакеты из `package`.
8. **A17.** Недетерминированность сборки унаследована (FAIL); в этой сборке `HIDMaestro.Core.dll` SHA-256 `0edc0eee…` совпал с RP-01A.3, но гарантии нет.

---

## 7. Чистота хоста и состояние лаборатории

- Хост: `vm/evidence/host-state-check-after-poc.json` — `C:\Program Files\HIDMaestro`, `C:\ProgramData\HIDMaestro`, `C:\Program Files (x86)\HIDMaestro` отсутствуют; ключей `HKLM/HKCU\SOFTWARE\HIDMaestro*` нет; сертификатов `CN=HIDMaestroTestCert` нет; служб/драйверов HIDMaestro нет; `GameInputSvc=Stopped|Manual`; процессов `qemu`/`hmswd` нет; QEMU не устанавливался (portable).
- L1 остановлена; снапшоты диска: `clean-os` (ID 1, текущее состояние — после проверочного отката), `after-poc-install` (ID 2, состояние после установки/прогона — для воспроизведения). L2 не запускалась, её диск/снапшот не изменялись.
- Все свидетельства — `docs/evidence/RP-01A/vm-l1/` (141 файл, 178 196 байт + `steps/` 42 101 байт), копия — `vm/evidence/poc-l1/`; сводка — `vm-l1-summary.json` (SHA-256 `18a118c770498b2d37bc9b32641b0d96eea9f4079bd3f1f4b485240ebfb0c7f7`). Ключевые хэши: `install.json` `2c9c617a…`, `poc-vm.json` `0e7b9849…`, `stress.json` `22a27556…`, `capacity.json` `7b420e2b…`, `session1-watch.json` `5cd72fd3…`, `snapshot-before.json` = `snapshot-after-rollback.json` `78e54256…`.

---

## 8. Следующий шаг

- **RP-03 (DeviceHost / безопасный runtime):** watchdog и нейтрализация при смерти consumer/транспорта (закрыть A10/A11), минимальный elevated installer **без prewarm** `GameInputSvc` (или с явным откатом службы), безопасный uninstall/rollback без `HMUninstall.Run`, локальный IPC (A12), self-contained поставка.
- **L2 (Win11 LTSC 2024)** — отдельным прогоном, когда будет разрешено (там ожидается наличие `GameInputSvc` → проверить prewarm-отклонение и XInput/GameInput поведение; A14).
- **Остальные A-тесты:** A07/A15 (2 ПК), A14 (120 мин), A04 (production signing — решение владельца), A17 (детерминированная сборка), юридическая проверка профилей/runtimepack.
