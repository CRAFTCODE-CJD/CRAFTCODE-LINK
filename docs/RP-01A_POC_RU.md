# RP-01A.3 — изолированный POC-harness HIDMaestro 2.4.2 (L0 / read-only)

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-01A.3 (изолированный POC-harness; без Electron, без LINK Gamepad SDK; драйвер не установлен)  
**Дата:** 23.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 22H2 10.0.19045.6456 x64, процесс **не elevated**  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Fork-снимок:** `third-party-sources/HIDMaestro/` (pin upstream `hifihedgehog/HIDMaestro` tag `v2.4.2`, commit `17f87c8c9124943d4c3ca96e86848c240f4d2036`; в этом этапе форк **не изменялся**)  
**Решение владельца:** единственный backend — HIDMaestro 2.4.2 (MIT); альтернативы не рассматривались и не подключались.  
**Связанные документы:** `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md` (RP-01A.1), `docs/RP-01A_DRIVER_SAFETY_RU.md` (RP-01A.2), `docs/evidence/RP-01A/*`, `docs/RP-00_DIAGNOSTICS_REPORT_RU.md`; runbook/QA/решения — handoff 09–13. Предыдущие документы не переписывались.

> Драйвер не устанавливался; `HMContext` в read-only режимах не создаётся, а в `selftest` используется только настоящий `HMContext(HMBackend.Umdf2)` в **RuntimeOnly** (конструктор без prewarm/claim/служб; `CreateController` без установленного драйвера отказывает типизированно до lease/registry/PnP). Реальный `poc`-сценарий (создание устройств и `Submit*`) **не выполнялся** на этом ПК — только проверены его отказы (`NOT_APPROVED` / `NEEDS_INSTALL`) до создания `HMContext`.

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Изолированный harness в `native/virtual-input/hidmaestro-poc/` (C# console, x64, .NET 10, project reference на форк, не Electron, без LINK SDK) | **PASS** | 11 файлов исходников/скриптов; `bin/obj/build` в репозитории не создавались |
| Сборка в temp- staging (портативный .NET SDK 10.0.405 + WDK NuGet, `HMSkipArm64/Usbip/OpenVr=true`, `HMRuntimeProfileAllowlist=true`) | **PASS** | `build.ps1`: native exit 0; harness exit 0, **0 warnings / 0 errors**; артефакты только в temp `hidmaestro-poc-out` |
| `probe` (read-only `HMReadOnlyProbe.GetInfo()` без `HMContext`) | **PASS** | `status=NEEDS_INSTALL`, `backend=Umdf2`, `sdkVersion=2.4.2.0`, `architecture=X64`, `driverInstalled=false`, `signatureStatus=NotSigned`, `needsInstall=true`, `elevated=false`; allowlist из 3 ID; capabilities gamepad/keyboard/mouse = true |
| Read-only снимок до/после | **PASS** | `snapshot-before.json` и `snapshot-after.json` побайтно идентичны (SHA-256 `cf8fcb2f1553143bd5d40df4ff8b66ca6b6c3357895380f17d479441b44f7b62`); ничего не установлено и не изменено |
| `observe` (read-only XInput 0–3, Raw Input enumeration, PnP, snapshot) | **PASS** | XInput: index 0 connected, subtype 1; индексы 1–3 — нет. Raw Input: 14 устройств (4 keyboard, 2 mouse, 1 gamepad, 6 otherHid, 1 unknown). PnP: 222 present, совпадений `HIDMAESTRO`/`VID_045E&PID_028E`/`VID_3434&PID_0160`/`VID_046D&PID_C08B` — 0 |
| `selftest` (16 offline/no-driver тестов) | **PASS** | `SUMMARY passed=16 failed=0 skipped=0 total=16`, exit 0 (список §4.5) |
| Гейты `poc` на текущем ПК | **PASS** | без флага/env — `NOT_APPROVED` (exit 2); только флаг — `NOT_APPROVED`; только env — `NOT_APPROVED`; флаг+env без драйвера — `NEEDS_INSTALL` (exit 3); во всех случаях `hmContextCreated=false`, `deviceCreated=false`, `machineChanges=none` |
| `watch --seconds 2` (read-only наблюдатель для ВМ) | **PASS (smoke)** | `rawInput.registered=true`; 0 событий ввода за 2 с; XInput index 0 `connectedObserved=true`; только счётчики, без кодов/координат |
| Реальный `poc` (создание pad/keyboard/mouse, `SubmitState/SubmitKeyboard/SubmitMouse`, neutral, identity) | **NOT RUN / BLOCKED** | Код готов и собирается; исполняется только в явно согласованной одноразовой ВМ; на этом ПК отказ до `HMContext` |
| HM01–HM15, A01–A17 (кроме статики/read-only) | **NOT RUN / BLOCKED** | Нужны согласие владельца на одноразовую ВМ (Win10 22H2 x64 19045 + Win11 x64), установку драйвера/self-signed тест-сертификата, изменение trust store и snapshot до/после (§6) |
| Production signing (A04) | **BLOCKED** (унаследовано) | Сборка неподписана; бесплатный доверенный маршрут не подтверждён; self-signed `CN=HIDMaestroTestCert` недопустим для пользователей |
| Юридический статус 3 профилей + `xusb-companion` и `Microsoft.Windows.SDK.NET.Ref`/`WinRT.Runtime` | **NOT VERIFIED** (унаследовано) | См. RP-01A.1 §3.2/§7, RP-01A.2 §6.4 |

**Соблюдение ограничений:** процесс не elevated; драйверы, сертификаты, пакеты, службы не устанавливались; trust store, реестр, `GameInputSvc`, Test Signing, Secure Boot, Memory Integrity, Defender, UAC, системный PATH не изменялись; `HMUninstall`/`RemoveAllVirtualControllers`/`InstallDriver`/`SubmitRawReport` не вызывались; `src/` Electron, `package.json`, `package-lock.json`, `node_modules` не изменялись; commit/push/публикации не выполнялись; фоновые процессы (`VBCSCompiler`/`MSBuild`/`dotnet`/`hmswd`) не оставлены; все артефакты сборки — в temp.

---

## 1. Изменённые и созданные файлы

| Путь | Что |
|---|---|
| `native/virtual-input/hidmaestro-poc/CraftCodeLink.HIDMaestro.Poc.csproj` | Консольный проект `net10.0-windows10.0.26100.0`, `PlatformTarget=x64`; `ProjectReference` на `..\..\..\third-party-sources\HIDMaestro\sdk\HIDMaestro.Core\HIDMaestro.Core.csproj` (свойство `HIDMaestroCoreProject`) |
| `native/virtual-input/hidmaestro-poc/Program.cs` | CLI: `probe`, `snapshot`, `observe`, `selftest`, `watch`, `poc`; JSON-вывод; коды выхода |
| `native/virtual-input/hidmaestro-poc/HostFacts.cs` | Read-only P/Invoke: XInput (`xinput1_4.dll`), Raw Input enumeration (`GetRawInputDeviceList`/`RIDI_DEVICEINFO`), PnP (`CM_Get_Device_ID_ListW`), SCM-запрос служб, снимок путей/реестра/сертификатов/DriverStore/процессов |
| `native/virtual-input/hidmaestro-poc/ObserverWatch.cs` | Read-only наблюдатель: счётчики Raw Input событий (keyboard/mouse/hid) и изменений XInput по индексам 0–3; без кодов клавиш, координат, сырых отчётов и путей |
| `native/virtual-input/hidmaestro-poc/SyntheticInput.cs` | Синтетические test-fixture структуры, нормализация/диапазоны, neutral-снимки, нормализация `identityKey` |
| `native/virtual-input/hidmaestro-poc/SafetyTests.cs` | 16 offline/read-only self-тестов |
| `native/virtual-input/hidmaestro-poc/PocGate.cs` | Гейты ВМ: `--vm-poc-approved` + env `HM_POC_VM=1` |
| `native/virtual-input/hidmaestro-poc/PocScenario.cs` | Сценарий `poc` для будущей одноразовой ВМ (не исполнялся; отказы до `HMContext` проверены) |
| `native/virtual-input/hidmaestro-poc/build.ps1` | Temp-staging (копия форка + harness) → `scripts\build_all.cmd` → `dotnet build` в temp `-OutDir`; пишет `build-info.json`, не оставляет компиляторных серверов |
| `native/virtual-input/hidmaestro-poc/run.ps1` | Запуск собранного harness через портативный `dotnet` из temp `-OutDir` |
| `native/virtual-input/hidmaestro-poc/README_RU.md` | Краткое описание harness, команд, кодов выхода и ограничений |
| `docs/RP-01A_POC_RU.md` | Этот отчёт |
| `docs/evidence/RP-01A/hidmaestro-poc-evidence.json` | Машиночитаемые свидетельства: окружение, команды, результаты `probe`/`observe`/`selftest`/`poc`-отказов/`watch`, снимок до/после, артефакты сборки (SHA-256), NOT RUN HM01–HM15/A01–A17, блокеры (49 605 байт, SHA-256 `314c93e6ca890931cd6022ef07918e0a3854551444934ab938b15753e561b818`) |
| `docs/evidence/RP-01A/README_RU.md` | Добавлен раздел RP-01A.3 (прежнее содержимое сохранено) |

**Не изменялись:** `third-party-sources/HIDMaestro/` (форк RP-01A.2 без изменений), `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md`, `docs/RP-01A_DRIVER_SAFETY_RU.md`, `docs/RP-00_*`, `docs/evidence/RP-01A/hidmaestro-fork.patch`, `hidmaestro-safety-evidence.json` и прочие прежние evidence, `src/`, `package.json`, `package-lock.json`, `node_modules`. Артефакты сборки и логи — только в `C:\Users\Admin\AppData\Local\Temp\opencode\` (`hidmaestro-poc-build`, `hidmaestro-poc-out`, `rp01a3-logs`); в репозиторий не копировались.

---

## 2. Scope и разделение доказательств

- **L0 / read-only (выполнено на текущем ПК):** сборка harness в temp; `probe`; `snapshot` до/после; `observe`; `selftest`; проверка отказов `poc`; 2-секундный smoke `watch`.
- **L1/L2 / runtime (НЕ выполнялось):** установка драйвера/тест-сертификата в одноразовой ВМ, создание виртуальных устройств, реальные `Submit*`, перечисление устройств в ОС, HM01–HM15 и A01–A17 — `NOT RUN/BLOCKED` до отдельного согласия владельца.
- Изолированность: harness — самостоятельный процесс, не подключён к Electron, не использует LINK Gamepad SDK и старый `native/play`; renderer/UI/основное приложение не затронуты.

---

## 3. Что реализовано

### 3.1 Проект и сборка

- `CraftCodeLink.HIDMaestro.Poc.csproj`: `OutputType=Exe`, `TargetFramework=net10.0-windows10.0.26100.0`, `PlatformTarget=x64`, `Nullable=enable`, `InvariantGlobalization=true`, `ProjectReference` на `HIDMaestro.Core.csproj` (по умолчанию — путь в layout репозитория; сборка идёт только в temp-копии).
- `build.ps1` (по умолчанию):
  1. Копирует `third-party-sources/HIDMaestro` → `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-poc-build\third-party-sources\HIDMaestro` и `native/virtual-input/hidmaestro-poc` → `...\native\virtual-input\hidmaestro-poc` (зеркало layout, project reference разрешается в temp-копию; `bin/obj` из репозитория исключаются).
  2. Задаёт **только для дочерних процессов**: `HMSkipArm64=true`, `HMSkipUsbip=true`, `HMSkipOpenVr=true`, `HMRuntimeProfileAllowlist=true`, `HM_WDK_ROOT=<temp WDK>`, `HM_STAMP_TIME=2026-12-23T20:05`, `DOTNET_ROOT=<temp dotnet10>`, `DOTNET_CLI_HOME`, `NUGET_PACKAGES`, `DOTNET_CLI_TELEMETRY_OPTOUT=1`, `DOTNET_NOLOGO=1`, `UseSharedCompilation=false`, `MSBUILDDISABLENODEREUSE=1`, `DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER=1`.
  3. `cmd.exe /c scripts\build_all.cmd` в temp-копии форка (x64 native payload + `HIDMaestro.Core.dll` с 10 встроенными ресурсами: 5 native x64, 1 notice, 3 allowlist-профиля, 1 `xusb-companion`; 0 OpenVR/USBIP/ARM64).
  4. `dotnet build CraftCodeLink.HIDMaestro.Poc.csproj -c Release -o <temp-out> --nologo -v minimal -p:UseSharedCompilation=false`.
  5. `-SkipNative` переиспользует уже собранный staged payload (только для итераций).
- Выход: `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-poc-out\` (exe/dll/deps/runtimeconfig/pdb + `HIDMaestro.Core.dll` + `Microsoft.Windows.SDK.NET.dll` + `WinRT.Runtime.dll`; ~30 МБ, в репозиторий не входят). `build-info.json` фиксирует флаги, exit codes, SHA-256 артефактов.
- `VBCSCompiler`/MSBuild-серверы не остаются: на финальной сборке `leftoverCompilerProcessesStopped=[]`, проверка процессов пуста.

### 3.2 Режимы harness

| Режим | Что делает | `HMContext`? | Изменения машины |
|---|---|---|---|
| `probe` | `HMReadOnlyProbe.GetInfo()` → JSON: backend, sdkVersion, architecture, status, driverInstalled/installed/embedded/outdated, signatureStatus, testCertificateInTrustedStores, canInstallDriver, needsInstall, elevated, build flags, allowlist, capabilities, reason | нет | нет |
| `snapshot` | Снимок: `%ProgramFiles%\HIDMaestro`, `%ProgramData%\HIDMaestro`, `%TEMP%\HIDMaestro`; ключи `HKLM\SOFTWARE\HIDMaestro*` и `HKCU\SOFTWARE\HIDMaestro*`; сертификаты `CN=HIDMaestroTestCert` в `LocalMachine` My/Root/TrustedPublisher; `DriverStore\FileRepository\hidmaestro*`; службы `ViGEmBus/FakerInput/GameInputSvc/HIDMaestro/hidmaestro/usbip2_ude/libvirtualhid/WUDFRd` (state+start type), `GameInputSvc\Start`; процессы `hmswd`/`HIDMaestro*`; OS build/elevation | нет | нет |
| `observe` | `XInputGetState`/`XInputGetCapabilities` по индексам 0–3 (в JSON только `index`, `connected`, `subtype` — без сырых значений); `GetRawInputDeviceList` + `RIDI_DEVICEINFO` (тип/usagePage/usage/VID/PID, без имён путей; для HID агрегируются kind: keyboard/mouse/gamepad/joystick/multiAxis/otherHid); PnP через `CM_Get_Device_ID_ListW(PRESENT)` — только общее число и счётчики совпадений `HIDMAESTRO`, `VID_045E&PID_028E`, `VID_3434&PID_0160`, `VID_046D&PID_C08B` (сырые instance ID не печатаются); плюс `snapshot` | нет | нет |
| `selftest` | 16 тестов: allowlist, probe-capabilities, runtime-only контекст/профили/каталог, USB/IP отказ, create-гейт без драйвера, запрет install, dispose, нормализация/диапазоны gamepad/keyboard/mouse, pure `StandardAxes`, neutral-снимки и идемпотентность, `identityKey`, POC-гейт | да, только runtime-only (`HMContext(HMBackend.Umdf2)`), без создания устройств | нет (см. §4.5) |
| `watch [--seconds N]` | Read-only наблюдатель: hidden message-only окно, `RegisterRawInputDevices(RIDEV_INPUTSINK)` для keyboard/mouse; счётчики keyDown/keyUp, mouse buttons/wheel/move, HID; опрос XInput каждые 25 мс — счётчики `connectionChanges/buttonChanges/axisChanges/neutralSamples` по индексам 0–3. Выводятся только счётчики/булевы; значения, коды клавиш и координаты не логируются | нет | нет (регистрирует Raw Input только для своего процесса) |
| `poc --vm-poc-approved` | Гейты (§3.4); при прохождении — сценарий в одноразовой ВМ | только после всех гейтов | только в ВМ, с согласием |

Коды выхода: `0` — успех; `1` — FAIL в `selftest`; `2` — `NOT_APPROVED`; `3` — `NEEDS_INSTALL`/`INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID`/`PROBE_FAILED`; `4` — `NOT_ELEVATED`; `5` — FAIL сценария `poc`; `64` — неверный режим.

### 3.3 Точные сигнатуры и ID из форка (не выдумывались)

| Элемент | Фактическая сигнатура / значение | Источник (форк) |
|---|---|---|
| Read-only probe | `public static HMProbeResult HMReadOnlyProbe.GetInfo()`; `HMProbeResult`: `Backend, SdkVersion, Architecture, ArchitectureSupported, DriverInstalled, InstalledDriverVersion, EmbeddedDriverVersion, DriverOutdated, SignatureStatus, TestCertificateInTrustedStores, CanInstallDriver, Elevated, Status, StatusCode, NeedsInstall, HasUmdf2Driver, HasUsbipTransport, HasOpenVrDriver, AllowedProfiles, GamepadSupported, KeyboardSupported, MouseSupported, Reason` | `sdk/HIDMaestro.Core/HMReadOnlyProbe.cs:33,150` |
| Режим | `enum HMRuntimeMode { RuntimeOnly = 0, ExplicitInstall = 1 }`; `HMContextOptions { Backend = Auto, Mode = RuntimeOnly }` | `HMRuntimeMode.cs:26-46` |
| Контекст | `public HMContext(HMBackend backend)`; `public HMBackend ResolveBackend(HMProfile profile, HMBackend backend = HMBackend.Auto)`; `public HMProfile? GetProfile(string id)`; `public int LoadDefaultProfiles()`; `public HMController CreateController(HMProfile profile, string? identityKey, HMBackend backend)`; `public void InstallDriver()`; `public HMDriverInstallOutcome InstallDriverExplicit(HMInstallRequest request)`; `public void Dispose()` | `HMContext.cs:98,210,374,395,632,698,875,1484` |
| Контроллер | `public int TransportIndex`; `public string IdentityKey { get; }`; `public HMProfile Profile { get; }`; `public HMBackend Backend`; `public void SubmitState(in HMGamepadState state)`; `public void SubmitMouse(in HMMouseState state)`; `public void SubmitKeyboard(HMKeyModifiers modifiers, ReadOnlySpan<HMKey> keys)`; `public void Dispose()` | `HMController.cs:59,90,91,198,1086,1873,1897,2747` |
| Allowlist | `HMProfileAllowlist.AllowedProfileIds` = `["xbox-360-wired", "keychron-q6", "logitech-g502-hero"]`; `IsAllowed(string?)` (ordinal, case-insensitive) | `HMProfileAllowlist.cs:21-46` |
| Ошибки/гейты | `HMDriverStatusException` (`Status: Ready/NeedsInstall/Incompatible/DriverSignatureInvalid`, `Backend`, `Detail`, `StatusCode`); `HMInstallNotAllowedException`; `HMProfileNotAllowedException`; `HMInstallRequest { Backend = Umdf2, ExplicitUserConsent = false, ConsentReference }` | `HMDriverStatusException.cs:6-90` |
| Gamepad pure helper | `HMGamepadStateHelpers.StandardAxes(HMProfile profile, float leftStickX = 0.5f, float leftStickY = 0.5f, float rightStickX = 0.5f, float rightStickY = 0.5f, float leftTrigger = 0.0f, float rightTrigger = 0.0f)` → `Dictionary<HMAxis,float>` | `HMGamepadState.cs:22,288,357,412,485` |
| Keyboard/mouse types | `HMMouseState { HMMouseButtons Buttons; int X, Y, Wheel, Pan; }`; `HMKeyModifiers` (8 бит: Left/Right Control/Shift/Alt/Gui); `HMKey` (HID usage page 0x07, `(HMKey)0xNN`); `HMMouseButtons` (Left/Right/Middle/Back/Forward + Button6..16) | `HMKeyboardMouse.cs:13-120` |

**Профили (из `profiles/*.json` и `HMRuntimeProfileAllowlist`):**

| ID | Тип | Факты |
|---|---|---|
| `xbox-360-wired` | gamepad, `xinput.via=xusbCompanion` | стики `X/Y` и `Rx/Ry`, триггеры `Vx`/`Vy`, hat 8 направлений, кнопки A/B/X/Y, LB/RB, Back/Start, L3/R3, Guide; `ButtonMap`/`layout` из профиля |
| `keychron-q6` | keyboard (USB) | дескриптор: 8 бит модификаторов + 1 reserved + массив из **6 клавиш** (report 64-байтового интерфейса). Это 6-key rollover, **не NKRO** |
| `logitech-g502-hero` | mouse (relative, USB) | в дескрипторе 16 кнопок; harness-контракт сужает до 5 стандартных (Left/Right/Middle/Back/Forward). `X/Y` — 16-бит relative `[-32767..32767]`, `Wheel` — 8-бит `[-127..127]`. Поля AC Pan в дескрипторе **нет**: ограниченный `Pan` передаётся, но SDK его для этого профиля игнорирует |

`HMController.SubmitRawReport`/`SubmitRawExtendedReport`/`SubmitConsumer`/`SubmitTouch`/`SubmitPen` в форке существуют, но harness их **не вызывает** (0 упоминаний в исходниках harness; см. `harness.sourceAuditForbiddenCalls` в evidence). Произвольные дескрипторы не принимаются: набор профилей ограничен allowlist, параметры `Submit*` — типизированные структуры.

**Нормализация/диапазоны harness (pure, до вызова SDK):**

| Структура | Правила |
|---|---|
| Sticks (signed) | `NormalizeStick`: clamp `[0.0, 1.0]`, центр `0.5`; `NaN`/`±Inf` → fail-safe `0.5` |
| Triggers (unsigned) | `NormalizeTrigger`: clamp `[0.0, 1.0]`, отпущено `0.0`; `NaN`/`±Inf` → fail-safe `0.0` |
| Hat | только `HMHat.None..NorthWest` (0..8); иное → `None` |
| Gamepad buttons | маска только известных битов `HMButton` (A..RightTriggerClick); неизвестные биты (например, 25, 31) отбрасываются |
| Keyboard | модификаторы — 8 бит `HMKeyModifiers`; ключи: `None` отбрасывается, дубликаты удаляются с сохранением порядка, не более 6 (ёмкость отчёта `keychron-q6`) |
| Mouse | кнопки — только 5 стандартных битов (остальные, включая `Button6..16`/бит 15, отбрасываются); `X/Y` clamp `[-32767, 32767]`; `Wheel/Pan` clamp `[-127, 127]` |
| `identityKey` | `Normalize`: пустой/`null`/пробелы → `index:<transportIndex>`; канонический `index:<N>` сохраняется; неканонический `index:007`/`index:-1` остаётся именованным ключом; trim; `IsSafe`: длина 1..64 после trim, без control-символов; неканонический префикс `index:` отклоняется. Соответствует правилам `Internal/DeviceIdentity.cs` (`DefaultKey`, `TryParseDefaultKey`) |

### 3.4 Сценарий `poc` для будущей одноразовой ВМ (код готов, не выполнялся)

Порядок гейтов в `PocScenario.Run` (каждый отказ — типизированный JSON, **до** `new HMContext`):

1. `--vm-poc-approved` **и** env `HM_POC_VM=1` (ровно `1`); иначе `NOT_APPROVED`, exit 2 — без probe и без `HMContext`.
2. `HMReadOnlyProbe.GetInfo()` (read-only): `!DriverInstalled || Status == NeedsInstall` → `NEEDS_INSTALL`, exit 3; `Incompatible` / backend не Umdf2 / не x64 / есть USB/IP → `INCOMPATIBLE`, exit 3; `DriverSignatureInvalid` или `SignatureStatus != Trusted` → `DRIVER_SIGNATURE_INVALID`, exit 3; иное ≠ Ready → код статуса, exit 3.
3. `!info.Elevated` → `NOT_ELEVATED`, exit 4 (создание HID-устройства в Windows требует SeLoadDriverPrivilege).
4. Только после этого:
   - один `new HMContext(HMBackend.Umdf2)` (RuntimeOnly по умолчанию) → проверить `IsRuntimeOnly`, `Mode == RuntimeOnly`, `Backend == Umdf2`;
   - `LoadDefaultProfiles()` == 3; `GetProfile("xbox-360-wired" | "keychron-q6" | "logitech-g502-hero")`;
   - `ResolveBackend(profile, HMBackend.Umdf2)` == `Umdf2` для всех трёх;
   - `CreateController(pad, "link-poc-pad", HMBackend.Umdf2)`, `CreateController(kbd, "link-poc-kbd", ...)`, `CreateController(mouse, "link-poc-mouse", ...)`: проверить `.Backend == Umdf2`, `.IdentityKey == key`, залогировать `.TransportIndex` (без сырых путей);
   - observer (read-only): XInput индексы 0–3, PnP-счётчики, Raw Input counts — до/во время/после;
   - **gamepad**: `SubmitState` синтетические A/B/X/Y по одной и вместе, LB/RB, стики (0.0/0.5/1.0 для left/right), триггеры (1.0/0.0/0.5), 8 направлений D-pad + None, короткое нажатие A 120 мс → отпускание (тайминг — синтетический test fixture), neutral;
   - **keyboard**: `SubmitKeyboard` одна клавиша, Shift+2 клавиши, Ctrl+Alt+клавиша, 6 клавиш+Shift (rollover-ёмкость), neutral (пустой массив, `HMKeyModifiers.None`);
   - **mouse**: `SubmitMouse` 5 кнопок по одной/вместе, `Wheel` +1/−1, `Pan` +1/−1 (для `logitech-g502-hero` игнорируется SDK — зафиксировано), relative X/Y положительные/отрицательные и комбинированно, neutral;
   - повторный neutral (2–3 раза) для всех трёх — без исключений; `IdentityKey`/`Backend` не изменились;
   - `Dispose()` контроллеров; повторный `CreateController(padProfile, "link-poc-pad", Umdf2)` → тот же `IdentityKey` и `Backend`, neutral принят, `Dispose()`;
   - `ctx.Dispose()`; observer после;
   - вывод — JSON (`status: PASS/FAIL`, `steps[]`, `observer{baseline,during,afterDispose}`, `fixture: synthetic-test-fixture`, `keyCodesOrCoordinatesLogged: false`, `rawReportOrDescriptorSubmitted: false`).
   - Никаких `SubmitRawReport`, произвольных дескрипторов, сырых клавиш/координат в логах; значения в шагах не печатаются (только имена шагов/счётчики).

---

## 4. Фактические команды и результаты (23.12.2026)

### 4.1 Сборка (temp)

```powershell
cd native\virtual-input\hidmaestro-poc
powershell -NoProfile -ExecutionPolicy Bypass -File .\build.ps1
```

- Окружение: портативный .NET SDK **10.0.405** (runtime 10.0.16) в `C:\Users\Admin\AppData\Local\Temp\opencode\dotnet10`; WDK NuGet `Microsoft.Windows.WDK.x64 10.0.26100.6584` в temp; NuGet cache `...\nuget-packages`. Установок в систему не было.
- Флаги форка: `HMSkipArm64=true`, `HMSkipUsbip=true`, `HMSkipOpenVr=true`, `HMRuntimeProfileAllowlist=true`, `HM_STAMP_TIME=2026-12-23T20:05`.
- Результат: staging `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-poc-build`: **native exit 0** (`BUILD SUCCEEDED: x64 native payload only, universal HIDMaestro.Core.dll without the USB/IP transport`), **harness exit 0**, **0 warnings / 0 errors**; логи `build_all.log` (3543 байт, SHA-256 `5f2f5303…`) и `harness-build.log` (1898 байт, SHA-256 `79d0bb01…`).
- Артефакты (temp `hidmaestro-poc-out`, не коммитились):

| Артефакт | Байт | SHA-256 |
|---|---:|---|
| `CraftCodeLink.HIDMaestro.Poc.exe` | 162 816 | `07a88900a5cb5fc1999f6f82bcc28f45c77e318cd56ea8d6599fc79e418708bf` |
| `CraftCodeLink.HIDMaestro.Poc.dll` | 81 920 | `d667efe17aa272b385724c14e81c8437690ad9d450425f849fc76e5e87838f5b` |
| `HIDMaestro.Core.dll` | 3 259 904 | `0edc0eee6e2685b6ec5824845aa721eadc53facc80e06be8b96a0e3a5d40dd9d` |
| `HIDMaestro.Core.deps.json` | 1 099 | `01983293d84d37fc1e1ed07eab7e2b2463507c8fba50bdf098f41651c4256b7c` |
| `Microsoft.Windows.SDK.NET.dll` | 26 341 408 | `c633ab241cd09846c2aa409f0bee2026962610404a7bf132c75cbd66b0e5a9f4` |
| `WinRT.Runtime.dll` | 528 944 | `bcf3a14e8712a90837fc5c0d8c8a24696af2bd7f74e9767597ec81ededfb23db` |
| `CraftCodeLink.HIDMaestro.Poc.deps.json` | 1 499 | `1dfe329936206491510aae75e3f2a10eaafa0e5f2759f83a631568e48e958f2f` |
| `CraftCodeLink.HIDMaestro.Poc.runtimeconfig.json` | 506 | `59a7facbb38ea932bc4ca560d45a71c44959f2f09c1437c5c4b2f82d63e13acb` |

`HIDMaestro.Core.dll` не совпадает побайтно с RP-01A.2 (`a956d863…`) — унаследованная недетерминированность native/Core сборки (A17, см. §7).

### 4.2 `probe` (exit 0)

```json
{
  "backend": "Umdf2", "sdkVersion": "2.4.2.0", "architecture": "X64", "architectureSupported": true,
  "status": "NEEDS_INSTALL", "driverStatus": "NeedsInstall", "driverInstalled": false,
  "installedDriverVersion": null, "embeddedDriverVersion": "2.4.2.2005", "driverOutdated": false,
  "signatureStatus": "NotSigned", "testCertificateInTrustedStores": false, "canInstallDriver": true,
  "needsInstall": true, "elevated": false,
  "build": {"hasUmdf2Driver": true, "hasUsbipTransport": false, "hasOpenVrDriver": false},
  "allowlist": ["xbox-360-wired", "keychron-q6", "logitech-g502-hero"],
  "capabilities": {"gamepad": true, "keyboard": true, "mouse": true},
  "reason": "The HIDMaestro UMDF2 driver package is not installed.",
  "hmContextCreated": false, "machineChanges": "none"
}
```

### 4.3 Read-only снимок до/после (идентичен)

`snapshot-before.json` = `snapshot-after.json` (оба 2232 байт, SHA-256 `cf8fcb2f1553143bd5d40df4ff8b66ca6b6c3357895380f17d479441b44f7b62`); сравнивались строки JSON — `identical=True`. Зафиксировано до и после всех запусков:

| Объект | Значение |
|---|---|
| OS | Windows 10 Pro 22H2, build 19045.6456, X64, `elevated=false` |
| `%ProgramFiles%\HIDMaestro`, `%ProgramData%\HIDMaestro`, `%TEMP%\HIDMaestro` | отсутствуют (`exists=false`) |
| `HKLM\SOFTWARE\HIDMaestro*`, `HKCU\SOFTWARE\HIDMaestro*` | ключей нет (`[]`) |
| `DriverStore\FileRepository\hidmaestro*` | пусто (`[]`) |
| Сертификаты `CN=HIDMaestroTestCert` (LocalMachine My/Root/TrustedPublisher) | 0/0/0 (`false`) |
| `GameInputSvc` | `Stopped|Manual`; `HKLM\SYSTEM\CurrentControlSet\Services\GameInputSvc\Start = Manual(3)` (не изменялась) |
| `WUDFRd` | `Running|Manual` (baseline) |
| `ViGEmBus`, `FakerInput`, `HIDMaestro`, `hidmaestro`, `usbip2_ude`, `libvirtualhid` | `not-installed` |
| Процессы `hmswd`/`HIDMaestro*` | нет (`[]`) |

### 4.4 `observe` (exit 0, read-only)

- **XInput** (индексы 0–3): `index 0 connected=true subtype=1`; `index 1–3 connected=false subtype=0`. Сырые значения кнопок/осей не выводились.
- **Raw Input enumeration**: всего 14 устройств: `keyboard=4`, `mouse=2`, `gamepad=1`, `joystick=0`, `multiAxis=0`, `otherHid=6`, `unknown=1`. HID gamepad: `usagePage=0x01, usage=0x05, vid=0x046D, pid=0xC21D` (физический контроллер хоста; путь не выводился).
- **PnP** (`CM_Get_Device_ID_ListW`, present): `presentTotal=222`; совпадений `hidmaestro=0`, `xbox360_045E_028E=0`, `keychron_3434_0160=0`, `g502_046D_C08B=0`.
- **Службы/драйвер/сертификаты/пути**: как в §4.3 (без изменений).
- Полный JSON — в `docs/evidence/RP-01A/hidmaestro-poc-evidence.json` → `hostChecks.observe`.

### 4.5 `selftest` (exit 0)

```text
PASS allowlist_exact_ids_and_rejections
PASS probe_read_only_and_capabilities
PASS runtime_only_context_profiles_allowlisted
PASS runtime_only_directory_load_refused
PASS runtime_only_usbip_refusals_typed
PASS runtime_only_create_without_ready_driver_typed
PASS runtime_only_install_refused_without_consent
PASS runtime_only_dispose_idempotent
PASS gamepad_axis_trigger_normalization_ranges
PASS gamepad_hat_button_normalization
PASS gamepad_standard_axes_pure_helper
PASS keyboard_normalization_and_neutral
PASS mouse_normalization_ranges_and_neutral
PASS neutral_snapshots_and_idempotence
PASS identity_key_normalization_stability
PASS poc_gate_requires_flag_env_and_ready_probe
SUMMARY passed=16 failed=0 skipped=0 total=16
```

Что именно проверено (и чем это подтверждено):

- **Allowlist**: ровно 3 ID в стабильном порядке; case-insensitive приём; отклонение `null`, пустых, `xbox-360-type2`, `dualsense`, `dualshock-3`, `dualsense-composite`, `switch2-pro`, `switch2-pro-composite`, `logitech-g29`, `xbox-one-s-full`, `xbox-360-wired ` (с пробелом), `xbox`.
- **`probe`**: allowlist/capabilities/сборка без USBIP/OpenVR/x64; `NeedsInstall` ↔ `StatusCode`.
- **Runtime-only контекст** (`new HMContext(HMBackend.Umdf2)`): `Mode=RuntimeOnly`, `IsRuntimeOnly=true`; `LoadDefaultProfiles()`=3; `AllProfiles` = ровно `keychron-q6`, `logitech-g502-hero`, `xbox-360-wired`; `GetProfile` не-allowlisted (`dualsense`, `dualshock-3`, `switch2-pro-composite`, `logitech-g29`, `xbox-360-type2`, `xbox-one-s-full`) → `null`; повторный `LoadDefaultProfiles()` → 0.
- **Каталог профилей**: `LoadProfilesFromDirectory(%TEMP%)` в runtime-only → `InvalidOperationException` («disabled in runtime-only mode») — внешние/не-allowlisted профили не подгружаются.
- **Не-UMDF2/USB/IP**: `ResolveBackend(profile, HMBackend.Usbip)` и `CreateController(profile, key, HMBackend.Usbip)` для всех трёх профилей → `HMDriverStatusException` с `Status=Incompatible`, `StatusCode=INCOMPATIBLE`; `ResolveBackend(profile, HMBackend.Umdf2)` → `Umdf2`.
- **Create без готового драйвера**: при `probe.Status != Ready` (наш случай) `CreateController(..., HMBackend.Umdf2)` и `HMBackend.Auto` для pad/keyboard/mouse → `HMDriverStatusException` с `Status/StatusCode` из probe (`NEEDS_INSTALL`) и `Backend=Umdf2`, `LastDriverInstall == null`; если бы драйвер был READY, тест помечается `SKIP` и устройство не создаётся.
- **Запрет install**: `InstallDriver()` и `InstallDriverExplicit(...)` в runtime-only (включая `ExplicitUserConsent=true` и default-запрос) → `HMInstallNotAllowedException`, `LastDriverInstall == null`; `Dispose()` дважды безопасен.
- **Нормализация/диапазоны**: стики/триггеры (0, 0.25, 0.5, 1, выход за диапазон, `NaN`/`±Inf` → fail-safe центр/отпущено); hat 0..8 и отклонение 9/200; кнопки gamepad — сохранение известных/отбрасывание битов 25/31.
- **Pure SDK helper**: для `xbox-360-wired` `Sticks.Count=2` (`X/Y`, `Rx/Ry`), `Triggers.Count=2` (`Vx`, `Vy`); `StandardAxes` по умолчанию даёт 6 осей: стики `0.5`, триггеры `0.0`; кастомные extrema (`0/1`) раскладываются по своим осям.
- **Keyboard**: neutral; модификаторы сохраняются (вкл. все 8 бит `0xFF`); `None` отбрасывается, дубликаты удаляются, порядок сохраняется, ёмкость 6; cap 6 отбрасывает лишние.
- **Mouse**: все 5 стандартных кнопок; неизвестный бит 15 отбрасывается; clamp `X/Y=±32767`, `Wheel=±127`, `Pan=±127`; знаковые X/Y/Wheel/Pan; neutral-предикат и не-neutral при любой кнопке/колесе/дельте.
- **Neutral-снимки и идемпотентность**: нейтральный gamepad (кнопки 0, hat None, стики 0.5, триггеры 0.0) детерминирован; повторная нормализация neutral не меняет состояние; любой активный компонент (кнопка, hat, стик, триггер) детектируется; neutral keyboard/mouse идемпотентны (нулевые delta/scroll/buttons).
- **`identityKey` (pure)**: `null`/пусто/пробелы → `index:<N>`; `index:7` сохраняется; `index:007`/`index:-1` не считаются default; trim; идемпотентность и детерминизм; `IsSafe` отклоняет >64 символов, control-символы, пустые и неканонический `index:`; ключи фикстуры различны.
- **POC-гейт (pure)**: без флага/env, только флаг, только env, неверное значение env (`true`) → отказ; флаг + `HM_POC_VM=1` → единственный разрешающий вход (и только как VM-гейт).

### 4.6 Проверка отказов `poc` на текущем ПК (HMContext не создавался)

| Вызов | Условия | Exit | `statusCode` | `hmContextCreated` | `machineChanges` |
|---|---|---:|---|---|---|
| `run.ps1 poc` | без флага, без env | 2 | `NOT_APPROVED` | false | none |
| `run.ps1 poc --vm-poc-approved` | флаг без env | 2 | `NOT_APPROVED` | false | none |
| `run.ps1 poc` | env `HM_POC_VM=1`, без флага | 2 | `NOT_APPROVED` | false | none |
| `run.ps1 poc --vm-poc-approved` | env `HM_POC_VM=1`, драйвера нет | 3 | `NEEDS_INSTALL` | false | none |

В последнем случае выполнен только read-only `HMReadOnlyProbe.GetInfo()` (статус `NEEDS_INSTALL`, `driverInstalled=false`, `signatureStatus=NotSigned`, `elevated=false`); до `new HMContext` и до любых операций с устройством дело не дошло. Снимок после всех запусков идентичен снимку до (§4.3).

### 4.7 `watch --seconds 2` (read-only smoke)

`rawInput.registered=true`, `registerError=0`; за 2 с — 0 событий (ввод в это время не производился); `xinput.slots[0].connectedObserved=true`; остальные индексы — false; все счётчики изменений 0. Процесс завершился, exit 0; событий/кодов/координат в выводе нет. На ВМ этот режим используется как наблюдатель во время `poc` (см. §6).

### 4.8 Процессы и чистота

После сборки и запусков: `Get-Process VBCSCompiler, MSBuild, hmswd, HIDMaestro*, dotnet, CraftCodeLink*` — пусто; `leftoverCompilerProcessesStopped=[]`. В репозитории в `native/virtual-input/hidmaestro-poc` только 11 исходных/скриптовых файлов, без `bin/obj`; в `third-party-sources/HIDMaestro` нет `build/`, `bin/`, `obj/`.

---

## 5. Ограничения текущего хоста

- Windows 10 Pro 22H2 build 19045.6456 x64, процесс **не elevated**, ПК владельца (не одноразовая ВМ). Драйвер HIDMaestro не установлен; `%ProgramFiles%`/`%ProgramData%` HIDMaestro, ключи, сертификаты, DriverStore-пакеты отсутствуют.
- На хосте есть физический XInput-контроллер (index 0, subtype 1; Raw Input HID `VID_046D&PID_C21D`), физические клавиатуры/мышь; это не виртуальные устройства HIDMaestro. Логический слот ≠ системный XInput index (проверяется на ВМ, HM06/A08).
- `GameInputSvc` на хосте `Stopped|Manual` — это состояние не менялось и не должно меняться для «обхода» несовместимости.
- Без драйвера и прав администратора `poc` здесь принципиально не может выполнить создание устройств; поэтому runtime-часть (HM02–HM15, A01–A17) остаётся `NOT RUN/BLOCKED` до одноразовой ВМ с явным согласием.
- Артефакты harness framework-dependent: для запуска нужен .NET 10 runtime (в temp — портативный `dotnet10`), в выходе лежат `Microsoft.Windows.SDK.NET.dll` (26 МБ) и `WinRT.Runtime.dll`; вопрос self-contained поставки DeviceHost — RP-03/08 (условия распространения этих Microsoft-сборок NOT VERIFIED).

---

## 6. Пошаговый runbook для будущей одноразовой ВМ (HM01–HM15, A01–A17)

> Всё ниже — **план**; на текущем ПК и на production-ПК владельца не выполнять. Нужно отдельное явное согласие владельца на изменение одноразовой ВМ (установка драйвера, self-signed тест-сертификата и trust-store change в ВМ, снимок до/после). Это **VM test lane**, не release lane.

### 6.1 Предусловия и согласие

1. Одноразовые ВМ: **L1** — Windows 10 x64 22H2 (19045, поддерживаемый патч-уровень), **L2** — Windows 11 x64 поддерживаемой сборки. Записать точные версии, Secure Boot / Memory Integrity / Core Isolation / Defender / UAC / политику подписи драйверов (только чтение) — **не ослаблять и не отключать**; Test Signing не включать; античит-обходы не применять.
2. Согласие владельца (письменно/в сессии): разрешено в **ВМ** установить self-signed тестовый пакет HIDMaestro (staging, `CN=HIDMaestroTestCert` в `LocalMachine\My/Root/TrustedPublisher`, `pnputil`), изменить trust store ВМ, снять/восстановить snapshot ВМ; на основном ПК — запрещено; пакет не распространять.
3. Снимок ВМ (hypervisor snapshot) до любых изменений; имя снимка, дата/время, ответственный. Локальный контроль клавиатуры/мыши ВМ.
4. Harness: собрать в ВМ из репозитория (`build.ps1`, те же флаги) либо перенести temp-out (зафиксировать SHA-256 артефактов по `build-info.json`); проверить, что `poc` без гейтов возвращает `NOT_APPROVED`.
5. Install-компонент: **harness не устанавливает драйвер** (в `RuntimeOnly` `InstallDriver*` запрещён). Для POC-стенда ВМ установка выполняется отдельным временным elevated установщиком по границе RP-01A.2 §5.3 (`new HMContext(new HMContextOptions { Mode = HMRuntimeMode.ExplicitInstall })` + `InstallDriverExplicit(new HMInstallRequest { Backend = HMBackend.Umdf2, ExplicitUserConsent = true, ConsentReference = "<согласие>" })`), после показа состава и с локальным подтверждением. **Риск:** upstream- prewarm в `ExplicitInstall` (`IHMContextRuntimeServices.PrewarmGameInputService`, `HMContextRuntimeServices.cs:59-62`) вызывает `EnsureGameInputService` (`sc.exe config/start GameInputSvc`, запись `HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start`) — до запуска зафиксировать состояние `GameInputSvc` и после установки проверить; любое её изменение фиксировать как отклонение/риск (в runtime-only этот путь не вызывается; для будущего install-компонента RP-03 нужен отдельный минимальный установщик без prewarm — открытый пункт).

### 6.2 Снимок до (read-only)

```powershell
run.ps1 snapshot > snapshot-before.json
run.ps1 observe  > observe-before.json
run.ps1 probe    > probe-before.json     # ожидается NEEDS_INSTALL, DriverInstalled=false
run.ps1 poc      > poc-before.json       # ожидается NOT_APPROVED, exit 2
```
Сохранить read-only инвентарь ВМ: `pnputil /enum-drivers` (или чтение `DriverStore\FileRepository\hidmaestro*`), `Get-Service`, trust stores (PowerShell `X509Store` read-only / `certutil -store`), `GameInputSvc` state/Start; снимок гипервизора. Подтвердить отсутствие `%ProgramFiles%\HIDMaestro`, `%ProgramData%\HIDMaestro`, ключей `HKLM\SOFTWARE\HIDMaestro*`, сертификатов `CN=HIDMaestroTestCert`.

### 6.3 Установка (только ВМ, elevated, после согласия)

- Запустить отдельный установщик (см. §6.1 п.5) из elevated процесса ВМ; зафиксировать вывод/коды (без путей приватных ключей).
- `run.ps1 probe` → ожидается `READY`, `DriverInstalled=true`, `SignatureStatus=Trusted`, `Backend=Umdf2`, `Architecture=X64`, `HasUsbipTransport=false`, `HasOpenVrDriver=false`.
- `run.ps1 snapshot > snapshot-after-install.json`; сравнить с `snapshot-before.json`: ожидаются только разрешённые изменения (DriverStore-пакеты `hidmaestro*`, сертификат `CN=HIDMaestroTestCert` в `LocalMachine\My/Root/TrustedPublisher`, `%ProgramFiles%\HIDMaestro` staging, ключи `HKLM\SOFTWARE\HIDMaestro*` по необходимости). Зафиксировать фактическое состояние `GameInputSvc` и `HKLM\...\GameInputSvc\Start`; изменение — документировать как отклонение (не скрывать).
- Проверить, что `HMUninstall.Run`/`RemoveAllVirtualControllers(Everything)` не вызывались.

### 6.4 Запуск `poc` и наблюдателя (ВМ, elevated)

1. В отдельном окне (или до/после) запустить read-only наблюдатель: `run.ps1 watch --seconds 30 > watch-during.json` (счётчики Raw Input/XInput).
2. Запустить: `$env:HM_POC_VM='1'; run.ps1 poc --vm-poc-approved > poc-vm.json`; ожидается `status=PASS`, exit 0, все шаги `PASS` (context runtime-only, 3 профиля, resolve Umdf2, создание pad/keyboard/mouse с `Backend=Umdf2` и своими `IdentityKey`, все синтетические `Submit*`, повторный neutral, неизменность identity, dispose, повторное создание с тем же `IdentityKey`).
3. Перекрёстная проверка (A05/HM04/HM05): во время/после `poc` — `observe` (XInput индексы 0–3, PnP-счётчики `VID_045E&PID_028E` / `3434:0160` / `046D:C08B` / `HIDMAESTRO`, Raw Input usage page/VID/PID), `joy.cpl`/Device Manager (визуально, read-only), отдельный независимый потребитель XInput/Raw Input (без LINK SDK; игра/тестер) — кнопки/оси/клавиши/колесо/дельты; сверить, что после `Dispose` устройства исчезли, а физические клавиатура/мышь/контроллер не пострадали и не отпущены/не зажаты.
4. Запустить `run.ps1 snapshot > snapshot-after-poc.json`; сравнить с `snapshot-after-install.json` (после `Dispose` и завершения всех процессов linked-устройств/секций не осталось; post-PnP совпадения вернулись к уровню «до install»; процессы `hmswd`/`HIDMaestro*` завершены).
5. Проверить `poc` с «неполными» гейтами в ВМ: без флага/без env → `NOT_APPROVED`; без elevation (обычный пользователь) → `NOT_ELEVATED` до `HMContext`.

### 6.5 Матрица HM01–HM15 (ВМ)

| ID | Действия (ВМ) | Ожидаемый PASS |
|---|---|---|
| HM01 | До установки: `probe`, `poc` (без гейтов), `snapshot` до/после; с ETW/Procmon-трассой (read-only) — убедиться, что read-only режимы не пишут в trust store/файлы/реестр/службы и не повышают права; отдельно — обычный LINK после интеграции (RP-03/06) | `NEEDS_INSTALL`; 0 записей/процессов/повышений; snapshot идентичен (на хосте уже PASS для harness-части) |
| HM02 | Отказ от consent/UAC при установке, затем повтор после согласия | Отказ не ломает приложение/ВМ; понятная ошибка; установка только после согласия |
| HM03 | Инвентарь пакета/подписи/catalog: x64 UMDF2 only; хэши/подпись; отсутствие USBIP/ARM64/OpenVR | `HasUmdf2Driver=true`, `HasUsbipTransport=false`, `HasOpenVrDriver=false`; подпись каталога проверяема; секретов/лишних payload нет |
| HM04 | 1 virtual Xbox360 (`poc`): enumeration в joy.cpl/XInput/Device Manager; каждый input независимым API probe | Корректные кнопки/оси/триггеры/hat, neutral после отпускания; нет SDK-зависимости |
| HM05 | Virtual keyboard+relative mouse (`poc`): Raw Input probe/тестовое окно | Нужные usage/modifiers, 5 кнопок, wheel, ± дельты; neutral без движения/скролла; физические клавиши не затронуты |
| HM06 | 1 physical + 2 virtual, попытка создать сверх лимита XInput (4 total) | XInput total ≤ 4; логические слоты ≠ OS индексы; typed `NO_SLOT`/отказ без вытеснения; hotplug USB/BT |
| HM07 | 50 revoke/regrant того же слота, 20 истечений offer, 20 смен профиля | Стабильный device token/OS identity; neutral ACK до новой выдачи; без лишних устройств |
| HM08 | 100 коротких tap/scroll/relative движений попеременно, синтетический expected count | Нажатия/отпускания не теряются; relative delta не дублируется; при stale — метрика/repair release |
| HM09 | Второй HIDMaestro consumer + физические устройства; завершение LINK | Другой consumer/физические устройства работают; нет глобального cleanup; общий драйвер остаётся |
| HM10 | Чистая установка/повторная установка/repair/upgrade/rollback/reboot | Устройства доступны после явной активации; нет авто-выдачи; identity/revision по правилам; нет сирот |
| HM11 | Запрет установки политикой/недостающий пакет/неверная архитектура/старый driver | Typed unavailable/needsInstall; нет авто-установки root/USBIP/legacy SDK; звонок/чат/видео не затронуты |
| HM12 | 120 мин: 2 virtual pad + physical, штатный `GameInputSvc` | Нет роста CPU/RAM/FPS/queues, крашей, stuck input; baseline/тренды записаны |
| HM13 | После установки и перезагрузки — работа без интернета | `probe`/create/apply работают офлайн, без платной активации/внешних запросов |
| HM14 | Локальный процесс пытается открыть IPC/чужой пользователь; oversize/malformed/expired/replay | Отказ; нет ввода/произвольных путей/команд; bounded лог/очередь (DeviceHost — RP-03) |
| HM15 | Сравнение snapshot ВМ до/после install/uninstall/rollback | Только разрешённые изменения; восстановление из snapshot возвращает исходное состояние; production-установщик не меняет trust anchors |

### 6.6 Матрица A01–A17 (валидационный gate; ВМ/физика)

| ID | Проверка | Ожидаемый критерий PASS | Где |
|---|---|---|---|
| A01 | Provenance ассетов | Совпадение source/tag+SHA-256; подписи/цепочка проверены Windows/WDK (`signtool verify /kp /v`), неизвестное зафиксировано | частично статика (RP-01A.1/2); подписанный пакет — позже/ВМ |
| A02 | Чистые Win10 22H2 x64 и Win11 x64 | Точные версии ОС, защитные настройки не изменены, явное согласие на установку (self-sign — только disposable ВМ) | L1/L2 |
| A03 | UMDF2 only | `Backend=Umdf2`, allowlist Xbox360 wired/K+M; usbip-win2/VR/ARM64 не установлены и не вызваны | statically PASS (сборка); runtime — ВМ |
| A04 | Драйверная подпись/релиз | Публичный пакет принят доверенной политикой без импорта тестового корня; POC test cert не является production gate | **BLOCKED** (production signing) |
| A05 | Device enumeration | Device Manager/joy.cpl для pad, Raw Input для HID K+M, независимый `XInputGetState` по фактическим индексам; DirectInput/SDL где применимо | ВМ (`observe`/`watch` + визуально) |
| A06 | Input correctness | A/B/X/Y, d-pad, sticks/triggers, полный release; relative/absolute если заявлено; mouse buttons/scroll; keyboard modifiers/rollover; только синтетический ввод | ВМ (`poc` + наблюдатель) |
| A07 | Стандартные игры без SDK | Heroes III (версия/launcher/окно), XInput-игра, DirectInput-игра, Godot/UE без модификаций | L3 (2 ПК) |
| A08 | Physical+virtual | ≥1 physical + 2 virtual без коллизий XInput slot; логические слоты отдельно; hotplug/ёмкость | ВМ/физика |
| A09 | Lifecycle | 50 neutral/regrant, 20 offer expiry, смена контроллера, фокус/раунд/видеостоп; identity/перечисление; без неожиданных disconnect | ВМ + RP-03 |
| A10 | Crash/timeout | Убийство guest/renderer/main/helper/транспорта; remote state neutral (вкл. K/M); физические клавиши не зажаты | ВМ + DeviceHost/RP-03 |
| A11 | No input escape | Потеря фокуса, UAC, чужое foreground-окно, lock/switch session, revoke/истёкший токен → данные отклоняются/нейтрализуются, без обхода | ВМ/физика + RP-03 |
| A12 | Privileged local IPC | Отказ чужому процессу/отправителю, malformed/oversize/старый epoch, произвольный путь/команда, replay, не-allowlisted профиль, cross-user | RP-03 |
| A13 | Coexistence | Другое virtual-HID приложение/физические пады/смешанные версии; нет глобального cleanup/вмешательства в службы/драйвер | ВМ |
| A14 | Health при GameInputSvc | Штатный active `GameInputSvc` Win10, 2+ пада и физическое устройство; 120 мин CPU/RAM/FPS/queue; избегать непроверенных Series-контроллеров | ВМ/физика |
| A15 | Latency | Capture→apply+ack p50/p95/p99, input-to-game, input-to-photon, 2 ПК, diagnostics off/on; upstream microbench ≠ сеть | L3/L4 |
| A16 | Rollback/uninstall | Snapshot pre/post реестра/служб/trust/driver inventory; удалить только свои test-ассеты; восстановить изменения; без сирот/зажатых клавиш; через snapshot ВМ | ВМ |
| A17 | Package build | Воспроизводимая сборка из pinned source+deps, notices/SBOM, проверенная подпись/provenance, без USBIP/SDK/fallback артефактов | **FAIL (унаследовано)** по байтовой воспроизводимости; требуется детерминированная сборка/решение |

**Минимальный POC gate RP-01A:** A01–A03, A05–A08, A10, A11, A13, A16 (плюс HM01–HM08 по 12); **публичная поставка** — отдельно, требует A04 и всех релевантных A + двух физических ПК (RP-03/08). VM-PASS не равен production gate.

### 6.7 Rollback / завершение ВМ

- После тестов: `run.ps1 snapshot > snapshot-final.json`; зафиксировать изменения; остановить harness/наблюдатель; убедиться, что устройства исчезли и `hmswd`/`HIDMaestro*` не остались.
- Для одноразовой ВМ предпочтительный rollback — **восстановление снимка ВМ до установки**; после восстановления повторить `snapshot`/`probe` и подтвердить исходное состояние (нет пакетов/сертификатов/ключей/устройств).
- В обычном uninstall LINK **запрещено** вызывать `HMUninstall.Run`/`RemoveAllVirtualControllers(Everything)` (удаляют общие компоненты всех потребителей); вопрос собственного безопасного uninstall/coexistence — RP-03/08.
- Удалить из ВМ временные файлы harness/логи; не переносить тестовый сертификат/пакет на production-ПК.

### 6.8 Критерии PASS для RP-01A.3 (итог ВМ-этапа)

- `poc-vm.json`: `status=PASS`, 0 FAIL; `Watch`/`observe` подтверждают появление/исчезновение устройств и корректный ввод (XInput/Raw Input/PnP), включая neutral и отсутствие stuck input.
- `snapshot-after-install` и `snapshot-final` объясняют каждое изменение; `GameInputSvc` не изменялась либо изменение явно задокументировано как отклонение; после restore snapshot совпадает с исходным.
- Все применимые HM01–HM08 и минимальные A-тесты имеют PASS с логами/санитизированными доказательствами; при любом FAIL/BLOCKED — не объявлять этап пройденным, вернуть FAIL/BLOCKED с точной причиной; альтернативный backend не выбирать.

---

## 7. Риски и блокеры

1. **Production signing (A04) — BLOCKED (унаследовано).** Сборка неподписана; upstream install создаёт self-signed `CN=HIDMaestroTestCert` (10 лет, экспортируемый ключ, `LocalMachine\Root/TrustedPublisher/My`). Это допустимо только в одноразовой ВМ как тестовый стенд. Бесплатный доверенный маршрут подписи не подтверждён; решение о бюджете/identity/подписи — за владельцем; не подменять backend и не импортировать тестовый корень пользователю.
2. **`ExplicitInstall` prewarm и `GameInputSvc`.** В форке `IHMContextRuntimeServices.PrewarmGameInputService` (`HMContextRuntimeServices.cs:59-62`) в режиме `ExplicitInstall` вызывает upstream `EnsureGameInputService` (`sc.exe config/start GameInputSvc`, запись `HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start`). Runtime-only (и наш harness) этого не делает; но отдельный установщик ВМ должен это учитывать: либо не использовать ctor `ExplicitInstall` prewarm (минимальный установщик в RP-03), либо в ВМ фиксировать и документировать изменение службы как отклонение. На хосте `GameInputSvc` не менялась (`Stopped|Manual`).
3. **Профили и лицензии.** В сборку встраиваются только 3 профиля (`xbox-360-wired`, `keychron-q6`, `logitech-g502-hero`) + `xusb-companion`; 26 GPL-3.0/UNKNOWN и 11 usbip-профилей исключены. Происхождение 3 целевых профилей/модели и условия распространения `Microsoft.Windows.SDK.NET.Ref`/`Microsoft.Windows.SDK.NET.dll`/`WinRT.Runtime.dll` — **NOT VERIFIED**, нужно юридическое решение владельца (RP-01A.1 §3.2, RP-01A.2 §6.4).
4. **Недетерминированная сборка (A17) — FAIL (унаследовано).** `HIDMaestro.Core.dll` и native DLL/EXE различаются между прогонами (INF совпадают). Нужна детерминированная сборка (`/Brepro`, стабильные пути/шрифты PDB и т.п.) или явно принятое ограничение.
5. **Общие компоненты/coexistence (HM09, A13, A16).** `HMUninstall`/`RemoveAllVirtualControllers(Everything)` удаляют драйвер/сертификат/ключи у всех потребителей HIDMaestro; для LINK запрещены. Нужен собственный безопасный uninstall/rollback и доказательство сосуществования (RP-03/08).
6. **ВМ-прогон не выполнен; Windows 11 не проверялся.** `poc`-сценарий компилируется и статически проверен, но не исполнялся; поведение XUSB companion/XInput/`GameInputSvc` на ВМ, PnP-имена и тайминги не подтверждены. `poc` требует elevated-процесс (SeLoadDriverPrivilege) — для обычного runtime нужен privilege split (RP-03).
7. **Ограничения профилей.** `keychron-q6` — 6-key rollover, не NKRO; `logitech-g502-hero` не объявляет AC Pan (Pan игнорируется SDK); harness сужает мышь до 5 стандартных кнопок (в дескрипторе 16). XInput ceiling — 4 слота; логический слот ≠ XInput index.
8. **Логика `poc` не проверена на реальном драйвере.** `HMDriverStatusException`/`IdentityKey`/`Backend` проверены только на типизированных отказах; успешный путь `SetupControllerRuntimeOnly` (PnP/SWD/registry/сессия) остаётся NOT VERIFIED до ВМ.
9. **Размер/зависимости выхода.** В temp-out ~30 МБ (`Microsoft.Windows.SDK.NET.dll` 26 МБ + `WinRT.Runtime.dll`); для DeviceHost потребуется решение по self-contained публикации и условиям распространения; `.NET 10` runtime на чистой Win10/11 не проверялся (L5).
10. **Хост — не изолированная ВМ.** На хосте есть физический XInput-контроллер/периферия и пользовательские данные; никакие реальные вводы/игры/устройства не тестировались; VM-PASS не заменяет два физических ПК (A07/A08/A15).

---

## 8. Следующий шаг

- **RP-01A.3 (L0/read-only) завершён; runtime/VM-часть — BLOCKED** до точечных решений владельца:
  - (a) согласие на **одноразовую ВМ** L1 (Win10 22H2 x64) и L2 (Win11 x64): установка драйвера, self-signed тест-сертификат и trust-store change в ВМ, snapshot до/после, локальный контроль ввода; без production-ПК и без ослабления защиты;
  - (b) маршрут/бюджет production-подписи (A04) или фиксация BLOCKED/пауза system-input release;
  - (c) юридическое решение по 3 профилям + `xusb-companion` и условиям `Microsoft.Windows.SDK.NET.Ref`/`WinRT.Runtime`;
  - (d) решение по детерминированной сборке (A17) или принятию ограничения.
- **Следующий этап по tracker — RP-01B** (стабильная модель Session/Turn/Offer/Grant/Seat/Device/Transport, unit/mock-тесты на `src/play/session.cjs`/`ipc.cjs` и новых модулях; можно вести независимо от драйвера, не отмечая реальные system-device gates пройденными). После RP-01B — RP-02 (Input Hub/профили), затем RP-03 (DeviceHost, minimal privilege, локальный IPC, watchdog, нейтрализация) с использованием результатов ВМ-POC; старый LINK Gamepad SDK не удалять до доказанного cutover (RP-07).
