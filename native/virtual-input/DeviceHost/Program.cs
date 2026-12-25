using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.Json;
using System.Threading;
using HIDMaestro;

namespace CraftCodeLink.DeviceHostApp;

internal static class ProbeOutput
{
    public static Dictionary<string, object?> BuildUniform(HMProbeResult info)
    {
        return new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["readOnly"] = true,
            ["mode"] = "real",
            ["backend"] = "hidmaestro",
            ["status"] = info.StatusCode,
            ["hmContextCreated"] = false,
            ["allowedProfiles"] = info.AllowedProfiles,
            ["hmProbeRun"] = true,
            ["sdkVersion"] = info.SdkVersion,
            ["architecture"] = info.Architecture,
            ["driverInstalled"] = info.DriverInstalled,
            ["installedDriverVersion"] = info.InstalledDriverVersion,
            ["embeddedDriverVersion"] = info.EmbeddedDriverVersion,
            ["driverOutdated"] = info.DriverOutdated,
            ["signatureStatus"] = info.SignatureStatus.ToString(),
            ["testCertificateInTrustedStores"] = info.TestCertificateInTrustedStores,
            ["canInstallDriver"] = info.CanInstallDriver,
            ["elevated"] = info.Elevated,
            ["reason"] = info.Reason,
        };
    }
}

internal sealed class FrameReader
{
    private readonly Stream _stream;
    private readonly byte[] _buffer = new byte[4096];
    private int _pos;
    private int _len;

    public const int MaxFrameBytes = HostLimits.MaxFrameBytes;
    public const int HardLineBytes = 65536;

    public FrameReader(Stream stream)
    {
        _stream = stream;
    }

    // 0 = frame, 1 = eof, 2 = oversize line (drained), 3 = hard overflow without newline
    public int ReadFrame(out byte[]? frame)
    {
        frame = null;
        var line = new List<byte>(256);
        bool oversize = false;
        int total = 0;
        while (true)
        {
            if (_pos >= _len)
            {
                _len = _stream.Read(_buffer, 0, _buffer.Length);
                _pos = 0;
                if (_len <= 0)
                {
                    return 1;
                }
            }
            while (_pos < _len)
            {
                byte b = _buffer[_pos++];
                if (b == (byte)'\n')
                {
                    if (oversize) return 2;
                    if (line.Count > 0 && line[line.Count - 1] == (byte)'\r') line.RemoveAt(line.Count - 1);
                    frame = line.ToArray();
                    return 0;
                }
                total++;
                if (line.Count >= MaxFrameBytes)
                {
                    oversize = true;
                    line.Clear();
                }
                if (total > HardLineBytes) return 3;
                if (!oversize) line.Add(b);
            }
        }
    }
}

internal static class Program
{
    private const string Usage =
        "CraftCodeLink.DeviceHost — local virtual input host\n" +
        "  --mock                     framed JSON IPC with the deterministic mock backend (no HIDMaestro)\n" +
        "  --allow-real-backend       framed JSON IPC with the runtime-only HIDMaestro backend\n" +
        "  --probe-only               read-only HMReadOnlyProbe JSON, then exit (never creates HMContext)\n" +
        "  --lease-ms N               watchdog lease in milliseconds (50..5000, default 400)\n" +
        "  --selftest                 offline self-tests, then exit\n" +
        "  --help                     show this text\n";

    private static int Main(string[] args)
    {
        try { Console.OutputEncoding = Encoding.UTF8; } catch { }

        bool selftest = false, probeOnly = false, mock = false, allowReal = false, help = false;
        long leaseMs = HostLimits.DefaultLeaseMs;
        for (int i = 0; i < args.Length; i++)
        {
            string arg = args[i];
            switch (arg)
            {
                case "--selftest": selftest = true; break;
                case "--probe-only": probeOnly = true; break;
                case "--mock": mock = true; break;
                case "--allow-real-backend": allowReal = true; break;
                case "--help": case "-h": case "-?": help = true; break;
                case "--lease-ms":
                    if (i + 1 >= args.Length || !long.TryParse(args[++i], out leaseMs) ||
                        leaseMs < HostLimits.MinLeaseMs || leaseMs > HostLimits.MaxLeaseMs)
                    {
                        Console.Error.WriteLine("invalid --lease-ms (expected 50..5000)");
                        return 64;
                    }
                    break;
                default:
                    Console.Error.WriteLine("unknown argument");
                    return 64;
            }
        }
        if (help)
        {
            Console.Out.Write(Usage);
            return 0;
        }
        if (args.Length == 0)
        {
            Console.Error.Write(Usage);
            return 64;
        }
        if (selftest)
        {
            if (probeOnly || mock || allowReal)
            {
                Console.Error.WriteLine("--selftest cannot be combined with other modes");
                return 64;
            }
            return SelfTest.RunAll();
        }
        if (probeOnly)
        {
            if (mock || allowReal)
            {
                Console.Error.WriteLine("--probe-only cannot be combined with IPC modes");
                return 64;
            }
            try
            {
                HMProbeResult info = HMReadOnlyProbe.GetInfo();
                Console.Out.WriteLine(JsonSerializer.Serialize(ProbeOutput.BuildUniform(info)));
                return 0;
            }
            catch
            {
                Console.Error.WriteLine("probe failed");
                return 3;
            }
        }
        if (mock && allowReal)
        {
            Console.Error.WriteLine("choose either --mock or --allow-real-backend");
            return 64;
        }
        if (!mock && !allowReal)
        {
            Console.Error.WriteLine("no backend selected; pass --mock or --allow-real-backend");
            return 64;
        }

        IDeviceBackend backend = mock ? new MockDeviceBackend() : new HidMaestroBackend(true);
        var engine = new HostEngine(backend, leaseMs);
        try
        {
            return RunIpc(engine);
        }
        finally
        {
            engine.Shutdown("PROCESS_EXIT");
            engine.DisposeBackend();
        }
    }

    private static int RunIpc(HostEngine engine)
    {
        Stream stdin = Console.OpenStandardInput();
        Stream stdout = Console.OpenStandardOutput();
        var writeLock = new object();
        var stop = new ManualResetEventSlim(false);

        bool WriteFrame(string frame)
        {
            try
            {
                byte[] bytes = Encoding.UTF8.GetBytes(frame + "\n");
                lock (writeLock)
                {
                    stdout.Write(bytes, 0, bytes.Length);
                    stdout.Flush();
                }
                return true;
            }
            catch
            {
                return false;
            }
        }

        var watchdog = new Thread(() =>
        {
            int tick = Math.Max(5, Math.Min(20, (int)Math.Max(1, engine.LeaseMs / 8)));
            while (!stop.Wait(tick))
            {
                List<string> events = engine.CheckWatchdog();
                foreach (string ev in events)
                {
                    if (!WriteFrame(ev))
                    {
                        engine.Shutdown("STDOUT_CLOSED");
                        Environment.Exit(0);
                    }
                }
            }
        })
        {
            IsBackground = true,
            Name = "devicehost-watchdog",
        };
        watchdog.Start();

        try
        {
            var reader = new FrameReader(stdin);
            while (true)
            {
                int status = reader.ReadFrame(out byte[]? frameBytes);
                if (status == 1)
                {
                    engine.Shutdown("STDIN_EOF");
                    break;
                }
                if (status == 2)
                {
                    if (!WriteFrame(HostFormat.Error(null, "FRAME_TOO_LARGE", "FRAME")))
                    {
                        engine.Shutdown("STDOUT_CLOSED");
                        break;
                    }
                    continue;
                }
                if (status == 3)
                {
                    WriteFrame(HostFormat.Error(null, "FRAME_TOO_LARGE", "FRAME"));
                    engine.Shutdown("FRAME_OVERFLOW");
                    break;
                }
                string frame = Encoding.UTF8.GetString(frameBytes!);
                string reply = engine.ProcessFrame(frame);
                if (!WriteFrame(reply))
                {
                    engine.Shutdown("STDOUT_CLOSED");
                    break;
                }
            }
        }
        finally
        {
            stop.Set();
            watchdog.Join(1000);
            engine.Shutdown("IPC_LOOP_EXIT");
        }
        return 0;
    }
}
