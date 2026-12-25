using System;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Threading;

namespace CraftCodeLink.HIDMaestroPoc;

/// <summary>
/// Read-only observer for the VM stage: pumps Raw Input keyboard/mouse events
/// and polls XInput state, reporting only counts/booleans. It never logs key
/// codes, button masks, coordinates, raw HID reports or device paths, and it
/// never injects or blocks input.
/// </summary>
internal static class ObserverWatch
{
    private const uint PM_REMOVE = 0x0001;
    private const uint WM_INPUT = 0x00FF;
    private const uint RIDEV_INPUTSINK = 0x00000100;
    private const uint RID_INPUT = 0x10000003;
    private const uint RIM_TYPEMOUSE = 0;
    private const uint RIM_TYPEKEYBOARD = 1;
    private const uint RIM_TYPEHID = 2;
    private const int MouseWheelFlag = 0x0400;
    private const int MouseHWheelFlag = 0x0800;
    private static readonly IntPtr HWND_MESSAGE = new(-3);

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTDEVICE
    {
        public ushort usUsagePage;
        public ushort usUsage;
        public uint dwFlags;
        public IntPtr hwndTarget;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTHEADER
    {
        public uint dwType;
        public uint dwSize;
        public IntPtr hDevice;
        public IntPtr wParam;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MSG
    {
        public IntPtr hwnd;
        public uint message;
        public IntPtr wParam;
        public IntPtr lParam;
        public uint time;
        public int ptX;
        public int ptY;
    }

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateWindowExW(uint exStyle, string className, string windowName, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool DestroyWindow(IntPtr hwnd);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr GetModuleHandleW(string? moduleName);

    [DllImport("user32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool RegisterRawInputDevices(RAWINPUTDEVICE[] devices, uint numDevices, uint size);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetRawInputData(IntPtr rawInput, uint command, IntPtr data, ref uint size, uint headerSize);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool PeekMessageW(out MSG msg, IntPtr hwnd, uint filterMin, uint filterMax, uint remove);

    [DllImport("user32.dll")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool TranslateMessage(ref MSG msg);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr DispatchMessageW(ref MSG msg);

    public static Dictionary<string, object?> Run(int seconds)
    {
        seconds = Math.Clamp(seconds, 1, 120);
        var result = new Dictionary<string, object?>
        {
            ["mode"] = "watch",
            ["observer"] = "read-only (counts only; no key codes, coordinates or raw reports)",
            ["durationSeconds"] = seconds,
        };

        IntPtr hwnd = IntPtr.Zero;
        IntPtr buffer = IntPtr.Zero;
        try
        {
            hwnd = CreateWindowExW(0, "STATIC", "CraftCodeLink-HIDMaestro-Poc-Observer", 0,
                0, 0, 0, 0, HWND_MESSAGE, IntPtr.Zero, GetModuleHandleW(null), IntPtr.Zero);
            if (hwnd == IntPtr.Zero)
            {
                result["error"] = "CreateWindowExW failed: " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture);
                result["rawInput"] = new Dictionary<string, object?> { ["registered"] = false };
                result["xinput"] = new Dictionary<string, object?> { ["slots"] = Array.Empty<object>() };
                return result;
            }

            var devices = new RAWINPUTDEVICE[]
            {
                new() { usUsagePage = 0x01, usUsage = 0x06, dwFlags = RIDEV_INPUTSINK, hwndTarget = hwnd },
                new() { usUsagePage = 0x01, usUsage = 0x02, dwFlags = RIDEV_INPUTSINK, hwndTarget = hwnd },
            };
            bool registered = RegisterRawInputDevices(devices, (uint)devices.Length, (uint)Marshal.SizeOf<RAWINPUTDEVICE>());
            int registerError = registered ? 0 : Marshal.GetLastWin32Error();

            Dictionary<IntPtr, string> kinds = HostFacts.RawInputDeviceKinds();
            var perDevice = new Dictionary<string, int>(StringComparer.Ordinal);
            int keyboardEvents = 0, keyDown = 0, keyUp = 0, mouseButtonEvents = 0, mouseWheelEvents = 0, mouseMoveEvents = 0, hidEvents = 0, skippedEvents = 0;

            var connectionChanges = new long[4];
            var buttonChanges = new long[4];
            var axisChanges = new long[4];
            var neutralSamples = new long[4];
            var connectedObserved = new bool[4];
            var prevConnected = new bool[4];
            var prevButtons = new ushort[4];
            var prevLT = new byte[4];
            var prevRT = new byte[4];
            var prevLX = new short[4];
            var prevLY = new short[4];
            var prevRX = new short[4];
            var prevRY = new short[4];
            var first = new[] { true, true, true, true };

            buffer = Marshal.AllocHGlobal(128);
            uint headerSize = (uint)Marshal.SizeOf<RAWINPUTHEADER>();
            long end = Environment.TickCount64 + seconds * 1000L;
            long nextPoll = 0;

            while (Environment.TickCount64 < end)
            {
                while (PeekMessageW(out MSG msg, IntPtr.Zero, 0, 0, PM_REMOVE))
                {
                    if (msg.message == WM_INPUT)
                    {
                        uint size = 128;
                        uint got = GetRawInputData(msg.lParam, RID_INPUT, buffer, ref size, headerSize);
                        if (got == uint.MaxValue)
                        {
                            skippedEvents++;
                        }
                        else if (got >= headerSize)
                        {
                            uint type = (uint)Marshal.ReadInt32(buffer, 0);
                            IntPtr hDevice = Marshal.ReadIntPtr(buffer, 8);
                            string kind = kinds.TryGetValue(hDevice, out string? mapped)
                                ? mapped
                                : type switch { RIM_TYPEMOUSE => "mouse", RIM_TYPEKEYBOARD => "keyboard", RIM_TYPEHID => "hid", _ => "unknown" };
                            if (type == RIM_TYPEMOUSE)
                            {
                                int dataOffset = (int)headerSize;
                                int buttonFlags = Marshal.ReadInt16(buffer, dataOffset + 4) & 0xFFFF;
                                int lastX = Marshal.ReadInt32(buffer, dataOffset + 12);
                                int lastY = Marshal.ReadInt32(buffer, dataOffset + 16);
                                if (buttonFlags != 0) mouseButtonEvents++;
                                if ((buttonFlags & MouseWheelFlag) != 0 || (buttonFlags & MouseHWheelFlag) != 0) mouseWheelEvents++;
                                if (lastX != 0 || lastY != 0) mouseMoveEvents++;
                            }
                            else if (type == RIM_TYPEKEYBOARD)
                            {
                                int dataOffset = (int)headerSize;
                                int flags = Marshal.ReadInt16(buffer, dataOffset + 2) & 0xFFFF;
                                keyboardEvents++;
                                if ((flags & 0x01) != 0) keyUp++;
                                else keyDown++;
                            }
                            else
                            {
                                hidEvents++;
                            }
                            perDevice[kind] = perDevice.TryGetValue(kind, out int c) ? c + 1 : 1;
                        }
                    }
                    TranslateMessage(ref msg);
                    DispatchMessageW(ref msg);
                }

                long now = Environment.TickCount64;
                if (now >= nextPoll)
                {
                    PollXInput(connectionChanges, buttonChanges, axisChanges, neutralSamples, connectedObserved,
                        prevConnected, prevButtons, prevLT, prevRT, prevLX, prevLY, prevRX, prevRY, first);
                    nextPoll = now + 25;
                }
                Thread.Sleep(4);
            }

            var slotList = new List<Dictionary<string, object?>>();
            for (int i = 0; i < 4; i++)
            {
                slotList.Add(new Dictionary<string, object?>
                {
                    ["index"] = i,
                    ["connectedObserved"] = connectedObserved[i],
                    ["connectionChanges"] = connectionChanges[i],
                    ["buttonChanges"] = buttonChanges[i],
                    ["axisChanges"] = axisChanges[i],
                    ["neutralSamples"] = neutralSamples[i],
                });
            }

            result["rawInput"] = new Dictionary<string, object?>
            {
                ["registered"] = registered,
                ["registerError"] = registered ? 0 : registerError,
                ["keyboardEvents"] = keyboardEvents,
                ["keyDownEvents"] = keyDown,
                ["keyUpEvents"] = keyUp,
                ["mouseButtonEvents"] = mouseButtonEvents,
                ["mouseWheelEvents"] = mouseWheelEvents,
                ["mouseMoveEvents"] = mouseMoveEvents,
                ["hidEvents"] = hidEvents,
                ["skippedEvents"] = skippedEvents,
                ["perDeviceKind"] = perDevice,
            };
            result["xinput"] = new Dictionary<string, object?> { ["slots"] = slotList };
            return result;
        }
        catch (Exception ex)
        {
            result["error"] = ex.GetType().Name + ": " + ex.Message;
            return result;
        }
        finally
        {
            if (buffer != IntPtr.Zero) Marshal.FreeHGlobal(buffer);
            if (hwnd != IntPtr.Zero) DestroyWindow(hwnd);
        }
    }

    private static void PollXInput(long[] connectionChanges, long[] buttonChanges, long[] axisChanges, long[] neutralSamples,
        bool[] connectedObserved, bool[] prevConnected, ushort[] prevButtons, byte[] prevLT, byte[] prevRT,
        short[] prevLX, short[] prevLY, short[] prevRX, short[] prevRY, bool[] first)
    {
        for (uint i = 0; i < 4; i++)
        {
            int slot = (int)i;
            bool connected = HostFacts.TryReadXInput(i, out HostFacts.XINPUT_STATE state);
            if (connected) connectedObserved[slot] = true;

            if (first[slot])
            {
                first[slot] = false;
                prevConnected[slot] = connected;
                if (connected) Store(state, slot, prevButtons, prevLT, prevRT, prevLX, prevLY, prevRX, prevRY);
                continue;
            }

            if (connected != prevConnected[slot])
            {
                connectionChanges[slot]++;
                prevConnected[slot] = connected;
            }

            if (!connected) continue;

            HostFacts.XINPUT_GAMEPAD g = state.Gamepad;
            if (g.wButtons != prevButtons[slot]) buttonChanges[slot]++;
            if (g.bLeftTrigger != prevLT[slot] || g.bRightTrigger != prevRT[slot] ||
                g.sThumbLX != prevLX[slot] || g.sThumbLY != prevLY[slot] ||
                g.sThumbRX != prevRX[slot] || g.sThumbRY != prevRY[slot])
                axisChanges[slot]++;
            if (g.wButtons == 0 && g.bLeftTrigger == 0 && g.bRightTrigger == 0 &&
                g.sThumbLX == 0 && g.sThumbLY == 0 && g.sThumbRX == 0 && g.sThumbRY == 0)
                neutralSamples[slot]++;
            Store(state, slot, prevButtons, prevLT, prevRT, prevLX, prevLY, prevRX, prevRY);
        }
    }

    private static void Store(HostFacts.XINPUT_STATE state, int slot, ushort[] prevButtons, byte[] prevLT, byte[] prevRT,
        short[] prevLX, short[] prevLY, short[] prevRX, short[] prevRY)
    {
        HostFacts.XINPUT_GAMEPAD g = state.Gamepad;
        prevButtons[slot] = g.wButtons;
        prevLT[slot] = g.bLeftTrigger;
        prevRT[slot] = g.bRightTrigger;
        prevLX[slot] = g.sThumbLX;
        prevLY[slot] = g.sThumbLY;
        prevRX[slot] = g.sThumbRX;
        prevRY[slot] = g.sThumbRY;
    }
}
