using System;
using System.Runtime.InteropServices;
using HIDMaestro.Internal;

namespace HIDMaestro;

/// <summary>
/// Side-effect seams of <see cref="HMContext"/>. The default implementation
/// runs the upstream prewarm only when the context was built with
/// <see cref="HMRuntimeMode.ExplicitInstall"/>; the runtime-only default
/// never calls these. Tests inject a fake implementation so constructor and
/// gate behaviour can be verified without touching the machine.
/// </summary>
internal interface IHMContextRuntimeServices
{
    HMProbeResult Probe();
    void PrewarmStaging(HMBackend backend);
    void PrewarmCatalog();
    void PrewarmGameInputService();
}

internal sealed class HMDefaultContextRuntimeServices : IHMContextRuntimeServices
{
    internal static readonly HMDefaultContextRuntimeServices Instance = new();

    public HMProbeResult Probe() => HMReadOnlyProbe.GetInfo();

    public void PrewarmStaging(HMBackend backend)
    {
        _ = EmbeddedManifest.Sha256Hex;
        bool installsDriver = false;
        try
        {
            installsDriver = backend == HMBackend.Umdf2
                || (backend == HMBackend.Auto && BackendSelection.Machine == HMBackend.Umdf2);
        }
        catch { }
        try
        {
            if (installsDriver &&
                HMBuildInfo.Carries(HMPayload.Driver, RuntimeInformation.OSArchitecture) &&
                !DriverBuilder.WillTakeFastPath() &&
                !DriverDeploy.SigningStopsDeploy())
            {
                if (MachineClaims.TryEnsureOwner())
                    DriverBuilder.EnsureExtracted();
            }
        }
        catch { }
        if (installsDriver)
            try { DriverBuilder.IsDriverInstalled(); } catch { }
    }

    public void PrewarmCatalog()
    {
        try { _ = ProfileDatabase.LoadEmbedded(); } catch { }
    }

    public void PrewarmGameInputService()
    {
        try { DeviceOrchestrator.PrewarmGameInputService(); } catch { }
    }
}
