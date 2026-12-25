using System;

namespace HIDMaestro;

/// <summary>
/// How an <see cref="HMContext"/> treats machine-wide driver installation and
/// repair.
///
/// <para><see cref="RuntimeOnly"/> is the default of every constructor. In
/// this mode the context creates no background prewarm task, takes no owner
/// claim, stages no embedded payload, generates no certificate, does not
/// change the GameInputSvc service or its start type, and never installs or
/// upgrades a driver from <c>CreateController</c>. A create requires the
/// allowlisted profile and an already installed, current, trusted UMDF2
/// driver; otherwise it throws <see cref="HMDriverStatusException"/> with
/// <see cref="HMDriverStatus.NeedsInstall"/>,
/// <see cref="HMDriverStatus.Incompatible"/> or
/// <see cref="HMDriverStatus.DriverSignatureInvalid"/> before any machine-wide
/// work.</para>
///
/// <para><see cref="ExplicitInstall"/> keeps the upstream prewarm and install
/// behaviour and exists only for a dedicated, elevated installer action that
/// the local user explicitly consented to. It must never be used by the
/// normal LINK runtime or DeviceHost.</para>
/// </summary>
public enum HMRuntimeMode
{
    /// <summary>No driver install, staging, claim or service management. The default.</summary>
    RuntimeOnly = 0,

    /// <summary>Upstream behaviour for a separate, explicitly consented elevated installer only.</summary>
    ExplicitInstall = 1,
}

/// <summary>Options for <see cref="HMContext(HMContextOptions)"/>.</summary>
public sealed class HMContextOptions
{
    /// <summary>The backend creates default to. <see cref="HMBackend.Auto"/> unless set.</summary>
    public HMBackend Backend { get; init; } = HMBackend.Auto;

    /// <summary>
    /// <see cref="HMRuntimeMode.RuntimeOnly"/> unless set. Only a dedicated
    /// elevated installer may choose <see cref="HMRuntimeMode.ExplicitInstall"/>.
    /// </summary>
    public HMRuntimeMode Mode { get; init; } = HMRuntimeMode.RuntimeOnly;

    /// <summary>
    /// Opt-in gate for upstream <c>GameInputSvc</c> prewarm in
    /// <see cref="HMRuntimeMode.ExplicitInstall"/> (TD-A06). Defaults to
    /// <see langword="false"/> so even explicit install does not silently
    /// change <c>GameInputSvc</c> to Running/Automatic or write
    /// <c>HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start</c>. Ignored in
    /// <see cref="HMRuntimeMode.RuntimeOnly"/>, which never prewarms.
    /// </summary>
    public bool PrewarmGameInputService { get; init; } = false;
}
