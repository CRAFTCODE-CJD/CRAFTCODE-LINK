using System;
using System.Collections.Generic;
using System.Security.Cryptography;
using HIDMaestro;

namespace CraftCodeLink.DeviceHostApp;

internal sealed class BackendOutcome
{
    public bool Ok { get; init; }
    public string? Code { get; init; }
    public string? Detail { get; init; }
    public string? Reason { get; init; }
    public string? Status { get; init; }
    public int? XInputIndex { get; init; }
    public string? IdentityToken { get; init; }
    public int AppliedCount { get; init; }
    public bool Unchanged { get; init; }

    public static BackendOutcome Success(
        int? xinputIndex = null,
        string? identityToken = null,
        int appliedCount = 0,
        bool unchanged = false) => new()
        {
            Ok = true,
            XInputIndex = xinputIndex,
            IdentityToken = identityToken,
            AppliedCount = appliedCount,
            Unchanged = unchanged,
        };

    public static BackendOutcome Fail(
        string code,
        string? detail = null,
        string? reason = null,
        string? status = null) => new()
        {
            Ok = false,
            Code = code,
            Detail = detail,
            Reason = reason,
            Status = status,
        };
}

internal interface IDeviceBackend : IDisposable
{
    string Name { get; }
    string Version { get; }
    string Mode { get; }
    string StatusCode { get; }
    bool HmContextCreated { get; }
    bool DriverInstalled { get; }
    string SignatureStatus { get; }
    bool Elevated { get; }
    int XInputLimit { get; }
    IReadOnlyList<int> PhysicalXInput { get; }
    IReadOnlyList<string> AllowedProfiles { get; }

    BackendOutcome Create(string type, string profile, string identityKey, string handle);
    BackendOutcome Apply(string handle, NormalizedReport report);
    BackendOutcome Neutralize(string handle);
    BackendOutcome Destroy(string handle);
    BackendOutcome Health(string handle);
    Dictionary<string, object?> ProbeFields();
}

internal static class BackendRandom
{
    public static string Hex(int bytes)
    {
        return Convert.ToHexString(RandomNumberGenerator.GetBytes(bytes)).ToLowerInvariant();
    }

    public static string NewHandle() => "vh-" + Hex(16);
    public static string NewToken() => "vt-" + Hex(32);
    public static string NewIdentityToken() => "vi-" + Hex(16);
}

internal sealed class MockDeviceBackend : IDeviceBackend
{
    private sealed class Record
    {
        public string Type = "";
        public string Profile = "";
        public int? XInputIndex;
        public int AppliedCount;
        public bool FaultApply;
        public bool FaultUnsupported;
        public bool FaultNeutralize;
        public bool FaultDestroy;
        public bool FaultHealth;
    }

    private readonly Dictionary<string, Record> _records = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _identities = new(StringComparer.Ordinal);
    private bool _faultCreate;

    public string Name => "mock";
    public string Version => "mock-1.0";
    public string Mode => "mock";
    public string StatusCode => "READY";
    public bool HmContextCreated => false;
    public bool DriverInstalled => false;
    public string SignatureStatus => "NOT_APPLICABLE";
    public bool Elevated => false;
    public int XInputLimit => HostLimits.XInputLimit;
    public IReadOnlyList<int> PhysicalXInput { get; } = new[] { 0 };
    public IReadOnlyList<string> AllowedProfiles => HostCodes.Profiles;

    public void InjectFault(string? handle, string kind)
    {
        if (handle == null)
        {
            if (kind == "create") _faultCreate = true;
            return;
        }
        if (!_records.TryGetValue(handle, out Record? rec)) return;
        switch (kind)
        {
            case "apply": rec.FaultApply = true; break;
            case "unsupported": rec.FaultUnsupported = true; break;
            case "neutralize": rec.FaultNeutralize = true; break;
            case "destroy": rec.FaultDestroy = true; break;
            case "health": rec.FaultHealth = true; break;
        }
    }

    public void ClearFaults(string? handle = null)
    {
        if (handle == null)
        {
            _faultCreate = false;
            foreach (Record rec in _records.Values)
            {
                rec.FaultApply = false;
                rec.FaultUnsupported = false;
                rec.FaultNeutralize = false;
                rec.FaultDestroy = false;
                rec.FaultHealth = false;
            }
            return;
        }
        if (!_records.TryGetValue(handle, out Record? target)) return;
        target.FaultApply = false;
        target.FaultUnsupported = false;
        target.FaultNeutralize = false;
        target.FaultDestroy = false;
        target.FaultHealth = false;
    }

    public int? FreeXInput()
    {
        var used = new HashSet<int>(PhysicalXInput);
        foreach (Record rec in _records.Values)
            if (rec.XInputIndex.HasValue) used.Add(rec.XInputIndex.Value);
        for (int i = 0; i < XInputLimit; i++)
            if (!used.Contains(i)) return i;
        return null;
    }

    public BackendOutcome Create(string type, string profile, string identityKey, string handle)
    {
        if (!HostCodes.ProfileByType.TryGetValue(type, out string? expected) || expected != profile)
            return BackendOutcome.Fail("UNSUPPORTED", "PROFILE");
        if (_faultCreate || _records.ContainsKey(handle))
            return BackendOutcome.Fail("BACKEND_ERROR", "CREATE_FAILED", "BACKEND_ERROR");
        int? xinput = null;
        if (type == "gamepad")
        {
            xinput = FreeXInput();
            if (!xinput.HasValue)
                return BackendOutcome.Fail("NO_SLOT", "NO_XINPUT_SLOT", "NO_XINPUT_SLOT");
        }
        if (!_identities.TryGetValue(identityKey, out string? identityToken))
        {
            identityToken = BackendRandom.NewIdentityToken();
            _identities[identityKey] = identityToken;
        }
        _records[handle] = new Record { Type = type, Profile = profile, XInputIndex = xinput };
        return BackendOutcome.Success(xinputIndex: xinput, identityToken: identityToken);
    }

    public BackendOutcome Apply(string handle, NormalizedReport report)
    {
        if (!_records.TryGetValue(handle, out Record? rec))
            return BackendOutcome.Fail("NOT_FOUND", "HANDLE");
        if (rec.FaultApply)
            return BackendOutcome.Fail("BACKEND_ERROR", "APPLY_FAILED", "BACKEND_ERROR");
        if (rec.FaultUnsupported)
            return BackendOutcome.Fail("UNSUPPORTED", "KEY_CODE");
        rec.AppliedCount++;
        return BackendOutcome.Success(appliedCount: rec.AppliedCount);
    }

    public BackendOutcome Neutralize(string handle)
    {
        if (!_records.TryGetValue(handle, out Record? rec))
            return BackendOutcome.Fail("NOT_FOUND", "HANDLE");
        if (rec.FaultNeutralize)
            return BackendOutcome.Fail("BACKEND_ERROR", "NEUTRAL_FAILED", "DEVICE_NEUTRAL_TIMEOUT");
        return BackendOutcome.Success();
    }

    public BackendOutcome Destroy(string handle)
    {
        if (!_records.TryGetValue(handle, out Record? rec))
            return BackendOutcome.Fail("NOT_FOUND", "HANDLE");
        if (rec.FaultDestroy)
            return BackendOutcome.Fail("BACKEND_ERROR", "DESTROY_FAILED", "BACKEND_ERROR");
        _records.Remove(handle);
        return BackendOutcome.Success();
    }

    public BackendOutcome Health(string handle)
    {
        if (!_records.TryGetValue(handle, out Record? rec))
            return BackendOutcome.Fail("NOT_FOUND", "HANDLE");
        if (rec.FaultHealth)
            return BackendOutcome.Fail("BACKEND_ERROR", "HEALTH_FAILED", "DEVICE_HOST_EXIT");
        return BackendOutcome.Success();
    }

    public Dictionary<string, object?> ProbeFields() => new(StringComparer.Ordinal)
    {
        ["hmProbeRun"] = false,
        ["sdkVersion"] = null,
        ["architecture"] = null,
        ["driverInstalled"] = null,
        ["installedDriverVersion"] = null,
        ["embeddedDriverVersion"] = null,
        ["driverOutdated"] = null,
        ["signatureStatus"] = null,
        ["testCertificateInTrustedStores"] = null,
        ["canInstallDriver"] = null,
        ["elevated"] = null,
        ["reason"] = null,
    };

    public void Dispose()
    {
        _records.Clear();
    }
}

/// <summary>
/// Real HIDMaestro backend. Constructing this type never creates an
/// <see cref="HMContext"/>; the read-only probe is the only machine access
/// until a create is requested with a runtime-only READY status and the
/// explicit local flag. It never installs, repairs, stages, signs or starts
/// services and never calls raw-report or install APIs.
/// </summary>
internal sealed class HidMaestroBackend : IDeviceBackend
{
    private readonly bool _allowed;
    private readonly Dictionary<string, HMController> _controllers = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _types = new(StringComparer.Ordinal);
    private readonly Dictionary<string, string> _profiles = new(StringComparer.Ordinal);
    private readonly Dictionary<string, int> _applied = new(StringComparer.Ordinal);
    private HMProbeResult? _probe;
    private bool _probeAttempted;
    private bool _probeError;
    private HMContext? _context;
    private bool _profilesLoaded;

    public HidMaestroBackend(bool allowRealBackend)
    {
        _allowed = allowRealBackend;
        if (_allowed) RefreshProbe();
    }

    public string Name => "hidmaestro";
    public string Version => _probe?.SdkVersion ?? "unknown";
    public string Mode => "real";
    public string StatusCode
    {
        get
        {
            if (!_allowed) return "INCOMPATIBLE";
            if (!_probeAttempted || _probeError || _probe == null) return "INCOMPATIBLE";
            return _probe.StatusCode;
        }
    }
    public bool HmContextCreated => _context != null;
    public bool DriverInstalled => _probe?.DriverInstalled ?? false;
    public string SignatureStatus => _probe?.SignatureStatus.ToString() ?? "Unknown";
    public bool Elevated => _probe?.Elevated ?? false;
    public int XInputLimit => HostLimits.XInputLimit;
    // TD-A15 contract (real UMDF2 backend):
    // PhysicalXInput is intentionally empty (unobserved) and Create() returns
    // xinputIndex = null because HIDMaestro's HMController does not expose the
    // assigned XInput user index, and a bare XInputGetState(0..3) snapshot cannot
    // distinguish physical pads from virtual/ghost HIDMaestro pads. Until
    // PnP-backed XInput enumeration is implemented, getInfo().xinput on the
    // hidmaestro backend MUST NOT be interpreted as "0 physical pads / 4 free
    // XInput slots guaranteed".
    public IReadOnlyList<int> PhysicalXInput { get; } = Array.Empty<int>();
    public IReadOnlyList<string> AllowedProfiles => HostCodes.Profiles;

    private void RefreshProbe()
    {
        _probeAttempted = true;
        try
        {
            _probe = HMReadOnlyProbe.GetInfo();
            _probeError = false;
        }
        catch
        {
            _probe = null;
            _probeError = true;
        }
    }

    private static string StatusCodeOf(HMDriverStatus status) => status switch
    {
        HMDriverStatus.Ready => "READY",
        HMDriverStatus.NeedsInstall => "NEEDS_INSTALL",
        HMDriverStatus.Incompatible => "INCOMPATIBLE",
        HMDriverStatus.DriverSignatureInvalid => "DRIVER_SIGNATURE_INVALID",
        _ => "INCOMPATIBLE",
    };

    private BackendOutcome NotReady(string? codeOverride = null, string? detailOverride = null)
    {
        string status = codeOverride ?? StatusCode;
        if (!HostCodes.ReadinessSet.Contains(status)) status = "INCOMPATIBLE";
        return BackendOutcome.Fail(
            status,
            detailOverride ?? (_probeError ? "PROBE_FAILED" : "DRIVER_NOT_READY"),
            HostCodes.ReasonForStatus(status),
            status);
    }

    private void EnsureContext()
    {
        if (_context == null)
        {
            _context = new HMContext(new HMContextOptions
            {
                Backend = HMBackend.Umdf2,
                Mode = HMRuntimeMode.RuntimeOnly,
            });
            _profilesLoaded = false;
        }
        if (!_context.IsRuntimeOnly || _context.Backend != HMBackend.Umdf2)
            throw new InvalidOperationException("runtime-only guard failed");
        if (!_profilesLoaded)
        {
            _context.LoadDefaultProfiles();
            _profilesLoaded = true;
        }
    }

    // Protocol identity token for the real backend: deterministic vi-<32 hex>
    // derived from the stable identityKey, so the same key always yields the
    // same token across process lifetimes (mock keeps the same stability
    // contract). HIDMaestro's own internal HM_<hash> instance token is not
    // exposed over the DeviceHost protocol.
    internal static string IdentityTokenFor(string identityKey)
    {
        byte[] digest = SHA256.HashData(System.Text.Encoding.UTF8.GetBytes("craftcode-link:hidmaestro-identity:" + identityKey));
        return "vi-" + Convert.ToHexString(digest.AsSpan(0, 16)).ToLowerInvariant();
    }

    public BackendOutcome Create(string type, string profile, string identityKey, string handle)
    {
        if (!_allowed)
            return BackendOutcome.Fail("NOT_AUTHORIZED", "REAL_BACKEND_NOT_ALLOWED");
        if (!HostCodes.ProfileByType.TryGetValue(type, out string? expected) || expected != profile)
            return BackendOutcome.Fail("UNSUPPORTED", "PROFILE");
        if (!HostCodes.ProfileSet.Contains(profile) || !HMProfileAllowlist.IsAllowed(profile))
            return BackendOutcome.Fail("UNSUPPORTED", "PROFILE");
        string status = StatusCode;
        if (status != "READY") return NotReady();
        // A03: driver readiness is checked before elevation so a host without
        // the driver still reports NEEDS_INSTALL/INCOMPATIBLE. A READY host
        // without an elevated token gets a typed NOT_ELEVATED instead of an
        // opaque backend error (the full privilege split needs an owner
        // decision: broker/service vs elevated DeviceHost).
        if (_probe == null || !_probe.Elevated)
            return BackendOutcome.Fail("NOT_ELEVATED", "ELEVATION_REQUIRED", "NOT_ELEVATED");
        if (_controllers.ContainsKey(handle))
            return BackendOutcome.Fail("CONFLICT", "HANDLE_EXISTS");
        try
        {
            EnsureContext();
            HMProfile? profileObj = _context!.GetProfile(profile);
            if (profileObj == null) return BackendOutcome.Fail("UNSUPPORTED", "PROFILE");
            HMController controller = _context.CreateController(profileObj, identityKey, HMBackend.Umdf2);
            if (controller.Backend != HMBackend.Umdf2 ||
                !string.Equals(controller.IdentityKey, identityKey, StringComparison.Ordinal))
            {
                try { controller.Dispose(); } catch { }
                return BackendOutcome.Fail("BACKEND_ERROR", "IDENTITY_MISMATCH", "BACKEND_ERROR");
            }
            _controllers[handle] = controller;
            _types[handle] = type;
            _profiles[handle] = profile;
            _applied[handle] = 0;
            return BackendOutcome.Success(identityToken: IdentityTokenFor(identityKey));
        }
        catch (HMDriverStatusException e)
        {
            string code = StatusCodeOf(e.Status);
            return BackendOutcome.Fail(code, "DRIVER_NOT_READY", HostCodes.ReasonForStatus(code), code);
        }
        catch (HMProfileNotAllowedException)
        {
            return BackendOutcome.Fail("UNSUPPORTED", "PROFILE_NOT_ALLOWED");
        }
        catch (HMBackendNotSupportedException)
        {
            return BackendOutcome.Fail("INCOMPATIBLE", "BACKEND_NOT_SUPPORTED", "DRIVER_INCOMPATIBLE", "INCOMPATIBLE");
        }
        catch (HMDriverSigningException)
        {
            return BackendOutcome.Fail("INCOMPATIBLE", "DRIVER_SIGNING", "DRIVER_SIGNATURE_INVALID", "INCOMPATIBLE");
        }
        catch (HMResourceInUseException)
        {
            return BackendOutcome.Fail("CONFLICT", "RESOURCE_IN_USE");
        }
        catch (HMProfileException)
        {
            return BackendOutcome.Fail("UNSUPPORTED", "PROFILE_INVALID");
        }
        catch (HMPayloadMissingException)
        {
            return BackendOutcome.Fail("INCOMPATIBLE", "PAYLOAD_MISSING", "DRIVER_INCOMPATIBLE", "INCOMPATIBLE");
        }
        catch (UnauthorizedAccessException)
        {
            return BackendOutcome.Fail("NOT_ELEVATED", "ELEVATION_REQUIRED", "NOT_ELEVATED");
        }
        catch (Exception)
        {
            return BackendOutcome.Fail("BACKEND_ERROR", "CREATE_FAILED", "DEVICE_CREATE_FAILED");
        }
    }

    private static HMHat HatFromButtons(int[] buttons)
    {
        bool up = buttons[12] == 1;
        bool down = buttons[13] == 1;
        bool left = buttons[14] == 1;
        bool right = buttons[15] == 1;
        if (up && right) return HMHat.NorthEast;
        if (down && right) return HMHat.SouthEast;
        if (down && left) return HMHat.SouthWest;
        if (up && left) return HMHat.NorthWest;
        if (up) return HMHat.North;
        if (down) return HMHat.South;
        if (right) return HMHat.East;
        if (left) return HMHat.West;
        return HMHat.None;
    }

    private static HMButton ButtonsFromArray(int[] buttons)
    {
        HMButton mask = HMButton.None;
        if (buttons[0] == 1) mask |= HMButton.A;
        if (buttons[1] == 1) mask |= HMButton.B;
        if (buttons[2] == 1) mask |= HMButton.X;
        if (buttons[3] == 1) mask |= HMButton.Y;
        if (buttons[4] == 1) mask |= HMButton.LeftBumper;
        if (buttons[5] == 1) mask |= HMButton.RightBumper;
        if (buttons[8] == 1) mask |= HMButton.Back;
        if (buttons[9] == 1) mask |= HMButton.Start;
        if (buttons[10] == 1) mask |= HMButton.LeftStick;
        if (buttons[11] == 1) mask |= HMButton.RightStick;
        return mask;
    }

    // KeyboardEvent.code -> HMKey (HID usage). Keep in sync with
    // SUPPORTED_KEY_CODES in src/renderer/play-input.mjs: the guest renderer
    // only sends codes mapped here, and a snapshot with any other code is
    // rejected with typed UNSUPPORTED/KEY_CODE instead of faulting the host.
    internal static HMKey? MapKey(string code)
    {
        if (code.Length == 4 && code.StartsWith("Key", StringComparison.Ordinal))
        {
            char c = code[3];
            if (c >= 'A' && c <= 'Z')
            {
                int value = 0x04 + (c - 'A');
                return (HMKey)value;
            }
            return null;
        }
        if (code.Length == 6 && code.StartsWith("Digit", StringComparison.Ordinal))
        {
            char d = code[5];
            if (d >= '0' && d <= '9')
            {
                int value = 0x1E + (d - '0');
                return (HMKey)value;
            }
            return null;
        }
        if (code.Length >= 2 && code.Length <= 3 && code[0] == 'F')
        {
            if (int.TryParse(code.AsSpan(1), out int fn) && fn >= 1 && fn <= 24)
            {
                // F1..F12 are contiguous 0x3A..0x45; F13..F24 continue at 0x68..0x73.
                return fn <= 12 ? (HMKey)(0x3A + (fn - 1)) : (HMKey)(0x68 + (fn - 13));
            }
            return null;
        }
        if (code.Length == 7 && code.StartsWith("Numpad", StringComparison.Ordinal))
        {
            char d = code[6];
            if (d >= '0' && d <= '9')
            {
                // HID keypad usages: 1..9 = 0x59..0x61, 0 = 0x62.
                int usage = d == '0' ? 0x62 : 0x59 + (d - '1');
                return (HMKey)usage;
            }
            return null;
        }
        return code switch
        {
            "Space" => HMKey.Space,
            "Enter" => HMKey.Enter,
            "Escape" => HMKey.Escape,
            "Tab" => HMKey.Tab,
            "Backspace" => HMKey.Backspace,
            "Delete" => HMKey.Delete,
            "Insert" => HMKey.Insert,
            "Home" => HMKey.Home,
            "End" => HMKey.End,
            "PageUp" => HMKey.PageUp,
            "PageDown" => HMKey.PageDown,
            "ArrowUp" => HMKey.Up,
            "ArrowDown" => HMKey.Down,
            "ArrowLeft" => HMKey.Left,
            "ArrowRight" => HMKey.Right,
            "Comma" => HMKey.Comma,
            "Period" => HMKey.Period,
            "Slash" => HMKey.Slash,
            "Semicolon" => HMKey.Semicolon,
            "Quote" => HMKey.Apostrophe,
            "BracketLeft" => HMKey.LeftBracket,
            "BracketRight" => HMKey.RightBracket,
            "Backslash" => HMKey.Backslash,
            "Minus" => HMKey.Minus,
            "Equal" => HMKey.Equals,
            "Backquote" => HMKey.Grave,
            "CapsLock" => HMKey.CapsLock,
            "PrintScreen" => HMKey.PrintScreen,
            "ScrollLock" => HMKey.ScrollLock,
            "Pause" => HMKey.Pause,
            "NumLock" => HMKey.NumLock,
            "ContextMenu" => HMKey.Application,
            "NumpadAdd" => HMKey.KeypadPlus,
            "NumpadSubtract" => HMKey.KeypadMinus,
            "NumpadMultiply" => HMKey.KeypadMultiply,
            "NumpadDivide" => HMKey.KeypadDivide,
            "NumpadDecimal" => HMKey.KeypadPeriod,
            "NumpadEnter" => HMKey.KeypadEnter,
            "NumpadEqual" => HMKey.KeypadEquals,
            "NumpadComma" => HMKey.KeypadComma,
            "IntlBackslash" => HMKey.NonUsBackslash,
            "IntlRo" => HMKey.International1,
            "KanaMode" => HMKey.International2,
            "IntlYen" => HMKey.International3,
            "Convert" => HMKey.International4,
            "NonConvert" => HMKey.International5,
            "Lang1" => HMKey.Lang1,
            "Lang2" => HMKey.Lang2,
            "AudioVolumeMute" => HMKey.Mute,
            "AudioVolumeUp" => HMKey.VolumeUp,
            "AudioVolumeDown" => HMKey.VolumeDown,
            "Help" => HMKey.Help,
            "Undo" => HMKey.Undo,
            "Cut" => HMKey.Cut,
            "Copy" => HMKey.Copy,
            "Paste" => HMKey.Paste,
            "Find" => HMKey.Find,
            "Stop" => HMKey.Stop,
            "Again" => HMKey.Again,
            "Select" => HMKey.Select,
            "Props" => HMKey.Menu,
            _ => null,
        };
    }

    public BackendOutcome Apply(string handle, NormalizedReport report)
    {
        if (!_controllers.TryGetValue(handle, out HMController? controller))
            return BackendOutcome.Fail("NOT_FOUND", "HANDLE");
        try
        {
            if (report.Type == "gamepad")
            {
                float lx = (float)(report.Axes![0] * 0.5 + 0.5);
                float ly = (float)(report.Axes[1] * 0.5 + 0.5);
                float rx = (float)(report.Axes[2] * 0.5 + 0.5);
                float ry = (float)(report.Axes[3] * 0.5 + 0.5);
                float lt = (float)report.Triggers![0];
                float rt = (float)report.Triggers[1];
                Dictionary<HMAxis, float> axes = HMGamepadStateHelpers.StandardAxes(
                    controller.Profile, lx, ly, rx, ry, lt, rt);
                var state = new HMGamepadState
                {
                    Axes = axes,
                    Buttons = ButtonsFromArray(report.Buttons!),
                    Hat = HatFromButtons(report.Buttons!),
                };
                controller.SubmitState(in state);
            }
            else if (report.Type == "keyboard")
            {
                var keys = new List<HMKey>();
                foreach (string code in report.Keys!)
                {
                    HMKey? key = MapKey(code);
                    if (!key.HasValue) return BackendOutcome.Fail("UNSUPPORTED", "KEY_CODE");
                    keys.Add(key.Value);
                }
                HMKeyModifiers modifiers = (HMKeyModifiers)(byte)(report.Modifiers & 0xff);
                controller.SubmitKeyboard(modifiers, keys.ToArray());
            }
            else
            {
                var state = new HMMouseState
                {
                    Buttons = (HMMouseButtons)(uint)(report.MouseButtons & 0x1f),
                    X = report.Dx,
                    Y = report.Dy,
                    Wheel = report.Wheel,
                    Pan = 0,
                };
                controller.SubmitMouse(in state);
            }
            _applied[handle] = _applied.TryGetValue(handle, out int n) ? n + 1 : 1;
            return BackendOutcome.Success(appliedCount: _applied[handle]);
        }
        catch (Exception)
        {
            return BackendOutcome.Fail("BACKEND_ERROR", "APPLY_FAILED", "BACKEND_ERROR");
        }
    }

    private BackendOutcome NeutralizeCore(string handle)
    {
        if (!_controllers.TryGetValue(handle, out HMController? controller))
            return BackendOutcome.Fail("NOT_FOUND", "HANDLE");
        try
        {
            string type = _types[handle];
            if (type == "gamepad")
            {
                Dictionary<HMAxis, float> axes = HMGamepadStateHelpers.StandardAxes(
                    controller.Profile, 0.5f, 0.5f, 0.5f, 0.5f, 0f, 0f);
                var neutral = new HMGamepadState
                {
                    Axes = axes,
                    Buttons = HMButton.None,
                    Hat = HMHat.None,
                };
                controller.SubmitState(in neutral);
            }
            else if (type == "keyboard")
            {
                controller.SubmitKeyboard(HMKeyModifiers.None, Array.Empty<HMKey>());
            }
            else
            {
                var zero = new HMMouseState
                {
                    Buttons = HMMouseButtons.None,
                    X = 0,
                    Y = 0,
                    Wheel = 0,
                    Pan = 0,
                };
                controller.SubmitMouse(in zero);
            }
            return BackendOutcome.Success();
        }
        catch (Exception)
        {
            return BackendOutcome.Fail("BACKEND_ERROR", "NEUTRAL_FAILED", "DEVICE_NEUTRAL_TIMEOUT");
        }
    }

    public BackendOutcome Neutralize(string handle) => NeutralizeCore(handle);

    public BackendOutcome Destroy(string handle)
    {
        if (!_controllers.TryGetValue(handle, out HMController? controller))
            return BackendOutcome.Fail("NOT_FOUND", "HANDLE");
        try
        {
            BackendOutcome neutral = NeutralizeCore(handle);
            if (!neutral.Ok) return neutral;
            controller.Dispose();
            _controllers.Remove(handle);
            _types.Remove(handle);
            _profiles.Remove(handle);
            _applied.Remove(handle);
            return BackendOutcome.Success();
        }
        catch (Exception)
        {
            return BackendOutcome.Fail("BACKEND_ERROR", "DESTROY_FAILED", "BACKEND_ERROR");
        }
    }

    public BackendOutcome Health(string handle)
    {
        return _controllers.ContainsKey(handle)
            ? BackendOutcome.Success()
            : BackendOutcome.Fail("NOT_FOUND", "HANDLE");
    }

    public Dictionary<string, object?> ProbeFields()
    {
        HMProbeResult? p = _probe;
        return new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["hmProbeRun"] = _probeAttempted,
            ["sdkVersion"] = p?.SdkVersion,
            ["architecture"] = p?.Architecture,
            ["driverInstalled"] = p?.DriverInstalled,
            ["installedDriverVersion"] = p?.InstalledDriverVersion,
            ["embeddedDriverVersion"] = p?.EmbeddedDriverVersion,
            ["driverOutdated"] = p?.DriverOutdated,
            ["signatureStatus"] = p?.SignatureStatus.ToString(),
            ["testCertificateInTrustedStores"] = p?.TestCertificateInTrustedStores,
            ["canInstallDriver"] = p?.CanInstallDriver,
            ["elevated"] = p?.Elevated,
            ["reason"] = _probeError ? "PROBE_FAILED" : p?.Reason,
        };
    }

    public void Dispose()
    {
        foreach (HMController controller in _controllers.Values)
        {
            try { controller.Dispose(); } catch { }
        }
        _controllers.Clear();
        _types.Clear();
        _profiles.Clear();
        _applied.Clear();
        if (_context != null)
        {
            try { _context.Dispose(); } catch { }
            _context = null;
        }
    }
}
