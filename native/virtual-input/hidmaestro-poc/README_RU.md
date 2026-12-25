# HIDMaestro POC harness — RP-01A.3 (изолированный, не Electron)

Автономная C#-консоль (x64, .NET 10, `net10.0-windows10.0.26100.0`), ссылающаяся на адаптированный форк
`third-party-sources/HIDMaestro/sdk/HIDMaestro.Core/HIDMaestro.Core.csproj` (project reference в temp-копии).
Не входит в Electron, не связана с LINK Gamepad SDK и не меняет `src/`, `package.json`, `package-lock.json`, `node_modules`.
Драйвер не устанавливается; `HMContext` в режимах `probe`/`observe`/`snapshot`/`selftest`/`watch` не создаётся
(исключение — `selftest` проверяет runtime-only гейты через `HMContext(HMBackend.Umdf2)` в RuntimeOnly, где конструктор
не запускает prewarm/claim/staging/службы, а `CreateController` без установленного драйвера отказывает типизированно).

## Файлы

| Файл | Назначение |
|---|---|
| `CraftCodeLink.HIDMaestro.Poc.csproj` | Проект x64; `HIDMaestroCoreProject` по умолчанию указывает на форк в layout репозитория. |
| `Program.cs` | CLI: `probe`, `snapshot`, `observe`, `selftest`, `watch`, `poc`, `hold`, `capacity`, `stress`, `cycle`. |
| `HostFacts.cs` | Read-only P/Invoke: XInput (только connected/subtype), Raw Input enumeration (usage page/VID/PID без путей), PnP через Configuration Manager (только счётчики), SCM-запрос служб, снимок путей/реестра/сертификатов/DriverStore/процессов. |
| `ObserverWatch.cs` | Read-only наблюдатель: счётчики Raw Input событий и XInput изменений (без кодов клавиш/координат/сырых отчётов). |
| `SyntheticInput.cs` | Синтетические структуры (test fixture), нормализация/диапазоны, neutral-снимки, нормализация `identityKey`. |
| `SafetyTests.cs` | 16 offline self-тестов (allowlist, runtime-only гейты, диапазоны, neutral, identityKey, POC-гейт). |
| `PocGate.cs` | Жёсткие гейты VM: `--vm-poc-approved` + env `HM_POC_VM=1`. |
| `PocScenario.cs` | Сценарий `poc` для одноразовой VM (выполнен в L1 24.12.2026: 30/30 PASS); вне гейтов/драйвера — типизированный отказ до `HMContext`. |
| `VmMatrixScenarios.cs` | Дополнительные VM-режимы 24.12.2026: `hold` (держит устройства N секунд, `--ready-file`), `capacity` (N подписок, потолок XInput), `stress` (N итераций синтетических tap/scroll/move, `--delay-ms`), `cycle` (N циклов create/neutral/dispose одной identity). Те же гейты, только allowlist, без сырых отчётов/кодов. |
| `build.ps1` | Сборка в temp: staging копии форка/харнесса/установщика, `scripts\build_all.cmd` (x64 UMDF2 only, без OpenVR/USBIP/ARM64, allowlist), сборка харнесса (`hidmaestro-poc-out`) и explicit-installer (`hidmaestro-installer-out`) в temp. |
| `run.ps1` | Запуск собранного харнесса через портативный `dotnet` из temp `-OutDir`. |

Explicit-installer (отдельный elevated компонент, `HMRuntimeMode.ExplicitInstall` + `InstallDriverExplicit`) находится в `native/virtual-input/hidmaestro-installer/` (см. его `README_RU.md`); собирается тем же `build.ps1`.

## Сборка (артефакты только в temp)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native\virtual-input\hidmaestro-poc\build.ps1
```

По умолчанию:
- staging: `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-poc-build` (копия `third-party-sources\HIDMaestro` + харнесс);
- output: `C:\Users\Admin\AppData\Local\Temp\opencode\hidmaestro-poc-out`;
- портативный .NET SDK 10.0.405: `C:\Users\Admin\AppData\Local\Temp\opencode\dotnet10`;
- NuGet cache: `...\nuget-packages`; WDK NuGet: `...\wdk-nuget\microsoft.windows.wdk.x64.10.0.26100.6584\c`.

Флаги сборки форка (только для дочерних процессов): `HMSkipArm64=true`, `HMSkipUsbip=true`, `HMSkipOpenVr=true`,
`HMRuntimeProfileAllowlist=true`, `HM_STAMP_TIME` (фиксированный штамп INF). В репозитории сборка не создаёт `bin/obj/build/Resources`.

## Запуск

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native\virtual-input\hidmaestro-poc\run.ps1 probe
powershell -NoProfile -ExecutionPolicy Bypass -File native\virtual-input\hidmaestro-poc\run.ps1 snapshot
powershell -NoProfile -ExecutionPolicy Bypass -File native\virtual-input\hidmaestro-poc\run.ps1 observe
powershell -NoProfile -ExecutionPolicy Bypass -File native\virtual-input\hidmaestro-poc\run.ps1 selftest
powershell -NoProfile -ExecutionPolicy Bypass -File native\virtual-input\hidmaestro-poc\run.ps1 watch --seconds 3
```

`poc` на текущем ПК **не запускать** (кроме проверки отказа): без `--vm-poc-approved` и/или `HM_POC_VM=1` он немедленно
возвращает `NOT_APPROVED` (exit 2) до probe и до `HMContext`. С обоими гейтами, но без установленного/доверенного
драйвера возвращает `NEEDS_INSTALL`/`INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID` (exit 3) до создания `HMContext`.

## Коды выхода

`0` — успех; `1` — FAIL в selftest; `2` — `NOT_APPROVED`; `3` — `NEEDS_INSTALL`/`INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID`/`PROBE_FAILED`;
`4` — `NOT_ELEVATED` (только `poc`); `5` — `poc` FAIL; `64` — неверный режим CLI.

## Ограничения

- `selftest` не заменяет драйверные/runtime-тесты HM01–HM15 и A01–A17. Runtime-прогон в L1 выполнен 24.12.2026 (см. `docs/RP-01A_VM_POC_RU.md`, `docs/evidence/RP-01A/vm-l1/`): `poc` 30/30 PASS, `hold`/`capacity`/`stress`/`cycle` PASS, crash-тест дал finding (ghost-устройство после force-kill до reclaim). Остальные пункты матрицы (L2, 120-мин soak, игры, IPC, production signing) — `NOT TESTED/BLOCKED`.
- `poc`/`hold`/`capacity`/`stress`/`cycle` требуют `--vm-poc-approved` + `HM_POC_VM=1`, READY/Trusted x64 UMDF2 драйвер и elevation; запускать только в согласованной одноразовой ВМ. `install`/`plan` — только через `hidmaestro-installer` (`--vm-install-approved` + `HM_INSTALL_VM=1` + `--consent-ref`).
- `watch` регистрирует Raw Input (keyboard/mouse) для наблюдения и выводит только счётчики; коды клавиш, координаты и сырые отчёты не пишутся. В SSH-сессии 0 Windows Raw Input недоступен (`GetRawInputDeviceList` size 0) — наблюдатель нужно запускать в интерактивной сессии (например, `schtasks /IT` в сессии 1).
