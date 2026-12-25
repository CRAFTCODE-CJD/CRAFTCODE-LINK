using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using HIDMaestro;

namespace CraftCodeLink.HIDMaestroPoc;

internal sealed class SkipTestException : Exception
{
    public SkipTestException(string message) : base(message) { }
}

/// <summary>
/// Offline self-tests (L0): pure normalization/neutral/identity checks plus
/// runtime-only gates exercised through the real fork API without any driver,
/// device, install or machine change. When a driver happens to be READY, the
/// create-gate case is SKIPped rather than creating a device.
/// </summary>
internal static class SafetyTests
{
    private static readonly List<(string Name, string Status, string Detail)> s_results = new();

    public static int RunAll()
    {
        s_results.Clear();

        Run("allowlist_exact_ids_and_rejections", AllowlistExactIdsAndRejections);
        Run("probe_read_only_and_capabilities", ProbeReadOnlyAndCapabilities);
        Run("runtime_only_context_profiles_allowlisted", RuntimeOnlyContextProfilesAllowlisted);
        Run("runtime_only_directory_load_refused", RuntimeOnlyDirectoryLoadRefused);
        Run("runtime_only_usbip_refusals_typed", RuntimeOnlyUsbipRefusalsTyped);
        Run("runtime_only_create_without_ready_driver_typed", RuntimeOnlyCreateWithoutReadyDriverTyped);
        Run("runtime_only_install_refused_without_consent", RuntimeOnlyInstallRefusedWithoutConsent);
        Run("runtime_only_dispose_idempotent", RuntimeOnlyDisposeIdempotent);
        Run("gamepad_axis_trigger_normalization_ranges", GamepadAxisTriggerNormalizationRanges);
        Run("gamepad_hat_button_normalization", GamepadHatButtonNormalization);
        Run("gamepad_standard_axes_pure_helper", GamepadStandardAxesPureHelper);
        Run("keyboard_normalization_and_neutral", KeyboardNormalizationAndNeutral);
        Run("mouse_normalization_ranges_and_neutral", MouseNormalizationRangesAndNeutral);
        Run("neutral_snapshots_and_idempotence", NeutralSnapshotsAndIdempotence);
        Run("identity_key_normalization_stability", IdentityKeyNormalizationStability);
        Run("poc_gate_requires_flag_env_and_ready_probe", PocGateRequiresFlagEnvAndReadyProbe);

        int passed = 0, failed = 0, skipped = 0;
        foreach ((string name, string status, string detail) in s_results)
        {
            if (status == "PASS") passed++;
            else if (status == "SKIP") skipped++;
            else failed++;
            Console.WriteLine(status + " " + name + (detail.Length > 0 ? " — " + detail : ""));
        }
        Console.WriteLine($"SUMMARY passed={passed} failed={failed} skipped={skipped} total={s_results.Count}");
        return failed == 0 ? 0 : 1;
    }

    private static void Run(string name, Action body)
    {
        try
        {
            body();
            s_results.Add((name, "PASS", ""));
        }
        catch (SkipTestException ex)
        {
            s_results.Add((name, "SKIP", ex.Message));
        }
        catch (Exception ex)
        {
            s_results.Add((name, "FAIL", ex.GetType().Name + ": " + ex.Message));
        }
    }

    private static void True(bool condition, string what)
    {
        if (!condition) throw new Exception("assertion failed: " + what);
    }

    private static void Eq<T>(T expected, T actual, string what)
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
            throw new Exception($"{what}: expected {expected}, got {actual}");
    }

    private static void SeqEq<T>(IEnumerable<T> expected, IEnumerable<T> actual, string what)
    {
        T[] e = expected.ToArray();
        T[] a = actual.ToArray();
        if (e.Length != a.Length || !e.SequenceEqual(a))
            throw new Exception($"{what}: expected [{string.Join(", ", e)}], got [{string.Join(", ", a)}]");
    }

    private static TEx Throws<TEx>(Action action, string what) where TEx : Exception
    {
        try
        {
            action();
        }
        catch (TEx ex)
        {
            return ex;
        }
        catch (Exception ex)
        {
            throw new Exception($"{what}: expected {typeof(TEx).Name}, got {ex.GetType().Name}");
        }
        throw new Exception($"{what}: expected {typeof(TEx).Name}, nothing was thrown");
    }

    // ── 1. Allowlist ────────────────────────────────────────────────────

    private static void AllowlistExactIdsAndRejections()
    {
        SeqEq(new[] { "xbox-360-wired", "keychron-q6", "logitech-g502-hero" }, HMProfileAllowlist.AllowedProfileIds, "allowlist ids");
        Eq("xbox-360-wired", HMProfileAllowlist.Xbox360Wired, "gamepad const");
        Eq("keychron-q6", HMProfileAllowlist.Keyboard, "keyboard const");
        Eq("logitech-g502-hero", HMProfileAllowlist.RelativeMouse, "mouse const");
        foreach (string id in HMProfileAllowlist.AllowedProfileIds)
        {
            True(HMProfileAllowlist.IsAllowed(id), "allowed " + id);
            True(HMProfileAllowlist.IsAllowed(id.ToUpperInvariant()), "case-insensitive " + id);
        }
        string?[] rejected =
        {
            null, "", " ", "xbox-360-type2", "dualsense", "dualshock-3", "dualsense-composite",
            "switch2-pro", "switch2-pro-composite", "logitech-g29", "xbox-one-s-full", "xbox-360-wired ", "xbox",
        };
        foreach (string? bad in rejected)
            True(!HMProfileAllowlist.IsAllowed(bad), "reject " + (bad ?? "<null>"));
    }

    // ── 2. Probe (read-only) ────────────────────────────────────────────

    private static void ProbeReadOnlyAndCapabilities()
    {
        HMProbeResult info = HMReadOnlyProbe.GetInfo();
        SeqEq(HMProfileAllowlist.AllowedProfileIds, info.AllowedProfiles, "probe allowlist");
        Eq(HMBackend.Umdf2, info.Backend, "backend");
        Eq("X64", info.Architecture, "architecture");
        True(info.ArchitectureSupported, "architecture supported");
        True(info.GamepadSupported && info.KeyboardSupported && info.MouseSupported, "capabilities for allowlist");
        True(info.HasUmdf2Driver, "build carries UMDF2 driver");
        True(!info.HasUsbipTransport, "build carries no USB/IP transport");
        True(!info.HasOpenVrDriver, "build carries no OpenVR driver");
        Eq(info.Status == HMDriverStatus.NeedsInstall, info.NeedsInstall, "NeedsInstall maps to NeedsInstall status");
        True(info.StatusCode is "READY" or "NEEDS_INSTALL" or "INCOMPATIBLE" or "DRIVER_SIGNATURE_INVALID", "typed status code");
        if (info.Status == HMDriverStatus.Ready)
        {
            Eq("READY", info.StatusCode, "ready status code");
            True(info.DriverInstalled, "ready implies installed");
            Eq(HMSignatureStatus.Trusted, info.SignatureStatus, "ready implies trusted signature");
        }
        else
        {
            True(!string.IsNullOrEmpty(info.Reason), "non-ready has a safe reason");
        }
    }

    // ── 3. Runtime-only context ─────────────────────────────────────────

    private static void RuntimeOnlyContextProfilesAllowlisted()
    {
        using var ctx = new HMContext(HMBackend.Umdf2);
        True(ctx.IsRuntimeOnly, "default context is runtime-only");
        Eq(HMRuntimeMode.RuntimeOnly, ctx.Mode, "mode");
        Eq(HMBackend.Umdf2, ctx.Backend, "context backend");
        Eq(0, ctx.AllProfiles.Count, "no profiles before load");
        Eq(3, ctx.LoadDefaultProfiles(), "LoadDefaultProfiles count");
        string[] ids = ctx.AllProfiles.Select(p => p.Id).OrderBy(id => id, StringComparer.Ordinal).ToArray();
        SeqEq(new[] { "keychron-q6", "logitech-g502-hero", "xbox-360-wired" }, ids, "loaded profile ids");
        foreach (string id in HMProfileAllowlist.AllowedProfileIds)
            True(ctx.GetProfile(id) != null, "allowlisted profile present: " + id);
        foreach (string bad in new[] { "dualsense", "dualshock-3", "switch2-pro-composite", "logitech-g29", "xbox-360-type2", "xbox-one-s-full" })
            True(ctx.GetProfile(bad) == null, "non-allowlisted profile absent: " + bad);
        Eq(0, ctx.LoadDefaultProfiles(), "second LoadDefaultProfiles adds nothing");
    }

    private static void RuntimeOnlyDirectoryLoadRefused()
    {
        using var ctx = new HMContext(HMBackend.Umdf2);
        InvalidOperationException ex = Throws<InvalidOperationException>(
            () => ctx.LoadProfilesFromDirectory(Path.GetTempPath()), "LoadProfilesFromDirectory in runtime-only");
        True(ex.Message.Contains("runtime-only", StringComparison.OrdinalIgnoreCase), "reason mentions runtime-only");
    }

    private static void RuntimeOnlyUsbipRefusalsTyped()
    {
        using var ctx = new HMContext(HMBackend.Umdf2);
        ctx.LoadDefaultProfiles();
        HMProfile[] profiles =
        {
            ctx.GetProfile(HMProfileAllowlist.Xbox360Wired)!,
            ctx.GetProfile(HMProfileAllowlist.Keyboard)!,
            ctx.GetProfile(HMProfileAllowlist.RelativeMouse)!,
        };
        foreach (HMProfile profile in profiles)
        {
            Eq(HMBackend.Umdf2, ctx.ResolveBackend(profile, HMBackend.Umdf2), "ResolveBackend Umdf2 for " + profile.Id);

            HMDriverStatusException resEx = Throws<HMDriverStatusException>(
                () => ctx.ResolveBackend(profile, HMBackend.Usbip), "ResolveBackend Usbip for " + profile.Id);
            Eq(HMDriverStatus.Incompatible, resEx.Status, "ResolveBackend Usbip status " + profile.Id);
            Eq("INCOMPATIBLE", resEx.StatusCode, "ResolveBackend Usbip code " + profile.Id);

            HMDriverStatusException createEx = Throws<HMDriverStatusException>(
                () => ctx.CreateController(profile, "selftest-usbip", HMBackend.Usbip), "CreateController Usbip for " + profile.Id);
            Eq(HMDriverStatus.Incompatible, createEx.Status, "CreateController Usbip status " + profile.Id);
            Eq("INCOMPATIBLE", createEx.StatusCode, "CreateController Usbip code " + profile.Id);
        }
    }

    private static void RuntimeOnlyCreateWithoutReadyDriverTyped()
    {
        HMProbeResult info = HMReadOnlyProbe.GetInfo();
        if (info.Status == HMDriverStatus.Ready)
            throw new SkipTestException("driver is READY; selftest never creates devices — use poc in an approved disposable VM");

        using var ctx = new HMContext(HMBackend.Umdf2);
        ctx.LoadDefaultProfiles();
        HMProfile[] profiles =
        {
            ctx.GetProfile(HMProfileAllowlist.Xbox360Wired)!,
            ctx.GetProfile(HMProfileAllowlist.Keyboard)!,
            ctx.GetProfile(HMProfileAllowlist.RelativeMouse)!,
        };
        foreach (HMProfile profile in profiles)
        {
            HMDriverStatusException ex = Throws<HMDriverStatusException>(
                () => ctx.CreateController(profile, "selftest-" + profile.Id, HMBackend.Umdf2), "CreateController Umdf2 " + profile.Id);
            Eq(info.Status, ex.Status, "typed status " + profile.Id);
            Eq(info.StatusCode, ex.StatusCode, "typed status code " + profile.Id);
            Eq(HMBackend.Umdf2, ex.Backend, "typed backend " + profile.Id);
            True(ctx.LastDriverInstall == null, "no install happened");
        }
        HMDriverStatusException autoEx = Throws<HMDriverStatusException>(
            () => ctx.CreateController(profiles[0], "selftest-auto", HMBackend.Auto), "CreateController Auto");
        Eq(info.Status, autoEx.Status, "Auto create typed status");
        Eq(info.StatusCode, autoEx.StatusCode, "Auto create typed code");
    }

    private static void RuntimeOnlyInstallRefusedWithoutConsent()
    {
        using var ctx = new HMContext(HMBackend.Umdf2);
        ctx.LoadDefaultProfiles();
        Throws<HMInstallNotAllowedException>(() => ctx.InstallDriver(), "InstallDriver in runtime-only");
        Throws<HMInstallNotAllowedException>(
            () => ctx.InstallDriverExplicit(new HMInstallRequest
            {
                Backend = HMBackend.Umdf2,
                ExplicitUserConsent = true,
                ConsentReference = "selftest-no-install",
            }),
            "InstallDriverExplicit with consent in runtime-only");
        Throws<HMInstallNotAllowedException>(() => ctx.InstallDriverExplicit(new HMInstallRequest()), "InstallDriverExplicit default request");
        True(ctx.LastDriverInstall == null, "LastDriverInstall stays null");
    }

    private static void RuntimeOnlyDisposeIdempotent()
    {
        var ctx = new HMContext(HMBackend.Umdf2);
        True(ctx.IsRuntimeOnly, "runtime-only before dispose");
        ctx.Dispose();
        ctx.Dispose();
        True(ctx.LastDriverInstall == null, "no install recorded");
    }

    // ── 4. Gamepad normalization / ranges ───────────────────────────────

    private static void GamepadAxisTriggerNormalizationRanges()
    {
        (float Input, float Expected)[] sticks =
        {
            (0f, 0f), (0.25f, 0.25f), (0.5f, 0.5f), (1f, 1f), (-2f, 0f), (9f, 1f),
            (float.NaN, 0.5f), (float.PositiveInfinity, 0.5f), (float.NegativeInfinity, 0.5f),
        };
        foreach ((float input, float expected) in sticks)
            Eq(expected, ReportSanitizer.NormalizeStick(input), "stick normalization " + input);

        (float Input, float Expected)[] triggers =
        {
            (0f, 0f), (0.25f, 0.25f), (0.5f, 0.5f), (1f, 1f), (-0.1f, 0f), (5f, 1f),
            (float.NaN, 0f), (float.PositiveInfinity, 0f), (float.NegativeInfinity, 0f),
        };
        foreach ((float input, float expected) in triggers)
            Eq(expected, ReportSanitizer.NormalizeTrigger(input), "trigger normalization " + input);
    }

    private static void GamepadHatButtonNormalization()
    {
        foreach (HMHat hat in Enum.GetValues<HMHat>())
            Eq(hat, ReportSanitizer.NormalizeHat(hat), "valid hat " + hat);
        Eq(HMHat.None, ReportSanitizer.NormalizeHat((HMHat)9), "hat 9 rejected");
        Eq(HMHat.None, ReportSanitizer.NormalizeHat((HMHat)200), "hat 200 rejected");

        HMButton known = HMButton.A | HMButton.B | HMButton.X | HMButton.Y | HMButton.LeftBumper | HMButton.RightBumper |
                         HMButton.Back | HMButton.Start | HMButton.Guide | HMButton.LeftStick | HMButton.RightStick;
        Eq(known, ReportSanitizer.NormalizeGamepadButtons(known), "known buttons kept");
        Eq(HMButton.A, ReportSanitizer.NormalizeGamepadButtons(HMButton.A | (HMButton)(1u << 31)), "bit 31 dropped");
        Eq(HMButton.None, ReportSanitizer.NormalizeGamepadButtons((HMButton)(1u << 25)), "bit 25 dropped");
    }

    private static void GamepadStandardAxesPureHelper()
    {
        using var ctx = new HMContext(HMBackend.Umdf2);
        ctx.LoadDefaultProfiles();
        HMProfile? maybePad = ctx.GetProfile(HMProfileAllowlist.Xbox360Wired);
        if (maybePad == null) throw new Exception("xbox-360-wired profile not loaded");
        HMProfile pad = maybePad;
        True(pad.Sticks.Count == 2, "two simple sticks");
        True(pad.Triggers.Count == 2, "two simple triggers");
        Eq(HMAxis.X, pad.Sticks[0].XAxis, "left stick X");
        Eq(HMAxis.Y, pad.Sticks[0].YAxis, "left stick Y");
        Eq(HMAxis.Rx, pad.Sticks[1].XAxis, "right stick X");
        Eq(HMAxis.Ry, pad.Sticks[1].YAxis, "right stick Y");
        Eq(HMAxis.Vx, pad.Triggers[0].Axis, "left trigger axis");
        Eq(HMAxis.Vy, pad.Triggers[1].Axis, "right trigger axis");

        Dictionary<HMAxis, float> neutral = HMGamepadStateHelpers.StandardAxes(pad);
        Eq(6, neutral.Count, "six canonical axes");
        foreach (HMAxis stickAxis in new[] { HMAxis.X, HMAxis.Y, HMAxis.Rx, HMAxis.Ry })
            Eq(0.5f, neutral[stickAxis], "neutral stick axis " + stickAxis);
        foreach (HMAxis triggerAxis in new[] { HMAxis.Vx, HMAxis.Vy })
            Eq(0f, neutral[triggerAxis], "neutral trigger axis " + triggerAxis);

        Dictionary<HMAxis, float> custom = HMGamepadStateHelpers.StandardAxes(pad, 0f, 1f, 1f, 0f, 1f, 0f);
        Eq(0f, custom[HMAxis.X], "custom X");
        Eq(1f, custom[HMAxis.Y], "custom Y");
        Eq(1f, custom[HMAxis.Rx], "custom Rx");
        Eq(0f, custom[HMAxis.Ry], "custom Ry");
        Eq(1f, custom[HMAxis.Vx], "custom Vx");
        Eq(0f, custom[HMAxis.Vy], "custom Vy");
    }

    // ── 5. Keyboard normalization ───────────────────────────────────────

    private static void KeyboardNormalizationAndNeutral()
    {
        NormalizedKeyboard neutral = ReportSanitizer.NormalizeKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>());
        Eq(HMKeyModifiers.None, neutral.Modifiers, "neutral modifiers");
        Eq(0, neutral.Keys.Length, "neutral keys empty");
        True(ReportSanitizer.IsNeutralKeyboard(neutral), "neutral keyboard predicate");

        NormalizedKeyboard normalized = ReportSanitizer.NormalizeKeyboard(
            HMKeyModifiers.LeftShift | HMKeyModifiers.RightControl,
            new[] { HMKey.None, HMKey.A, HMKey.A, HMKey.B, HMKey.C, HMKey.D, HMKey.E, HMKey.F, HMKey.G });
        Eq(HMKeyModifiers.LeftShift | HMKeyModifiers.RightControl, normalized.Modifiers, "modifiers kept");
        SeqEq(new[] { HMKey.A, HMKey.B, HMKey.C, HMKey.D, HMKey.E, HMKey.F }, normalized.Keys, "None dropped, deduped, capped at 6, order kept");
        True(!ReportSanitizer.IsNeutralKeyboard(normalized), "non-neutral keyboard detected");

        NormalizedKeyboard allMods = ReportSanitizer.NormalizeKeyboard((HMKeyModifiers)0xFF, Array.Empty<HMKey>());
        Eq((HMKeyModifiers)0xFF, allMods.Modifiers, "all eight modifier bits kept");
    }

    // ── 6. Mouse normalization ──────────────────────────────────────────

    private static void MouseNormalizationRangesAndNeutral()
    {
        Eq(HMMouseButtons.None, ReportSanitizer.NormalizeMouseButtons(HMMouseButtons.None), "no buttons");
        foreach (HMMouseButtons b in new[]
                 {
                     HMMouseButtons.Left, HMMouseButtons.Right, HMMouseButtons.Middle,
                     HMMouseButtons.Back, HMMouseButtons.Forward,
                 })
            Eq(b, ReportSanitizer.NormalizeMouseButtons(b), "standard button " + b);

        Eq(HMMouseButtons.None, ReportSanitizer.NormalizeMouseButtons((HMMouseButtons)0x8000), "unknown high bit dropped");
        Eq(HMMouseButtons.Left | HMMouseButtons.Forward,
            ReportSanitizer.NormalizeMouseButtons(HMMouseButtons.Left | HMMouseButtons.Forward | (HMMouseButtons)0x8000),
            "known kept, unknown dropped");

        HMMouseState extreme = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput
        {
            Buttons = HMMouseButtons.Left, X = 40000, Y = -40000, Wheel = 500, Pan = -500,
        });
        Eq(HMMouseButtons.Left, extreme.Buttons, "button kept");
        Eq(ReportRanges.MouseDeltaMax, extreme.X, "X clamped max");
        Eq(ReportRanges.MouseDeltaMin, extreme.Y, "Y clamped min");
        Eq(ReportRanges.MouseWheelMax, extreme.Wheel, "Wheel clamped max");
        Eq(ReportRanges.MousePanMin, extreme.Pan, "Pan clamped min");

        HMMouseState signed = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput { X = -123, Y = 456, Wheel = -3, Pan = 2 });
        Eq(-123, signed.X, "negative X");
        Eq(456, signed.Y, "positive Y");
        Eq(-3, signed.Wheel, "negative wheel");
        Eq(2, signed.Pan, "positive pan");
        True(!ReportSanitizer.IsNeutralMouse(signed), "non-neutral mouse detected");

        HMMouseState neutral = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput());
        True(ReportSanitizer.IsNeutralMouse(neutral), "neutral mouse predicate");
        foreach (HMMouseButtons b in new[]
                 {
                     HMMouseButtons.Left, HMMouseButtons.Right, HMMouseButtons.Middle,
                     HMMouseButtons.Back, HMMouseButtons.Forward,
                 })
            True(!ReportSanitizer.IsNeutralMouse(new HMMouseState { Buttons = b }), "button makes mouse non-neutral: " + b);
        True(!ReportSanitizer.IsNeutralMouse(new HMMouseState { Wheel = 1 }), "wheel makes mouse non-neutral");
        True(!ReportSanitizer.IsNeutralMouse(new HMMouseState { X = 1 }), "delta makes mouse non-neutral");
    }

    // ── 7. Neutral snapshots & idempotence ──────────────────────────────

    private static void NeutralSnapshotsAndIdempotence()
    {
        using var ctx = new HMContext(HMBackend.Umdf2);
        ctx.LoadDefaultProfiles();
        HMProfile pad = ctx.GetProfile(HMProfileAllowlist.Xbox360Wired)!;

        HMGamepadState neutral = ReportSanitizer.BuildGamepadState(pad, new SyntheticGamepadInput());
        HMGamepadState neutralAgain = ReportSanitizer.BuildGamepadState(pad, new SyntheticGamepadInput());
        True(ReportSanitizer.IsNeutralGamepad(pad, neutral), "neutral gamepad snapshot");
        True(ReportSanitizer.GamepadEqual(neutral, neutralAgain), "second neutral snapshot identical");
        Eq(HMButton.None, neutral.Buttons, "buttons zero");
        Eq(HMHat.None, neutral.Hat, "hat None");
        True(neutral.Axes != null, "axes dictionary present");
        foreach (HMAxis stickAxis in new[] { HMAxis.X, HMAxis.Y, HMAxis.Rx, HMAxis.Ry })
            Eq(0.5f, neutral.Axes![stickAxis], "stick axis centered " + stickAxis);
        foreach (HMAxis triggerAxis in new[] { HMAxis.Vx, HMAxis.Vy })
            Eq(0f, neutral.Axes![triggerAxis], "trigger axis released " + triggerAxis);

        // Idempotent neutral: feeding the neutral values back through normalization is unchanged.
        HMGamepadState reNeutral = ReportSanitizer.BuildGamepadState(pad, new SyntheticGamepadInput
        {
            LeftStickX = neutral.Axes![HMAxis.X], LeftStickY = neutral.Axes[HMAxis.Y],
            RightStickX = neutral.Axes[HMAxis.Rx], RightStickY = neutral.Axes[HMAxis.Ry],
            LeftTrigger = neutral.Axes[HMAxis.Vx], RightTrigger = neutral.Axes[HMAxis.Vy],
        });
        True(ReportSanitizer.GamepadEqual(neutral, reNeutral), "neutral is idempotent");

        // Every individual non-neutral component is detected.
        foreach (SyntheticGamepadInput active in new[]
                 {
                     new SyntheticGamepadInput { Buttons = HMButton.A },
                     new SyntheticGamepadInput { Hat = HMHat.North },
                     new SyntheticGamepadInput { LeftStickX = 1f },
                     new SyntheticGamepadInput { LeftTrigger = 1f },
                 })
        {
            HMGamepadState s = ReportSanitizer.BuildGamepadState(pad, active);
            True(!ReportSanitizer.IsNeutralGamepad(pad, s), "active component detected");
        }

        NormalizedKeyboard k1 = ReportSanitizer.NormalizeKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>());
        NormalizedKeyboard k2 = ReportSanitizer.NormalizeKeyboard(k1.Modifiers, k1.Keys);
        Eq(k1.Modifiers, k2.Modifiers, "keyboard neutral modifiers stable");
        SeqEq(k1.Keys, k2.Keys, "keyboard neutral keys stable");
        True(ReportSanitizer.IsNeutralKeyboard(k2), "keyboard neutral repeated");

        HMMouseState m1 = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput());
        HMMouseState m2 = ReportSanitizer.NormalizeMouse(new SyntheticMouseInput
        {
            Buttons = m1.Buttons, X = m1.X, Y = m1.Y, Wheel = m1.Wheel, Pan = m1.Pan,
        });
        Eq(m1.Buttons, m2.Buttons, "mouse neutral buttons stable");
        Eq(m1.X, m2.X, "mouse neutral X stable");
        Eq(m1.Y, m2.Y, "mouse neutral Y stable");
        Eq(m1.Wheel, m2.Wheel, "mouse neutral wheel stable");
        Eq(m1.Pan, m2.Pan, "mouse neutral pan stable");
        True(ReportSanitizer.IsNeutralMouse(m2), "mouse neutral repeated");
    }

    // ── 8. IdentityKey (pure) ───────────────────────────────────────────

    private static void IdentityKeyNormalizationStability()
    {
        Eq("index:0", IdentityKeys.Normalize(null, 0), "null key defaults to index:0");
        Eq("index:3", IdentityKeys.Normalize("", 3), "empty key defaults to index:3");
        Eq("index:5", IdentityKeys.Normalize("   ", 5), "whitespace key defaults to index:5");
        Eq("link-poc-pad", IdentityKeys.Normalize("  link-poc-pad  ", 0), "named key trimmed");
        Eq("index:7", IdentityKeys.Normalize("index:7", 2), "canonical default key kept");
        Eq("index:007", IdentityKeys.Normalize("index:007", 2), "non-canonical index form stays named");
        Eq("index:-1", IdentityKeys.Normalize("index:-1", 2), "negative index form stays named");
        True(IdentityKeys.IsCanonicalDefaultKey("index:7"), "canonical default detected");
        True(!IdentityKeys.IsCanonicalDefaultKey("index:007"), "leading zero not canonical");
        True(!IdentityKeys.IsCanonicalDefaultKey("link-poc-pad"), "named key not default");

        (string? Key, int Index)[] samples =
        {
            (null, 0), ("", 1), ("   ", 2), ("link-poc-pad", 0), ("link-poc-kbd", 1), ("link-poc-mouse", 2),
            ("index:7", 2), ("index:007", 2), ("  spaced-key  ", 3),
        };
        foreach ((string? key, int index) in samples)
        {
            string once = IdentityKeys.Normalize(key, index);
            string twice = IdentityKeys.Normalize(once, index);
            Eq(once, twice, "identity normalization idempotent: " + (key ?? "<null>"));
            Eq(once, IdentityKeys.Normalize(key, index), "identity normalization deterministic: " + (key ?? "<null>"));
        }

        True(IdentityKeys.Normalize(TestFixture.GamepadIdentityKey, 0) != IdentityKeys.Normalize(TestFixture.KeyboardIdentityKey, 0), "fixture keys distinct");
        True(IdentityKeys.Normalize(TestFixture.GamepadIdentityKey, 0) != IdentityKeys.Normalize(TestFixture.MouseIdentityKey, 0), "fixture keys distinct 2");
        True(IdentityKeys.Normalize(null, 0) != IdentityKeys.Normalize(null, 1), "default keys distinct per index");

        True(IdentityKeys.IsSafe(TestFixture.GamepadIdentityKey), "fixture key safe");
        True(IdentityKeys.IsSafe(null), "null key (default) safe");
        True(IdentityKeys.IsSafe("index:4"), "canonical default key safe");
        True(!IdentityKeys.IsSafe(new string('a', IdentityKeys.MaxLength + 1)), "overlong key rejected");
        True(!IdentityKeys.IsSafe("bad\nkey"), "control character rejected");
        True(!IdentityKeys.IsSafe("  "), "blank key rejected");
        True(!IdentityKeys.IsSafe("index:007"), "non-canonical reserved prefix rejected");
    }

    // ── 9. POC gate (pure) ──────────────────────────────────────────────

    private static void PocGateRequiresFlagEnvAndReadyProbe()
    {
        PocApproval none = PocGate.CheckApproval(Array.Empty<string>(), _ => null);
        True(!none.Approved && !none.FlagPresent && !none.EnvPresent, "no flag/env refused");

        PocApproval flagOnly = PocGate.CheckApproval(new[] { PocGate.Flag }, _ => null);
        True(!flagOnly.Approved && flagOnly.FlagPresent && !flagOnly.EnvPresent, "flag only refused");

        PocApproval envOnly = PocGate.CheckApproval(Array.Empty<string>(), name => name == PocGate.EnvVar ? "1" : null);
        True(!envOnly.Approved && !envOnly.FlagPresent && envOnly.EnvPresent, "env only refused");

        PocApproval both = PocGate.CheckApproval(new[] { PocGate.Flag }, name => name == PocGate.EnvVar ? "1" : null);
        True(both.Approved && both.FlagPresent && both.EnvPresent, "flag + env approved (VM gate only)");

        PocApproval wrongEnv = PocGate.CheckApproval(new[] { PocGate.Flag }, name => name == PocGate.EnvVar ? "true" : null);
        True(!wrongEnv.Approved, "env value must be exactly 1");
    }
}
