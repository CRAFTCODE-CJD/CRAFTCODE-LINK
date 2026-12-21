# LINK gamepad receiver · Windows

[Русская инструкция](#подключение-в-игре)

This optional C++17 header is for game authors. It reads up to four local or remote positions as standard [XINPUT_STATE](https://learn.microsoft.com/en-us/windows/win32/api/xinput/ns-xinput-xinput_state) values in your own game. It creates no OS controller and does not change XInput in other applications. No administrator rights, service or kernel driver are required. The source ships under the project's [MIT license](../../../LICENSE). Rebuild your game with the updated header to upgrade. Detach the receiver and remove your integration to uninstall.

1. Link the Windows SDK library `Xinput.lib`. Create one `craftcode::LinkPads` on the game window thread. Call `attach(hwnd)` when local gameplay begins. Use a supported top-level game window. Attach only for gameplay, never during sign-in, store, chat or payment screens.
2. In your window procedure pass the message to `message`. Return its result when handled. The receiver accepts a bounded, versioned [WM_COPYDATA](https://learn.microsoft.com/en-us/windows/win32/dataxchg/wm-copydata) report. It checks slot, lease, focus, timeout and physical occupancy. This is a local application interface, not authentication of other software on the PC. Never use it to authorize transactions.
3. Poll `read` on the same thread for each zero-based slot. Respect disconnection and clear held actions. Call `detach()` on leaving local gameplay, before destruction and before opening sensitive UI. Clear game-side state on focus changes.

```cpp
#include "link_pads.hpp"
craftcode::LinkPads players;

// On entering a local game, on the window thread
bool linked = players.attach(gameWindow);

// In the window procedure
LRESULT result{};
if (players.message(hwnd, msg, wParam, lParam, result)) return result;

// Each game tick
for (DWORD i = 0; i < 4; ++i) {
    XINPUT_STATE state{};
    const bool present = players.read(i, state) == ERROR_SUCCESS;
    updatePlayer(i, present, state.Gamepad);
}

// On leaving local gameplay
players.detach();
```

See the complete [test board](../../../tests/play-pads-window.cpp). Physical controllers have priority. A remote slot expires after 350 ms of silence. The Guide button and system shortcuts are excluded. The format does not provide vibration or additional XInput positions. Games using only the Windows API cannot see these local reports.

## Подключение в игре

Заголовочный файл для C++17 позволяет игре читать до четырёх мест в формате XInput. Поддержка нужна в самой сборке. Приложения, которые опрашивают только системные устройства, эти состояния не увидят. Права администратора, службы и установка драйверов не требуются.

1. Подключите `Xinput.lib` из Windows SDK. В потоке окна игры создайте один объект `craftcode::LinkPads`. Вызывайте `attach(hwnd)` только при входе в локальную игру. Подходит основное окно поддерживаемого игрового класса. Не включайте приём в окнах авторизации, магазина, чата и оплаты.
2. В оконной процедуре передайте параметры в `message`. Если функция обработала сообщение, верните полученное значение. Приёмник проверяет размер и версию сообщения, место, идентификатор выдачи, фокус, тайм-аут и занятость физического контроллера. Другие программы на ПК могут посылать локальные оконные сообщения. Не используйте ввод для подтверждения покупок или операций с учётной записью.
3. На каждом шаге игры вызывайте `read` в том же потоке для позиций от 0 до 3. Сбрасывайте действия при отключении и смене фокуса. Вызывайте `detach()` при выходе, перед уничтожением окна и перед открытием чувствительных экранов.

Пример показан выше. Локальные устройства имеют приоритет. Через 350 мс без состояний место освобождается. Кнопка Guide, системные сочетания и вибрация не передаются. Для обновления пересоберите игру с новым заголовочным файлом. Для удаления отключите приём и уберите подключение из проекта.
