using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using Microsoft.Win32;

namespace CraftCodeLink.HIDMaestroInstaller;

/// <summary>
/// Read-only machine snapshot for the explicit installer: paths, registry keys,
/// test certificate counts, DriverStore packages, watched services and
/// processes. Opens query handles only; never writes.
/// </summary>
internal static class InstallerFacts
{
    private static readonly string[] WatchedServices =
    {
        "ViGEmBus", "FakerInput", "GameInputSvc", "HIDMaestro", "hidmaestro", "usbip2_ude", "libvirtualhid", "WUDFRd",
    };

    public static Dictionary<string, object?> Snapshot()
    {
        var services = new Dictionary<string, object?>();
        foreach (string name in WatchedServices) services[name] = QueryService(name);

        return new Dictionary<string, object?>
        {
            ["os"] = OsInfo(),
            ["programFilesHidMaestro"] = DirSummary(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "HIDMaestro")),
            ["programDataHidMaestro"] = DirSummary(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "HIDMaestro")),
            ["tempHidMaestro"] = DirSummary(Path.Combine(Path.GetTempPath(), "HIDMaestro")),
            ["hklmHidMaestroKeys"] = EnumHidMaestroSubKeys(Registry.LocalMachine),
            ["hkcuHidMaestroKeys"] = EnumHidMaestroSubKeys(Registry.CurrentUser),
            ["gameInputSvcStartRecorded"] = ReadGameInputStartRecord(),
            ["driverStoreHidMaestro"] = DriverStoreMatches(),
            ["certificates"] = CertificateSummary(),
            ["services"] = services,
            ["processes"] = InterestingProcesses(),
        };
    }

    private static Dictionary<string, object?> OsInfo()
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
        catch { }
        return new Dictionary<string, object?>
        {
            ["productName"] = product,
            ["displayVersion"] = display,
            ["currentBuild"] = build,
            ["ubr"] = ubr,
            ["osDescription"] = RuntimeInformation.OSDescription,
            ["osArchitecture"] = RuntimeInformation.OSArchitecture.ToString(),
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
        catch { }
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
        catch { }
        found.Sort(StringComparer.OrdinalIgnoreCase);
        return found;
    }

    private static string? ReadGameInputStartRecord()
    {
        try
        {
            using RegistryKey? key = Registry.LocalMachine.OpenSubKey(@"SOFTWARE\HIDMaestroGameInputSvc");
            if (key == null) return null;
            object? value = key.GetValue("Start");
            return value == null ? "(key exists, Start absent)" : Convert.ToString(value, CultureInfo.InvariantCulture);
        }
        catch
        {
            return null;
        }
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
        catch { }
        found.Sort(StringComparer.OrdinalIgnoreCase);
        return found;
    }

    private static Dictionary<string, object?> CertificateSummary() => new()
    {
        ["my"] = CountTestCertificates(StoreName.My),
        ["root"] = CountTestCertificates(StoreName.Root),
        ["trustedPublisher"] = CountTestCertificates(StoreName.TrustedPublisher),
    };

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
        catch { }
        return count;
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
        catch { }
        names.Sort(StringComparer.OrdinalIgnoreCase);
        return names;
    }

    // ── Service query (SCM, read-only) ─────────────────────────────────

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

    // ── Snapshot diff ──────────────────────────────────────────────────

    public static List<Dictionary<string, object?>> Diff(Dictionary<string, object?> before, Dictionary<string, object?> after)
    {
        var flatBefore = new SortedDictionary<string, string>(StringComparer.Ordinal);
        var flatAfter = new SortedDictionary<string, string>(StringComparer.Ordinal);
        Flatten("", before, flatBefore);
        Flatten("", after, flatAfter);
        var keys = new SortedSet<string>(flatBefore.Keys, StringComparer.Ordinal);
        foreach (string k in flatAfter.Keys) keys.Add(k);
        var changes = new List<Dictionary<string, object?>>();
        foreach (string key in keys)
        {
            flatBefore.TryGetValue(key, out string? b);
            flatAfter.TryGetValue(key, out string? a);
            if (string.Equals(b, a, StringComparison.Ordinal)) continue;
            changes.Add(new Dictionary<string, object?>
            {
                ["key"] = key,
                ["before"] = b,
                ["after"] = a,
            });
        }
        return changes;
    }

    private static void Flatten(string prefix, object? value, SortedDictionary<string, string> target)
    {
        switch (value)
        {
            case null:
                target[prefix] = "(null)";
                break;
            case Dictionary<string, object?> dict:
                foreach (KeyValuePair<string, object?> kv in dict)
                    Flatten(prefix.Length == 0 ? kv.Key : prefix + "." + kv.Key, kv.Value, target);
                break;
            case System.Collections.IEnumerable list when value is not string:
                int i = 0;
                foreach (object? item in list)
                {
                    Flatten(prefix + "[" + i.ToString(CultureInfo.InvariantCulture) + "]", item, target);
                    i++;
                }
                if (i == 0) target[prefix] = "[]";
                break;
            default:
                target[prefix] = Convert.ToString(value, CultureInfo.InvariantCulture) ?? "";
                break;
        }
    }
}
