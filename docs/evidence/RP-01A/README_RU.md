# RP-01A — доказательства статической проверки (23.12.2026)

Здесь собраны машиночитаемые и текстовые доказательства к документу `docs/RP-01A_FINAL_BACKEND_RESEARCH_RU.md`. **Ни один драйвер, MSI или EXE не устанавливался и не запускался.** Все проверки выполнялись во временной папке `C:\Users\Admin\AppData\Local\Temp\opencode\rp01a-research`; в проекте созданы только новые документы в `docs/`.

## Файлы

| Файл | Содержимое |
|---|---|
| `assets-and-signatures.json` | Официальные релизные ассеты (URL, размер, SHA-256, сверка с GitHub digest), Authenticode установщиков (статус, издатель, CA, сроки, timestamp), извлечённые из MSI/CAB/ZIP файлы (SHA-256, Authenticode, членство в подписанном каталоге), методы и ограничения проверки. |
| `security-and-sources.json` | Локальное окружение; результаты NVD API и GitHub Security Advisories API; публичные сообщения об уязвимостях и релиз-ноуты; факты из официальной документации с URL; перечень непроверенного (NOT VERIFIED). |

## Как проверялось

1. **Скачивание**: `curl.exe -sSL` официальных ассетов GitHub Releases в `downloads/`. Файлы не открывались и не запускались.
2. **Хэши**: `Get-FileHash -Algorithm SHA256`; для FakerInput, libvirtualhid, HIDMaestro, usbip-win2 и VIIPER совпало с `digest` GitHub Releases API. Для ViGEmBus digest отсутствовал — хэши зафиксированы локально.
3. **Authenticode**: PowerShell 5.1 `Get-AuthenticodeSignature` (статус, `SignerCertificate`, `TimeStamperCertificate`). Для истёкших сертификатов статус остаётся `Valid` за счёт RFC 3161 timestamp; построение `X509Chain` на текущую дату даёт `NotTimeValid` — это ожидаемо и отражено в документе.
4. **MSI без запуска**: OLE-потоки MSI (`_Streams`) читались статическим Python-скриптом (compound file parser) без `msiexec`; извлечённые CAB распаковывались встроенным `expand.exe -F:*`. ZIP HIDMaestro распакован `Expand-Archive`.
5. **Членство в каталоге**: для каждого извлечённого драйверного файла вычислялся image hash через `wintrust.dll` (`CryptCATAdminAcquireContext2`, `CryptCATAdminCalcHashFromFileHandle2`), затем хэш искался в байтах соответствующего `.cat`, подпись которого проверена `Get-AuthenticodeSignature`.
6. **Уязвимости**: NVD API 2.0 (`keywordSearch`) и GitHub REST `/repos/<owner>/<repo>/security-advisories`; дополнительно прочитаны публичные сообщения (Exploit Pack о ViGEmBus, usbip-win2 issue #181, документация libvirtualhid, issues FakerInput).

## Ограничения

- `signtool.exe` отсутствует (Windows SDK не установлен) → `signtool verify /kp /v` **NOT VERIFIED**. Проверка членства в каталоге через CryptCAT API не заменяет полную проверку политики подписи ядра.
- Драйверные файлы внутри `ViGEmBus_1.22.0_x64_x86_arm64.exe` (Advanced Installer bootstrapper) и `USBip-0.9.8.1-x64.exe` (Inno Setup) не извлекались → их подписи **NOT VERIFIED**. Для ViGEmBus статически проверен старый MSI `setup-v1.17.333` (WHQL-подписанные `ViGEmBus.sys` 1.17.333.0 и `ViGEmBus.cat`).
- Драйверы HIDMaestro не поставляются в ZIP готовыми файлами: они встроены в `HIDMaestro.Core.dll` и подписываются локально при `InstallDriver()`; подпись после установки не проверялась.
- В этом окружении только Windows 10 Pro 19045.6456; Windows 11, реальные устройства и игры не проверялись.
- Публичный разбор LPE ViGEmBus и issue usbip-win2 #181 не воспроизводились; эксплойты не скачивались и не запускались.
- Отсутствие записей в NVD/GitHub Advisories не является доказательством отсутствия уязвимостей.

## Исходные данные

- `docs/evidence/RP-00/system-input-probe.json` — read-only probe RP-00 (XInput: 1 физический контроллер; Raw Input: 4 клавиатуры/2 мыши; ViGEmBus/FakerInput не установлены; `BLOCKED_DRIVER_NOT_INSTALLED`).
- Временная папка проверки: `C:\Users\Admin\AppData\Local\Temp\opencode\rp01a-research` (скачанные ассеты, распакованные CAB, промежуточные JSON). Она не входит в поставку проекта.

## RP-01A.1 — HIDMaestro 2.4.2 (добавлено 23.12.2026)

Отчёт этапа: `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md`. Исходники закреплены в `third-party-sources/HIDMaestro/` (commit `17f87c8c9124943d4c3ca96e86848c240f4d2036`, tree `6316416b325a73ff5ad29943694323e47f5bf23a`, 1183 файла, 31 295 287 байт). Драйвер не устанавливался, собранные бинарники не запускались.

| Файл | Содержимое |
|---|---|
| `hidmaestro-source-manifest.json` | Source pin, список всех 1183 файлов с SHA-256, лицензии/зависимости, provenance-риски профилей, список файлов для аудита RP-01A.2, NOT VERIFIED. |
| `hidmaestro-source-SHA256SUMS.txt` | SHA-256 всех файлов pinned-снимка. |
| `hidmaestro-build-evidence.json` | Команды и окружение best-effort сборки upstream (`HMSkipArm64=true`, `HMSkipUsbip=true`), `HMBuildInfo`, встроенные ресурсы, артефакты с хэшами, результат проверки воспроизводимости. |
| `hidmaestro-build-HIDMaestro.Core.deps.json` | Копия deps.json собранной `HIDMaestro.Core.dll` (фиксирует runtimepack `Microsoft.Windows.SDK.NET.Ref/10.0.26100.57`). |

## RP-01A.2 — аудит безопасности и runtime-only форк (добавлено 23.12.2026)

Отчёт этапа: `docs/RP-01A_DRIVER_SAFETY_RU.md`. Статический аудит pinned upstream `17f87c8c...` с `file:line`, runtime-only изменения в `third-party-sources/HIDMaestro/`, read-only probe, allowlist профилей, offline unit-тесты и read-only probe smoke. Драйвер/сертификаты/службы не устанавливались, trust store/реестр не менялись, upstream-бинарники не запускались; сборка и тесты выполнялись в temp-копии, в репозиторий бинарники не копировались.

| Файл | Содержимое |
|---|---|
| `hidmaestro-fork.patch` | Unified diff форка против pinned-снимка (`17f87c8...`): 5 изменённых + 7 добавленных файлов (runtime-only mode, `HMReadOnlyProbe`, allowlist, typed errors, `SetupControllerRuntimeOnly`, csproj/`build_all` флаги, `HMSkipOpenVr`, offline safety tests). 77 864 байт, SHA-256 `8867f9999ff50e0fe62a841e264faaa37bfaeae88e7712b548e01e68abf15a5e`. |
| `hidmaestro-safety-evidence.json` | Source delta, фактические команды/env сборки и тестов, артефакты и SHA-256, 10 встроенных ресурсов (3 профиля + `xusb-companion` + 5 native x64 + notice; 0 OpenVR/USBIP/ARM64), `HMBuildInfo`, 17/17 unit-тестов, read-only probe smoke (снимок до/после идентичен, `GameInputSvc=Stopped|Manual`), NOT RUN/BLOCKED. |

Краткие факты проверки:
- сборка `HMSkipArm64=true HMSkipUsbip=true HMSkipOpenVr=true HMRuntimeProfileAllowlist=true` — exit 0, 0 warnings / 0 errors; `HMBuildInfo`: `DriverArchitectures=X64`, `UsbipArchitectures=`, `HasOpenVrDriver=False`, `IsComplete=False`;
- `HIDMaestro.SafetyTests`: 17 PASS / 0 FAIL (runtime-only ctor без prewarm/claim/staging/service; `CreateController` при отсутствии/недоверии/несовместимости драйвера → typed `HMDriverStatusException` до lease/Setup/claim/registry; `InstallDriver` в runtime-only запрещён; non-allowlisted профиль отклоняется; `LoadProfilesFromDirectory` отключён);
- read-only probe `--probe`: `Status=NEEDS_INSTALL`, `DriverInstalled=False`, `SignatureStatus=NotSigned`, `AllowedProfiles=xbox-360-wired,keychron-q6,logitech-g502-hero`; снимок машины до/после идентичен;
- открытые блокеры: production signing (`BLOCKED`), VM POC HM02–HM15/A-тесты (`NOT RUN/BLOCKED`, нужно согласие владельца на одноразовую ВМ), юридическое решение по 3 профилям + `xusb-companion` и `Microsoft.Windows.SDK.NET.Ref` (`NOT VERIFIED`), недетерминированная сборка (унаследовано `FAIL`).

## RP-01A.3 — изолированный POC-harness HIDMaestro (добавлено 23.12.2026)

Отчёт этапа: `docs/RP-01A_POC_RU.md`. Изолированный C# harness в `native/virtual-input/hidmaestro-poc/` (консоль x64 .NET 10, project reference на форк, не Electron, без LINK Gamepad SDK): `probe`, `snapshot`, `observe`, `selftest` (16 тестов), `watch` (read-only наблюдатель для ВМ), `poc` (только для будущей одноразовой ВМ; на этом ПК — типизированные отказы `NOT_APPROVED`/`NEEDS_INSTALL` до `HMContext`). Драйвер/сертификаты/пакеты/службы не устанавливались, trust store/реестр/`GameInputSvc` не менялись; сборка и артефакты — только в temp (`hidmaestro-poc-build`, `hidmaestro-poc-out`).

| Файл | Содержимое |
|---|---|
| `hidmaestro-poc-evidence.json` | Окружение и git HEAD, исходники harness с SHA-256, сборка (temp staging, флаги, exit codes, артефакты, логи), фактические выводы `probe`, `snapshot`, `observe`, `selftest` (16/16 PASS), четыре отказа `poc` (exit 2/2/2/3, `hmContextCreated=false`), `watch` 2s, снимок до/после (идентичен), точные API/ID из форка, дизайн VM-сценария `poc`, NOT RUN/BLOCKED HM01–HM15 и A01–A17, блокеры, следующий шаг. |

Краткие факты проверки (L0/read-only, Windows 10 Pro 22H2 19045.6456 x64, non-elevated):
- сборка harness: exit 0, 0 warnings / 0 errors; `HIDMaestro.Core.dll` 3 259 904 байт (`0edc0eee…`), `CraftCodeLink.HIDMaestro.Poc.dll` 81 920 байт (`d667efe1…`), `…Poc.exe` 162 816 байт (`07a88900…`); артефакты не коммитились;
- `probe`: `Status=NEEDS_INSTALL`, `Backend=Umdf2`, `SdkVersion=2.4.2.0`, `Architecture=X64`, `DriverInstalled=false`, `SignatureStatus=NotSigned`, `NeedsInstall=true`, `Elevated=false`, allowlist `xbox-360-wired, keychron-q6, logitech-g502-hero`, capabilities gamepad/keyboard/mouse=true;
- `snapshot` до/после всех запусков идентичен (оба SHA-256 `cf8fcb2f1553143bd5d40df4ff8b66ca6b6c3357895380f17d479441b44f7b62`): `%ProgramFiles%\HIDMaestro`/`%ProgramData%\HIDMaestro`/`%TEMP%\HIDMaestro` отсутствуют, ключей `HKLM/HKCU\SOFTWARE\HIDMaestro*` нет, DriverStore `hidmaestro*` пуст, сертификатов `CN=HIDMaestroTestCert` нет (0/0/0), `GameInputSvc=Stopped|Manual` (не изменена), `ViGEmBus/FakerInput/usbip2_ude/libvirtualhid` не установлены, процессов `hmswd/HIDMaestro*` нет;
- `observe`: XInput index 0 connected/subtype 1 (индексы 1–3 — нет); Raw Input 14 устройств (4 keyboard, 2 mouse, 1 gamepad HID `VID_046D&PID_C21D`, 6 otherHid, 1 unknown), без путей; PnP present 222, совпадений `HIDMAESTRO`/`VID_045E&PID_028E`/`VID_3434&PID_0160`/`VID_046D&PID_C08B` — 0;
- `selftest`: `SUMMARY passed=16 failed=0 skipped=0 total=16` (allowlist, runtime-only профили/гейты, USB/IP отказ, create-гейт без драйвера, запрет install, нормализация/диапазоны gamepad/keyboard/mouse, pure `StandardAxes`, neutral-снимки/идемпотентность, `identityKey`, POC-гейт);
- `poc` на хосте: без гейтов/только флаг/только env → `NOT_APPROVED` (exit 2); флаг+`HM_POC_VM=1` без драйвера → `NEEDS_INSTALL` (exit 3); `HMContext` не создавался, устройств нет, изменений машины нет;
- `watch --seconds 2`: `rawInput.registered=true`, 0 событий ввода, XInput index 0 observed; только счётчики (без кодов/координат);
- **NOT RUN/BLOCKED:** реальный `poc` (создание pad/keyboard/mouse, `SubmitState`/`SubmitKeyboard`/`SubmitMouse`, neutral, identity) и драйверные/реальные HM01–HM15, A01–A17 (кроме статики/read-only) — до одноразовой ВМ (Win10 22H2 x64 + Win11 x64) с явным согласием владельца на trust-store change/driver install/snapshot; production signing (A04) — `BLOCKED`; юр. вопросы профилей/runtimepack — `NOT VERIFIED`; байтовая воспроизводимость (A17) — `FAIL` (унаследовано).

## RP-01A.4 — explicit-installer и POC в L1 (добавлено 24.12.2026)

Отчёт этапа: `docs/RP-01A_VM_POC_RU.md`. В одноразовой ВМ **L1** (Windows 10 Pro 22H2 19045.2965, QEMU 11.2 WHPX, снапшот `clean-os`) выполнен реальный explicit-install (`HMRuntimeMode.ExplicitInstall` + `InstallDriverExplicit`, отдельный компонент `native/virtual-input/hidmaestro-installer/`) и POC (`native/virtual-input/hidmaestro-poc/`: `poc`, новые режимы `hold`/`capacity`/`stress`/`cycle`). Хост не изменялся; L2 не использовалась.

| Файл | Содержимое |
|---|---|
| `vm-l1/install.json` | Вывод установщика в L1: `status=PASS`, `installOutcome=Installed`, `probeBefore=NEEDS_INSTALL` → `probeAfter=READY/Trusted/2.4.2.2005`, шаги, снимки до/после, diff (11 разрешённых записей), `deviations.gameInputSvc.changed=false` (`GameInputSvc` на L1 отсутствует). |
| `vm-l1/install-inventory.json` | `pnputil /enum-drivers` (2 пакета `hidmaestro.inf`/`hidmaestro_xusb.inf`, 2.4.2.2005, signer `HIDMaestroTestCert`), 10 файлов staging (package-файлы/`.cat` — `Valid`), 3 сертификата (`My/Root/TrustedPublisher`, thumbprint `582C…`, hasPrivateKey), реестр `HKLM\SOFTWARE\HIDMaestro`, DriverStore. |
| `vm-l1/poc-vm.json` | `poc`: `status=PASS`, 30/30 шагов, pad/keyboard/mouse на transport index 0/1/2, observer XInput 0→1→0, PnP xbox360 0→2→0. |
| `vm-l1/hold.json`, `session1-observe-while-hold.json`, `session1-observe-after-hold.json` | `hold` 22 с; наблюдение из интерактивной сессии 1: Raw Input 5 устройств (2 keyboard, 2 mouse, gamepad `045E:028E`), после dispose — 2; PnP `hidmaestro=1, xbox360=2` → 0. |
| `vm-l1/stress.json`, `session1-watch.json` | `stress`: 100 итераций, 1100/1100 `Submit*`, 0 ошибок; session-1 `watch`: 200 keyboard events (100 down/100 up), 400 mouse button, 200 wheel, 196 move; XInput slot 0 connect/disconnect. |
| `vm-l1/capacity.json` | 5 подписок: transport 0..4, XInput connected 1,2,3,4,4 (потолок 4), PnP xbox360 2,4,6,8,10, после dispose 0/0. |
| `vm-l1/cycle-pad-50.json`, `cycle-keyboard-10.json`, `cycle-mouse-10.json` | 50 + 10 + 10 циклов create/neutral/dispose, 0 ошибок, `identityStable=true`, PnP/XInput чисты. |
| `vm-l1/observe-after-kill.json`, `observe-late-after-kill.json`, `poc-after-crash-reclaim.json` | **FINDING (A10):** после `Stop-Process -Force` устройство остаётся (XInput connected, PnP 1/2) до следующего create с тем же `identityKey`, который переиспользует index 0/1/2 и вычищает. |
| `vm-l1/probe-after-reboot.json`, `poc-after-reboot.json`, `reinstall-idempotent.json`, `probe-offline.json`, `poc-offline.json` | После ребута: READY/Trusted, `poc` 30/30; повторная установка `AlreadyCurrent` (diff 0); офлайн (без default route): READY + `poc` PASS 10 с. |
| `vm-l1/probe-after-rollback.json`, `snapshot-after-rollback.json` | Откат на `clean-os`: NEEDS_INSTALL/NotSigned, сертификаты 0/0/0, DriverStore 0; снимок побайтно равен `snapshot-before.json` (`78e54256…`); `after-poc-install` снапшот сохранён. |
| `vm-l1/vm-l1-summary.json` | Машиночитаемая сводка результатов и вердиктов HM01–HM15 / A01–A17. |
| `vm-l1/steps/*`, `vm-l1/build-info.json`, `vm-l1/host-state-check-after-poc.json` | Скрипты шагов прогона, артефакты temp-сборки (SHA-256), read-only проверка хоста после прогона (следов HIDMaestro нет, `GameInputSvc=Stopped|Manual`, QEMU не запущен). |

Краткие вердикты L1: **PASS** — explicit-installer, `poc` (30/30), HM01, HM02, HM03 (тестовый пакет), HM04, HM05, HM08, HM13, HM15, A03, A16; **PARTIAL** — HM06, HM07, HM10, A01, A05/A06 (harness/API-level без визуальной/побайтовой проверки), A08, A09, A10 (finding: ghost-устройство после force-kill); **NOT TESTED** — HM09, HM11, HM12, HM14, A02 (L2), A07, A11–A15; **BLOCKED** — A04 (production signing); **FAIL** — A17 (унаследовано). L2 (Win11 LTSC 2024) не использовалась. VM-PASS не равен production gate.
