# DeviceHost — RP-03 (нативный локальный хост виртуального ввода)

Изолированная C#-консоль .NET 10 x64 (`net10.0-windows10.0.26100.0`) для CRAFTCODE-LINK
Remote Play 2.0. Не входит в Electron, не является публичным SDK, не ссылается на старый
LINK Gamepad SDK и не устанавливает драйверы/сертификаты/службы.

## Режимы

| Режим | Назначение |
|---|---|
| `--mock` | framed JSON IPC по private inherited stdin/stdout с детерминированным mock-backend. `HMContext`/`HMReadOnlyProbe` не вызываются |
| `--allow-real-backend` | framed JSON IPC с runtime-only `HIDMaestro.Core`. При неготовности драйвера (`HMReadOnlyProbe` != `READY`) `createDevice` возвращает типизированный `NEEDS_INSTALL`/`INCOMPATIBLE`/`DRIVER_SIGNATURE_INVALID` без создания `HMContext` и без изменений машины |
| `--probe-only` | read-only `HMReadOnlyProbe.GetInfo()`, печать унифицированного JSON, выход. `HMContext` не создаётся |
| `--selftest` | офлайн self-тесты backend-независимого протокола, lifecycle, watchdog, emergency, fault injection и real-gate; без установки драйвера |
| `--lease-ms N` | локальный lease/watchdog 50..5000 мс (по умолчанию 400) |
| `--help` | справка |

Без `--mock` и без `--allow-real-backend` хост не запускается (exit 64). Оба флага
одновременно запрещены. `--mock` никогда не создаёт `HMContext`.

## Сборка и запуск (артефакты только в temp)

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File native\virtual-input\DeviceHost\build.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File native\virtual-input\DeviceHost\run.ps1 --selftest
powershell -NoProfile -ExecutionPolicy Bypass -File native\virtual-input\DeviceHost\run.ps1 --mock --lease-ms 180
```

`build.ps1` копирует исходники в `%TEMP%\opencode\devicehost-build`, использует
портативный .NET SDK 10 (`%TEMP%\opencode\dotnet10`) и уже staged-копию форка
HIDMaestro в temp (`%TEMP%\opencode\hidmaestro-poc-build\third-party-sources\HIDMaestro`
или собственную temp-копию). В репозитории `bin/obj/Resources` не создаются,
бинарники в `resources/app/bin` и `src/install-integrity.cjs` не добавляются —
упаковка/подпись относятся к RP-07/08.

## Протокол (кратко)

Newline-delimited JSON только через stdin/stdout. Максимальный кадр — 8192 байта
JSON (без перевода строки); строка длиннее отбрасывается до `\n`, ответ
`FRAME_TOO_LARGE`; строка > 64 КиБ без перевода строки → аварийное завершение.
Запрос: `{"v":1,"id":"...","op":"...", ...}`; ответ: `{"v":1,"id":"...","ok":true,...}`
или `{"v":1,"id":"...","ok":false,"code":"...","detail":"..."}`; событие watchdog:
`{"v":1,"event":"watchdog","data":{"reason":"DEVICE_LEASE_EXPIRED","leaseMs":...,"atMs":...,
"overdueMs":...,"neutralObserved":true,"devices":[...]}}`.

Разрешённые операции: `hello`, `healthCheck`, `getInfo`, `probe`, `createDevice`,
`applyInput`, `neutralizeInput`, `destroyDevice`, `emergencyStop`, `getDeviceState`.
Любые неизвестные поля/операции/типы/профили/отчёты отклоняются без применения.
Профили: `xbox-360-wired` (gamepad), `keychron-q6` (keyboard), `logitech-g502-hero`
(mouse). Подробный контракт, коды ошибок и ограничения — `docs/RP-03_DEVICE_HOST_RU.md`.

## Ограничения

- Реальный `HMContext`/`CreateController`/драйвер на этом ПК не запускались:
  `HMReadOnlyProbe` возвращает `NEEDS_INSTALL`, runtime-only create отказывает
  типизированно. HM01–HM15/A01–A17, установка и production-подпись — `BLOCKED`
  до отдельного согласия владельца на одноразовую ВМ.
- `--mock` — тестовый backend; он не доказывает реальный системный ввод.
- Принудительное убийство процесса (`TerminateProcess`) не даёт выполнить
  нейтрализацию в процессе-хосте; для реального драйвера требуется доказанный
  внешний/driver fail-safe (BLOCKED до ВМ).
