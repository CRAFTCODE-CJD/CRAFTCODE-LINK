using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security.Cryptography.X509Certificates;
using HIDMaestro.Internal;

namespace HIDMaestro;

/// <summary>How Windows currently judges an installed driver package's catalog.</summary>
public enum HMSignatureStatus
{
    /// <summary>No installed catalog, or the catalog has no signature.</summary>
    NotSigned = 0,

    /// <summary>The installed catalogs verify under Windows' trust policy in both normal and driver mode.</summary>
    Trusted = 1,

    /// <summary>A catalog is present, but Windows does not trust its signer.</summary>
    Untrusted = 2,

    /// <summary>The trust check could not be completed.</summary>
    Unknown = 3,
}

/// <summary>
/// Read-only description of the HIDMaestro runtime on this machine. Produced
/// by <see cref="HMReadOnlyProbe.GetInfo"/> without constructing an
/// <see cref="HMContext"/>, taking an owner claim, staging or signing files,
/// changing the GameInputSvc service, or writing to the registry or disk.
/// </summary>
public sealed class HMProbeResult
{
    /// <summary>The backend Auto resolves to for this build and machine.</summary>
    public HMBackend Backend { get; init; }

    /// <summary>HIDMaestro.Core assembly version.</summary>
    public string SdkVersion { get; init; } = "";

    /// <summary>This process's OS architecture ("X64" or "Arm64").</summary>
    public string Architecture { get; init; } = "";

    /// <summary>True when this build carries the UMDF2 driver for the OS architecture.</summary>
    public bool ArchitectureSupported { get; init; }

    /// <summary>True when both HIDMaestro UMDF2 driver packages are present in the driver store.</summary>
    public bool DriverInstalled { get; init; }

    /// <summary>The newest installed hidmaestro.inf DriverVer, or null when none is installed.</summary>
    public string? InstalledDriverVersion { get; init; }

    /// <summary>The DriverVer of the embedded hidmaestro.inf.</summary>
    public string EmbeddedDriverVersion { get; init; } = "";

    /// <summary>True when the installed driver is older than this build, or one package is missing.</summary>
    public bool DriverOutdated { get; init; }

    /// <summary>Read-only Windows trust verdict for the installed driver catalogs.</summary>
    public HMSignatureStatus SignatureStatus { get; init; }

    /// <summary>
    /// Read-only check whether CN=HIDMaestroTestCert is present in both
    /// LocalMachine\Root and LocalMachine\TrustedPublisher. Informational:
    /// it never changes either store and is not a production trust proof.
    /// </summary>
    public bool TestCertificateInTrustedStores { get; init; }

    /// <summary>True when Windows on this machine would install the HIDMaestro driver package (signing policy).</summary>
    public bool CanInstallDriver { get; init; }

    /// <summary>True when the current process is elevated.</summary>
    public bool Elevated { get; init; }

    /// <summary>The typed readiness status for runtime-only creates.</summary>
    public HMDriverStatus Status { get; init; }

    /// <summary><c>READY</c>, <c>NEEDS_INSTALL</c>, <c>INCOMPATIBLE</c> or <c>DRIVER_SIGNATURE_INVALID</c>.</summary>
    public string StatusCode => StatusCodeOf(Status);

    /// <summary>True when <see cref="Status"/> is <see cref="HMDriverStatus.NeedsInstall"/>.</summary>
    public bool NeedsInstall => Status == HMDriverStatus.NeedsInstall;

    /// <summary>True when this build carries the UMDF2 driver for x64.</summary>
    public bool HasUmdf2Driver { get; init; }

    /// <summary>True when this build carries the USB/IP transport (false in the LINK fork build).</summary>
    public bool HasUsbipTransport { get; init; }

    /// <summary>True when this build carries the OpenVR driver (false when built with HMSkipOpenVr=true).</summary>
    public bool HasOpenVrDriver { get; init; }

    /// <summary>The runtime allowlisted profile IDs.</summary>
    public IReadOnlyList<string> AllowedProfiles { get; init; } = HMProfileAllowlist.AllowedProfileIds;

    /// <summary>True when the Xbox 360 wired profile is allowlisted.</summary>
    public bool GamepadSupported { get; init; }

    /// <summary>True when the keyboard profile is allowlisted.</summary>
    public bool KeyboardSupported { get; init; }

    /// <summary>True when the relative mouse profile is allowlisted.</summary>
    public bool MouseSupported { get; init; }

    /// <summary>Short safe explanation of a non-Ready status; null when Ready.</summary>
    public string? Reason { get; init; }

    internal static string StatusCodeOf(HMDriverStatus status) => status switch
    {
        HMDriverStatus.Ready => "READY",
        HMDriverStatus.NeedsInstall => "NEEDS_INSTALL",
        HMDriverStatus.Incompatible => "INCOMPATIBLE",
        HMDriverStatus.DriverSignatureInvalid => "DRIVER_SIGNATURE_INVALID",
        _ => "UNKNOWN",
    };
}

/// <summary>
/// The inputs to the pure probe evaluation. Every member is a value already
/// read without changing the machine.
/// </summary>
internal readonly record struct HMProbeSnapshot(
    Architecture OsArchitecture,
    HMBackend MachineBackend,
    bool BuildCarriesDriverForArch,
    bool BuildCarriesUsbip,
    bool BuildCarriesOpenVr,
    string SdkVersion,
    string EmbeddedDriverVersion,
    string? InstalledDriverVersion,
    bool DriverInstalled,
    bool DriverOutdated,
    HMSignatureStatus SignatureStatus,
    bool TestCertificateInTrustedStores,
    bool CanInstallDriver,
    bool Elevated);

/// <summary>
/// Read-only probe for normal LINK startup and health checks. Call
/// <see cref="GetInfo"/> instead of constructing an <see cref="HMContext"/>.
/// </summary>
public static class HMReadOnlyProbe
{
    /// <summary>
    /// Read-only machine snapshot. No <see cref="HMContext"/> is created, no
    /// claim or staging is taken, no certificate is generated or imported,
    /// no service is configured or started, nothing is downloaded, and no
    /// registry or file is written.
    /// </summary>
    public static HMProbeResult GetInfo() => Evaluate(ReadOnlySnapshot());

    /// <summary>Pure evaluation of a snapshot; no OS access. Used by tests.</summary>
    internal static HMProbeResult Evaluate(HMProbeSnapshot s)
    {
        string archName = s.OsArchitecture.ToString();
        bool archOk = s.BuildCarriesDriverForArch && s.OsArchitecture == Architecture.X64;
        HMBackend resolved = s.MachineBackend;
        HMDriverStatus status;
        string? reason;

        if (s.OsArchitecture != Architecture.X64)
        {
            status = HMDriverStatus.Incompatible;
            reason = $"This runtime-only build supports x64 only; OS architecture is {archName}.";
        }
        else if (!s.BuildCarriesDriverForArch)
        {
            status = HMDriverStatus.Incompatible;
            reason = "This build carries no UMDF2 driver for x64.";
        }
        else if (resolved == HMBackend.Usbip)
        {
            status = HMDriverStatus.Incompatible;
            reason = "The USB/IP backend is not supported in runtime-only mode.";
        }
        else if (!s.DriverInstalled || string.IsNullOrEmpty(s.InstalledDriverVersion))
        {
            status = HMDriverStatus.NeedsInstall;
            reason = "The HIDMaestro UMDF2 driver package is not installed.";
        }
        else if (s.DriverOutdated)
        {
            status = HMDriverStatus.NeedsInstall;
            reason = $"The installed HIDMaestro UMDF2 driver ({s.InstalledDriverVersion}) is older than this build ({s.EmbeddedDriverVersion}) or incomplete.";
        }
        else if (s.SignatureStatus == HMSignatureStatus.Trusted)
        {
            status = HMDriverStatus.Ready;
            reason = null;
        }
        else
        {
            status = HMDriverStatus.DriverSignatureInvalid;
            reason = $"The installed HIDMaestro driver catalog is not trusted ({s.SignatureStatus}).";
        }

        return new HMProbeResult
        {
            Backend = resolved,
            SdkVersion = s.SdkVersion,
            Architecture = archName,
            ArchitectureSupported = archOk,
            DriverInstalled = s.DriverInstalled,
            InstalledDriverVersion = s.InstalledDriverVersion,
            EmbeddedDriverVersion = s.EmbeddedDriverVersion,
            DriverOutdated = s.DriverOutdated,
            SignatureStatus = s.SignatureStatus,
            TestCertificateInTrustedStores = s.TestCertificateInTrustedStores,
            CanInstallDriver = s.CanInstallDriver,
            Elevated = s.Elevated,
            Status = status,
            HasUmdf2Driver = s.BuildCarriesDriverForArch,
            HasUsbipTransport = s.BuildCarriesUsbip,
            HasOpenVrDriver = s.BuildCarriesOpenVr,
            GamepadSupported = HMProfileAllowlist.IsAllowed(HMProfileAllowlist.Xbox360Wired),
            KeyboardSupported = HMProfileAllowlist.IsAllowed(HMProfileAllowlist.Keyboard),
            MouseSupported = HMProfileAllowlist.IsAllowed(HMProfileAllowlist.RelativeMouse),
            Reason = reason,
        };
    }

    private static HMProbeSnapshot ReadOnlySnapshot()
    {
        Architecture arch = RuntimeInformation.OSArchitecture;
        bool carriesDriver = HMBuildInfo.DriverArchitectures.Contains(arch);
        bool carriesX64 = HMBuildInfo.DriverArchitectures.Contains(Architecture.X64);
        bool carriesUsbip = HMBuildInfo.UsbipArchitectures.Count > 0;
        bool carriesOpenVr = HMBuildInfo.HasOpenVrDriver;

        HMBackend backend;
        try { backend = BackendSelection.Machine; }
        catch { backend = carriesX64 ? HMBackend.Umdf2 : HMBackend.Usbip; }

        string embeddedVersion = "";
        try { embeddedVersion = DriverDeploy.EmbeddedDriver().Version.ToString(); } catch { }

        string? installedVersion = null;
        bool installed = false;
        bool outdated = false;
        try
        {
            var mainStamps = DriverDeploy.InstalledStamps("hidmaestro.inf");
            var xusbStamps = DriverDeploy.InstalledStamps("hidmaestro_xusb.inf");
            if (mainStamps.Count > 0)
                installedVersion = MaxVersion(mainStamps).ToString();
            installed = mainStamps.Count > 0 && xusbStamps.Count > 0;
            if (installed && installedVersion != null)
            {
                var embedded = DriverDeploy.EmbeddedStamp("hidmaestro.inf");
                var newest = MaxStamp(mainStamps);
                outdated = newest.CompareTo(embedded) < 0;
            }
        }
        catch { }

        HMSignatureStatus signature = installed ? CheckInstalledCatalogTrust() : HMSignatureStatus.NotSigned;
        bool testCertTrusted = IsTestCertificateInTrustedStores();
        bool canInstall = false;
        try { canInstall = DriverSigningPolicy.Status.CanInstallDriver; } catch { }
        bool elevated = false;
        try { elevated = BackendSelection.ProcessElevated; } catch { }

        return new HMProbeSnapshot(
            arch,
            backend,
            carriesDriver,
            carriesUsbip,
            carriesOpenVr,
            typeof(HMReadOnlyProbe).Assembly.GetName().Version?.ToString() ?? "unknown",
            embeddedVersion,
            installedVersion,
            installed,
            outdated,
            signature,
            testCertTrusted,
            canInstall,
            elevated);
    }

    private static Version MaxVersion(List<DriverDeploy.DriverStamp> stamps)
    {
        DriverDeploy.DriverStamp best = stamps[0];
        for (int i = 1; i < stamps.Count; i++)
            if (stamps[i].CompareTo(best) > 0) best = stamps[i];
        return best.Version;
    }

    private static DriverDeploy.DriverStamp MaxStamp(List<DriverDeploy.DriverStamp> stamps)
    {
        DriverDeploy.DriverStamp best = stamps[0];
        for (int i = 1; i < stamps.Count; i++)
            if (stamps[i].CompareTo(best) > 0) best = stamps[i];
        return best;
    }

    private static HMSignatureStatus CheckInstalledCatalogTrust()
    {
        try
        {
            string? mainCat = FindInstalledCatalog("hidmaestro.inf", "hidmaestro.cat");
            string? xusbCat = FindInstalledCatalog("hidmaestro_xusb.inf", "hidmaestro_xusb.cat");
            if (mainCat == null || xusbCat == null) return HMSignatureStatus.NotSigned;

            int mainPlain = DriverSigningPolicy.Verify(mainCat, driverMode: false);
            int mainDriver = DriverSigningPolicy.Verify(mainCat, driverMode: true);
            int xusbPlain = DriverSigningPolicy.Verify(xusbCat, driverMode: false);
            int xusbDriver = DriverSigningPolicy.Verify(xusbCat, driverMode: true);
            if (mainPlain == 0 && mainDriver == 0 && xusbPlain == 0 && xusbDriver == 0)
                return HMSignatureStatus.Trusted;
            if (IsNoSignature(mainPlain) || IsNoSignature(xusbPlain)
                || IsNoSignature(mainDriver) || IsNoSignature(xusbDriver))
                return HMSignatureStatus.NotSigned;
            return HMSignatureStatus.Untrusted;
        }
        catch
        {
            return HMSignatureStatus.Unknown;
        }
    }

    private static bool IsNoSignature(int hr) =>
        hr is unchecked((int)0x800B0100) // TRUST_E_NOSIGNATURE
            or unchecked((int)0x800B0003) // TRUST_E_SUBJECT_FORM_UNKNOWN
            or unchecked((int)0x800B0001); // TRUST_E_PROVIDER_UNKNOWN

    private static string? FindInstalledCatalog(string infName, string catName)
    {
        string repo = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.System),
            "DriverStore", "FileRepository");
        if (!Directory.Exists(repo)) return null;
        foreach (string dir in Directory.EnumerateDirectories(repo, infName + "_*"))
        {
            string cat = Path.Combine(dir, catName);
            if (File.Exists(cat)) return cat;
        }
        return null;
    }

    private static bool IsTestCertificateInTrustedStores()
    {
        try
        {
            return StoreHasTestCert(StoreName.Root) && StoreHasTestCert(StoreName.TrustedPublisher);
        }
        catch { return false; }
    }

    private static bool StoreHasTestCert(StoreName name)
    {
        using var store = new X509Store(name, StoreLocation.LocalMachine);
        store.Open(OpenFlags.ReadOnly | OpenFlags.OpenExistingOnly);
        foreach (var cert in store.Certificates)
            using (cert)
                if (string.Equals(cert.Subject, "CN=" + DriverBuilder.CertFriendlyName, StringComparison.Ordinal))
                    return true;
        return false;
    }
}
