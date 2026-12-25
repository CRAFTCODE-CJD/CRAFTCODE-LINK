# RP-01A — финальное исследование системных виртуальных устройств Windows

**Проект:** CRAFTCODE-LINK Remote Play 2.0  
**Дата исследования:** 23.12.2026  
**Статус:** исследование и статическая проверка завершены. Драйверы не устанавливались, MSI/EXE-установщики не запускались, сертификаты и реестр не изменялись, тестовый режим подписи и защита Windows не затрагивались, перезагрузка не выполнялась.

**Связанные материалы:**
- `docs/RP-01A_SYSTEM_BACKENDS_RU.md` — предыдущее исследование (не перезаписывалось);
- `docs/RP-00_DIAGNOSTICS_RU.md`, `docs/evidence/RP-00/system-input-probe.json`;
- `docs/evidence/RP-01A/assets-and-signatures.json` — хэши, Authenticode, извлечённые файлы, членство в каталогах;
- `docs/evidence/RP-01A/security-and-sources.json` — запросы NVD/GitHub Advisories, источники, локальное окружение, перечень непроверенного;
- handoff `C:\Users\Admin\AppData\Local\Temp\opencode\handoff_1214` (01, 04, 05 и др.).

> **Главное ограничение всего документа.** Ни один из кандидатов не был установлен и не проверен в работе на реальном устройстве. Всё, что касается фактического создания устройств, ввода в играх, XInput/Raw Input/DirectInput, перезагрузки, удаления и поведения на Windows 11, помечено как **NOT VERIFIED / UNKNOWN** или **BLOCKED**. Утверждения авторов проектов о поддержке Windows, совместимости и тестах помечены как «по документации проекта» и не являются независимой проверкой.

---

## 0. Краткий вывод

### 0.1. Рекомендуемые варианты

| Вариант | Для геймпада | Для клавиатуры и мыши | Единый backend | Статус |
|---|---|---|---|---|
| **A — рекомендуемый (условно, до security gate RP-01B)** | **HIDMaestro 2.4.2** (профиль Xbox 360 Wired для XInput; HID/DirectInput-профили для остальных сценариев) | **HIDMaestro 2.4.2** (профили клавиатуры и мыши; при необходимости — абсолютный указатель через дескриптор) | **Да** | Активный MIT-проект; x64 — UMDF2 без собственного kernel-драйвера для стандартных профилей; есть существенные условия (см. ниже) |
| **B — запасной** | **libvirtualhid** (стабильный выпуск v2026.914.1218.10; Xbox 360 / Xbox-профили) | **libvirtualhid** (driver-backed keyboard и relative mouse) | **Да** | Активный проект LizardByte; production-подписанный MSI и каталог; но драйвер под несвободной LB-SAL 1.0, платная machine-лицензия с онлайн-проверкой, официально Windows 11, Windows 10 — best-effort |
| **C — собственный backend** | Собственный UMDF2/mshidumdf или KMDF/VHF драйвер + XInput-совместимый профиль | Собственный виртуальный HID keyboard/mouse | **Да** | Дорого и долго; требуется собственная подпись/аттестация и сопровождение; рассматривать как стратегический вариант, а не первый релиз |

**Рекомендация A — условная.** HIDMaestro выбирается как наиболее сбалансированный **свободный** кандидат: MIT, активная разработка, один backend для геймпада/клавиатуры/мыши, на x64 стандартные профили работают через UMDF2 (без собственного kernel-драйвера), заявлена нейтрализация клавиш при завершении процесса-потребителя и стабильная идентичность устройства. Однако у него есть **материальные риски**, которые должны быть приняты владельцем и проверены в RP-01B:

1. драйвер **самоподписывается на машине** сертификатом `CN=HIDMaestroTestCert`; сертификат и приватный ключ помещаются в `LocalMachine\Root` / `LocalMachine\TrustedPublisher` / `LocalMachine\My` (срок 10 лет);
2. бинарники релизного ZIP (SDK, утилиты, деинсталлятор) **не подписаны Authenticode**; подпись есть только у вложенных Microsoft DLL;
3. **создание виртуальных устройств требует прав администратора** (потребуется отдельный минимальный elevated DeviceHost);
4. проект молодой (создан 10.04.2026), независимого аудита безопасности нет; тесты — самозаявленные;
5. на ARM64 и для composite-профилей используется встроенный `usbip-win2 0.9.8.1` (kernel-mode), а на x64 стандартные профили — UMDF2.

Если политика безопасности владельца **не допускает** локально доверенный самоподписанный корневой сертификат и/или запуск DeviceHost с правами администратора, вариант A не проходит gate — тогда основным становится **вариант B (libvirtualhid с коммерческой лицензией)** либо **вариант C**.

### 0.2. Что изменилось по сравнению с предыдущим исследованием

Предыдущий документ `docs/RP-01A_SYSTEM_BACKENDS_RU.md` (23.12.2026) предлагал для POC пару **ViGEmBus 1.22.0 + FakerInput 0.1.1**. Углублённая проверка показала, что **для новой коммерческой поставки эту пару использовать не следует**:

- **ViGEmBus 1.22.0** — проект официально выведен из эксплуатации (trademark-конфликт с ViGEM GmbH, архив с 02.11.2023), обновлений нет. В ноябре 2026 опубликован разбор LPE-уязвимости (use-after-free гонка между отправкой отчёта и отключением контроллера; заявлено получение произвольного чтения/записи ядра). Независимо воспроизвести эксплойт мы не могли (и не пытались), но **тот же шаблон кода присутствует в исходниках тега v1.22.0** (сырой указатель из `GetPdoByTypeAndSerial()` используется после возможного `delete ctx->Target` в cleanup). Исправлений не будет. Для kernel-драйвера без сопровождения это неприемлемый риск.
- **FakerInput 0.1.1** — репозиторий архивирован владельцем 19.08.2026 (последний push 18.12.2025, релиз 19.12.2025). Драйвер UMDF2, подписи MSI/DLL/CAT валидны (Ryodigi Solutions LLC, Sectigo EV, timestamp), но обновлений и поддержки нет; в TODO и issue #7 зафиксировано, что авто-сброс зажатых клавиш при завершении клиента в UMDF невозможен (нужен контроль на стороне клиента); есть открытые пользовательские сообщения о проблемах с удалением/отключением HID. Как долгосрочная основа не рекомендуется; допустим только как стендовый референс или временный POC с внешним watchdog и последующей заменой.

### 0.3. Что не проверено

Полный перечень — в разделе 9; кратко: **реальная установка и работа устройств, Windows 11, `signtool verify /kp /v`, подписи драйверных компонентов внутри ViGEmBus 1.22.0 и USBip-0.9.8.1-x64.exe, драйверы HIDMaestro после локальной подписи, игры (включая Heroes III), 8 устройств одновременно, аварийное завершение helper, удаление и переустановка**. Всё это требует отдельного разрешения владельца и тестового стенда/ВМ.

---

## 1. Методика и ограничения

### 1.1. Что сделано

1. **GitHub API** (аутентифицированный `gh api`, снапшот 23.12.2026): метаданные репозиториев (`archived`, звёзды, форки, лицензия, даты создания/push), релизы и ассеты, комментарии/issue, security advisories.
2. **Официальные README, docs, исходники**: ViGEmBus/ViGEmClient, FakerInput, HIDMaestro, libvirtualhid, VIIPER, usbip-win2, DuoController, WinUHid, VirtualInput, vmulti, Interception, hvdk, vJoy, LuminalVGBus, Windows-Virtual-Devices и др.
3. **Microsoft Learn**: Virtual HID Framework (VHF), XInput, Raw Input, политика подписи драйверов Windows.
4. **Публичные базы уязвимостей**: NVD API 2.0 (поиск по именам проектов), GitHub Security Advisories API по репозиториям. Дополнительно — публичные сообщения об уязвимостях/инцидентах (Exploit Pack, issue usbip-win2 #181, документация libvirtualhid, issue FakerInput).
5. **Статическая проверка артефактов** (без запуска):
   - скачивание официальных релизных файлов в `C:\Users\Admin\AppData\Local\Temp\opencode\rp01a-research\downloads`;
   - SHA-256 локально + сверка с `digest` GitHub release asset (где он опубликован);
   - `Get-AuthenticodeSignature` (PowerShell 5.1): статус, издатель, издатель CA, срок действия сертификата, метка времени;
   - статическое извлечение MSI: чтение OLE-потоков `_Streams` Python-скриптом (без `msiexec`), извлечение CAB через `expand.exe`; извлечение ZIP через `Expand-Archive`;
   - для извлечённых `.dll/.sys/.inf/.cat`: SHA-256, Authenticode, **проверка членства файла в подписанном каталоге** через `CryptCATAdminAcquireContext2` + `CryptCATAdminCalcHashFromFileHandle2` (image hash ищется в байтах `.cat`, подпись `.cat` проверена `Get-AuthenticodeSignature`).
6. **Локальные read-only проверки**: `sc query` по службам кандидатов, чтение `DriverStore\FileRepository`, `System32\drivers`, `setupapi.dev.log`; использован также ранее снятый probe из RP-00.

### 1.2. Чего НЕ делали

- Не устанавливали и не запускали ни один драйвер, MSI/EXE-установщик, сервис или утилиту из релизов кандидатов.
- Не запускали `signtool.exe` (он отсутствует; Windows SDK не установлен) → `signtool verify /kp /v` **NOT VERIFIED**.
- Не скачивали и не запускали эксплойт ViGEmBus; не проверяли его работоспособность.
- Не меняли `bcdedit`, Test Signing, Driver Signature Enforcement, Secure Boot, доверенные корни, реестр, существующие файлы проекта.
- Не выполняли `npm`/`go`/тесты проекта (в исследовании это не требовалось); существующий код, `docs/RP-00_*`, `docs/RP-01A_SYSTEM_BACKENDS_RU.md` не изменялись.
- Не делали push/публикаций.
- Не тестировали Windows 11 (на машине только Windows 10 19045.6456) и не проверяли игры.

### 1.3. Обозначения статусов

| Код | Значение |
|---|---|
| **П** | **Подтверждено** официальным источником, релизным артефактом или статической проверкой файла (без установки и запуска). |
| **Ч** | **Частично подтверждено**: только заявление автора/документация, ограниченная поддержка (best-effort), устаревшая версия или проверка невозможна без установки. |
| **Н** | **Не подтверждено / UNKNOWN / NOT VERIFIED**. |
| **X** | **Не подходит** для новой коммерческой поставки CRAFTCODE-LINK Remote Play 2.0. |

---

## 2. Локальное окружение и исходные данные (read-only)

| Параметр | Значение |
|---|---|
| ОС | Windows 10 Pro 22H2, сборка **10.0.19045.6456**, AMD64 |
| Процесс | без прав администратора (`isAdmin=False`), PowerShell 5.1.19041.6456 |
| Инструменты | `signtool.exe` — отсутствует; `7z.exe`, `msiextract.exe`, `innoextract.exe` — отсутствуют; есть `expand.exe`, `curl.exe`, `tar.exe`, Python 3.12.10 (использован только для статического чтения OLE/CAB/JSON) |
| Установленные кандидаты | не установлены: `sc query` для `ViGEmBus`, `FakerInput`, `HidHide`, `HIDMaestro`, `usbip2_ude`, `usbip2_filter`, `libvirtualhid_broker` вернул 1060 (служба не установлена) |
| DriverStore | каталог `C:\Windows\System32\DriverStore\FileRepository` читается (720 подкаталогов), совпадений по `*vigem*`, `*fakerinput*`, `*hidhide*`, `*hidmaestro*`, `*usbip*`, `*libvirtualhid*` нет |
| Файлы драйверов | в `C:\Windows\System32\drivers` кандидатов нет (единственное совпадение по подстроке `usbip` — `mausbip.sys`, не относится к usbip-win2) |
| Существующий probe RP-00 | `docs/evidence/RP-00/system-input-probe.json`: XInput `xinput1_4.dll` — слот 1 занят физическим контроллером (subtype 1), слоты 2–4 свободны; Raw Input — 4 клавиатуры (`0x01/0x06`), 2 мыши (`0x01/0x02`); HID gamepad в Raw Input не найден; `backendStatus = BLOCKED_DRIVER_NOT_INSTALLED` |

---

## 3. Кандидаты: детальный разбор

### 3.1. ViGEmBus 1.22.0 + ViGEmClient

**Официальный репозиторий:** https://github.com/nefarius/ViGEmBus (архивирован)  
**Клиент:** https://github.com/nefarius/ViGEmClient (архивирован)  
**Релиз:** https://github.com/nefarius/ViGEmBus/releases/tag/v1.22.0  
**EOL-заявление:** https://docs.nefarius.at/projects/ViGEm/End-of-Life/

**Статус и причины архивирования.** Репозиторий `nefarius/ViGEmBus` архивирован (`archived=true`), последний push и релиз `v1.22.0` — **02.11.2023**. В официальном End-of-Life Statement указано: в мае 2023 обнаружен конфликт с зарегистрированным товарным знаком ViGEM GmbH; по взаимному соглашению с июля по декабрь 2023 использование названия «ViGEm» и домена `vigem.org` прекращалось и архивировалось. Как следствие, ViGEmBus и клиентские библиотеки больше не получают обновлений. Там же отдельно отмечен риск старых автообновляторов (обращение к доменам, которые с 2024 года принадлежат другой стороне, — утечка IP); в `v1.22.0` автообновлятор удалён полностью. В release notes `v1.22.0`: «Removed updater entirely», «Driver version remains unchanged», «In-place upgrade doesn't work for some reason; looks like you simply need to run the setup twice», «Good bye».

**Архитектура и возможности.** KMDF kernel-mode bus driver, эмулирующий USB-контроллеры **Xbox 360 Controller** и **DualShock 4**. Работает без модификации игр и без прокси-DLL. Исторически использовался DS4Windows, Parsec, XOutput и др. (список в README). Клиент `ViGEmClient` — user-mode библиотека (MIT), репозиторий архивирован 08.09.2023; последние релизы клиента — старые теги 2018 года (`v1.16.18.0` и др.) без ассетов, сборка из исходников.

**Поддержка Windows и XInput.**
- README: версии 1.17+ собраны для **Windows 10/11** (x86, amd64, ARM64); Windows Server не поддерживается; production-signed бинарники предоставляются Nefarius Software Solutions e.U.
- XInput: ОС поддерживает максимум **4 контроллера** (индексы 0–3, назначаются автоматически, не изменяются) — см. Microsoft Learn. Следовательно, ViGEmBus не может дать 8 XInput-геймпадов. При подключённом физическом контроллере (в probe RP-00 он занимает слот 1) остаётся максимум 3 свободных XInput-слота; какой именно индекс получит виртуальное устройство, не гарантируется.
- DS4-профиль — HID-устройство (DirectInput/Raw Input), XInput для него не гарантируется; XInput-профиль Xbox 360 — основной для XInput-игр.

**Безопасность: публичный LPE-разбор (ноябрь 2026).**
- 16.11.2026 в блоге Exploit Pack опубликован разбор «Exploit Developer vs. AI: Who Wins?» (https://exploitpack.com/blogs/research/ultimate-pack-ai-found-a-zero-day-and-wrote-the-lpe-exploit). Заявлена **use-after-free гонка** в ViGEmBus: поток отправки Xbox-отчёта (`IOCTL 0x002AA808`) получает сырой указатель `EmulationTargetPDO*` и вызывает `SubmitReport`, одновременно `Unplug` (`IOCTL 0x002AA008`) освобождает объект. В статье описан data-only exploit до произвольного чтения/записи ядра (reclaim аллокации 0x120 через NPFS named-pipe, и т.д.). В качестве исследуемой сборки указана **1.17.333**; утверждается, что драйвер подписан и загружаем на Windows 11 26H2. Скачивать/запускать exploit мы не стали; **независимое воспроизведение NOT VERIFIED**.
- **Статическая проверка исходников v1.22.0** (тег `v1.22.0`, `sys/Queue.cpp`, `sys/EmulationTargetPDO.cpp`): в `Bus_XusbSubmitReportHandler` и `Bus_Ds4SubmitReportHandler` выполняется `GetPdoByTypeAndSerial(..., &pdo)` и сразу `pdo->SubmitReport(...)` без удержания ссылки; `GetPdoBySerial()` возвращает `EmulationTargetPdoGetContext(pdoDevice)->Target`; в `EvtDeviceContextCleanup()` есть `delete ctx->Target`. То есть **тот же опасный шаблон присутствует в v1.22.0**, а release notes прямо говорят, что версия драйвера не менялась. Официального исправления нет и не будет.
- CVE: поиск NVD по `ViGEmBus` и `ViGEm` на 23.12.2026 вернул **0 записей**; опубликованных GitHub Security Advisories в репозитории нет. Это не доказывает отсутствие уязвимости — только отсутствие записи в этих индексах на дату проверки.
- Дополнительно: старый `setup-v1.17.333` MSI (зимой 2020) статически извлечён и проверен: `ViGEmBus.sys` версии 1.17.333.0 и `ViGEmBus.cat` подписаны **Microsoft Windows Hardware Compatibility Publisher** (WHQL, цепочка Microsoft Windows Third Party Component CA 2014, timestamp Microsoft Time-Stamp Service), членство `.sys`/`.inf` в каталоге подтверждено. Это показывает, что WHQL-подпись **не устраняет** последующую уязвимость в коде, и не подтверждает содержимое `v1.22.0`.

**Подписи и происхождение (проверено 23.12.2026).**

| Файл | Размер | SHA-256 | Authenticode | Издатель / сертификат |
|---|---:|---|---|---|
| `ViGEmBus_1.22.0_x64_x86_arm64.exe` | 6 278 576 | `89220a7865076b342892f98865f3499fb7c4cfd673159e89d352c360fd014c6a` | **Valid** | `CN=Nefarius Software Solutions e.U.`; издатель `DigiCert Trusted G4 Code Signing RSA4096 SHA384 2021 CA1`; сертификат 13.03.2023–16.02.2025 (истёк, но штамп времени `DigiCert Timestamp 2023` действителен); FileVersion 1.22.0 |
| `ViGEmBusSetup_1.17.333_x64.msi` (старый релиз) | 876 544 | `5abbba8a4a07aaaeb50b4666183b2f243e0e5ad288026d2a9f3595ed237c4b28` | **Valid** | `CN=Nefarius Software Solutions e.U.`; `DigiCert EV Code Signing CA (SHA2)`; сертификат 01.02.2019–09.02.2022, timestamp |
| `ViGEmBus.sys` (из MSI 1.17.333) | 165 744 | `8fb8402b7266fa9b9ea8841708317c8c25367b2947eeda9b6462c0e4801f05a4` | **Valid** | `CN=Microsoft Windows Hardware Compatibility Publisher, O=Microsoft Corporation`; сертификат 11.03.2020–05.03.2021; timestamp Microsoft; FileVersion 1.17.333.0; членство в `ViGEmBus.cat` — да |
| `ViGEmBus.cat` (из MSI 1.17.333) | 10 776 | `58b8a1bf9160fd4310a183b3431580eda2bc0a5ecaac2e0fbd6399184ff02404` | **Valid** | тот же WHQL-издатель |

- **`signtool verify /kp /v` — NOT VERIFIED** (нет `signtool.exe`).
- Драйверные `.sys/.cat` внутри `ViGEmBus_1.22.0_...exe` **не извлечены**: установщик — bootstrapper Advanced Installer (внутри найден только 902-байтный MST-кабинет). Для 1.22.0 проверены только Authenticode/хэш самого установщика; переносить на него результат проверки старого 1.17.333 нельзя.
- GitHub digest для ассетов ViGEmBus не опубликован; хэши посчитаны локально.

**Удаление.** Официальный EOL-документ предлагает удалять ViGEmBus через «Apps & Features» / «Programs and Features», если он не используется. В `v1.22.0` автообновлятор удалён; для старых версий существовал риск, связанный с автообновлятором. Независимая проверка удаления на этой машине не проводилась.

**Лицензия.** Драйвер — BSD-3-Clause, клиент — MIT; коммерческое использование разрешено с сохранением уведомлений. Однако лицензия не создаёт поддержку и не устраняет неисправленный LPE в неподдерживаемом kernel-драйвере.

**Вывод.** **X — не рекомендуется для новой коммерческой поставки.** Причины: EOL/архив с 2023 года, отсутствие исправлений, публично описанная и не исправленная UAF-гонка в kernel-драйвере (совпадающий шаблон кода в v1.22.0), kernel-mode риск, лимит XInput 4, невозможность закрепления слота. Как исторический референс и для сравнения совместимости допустим, но не как backend продукта и не как «безопасный fallback».

---

### 3.2. FakerInput 0.1.1

**Официальный репозиторий:** https://github.com/Ryochan7/FakerInput (архивирован)  
**Релиз:** https://github.com/Ryochan7/FakerInput/releases/tag/v0.1.1  
**Ассет:** `FakerInput_Setup_0.1.1_x64.msi`

**Текущий статус.**
- Репозиторий архивирован; по странице GitHub — **«This repository was archived by the owner on Aug 19, 2026»**. Последний push — 18.12.2025, последний релиз — **19.12.2025** (`v0.1.1`). Предыдущий релиз `v0.1.0` — 04.06.2021.
- README репозитория пустой (13 байт — только заголовок); документации почти нет. Открытые issue: #4 «[TODO] Code Signing. Update Project» (автор пишет, что получает EV-сертификат/HSM, чтобы снова распространять обновления), #5 «[TODO] Multiple Absolute Mouse Support», #6 «disabled all my io drivers» (краткое предупреждение без деталей), #7 «[Note] Handle detection does not seem possible in UMDF» (автосброс зажатых клавиш на уровне драйвера невозможен; должен делаться на стороне клиента). Закрытая issue #1 (2021) — сообщение пользователя о поломке HID после попытки удаления FakerInput (не воспроизводилось).
- **Официальная причина архивирования не опубликована → UNKNOWN.** Косвенные свидетельства: последний коммит `7de5dce` с сообщением «Version 0.1.1 / Cannot use more time», пустой README, issue #4 о сложности с code signing. Нельзя утверждать больше, чем есть в источниках.

**Архитектура UMDF/HID (проверено по извлечённому INF и исходникам).**
- Это **UMDF2 HID-minidriver** (не KMDF): `FakerInput.dll` устанавливается в `%12%\UMDF` (user-mode), устройство `root\FakerInput`, INF `DriverVer = 12/18/2025,0.1.1.0`, `UmdfLibraryVersion=2.15.0`, `NTamd64`, службы `WUDFRd` и `mshidumdf` (inbox Microsoft), `LowerFilters="WUDFRd"`. Собственного `.sys` в пакете нет.
- Один составной HID-дескриптор (см. `Device.c`) с коллекциями: клавиатура (boot keyboard, REPORTID_KEYBOARD), Consumer Control (мультимедиа), относительная мышь (REPORTID_RELATIVE_MOUSE), абсолютная мышь (REPORTID_ABSOLUTE_MOUSE), а также vendor control/API-version отчёты (REPORTID_CONTROL 64, CHECK_API_VERSION 65, feature 66). Интерфейс управления `GUID_DEVINTERFACE_FakerInput`, строки «Ryochan7» / «FakerInput Device».
- Драйвер предоставляет **одно** виртуальное устройство с несколькими top-level collections, а не отдельное устройство на игрока. «Несколько абсолютных мышей» в TODO не реализовано.
- По исходникам: UMDF-драйвер не может перехватить `EvDeviceFileCreate` для отслеживания закрытия handle, поэтому при аварийном завершении клиента драйвер сам не посылает пустой отчёт (TODO: «Not possible in UMDF»). Значит, **зажатые клавиши/кнопки при падении helper — ответственность внешнего watchdog/супервизора**, а не драйвера.

**Подписи, происхождение, каталог.**

| Файл | Размер | SHA-256 | Authenticode | Издатель / сертификат |
|---|---:|---|---|---|
| `FakerInput_Setup_0.1.1_x64.msi` | 1 089 536 | `4c0aefb7340051a91d606776243298b5cd1143ef5508bbae6800c474f9ed0840` | **Valid** | `CN=Ryodigi Solutions LLC` (EV, Private Organization); `Sectigo Public Code Signing CA EV R36`; сертификат 12.08.2025–12.08.2026 (истёк, timestamp `Sectigo Public Time Stamping Signer R36` действителен). SHA-256 совпадает с GitHub asset digest |
| `FakerInput.dll` (из CAB) | 41 224 | `28efe668c6744427039d3a700f4e2dcc5cf41f004da88bab95d6fa7989bc2115` | **Valid** | `CN=Ryodigi Solutions LLC`; FileVersion **0.0.0.1**; членство в `FakerInput.cat` — да (image hash) |
| `FakerInput.cat` (из CAB) | 13 193 | `6ef774741007e6fbae44422464469d13b237d7f3116a41ededd8a2601e77f502` | **Valid** | `CN=Ryodigi Solutions LLC`, Sectigo EV; timestamp |
| `FakerInput.inf` (из CAB) | 5 082 | `963b5eb41c4b9a61a1770f04b59d08335e4a41c42446cffcd1a646cabf60427b` | без встроенной подписи (ожидаемо) | хэш присутствует в `FakerInput.cat` — да |
| `FakerInput Setup.exe` (custom action из второго CAB) | 12 800 | `c1644e919af12efc9f451b671dd5fc1636d523ec3cbb9ed0309cb64abca8fdef` | **NotSigned** | .NET Framework custom action (WiXSharp) |
| `ManagedDevcon.dll` (custom action) | 860 672 | `7f6d71de52ee7ebc1ddaf33ce94991d4e76807f36d3a6bec45de6c864907c1d3` | **NotSigned** | — |
| `WixSharp.dll` (custom action) | 455 168 | `97297d030a782bb15b4cc43aa7680e04866cec1f901070afac3ead8f767ac03d` | **NotSigned** | — |

- MSI состоит из двух CAB: CAB драйвера (33 059 байт; `FakerInput.dll`, `FakerInput.cat`, `FakerInput.inf`) и CAB custom actions (499 431 байт; `FakerInput Setup.exe`, `ManagedDevcon.dll`, `WixSharp.dll`, `Microsoft.Deployment.WindowsInstaller.dll`, PDB). Custom actions запускаются при установке/удалении; сами по себе они не подписаны (покрыты подписью MSI как единого файла).
- В MSI есть таблицы `CustomAction` (`InstallAction`, `RemoveAction`), `InstallExecuteSequence`, `Upgrade`; `ALLUSERS=1`, `ProductVersion=0.1.1`, `Manufacturer=Ryodigi Solutions LLC`, `ProductCode={17AA3E01-1012-4BF7-B908-1C499909B259}`.
- `signtool verify /kp /v` — **NOT VERIFIED** (нет signtool). Членство драйверных файлов в подписанном каталоге проверено доступными средствами.
- Сертификат издателя истёк 12.08.2026; подпись остаётся валидной благодаря timestamp. Для новых сборок потребуется новый сертификат.

**Windows 10/11.** INF нацелен на `Windows10`, UMDF 2.15, inbox `mshidumdf`/`WUDFRd`; это согласуется с Windows 10/11 x64, но **независимо на Win10 19045 и Win11 не проверялось**. В исходниках `TargetVersion=Windows10`; явных заявлений о Win11 нет.

**Известные проблемы безопасности/эксплуатации.**
- NVD по `FakerInput`: 0 записей; GitHub advisories: `[]`. Это не аудит.
- Нет автоматического сброса ввода при падении клиента (UMDF-ограничение; TODO + issue #7) → без watchdog зажатые клавиши/кнопки мыши остаются в системе.
- Пользовательские сообщения: issue #6 (2025) «disabled all my io drivers» с призывом не устанавливать (без технических деталей); issue #1 (2021, закрыта) о поломке HID после удаления. **Не воспроизводились**, но показывают риск операций удаления/переустановки драйвера, затрагивающего HID-стек.
- Один HID-десктоп с одной клавиатурой/одной абсолютной мышью; несколько абсолютных мышей не поддерживаются; для 8 независимых K+M не подходит; Windows всё равно объединяет клавиатуры/мыши для обычных игр.
- Документации почти нет; сопровождение и пересборка лягут на нас. Исходники MIT (Copyright 2021 Travis Nickles) доступны, сборка возможна в Visual Studio с WDK (в этой сессии не выполнялась; состав поставки зависит от версии WDK/VS, в TODO — обновление до VS 2026).

**Лицензия и коммерческое использование.** MIT — коммерческое использование и форк разрешены при сохранении copyright/лицензии. Ограничений по числу устройств/лицензионных серверов нет.

**Удаление.** Через MSI (Apps & Features); использует custom actions `RemoveAction`/`ManagedDevcon`. Безопасность удаления без теста не гарантирована (см. issue #1). После архивации исправлений не будет.

**Вывод.** **X — не рекомендуется как долгосрочная основа** (архив, нет обновлений, нет авто-релиза в UMDF, один экземпляр устройства, проблемы удаления, пустая документация). Может использоваться только как **стендовый референс UMDF2-HID** или краткосрочный POC с внешним watchdog и обязательной заменой до релиза. Не считать, что подписанный MSI + MIT делают его безопасным.

---

### 3.3. HIDMaestro 2.4.2

**Официальный репозиторий:** https://github.com/hifihedgehog/HIDMaestro  
**Документация:** https://hidmaestro.org/docs/  
**Релиз:** https://github.com/hifihedgehog/HIDMaestro/releases/tag/v2.4.2  
**Ассет:** `HIDMaestro-v2.4.2.zip` (есть также ARM64-zip)

**Статус и лицензия.**
- Репозиторий активен: создан 10.04.2026, 162 звезды, 20 форков, последний push 07.12.2026, последний релиз **v2.4.2 от 30.11.2026**; за 8 месяцев более 100 релизов (очень быстрый темп).
- В файле `LICENSE` — **MIT** (с дополнительным религиозным эпиграфом; разрешительные условия standard MIT). GitHub API автоматически определяет лицензию как `NOASSERTION` — рекомендуется юридическая проверка текста и `THIRD-PARTY-NOTICES.txt` перед релизом.
- NVD по `HIDMaestro`: 0 записей; GitHub advisories: `[]`. Независимого аудита нет; 115-сценарный regression battery — самозаявленный (4 тестовые системы, 110–115 сценариев).

**Архитектура и подпись (по официальной документации).**
- SDK: `.NET 10` (`HIDMaestro.Core.dll`, AnyCPU; поддержка NativeAOT/trimmed/single-file с v2.0.0). Нативные payloads встроены в DLL для x64 и ARM64.
- **x64 (по умолчанию): UMDF2** — `HIDMaestro.dll` (HID-драйвер) + `HMXInput.dll` (XInput companion) + `hmswd.exe` (создание устройств/сервисный helper), INF `hidmaestro.inf`, `hidmaestro_xusb.inf`. Собственного kernel-mode драйвера для стандартных профилей нет; используются inbox-компоненты Microsoft (`mshidumdf`, `WUDFRd`, `xinputhid`; для USB/IP-профилей — `xusb22`/HidUsb).
- **Локальная подпись:** при `InstallDriver()` создаётся самоподписанный сертификат **`CN=HIDMaestroTestCert`** (RSA-2048, SHA-256, Code Signing EKU, срок 10 лет); приватный ключ сохраняется в **`LocalMachine\My`**, сертификат устанавливается в **`LocalMachine\Root`** и **`LocalMachine\TrustedPublisher`**. Этим сертификатом подписываются `HIDMaestro.dll`, `HMXInput.dll`, каталоги INF; пакеты добавляются через PnP. **Test Signing не включается.** Установка и создание виртуальных устройств требуют **прав администратора**; `InstallDriver()` и elevated-шаги выполняются из SDK (через `pnputil`/встроенные вызовы подписывания/каталогов).
- **ARM64 и composite-профили** (DualSense с аудио и т.п.) используют встроенный **`usbip-win2 0.9.8.1`** host controller package (kernel-mode `usbip2_ude`, подписан Microsoft по заявлению проекта: x64 — после hardware certification, ARM64 — attestation). Для ARM64 self-signed UMDF2 Windows не принимает; там все устройства идут через USB/IP. На x64 установка bundled usbip-win2 (с v2.0.1) регистрирует только UDEV-устройство без root-hub filter и без перезапуска USB-хабов (по документации).
- **Требования:** x64 Windows 10/11; ARM64 Windows 11; 64-битный процесс; администратор для создания устройств; для сборки — VS C++ build tools, Windows SDK/WDK 10.0.26100, .NET 10 SDK.

**Функциональность (по документации проекта).**
- 344 профиля (74 вендора), из них 103 — клавиатуры и мыши. Профили описывают VID/PID, product string, HID-дескриптор, оси/кнопки, bus type (включая Bluetooth).
- Заявлена видимость в DirectInput, XInput, SDL3/HIDAPI, браузерном Gamepad API, WGI/GameInput и Raw Input; Xbox 360/One/Series, DualShock 3/4, DualSense, Switch Pro/Switch 2 Pro, Steam Controller, generic HID и др.
- **Клавиатура/мышь:** `SubmitKeyboard(modifiers, heldKeys)` (полный набор зажатых клавиш; пустой набор отпускает), `SubmitMouse(X, Y, Wheel, Pan, Buttons)` (относительные движения, колесо, кнопки), `SubmitConsumer(...)`; `HidDescriptorBuilder.Mouse(absolute:true)` — абсолютный указатель; NKRO-клавиатуры; LED-состояние (`KeyboardLedsChanged`); несколько мышей с одинаковым VID/PID получают разные пути Raw Input; при насыщении очереди мыши/клавиатуры драйвер подтверждает каждый отчёт (до 1 отчёта/мс) — заявлено, что 600-отчётный burst и 4 мыши по 250 Гц не теряли отсчёты.
- **Мультиконтроллеры:** «No hard limit. Verified with 6 mixed controllers»; XInput ограничен 4 слотами ОС. Значит, 6 устройств проверялись автором, **8 — не проверялись**.
- **Идентичность:** `CreateController(profile, identityKey)` — заявлено сохранение device path, container id, HID serial, USB serial между dispose/recreate, перезапуском процесса, перезагрузкой и обновлением драйвера (для одного и того же ключа).
- **Завершение потребителя:** в документации «Keyboards and Mice» указано, что если процесс-потребитель завершился с зажатой клавишей/кнопкой, драйвер отпускает клавиши/кнопки (relative motion останавливается, absolute pointer остаётся на месте), т.к. SDK держит конец named pipe, а драйвер — pending read; `ReleasesOnConsumerExit` сообщает, поддерживает ли это драйвер. Устройства, оставшиеся от мёртвого процесса, удаляются при следующем sweep (в `InstallDriver`, первом create или `RemoveAllVirtualControllers`). **На практике не проверялось.**
- **Удаление:** `HIDMaestroUninstall.exe` (в ZIP) / `HMUninstall` / `RemoveAllVirtualControllers`; документация описывает удаление устройств, пакетов драйвера, сертификата, ключей реестра, OpenVR-регистрации и OEM-переопределений; usbip-win2 удаляется, только если его ставил HIDMaestro. Независимо не проверялось.

**Подпись релизных файлов (проверено статически).**

| Файл | Размер | SHA-256 | Authenticode |
|---|---:|---|---|
| `HIDMaestro-v2.4.2.zip` | 32 101 064 | `3ad70c8e93a8984eb340faab3cbc72549432971cb8677b9c5eae5faa51a15f36` | ZIP не подписан; SHA-256 совпадает с GitHub digest |
| `HIDMaestro.Core.dll` (в ZIP) | 4 846 080 | (не включён в JSON; файл в temp-распаковке) | **NotSigned** |
| `HIDMaestroTest.exe`, `HIDMaestroUninstall.exe`, `HIDMaestroProfileCheck.exe`, `HIDMaestroProfileExtractor.exe` | — | — | **NotSigned** |
| `Microsoft.Windows.SDK.NET.dll`, `WinRT.Runtime.dll` | — | — | Valid (Microsoft Corporation) |

Драйверные `.dll/.sys/.cat` в ZIP отсутствуют — они встроены ресурсами в `HIDMaestro.Core.dll` и подписываются/генерируются на машине при `InstallDriver()`. Поэтому **проверить подпись драйвера до установки невозможно**; это принципиальное ограничение модели поставки.

**Риски и ограничения.**
1. **Самоподписанный корневой сертификат** в `LocalMachine\Root` + `TrustedPublisher` со сроком 10 лет и приватным ключом в `LocalMachine\My`. Для корпоративных/защищённых ПК, антивирусов и политик безопасности это красный флаг; компрометация ключа/процесса подписи расширяет доверие к драйверам. Модель принципиально отличается от подписи цепочкой Microsoft/публичного CA.
2. **Неподписанные бинарники** релиза (SDK, утилиты, деинсталлятор): целостность подтверждается только SHA-256 GitHub-ассета; издатель не подтверждён Authenticode. Для продукта, внедряющего ввод, это цепочка поставки, требующая собственной сборки/подписи.
3. **Права администратора для создания устройств** → нужен отдельный минимальный elevated DeviceHost; нельзя запускать с правами администратора рендерер/сетевой транспорт.
4. **Молодой проект** (8 месяцев), высокая частота изменений, нет независимого аудита; документация мест — README/сайт, часть утверждений проверена только автором.
5. **Windows 10:** заявлена поддержка x64 Windows 10/11; тесты автора — Windows 10 IoT Enterprise LTSC 21H2 (19044) и Windows 11 26200. Наша сборка 19045.6456 не проверялась.
6. **ARM64 / composite** — kernel-mode usbip-win2 (см. риски 3.5); для x64 стандартных профилей — UMDF2.
7. **XInput:** 4 слота, нельзя закрепить слот; физический контроллер может занять слот 0 и вытеснить виртуальный (официальный ответ автора в issue #57: индексы вычисляются внутри процесса игры `xinput1_4.dll`, «There is nothing to pin»).
8. Интеграция: .NET 10; для Electron/Go потребуется отдельный .NET-хост (NativeAOT/self-contained) и C-ABI/pipe-мост.

**Вывод.** **Рекомендуемый кандидат (A) — условно, до RP-01B security gate.** Это единственный активный свободный (MIT) backend, покрывающий геймпад + клавиатуру + мышь, с UMDF2 на x64 и заявленной нейтрализацией при завершении потребителя. Но самоподписанный корневой сертификат, неподписанные релизные бинарники и elevated-создание устройств — обязательные пункты для решения владельца; при их неприемлемости переходить к B или C.

---

### 3.4. libvirtualhid (LizardByte), стабильный выпуск v2026.914.1218.10

**Официальный репозиторий:** https://github.com/LizardByte/libvirtualhid  
**Документация:** `docs/windows-driver.md`, `docs/platform-support.md`  
**Релизы:** https://github.com/LizardByte/libvirtualhid/releases (последний стабильный — `v2026.914.1218.10` от 14.09.2026; после него два pre-release: `v2026.1220.2217.47` и `v2026.1221.331.14`)  
**Ассет:** `libvirtualhid-Windows-AMD64-driver-installer.msi`

**Статус и лицензия.**
- Активен: создан 18.06.2026, 153 звезды, 46 форков, push 23.12.2026. Управляется LizardByte (крупный OSS-проект, Sunshine/Moonlight-экосистема).
- **Лицензия смешанная:** библиотека `libvirtualhid` и публичные заголовки/примеры — **MIT**; Windows UMDF-драйвер, Windows/macOS brokers, proprietary entitlement/evaluation исходники и сгенерированные пакеты — **LizardByte Source-Available License 1.0 (LB-SAL 1.0)**. Это **не open-source**: LB-SAL разрешает просмотр и запуск для личного некоммерческого ознакомления; запрещает распространение, модификацию (кроме вклада в официальный проект) и коммерческое использование без предварительного письменного разрешения. Для driver-backed устройств требуется **machine license** (годовая или lifetime), активация/проверка через Polar.
- NVD по `libvirtualhid`: 0; GitHub advisories: `[]`.

**Архитектура (по документации и INF).**
- Windows-пакет: **UMDF2**-драйвер + локальный **broker service** (`libvirtualhid_broker`); для Xbox 360 используется **XUSB companion** (XInput), остальные профили — виртуальный HID. Собственного kernel-mode драйвера libvirtualhid не устанавливается. В INF: `ROOT\LIBVIRTUALHID` / `ROOT\LIBVIRTUALHID_XBOX360`, UMDF2 (`WUDFRd`), `VHF` lower filter (`vhf`, `VhfMode=1`), `xinputhid` upper filter для Xbox360, явные Win10/Win11 секции (`NTamd64.10.0.1..19041`, `..22000`), `DriverVer = 09/14/2026,2026.914.1218.10`.
- После установки приложения используют C++ API **без прав администратора**; установка MSI требует администратора; может потребоваться перезагрузка. Обновление/переустановка останавливает broker и отключает активные устройства; при открытом handle возможен запрос перезагрузки.
- **Windows:** опубликованный MSI нацелен на **Windows 11 21H2+ AMD64**; **Windows 10 2004+ — best-effort** (не официальная цель). Windows ARM64 пакетов нет.
- **Известный дефект Windows 10:** Xbox Series виртуальные контроллеры могут вызывать прогрессирующую загрузку CPU и падение FPS при работающем `GameInputSvc` (дефект Microsoft `xinputhid.sys`, issue #194); документированный обход — использовать профиль **Xbox 360**.
- **Xbox 360** реализован через **недокументированный XUSB wire contract** inbox XInput; Microsoft не предоставляет поддерживаемого публичного API виртуального XInput; проект сам предупреждает, что каждый поддерживаемый выпуск Windows нужно регрессионно тестировать.
- **Устройства:** геймпады Generic, Xbox 360, Xbox One, Xbox Series, DualShock 4, DualSense, Switch Pro; driver-backed **клавиатура** и **относительная мышь**, видимые в Raw Input. Unicode-текст и **абсолютное позиционирование мыши всегда идут через Win32 fallback** (не виртуальное HID); при отсутствии драйвера/лицензии клавиатура/мышь тоже падают в Win32 fallback.
- Питание/батарея/некоторые особенности: часть значений Xbox One/Series доступна через HID, но XInput/игры могут не получать батарею; PlayStation-устройства на Windows используют USB-формат отчётов даже для Bluetooth-профиля.

**Лицензирование/онлайн-проверка (критично для Remote Play 2.0).**
- Broker проверяет лицензию при старте и каждые 24 часа; при недоступности Polar:
  - новое создание driver-backed устройств ограничивается **одним** активным лицензированным устройством суммарно (gamepad/keyboard/mouse);
  - уже созданные лицензированные устройства остаются до 1 часа, затем broker удаляет все, кроме одного;
  - годовая лицензия требует успешной проверки в течение 25 часов, иначе оставшееся устройство удаляется;
  - после перезагрузки Windows годовой лицензии нужна онлайн-проверка до создания устройств;
  - lifetime-лицензия может сохранять/создавать одно устройство без ограничения по времени при недоступности Polar.
- Подтверждённый отзыв/деактивация удаляет существующие устройства.
- Это означает: **8 одновременных устройств при недоступности лицензионного сервера не гарантируются**; для 8 игроков нужна постоянная доступность Polar или отдельное соглашение с LizardByte. Условия коммерческой лицензии и офлайн-режима нужно согласовывать с LizardByte (публично цены/договор не проверялись в этой сессии).

**Подписи и происхождение (проверено статически).**

| Файл | Размер | SHA-256 | Authenticode | Издатель / сертификат |
|---|---:|---|---|---|
| `libvirtualhid-Windows-AMD64-driver-installer.msi` (stable v2026.914.1218.10) | 2 773 992 | `bc31539a41f71939c13decb171ccbd4306fae1fed63273434a4f5ceccaf3e71c` | **Valid** | `CN=David Lane, O=David Lane, L=KISSIMMEE, S=Florida, C=US`; издатель `Microsoft ID Verified CS EOC CA 03`; сертификат 12.09.2026–15.09.2026 (короткоживущий), timestamp `Microsoft Public RSA Time Stamping Authority`; SHA-256 совпадает с GitHub digest |
| `libvirtualhid.cat` (из CAB) | 17 425 | `4de5ec33c29a1c8f19434e950740ab3fa3742163a828ea955844de1acef3db0d` | **Valid** | `CN=David Lane`; тот же издатель/сертификат |
| `libvirtualhid_umdf.dll` | 438 272 | `87251e2e156425a5ee78abdee7b6d941adb1f3f4f279e0a8e1d9a9a6e1068d61` | PE не подписан | членство в `libvirtualhid.cat` — да (image hash) |
| `libvirtualhid_xbox360_umdf.dll` | 152 064 | `18222336b91a00dbef16cf9a64268e039313f7997fb87179bbcd418b378449b5` | PE не подписан | членство в каталоге — да |
| `libvirtualhid.inf` | 8 803 | `7821f2e57337d60ca3e519e9250edcc4850f8233f069bd2550603968ee0153a5` | без встроенной подписи | членство в каталоге — да |
| `libvirtualhid_broker.exe` | 740 864 | `a9b2189e681e6a95599308093bc9d31a6fef71d1041c087d4f86173005c26702` | **NotSigned** | — |
| `virtualhid_control.exe` | 3 979 776 | `767276a4b1a49ede0111b6b69660bd2d37aa6c0eaafd1789b01689963c572d82` | **NotSigned** | — |
| `libvirtualhid_driver_setup.exe` | 268 800 | `943267a9bc2f857cd4dd21ba3ac711d1958e939117c6b934a17abf78abc12cbb` | **NotSigned** | — |
| `gamepad_adapter.exe` | 683 520 | `4462331f5ee7e6aaad059bc987793437a43ffc93e7e71cac35df137bebcfb987` | **NotSigned** | — |

- `signtool verify /kp /v` — **NOT VERIFIED**. Каталог подписан и валиден; членство DLL/INF подтверждено хэшами.
- **Издатель сертификата — частное лицо `David Lane`, а не `LizardByte LLC`.** Это не обязательно подлог (сертификаты Microsoft ID Verified CS могут выдаваться физлицам; возможно, это участник проекта), но для коммерческой закупки/юридической проверки **происхождение и полномочия подписанта нужно подтвердить у LizardByte**.
- `broker.exe` и утилиты не подписаны Authenticode, хотя MSI как контейнер подписан.

**Обновление/удаление.** MSI; обновление останавливает broker и отключает устройства; удаление — через Windows Installer; документация описывает `set-driver-state.ps1 -State Disabled/Enabled` для временного отключения (останавливает broker и отключает control device; после перезагрузки broker может снова стартовать). Независимо не проверялось.

**Вывод.** **B — запасной вариант, технически пригодная альтернатива с понятными ограничениями.** Плюсы: активная поддержка LizardByte, production-подписанный MSI/каталог (цепочка Microsoft-verified), отсутствие собственного kernel-драйвера, C++ API, runtime без администратора, единый backend для всех трёх типов устройств. Минусы: платная machine-лицензия и онлайн-валидация с жёсткими офлайн-лимитами; официально только Windows 11, Windows 10 best-effort + известный дефект Xbox Series; LB-SAL 1.0 (не open-source); подписант — физлицо; Xbox 360 через недокументированный XUSB; ARM64 нет.

---

### 3.5. VIIPER 0.10.1 + usbip-win2 0.9.8.1

**VIIPER:** https://github.com/Alia5/VIIPER (релиз `v0.10.1`, 17.12.2026)  
**usbip-win2:** https://github.com/vadimgrn/usbip-win2 (релиз `v.0.9.8.1`, 27.09.2026)

**Архитектура и возможности.**
- VIIPER — виртуальные USB-устройства через USB/IP; на Windows требуется **usbip-win2** с kernel-mode драйверами `usbip2_ude.sys` (UDE) и `usbip2_filter.sys` (upper filter для USB root hub). Эмуляция устройств — в user-space (Go-сервер или `libVIIPER`).
- Устройства: Xbox 360, HID-клавиатура (NKRO, LED), HID-мышь (5 кнопок, колеса), DualShock 4, DualSense (включая Edge; аудио/хаптика в full-варианте), Switch 2 Pro. В сравнении VIIPER на Windows DS4/DualSense указаны как «HID only»; generic HID-контроллер — «soon».
- Сервер предоставляет локальный TCP API (строковые команды + бинарный поток); официальные клиентские библиотеки (C++, C#, Rust, TypeScript, Go) — MIT. `libVIIPER` (динамическая библиотека) при линковке требует GPL-3.0 для приложения; standalone-сервер позволяет приложению не быть GPL (но распространение самого сервера — GPL-3.0-or-later, нужно соблюдать обязанности GPL).

**Подписи и хэши.**

| Файл | Размер | SHA-256 | Authenticode | Издатель / сертификат |
|---|---:|---|---|---|
| `viiper-windows-amd64.exe` (v0.10.1) | 14 575 432 | `813509c17016934e0ed9349c4ff03ab1ad8ba23503aa8c3a9c1b4120f4abdd7f` | **Valid** | `CN=Peter Repukat`; `Certum Code Signing 2021 CA` (Asseco Data Systems); сертификат 08.10.2026–10.01.2028; timestamp Certum; FileVersion 0.10.1.0; совпадает с GitHub digest |
| `USBip-0.9.8.1-x64.exe` | 26 083 632 | `38cad6d4432b52d5bb9409d9ad03b72fdffc4ada4cd3a48fbeca1a2752a8518a` | **Valid** | `CN=Cloudyne Systems (Scheibling Consulting AB)`, `E=itsec@scheibling.se`; `GlobalSign GCC R45 EV CodeSigning CA 2020`; сертификат 10.03.2026–03.05.2027; timestamp Microsoft; FileVersion 0.9.8.1; совпадает с GitHub digest |

- `USBip-0.9.8.1-x64.exe` — Inno Setup установщик; встроенные драйверы **не извлекались** (нет innoextract/7z) → подписи `.sys/.cat` и поведение установщика **NOT VERIFIED**. README проекта заявляет WHLK-сертификацию или attestation-подпись драйверов; release notes `v.0.9.7.5` сообщают, что установщик и бинарники подписаны Microsoft (сборка OSSign). HIDMaestro docs утверждают, что в usbip-win2 0.9.8.1 драйверы подписаны Microsoft (x64 — hardware certification, ARM64 — attestation). Независимо не подтверждено.
- `signtool /kp /v` — **NOT VERIFIED**.

**Windows и требования.**
- usbip-win2 README: Windows 10 x64 сборки 1903+ (18362), Windows 11 ARM64; **установка перезапускает все USB 3.0 хабы** (все подключённые USB-устройства кратковременно отключаются); рекомендуется создать точку восстановления; предупреждения о BSOD и процедуре удаления.
- VIIPER требует установки usbip-win2 (администратор); standalone-бинарник портативный, но для Windows без USBIP не работает.

**Безопасность/стабильность.**
- В release notes **v.0.9.7.8** (04.07.2026) было предупреждение: «WARNING — this release has a bug that can cause memory corruption and BSOD».
- **v.0.9.8.0** (07.09.2026): «Fixed a bug (commit 4139f44…) that could cause memory corruption and BSOD. It was a critical issue for the previous release»; в release notes также упоминается исправление критической проблемы с памятью; обсуждение в issue #181 и PR #182 (гонки времени жизни UDE/WSK).
- **v.0.9.8.1** (27.09.2026): «This release is the result of an AI-assisted code review… 100 commits… possibility of regression errors»; исправлен attach work item, блокировавший выгрузку драйвера в 0.9.8.0.
- Т.е. kernel-mode драйвер недавно пережил критические исправления памяти, а текущий релиз — результат масштабного AI-ассистированного ревью с явным предупреждением о возможных регрессиях. Для продукта, который ставится обычным пользователям, это высокий остаточный риск (синий экран / повреждение пула).
- **Тестовый корневой CA:** документация VIIPER 0.8.2 предупреждала, что релизы usbip-win2 на тот момент устанавливали публично доступный test-signing CA в доверенные корневые; в исходнике usbip-win2 `v.0.9.8.1` (`userspace/innosetup/setup.iss`) комментарий говорит, что тестовый сертификат проекта больше не устанавливается в GitHub-релизах с 0.9.7.5. Прямо проверить содержимое установщика 0.9.8.1 не удалось → **поведение с сертификатами NOT VERIFIED**. Перед любой установкой требуется статическая проверка/аудит установщика.
- NVD по `usbip` не содержит записей именно о usbip-win2 (14 совпадений — Linux kernel USB/IP, Wavlink, Zephyr и т.п.); GitHub advisories `[]`. Это не заменяет аудит.

**8 игроков.** USB/IP-устройства создаются независимо; XInput по-прежнему ограничен 4 слотами; на хосте usbip-win2 создаёт host controller (по документации HIDMaestro — 30 портов USB 2.0 по умолчанию). 8 HID-устройств теоретически возможны, но не проверялись; игра должна поддерживать DirectInput/Raw Input.

**Лицензия.** VIIPER — GPL-3.0-or-later; клиентские библиотеки MIT; usbip-win2 — BSD-2-Clause. Коммерческое использование возможно при соблюдении GPL (если распространяется сервер — предоставить исходники/уведомления; если линкуется libVIIPER — приложение должно быть GPL-3.0-совместимым).

**Вывод.** Технически мощный, но **не рекомендуется для первой поставки**: GPL-обязанности, тяжёлый стек USB/IP с kernel-mode драйвером, недавние критические BSOD-исправления, AI-ревью с риском регрессий, перезапуск USB-хабов при установке, непроверенная история с тестовым CA. Рассматривать только как отдельный экспериментальный кандидат при согласии на GPL и после стабилизации 0.9.8.x; не как основной путь.

---

### 3.6. Windows Virtual HID Framework (VHF) и собственная реализация KMDF/UMDF

**VHF (Microsoft Learn, обновлено 23.04.2025).**
- VHF позволяет написать **HID source driver** и подключить inbox `Vhf.sys` нижним фильтром; драйвер создаёт виртуальные HID-устройства через `VhfCreate`/`VhfStart`, отправляет input-отчёты через `VhfReadReportSubmit`, удаляет через `VhfDelete`; INF добавляет `LowerFilters="vhf"`.
- Ключевое ограничение: **«In this release, VHF supports a HID source driver only in kernel mode»**; source driver пишется на KMDF или WDM, линкуется с `Vhfkm.lib`.
- Готового «универсального VHF-драйвера» Microsoft не поставляет: VHF — это фреймворк/API, а не продукт. Образец Microsoft `Windows-driver-samples/hid/vhidmini2` (MS-PL) — учебный, требует собственной сборки и подписи.
- **Следствие:** использовать VHF «как есть» нельзя; нужен собственный **kernel-mode** драйвер + подпись Microsoft (Dev Portal: EV-сертификат для аккаунта, attestation или HLK/WHQL; см. политику подписи драйверов). Это вариант C, а не готовый backend.

**UMDF2-путь (как у FakerInput/HIDMaestro/libvirtualhid).**
- Пользовательский UMDF2-драйвер HID-minidriver через inbox `mshidumdf`/`WUDFRd` (FakerInput, HIDMaestro) позволяет обойтись без собственного kernel-драйвера; но для XInput нужен XInput-совместимый путь (XUSB companion / `xinputhid` / `xusb22`), что сложнее и опирается на недокументированные/внутренние контракты (libvirtualhid прямо называет XUSB wire contract недокументированным).
- libvirtualhid в INF использует `LowerFilters="vhf"`/`VhfMode=1` вместе с UMDF2-сервисом; HIDMaestro описывает свою базу как `mshidumdf` + `WUDFRd` + `xinputhid`. Детали взаимодействия с VHF в этих проектах — их внутренняя реализация; для собственного варианта C потребуется отдельный прототип и проверка на Win10/11.

**Политика подписи (Microsoft Learn).**
- Начиная с Windows 10 версии 1607, Windows не загружает новые kernel-mode драйверы, не подписанные через Dev Portal; для регистрации в Hardware Dev Center нужен EV-сертификат; production-драйверы требуют HLK/HCK; для тестирования на клиентских Windows 10 доступна attestation-подпись без HLK.
- Это не запрещает UMDF2 с самоподписанным сертификатом в `TrustedPublisher` (как HIDMaestro), но такая схема не является стандартной production-подписью Microsoft/публичного CA и требует отдельной оценки политики безопасности.

---

### 3.7. Прочие проекты (сводно)

| Проект | Звёзды / лицензия / состояние | Что это | Почему не выбран |
|---|---|---|---|
| **DuoStream/DuoController** | 5 / Apache-2.0 / push 14.08.2026, релизов нет | UMDF + xinputhid filter, Xbox Elite/DS4/DualSense | Нет релизов/подписанного пакета; README требует запуск приложения от **Local Administrator или SYSTEM**; не проверено; не готовый продукт |
| **cgutman/WinUHid**, **lurebat/WinUHid** | 50 / MIT, 6 / MIT; релизов нет | UMDF2-драйвер поверх `Vhf.sys` + SDK виртуальных HID | Драйвер **test-signed**; требуется `bcdedit /set testsigning on` и перезагрузка; не production; только референс |
| **koharubiyori/VirtualInput** | 15 / MIT / push 15.04.2026, релизов нет | HID virtual mouse/keyboard на базе loki-hidriver | Debug-сборка, `devcon`, требуется `testsigning on`; не продукт |
| **hedgar2017/loki-hidriver** | 273 / MIT / последний push 2020 | Виртуальные mouse/keyboard (KMDF) | Требует отключения Driver Signature Enforcement; нет обновлений; только справочник |
| **djpnewton/vmulti** | 474 / MIT / последний push 2016 | Virtual Multiple HID Driver (multi-touch, mouse, keyboard, joystick) | WDK 7.1, Windows 7/10-эпоха, без Win11 и поддержки; для 64-bit нужна подпись; не подходит |
| **oblitum/Interception** | 2071 / LGPL (некоммерческая) + платные коммерческие лицензии / 2021 | Filter-драйвер перехвата ввода | Не создаёт виртуальное устройство; лицензия ограничивает коммерческое использование; старое; не backend |
| **tetherscript/hvdk** | 33 / GPL-3.0 / 2022 | Платный HID Virtual Driver Kit | **Discontinued 05.12.2022**; драйверы нельзя распространять; только Windows 7–10 x64; не подходит |
| **shauleiz/vJoy** | 745 / лицензия не указана / последний релиз 2018, push 2023 | Kernel-mode виртуальный джойстик (DirectInput) | Старый, нет XInput, лицензия не определена → коммерческое использование юридически неясно; не подходит |
| **nefarius/ScpVBus** | 47 / GPL-3.0 / архив 2018 | Старый virtual bus driver (Scarlett.Crush) | Устарел; GPL; не подходит |
| **NortheBridge/LuminalVGBus** | 0 / BSD-3-Clause / push 19.08.2026 | Альфа-форк ViGEmBus 1.22.0 (Xbox 360/DS4) | **Не подписан, никогда не загружался**, нет релизов/CI/клиента; форк кода ViGEmBus (исправлена ли UAF-гонка — не проверено); не готов |
| **titanfyre/Windows-Virtual-Devices** | 1 / NOASSERTION / push 11.12.2026 | Демо kernel-драйвера виртуальных USB-устройств | Демо с лимитом 1 час на загрузку ОС; полная версия продаётся в Discord; лицензия неясна; «Microsoft-signed» не проверено; не подходит |
| **Nefarius VirtualPad** | закрытый коммерческий фреймворк для бизнес-партнёров | Коммерческий фреймворк Nefarius (закрытый, для бизнес-партнёров) | Исходников/публичных условий/подписи нет → **UNKNOWN**; возможен только прямой коммерческий контакт с Nefarius, вне сравнения |
| **x360ce**, **DS4Windows**, **HidHide** | — | Обёртка/DLL-подмена x360ce; фидер-приложение DS4Windows; filter-драйвер скрытия устройств HidHide | Не являются системным backend: x360ce требует интеграции/подмены в игре; DS4Windows — потребитель драйверов; HidHide — device firewall (не создаёт ввод, добавляет kernel-фильтр) |
| **inputtino** | Linux (uinput/uhid) | Виртуальный ввод для Linux | Не поддерживает Windows |

---

## 4. Проверка безопасности и происхождения (сводка)

### 4.1. Релизные файлы: SHA-256, Authenticode, сроки

| Релиз | Файл | Размер | SHA-256 (локально) | Digest GitHub | Authenticode / издатель | Сертификат |
|---|---|---:|---|---|---|---|
| ViGEmBus v1.22.0 | `ViGEmBus_1.22.0_x64_x86_arm64.exe` | 6 278 576 | `89220a78…014c6a` | не опубликован | Valid / Nefarius Software Solutions e.U. (DigiCert Trusted G4 CS RSA4096 SHA384 2021 CA1) | 13.03.2023–16.02.2025, timestamp DigiCert Timestamp 2023 |
| ViGEmBus setup-v1.17.333 (старый) | `ViGEmBusSetup_x64.msi` | 876 544 | `5abbba8a…7c4b28` | не опубликован | Valid / Nefarius Software Solutions e.U. (DigiCert EV CS CA SHA2) | 01.02.2019–09.02.2022, timestamp |
| FakerInput v0.1.1 | `FakerInput_Setup_0.1.1_x64.msi` | 1 089 536 | `4c0aefb7…ed0840` | совпадает | Valid / Ryodigi Solutions LLC (Sectigo Public CS CA EV R36) | 12.08.2025–12.08.2026, timestamp Sectigo R36 |
| libvirtualhid v2026.914.1218.10 | `libvirtualhid-Windows-AMD64-driver-installer.msi` | 2 773 992 | `bc31539a…3e71c` | совпадает | Valid / David Lane (Microsoft ID Verified CS EOC CA 03) | 12.09.2026–15.09.2026, timestamp Microsoft |
| HIDMaestro v2.4.2 | `HIDMaestro-v2.4.2.zip` | 32 101 064 | `3ad70c8e…f36` | совпадает | ZIP не подписан; внутренние EXE/DLL — NotSigned (кроме Microsoft runtime DLL) | — |
| usbip-win2 v.0.9.8.1 | `USBip-0.9.8.1-x64.exe` | 26 083 632 | `38cad6d4…a8518a` | совпадает | Valid / Cloudyne Systems (Scheibling Consulting AB) (GlobalSign GCC R45 EV CS CA 2020) | 10.03.2026–03.05.2027, timestamp Microsoft |
| VIIPER v0.10.1 | `viiper-windows-amd64.exe` | 14 575 432 | `813509c1…abdd7f` | совпадает | Valid / Peter Repukat (Certum Code Signing 2021 CA) | 08.10.2026–10.01.2028, timestamp Certum |

Полные значения, отпечатки, timestamp-сертификаты, FileVersion и цепочки сертификатов — в `docs/evidence/RP-01A/assets-and-signatures.json`.

**Цепочки сертификатов (X509Chain, от leaf к корню; построены на текущую дату):**
- **FakerInput MSI:** `Ryodigi Solutions LLC` → `Sectigo Public Code Signing CA EV R36` → `Sectigo Public Code Signing Root R46`.
- **libvirtualhid MSI:** `David Lane` → `Microsoft ID Verified CS EOC CA 03` → `Microsoft ID Verified Code Signing PCA 2021` → `Microsoft Identity Verification Root Certificate Authority 2020`.
- **ViGEmBus 1.22.0 installer:** `Nefarius Software Solutions e.U.` → `DigiCert Trusted G4 Code Signing RSA4096 SHA384 2021 CA1` → `DigiCert Trusted Root G4`.
- **usbip-win2 0.9.8.1 installer:** `Cloudyne Systems (Scheibling Consulting AB)` → `GlobalSign GCC R45 EV CodeSigning CA 2020` → `GlobalSign Code Signing Root R45` (X509Chain на текущую дату: build OK).
- **VIIPER 0.10.1:** `Peter Repukat` → `Certum Code Signing 2021 CA` → `Certum Trusted Network CA 2` (X509Chain на текущую дату: build OK).
- **ViGEmBus setup-v1.17.333 MSI:** leaf `Nefarius Software Solutions e.U.` → `DigiCert EV Code Signing CA (SHA2)`; полная цепочка до корня в этом прогоне не перестраивалась (только Subject/Issuer из SignerCertificate).

**Важно про срок действия.** У FakerInput, ViGEmBus и libvirtualhid сертификаты подписи уже истекли на 23.12.2026; `Get-AuthenticodeSignature` возвращает `Valid`, потому что подпись защищена RFC 3161 timestamp на момент подписания. Построение `X509Chain` на текущую дату даёт `NotTimeValid` для истёкших сертификатов — это ожидаемо и не означает недействительность timestamped-подписи. Для будущих сборок этим сертификатом подписать нельзя.

### 4.2. Извлечённые драйверные файлы и членство в каталогах

| Пакет | Файл | Authenticode | Членство в подписанном `.cat` | Примечание |
|---|---|---|---|---|
| FakerInput 0.1.1 | `FakerInput.dll` | Valid (Ryodigi) | **да** | FileVersion 0.0.0.1; INF DriverVer 0.1.1.0 |
| FakerInput 0.1.1 | `FakerInput.inf` | нет встроенной | **да** | — |
| FakerInput 0.1.1 | `FakerInput.cat` | Valid (Ryodigi) | — | подпись каталога валидна |
| libvirtualhid stable | `libvirtualhid_umdf.dll` | PE не подписан | **да** | UMDF2 |
| libvirtualhid stable | `libvirtualhid_xbox360_umdf.dll` | PE не подписан | **да** | XUSB/UMDF2 |
| libvirtualhid stable | `libvirtualhid.inf` | нет встроенной | **да** | — |
| libvirtualhid stable | `libvirtualhid.cat` | Valid (David Lane) | — | — |
| ViGEmBus 1.17.333 (старый) | `ViGEmBus.sys` | Valid (Microsoft WHQL) | **да** | FileVersion 1.17.333.0 |
| ViGEmBus 1.17.333 (старый) | `ViGEmBus.inf` | нет встроенной | **да** | DriverVer 12/14/2020, 1.17.333.0 |
| ViGEmBus 1.17.333 (старый) | `ViGEmBus.cat` | Valid (Microsoft WHQL) | — | — |

**Метод проверки членства:** `CryptCATAdminCalcHashFromFileHandle2` (SHA-256/SHA-1 image hash) + поиск хэша в Authenticode-валидном `.cat`. Это не полноценный `signtool verify /kp /v`: последний **не запускался** (нет `signtool.exe`), поэтому политика подписи ядра/установленного пакета остаётся **NOT VERIFIED**.

### 4.3. Что осталось непроверенным по подписям

- `ViGEmBus_1.22.0_…exe`: драйверные `.sys/.cat` не извлечены (Advanced Installer bootstrapper) → подпись драйвера 1.22.0 **NOT VERIFIED**; проверен только установщик.
- `USBip-0.9.8.1-x64.exe`: драйверы внутри Inno Setup не извлечены → подписи `.sys/.cat` и наличие тестового CA при установке **NOT VERIFIED**.
- `HIDMaestro-v2.4.2.zip`: драйверы встроены в DLL и подписываются локально → подпись драйвера до установки **NOT VERIFIED**; релизные бинарники не подписаны.
- `signtool verify /kp /v` — **NOT VERIFIED** для всех.

### 4.4. Уязвимости и инциденты (сводка)

| Источник | Что известно | Наша проверка |
|---|---|---|
| Exploit Pack, 16.11.2026 | Публичный разбор LPE (UAF-гонка) в ViGEmBus; сборка 1.17.333; произвольное чтение/запись ядра; эксплойт распространяется отдельно | Эксплойт не запускался; в исходниках v1.22.0 найден тот же шаблон кода; CVE в NVD — 0; официального фикса нет |
| usbip-win2 #181 и release notes | Критическое повреждение памяти/BSOD в 0.9.7.8; исправление в 0.9.8.0 (`4139f44`), доп. исправления UDE; 0.9.8.1 — AI-ревью, возможны регрессии | Не воспроизводилось; читали issue и release notes |
| libvirtualhid docs, issue #194 | Windows 10: Xbox Series + `GameInputSvc` → рост CPU/падение FPS; обход — Xbox 360 профиль | Не воспроизводилось; документация проекта |
| VIIPER 0.8.2 docs | Старые релизы usbip-win2 ставили публичный test-signing CA в trusted root; в 0.9.8.1 исходнике комментарий, что с 0.9.7.5 тестовый сертификат в GitHub-релизах не ставится | Установщик не извлекался → **NOT VERIFIED** |
| FakerInput issues #6, #1, #7 | Пользовательские сообщения о проблемах с HID/удалением; в #7 — невозможность авто-сброса в UMDF | Не воспроизводилось; #7 подтверждается исходниками/TODO |
| NVD / GitHub advisories | NVD: 0 по ViGEmBus, ViGEm, FakerInput, vJoy, WinUHid, HIDMaestro, libvirtualhid, VIIPER, ScpVBus; usbip — только Linux/сторонние CVE. GitHub advisories по 7 репозиториям — `[]` | Это не аудит; отсутствие записей не равно отсутствию уязвимостей |

### 4.5. Лицензии и коммерческие ограничения

| Кандидат | Лицензия | Коммерческое использование | Ограничения/обязанности |
|---|---|---|---|
| HIDMaestro | MIT (файл `LICENSE`; API = NOASSERTION) | Да | Сохранить copyright/лицензию; проверить third-party notices; нет лицензионных серверов |
| libvirtualhid | Библиотека MIT; драйвер/broker — LB-SAL 1.0 | Только с письменного разрешения LizardByte + платная machine-лицензия | LB-SAL: не open-source, запрет распространения/модификации/коммерческого использования без разрешения; онлайн-проверка Polar; офлайн-лимит 1 устройство; нельзя распространять пакет как «свободный» |
| VIIPER | GPL-3.0-or-later (клиенты MIT); usbip-win2 BSD-2-Clause | Да, при соблюдении GPL | При распространении сервера — обязанности GPL; линковка libVIIPER требует GPL-3.0 для приложения |
| ViGEmBus / ViGEmClient | BSD-3-Clause / MIT | Да | Нет поддержки/обновлений; неисправленный kernel-риск |
| FakerInput | MIT | Да | Нет поддержки/обновлений; сопровождение и подпись на нас |
| vJoy | не указана (GitHub API: null) | **UNKNOWN** | Юридическая неопределённость |
| Interception | LGPL для некоммерческого; платные коммерческие лицензии | Только по коммерческой лицензии | Не виртуальное устройство; фильтр |
| hvdk | GPL-3.0 (репозиторий); драйверы нельзя распространять | Нет (discontinued) | Только Win7–10 x64 |
| DuoController / WinUHid / VirtualInput / LuminalVGBus | Apache-2.0 / MIT / MIT / BSD-3 | Да, но не готовы | Нет подписанных релизов / test-signed / alpha |
| Nefarius VirtualPad | закрытая коммерческая | По договору | Публично ничего не известно |

### 4.6. Обновление и удаление

| Кандидат | Обновление | Удаление | Проверено нами |
|---|---|---|---|
| HIDMaestro | `InstallDriver()` идемпотентен, ставит драйвер поверх старого; версии пакетов в DriverStore; пиннинг версии/хэша силами продукта | `HIDMaestroUninstall.exe` / `HMUninstall` / `RemoveAllVirtualControllers`; удаляет драйверы, сертификат, ключи, устройства | Нет (NOT VERIFIED) |
| libvirtualhid | MSI; остановка broker, отключение устройств; возможен ребут | MSI uninstall; `set-driver-state.ps1`; удаление через Windows Installer | Нет |
| VIIPER + usbip-win2 | Обновление VIIPER отдельно; usbip-win2 — установщик; перезапуск USB-хабов | Штатное удаление usbip-win2 + VIIPER; при повреждении — команды из README | Нет |
| ViGEmBus | Нет (архив) | Apps & Features; старые автообновляторы требуют внимания | Нет |
| FakerInput | Нет (архив) | MSI uninstall; custom actions; есть пользовательский отчёт о поломке HID | Нет |

---

## 5. Сравнительная таблица кандидатов

Легенда: **П** — подтверждено (официальный источник/статическая проверка файла, без установки); **Ч** — частично подтверждено (документация/самозаявление/ограниченная поддержка/не проверено на нашей ОС); **Н** — не подтверждено/UNKNOWN; **X** — не подходит для новой коммерческой поставки.

| Кандидат | Windows 10 | Windows 11 | Подпись драйвера | Активная поддержка | Исходный код | Коммерческое использование | Геймпад | Клавиатура | Мышь | До 8 игроков | Безопасное удаление | Риски |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| **HIDMaestro 2.4.2** | **Ч** (x64 заявлен Win10/11; тест автора 19044, наша 19045 — нет) | **Ч** (тест автора 26200; независимо нет) | **Ч** (UMDF2 самоподписанный `HIDMaestroTestCert` в Root/TrustedPublisher; релизные EXE/DLL NotSigned) | **П** (v2.4.2 30.11.2026; push 07.12.2026) | **П** (MIT; исходники драйвера/SDK в репо) | **П** (MIT) | **П** по документации (Xbox 360/One/Series, DS4/DualSense, Switch Pro и др.) | **П** по документации (103 профиля K+M; SubmitKeyboard; отпускание при exit) | **П** по документации (relative/absolute, 4 мыши проверялись автором) | **Ч** (лимита нет по документации; проверено 6; 8 — Н; XInput max 4; K+M не независимы в типовых играх) | **Ч** (HIDMaestroUninstall; не проверено) | Самоподписанный root CA (10 лет, ключ в LocalMachine\My); неподписанные бинарники; elevated DeviceHost; молодой проект; composite/ARM64 → kernel usbip-win2; нет независимого аудита |
| **libvirtualhid stable** | **Ч** (best-effort 2004+; известный баг Win10 Xbox Series/GameInputSvc) | **П** по документации (цель 21H2+; независимо нет) | **П** (MSI и `.cat` Valid, Microsoft ID Verified CA, timestamp; членство файлов подтверждено; подписант — физлицо David Lane) | **П** (LizardByte; stable 14.09.2026, pre-release 21.12.2026) | **Ч** (библиотека MIT; драйвер/broker — LB-SAL 1.0, не open-source) | **Ч** (платная machine-лицензия + письменное разрешение; онлайн-проверка) | **П** по документации (Xbox 360/One/Series, DS4, DualSense, Switch Pro, generic) | **П** по документации (driver-backed keyboard; Unicode — Win32 fallback) | **П** по документации (relative driver-backed; absolute — Win32 fallback) | **Ч/Н** (XInput 4; при недоступности Polar — только 1 устройство; 8 не проверялось) | **Ч** (MSI uninstall; не проверено) | Платно + онлайн-валидация; офлайн-лимит 1 устройство; официально Win11; Win10 баг; LB-SAL; подписант-физлицо; неподписанные broker/exe; XUSB недокументирован |
| **VIIPER 0.10.1 + usbip-win2 0.9.8.1** | **Ч** (usbip-win2 Win10 x64 1903+; VIIPER на Win10 не тестировался) | **П** по документации (usbip-win2 Win11 ARM64; независимо нет) | **Ч** (установщик usbip-win2 Valid, Cloudyne Systems EV; драйверы внутри не извлечены; заявлены MS-подписанными) | **П** (VIIPER 17.12.2026; usbip-win2 27.09.2026) | **П** (GPL-3.0; клиенты MIT; usbip BSD-2) | **Ч** (GPL-3.0 обязанности; libVIIPER → GPL для приложения) | **П** по документации (Xbox 360, DS4, DualSense, Switch 2 Pro) | **П** по документации (NKRO, LED) | **П** по документации (5 кнопок, колёса) | **Ч** (USB-устройства независимы; XInput 4; 8 не проверялось) | **Ч** (uninstaller; перезапуск USB-хабов при установке; не проверено) | Kernel-драйвер с недавними критическими BSOD-исправлениями; 0.9.8.1 AI-ревью/риск регрессий; GPL; тяжёлая установка; test CA история не проверена |
| **ViGEmBus 1.22.0** | **П** по документации (v1.17+ Win10/11; независимо нет) | **П** по документации | **Ч** (установщик Valid Nefarius; `.sys/.cat` 1.22.0 не извлечены; старый 1.17.333 WHQL подтверждён) | **X** (архив 02.11.2023, EOL) | **П** (BSD-3) | **П** (BSD-3), но без поддержки | **П** (Xbox 360, DS4; XInput до 4) | **X** (нет) | **X** (нет) | **X** (XInput max 4; K+M нет) | **Ч** (Apps & Features; не проверено) | **Неисправленная публичная LPE UAF-гонка** (совпадающий код в v1.22.0); kernel-mode; EOL; нет обновлений; античиты; старые апдейтеры |
| **FakerInput 0.1.1** | **Ч** (INF Windows10/UMDF2; независимо нет) | **Ч** (явной поддержки нет; не проверено) | **П** (MSI/DLL/CAT Valid Ryodigi EV; членство в каталоге подтверждено; timestamp) | **X** (архив 19.08.2026; последний релиз 19.12.2025) | **П** (MIT, полный исходник UMDF2) | **П** (MIT) | **X** (нет) | **П** (boot keyboard + consumer; один десктоп) | **Ч** (relative + absolute; только одна absolute; TODO несколько) | **X** (одно устройство; K+M объединяются; нет 8 независимых) | **Ч** (MSI custom actions; пользовательский отчёт о поломке HID; не проверено) | Архив/нет обновлений; авто-сброс невозможен в UMDF; пользовательские отчёты о HID/удалении; неподписанные custom actions; один экземпляр; пустая документация |
| **DuoController** | **Ч** по README (Win10+ x64) | **Н** (не проверено) | **Н** (релизов/подписи нет) | **Ч** (push 08.2026, но нет релизов) | **П** (Apache-2.0) | **П** (Apache-2.0) | **Ч** (Xbox Elite/DS4/DualSense по README) | **X** | **X** | **Н** | **Н** | Нет релизов/подписи; запуск от Administrator/SYSTEM; не готов |
| **WinUHid (cgutman/lurebat)** | **X** (test-signed; testsigning on) | **X** (test-signed) | **X** (тестовый сертификат) | **Ч** (fork активен, upstream 2025) | **П** (MIT) | **П** (MIT) | **Ч** (есть Xbox/DS4/DualSense хелперы) | **Ч** (есть) | **Ч** (есть) | **Н** | **X** (тестовый режим) | Не production: testsigning/reboot; нет релизов |
| **VirtualInput / loki-hidriver** | **X** (testsigning / отключение DSE) | **X** | **X** | **X/Ч** (loki 2020; VirtualInput 2026) | **П** (MIT) | **П** (MIT) | **X** | **Ч** | **Ч** | **Н** | **Н** | Не готовые продукты; testsigning; Debug/devcon; нет релизов |
| **vmulti** | **X** (WDK 7.1, 2016) | **X** | **X** (нужна подпись) | **X** (2016) | **П** (MIT) | **П** (MIT) | **Ч** (joystick) | **Ч** | **Ч** | **Н** | **Н** | Устарел; не Win11 |
| **Interception** | **X** (фильтр, не устройство) | **X** | **Ч** (подписанные binary?) | **X** (2021) | **Ч** (LGPL/коммерческая) | **X** (нужна платная лицензия) | **X** | **X** | **X** | **X** | **Н** | Не создаёт виртуальное устройство; лицензия; старое |
| **hvdk (tetherscript)** | **X** | **X** | **X** | **X** (discontinued 2022) | **Ч** (SDK GPL, драйверы закрыты) | **X** | **X** | **X** | **X** | **X** | **Н** | Снят с продажи; драйверы нельзя распространять; Win7–10 |
| **vJoy** | **Ч** (старый) | **Н** | **Н** | **X** (релиз 2018) | **П** (исходники на GitHub) | **Н** (лицензия не указана) | **Ч** (DirectInput, не XInput) | **X** | **X** | **Ч** (несколько джойстиков, но XInput 4 и старое) | **Н** | Нет XInput; 2018; лицензия неясна |
| **LuminalVGBus** | **Н** | **Н** | **X** (не подписан, никогда не загружался) | **Ч** (alpha, push 08.2026) | **П** (BSD-3) | **П** (BSD-3) | **Ч** (форк ViGEmBus) | **X** | **X** | **Ч** | **Н** | Альфа; не подписан/не тестировался; форк кода ViGEmBus без подтверждённого фикса UAF |
| **Windows-Virtual-Devices (titanfyre)** | **Ч** (заявлено) | **Ч** (заявлено) | **Н** (заявлено MS-signed, не проверено) | **X** (демо 1 час) | **Ч** (демо; полная версия платная/закрытая) | **Н** | **Ч** (заявлено) | **Ч** | **Ч** | **Н** | **Н** | Демо-лимит; закрытая платная версия; непроверенная подпись; 1 звезда |
| **Nefarius VirtualPad** | **Н** | **Н** | **Н** | **Н** (закрытый коммерческий) | **X** (закрытый) | **Н** (по договору) | **Н** | **Н** | **Н** | **Н** | **Н** | Публично нет условий/кода; UNKNOWN |
| **Собственный backend (VHF/UMDF2)** | **Н** (проект) | **Н** (проект) | **Н** (нужна своя подпись/аттестация) | **Н** (нет реализации) | **П** (будет наш) | **П** (наш) | **Н** | **Н** | **Н** | **Ч** (зависит от реализации/игр) | **Н** | Дорого/долго; подпись; XUSB; поддержка; вариант C |

### 5.1. Классификация по статусам

**Подтверждено (документами/статической проверкой, без установки):**
- ViGEmBus: EOL-статус, причина архивирования (trademark), дата релиза 02.11.2023, удаление автообновлятора в v1.22.0, BSD-3; совпадающий с публичным LPE-разбором шаблон кода в исходниках v1.22.0; WHQL-подписи старого 1.17.333 `.sys/.cat`; невозможность 8 XInput (лимит ОС 4).
- FakerInput: архив 19.08.2026, последний релиз 19.12.2025; UMDF2-архитектура и состав HID-коллекций; подписи MSI/DLL/CAT (Ryodigi EV, timestamp), членство в каталоге; ограничение авто-сброса в UMDF (TODO/#7); MIT.
- HIDMaestro: активность (v2.4.2), MIT, SHA-256 ZIP, неподписанные релизные бинарники, самоподписанная модель `HIDMaestroTestCert` (Root/TrustedPublisher/LocalMachine\My), UMDF2 x64 + XInput companion, elevated-создание, заявленные функции и лимит XInput 4; невозможность закрепления XInput-слота.
- libvirtualhid: активность, стабильный релиз и хэш; Authenticode MSI/каталога (David Lane, Microsoft ID Verified CA, timestamp); членство DLL/INF в каталоге; LB-SAL 1.0 и платная machine-лицензия с онлайн-валидацией и офлайн-лимитами; официальная цель Win11 21H2+, Win10 best-effort; Win10-дефект GameInputSvc; XUSB недокументирован.
- VIIPER/usbip-win2: версии/даты/хэши/Authenticode; GPL-3.0 и условия libVIIPER; kernel-mode драйверы; недавние критические BSOD-исправления (0.9.7.8→0.9.8.0) и предупреждение о регрессиях в 0.9.8.1; перезапуск USB-хабов при установке.
- Microsoft: XInput — максимум 4 контроллера, индексы 0–3 не изменяются; Raw Input различает устройства; VHF — только kernel-mode source driver; политика подписи kernel-драйверов с Win10 1607.
- Локально: ни один кандидат не установлен; `signtool` отсутствует; probe RP-00 (1 физический XInput, 4 клавиатуры/2 мыши, `BLOCKED_DRIVER_NOT_INSTALLED`).

**Частично подтверждено:**
- Совместимость с Windows 10 (19045.6456) и Windows 11 у HIDMaestro/libvirtualhid/VIIPER — по документации/тестам авторов, не нами.
- «До 8 игроков» у HIDMaestro (6 проверено автором, 8 — нет; XInput 4; K+M объединяются ОС) и libvirtualhid/VIIPER (не проверялось; офлайн-лицензия libvirtualhid ограничивает 1 устройство).
- Безопасное удаление/переустановка всех кандидатов — только по документации; на этой машине не проверялось.
- Нейтрализация и отпускание клавиш при завершении клиента у HIDMaestro — по документации; у FakerInput — известно, что драйвер этого не делает.
- Коммерческие условия libvirtualhid — требуется договор/проверка у LizardByte; издатель подписи — физлицо.
- Поведение установщика usbip-win2 0.9.8.1 с тестовым CA — по комментарию в исходнике и предупреждению VIIPER; сам установщик не распакован.
- Игровая совместимость (DirectInput/Raw Input/XInput, Heroes III) — не проверялась.

**Не подтверждено (UNKNOWN / NOT VERIFIED):**
- Создание устройств, перечисление в `joy.cpl`, XInput/Raw Input/DirectInput/WGI, подача ввода — для всех (BLOCKED до установки).
- `signtool verify /kp /v`; подписи драйверов внутри ViGEmBus 1.22.0 и USBip-0.9.8.1-x64.exe; подписи драйверов HIDMaestro после локальной подписи.
- Воспроизведение LPE ViGEmBus; эксплуатация usbip-win2 #181; поведение Win10 GameInputSvc; проблемы FakerInput #6/#1.
- 8 одновременных устройств; crash/neutralization/watchdog; hot-switch; удаление; Win11; античиты; защищённый рабочий стол/UAC.

**Не подходит (X) для новой коммерческой поставки:**
- **ViGEmBus/ViGEmClient** — EOL + неисправленная публично описанная kernel LPE-гонка (совпадающий код в v1.22.0).
- **FakerInput** — архив, нет обновлений, нет авто-сброса в UMDF, один экземпляр устройства, проблемы удаления; только референс/POC.
- **VIIPER + usbip-win2** — не для первой поставки (GPL, kernel BSOD-история, тяжёлая установка, test CA history).
- **DuoController, WinUHid, VirtualInput, loki-hidriver, vmulti, hvdk, vJoy, Interception, LuminalVGBus, Windows-Virtual-Devices** — не готовы/не подписаны/устарели/лицензионные ограничения/не виртуальные устройства.
- **x360ce, DS4Windows, HidHide** — не являются системным backend (обёртка/фидер/фильтр).
- **inputtino** — Linux-only. **Nefarius VirtualPad** — закрытый, UNKNOWN.

---

## 6. Ограничения аппаратной и игровой архитектуры

### 6.1. XInput: максимум 4 слота, слот нельзя закрепить

- Microsoft Learn: XInput поддерживает **до четырёх** контроллеров одновременно; `dwUserIndex` — 0–3, назначается автоматически, «is not modifiable».
- В пробе RP-00 физический контроллер занимает слот 1. Значит, при подключённом физическом геймпаде доступно **не более 3** XInput-слотов для виртуальных контроллеров; без физического — 4.
- Индексы XInput вычисляются **внутри каждого процесса игры** (`xinput1_4.dll`), а не системной таблицей; закрепить виртуальный контроллер за слотом или вытеснить физический нельзя (подтверждено ответом мейнтейнера HIDMaestro в issue #57). Физический контроллер может занять слот 0 и «сдвинуть» виртуальный; игры, читающие только `dwUserIndex == 0`, могут видеть физический контроллер вместо виртуального.
- **8 XInput-геймпадов технически невозможны** через XInput API — ни ViGEmBus, ни HIDMaestro/libvirtualhid/VIIPER этого не изменят.

### 6.2. Что реально можно обещать для 8 участников

| Сценарий | Реальность | Что обещать |
|---|---|---|
| 8 одновременных XInput-геймпадов | Невозможно (лимит XInput 4; физический занимает слот) | Нет; максимум 4 XInput (и то без гарантии индекса), при физическом — 3 виртуальных |
| 8 HID/DirectInput-геймпадов | Возможно создать 8 отдельных HID-устройств (HIDMaestro: лимита нет по документации, проверено 6; libvirtualhid/VIIPER — по устройству на профиль; 8 не проверялось) | Только если конкретная игра поддерживает ≥8 DirectInput/Raw Input устройств; иначе нет |
| 8 независимых клавиатур/мышей в одной игре | Windows объединяет клавиатуры/мыши для оконных сообщений и большинства игр; Raw Input различает устройства, но игра должна это поддерживать; состояние клавиатуры (Caps/Scroll Lock и т.п.) общесистемное | Нет; для K+M — hot-seat/поочерёдный ход с одним активным владельцем, либо отдельные устройства для игр с Raw Input (не гарантируется) |
| 8 участников в сессии/очереди | Логически — да: 8 слотов, независимые права pad/K/M, назначение/смена ролей, одновременная передача разным типам устройств | Да (логический слой); фактическое одновременное управление ограничено 4 XInput и общей природой K+M |
| Смешанный режим | 4 XInput-геймпада (или 3 + физический) + один активный K+M-владелец (hot-seat); либо HID-геймпады для игр с DirectInput | Да, с явным отображением лимитов в UI |

### 6.3. Клавиатура и мышь: системный ввод, Raw Input, DirectInput, оконные сообщения

- Виртуальные HID-клавиатура/мышь входят в системный стек как обычное устройство: HID class → Raw Input / DirectInput / системные сообщения / `GetAsyncKeyState` и т.п. Это **не** синтетические `WM_*`/`SendMessage` и не `SendInput`: игра, которая игнорирует оконные сообщения, но читает Raw Input/DirectInput/XInput или состояние клавиш, увидит такое устройство как реальное железо (при условии, что устройство и профиль распознаны игрой). Это и есть причина отказа от старого оконного backend.
- **Ограничения:**
  - Windows обычно объединяет несколько клавиатур/мышей в общий поток; игры, работающие с оконными сообщениями/DirectInput, часто не различают источник. Raw Input умеет различать устройства (Microsoft Learn: «two mouse devices»), но это поддержка со стороны игры.
  - HIDMaestro заявляет, что 4 мыши с одинаковым VID/PID получают 4 разных пути Raw Input, а 2 клавиатуры видят общий LED-статус; Windows объединяет последовательные движения мыши в одно `WM_INPUT` (суммарное перемещение сохраняется).
  - libvirtualhid: Unicode-текст и абсолютное позиционирование мыши всегда идут через Win32 fallback (не Raw Input-видимое HID); driver-backed — клавиатура и относительная мышь.
  - FakerInput: один HID-десктоп (keyboard + consumer + relative/absolute mouse); несколько абсолютных мышей не поддерживаются.
  - HIDMaestro: поддерживает NKRO, consumer keys, LED, абсолютный указатель через дескриптор; заявлено отпускание клавиш при завершении потребителя.
- **Игры, не принимающие оконные сообщения:** системный HID-путь решает проблему синтетических сообщений, но **не гарантирует** совместимость: игра может использовать эксклюзивный ввод, anti-cheat, защищённый режим, собственные драйверы/фильтры; виртуальные устройства могут быть заблокированы или сочтены подозрительными. Не обещать обход античитов/защиты. Проверка на конкретной игре обязательна.

### 6.4. Heroes III

- Heroes III (1999) в этой сессии не установлена/не запускалась; её версия, режим (окно/полный экран), способ чтения мыши/клавиатуры не зафиксированы — **K01 NOT RUN**.
- Ожидание: системная виртуальная HID-мышь и клавиатура должны работать в hot-seat режиме там, где старый оконный backend не проходил (если проблема была именно в synthetic window messages). Но это гипотеза; требуется проверка на реальной игре: мышь (относительная/абсолютная), левый/правый клик, колесо, клавиши, отсутствие залипаний, отсутствие конфликта с физической мышью.
- Для Heroes III не нужен геймпад; достаточно K+M. Ответственность за ввод — только у активного владельца хода; смена фокуса/Alt-Tab/выход из игры → немедленная нейтрализация.

### 6.5. Hotplug, идентичность, физические устройства

- **Идентичность** нужна, чтобы при потере права/связи устройство не исчезало: `NeutralizeInput` переводит в нейтральное состояние (все кнопки/оси/клавиши отпущены), устройство и слот остаются; при возобновлении права применяется свежий снимок состояния, без повторного создания устройства.
- HIDMaestro заявляет стабильные пути/серийники/ContainerID по `identityKey` между пересозданиями/перезагрузками; libvirtualhid/VIIPER стабильность при neutral/restart **не подтверждена** (нужен тест).
- **Hotplug и слоты XInput:** подключение/отключение физического или виртуального контроллера может изменить назначение слотов XInput в уже запущенной игре (слоты вычисляются в процессе игры). Поэтому: не уничтожать устройство без необходимости; предупреждать, что при смене состава физических устройств игра может переназначить игроков; тестировать V02/V03.
- **Физические устройства** не перехватываем и не скрываем: HidHide/фильтры не используются; физический ввод остаётся у локального пользователя. Конфликт «физический + виртуальный» на одном XInput-слоте — известное ограничение; в архитектурном слое логический слот отделён от реального XInput-индекса.

---

## 7. Целевая архитектура CRAFTCODE-LINK Remote Play 2.0

### 7.1. Принципы

1. **CRAFTCODE-LINK не зависит от конкретного драйвера.** Игровая логика, права, слоты и транспорт не знают, HIDMaestro это, libvirtualhid, собственный драйвер или mock. Backend выбирается конфигурацией и проверяется capability-probe.
2. **Разделение ответственности:** GameSession ↔ PermissionManager/TurnManager ↔ DeviceManager (логические устройства) ↔ InputRouter/Transport ↔ DriverBackend ↔ DeviceHost/Watchdog.
3. **Авторизация — только в PermissionManager/GameSession.** Backend/DeviceHost не принимают решений о правах; они исполняют нормализованные команды и не доверяют сети.
4. **Neutralize ≠ Destroy.** Потеря права/связи/фокуса/видео/таймаута → `NeutralizeInput` (устройство и identity сохраняются). `DestroyDevice` — только закрытие сессии, смена типа устройства, аварийная политика или явный локальный сброс.
5. **Fail-closed.** Любая неопределённость (неизвестная generation, устаревший пакет, ошибка backend, потеря heartbeat, несовпадение версии драйвера) → нейтральное состояние; возобновление только по новому действующему grant и свежему снимку.
6. **Никакого старого Gamepad SDK** (`link_pads.hpp`, `CRAFTCODE.LINK.Pad.v1`, `WM_COPYDATA`-геймпад, оконный whitelist/SendMessage как основной путь) — ни как backend, ни как fallback. Старые клиенты получают понятный отказ с требованием обновить Remote Play; звонки/трансляции не ломаются.
7. **Никаких игровых интеграций, прокси-DLL, инъекций, обхода античитов/подписи.** Только системные устройства, распознаваемые ОС.

### 7.2. Интерфейс backend (обязательный контракт)

```ts
type DeviceType = 'gamepad' | 'keyboard' | 'mouse';
type ReasonCode =
  | 'USER_REVOKE' | 'EMERGENCY_STOP' | 'HOST_FOCUS_LOST' | 'GUEST_FOCUS_LOST'
  | 'VIDEO_UNAVAILABLE' | 'INPUT_DEVICE_DISCONNECTED' | 'ICE_DISCONNECTED'
  | 'TARGET_CHANGED' | 'RATE_LIMIT' | 'SEQUENCE_ERROR' | 'SESSION_CLOSED'
  | 'HEARTBEAT_TIMEOUT' | 'BACKEND_ERROR' | 'OFFER_EXPIRED' | 'UNKNOWN';

interface VirtualInputBackend {
  // Идентификация и возможности; не требует создания устройств
  getInfo(): Promise<{
    backendId: string;            // 'hidmaestro' | 'libvirtualhid' | 'own' | 'mock'
    version: string;
    capabilities: {
      gamepad: boolean; keyboard: boolean; mouse: boolean;
      absoluteMouse: boolean; unicodeViaHid: boolean;
      maxDevicesPerType: number | 'unlimited-unknown';
      xinputMaxSlots: 4;
      requiresAdminForCreate: boolean;
      requiresOnlineLicense: boolean;
      identityPreservedAcrossRestart: 'documented' | 'unknown';
    };
  }>;

  // Здоровье backend/драйвера: установлен ли, запущен ли, версия, лицензия, ошибки
  healthCheck(): Promise<{
    ok: boolean; driverInstalled: boolean; driverVersion?: string;
    backendReady: boolean; lastError?: string; checkedAt: number;
  }>;

  // Создание/получение устройства по логическому ключу (идемпотентно для того же slot+type+identityKey)
  createDevice(spec: {
    logicalSlot: number;          // 1..8, не равен XInput user index
    type: DeviceType;
    profileId: string;            // напр. 'xbox-360-wired' | 'hid-keyboard' | 'hid-mouse-relative'
    identityKey: string;          // стабильный ключ (session-independent или sessionKey+slot)
    capabilities?: string[];
  }): Promise<DeviceHandle>;

  // Уничтожение только своего устройства; чужое/неизвестное — ошибка, не трогать
  destroyDevice(handle: DeviceHandle): Promise<void>;

  // Применение нормализованного снимка/кадра; только для активного grant
  applyInput(handle: DeviceHandle, frame: InputFrame): Promise<ApplyResult>;

  // Немедленно отпустить всё и сохранить устройство/identity
  neutralizeInput(handle: DeviceHandle, reason: ReasonCode): Promise<void>;

  // Аварийно нейтрализовать ВСЕ устройства backend; идемпотентно; вызывается локально
  emergencyStop(reason: ReasonCode): Promise<{ neutralized: DeviceId[]; failed: DeviceId[] }>;

  getDeviceState(handle: DeviceHandle): Promise<{
    lifecycle: 'Absent' | 'Creating' | 'ConnectedNeutral' | 'ConnectedActive' | 'Destroying' | 'Failed';
    identity: string;             // стабильный ключ/идентификатор backend
    neutral: boolean;
    lastAppliedGeneration?: number;
    lastAppliedSeq?: number;
    health: 'ok' | 'degraded' | 'failed';
    error?: string;
  }>;
}
```

**Семантика `InputFrame` (нормализованные данные, без сырых сетевых структур):**
- `gamepad`: `buttons` (16 бит), `lx, ly, rx, ry` (-32767..32767), `lt, rt` (0..255); снимок состояния.
- `keyboard`: `modifiers` + полный набор зажатых HID usage-кодов (снимок); допустимы отдельные надёжно доставляемые переходы (edge) для коротких нажатий, но при потере/пересинхронизации применяется полный снимок (пустой набор = всё отпущено).
- `mouse`: `buttons`, относительные `dx, dy`, `wheel`, `pan`; для absolute-профиля — абсолютные X/Y в допустимом диапазоне. Относительные дельты аккумулируются/дедуплицируются по `seq`, устаревшие не переигрываются.
- В `InputFrame` не входят: пути, HWND, имена окон, текст, пароли, произвольные команды ОС. Валидация размеров/диапазонов — до backend.

### 7.3. Слои и ответственность

1. **GameSession (хост-авторитетная).** `sessionId`, `roomId` (псевдонимизированный), `hostId`, `hostEpoch`, `revision`, участники, жизненный цикл, target (игра/окно — только как локальная политика хоста), состояние видео. Снимки состояния — у действующего хоста; смена хоста — согласованная транзакция.
2. **PermissionManager / TurnManager.** Независимые разрешения на `gamepad`, `keyboard`, `mouse` для каждого участника; явное согласие хоста и гостя; `grantId`, `generation`, `sessionId`, `hostEpoch`, срок; `Offered → Accepted → Active ↔ Paused → Revoked/Expired → None`; повторный оффер — новый `grantId`. Истечение хода/таймера отзывает ввод, **не уничтожая устройство**. TurnManager — отдельно от транспортного lease.
3. **DeviceManager (логические устройства и слоты).** 8 логических слотов, каждый — отдельные `VirtualDevice` для типов, разрешённых в сессии; хранит `logicalSlot ↔ backend handle ↔ backendId ↔ type ↔ profileId ↔ identityKey`. Состояния: `Absent → Creating → ConnectedNeutral ↔ ConnectedActive → Destroying → Absent`, `Failed`. Один писатель на устройство/тип; конфликт (два участника на один слот/устройство) запрещён по умолчанию; cooperative mapping — только будущая явная политика. При смене владельца/профиля того же типа устройство сохраняется; при смене типа — явное пересоздание; потеря разрешения → только `neutralizeInput`.
4. **InputRouter / Transport.** Отдельный аутентифицированный канал ввода, независимый от видео/аудио; проверяет `sessionId`, `hostEpoch`, `grantId`, `generation`, `slot`, `type`, `seq`, монотонность/свежесть, лимиты размера/частоты; защита от повторов/устаревших/дублирующихся пакетов; скользящее окно; сброс при новом `grantId`; отдельные надёжные переходы для клавиш/кнопок и state-снимки; при разрыве — сброс held-состояний и `NeutralizeInput`; не пересылать устаревшие оси/дельты. Не выдавать 120/250 Гц за факт до измерений.
5. **DriverBackend + DeviceHost.** Отдельный процесс-владелец устройств (`DeviceHost`), изолированный от сети/UI: принимает только нормализованные команды по локальному защищённому IPC (named pipe с ACL текущего пользователя, ограниченные сообщения, allowlist команд); владеет handle'ами backend; применяет вход; выполняет neutral/emergency; сообщает здоровье/состояние. Для HIDMaestro DeviceHost запускается с нужными правами (создание устройств требует администратора), но **не имеет сетевого доступа** и не парсит удалённые пакеты; для libvirtualhid — без администратора (broker service); для mock — в тестах.
6. **Watchdog / Supervisor.** Отдельный минимальный процесс/поток, независимый от рендерера и сети:
   - heartbeat с DeviceHost; при потере — `emergencyStop`/`neutralizeInput` всех устройств;
   - при падении/зависании DeviceHost — завершить, перезапустить, выполнить cleanup осиротевших устройств (HIDMaestro sweep / backend-specific), пересоздать устройства с теми же `identityKey` в нейтральном состоянии;
   - локальная горячая клавиша **Ctrl+Shift+F9** обрабатывается нативным слоем (не рендерером): немедленный `emergencyStop` (все устройства нейтрализованы; при необходимости уничтожены согласно политике) — работает даже при зависшем UI/сети;
   - после любого старта/рестарта — сначала нейтральное состояние; никакого воспроизведения последнего состояния без нового действующего grant и свежего снимка.
7. **Диагностика.** События DeviceManager/backend в существующую диагностику RP-00: псевдонимизированные `gameSessionRef/grantRef/deviceRef`, коды причин, состояния, счётчики; без сырого ввода/клавиш/координат/путей.

### 7.4. Ключевые сценарии Remote Play 2.0 (mapping)

| Требование | Механизм | Проверка в RP-01B |
|---|---|---|
| До 8 игровых участников | 8 логических слотов; отдельные права pad/K/M; физические лимиты XInput 4 / K+M общие отображаются честно | T01/T02 + POC: 8 HID-устройств (если игра), 4 XInput + физический |
| Независимые права на геймпад, клавиатуру, мышь | PermissionManager: отдельный grant на каждый тип; UI и IPC не обходят | U04, S01 |
| Одновременная передача управления несколькими участниками | Разные логические слоты/устройства; конфликт одного устройства запрещён; K+M — по правилам режима | POC 2+ геймпада, K+M одновременно на разных устройствах |
| Назначение и смена игровых ролей | Хост управляет слотами/правами; TurnManager для очереди; новый grantId | T01, T02, 20 истечений/50 regrant |
| Нейтрализация при потере связи | Транспорт/DeviceHost: heartbeat timeout → `neutralizeInput` для всех активных; устройство остаётся | V04, V05, N02, N04 |
| Сохранение идентичности при временной потере связи | `NeutralizeInput` не удаляет устройство; `identityKey` стабилен; после re-grant — свежий снимок | V03/V04; HIDMaestro identity key |
| Освобождение всех нажатых клавиш/кнопок | Нейтральный снимок: кнопки/оси/триггеры = 0; клавиатура = пустой набор; мышь = кнопки 0, движение 0; при завершении потребителя — отпускание драйвером (HIDMaestro) + watchdog | V05, S03; kill helper |
| Защита от устаревших пакетов и повторов | `hostEpoch/grantId/generation/seq`, окно свежести, отбрасывание old-gen/дублей, сброс на новом grant | T02, N01, S01 |
| Watchdog аварийного завершения | Отдельный процесс; heartbeat; локальный Ctrl+Shift+F9; fail-closed | V05, S03, kill DeviceHost |
| Восстановление после падения helper | Supervisor перезапускает DeviceHost, cleanup сирот, пересоздание по `identityKey` в neutral; fresh snapshot | V05; 3× kill/restart |
| Смена игрового хоста без смены организатора звонка | GameSession/HostSwitch-транзакция: propose/confirm → old host neutral/revoke → new `hostEpoch` → new host выбирает игру/права; голосовая комната/её владелец не меняются | H01–H03; 3 клиента |
| Устройство не уничтожается при потере разрешения | `neutralizeInput` вместо `destroyDevice`; destroy — только session close/type change/emergency | V04, T03; unit + POC |

### 7.5. Выбор backend и безопасность

- Конфигурация: `backendId` + закреплённые `version`/`sha256` + `profileMap` (gamepad: Xbox 360/Generic; K/M: keyboard/mouse profile). При старте DeviceHost проверяет `healthCheck()` и версию; несовпадение → `BACKEND_ERROR`, устройства не создаются (fail-closed).
- **Запрещён** автоматический fallback на старый SDK, `SendInput` или оконные сообщения как «системное устройство». `SendInput` не является системным HID и не подходит для игр с Raw Input/DirectInput/XInput; если когда-либо будет рассматриваться отдельный режим K+M, он должен быть явно помечен в UI как не-системный и не использоваться в играх/под античитом.
- **MockBackend** — только для тестов/CI; в production-сборке не выбирается (или скрыт за явным тестовым флагом).
- **Elevated DeviceHost:** минимальный набор команд, allowlist, проверка SID вызывающего, никаких сетевых сокетов, загрузки DLL/плагинов, запуска процессов по команде; входящие данные только из проверенного локального канала. Для варианта B (libvirtualhid) DeviceHost не требует администратора, что предпочтительнее по атакуемой поверхности.
- **Логи и приватность:** только allowlist-события (как в RP-00); без сырых клавиш/координат/путей; pseudonymized refs.

---

## 8. Итоговое решение: варианты A, B, C

### 8.1. Вариант A — рекомендуемый (условно): HIDMaestro 2.4.2

**Почему выбран.**
- Единственный активный **свободный (MIT)** backend, который покрывает **геймпад + клавиатуру + мышь** и не требует онлайн-лицензий/платы за каждую машину.
- На x64 стандартные профили работают через **UMDF2** (пользовательский режим) без собственного kernel-mode драйвера — меньше последствий сбоя, чем у ViGEmBus/usbip-win2 kernel-драйверов.
- Активная разработка (релизы ноября 2026), заявленные DirectInput/XInput/Raw Input/WGI/SDL3, 344 профиля, 103 K+M, стабильная identity по ключу, отпускание клавиш/кнопок при завершении потребителя, удаление осиротевших устройств при следующем запуске.
- Не выбирается «потому что проще интегрировать»: у него есть реальные минусы (см. ниже), поэтому рекомендация **условная** — до прохождения security gate RP-01B и явного решения владельца.

**Остающиеся риски.**
- Самоподписанный корневой сертификат `HIDMaestroTestCert` (10 лет, приватный ключ в `LocalMachine\My`) в `LocalMachine\Root` и `LocalMachine\TrustedPublisher` — принципиальное отличие от подписи цепочкой Microsoft/публичного CA. Требуется оценка ИБ/владельца; на корпоративных ПК/с антивирусной политикой может блокироваться.
- Неподписанные релизные бинарники SDK/утилит (только SHA-256 GitHub-ассета); цепочка поставки требует собственной сборки из исходников (или как минимум pinned-версии + проверки хэша + подписи нашего DeviceHost).
- Создание устройств требует администратора → elevated DeviceHost; риск атаки на привилегированный процесс нужно минимизировать изоляцией.
- Молодой проект; нет независимого аудита; самозаявленные тесты; возможны регрессии (более 100 релизов за 8 месяцев).
- ARM64/composite → kernel-mode usbip-win2 (0.9.8.1); на x64 стандартных профилях не используется.
- Windows 10 19045.6456 не проверялась (тест автора — 19044), Windows 11 — не проверялась.
- XInput: 4 слота, нельзя закрепить, физический может вытеснить; 8 XInput невозможно; 8 HID-устройств не проверялись.
- .NET 10-зависимость и интеграция через отдельный хост/NativeAOT.

**Что потребуется для внедрения.**
1. Явное разрешение владельца: установка HIDMaestro на тестовый ПК/ВМ, установка локального сертификата в Root/TrustedPublisher, запуск elevated DeviceHost.
2. Юридическая проверка MIT-текста и third-party notices; фиксация версии `v2.4.2` + SHA-256 ZIP `3ad70c8e…`; по возможности — собственная сборка из исходников и подпись нашего DeviceHost.
3. Реализация `HidMaestroBackend` (C#/.NET 10 NativeAOT-хост) за контрактом `VirtualInputBackend`; маппинг профилей: `xbox-360-wired` для XInput-игр; HID-профили для DirectInput/RawInput; клавиатура/мышь (relative; absolute при необходимости — HID-дескриптор); `identityKey` на логический слот.
4. Изолированный elevated `DeviceHost` + локальный IPC + watchdog (отдельный процесс) + локальный Ctrl+Shift+F9; на старте — cleanup/sweep + нейтральное состояние; проверка `ReleasesOnConsumerExit` на практике.
5. Упаковка: не включать установщик HIDMaestro в LINK-установщик без отдельного решения; на первом этапе — только тестовая ВМ/ПК; после проверки — согласованная процедура установки/удаления/отката, информирование пользователя о драйвере и сертификате.
6. Проверка на Win10 19045 и Win11 (чистая ВМ), 4 XInput + физический, 8 HID (если игра), K+M в Heroes III и Raw Input-стенде, crash/restart, uninstall, антивирус.

**Как тестировать без установки драйвера.**
- Контрактные тесты `VirtualInputBackend` с mock-адаптером (Create/Neutral/Identity/Destroy/Emergency/HealthCheck, stale/replay, 8 логических слотов, смена прав, host switch) — без драйвера и без ввода.
- Offline-проверка релиза: SHA-256, GitHub digest, Authenticode (у HIDMaestro — только ZIP digest и статусы внутренних файлов), фиксация версии; статический разбор исходников (лицензия, self-signed cert, elevated install).
- «Dry-run» health/probe-режим: проверить отсутствие/наличие драйвера, версию, сертификаты, состояние служб — без создания устройств.
- Всё, что касается реального HID-ввода/перечисления, — **BLOCKED до установки** (потребуется отдельное разрешение).

**Условия перед установкой.** Письменное согласие владельца на установку драйвера и локального сертификата; отдельный тестовый ПК/ВМ со снапшотом/точкой восстановления; фиксация и проверка версии/хэша; план отката (HIDMaestroUninstall + проверка отсутствия устройств/сертификата); запрет на установку на рабочий ПК без согласия; отсутствие античит-игр в тесте; понимание, что это тест, а не релиз.

### 8.2. Вариант B — запасной: libvirtualhid (стабильный v2026.914.1218.10) с коммерческой лицензией

**Почему выбран.**
- Активный проект LizardByte; production-подписанный MSI и подписанный каталог с цепочкой Microsoft ID Verified CA и timestamp (не самоподписанный корень); членство драйверных DLL/INF в каталоге подтверждено статически.
- UMDF2 + XUSB companion; собственного kernel-драйвера нет; приложения работают без администратора (установка — администратором; broker service).
- Единый C++ API для геймпада, клавиатуры и относительной мыши; подходит для нативного Go/C++ DeviceHost без .NET.
- Коммерческая лицензия доступна (yearly/lifetime machine license) — легальный путь для коммерческого продукта.

**Остающиеся риски/ограничения.**
- Платно + онлайн-проверка Polar (старт и каждые 24 ч); при недоступности Polar создание новых устройств ограничено одним, существующие удаляются до одного через час; годовая лицензия требует проверки в 25 ч; после перезагрузки — онлайн; lifetime сохраняет одно устройство офлайн. Для 8 игроков нужна доступность сервера или отдельное соглашение.
- LB-SAL 1.0 на драйвер/broker: не open-source, запрет распространения/модификации/коммерческого использования без письменного разрешения; библиотека MIT. Нужно согласование с LizardByte.
- Официально Windows 11 21H2+ AMD64; Windows 10 2004+ best-effort; на Win10 Xbox Series + `GameInputSvc` — известный дефект (обход: Xbox 360 профиль). ARM64 пакетов нет.
- Издатель подписи MSI/каталога — физическое лицо `David Lane`, не `LizardByte LLC`; нужно подтверждение полномочий/юридической чистоты.
- `broker.exe` и утилиты не подписаны Authenticode; драйверные PE подписаны только каталогом.
- Xbox 360 — недокументированный XUSB contract; регрессионное тестирование на каждом выпуске Windows.
- Абсолютная мышь и Unicode — Win32 fallback (не HID); для Heroes III это может быть приемлемо (обычная относительная мышь), но проверить.
- 8 устройств не проверялись; XInput max 4.

**Что потребуется для внедрения.**
1. Согласовать и приобрести коммерческую лицензию/письменное разрешение LizardByte; подтвердить, что издатель подписи уполномочен; проверить офлайн-условия для сценария 8 игроков.
2. Зафиксировать стабильный релиз `v2026.914.1218.10` (SHA-256 `bc31539a…`); не использовать pre-release без отдельного решения; проверять подписи MSI/каталога и членство файлов при установке.
3. Реализовать `LibVirtualHidBackend` (C++/C ABI → Go/Node) за тем же контрактом; DeviceHost без администратора; broker service; профили Xbox 360 для XInput, HID для DirectInput; клавиатура + relative mouse.
4. Watchdog/neutralize/identity: проверить, сохраняется ли устройство/identity при neutral и что происходит при падении/рестарте DeviceHost и broker (по документации рестарт broker удаляет устройства — значит, identity/пересоздание нужно тестировать).
5. Тестовый ПК/ВМ Win10 19045 + Win11, лицензия Polar (онлайн) и сценарий недоступности Polar; удаление/откат.

**Тестирование без установки.** То же: mock-контракт + offline-проверка MSI/каталога (уже частично сделана) + статический анализ условий лицензии; реальные устройства — только после установки с разрешением.

**Условия перед установкой.** Письменное согласие владельца; коммерческая лицензия/договор; тестовая ВМ/ПК со снапшотом; проверка подписей/хэшей; план отката (uninstall MSI, проверка что broker/устройства удалены); интернет для активации/проверки Polar; понимание ограничений Win10/офлайн.

### 8.3. Вариант C — собственный backend (KMDF/VHF или UMDF2+mshidumdf)

**Что это.** Собственный драйвер виртуальных HID-устройств (геймпад/клавиатура/мышь) + XInput-совместимый профиль (XUSB companion или xinputhid-путь) + собственный user-mode DeviceHost/API за контрактом `VirtualInputBackend`.

**Почему может понадобиться.**
- Если политика безопасности запрещает самоподписанный корневой сертификат (A), а платная/онлайн-лицензия и LB-SAL (B) неприемлемы для продукта; либо если нужна полная независимость и контроль над подписью/исходниками.
- Вариант C позволяет построить модель доверия без стороннего драйвера: собственная подпись через Microsoft Dev Portal (attestation/HLK) + собственный публичный сертификат для user-mode компонентов.

**Почему не первый релиз.**
- VHF — только kernel-mode source driver (KMDF/WDM); нужен собственный kernel-драйвер, аттестация/HLK, EV-сертификат, Partner Center, тестовая лаборатория; для XInput — XUSB companion/xinputhid, что опирается на недокументированные/внутренние контракты (libvirtualhid сам это признаёт).
- UMDF2-путь (mshidumdf + xinputhid) требует глубокой экспертизы по PnP/HID/XInput и всё равно потребует подписи пакета доверенным сертификатом; самостоятельная реализация XInput-совместимости — отдельный крупный риск.
- Нужны постоянные регрессионные тесты на каждом обновлении Windows 10/11, античит-совместимость, поддержка пользователей, процедуры удаления/отката.

**Ориентировочная стоимость и сложность (планировочная оценка, не измерение и не коммерческое предложение).**
- Команда: 1–2 driver-инженера (C/C++, WDK, PnP/HID/XInput), 1 инженер по тестированию/безопасности, привлечённый юрист для подписи/лицензий.
- Сроки: 6–12 месяцев календарно; **9–18 человеко-месяцев** на production-качество (исследование/threat model 2–4 недели; прототип UMDF2/KMDF 2–3 месяца; XInput-совместимый путь 1–2 месяца; подпись/аттестация/HLK 1–2 месяца; установщик/обновление/удаление 1–2 месяца; матрица Win10/11, 8 устройств, crash/stress, антивирусы/античиты 1–2 месяца).
- Деньги: EV-сертификат, Partner Center/HLK-тестирование, тестовое оборудование/ВМ, возможные консультации по WDK/XUSB — точные суммы **UNKNOWN** (зависят от страны/аккаунта/лаборатории; в этой сессии не закупались).
- Главные технические риски: недокументированный XUSB (XInput), подпись/HLK, стабильность kernel-драйвера (BSOD), совместимость с античитами, 8 устройств/слоты XInput, поддержка Windows 11/ARM64.

**Тестирование без установки.** Тот же mock-контракт + сборка драйвера в CI (только компиляция/статический анализ, без загрузки) + проверка INF/каталогов; загрузка и реальные устройства — только в тестовой ВМ с testsigning/подписанным драйвером и отдельным разрешением.

**Условия перед стартом C.** Решение владельца о финансировании/сроках; наличие WDK/VS и команды; понимание, что это не ускорит RP-01B; при этом RP-01B (логические слои, mock, watchdog, транспорт) можно делать параллельно и не зависеть от выбора A/B/C.

### 8.4. Сравнение A/B/C

| Критерий | A: HIDMaestro 2.4.2 | B: libvirtualhid stable | C: собственный backend |
|---|---|---|---|
| Лицензия | MIT (бесплатно) | Платная machine-лицензия + LB-SAL 1.0 (драйвер) | Своя |
| Подпись драйвера | Самоподписанный локальный сертификат (UMDF2) | Каталог/ MSI подписаны цепочкой Microsoft ID Verified CA (физлицо David Lane) | Своя через Microsoft Dev Portal (attestation/HLK) |
| Kernel-mode драйвер (x64 стандарт) | Нет (UMDF2); composite/ARM64 → usbip-win2 | Нет (UMDF2+XUSB companion) | Зависит от выбора (VHF — KMDF; UMDF2 — нет) |
| Runtime-права | Создание устройств — администратор | Без администратора (после установки) | Зависит от реализации |
| Онлайн-лицензия | Нет | Да (Polar, 24 ч; офлайн-лимит 1 устройство) | Нет |
| Windows 10 | Заявлено x64; тест автора 19044 | Best-effort 2004+; баг Xbox Series/GameInputSvc | Зависит от реализации |
| Windows 11 | Заявлено; тест автора 26200 | Официально 21H2+ AMD64 | Зависит от реализации |
| До 8 игроков | 6 проверено автором, 8 — нет; XInput 4 | Не проверено; офлайн-лицензия ограничивает; XInput 4 | Проектируется; XInput 4 всё равно |
| Срок до POC | Минимальный (готовый SDK) | Средний (лицензия + SDK) | Максимальный (6–12 мес.) |
| Главный риск | Самоподписанный Root CA + неподписанные бинарники + elevated | Платно/онлайн/офлайн-лимит + Win10 best-effort + LB-SAL | Стоимость/сроки/подпись/XUSB/BSOD |

---

## 9. Что проверено и что нельзя проверить без установки

### 9.1. Уже проверено (без установки)

- Скачаны и проверены SHA-256 официальные ассеты (совпадение с GitHub digest для FakerInput, libvirtualhid, HIDMaestro, usbip-win2, VIIPER; локальные хэши для ViGEmBus).
- Authenticode установщиков и извлечённых драйверных файлов; сроки/издатели/цепочки; timestamp-статус.
- Статическое извлечение MSI/CAB (FakerInput, libvirtualhid, старый ViGEmBus 1.17.333), проверка INF/DriverVer/архитектуры, членства файлов в подписанных каталогах.
- Изучены исходники ViGEmBus v1.22.0 (шаблон UAF), FakerInput (отсутствие авто-сброса в UMDF, состав HID), документация/лицензии HIDMaestro, libvirtualhid, VIIPER/usbip-win2.
- NVD/GitHub advisories, публичные сообщения об уязвимостях; локальные read-only проверки служб/драйверов; probe RP-00.

### 9.2. Нельзя проверить без установки/разрешения (BLOCKED/NOT VERIFIED)

1. Создание виртуального геймпада/клавиатуры/мыши и перечисление в Windows (`joy.cpl`, XInput, Raw Input, DirectInput, WGI/GameInput).
2. Подача синтетического ввода и чтение его игрой/тестовым приложением; отсутствие модификации игры; отсутствие зажатых клавиш.
3. `signtool verify /kp /v`; уверенная проверка подписи драйверов внутри ViGEmBus 1.22.0 и USBip-0.9.8.1; подпись драйверов HIDMaestro после локального InstallDriver.
4. Установка/обновление/удаление/откат на Win10 19045 и Win11 (чистая ВМ), включая проверку отсутствия влияния на физические HID/другие драйверы.
5. Windows 11: любые заявления о работе на Win11 требуют отдельного стенда.
6. 1 физический + 2/3/4 виртуальных XInput; 8 HID-устройств; hotplug; стабильность identity при neutral/restart/reboot.
7. Аварийное завершение helper/DeviceHost, watchdog, Ctrl+Shift+F9, отпускание клавиш при kill, восстановление после падения.
8. Heroes III (K01–K03) и современные игры (XInput/DirectInput/Raw Input), античиты, защищённый рабочий стол/UAC, смена фокуса/видео.
9. Воспроизведение LPE ViGEmBus и usbip-win2 issue #181; поведение Win10 GameInputSvc; проблемы FakerInput #6/#1.
10. Реальная смена игрового хоста (3 клиента), транспортные тесты (replay/stale/loss/jitter) на живом драйвере.
11. Поведение установщика usbip-win2 0.9.8.1 с тестовым корневым сертификатом.

---

## 10. План следующего этапа RP-01B

**Цель RP-01B:** независимые `GameSession`, `PermissionManager/Grant`, `TurnManager`, `DeviceManager/Device FSM`, логические слоты и контракт `VirtualInputBackend` с mock-адаптером и watchdog — **без установки драйвера**, чтобы затем подключить выбранный backend (A/B/C) без переписывания игровой логики.

### Этап 0 — Решение владельца (до любых установок)
- Выбор A/B/C или явное разрешение на сравнение A и B на тестовой ВМ.
- Письменное согласие на: установку драйвера и (для A) локального сертификата в Root/TrustedPublisher; запуск elevated DeviceHost (A); коммерческую лицензию/онлайн-проверку (B); тестовый ПК/ВМ, снапшот/точку восстановления; повышение прав.
- Без согласия — только mock/статические проверки, без установки.

### Этап 1 — Контракт и mock (можно начинать сразу)
- Зафиксировать TypeScript/JSON-схему `VirtualInputBackend` (`CreateDevice`, `DestroyDevice`, `ApplyInput`, `NeutralizeInput`, `EmergencyStop`, `GetDeviceState`, `HealthCheck`, `GetInfo`), типы `DeviceSpec`, `InputFrame`, `ReasonCode`, состояния устройства.
- Реализовать `MockBackend` + контрактные тесты: create-neutral-identity-reuse-destroy; emergency идемпотентен; fail-closed при недоступном backend; 8 логических слотов; независимые права pad/K/M; neutral не удаляет устройство; destroy только по политике; stale/replay/old generation отбрасываются; heartbeat timeout → neutral; kill/restart DeviceHost → cleanup + neutral + fresh snapshot.
- Расширить существующий `native/system-input-poc` (mock lifecycle уже есть) или новый модуль; **не** трогать старый SDK/legacy-путь.

### Этап 2 — Разделение слоёв
- `GameSession` (hostEpoch/revision/host switch), `PermissionManager` (grantId/generation, Offered/Accepted/Active/Paused/Revoked/Expired), `TurnManager` (истечение хода не удаляет устройство), `DeviceManager` (8 слотов, mapping, FSM, один владелец), `InputRouter` (seq/freshness/replay window, state snapshots, mouse delta accumulation, лимиты).
- Диагностика: события `device.state`, `input.grant`, `input.neutralized`, `backend.health` с псевдонимизированными ссылками и reasonCode (в рамках allowlist RP-00).
- Тесты: 20 истечений приглашения, 50 regrant/turn циклов, host switch A→B→C→A на mock, смена фокуса/видео — neutral без destroy.

### Этап 3 — DeviceHost + Watchdog (mock)
- Отдельный процесс DeviceHost: локальный pipe с ACL, ограниченные сообщения, allowlist команд; mock-backend; heartbeat.
- Supervisor/Watchdog: перезапуск, cleanup сирот, Ctrl+Shift+F9, аварийная нейтрализация без рендерера/сети.
- Тесты: kill -9 DeviceHost/основного процесса, 3 цикла; отсутствие зажатых клавиш на mock; восстановление identity.

### Этап 4 — Статическая подготовка backend (без установки)
- Скрипт проверки релиза: SHA-256, GitHub digest, Authenticode, членство в каталоге (где применимо); закрепление версии в конфиге; CI-проверка.
- Для A: получить исходники/пин версии `v2.4.2`; оценить собственную сборку/AOT; юридическая проверка MIT/third-party; чек-лист безопасности self-signed cert + elevated DeviceHost.
- Для B: согласовать коммерческую лицензию/офлайн-режим; проверить подписанта; чек-лист MSI/каталога.

### Этап 5 — Реальный POC на тестовой ВМ/ПК (после отдельного разрешения)
- Установить выбранный backend закреплённой версии; зафиксировать install-лог, версии, хэши, сертификаты, точки отката.
- Пройти матрицу V01–V06, K01–K03, S01–S04, N01–N04 в объёме, доступном в среде (Win10 19045 + Win11, если есть стенд):
  - V01: Windows/joy.cpl/XInput/Raw Input/DirectInput/WGI видят устройство; тестовое окно/игра читает ввод без SDK.
  - V02: 1 физический + 2 виртуальных (и до 4 XInput); проверить слоты/вытеснение физическим.
  - V03: neutral → re-grant → та же identity; disconnect/reconnect; reboot.
  - V04: таймер/фокус/видео/раунд → neutral, устройство не исчезает.
  - V05: kill helper/DeviceHost/хоста/гостя, Ctrl+Shift+F9 → нет зажатых кнопок/осей/клавиш/мыши; восстановление.
  - V06: установка/обновление/удаление/откат на Win10/11; чистка сертификатов/устройств (A/B); физические HID не затронуты.
  - K01–K03: Heroes III (указать версию/режим), FPS/relative mouse, клавиатура; Raw Input тест.
  - N01–N04: reorder/duplicate/loss/jitter, ICE reconnect, 120 мин, overflow.
- Зафиксировать результаты в `05_ACCEPTANCE_MATRIX_RU.md` (PASS/FAIL/BLOCKED/NOT RUN + environment + evidence).

### Этап 6 — Go/No-Go для RP-02/03
- Если A проходит security gate и POC → интегрировать `HidMaestroBackend`; иначе B; при отказе A и B — решение о C (финансирование/сроки) и параллельное продолжение mock-архитектуры.
- До cutover старый SDK остаётся выключенным для новых сессий; на RP-07 — полное удаление SDK/legacy (как в roadmap).

**Ожидаемые артефакты RP-01B:**
- контракт `VirtualInputBackend` + mock + тесты;
- диаграмма/описание FSM и sequence для neutral/emergency/host switch;
- DeviceHost + watchdog (mock) с тестами kill/restart;
- `docs/evidence/RP-01B/` с логами тестов и проверок;
- обновлённая матрица приёмки (PASS/FAIL/BLOCKED/NOT RUN);
- для реального POC — install/uninstall-логи, подтверждение подписей/хэшей, перечень разрешений владельца.

---

## 11. Источники (проверены 23.12.2026)

**Официальные репозитории и релизы:**
- https://github.com/nefarius/ViGEmBus ; https://github.com/nefarius/ViGEmBus/releases/tag/v1.22.0 ; https://github.com/nefarius/ViGEmBus/releases/tag/setup-v1.17.333 ; https://github.com/nefarius/ViGEmClient
- https://docs.nefarius.at/projects/ViGEm/End-of-Life/ ; https://docs.nefarius.at/projects/VirtualPad
- https://github.com/Ryochan7/FakerInput ; https://github.com/Ryochan7/FakerInput/releases/tag/v0.1.1 ; issues #1, #4, #5, #6, #7
- https://github.com/hifihedgehog/HIDMaestro ; https://github.com/hifihedgehog/HIDMaestro/releases/tag/v2.4.2 ; https://hidmaestro.org/docs/ ; https://hidmaestro.org/docs/reference/driver-install-and-signing ; https://hidmaestro.org/docs/start/platform-support ; https://hidmaestro.org/docs/reference/lifecycle-and-teardown ; https://hidmaestro.org/docs/sdk/keyboards-and-mice/ ; issue #57
- https://github.com/LizardByte/libvirtualhid ; https://github.com/LizardByte/libvirtualhid/releases/tag/v2026.914.1218.10 ; docs/windows-driver.md ; docs/platform-support.md ; LICENSE.md ; LICENSES/LicenseRef-LizardByte-SAL-1.0.md
- https://github.com/Alia5/VIIPER ; https://github.com/Alia5/VIIPER/releases/tag/v0.10.1 ; https://alia5.github.io/VIIPER/0.8.2/getting-started/installation
- https://github.com/vadimgrn/usbip-win2 ; https://github.com/vadimgrn/usbip-win2/releases/tag/v.0.9.8.1 ; https://github.com/vadimgrn/usbip-win2/issues/181 ; исходник `userspace/innosetup/setup.iss` тега v.0.9.8.1
- https://github.com/DuoStream/DuoController ; https://github.com/cgutman/WinUHid ; https://github.com/lurebat/WinUHid ; https://github.com/koharubiyori/VirtualInput ; https://github.com/hedgar2017/loki-hidriver ; https://github.com/djpnewton/vmulti ; https://github.com/oblitum/Interception ; https://github.com/tetherscript/hvdk ; https://github.com/shauleiz/vJoy ; https://github.com/nefarius/ScpVBus ; https://github.com/NortheBridge/LuminalVGBus ; https://github.com/titanfyre/Windows-Virtual-Devices
- https://github.com/microsoft/Windows-driver-samples/tree/main/hid/vhidmini2

**Microsoft Learn:**
- https://learn.microsoft.com/en-us/windows-hardware/drivers/hid/virtual-hid-framework--vhf-
- https://learn.microsoft.com/en-us/windows/win32/xinput/getting-started-with-xinput
- https://learn.microsoft.com/en-us/windows/win32/inputdev/about-raw-input
- https://learn.microsoft.com/en-us/windows-hardware/drivers/install/kernel-mode-code-signing-policy--windows-vista-and-later-

**Безопасность/уязвимости:**
- https://exploitpack.com/blogs/research/ultimate-pack-ai-found-a-zero-day-and-wrote-the-lpe-exploit
- https://services.nvd.nist.gov/rest/json/cves/2.0 (keywordSearch по ViGEmBus, ViGEm, FakerInput, vJoy, usbip, WinUHid, HIDMaestro, libvirtualhid, VIIPER, ScpVBus)
- https://api.github.com/repos/<owner>/<repo>/security-advisories (7 репозиториев, пусто)
- https://github.com/vadimgrn/usbip-win2/issues/181 ; https://github.com/LizardByte/libvirtualhid/issues/194 (упомянут в docs)

**Собственные доказательства:**
- `docs/evidence/RP-01A/assets-and-signatures.json`
- `docs/evidence/RP-01A/security-and-sources.json`
- `docs/evidence/RP-01A/README_RU.md`
- `docs/evidence/RP-00/system-input-probe.json`

---

## Приложение A. Что означает «безопасное удаление» для кандидатов (чек-лист RP-01B)

Для каждого кандидата перед установкой и после неё проверить:
1. Установка не затрагивает существующие физические HID-устройства (клавиатура/мышь/геймпад продолжают работать).
2. В `DriverStore` не остаётся лишних пакетов после uninstall; в `System32\drivers`/`System32\UMDF` не остаётся файлов кандидата; службы/устройства удалены.
3. Для A: после `HIDMaestroUninstall` удалены устройства, пакеты, сертификат `HIDMaestroTestCert` из `LocalMachine\Root`, `TrustedPublisher`, `LocalMachine\My`, ключи реестра; проверить, что другие программы не используют HIDMaestro.
4. Для B: broker/устройства остановлены и удалены; лицензия деактивирована при необходимости; после uninstall нет службы `libvirtualhid_broker` и устройств `ROOT\LIBVIRTUALHID*`.
5. Для VIIPER/usbip-win2: удалены `usbip2_ude`/`usbip2_filter`, devnode `ROOT\USBIP_WIN2\UDE`, каталог `Program Files\USBip`, записи установки; проверить USB-хабы/устройства после перезагрузки.
6. Для ViGEmBus/FakerInput (если когда-либо использовались в лаборатории): проверить отсутствие служб/устройств/драйверов, отсутствие старых updater-задач (ViGEmBus до 1.22.0), восстановление HID после удаления FakerInput.
7. Точка отката: снапшот ВМ/восстановление системы; логи установки/удаления; отсутствие перезагрузки без согласия.

## Приложение B. Ограничения ответственности

- Все оценки риска являются техническими и не заменяют юридическую экспертизу лицензий (особенно LB-SAL 1.0, GPL-3.0, MIT third-party notices) и политику безопасности владельца.
- Ни один из кандидатов не проверен в реальной эксплуатации на этой машине; статусы «рекомендуется/запасной» относятся к готовности к **следующему этапу проверки**, а не к готовности к релизу.
- CRAFTCODE-LINK не должен обещать обход античитов, защищённого рабочего стола, UAC или ограничений игр; виртуальные устройства могут быть заблокированы играми/защитным ПО.
