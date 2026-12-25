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
| `install --vm-install-approved --consent-ref <ref>` + env `HM_INSTALL_VM=1` | гейты → probe (x64 UMDF2, не USB/IP) → elevation → `ExplicitInstall` (`PrewarmGameInputService=false`) → `InstallDriverExplicit` → probe READY/Trusted, снимки до/после и diff | да | **только в согласованной одноразовой ВМ** |
| `selftest` | offline-тесты гейтов/consent, `PrewarmGameInputService=false` и отказа `InstallDriverExplicit`/`InstallDriver` в RuntimeOnly (10/10) | только RuntimeOnly | нет |
| `--result-path <file>` | дополнительно записать JSON-результат в файл (используется UI LINK при запуске через UAC) | зависит от режима | зависит от режима |

Коды выхода: `0` успех; `1` FAIL selftest; `2` `NOT_APPROVED`/`CONSENT_DECLINED`; `3` `INCOMPATIBLE`/`PROBE_FAILED`;
`4` `NOT_ELEVATED`; `5` FAIL установки/драйвер не READY; `64` неверный режим.

## Важно

- `HMContextOptions.PrewarmGameInputService` по умолчанию `false` (TD-A06). Explicit-install передаёт `false` явно:
  конструктор `ExplicitInstall` не вызывает `EnsureGameInputService`, служба `GameInputSvc` остаётся в исходном состоянии
  (`Stopped/Manual`, `Start=3`), ключ `HKLM\SOFTWARE\HIDMaestroGameInputSvc` не создаётся; состояние всё равно фиксируется
  в `deviations` для аудита/отката. Selftest проверяет шаг `options.explicit_install_disables_gameinput_prewarm`.
- Установщик не вызывает `HMUninstall.Run`/`RemoveAllVirtualControllers`; штатный откат — `uninstall-hidmaestro.ps1`
  (чистит пакеты, сертификаты, staging/ключи, phantom `SWD\HIDMAESTRO*` и при необходимости возвращает `GameInputSvc`).
- Сборка: `native\virtual-input\hidmaestro-poc\build.ps1` собирает harness и framework-dependent installer в temp.
  Для поставки в LINK используйте `native\virtual-input\hidmaestro-installer\publish.ps1` (или `npm run build:hidmaestro`):
  он собирает self-contained single-file x64 `CraftCodeLink.HIDMaestro.Installer.exe` и кладёт вместе с
  `uninstall-hidmaestro.ps1` в `bin\hidmaestro`; `package-win.cjs` копирует их в `resources/app/bin/hidmaestro`
  (работает и из `npm start`, и из готового portable/установленного пакета).
- Тестовый сертификат `CN=HIDMaestroTestCert` и trust store меняются только внутри одноразовой ВМ; production signing (A04) — BLOCKED.
