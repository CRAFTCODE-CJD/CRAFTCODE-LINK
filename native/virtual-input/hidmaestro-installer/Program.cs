using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Threading;
using HIDMaestro;

namespace CraftCodeLink.HIDMaestroInstaller;

/// <summary>
/// Separate elevated explicit installer component for HIDMaestro 2.4.2
/// (CRAFTCODE-LINK fork). Only this component constructs
/// HMContext(HMRuntimeMode.ExplicitInstall) and calls
/// InstallDriverExplicit(HMInstallRequest { ExplicitUserConsent = true }).
/// It is not linked into Electron, DeviceHost or the POC harness runtime.
/// Machine changes are allowed only in an owner-approved disposable VM behind
/// --vm-install-approved + HM_INSTALL_VM=1 + --consent-ref and elevation.
/// </summary>
internal static class Program
{
    internal static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping,
    };

    private static string? _resultPath;

    private static int Main(string[] args)
    {
        try { Console.OutputEncoding = Encoding.UTF8; } catch { }
        _resultPath = OptionValue(args, "--result-path");
        string mode = args.Length > 0 ? args[0].Trim().ToLowerInvariant() : "help";
        switch (mode)
        {
            case "plan":
                return RunPlan();
            case "install":
                return RunInstall(args);
            case "selftest":
                return RunSelftest();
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
        Console.WriteLine("CraftCodeLink.HIDMaestro.Installer — explicit elevated VM installer (HMRuntimeMode.ExplicitInstall)");
        Console.WriteLine("  plan                               read-only: probe, snapshot and the planned install steps; no HMContext");
        Console.WriteLine("  install --decline                  simulated user refusal: CONSENT_DECLINED, nothing changed");
        Console.WriteLine("  install --vm-install-approved --consent-ref <ref>   + env HM_INSTALL_VM=1, elevated, disposable VM ONLY");
        Console.WriteLine("  selftest                           offline gate/consent/runtime-only refusal tests");
        Console.WriteLine("  --result-path <file>               also write the JSON result to a file (used by the LINK UI)");
        Console.WriteLine("Exit codes: 0 ok; 1 selftest fail; 2 NOT_APPROVED/CONSENT_DECLINED; 3 INCOMPATIBLE/PROBE; 4 NOT_ELEVATED; 5 INSTALL FAIL; 64 usage.");
    }

    private static string? OptionValue(string[] args, string name)
    {
        for (int i = 0; i < args.Length - 1; i++)
            if (string.Equals(args[i], name, StringComparison.Ordinal))
            {
                string? value = args[i + 1]?.Trim();
                return string.IsNullOrEmpty(value) ? null : value;
            }
        return null;
    }

    private static void WriteJson(object payload)
    {
        string json = JsonSerializer.Serialize(payload, JsonOptions);
        Console.WriteLine(json);
        if (string.IsNullOrWhiteSpace(_resultPath)) return;
        try
        {
            string full = Path.GetFullPath(_resultPath);
            string? directory = Path.GetDirectoryName(full);
            if (!string.IsNullOrEmpty(directory)) Directory.CreateDirectory(directory);
            File.WriteAllText(full, json + "\n", new UTF8Encoding(false));
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("result file write failed: " + ex.GetType().Name);
        }
    }

    private static int RunPlan()
    {
        HMProbeResult info = HMReadOnlyProbe.GetInfo();
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "plan",
            ["readOnly"] = true,
            ["hmContextCreated"] = false,
            ["machineChanges"] = "none",
            ["probe"] = ProbeSummary(info),
            ["plannedSteps"] = new[]
            {
                "require --vm-install-approved, HM_INSTALL_VM=1, --consent-ref and elevation",
                "new HMContext(new HMContextOptions { Backend = HMBackend.Umdf2, Mode = HMRuntimeMode.ExplicitInstall, PrewarmGameInputService = false })",
                "InstallDriverExplicit(new HMInstallRequest { Backend = HMBackend.Umdf2, ExplicitUserConsent = true, ConsentReference = <ref> })",
                "verify probe READY/Trusted, snapshot before/after and GameInputSvc state",
            },
            ["knownSideEffects"] = new[]
            {
                "TD-A06: ExplicitInstall constructor disables GameInputSvc prewarm by default (PrewarmGameInputService=false); GameInputSvc before/after is still recorded for audit and rollback verification",
                "staging under %ProgramFiles%\\HIDMaestro\\Staging, self-signed CN=HIDMaestroTestCert in LocalMachine My/Root/TrustedPublisher, driver packages in DriverStore",
            },
            ["snapshot"] = InstallerFacts.Snapshot(),
        };
        WriteJson(payload);
        return 0;
    }

    private static Dictionary<string, object?> ProbeSummary(HMProbeResult info) => new()
    {
        ["status"] = info.StatusCode,
        ["driverInstalled"] = info.DriverInstalled,
        ["installedDriverVersion"] = info.InstalledDriverVersion,
        ["embeddedDriverVersion"] = info.EmbeddedDriverVersion,
        ["signatureStatus"] = info.SignatureStatus.ToString(),
        ["elevated"] = info.Elevated,
        ["architecture"] = info.Architecture,
        ["backend"] = info.Backend.ToString(),
        ["build"] = new Dictionary<string, object?>
        {
            ["hasUmdf2Driver"] = info.HasUmdf2Driver,
            ["hasUsbipTransport"] = info.HasUsbipTransport,
            ["hasOpenVrDriver"] = info.HasOpenVrDriver,
        },
        ["canInstallDriver"] = info.CanInstallDriver,
        ["needsInstall"] = info.NeedsInstall,
        ["reason"] = info.Reason,
    };

    private static int RunInstall(string[] args)
    {
        InstallApproval approval = InstallGate.Check(args, Environment.GetEnvironmentVariable);

        // Refusals happen before probe and before any HMContext is created.
        if (!approval.Approved)
        {
            string status = InstallGate.RefusalStatus(approval);
            var refused = new Dictionary<string, object?>
            {
                ["mode"] = "install",
                ["status"] = "REFUSED",
                ["statusCode"] = status,
                ["detail"] = approval.Detail,
                ["exitCode"] = 2,
                ["gates"] = InstallGate.Describe(approval),
                ["hmContextCreated"] = false,
                ["machineChanges"] = "none",
            };
            WriteJson(refused);
            return 2;
        }

        HMProbeResult before;
        try
        {
            before = HMReadOnlyProbe.GetInfo();
        }
        catch (Exception ex)
        {
            WriteJson(new Dictionary<string, object?>
            {
                ["mode"] = "install", ["status"] = "REFUSED", ["statusCode"] = "PROBE_FAILED",
                ["detail"] = ex.GetType().Name, ["exitCode"] = 3, ["gates"] = InstallGate.Describe(approval),
                ["hmContextCreated"] = false, ["machineChanges"] = "none",
            });
            return 3;
        }

        if (!string.Equals(before.Architecture, "X64", StringComparison.Ordinal) || !before.HasUmdf2Driver ||
            before.HasUsbipTransport || before.Status == HMDriverStatus.Incompatible || before.Backend != HMBackend.Umdf2)
        {
            WriteJson(new Dictionary<string, object?>
            {
                ["mode"] = "install", ["status"] = "REFUSED", ["statusCode"] = "INCOMPATIBLE",
                ["detail"] = "explicit installer supports the x64 UMDF2-only build; USB/IP and other backends are excluded",
                ["exitCode"] = 3, ["gates"] = InstallGate.Describe(approval),
                ["probe"] = ProbeSummary(before), ["hmContextCreated"] = false, ["machineChanges"] = "none",
            });
            return 3;
        }
        if (!before.Elevated)
        {
            WriteJson(new Dictionary<string, object?>
            {
                ["mode"] = "install", ["status"] = "REFUSED", ["statusCode"] = "NOT_ELEVATED",
                ["detail"] = "Installing the HIDMaestro UMDF2 driver requires an elevated process.",
                ["exitCode"] = 4, ["gates"] = InstallGate.Describe(approval),
                ["probe"] = ProbeSummary(before), ["hmContextCreated"] = false, ["machineChanges"] = "none",
            });
            return 4;
        }

        var run = new InstallRun();
        Dictionary<string, object?> snapshotBefore = InstallerFacts.Snapshot();
        Dictionary<string, object?>? snapshotAfter = null;
        HMProbeResult? after = null;
        HMContext? ctx = null;
        string? outcome = null;
        bool contextCreated = false;

        try
        {
            ctx = new HMContext(new HMContextOptions
            {
                Backend = HMBackend.Umdf2,
                Mode = HMRuntimeMode.ExplicitInstall,
                PrewarmGameInputService = false,
            });
            contextCreated = true;
            run.Step("context.explicit_install_mode", () =>
            {
                if (ctx.Mode != HMRuntimeMode.ExplicitInstall || ctx.IsRuntimeOnly || ctx.Backend != HMBackend.Umdf2)
                    throw new InvalidOperationException("context did not open in ExplicitInstall UMDF2 mode");
            }, "HMContextOptions { Backend = Umdf2, Mode = ExplicitInstall, PrewarmGameInputService = false }");

            run.Step("install_driver_explicit", () =>
            {
                HMDriverInstallOutcome result = ctx.InstallDriverExplicit(new HMInstallRequest
                {
                    Backend = HMBackend.Umdf2,
                    ExplicitUserConsent = true,
                    ConsentReference = approval.ConsentReference,
                });
                outcome = result.ToString();
            }, "InstallDriverExplicit(HMInstallRequest { Backend = Umdf2, ExplicitUserConsent = true, ConsentReference = <opaque ref> })");

            run.Step("context.dispose", () =>
            {
                ctx.Dispose();
                ctx = null;
            }, "HMContext.Dispose after the install call");
        }
        catch (Exception ex)
        {
            run.Fail("install.exception", ex);
        }
        finally
        {
            try { ctx?.Dispose(); } catch { }
        }

        Thread.Sleep(1500); // let the service/pnp state settle before the read-only after-check
        try { after = HMReadOnlyProbe.GetInfo(); } catch { }
        try { snapshotAfter = InstallerFacts.Snapshot(); } catch { }

        bool probeReady = after != null && after.Status == HMDriverStatus.Ready && after.DriverInstalled &&
                          after.SignatureStatus == HMSignatureStatus.Trusted;
        if (!probeReady) run.Fail("probe.ready_trusted", "probe after install is not READY/Trusted");

        List<Dictionary<string, object?>> changes = snapshotAfter != null
            ? InstallerFacts.Diff(snapshotBefore, snapshotAfter)
            : new List<Dictionary<string, object?>>();

        var gameInputBefore = ServiceOf(snapshotBefore, "GameInputSvc");
        var gameInputAfter = snapshotAfter != null ? ServiceOf(snapshotAfter, "GameInputSvc") : null;
        string? startRecordBefore = snapshotBefore.TryGetValue("gameInputSvcStartRecorded", out object? gsb) ? gsb as string : null;
        string? startRecordAfter = snapshotAfter != null && snapshotAfter.TryGetValue("gameInputSvcStartRecorded", out object? gsa) ? gsa as string : null;

        // TD-A06: PrewarmGameInputService=false must leave GameInputSvc (state
        // and Start record) untouched. A change is a failed install, not just
        // an informational deviation: the caller must not report "installed".
        bool gameInputClean = string.Equals(gameInputBefore as string, gameInputAfter as string, StringComparison.Ordinal) &&
                              string.Equals(startRecordBefore, startRecordAfter, StringComparison.Ordinal);
        bool pass = run.Failed == 0 && probeReady && gameInputClean;
        // Partial-install safety: when the machine was clean before this
        // attempt and the install did not PASS, run the bundled uninstaller so
        // certificates, driver packages, staging, registry keys and the driver
        // do not stay half-installed. A pre-existing READY install is never
        // rolled back.
        Dictionary<string, object?>? rollback = null;
        if (!pass && before.Status != HMDriverStatus.Ready)
            rollback = TryRollback();
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "install",
            ["status"] = pass ? "PASS" : "FAIL",
            ["exitCode"] = pass ? 0 : 5,
            ["consentReference"] = approval.ConsentReference,
            ["prewarmGameInputService"] = false,
            ["gates"] = InstallGate.Describe(approval),
            ["hmContextCreated"] = contextCreated,
            ["installOutcome"] = outcome,
            ["probeBefore"] = ProbeSummary(before),
            ["probeAfter"] = after != null ? ProbeSummary(after) : null,
            ["steps"] = run.Steps,
            ["rollback"] = rollback,
            ["summary"] = new Dictionary<string, object?>
            {
                ["passed"] = run.Steps.FindAll(s => (string?)s["status"] == "PASS").Count,
                ["failed"] = run.Steps.FindAll(s => (string?)s["status"] == "FAIL").Count,
            },
            ["snapshotBefore"] = snapshotBefore,
            ["snapshotAfter"] = snapshotAfter,
            ["snapshotDiff"] = changes,
            ["deviations"] = new Dictionary<string, object?>
            {
                ["gameInputSvc"] = new Dictionary<string, object?>
                {
                    ["before"] = gameInputBefore,
                    ["after"] = gameInputAfter,
                    ["changed"] = !string.Equals(gameInputBefore as string, gameInputAfter as string, StringComparison.Ordinal),
                },
                ["gameInputSvcStartRecord"] = new Dictionary<string, object?>
                {
                    ["before"] = startRecordBefore,
                    ["after"] = startRecordAfter,
                    ["changed"] = !string.Equals(startRecordBefore, startRecordAfter, StringComparison.Ordinal),
                },
                ["note"] = "TD-A06: ExplicitInstall sets PrewarmGameInputService=false. Any unexpected GameInputSvc change is still recorded here for rollback verification.",
            },
        };
        WriteJson(payload);
        return pass ? 0 : 5;
    }

    private static string? ServiceOf(Dictionary<string, object?> snapshot, string name)
    {
        if (snapshot.TryGetValue("services", out object? services) && services is Dictionary<string, object?> dict &&
            dict.TryGetValue(name, out object? value))
            return value as string;
        return null;
    }

    // Rollback after a failed install into a previously clean machine. Runs
    // the bundled uninstall-hidmaestro.ps1 next to the installer (elevated,
    // bounded 180 s). Never throws: the outcome is recorded in the payload.
    private static Dictionary<string, object?> TryRollback()
    {
        var info = new Dictionary<string, object?> { ["attempted"] = false };
        string? resultPath = null;
        try
        {
            string script = Path.Combine(AppContext.BaseDirectory, "uninstall-hidmaestro.ps1");
            if (!File.Exists(script)) { info["reason"] = "uninstaller_missing"; return info; }
            resultPath = Path.Combine(Path.GetTempPath(), "hidmaestro-rollback-" + Guid.NewGuid().ToString("N") + ".json");
            string powershell = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell", "v1.0", "powershell.exe");
            var psi = new System.Diagnostics.ProcessStartInfo
            {
                FileName = powershell,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            psi.ArgumentList.Add("-NoProfile");
            psi.ArgumentList.Add("-NonInteractive");
            psi.ArgumentList.Add("-ExecutionPolicy");
            psi.ArgumentList.Add("Bypass");
            psi.ArgumentList.Add("-File");
            psi.ArgumentList.Add(script);
            psi.ArgumentList.Add("-ResultPath");
            psi.ArgumentList.Add(resultPath);
            info["attempted"] = true;
            using var p = System.Diagnostics.Process.Start(psi);
            if (p == null) { info["error"] = "spawn_failed"; return info; }
            string stdout = p.StandardOutput.ReadToEnd();
            string stderr = p.StandardError.ReadToEnd();
            if (!p.WaitForExit(180000))
            {
                try { p.Kill(); } catch { }
                info["timeout"] = true;
                info["exitCode"] = -1;
                return info;
            }
            p.WaitForExit();
            info["exitCode"] = p.ExitCode;
            if (File.Exists(resultPath))
            {
                try
                {
                    using JsonDocument doc = JsonDocument.Parse(File.ReadAllText(resultPath));
                    JsonElement root = doc.RootElement;
                    info["verified"] = root.TryGetProperty("verified", out JsonElement v) && v.ValueKind == JsonValueKind.True;
                    if (root.TryGetProperty("errors", out JsonElement errs) && errs.ValueKind == JsonValueKind.Array)
                        info["errors"] = errs.GetArrayLength();
                }
                catch { info["resultParse"] = false; }
            }
            info["stdout"] = stdout.Length > 160 ? stdout.Substring(0, 160) : stdout;
            info["stderr"] = stderr.Length > 160 ? stderr.Substring(stderr.Length - 160) : stderr;
        }
        catch (Exception ex)
        {
            info["error"] = ex.GetType().Name;
        }
        finally
        {
            try { if (resultPath != null && File.Exists(resultPath)) File.Delete(resultPath); } catch { }
        }
        return info;
    }

    private static int RunSelftest()
    {
        var run = new InstallRun();
        Func<string, string?> envNone = _ => null;
        Func<string, string?> envOne = name => name == InstallGate.EnvVar ? "1" : null;

        run.Step("gate.no_gates_refused", () =>
        {
            InstallApproval a = InstallGate.Check(new[] { "install", "--consent-ref", "vm-l1" }, envNone);
            if (a.Approved || InstallGate.RefusalStatus(a) != "NOT_APPROVED") throw new InvalidOperationException("unexpected approval");
        });
        run.Step("gate.flag_only_refused", () =>
        {
            InstallApproval a = InstallGate.Check(new[] { "install", "--vm-install-approved", "--consent-ref", "vm-l1" }, envNone);
            if (a.Approved) throw new InvalidOperationException("flag alone approved");
        });
        run.Step("gate.env_only_refused", () =>
        {
            InstallApproval a = InstallGate.Check(new[] { "install", "--consent-ref", "vm-l1" }, envOne);
            if (a.Approved || !a.EnvPresent) throw new InvalidOperationException("env alone approved");
        });
        run.Step("gate.decline_wins", () =>
        {
            InstallApproval a = InstallGate.Check(new[] { "install", "--vm-install-approved", "--consent-ref", "vm-l1", "--decline" }, envOne);
            if (a.Approved || !a.DeclineRequested || InstallGate.RefusalStatus(a) != "CONSENT_DECLINED")
                throw new InvalidOperationException("decline did not win");
        });
        run.Step("gate.consent_ref_required", () =>
        {
            InstallApproval missing = InstallGate.Check(new[] { "install", "--vm-install-approved" }, envOne);
            InstallApproval blank = InstallGate.Check(new[] { "install", "--vm-install-approved", "--consent-ref", "   " }, envOne);
            InstallApproval control = InstallGate.Check(new[] { "install", "--vm-install-approved", "--consent-ref", "a\nb" }, envOne);
            InstallApproval tooLong = InstallGate.Check(new[] { "install", "--vm-install-approved", "--consent-ref", new string('x', 121) }, envOne);
            if (missing.Approved || blank.Approved || control.Approved || tooLong.Approved)
                throw new InvalidOperationException("unsafe consent reference accepted");
        });
        run.Step("gate.full_approval", () =>
        {
            InstallApproval a = InstallGate.Check(new[] { "install", "--vm-install-approved", "--consent-ref", "vm-l1:2026-12-24" }, envOne);
            if (!a.Approved || a.ConsentReference != "vm-l1:2026-12-24" || !a.ConsentReferenceValid)
                throw new InvalidOperationException("valid approval rejected");
        });
        run.Step("options.explicit_install_disables_gameinput_prewarm", () =>
        {
            var opts = new HMContextOptions { Backend = HMBackend.Umdf2, Mode = HMRuntimeMode.ExplicitInstall };
            if (opts.PrewarmGameInputService)
                throw new InvalidOperationException("PrewarmGameInputService must default to false (TD-A06)");
        });
        run.Step("request.default_has_no_consent", () =>
        {
            var request = new HMInstallRequest();
            if (request.ExplicitUserConsent || request.Backend != HMBackend.Umdf2)
                throw new InvalidOperationException("default HMInstallRequest must not carry consent");
        });
        run.Step("runtime_only_refuses_install_driver_explicit", () =>
        {
            using var ctx = new HMContext(HMBackend.Umdf2);
            bool refused = false;
            try
            {
                ctx.InstallDriverExplicit(new HMInstallRequest { Backend = HMBackend.Umdf2, ExplicitUserConsent = true, ConsentReference = "selftest" });
            }
            catch (HMInstallNotAllowedException)
            {
                refused = true;
            }
            if (!refused || ctx.LastDriverInstall != null) throw new InvalidOperationException("runtime-only context did not refuse");
        });
        run.Step("runtime_only_refuses_install_driver", () =>
        {
            using var ctx = new HMContext(HMBackend.Umdf2);
            bool refused = false;
            try { ctx.InstallDriver(); }
            catch (HMInstallNotAllowedException) { refused = true; }
            if (!refused || ctx.LastDriverInstall != null) throw new InvalidOperationException("runtime-only InstallDriver did not refuse");
        });

        int passed = run.Steps.FindAll(s => (string?)s["status"] == "PASS").Count;
        int failed = run.Steps.FindAll(s => (string?)s["status"] == "FAIL").Count;
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "selftest",
            ["status"] = failed == 0 ? "PASS" : "FAIL",
            ["exitCode"] = failed == 0 ? 0 : 1,
            ["steps"] = run.Steps,
            ["summary"] = new Dictionary<string, object?> { ["passed"] = passed, ["failed"] = failed, ["total"] = run.Steps.Count },
            ["machineChanges"] = "none",
        };
        WriteJson(payload);
        return failed == 0 ? 0 : 1;
    }
}

internal sealed class InstallRun
{
    public readonly List<Dictionary<string, object?>> Steps = new();
    public int Failed;

    public void Step(string name, Action body, string detail = "")
    {
        try
        {
            body();
            Steps.Add(new Dictionary<string, object?> { ["name"] = name, ["status"] = "PASS", ["detail"] = detail });
        }
        catch (Exception ex)
        {
            Fail(name, ex, detail);
        }
    }

    public void Fail(string name, Exception ex, string detail = "")
    {
        Failed++;
        Steps.Add(new Dictionary<string, object?>
        {
            ["name"] = name,
            ["status"] = "FAIL",
            ["detail"] = (detail.Length > 0 ? detail + "; " : "") + ex.GetType().Name + ": " + ex.Message,
        });
    }

    public void Fail(string name, string detail)
    {
        Failed++;
        Steps.Add(new Dictionary<string, object?> { ["name"] = name, ["status"] = "FAIL", ["detail"] = detail });
    }
}
