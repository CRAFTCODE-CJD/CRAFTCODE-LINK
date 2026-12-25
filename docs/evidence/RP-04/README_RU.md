# Evidence RP-04 — Play transport v2

Дата: 23.12.2026. Уровень доказательств: **L0/mock** — детерминированные unit/integration тесты на fake clock (`ManualClock`), in-process транспорт с симулятором потерь/дубликатов/джиттера, `DeviceHostModelBackend` поверх `MockDeviceHost` (framed JSON). Реальная сеть/WebRTC, Electron, ОС, драйвер HIDMaestro (`HMContext`/`CreateController`/`hmswd.exe`), `GameInputSvc`, реестр, сертификаты и службы **не запускались и не изменялись**. Процесс не elevated.

| Файл | Содержание |
|---|---|
| `transport-v2-evidence.json` | Машиночитаемые свидетельства: окружение, файлы и SHA-256, лимиты/контракт v2, фактические команды и counts (check 480 файлов; новые тесты 12/12; профильные 126/126; полный набор 843/840/0/3, exit 0; инвентарь 127/128), gate N01–N04/S01 (PASS L0), реальные ограничения BLOCKED/NOT RUN, соблюдение ограничений. |

Основной отчёт: `docs/RP-04_TRANSPORT_RU.md`.

## Краткие факты

- `src/play/transport-v2.cjs`: 98 419 B, SHA-256 `5334fa10214f71cf881a0168d08061f56e09d70344f7cbddbe18e321c2443709`.
- `tests/play-transport-v2.test.cjs`: 81 048 B, SHA-256 `95f479ca9f1e3a2c8539d878db0374422ee1b2c59ad4122fb647478d49d75503`.
- `src/install-integrity.cjs`: добавлена одна запись `resources/app/src/play/transport-v2.cjs`; инвентарь 127 записей, с `BUILD-INFO.json` = 128 ≤ 128.
- `node scripts/check.cjs`: `Syntax OK: 480 JavaScript files.`, exit 0.
- `node --test tests/play-transport-v2.test.cjs`: tests 12, pass 12, fail 0, skipped 0, exit 0 (~1.13 с).
- Профильный набор (play-* / model / input-hub / device-host / diagnostics / install-integrity / library-package): tests 126, pass 126, fail 0, skipped 0, exit 0 (~4.30 с).
- Полный набор `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs`: tests 843, pass 840, fail 0, skipped 3, exit 0 (~118.8 с); 3 skip — существующие опциональные тесты.

## Что НЕ доказано (NOT RUN / BLOCKED)

- Реальный WebRTC/ICE reconnect/route replace и реальная сеть с потерями/джиттером (N01/N02 на стенде).
- Реальная 120-минутная сессия N03 на двух физических ПК Win10/Win11.
- Реальный HIDMaestro runtime, установка драйвера, системное перечисление XInput/HID K+M (HM01–HM15, A01–A17) — отдельное согласие владельца на ВМ/подпись.
- Production-подпись/упаковка/поставка; интеграция v2 в Electron IPC/renderer/PlayWire (следующие этапы).
