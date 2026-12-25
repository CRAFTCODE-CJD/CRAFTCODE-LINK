using System;
using System.Collections.Generic;
using System.Threading;
using HIDMaestro;

namespace CraftCodeLink.HIDMaestroPoc;

internal sealed class PocOutcome
{
    public int ExitCode { get; set; }
    public Dictionary<string, object?> Payload { get; set; } = new();
}

internal sealed class PocRun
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
            Failed++;
            Steps.Add(new Dictionary<string, object?>
            {
                ["name"] = name,
                ["status"] = "FAIL",
                ["detail"] = (detail.Length > 0 ? detail + "; " : "") + ex.GetType().Name + ": " + SafeMessage(ex),
            });
        }
    }

    public void Info(string name, string detail)
    {
        Steps.Add(new Dictionary<string, object?> { ["name"] = name, ["status"] = "INFO", ["detail"] = detail });
    }

    public void Fail(string name, Exception ex)
    {
        Failed++;
        Steps.Add(new Dictionary<string, object?>
        {
            ["name"] = name,
            ["status"] = "FAIL",
            ["detail"] = ex.GetType().Name + ": " + SafeMessage(ex),
        });
    }

    private static string SafeMessage(Exception ex)
    {
        string text = ex.Message ?? "";
        text = text.Replace('\r', ' ').Replace('\n', ' ');
        return text.Length > 200 ? text.Substring(0, 200) + "..." : text;
    }
}

/// <summary>
/// Disposable-VM POC (HM01/HM04/HM05-style API proof). Refuses before creating
/// an <see cref="HMContext"/> unless both approval gates are set, the read-only
/// probe says READY on x64 UMDF2, the driver is installed and trusted, and the
/// process is elevated. Only synthetic test-fixture input is submitted; no raw
/// reports, descriptors, key codes or coordinates are sent or logged.
/// </summary>
internal static class PocScenario
{
    private const string FixtureGamepad = "xbox-360-wired";
    private const string FixtureKeyboard = "keychron-q6";
    private const string FixtureMouse = "logitech-g502-hero";

    public static PocOutcome Run(string[] args)
    {
        PocApproval approval = PocGate.CheckApproval(args);
        if (!approval.Approved)
            return Refuse("NOT_APPROVED", "vm-poc-gate", approval.Detail, approval);

        HMProbeResult info;
        try
        {
            info = HMReadOnlyProbe.GetInfo();
        }
        catch (Exception ex)
        {
            return Refuse("PROBE_FAILED", "probe", ex.GetType().Name, approval);
        }

        if (!info.DriverInstalled || info.Status == HMDriverStatus.NeedsInstall)
            return Refuse("NEEDS_INSTALL", "probe", "The HIDMaestro UMDF2 driver package is not installed on this machine.", approval, info);
        if (info.Status == HMDriverStatus.Incompatible || info.Backend != HMBackend.Umdf2 || !info.HasUmdf2Driver ||
            info.HasUsbipTransport || !string.Equals(info.Architecture, "X64", StringComparison.Ordinal))
            return Refuse("INCOMPATIBLE", "probe", "Runtime-only POC supports the x64 UMDF2 backend only.", approval, info);
        if (info.Status == HMDriverStatus.DriverSignatureInvalid || info.SignatureStatus != HMSignatureStatus.Trusted)
            return Refuse("DRIVER_SIGNATURE_INVALID", "probe", "The installed driver catalog is not trusted by Windows.", approval, info);
        if (info.Status != HMDriverStatus.Ready)
            return Refuse(info.StatusCode, "probe", "The HIDMaestro driver is not ready.", approval, info);
        if (!info.Elevated)
            return Refuse("NOT_ELEVATED", "elevation", "Creating a virtual HID device in the VM requires an elevated process.", approval, info);

        return RunApprovedVmScenario(info, approval);
    }

    private static PocOutcome Refuse(string statusCode, string stage, string detail, PocApproval approval, HMProbeResult? probe = null)
    {
        int exit = statusCode switch
        {
            "NOT_APPROVED" => 2,
            "NEEDS_INSTALL" or "INCOMPATIBLE" or "DRIVER_SIGNATURE_INVALID" or "PROBE_FAILED" => 3,
            "NOT_ELEVATED" => 4,
            _ => 3,
        };
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "poc",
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
        {
            payload["probe"] = new Dictionary<string, object?>
            {
                ["status"] = probe.StatusCode,
                ["driverInstalled"] = probe.DriverInstalled,
                ["signatureStatus"] = probe.SignatureStatus.ToString(),
                ["elevated"] = probe.Elevated,
                ["backend"] = probe.Backend.ToString(),
            };
        }
        return new PocOutcome { ExitCode = exit, Payload = payload };
    }

    private static PocOutcome RunApprovedVmScenario(HMProbeResult info, PocApproval approval)
    {
        var run = new PocRun();
        Dictionary<string, object?>? observerBaseline = null;
        Dictionary<string, object?>? observerDuring = null;
        Dictionary<string, object?>? observerAfter = null;
        HMContext? ctx = null;
        HMController? pad = null;
        HMController? kbd = null;
        HMController? mouse = null;
        bool contextCreated = false;
        bool deviceCreateAttempted = false;

        try
        {
            observerBaseline = ObserveSummary();

            ctx = new HMContext(HMBackend.Umdf2);
            contextCreated = true;
            run.Step("context.runtime_only_default",
                () =>
                {
                    if (!ctx.IsRuntimeOnly || ctx.Mode != HMRuntimeMode.RuntimeOnly || ctx.Backend != HMBackend.Umdf2)
                        throw new InvalidOperationException("context is not opening in runtime-only UMDF2 mode");
                },
                "HMContext(HMBackend.Umdf2) defaults to RuntimeOnly; no prewarm, staging, claim or service change");

            run.Step("profiles.load_allowlist_only",
                () =>
                {
                    int loaded = ctx.LoadDefaultProfiles();
                    var ids = new List<string>();
                    foreach (HMProfile p in ctx.AllProfiles) ids.Add(p.Id);
                    ids.Sort(StringComparer.Ordinal);
                    string joined = string.Join(",", ids);
                    if (loaded != 3 || joined != "keychron-q6,logitech-g502-hero,xbox-360-wired")
                        throw new InvalidOperationException("unexpected loaded profiles: " + joined);
                },
                "LoadDefaultProfiles() loads exactly the three allowlisted profiles");

            HMProfile? padProfile = ctx.GetProfile(HMProfileAllowlist.Xbox360Wired);
            HMProfile? kbdProfile = ctx.GetProfile(HMProfileAllowlist.Keyboard);
            HMProfile? mouseProfile = ctx.GetProfile(HMProfileAllowlist.RelativeMouse);
            run.Step("profiles.lookup_pad_keyboard_mouse",
                () =>
                {
                    if (padProfile == null || kbdProfile == null || mouseProfile == null)
                        throw new InvalidOperationException("allowlisted profile missing");
                },
                FixtureGamepad + ", " + FixtureKeyboard + ", " + FixtureMouse);

            run.Step("resolve_backend.umdf2",
                () =>
                {
                    if (ctx.ResolveBackend(padProfile!, HMBackend.Umdf2) != HMBackend.Umdf2 ||
                        ctx.ResolveBackend(kbdProfile!, HMBackend.Umdf2) != HMBackend.Umdf2 ||
                        ctx.ResolveBackend(mouseProfile!, HMBackend.Umdf2) != HMBackend.Umdf2)
                        throw new InvalidOperationException("ResolveBackend did not return Umdf2");
                },
                "ResolveBackend(profile, HMBackend.Umdf2) == Umdf2 for all three");

            if (padProfile == null || kbdProfile == null || mouseProfile == null)
                throw new InvalidOperationException("allowlisted profile missing");

            deviceCreateAttempted = true;
            pad = ctx.CreateController(padProfile, TestFixture.GamepadIdentityKey, HMBackend.Umdf2);
            run.Step("create.pad",
                () =>
                {
                    if (pad.Backend != HMBackend.Umdf2 || pad.IdentityKey != TestFixture.GamepadIdentityKey)
                        throw new InvalidOperationException("pad backend/identity mismatch");
                },
                "backend=" + pad.Backend + "; identityKey=" + pad.IdentityKey + "; transportIndex=" + pad.TransportIndex);

            kbd = ctx.CreateController(kbdProfile, TestFixture.KeyboardIdentityKey, HMBackend.Umdf2);
            run.Step("create.keyboard",
                () =>
                {
                    if (kbd.Backend != HMBackend.Umdf2 || kbd.IdentityKey != TestFixture.KeyboardIdentityKey)
                        throw new InvalidOperationException("keyboard backend/identity mismatch");
                },
                "backend=" + kbd.Backend + "; identityKey=" + kbd.IdentityKey + "; transportIndex=" + kbd.TransportIndex);

            mouse = ctx.CreateController(mouseProfile, TestFixture.MouseIdentityKey, HMBackend.Umdf2);
            run.Step("create.mouse",
                () =>
                {
                    if (mouse.Backend != HMBackend.Umdf2 || mouse.IdentityKey != TestFixture.MouseIdentityKey)
                        throw new InvalidOperationException("mouse backend/identity mismatch");
                },
                "backend=" + mouse.Backend + "; identityKey=" + mouse.IdentityKey + "; transportIndex=" + mouse.TransportIndex);

            Thread.Sleep(700); // synthetic settle before the read-only observation
            observerDuring = ObserveSummary();

            RunGamepadSteps(pad, padProfile, run);
            RunKeyboardSteps(kbd, run);
            RunMouseSteps(mouse, run);

            run.Step("neutral.repeat_idempotent",
                () =>
                {
                    // Second and third neutral: nothing held, zero delta/scroll.
                    HMGamepadState g = ReportSanitizer.BuildGamepadState(padProfile, new SyntheticGamepadInput());
                    pad.SubmitState(g);
                    pad.SubmitState(g);
                    kbd.SubmitKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>());
                    kbd.SubmitKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>());
                    HMMouseState m = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput());
                    mouse.SubmitMouse(m);
                    mouse.SubmitMouse(m);
                    Thread.Sleep(60);
                },
                "repeated neutral for gamepad/keyboard/mouse: no held input, zero motion/scroll");

            run.Step("identity.unchanged_after_neutral",
                () =>
                {
                    if (pad.IdentityKey != TestFixture.GamepadIdentityKey || kbd.IdentityKey != TestFixture.KeyboardIdentityKey ||
                        mouse.IdentityKey != TestFixture.MouseIdentityKey)
                        throw new InvalidOperationException("identityKey changed");
                    if (pad.Backend != HMBackend.Umdf2 || kbd.Backend != HMBackend.Umdf2 || mouse.Backend != HMBackend.Umdf2)
                        throw new InvalidOperationException("backend changed");
                },
                "IdentityKey and Backend unchanged after all neutral submits");

            run.Step("controllers.dispose",
                () =>
                {
                    pad.Dispose();
                    pad = null;
                    kbd.Dispose();
                    kbd = null;
                    mouse.Dispose();
                    mouse = null;
                },
                "Dispose the gamepad, keyboard and mouse controllers (own devices only)");

            run.Step("identity.reissue_same_key",
                () =>
                {
                    HMController pad2 = ctx.CreateController(padProfile, TestFixture.GamepadIdentityKey, HMBackend.Umdf2);
                    try
                    {
                        if (pad2.Backend != HMBackend.Umdf2 || pad2.IdentityKey != TestFixture.GamepadIdentityKey)
                            throw new InvalidOperationException("reissued controller backend/identity mismatch");
                        HMGamepadState neutral = ReportSanitizer.BuildGamepadState(padProfile, new SyntheticGamepadInput());
                        pad2.SubmitState(neutral);
                        Thread.Sleep(80);
                        pad2.SubmitState(neutral);
                    }
                    finally
                    {
                        pad2.Dispose();
                    }
                },
                "dispose then create again with the same identityKey: same key and backend; neutral accepted");

            run.Step("context.dispose",
                () =>
                {
                    ctx.Dispose();
                    ctx = null;
                },
                "HMContext.Dispose after all own controllers were released");

            Thread.Sleep(700); // synthetic settle before the read-only observation
            observerAfter = ObserveSummary();
        }
        catch (Exception ex)
        {
            run.Failed++;
            run.Steps.Add(new Dictionary<string, object?>
            {
                ["name"] = "scenario.exception",
                ["status"] = "FAIL",
                ["detail"] = ex.GetType().Name + ": " + (ex.Message ?? ""),
            });
        }
        finally
        {
            try { pad?.Dispose(); } catch { }
            try { kbd?.Dispose(); } catch { }
            try { mouse?.Dispose(); } catch { }
            try { ctx?.Dispose(); } catch { }
        }

        bool pass = run.Failed == 0;
        var payload = new Dictionary<string, object?>
        {
            ["mode"] = "poc",
            ["status"] = pass ? "PASS" : "FAIL",
            ["fixture"] = TestFixture.Kind,
            ["consent"] = "operator approved disposable VM via --vm-poc-approved and HM_POC_VM=1",
            ["exitCode"] = pass ? 0 : 5,
            ["gates"] = new Dictionary<string, object?>
            {
                ["vmPocApprovedFlag"] = approval.FlagPresent,
                ["hmPocVmEnv"] = approval.EnvPresent,
                ["probeChecked"] = true,
                ["probeStatus"] = info.StatusCode,
                ["probing"] = "HMReadOnlyProbe.GetInfo()",
                ["hmContextCreated"] = contextCreated,
                ["deviceCreationAttempted"] = deviceCreateAttempted,
            },
            ["profileIds"] = new[] { FixtureGamepad, FixtureKeyboard, FixtureMouse },
            ["syntheticSequences"] = "A/B/X/Y, shoulders, sticks/triggers extrema/center, d-pad 8 ways + None, short press/release, keyboard keys/modifiers, mouse 5 buttons/wheel/pan/deltas, neutral, repeated neutral",
            ["rawReportOrDescriptorSubmitted"] = false,
            ["keyCodesOrCoordinatesLogged"] = false,
            ["steps"] = run.Steps,
            ["summary"] = new Dictionary<string, object?>
            {
                ["passed"] = run.Steps.FindAll(s => (string?)s["status"] == "PASS").Count,
                ["failed"] = run.Steps.FindAll(s => (string?)s["status"] == "FAIL").Count,
                ["info"] = run.Steps.FindAll(s => (string?)s["status"] == "INFO").Count,
            },
            ["observer"] = new Dictionary<string, object?>
            {
                ["baseline"] = observerBaseline,
                ["during"] = observerDuring,
                ["afterDispose"] = observerAfter,
            },
        };
        return new PocOutcome { ExitCode = pass ? 0 : 5, Payload = payload };
    }

    private static Dictionary<string, object?> ObserveSummary()
    {
        List<Dictionary<string, object?>> xinput = HostFacts.XInputSlots();
        int connected = 0;
        foreach (Dictionary<string, object?> slot in xinput)
            if (slot.TryGetValue("connected", out object? c) && c is true) connected++;
        Dictionary<string, object?> raw = HostFacts.RawInputEnumeration();
        Dictionary<string, object?> pnp = HostFacts.PnpMatches();
        return new Dictionary<string, object?>
        {
            ["xinputConnectedCount"] = connected,
            ["xinput"] = xinput,
            ["pnp"] = pnp,
            ["rawInputCounts"] = raw.TryGetValue("counts", out object? counts) ? counts : null,
        };
    }

    private static void RunGamepadSteps(HMController pad, HMProfile profile, PocRun run)
    {
        void Send(SyntheticGamepadInput input, int delayMs = 40)
        {
            HMGamepadState state = ReportSanitizer.BuildGamepadState(profile, input);
            pad.SubmitState(state);
            if (delayMs > 0) Thread.Sleep(delayMs);
        }

        run.Step("pad.neutral.initial",
            () =>
            {
                HMGamepadState s = ReportSanitizer.BuildGamepadState(profile, new SyntheticGamepadInput());
                if (!ReportSanitizer.IsNeutralGamepad(profile, s)) throw new InvalidOperationException("neutral snapshot check failed");
                pad.SubmitState(s);
                Thread.Sleep(40);
            },
            "synthetic neutral: sticks centered, triggers released, no buttons, hat None");

        run.Step("pad.buttons.a_b_x_y",
            () =>
            {
                foreach (HMButton b in new[] { HMButton.A, HMButton.B, HMButton.X, HMButton.Y })
                    Send(new SyntheticGamepadInput { Buttons = b });
                Send(new SyntheticGamepadInput { Buttons = HMButton.A | HMButton.B | HMButton.X | HMButton.Y });
                Send(new SyntheticGamepadInput());
            },
            "A, B, X, Y individually and together, then release");

        run.Step("pad.shoulders",
            () =>
            {
                Send(new SyntheticGamepadInput { Buttons = HMButton.LeftBumper });
                Send(new SyntheticGamepadInput { Buttons = HMButton.RightBumper });
                Send(new SyntheticGamepadInput { Buttons = HMButton.LeftBumper | HMButton.RightBumper });
                Send(new SyntheticGamepadInput());
            },
            "left/right shoulder buttons, then release");

        run.Step("pad.sticks.extrema_center",
            () =>
            {
                Send(new SyntheticGamepadInput { LeftStickX = 0f, LeftStickY = 0f });
                Send(new SyntheticGamepadInput { LeftStickX = 1f, LeftStickY = 1f });
                Send(new SyntheticGamepadInput { LeftStickX = 0.5f, LeftStickY = 0.5f });
                Send(new SyntheticGamepadInput { RightStickX = 0f, RightStickY = 0f });
                Send(new SyntheticGamepadInput { RightStickX = 1f, RightStickY = 1f });
                Send(new SyntheticGamepadInput { RightStickX = 0.5f, RightStickY = 0.5f });
                Send(new SyntheticGamepadInput());
            },
            "left/right stick extrema and center (0.0 / 0.5 / 1.0)");

        run.Step("pad.triggers.extrema_center",
            () =>
            {
                Send(new SyntheticGamepadInput { LeftTrigger = 1f, RightTrigger = 1f });
                Send(new SyntheticGamepadInput { LeftTrigger = 0f, RightTrigger = 0f });
                Send(new SyntheticGamepadInput { LeftTrigger = 0.5f, RightTrigger = 0.5f });
                Send(new SyntheticGamepadInput());
            },
            "left/right triggers full, released, half");

        run.Step("pad.dpad.all_directions",
            () =>
            {
                foreach (HMHat hat in new[]
                         {
                             HMHat.North, HMHat.NorthEast, HMHat.East, HMHat.SouthEast,
                             HMHat.South, HMHat.SouthWest, HMHat.West, HMHat.NorthWest,
                         })
                    Send(new SyntheticGamepadInput { Hat = hat });
                Send(new SyntheticGamepadInput { Hat = HMHat.None });
            },
            "all 8 hat directions, then None");

        run.Step("pad.short_press_release",
            () =>
            {
                Send(new SyntheticGamepadInput { Buttons = HMButton.A }, delayMs: 120);
                Send(new SyntheticGamepadInput(), delayMs: 120);
            },
            "synthetic fixture timing: A held 120 ms, then released");

        run.Step("pad.neutral.final",
            () =>
            {
                HMGamepadState s = ReportSanitizer.BuildGamepadState(profile, new SyntheticGamepadInput());
                if (!ReportSanitizer.IsNeutralGamepad(profile, s)) throw new InvalidOperationException("neutral snapshot check failed");
                pad.SubmitState(s);
                Thread.Sleep(40);
            },
            "neutral snapshot");
    }

    private static void RunKeyboardSteps(HMController kbd, PocRun run)
    {
        void Send(HMKeyModifiers modifiers, HMKey[] keys, int delayMs = 40)
        {
            NormalizedKeyboard normalized = ReportSanitizer.NormalizeKeyboard(modifiers, keys);
            kbd.SubmitKeyboard(normalized.Modifiers, normalized.Keys);
            if (delayMs > 0) Thread.Sleep(delayMs);
        }

        run.Step("kbd.single_key",
            () =>
            {
                Send(HMKeyModifiers.None, new[] { HMKey.A });
                Send(HMKeyModifiers.None, Array.Empty<HMKey>());
            },
            "one synthetic key press, then release (key code not logged)");

        run.Step("kbd.modifier_and_keys",
            () =>
            {
                Send(HMKeyModifiers.LeftShift, new[] { HMKey.A, HMKey.B });
                Send(HMKeyModifiers.None, Array.Empty<HMKey>());
            },
            "shift modifier + two synthetic keys, then release");

        run.Step("kbd.modifiers_ctrl_alt",
            () =>
            {
                Send(HMKeyModifiers.LeftControl | HMKeyModifiers.LeftAlt, new[] { HMKey.A });
                Send(HMKeyModifiers.None, Array.Empty<HMKey>());
            },
            "two left modifiers + one synthetic key, then release");

        run.Step("kbd.rollover_six_keys",
            () =>
            {
                Send(HMKeyModifiers.LeftShift, new[] { HMKey.A, HMKey.B, HMKey.C, HMKey.D, HMKey.E, HMKey.F });
                Send(HMKeyModifiers.None, Array.Empty<HMKey>());
            },
            "6-key report capacity + modifier, then release");

        run.Step("kbd.neutral",
            () =>
            {
                NormalizedKeyboard k = ReportSanitizer.NormalizeKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>());
                if (!ReportSanitizer.IsNeutralKeyboard(k)) throw new InvalidOperationException("not neutral");
                kbd.SubmitKeyboard(k.Modifiers, k.Keys);
                Thread.Sleep(40);
            },
            "empty keys and no modifiers");
    }

    private static void RunMouseSteps(HMController mouse, PocRun run)
    {
        void Send(SyntheticMouseInput input, int delayMs = 40)
        {
            HMMouseState state = ReportSanitizer.NormalizeMouse(input);
            mouse.SubmitMouse(state);
            if (delayMs > 0) Thread.Sleep(delayMs);
        }

        run.Step("mouse.buttons.five",
            () =>
            {
                foreach (HMMouseButtons b in new[]
                         {
                             HMMouseButtons.Left, HMMouseButtons.Right, HMMouseButtons.Middle,
                             HMMouseButtons.Back, HMMouseButtons.Forward,
                         })
                {
                    Send(new SyntheticMouseInput { Buttons = b });
                    Send(new SyntheticMouseInput());
                }
                Send(new SyntheticMouseInput
                {
                    Buttons = HMMouseButtons.Left | HMMouseButtons.Right | HMMouseButtons.Middle | HMMouseButtons.Back | HMMouseButtons.Forward,
                });
                Send(new SyntheticMouseInput());
            },
            "five standard buttons one by one, together, then released");

        run.Step("mouse.wheel.positive_negative",
            () =>
            {
                Send(new SyntheticMouseInput { Wheel = 1 });
                Send(new SyntheticMouseInput());
                Send(new SyntheticMouseInput { Wheel = -1 });
                Send(new SyntheticMouseInput());
            },
            "wheel +1 and -1 detents, then zero");

        run.Step("mouse.pan.positive_negative",
            () =>
            {
                Send(new SyntheticMouseInput { Pan = 1 });
                Send(new SyntheticMouseInput());
                Send(new SyntheticMouseInput { Pan = -1 });
                Send(new SyntheticMouseInput());
            },
            "bounded Pan +1/-1 (logitech-g502-hero descriptor declares no AC Pan field; the SDK ignores Pan for that profile)");

        run.Step("mouse.delta.positive_negative",
            () =>
            {
                Send(new SyntheticMouseInput { X = 40, Y = 25 });
                Send(new SyntheticMouseInput());
                Send(new SyntheticMouseInput { X = -40, Y = -25 });
                Send(new SyntheticMouseInput());
                Send(new SyntheticMouseInput { X = 300, Y = -300, Wheel = 1 });
                Send(new SyntheticMouseInput());
            },
            "relative X/Y deltas of both signs (values not logged), then zero");

        run.Step("mouse.neutral",
            () =>
            {
                HMMouseState state = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput());
                if (!ReportSanitizer.IsNeutralMouse(state)) throw new InvalidOperationException("not neutral");
                mouse.SubmitMouse(state);
                Thread.Sleep(40);
            },
            "all buttons released, X/Y/Wheel/Pan zero");
    }
}
