using System;
using System.Collections.Generic;
using System.Globalization;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using HIDMaestro;

namespace CraftCodeLink.HIDMaestroPoc;

/// <summary>
/// Isolated RP-01A.3 POC harness for HIDMaestro 2.4.2 (CRAFTCODE-LINK fork).
/// Not part of Electron, not linked into the app and independent of the LINK
/// Gamepad SDK. Read-only modes and offline self-tests never install, stage,
/// claim, start services, write the registry or create devices. The <c>poc</c>
/// mode is blocked behind two explicit VM gates and is only for an approved
/// disposable VM.
/// </summary>
internal static class Program
{
    internal static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private static int Main(string[] args)
    {
        try
        {
            Console.OutputEncoding = Encoding.UTF8;
        }
        catch
        {
            // redirected/console host may refuse; ASCII identifiers still print
        }

        string mode = args.Length > 0 ? args[0].Trim().ToLowerInvariant() : "help";
        switch (mode)
        {
            case "probe":
                return RunProbe();
            case "snapshot":
                return RunSnapshot();
            case "observe":
                return RunObserve();
            case "selftest":
                return SafetyTests.RunAll();
            case "poc":
                return RunPoc(args);
            case "hold":
                return RunMatrix(VmMatrixScenarios.RunHold(args));
            case "capacity":
                return RunMatrix(VmMatrixScenarios.RunCapacity(args));
            case "stress":
                return RunMatrix(VmMatrixScenarios.RunStress(args));
            case "cycle":
                return RunMatrix(VmMatrixScenarios.RunCycle(args));
            case "watch":
                return RunWatch(args);
            case "help":
            case "--help":
            case "-h":
            case "/?":
                PrintUsage();
                return 0;
            default:
                Console.Error.WriteLine("Unknown mode: " + args[0]);
                PrintUsage();
                return 64;
        }
    }

    private static void PrintUsage()
    {
        Console.WriteLine("CraftCodeLink.HIDMaestro.Poc — isolated RP-01A.3 POC harness (no Electron, no LINK SDK)");
        Console.WriteLine("  probe                 read-only HMReadOnlyProbe.GetInfo() JSON; never creates HMContext");
        Console.WriteLine("  snapshot              read-only host state fingerprint (paths, registry, certs, services, driver store, processes)");
        Console.WriteLine("  observe               read-only XInput indexes 0-3 (connected/subtype), Raw Input enumeration, PnP matches, snapshot");
        Console.WriteLine("  selftest              offline allowlist/runtime-only/range/neutral/identity/gate tests; no driver or device");
        Console.WriteLine("  watch [--seconds N]   read-only observer: counts Raw Input events and XInput state changes (no codes/coordinates)");
        Console.WriteLine("  poc --vm-poc-approved disposable VM ONLY; also requires HM_POC_VM=1, probe READY and elevation; refused otherwise");
        Console.WriteLine("  hold [--seconds N] [--pads K] [--ready-file PATH]   same gates; keeps devices alive, then disposes");
        Console.WriteLine("  capacity [--pads N]   same gates; creates N pads to observe the XInput 4-index ceiling, then disposes");
        Console.WriteLine("  stress [--iterations N]   same gates; N rounds of synthetic taps/scroll/relative moves, then neutral");
        Console.WriteLine("  cycle [--cycles N] [--profile pad|keyboard|mouse]   same gates; repeated create/neutral/dispose of one identity");
        Console.WriteLine("Exit codes: 0 ok; 1 selftest failures; 2 NOT_APPROVED; 3 NEEDS_INSTALL/INCOMPATIBLE/SIGNATURE/PROBE; 4 NOT_ELEVATED; 5 POC FAIL; 64 usage.");
    }

    private static int RunProbe()
    {
        HMProbeResult info = HMReadOnlyProbe.GetInfo();
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "probe",
            ["readOnly"] = true,
            ["hmContextCreated"] = false,
            ["backend"] = info.Backend.ToString(),
            ["sdkVersion"] = info.SdkVersion,
            ["architecture"] = info.Architecture,
            ["architectureSupported"] = info.ArchitectureSupported,
            ["status"] = info.StatusCode,
            ["driverStatus"] = info.Status.ToString(),
            ["driverInstalled"] = info.DriverInstalled,
            ["installedDriverVersion"] = info.InstalledDriverVersion,
            ["embeddedDriverVersion"] = info.EmbeddedDriverVersion,
            ["driverOutdated"] = info.DriverOutdated,
            ["signatureStatus"] = info.SignatureStatus.ToString(),
            ["testCertificateInTrustedStores"] = info.TestCertificateInTrustedStores,
            ["canInstallDriver"] = info.CanInstallDriver,
            ["needsInstall"] = info.NeedsInstall,
            ["elevated"] = info.Elevated,
            ["build"] = new Dictionary<string, object?>
            {
                ["hasUmdf2Driver"] = info.HasUmdf2Driver,
                ["hasUsbipTransport"] = info.HasUsbipTransport,
                ["hasOpenVrDriver"] = info.HasOpenVrDriver,
            },
            ["allowlist"] = info.AllowedProfiles,
            ["capabilities"] = new Dictionary<string, object?>
            {
                ["gamepad"] = info.GamepadSupported,
                ["keyboard"] = info.KeyboardSupported,
                ["mouse"] = info.MouseSupported,
            },
            ["reason"] = info.Reason,
            ["machineChanges"] = "none",
        };
        Console.WriteLine(JsonSerializer.Serialize(payload, JsonOptions));
        return 0;
    }

    private static int RunSnapshot()
    {
        Console.WriteLine(JsonSerializer.Serialize(HostFacts.Snapshot(), JsonOptions));
        return 0;
    }

    private static int RunObserve()
    {
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "observe",
            ["readOnly"] = true,
            ["deviceCreated"] = false,
            ["xinput"] = HostFacts.XInputSlots(),
            ["rawInput"] = HostFacts.RawInputEnumeration(),
            ["pnp"] = HostFacts.PnpMatches(),
            ["snapshot"] = HostFacts.Snapshot(),
        };
        Console.WriteLine(JsonSerializer.Serialize(payload, JsonOptions));
        return 0;
    }

    private static int RunPoc(string[] args)
    {
        PocOutcome outcome = PocScenario.Run(args);
        Console.WriteLine(JsonSerializer.Serialize(outcome.Payload, JsonOptions));
        return outcome.ExitCode;
    }

    private static int RunMatrix(PocOutcome outcome)
    {
        Console.WriteLine(JsonSerializer.Serialize(outcome.Payload, JsonOptions));
        return outcome.ExitCode;
    }

    private static int RunWatch(string[] args)
    {
        int seconds = 5;
        for (int i = 1; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], "--seconds", StringComparison.OrdinalIgnoreCase) &&
                int.TryParse(args[i + 1], NumberStyles.None, CultureInfo.InvariantCulture, out int parsed))
                seconds = parsed;
        }
        Dictionary<string, object?> payload = ObserverWatch.Run(seconds);
        Console.WriteLine(JsonSerializer.Serialize(payload, JsonOptions));
        return payload.ContainsKey("error") ? 1 : 0;
    }
}
