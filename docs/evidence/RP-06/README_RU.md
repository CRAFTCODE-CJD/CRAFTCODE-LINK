# Evidence RP-06 — UI/UX, оверлей, глобальный Shift+Ё, профили и права

Индекс свидетельств этапа RP-06. Прошлые evidence (`docs/evidence/RP-00..RP-05`) не изменялись.

## Файлы
- `electron-smoke.json` — фактический вывод `tests/play-ui-desktop.cjs` (Playwright-core → реальный Electron 45.2.3, приватный AppData-профиль `play-ui`, окно 800×600 → viewport 784×561). Только синтетические данные: имена/профили не пользовательские, путей и личных данных нет.
- `summary.json` — машиночитаемая сводка: окружение, команды/результаты, статусы U01–U04, SHA-256 изменённых файлов RP-06.

## Как воспроизвести
```powershell
# из корня рабочей копии CRAFTCODE-LINK
node scripts/check.cjs
node --test tests/play-ui.test.mjs
node --test --test-concurrency=2 tests/*.test.cjs tests/*.test.mjs

$env:NODE_PATH='C:\Users\Admin\AppData\Local\Temp\opencode\pw\node_modules'
$env:RP06_EVIDENCE='docs\evidence\RP-06\electron-smoke.json'
node tests/play-ui-desktop.cjs
```

## Что подтверждено фактически (23.12.2026)
- Node/L0: `tests/play-ui.test.mjs` — 8/8 PASS; полный набор — 862 теста, 859 PASS, 0 FAIL, 3 SKIP (существующие опциональные).
- Electron smoke: PASS (exit 0): `globalShortcut.isRegistered('Shift+\`') === true`; панель открывается глобальным событием `play-hotkey` без комнаты и без запуска показа; вкладки «Игровая сессия» / «Мои устройства» / «Участники»; клавиатурная навигация Arrow/Home/End/Enter; профили/редактор `inputLab` без приглашения; честные статусы `NEEDS_INSTALL` (HIDMaestro) и `Недоступен (Unavailable)` (оконный помощник LINK в dev-копии); пустые состояния хоста и гостя (гость без host-only кнопок, «Предложить себя» возвращает честную ошибку без канала); 800×600 без горизонтального overflow и обрезанных контролов; переключение RU/EN; Escape закрывает панель; `pageerror` — 0.

## Что НЕ запускалось (NOT RUN / BLOCKED)
- Реальный HIDMaestro runtime/`HMContext`/DeviceHost, установка/подпись/службы/`GameInputSvc` — **NOT RUN / BLOCKED** (не устанавливались и не менялись).
- Настоящий `bin/link-play.exe` (нативный оверлей в игре и оконный ввод), эксклюзивный fullscreen, реальная игра — **NOT RUN** (бинарник в рабочей копии отсутствует; оверлей-модель проверена L0-тестом).
- Два физических ПК, реальный звонок host+guest с живым PlayWire/WebRTC, 3 ПК, LAN/WAN — **NOT RUN** (UI ролей в Electron smoke проверен инъекцией `play-status` от main; серверная авторизация — Node-тестами `play-ipc`).
- Перезапись обучающего ролика `src/renderer/assets/tutorials/play.*` — **NOT RUN** (долг, см. `docs/RP-06_UI_RU.md`).
