# HIDMaestro explicit installer — VM-only компонент (RP-01A, L1 POC)

Отдельный elevated-компонент (C# x64, .NET 10, `net10.0-windows10.0.26100.0`), который **единственный**
создаёт `HMContext` в режиме `HMRuntimeMode.ExplicitInstall` и вызывает
`InstallDriverExplicit(HMInstallRequest { Backend = HMBackend.Umdf2, ExplicitUserConsent = true, ConsentReference = <ref> })`.
Не входит в Electron, DeviceHost и рантайм-часть harness; ссылается на тот же pinned-форк
`third-party-sources/HIDMaestro/sdk/HIDMaestro.Core/HIDMaestro.Core.csproj` (в сборке — temp-копия).

## Режимы

| Режим | Что делает | HMContext? | Изменения машины |
|---|---|---|---|
| `plan` | read-only `HMReadOnlyProbe.GetInfo()` + снимок + план шагов и известные side effects | нет | нет |
| `install --decline` | отказ пользователя → `CONSENT_DECLINED` (exit 2) до probe/HMContext | нет | нет |
| `install` без гейтов / без `--consent-ref` | `NOT_APPROVED` (exit 2) до probe/HMContext | нет | нет |
| `install --vm-install-approved --consent-ref <ref>` + env `HM_INSTALL_VM=1` | гейты → probe (x64 UMDF2, не USB/IP) → elevation → `ExplicitInstall` → `InstallDriverExplicit` → probe READY/Trusted, снимки до/после и diff | да | **только в согласованной одноразовой ВМ** |
| `selftest` | offline-тесты гейтов/consent и отказа `InstallDriverExplicit`/`InstallDriver` в RuntimeOnly | только RuntimeOnly | нет |

Коды выхода: `0` успех; `1` FAIL selftest; `2` `NOT_APPROVED`/`CONSENT_DECLINED`; `3` `INCOMPATIBLE`/`PROBE_FAILED`;
`4` `NOT_ELEVATED`; `5` FAIL установки/драйвер не READY; `64` неверный режим.

## Важно

- `ExplicitInstall` сохраняет upstream prewarm: конструктор запускает `EnsureGameInputService`
  (`sc.exe config/start GameInputSvc`, запись `HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start`).
  Установщик фиксирует состояние `GameInputSvc` до/после и выводит изменение как отклонение (`deviations`).
  Для будущего production-установщика (RP-03) нужен минимальный путь без prewarm.
- Установщик не вызывает `HMUninstall.Run`/`RemoveAllVirtualControllers`; откат в ВМ — восстановление снапшота.
- Сборка: `native\virtual-input\hidmaestro-poc\build.ps1` собирает и harness, и этот установщик в temp
  (`hidmaestro-poc-out`, `hidmaestro-installer-out`).
- Тестовый сертификат `CN=HIDMaestroTestCert` и trust store меняются только внутри одноразовой ВМ; production signing (A04) — BLOCKED.
