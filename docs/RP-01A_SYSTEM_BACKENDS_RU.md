# RP-01A — исследование системных бэкендов для виртуальных геймпадов, клавиатуры и мыши (Windows 10/11)

Дата проверки: 23.12.2026. Источник данных: GitHub API (`/repos`, `/releases`) и README/исходники проектов. Ничего не устанавливалось и не публиковалось.

## Краткий вывод

Для первого доказательства концепции (RP-01A) выбрана пара:

| Устройство | Кандидат | Лицензия | Почему |
|---|---|---|---|
| Виртуальный геймпад | **ViGEmBus 1.22.0** (драйвер) + **ViGEmClient** (клиент) | ViGEmBus — BSD-3-Clause; ViGEmClient — MIT | Есть production-подписанный WHQL-драйвер для Windows 10/11 x64/x86/ARM64, стандартные XInput/DS4-устройства, живой MIT-клиент. Репозитории архивированы 02.11.2023, но релиз 1.22.0 остаётся доступным и подписанным. |
| Виртуальная клавиатура и мышь | **FakerInput 0.1.1** | MIT | UMDF-драйвер HID-клавиатуры/мыши (relative/absolute), реально используется DS4Windows. Репозиторий архивирован 18.12.2025, последний релиз 19.12.2025, MSI x64 ~1.04 МиБ. Требует отдельной проверки подписи и поведения на Win10/11. |
| Аварийный/простой путь без драйвера | `SendInput` (user-mode) | ОС | Не является системным виртуальным устройством; зависит от UIPI/уровня целостности и не подходит как «универсальный геймпад». Допустим только как ограниченный fallback для клавиатуры/мыши с честной пометкой ограничений. |

Ограничение: ViGEmBus даёт максимум **4 XInput-геймпада** (слоты XInput 0–3). Слоты P5–P8 в hot-seat режиме должны быть клавиатурой/мышью или (в будущем) отдельными HID-устройствами. Не обещать 8 независимых XInput-геймпадов.

## Рассмотренные проекты (проверено через GitHub API 23.12.2026)

| Проект | Звёзды | Лицензия | Состояние | Релизы | Подпись/права | Вывод |
|---|---:|---|---|---|---|---|
| [nefarius/ViGEmBus](https://github.com/nefarius/ViGEmBus) | 4218 | BSD-3-Clause | archived, последний push 02.11.2023 | `v1.22.0` (02.11.2023), `ViGEmBus_1.22.0_x64_x86_arm64.exe` | WHQL/Microsoft Hardware Compatibility Publisher по документации Nefarius; установка требует администратора | **Основной кандидат для геймпада.** Учитывать отсутствие обновлений и наличие драйвера в системе (античиты видят драйвер). |
| [nefarius/ViGEmClient](https://github.com/nefarius/ViGEmClient) | 191 | MIT | archived, 08.09.2023 | `v1.16.18.0` (старые теги), сборка из исходников | user-mode DLL, ставится рядом с приложением | **Клиент к ViGEmBus.** Собрать самостоятельно или закрепить проверенную сборку; не путать с игровым SDK LINK (удаляемым). |
| [Ryochan7/FakerInput](https://github.com/Ryochan7/FakerInput) | 101 | MIT | archived, 18.12.2025 | `v0.1.1` (19.12.2025), `FakerInput_Setup_0.1.1_x64.msi`, SHA-256 `4c0aefb7340051a91d606776243298b5cd1143ef5508bbae6800c474f9ed0840` | UMDF HID-драйвер; MSI требует подтверждения администратора; подпись пакета проверить перед установкой | **Основной кандидат для клавиатуры/мыши.** Зрелый минималистичный HID (keyboard, consumer, relative/absolute mouse), но нет обновлений. |
| [DuoStream/DuoController](https://github.com/DuoStream/DuoController) | 5 | Apache-2.0 | активен (push 14.08.2026) | релизов нет | UMDF, но в README заявлено, что приложение должно работать от администратора/SYSTEM; подпись и production-пакет не подтверждены | Перспективный, но **не готовый продукт**: нет релизов и проверенной подписи. Не выбирать для первой поставки. |
| [LizardByte/libvirtualhid](https://github.com/LizardByte/libvirtualhid) | 153 | library MIT; драйвер/брокер — LizardByte Source-Available License 1.0 | активен, релиз 21.12.2026 | `libvirtualhid-Windows-AMD64-driver-installer.msi` (SHA-256 `fd941711…69f0`) | Windows 11 21H2+ официально, Windows 10 2004+ best-effort; **платная лицензия** (от $14.99/год или $49.99 lifetime) для драйверных устройств; онлайн-валидация | Мощный, но платный и с онлайн-лицензией; не подходит для свободного продукта без согласования. |
| [Alia5/VIIPER](https://github.com/Alia5/VIIPER) | 184 | GPL-3.0-or-later (клиентские библиотеки MIT) | активен, `v0.10.1` (17.12.2026) | Windows x64 exe, libVIIPER | Требует **usbip-win2 0.9.8.1** (BSD-2-Clause, подписанный драйвер, но документация упоминает установку публичного USBIP test-signing CA в доверенные корни — рискованно) | Технически сильный (Xbox 360, DS4, DualSense, клавиатура, мышь, generic joystick), но GPL-3.0 при линковке libVIIPER и тяжёлый стек USB/IP. Не выбирать для первой интеграции; рассматривать только при согласовании лицензии. |
| [vadimgrn/usbip-win2](https://github.com/vadimgrn/usbip-win2) | 1836 | BSD-2-Clause | активен, `v0.9.8.1` (27.09.2026) | `USBip-0.9.8.1-x64.exe`, `-arm64.exe` | Подписанный kernel-драйвер; x64/arm64 | Инфраструктура для VIIPER; самостоятельно устройства не эмулирует. |
| [lurebat/WinUHid](https://github.com/lurebat/WinUHid) / [cgutman/WinUHid](https://github.com/cgutman/WinUHid) | 6 / 50 | MIT | активен | релизов нет | В README прямо указано: драйвер **test-signed**, требуется `bcdedit /set testsigning on` | Не годится для продукта; только референс UMDF/VHF. |
| [koharubiyori/VirtualInput](https://github.com/koharubiyori/VirtualInput) | 15 | MIT | активен (15.04.2026) | релизов нет | Сборка в Debug и установка через `devcon`; требуется `bcdedit /set testsigning on` | Не готовый продукт. |
| [hedgar2017/loki-hidriver](https://github.com/hedgar2017/loki-hidriver) | 273 | MIT | старый (2018) | — | Требует сборки/подписи; историческая база | Только как справочник. |
| [djpnewton/vmulti](https://github.com/djpnewton/vmulti) | 474 | MIT | последний push 2016 | — | Старый драйвер, Windows 7/10 эпохи | Не использовать: нет поддержки Win11 и обновлений. |
| [oblitum/Interception](https://github.com/oblitum/Interception) | 2071 | LGPL для некоммерческих / платная коммерческая | последний push 2021 | `v1.0.1` (2017) | Filter-драйвер перехвата; не создаёт виртуальное устройство | Не подходит как backend виртуальных устройств; лицензионные ограничения и устаревшая поддержка. |
| [microsoft/Windows-driver-samples](https://github.com/microsoft/Windows-driver-samples) (`hid/vhidmini2`) | 7959 | MS-PL | активен | — | Образец VHF; для продукта нужна собственная подпись/аттестация | Референс, если понадобится собственный драйвер. |

## Что уже проверено на этой машине (RP-01A, read-only)

Окружение: Windows 10 Pro 22H2, сборка **19045.6456**, AMD64; процесс не повышен (администратор не активен). Установленных ViGEmBus/FakerInput/HidHide нет.

Собран и запущен локальный POC `native/system-input-poc` (Go 1.27.5, без внешних зависимостей):

```powershell
. 'E:\Voice and mesdg\CRAFTCODE-LINK-RemotePlay\tools\env.ps1'
cd native\system-input-poc
go test ./...
go run . probe
go run . selftest
```

Фактический результат `probe`:

- XInput (`xinput1_4.dll`): слот 1 — подключённое физическое устройство (subtype 1, кнопки/триггеры/стики доступны); слоты 2–4 свободны.
- Raw Input: 4 клавиатуры (usage `0x01/0x06`), 2 мыши (`0x01/0x02`), HID gamepad в Raw Input не найден (XInput-устройство не обязано появляться как HID).
- `sc query ViGEmBus` — служба не установлена; `sc query FakerInput` — не установлена; файлы драйверов отсутствуют.
- `backendStatus: BLOCKED_DRIVER_NOT_INSTALLED`.

Фактический результат `selftest` и `go test`: PASS — жизненный цикл `create neutral → apply → neutralize (identity сохранён) → reuse → emergency (neutralize all, затем destroy)` на mock-backend; проверка отказа при недоступном backend.

## Что НЕ проверено (BLOCKED / NOT RUN)

| Пункт приёмки | Статус | Причина / что нужно |
|---|---|---|
| V01 создание виртуального геймпада, видимость в Windows и чтение стандартным API | **BLOCKED** | Нет установленного подписанного ViGEmBus и собранного ViGEmClient; установка требует прав администратора и явного согласия владельца ПК. |
| V01 K+M (FakerInput) | **BLOCKED** | Драйвер не установлен; требуется проверка подписи MSI и согласие на установку. |
| V02 1 физический + 2 виртуальных | **BLOCKED** | Зависит от V01. |
| V03 hotplug/профиль, стабильность identity | **BLOCKED** (логика на mock — PASS) | Нужен реальный драйвер и физический контроллер. |
| V05 crash helper, emergency, отсутствие зажатых кнопок | **BLOCKED** (mock — PASS) | Проверяется только с реальным устройством/игрой. |
| K01 Heroes III | **NOT RUN** | Нет установленной игры/стенда в этой сессии; версия и режим не зафиксированы. |

## План проверки после согласия пользователя

1. Получить явное согласие владельца ПК на установку драйверов и повышение прав (или провести на отдельном тестовом ПК/ВМ с Windows 10 и 11).
2. Скачать `ViGEmBus_1.22.0_x64_x86_arm64.exe` и `FakerInput_Setup_0.1.1_x64.msi`; зафиксировать SHA-256, проверить подписи (`Get-AuthenticodeSignature` / свойства файла) до запуска.
3. Установить, перезагрузить при требовании; записать версии драйверов, журнал установки, точки отката (Deinstall/`pnputil`).
4. Собрать POC-обвязку с ViGEmClient (C/C++ или через C-ABI DLL) и FakerInput control device; только после этого реализовывать `DeviceManager` (RP-03).
5. Прогнать: создание → `joy.cpl`/XInput probe → синтетический отчёт → neutral → повторная выдача (identity та же) → destroy; 2 виртуальных + 1 физический; отключение/переподключение physical controller; аварийное завершение helper (кнопки не зажаты); проверка K+M в обычном окне и в игре без модификации игры.
6. Зафиксировать результаты в матрице приёмки; до этого RP-03 не переводить в PASS.

## Лицензионные и эксплуатационные риски

- ViGEmBus и FakerInput **архивированы**: новые уязвимости и баги не будут исправлены. Нужно закрепить версии, проверять хэши и явно сообщать пользователю о зависимости.
- Драйверы видны античитам и системе защиты; не обещать обход античитов/подпись/защищённый рабочий стол.
- ViGEmBus — kernel-mode (большая поверхность риска), FakerInput — UMDF (меньше риск, но всё равно драйвер).
- FakerInput даёт HID-клавиатуру/мышь, но абсолютные координаты/Unicode могут требовать `SendInput` (в FakerInput есть absolute mouse; проверить на реальном стенде).
- Не включать драйверы в состав LINK-установщика без отдельного решения владельца и проверки подписи/лицензий. Сначала — POC на тестовом ПК.

## Актуальные ссылки

- https://github.com/nefarius/ViGEmBus/releases/tag/v1.22.0
- https://github.com/nefarius/ViGEmClient
- https://github.com/Ryochan7/FakerInput/releases/tag/v0.1.1
- https://github.com/DuoStream/DuoController
- https://github.com/LizardByte/libvirtualhid
- https://github.com/Alia5/VIIPER
- https://github.com/vadimgrn/usbip-win2/releases/tag/v.0.9.8.1
- https://github.com/lurebat/WinUHid
- https://github.com/koharubiyori/VirtualInput
- https://github.com/oblitum/Interception
- https://github.com/microsoft/Windows-driver-samples/tree/main/hid/vhidmini2
