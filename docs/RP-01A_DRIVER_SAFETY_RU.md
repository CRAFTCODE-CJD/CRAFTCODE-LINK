# RP-01A.2 — аудит безопасности HIDMaestro 2.4.2 и runtime-only адаптация форка

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-01A.2 (статический аудит, runtime-only режим форка, read-only probe, allowlist профилей, offline unit-тесты, design install/rollback; установка драйвера/VM-тесты не выполнялись)  
**Дата:** 23.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 22H2 10.0.19045.6456 x64, процесс **не elevated**  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Fork-снимок:** `third-party-sources/HIDMaestro/` (pin upstream `hifihedgehog/HIDMaestro` tag `v2.4.2`, commit `17f87c8c9124943d4c3ca96e86848c240f4d2036`, tree `6316416b325a73ff5ad29943694323e47f5bf23a`)  
**Решение владельца:** единственная основа — HIDMaestro 2.4.2 (MIT); альтернативы не рассматривались.  
**Связанные документы:** `docs/RP-01A_HIDMAESTRO_SOURCE_RU.md` (RP-01A.1, не изменялся), `docs/RP-00_DIAGNOSTICS_REPORT_RU.md` (не изменялся), `docs/evidence/RP-01A/*`.

> **Ссылки `файл:строка` в разделе 3** даны по **pinned upstream-снимку** (commit `17f87c8...`, до fork-патча). В форке `HMContext.cs` и `Internal/DeviceOrchestrator.cs` после правок номера строк сдвинулись — новые строки форка указаны отдельно в §5 и в `docs/evidence/RP-01A/hidmaestro-fork.patch`. Ничего не додумывалось: все утверждения ниже следуют из прочитанных исходников; runtime-поведение драйвера не проверялось.

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Статический аудит опасных путей HIDMaestro 2.4.2 | **PASS** | §3: `HMContext` ctor, `DriverBuilder`, `MachineClaims`, `DeviceOrchestrator`, `DriverDeploy`, `BackendSelection`, `HMBuildInfo`, `HMUninstall`/`Uninstaller`, INF/companion/helper, registry/service/file writes, OpenVR, USB/IP, ARM64, профили |
| Read-only probe без `HMContext` | **PASS (static + unit + read-only smoke)** | `HMReadOnlyProbe.GetInfo()`; 1 запуск `--probe` на хосте: `NEEDS_INSTALL`, снимок до/после идентичен (в т.ч. `GameInputSvc=Stopped|Manual` не изменена) |
| Runtime-only режим по умолчанию | **PASS (unit, injected seams; реальный `HMContext` не создавался)** | §5: ctor не запускает prewarm/claim/staging/service; `CreateController` до lease/claim/registry/service возвращает типизированный `HMDriverStatusException` при отсутствии/недоверии драйверу |
| Explicit install boundary | **PASS (static + unit на отказ без consent)** | `HMRuntimeMode.ExplicitInstall` + `InstallDriverExplicit(HMInstallRequest{ExplicitUserConsent=true})`; `InstallDriver()` в runtime-only бросает `HMInstallNotAllowedException` |
| Allowlist профилей | **PASS (build + unit)** | `xbox-360-wired`, `keychron-q6`, `logitech-g502-hero`; 341 профиль исключён; 26 GPL/UNKNOWN и 11 usbip-профилей не в allowlist |
| Исключение OpenVR/USB/IP/ARM64 из x64-сборки | **PASS** | `HMSkipOpenVr=true`: 0 VR-ресурсов; `HMSkipUsbip=true`: 0 usbip; `HMSkipArm64=true`: 0 ARM64; `HMBuildInfo`: `DriverArchitectures=X64, UsbipArchitectures=, HasOpenVrDriver=False, IsComplete=False` |
| Сборка адаптированного форка (temp, без установки) | **PASS** | `exit code 0`, 0 warnings / 0 errors; 10 встроенных ресурсов; артефакты в temp, не в репозитории |
| Unit-тесты (портативный .NET 10, без ОС) | **PASS** | 17/17 PASS, exit code 0 |
| Реальные HM02–HM15 / A01–A17, установка драйвера/сертификата, VM | **NOT RUN / BLOCKED** | Запрещено условиями этапа; нужно отдельное согласие владельца на одноразовую ВМ |
| Production signing / доверенная поставка | **BLOCKED** | Бесплатный доверенный маршрут подписи не подтверждён; сборка неподписана; см. §6.4 |
| Юридическое решение по 3 профилям и `Microsoft.Windows.SDK.NET.Ref` | **NOT VERIFIED / требуется решение владельца** | 26 GPL/UNKNOWN исключены из сборки; по 3 целевым профилям и Microsoft runtimepack нужно заключение/решение (§4.4) |

**Соблюдение ограничений этапа:** процесс не elevated; драйверы, пакеты, сертификаты, службы не устанавливались; trust store, реестр, Test Signing, Secure Boot, Memory Integrity, Defender, UAC, GameInputSvc, PATH не изменялись; MSI/EXE-установщики и upstream-бинарники не запускались; запускались только (a) offline test executable с внедрёнными fake-seams и (b) read-only probe smoke (только чтение, до/после снимок идентичен). `src/`, `package.json`, `package-lock.json`, `node_modules` не изменялись. Commit/push/публикации не выполнялись. Фоновые процессы (`VBCSCompiler`) остановлены.

---

## 1. Изменённые и созданные файлы

### 1.1 Вне форка

| Путь | Что |
|---|---|
| `docs/RP-01A_DRIVER_SAFETY_RU.md` | Этот отчёт (scope, аудит с file:line, модель угроз, runtime-only архитектура, install/rollback design, production signing blocker, сборка/тесты, BLOCKED/NOT RUN, следующий шаг) |
| `docs/evidence/RP-01A/hidmaestro-fork.patch` | Unified diff форка против pinned-снимка (`17f87c8...`): 5 изменённых + 7 добавленных файлов, 0 удалённых, 77 864 байт, SHA-256 `8867f9999ff50e0fe62a841e264faaa37bfaeae88e7712b548e01e68abf15a5e` |
| `docs/evidence/RP-01A/hidmaestro-safety-evidence.json` | Машиночитаемые свидетельства: source delta, команды/env, артефакты и SHA-256, ресурсы, 17 тестов, read-only probe до/после, NOT RUN |
| `docs/evidence/RP-01A/README_RU.md` | Добавлен раздел RP-01A.2 (старое содержимое сохранено) |

### 1.2 В форке `third-party-sources/HIDMaestro/`

| Файл | Действие | Суть |
|---|---|---|
| `sdk/HIDMaestro.Core/HMRuntimeMode.cs` | добавлен | `HMRuntimeMode { RuntimeOnly, ExplicitInstall }`, `HMContextOptions` (по умолчанию `RuntimeOnly`) |
| `sdk/HIDMaestro.Core/HMReadOnlyProbe.cs` | добавлен | `HMReadOnlyProbe.GetInfo()`, `HMProbeResult`, `HMSignatureStatus`, `HMDriverStatus`, чистая `Evaluate(HMProbeSnapshot)` для тестов |
| `sdk/HIDMaestro.Core/HMProfileAllowlist.cs` | добавлен | Allowlist из 3 ID: `xbox-360-wired`, `keychron-q6`, `logitech-g502-hero` |
| `sdk/HIDMaestro.Core/HMDriverStatusException.cs` | добавлен | `HMDriverStatusException` (`NEEDS_INSTALL`/`INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID`), `HMInstallNotAllowedException`, `HMProfileNotAllowedException`, `HMInstallRequest` |
| `sdk/HIDMaestro.Core/HMContextRuntimeServices.cs` | добавлен | Internal seam `IHMContextRuntimeServices` + default-реализация upstream prewarm только для `ExplicitInstall`; `Probe()` → `HMReadOnlyProbe.GetInfo()` |
| `sdk/HIDMaestro.Core/HMContext.cs` | изменён | Runtime-only ctor (без `Task.Run`/prewarm/claim/staging/service), `Mode`/`IsRuntimeOnly`, allowlist-фильтр `LoadDefaultProfiles`, запрет `LoadProfilesFromDirectory` в runtime-only, гейт `ThrowIfRuntimeOnlyNotReady` в `CreateAtSlot`, `InstallDriver`/`InstallDriverExplicit`, `SetupControllerRuntimeOnly` при ready-driver create |
| `sdk/HIDMaestro.Core/Internal/DeviceOrchestrator.cs` | изменён | `SetupControllerRuntimeOnly` → `SetupControllerCore(..., runtimeOnly: true)`: пропуск `OwnerSweep.SessionSweepOnce`, `EnsureGameInputService`, `DriverDeploy.EnsureForCreate`; read-only повторная проверка установленного пакета |
| `sdk/HIDMaestro.Core/Internal/AssemblyInfo.cs` | изменён | `[assembly: InternalsVisibleTo("HIDMaestro.SafetyTests")]` |
| `sdk/HIDMaestro.Core/HIDMaestro.Core.csproj` | изменён | `HMSkipOpenVr` (исключение `_HMVr`), `HMRuntimeProfileAllowlist` (только 3 профиля + `xusb-companion.json`, остальные профили/модели не встраиваются) |
| `scripts/build_all.cmd` | изменён | `HMSkipOpenVr=true` пропускает `build_openvr.cmd` |
| `sdk/HIDMaestro.SafetyTests/HIDMaestro.SafetyTests.csproj` | добавлен | Offline console test project (без xunit/внешних пакетов), ссылается на Core |
| `sdk/HIDMaestro.SafetyTests/Program.cs` | добавлен | 17 unit-тестов + отдельный `--probe` read-only smoke |

`docs/RP-01A_HIDMAESTRO_SOURCE_RU.md`, RP-00-документы и прочие предыдущие документы не изменялись. В `third-party-sources/HIDMaestro-PIN_RU.md` осталась пометка RP-01A.1 (файл не переписывался).

---

## 2. Ключевые выводы аудита (кратко)

1. **Upstream `new HMContext(...)` не является read-only.** Конструктор (pinned `HMContext.cs:95-162`) запускает три фоновые задачи: staging payload (`EmbeddedManifest.Sha256Hex`, `BackendSelection.Machine`, `MachineClaims.TryEnsureOwner` + `DriverBuilder.EnsureExtracted`, `DriverBuilder.IsDriverInstalled`), парсинг всего каталога профилей и `DeviceOrchestrator.PrewarmGameInputService()`. На этой машине `GameInputSvc` находится в состоянии `Stopped|Manual`, поэтому upstream prewarm попытался бы выполнить `sc.exe config GameInputSvc start= auto` и `sc.exe start GameInputSvc` и записать `HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start` (при наличии прав; без прав `sc.exe` всё равно запускались бы). `Dispose()` не отменяет и не ждёт `Prewarmed` (`HMContext.cs:1393-1426`).
2. **`CreateController` upstream способен автоматически установить/обновить драйвер.** `CreateAtSlot` → `CreateUnderLease` → `DeviceOrchestrator.SetupController` → `DriverDeploy.EnsureForCreate` (`DeviceOrchestrator.cs:2309`, `DriverDeploy.cs:377-395`) при отсутствии/устаревании пакета вызывает `DriverDeploy.Run` → `DriverBuilder.DeployLocked` (staging, `pnputil`, cert, catalogs, `HKLM`). До этого `CreateAtSlot` уже вызывает `OwnerSweep.SessionSweepOnce` (`HMContext.cs:894`), а `CreateUnderLease` — `ControllerLease.Acquire` (`HMContext.cs:939`; pipe-claims `ProtectedPrefix\Administrators` + запись `HKLM\SOFTWARE\HIDMaestroOwners`).
3. **Установка драйвера создаёт самоподписанный доверенный корень и экспортируемый ключ.** `DriverBuilder.CreateTestCertificate` (`DriverBuilder.cs:325-351`): RSA-2048, self-signed `CN=HIDMaestroTestCert` на 10 лет, `PersistKeySet | MachineKeySet | Exportable`, приватный ключ в `LocalMachine\My`, сертификат добавляется в `LocalMachine\My`, `Root`, `TrustedPublisher` (`AddToStore`, 353-358). Для production это неприемлемо (см. §6.4).
4. **`EnsureGameInputService` изменяет системную службу.** `DeviceOrchestrator.cs:687-713`: при `GameInputSvc` не RUNNING и не missing пишет `HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start` (`RecordGameInputStart`, 809-814) и запускает `sc.exe config GameInputSvc start= auto` (707), `sc.exe start GameInputSvc` (708). Вызывается из ctor prewarm (859), `SetupController` (2290) и `PrepareUsbipController` (1010). В runtime-only форке этот путь не вызывается ни ctor, ни `CreateController`.
5. **`HMUninstall.Run` / `RemoveAllVirtualControllers(Everything)` — глобальное удаление общих компонентов.** `HMUninstall.cs:69-70`, `HMContext.cs:495-508`, `docs/UNINSTALL.md:5,71-93`: удаляются все устройства HIDMaestro, пакеты `hidmaestro.inf`/`hidmaestro_xusb.inf`, сертификат `CN=HIDMaestroTestCert` из `My`/`Root`/`TrustedPublisher` (`Uninstaller.cs:928-949,1453-1500`), ключи `SOFTWARE\HIDMaestro*`, OpenVR-регистрация, восстанавливается `GameInputSvc`. Для обычного uninstall LINK запрещено.
6. **OpenVR/USB/IP/ARM64 и 344 профиля** — вне утверждённого объёма; в форке исключены из сборки флагами (`HMSkipOpenVr`, `HMSkipUsbip`, `HMSkipArm64`, `HMRuntimeProfileAllowlist`), проверено по встроенным ресурсам (10 ресурсов вместо 364).

---

## 3. Статический аудит безопасности (pinned upstream, file:line)

### 3.1 `sdk/HIDMaestro.Core/HMContext.cs`

| Строки | Что происходит | Опасность / запись |
|---|---|---|
| 95-162 | `HMContext(HMBackend backend)` | Конструктор запускает фоновые задачи |
| 109-148 | Staging `Task.Run` | 111: `EmbeddedManifest.Sha256Hex` (чтение/хеш ресурсов, CPU); 118-119: `BackendSelection.Machine` (читает env/политику/драйвер-стор); 131-143: при `installsDriver && Carries(Driver) && !WillTakeFastPath() && !SigningStopsDeploy()` — `MachineClaims.TryEnsureOwner()` (141: named pipe claim + запись `HKLM\SOFTWARE\HIDMaestroOwners\<id>`), `DriverBuilder.EnsureExtracted()` (142: staging в `%ProgramFiles%\HIDMaestro\Staging\<ver>-<hash>\driver`, запись файлов); 146-147: `DriverBuilder.IsDriverInstalled()` (чтение драйвер-стора/SetupAPI) |
| 149-152 | Catalog `Task.Run` | `ProfileDatabase.LoadEmbedded()` — парсинг всех встроенных профилей в память (CPU, без записи на диск; но 344 профиля upstream) |
| 153-160 | Service `Task.Run` | 158: `DeviceOrchestrator.PrewarmGameInputService()` → `EnsureGameInputService()` (`sc.exe config/start GameInputSvc`, запись `HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start`) |
| 161-168 | `Prewarmed` | `Task.WhenAll`; не отменяется/не ожидается в `Dispose` |
| 210-228 | `ResolveBackend` / `ResolveFor` | Только чтение: `BackendSelection` проверяет профиль/машину/подпись/наличие payload; записей/процессов/claim нет |
| 288-294 | `IsUsbipBackendAvailable` | Проверка `HMBuildInfo.Carries(UsbipTransport)` + `UsbipBackend.IsAvailable`; при `HMSkipUsbip` короткое замыкание (false), сеть не трогается |
| 309-318 | `InstallUsbipBackend` | `ThrowIfMissing(UsbipTransport)` → `ClaimBeforeWrite()` → `UsbipDriverInstaller.EnsureInstalled` (установка USB/IP; в нашей сборке падает до claim) |
| 363-387 | `InstallDriver()` | `ThrowIfSigningStopsDeploy` → `OwnerSweep.ReclaimDeadOwners()` (удаление устройств/записей мёртвых владельцев) → `DriverDeploy.Run()` (полная установка: staging, сертификат, подпись, каталоги, `pnputil`, `HKLM`) |
| 390-405 | `InstallUsbipDriver()` | Проверка/claim → `UsbipDriverInstaller.EnsureInstalled` (недоступно при `HMSkipUsbip`) |
| 462-508 | `RemoveAllVirtualControllers` / `Everything` | `ClaimBeforeWrite()` → `DeviceOrchestrator.RemoveEverything` (глобальное удаление) или `OwnerSweep.RemoveOrphaned`; запрещено для LINK |
| 817-836, 841-911 | `CreateController` / `CreateAtSlot` | 894: `OwnerSweep.SessionSweepOnce()` (уборка устройств завершившихся процессов, фоновая phantom-cleanup); 908: `CreateGate.EnterReadLock`; 860: `ResolveFor` |
| 923-1023 | `CreateUnderLease` | 939: `AcquireLease` (`ControllerLease.Acquire` → `MachineClaims.EnsureOwner`, pipe-claims индекса/identity, запись `HKLM\SOFTWARE\HIDMaestroOwners`); 962: `SetupDevices` = `DeviceOrchestrator.SetupController` (см. 3.3); 965: `MachineClaims.SetControllerValue` (HKLM); 971: `StartProtocol`; 1003: `TeardownDevices`; 1031-1107: USB/IP create (`VhciClient`, `UsbipBackend.CreateDevice`, `SharedMemoryIO`, `RegistryLedger.Release`) |
| 1134-1190 | `CreateControllerAt` | То же через `CreateAtSlot` (слот задан вызывающим) |
| 1210-1251 | `FinalizeNames` | `DeviceProperties.ApplyFriendlyNameForController` — запись свойств devnode в реестр/PNP для уже созданных контроллеров |
| 1260-1315 | `OnControllerDisposing` | Удаление устройства/секций/реестра (`TeardownController`, `SharedMemoryIO.DestroyController`, `RegistryLedger.Release`), освобождение lease/записей |
| 1393-1426 | `Dispose()` | Если контроллеров нет — только ставит `_disposed=true` (машинных действий нет); если есть — параллельно `HMController.Dispose()` → `OnControllerDisposing`/teardown и `RemoveOrphanHidChildrenBatch()` |

### 3.2 `sdk/HIDMaestro.Core/Internal/DriverBuilder.cs`

| Строки | Что | Записи/эффекты |
|---|---|---|
| 134-146 | `PnputilAddMs` | Чтение `HKLM\Software\Policies\Microsoft\Windows\DeviceInstall\Settings\InstallTimeout` |
| 249-279 | `EnsureExtracted()` | `HMBuildInfo.ThrowIfMissing(Driver)`; `ProtectedStaging.DirFor("driver")` (создание `%ProgramFiles%\HIDMaestro\Staging\<ver>-<hash>\driver`, DACL, `MachineClaims.NoteStaging` через `ProtectedStaging.DirFor:326`); `StageResource` для `HIDMaestro.dll`, `HMXInput.dll`, `hidmaestro.inf`, `hidmaestro_xusb.inf` |
| 288-306 | `EnsureTestCertificate` | Если нет подходящего сертификата в `LocalMachine\My` — берёт deploy-mutex (`DriverDeploy.Acquire`, admin namespace) и вызывает `CreateTestCertificate` |
| 308-323 | `HasTestCertificate` | Read-only открытие `LocalMachine\My` |
| 325-351 | `CreateTestCertificate` | 328: RSA 2048; 329-338: self-signed `CN=HIDMaestroTestCert`, CodeSigning EKU, 10 лет; 343-345: экспорт PFX с пустым паролем и импорт с `PersistKeySet | MachineKeySet | Exportable`; 348-350: `AddToStore(LocalMachine, My/Root/TrustedPublisher)`; 353-358: `X509Store.Open(ReadWrite)` + `Add` |
| 378-390 | `SignDrivers()` | deploy-mutex; `EnsureExtracted`; `StagePackage`; `SignDriversIn`; `AuthenticodeSigner.Sign` |
| 396-413 | `SignDriversIn` | `EnsureTestCertificate`; `SelectCertificate(CertFriendlyName)`; подпись `HIDMaestro.dll`/`HMXInput.dll` in-place через `mssign32!SignerSignEx2` |
| 512-525, 529-563 | `GenerateCatalogs` / `CatalogAndSign` | `StagePackage`/`EnsureExtracted`; `DriverCatalog.Write`; подпись каждого `.cat`; удаление старых `*.cat` |
| 583-587, 688-697 | `InstallDrivers` / `FullDeploy` | `DriverDeploy.Run()` → полный deploy |
| 589-632 | `InstallDriversFrom` | 599-606: под `DeviceManager.HoldPnpLock()` вызывает `pnputil /add-driver "<inf>" /install` для обоих INF (`AddWithInstall` 770-775); 615-624: проверка результата и `DriverSigningPolicy.ThrowIfImportRefused` |
| 634-665 | `RemoveOldDriverPackages` | deploy-mutex; `DriverDeploy.PackagesUnused`; `PnputilHelper.RemoveAllHidMaestroPackages()` (удаление пакетов) |
| 702-716 | `DeployLocked` | 707: `DeviceOrchestrator.ReleaseStaleDriverHosts()`; 708-710: staging+pin; 711: `PnputilHelper.RemoveAllHidMaestroPackages()` (удаляет старые пакеты ДО установки новых); 712-713: подпись/каталоги; 714: `InstallDriversFrom`; 715: `RecordInstalledPayload` |
| 725-734, 755-765, 787-798 | `StagePackage` / `AddPackagesLocked` / `AddMissingInf` | staging в `%ProgramFiles%\HIDMaestro\Staging\<ver>-<hash>\package`; добавление пакетов через `pnputil /add-driver` (без `/install` для AddMissingInf/AddPackagesLocked); запись SHA-256 |
| 802-886 | `RecordInstalledPayload` / fast path / manifest hash | `WriteInstalledManifestHash` (874-886) пишет `HKLM\SOFTWARE\HIDMaestro\InstalledManifestSha256`; чтение `ReadInstalledManifestHash` (864-872); `DriverStoreContainsHidMaestro` (826-856) — обход `DriverStore\FileRepository` |
| 902-910 | `IsDriverInstalled` | `PnputilHelper.IsHidMaestroDriverInstalled()` (файловая проверка + SetupAPI listing; read-only) |

**Rollback/атомарность upstream:** явного транзакционного rollback нет. Полный deploy (`DeployLocked`) сначала удаляет все пакеты HIDMaestro (`DriverBuilder.cs:711`), затем подписывает/каталогизирует и ставит новые (`712-714`). Сбой `pnputil` посередине может оставить неполный набор пакетов; повторный `InstallDriver` пытается добить (`DriverDeploy.Run`), но автоматического восстановления предыдущей версии нет. `RemoveOldDriverPackages`/`HMUninstall` — единственные пути удаления; они глобальные для всех потребителей HIDMaestro.

### 3.3 `sdk/HIDMaestro.Core/Internal/DeviceOrchestrator.cs` (и связанные)

| Строки | Что | Записи/процессы/сервисы |
|---|---|---|
| 50-94 | `LogDiag` | При `HIDMAESTRO_DIAG=1` пишет `%TEMP%\HIDMaestro\teardown_diag.log` через `UserLog` (файл); по умолчанию выключено |
| 103-122 | `LogTiming` | При `HIDMAESTRO_TIMING=1` пишет `%TEMP%\HIDMaestro\setup_timing.log` |
| 269-292 | `RunProcess(systemTool, args)` | `Process.Start` из `%SystemRoot%\System32\<tool>` с перенаправлением вывода; используется для `sc.exe` и `reg.exe` |
| 405-438, 572-675 | `RemoveOwnedInterfaceEntries` / `RemoveGhostXusbInterfaces` | Удаление ключей `HKLM\SYSTEM\CurrentControlSet\Control\DeviceClasses\{ec87f1e3...}/{6c53d5fd...}`; при ошибке — `reg.exe delete ... /f` (637, 663) |
| 687-713 | `EnsureGameInputService` | 699: чтение состояния `GameInputSvc` через SCM (`OpenSCManagerW`/`OpenServiceW`/`QueryServiceStatus`, 730-747); 706: `RecordGameInputStart` → `HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start` (809-814); 707: `sc.exe config GameInputSvc start= auto`; 708: `sc.exe start GameInputSvc` |
| 785-851 | `GameInputStartRoot`, `SetGameInputStart` | Чтение `HKLM\SYSTEM\CurrentControlSet\Services\GameInputSvc\Start`; запись `HIDMaestroGameInputSvc`; `ChangeServiceConfigW` для восстановления start type (используется uninstall) |
| 859 | `PrewarmGameInputService` | `=> EnsureGameInputService()` (вызывается из ctor prewarm) |
| 874-880 | `ApplyGameInputMapping` | `RegistryLedger.ClaimGameInput` / `RemoveLegacyTable` — запись/удаление ключей GameInput в HKLM |
| 891-993 | `WriteInstanceConfig` | Удаляет и создаёт `HKLM\SOFTWARE\HIDMaestro\Controller<N>` (898-899); пишет `VendorId`, `ProductId`, `FunctionMode`, `XusbAnswers`, `XusbCompanion`, `ReportDescriptor`, `VersionNumber`, `FeatureAnswers`, `CachedInputReportIds`, `LiveFeatureReport`, `AckSignal`, `ProductString`, `InputReportByteLength`, `InputReportId`, `DeviceDescription` (908-968); `RegistryLedger.ClaimJoystickOem` (989); `WriteIdentityEntry` (992; `HKLM\SOFTWARE\HIDMaestro\Identity\<token>`, 3380-3381) |
| 1008-1016 | `PrepareUsbipController` | `EnsureGameInputService()`, `ApplyGameInputMapping`, `ClaimJoystickOem` (USB/IP create; в нашей сборке недоступно) |
| 2205-2213, 2215-2229 | `SetupController` / `SetupControllerCore` | Точка входа создания устройства |
| 2263-2274 | Step 0 | `SharedMemoryIO.EnsureInputMapping`/`EnsureOutputMapping`/`MarkOutputStart` — создание `Global\HIDMaestroInput<N>`/`Output<N>` и событий (`SharedMemoryIO.cs:556-568,643-735`) |
| 2286 | Step 0 cleanup | `OwnerSweep.SessionSweepOnce()` — уборка устройств/записей завершившихся процессов, фоновая phantom-cleanup |
| 2290-2291 | Step 0 service | `EnsureGameInputService()`; `ApplyGameInputMapping()` |
| 2298 | Step 1 | `WriteInstanceConfig` (HKLM\SOFTWARE\HIDMaestro\Controller<N>) |
| 2309 | Step 2 | `DriverDeploy.EnsureForCreate(identity.Token)` — авто-установка/обновление драйвера при create |
| 2317-2341 | Step 3 | `CreateGamepadCompanion` / `DeviceNodeCreator.CreateDeviceNode` → PnP devnode (SwDevice/SWD helper/ROOT); внутри пишутся `ControllerIndex`/`UpperFilters` (`2417-2422`, `1806-1817`, `1968-1992`, `2131-2141`) |
| 2343-2430+ | Step 4 | Ожидание HID child/старта, `DeviceProperties.SetAllNamingProperties`, запись `ControllerIndex` в `Device Parameters`, проверка протокола драйвера |
| 2937-3080+ | `TeardownController` | `SharedMemoryIO.DestroyController` (3018), снятие devnode (`DeviceManager.RemoveDevice`, 3076), последующие удаления интерфейсов/реестра/`reg.exe` (в т.ч. 4079 `reg.exe delete "HKLM\...\Device Parameters" /f`) |
| 3591-3760+ | `RemoveEverything` / `RemoveEverythingGated` | Глобальное удаление всех устройств/импортов/записей/пакетов/ключей (uninstall-grade); вызывается `RemoveAllVirtualControllers(Everything)` |
| `SwdDeviceFactory.cs:173-205,210-224,234-316` | Создание SWD-устройства | `Process.Start(hmswd.exe ...)` (237) с аргументами `create`/`remove`; `PinForRun` использует `ProtectedStaging` (`hmswd.exe` под `%ProgramFiles%\HIDMaestro\Staging\...\swd`) |
| `driver/hmswd/hmswd.c:129-200` | `hmswd.exe` | Принимает `create/remove/force-driver`; вызывает `SwDeviceCreate` (capabilities SilentInstall/NoDisplayInUI/DriverRequired) и `UpdateDriverForPlugAndPlayDevicesW` для `force-driver` (148-157) |
| `Internal/ControllerLease.cs:65-207` | `ControllerLease.Acquire` | `MachineClaims.EnsureOwner()` (67), `OwnerCensus.Take` (73), `MachineClaims.TryClaim(IndexPipeName)` (134), `TryClaim(IdentityPipeName)` (164), `AddController` (195) → запись `HKLM\SOFTWARE\HIDMaestroOwners\<id>\Controllers\<token>` |
| `Internal/OwnerSweep.cs:34-61,70-118` | `ReclaimDeadOwners`/`SessionSweepOnce`/`RemoveOrphaned` | Удаление devnode/импортов/записей мёртвых владельцев; `RemoveOrphaned` при `preserveInstall=false` удаляет пакеты `PnputilHelper.RemoveAllHidMaestroPackages()` (107) и `HKLM\SOFTWARE\HIDMaestro` (109) |
| `Internal/ProtectedStaging.cs:316-354,657-723` | `DirFor`/`StageResource`/`StageStream` | Создание `%ProgramFiles%\HIDMaestro\Staging\<VersionTag>\<operation>` с DACL `O:BAG:BAD:P(...)` (144-148, 345-350); `MachineClaims.NoteStaging` (326); запись файлов через temp+`File.Move` (703-710); staging mutex в admin-only namespace (`AdminNamespace.cs:56-75`, `ProtectedStaging.cs:657-671`) |
| `Internal/RegistryLedger.cs:404-431,501-556,781-828,1209-1240` | Registry ledger | `ClaimGameInput` (создание/удаление таблиц GameInput в HKLM), `ClaimJoystickOem` (HKLM/HKCU OEMName + ledger `HKLM\SOFTWARE\HIDMaestroRegistryLedger`), `ClaimUsbFlags` (`HKLM\SYSTEM\CurrentControlSet\Control\usbflags`), `Release` при teardown |
| `Internal/DeviceManager.cs:3081,3130` | `Process.Start` | Вспомогательные процессы (проверить/используется в teardown/cleanup) |

### 3.4 `sdk/HIDMaestro.Core/Internal/DriverDeploy.cs` и `BackendSelection.cs`

| Файл:строки | Что |
|---|---|
| `DriverDeploy.cs:101-103` | `SigningStopsDeploy()` — `!Signing.CanInstallDriver && no package stamps`; read-only |
| `DriverDeploy.cs:115-116` | `AutoAvoidsDriver()` — `!CanInstallDriver && !FastPath()`; read-only |
| `DriverDeploy.cs:120-125` | `ThrowIfSigningStopsDeploy()` — бросает `HMDriverSigningException` |
| `DriverDeploy.cs:228-242` | `Acquire()` — `new Mutex(false, AdminNamespace.Name("Deploy"))`, ожидание до 10 мин; non-elevated получает `UnauthorizedAccessException` |
| `DriverDeploy.cs:249-354` | `Run()` — политика: fast path (251-255, `MarkConfirmed`), deploy-mutex (257), census (278), `OlderThanBuild` (294), full deploy (312 `Machine.Deploy`), add packages (315), `RecordPayload` (316/341/344), `PruneStaging` (352); при отсутствии пакета `ThrowIfSigningStopsDeploy` (309) |
| `DriverDeploy.cs:377-395` | `EnsureForCreate(identityToken)` — deploy-mutex (379), проверка manifest hash/пакетов, при missing/older вызывает `Run(identityToken)` (386) → **авто-установка из create**; бросает `InvalidOperationException` если пакета нет после deploy (388-390) |
| `DriverDeploy.cs:405-413` | `PackagesUnused` — проверка census перед удалением пакетов |
| `BackendSelection.cs:30-42` | `HIDMAESTRO_BACKEND` env override (`umdf2`/`usbip`), читается один раз |
| `BackendSelection.cs:46-54` | `ProcessElevated` — чтение WindowsIdentity/WindowsPrincipal (read-only) |
| `BackendSelection.cs:68-79` | `Machine` — `Override ?? MachineRule(Carries(Driver), Carries(Usbip), AutoAvoidsDriver)`; read-only |
| `BackendSelection.cs:90-117` | `ForProfile` / `ThrowIfMachineRefuses` — проверка backend/профиля; для UMDF2 `HMBuildInfo.ThrowIfMissing(Driver)`; при явном запросе/override `DriverDeploy.ThrowIfSigningStopsDeploy()` (read-only) |
| `BackendSelection.cs:125-148` | `NotSupportedReason` — проверка `RequiresUsbipBackend`/дескриптора/XUSB identity/USB presentation (read-only) |

### 3.5 `MachineClaims`, `DriverSigningPolicy`, `AuthenticodeSigner`, `HMBuildInfo`

| Файл:строки | Что |
|---|---|
| `MachineClaims.cs:60-67` | `RecordsRoot = SOFTWARE\HIDMaestroOwners`; pipe names `ProtectedPrefix\Administrators\HIDMaestro.Owner.<id>`, `Index.<n>`, `Identity.<token>` |
| `MachineClaims.cs:78` | SDDL claim pipe: owner Administrators, доступ только SY/BA/LS, `PIPE_REJECT_REMOTE_CLIENTS` (316) |
| `MachineClaims.cs:111-135` | `EnsureOwner()` — создаёт pipe-claim (`TryClaim` 296-325 → `CreateNamedPipe`), регистрирует exit cleanup (132), пишет запись `HKLM\SOFTWARE\HIDMaestroOwners\<id>` (`TryWriteRecordLocked` 216-227; `WriteHeader` 230-244: `Pid`, `Image`, `StartTime`, `SdkVersion`, `StagingTag`, `UsbipPort`) |
| `MachineClaims.cs:149-162` | `RefusedClaim` — non-elevated токен не может создать pipe под `ProtectedPrefix\Administrators` → `UnauthorizedAccessException` |
| `MachineClaims.cs:181-188` | `TryEnsureOwner()` — через `Uninstall.RemovalGate.Claim(EnsureOwner)`, глотает `UnauthorizedAccessException` |
| `MachineClaims.cs:196-200` | `ClaimBeforeWrite()` |
| `MachineClaims.cs:265-288` | `NoteStaging` — `EnsureOwner()` + запись `StagingTag` в HKLM |
| `MachineClaims.cs:404-442` | `AddController` (создаёт `...\Controllers\<token>` с `TransportIndex`, `Backend`, `Profile`), `SetControllerValue`, `SetUsbipPort` — запись в HKLM |
| `MachineClaims.cs:450-485` | `RemoveController` (`RegDeleteKeyExW`), `DeleteOwnRecord`, `DeleteRecord` (удаление `HKLM\SOFTWARE\HIDMaestroOwners` при опустении) |
| `DriverSigningPolicy.cs:71-103` | `Status` (Lazy): `NtQuerySystemInformation(SystemCodeIntegrityInformation)` (`CodeIntegrityOptions`), `WldpQueryWindowsLockdownMode` для x64; read-only |
| `DriverSigningPolicy.cs:113-160` | `ThrowIfImportRefused` / `Verify` — `WinVerifyTrust` (`WTD_CACHE_ONLY_URL_RETRIEVAL`, `WTD_REVOCATION_CHECK_CHAIN_EXCLUDE_ROOT`, опционально `WTD_CODE_INTEGRITY_DRIVER_MODE`); read-only, без сети |
| `AuthenticodeSigner.cs:35-81` | `SignerSignEx2` (mssign32.dll) — подпись SHA-256 RSA PKCS#1 v1.5, без timestamp; вызывается только из install/sign путей |
| `AuthenticodeSigner.cs:93-131` | `SelectCertificate` — `LocalMachine\My`, subject ровно `CN=HIDMaestroTestCert`, private key, validity, EKU code signing |
| `HMBuildInfo.cs:46-141` | Statics `DriverArchitectures`, `UsbipArchitectures`, `HasOpenVrDriver`, `IsComplete`; читаются из имён manifest resources (`Read` 127-141); `HMBuildInfo.g.cs` в pinned-снимке **отсутствует** (генерируется только `Kernels.g.cs` сборочным KernelGen в `obj`) |
| `HMDriverInstall.cs:6-83` | `HMDriverInstallOutcome` (`AlreadyCurrent`/`Installed`/`Upgraded`/`KeptNewer`), `HMDriverVersionException` (протокол 4/значения) |

### 3.6 `HMUninstall`, `Uninstaller`, `docs/UNINSTALL.md`

- `HMUninstall.cs:40-41` — `Preview()` (read-only-ish; требует прав для части чтения); `HMUninstall.cs:69-70` — `Run()` требует admin, вызывает `Uninstaller.Run`.
- `docs/UNINSTALL.md:5` — «драйвер, сертификат и staging принадлежат всем программам на машине; удаление забирает их у всех». `UNINSTALL.md:75-101` — порядок: все устройства/записи HIDMaestro (включая USB/IP импорты и phantom-записи), interface-регистрации, OEM/GameInput/USB flags, OpenVR-регистрация, usbip-win2, пакеты `hidmaestro.inf`/`hidmaestro_xusb.inf`/`hmwinusb_*.inf`, WUDF service keys, восстановление `GameInputSvc` (88), удаление ключей `HKLM\SOFTWARE\HIDMaestro*` (89), сертификат `CN=HIDMaestroTestCert` из `LocalMachine\My`, `Root`, `TrustedPublisher` и его приватный ключ (90), папки `%ProgramFiles%\HIDMaestro`, `%ProgramData%\HIDMaestro`, `%TEMP%\HIDMaestro*` (91).
- `Uninstaller.cs:928-949,1453-1500` — подтверждение работы с сертификатами: `StoreName.My/Root/TrustedPublisher`, subject `CN=HIDMaestroTestCert`, удаление копий и приватного ключа.
- `HMContext.cs:462-508` — `RemoveAllVirtualControllers`/`RemoveAllVirtualControllers(HMCleanupScope.Everything, ...)`: глобальное удаление; `DeviceOrchestrator.RemoveEverything` (3591+) удаляет всё, включая пакеты и ключи.
- **Вывод:** `HMUninstall.Run` и `RemoveAllVirtualControllers(Everything)` запрещены для обычного uninstall LINK (см. §6.3).

### 3.7 INF, companion, helper, драйвер

- `driver/hidmaestro.inf` (pinned): `Class=HIDClass`, `ClassGuid={745a17a0-...}`, `Provider="HIDMaestro"`, `CatalogFile=hidmaestro.cat`, `DriverVer=11/30/2026,2.4.2.0` (штампуется при сборке), `PnpLockdown=1`, модель `root\HIDMaestro`, `LowerFilters=WUDFRd` (57), `Security= D:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;WD)` (66), `AddService mshidumdf/WUDFRd` (70-72), UMDF 2.15 (`UmdfLibraryVersion=2.15.0`, 114), `UmdfHostProcessSharing=ProcessSharingDisabled` (104), `UmdfHostPriority=PriorityHigh` (111), `ServiceBinary=%13%\HIDMaestro.dll` (115).
- `driver/hidmaestro_xusb.inf`: `Class=System`, `CatalogFile=hidmaestro_xusb.cat`, `Provider=HIDMaestro`, root IDs `root\VID_045E&PID_028E&XI_00`, `0291`, `0719`, `root\HIDMaestroXUSB` (48-52), `UpperFilters=xinputhid` (77), `Security` (78), `AddService WUDFRd` (94), UMDF 2.15, `HMXInput.dll` (120).
- `driver/driver.c` / `driver/companion.c` / `driver/hm_contract.h`: UMDF2 HID minidriver + XUSB companion; используют `Global\HIDMaestroInput<N>`/`Output<N>`/events (`SharedMemoryIO.cs:13,556-568`), IOCTL/device interface; в этом этапе исходники драйвера не изменялись и не запускались.
- `driver/hmswd/hmswd.c:129-200`: helper `create/remove` через `SwDeviceCreate` (SilentInstall/NoDisplayInUI, `DriverRequired` для create), `force-driver` через `UpdateDriverForPlugAndPlayDevicesW`; запускается из `SwdDeviceFactory.Run` (`Process.Start`, 237) с путём из protected staging (`PinForRun`).
- При установке `pnputil /add-driver ... /install` (DriverBuilder 599-606, 770-775) регистрирует пакеты в драйвер-сторе и может обновлять существующие устройства; `PnpLockdown=1` в INF.

### 3.8 Косвенные пути по операциям

| Операция | Что делает upstream | Read-only? | Записи/процессы/сервисы |
|---|---|---|---|
| `new HMContext(...)` | ctor 95-162 | **Нет** | `TryEnsureOwner` (claim+HKLM), `EnsureExtracted` (staging в ProgramFiles), `IsDriverInstalled` (чтение), `ProfileDatabase.LoadEmbedded` (CPU), `PrewarmGameInputService` (`sc.exe config/start`, HKLM `HIDMaestroGameInputSvc`) |
| `LoadDefaultProfiles()` | `HMContext.cs:644-648` → `ProfileDatabase.LoadEmbedded` 2777-2834 | **Да** (после ctor; сама по себе не пишет) | Читает встроенные JSON, парсит в память, кеширует; на диск/реестр не пишет; upstream грузит все 344 профиля |
| `ResolveBackend()` | `HMContext.cs:210-228` → `BackendSelection.cs:90-117` | **Да** | Читает env/политику подписи/драйвер-стор; бросает `HMDriverSigningException`/`HMPayloadMissingException`/`HMBackendNotSupportedException`; не пишет, не запускает процессы |
| `CreateController()` | `HMContext.cs:817-1023` → `CreateAtSlot` 894 `OwnerSweep.SessionSweepOnce` → `AcquireLease` (claims/HKLM) → `SetupController` (SharedMemory `Global\`, `EnsureGameInputService` `sc.exe`, `WriteInstanceConfig` HKLM, `DriverDeploy.EnsureForCreate` авто-установка, devnode/registry, `hmswd.exe`/SwDeviceCreate, `RegistryLedger`); cleanup `TeardownController`/`reg.exe` | **Нет** | Много машинных изменений; в runtime-only форке до этого не доходит при отсутствии/недоверии/несовместимости драйвера |
| `Dispose()` | `HMContext.cs:1393-1426`; контроллеров нет → только флаг; есть → `OnControllerDisposing` 1260-1315 → `TeardownController` (PnP/реестр/`SharedMemoryIO`/`reg.exe`), `RegistryLedger.Release`, освобождение lease | Частично (пустой контекст — да; с контроллерами — teardown) | При пустом контексте машинных действий нет; фоновые prewarm-задачи upstream не отменяются |
| `HMVR.EnsureDriverRegistered()` | `HMVR.cs:69` → `VrDriverBuilder.cs:139-180` | Нет | `ThrowIfMissing(OpenVrDriver)`; извлечение в `%ProgramData%\HIDMaestro\openvr\hidmaestro`, запись `openvrpaths.vrpath` (`OpenVrPathRegistry.cs:243-276`) и `HKLM\SOFTWARE\HIDMaestro\InstalledVrManifestSha256` (180) |
| `HMVR.SetSteamVRPathHint()` | `VrDriverBuilder.cs:117-124` | Нет | `ClaimBeforeWrite` + запись `HKLM\SOFTWARE\HIDMaestro\SteamVRPath` (122) — даже без OpenVR payload; не вызывается runtime-only путями |
| `HMOemNameOverride.Set()` | `HMOemNameOverride.cs` → `OemNameOverrideStore.cs:410-426,453+` | Нет | Запись HKLM/HKCU OEM Name и pending-записей `HKLM\SOFTWARE\HIDMaestroOemOverrides`; явный API, не вызывается ctor/create (кроме ledger `ClaimJoystickOem` в SetupController) |
| `InstallUsbipBackend()` | `HMContext.cs:309-318` | Нет | В нашей сборке `HMBuildInfo.ThrowIfMissing(UsbipTransport)` до claim; в полной сборке — установка usbip-win2 |
| `HMUninstall.Run()` | `HMUninstall.cs:69-70` | Нет | Глобальное удаление всего HIDMaestro (см. 3.6) |

### 3.9 Сеть, загрузки, обновления, OpenVR, USB/IP, ARM64, профили

- **Сеть/загрузки в runtime:** в `HIDMaestro.Core` нет `HttpClient`/`WebClient`/`WebRequest`/сокетов наружу. `Http`/URL встречаются только в `HIDMaestro.Core.csproj:78-82,171-191` (`DownloadFile` установщиков usbip-win2 **на этапе сборки** при `HMSkipUsbip!=true`) и в `UsbipPackage.json`/notice. Runtime-сеть в USB/IP — только loopback TCP (`Internal/Usbip/UsbipServer.cs:83-121` `TcpListener(IPAddress.Loopback, ...)`, `UsbipBackend.cs:400-567` loopback sockets), в нашей сборке USB/IP отсутствует (`HMSkipUsbip=true`). Автообновления/проверки интернета в Core нет.
- **OpenVR:** `HMVR.cs:23-93` (публичный API), `VrDriverBuilder.cs:42-180,291-296` (запись `%ProgramData%\HIDMaestro\openvr\hidmaestro`, `HKLM\SOFTWARE\HIDMaestro\InstalledVrManifestSha256`, `SteamVRPath`; `OpenVrPathRegistry.cs:243-276` пишет `%LOCALAPPDATA%\openvr\openvrpaths.vrpath`). В форке `HMSkipOpenVr=true` → `build_all.cmd` не вызывает `build_openvr.cmd`, csproj не включает `_HMVr`, `HasOpenVrDriver=False`, ресурсов `HIDMaestro.VR.*` — 0. `HMVR.EnsureDriverRegistered` в такой сборке бросает `HMPayloadMissingException` до claim/записи (`VrDriverBuilder.cs:143`).
- **USB/IP:** `UsbipDriverInstaller.cs:74-112` (`EnsureInstalled`; 76 `ThrowIfMissing(UsbipTransport)`), `HMContext.cs:292-294,309-318,390-405`, `DeviceOrchestrator.cs:1008-1016,1031+` (create path). При `HMSkipUsbip=true` ресурсов `HIDMaestro.Usbip.*` — 0, `UsbipArchitectures` пуст, runtime-only отклоняет USB/IP как `INCOMPATIBLE` до любых действий, `CreateController` не доходит до USB/IP.
- **ARM64:** `HMBuildInfo.cs:57` (`s_built = X64, Arm64`), `DriverBuilder.cs:187-190` (`NativePrefixFor`: всё, кроме Arm64, мапится на x64 — важно: без проверки архитектуры на ARM64 можно было бы взять x64 payload; в форке runtime-only probe/гейт явно требуют `OSArchitecture == X64`, иначе `INCOMPATIBLE`), `HMSkipArm64=true` → ARM64-ресурсов 0, `DriverArchitectures=X64`.
- **Профили:** upstream `HIDMaestro.Core.csproj:232-244` встраивает все 344 профиля + 9 моделей; `ProfileDatabase.LoadEmbeddedFresh` 2790-2834 читает всё. Риск 26 GPL-3.0/UNKNOWN профилей и 11 usbip-профилей зафиксирован в RP-01A.1 §3.2. В форке `HMRuntimeProfileAllowlist=true` встраивает только:
  - `profiles/microsoft/xbox-360-wired.json` — id `xbox-360-wired`, gamepad, `xinput.via=xusbCompanion`, descriptor 0x05...; требует модель `profiles/models/xusb-companion.json` (иначе `ProfileDatabase.LoadEmbedded` отказывает: `The SDK carries no HIDMaestro.Models.xusb-companion.json` — проверено при первой сборке; модель добавлена в allowlist-сборку);
  - `profiles/keychron/q6.json` — id `keychron-q6`, keyboard, descriptor 64-байтового keyboard interface;
  - `profiles/logitech/g502-hero.json` — id `logitech-g502-hero`, mouse (relative), descriptor 67 байт.
  Итоговые встроенные ресурсы: 3 профиля + 1 модель + 5 native x64 + 1 notice = 10; остальные 341 профиль/8 моделей исключены физически. `HMProfileAllowlist` запрещает загрузку/создание любых других ID в runtime-only, а `LoadProfilesFromDirectory` в runtime-only отключён.

---

## 4. Модель угроз и риски

### 4.1 Опасные свойства upstream (подтверждены статически)

1. **Скрытые машинные изменения из конструктора** (`new HMContext`): claim + staging драйвера при elevated, `sc.exe`/HKLM для `GameInputSvc` даже без elevation (спавн процессов). **Смягчено в форке:** runtime-only ctor не запускает ни одной задачи; проверено unit-тестом с fake services.
2. **Авто-установка/обновление драйвера из `CreateController`** (`DriverDeploy.EnsureForCreate` → `Run`): включает self-signed сертификат, `pnputil`, удаление старых пакетов. **Смягчено:** runtime-only гейт до lease/setup; `SetupControllerRuntimeOnly` не вызывает `EnsureForCreate`; реальный install — только `ExplicitInstall` + `InstallDriverExplicit` + consent + elevation.
3. **Самоподписанный корень и экспортируемый приватный ключ на 10 лет** в `LocalMachine\Root/TrustedPublisher/My` (`DriverBuilder.cs:325-351`): любой процесс/пользователь с доступом к ключу может подписывать драйверы, доверенные машиной; недопустимо для production. **Не исправлено в коде install (оставлено за explicit boundary); production signing — BLOCKED (см. §6.4).**
4. **Изменение системной службы `GameInputSvc`** (`sc.exe config start= auto`, `sc.exe start`) и записи `HKLM\SOFTWARE\HIDMaestroGameInputSvc`: обход политики пользователя/системы. **Смягчено:** runtime-only не вызывает `EnsureGameInputService`/`PrewarmGameInputService`; `SetupControllerRuntimeOnly` пропускает; на хосте `GameInputSvc=Stopped|Manual` осталась нетронутой после probe. В `ExplicitInstall` upstream-код сохранён для отдельного installer-процесса; в дизайне installer (§6.2) изменение службы запрещено.
5. **Глобальный cleanup/coexistence:** `HMUninstall.Run`, `RemoveAllVirtualControllers(Everything)`, `RemoveOldDriverPackages`, `OwnerSweep.RemoveOrphaned(preserveInstall:false)`, `PnputilHelper.RemoveAllHidMaestroPackages` удаляют общие пакеты/сертификат/устройства других потребителей HIDMaestro. **Запрещены для LINK**; в дизайне rollback — только свои устройства/компоненты (§6.3).
6. **Staging/подмена/TOCTOU:** upstream защищает staging DACL (admin-only), SHA-256, pin/hold; тем не менее elevated helper (`hmswd.exe`) и `pnputil` запускаются из staging. Наш runtime-only при ready-driver create всё ещё использует upstream `SetupControllerRuntimeOnly` (PnP/SwDeviceCreate/helper staging) — это runtime-обслуживание устройства, а не установка; требует проверки в VM (HM02–HM05, A13).
7. **Неполный rollback upstream:** `DeployLocked` удаляет пакеты до добавления новых; при сбое возможен полу-установленный набор; нужен собственный installer с preflight/нейтрализацией/rollback (§6).
8. **Доверие к подписи:** `DriverSigningPolicy`/`WinVerifyTrust` проверяют каталог, но upstream install сам создаёт самоподписанный сертификат; `signtool verify /kp /v` не запускался; production-подпись не подтверждена.
9. **Профили/лицензии:** 26 GPL-3.0/UNKNOWN профилей и 11 usbip-профилей исключены из сборки; 3 целевых профиля + `xusb-companion.json` требуют юридического подтверждения для публичной поставки (RP-01A.1 §3.2/§7); `Microsoft.Windows.SDK.NET.Ref`/`Microsoft.Windows.SDK.NET.dll`/`WinRT.Runtime.dll` условия распространения **NOT VERIFIED**.
10. **Недетерминированная сборка:** native DLL/EXE и Core не побайтово воспроизводимы (унаследовано из RP-01A.1: INF совпадают, DLL/EXE/Core различаются между прогонами). Для A17/релиз-гейта потребуется детерминированная сборка или принятое ограничение.
11. **Права:** upstream требует admin/SeLoadDriverPrivilege для install и create (`HMContext.cs:45-49`); запуск DeviceHost с обычными правами не сможет создавать устройства — нужен privilege split (installer elevated отдельно, runtime — по результатам VM POC; см. RP-03).

### 4.2 Что остаётся на пути runtime-only create при готовом драйвере (честно)

Если драйвер установлен, актуален и доверен, `HMContext.CreateController` в runtime-only всё ещё выполняет штатный runtime-цикл HIDMaestro: `ControllerLease.Acquire` (pipe-claims + запись `HKLM\SOFTWARE\HIDMaestroOwners`), `DeviceOrchestrator.SetupControllerRuntimeOnly` (SharedMemory `Global\HIDMaestro*`, `WriteInstanceConfig` в `HKLM\SOFTWARE\HIDMaestro\Controller<N>`, `RegisterLedger`/OEM/GameInput записи, создание devnode через SwDevice/ROOT/`hmswd.exe` из protected staging, ожидание старта), а при `Dispose` — teardown своего устройства (`reg.exe`/PnP/удаление ключей). Это **не** установка драйвера/сертификата и не изменение `GameInputSvc`, но это машинные записи, присущие созданию виртуального HID-устройства. В runtime-only исключены: `EnsureForCreate`/`DriverDeploy.Run`, `EnsureExtracted` драйвера, `EnsureTestCertificate`/подпись, `PrewarmGameInputService`/`EnsureGameInputService`, `OwnerSweep.SessionSweepOnce`, глобальные sweep/удаления, USB/IP, OpenVR. Для LINK DeviceHost (RP-03) нужно дополнительно минимизировать привилегии/проверить ACL и поведение через VM POC.

---

## 5. Runtime-only архитектура форка

### 5.1 Публичный контракт

- `HMRuntimeMode { RuntimeOnly = 0 (default), ExplicitInstall = 1 }`, `HMContextOptions { Backend = Auto, Mode = RuntimeOnly }`.
- `HMContext()` / `HMContext(HMBackend)` / `HMContext(HMContextOptions)` — по умолчанию **RuntimeOnly**. `Mode` и `IsRuntimeOnly` доступны для проверки.
- `HMReadOnlyProbe.GetInfo()` → `HMProbeResult` (без `HMContext`):
  - поля: `Backend`, `SdkVersion`, `Architecture`, `ArchitectureSupported`, `DriverInstalled`, `InstalledDriverVersion`, `EmbeddedDriverVersion`, `DriverOutdated`, `SignatureStatus` (`NotSigned`/`Trusted`/`Untrusted`/`Unknown`), `TestCertificateInTrustedStores`, `CanInstallDriver`, `Elevated`, `Status` (`Ready`/`NeedsInstall`/`Incompatible`/`DriverSignatureInvalid`), `StatusCode` (`READY`/`NEEDS_INSTALL`/`INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID`), `NeedsInstall`, `HasUmdf2Driver`, `HasUsbipTransport`, `HasOpenVrDriver`, `AllowedProfiles`, `GamepadSupported`/`KeyboardSupported`/`MouseSupported`, `Reason`;
  - реализация только читает: `BackendSelection.Machine` (env + `DriverSigningPolicy.Status` + fast-path чтение HKLM/драйвер-стора), `DriverDeploy.EmbeddedDriver()`/`InstalledStamps()` (чтение `DriverStore\FileRepository` и INF), `WinVerifyTrust` по установленным `.cat` (без сети/UI), чтение `LocalMachine\Root`/`TrustedPublisher` (только `Open(ReadOnly)`) для `CN=HIDMaestroTestCert`, `BackendSelection.ProcessElevated`. Никаких `Process.Start`, `Ensure*`, `TryEnsureOwner`, staging, записи в реестр/диск/сервисы. Логи `LogDiag` не вызываются.
- `HMProfileAllowlist`: `Xbox360Wired = "xbox-360-wired"`, `Keyboard = "keychron-q6"`, `RelativeMouse = "logitech-g502-hero"`, `AllowedProfileIds`, `IsAllowed(id)` (case-insensitive).
- Типизированные ошибки:
  - `HMDriverStatusException` (`Status`, `Backend`, `Detail`, `StatusCode`) для `NEEDS_INSTALL`/`INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID`;
  - `HMInstallNotAllowedException` (install в runtime-only / без consent);
  - `HMProfileNotAllowedException` (профиль вне allowlist);
  - `HMInstallRequest { Backend = Umdf2, ExplicitUserConsent = false (default), ConsentReference }`.

### 5.2 Поведение по умолчанию (RuntimeOnly)

| Операция | Поведение форка в RuntimeOnly |
|---|---|
| `new HMContext()` / `HMContext(HMBackend)` / `HMContext(options)` | Валидирует аргументы, ставит `Prewarmed = Task.CompletedTask`; **не** запускает staging/catalog/service prewarm, не берёт claim, не пишет/не читает драйвер-стор, не запускает `sc.exe` (код: `HMContext.cs:117-162` форка) |
| `LoadDefaultProfiles()` | Загружает встроенный каталог и фильтрует по `HMProfileAllowlist.IsAllowed`; в allowlist-сборке встроено 3 профиля → 3 профиля; `dualsense`, `logitech-g29` и др. отсутствуют (`HMContext.cs:698-705` форка) |
| `LoadProfilesFromDirectory()` | Бросает `InvalidOperationException` до обращения к ФС («disabled in runtime-only mode») (`HMContext.cs:668-675`) |
| `ResolveBackend()` | Проверяет allowlist и запрещает USB/IP (`HMDriverStatusException(Incompatible)`), затем read-only upstream-проверки (`HMContext.cs:210-225`) |
| `CreateController()` / `CreateControllerAt()` | В `CreateAtSlot` до lease/claim/registry/service/device: проверка allowlist → запрет USB/IP → `_services.Probe()`; при `Status != Ready` бросает `HMDriverStatusException` с `NEEDS_INSTALL`/`INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID`; при `Ready` пропускает `OwnerSweep.SessionSweepOnce`, вызывает `SetupControllerRuntimeOnly` (без `SessionSweepOnce`/`EnsureGameInputService`/`EnsureForCreate`, с read-only перепроверкой пакета) (`HMContext.cs:985-1009, 1012-1055; DeviceOrchestrator.cs:2220-2342` форка) |
| `InstallDriver()` | Бросает `HMInstallNotAllowedException` до любых действий (`HMContext.cs:374-382`) |
| `InstallDriverExplicit(request)` | Бросает `HMInstallNotAllowedException` (режим/consent) до любых действий (`HMContext.cs:395-413`) |
| `Dispose()` | Без контроллеров — только флаг; с контроллерами — teardown только собственных устройств (upstream) |
| `LoadDefaultProfiles` после готового драйвера / `GetProfile` | Возвращает только 3 allowlisted профиля |

### 5.3 Явная граница установки

- Реальный install возможен только в контексте, созданном с `HMRuntimeMode.ExplicitInstall`, через `InstallDriverExplicit(new HMInstallRequest { Backend = HMBackend.Umdf2, ExplicitUserConsent = true, ConsentReference = ... })`; метод проверяет режим, consent, backend (только UMDF2), elevation и вызывает upstream `InstallDriverCore()` (тот же `DriverBuilder`/`DriverDeploy`/`pnputil`/cert-путь). `InstallDriver()` в `ExplicitInstall` также разрешён (совместимость upstream), но **не** вызывается из ctor/`CreateController`/`LoadDefaultProfiles`/probe.
- В `ExplicitInstall` ctor сохраняет upstream prewarm (staging/claim/`IsDriverInstalled`/catalog/service) через `IHMContextRuntimeServices`; это сделано для отдельного elevated installer-процесса и для совместимости upstream-тестов. **Для LINK runtime/DeviceHost режим `ExplicitInstall` не используется.**
- `HMInstallRequest` по умолчанию `ExplicitUserConsent = false` → отказ без изменений. В unit-тесте проверено: runtime-only `InstallDriver`/`InstallDriverExplicit` и `ExplicitInstall` без consent не вызывают installer/elevation/install.
- Upstream-код установки не удалён, но отделён жёстким режимом + consent + проверкой elevation + backend-only UMDF2; USB/IP установка в форке не разрешена (`Incompatible` / `HMPayloadMissingException`).

---

## 6. Дизайн install / rollback (для следующего этапа; в этом этапе НЕ реализовывался и НЕ запускался)

### 6.1 Разделение ролей и consent

- **Отдельный минимальный elevated install-компонент** (не Electron, не DeviceHost, не рендерер): запускается только по явному локальному действию пользователя после показа состава пакета (x64 UMDF2: `HIDMaestro.dll`, `HMXInput.dll`, `hidmaestro.inf`, `hidmaestro_xusb.inf`, каталоги, версия, хэши, издатель/подпись), с явным consent. Никакой удалённой/фоновой установки, автоскачивания, обновления без согласия.
- **Runtime/DeviceHost** работает только в `HMRuntimeMode.RuntimeOnly`, не содержит elevated install-вызовов, не вызывает `HMInstallRequest`/`InstallDriverExplicit`, `HMUninstall.Run`, `RemoveAllVirtualControllers(Everything)`. Remote-участник не может инициировать установку/повышение прав.
- **Consent:** отказ/закрытие UAC → приложение продолжает работать в режиме без системного ввода; typed `NEEDS_INSTALL`/`DRIVER_INSTALL_DECLINED` в UI; повторная попытка только по действию пользователя.

### 6.2 Preflight / установка (только production lane; детали для RP-08)

1. **Preflight (read-only):** `HMReadOnlyProbe.GetInfo()` + проверки: x64 Windows 10/11 поддерживаемой сборки; `HMBuildInfo` (x64 UMDF2 only, без USB/IP/OpenVR); `DriverSigningPolicy.CanInstallDriver`; `SignatureStatus`/`TestCertificateInTrustedStores`; наличие/версия установленных пакетов HIDMaestro (не downgrade более новой версии — upstream политика `KeptNewer`); инвентарь других потребителей HIDMaestro (owner records/устройства/`GameInputSvc` состояние) для coexistence; свободное место; отсутствие активного `HMUninstall`/deploy lock; статус Secure Boot/Memory Integrity/UAC/Defender **только читать**, ничего не ослаблять.
2. **Staging:** только из подписанного пакета/embedded payload с проверкой SHA-256; protected `%ProgramFiles%\HIDMaestro\Staging\<ver>-<hash>` (DACL admin-only), без `%TEMP%`; `hmswd.exe`/`pnputil.exe` только из System32/protected staging; никаких PowerShell/скачиваний.
3. **Production-подпись:** бинарники и `.cat` подписываются **до** упаковки (после финальных правок INF/бинарников), trusted publisher + timestamp/chain; на машине пользователя **не** создаётся self-signed сертификат, не импортируется корень, не пересоздаётся catalog, не используется `HIDMaestroTestCert`. Проверка `signtool verify /kp /v`, членства в каталоге, цепочки/срока/таймстампа, подписи installer/helper — на release lane.
4. **Нейтрализация:** перед установкой/обновлением/удалением DeviceHost нейтрализует все LINK-устройства (gamepad neutral, keyboard empty, mouse zero) и уничтожает только свои устройства/leases; локальный watchdog/supervisor подтверждает neutral; при неудаче — остановка без установки.
5. **Установка:** под PnP/deploy lock; `pnputil /add-driver` по подписанному пакету; не удалять чужие пакеты/устройства; при наличии running consumers — добавлять пакеты рядом (без `/install` для чужих devnode) по upstream-политике; записывать только собственный install record/manifest hash (не трогать `HIDMaestroGameInputSvc` — `GameInputSvc` не останавливать/не менять; если служба не запущена — показать причину/не обходить); после установки — verify по факту (драйвер-стор, подпись, probe → READY).
6. **Ошибка/восстановление:** фиксировать этап/код; повторный запуск идемпотентен; при частичной установке — добить/откатить только свои пакеты; никаких автоматических перезагрузок; журнал без путей/ключей/сырых логов.

### 6.3 Rollback / удаление (только свои компоненты)

- **Запрещено:** `HMUninstall.Run`, `RemoveAllVirtualControllers(HMCleanupScope.Everything, ...)`, `PnputilHelper.RemoveAllHidMaestroPackages` для общих пакетов, удаление `CN=HIDMaestroTestCert` из `LocalMachine\Root/TrustedPublisher/My`, удаление чужих устройств/ключей/OpenVR/`GameInputSvc`-настроек.
- **Разрешено/проектируется:** удалить только LINK-owned виртуальные устройства (по собственным owner/identity token/instance id, с neutral и подтверждением исчезновения), только свои sidecar/DeviceHost/ярлыки/install record; если общий драйвер/сертификат/ключи ещё нужны другим потребителям HIDMaestro (или владелец не подтвердил независимость) — **оставить общий драйвер и явно сообщить** (`DRIVER_SHARED_COMPONENT_KEPT`), не форсировать удаление; собственный uninstaller показывает preview (что будет удалено/оставлено), не трогает чужие пакеты; при изменении общих ключей (OEM/GameInput) восстанавливать только то, что писала LINK, и только если значение всё ещё совпадает.
- **Проверка:** VM snapshot pre/post (A16/HM15): реестр/службы/trust store/driver inventory/устройства до и после; отсутствие сирот и stuck input; после удаления LINK другой HIDMaestro consumer/физические устройства продолжают работать (A13/HM09).

### 6.4 Production signing route — BLOCKED

- Текущая сборка **неподписана** (`Authenticode NotSigned`, каталоги создаются только upstream install-кодом с self-signed `CN=HIDMaestroTestCert` в `LocalMachine\Root/TrustedPublisher/My`, 10 лет, экспортируемый ключ). Это **не** production-подпись и не должно попадать пользователю.
- **VM test lane (L1/L2):** self-sign допускается **только** в одноразовой ВМ, после отдельного явного согласия владельца на изменение trust store и snapshot; не на основном ПК; не распространять; не отключать Secure Boot/Memory Integrity/Defender/UAC/Test Signing/подпись драйверов; локальный контроль клавиатуры/мыши; после теста — откат к снимку.
- **Release lane:** нужен доверенный издатель (Authenticode + корректный package catalog, chain/timestamp, supported signing route) для installer/helper/драйверов. Бесплатный маршрут не подтверждён; покупка сертификата/identity — решение владельца (не покупать самовольно). **Если доверенная подпись недоступна бесплатно — STOP release / BLOCKED, запросить решение владельца**; не обходить подпись, не импортировать тестовый корень, не переключать backend.
- Дополнительно: не подтверждены условия распространения `Microsoft.Windows.SDK.NET.Ref`/`Microsoft.Windows.SDK.NET.dll`/`WinRT.Runtime.dll` (runtimepack в `deps.json`), нужна юридическая проверка/решение.

### 6.5 Coexistence / GameInputSvc

- Драйвер HIDMaestro общий для всех потребителей; upstream uninstall удаляет его у всех. Coexistence требует: не удалять общий драйвер/сертификат/ключи; не вызывать глобальные sweep; учитывать owner records/identity claims; проверять работу с другим потребителем и физическими устройствами (HM09/A13).
- `GameInputSvc`: **не останавливать, не менять start type, не запускать `sc.exe config/start`** ради обхода несовместимости. Runtime-only форк этого не делает; на хосте служба `Stopped|Manual` и осталась такой. В installer/UI — только чтение состояния и понятное сообщение; если WGI/GameInput не работает без запущенной службы — это ограничение среды, не повод менять системную службу.

---

## 7. Фактическая сборка и проверки (23.12.2026)

Все работы выполнялись в temp-копии `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-242-safety-build` (не в репозитории); артефакты в репозиторий не копировались. Инструменты — портативные `.NET SDK 10.0.405` и WDK NuGet из temp (см. RP-01A.1); установок не было.

### 7.1 Команда сборки

```powershell
$env:HMSkipArm64='true'; $env:HMSkipUsbip='true'; $env:HMSkipOpenVr='true'; $env:HMRuntimeProfileAllowlist='true'
$env:HM_WDK_ROOT='C:\Users\Admin\AppData\Local\Temp\opencode\wdk-nuget\microsoft.windows.wdk.x64.10.0.26100.6584\c'
$env:HM_STAMP_TIME='2026-12-23T20:05'
$env:DOTNET_ROOT='C:\Users\Admin\AppData\Local\Temp\opencode\dotnet10'
$env:PATH='C:\Users\Admin\AppData\Local\Temp\opencode\dotnet10;' + $env:PATH
$env:DOTNET_CLI_HOME='C:\Users\Admin\AppData\Local\Temp\opencode\dotnet-home'
$env:NUGET_PACKAGES='C:\Users\Admin\AppData\Local\Temp\opencode\nuget-packages'
$env:DOTNET_CLI_TELEMETRY_OPTOUT='1'; $env:DOTNET_NOLOGO='1'
cmd.exe /c "scripts\build_all.cmd"   # из temp-копии форка
```

**Результат:** `exit code 0`, 0 warnings / 0 errors, `BUILD SUCCEEDED: x64 native payload only, universal HIDMaestro.Core.dll without the USB/IP transport`; `HIDMaestro.KernelGen catalog: 4 files, 0 programs, 0 state programs, 0 layout sets`; OpenVR-сборка не запускалась (в логе нет `HIDMaestro OpenVR driver build`, каталога `build/openvr` нет); usbip не скачивался/не распаковывался. Лог: `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-242-safety-build.log` (4952 байт, SHA-256 `9435747c34ffcd036607511c92bd9f6db7fdc8999eb825e58a2b0ae9215d6eac`).

### 7.2 Артефакты (temp, не коммитились)

| Артефакт | Байт | SHA-256 | Примечание |
|---|---:|---|---|
| `build/HIDMaestro.dll` | 136 192 | `7285a167c5c3f1b6027561718769197cb51c963adabac1f8558adfcaa65dee1f` | x64, 2.4.2.0, NotSigned (native source не менялся; хэш отличается от RP-01A.1 из-за недетерминированной сборки) |
| `build/HMXInput.dll` | 120 832 | `2dc671558b2aa65afd691d273df378a4c74489355f6d7ae11bdc0a3280828b1c` | x64, NotSigned |
| `build/hidmaestro.inf` | 4 816 | `b53984af9ba508d3a8140ed51ca7d28c64cde5f24f352228eb525119d24081d4` | совпадает с RP-01A.1 (stamp тот же) |
| `build/hidmaestro_xusb.inf` | 5 207 | `f86a4c73a325b11942ac9d1bf18901484001e2cdc53fcd1c0b11ae2f4f39a797` | совпадает с RP-01A.1 |
| `build/hmswd.exe` | 148 480 | `b55e8fb7ce9f8b1d4d6fe04e7f2f7a126b7b6091ea224fdaa574e584ccad0baf` | x64, NotSigned |
| `sdk/HIDMaestro.Core/bin/Release/net10.0-windows10.0.26100.0/HIDMaestro.Core.dll` | 3 259 392 | `a956d8631744bf05caad823bb3066c6d9b53b62b2ce4c9fd3b72c66988d40275` | 10 ресурсов (было 364 в RP-01A.1); NotSigned |
| `.../HIDMaestro.Core.deps.json` | 1 099 | `01983293d84d37fc1e1ed07eab7e2b2463507c8fba50bdf098f41651c4256b7c` | runtimepack `Microsoft.Windows.SDK.NET.Ref/10.0.26100.57` (не изменился) |

### 7.3 Встроенные ресурсы и `HMBuildInfo` (проверено загрузкой метаданных/`ProfileDatabase.LoadEmbedded`)

- Всего ресурсов **10** (upstream-сборка RP-01A.1 — 364):
  - 5 native x64: `HIDMaestro.Native.x64.{HIDMaestro.dll, HMXInput.dll, hidmaestro.inf, hidmaestro_xusb.inf, hmswd.exe}`;
  - 1 notice: `HIDMaestro.Resources.THIRD-PARTY-NOTICES.txt`;
  - 3 профиля: `HIDMaestro.Profiles.{xbox-360-wired, q6, g502-hero}.json` → id `xbox-360-wired`, `keychron-q6`, `logitech-g502-hero`;
  - 1 модель: `HIDMaestro.Models.xusb-companion.json` (обязательна для `xbox-360-wired`, иначе профиль отклоняется);
  - 0 `HIDMaestro.VR.*`, 0 `HIDMaestro.Usbip.*`, 0 `arm64`.
- `HMBuildInfo`: `DriverArchitectures=X64`, `UsbipArchitectures=` (пусто), `HasOpenVrDriver=False`, `IsComplete=False`.
- `ProfileDatabase.LoadEmbedded().All` = `keychron-q6, logitech-g502-hero, xbox-360-wired` (3).

### 7.4 Unit-тесты

```powershell
dotnet run -c Release --project sdk\HIDMaestro.SafetyTests\HIDMaestro.SafetyTests.csproj
# из temp-копии форка, с теми же env-флагами
```

**Результат:** `SUMMARY passed=17 failed=0`, exit code 0. Лог: `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-242-safety-tests.log` (1822 байт, SHA-256 `2688f5ee2b62a761670163905820891df2b693910ebb8349818195e2b0393007`).

Проверено (без реального `HMContext`, без ОС-записей):
- чистая логика probe: `NEEDS_INSTALL` (нет драйвера), `NEEDS_INSTALL` (устаревший), `DRIVER_SIGNATURE_INVALID` (untrusted), `READY` (trusted), `INCOMPATIBLE` (ARM64), `INCOMPATIBLE` (USB/IP), capabilities/allowlist;
- `HMProfileAllowlist`: ровно 3 ID, case-insensitive, отказ `xbox-360-type2`, `dualsense`, `dualsense-composite`, `dualshock-3`, `logitech-g29`, `thrustmaster-t300rs`, `switch2-pro-composite`;
- ctor RuntimeOnly: fake services не вызываются (probe/staging/catalog/service = 0/0/0/0), `Prewarmed.IsCompleted`;
- ctor ExplicitInstall: вызывает только внедрённые fake prewarm (probe=0, staging=1, catalog=1, service=1);
- `CreateController` RuntimeOnly при `NeedsInstall`/`DriverSignatureInvalid`/`Incompatible`: typed `HMDriverStatusException` с нужным `StatusCode`, `ProbeCalls=1`, lease/Setup/Teardown-сёмы (подменены на счётчики/throw) = 0, `ActiveControllers=0`, `LastDriverInstall=null`; профили загружены ровно 3, не-allowlisted отсутствуют;
- не-allowlisted профиль (`HMProfileBuilder.FromProfile(xbox).Id("xbox-360-custom")`): `HMProfileNotAllowedException` до probe (ProbeCalls=0), сёмы = 0;
- `InstallDriver()` и `InstallDriverExplicit()` в RuntimeOnly → `HMInstallNotAllowedException`, без вызовов; `InstallDriverExplicit` в ExplicitInstall без `ExplicitUserConsent` → `HMInstallNotAllowedException`, `LastDriverInstall=null`, вызывался только fake prewarm;
- `LoadProfilesFromDirectory()` в RuntimeOnly → `InvalidOperationException` до обращения к ФС.

### 7.5 Read-only probe smoke (реальный хост, только чтение)

```powershell
HIDMaestro.SafetyTests.exe --probe   # вызывает только HMReadOnlyProbe.GetInfo(); HMContext не создаётся
```

Вывод (exit code 0):
```
Backend=Umdf2; SdkVersion=2.4.2.0; Architecture=X64; ArchitectureSupported=True;
DriverInstalled=False; InstalledDriverVersion=(none); EmbeddedDriverVersion=2.4.2.2005;
DriverOutdated=False; SignatureStatus=NotSigned; TestCertificateInTrustedStores=False;
CanInstallDriver=True; Elevated=False; Status=NEEDS_INSTALL; NeedsInstall=True;
HasUmdf2Driver=True; HasUsbipTransport=False; HasOpenVrDriver=False;
AllowedProfiles=xbox-360-wired,keychron-q6,logitech-g502-hero;
GamepadSupported=True; KeyboardSupported=True; MouseSupported=True;
Reason=The HIDMaestro UMDF2 driver package is not installed.
```

Снимок машины до/после запуска **идентичен** (`IDENTICAL=True`): `%ProgramFiles%\HIDMaestro` отсутствует, `%ProgramData%\HIDMaestro` отсутствует, ключей `HKLM\SOFTWARE\HIDMaestro*`/`HKCU\SOFTWARE\HIDMaestro*` нет, `DriverStore\FileRepository\hidmaestro*` пусто, сертификатов `CN=HIDMaestroTestCert` в `My/Root/TrustedPublisher` нет, `GameInputSvc=Stopped|Manual` (не изменена), `%TEMP%\HIDMaestro` отсутствует, процессов `hmswd/HIDMaestro*` нет. Лог: `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-242-real-probe.log` (1198 байт, SHA-256 `cd260291a01a88e1b683c36a000c455738be601278926c3df3301f7aa4a60f6d`).

### 7.6 Проверка отсутствия фоновых процессов

После сборки/тестов `VBCSCompiler` (PID 19240) был остановлен; повторная проверка процессов `VBCSCompiler|MSBuild|dotnet|hmswd|HIDMaestro` — пусто. Драйверы/сертификаты/пакеты не устанавливались; upstream-бинарники не запускались (запускался только наш test executable с fake services и `--probe`).

---

## 8. BLOCKED / NOT RUN / NOT VERIFIED

| Пункт | Статус | Причина / что нужно |
|---|---|---|
| Production signing & доверенная поставка (A04) | **BLOCKED** | Нет подтверждённого бесплатного доверенного маршрута; сборка NotSigned; upstream self-sign `HIDMaestroTestCert` недопустим для пользователя. Нужно решение владельца о подписи/бюджете/identity |
| VM POC: HM02–HM15, A01–A17, реальная установка драйвера/устройств | **NOT RUN / BLOCKED** | Требуется отдельное явное согласие владельца на одноразовую ВМ (L1 Win10 22H2 x64 + L2 Win11), trust-store change, snapshot до/после; на основном ПК запрещено |
| Реальный `HMContext` ctor/CreateController process/registry trace (HM01 полностью) | **NOT RUN** | Запрещено условиями этапа; покрыто статическим аудитом + unit-тестами с внедрёнными seams + read-only probe smoke. Нужен VM/ETW/procmon trace в RP-01A.3 |
| Runtime-путь runtime-only create при готовом драйвере (`SetupControllerRuntimeOnly`) | **NOT VERIFIED** | Требует установленного драйвера/VM; статически проверено, что нет install/EnsureForCreate/GameInputSvc/свипа; но PnP/`hmswd`/registry/PnP stack не проверялись |
| Windows 11, чистая машина без dev tools, офлайн-работа после установки | **NOT RUN** | Нужны VM/чистые стенды (L2/L5) |
| `signtool verify /kp /v`, подпись, каталожная проверка | **NOT RUN** | Нет подписанного пакета; `signtool` не запускался |
| `Microsoft.Windows.SDK.NET.Ref` / `Microsoft.Windows.SDK.NET.dll` / `WinRT.Runtime.dll` условия распространения | **NOT VERIFIED** | Нужна юридическая проверка/решение владельца |
| GPL/UNKNOWN-профили | **Исключены из сборки; юридический риск 3 целевых профилей + `xusb-companion`** | 26 профилей и 11 usbip не встраиваются; но для публичной поставки 3 профилей/модели нужно юридическое подтверждение происхождения (RP-01A.1 §3.2) |
| OpenVR | **Исключён из сборки** (`HMSkipOpenVr=true`, 0 ресурсов); `HMVR.*` не вызывается | Runtime API остаётся в коде, но `EnsureDriverRegistered` без payload бросает `HMPayloadMissingException`; `SetSteamVRPathHint` без payload всё ещё может писать HKLM — не вызывать |
| USB/IP / ARM64 | **Исключены из сборки** (`HMSkipUsbip=true`, `HMSkipArm64=true`; 0 ресурсов) | Runtime-only отклоняет USB/IP типизированным `INCOMPATIBLE`; `HMBuildInfo` это подтверждает |
| Побайтовая воспроизводимость (A17) | **FAIL (унаследовано)** | Native DLL/EXE/Core различаются между прогонами; INF совпадают. Требует /Brepro/детерминированной сборки или принятого ограничения |
| Upstream test probes / regression battery | **NOT RUN** | Семантика `HMContext` по умолчанию изменена на RuntimeOnly; upstream-пробы, создающие `HMContext` без `ExplicitInstall`, могут ожидать prewarm; при необходимости — адаптировать/запускать только в разрешённой VM |

---

## 9. Следующий шаг — RP-01A.3 (без выполнения сейчас)

1. **Запросить решения владельца (точечно, без автоматического разблокирования):**
   - (a) согласие на **VM-only** экспериментальную установку self-signed пакета в одноразовой ВМ (L1 Win10 22H2 x64 и, при наличии, L2 Win11 x64), со snapshot до/после, явным изменением trust store только в ВМ, локальным контролем клавиатуры/мыши, без основного ПК и без ослабления Secure Boot/Memory Integrity/Defender/UAC/подписи;
   - (b) маршрут/бюджет **production signing** (доверенный издатель, каталоги, timestamp) или фиксация BLOCKED и пауза system-input release;
   - (c) юридическое решение по 3 профилям + `xusb-companion` и условиям `Microsoft.Windows.SDK.NET.Ref`.
2. **После согласия (a):** изолированный harness (не Electron, без LINK SDK) в одноразовой ВМ:
   - HM01 (повторить с process/registry/ETW trace: `new HMContext`/`LoadDefaultProfiles`/`ResolveBackend` не пишут, не запускают `sc.exe`), HM02 (отказ от consent/UAC), HM03 (inventory/подпись/нет USBIP/ARM64/VR), HM04–HM08 (Xbox360 wired, keyboard+relative mouse, XInput/Raw Input probe, 2 virtual + 1 physical, neutral/re-grant, XInput ceiling 4), HM09–HM15, A01–A03, A05–A08, A10, A11, A13, A16 минимум; отдельно проверить `GameInputSvc` (не должны запускать/менять её; зафиксировать фактическое состояние), `catalog/trust store` до/после, отсутствие leftover процессов; все логи синтетические, без реальных клавиш/координат.
3. **Только после POC и решения по подписи:** переходить к RP-03 DeviceHost (minimal privilege, локальный IPC, watchdog, нейтрализация), затем RP-04+; не вызывать `HMUninstall.Run`/`RemoveAllVirtualControllers(Everything)`; не включать `ExplicitInstall` в пользовательском runtime; не удалять старый LINK SDK до доказанного cutover (RP-07).
