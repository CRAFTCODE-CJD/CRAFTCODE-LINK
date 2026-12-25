using System;
using System.Collections.Generic;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace CraftCodeLink.DeviceHostApp;

internal static class HostLimits
{
    public const int ProtocolVersion = 1;
    public const int MaxFrameBytes = 8192;
    public const int MaxReportBytes = 1024;
    public const long DefaultLeaseMs = 400;
    public const long MinLeaseMs = 50;
    public const long MaxLeaseMs = 5000;
    public const long MaxEpoch = 2_000_000_000;
    public const int XInputLimit = 4;
    public const int MinSlot = 1;
    public const int MaxSlot = 8;
}

internal static class HostCodes
{
    public static readonly string[] ErrorCodes =
    {
        "INVALID_ARGUMENT", "UNSUPPORTED", "NOT_FOUND", "INVALID_STATE",
        "NOT_AUTHORIZED", "STALE_SESSION", "STALE_EPOCH", "STALE_GENERATION",
        "NO_SLOT", "CONFLICT", "EXPIRED", "BACKEND_ERROR",
        "NEEDS_INSTALL", "NOT_ELEVATED", "INCOMPATIBLE", "DRIVER_SIGNATURE_INVALID", "FRAME_TOO_LARGE",
    };

    public static readonly HashSet<string> ErrorSet = new(ErrorCodes, StringComparer.Ordinal);

    public static readonly string[] Types = { "gamepad", "keyboard", "mouse" };
    public static readonly HashSet<string> TypeSet = new(Types, StringComparer.Ordinal);

    public static readonly Dictionary<string, string> ProfileByType = new(StringComparer.Ordinal)
    {
        ["gamepad"] = "xbox-360-wired",
        ["keyboard"] = "keychron-q6",
        ["mouse"] = "logitech-g502-hero",
    };

    public static readonly string[] Profiles =
    {
        "xbox-360-wired", "keychron-q6", "logitech-g502-hero",
    };

    public static readonly HashSet<string> ProfileSet = new(Profiles, StringComparer.Ordinal);

    public static readonly string[] ReadinessStatuses =
    {
        "READY", "NEEDS_INSTALL", "INCOMPATIBLE", "DRIVER_SIGNATURE_INVALID",
    };

    public static readonly HashSet<string> ReadinessSet = new(ReadinessStatuses, StringComparer.Ordinal);

    public static readonly string[] DeviceStates = { "neutral", "active", "fault" };

    public static string? ReasonForStatus(string status) => status switch
    {
        "NEEDS_INSTALL" => "DRIVER_NOT_INSTALLED",
        "INCOMPATIBLE" => "DRIVER_INCOMPATIBLE",
        "DRIVER_SIGNATURE_INVALID" => "DRIVER_SIGNATURE_INVALID",
        "NOT_ELEVATED" => "ELEVATION_REQUIRED",
        _ => null,
    };
}

internal static class HostOps
{
    public static readonly string[] Ops =
    {
        "hello", "healthCheck", "getInfo", "probe",
        "createDevice", "applyInput", "neutralizeInput", "destroyDevice",
        "emergencyStop", "getDeviceState",
    };

    private static readonly Dictionary<string, string[]> s_fields = new(StringComparer.Ordinal)
    {
        ["hello"] = Array.Empty<string>(),
        ["healthCheck"] = Array.Empty<string>(),
        ["getInfo"] = Array.Empty<string>(),
        ["probe"] = Array.Empty<string>(),
        ["createDevice"] = new[]
        {
            "sessionRef", "hostEpoch", "ownerGeneration", "leaseId",
            "logicalSlot", "type", "profile", "identityKey",
        },
        ["applyInput"] = new[]
        {
            "handle", "token", "sessionRef", "hostEpoch", "ownerGeneration",
            "leaseId", "type", "logicalSlot", "report",
        },
        ["neutralizeInput"] = new[] { "handle", "token", "sessionRef", "hostEpoch" },
        ["destroyDevice"] = new[] { "handle", "token", "sessionRef", "hostEpoch" },
        ["emergencyStop"] = new[] { "clear" },
        ["getDeviceState"] = new[] { "handle", "token", "sessionRef", "hostEpoch" },
    };

    public static bool IsOp(string op) => s_fields.ContainsKey(op);

    public static string[] FieldsOf(string op) => s_fields[op];
}

internal static class HostFormat
{
    private static readonly JsonSerializerOptions s_options = new()
    {
        WriteIndented = false,
    };

    private static readonly Regex s_id = new(@"^[A-Za-z0-9_.:-]{1,64}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex s_handle = new(@"^vh-[a-f0-9]{32}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex s_token = new(@"^vt-[a-f0-9]{64}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex s_identity = new(@"^[A-Za-z0-9_.:-]{1,64}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex s_identityToken = new(@"^vi-[a-f0-9]{32}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex s_detail = new(@"^[A-Z0-9_]{1,48}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);
    private static readonly Regex s_keyCode = new(@"^[A-Za-z][A-Za-z0-9]{0,23}$", RegexOptions.Compiled | RegexOptions.CultureInvariant);

    public static bool IsValidId(string? value) => value != null && s_id.IsMatch(value);
    public static bool IsValidHandle(string? value) => value != null && s_handle.IsMatch(value);
    public static bool IsValidToken(string? value) => value != null && s_token.IsMatch(value);
    public static bool IsValidIdentityKey(string? value) => value != null && s_identity.IsMatch(value);
    public static bool IsValidIdentityToken(string? value) => value != null && s_identityToken.IsMatch(value);
    public static bool IsValidDetail(string? value) => value != null && s_detail.IsMatch(value);
    public static bool IsSafeKeyCode(string? value) => value != null && s_keyCode.IsMatch(value);

    public static string Ok(string id, Dictionary<string, object?> fields)
    {
        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["v"] = HostLimits.ProtocolVersion,
            ["id"] = id,
            ["ok"] = true,
        };
        foreach (KeyValuePair<string, object?> kv in fields) payload[kv.Key] = kv.Value;
        return JsonSerializer.Serialize(payload, s_options);
    }

    public static string Error(
        string? id,
        string code,
        string? detail = null,
        string? reason = null,
        string? status = null,
        string? state = null,
        bool? neutralObserved = null)
    {
        if (!HostCodes.ErrorSet.Contains(code)) code = "BACKEND_ERROR";
        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["v"] = HostLimits.ProtocolVersion,
            ["id"] = id,
            ["ok"] = false,
            ["code"] = code,
        };
        if (detail != null && IsValidDetail(detail)) payload["detail"] = detail;
        if (reason != null && IsValidDetail(reason)) payload["reason"] = reason;
        if (status != null && HostCodes.ReadinessSet.Contains(status)) payload["status"] = status;
        if (state != null && Array.IndexOf(HostCodes.DeviceStates, state) >= 0) payload["state"] = state;
        if (neutralObserved.HasValue) payload["neutralObserved"] = neutralObserved.Value;
        return JsonSerializer.Serialize(payload, s_options);
    }

    public static string Event(string name, Dictionary<string, object?> data)
    {
        var payload = new Dictionary<string, object?>(StringComparer.Ordinal)
        {
            ["v"] = HostLimits.ProtocolVersion,
            ["event"] = name,
            ["data"] = data,
        };
        return JsonSerializer.Serialize(payload, s_options);
    }
}

internal sealed class NormalizedReport
{
    public string Type { get; init; } = "";
    public int[]? Buttons { get; init; }
    public double[]? Axes { get; init; }
    public double[]? Triggers { get; init; }
    public string[]? Keys { get; init; }
    public int Modifiers { get; init; }
    public int MouseButtons { get; init; }
    public int Dx { get; init; }
    public int Dy { get; init; }
    public int Wheel { get; init; }
}

internal static class HostValidation
{
    private const int PadButtons = 16;
    private const int PadAxes = 4;
    private const int PadTriggers = 2;
    private const int KeyboardMaxKeys = 6;
    private const int ModifierMask = 0xff;
    private const int CtrlMask = 0x01 | 0x10;
    private const int ShiftMask = 0x02 | 0x20;
    private const int MouseButtonsMask = 0x1f;
    private const int MouseDeltaMax = 32767;
    private const int WheelMax = 127;

    public static bool TryString(IReadOnlyDictionary<string, JsonElement> props, string key, out string value)
    {
        value = "";
        if (!props.TryGetValue(key, out JsonElement el) || el.ValueKind != JsonValueKind.String) return false;
        string? s = el.GetString();
        if (s == null) return false;
        value = s;
        return true;
    }

    public static bool TryLong(IReadOnlyDictionary<string, JsonElement> props, string key, long min, long max, out long value)
    {
        value = 0;
        if (!props.TryGetValue(key, out JsonElement el) || el.ValueKind != JsonValueKind.Number) return false;
        if (!el.TryGetInt64(out long parsed)) return false;
        if (parsed < min || parsed > max) return false;
        value = parsed;
        return true;
    }

    public static bool TryBool(IReadOnlyDictionary<string, JsonElement> props, string key, out bool value)
    {
        value = false;
        if (!props.TryGetValue(key, out JsonElement el)) return false;
        if (el.ValueKind == JsonValueKind.True) { value = true; return true; }
        if (el.ValueKind == JsonValueKind.False) { value = false; return true; }
        return false;
    }

    private static bool TryProperties(JsonElement obj, out Dictionary<string, JsonElement> props)
    {
        props = new Dictionary<string, JsonElement>(StringComparer.Ordinal);
        if (obj.ValueKind != JsonValueKind.Object) return false;
        foreach (JsonProperty p in obj.EnumerateObject())
        {
            if (!props.TryAdd(p.Name, p.Value)) return false;
        }
        return true;
    }

    private static bool HasExactKeys(Dictionary<string, JsonElement> props, HashSet<string> allowed)
    {
        if (props.Count != allowed.Count) return false;
        foreach (string key in props.Keys)
            if (!allowed.Contains(key)) return false;
        return true;
    }

    private static bool TryNumber(JsonElement el, out double value)
    {
        value = 0;
        if (el.ValueKind != JsonValueKind.Number) return false;
        if (!el.TryGetDouble(out value)) return false;
        return double.IsFinite(value);
    }

    private static bool TryInt(JsonElement el, out int value)
    {
        value = 0;
        if (el.ValueKind != JsonValueKind.Number) return false;
        if (!el.TryGetInt32(out value)) return false;
        return true;
    }

    public static bool TryParseReport(JsonElement element, string expectedType, out NormalizedReport? report, out string detail)
    {
        report = null;
        detail = "REPORT";
        if (!HostCodes.TypeSet.Contains(expectedType)) { detail = "TYPE"; return false; }
        if (element.ValueKind != JsonValueKind.Object) { detail = "REPORT_OBJECT"; return false; }
        if (Encoding.UTF8.GetByteCount(element.GetRawText()) > HostLimits.MaxReportBytes) { detail = "REPORT_SIZE"; return false; }
        if (!TryProperties(element, out Dictionary<string, JsonElement> props)) { detail = "REPORT_FIELD"; return false; }
        if (!props.TryGetValue("type", out JsonElement typeEl) || typeEl.ValueKind != JsonValueKind.String)
        {
            detail = "REPORT_TYPE";
            return false;
        }
        if (!string.Equals(typeEl.GetString(), expectedType, StringComparison.Ordinal))
        {
            detail = "REPORT_TYPE";
            return false;
        }

        if (expectedType == "gamepad")
        {
            var allowed = new HashSet<string>(StringComparer.Ordinal) { "type", "buttons", "axes", "triggers" };
            if (!HasExactKeys(props, allowed)) { detail = "REPORT_FIELD"; return false; }
            if (!props.TryGetValue("buttons", out JsonElement buttonsEl) || buttonsEl.ValueKind != JsonValueKind.Array ||
                buttonsEl.GetArrayLength() != PadButtons)
            {
                detail = "REPORT_BUTTONS";
                return false;
            }
            var buttons = new int[PadButtons];
            int index = 0;
            foreach (JsonElement item in buttonsEl.EnumerateArray())
            {
                if (!TryInt(item, out int v) || (v != 0 && v != 1)) { detail = "REPORT_BUTTONS"; return false; }
                buttons[index++] = v;
            }
            if (!props.TryGetValue("axes", out JsonElement axesEl) || axesEl.ValueKind != JsonValueKind.Array ||
                axesEl.GetArrayLength() != PadAxes)
            {
                detail = "REPORT_AXES";
                return false;
            }
            var axes = new double[PadAxes];
            index = 0;
            foreach (JsonElement item in axesEl.EnumerateArray())
            {
                if (!TryNumber(item, out double v) || v < -1.0 || v > 1.0) { detail = "REPORT_AXES"; return false; }
                axes[index++] = v;
            }
            if (!props.TryGetValue("triggers", out JsonElement triggersEl) || triggersEl.ValueKind != JsonValueKind.Array ||
                triggersEl.GetArrayLength() != PadTriggers)
            {
                detail = "REPORT_TRIGGERS";
                return false;
            }
            var triggers = new double[PadTriggers];
            index = 0;
            foreach (JsonElement item in triggersEl.EnumerateArray())
            {
                if (!TryNumber(item, out double v) || v < 0.0 || v > 1.0) { detail = "REPORT_TRIGGERS"; return false; }
                triggers[index++] = v;
            }
            report = new NormalizedReport { Type = "gamepad", Buttons = buttons, Axes = axes, Triggers = triggers };
            return true;
        }

        if (expectedType == "keyboard")
        {
            var allowed = new HashSet<string>(StringComparer.Ordinal) { "type", "keys", "modifiers" };
            if (!HasExactKeys(props, allowed)) { detail = "REPORT_FIELD"; return false; }
            if (!props.TryGetValue("keys", out JsonElement keysEl) || keysEl.ValueKind != JsonValueKind.Array ||
                keysEl.GetArrayLength() > KeyboardMaxKeys)
            {
                detail = "REPORT_KEYS";
                return false;
            }
            var keys = new List<string>();
            var seen = new HashSet<string>(StringComparer.Ordinal);
            foreach (JsonElement item in keysEl.EnumerateArray())
            {
                if (item.ValueKind != JsonValueKind.String) { detail = "REPORT_KEYS"; return false; }
                string? code = item.GetString();
                if (!HostFormat.IsSafeKeyCode(code) || !seen.Add(code!)) { detail = "REPORT_KEYS"; return false; }
                keys.Add(code!);
            }
            if (!props.TryGetValue("modifiers", out JsonElement modEl) || !TryInt(modEl, out int modifiers) ||
                modifiers < 0 || modifiers > ModifierMask)
            {
                detail = "REPORT_MODIFIERS";
                return false;
            }
            if ((modifiers & CtrlMask) != 0 && (modifiers & ShiftMask) != 0 && keys.Contains("F9"))
            {
                detail = "RESERVED_HOTKEY";
                return false;
            }
            report = new NormalizedReport { Type = "keyboard", Keys = keys.ToArray(), Modifiers = modifiers };
            return true;
        }

        // mouse
        var mouseAllowed = new HashSet<string>(StringComparer.Ordinal) { "type", "buttons", "dx", "dy", "wheel" };
        if (!HasExactKeys(props, mouseAllowed)) { detail = "REPORT_FIELD"; return false; }
        if (!props.TryGetValue("buttons", out JsonElement mbEl) || !TryInt(mbEl, out int mouseButtons) ||
            mouseButtons < 0 || mouseButtons > MouseButtonsMask)
        {
            detail = "REPORT_MOUSE_BUTTONS";
            return false;
        }
        if (!props.TryGetValue("dx", out JsonElement dxEl) || !TryInt(dxEl, out int dx) ||
            dx < -MouseDeltaMax || dx > MouseDeltaMax ||
            !props.TryGetValue("dy", out JsonElement dyEl) || !TryInt(dyEl, out int dy) ||
            dy < -MouseDeltaMax || dy > MouseDeltaMax)
        {
            detail = "REPORT_MOUSE_DELTA";
            return false;
        }
        if (!props.TryGetValue("wheel", out JsonElement wheelEl) || !TryInt(wheelEl, out int wheel) ||
            wheel < -WheelMax || wheel > WheelMax)
        {
            detail = "REPORT_MOUSE_WHEEL";
            return false;
        }
        report = new NormalizedReport
        {
            Type = "mouse", MouseButtons = mouseButtons, Dx = dx, Dy = dy, Wheel = wheel,
        };
        return true;
    }
}
