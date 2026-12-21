// Optional, in-game LINK receiver for Windows. No system devices, hooks or
// DLL replacement. Run on the window thread. Link with Xinput.lib.
#pragma once
#include <windows.h>
#include <Xinput.h>
#include <cstdint>
#include <cstring>

namespace craftcode {
class LinkPads final {
    static constexpr ULONG_PTR tag = 0x314b4c50u;
    static constexpr const wchar_t* property = L"CRAFTCODE.LINK.Pad.v1";
    struct Report {
        BYTE version, slot, action, reserved;
        XINPUT_GAMEPAD state;
        std::uint64_t lease;
    };
    static_assert(sizeof(Report) == 24 && sizeof(XINPUT_GAMEPAD) == 12, "Invalid packing");
    struct Seat {
        XINPUT_GAMEPAD state{};
        ULONGLONG until = 0;
        std::uint64_t lease = 0;
    } seats[4]{};
    DWORD serial[4]{};
    HWND window = nullptr;
    bool active() const noexcept {
        return window && GetForegroundWindow() == window && IsWindowVisible(window) && !IsIconic(window);
    }
    void clear(DWORD i) noexcept {
        if (seats[i].lease) { seats[i] = {}; ++serial[i]; }
    }
public:
    LinkPads() = default;
    LinkPads(const LinkPads&) = delete;
    LinkPads& operator=(const LinkPads&) = delete;
    ~LinkPads() { detach(); }

    // Attach only during a local game, never in the launcher or sign-in UI.
    bool attach(HWND hwnd) noexcept {
        if (window || !hwnd || GetAncestor(hwnd, GA_ROOT) != hwnd ||
            GetWindowThreadProcessId(hwnd, nullptr) != GetCurrentThreadId() ||
            GetPropW(hwnd, property)) return false;
        if (!SetPropW(hwnd, property, reinterpret_cast<HANDLE>(tag))) return false;
        window = hwnd;
        return true;
    }
    void reset() noexcept { for (DWORD i = 0; i < 4; ++i) clear(i); }
    void detach() noexcept {
        reset();
        if (window && GetPropW(window, property) == reinterpret_cast<HANDLE>(tag))
            RemovePropW(window, property);
        window = nullptr;
    }
    // Return true for a recognized message and use 'result' as its LRESULT.
    bool message(HWND hwnd, UINT msg, WPARAM wParam, LPARAM lParam, LRESULT& result) noexcept {
        if (hwnd != window || !window) return false;
        if (msg == WM_NCDESTROY) { detach(); return false; }
        if (msg == WM_KILLFOCUS || (msg == WM_ACTIVATEAPP && !wParam)) reset();
        if (msg != WM_COPYDATA || !lParam) return false;
        const auto* data = reinterpret_cast<const COPYDATASTRUCT*>(lParam);
        if (data->dwData != tag) return false;
        result = FALSE;
        if (wParam || data->cbData != sizeof(Report) || !data->lpData) return true;
        Report r{};
        std::memcpy(&r, data->lpData, sizeof(r));
        if (r.version != 1 || r.slot < 1 || r.slot > 4 || r.reserved || !r.lease ||
            r.action < 1 || r.action > 3 || (r.state.wButtons & 0x0c00)) return true;
        const DWORD i = r.slot - 1;
        auto& seat = seats[i];
        const auto now = GetTickCount64();
        XINPUT_STATE local{};
        if (!active() || XInputGetState(i, &local) != ERROR_DEVICE_NOT_CONNECTED) {
            clear(i); return true;
        }
        if (seat.until <= now) clear(i);
        if (r.action == 1) {
            if (seat.lease) return true;
            seat.lease = r.lease;
            seat.until = now + 1000;
            ++serial[i];
        } else {
            if (r.lease != seat.lease) return true;
            if (r.action == 3) clear(i);
            else {
                seat.until = now + 350;
                if (std::memcmp(&seat.state, &r.state, sizeof(r.state))) {
                    seat.state = r.state;
                    ++serial[i];
                }
            }
        }
        result = TRUE;
        return true;
    }
    // Call once per slot each game tick. Physical input always wins.
    DWORD read(DWORD i, XINPUT_STATE& out) noexcept {
        out = {};
        if (i >= 4) return ERROR_BAD_ARGUMENTS;
        const DWORD real = XInputGetState(i, &out);
        if (real != ERROR_DEVICE_NOT_CONNECTED) { clear(i); return real; }
        out = {};
        if (!active() || seats[i].until <= GetTickCount64()) {
            clear(i); return ERROR_DEVICE_NOT_CONNECTED;
        }
        out.dwPacketNumber = serial[i];
        out.Gamepad = seats[i].state;
        return ERROR_SUCCESS;
    }
};
} // namespace craftcode
