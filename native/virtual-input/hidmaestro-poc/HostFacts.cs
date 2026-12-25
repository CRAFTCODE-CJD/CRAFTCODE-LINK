using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using System.Security.Principal;
using Microsoft.Win32;

namespace CraftCodeLink.HIDMaestroPoc;

/// <summary>
/// Read-only observations of the Windows host. Every P/Invoke here opens a
/// query handle or reads an enumeration; nothing is created, written, installed,
/// started, stopped or injected. Raw XInput values and input device paths never
/// leave these helpers: only connectivity/usage/VID/PID/count facts are returned.
/// </summary>
internal static class HostFacts
{
    // ── Basic host facts ────────────────────────────────────────────────

    public static bool IsElevated()
    {
        try
        {
            using WindowsIdentity identity = WindowsIdentity.GetCurrent();
            return new WindowsPrincipal(identity).IsInRole(WindowsBuiltInRole.Administrator);
        }
        catch
        {
            return false;
        }
    }

    public static Dictionary<string, object?> OsInfo()
    {
        string product = "", display = "", build = "", ubr = "";
        try
        {
            using RegistryKey? key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
            if (key != null)
            {
                product = key.GetValue("ProductName") as string ?? "";
                display = key.GetValue("DisplayVersion") as string ?? key.GetValue("ReleaseId") as string ?? "";
                build = key.GetValue("CurrentBuildNumber") as string ?? "";
                object? u = key.GetValue("UBR");
                ubr = u == null ? "" : Convert.ToString(u, CultureInfo.InvariantCulture) ?? "";
            }
        }
        catch
        {
            // facts are informational only
        }
        return new Dictionary<string, object?>
        {
            ["productName"] = product,
            ["displayVersion"] = display,
            ["currentBuild"] = build,
            ["ubr"] = ubr,
            ["osDescription"] = RuntimeInformation.OSDescription,
            ["osArchitecture"] = RuntimeInformation.OSArchitecture.ToString(),
            ["processArchitecture"] = RuntimeInformation.ProcessArchitecture.ToString(),
            ["is64BitOs"] = Environment.Is64BitOperatingSystem,
            ["elevated"] = IsElevated(),
        };
    }

    // ── Host snapshot (paths, registry, certificates, services, processes) ─

    private static readonly string[] WatchedServices =
    {
        "ViGEmBus", "FakerInput", "GameInputSvc", "HIDMaestro", "hidmaestro", "usbip2_ude", "libvirtualhid", "WUDFRd",
    };

    public static Dictionary<string, object?> Snapshot()
    {
        var services = new Dictionary<string, string>();
        foreach (string name in WatchedServices)
            services[name] = QueryService(name);

        return new Dictionary<string, object?>
        {
            ["os"] = OsInfo(),
            ["programFilesHidMaestro"] = DirSummary(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "HIDMaestro")),
            ["programDataHidMaestro"] = DirSummary(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "HIDMaestro")),
            ["tempHidMaestro"] = DirSummary(Path.Combine(Path.GetTempPath(), "HIDMaestro")),
            ["hklmHidMaestroKeys"] = EnumHidMaestroSubKeys(Registry.LocalMachine),
            ["hkcuHidMaestroKeys"] = EnumHidMaestroSubKeys(Registry.CurrentUser),
            ["driverStoreHidMaestro"] = DriverStoreMatches(),
            ["certificates"] = CertificateSummary(),
            ["services"] = services,
            ["gameInputSvcStartRegistry"] = GameInputStartValue(),
            ["processes"] = InterestingProcesses(),
        };
    }

    private static Dictionary<string, object?> DirSummary(string path)
    {
        bool exists = false;
        int entries = 0;
        try
        {
            if (Directory.Exists(path))
            {
                exists = true;
                entries = Directory.EnumerateFileSystemEntries(path).Take(64).Count();
            }
        }
        catch
        {
            // informational
        }
        return new Dictionary<string, object?> { ["exists"] = exists, ["entries"] = entries };
    }

    private static List<string> EnumHidMaestroSubKeys(RegistryKey root)
    {
        var found = new List<string>();
        try
        {
            using RegistryKey? software = root.OpenSubKey("SOFTWARE");
            if (software == null) return found;
            foreach (string name in software.GetSubKeyNames())
                if (name.StartsWith("HIDMaestro", StringComparison.OrdinalIgnoreCase))
                    found.Add(name);
        }
        catch
        {
            // informational
        }
        found.Sort(StringComparer.OrdinalIgnoreCase);
        return found;
    }

    private static List<string> DriverStoreMatches()
    {
        var found = new List<string>();
        try
        {
            string repo = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "DriverStore", "FileRepository");
            if (!Directory.Exists(repo)) return found;
            foreach (string dir in Directory.EnumerateDirectories(repo, "hidmaestro*"))
                found.Add(Path.GetFileName(dir));
        }
        catch
        {
            // informational
        }
        found.Sort(StringComparer.OrdinalIgnoreCase);
        return found;
    }

    private static Dictionary<string, object?> CertificateSummary()
    {
        return new Dictionary<string, object?>
        {
            ["my"] = CountTestCertificates(StoreName.My),
            ["root"] = CountTestCertificates(StoreName.Root),
            ["trustedPublisher"] = CountTestCertificates(StoreName.TrustedPublisher),
            ["cnHIDMaestroTestCert"] = CountTestCertificates(StoreName.My) > 0 || CountTestCertificates(StoreName.Root) > 0 || CountTestCertificates(StoreName.TrustedPublisher) > 0,
        };
    }

    private static int CountTestCertificates(StoreName name)
    {
        int count = 0;
        try
        {
            using var store = new X509Store(name, StoreLocation.LocalMachine);
            store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
            foreach (X509Certificate2 cert in store.Certificates)
            {
                using (cert)
                    if (string.Equals(cert.Subject, "CN=HIDMaestroTestCert", StringComparison.Ordinal))
                        count++;
            }
        }
        catch
        {
            // store missing or unreadable: count stays 0
        }
        return count;
    }

    private static string GameInputStartValue()
    {
        try
        {
            using RegistryKey? key = Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\GameInputSvc");
            object? value = key?.GetValue("Start");
            if (value is int start)
            {
                return start switch
                {
                    0 => "Boot(0)",
                    1 => "System(1)",
                    2 => "Automatic(2)",
                    3 => "Manual(3)",
                    4 => "Disabled(4)",
                    _ => "Other(" + start.ToString(CultureInfo.InvariantCulture) + ")",
                };
            }
        }
        catch
        {
            // informational
        }
        return "unknown";
    }

    private static List<string> InterestingProcesses()
    {
        var names = new List<string>();
        int self = Environment.ProcessId;
        try
        {
            foreach (Process p in Process.GetProcesses())
            {
                using (p)
                {
                    if (p.Id == self) continue;
                    string name = p.ProcessName;
                    if (name.Equals("hmswd", StringComparison.OrdinalIgnoreCase) ||
                        name.StartsWith("HIDMaestro", StringComparison.OrdinalIgnoreCase))
                        names.Add(name);
                }
            }
        }
        catch
        {
            // informational
        }
        names.Sort(StringComparer.OrdinalIgnoreCase);
        return names;
    }

    // ── Service query (SCM, read-only) ──────────────────────────────────

    private const uint SC_MANAGER_CONNECT = 0x0001;
    private const uint SERVICE_QUERY_STATUS = 0x0004;
    private const uint SERVICE_QUERY_CONFIG = 0x0001;
    private const int SC_STATUS_PROCESS_INFO = 0;

    [StructLayout(LayoutKind.Sequential)]
    private struct SERVICE_STATUS_PROCESS
    {
        public uint dwServiceType;
        public uint dwCurrentState;
        public uint dwControlsAccepted;
        public uint dwWin32ExitCode;
        public uint dwServiceSpecificExitCode;
        public uint dwCheckPoint;
        public uint dwWaitHint;
        public uint dwProcessId;
        public uint dwServiceFlags;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenSCManagerW(string? machineName, string? databaseName, uint desiredAccess);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr OpenServiceW(IntPtr serviceManager, string serviceName, uint desiredAccess);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceStatusEx(IntPtr service, int infoLevel, out SERVICE_STATUS_PROCESS status, uint bufferSize, out uint bytesNeeded);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool QueryServiceConfigW(IntPtr service, IntPtr config, uint bufferSize, out uint bytesNeeded);

    [DllImport("advapi32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CloseServiceHandle(IntPtr handle);

    private static string QueryService(string name)
    {
        IntPtr scm = OpenSCManagerW(null, null, SC_MANAGER_CONNECT);
        if (scm == IntPtr.Zero) return "scm-error:" + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture);
        try
        {
            IntPtr service = OpenServiceW(scm, name, SERVICE_QUERY_STATUS);
            if (service == IntPtr.Zero)
            {
                int err = Marshal.GetLastWin32Error();
                return err == 1060 ? "not-installed" : "error:" + err.ToString(CultureInfo.InvariantCulture);
            }
            try
            {
                string state = "unknown";
                if (QueryServiceStatusEx(service, SC_STATUS_PROCESS_INFO, out SERVICE_STATUS_PROCESS status, (uint)Marshal.SizeOf<SERVICE_STATUS_PROCESS>(), out _))
                    state = ServiceStateName(status.dwCurrentState);
                string start = "unknown";
                IntPtr configService = OpenServiceW(scm, name, SERVICE_QUERY_CONFIG);
                if (configService != IntPtr.Zero)
                {
                    try
                    {
                        IntPtr buffer = Marshal.AllocHGlobal(8192);
                        try
                        {
                            if (QueryServiceConfigW(configService, buffer, 8192, out _))
                                start = ServiceStartName(Marshal.ReadInt32(buffer, 4));
                        }
                        finally
                        {
                            Marshal.FreeHGlobal(buffer);
                        }
                    }
                    finally
                    {
                        CloseServiceHandle(configService);
                    }
                }
                return state + "|" + start;
            }
            finally
            {
                CloseServiceHandle(service);
            }
        }
        finally
        {
            CloseServiceHandle(scm);
        }
    }

    private static string ServiceStateName(uint state) => state switch
    {
        1 => "Stopped",
        2 => "StartPending",
        3 => "StopPending",
        4 => "Running",
        5 => "ContinuePending",
        6 => "PausePending",
        7 => "Paused",
        _ => "State" + state.ToString(CultureInfo.InvariantCulture),
    };

    private static string ServiceStartName(int startType) => startType switch
    {
        0 => "Boot",
        1 => "System",
        2 => "Automatic",
        3 => "Manual",
        4 => "Disabled",
        _ => "Start" + startType.ToString(CultureInfo.InvariantCulture),
    };

    // ── PnP enumeration (Configuration Manager, read-only) ─────────────

    private const uint CM_GETIDLIST_FILTER_PRESENT = 0x00000100;

    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
    private static extern int CM_Get_Device_ID_List_SizeW(out uint length, string? filter, uint flags);

    [DllImport("cfgmgr32.dll", CharSet = CharSet.Unicode)]
    private static extern int CM_Get_Device_ID_ListW(string? filter, [Out] char[] buffer, uint bufferLength, uint flags);

    public static Dictionary<string, object?> PnpMatches()
    {
        try
        {
            int cr = CM_Get_Device_ID_List_SizeW(out uint length, null, CM_GETIDLIST_FILTER_PRESENT);
            if (cr != 0 || length == 0)
                return new Dictionary<string, object?> { ["available"] = false, ["cr"] = cr };
            var buffer = new char[length];
            cr = CM_Get_Device_ID_ListW(null, buffer, length, CM_GETIDLIST_FILTER_PRESENT);
            if (cr != 0)
                return new Dictionary<string, object?> { ["available"] = false, ["cr"] = cr };

            string all = new string(buffer);
            string[] ids = all.Split('\0', StringSplitOptions.RemoveEmptyEntries);
            int hidMaestro = 0, xbox360 = 0, keychron = 0, g502 = 0;
            foreach (string id in ids)
            {
                if (id.IndexOf("HIDMAESTRO", StringComparison.OrdinalIgnoreCase) >= 0) hidMaestro++;
                if (id.IndexOf("VID_045E&PID_028E", StringComparison.OrdinalIgnoreCase) >= 0) xbox360++;
                if (id.IndexOf("VID_3434&PID_0160", StringComparison.OrdinalIgnoreCase) >= 0) keychron++;
                if (id.IndexOf("VID_046D&PID_C08B", StringComparison.OrdinalIgnoreCase) >= 0) g502++;
            }
            return new Dictionary<string, object?>
            {
                ["available"] = true,
                ["presentTotal"] = ids.Length,
                ["matches"] = new Dictionary<string, object?>
                {
                    ["hidmaestro"] = hidMaestro,
                    ["xbox360_045E_028E"] = xbox360,
                    ["keychron_3434_0160"] = keychron,
                    ["g502_046D_C08B"] = g502,
                },
            };
        }
        catch (Exception ex)
        {
            return new Dictionary<string, object?> { ["available"] = false, ["error"] = ex.GetType().Name };
        }
    }

    // ── XInput (read-only state/capabilities; only connected/subtype leaves here) ─

    [StructLayout(LayoutKind.Sequential)]
    internal struct XINPUT_GAMEPAD
    {
        public ushort wButtons;
        public byte bLeftTrigger;
        public byte bRightTrigger;
        public short sThumbLX;
        public short sThumbLY;
        public short sThumbRX;
        public short sThumbRY;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct XINPUT_STATE
    {
        public uint dwPacketNumber;
        public XINPUT_GAMEPAD Gamepad;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct XINPUT_VIBRATION
    {
        public ushort wLeftMotorSpeed;
        public ushort wRightMotorSpeed;
    }

    [StructLayout(LayoutKind.Sequential)]
    internal struct XINPUT_CAPABILITIES
    {
        public byte Type;
        public byte SubType;
        public ushort Flags;
        public XINPUT_GAMEPAD Gamepad;
        public XINPUT_VIBRATION Vibration;
    }

    [DllImport("xinput1_4.dll", EntryPoint = "XInputGetState")]
    private static extern uint XInputGetStateNative(uint userIndex, out XINPUT_STATE state);

    [DllImport("xinput1_4.dll", EntryPoint = "XInputGetCapabilities")]
    private static extern uint XInputGetCapabilitiesNative(uint userIndex, uint flags, out XINPUT_CAPABILITIES capabilities);

    [DllImport("xinput9_1_0.dll", EntryPoint = "XInputGetState")]
    private static extern uint XInputGetStateLegacy(uint userIndex, out XINPUT_STATE state);

    internal static bool TryReadXInput(uint index, out XINPUT_STATE state)
    {
        try
        {
            if (XInputGetStateNative(index, out state) == 0) return true;
            return false;
        }
        catch (DllNotFoundException)
        {
        }
        catch (EntryPointNotFoundException)
        {
        }
        try
        {
            return XInputGetStateLegacy(index, out state) == 0;
        }
        catch (DllNotFoundException)
        {
            state = default;
            return false;
        }
        catch (EntryPointNotFoundException)
        {
            state = default;
            return false;
        }
    }

    internal static bool TryReadXInputCapabilities(uint index, out XINPUT_CAPABILITIES caps)
    {
        try
        {
            return XInputGetCapabilitiesNative(index, 0, out caps) == 0;
        }
        catch (DllNotFoundException)
        {
            caps = default;
            return false;
        }
        catch (EntryPointNotFoundException)
        {
            caps = default;
            return false;
        }
    }

    public static List<Dictionary<string, object?>> XInputSlots()
    {
        var slots = new List<Dictionary<string, object?>>();
        for (uint i = 0; i < 4; i++)
        {
            bool connected = false;
            byte subtype = 0;
            if (TryReadXInput(i, out _))
            {
                connected = true;
                if (TryReadXInputCapabilities(i, out XINPUT_CAPABILITIES caps))
                    subtype = caps.SubType;
            }
            slots.Add(new Dictionary<string, object?>
            {
                ["index"] = (int)i,
                ["connected"] = connected,
                ["subtype"] = subtype,
            });
        }
        return slots;
    }

    // ── Raw Input device enumeration (read-only, no device paths) ───────

    [StructLayout(LayoutKind.Sequential)]
    private struct RAWINPUTDEVICELIST
    {
        public IntPtr hDevice;
        public uint dwType;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RID_DEVICE_INFO_MOUSE
    {
        public uint dwId;
        public uint dwNumberOfButtons;
        public uint dwSampleRate;
        public int fHasHorizontalWheel;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RID_DEVICE_INFO_KEYBOARD
    {
        public uint dwType;
        public uint dwSubType;
        public uint dwKeyboardMode;
        public uint dwNumberOfFunctionKeys;
        public uint dwNumberOfIndicators;
        public uint dwNumberOfKeysTotal;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct RID_DEVICE_INFO_HID
    {
        public uint dwVendorId;
        public uint dwProductId;
        public uint dwVersionNumber;
        public ushort usUsagePage;
        public ushort usUsage;
    }

    [StructLayout(LayoutKind.Explicit)]
    private struct RID_DEVICE_INFO
    {
        [FieldOffset(0)] public uint cbSize;
        [FieldOffset(4)] public uint dwType;
        [FieldOffset(8)] public RID_DEVICE_INFO_MOUSE mouse;
        [FieldOffset(8)] public RID_DEVICE_INFO_KEYBOARD keyboard;
        [FieldOffset(8)] public RID_DEVICE_INFO_HID hid;
    }

    private const uint RIDI_DEVICEINFO = 0x2000000b;

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetRawInputDeviceList([Out] RAWINPUTDEVICELIST[]? deviceList, ref uint numDevices, uint size);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern uint GetRawInputDeviceInfoW(IntPtr device, uint command, IntPtr data, ref uint size);

    internal static Dictionary<string, object?> RawInputEnumeration()
    {
        try
        {
            uint count = 0;
            uint entrySize = (uint)Marshal.SizeOf<RAWINPUTDEVICELIST>();
            uint res = GetRawInputDeviceList(null, ref count, entrySize);
            if (res == uint.MaxValue || count == 0)
            {
                return new Dictionary<string, object?>
                {
                    ["available"] = false,
                    ["error"] = "GetRawInputDeviceList size failed: " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture),
                };
            }
            var list = new RAWINPUTDEVICELIST[count];
            uint got = GetRawInputDeviceList(list, ref count, entrySize);
            if (got == uint.MaxValue)
            {
                return new Dictionary<string, object?>
                {
                    ["available"] = false,
                    ["error"] = "GetRawInputDeviceList failed: " + Marshal.GetLastWin32Error().ToString(CultureInfo.InvariantCulture),
                };
            }

            var counts = new Dictionary<string, int>
            {
                ["keyboard"] = 0, ["mouse"] = 0, ["gamepad"] = 0, ["joystick"] = 0, ["multiAxis"] = 0, ["otherHid"] = 0, ["unknown"] = 0,
            };
            var devices = new List<Dictionary<string, object?>>();
            for (int i = 0; i < (int)Math.Min(count, (uint)list.Length); i++)
            {
                RAWINPUTDEVICELIST dev = list[i];
                if (dev.dwType == 0) // RIM_TYPEMOUSE
                {
                    counts["mouse"]++;
                    devices.Add(new Dictionary<string, object?> { ["type"] = "mouse", ["kind"] = "mouse", ["usagePage"] = "0x01", ["usage"] = "0x02" });
                }
                else if (dev.dwType == 1) // RIM_TYPEKEYBOARD
                {
                    counts["keyboard"]++;
                    devices.Add(new Dictionary<string, object?> { ["type"] = "keyboard", ["kind"] = "keyboard", ["usagePage"] = "0x01", ["usage"] = "0x06" });
                }
                else if (dev.dwType == 2) // RIM_TYPEHID
                {
                    var info = new RID_DEVICE_INFO { cbSize = (uint)Marshal.SizeOf<RID_DEVICE_INFO>() };
                    uint infoSize = (uint)Marshal.SizeOf<RID_DEVICE_INFO>();
                    IntPtr buffer = Marshal.AllocHGlobal((int)infoSize);
                    try
                    {
                        Marshal.StructureToPtr(info, buffer, false);
                        uint infoRes = GetRawInputDeviceInfoW(dev.hDevice, RIDI_DEVICEINFO, buffer, ref infoSize);
                        if (infoRes == uint.MaxValue)
                        {
                            counts["unknown"]++;
                            continue;
                        }
                        info = Marshal.PtrToStructure<RID_DEVICE_INFO>(buffer);
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(buffer);
                    }

                    ushort page = info.hid.usUsagePage;
                    ushort usage = info.hid.usUsage;
                    string kind = (page, usage) switch
                    {
                        (0x01, 0x02) => "mouse",
                        (0x01, 0x06) => "keyboard",
                        (0x01, 0x05) => "gamepad",
                        (0x01, 0x04) => "joystick",
                        (0x01, 0x08) => "multiAxis",
                        _ => "otherHid",
                    };
                    counts[kind]++;
                    devices.Add(new Dictionary<string, object?>
                    {
                        ["type"] = "hid",
                        ["kind"] = kind,
                        ["usagePage"] = "0x" + page.ToString("X2", CultureInfo.InvariantCulture),
                        ["usage"] = "0x" + usage.ToString("X2", CultureInfo.InvariantCulture),
                        ["vid"] = "0x" + info.hid.dwVendorId.ToString("X4", CultureInfo.InvariantCulture),
                        ["pid"] = "0x" + info.hid.dwProductId.ToString("X4", CultureInfo.InvariantCulture),
                    });
                }
                else
                {
                    counts["unknown"]++;
                }
            }

            return new Dictionary<string, object?>
            {
                ["available"] = true,
                ["total"] = (int)Math.Min(count, (uint)list.Length),
                ["counts"] = counts,
                ["devices"] = devices,
            };
        }
        catch (Exception ex)
        {
            return new Dictionary<string, object?> { ["available"] = false, ["error"] = ex.GetType().Name + ": " + ex.Message };
        }
    }

    /// <summary>Sanitized raw-input device descriptors by native handle; used only by the watch counter.</summary>
    internal static Dictionary<IntPtr, string> RawInputDeviceKinds()
    {
        var map = new Dictionary<IntPtr, string>();
        try
        {
            uint count = 0;
            uint entrySize = (uint)Marshal.SizeOf<RAWINPUTDEVICELIST>();
            if (GetRawInputDeviceList(null, ref count, entrySize) == uint.MaxValue || count == 0) return map;
            var list = new RAWINPUTDEVICELIST[count];
            if (GetRawInputDeviceList(list, ref count, entrySize) == uint.MaxValue) return map;
            for (int i = 0; i < (int)Math.Min(count, (uint)list.Length); i++)
            {
                RAWINPUTDEVICELIST dev = list[i];
                string kind = dev.dwType switch { 0 => "mouse", 1 => "keyboard", _ => "hid" };
                if (dev.dwType == 2)
                {
                    var info = new RID_DEVICE_INFO { cbSize = (uint)Marshal.SizeOf<RID_DEVICE_INFO>() };
                    uint infoSize = (uint)Marshal.SizeOf<RID_DEVICE_INFO>();
                    IntPtr buffer = Marshal.AllocHGlobal((int)infoSize);
                    try
                    {
                        Marshal.StructureToPtr(info, buffer, false);
                        if (GetRawInputDeviceInfoW(dev.hDevice, RIDI_DEVICEINFO, buffer, ref infoSize) != uint.MaxValue)
                        {
                            info = Marshal.PtrToStructure<RID_DEVICE_INFO>(buffer);
                            kind = (info.hid.usUsagePage, info.hid.usUsage) switch
                            {
                                (0x01, 0x02) => "mouse",
                                (0x01, 0x06) => "keyboard",
                                (0x01, 0x05) => "gamepad",
                                (0x01, 0x04) => "joystick",
                                (0x01, 0x08) => "multiAxis",
                                _ => "hid",
                            };
                        }
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(buffer);
                    }
                }
                map[dev.hDevice] = kind;
            }
        }
        catch
        {
            // best effort; watch reports fewer device kinds
        }
        return map;
    }
}
