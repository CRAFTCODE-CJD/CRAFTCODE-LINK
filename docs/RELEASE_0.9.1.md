# CRAFTCODE LINK 0.9.1 · Windows x64

## Освобождение места

- Откройте **Игры → Хранилище и сеть → Проверить кэш**. LINK оценит, сколько места можно освободить. После подтверждения **Очистить кэш** приложение сверяет копии с установленными файлами. Видны прогресс и освобождённый объём. Кнопка **Остановить** прерывает очистку.
- Сохранения, установленные версии, откат и собственные публикации сохраняются. LINK пропускает игры, запущенные через библиотеку, активные раздачи и незавершённые загрузки. Если файлы игры позже повредятся, для восстановления может понадобиться подключение к автору.
- При запуске LINK очищает веб-кэш объёмом больше 128 МиБ, если нет активных сеансов и передач. Эта операция не затрагивает историю чатов и скачанные файлы.

## Играть вместе · бета

При закрытии игры или завершении сеанса LINK освобождает оверлей, горячие клавиши и захват мыши, отменяет проверку геймпадов и закрывает каналы управления. Исправлен случай, когда наблюдатель за окном оставался активным после ухода гостей.

Обновлена справка на русском и английском языках. [Проверки и ограничения режима](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/blob/v0.9.1/docs/REMOTE_PLAY_QA_RU.md).

Для установки и обновления Windows выберите **Setup-x64.exe**. Распакуйте **Portable-x64.zip** перед запуском. Для обновления без интернета передайте **Offline-x64.linkupdate** целиком. Подпись пакета LINK проверяется отдельно от подписи Windows Authenticode.

---

## Free up disk space

- Go to **Games → Storage & network → Check cache** to see how much space you could reclaim. Choose **Clear cache** to verify each duplicate against installed files. Follow the progress and freed space, or select **Stop**.
- LINK keeps saves, installed versions, rollback data and your publications. It skips games running through the library, active shares and unfinished downloads. Repairing damaged game files later may require the publisher to be online.
- At startup, LINK clears its web cache if it exceeds 128 MiB and no sessions or transfers are active. Chat history and downloaded files are preserved.

## Play together · beta

When a game or session ends, LINK releases the overlay, keyboard shortcuts and pointer capture, cancels pending controller checks and closes the input channels. Fixed a window watcher that could stay active after guests left.

Updated English and Russian help. [Test results and limitations](https://github.com/CRAFTCODE-CJD/CRAFTCODE-LINK/blob/v0.9.1/QA_REPORT.md).

Use **Setup-x64.exe** for Windows installation and updates. Extract **Portable-x64.zip** before running. For offline updates, transfer the complete **Offline-x64.linkupdate** file. The LINK package signature is separate from Windows Authenticode.
