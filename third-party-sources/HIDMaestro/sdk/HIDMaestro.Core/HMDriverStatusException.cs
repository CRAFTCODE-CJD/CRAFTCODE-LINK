using System;

namespace HIDMaestro;

/// <summary>The readiness of the UMDF2 driver for a runtime-only create.</summary>
public enum HMDriverStatus
{
    /// <summary>The installed, current, trusted UMDF2 driver may be used.</summary>
    Ready = 0,

    /// <summary>No HIDMaestro UMDF2 driver is installed, or the installed one is older than this build.</summary>
    NeedsInstall = 1,

    /// <summary>The build, OS architecture or backend cannot run here (for example ARM64 or USB/IP).</summary>
    Incompatible = 2,

    /// <summary>A driver package is installed, but its catalog is not trusted by Windows.</summary>
    DriverSignatureInvalid = 3,
}

/// <summary>
/// A runtime-only create refused before any machine-wide work because the
/// driver is not ready. <see cref="Status"/> and <see cref="StatusCode"/> are
/// one of <c>NEEDS_INSTALL</c>, <c>INCOMPATIBLE</c> or
/// <c>DRIVER_SIGNATURE_INVALID</c>. Nothing was installed, staged, claimed,
/// written to the registry or changed in a service.
/// </summary>
public class HMDriverStatusException : InvalidOperationException
{
    internal HMDriverStatusException(HMDriverStatus status, HMBackend backend, string detail)
        : base($"{HMProbeResult.StatusCodeOf(status)}: {detail}")
    {
        Status = status;
        Backend = backend;
        Detail = detail;
    }

    /// <summary>The typed readiness status.</summary>
    public HMDriverStatus Status { get; }

    /// <summary>The backend the failed request resolved to.</summary>
    public HMBackend Backend { get; }

    /// <summary>Human-readable detail, safe to log (no paths, keys or certificates).</summary>
    public string Detail { get; }

    /// <summary><c>NEEDS_INSTALL</c>, <c>INCOMPATIBLE</c> or <c>DRIVER_SIGNATURE_INVALID</c>.</summary>
    public string StatusCode => HMProbeResult.StatusCodeOf(Status);
}

/// <summary>
/// A driver install or other machine-changing install action was attempted
/// outside <see cref="HMRuntimeMode.ExplicitInstall"/>, or without the
/// explicit consent flag on <see cref="HMInstallRequest"/>. Nothing was
/// changed.
/// </summary>
public sealed class HMInstallNotAllowedException : InvalidOperationException
{
    internal HMInstallNotAllowedException(string message) : base(message) { }
}

/// <summary>A profile outside <see cref="HMProfileAllowlist"/> was requested in runtime-only mode.</summary>
public sealed class HMProfileNotAllowedException : InvalidOperationException
{
    internal HMProfileNotAllowedException(string profileId)
        : base($"Profile '{profileId}' is not in the runtime-only allowlist ({string.Join(", ", HMProfileAllowlist.AllowedProfileIds)}).")
    {
        ProfileId = profileId;
    }

    /// <summary>The refused profile ID.</summary>
    public string ProfileId { get; }
}

/// <summary>
/// Explicit request for the separate elevated driver install path. Every
/// field must be set deliberately by the installer UI after local user
/// consent; the default request carries no consent and is refused.
/// </summary>
public sealed class HMInstallRequest
{
    /// <summary>The backend to install. Only <see cref="HMBackend.Umdf2"/> is permitted by this fork.</summary>
    public HMBackend Backend { get; init; } = HMBackend.Umdf2;

    /// <summary>Set true only after the local user explicitly consented to the machine change.</summary>
    public bool ExplicitUserConsent { get; init; }

    /// <summary>Optional opaque reference to the local consent record (never a secret).</summary>
    public string? ConsentReference { get; init; }
}
