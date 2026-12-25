# CRAFTCODE LINK 0.9.0 · Windows x64

> Исторические заметки о выпуске 0.9.0. LINK Gamepad SDK и оконный ввод удалены в RP-07; см. `docs/RP-07_SDK_REMOVAL_RU.md`.

## Играть вместе · бета

Ведущий открывает окно игры и приглашает друзей в комнату. Картинку и звук получают зрители. Для управления нужно отдельное приглашение и согласие игрока.

- Откройте панель в игре через **Shift + Ё** (клавиша над Tab). Предложите ход, выберите место игрока и разрешённые действия. Зелёная рамка показывает активный ход.
- У гостя **F** переключает полный экран, **P** ставит управление на паузу, **Esc** возвращает ход. Ведущий может остановить управление через **Ctrl + Shift + F9**. Сворачивание игры отпускает кнопки, сохраняя места при возврате в то же окно.
- В **Настройки → Трансляция → Проверка управления** выберите схему DualSense, DualShock 4, Xbox, Switch Pro или клавиатуры. Нажмите кнопку на схеме или её подпись, чтобы изменить назначение. Можно сохранить профиль игры, настроить мёртвые зоны стиков и включить миниатюру геймпада на время хода.
- Для оконных игр с поддержкой клавиш доступны стрелки и четыре действия. Для отдельных геймпадов гостей игре требовался приёмник LINK (LINK Gamepad SDK; удалён в RP-07). Универсального виртуального XInput в этой версии нет.
- Добавлен захват выбранного окна через Windows Graphics Capture и D3D11. Частота кадров, разрешение и задержка зависят от оборудования и сети. В отдельных играх захват, оверлей или оконный ввод могут быть недоступны. Если нет первого кадра, попробуйте оконный режим с рамкой и заново выберите игру. После последних изменений проверка на двух физических ПК с геймпадом ещё предстоит. [Журнал проверок](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/blob/v0.9.0/docs/REMOTE_PLAY_QA_RU.md).

## Что ещё изменилось

- Обновлены библиотека, публикация игр, скриншоты и трейлеры. Подсказки «Большого экрана» переключаются между клавиатурой и геймпадом.
- Доработаны чаты, профили, группы, звонки, игровая LAN, настройки, диагностика и управление обновлениями.
- Обновлены звуки уведомлений, обучающие ролики, постеры и субтитры на русском и английском языках.

Для обычной установки выберите **Setup-x64.exe**, для запуска из распакованной папки — **Portable-x64.zip**. Для обновления без интернета передайте **Offline-x64.linkupdate** целиком. Подпись пакета LINK и подпись Windows Authenticode проверяются отдельно.

---

## Play Together · beta

Share a game window with your room. Watching does not grant control. The host offers a seat and specific actions, and the guest accepts.

- Open the overlay with **Shift + Grave** (the key above Tab). A green outline marks an active turn. Guests use **F** for full screen, **P** to pause and **Esc** to give up control. Hosts can stop input with **Ctrl + Shift + F9**. Minimizing releases held buttons while preserving seats for the same window.
- Open the input test in stream settings. Pick DualSense, DualShock 4, Xbox, Switch Pro or a keyboard. Click a button or its label to remap it. Save local game profiles, adjust stick dead zones and optionally display a compact controller during your turn.
- Windowed games that accept key messages can use arrows and four actions. Independent guest gamepads required the LINK receiver (LINK Gamepad SDK; removed in RP-07) in the game. There is no system-wide virtual XInput driver.
- New Windows Graphics Capture and D3D11 window capture. Performance depends on hardware and network conditions. Some games may not support capture, overlays or window input. If the first frame fails, try a regular window with borders and select it again. The final build still needs a two-PC test with physical controllers. [Test results in Russian](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/blob/v0.9.0/docs/REMOTE_PLAY_QA_RU.md).

## Also in this release

- Updated game publishing, screenshots, trailers and Big Screen prompts that adapt to keyboard and controller input.
- Refined chats, profiles, groups, calls, Game LAN, settings, diagnostics and updates.
- New notification sounds and updated tutorials, posters and captions in English and Russian.

Use **Setup-x64.exe** for installation or extract **Portable-x64.zip** before running. For offline updates transfer the entire **Offline-x64.linkupdate** file. The LINK package signature is separate from Windows Authenticode.
