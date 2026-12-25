using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text.Json;
using System.Threading;
using HIDMaestro;

namespace CraftCodeLink.HIDMaestroPoc;

/// <summary>
/// Additional disposable-VM matrix scenarios (hold/capacity/stress/cycle) for
/// HM04-HM10-style checks. Same hard gates as <c>poc</c>: --vm-poc-approved +
/// HM_POC_VM=1, probe READY/Trusted x64 UMDF2, elevated process. Only the
/// allowlisted profiles and synthetic test-fixture input are used; no raw
/// reports, descriptors, key codes or coordinates are logged.
/// </summary>
internal static class VmMatrixScenarios
{
    private const string FixtureGamepad = "xbox-360-wired";
    private const string FixtureKeyboard = "keychron-q6";
    private const string FixtureMouse = "logitech-g502-hero";

    private static int ArgInt(string[] args, string name, int fallback, int min, int max)
    {
        for (int i = 1; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase) &&
                int.TryParse(args[i + 1], NumberStyles.Integer, CultureInfo.InvariantCulture, out int parsed))
                return Math.Clamp(parsed, min, max);
        }
        return Math.Clamp(fallback, min, max);
    }

    private static string? ArgValue(string[] args, string name)
    {
        for (int i = 1; i < args.Length - 1; i++)
            if (string.Equals(args[i], name, StringComparison.OrdinalIgnoreCase))
                return args[i + 1];
        return null;
    }

    private static bool HasFlag(string[] args, string name) => Array.IndexOf(args, name) >= 0;

    private sealed class Gate
    {
        public PocApproval Approval = null!;
        public HMProbeResult Info = null!;
        public PocOutcome? Refusal;
    }

    private static Gate Prepare(string[] args, string mode)
    {
        var gate = new Gate { Approval = PocGate.CheckApproval(args) };
        if (!gate.Approval.Approved)
        {
            gate.Refusal = Refuse(mode, "NOT_APPROVED", "vm-poc-gate", gate.Approval.Detail, gate.Approval, null);
            return gate;
        }
        try
        {
            gate.Info = HMReadOnlyProbe.GetInfo();
        }
        catch (Exception ex)
        {
            gate.Refusal = Refuse(mode, "PROBE_FAILED", "probe", ex.GetType().Name, gate.Approval, null);
            return gate;
        }
        HMProbeResult info = gate.Info;
        if (!info.DriverInstalled || info.Status == HMDriverStatus.NeedsInstall)
        {
            gate.Refusal = Refuse(mode, "NEEDS_INSTALL", "probe", "The HIDMaestro UMDF2 driver package is not installed on this machine.", gate.Approval, info);
            return gate;
        }
        if (info.Status == HMDriverStatus.Incompatible || info.Backend != HMBackend.Umdf2 || !info.HasUmdf2Driver ||
            info.HasUsbipTransport || !string.Equals(info.Architecture, "X64", StringComparison.Ordinal))
        {
            gate.Refusal = Refuse(mode, "INCOMPATIBLE", "probe", "Runtime-only matrix supports the x64 UMDF2 backend only.", gate.Approval, info);
            return gate;
        }
        if (info.Status == HMDriverStatus.DriverSignatureInvalid || info.SignatureStatus != HMSignatureStatus.Trusted)
        {
            gate.Refusal = Refuse(mode, "DRIVER_SIGNATURE_INVALID", "probe", "The installed driver catalog is not trusted by Windows.", gate.Approval, info);
            return gate;
        }
        if (info.Status != HMDriverStatus.Ready)
        {
            gate.Refusal = Refuse(mode, info.StatusCode, "probe", "The HIDMaestro driver is not ready.", gate.Approval, info);
            return gate;
        }
        if (!info.Elevated)
        {
            gate.Refusal = Refuse(mode, "NOT_ELEVATED", "elevation", "Creating a virtual HID device in the VM requires an elevated process.", gate.Approval, info);
            return gate;
        }
        return gate;
    }

    private static PocOutcome Refuse(string mode, string statusCode, string stage, string detail, PocApproval approval, HMProbeResult? probe)
    {
        int exit = statusCode switch
        {
            "NOT_APPROVED" => 2,
            "NOT_ELEVATED" => 4,
            _ => 3,
        };
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = mode,
            ["status"] = "REFUSED",
            ["statusCode"] = statusCode,
            ["stage"] = stage,
            ["detail"] = detail,
            ["exitCode"] = exit,
            ["fixture"] = TestFixture.Kind,
            ["gates"] = new Dictionary<string, object?>
            {
                ["vmPocApprovedFlag"] = approval.FlagPresent,
                ["hmPocVmEnv"] = approval.EnvPresent,
                ["probeChecked"] = probe != null,
                ["hmContextCreated"] = false,
                ["deviceCreated"] = false,
            },
            ["machineChanges"] = "none",
        };
        if (probe != null)
            payload["probe"] = new Dictionary<string, object?>
            {
                ["status"] = probe.StatusCode,
                ["driverInstalled"] = probe.DriverInstalled,
                ["signatureStatus"] = probe.SignatureStatus.ToString(),
                ["elevated"] = probe.Elevated,
            };
        return new PocOutcome { ExitCode = exit, Payload = payload };
    }

    private static int ConnectedXInputCount()
    {
        int connected = 0;
        foreach (Dictionary<string, object?> slot in HostFacts.XInputSlots())
            if (slot.TryGetValue("connected", out object? c) && c is true) connected++;
        return connected;
    }

    private static int PnpXbox360()
    {
        Dictionary<string, object?> pnp = HostFacts.PnpMatches();
        if (pnp.TryGetValue("matches", out object? m) && m is Dictionary<string, object?> matches &&
            matches.TryGetValue("xbox360_045E_028E", out object? v) && v is int count)
            return count;
        return -1;
    }

    private static Dictionary<string, object?> Observer()
    {
        Dictionary<string, object?> raw = HostFacts.RawInputEnumeration();
        return new Dictionary<string, object?>
        {
            ["xinputConnectedCount"] = ConnectedXInputCount(),
            ["xinput"] = HostFacts.XInputSlots(),
            ["pnp"] = HostFacts.PnpMatches(),
            ["rawInputCounts"] = raw.TryGetValue("counts", out object? counts) ? counts : null,
        };
    }

    private static HMGamepadState NeutralPad(HMProfile profile) =>
        ReportSanitizer.BuildGamepadState(profile, new SyntheticGamepadInput());

    private static Dictionary<string, object?> ControllerInfo(string kind, HMController controller) => new()
    {
        ["kind"] = kind,
        ["identityKey"] = controller.IdentityKey,
        ["transportIndex"] = controller.TransportIndex,
        ["backend"] = controller.Backend.ToString(),
    };

    // ── hold: keep devices alive so an independent observer/screenshot can see them ──

    public static PocOutcome RunHold(string[] args)
    {
        Gate gate = Prepare(args, "hold");
        if (gate.Refusal != null) return gate.Refusal;

        int seconds = ArgInt(args, "--seconds", 30, 1, 900);
        int pads = ArgInt(args, "--pads", 1, 0, 8);
        bool withKeyboard = !HasFlag(args, "--no-keyboard");
        bool withMouse = !HasFlag(args, "--no-mouse");
        string? readyFile = ArgValue(args, "--ready-file");

        var run = new PocRun();
        var controllers = new List<KeyValuePair<string, HMController>>();
        HMContext? ctx = null;
        var baseline = Observer();
        var createdInfo = new List<Dictionary<string, object?>>();
        var during = new Dictionary<string, object?>();
        var after = new Dictionary<string, object?>();
        try
        {
            ctx = new HMContext(HMBackend.Umdf2);
            ctx.LoadDefaultProfiles();
            HMProfile padProfile = ctx.GetProfile(FixtureGamepad) ?? throw new InvalidOperationException("pad profile missing");
            HMProfile kbdProfile = ctx.GetProfile(FixtureKeyboard) ?? throw new InvalidOperationException("keyboard profile missing");
            HMProfile mouseProfile = ctx.GetProfile(FixtureMouse) ?? throw new InvalidOperationException("mouse profile missing");

            for (int i = 0; i < pads; i++)
            {
                string key = i == 0 ? TestFixture.GamepadIdentityKey : TestFixture.GamepadIdentityKey + "-" + (i + 1).ToString(CultureInfo.InvariantCulture);
                HMController c = ctx.CreateController(padProfile, key, HMBackend.Umdf2);
                controllers.Add(new KeyValuePair<string, HMController>("pad", c));
                createdInfo.Add(ControllerInfo("pad", c));
            }
            if (withKeyboard)
            {
                HMController c = ctx.CreateController(kbdProfile, TestFixture.KeyboardIdentityKey, HMBackend.Umdf2);
                controllers.Add(new KeyValuePair<string, HMController>("keyboard", c));
                createdInfo.Add(ControllerInfo("keyboard", c));
            }
            if (withMouse)
            {
                HMController c = ctx.CreateController(mouseProfile, TestFixture.MouseIdentityKey, HMBackend.Umdf2);
                controllers.Add(new KeyValuePair<string, HMController>("mouse", c));
                createdInfo.Add(ControllerInfo("mouse", c));
            }
            run.Step("hold.created", () => { if (controllers.Count == 0) throw new InvalidOperationException("no controllers created"); },
                "created=" + controllers.Count.ToString(CultureInfo.InvariantCulture) + "; identityKeys=" + string.Join(",", TestFixture.GamepadIdentityKey, TestFixture.KeyboardIdentityKey, TestFixture.MouseIdentityKey));

            foreach (KeyValuePair<string, HMController> item in controllers)
            {
                if (item.Key == "pad") item.Value.SubmitState(NeutralPad(padProfile));
                else if (item.Key == "keyboard") item.Value.SubmitKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>());
                else item.Value.SubmitMouse(ReportSanitizer.NormalizeMouse(new SyntheticMouseInput()));
            }
            Thread.Sleep(900);
            during = Observer();
            if (!string.IsNullOrWhiteSpace(readyFile))
            {
                var ready = new Dictionary<string, object?>
                {
                    ["ready"] = true,
                    ["mode"] = "hold",
                    ["pid"] = Environment.ProcessId,
                    ["seconds"] = seconds,
                    ["controllers"] = createdInfo,
                    ["observer"] = during,
                };
                try { File.WriteAllText(readyFile, JsonSerializer.Serialize(ready, Program.JsonOptions)); } catch { }
            }
            Thread.Sleep(seconds * 1000);
        }
        catch (Exception ex)
        {
            run.Fail("hold.exception", ex);
        }
        finally
        {
            foreach (KeyValuePair<string, HMController> item in controllers)
            {
                try { item.Value.Dispose(); } catch { }
            }
            try { ctx?.Dispose(); } catch { }
        }
        Thread.Sleep(700);
        after = Observer();

        bool pass = run.Failed == 0;
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "hold",
            ["status"] = pass ? "PASS" : "FAIL",
            ["exitCode"] = pass ? 0 : 5,
            ["fixture"] = TestFixture.Kind,
            ["seconds"] = seconds,
            ["controllers"] = createdInfo,
            ["steps"] = run.Steps,
            ["observer"] = new Dictionary<string, object?>
            {
                ["baseline"] = baseline,
                ["during"] = during,
                ["afterDispose"] = after,
            },
            ["rawReportOrDescriptorSubmitted"] = false,
            ["keyCodesOrCoordinatesLogged"] = false,
        };
        return new PocOutcome { ExitCode = pass ? 0 : 5, Payload = payload };
    }

    // ── capacity: create N pads, watch the XInput 4-index ceiling, clean up ──

    public static PocOutcome RunCapacity(string[] args)
    {
        Gate gate = Prepare(args, "capacity");
        if (gate.Refusal != null) return gate.Refusal;

        int pads = ArgInt(args, "--pads", 5, 1, 8);
        var run = new PocRun();
        var records = new List<Dictionary<string, object?>>();
        var controllers = new List<HMController>();
        HMContext? ctx = null;
        var baseline = Observer();
        int created = 0;
        try
        {
            ctx = new HMContext(HMBackend.Umdf2);
            ctx.LoadDefaultProfiles();
            HMProfile padProfile = ctx.GetProfile(FixtureGamepad) ?? throw new InvalidOperationException("pad profile missing");
            for (int i = 0; i < pads; i++)
            {
                string key = i == 0 ? TestFixture.GamepadIdentityKey : TestFixture.GamepadIdentityKey + "-" + (i + 1).ToString(CultureInfo.InvariantCulture);
                try
                {
                    HMController c = ctx.CreateController(padProfile, key, HMBackend.Umdf2);
                    controllers.Add(c);
                    created++;
                    Thread.Sleep(350);
                    records.Add(new Dictionary<string, object?>
                    {
                        ["attempt"] = i + 1,
                        ["created"] = true,
                        ["identityKey"] = c.IdentityKey,
                        ["transportIndex"] = c.TransportIndex,
                        ["backend"] = c.Backend.ToString(),
                        ["xinputConnectedCount"] = ConnectedXInputCount(),
                        ["pnpXbox360"] = PnpXbox360(),
                    });
                }
                catch (Exception ex)
                {
                    records.Add(new Dictionary<string, object?>
                    {
                        ["attempt"] = i + 1,
                        ["created"] = false,
                        ["exceptionType"] = ex.GetType().Name,
                        ["exceptionCode"] = ex is HMDriverStatusException dse ? dse.StatusCode : null,
                        ["resource"] = ex is HMResourceInUseException riu ? riu.Resource : null,
                        ["message"] = (ex.Message ?? "").Length > 160 ? (ex.Message ?? "").Substring(0, 160) : ex.Message,
                    });
                }
            }
            run.Step("capacity.pads_created", () =>
            {
                int expectedMin = Math.Min(4, pads);
                if (created < expectedMin)
                    throw new InvalidOperationException("only " + created.ToString(CultureInfo.InvariantCulture) + " of " + expectedMin.ToString(CultureInfo.InvariantCulture) + " pads were created");
            }, "requested=" + pads.ToString(CultureInfo.InvariantCulture) + "; created=" + created.ToString(CultureInfo.InvariantCulture));
            Thread.Sleep(500);
        }
        catch (Exception ex)
        {
            run.Fail("capacity.exception", ex);
        }
        finally
        {
            foreach (HMController c in controllers) { try { c.Dispose(); } catch { } }
            try { ctx?.Dispose(); } catch { }
        }
        Thread.Sleep(800);
        var after = Observer();
        run.Step("capacity.cleaned_up", () =>
        {
            int connectedAfter = ConnectedXInputCount();
            int baselineXbox = -1;
            if (baseline.TryGetValue("pnp", out object? bp) && bp is Dictionary<string, object?> bpm &&
                bpm.TryGetValue("matches", out object? bm) && bm is Dictionary<string, object?> bmm &&
                bmm.TryGetValue("xbox360_045E_028E", out object? bx) && bx is int bxi)
                baselineXbox = bxi;
            if (connectedAfter != 0) throw new InvalidOperationException("XInput still connected after dispose: " + connectedAfter.ToString(CultureInfo.InvariantCulture));
            if (baselineXbox >= 0 && PnpXbox360() != baselineXbox)
                throw new InvalidOperationException("PnP xbox360 matches not back to baseline: " + PnpXbox360().ToString(CultureInfo.InvariantCulture) + " vs " + baselineXbox.ToString(CultureInfo.InvariantCulture));
        }, "after dispose: XInput connected 0 and PnP xbox360 matches back to baseline");

        bool pass = run.Failed == 0;
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "capacity",
            ["status"] = pass ? "PASS" : "FAIL",
            ["exitCode"] = pass ? 0 : 5,
            ["fixture"] = TestFixture.Kind,
            ["requestedPads"] = pads,
            ["createdPads"] = created,
            ["records"] = records,
            ["steps"] = run.Steps,
            ["observer"] = new Dictionary<string, object?> { ["baseline"] = baseline, ["afterDispose"] = after },
        };
        return new PocOutcome { ExitCode = pass ? 0 : 5, Payload = payload };
    }

    // ── stress: HM08-style repeated taps/scroll/relative moves, synthetic expected count ──

    public static PocOutcome RunStress(string[] args)
    {
        Gate gate = Prepare(args, "stress");
        if (gate.Refusal != null) return gate.Refusal;

        int iterations = ArgInt(args, "--iterations", 100, 1, 500);
        int delayMs = ArgInt(args, "--delay-ms", 30, 0, 500);
        var run = new PocRun();
        var baseline = Observer();
        Dictionary<string, object?> during = new();
        Dictionary<string, object?> after = new();
        HMContext? ctx = null;
        HMController? pad = null, kbd = null, mouse = null;
        long submitted = 0, failed = 0, expected = 0;
        try
        {
            ctx = new HMContext(HMBackend.Umdf2);
            ctx.LoadDefaultProfiles();
            HMProfile padProfile = ctx.GetProfile(FixtureGamepad) ?? throw new InvalidOperationException("pad profile missing");
            HMProfile kbdProfile = ctx.GetProfile(FixtureKeyboard) ?? throw new InvalidOperationException("keyboard profile missing");
            HMProfile mouseProfile = ctx.GetProfile(FixtureMouse) ?? throw new InvalidOperationException("mouse profile missing");
            pad = ctx.CreateController(padProfile, TestFixture.GamepadIdentityKey, HMBackend.Umdf2);
            kbd = ctx.CreateController(kbdProfile, TestFixture.KeyboardIdentityKey, HMBackend.Umdf2);
            mouse = ctx.CreateController(mouseProfile, TestFixture.MouseIdentityKey, HMBackend.Umdf2);
            Thread.Sleep(500);

            HMGamepadState neutralPad = NeutralPad(padProfile);
            HMGamepadState aDown = ReportSanitizer.BuildGamepadState(padProfile, new SyntheticGamepadInput { Buttons = HMButton.A });
            HMMouseState neutralMouse = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput());
            HMMouseState leftDown = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput { Buttons = HMMouseButtons.Left });
            HMMouseState wheelPlus = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput { Wheel = 1 });
            HMMouseState wheelMinus = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput { Wheel = -1 });
            HMMouseState movePlus = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput { X = 17, Y = -9 });
            HMMouseState moveMinus = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput { X = -17, Y = 9 });
            HMKey[] oneKey = { HMKey.A };

            void Do(Action action)
            {
                expected++;
                try { action(); submitted++; }
                catch { failed++; }
            }

            for (int i = 0; i < iterations; i++)
            {
                Do(() => pad.SubmitState(aDown));
                Do(() => pad.SubmitState(neutralPad));
                Do(() => kbd.SubmitKeyboard(HMKeyModifiers.None, oneKey));
                Do(() => kbd.SubmitKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>()));
                Do(() => mouse.SubmitMouse(leftDown));
                Do(() => mouse.SubmitMouse(neutralMouse));
                Do(() => mouse.SubmitMouse(wheelPlus));
                Do(() => mouse.SubmitMouse(wheelMinus));
                Do(() => mouse.SubmitMouse(movePlus));
                Do(() => mouse.SubmitMouse(moveMinus));
                Do(() => mouse.SubmitMouse(neutralMouse));
                if (delayMs > 0) Thread.Sleep(delayMs);
            }
            during = Observer();
            run.Step("stress.submits", () =>
            {
                if (failed != 0 || submitted != expected)
                    throw new InvalidOperationException("submitted=" + submitted.ToString(CultureInfo.InvariantCulture) + " expected=" + expected.ToString(CultureInfo.InvariantCulture) + " failed=" + failed.ToString(CultureInfo.InvariantCulture));
            }, "iterations=" + iterations.ToString(CultureInfo.InvariantCulture) + "; submits=" + submitted.ToString(CultureInfo.InvariantCulture) + "; failed=0");

            run.Step("stress.neutral_final", () =>
            {
                pad.SubmitState(neutralPad);
                kbd.SubmitKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>());
                mouse.SubmitMouse(neutralMouse);
                Thread.Sleep(80);
            }, "neutral gamepad/keyboard/mouse after the stress loop");
        }
        catch (Exception ex)
        {
            run.Fail("stress.exception", ex);
        }
        finally
        {
            try { pad?.Dispose(); } catch { }
            try { kbd?.Dispose(); } catch { }
            try { mouse?.Dispose(); } catch { }
            try { ctx?.Dispose(); } catch { }
        }
        Thread.Sleep(700);
        after = Observer();
        bool pass = run.Failed == 0;
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "stress",
            ["status"] = pass ? "PASS" : "FAIL",
            ["exitCode"] = pass ? 0 : 5,
            ["fixture"] = TestFixture.Kind,
            ["iterations"] = iterations,
            ["expectedSubmits"] = expected,
            ["submitted"] = submitted,
            ["submitFailures"] = failed,
            ["steps"] = run.Steps,
            ["observer"] = new Dictionary<string, object?>
            {
                ["baseline"] = baseline,
                ["during"] = during,
                ["afterDispose"] = after,
            },
            ["rawReportOrDescriptorSubmitted"] = false,
            ["keyCodesOrCoordinatesLogged"] = false,
        };
        return new PocOutcome { ExitCode = pass ? 0 : 5, Payload = payload };
    }

    // ── cycle: repeated create/neutral/dispose of the same identity key ──

    public static PocOutcome RunCycle(string[] args)
    {
        Gate gate = Prepare(args, "cycle");
        if (gate.Refusal != null) return gate.Refusal;

        int cycles = ArgInt(args, "--cycles", 50, 1, 200);
        string profileChoice = (ArgValue(args, "--profile") ?? "pad").Trim().ToLowerInvariant();
        var run = new PocRun();
        var baseline = Observer();
        var pnpSamples = new List<Dictionary<string, object?>>();
        HMContext? ctx = null;
        int completed = 0, failures = 0;
        bool identityStable = true;
        long started = Environment.TickCount64;
        Dictionary<string, object?> after = new();
        try
        {
            ctx = new HMContext(HMBackend.Umdf2);
            ctx.LoadDefaultProfiles();
            string profileId = profileChoice switch
            {
                "keyboard" or "kbd" => FixtureKeyboard,
                "mouse" => FixtureMouse,
                _ => FixtureGamepad,
            };
            string identity = profileChoice switch
            {
                "keyboard" or "kbd" => TestFixture.KeyboardIdentityKey,
                "mouse" => TestFixture.MouseIdentityKey,
                _ => TestFixture.GamepadIdentityKey,
            };
            HMProfile profile = ctx.GetProfile(profileId) ?? throw new InvalidOperationException("profile missing: " + profileId);
            for (int i = 0; i < cycles; i++)
            {
                HMController? c = null;
                try
                {
                    c = ctx.CreateController(profile, identity, HMBackend.Umdf2);
                    if (c.Backend != HMBackend.Umdf2 || c.IdentityKey != identity) identityStable = false;
                    if (profileChoice == "keyboard" || profileChoice == "kbd")
                        c.SubmitKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>());
                    else if (profileChoice == "mouse")
                        c.SubmitMouse(ReportSanitizer.NormalizeMouse(new SyntheticMouseInput()));
                    else
                        c.SubmitState(NeutralPad(profile));
                    completed++;
                }
                catch
                {
                    failures++;
                }
                finally
                {
                    try { c?.Dispose(); } catch { }
                }
                if ((i + 1) % 10 == 0 || i + 1 == cycles)
                {
                    Thread.Sleep(250);
                    pnpSamples.Add(new Dictionary<string, object?>
                    {
                        ["cycle"] = i + 1,
                        ["pnpXbox360"] = PnpXbox360(),
                        ["xinputConnectedCount"] = ConnectedXInputCount(),
                    });
                }
            }
            run.Step("cycle.completed", () =>
            {
                if (failures != 0 || completed != cycles || !identityStable)
                    throw new InvalidOperationException("completed=" + completed.ToString(CultureInfo.InvariantCulture) + "/" + cycles.ToString(CultureInfo.InvariantCulture) + " failures=" + failures.ToString(CultureInfo.InvariantCulture) + " identityStable=" + identityStable);
            }, "create/neutral/dispose cycles=" + cycles.ToString(CultureInfo.InvariantCulture) + "; profile=" + profileId + "; identityStable=" + identityStable);
        }
        catch (Exception ex)
        {
            run.Fail("cycle.exception", ex);
        }
        finally
        {
            try { ctx?.Dispose(); } catch { }
        }
        Thread.Sleep(700);
        after = Observer();
        run.Step("cycle.clean_after", () =>
        {
            if (ConnectedXInputCount() != 0) throw new InvalidOperationException("XInput still connected after cycles");
            int baselineXbox = -1;
            if (baseline.TryGetValue("pnp", out object? bp) && bp is Dictionary<string, object?> bpm &&
                bpm.TryGetValue("matches", out object? bm) && bm is Dictionary<string, object?> bmm &&
                bmm.TryGetValue("xbox360_045E_028E", out object? bx) && bx is int bxi)
                baselineXbox = bxi;
            if (baselineXbox >= 0 && PnpXbox360() != baselineXbox)
                throw new InvalidOperationException("PnP xbox360 matches not back to baseline");
        }, "no leftover XInput connection or PnP device after the cycles");

        bool pass = run.Failed == 0;
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "cycle",
            ["status"] = pass ? "PASS" : "FAIL",
            ["exitCode"] = pass ? 0 : 5,
            ["fixture"] = TestFixture.Kind,
            ["cyclesRequested"] = cycles,
            ["cyclesCompleted"] = completed,
            ["failures"] = failures,
            ["identityStable"] = identityStable,
            ["durationMs"] = Environment.TickCount64 - started,
            ["pnpSamples"] = pnpSamples,
            ["steps"] = run.Steps,
            ["observer"] = new Dictionary<string, object?> { ["baseline"] = baseline, ["afterDispose"] = after },
        };
        return new PocOutcome { ExitCode = pass ? 0 : 5, Payload = payload };
    }
}
