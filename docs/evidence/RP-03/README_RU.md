# Evidence RP-03 — DeviceHost / HidMaestro adapter / watchdog

Дата: 23.12.2026. Только L0/mock + сборка нативного DeviceHost в temp. Драйвер не
устанавливался, `HMContext` не создавался, бинарники в репозиторий не добавлены.

| Файл | Содержимое |
|---|---|
| `device-host-evidence.json` | Машиночитаемые свидетельства: окружение, ограничения, созданные/изменённые файлы (SHA-256), артефакты сборки в temp, результаты C# `--selftest` (11/11), `--probe-only` (`NEEDS_INSTALL`, `hmContextCreated=false`), Node-тесты (16/16, профильные 114/114, полный набор 831/828/0/3), замер watchdog (max 441.04 мс при lease 400 мс, 218.71 мс при 180 мс), инвентарь 126/127 ≤128, список BLOCKED/NOT RUN. |

Основной отчёт: `docs/RP-03_DEVICE_HOST_RU.md`.

## Ключевые факты

- Сборка: `native/virtual-input/DeviceHost/build.ps1`, dotnet 10.0.405, exit 0,
  артефакты только в `%TEMP%\opencode\devicehost-out`; `CraftCodeLink.DeviceHost.dll`
  81 408 B, SHA-256 `19e704f34afd8fb7ef64cf7021020e87536e2dffa0a1a027086b21fc369bb994`.
- C# `--selftest`: `SUMMARY passed=11 failed=0 total=11`.
- `--probe-only`: `status=NEEDS_INSTALL`, `hmContextCreated=false`, `elevated=false`.
- Node `tests/device-host.test.cjs`: 16/16 PASS (fake-peer L0 + fake transport +
  реальный C# `--mock`/`--selftest` из temp).
- Полный набор: 831 tests, 828 pass, 0 fail, 3 skipped (существующие опциональные).
- Watchdog: lease 400 мс → max 441.04 мс; lease 180 мс → max 218.71 мс; все ≤500 мс,
  `neutralObserved=true`.
- `BLOCKED/NOT RUN`: реальный HIDMaestro runtime (HM01–HM15, A01–A17), установка
  драйвера, production-подпись/упаковка, жёсткое убийство процесса и внешний fail-safe.
