# RP-05 — Независимый GameHost, auth-endpoint и транзакция переключения хоста

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-05 (только этот этап; RP-06+ и UI не начинали)  
**Дата:** 23.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, процесс **не elevated**  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Backend (решение владельца, не менялось):** HIDMaestro 2.4.2 (форк `third-party-sources/HIDMaestro/`); в RP-05 не запускался, альтернативы не рассматривались.  
**Связанные документы:** `docs/RP-01B_STATE_MACHINE_RU.md`, `docs/RP-02_INPUT_HUB_RU.md`, `docs/RP-03_DEVICE_HOST_RU.md`, `docs/RP-04_TRANSPORT_RU.md`, handoff 01/04/05/09/11/12/13. Прошлые отчёты и evidence не переписывались.

> **Граница доказательств:** RP-05 выполнен как **L0/mock** — детерминированные unit/integration тесты на fake clock (`ManualClock`), in-process fake transport (`TransportV2Endpoint`/`TransportV2Host`) и mock DeviceHost (`DeviceHostModelBackend` → `MockDeviceHost`, framed JSON). Реальные 3 ПК, LAN/WAN/relay/WebRTC/ICE, реальные голос/медиа-потоки и экран, Electron main/renderer, ОС, HIDMaestro runtime (`HMContext`/`CreateController`/`hmswd.exe`), `GameInputSvc`, реестр, сертификаты и службы **не запускались и не изменялись**. Реальные сетевые/игровые/драйверные проверки остаются `NOT RUN / BLOCKED` (см. §8–9). UI/оверлей и интеграция с рендерером — RP-06.

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Роли `RoomOwner`/`MediaCoordinator`/`VoiceRoom` и `GameHost` разделены; любой участник (в т.ч. гость) может предложить и подтвердить GameHost | **PASS (L0)** | `GameHostDirectory` (`src/play/model/coordinator.cjs`), `GameSession`/`PlayCoordinator`; `tests/host-switch.test.cjs` H01 (включая сессию, где GameHost — обычный гость `C`, а RoomOwner — `A`), H02 |
| Гостевой auth-endpoint: `GameHostDirectory`/`authorizeGameRoute`/`GameHostAuth`, привязка к аутентифицированному peer/route/channel/device/identity/текущему `hostEpoch`; отказ чужим/старому маршруту; получатель обязан совпадать с GameHost | **PASS (L0)** | `src/play/model/coordinator.cjs`, `src/play/transport-v2.cjs` (`GameHostAuth`), `tests/host-switch.test.cjs` «Guest-to-guest auth» (direct + relay, 14 deny-кейсов, endpoint binding) |
| Безопасная интеграция в живой сервис: `DirectService.gameControlRoute` + `directIPC.gameRoute`; `roomControlRoute`/`playRoute`/`playLobby` не изменены | **PASS (L0)** | `src/direct/service.cjs`, `src/direct/ipc.cjs`; `tests/host-switch.test.cjs` «gameControlRoute» (direct guest-to-guest, admitted tunnel без `room.role`, relay с явным `authorize`); `tests/peer-media.test.cjs`, `tests/direct-*.test.cjs` зелёные |
| Транзакция переключения GameHost: `propose/confirm → old neutral/revoke → fence hostEpoch → new target consent → new grants → active` | **PASS (L0)** | `src/play/model/game-session.cjs`, `coordinator.cjs`; H01/H02/H03 `tests/host-switch.test.cjs`; H01 v2 wire |
| Ошибка/таймаут/reject/отключение старого или нового хоста → safe pause/rollback без возврата старых прав; повторный вход только с явным consent | **PASS (L0)** | `GameSession.hostDisconnected`, `PlayCoordinator.hostDisconnected`; H03 (timeout до/после fence, reject, disconnect old/new mid-switch, active host disconnect, stale disconnect `STALE_EPOCH`); H03 v2 wire (timeout, old/new disconnect, `host_abort`) |
| Старые команды/пакеты/epoch/grant отвергаются (`STALE_EPOCH`/`STALE_GENERATION`/`HOST_SWITCH`/`INVALID_STATE`) | **PASS (L0)** | H01/H02/H03 модель + H01/H02/H03 v2; устройство старой эпохи уничтожается (`HOST_SWITCH`) до активации нового grant-а; `STALE_EPOCH` на старых кадрах |
| Voice/room/chat/media/`roomRef` и атрибуты участников не мигрируют и не прерываются намеренным host switch | **PASS (L0)** | H01: `roomRef`, `participants` (`roomOwner`/`mediaRole`), симулированные voice/chat/media объекты неизменны; события `room.*`/`media.*`/`voice.*`/`chat.*` отсутствуют |
| 20 последовательных смен хоста без double-host/stale/утечек | **PASS (L0)** | H02 модель (20 смен, epoch 21, backend created=21/destroyed=21 после close, история ≤64) и H02 v2 wire (20 циклов, created=20/destroyed=20, живых grant/устройств 0, old epoch frames отвергнуты) |
| V2 host switch команды: `host_propose`, `host_confirm`, `host_fence`, `host_activate`, `host_abort`; строгая валидация ключей/типов/lane/epoch/участников; события/причины через `onEvent` без raw input | **PASS (L0)** | `src/play/transport-v2.cjs` (`OP_KEYS`, `validateV2Frame`, `TransportV2Endpoint.#sendHostSwitch/#receiveHostSwitch`, `TransportV2Host`); тест «v2 host switch protocol», H01/H02/H03 v2, guest-initiated propose, `GameHostAuth` wire |
| Legacy v1/клиент без v2 не получает прав; обычные `PlaySession`/play-* тесты — регрессия | **PASS (L0)** | `tests/play-transport-v2.test.cjs` (12/12), `tests/play-session.test.cjs`, `tests/play-ipc.test.cjs`, `tests/play-controller.test.mjs`, `tests/play-state-machines.test.cjs`; legacy `protocol.cjs` не читает v2 кадры и не даёт fallback |
| Новые тесты RP-05 | **PASS** | `node --test tests/host-switch.test.cjs`: **tests 11, pass 11, fail 0, skipped 0** (~0.31 с) |
| Профильные play/model/hub/device-host/transport-v2/diagnostics/install-integrity/library-package + direct/service | **PASS** | **tests 172, pass 172, fail 0, skipped 0**, exit 0 (~8.84 с) |
| `node scripts/check.cjs` | **PASS** | `Syntax OK: 481 JavaScript files.` (было 480 + `tests/host-switch.test.cjs`), exit 0 |
| Полный набор тестов | **PASS** | `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs`: **tests 854, pass 851, fail 0, skipped 3**, exit 0 (~122.81 с); 3 skip — существующие опциональные тесты |
| Инвентарь установки ≤128 | **PASS (без изменений)** | `src/install-integrity.cjs`: **127** записей (+ `BUILD-INFO.json` = **128 ≤ 128**); новых `src/*` файлов нет, инвентарь не менялся |
| Реальные 3 ПК / LAN/WAN/relay / WebRTC / медиа / HIDMaestro runtime / HM01–HM15 / A01–A17 | **NOT RUN / BLOCKED** | см. §8–9; требуются отдельные согласия владельца и физические/ВМ стенды |

**Соблюдение ограничений:** драйвер не устанавливался; `HMContext`/`CreateController`/`hmswd.exe`/`GameInputSvc` не запускались; сертификаты/реестр/службы не изменялись; `package.json`, `package-lock.json`, `node_modules`, `third-party-sources/HIDMaestro`, `src/renderer/*`, `src/play/session.cjs`, `src/play/protocol.cjs`, `src/play/device.cjs`, `src/play/device-host.cjs`, `src/play/input-hub.cjs`, `src/play/input-profiles.cjs`, `src/play/ipc.cjs`, `src/diag/*`, `native/*` не изменялись; прошлые отчёты/evidence не переписывались; commit/push/публикаций не было; фоновые процессы не запускались и не оставлены.

---

## 1. Scope

**Сделано:**
- **Модель (`src/play/model/`):**
  - `game-session.cjs`: `hostDisconnected({participantId, reason})` — отключение старого/нового хоста mid-switch → abort/safe pause (epoch bump до fence; без возврата старых прав); отключение активного GameHost → epoch bump + сброс target consent + safe pause; `proposeHostSwitch` принимает свежий wire `switchId` (replay отвергается `STALE_GENERATION/SWITCH_REPLAY`).
  - `coordinator.cjs`: `hostDisconnected({participantId, reason, epoch})` — epoch-фехтование события (старое отключение `STALE_EPOCH`), отзыв/нейтрализация grant-ов, `#syncEpoch` (destroy старых устройств `HOST_SWITCH`); `applyInput` при `SwitchingHost`/`Closed` возвращает `HOST_SWITCH`/`SESSION_CLOSED`; `proposeHostSwitch` пробрасывает `switchId`; **`GameHostDirectory`** и **`authorizeGameRoute`** — реестр независимых игровых ролей/маршрутов (peer/route/channel/device/identity/epoch, direct/relay, fence по epoch, deny-события).
  - `index.cjs`: экспорт `GameHostDirectory`, `authorizeGameRoute`.
- **Транспорт v2 (`src/play/transport-v2.cjs`):**
  - новые reliable op-ы `host_propose`, `host_confirm`, `host_fence`, `host_activate`, `host_abort` в `HOST_SWITCH_OPS`/`OP_KEYS`/`RELIABLE_OPS`, строгая валидация (`validateV2Frame`/`decodeV2`/`encodeV2`) и lane-проверка;
  - `TransportV2Endpoint`: состояние `hostSwitch` (`proposed → confirmed → fenced → completed/aborted`, expiry по `switchTimeoutMs`), `#sendHostSwitch`/`#receiveHostSwitch`, `rollbackHostSwitch`, `hostSwitchSummary`, события `transport.host_switch.*`/`transport.epoch.fenced`/`transport.grant.fenced` с нормализованными причинами;
  - `TransportV2Host`: методы `proposeHostSwitch`, `confirmHostSwitch`, `acceptHostTarget`, `announceHostActivation`, `rejectHostSwitch`, `abortHostSwitch`, `disconnectParticipant`, `authenticatePeer`; `syncEpoch` формирует `stop` старой эпохи + `host_fence` (при wire-подтверждённом switch); `poll` обрабатывает `host-switch` expiry и `sessionAborted` → `host_abort`; опциональная интеграция `gameAuth` (offer/accept/input только по привязанному маршруту);
  - `GameHostAuth` — обёртка над `GameHostDirectory` для привязки `TransportV2Endpoint` binding (peer/route/channel/device/identity/epoch) + `authorizeEndpoint`.
- **Живой сервис (безопасная интеграция, без переписывания):**
  - `src/direct/service.cjs`: `gameControlRoute(peer, {sessionId, hostEpoch, hostId, fromParticipantId, authorize})` — direct guest-to-guest link, admitted tunnel (без проверки `room.role==='host'`), guest control route, ограниченный relay через voice-host; получатель обязан совпадать с `hostId`; `authorize` обязателен (default deny);
  - `src/direct/ipc.cjs`: `gameRoute(peer, context)`; `playRoute`, `roomControlRoute`, `playLobby` не изменены.
- **Тесты:** `tests/host-switch.test.cjs` — 11 тестов (H01–H03 модель, auth-endpoint, service route, v2 протокол/валидация, H01/H02/H03 v2 wire, `GameHostAuth` wire, guest-initiated propose/abort).
- **Документация/evidence:** этот отчёт, `docs/evidence/RP-05/host-switch-evidence.json`, `docs/evidence/RP-05/README_RU.md`.

**Не делалось (осознанно):**
- не изменялись `src/play/session.cjs`, `protocol.cjs`, `device.cjs`, `device-host.cjs`, `input-hub.cjs`, `input-profiles.cjs`, `ipc.cjs`, `src/renderer/*` (`peer.mjs`, `play-wire.mjs`, `app.mjs`), `src/main.cjs`, `src/preload.cjs`, `src/diag/*`, `native/*`, `src/install-integrity.cjs`;
- не подключались v2 host switch команды к реальному `RTCPeerConnection`/DataChannel/`PlayWire`/IPC рендерера (UI — RP-06); широковещательная доставка control-кадров в реальном транспорте не реализовывалась (L0-стенд доставляет broadcast вручную);
- реальный relay-транспорт для guest-to-guest не строился: реализована и проверена модель авторизации/выбора маршрута (direct/tunnel/relay scope) с обязательным `authorize`; фактическая пересылка relay-трафика — RP-06+;
- не запускались реальные HIDMaestro runtime/установка/подпись, не выполнялись реальные 3 ПК/LAN/WAN/WebRTC/медиа-проверки;
- старый LINK Gamepad SDK/legacy window backend не удалялись (RP-07).

---

## 2. Архитектура ролей и auth-endpoint

```
Room/Media/Voice (не изменяются host switch-ем)        Game Session (RP-05)
  RoomOwner (A)        MediaCoordinator (A)              GameHost = B (может быть гостем)
  VoiceRoom/chat/media/streamPublisher                   hostEpoch, gameTarget, targetConsent
          │                                                     │
          └──────────── независимые роли ───────────────────────┤
                                                                ▼
                                     GameHostDirectory (model, coordinator.cjs)
                                       participants[{id, roomOwner, mediaRole}]  ← только отображение
                                       routes: participant → {peerId, routeKey, channelId,
                                                              deviceId, identityId, epoch, generation, relay, via}
                                       hostId, hostEpoch
                                                                ▲
                     authorizeGameRoute(directory, request) ────┤  (pure-проверка)
                     GameHostAuth (transport-v2.cjs) ───────────┤  bindEndpoint/authorizeEndpoint
                     DirectService.gameControlRoute (service) ──┘  direct/tunnel/relay + authorize callback
```

### 2.1 `GameHostDirectory` / `authorizeGameRoute`
- `syncSession(source)` принимает `GameSession`/`PlayCoordinator`/snapshot: сверяет `sessionId` (`STALE_SESSION`), запрещает откат epoch (`STALE_EPOCH`), при росте `hostEpoch` фехтует все маршруты (`game.route.fenced`, причина `HOST_SWITCH`) и требует новой привязки; сохраняет `participants` (роли комнаты) и `roomRef` только для чтения.
- `registerRoute({participantId, peerId, routeKey, channelId, deviceId, identityId, epoch, relay, via})` — вызывается только доверенным локальным транспортом; проверяет участника, wire-id поля, epoch, замену маршрута (инкремент `generation`, старая запись `ROUTE_REPLACED`); relay-маршрут регистрируется с `relay:true` и `via`.
- `authorizeRoute({fromParticipantId, toParticipantId, peerId, routeKey, channelId, deviceId, identityId, epoch, sessionId, relay, via})`:
  - `sessionId` → `STALE_SESSION`; `epoch` → `STALE_EPOCH`; нет `hostId` → `INVALID_STATE/NO_HOST`;
  - `from`/`to` обязаны быть участниками (`NOT_AUTHORIZED/PARTICIPANT|DESTINATION_PARTICIPANT`);
  - `toParticipantId` **обязан совпадать с текущим `hostId`** (`NOT_AUTHORIZED/DESTINATION`) — управление не пересылается произвольному peer; `from===to` → `SELF`;
  - запись маршрута отправителя обязательна (`NO_ROUTE`), её epoch (`STALE_GENERATION/ROUTE_EPOCH`), `peerId/routeKey/channelId` (`ROUTE`), `deviceId` (`DEVICE`), `identityId` (`IDENTITY`), `relay/via` (`RELAY`/`VIA`);
  - `roomOwner`/`mediaRole` **не участвуют** в решении; успех → замороженный `scope` (`sessionId, hostId, hostEpoch, fromParticipantId, toParticipantId, peerId, routeKey, channelId, deviceId, identityId, routeGeneration, relay, via`);
  - отказы и успех эмитятся как `game.route.denied/authorized` с нормализованными `reason` (`STALE_GENERATION`/`ROUTE_REPLACED`/`ICE_DISCONNECTED`/`SESSION_CLOSED`/`UNKNOWN`), без сырого ввода.
- `GameHostAuth` (`transport-v2.cjs`): `syncSession`, `bindParticipant`, `bindEndpoint(participantId, endpoint, {deviceId, identityId})`, `authorizeRoute`, `authorizeEndpoint(participantId, endpoint, extra)` — берёт `binding.{peerId,routeKey,channelId}`, `endpoint.hostEpoch`, `endpoint.sessionId` и делегирует в `authorizeGameRoute`; `revokeRoute/revokeAll/roleOf/snapshot`.

### 2.2 `DirectService.gameControlRoute` (`src/direct/service.cjs`)
- Вход: `peer` (ID участника), `{sessionId, hostEpoch, hostId, fromParticipantId, authorize}`. Базовые проверки: не strict/paused, профиль/`me`/token/room есть, `peer` — участник комнаты и не `selfId`; `hostId === peer`; `authorize` — функция (иначе `null`, default deny).
- Кандидаты маршрута (без зависимости от `room.role==='host'`):
  1. **admitted tunnel** (`tunnels` + подтверждённый `grant.joined`, точное совпадение `invite/person/device/link/wire`, друг + устройство в `contact.devices`, живой `link.socket`/`wire`);
  2. **guest control route** к voice-host (`room.role==='guest'`, `guestAppearance`, `roomControlRoute` — только как один из кандидатов, не как правило ролей);
  3. **direct guest-to-guest link** (`roomContacts()[peer]` → `linksTo(person)` → живой аутентифицированный `ContactLink`/`wire` с `wireId`, устройство/identity из `link.card`);
  4. **bounded relay** через voice-host (только `room.role==='guest'`, есть живой control-канал к `room.hostId`; `relay:true, via`, без device/identity) — требует явного одобрения `authorize`.
- `authorize({sessionId, hostEpoch, fromParticipantId, toParticipantId: peer, peerId: peer, hostId, routeKey, channelId, deviceId, identityId, relay, via})` вызывается до возврата; `true`/`{ok:true}` → scope (`room, link, wire, peerId, hostId, hostEpoch, sessionId, fromParticipantId, routeKey, channelId, deviceId, identityId, relay, via`); любой отказ/исключение → `null`. В scope нет `role` звонка.
- `directIPC.gameRoute(peer, context)` доступен только при активной `directRoom`; `playRoute`/`playLobby`/`roomControlRoute` не изменены (регрессия звонков/медиа зелёная).

### 2.3 Транспортная привязка
- `TransportV2Endpoint.authenticate({peerId, routeKey, channelId})` + `GameHostAuth.bindEndpoint/authorizeEndpoint` связывают `participantId` с реальным binding-ом endpoint-а и текущей эпохой.
- `TransportV2Host` с `gameAuth` проверяет авторизацию на `offer`, `accept` и `edge/state/quick`; при отказе grant отзывается/нейтрализуется, stop отправляется, ввод не применяется. Без привязки маршрута (или после отзыва/смены epoch) новый offer/ввод отвергаются `NOT_AUTHORIZED` до backend-а.

---

## 3. Транзакция переключения GameHost

### 3.1 Модель (`GameSession` + `PlayCoordinator`)
1. **propose:** любой участник (включая гостя/`roomOwner:false`) вызывает `proposeHostSwitch({participantId, newHostId[, switchId]})`; сессия `Active → SwitchingHost`; вход блокируется (`applyInput` → `INVALID_STATE` с `reason: 'HOST_SWITCH'`, `offerGrant` → `SESSION_NOT_ACTIVE`); `hostId` и `hostEpoch` ещё старые; новый `switchId` добавляется в `usedSwitchIds` (повтор → `STALE_GENERATION/SWITCH_REPLAY`).
2. **confirm:** подтверждают только старый и новый хосты (`confirmHostSwitch` других участников → `NOT_AUTHORIZED`); при обоих подтверждениях:
   - `grants.revokeAll('HOST_SWITCH')` + `#cleanupEnded` → нейтрализация активных устройств (identity сохраняется);
   - `session.fenceHostEpoch` → `hostEpoch += 1`, `hostId = newHostId`, `gameTarget = null`, `targetConsent = null`, `inputPaused = true`, `pauseReason='HOST_SWITCH'`, событие `session.host_switch.fenced`;
   - `#syncEpoch` → `grants.fenceEpoch`, `turns.fenceEpoch`, `devices.fenceEpoch` (destroy старых устройств с `reason='HOST_SWITCH'` → backend `destroyDevice`, neutral identity), очистка bindings/slots.
   - Порядок в событиях: old neutral/revoke (`grant.transition revoked HOST_SWITCH` / `device.neutralized HOST_SWITCH`) → `session.host_switch.fenced` → `device.destroyed HOST_SWITCH`; новых grant-ов до consent нет.
3. **new target consent:** `acceptHostTarget({participantId, target, consent:true})` — только новый хост; без consent → `CONSENT_REQUIRED`, старый/чужой → `NOT_AUTHORIZED`; при успехе `Active`, `inputPaused=false`, `targetConsent` с текущим `hostEpoch`.
4. **new grants/active:** новые `offerGrant/acceptGrant` в новом `hostEpoch` создают новые устройства (`ownerEpoch` = новая эпоха, новые `deviceId/backendHandle`); старые `grantId/generation/epoch` отвергаются (`STALE_EPOCH`/`STALE_GENERATION`).

### 3.2 Ошибки/отмена/отключения
- **Таймаут до fence** (`poll`): `#abort` → `hostEpoch += 1` (старый хост остаётся `hostId`), `targetConsent=null`, `inputPaused=true`, `pauseReason='HOST_SWITCH'`, все grant-ы отозваны, старые устройства уничтожены. Старые права/пакеты мертвы (`STALE_EPOCH`/`STALE_GENERATION`). Повторный вход — только `resumeSessionInput({participantId: hostId, target, consent:true})`; без consent → `CONSENT_REQUIRED`, чужой → `NOT_AUTHORIZED`.
- **Таймаут после fence** (новый хост не подтвердил target): `hostId` остаётся новым, epoch не меняется, `gameTarget=null`, safe pause; старый хост не возвращается; resume — только новым хостом с явным consent.
- **reject до fence** (`rejectHostSwitch` старым/новым хостом): abort + epoch bump + safe pause; чужой участник → `NOT_AUTHORIZED`.
- **disconnect старого/нового хоста mid-switch** (`hostDisconnected({participantId, reason, epoch})`): до fence — abort + epoch bump + safe pause; после fence — abort без повторного epoch bump (hostId остаётся новым), safe pause; событие со старым `epoch` отвергается `STALE_EPOCH` и не влияет на новую сессию; отключение не-хоста игнорируется.
- **disconnect активного GameHost:** epoch bump + `targetConsent=null` + safe pause (`reason` нормализуется, напр. `ICE_DISCONNECTED`/`HOST_SWITCH`), grant-ы отозваны, устройства уничтожены; старые epoch/пакеты отвергаются.
- **Независимость комнаты/медиа:** `roomRef`, `participants[{id, roomOwner, mediaRole}]`, voice/chat/media не изменяются; события `room.*`/`voice.*`/`chat.*`/`media.*` не эмитятся.

### 3.3 Модель v2 wire-транзакции
```
host A (bridge к B)                    guest B                     guest C
  │ proposeHostSwitch() → host_propose    │                          │
  ├──────────── broadcast host_propose ───┼─────────────────────────►│
  │◄── host_confirm(B) [guest B] ─────────┤                          │
  │ confirmHostSwitch(A) → host_confirm(A),│                          │
  │  stop(old epoch, если grant),          │                          │
  │  host_fence(oldEpoch→newEpoch)         │                          │
  ├──────────── broadcast fence packets ───┼─────────────────────────►│
  │  (stop только своему peer)             │ guest epoch=new,         │
  │                                        │ grant fenced/ended       │
  │ новый mesh B (host-role, epoch new) ◄──┘                          │
  │ acceptHostTarget(B, target, consent) → host_activate ─ broadcast ─►│
  │ новые offer/accept/grant в новой эпохе (новые устройства)          │
```
- `TransportV2Host.receive` для `host_propose`: координатор `proposeHostSwitch({participantId: proposedBy, newHostId: toHostId, switchId})`; при отказе координатора — endpoint rollback + `host_abort`.
- `host_confirm`: `coordinator.confirmHostSwitch({participantId})`; при `ready` — `syncEpoch()` отправляет `stop` старой эпохи (если был grant) и `host_fence`, поднимает endpoint epoch и фехтует grant.
- `host_abort`: координатор `rejectHostSwitch`, `syncEpoch`, `host_abort` (frame epoch = старая/текущая, `nextEpoch` = новая/текущая) — fail-closed.
- `host_activate`: `coordinator.acceptHostTarget` (только новый хост + consent) → `host_activate` в новой эпохе; получатели фиксируют нового хоста без выдачи прав; новые grant-ы всё равно требуют hello/welcome + offer/accept.
- `TransportV2Host.poll()`: `host-switch` expiry → watchdog `host-switch-expired`; `report.sessionAborted` → `stop` + `host_abort`; `TransportV2Endpoint.poll()` истекает незавершённый host switch (`HOST_SWITCH`) и фехтует grant.

### 3.4 V2 wire-команды (`OP_KEYS`, reliable lane `link-play-control-v2`)
| Op | Ключи (кроме `v`, `op`) | Направление/смысл |
|---|---|---|
| `host_propose` | `sessionId, hostEpoch, switchId, fromHostId, toHostId, proposedBy` | любой→хост / хост→участники: предложение; `from≠to` |
| `host_confirm` | `sessionId, hostEpoch, switchId, participantId, fromHostId, toHostId` | участник→хост (и хост→новый хост): подтверждение; `participantId ∈ {from,to}` |
| `host_fence` | `sessionId, hostEpoch, switchId, fromHostId, toHostId, nextEpoch` | host→guest: `nextEpoch = hostEpoch+1`, требуется `confirmed` switch; фехтует grant и epoch |
| `host_activate` | `sessionId, hostEpoch, switchId, hostId` | host→guest (новая эпоха): фиксация нового хоста, прав не даёт |
| `host_abort` | `sessionId, hostEpoch, switchId, fromHostId, toHostId, by, reason, nextEpoch` | обе стороны: safe pause/abort; `by ∈ {from,to}`, `nextEpoch ∈ {hostEpoch, hostEpoch+1}`, `reason` из `REASON_CODES` |

- Все кадры проходят общий `decodeV2` (размер ≤2048, control ≤1024, JSON, точные ключи, типы, диапазоны) и lane-проверку (fast-lane только `state`/`quick`; host-команды на fast → `INVALID_ARGUMENT/LANE`).
- v1/неизвестная версия → `UNSUPPORTED/UNSUPPORTED_VERSION`; v1 hello/`supported:[1]` не даёт v2 grant; legacy `protocol.decode` не читает v2; v2 не читает v1 (без fallback).
- `TransportV2Endpoint` state: `hostSwitch = null | proposed → confirmed → fenced → completed | aborted`; `seenSwitches` ограничен 64 (replay → `STALE_GENERATION/SWITCH_REPLAY`); `hostSwitch` expiry по `switchTimeoutMs`. События: `transport.host_switch.proposed/confirmed/fenced/activated(completed)/aborted`, `transport.epoch.fenced`, `transport.grant.fenced`; `role`, `direction`, `switchId`, `hostId`, `hostEpoch`, `reason` (нормализованный), без raw snapshot/клавиш/координат.

---

## 4. Интеграция `TransportV2Host` ↔ `PlayCoordinator` ↔ mock DeviceHost

- `TransportV2Host` методы этапа: `proposeHostSwitch`, `confirmHostSwitch`, `acceptHostTarget`, `announceHostActivation`, `rejectHostSwitch`, `abortHostSwitch`, `disconnectParticipant`, `authenticatePeer`; прежние `offer/receive/heartbeat/pause/revoke/stop/close/rebindRoute/disconnect/poll/syncEpoch` сохранены и расширены.
- `syncEpoch()`: stop старой эпохи (если был активный grant) → `host_fence` (если wire-switch был подтверждён на endpoint) → `endpoint.setHostEpoch(target)` → очистка bindings; в RP-04-сценарии без wire-proposal поведение остановки/фехтования не изменилось (все 12 тестов RP-04 зелёные).
- `GameHostAuth` интегрируется опционально (`new TransportV2Host({..., gameAuth})`): `offer`/`accept`/ввод проверяют `authorizeEndpoint`; при отказе — stop/revoke/neutral, ввод не применяется. В H01/H02/H03 v2 и H01 wire тестах используются `TransportV2Host` + `MockDeviceHost` через `DeviceHostModelBackend`; в H02 v2 — 20 циклов с созданием/уничтожением устройств без утечек.
- L0 fake transport: `createWireConnection`/`makeMesh` в тесте создают host/guest endpoint-ы, handshake hello/welcome, offer/accept/start/beat, sample/ack; broadcast session-level control-кадров и адресную доставку grant-scoped (`stop`) моделирует тестовый harness (реальный broadcast/маршрутизация — при интеграции в рантайм/RP-06).

---

## 5. Тесты (`tests/host-switch.test.cjs`, 11 тестов)

| # | Тест | Покрытие |
|---|---|---|
| 1 | **H01 (model)**: `GameHost` независим от `RoomOwner`/Media/Voice; A→B→C→A | сессия с GameHost-гостем `C`; предложение гостем-D; old neutral/revoke до fence; destroy старой эпохи до нового grant; consent/`CONSENT_REQUIRED`; `STALE_EPOCH`/`STALE_GENERATION`; voice/chat/media/`roomRef`/participants неизменны; нет room/media событий; нормализованные reason, нет raw snapshot |
| 2 | **H02 (model)**: 20 последовательных смен | нет double-host/stale; destroy до new active; старые confirm/offer/input/accept отвергнуты; created=21/destroyed=21 после close; истории ≤64; auth-маршрут нового участника к новому хосту валиден, старый routeKey отвергнут |
| 3 | **H03 (model)**: fail/timeout/disconnect | timeout до/после fence; reject (чужой/новый хост); disconnect старого/нового хоста до/после fence; disconnect активного хоста; stale disconnect `STALE_EPOCH`; safe pause, resume только с явным consent; старые epoch/grant мертвы |
| 4 | **Guest-to-guest auth** | `GameHostDirectory`/`authorizeGameRoute`/`GameHostAuth`: привязка peer/route/channel/device/identity/epoch; 14 deny-кейсов (чужой получатель/RoomOwner-не-хост, чужие участники, нет маршрута, неверные поля, старый epoch, relay mismatch, self); relay `via`; замена/отзыв маршрута; fence epoch; `authorizeEndpoint` с реальным `TransportV2Endpoint` binding |
| 5 | **`gameControlRoute` (service)** | guest-to-guest direct (C→B, B не voice-host); default deny без authorize/отказ/исключение; устаревшая эпоха; произвольный peer/чужой/неверный hostId; blocked/wire destroyed; relay fallback через voice-host с явным `authorize`; tunnel независимо от `room.role`; grant joined=false → отказ |
| 6 | **v2 protocol/validation** | `HOST_SWITCH_OPS`, `encodeV2`/`decodeV2`/`validateV2Frame`: lane, field, same host, participant confirm, nextEpoch, abort by/reason, activate field, unknown version; legacy v1 не читает v2; v1/v2 unsupported; host-команды до negotiate → `NOT_NEGOTIATED`; `host_fence` направление (`DIRECTION`) |
| 7 | **H01 v2 wire** | A→B→C→A поверх `TransportV2Host`+`MockDeviceHost`: propose/confirm/fence/activate по wire, broadcast; stop старой эпохи/участники; старый epoch `STALE_EPOCH`; устройства старой эпохи destroyed, новые создаются в новой эпохе; события `transport.host_switch.*`; close → created=destroyed=4 |
| 8 | **H02 v2 wire** | 20 смен на fake transport: created=20/destroyed=20, живых grant/устройств 0, old epoch frames отвергнуты, старый guest endpoint не применяет ввод, pendingEdges=0, history/archive ≤64, close без утечек |
| 9 | **H03 v2 wire** | timeout до fence (`host-switch-expired`, `host_abort`, epoch bump, safe pause); disconnect старого хоста mid-switch; disconnect нового хоста после fence (новый epoch mesh, `host_abort`, safe pause); old epoch `STALE_EPOCH`; resume только с consent; новый mesh/устройства в новой эпохе |
| 10 | **`GameHostAuth` + `TransportV2Host`** | привязанный маршрут открывает offer/ввод; отзыв маршрута → ввод отвергнут (`NOT_AUTHORIZED`), grant отозван/нейтрализован; без маршрута offer запрещён; повторная привязка открывает; смена epoch фехтует маршруты; новый хост без bind не получает offer; `authenticatePeer` привязывает маршрут в epoch 2 |
| 11 | **Guest-initiated propose + abort v2** | гость C шлёт `host_propose` по wire → координатор `SwitchingHost`, endpoint proposed; replay того же switchId → `CONFLICT`; `abortHostSwitch` → `stop`+`host_abort`, epoch 2, safe pause, старые epoch/права отвергнуты, resume с consent, новый mesh |

---

## 6. Файлы

| Путь | Действие | Содержание / SHA-256 |
|---|---|---|
| `src/play/model/game-session.cjs` | изменён | `hostDisconnected`, wire `switchId`/replay, `usedSwitchIds`; 21 931 B, SHA-256 `3ac673be3070cb19be9091e0b9b0c8acf3e85719a302a5b36a5c03744b9f3b6c` |
| `src/play/model/coordinator.cjs` | изменён | `GameHostDirectory`, `authorizeGameRoute`, `hostDisconnected`, проброс `switchId`, reason `HOST_SWITCH`/`SESSION_CLOSED`; 63 132 B, SHA-256 `4388c8647381b2927e834ae5d11a823b67aa4d50ac5de0ba851d17180edd008c` |
| `src/play/model/index.cjs` | изменён | экспорт `GameHostDirectory`, `authorizeGameRoute`; 2 101 B, SHA-256 `d3b0857a95763f046e7f9e34c62ac8b4644e80447ce27a2352bbe0e15c205868` |
| `src/play/transport-v2.cjs` | изменён | 5 host-switch op-ов/валидация, endpoint host switch state/expiry/события, `TransportV2Host` методы/poll/syncEpoch/gameAuth, `GameHostAuth`; 140 263 B, SHA-256 `9071608a3b2ef19ec4e306220d08376a09dd2d315f71447ef2ed7ae38f69b932` |
| `src/direct/service.cjs` | изменён (+`gameControlRoute`) | direct/tunnel/relay guest-to-guest route + обязательный `authorize`; 70 867 B, SHA-256 `cd30f133b37969a44b1f44f77e672a23f3d1cf8a571d4acd5605d36cd8a7bdbc` |
| `src/direct/ipc.cjs` | изменён (+1 строка) | `gameRoute(peer, context)`; `playRoute`/`playLobby` без изменений; 29 920 B, SHA-256 `0b99b45c6917eef784ada290401810f3815dd804c668ab6b58c81af3ecd3b392` |
| `tests/host-switch.test.cjs` | создан | 11 тестов RP-05 (L0); 99 221 B, SHA-256 `9fd3f9e0edfaeb08912de17881519bc88c7676a9b94623fba36643d2e54fd30c` |
| `docs/RP-05_HOST_SWITCH_RU.md` | создан | этот отчёт |
| `docs/evidence/RP-05/host-switch-evidence.json` | создан | машиночитаемые свидетельства |
| `docs/evidence/RP-05/README_RU.md` | создан | индекс evidence RP-05 |

**Не изменялись:** `src/install-integrity.cjs` (127 + BUILD-INFO = 128), `src/renderer/*`, `src/play/session.cjs`, `src/play/protocol.cjs`, `src/play/ipc.cjs`, `src/play/device.cjs`, `src/play/device-host.cjs`, `src/play/input-hub.cjs`, `src/play/input-profiles.cjs`, `src/main.cjs`, `src/preload.cjs`, `src/diag/*`, `native/*`, `third-party-sources/HIDMaestro/*`, `package.json`, `package-lock.json`, `node_modules`, прошлые отчёты/evidence. Коммитов/push не было.

---

## 7. Фактические команды и результаты (23.12.2026)

Окружение: Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, процесс не elevated. Команды из `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`.

| Команда | Результат |
|---|---|
| `node scripts/check.cjs` | **PASS**, exit 0: `Syntax OK: 481 JavaScript files.` |
| `node --test tests/host-switch.test.cjs` | **PASS**, exit 0: tests **11**, pass **11**, fail **0**, skipped **0** (~0.31 с) |
| `node --test tests/play-transport-v2.test.cjs` | **PASS**, exit 0: tests **12**, pass **12**, fail **0**, skipped **0** (~1.19 с) |
| `node --test tests/host-switch.test.cjs tests/play-transport-v2.test.cjs tests/play-state-machines.test.cjs tests/play-session.test.cjs tests/play-ipc.test.cjs tests/play-controller.test.mjs tests/input-hub.test.cjs tests/device-host.test.cjs tests/diagnostics.test.cjs tests/install-integrity.test.cjs tests/library-package.test.cjs tests/peer-media.test.cjs tests/direct-profile.test.cjs tests/direct-media-lane.test.cjs` | **PASS**, exit 0: tests **172**, pass **172**, fail **0**, skipped **0** (~8.84 с) |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | **PASS**, exit 0: tests **854**, pass **851**, fail **0**, skipped **3** (~122.81 с); 3 skip — существующие опциональные тесты (как в RP-01B–04) |
| `node -e` инвентарь `src/install-integrity.cjs` | **PASS**: `components=127`, `withBuildInfo=128`, `limit=128` |
| `git status --short` / `git diff --stat` | подтверждены только перечисленные изменения RP-05 поверх незакоммиченных изменений прошлых этапов; новых `src/*` файлов нет |

Журнал полного прогона — только в `%TEMP%\opencode\rp05-full.log`; в репозиторий логи/бинарники не копировались. Фоновых процессов не осталось.

---

## 8. Ограничения, риски и долги

1. **L0, не реальный транспорт/3 ПК.** `TransportV2Endpoint`/`TransportV2Host` проверены на in-process fake transport с fake clock. Реальные `RTCPeerConnection`/SCTP/DataChannel/`PlayWire`/Electron IPC, NAT/relay, потери/джиттер физической сети, три физических ПК, голос/чат/медиа-потоки одновременно со сменой хоста — **NOT RUN**. Broadcast control-кадров host switch в реальном рантайме не реализован (в тесте доставляется harness-ом); при интеграции нужен явный ограниченный control-канал/мультикаст на аутентифицированных соединениях.
2. **Relay для guest-to-guest.** В `DirectService.gameControlRoute` реализован выбор relay-кандидата через voice-host и обязательная авторизация (`authorize`), но фактическая пересылка relay-трафика/end-to-end проверка на реальном relay не строились и не проверялись. В `GameHostDirectory` relay-маршрут отличается флагом `relay`/`via` и проверяется по тем же binding-полям, но реальный relay-слой (pinning/шифрование/маршрутизация) — долг RP-06+.
3. **UI/оверлей/интеграция рендерера — RP-06.** `src/renderer/peer.mjs`, `play-wire.mjs`, `play-panel.mjs`, IPC Electron не изменялись. `directIPC.gameRoute` добавлен, но рендерер его ещё не использует; UI-сценарий (кнопка «Играть вместе», Shift+Ё, подтверждение, прогресс/причина/отмена host switch) не реализовывался.
4. **Проверка фокуса/защищённых экранов/игры.** Модель/транспорт не знают о foreground/secure desktop/UAC; это уровень Input Hub/overlay/ОС (RP-03/06+). В L0 host switch не проверяет реальный захват окна/игру.
5. **Async `DeviceHostClient`/`HidMaestroBackend`.** L0-интеграция идёт через синхронный `DeviceHostModelBackend` → `MockDeviceHost`; реальный C# DeviceHost/HIDMaestro runtime/установка/подпись — **NOT RUN / BLOCKED** до отдельного согласия владельца (ВМ, trust-store, production-подпись); `HMContext`/`CreateController`/`hmswd.exe`/`GameInputSvc`/реестр/сертификаты/службы не запускались.
6. **Границы модели host switch.** `switchId` с wire теперь используется и в координаторе (`usedSwitchIds` ограничен 256). `host_abort` на свежем endpoint-е в новой эпохе принимается fail-closed (создаёт запись `aborted`, прав не выдаёт) — это осознанно, чтобы уведомление об отмене после fence не требовало предварительного propose на новом соединении; при реальной интеграции стоит проверить, что abort-кадр приходит только по аутентифицированному каналу нового хоста (сейчас binding/ctx/epoch проверяются до dispatch).
7. **Локальные session/voice особенности.** `DirectService.gameControlRoute` — чистый резолвер маршрута + авторизация; он не создаёт новых связей/туннелей и не заменяет `roomControlRoute`; на реальном звонке с двумя гостями без общего прямого link останется relay-кандидат, требующий явного одобрения. `roomRef`/роли участников не мигрируют; перенос voice room после ухода организатора — отдельная задача (не RP-05).
8. **Инвентарь 128/128.** Свободных слотов нет; новых `src/*` файлов не создавалось, все изменения — в существующих файлах. Дальнейшие этапы (RP-06) должны либо консолидировать существующие мелкие модули, либо согласованно менять лимит в installer/`integrity.go`/`src/install-integrity.cjs`.
9. **Legacy v1/SDK.** `PlaySession`/`protocol.cjs`/`device.cjs`/`link-play.exe` и старый LINK SDK остаются до RP-07; v2 не даёт legacy-клиентам прав (проверено), но полное удаление и cutover — RP-07 после RP-06.

---

## 9. Gate H01–H03 (L0) и что NOT RUN

| Gate | Статус (L0) | Доказательство | Что остаётся NOT RUN |
|---|---|---|---|
| **H01** A→B→C→A; voice/chat/room/media неизменны; новый хост подтверждает игру и grants | **PASS (L0)** | H01 model + H01 v2 wire + H01/H02 auth-тесты | реальные 3 ПК, реальный звонок/медиа/чат и игра одновременно; реальный host switch в UI |
| **H02** 20 последовательных смен хоста без double-host/stale/утечек; старые epoch/grant/команды отвергнуты | **PASS (L0)** | H02 model (20 смен) + H02 v2 wire (20 циклов) | реальные 20 смен на физической сети/3 ПК, длительный soak |
| **H03** fail mid-switch/timeout/disconnect → safe pause, нет автоматических прав, re-entry только с consent | **PASS (L0)** | H03 model (timeout до/после fence, reject, disconnect old/new/active, stale epoch) + H03 v2 wire (timeout, old/new disconnect, `host_abort`) | реальные обрывы ICE/сети/питания/процесса на 3 ПК, реальный watchdog драйвера |
| Guest-to-guest auth | **PASS (L0)** | тесты auth/service/`GameHostAuth` wire | реальный relay/direct между двумя гостевыми ПК, реальные identity/сертификаты |
| Legacy v1 без прав / регрессия звонков | **PASS (L0)** | v2 validation + `play-*`/`direct-*`/`peer-media` тесты | реальный старый клиент/звонок в рантайме |
| HM01–HM15, A01–A17, реальный DeviceHost/HIDMaestro, production-подпись, RP-07/08 | **NOT RUN / BLOCKED** | — | требуются отдельные согласия владельца (ВМ/установка/подпись), физические ПК и игра |

---

## 10. Следующий шаг — RP-06 (UI/UX, оверлей, глобальный Shift+Ё; доступ всем)

Предпосылки RP-05 (L0) выполнены; реальные сетевые/драйверные gates остаются `BLOCKED` до согласия владельца и стендов.

1. **UI/UX и оверлей:** боковая панель/кнопка «Играть вместе» независимо от роли/приглашения/видео; пустые состояния, создать/присоединиться/предложить себя; действия по реальной роли на бэкенде; Shift+Ё (настраиваемая, физический скан-код/раскладка), безопасное подтверждение захвата окна, выбор игры/участников; глобальный emergency Ctrl+Shift+F9; локализация RU/EN и обновление справки/примеров/роликов по `AGENTS.md`.
2. **Интеграция в Electron/renderer:** подключить `directIPC.gameRoute`/`GameHostAuth`/`TransportV2Host`-методы к `PlayWire`/DataChannel v2, control-шине комнаты и `PlayPanel`; отображать прогресс/причину/отмену host switch (`HOST_SWITCH`, `STALE_EPOCH`, `STALE_GENERATION`, safe pause) без перехвата фокуса игры; не ломать обычные звонки/стрим/чат.
3. **Реальный relay/direct auth для guest-to-guest:** ограниченный relay-канал с end-to-end проверкой привязки; реальные 3 ПК (LAN/WAN) для H01–H03, N01–N04, S01–S04, R01; при отсутствии стенда — `BLOCKED`, не заявлять L1+ PASS.
4. **Async DeviceHost/драйвер:** после ВМ-гейта HIDMaestro — READY-ветка, системное перечисление XInput/HID K+M, neutral/destroy identity, затем RP-07 cleanup SDK и RP-08 release QA.
