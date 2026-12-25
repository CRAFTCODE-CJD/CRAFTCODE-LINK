# RP-06 — UI/UX, оверлей, глобальный Shift+Ё, профили, права и слоты

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Этап:** RP-06 (только этот этап; RP-07/08 и удаление legacy SDK не начинали)  
**Дата:** 23.12.2026  
**Исполнитель:** DeepSeek v4.1 flash 1214 (subagent), Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, Electron 45.2.3, процесс **не elevated**  
**Рабочая директория:** `E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\work\CRAFTCODE-LINK`  
**Backend (решение владельца, не менялось):** HIDMaestro 2.4.2; в RP-06 не устанавливался, `HMContext`/DeviceHost/`hmswd.exe`/`GameInputSvc` не запускались.  
**Связанные документы:** handoff 01/04/05/11/12/13, `AGENTS.md`, `docs/RP-01B_STATE_MACHINE_RU.md` … `docs/RP-05_HOST_SWITCH_RU.md`. Прошлые отчёты и evidence не переписывались.

> **Граница доказательств:** RP-06 выполнен на уровне **L0 (Node, fake clock/fake shortcut/in-process) + Electron dev smoke** (реальный Electron 45.2.3, приватный AppData-профиль, Playwright-core, окно 800×600). Реальный HIDMaestro runtime/установка/подпись/службы/реестр/сертификаты, `bin/link-play.exe` (нативный оверлей в игре и оконный ввод), эксклюзивный fullscreen, реальная игра, два/три физических ПК, LAN/WAN/WebRTC-звонок — **NOT RUN / BLOCKED**. UI показывает честные статусы (`NEEDS_INSTALL` для системного драйвера, `Недоступен (Unavailable)` для отсутствующего оконного помощника) и не имитирует готовый драйвер.

---

## 0. Итоговый статус

| Направление | Статус | Подтверждение |
|---|---|---|
| Доступ к «Играть вместе» для всех (хост и гость), до старта показа/без видео; пустое состояние, создать/присоединиться/предложить себя | **PASS (L0 + Electron smoke)** | `src/renderer/play-panel.mjs`, `index.html`, `play.css`; `panelAccess()` в Node; Electron smoke: панель открывается без комнаты, пустые состояния хоста/гостя, «Предложить себя»; реальная комната на 2 ПК — **NOT RUN** |
| Действия разрешаются на backend (IPC/модель), гость не получает host-only; права pad/K/M проверяются | **PASS (L0)** | `src/play/ipc.cjs`, `src/play/session.cjs`, `src/play/protocol.cjs`, `tests/play-ui.test.mjs` (host-only отказ гостю, `modePermissions`, эксклюзивность K/M, отказ по mode/slot, pad-слоты 1–4) |
| Глобальный Shift+Ё до старта игры/показа: настраиваемая клавиша, физический код/раскладка, конфликт, без автозапуска показа | **PASS (L0 + Electron smoke)** | `Shift+\`` = VK_OEM_3 + Shift (клавиша над Tab на US/RU); `normalizeHotkey`/`hotkeyFromEvent`; реальная регистрация `globalShortcut.isRegistered('Shift+\`') === true` в Electron smoke; конфликт/резерв `Control+Shift+F9`/`Alt+F4` — Node-тесты и статус в UI |
| Emergency `Ctrl+Shift+F9` независимо от renderer | **PASS (L0, без изменений мех.)** | `register()/unregister()/emergency()` в `src/play/ipc.cjs` сохранены; `tests/play-ipc.test.cjs` (PASS) и `tests/play-ui.test.mjs`; реальный ввод в игре — **NOT RUN** |
| Оверлей: отдельный от выбора источника, не даёт прав сам по себе, глобальный вызов, статусы ошибок/конфликта, fallback | **PASS (L0)** + native **NOT RUN** | `src/play/overlay.cjs`, `overlay.js`, `src/direct/ipc.cjs` (`playLobby` для гостя), `tests/play-ui.test.mjs` (рендер без `sharing`, отказ offer без показа, `hotkey`/`unavailable`); нативный `watchGame`/`bin/link-play.exe` — **NOT RUN** (бинарник в копии отсутствует) |
| Вкладки «Игровая сессия», «Мои устройства», «Участники»; личные профили/устройства/раскладка/мёртвые зоны всегда, локально, без grant | **PASS (Electron smoke + Node)** | `index.html`, `play-controller.mjs`, `play-panel.mjs`; Electron smoke: `inputLab` с редактором профиля открывается без приглашения; смена раскладки пишется в `craftlink.controller.v1` |
| Честные статусы драйвера/устройств; отдельные статусы pad/keyboard/mouse | **PASS (Electron smoke)** | `#playPadStatus/#playKeyboardStatus/#playMouseStatus` = `NEEDS_INSTALL`; `#playDriverStatus` = `HIDMaestro: Не установлен (NEEDS_INSTALL)`; `#playHelperStatus` = `Недоступен (Unavailable)` в dev-копии |
| RU/EN для новых строк, «Справка LINK» и первые шаги RU/EN | **PASS (Node + Electron smoke)** | `l10n/en.json` (+23 ключа), `help-content.mjs`; переключение RU↔EN в Electron smoke; Node-тест ключей и текстов |
| Клавиатурная навигация/фокус, 800×600 без clipping | **PASS (Electron smoke)** | Стрелки/Home/End/Enter/Escape; viewport 784×561: `horizontalOverflow=0`, `clipped=[]` во всех вкладках и пустом состоянии гостя |
| Space — игровой ввод, не отзыв; stale/revoked grant; re-offer после истечения таймера | **PASS (L0)** | `tests/play-ui.test.mjs` (Space → бит 64 на поверхности, Esc → возврат хода; re-offer после 40 с; ask истекает через 30 с); `tests/play-session.test.cjs`, `tests/play-controller.test.mjs` зелёные |
| Новые тесты | **PASS** | `tests/play-ui.test.mjs`: 8/8; `tests/play-ui-desktop.cjs`: PASS (exit 0) |
| `node scripts/check.cjs` | **PASS** | `Syntax OK: 483 JavaScript files.` |
| Полный набор Node-тестов | **PASS** | 862 теста: 859 pass, 0 fail, 3 skip (существующие опциональные), exit 0 (~152.9 с) |
| Инвентарь установки 128/128 | **PASS (без изменений)** | Новых файлов в `src/` нет; `tests/library-package.test.cjs` (128/128) и `tests/install-integrity.test.cjs` зелёные |
| Реальные HIDMaestro runtime / 2–3 ПК / игры / нативный оверлей / эксклюзивный fullscreen | **NOT RUN / BLOCKED** | см. §7–8 |

**Соблюдение ограничений:** драйвер/`HMContext`/реестр/сертификаты/службы/`GameInputSvc` не устанавливались и не менялись; `package.json`/`package-lock.json`/`node_modules` не менялись; новых файлов `src/play/*.cjs`/`src/renderer/*` нет; `src/install-integrity.cjs` в RP-06 не менялся; прошлые отчёты/evidence не переписывались; commit/push/публикаций не было; фоновые процессы не оставлены (Electron smoke закрывает приложение и удаляет временный профиль).

---

## 1. Scope

**Сделано:**
- **UI «Играть вместе» (`src/renderer/index.html`, `play-panel.mjs`, `play-controller.mjs`, `play.css`):**
  - Кнопка `#playBtn` доступна любому участнику direct-комнаты (роль не входит в условие доступности); панель открывается глобальной клавишей и вне комнаты (состояние «Вы не в комнате»: «Создать комнату», «Присоединиться», «Мои устройства»).
  - Вкладки `role="tablist"`: **«Игровая сессия»**, **«Мои устройства»**, **«Участники»** (стрелки ←/→, Home/End, Enter; `aria-selected`, `aria-controls`; фокус сохраняется).
  - Гость без приглашения видит пустое состояние и кнопку **«Предложить себя»**; при активном приглашении — прежняя карточка согласия (предпросмотр, устройство, «Взять управление»/«Отклонить»). Гость не получает host-only элементов (выбор игры/предложение хода/отзыв).
  - Хост: выбор игры/показ, предложение хода, список выданных ходов, приглашение друга, аварийная остановка. В «Участниках» — роли комнаты, чипы прав **Геймпад / Клавиатура / Мышь**, метка «Предлагает себя», кнопки «Предложить ход»/«Отозвать» только у хоста.
  - **«Мои устройства»:** профиль управления, выбор физического геймпада, раскладка кнопок, порог стика, кнопка «Проверка и настройка» (открывает существующий `inputLab`/`inputEditor` с мёртвыми зонами, профилями, миниатюрой, клавиатурной проверкой) — **без приглашения и без grant**, локально. Рядом — честные статусы драйвера/помощника и отдельных устройств pad/keyboard/mouse, раскрываемая «Диагностика ввода» (роль, каналы PlayWire, оверлей), настройка горячей клавиши.
  - Все новые строки RU/EN: статические — в `l10n/en.json`, динамические — через `t(ru,en)`.
- **Горячая клавиша (`src/play/ipc.cjs`, `src/main.cjs`, `app.mjs`, `play-panel.mjs`):**
  - `DEFAULT_PLAY_HOTKEY = 'Shift+\`'` (физическая клавиша над Tab, `VK_OEM_3` + Shift — работает как Shift+Ё в US/RU); пресеты `Control+Alt+P`, `Control+Alt+G`, `Control+Shift+F10`; запись своего сочетания (`hotkeyFromEvent`), нормализация и белый список в main (`normalizeHotkey`); `Control+Shift+F9` и `Alt+F4` зарезервированы/отклоняются.
  - Регистрация через Electron `globalShortcut` после инициализации renderer (`op:'hotkey'`); выбор сохраняется в `localStorage` (`craftlink.play.hotkey.v1`) и повторно применяется при старте. Нажатие только шлёт событие `play-hotkey` (main явно показывает окно LINK) → renderer открывает/закрывает панель; **показ не запускается**, права не выдаются.
  - Понятные статусы: `ok` («Активна…»), `conflict` (занято другой программой — выберите другое), `invalid`, `overlay` (клавишей управляет нативный оверлей), `unavailable`.
  - Пока нативный вотчер оверлея активен, Electron снимает свою глобальную регистрацию (чтобы не конфликтовать с `RegisterHotKey` помощника), и возвращает её при закрытии/`park`/ошибке оверлея — глобальный Shift+Ё остаётся fallback.
  - Emergency `Control+Shift+F9` не изменён: регистрируется на время выданного хода, `emergency()` останавливает всё и снимает регистрацию.
- **Оверлей (`src/play/overlay.cjs`, `overlay.js`, `src/direct/ipc.cjs`):**
  - `panelModel.render()` больше не требует `snapshot.sharing` — оверлей отделён от выбранного источника/активного показа; `command()` отклоняет `offer` при `sharing:false`, то есть оверлей сам по себе прав не даёт.
  - `playLobby()` в `DirectService` теперь отдаёт лобби и гостю (read-only roster, без приглашения друзей в чужую комнату); действия всё равно авторизуются маршрутом.
  - `overlay.cjs` различает `busy` (конфликт клавиши) → статус `hotkey` и `unavailable`; `overlay.js` показывает актуальную клавишу, при отсутствии показа — пояснение и заблокированные «Предложить ход».
- **Backend «предложить себя»/права (`src/play/ipc.cjs`, `session.cjs`, `protocol.cjs`):**
  - Новый v1-op `ask` (гость → хост): только подсказка «предлагает себя» на 30 с в снимке (`askMs`), без grant; очищается реальным offer/истечением/отзывом; хост не может `ask`, гость не может host-only операции; старые клиенты игнорируют неизвестный op через `decode`.
  - Явная карта прав `modePermissions(mode)` (`pad` / `actions` = клавиатура / `pointer` = мышь / `both` = клавиатура+мышь) и проверка в IPC; форма кадров по-прежнему валидируется `protocol.input`; `PlaySession` дополнительно ограничивает `slot` (pad 1–4, K/M 1–8) и эксклюзивность K/M.
  - Снимок `play-status` дополнен `role` (из main по текущей комнате) и `hotkey`; `op:'status'` отдаёт `hotkey`, `overlay`, `role`, `sharing`, `backend` (честный `NEEDS_INSTALL`/`AVAILABLE`/`UNAVAILABLE`).
- **Справка и первые шаги (`help-content.mjs`):** обновлены RU/EN `guideSteps` и статья «Играть вместе»: доступ обеим ролям, вкладки, «Предложить себя», настраиваемый Shift+Ё и конфликт, fallback при эксклюзивном fullscreen/недоступном оверлее, всегда доступные профили/проверка, отдельные права pad/K/M, честные статусы `NEEDS_INSTALL`, Space не отзывает ход, повтор после истечения приглашения.
- **Тесты/документы:** `tests/play-ui.test.mjs`, `tests/play-ui-desktop.cjs`, этот отчёт, `docs/evidence/RP-06/` (`electron-smoke.json`, `summary.json`, `README_RU.md`).

**Не делалось (осознанно):**
- Не подключались `PlayCoordinator`/`TransportV2Host`/`GameHostAuth`/`directIPC.gameRoute` к живому UI/PlayWire; host-switch транзакция в интерфейсе не отображается (остаётся долгом RP-06+ / RP-07); роли в UI — direct-комната + проверка маршрутов endpoint в `PlaySession`.
- Не изменялись `src/play/device.cjs`, `device-host.cjs`, `input-hub.cjs`, `input-profiles.cjs`, `src/renderer/input-lab.mjs`, `input-editor.mjs`, `peer.mjs`, `play-wire.mjs`, `src/install-integrity.cjs`, `native/*`, `third-party-sources/HIDMaestro/*`.
- Не перезаписывался обучающий ролик `src/renderer/assets/tutorials/play.*` (нужен демо-профиль/запись; долг, см. §8).
- Не удалялись legacy SDK/оконный backend (RP-07).

---

## 2. UX-решения

1. **Одна панель, три вкладки.** Не создавалось параллельное приложение: существующий `<dialog id="playDialog">` дополнен вкладками и секциями в том же визуальном языке (радиусы, `--panel/--nav/--soft/--accent`, `play.css`).
2. **Роль — не про скрытие кнопки, а про backend.** `panelAccess()` определяет только доступность входа в панель (одинаково для хоста и гостя). Любое привилегированное действие повторно проверяется в `playIPC`/`PlaySession` (роль endpoint, активный выбор окна, `focused()`, активный share, mode/slot). UI-скрытие — только удобство.
3. **Гость не остаётся без действия.** В пустом состоянии гость видит объяснение («Ведущий ещё не начал показ…») и «Предложить себя». Это безвредная подсказка хосту, а не выдача прав: хост получает `askMs`-метку/тост и сам решает, предлагать ли ход. При неудаче (нет канала/ведущий не готов) показывается честная ошибка.
4. **Глобальный Shift+Ё — отдельно от показа.** Клавиша открывает/закрывает панель когда угодно (в т.ч. вне комнаты) и ничего не запускает. Захват окна остаётся отдельным явным действием: «Выбрать игру» → диалог источников (только проверенное окно) → «Начать показ». В игре ту же клавишу обрабатывает нативный оверлей, пока он активен; Electron уступает ему регистрацию и забирает обратно при закрытии/недоступности.
5. **Fallback без инъекций.** Если оверлей недоступен (`unavailable`) или клавиша занята (`hotkey`), в панели LINK выводится понятный статус, а управление назначается в окне LINK; глобальная клавиша остаётся доступной. Никаких обходных инъекций/хуков нет.
6. **Профили и устройства — всегда.** «Мои устройства» не зависят от приглашения: профиль, устройство, раскладка, порог стика и полный редактор (`inputLab`) доступны сразу; изменения локальны (`craftlink.controller.v1`), в игру ничего не отправляют.
7. **Честные статусы.** `HIDMaestro` в этой сборке не подключён → `NEEDS_INSTALL`; `bin/link-play.exe` в рабочей копии отсутствует → `Unavailable` (в установленной сборке — `Доступен`, но это по-прежнему ограниченный оконный помощник, а не системный драйвер). «Готово» без проверки не показывается.
8. **Клавиатура и доступность.** Вкладки — настоящий `tablist` с управлением стрелками/Home/End; фокус при перерисовке списка участников/выданных ходов восстанавливается; Escape закрывает панель/проверку; `inputLab` — модальный поверх панели, после закрытия панель остаётся открытой.

---

## 3. Горячая клавиша, оверлей и fallback (детали)

- **Раскладка/физический код.** Electron `globalShortcut` принимает `Shift+\`` (проверено в реальном Electron 45.2.3: `register('Shift+\`') === true`, `Shift+Backquote`/`Shift+OEM_3`/`Shift+Ё` отклоняются как невалидные accelerator). На Windows это `RegisterHotKey` с `VK_OEM_3` + `MOD_SHIFT` — та же физическая клавиша над Tab в US и RU раскладках. Для записи сочетания `hotkeyFromEvent` использует `KeyboardEvent.code` (физический код), а не `key`.
- **Конфликт.** `shortcut.register` = `false`/исключение → `reason:'conflict'|'invalid'`, панель пишет «Сочетание … занято другой программой. Выберите другое сочетание». Прежняя регистрация снимается перед новой; при конфликте состояние остаётся `registered:false` и UI не утверждает, что клавиша активна. `Control+Shift+F9` и `Alt+F4` отклоняются.
- **Native overlay.** `play/ipc.cjs` при создании нативного вотчера снимает глобальную регистрацию (его `RegisterHotKey` с `MOD_SHIFT|0xC0` не конфликтует), а в `closePanel()`/ошибке создания возвращает её (`restorePanelHotkey`). `overlay.cjs` при `busy` от нативного помощника отдаёт `status('hotkey')`, при `unavailable` — `status('unavailable')`; `overlayState` попадает в снимок и в панель.
- **Оверлей и права.** `panelModel` рендерит ростер без `sharing` (проверено L0), но `offer` запрещён при `sharing:false` и при отсутствии проверенного `channel`/слотов pad; `revoke` разрешён только по текущей ссылке. `playLobby` для гостя — только имена/участники без приглашения друзей (`invite` → `false`). Окно оверлея по-прежнему создаётся нативным `watchGame(target)` для выбранного окна игры; в legacy-потоке без target оверлей не создаётся (главная панель + глобальная клавиша работают).
- **Автозапуск показа.** Ни `play-hotkey`, ни `op:'hotkey'`, ни `op:'status'` не вызывают `select()/share()/select-source`; `share` требует `pending`-токен от main, который выдаётся только после явного выбора проверенного окна в диалоге источников.

---

## 4. Права, слоты, профили и диагностика

- **Backend-проверки (IPC/модель):**
  - `share` — только по одноразовому `pending`-токену от main (main проверяет `role==='host'` и проверенное окно в `select-source`); `seats`/`park`/`end` — по `activeToken` + `focused()`.
  - `offer` — `focused()`, активный `activeToken`, `session.sharing`, `modePermissions(mode)`, `session.offer` проверяет `ep.route.role==='host'`, свободный слот (1–4 pad, 1–8 K/M), эксклюзивность K/M, отсутствие grant у endpoint.
  - `accept/decline/pause/resume/sample` — `PlaySession` проверяет роль endpoint (`guest`/`host`), grantId, поколение/раунд/срок; `input(frame, mode)` — форму кадра (pad 7 значений, K/M 3 значения, допустимые маски).
  - `ask` — только `ep.route.role==='guest'`, rate-limit 0.5/с (burst 2), без grant.
  - Гость, вызывающий `share/seats/park/end/offer` напрямую, получает `false`/`null` (тест).
- **Слоты/права в UI:** режимы «Клавиши» / «Мышь» / «Мышь и клавиши» / «Геймпад» + чипы `Геймпад | Клавиатура | Мышь` в «Участниках» (по `permissionChips(mode)`), подсказка о занятости K/M, P1–P4 для pad.
- **Профили:** используются существующие `input-profiles.mjs` (`craftlink.controller.v1`, radial dead zones, presets classic/swap/menu, custom bindings, `mini`), `input-lab.mjs` и `input-editor.mjs`; `controllerPicker` теперь умеет `openLab()` без grant, `refreshDevices()`, `deviceSnapshot()`; селекты «Мои устройства» синхронизированы с профилем/раскладкой/порогом и редактором.
- **Диагностика ввода:** раскрываемый блок: роль в игре, число участников с каналом/ходом, статус оверлея; плюс горячая клавиша и статусы устройств. Сырые коды клавиш/координаты не логируются и не показываются.
- **Статусы:** `backendStatus()` по умолчанию: `driver/pad/keyboard/mouse = 'NEEDS_INSTALL'`, `helper = existsSync(bin/link-play.exe) ? 'AVAILABLE' : 'UNAVAILABLE'`; допускается инъекция `backend` для тестов. `Mock` честно не выдаётся за рабочий backend.

---

## 5. Изменённые файлы

| Путь | Действие | Содержание / SHA-256 |
|---|---|---|
| `src/play/ipc.cjs` | изменён | `normalizeHotkey`, `modePermissions`, `DEFAULT_PLAY_HOTKEY`, `HOTKEY_PRESETS`; регистрация/конфликт/статусы горячей клавиши, `op:'hotkey'/'status'/'ask'`, `role`/`hotkey`/`backend` в снимке и статусе, fallback при оверлее; 14231 B, `5289e71e52f242c3ef332793e72d22dc4e7a0102842b6de5c3f9fcfedb700448` |
| `src/play/session.cjs` | изменён | `ask`/`askedAt`/`askMs` (30 с), очистка при offer/finish, rate-limit, `notify`; 22989 B, `261966eb29305b22b74095cb1c8a9b2faf42c6bfabfa8e918c672c05085bd447` |
| `src/play/overlay.cjs` | изменён | `panelModel` без обязательного `sharing`, отказ `offer` без показа, `hotkey`/`sharing` в модели, статус `hotkey` при `busy`; 8554 B, `072292a1d20d65c353583f90cb9566f990f5ca480b31f27e721dec9311154e9a` |
| `src/play/overlay.js` | изменён | отображение настраиваемой клавиши, пояснение и блокировка offer без показа; 9699 B, `ef551de14c49d2919b744119c0383636a2923a47e1d0615e5d5f9a6fa7e4cbbe` |
| `src/play/protocol.cjs` | изменён | допустимый v1-op `ask` (`[... ,'ask']`); 3688 B, `a29c8a676632cb99e52d7beff0d7eb119745b4af5a0055d45b85e5fa91bb6c77` |
| `src/direct/ipc.cjs` | изменён | `playLobby` доступен и гостю (read-only roster, `invite` только хост); 30408 B, `9d872b29dab4cb3d98c078bf2949ccb155b96a1fb7e61c5b05936aade0125a34` |
| `src/main.cjs` | изменён | `playIPC`: `emit` с `reveal(mainWindow)` для `play-hotkey`, `role` из текущей комнаты; 48916 B, `96fe538250b45941cb21e0fb8a5acd412bb7450bbbd982b01c2ad510d58beb40` |
| `src/renderer/app.mjs` | изменён | `together.init()`, обработка `play-hotkey` → `toggle()`, `createRoom/joinRoom`, `together.show('session')`, доступ к панели из «Игр» без проверки роли; 144562 B, `aea8a7b665518eea1dd96483135764bf49e120e8b3adf0d3bbed3fc524dfba87` |
| `src/renderer/play-panel.mjs` | изменён | вкладки/панели, пустые состояния, «Предложить себя», устройства/профили/статусы, участники/чипы прав, настройка клавиши, pure-helpers для тестов; 54695 B, `729064f10a542dce50757f265fb24a67e18544f4d108e576da148085e38afd09` |
| `src/renderer/play-controller.mjs` | изменён | `openLab/refreshDevices/deviceSnapshot`, элементы «Мои устройства» без grant; 11272 B, `2cddc79d84cf825f18bb1802529ac8fd593c5a5aecb534443cb0c6ea579d96a3` |
| `src/renderer/index.html` | изменён | `tablist`, панели `playSessionPane/playDevicesPane/playPeoplePane`, `playGuestIdle`, `playNoRoom`, `playAsks`, поля устройств/клавиши/диагностики; 153883 B, `4d49750178ffc6730a7983664dc133b151908a277b752af427b28f817fc38924` |
| `src/renderer/play.css` | изменён | стили вкладок, устройств, участников, чипов, диагностики, адаптив ≤460px; 21186 B, `1956235a49dc07abc790f3ba5e11f7e7d2a63f5b6457cb0f847291092541bb12` |
| `src/renderer/l10n/en.json` | изменён | +23 ключа RU→EN для новых строк; 255050 B, `ad4255b0c7bc86dde52c91b16417c9b57caeaac43bb08c53db0222e8592f747f` |
| `src/renderer/help-content.mjs` | изменён | RU/EN первые шаги и статья «Играть вместе»; 162387 B, `88b9a7367e451560969b831d039f0ae81e9a703238e5e1e902e050b56ed8c212` |
| `tests/play-ui.test.mjs` | создан | 8 Node-тестов (L0): hotkey/конфликт/fallback, ask/права/re-offer, overlay-модель, pure-helpers, статика/локализация/справка, Space; 20678 B, `192a613ade1a53c27f8efa3624aa1593768755d477f28220a7c3f887162e33f7` |
| `tests/play-ui-desktop.cjs` | создан | Electron smoke (Playwright-core, приватный профиль, 800×600, RU/EN, вкладки, профили, статусы); 16301 B, `d29e4f9b3afeb980289923a1c6f85da9e19fc3260ab8d114e331ea95d5d5891f` |
| `docs/RP-06_UI_RU.md` | создан | этот отчёт |
| `docs/evidence/RP-06/electron-smoke.json` | создан | фактический JSON smoke (3441 B, `6c3d92f99097494b9758b95d13bd295080c44fabf37adc5b48d76daf99a477d7`) |
| `docs/evidence/RP-06/summary.json`, `README_RU.md` | созданы | сводка/индекс evidence RP-06 |

**Не изменялись в RP-06:** `src/install-integrity.cjs` (128/128), `package.json`, `package-lock.json`, `node_modules`, `native/*`, `third-party-sources/HIDMaestro/*`, `src/play/device*.cjs`, `src/play/input-hub.cjs`, `src/play/input-profiles.cjs`, `src/play/model/*`, `src/play/transport-v2.cjs`, `src/direct/service.cjs`, `src/preload.cjs`, `src/renderer/styles.css`, `src/diag/*`, прошлые отчёты/evidence. (Перечисленные файлы могли быть изменены прошлыми этапами RP-00…RP-05 — это не изменения RP-06.)

---

## 6. Фактические команды и результаты (23.12.2026)

Окружение: Windows 10 Pro 22H2 x64 (10.0.19045), Node v26.15.0, Electron 45.2.3, не elevated. Команды из корня рабочей копии.

| Команда | Результат |
|---|---|
| `node scripts/check.cjs` | **PASS**, exit 0: `Syntax OK: 483 JavaScript files.` (было 481 + 2 новых тестовых файла) |
| `node --test tests/play-ui.test.mjs` | **PASS**, exit 0: tests **8**, pass **8**, fail **0**, skipped **0** (~125 мс) |
| `node --test tests/play-ui.test.mjs tests/play-ipc.test.cjs tests/play-session.test.cjs tests/play-controller.test.mjs tests/play-state-machines.test.cjs tests/play-transport-v2.test.cjs tests/host-switch.test.cjs tests/library-package.test.cjs tests/install-integrity.test.cjs tests/diagnostics.test.cjs tests/input-hub.test.cjs` | **PASS**, exit 0: tests **129**, pass **129**, fail **0**, skipped **0** (~3.7 с) |
| `node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs` | **PASS**, exit 0: tests **862**, pass **859**, fail **0**, skipped **3**, duration_ms ~152852 (152.9 с); 3 skip — существующие опциональные тесты |
| `$env:NODE_PATH='C:\Users\Admin\AppData\Local\Temp\opencode\pw\node_modules'; $env:RP06_EVIDENCE='docs\evidence\RP-06\electron-smoke.json'; node tests/play-ui-desktop.cjs` | **PASS**, exit 0. Факты в `docs/evidence/RP-06/electron-smoke.json`: `hotkey.registered=true`; панель открыта глобальным `play-hotkey` без комнаты; вкладки RU `Игровая сессия / Мои устройства / Участники` и EN `Game session / My devices / Participants`; навигация стрелками/Home/End/Enter; `#playHotkeyStatus` «Активна: Shift + Ё…» / EN «Active: Shift + \`…»; `HIDMaestro: Не установлен (NEEDS_INSTALL)` / EN; помощник `Недоступен (Unavailable)`; `inputLab` с редактором без grant; гость: `#playHost` скрыт, `#playAskBtn` виден, ошибка «Не удалось предложить себя…» без канала; хост: `#playHost` виден; 800×600 (viewport 784×561): `horizontalOverflow=0`, `clipped=[]` для host session/devices/people и guest session; `pageerror` 0; Escape закрывает панель |
| Инвентарь/пакет | `tests/library-package.test.cjs` + `tests/install-integrity.test.cjs` в полном прогоне — **PASS**; новых файлов в `src/` нет, лимит 128/128 не затронут |

Журналы полного прогона и smoke — только во временной папке `%TEMP%\opencode\` (`rp06-full.log`, `rp06-electron-smoke.log`); в репозиторий логи/бинарники/скриншоты не копировались. Фоновых процессов не осталось.

---

## 7. Приёмка U01–U04 (L0/Electron) и что NOT RUN

| ID | Критерий (05_ACCEPTANCE_MATRIX) | Статус | Доказательство | NOT RUN / BLOCKED |
|---|---|---|---|---|
| **U01** | Кнопка у всех до трансляции: панель и личные профили доступны; действия permission-gated | **PASS (L0 + Electron smoke)** | `panelAccess` (роль не влияет на доступность), `#playBtn` без проверки роли, пустые состояния/создать/присоединиться/предложить себя; профили/`inputLab` без grant в Electron smoke; backend-отказы гостю в `play-ui.test.mjs` | Реальная комната host+guest на 2 ПК с живым PlayWire — **NOT RUN** (Electron smoke инжектит `play-status` от main) |
| **U02** | Shift+Ё до специального стрима: выбор игры/подтверждение захвата/приглашение из overlay | **PASS (L0 + Electron smoke по hotkey/панели)** | `Shift+\`` зарегистрирован в реальном Electron (`isRegistered=true`), `play-hotkey` открывает панель без комнаты/показа; конфликт/резерв/fallback в Node и UI; выбор окна и подтверждение захвата — существующий явный поток (`select-source` только проверенное окно, `share` по pending-токену) | Нативный оверлей в реальной игре (`bin/link-play.exe`, `RegisterHotKey` помощника, эксклюзивный fullscreen) — **NOT RUN** (бинарник в рабочей копии отсутствует, игры нет) |
| **U03** | RU/EN, малые размеры, клавиатура: нет clipping, реальные статусы | **PASS (Electron smoke + Node)** | RU↔EN переключение, `en.json` ключи, help-content RU/EN; 800×600: overflow=0/clipped=[]; tablist стрелки/Home/End/Enter, Escape; статусы `NEEDS_INSTALL`/`Unavailable` | Перезапись ролика `play.*` — **NOT RUN**; проверка на реальном масштабе 125–150% DPI — **NOT RUN** |
| **U04** | Отдельный доступ pad/K/M: проверка backend на каждый тип, права не обходятся через UI/IPC | **PASS (L0)** | `modePermissions`, `PlaySession.offer` (mode/slot/эксклюзивность K/M), `protocol.input` (форма кадра), отказ гостю в host-only IPC; UI-чипы pad/K/M; честный `NEEDS_INSTALL` | Реальный системный ввод HIDMaestro pad/K/M и реальные права на устройстве — **BLOCKED** (нет установленного/подписанного runtime и стенда) |
| **S03** | Emergency Ctrl+Shift+F9 | **PASS (L0, регрессия)** | `play-ipc.test.cjs` (local emergency stop, shortcut must work), `play-ui.test.mjs` (резерв клавиши, overlay отдаёт/возвращает глобальную) | Реальное нажатие в игре на Windows — **NOT RUN** |

---

## 8. Ограничения, риски и долги

1. **L0/Electron smoke, не реальная сеть/игра/драйвер.** Реальный HIDMaestro runtime/DeviceHost не подключены: `driver/pad/keyboard/mouse = NEEDS_INSTALL`; `bin/link-play.exe` в рабочей копии отсутствует (в dev smoke `Unavailable`). Реальные 2–3 ПК, живой звонок/PlayWire/WebRTC, игра, эксклюзивный fullscreen, нативный оверлей и системный ввод — **NOT RUN / BLOCKED**.
2. **Нативный оверлей и хоткей.** Пока нативный вотчер активен, глобальный `Shift+\`` в Electron снимается (чтобы не конфликтовать с `RegisterHotKey` помощника). Реальная связка «Electron globalShortcut ↔ Go helper ↔ игра» не проверялась, т.к. `bin/link-play.exe` не пересобирался; при выпуске нужно проверить на Windows с реальным помощником. В legacy-потоке оверлей по-прежнему требует выбранного `target` (окна игры); без него работает только главное окно LINK + глобальная клавиша.
3. **Глобальная клавиша вне комнаты/в фоне.** При нажатии main явно показывает и фокусирует окно LINK (`reveal`). Это ожидаемо для явного нажатия пользователем, но означает смену фокуса активной игры в этот момент; автоматического перехвата фокуса нет. Конфликт с другой программой проверен через fake shortcut (L0) и текстовый статус; реальный OS-конфликт в Electron smoke не воспроизводился.
4. **Роль/GameHost v2.** UI использует прямую комнату и `role` из main + маршрутную авторизацию `PlaySession`; `PlayCoordinator`/`TransportV2Host`/`GameHostAuth`/`gameRoute`/host-switch транзакция в UI ещё не подключены (UI прогресса/причины/отмены смены хоста — долг). «Предложить себя» — v1-подсказка `ask` (30 с), не grant и не заявка на смену GameHost.
5. **Обучающий ролик.** Текст «Справки LINK» и первые шаги обновлены; `src/renderer/assets/tutorials/play.mp4`/`.vtt`/`.jpg` не перезаписывались (нужен демо-профиль и запись). По `AGENTS.md` перед выпуском ролик нужно перезаписать под новый экран панели.
6. **Legacy-тексты.** В `input-editor.mjs` остаётся вариант «Геймпад LINK · игра с SDK» — удаляется в RP-07 вместе с SDK/legacy backend.
7. **Персистентность горячей клавиши.** Выбор хранится в `localStorage` профиля и применяется renderer'ом при старте; main до инициализации renderer регистрацию не держит. При смене языка (reload) `together.init()` повторно применяет сохранённую клавишу.
8. **Оверлей-лобби гостя.** `playLobby()` для гостя отдаёт только имена участников (без списка друзей/приглашения), т.к. приглашать в чужую комнату нельзя; полноценный гостевой in-game оверлей без target не создаётся (см. п.2).
9. **Проверки DPI/локализации.** Electron smoke выполнен при 100% масштабе (viewport 784×561); 125–150% DPI и реальные длинные имена/локализованные строки в комнате на 2 ПК — NOT RUN.
10. **Интернет-комнаты.** В комнатах без direct-профиля LINK (Jabber/internet) кнопка «Играть вместе» по-прежнему недоступна: `playRoute`/PlayWire требуют direct-профиль и аутентифицированный link. Локальные устройства/профили при этом доступны через «Настройки → Трансляция → Проверка управления» и по глобальной клавише (вкладка «Мои устройства»).
11. **[уточнение 25.12.2026] Гостевой drag и ограничение относительной мыши.** При активном ходе мышью захват указателя (`setPointerCapture` на `#playSurface`) удерживает нажатие и перетаскивание над панелями окна (`#playBar`/`#playerBar`), не обрывая drag при переходе указателя через них. Относительный HIDMaestro-бэкенд (`logitech-g502-hero`) не передаёт абсолютные координаты, поэтому в рабочем столе и проводнике длинный drag ограничен площадью окна и физическим ходом мыши. Pointer lock (`Element.requestPointerLock`) применим только к играм как отдельная opt-in опция и десктопный сценарий не решает; в `src/main.cjs` permission `pointerLock` не разрешён, а `Esc` браузером зарезервирован для снятия lock.

---

## 9. Следующий шаг — RP-07 (cutover и удаление SDK/legacy input path)

Предпосылки RP-06 (L0/Electron smoke) выполнены; реальные сетевые/игровые/драйверные gates остаются `BLOCKED` до согласия владельца и стендов.

1. **RP-07 cleanup:** удалить `native/play/sdk/` (`link_pads.hpp`, README), привязки `CRAFTCODE.LINK.Pad.v1`/`padMagic`/WM_COPYDATA-геймпад, старые SDK-ориентированные тексты/тесты/подсказки (включая «игра с SDK» в `input-editor.mjs`), заменить sdk-dependent тесты системным API probe/fixtures; вывести старый оконный message-backend/whitelist после подтверждённой замены; обновить `install-integrity`/сборку/документацию; проверить negotiation: legacy-клиент получает понятный отказ Remote Play, обычные звонки/стримы/чат работают.
2. **До/вместе с RP-07:** пересобрать нативный помощник и проверить реальный оверлей/хоткей на Windows с игрой; перезаписать `play.*` ролик; при наличии стенда — 2 ПК (host+guest UI, «Предложить себя», re-offer, 800×600/DPI, RU/EN), затем 3 ПК/host switch (после подключения v2 к UI).
3. **RP-03/04 очереди:** после ВМ-гейта HIDMaestro — READY-ветка DeviceHost, реальные `pad/K/M` статусы вместо `NEEDS_INSTALL`, затем RP-08 release QA. До этого не заявлять production-ready/системный ввод.
