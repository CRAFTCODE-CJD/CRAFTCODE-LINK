# RP-04 — Play transport v2: стабильная связь и расширенный ввод

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-04 (только этот этап; RP-05+ не начинали)  
**Дата:** 23.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, процесс **не elevated**  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Backend (решение владельца, не менялось):** HIDMaestro 2.4.2 (форк `third-party-sources/HIDMaestro/`); в RP-04 не запускался, альтернативы не рассматривались.  
**Связанные документы:** `docs/RP-01B_STATE_MACHINE_RU.md`, `docs/RP-02_INPUT_HUB_RU.md`, `docs/RP-03_DEVICE_HOST_RU.md`, `docs/RP-01A_POC_RU.md`, handoff 01/04/05/09/11/12/13. Прошлые отчёты и evidence не переписывались.

> **Граница доказательств:** RP-04 выполнен как **L0/mock** — детерминированные unit/integration тесты на fake clock (`ManualClock`), in-process транспорт с симулятором потерь/дубликатов/джиттера и адаптер к `PlayCoordinator`/`DeviceManager` через `DeviceHostModelBackend` поверх `MockDeviceHost` (framed JSON). Реальный WebRTC/ICE, реальная сеть, Electron main/renderer, ОС, HIDMaestro runtime (`HMContext`/`CreateController`/`hmswd.exe`), `GameInputSvc`, реестр, сертификаты и службы **не запускались и не изменялись**. Реальные сетевые/игровые/драйверные проверки остаются `NOT RUN / BLOCKED` (см. §10–11).

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Версионированный контракт v2, отдельный от legacy v1; v1/unknown → typed `UNSUPPORTED/UNSUPPORTED_VERSION` без fallback | **PASS (L0)** | `src/play/transport-v2.cjs` (`negotiateVersion`, `validateV2Frame`, `decodeV2`, `encodeV2`); `tests/play-transport-v2.test.cjs` тесты №1–2 |
| Два логических канала: reliable/ordered control (`link-play-control-v2`) + unordered/fresh snapshots (`link-play-state-v2`) | **PASS (L0)** | `RELIABLE_OPS`/`SNAPSHOT_OPS`, проверка lane (`fast`) при encode/decode/receive/sample; `quick`+`edge` дубликаты не применяются дважды |
| Строгая валидация: `sessionId/hostEpoch/grantId/generation/round/slot/type/seq/edge/tick/snapshot`, размеры/типы/диапазоны/unknown fields | **PASS (L0)** | `MAX_FRAME_BYTES=2048`, control ≤1024, snapshot ≤1024 (RP-02 `validateSnapshot`), точные наборы ключей на op; forged/unknown/oversize отклоняются |
| Авторизация/привязка к authenticated peer/route/channel и текущему grant/epoch; stale/old generation/epoch/round/paused/revoked отклоняются | **PASS (L0)** | `authenticate`, `receive` (peer/route/channel/session/epoch/grant/generation/round/state), `setHostEpoch`, `disconnect`, `forceEnd`; тесты №5, №9, №10 |
| Полные снимки pad/keyboard/mouse из RP-02; короткие нажатия не теряются (edge+quick+ACK/repair); relative mouse delta ровно один раз | **PASS (L0)** | `sample`, `repair`, `#receiveInput`, `edgeSignature`; тесты №4, №6–8 (включая 1/5/10% loss/dup/jitter/reorder) |
| Full safe re-sync после потери: `SEQUENCE_ERROR` → fail-closed stop/neutral → новый grant + полный neutral snapshot на том же устройстве | **PASS (L0)** | `#abortBySequence`; тест «потеря edge + repair → sequence error → neutral/stop → полный re-sync…» |
| Heartbeat/lease/watchdog/fence; offer expiry; host switch fence (подготовка RP-05) | **PASS (L0)** | endpoint lease = coordinator `activeLeaseMs - 20`; `poll()`: своевременный pause/neutral либо coordinator expiry + stop; `syncEpoch` старого epoch до смены; тест №10 |
| Reconnect/ICE/route replace: новая auth-привязка + hello + новый grant; старые права не оживают; сессия/устройство сохраняются (neutral ≠ destroy) | **PASS (L0)** | `rebindRoute`, `disconnect`, `#neutralizeForFence` (pause→neutral→revoke); тест №9 |
| Rate limit/backpressure/queue bounds/repair limits; N04 pause с reason без разрушения сессии | **PASS (L0)** | `Rate` in/out/quick, `maxPendingEdges`, `repair` tries/window, `maxRateViolations`; тест №6 |
| Адаптер к `PlayCoordinator`/`DeviceManager`/`MockDeviceHost`: offer/accept/start/apply/pause/resume/revoke/stop/close, deadline/expiry, fencing | **PASS (L0)** | `TransportV2Host`; `DeviceHostModelBackend`; тесты №3, №10 |
| Нормализованные события/метрики без raw snapshot/клавиш/координат; `play.input.metrics` валиден по schema RP-00 | **PASS (L0)** | `onEvent` (`transport.*`), `#flushMetrics`; `validateEvent({event:'play.input.metrics',...})` в 120-мин тесте |
| Ускоренный 120-мин endurance (fake clock): 2 pad + keyboard + mouse, независимые pause video/focus/round, метрики, без утечек | **PASS (L0)** | тест №11 (7200 шагов × 1 с; 59 pause/resume; created=4, destroyed=0→4 после close) |
| 60 независимых сессий × 3 цикла grant→pause→resume→revoke→close | **PASS (L0)** | тест №12 |
| Новые тесты RP-04 | **PASS** | `node --test tests/play-transport-v2.test.cjs`: **tests 12, pass 12, fail 0, skipped 0** (~1.13 с) |
| Профильные play/model/input-hub/device-host/diagnostics/install-integrity/library-package тесты | **PASS** | **tests 126, pass 126, fail 0, skipped 0**, exit 0 (~4.30 с) |
| `node scripts/check.cjs` | **PASS** | `Syntax OK: 480 JavaScript files.`, exit 0 |
| Полный набор тестов | **PASS** | `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs`: **tests 843, pass 840, fail 0, skipped 3**, exit 0 (~118.8 с); 3 skip — существующие опциональные тесты |
| Инвентарь установки ≤128 | **PASS** | `src/install-integrity.cjs`: 126 → **127** записей (+ `BUILD-INFO.json` = **128 ≤ 128**); добавлен только `resources/app/src/play/transport-v2.cjs` |
| Legacy `PlaySession`/`protocol.cjs` (v1) и обычные звонки/UI | **PASS (регрессия)** | `session.cjs`, `protocol.cjs`, `ipc.cjs`, renderer, `device-host.cjs` не изменялись; все `play-*` тесты в полном наборе зелёные |
| Реальный WebRTC/ICE reconnect, реальная сеть/2 ПК, реальный HIDMaestro runtime, HM01–HM15/A01–A17 | **NOT RUN / BLOCKED** | см. §10–11; требуется отдельное согласие владельца (ВМ/установка/подпись) и физические стенды |

**Соблюдение ограничений:** драйвер не устанавливался; `HMContext`/`CreateController`/`hmswd.exe`/`GameInputSvc` не запускались; сертификаты/реестр/службы не изменялись; `package.json`, `package-lock.json`, `node_modules`, `third-party-sources/HIDMaestro`, `src/renderer/*`, `src/play/session.cjs`, `protocol.cjs`, `device-host.cjs`, `ipc.cjs`, `input-hub.cjs` и прошлые отчёты не изменялись; commit/push/публикаций не было; фоновые процессы не запускались и не оставлены.

---

## 1. Scope

**Сделано:**
- новый `src/play/transport-v2.cjs`:
  - константы/валидаторы v2, явная версионная переговорка (`negotiateVersion`), строгий `validateV2Frame`/`decodeV2`/`encodeV2`, `edgeSignature`;
  - `TransportV2Endpoint` — транспортная конечная точка одного аутентифицированного peer/route/channel и одного текущего grant: hello/welcome, offer/accept/start/pause/resume/revoke/stop/close, edge/state/quick, ack/beat, sample/repair, lease/watchdog, rate limit/backpressure, fencing, события/статистика;
  - `TransportV2Host` — адаптер к `PlayCoordinator`/`DeviceManager`/backend (`DeviceHostModelBackend`→`MockDeviceHost`): offer→`offerGrant`, accept→`acceptGrant`+start+beat, resume→`resumeGrant`+start+beat, edge/state/quick→`applySnapshot`→ACK, pause→`pauseGrant` (neutral, round++), revoke/stop→`revokeGrant`, close→`closeSession`, poll/watchdog/expiry, `syncEpoch` (host switch fence), `rebindRoute`/`disconnect`, нормализованные `play.input.metrics`;
- `tests/play-transport-v2.test.cjs` — 12 тестов (unit + integration + fault + 120-мин fake-clock endurance + 60 сессий);
- одна запись в `src/install-integrity.cjs` (`resources/app/src/play/transport-v2.cjs`; 127 + BUILD-INFO = 128 ≤ 128);
- `docs/RP-04_TRANSPORT_RU.md`, `docs/evidence/RP-04/transport-v2-evidence.json`, `docs/evidence/RP-04/README_RU.md`.

**Не делалось (осознанно):**
- не изменялись `src/play/session.cjs`, `protocol.cjs`, `ipc.cjs`, `device.cjs`, `device-host.cjs`, `input-hub.cjs`, `input-profiles.cjs`, `src/play/model/*`, `src/main.cjs`, `src/preload.cjs`, `src/renderer/*`, `src/diag/*` — legacy v1 рантайм и UI не затронуты;
- не подключались v2-каналы к реальному `RTCPeerConnection`/`PlayWire` рендерера (метки `link-play-control-v2`/`link-play-state-v2` определены в модуле; интеграция в Electron/WebRTC и UI — следующие этапы). `PlayWire` в `src/renderer/play-wire.mjs` не менялся;
- не подключались асинхронные `DeviceHostClient`/`HidMaestroBackend` (spawn C#/pipe) — L0-интеграция идёт через синхронный `DeviceHostModelBackend`/`MockDeviceHost`; async-мост остаётся долгом RP-03/04;
- реальный HIDMaestro runtime/установка/подпись не выполнялись;
- старый LINK Gamepad SDK/legacy window backend не удалялись (RP-07);
- не запускались фоновые процессы, install/publish/commit/push.

---

## 2. Архитектура

```
Guest (renderer/UI — будущий RP-06)                         Host (Electron main — будущая интеграция)
  TransportV2Endpoint(role='guest')                            TransportV2Host
    │ sample(snapshot) -> packets [quick(fast), edge(rel)]       ├─ TransportV2Endpoint(role='host')
    │ repair() -> [edge...]                                      ├─ PlayCoordinator (RP-01B)
    │ sendAccept/sendResume/sendRevoke/...                       │    └─ DeviceManager (RP-01B)
    ▼                                                            │         └─ backend (DeviceHostModelBackend → MockDeviceHost)
  [ordered reliable lane] link-play-control-v2  ────────────────▶│ receive(raw, ctx) — строгая валидация/fencing
  [unordered fresh lane]  link-play-state-v2    ────────────────▶│   └─ applySnapshot → coordinator → backend.applyInput
    ◀──────────────── welcome/start/pause/stop/beat/ack ─────────┘   └─ ack / stop / pause / metrics outbox
```

- **Один экземпляр `TransportV2Host` = один authenticated peer + один текущий grant** (как `ep.grant` в legacy `PlaySession`). Для режима «2 pad + keyboard + mouse» несколько экземпляров разделяют один `PlayCoordinator` (разные `peerId`/`participantId`/slot); это проверено 120-минутным тестом.
- **L0 vs реальный транспорт:** модуль не создаёт WebRTC/сокеты/процессы. На уровне реального рантайма `TransportV2Endpoint` вызывается из `PlayWire`/DataChannel-обработчиков (ordered lane и fast lane раздельно); `send()`/`sample()` возвращают готовые кадры `{lane, fast, op, raw}`, `receive(raw, {fast, peerId, routeKey, channelId})` принимает уже аутентифицированный контекст peer/route/channel.
- **Отсутствие fallback:** v1-кадр/неизвестная версия → `UNSUPPORTED/UNSUPPORTED_VERSION`; при `SEQUENCE_ERROR`/`EXPIRED`/`RATE_LIMIT`/`BACKPRESSURE` нет тихого перехода на v1, mock или legacy-путь; адаптер либо нейтрализует/завершает grant, либо возвращает typed-отказ.

---

## 3. Протокол v2

### 3.1 Версия и переговоры

- `v = 2`; поддерживаемая версия только `[2]` (`MIN_SUPPORTED_VERSION=2`, `SUPPORTED_VERSIONS=[2]`).
- `negotiateVersion({v, supported})`:
  - `{v:2, supported:[2]}` → `ok({version:2, negotiated:2})`;
  - `{v:1}`, `{v:2, supported:[1]}`, `{v:2, supported:[1,3]}`, `{v:3}`, `[1]` → `fail('UNSUPPORTED', {detail:'UNSUPPORTED_VERSION', minVersion:2, supported:[2]})` без fallback;
  - `v:'2'`, пустой/дублирующийся `supported`, не-объект → `INVALID_ARGUMENT`.
- Handshake: guest `hello {v:2, sessionId, hostEpoch, supported:[2], nonce}` → host проверяет `supported` и отвечает `welcome {negotiated:2, nonce}`; до завершения handshake любые session/grant-кадры отклоняются `NOT_AUTHORIZED/NOT_NEGOTIATED`.
- Legacy v1: `src/play/protocol.cjs` (`VERSION=1`) не изменён; v2-кадры им не декодируются (`decode(...)===null`), v1-кадр на v2 endpoint даёт `UNSUPPORTED_VERSION`; v1-клиент не может получить v2 grant. Legacy `PlaySession`-тесты проходят в полном наборе.

### 3.2 Каналы (lanes)

| Канал | Метка | Свойства | Операции |
|---|---|---|---|
| Ordered/reliable | `link-play-control-v2` | ordered, надёжный (как `link-play-control-v1` в `PlayWire`) | `hello`, `welcome`, `offer`, `accept`, `start`, `pause`, `resume`, `revoke`, `stop`, `close`, `edge`, `ack`, `beat` |
| Unordered/fresh | `link-play-state-v2` | unordered, `maxRetransmits:0` (как `link-play-state-v1`) | `state`, `quick` |

- Принадлежность кадра каналу проверяется по `fast` (`decodeV2(raw,{fast})`, `receive(raw,{fast:true})`); неверный lane → `INVALID_ARGUMENT/LANE`.
- `edge` (надёжный, с ACK/repair) несёт полный снимок перехода кнопок/клавиш; `quick` — ускоренная fast-копия того же `seq/edge`; `state` — fast-снимок без смены edge (оси/движение/дельты). Короткое нажатие/отпускание всегда формирует `edge` + (при наличии отдельного бюджета) `quick`; при нехватке out-rate edge возвращает typed `RATE_LIMIT`, а движение (`state`) может быть пропущено (`dropped:true, packets:[]`) без потери edge.

### 3.3 Кадры, поля и лимиты

Общие ограничения: JSON-строка; `MAX_FRAME_BYTES=2048`; control-кадры `≤1024`; `snapshot ≤1024`; id `[A-Za-z0-9][A-Za-z0-9_.:-]{0..63}`; `hostEpoch 0..2e9`; `generation 1..2e9`; `round 0..2e9`; `slot 1..8`; `type ∈ pad|keyboard|mouse`; `seq 1..2^31-1` (у `ack` 0..), `edge 0..`, `tick 1..` (у `ack` 0..); `reason` только из `REASON_CODES` (33 кода RP-00).

| Op | Lane | Ключи (кроме `v`, `op`) | Направление/смысл |
|---|---|---|---|
| `hello` | reliable | `sessionId, hostEpoch, supported[1..8], nonce` | guest→host: версии + nonce |
| `welcome` | reliable | `sessionId, hostEpoch, negotiated(=2), nonce` | host→guest: подтверждение v2 |
| `offer` | reliable | `sessionId, hostEpoch, grantId, generation, round, slot, type` | host→guest: приглашение grant |
| `accept` | reliable | grant-base (`sessionId, hostEpoch, grantId, generation, round, slot, type`) | guest→host: согласие |
| `start` | reliable | grant-base | host→guest: активация/возобновление (round сохраняется) |
| `pause` | reliable | grant-base + `reason` | host→guest: пауза; `round = старый+1` |
| `resume` | reliable | grant-base | guest→host: запрос возобновления из `Paused` (round = paused round) |
| `revoke`/`stop` | reliable | grant-base + `reason` | host→guest (или guest→host для собственного grant) завершение/отзыв |
| `close` | reliable | `sessionId, hostEpoch, reason` | host→guest: закрытие сессии |
| `edge` | reliable | grant-base + `seq, edge, tick, snapshot` | guest→host: переход кнопок/клавиш (полный снимок) |
| `ack` | reliable | grant-base + `seq, edge, tick` | host→guest: подтверждение применённого (seq/edge/tick) |
| `beat` | reliable | grant-base + `tick` | host→guest: heartbeat (монотонный tick) |
| `state` | snapshots | grant-base + `seq, edge, tick, snapshot` | guest→host: fast-снимок без смены edge |
| `quick` | snapshots | grant-base + `seq, edge, tick, snapshot` | guest→host: fast-копия edge-перехода |

`snapshot` — строго формат RP-02 (`src/play/model/snapshot.cjs`): `pad {type,buttons[16] 0|1,axes[4] -1..1,triggers[2] 0..1}`, `keyboard {type,keys[≤6 уникальных безопасных кодов],modifiers 0..255}`, `mouse {type,buttons 0..31,dx/dy -32767..32767,wheel -127..127}`. Запрещены неизвестные/недостающие поля, нецелые/NaN/∞, >1024 байт, комбинация `Ctrl+Shift+F9` в keyboard-снимке (`RESERVED_HOTKEY`).

### 3.4 Валидация, авторизация, анти-forged

Порядок проверки входящего кадра: размер/JSON → версия (`UNSUPPORTED_VERSION` для v1/иных целых) → allowlist `op` → lane → точный набор полей → типы/диапазоны/снимок → binding/connected (`NOT_AUTHORIZED/BINDING`) → peer/route/channel (`NOT_AUTHORIZED/ROUTE`) → session (`STALE_SESSION`) → epoch (`STALE_EPOCH`) → inbound rate (`CONFLICT/RATE_LIMIT`) → negotiated (`NOT_AUTHORIZED/NOT_NEGOTIATED`) → направление (`NOT_AUTHORIZED/DIRECTION`) → grant/generation/slot/type/round/state → tick freshness → seq/edge/правила снимка.

- Неизвестное поле/лишний ключ → `INVALID_ARGUMENT/FIELD`; неизвестный op → `UNSUPPORTED/OP`; неизвестный `reason` → `INVALID_ARGUMENT/REASON`; oversize → `INVALID_ARGUMENT/FRAME_TOO_LARGE`.
- Привязка идёт только к локально аутентифицированному `{peerId, routeKey, channelId}` (`authenticate`) и текущему grant; payload не содержит и не принимает `participantId`, `slot`-выбор хоста, device handle, пути, HWND, команды. На host `participantId` всегда берётся из `endpoint.binding.peerId`.
- Смена peer/route/channel (`authenticate` с другой тройкой) фехтует старый grant (`ROUTE_REPLACED`), сбрасывает negotiated/nonce → нужны новый hello и новый grant; старые кадры отклоняются `NOT_AUTHORIZED/ROUTE` или `STALE_GENERATION`.
- `pause/revoke/stop/close` — только из разрешённых состояний/направлений; повторные/старые кадры → `STALE_GENERATION`/`INVALID_STATE`/drop.

---

## 4. Поведение `TransportV2Endpoint`

### 4.1 Состояния grant и seq/edge/tick

- Состояния endpoint-grant: `offered → accepted → active ↔ paused → ended`; `fenced` (route/epoch/force), `stale` (watchdog), `expired` (offer deadline). Старый `grantId`/`generation`/`round` после завершения/нового grant не применяется.
- **Edge signature:** `pad → buttons.join('')`, `keyboard → sorted(keys)+'|'+modifiers`, `mouse → buttons`. В `active`:
  - `edge`/`quick` с `edge === lastEdge + 1` требуют `seq > lastSeq` и `signature ≠ lastSig` (иначе `SEQUENCE_ERROR/EDGE_MISMATCH` для edge и fast-drop для quick); применяют полный снимок и обновляют `lastEdge/lastSeq/lastSig`.
  - `state` требует `seq > lastSeq`, `edge === lastEdge` и `signature === lastSig` (попытка «протащить» кнопку без edge → fast-drop `EDGE_MISMATCH`); иначе stale/duplicate drop без применения.
  - `edge/quick` с `edge ≤ lastEdge` → duplicate/stale drop (повторный edge не применяется дважды); `edge` с gap → `SEQUENCE_ERROR/EDGE_GAP` (host fail-closed: revoke/neutral + stop); `quick` с gap → drop (`EDGE_GAP`).
  - `tick` обязан присутствовать в недавно отправленных heartbeat (`beat`) в пределах lease; иначе `EXPIRED/HEARTBEAT_TIMEOUT` (stale tick/дельта не применяется).
- **Relative mouse:** все изменения `dx/dy/wheel` идут в `state`/`edge` снимках с уникальным `seq`; host применяет каждый `seq` не более одного раза, `seq ≤ lastSeq` отбрасывается (повторная/устаревшая дельта не переигрывается), `edges` кнопок мыши идут только через edge-переходы. Поле `pan` в контракте RP-02 `snapshot.cjs` отсутствует (в RP-03 `HMMouseState.Pan=0`), поэтому покрыт `wheel` ± и `dx/dy` ± (см. §9).

### 4.2 ACK/repair, heartbeat/lease/watchdog

- Guest `sample()` при смене edge кладёт в `pendingEdges` (по умолчанию ≤16) кадр `edge` и (при наличии quick-бюджета 30/с burst 12) `quick`; `repair()` повторяет неподтверждённые `edge` старше `repairAfterMs=20` (retry 25 мс, окно 300 мс, ≤2 попыток), после чего фиксирует `transport.repair_expired` и удаляет запись. `ack` с `edge ≥` очищает очередь; `ack.seq/edge >` отправленного отклоняется (`INVALID_ARGUMENT/ACK_SEQ|ACK_EDGE`).
- Host отправляет `ack` после каждого применённого/дублирующего edge/state; `ack` привязан к grant/round; на paused/ended игнорируется как stale.
- Beat: host отправляет `beat` с монотонным `tick`; guest принимает только `tick > g.tick` (старый beat — drop), обновляет `beatDeadline = now + leaseMs`; без свежего beat guest `poll()`/`sample()` уводит grant в `stale` (`HEARTBEAT_TIMEOUT`), после чего `beat`/`sample` не оживляют права.
- Host input lease обновляется только применённым валидным кадром. `TransportV2Host` создаёт endpoint с `leaseMs = activeLeaseMs - 20` (по умолчанию 330 при 350): `poll()` при своевременном вызове успевает сделать `pauseGrant` (neutral, round++, кадр `pause`) до истечения lease координатора; при позднем poll координатор завершает grant, bridge отправляет `stop` и нейтрализует устройство. В обоих случаях сессия остаётся `Active`, устройство сохраняется `ConnectedNeutral` (не destroy), повторный ввод — только через `resume`/новый grant.
- Offer expiry: `offerDeadline = now + offerTtlMs` (host берёт `offerTtlMs` из `GrantManager`, если не задан явно); по истечении `poll()` помечает offer expired, координатор завершает `OFFER_EXPIRED`, bridge шлёт `stop`, слот освобождается, повторный offer тому же участнику работает.

### 4.3 Rate limit, backpressure, очередь

- Раздельные leaky bucket: inbound (`ratePerSec=130`, burst 100), outbound (`outRatePerSec/outRateBurst`, по умолчанию = inbound), quick (`30/s`, burst 12). Превышение → `CONFLICT/RATE_LIMIT` (`detail: RATE | SEND_RATE | EDGE_RATE | MOTION_SKIP | REPAIR_RATE`) без изменения состояния; токены восстанавливаются по fake/реальному времени.
- `TransportV2Host` считает серию rate-нарушений (`maxRateViolations=3`): при достижении порога выполняет `pauseGrant(reason='RATE_LIMIT')` + кадр `pause` + neutral (N04), сессия/остальные устройства не затрагиваются.
- Очередь edge ограничена `maxPendingEdges` (по умолчанию 16; в тесте 3): переполнение → `CONFLICT/BACKPRESSURE/EDGE_QUEUE`, `seq/edge` не растут; `peakQueue` и `queueDepth` учитываются в статистике и `play.input.metrics`. События `transport.backpressure`/`transport.rate_limited` нормализованы.

### 4.4 Reconnect / ICE / route replace / epoch

- `TransportV2Host.rebindRoute({peerId, routeKey, channelId})`: `endpoint.authenticate` при смене тройки фехтует endpoint-grant (`ROUTE_REPLACED`), сбрасывает negotiated; bridge для живого grant выполняет `pauseGrant` (neutral) → `revokeGrant` (освобождение слота, устройство остаётся `ConnectedNeutral`), очищает bindings. Сессия и устройство сохраняются; новые права — только после hello + нового offer/accept (новый `grantId`/`generation`).
- `disconnect(reason)` (например `ICE_DISCONNECTED`): endpoint отвязывается (`binding=null`, `connected=false`), negotiated сбрасывается; живой grant нейтрализуется (pause→revoke), устройство сохраняется.
- `syncEpoch()`: при росте `session.hostEpoch` (после `confirmHostSwitch`) до смены epoch на endpoint формируется `stop` старого epoch (encodeV2 с прежним `hostEpoch`), затем `endpoint.setHostEpoch(new)` фехтует grant (`HOST_SWITCH`), сбрасывает negotiated и bindings. Кадры старого epoch → `STALE_EPOCH`. В тесте host switch A→B: старый grant/устройство завершаются по контракту модели, новый хост после `acceptHostTarget` и нового consent получает новый grant и свежее устройство в epoch 2; `roomRef`/participants не меняются.

### 4.5 События и метрики

- `onEvent` получает замороженные события через `createEmitter` (исключения хука не влияют на поток). События: `transport.negotiated`, `transport.unsupported_version`, `transport.route_replaced`, `transport.disconnected`, `transport.epoch.fenced`, `transport.grant.fenced`, `transport.rejected`, `transport.dropped`, `transport.applied`, `transport.rate_limited`, `transport.backpressure`, `transport.repair`, `transport.repair_expired`, `transport.ack`, `transport.watchdog`, `transport.expired`, `transport.offer`, `transport.control`, `transport.started`, `transport.paused`, `transport.ended`, `transport.closed`, `transport.sampled`, `transport.bridge.route_replaced`, `transport.bridge.disconnected`.
- Поля событий: `role`, `op`, `code`, `detail`, `reason`, `grantId`, `generation`, `round`, `slot`, `deviceType`, `seq`, `edge`, `tick`, счётчики. **Никогда** не включаются `raw`, `snapshot`, кнопки, клавиши, `dx/dy/wheel`, пути, HWND, идентификаторы устройств ОС. Причина всегда нормализуется к `REASON_CODES` (проверяется тестами).
- `TransportV2Host` периодически (`metricsIntervalMs`, по умолчанию 1000 мс; в 120-мин тесте poll каждые 5 с) эмитит `play.input.metrics` с полями схемы RP-00: `intervalMs, reportCount, droppedCount, sequenceGapCount, queueDepth, applyP95Ms, sampleCount`; в 120-мин тесте каждое событие проверено `validateEvent({event:'play.input.metrics', category:'play/input', fields})` (ошибок нет). `applyP95Ms` в L0 синхронном mock отражает длительность применения и не является сетевым RTT/метрикой реального драйвера.

---

## 5. Интеграция `TransportV2Host` → `PlayCoordinator` / DeviceHost mock

| Метод `TransportV2Host` | Действия | Отказы/поведение |
|---|---|---|
| `offer({participantId, slot, type})` | проверка binding/negotiated/peer; `coordinator.offerGrant(actorId=hostId)`; endpoint `offer`; binding | при ошибке отправки grant отзывается; чужой `participantId` → `NOT_AUTHORIZED/PEER` |
| `receive(raw, ctx)` `accept` | `coordinator.acceptGrant(peer,…)` → endpoint `start` + `beat` (outbox) | ошибка координатора → endpoint stop / revoke / удаление binding |
| `receive` `resume` | `coordinator.resumeGrant(peer, round)` → `start` + `beat` | stale round/ошибка → stop + удаление binding |
| `receive` `edge/state/quick` (applied) | `coordinator.applySnapshot({participantId: peer, epoch, grantId, generation, round, seq, snapshot})` → `DeviceManager.applyInput` → backend `applyInput` → endpoint `ack` | ошибка модели/backend → `#abortEndpointGrant(stop)` + `revokeCoordinator` при живом grant + neutral; `ack` не отправляется; `SEQUENCE_ERROR` → `#abortBySequence` (revoke + neutral + stop) |
| `receive` dup/stale drop | ACK при `ackSuggested`, `#countDrop` | без применения и без мутации модели |
| `receive` `revoke/stop` от guest | `coordinator.revokeGrant(actorId=peer)`; binding удаляется | grant нейтрализуется/освобождается |
| `pause({reason})` | `coordinator.pauseGrant(actorId=hostId)` → endpoint `pause` с новым round | neutral, identity/handle сохраняются; ошибка отправки → forceEnd/удаление binding |
| `revoke({reason})` / `stop({reason})` | `coordinator.revokeGrant(actorId=hostId)` → endpoint `revoke/stop` | neutral + освобождение слота; устройство не destroy |
| `heartbeat()` | endpoint `beat` (tick+1) | вне active → typed отказ |
| `close({reason})` | `coordinator.closeSession()` (destroy только своих устройств) → endpoint `close` | повторный close идемпотентен |
| `poll()` | `syncEpoch`; endpoint poll (input/beat lease, offer expiry); при input-lease expiry — `pauseGrant(HEARTBEAT_TIMEOUT)`/stop; `coordinator.poll()`; остановка завершённых grant (включая не возвращённые в `report.grants`, через сверку bindings); flush `play.input.metrics` | late poll → coordinator expiry + neutral + stop; сессия Active |
| `rebindRoute` / `disconnect` | endpoint fence + `#neutralizeForFence` (pause→revoke) + bindings clear | устройство `ConnectedNeutral`, `created=1, destroyed=0`; новые права только через reauth+hello+новый grant |
| `syncEpoch()` | stop старого epoch → `endpoint.setHostEpoch(new)` → bindings clear | `STALE_EPOCH` для старых кадров; новый grant в новом epoch |

- В L0 использован `DeviceHostModelBackend` (`src/play/device-host.cjs`) поверх in-process `MockDeviceHost`: те же framed JSON запросы/ответы, строгая валидация, слоты 1..8, XInput-ёмкость 0..3, нейтрализация/identity. Тест фиксирует `backend.peer.stats().created/destroyed` и `backend.peer.devices.get(handle).state`.
- Для 2 pad + keyboard + mouse создано 4 экземпляра `TransportV2Host`/`TransportV2Endpoint` на общем `PlayCoordinator`: задействованы слоты 1..4, XInput-индексы 1 и 2 для двух pad (физический 0 свободен, лимит 4), общие keyboard/mouse устройства; K+M эксклюзивность координатора не нарушается.
- `DeviceHostClient`/`HidMaestroBackend` (async spawn/pipe) в RP-04 не подключались (см. §9).

---

## 6. Тесты (`tests/play-transport-v2.test.cjs`, 12 тестов)

| # | Тест | Покрытие / gate |
|---|---|---|
| 1 | Версия v2, отказ v1/unknown без fallback, строгая валидация кадров/lane/размера | `negotiateVersion`, `validateV2Frame/decodeV2/encodeV2`, unknown fields/op/version, range/snapshot/`RESERVED_HOTKEY`, oversize, legacy v1/v2 несовместимость |
| 2 | v2 handshake/negotiate, v1/unknown клиент не получает grant; legacy v1-протокол без изменений | `NOT_NEGOTIATED` до hello, v1-кадр → `UNSUPPORTED_VERSION`, v1-only hello → отказ, v2 hello/welcome, `decode` v1 не читает v2 |
| 3 | apply → pause/neutral → resume/reapply → revoke → новый grant → close (`DeviceHostModelBackend`) | интеграция с координатором/mock DeviceHost, neutral ≠ destroy, identity/handle, round fencing, close destroy, события без raw snapshot |
| 4 | Relative mouse delta/buttons/wheel — ровно один раз | positive/negative dx/dy/wheel ±, duplicate/stale/reorder/seq drop, click edge+quick dedupe, stale delta не переигрывается, pendingEdges=0 |
| 5 | Защита: unknown/malformed/oversize, forged route/direction/snapshot, stale grant/epoch/round/paused/revoked | S01 + fail-closed `SEQUENCE_ERROR`, edge gap/mismatch, forged signature, state-smuggling, paused/revoked, old grant replay, события без raw |
| 6 | Rate limit, backpressure/queue bounds, repair limits, N04 pause с reason | inbound limit + refill, series violations → pause `RATE_LIMIT` + neutral, guest out-rate edge not silently lost, motion skip, `maxPendingEdges`, ACK/repair window/tries, `transport.repair_expired` |
| 7 | N01: reorder/duplicate/loss/jitter 1/5/10% | 12 коротких нажатий/отпусканий, jitter 0..70 мс, drop/dup/reorder, repair; transitions `[1,0]×12`, seq строго растут, 0 ошибок, created=1, destroyed=0, pendingEdges=0 |
| 8 | N01: потеря edge + repair → sequence error → neutral/stop → полный re-sync | потерянный edge 1, edge 2 → `EDGE_GAP` → stop/neutral; новый grant/поколение, полный neutral snapshot на том же handle, created=1 destroyed=0, старый edge `STALE_GENERATION` |
| 9 | N02/S01: route replace + ICE reconnect | `rebindRoute`/`disconnect` → pause→neutral→revoke, `ROUTE_REPLACED`/`ICE_DISCONNECTED`, session Active, same handle/identity, старые route/grant/epoch отклонены, reauth+hello+новый grant, полный снимок |
| 10 | Watchdog/lease (своевременная пауза и поздний expiry), offer expiry, host switch fence | lease 350/endpoint 330: pause+neutral на 330 мс, resume round 1; late poll 400 мс: expiry+stop+neutral; offer expiry `OFFER_EXPIRED`; host switch epoch 2: stop старого epoch, `STALE_EPOCH`, offer до consent запрещён, новый grant/устройство в epoch 2, roomRef/participants сохранены |
| 11 | N03 120 мин fake clock: 2 pad + keyboard + mouse, независимые pause video/focus/round, метрики, без утечек | 7200 шагов × 1 с; 59 циклов pause/resume (`VIDEO_UNAVAILABLE`/`HOST_FOCUS_LOST`/`TURN_EXPIRED`/`USER_REVOKE`), paused `ConnectedNeutral`, остальные `ConnectedActive`; 5760 `play.input.metrics` валидны по schema; created=4, destroyed=0→4, `pendingEdges=0`, `rejected=0`, `watchdog=0` |
| 12 | N03: 60 независимых сессий × 3 цикла grant→pause→resume→revoke→close | 180 циклов, `created=1`/`destroyed=1` на сессию, history ≤64, pendingEdges=0, 360 применённых снимков |

Тест 7 использует детерминированный LCG и симулятор сети (`FaultLink` в тесте) для обеих сторон (включая ACK/beat); порог 10% применяется и к control, и к snapshot-кадрам — это жёстче реального ordered SCTP, поэтому repair/quick проверяются с запасом. В тесте 6 и 11 лимиты rate/lease масштабированы под fake clock; продакшн-дефолты (130/100, lease 350, edge queue 16, repair 20/25/300/2, offer 40000) остаются в константах модуля и покрыты тестами 3–5, 8–10.

---

## 7. Файлы

| Путь | Действие | Содержание |
|---|---|---|
| `src/play/transport-v2.cjs` | создан | v2 протокол/валидаторы/переговоры, `TransportV2Endpoint`, `TransportV2Host`; 98 419 B, SHA-256 `5334fa10214f71cf881a0168d08061f56e09d70344f7cbddbe18e321c2443709` |
| `tests/play-transport-v2.test.cjs` | создан | 12 тестов RP-04; 81 048 B, SHA-256 `95f479ca9f1e3a2c8539d878db0374422ee1b2c59ad4122fb647478d49d75503` |
| `src/install-integrity.cjs` | изменён (+1 запись) | `resources/app/src/play/transport-v2.cjs`; 127 записей (+BUILD-INFO = 128 ≤ 128) |
| `docs/RP-04_TRANSPORT_RU.md` | создан | этот отчёт |
| `docs/evidence/RP-04/transport-v2-evidence.json` | создан | машиночитаемые свидетельства |
| `docs/evidence/RP-04/README_RU.md` | создан | индекс evidence |

**Не изменялись:** `src/play/session.cjs`, `protocol.cjs`, `ipc.cjs`, `device.cjs`, `device-host.cjs`, `input-hub.cjs`, `input-profiles.cjs`, `src/play/model/*`, `src/renderer/*`, `src/diag/*`, `src/main.cjs`, `src/preload.cjs`, `package.json`, `package-lock.json`, `node_modules`, `third-party-sources/HIDMaestro/*`, `native/*`, прошлые отчёты/evidence. Коммитов/push не было.

---

## 8. Фактические команды и результаты (23.12.2026)

Окружение: Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, 8 CPU, процесс не elevated.

| Команда | Результат |
|---|---|
| `node scripts/check.cjs` | **PASS**, exit 0: `Syntax OK: 480 JavaScript files.` |
| `node --test tests/play-transport-v2.test.cjs` | **PASS**, exit 0: tests **12**, pass **12**, fail **0**, skipped **0** (~1127.0 мс) |
| `node --test tests/play-transport-v2.test.cjs tests/play-state-machines.test.cjs tests/play-session.test.cjs tests/play-ipc.test.cjs tests/play-controller.test.mjs tests/input-hub.test.cjs tests/device-host.test.cjs tests/diagnostics.test.cjs tests/install-integrity.test.cjs tests/library-package.test.cjs` | **PASS**, exit 0: tests **126**, pass **126**, fail **0**, skipped **0** (~4299.1 мс) |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | **PASS**, exit 0: tests **843**, pass **840**, fail **0**, skipped **3** (~118826.9 мс); 3 skip — существующие опциональные тесты (`optional local archive imports…` ×2, `native bridge exposes only loopback credentials…`) |
| `node -e` инвентарь `src/install-integrity.cjs` | **PASS**: `components=127`, `withBuildInfo=128`, `limit=128`, `hasTransport=true` |
| `node -e` JSON-parse evidence | **PASS**: `evidence json ok RP-04 843` |

Журналы прогонов — только в `%TEMP%\opencode` (`rp04-focused.log`, `rp04-full.log`, `rp04-full-final.log`, `rp04-new-only.log`, `rp04-n03.log`); в репозиторий логи/бинарники не копировались. Фоновых процессов не осталось.

---

## 9. Ограничения, риски и долги

1. **L0, не реальный транспорт/сеть.** `TransportV2Endpoint` не подключён к `RTCPeerConnection`/`PlayWire`/Electron IPC; метки `link-play-control-v2`/`link-play-state-v2` и обработка `receive(raw,{fast,peerId,routeKey,channelId})` готовы для интеграции, но реальный WebRTC/SCTP, NAT/relay, backpressure `bufferedAmount`, порядок/потери DataChannel на физической сети не измерялись. `src/renderer/play-wire.mjs` не изменялся (UI вне RP-04).
2. **Async `DeviceHostClient`/`HidMaestroBackend` не подключены.** L0-интеграция проверена через синхронный `DeviceHostModelBackend`→`MockDeviceHost`; реальный spawn C# DeviceHost/pipe, таймауты/очереди async-клиента и `HidMaestroBackend` остаются долгом RP-03/04 (подключение к планировщику/Electron — при интеграции).
3. **Реальный HIDMaestro runtime — `NOT RUN / BLOCKED`.** На этом ПК драйвер не установлен; `HMContext`/`CreateController`/`hmswd.exe`/системное перечисление XInput/HID K+M не запускались. Нужны отдельные согласия владельца: ВМ для HM01–HM15/A01–A17, production-подпись (A04). Без этого нельзя заявлять системный ввод/игровые проверки.
4. **`pan` в mouse-снимке.** Контракт RP-02 `snapshot.cjs` содержит `dx/dy/wheel` и не содержит отдельного `pan`; в RP-03 `HMMouseState.Pan=0`. В v2 покрыты `dx/dy` ± и `wheel` ± (вертикальная прокрутка/панорама), отдельный `pan` потребует расширения `snapshot.cjs`+DeviceHost (отдельное решение, не сделано).
5. **Метрики/диагностика.** `play.input.metrics` валидируется схемой RP-00; события `transport.*` пока не входят в `src/diag/schema.cjs` (namespaced внутренние события; интеграция в diagnostics manager/схему — при подключении v2 к рантайму). `applyP95Ms` в L0 — синхронная длительность mock-применения, не сетевой RTT; реальные p50/p95/p99 и 120-минутный N03 на двух ПК — NOT RUN.
6. **Граница lease/expiry в координаторе.** При точном совпадении `now == leaseDeadline` ленивое истечение чужого grant внутри `grants.admitInput` может привести к `STALE_GENERATION` (precheck `applySnapshot`) вместо `EXPIRED`; bridge в любом случае fail-closed (abort/neutral/stop). В endurance-тесте это учтено корректным запасом lease (4 с при шаге 1 с и обновлении ≤2 с). **[уточнение 24.12.2026]:** TD-A16 (граница lease/expiry) на baseline `e260379` был OPEN; исправление внесено и проверено host-тестами 24.12.2026 (13 профильных файлов 142/142; полный набор 859: 856 pass, 3 env skip, 0 fail; см. `docs/evidence/debt-fix/host-tests.json`). Конкретно: `PlayCoordinator.applySnapshot`/`#liveGrantForSwitch`, `GrantManager.admitInput`, `TurnManager.accept/extend/returnTurn`, `TransportV2Endpoint` (`>`→`>=`), `MockDeviceHost._apply`; тесты на `now == leaseDeadline` и «чужой grant истёк → EXPIRED, не STALE_GENERATION». См. `docs/TECH_DEBT_REGISTER_RU.md` (TD-A16).
7. **Один grant на endpoint.** Как и legacy `PlaySession`, одна точка обслуживает один текущий grant; для 2 pad + K+M используется несколько экземпляров на общий координатор. Мультиплексирование нескольких grant в одном канале/peer (если понадобится) — отдельное расширение.
8. **Инвентарь 128/128.** Свободных слотов в `src/install-integrity.cjs` больше нет (127 файлов + BUILD-INFO). Любой новый `src/play/*.cjs`/`src/*` потребует консолидации или согласованного изменения лимита в installer/`integrity.go` (сейчас не делалось).
9. **Host switch — только fence-подготовка.** В RP-04 проверено фехтование epoch/stop старого epoch/новый grant в epoch 2 на уровне `PlayCoordinator`+bridge. Полная транзакция смены GameHost (propose/confirm/rollback, UI/оверлей, topology/relay, три клиента) — RP-05.
10. **Legacy v1 и SDK не удалялись.** `PlaySession`/`protocol.cjs`/`device.cjs`/`link-play.exe` и старый LINK SDK остаются до RP-07; v2 работает параллельно и не даёт v1-клиентам автоматических прав.

---

## 10. Gate N01–N04 / S01 (L0) и что NOT RUN

| Gate | Статус (L0) | Доказательство | Что остаётся NOT RUN |
|---|---|---|---|
| **N01** packet reorder/duplicate/loss/jitter | **PASS (L0)** | тесты №7 (1/5/10%), №8 (loss→resync) | реальная сеть/L1–L5, реальные потери WebRTC |
| **N02** ICE transient/reconnect, route replace | **PASS (L0)** | тест №9 | реальный `RTCPeerConnection`/ICE/relay, 2 ПК |
| **N03** 120 мин | **PASS (L0, ускоренно)** | тесты №11 (7200 шагов fake clock), №12 (60 сессий) | реальные 120 мин на двух ПК Win10/11, реальные устройства/игра |
| **N04** rate/buffer overflow | **PASS (L0)** | тест №6 | реальный `bufferedAmount`/сеть/нагрузка |
| **S01** unauthenticated/junk/replay/stale peer | **PASS (L0)** | тесты №1, №5, №9 | реальный peer/identity слой/сертификаты |
| L1–L5, V01–V06, K01–K03, T01–T04, H01–H03, U01–U04, S02–S04, C01–C02, R01, HM01–HM15, A01–A17 | **NOT RUN / BLOCKED** | — | требуются согласия владельца (ВМ/установка/подпись/физические ПК), реальные устройства и игра; не заявляются как PASS |

---

## 11. Следующий шаг — RP-05 (независимый GameHost и переключение между компьютерами)

Предпосылки RP-04 (L0) выполнены; реальные L1–L5/драйверные gates остаются `BLOCKED` до согласия владельца.

1. **RP-05 host switch transaction:** `propose/confirm → old neutral/revoke → fence new epoch → new host target consent → bind/new grants → active`; отказ/таймаут/rollback → safe pause без старых прав; UI/оверлей причин и прогресса; три клиента A→B→C→A при сохранении voice/chat/media (независимость RoomOwner/MediaCoordinator/GameHost/StreamPublisher).
2. **Топология/auth endpoint:** согласовать игровой endpoint для guest-to-guest на аутентифицированных соединениях (возможный relay с ограничением/e2e auth), не пересылать управление произвольным peer; интеграция v2-каналов в `PlayWire`/WebRTC и `PlaySession`-фасад/Electron IPC (без поломки legacy звонков).
3. **Async DeviceHost:** подключить `DeviceHostClient`/`HidMaestroBackend` к планировщику/очередям, `emergencyStop` из локального контроллера/хоткея (Ctrl+Shift+F9), диагностика DeviceHost/watchdog/ошибок без сырых отчётов; после ВМ-гейта — READY-ветка и системное перечисление.
4. **Реальные gates:** после отдельного согласия — ВМ HIDMaestro (HM01–HM15, A01–A17), затем два физических ПК (N01–N04, S01–S04, R01), и только затем RP-07 cleanup/подпись/поставка (RP-08). До этого не заявлять production-ready/системный ввод.
