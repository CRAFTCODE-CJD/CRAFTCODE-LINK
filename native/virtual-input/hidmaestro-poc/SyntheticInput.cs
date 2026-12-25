using System;
using System.Collections.Generic;
using System.Globalization;
using HIDMaestro;

namespace CraftCodeLink.HIDMaestroPoc;

/// <summary>
/// Synthetic fixture markers and values for the RP-01A.3 harness. Nothing here
/// is captured from a user: the POC submits only these synthetic test states.
/// </summary>
internal static class TestFixture
{
    public const string Kind = "synthetic-test-fixture";
    public const string GamepadIdentityKey = "link-poc-pad";
    public const string KeyboardIdentityKey = "link-poc-kbd";
    public const string MouseIdentityKey = "link-poc-mouse";
}

internal sealed class SyntheticGamepadInput
{
    public HMButton Buttons = HMButton.None;
    public HMHat Hat = HMHat.None;
    public float LeftStickX = ReportRanges.StickCenter;
    public float LeftStickY = ReportRanges.StickCenter;
    public float RightStickX = ReportRanges.StickCenter;
    public float RightStickY = ReportRanges.StickCenter;
    public float LeftTrigger = ReportRanges.TriggerReleased;
    public float RightTrigger = ReportRanges.TriggerReleased;
}

internal sealed class SyntheticMouseInput
{
    public HMMouseButtons Buttons = HMMouseButtons.None;
    public int X;
    public int Y;
    public int Wheel;
    public int Pan;
}

internal sealed class NormalizedKeyboard
{
    public HMKeyModifiers Modifiers = HMKeyModifiers.None;
    public HMKey[] Keys = Array.Empty<HMKey>();
}

/// <summary>
/// Bounds of the synthetic report structures. The mouse/axis ranges follow the
/// three allowlisted descriptors at the pinned fork:
///  - xbox-360-wired: sticks X/Y/Rx/Ry 8-bit signed centered, triggers Vx/Vy 8-bit unsigned;
///  - keychron-q6: 8 modifier bits + 6-key array (64-byte keyboard interface);
///  - logitech-g502-hero: 16 buttons in the descriptor, 16-bit relative X/Y, 8-bit Wheel;
///    the profile declares no AC Pan usage, so a bounded Pan value is ignored by the SDK packer.
/// The harness deliberately narrows the mouse contract to the five standard buttons.
/// </summary>
internal static class ReportRanges
{
    public const float UnitMin = 0f;
    public const float UnitMax = 1f;
    public const float StickCenter = 0.5f;
    public const float TriggerReleased = 0f;

    public const int MouseDeltaMin = -32767;
    public const int MouseDeltaMax = 32767;
    public const int MouseWheelMin = -127;
    public const int MouseWheelMax = 127;
    public const int MousePanMin = -127;
    public const int MousePanMax = 127;
    public const int KeyboardMaxKeys = 6;

    public const HMMouseButtons StandardMouseButtons =
        HMMouseButtons.Left | HMMouseButtons.Right | HMMouseButtons.Middle | HMMouseButtons.Back | HMMouseButtons.Forward;

    public const HMButton KnownGamepadButtons =
        HMButton.A | HMButton.B | HMButton.X | HMButton.Y |
        HMButton.LeftBumper | HMButton.RightBumper |
        HMButton.Back | HMButton.Start |
        HMButton.LeftStick | HMButton.RightStick |
        HMButton.Guide | HMButton.Touchpad | HMButton.Share |
        HMButton.RightPaddle | HMButton.LeftPaddle | HMButton.Misc1 |
        HMButton.RightPaddle2 | HMButton.LeftPaddle2 |
        HMButton.RightTouchpad | HMButton.LeftStickTouch | HMButton.RightStickTouch |
        HMButton.LeftGripTouch | HMButton.RightGripTouch |
        HMButton.LeftTriggerClick | HMButton.RightTriggerClick;
}

/// <summary>
/// Pure normalization/sanitizing helpers at the harness boundary. They never
/// touch the OS, a driver or an <see cref="HMContext"/>.
/// </summary>
internal static class ReportSanitizer
{
    /// <summary>Unit float for a signed (centered) stick axis. Non-finite values fail safe to center.</summary>
    public static float NormalizeStick(float value) => NormalizeUnit(value, ReportRanges.StickCenter);

    /// <summary>Unit float for an unsigned trigger axis. Non-finite values fail safe to released.</summary>
    public static float NormalizeTrigger(float value) => NormalizeUnit(value, ReportRanges.TriggerReleased);

    private static float NormalizeUnit(float value, float fallback)
    {
        if (float.IsNaN(value) || float.IsInfinity(value)) return fallback;
        if (value <= ReportRanges.UnitMin) return ReportRanges.UnitMin;
        if (value >= ReportRanges.UnitMax) return ReportRanges.UnitMax;
        return value;
    }

    public static HMHat NormalizeHat(HMHat hat)
    {
        int v = (int)hat;
        return v >= (int)HMHat.None && v <= (int)HMHat.NorthWest ? hat : HMHat.None;
    }

    public static HMButton NormalizeGamepadButtons(HMButton buttons) => buttons & ReportRanges.KnownGamepadButtons;

    public static HMKeyModifiers NormalizeModifiers(HMKeyModifiers modifiers) => (HMKeyModifiers)((byte)modifiers & 0xFF);

    /// <summary>Drops None, removes duplicates preserving order, and bounds the list to the 6-key report capacity.</summary>
    public static HMKey[] NormalizeKeys(ReadOnlySpan<HMKey> keys)
    {
        var list = new List<HMKey>(Math.Min(keys.Length, ReportRanges.KeyboardMaxKeys));
        foreach (HMKey key in keys)
        {
            if (key == HMKey.None) continue;
            if (list.Contains(key)) continue;
            if (list.Count >= ReportRanges.KeyboardMaxKeys) break;
            list.Add(key);
        }
        return list.ToArray();
    }

    public static NormalizedKeyboard NormalizeKeyboard(HMKeyModifiers modifiers, ReadOnlySpan<HMKey> keys) =>
        new() { Modifiers = NormalizeModifiers(modifiers), Keys = NormalizeKeys(keys) };

    public static HMMouseButtons NormalizeMouseButtons(HMMouseButtons buttons) => buttons & ReportRanges.StandardMouseButtons;

    public static HMMouseState NormalizeMouse(SyntheticMouseInput input) => new()
    {
        Buttons = NormalizeMouseButtons(input.Buttons),
        X = Math.Clamp(input.X, ReportRanges.MouseDeltaMin, ReportRanges.MouseDeltaMax),
        Y = Math.Clamp(input.Y, ReportRanges.MouseDeltaMin, ReportRanges.MouseDeltaMax),
        Wheel = Math.Clamp(input.Wheel, ReportRanges.MouseWheelMin, ReportRanges.MouseWheelMax),
        Pan = Math.Clamp(input.Pan, ReportRanges.MousePanMin, ReportRanges.MousePanMax),
    };

    /// <summary>
    /// Builds a sanitized <see cref="HMGamepadState"/> for a profile from synthetic
    /// values. Axis keys come from the profile's own stick/trigger lists, never
    /// from arbitrary descriptors.
    /// </summary>
    public static HMGamepadState BuildGamepadState(HMProfile profile, SyntheticGamepadInput input)
    {
        var axes = new Dictionary<HMAxis, float>
        {
            [HMAxis.X] = NormalizeStick(input.LeftStickX),
            [HMAxis.Y] = NormalizeStick(input.LeftStickY),
            [HMAxis.Rx] = NormalizeStick(input.RightStickX),
            [HMAxis.Ry] = NormalizeStick(input.RightStickY),
            [HMAxis.Vx] = NormalizeTrigger(input.LeftTrigger),
            [HMAxis.Vy] = NormalizeTrigger(input.RightTrigger),
        };
        return new HMGamepadState
        {
            Axes = axes,
            Buttons = NormalizeGamepadButtons(input.Buttons),
            Hat = NormalizeHat(input.Hat),
        };
    }

    public static bool IsNeutralGamepad(HMProfile profile, in HMGamepadState state)
    {
        if (state.Buttons != HMButton.None || state.Hat != HMHat.None) return false;
        if (state.HatDegrees != null || state.HatHundredths != null || state.HatRaw != null) return false;
        if (state.Axes == null || state.Axes.Count == 0) return false;
        var sticks = profile.Sticks;
        for (int i = 0; i < sticks.Count; i++)
        {
            if (!AxisEquals(state.Axes, sticks[i].XAxis, ReportRanges.StickCenter)) return false;
            if (sticks[i].YAxis != HMAxis.None && !AxisEquals(state.Axes, sticks[i].YAxis, ReportRanges.StickCenter)) return false;
        }
        var triggers = profile.Triggers;
        for (int i = 0; i < triggers.Count; i++)
            if (!AxisEquals(state.Axes, triggers[i].Axis, ReportRanges.TriggerReleased)) return false;
        foreach (KeyValuePair<HMAxis, float> kv in state.Axes)
        {
            if (kv.Key == HMAxis.X || kv.Key == HMAxis.Y || kv.Key == HMAxis.Rx || kv.Key == HMAxis.Ry)
            {
                if (kv.Value != ReportRanges.StickCenter) return false;
            }
            else if (kv.Key == HMAxis.Vx || kv.Key == HMAxis.Vy)
            {
                if (kv.Value != ReportRanges.TriggerReleased) return false;
            }
            else
            {
                return false;
            }
        }
        return true;
    }

    private static bool AxisEquals(Dictionary<HMAxis, float>? axes, HMAxis axis, float expected) =>
        axes != null && axes.TryGetValue(axis, out float value) && value == expected;

    public static bool GamepadEqual(in HMGamepadState a, in HMGamepadState b)
    {
        if (a.Buttons != b.Buttons || a.Hat != b.Hat) return false;
        if (a.HatDegrees != b.HatDegrees || a.HatHundredths != b.HatHundredths || a.HatRaw != b.HatRaw) return false;
        int ca = a.Axes?.Count ?? 0;
        int cb = b.Axes?.Count ?? 0;
        if (ca != cb) return false;
        if (ca == 0) return true;
        foreach (KeyValuePair<HMAxis, float> kv in a.Axes!)
            if (!b.Axes!.TryGetValue(kv.Key, out float other) || other != kv.Value) return false;
        return true;
    }

    public static bool IsNeutralKeyboard(NormalizedKeyboard keyboard) =>
        keyboard.Modifiers == HMKeyModifiers.None && (keyboard.Keys == null || keyboard.Keys.Length == 0);

    public static bool IsNeutralMouse(in HMMouseState state) =>
        state.Buttons == HMMouseButtons.None && state.X == 0 && state.Y == 0 && state.Wheel == 0 && state.Pan == 0;
}

/// <summary>
/// Pure identity-key normalization following the pinned SDK's rules
/// (Internal/DeviceIdentity.cs): a missing key defaults to <c>index:&lt;N&gt;</c>;
/// only the canonical <c>index:&lt;N&gt;</c> form is reserved for a default
/// identity, while every other string is a named key. The harness additionally
/// bounds keys before they reach the backend.
/// </summary>
internal static class IdentityKeys
{
    public const string DefaultPrefix = "index:";
    public const int MaxLength = 64;

    public static string Normalize(string? requestedKey, int transportIndex)
    {
        if (transportIndex < 0) throw new ArgumentOutOfRangeException(nameof(transportIndex));
        if (string.IsNullOrWhiteSpace(requestedKey))
            return DefaultPrefix + transportIndex.ToString(CultureInfo.InvariantCulture);
        string key = requestedKey.Trim();
        if (TryParseDefaultKey(key, out int index))
            return DefaultPrefix + index.ToString(CultureInfo.InvariantCulture);
        return key;
    }

    public static bool IsCanonicalDefaultKey(string key)
    {
        return TryParseDefaultKey(key, out _);
    }

    private static bool TryParseDefaultKey(string key, out int index)
    {
        index = -1;
        if (!key.StartsWith(DefaultPrefix, StringComparison.Ordinal)) return false;
        if (!int.TryParse(key.AsSpan(DefaultPrefix.Length), NumberStyles.None, CultureInfo.InvariantCulture, out int n)) return false;
        if (DefaultPrefix + n.ToString(CultureInfo.InvariantCulture) != key) return false;
        index = n;
        return true;
    }

    public static bool IsSafe(string? requestedKey)
    {
        if (requestedKey == null) return true; // null means default index key
        string key = requestedKey.Trim();
        if (key.Length == 0 || key.Length > MaxLength) return false;
        foreach (char c in key)
            if (char.IsControl(c)) return false;
        if (key.StartsWith(DefaultPrefix, StringComparison.Ordinal) && !IsCanonicalDefaultKey(key)) return false;
        return true;
    }
}
