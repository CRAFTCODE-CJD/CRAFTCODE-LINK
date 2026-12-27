# CRAFTCODE LINK 0.9.2 · Windows x64

## Играть вместе · бета

- Откройте **Играть вместе** рядом с чатом или нажмите **Shift + Ё** в игре. Гости выбирают устройство и желаемое место. Если двое просят одно место, включите **Использовать выбор игроков**, чтобы LINK предложил свободное. Ведущий подтверждает предложение, гость принимает ход.
- Для пошаговой игры включите **Играть по очереди** и отметьте друзей. Теперь они могут сами брать и возвращать свободный ход через **Ctrl + Shift + F8**. На трансляции виден второй курсор. Ведущий может показать имя игрока рядом с ним.
- При обрыве связи LINK отпускает нажатые кнопки и сохраняет места до двух минут. Оставьте комнату открытой. Когда ведущий игры вернётся с того же устройства, LINK попробует восстановить управление у каждого игрока. Дождитесь свежего кадра и зелёной рамки.

**Помощь в одном окне.** Нажмите **Дать управление**, укажите окно, выберите **Мышь и клавиши** и включите **Разрешить печать до паузы**. В поддерживаемых полях работают пробел и Backspace. Enter переводит строку в редакторе или запускает поиск в распознанном поле. В Google Chrome отдельно включите **Поиск в адресной строке Chrome**. Гость сможет сам щёлкнуть по строке, ввести запрос и нажать Enter. На пустой вкладке или при незавершённом вводе Chrome может не включить поиск. В этом случае ведущий может нажать **Ctrl + K**. Ввод произвольных адресов недоступен. Подсказки могут показать историю браузера. После паузы требуется новое разрешение на печать.

**Ограничения.** Ведущий может остановить управление через **Ctrl + Shift + F9**. Для игр используйте управление только в локальном режиме без античита. Совместимость с античитами не гарантируется. Для отдельного геймпада XInput в этом выпуске на ПК ведущего нужен уже установленный ViGEmBus 1.21.442.0 x64. Виртуальный геймпад виден всей Windows. Экспериментальный комплект VIIPER в выпуск не входит. Повторный тест этой версии на двух физических ПК с геймпадом не подтверждён. [Журнал проверок](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/blob/v0.9.2/docs/REMOTE_PLAY_QA_RU.md).

## Звонки, чаты и файлы

- В **Чатах** можно увидеть пропущенные личные звонки LINK и перезвонить. **Ctrl + F** ищет сообщения в личном чате, комнате и игровой LAN.
- При сбое воспроизведения обычной трансляции LINK пробует восстановить звук у зрителя. Чтобы повторить вручную, нажмите **Восстановить звук** рядом с громкостью. Голос и видео продолжают работать.
- Выбирайте до 12 файлов за раз. На совместимых версиях лимит одного файла вырос с 64 до 256 ГиБ. В группах файлы больше 32 МиБ передаются отдельно, пока отправитель и владелец группы на связи. В **Настройки → Хранилище → Общий лимит скорости** можно ограничить суммарную скорость отправки и скачивания во всех чатах.

Для установки или обновления выберите **Setup-x64.exe**. Перед запуском распакуйте **Portable-x64.zip** целиком. Для обновления без интернета передайте **Offline-x64.linkupdate** целиком. Подпись пакета LINK проверяется отдельно от подписи Windows Authenticode.

---

## Play together · beta

- Open **Play together** next to chat or press **Shift + Backquote** in the game. Guests request a seat and choose their controls. If two people ask for the same seat, turn on **Use player preferences** to get a suggestion for a free seat. The host confirms the offer and the guest accepts.
- For hotseat games, enable **Take turns** and select friends. They can take an available turn or give it back with **Ctrl + Shift + F8**. A second pointer shows the guest’s position. The host can display the player’s name beside it.
- If the connection drops, LINK releases held buttons and reserves seats for up to two minutes. Keep the room open. When the game host returns on the same device, LINK attempts to restore each player’s controls. Wait for a fresh frame and the green border.

**Help in one window.** Select **Share control**, pick a window, choose **Mouse and keys** and enable **Allow typing until paused**. Space and Backspace work in supported fields. Enter adds a line break in a multiline editor or runs a search in a recognized search field. For Google Chrome, grant **Search in the Chrome address bar** separately. The guest can click the address bar, type search terms and press Enter. An empty new tab or an unfinished edit may prevent automatic activation. The host can still press **Ctrl + K**. Direct URLs are excluded. Suggestions can reveal browsing history. Pausing revokes typing permission.

**Limitations.** The host can stop control with **Ctrl + Shift + F9**. Only share game controls in local games without anti-cheat. Anti-cheat compatibility is not guaranteed. A separate XInput controller in this release requires ViGEmBus 1.21.442.0 x64 already installed on the host. The virtual controller is visible system-wide. This release excludes the experimental VIIPER kit. A repeat test of this version on two physical PCs with a controller is still pending. [Test log in Russian](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/blob/v0.9.2/docs/REMOTE_PLAY_QA_RU.md).

## Calls, chats and files

- **Chats** shows missed direct LINK calls with a **Call back** action. Use **Ctrl + F** to search messages in direct chats, rooms and Game LAN.
- LINK attempts to recover audio playback for viewers of regular screen shares. Select **Restore audio** next to the volume slider to retry manually. Voice and video continue.
- Select up to 12 files at once. Compatible versions now support up to 256 GiB per file, up from 64 GiB. Group files over 32 MiB transfer separately while the sender and group owner are online. Use **Settings → Storage → Shared speed limit** to cap combined uploads and downloads across chats.

Use **Setup-x64.exe** to install or update. Extract all of **Portable-x64.zip** before running. For offline updates, transfer the complete **Offline-x64.linkupdate** file. The LINK package signature is separate from Windows Authenticode.
