using System;
using System.Collections.Generic;

namespace HIDMaestro;

/// <summary>
/// The profile allowlist of this CRAFTCODE-LINK fork. Only these three
/// profiles are embedded by a build made with
/// <c>HMRuntimeProfileAllowlist=true</c> and only these can be loaded or
/// created in <see cref="HMRuntimeMode.RuntimeOnly"/>.
///
/// <para>The pin and provenance review are in
/// <c>docs/RP-01A_HIDMAESTRO_SOURCE_RU.md</c> §3.2: the upstream catalog has
/// 344 profiles, including 11 USB/IP-only profiles and 26 profiles whose
/// descriptors match GPL-3.0/UNKNOWN scraped sources. None of those are in
/// this allowlist. The three entries here were selected in RP-01A.1 as the
/// approved Xbox 360 wired pad, keyboard and relative mouse targets and do
/// not match the scraped GPL/UNKNOWN descriptor set; a public release still
/// needs the legal sign-off recorded in RP-01A.2.</para>
/// </summary>
public static class HMProfileAllowlist
{
    /// <summary>Xbox 360 Controller (Wired) — <c>profiles/microsoft/xbox-360-wired.json</c>.</summary>
    public const string Xbox360Wired = "xbox-360-wired";

    /// <summary>Keychron Q6 keyboard — <c>profiles/keychron/q6.json</c>.</summary>
    public const string Keyboard = "keychron-q6";

    /// <summary>Logitech G502 HERO relative mouse — <c>profiles/logitech/g502-hero.json</c>.</summary>
    public const string RelativeMouse = "logitech-g502-hero";

    private static readonly string[] s_allowed = { Xbox360Wired, Keyboard, RelativeMouse };
    private static readonly IReadOnlyList<string> s_allowedView = Array.AsReadOnly(s_allowed);

    /// <summary>The exact profile IDs this fork allows at runtime, in a stable order.</summary>
    public static IReadOnlyList<string> AllowedProfileIds => s_allowedView;

    /// <summary>True when <paramref name="profileId"/> is one of the allowlisted IDs (ordinal, case-insensitive).</summary>
    public static bool IsAllowed(string? profileId)
    {
        if (string.IsNullOrEmpty(profileId)) return false;
        foreach (string id in s_allowed)
            if (string.Equals(id, profileId, StringComparison.OrdinalIgnoreCase))
                return true;
        return false;
    }
}
