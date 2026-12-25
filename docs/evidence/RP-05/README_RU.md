# Evidence RP-05 — Independent GameHost, auth-endpoint and host switch

**Дата:** 23.12.2026  
**Уровень доказательств:** **L0/mock** — детерминированные unit/integration тесты на fake clock (`ManualClock`), in-process fake transport (`TransportV2Endpoint`/`TransportV2Host`) и `DeviceHostModelBackend` → `MockDeviceHost` (framed JSON). Реальные 3 ПК, LAN/WAN/relay/WebRTC/медиа, Electron renderer, ОС, HIDMaestro runtime (`HMContext`/`CreateController`/`hmswd.exe`), `GameInputSvc`, реестр, сертификаты и службы **не запускались и не изменялись**. Процесс не elevated.

| Файл | Содержание |
|---|---|
| `host-switch-evidence.json` | Машиночитаемые свидетельства: окружение, статусы, файлы и SHA-256, инвентарь 127/128 (без изменений), команды/результаты (check 481 файл; host-switch 11/11; transport-v2 12/12; профильные 172/172; полный набор 854/851/0/3, exit 0), покрытие H01–H03, auth-endpoint, v2 protocol, ограничения и NOT RUN/BLOCKED. |

Основной отчёт: `docs/RP-05_HOST_SWITCH_RU.md`.

## Ключевые факты

- `node scripts/check.cjs`: `Syntax OK: 481 JavaScript files.`, exit 0.
- `node --test tests/host-switch.test.cjs`: tests **11**, pass **11**, fail **0**, skipped **0**, exit 0 (~0.31 с).
- `node --test tests/play-transport-v2.test.cjs`: tests **12**, pass **12**, fail **0**, skipped **0**, exit 0 (~1.19 с).
- Профильные play/model/hub/device-host/transport-v2/diagnostics/install-integrity/library-package + peer-media/direct-profile/direct-media-lane: tests **172**, pass **172**, fail **0**, skipped **0**, exit 0 (~8.84 с).
- Полный набор `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs`: tests **854**, pass **851**, fail **0**, skipped **3**, exit 0 (~122.81 с); 3 skip — существующие опциональные тесты.
- Инвентарь установки: `src/install-integrity.cjs` не изменялся; components **127**, с `BUILD-INFO.json` = **128 ≤ 128**; новых `src/*` файлов нет.

## Изменённые/созданные файлы RP-05

- `src/play/model/game-session.cjs` — `hostDisconnected`, wire `switchId`/replay.
- `src/play/model/coordinator.cjs` — `GameHostDirectory`, `authorizeGameRoute`, `hostDisconnected`, reason-коды.
- `src/play/model/index.cjs` — экспорт auth-класса/функции.
- `src/play/transport-v2.cjs` — v2 host switch команды/состояние/события, `TransportV2Host` методы, `GameHostAuth`.
- `src/direct/service.cjs` — `gameControlRoute` (direct/tunnel/relay, обязательный `authorize`).
- `src/direct/ipc.cjs` — `gameRoute` (playRoute/playLobby/roomControlRoute не тронуты).
- `tests/host-switch.test.cjs` — 11 тестов RP-05.
- `docs/RP-05_HOST_SWITCH_RU.md`, `docs/evidence/RP-05/*`.

## Не запускалось (NOT RUN / BLOCKED)

- Реальные 3 ПК, LAN/WAN/relay/WebRTC/ICE, реальные голос/чат/медиа-потоки и экран при смене хоста.
- Реальный relay data path для guest-to-guest и end-to-end проверка на физической сети.
- Реальный HIDMaestro runtime, установка драйвера, production-подпись, HM01–HM15, A01–A17.
- Async `DeviceHostClient`/`HidMaestroBackend` spawn/pipe, глобальный emergency hotkey.
- UI/оверлей/Shift+Ё/захват окна игры (RP-06), удаление legacy SDK (RP-07), release QA (RP-08).
