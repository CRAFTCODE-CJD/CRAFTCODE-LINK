using System;
using System.Collections.Generic;
using System.Linq;
using System.Runtime.InteropServices;
using HIDMaestro;
using HIDMaestro.Internal;

namespace HIDMaestro.SafetyTests;

/// <summary>
/// Offline safety tests for the CRAFTCODE-LINK HIDMaestro fork. The default
/// run never creates a real HMContext, never calls the real read-only probe
/// and never touches the OS: HMContext is built through the internal
/// constructor with injected fake services, and probe logic is evaluated from
/// plain snapshots. `--probe` is a separate read-only smoke check that prints
/// the actual probe result without constructing HMContext.
/// </summary>
internal static class Program
{
    private static int s_failed;
    private static int s_passed;

    private static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "--probe")
        {
            PrintRealProbe();
            return 0;
        }

        Run("probe_no_driver_is_NEEDS_INSTALL", ProbeNoDriverIsNeedsInstall);
        Run("probe_outdated_driver_is_NEEDS_INSTALL", ProbeOutdatedDriverIsNeedsInstall);
        Run("probe_installed_untrusted_is_DRIVER_SIGNATURE_INVALID", ProbeInstalledUntrustedIsSignatureInvalid);
        Run("probe_installed_trusted_is_READY", ProbeInstalledTrustedIsReady);
        Run("probe_arm64_is_INCOMPATIBLE", ProbeArm64IsIncompatible);
        Run("probe_usbip_backend_is_INCOMPATIBLE", ProbeUsbipIsIncompatible);
        Run("probe_capabilities_reflect_allowlist", ProbeCapabilitiesReflectAllowlist);
        Run("allowlist_exact_ids_and_rejections", AllowlistExactIdsAndRejections);
        Run("constructor_runtime_only_starts_no_prewarm_or_probe", ConstructorRuntimeOnlyStartsNoPrewarmOrProbe);
        Run("constructor_explicit_install_runs_injected_prewarm_only", ConstructorExplicitInstallUsesInjectedServices);
        Run("create_runtime_only_missing_driver_typed_no_lease_setup_or_claim", CreateRuntimeOnlyMissingDriverTypedNoSideEffects);
        Run("create_runtime_only_signature_invalid_typed", CreateRuntimeOnlySignatureInvalidTyped);
        Run("create_runtime_only_incompatible_typed", CreateRuntimeOnlyIncompatibleTyped);
        Run("create_runtime_only_non_allowlisted_rejected_before_probe", CreateRuntimeOnlyNonAllowlistedRejected);
        Run("install_driver_runtime_only_refused_without_changes", InstallDriverRuntimeOnlyRefused);
        Run("install_explicit_requires_consent_and_never_runs_in_runtime_only", InstallExplicitRequiresConsent);
        Run("load_profiles_from_directory_disabled_in_runtime_only", LoadProfilesFromDirectoryDisabled);

        Console.WriteLine($"SUMMARY passed={s_passed} failed={s_failed}");
        return s_failed == 0 ? 0 : 1;
    }

    // ── Probe evaluation (pure) ──────────────────────────────────────────

    private static HMProbeSnapshot BaseSnapshot() => new(
        OsArchitecture: Architecture.X64,
        MachineBackend: HMBackend.Umdf2,
        BuildCarriesDriverForArch: true,
        BuildCarriesUsbip: false,
        BuildCarriesOpenVr: false,
        SdkVersion: "2.4.2.0",
        EmbeddedDriverVersion: "2.4.2.0",
        InstalledDriverVersion: null,
        DriverInstalled: false,
        DriverOutdated: false,
        SignatureStatus: HMSignatureStatus.NotSigned,
        TestCertificateInTrustedStores: false,
        CanInstallDriver: true,
        Elevated: false);

    private static HMProbeResult ReadyResult() => HMReadOnlyProbe.Evaluate(BaseSnapshot() with
    {
        InstalledDriverVersion = "2.4.2.0",
        DriverInstalled = true,
        DriverOutdated = false,
        SignatureStatus = HMSignatureStatus.Trusted,
    });

    private static HMProbeResult NeedsInstallResult() => HMReadOnlyProbe.Evaluate(BaseSnapshot());

    private static void ProbeNoDriverIsNeedsInstall()
    {
        var info = NeedsInstallResult();
        Eq(HMDriverStatus.NeedsInstall, info.Status, "status");
        Eq("NEEDS_INSTALL", info.StatusCode, "status code");
        True(info.NeedsInstall, "NeedsInstall");
        Eq(false, info.DriverInstalled, "DriverInstalled");
        Eq(HMSignatureStatus.NotSigned, info.SignatureStatus, "signature");
        True(info.Reason != null && info.Reason.Contains("not installed"), "reason");
        Eq(false, info.HasUsbipTransport, "no usbip");
        Eq(false, info.HasOpenVrDriver, "no openvr");
    }

    private static void ProbeOutdatedDriverIsNeedsInstall()
    {
        var info = HMReadOnlyProbe.Evaluate(BaseSnapshot() with
        {
            InstalledDriverVersion = "2.4.0.0",
            DriverInstalled = true,
            DriverOutdated = true,
            SignatureStatus = HMSignatureStatus.Trusted,
        });
        Eq(HMDriverStatus.NeedsInstall, info.Status, "status");
        Eq("NEEDS_INSTALL", info.StatusCode, "status code");
        Eq("2.4.0.0", info.InstalledDriverVersion, "installed version");
    }

    private static void ProbeInstalledUntrustedIsSignatureInvalid()
    {
        var info = HMReadOnlyProbe.Evaluate(BaseSnapshot() with
        {
            InstalledDriverVersion = "2.4.2.0",
            DriverInstalled = true,
            SignatureStatus = HMSignatureStatus.Untrusted,
        });
        Eq(HMDriverStatus.DriverSignatureInvalid, info.Status, "status");
        Eq("DRIVER_SIGNATURE_INVALID", info.StatusCode, "status code");
        Eq(HMSignatureStatus.Untrusted, info.SignatureStatus, "signature");
    }

    private static void ProbeInstalledTrustedIsReady()
    {
        var info = ReadyResult();
        Eq(HMDriverStatus.Ready, info.Status, "status");
        Eq("READY", info.StatusCode, "status code");
        Eq(false, info.NeedsInstall, "needs install");
        True(info.Reason == null, "reason");
        Eq("2.4.2.0", info.SdkVersion, "sdk version");
        Eq("2.4.2.0", info.EmbeddedDriverVersion, "embedded version");
    }

    private static void ProbeArm64IsIncompatible()
    {
        var info = HMReadOnlyProbe.Evaluate(BaseSnapshot() with
        {
            OsArchitecture = Architecture.Arm64,
            InstalledDriverVersion = "2.4.2.0",
            DriverInstalled = true,
            SignatureStatus = HMSignatureStatus.Trusted,
        });
        Eq(HMDriverStatus.Incompatible, info.Status, "status");
        Eq("INCOMPATIBLE", info.StatusCode, "status code");
        Eq(false, info.ArchitectureSupported, "arch supported");
    }

    private static void ProbeUsbipIsIncompatible()
    {
        var info = HMReadOnlyProbe.Evaluate(BaseSnapshot() with
        {
            MachineBackend = HMBackend.Usbip,
            InstalledDriverVersion = "2.4.2.0",
            DriverInstalled = true,
            SignatureStatus = HMSignatureStatus.Trusted,
        });
        Eq(HMDriverStatus.Incompatible, info.Status, "status");
        Eq("INCOMPATIBLE", info.StatusCode, "status code");
    }

    private static void ProbeCapabilitiesReflectAllowlist()
    {
        var info = ReadyResult();
        Eq(3, info.AllowedProfiles.Count, "allowed count");
        True(info.AllowedProfiles.Contains("xbox-360-wired"), "xbox");
        True(info.AllowedProfiles.Contains("keychron-q6"), "keyboard");
        True(info.AllowedProfiles.Contains("logitech-g502-hero"), "mouse");
        True(info.GamepadSupported && info.KeyboardSupported && info.MouseSupported, "capabilities");
        Eq(true, info.HasUmdf2Driver, "umdf2");
        Eq(false, info.HasUsbipTransport, "usbip");
        Eq(false, info.HasOpenVrDriver, "openvr");
    }

    private static void AllowlistExactIdsAndRejections()
    {
        Eq(3, HMProfileAllowlist.AllowedProfileIds.Count, "count");
        True(HMProfileAllowlist.IsAllowed("xbox-360-wired"), "xbox");
        True(HMProfileAllowlist.IsAllowed("keychron-q6"), "keyboard");
        True(HMProfileAllowlist.IsAllowed("logitech-g502-hero"), "mouse");
        True(HMProfileAllowlist.IsAllowed("XBOX-360-WIRED"), "case-insensitive");
        Eq(false, HMProfileAllowlist.IsAllowed(null), "null");
        Eq(false, HMProfileAllowlist.IsAllowed(""), "empty");
        foreach (string rejected in new[]
                 {
                     "xbox-360-type2", "dualsense", "dualsense-composite", "dualshock-3",
                     "logitech-g29", "thrustmaster-t300rs", "switch2-pro-composite",
                 })
            Eq(false, HMProfileAllowlist.IsAllowed(rejected), $"reject {rejected}");
    }

    // ── Context constructor and runtime-only gates ───────────────────────

    private sealed class FakeServices : IHMContextRuntimeServices
    {
        public HMProbeResult Result = new();
        public int ProbeCalls, StagingCalls, CatalogCalls, ServiceCalls;

        public HMProbeResult Probe()
        {
            ProbeCalls++;
            return Result;
        }

        public void PrewarmStaging(HMBackend backend) => StagingCalls++;
        public void PrewarmCatalog() => CatalogCalls++;
        public void PrewarmGameInputService() => ServiceCalls++;
    }

    private static void ConstructorRuntimeOnlyStartsNoPrewarmOrProbe()
    {
        var fake = new FakeServices { Result = NeedsInstallResult() };
        var ctx = new HMContext(new HMContextOptions(), fake);
        Counters(fake, 0, 0, 0, 0);
        Eq(HMRuntimeMode.RuntimeOnly, ctx.Mode, "mode");
        True(ctx.IsRuntimeOnly, "IsRuntimeOnly");
        True(ctx.Prewarmed.IsCompleted, "prewarmed completes immediately");
        Eq(0, ctx.ActiveControllers.Count, "no controllers");
        ctx.Dispose();
        Counters(fake, 0, 0, 0, 0);
    }

    private static void ConstructorExplicitInstallUsesInjectedServices()
    {
        var fake = new FakeServices { Result = NeedsInstallResult() };
        var ctx = new HMContext(new HMContextOptions
        {
            Backend = HMBackend.Umdf2,
            Mode = HMRuntimeMode.ExplicitInstall,
        }, fake);
        True(ctx.Prewarmed.Wait(5000), "prewarm done");
        Eq(HMRuntimeMode.ExplicitInstall, ctx.Mode, "mode");
        // TD-A06 (CCL fork): GameInputSvc prewarm is opt-in and off by default.
        Counters(fake, probe: 0, staging: 1, catalog: 1, service: 0);
        ctx.Dispose();
        var optedIn = new FakeServices { Result = NeedsInstallResult() };
        using (var optCtx = new HMContext(new HMContextOptions
        {
            Backend = HMBackend.Umdf2,
            Mode = HMRuntimeMode.ExplicitInstall,
            PrewarmGameInputService = true,
        }, optedIn))
        {
            True(optCtx.Prewarmed.Wait(5000), "opt-in prewarm done");
            Counters(optedIn, probe: 0, staging: 1, catalog: 1, service: 1);
        }
    }

    private static void WithLeaseSeams(Action body, Action<int> onLease, Action onSetup, Action onTeardown)
    {
        var oldLease = HMContext.AcquireLease;
        var oldSetup = HMContext.SetupDevices;
        var oldTeardown = HMContext.TeardownDevices;
        HMContext.AcquireLease = (slot, key, backend, profileId) =>
        {
            onLease(1);
            throw new InvalidOperationException("lease seam must not be called in runtime-only preflight");
        };
        HMContext.SetupDevices = (idx, p, identity, created) =>
        {
            onSetup();
            throw new InvalidOperationException("setup seam must not be called in runtime-only preflight");
        };
        HMContext.TeardownDevices = (idx, instanceId) =>
        {
            onTeardown();
        };
        try { body(); }
        finally
        {
            HMContext.AcquireLease = oldLease;
            HMContext.SetupDevices = oldSetup;
            HMContext.TeardownDevices = oldTeardown;
        }
    }

    private static (HMContext Context, FakeServices Fake, HMProfile Xbox) NewRuntimeContext(HMProbeResult probe)
    {
        var fake = new FakeServices { Result = probe };
        var ctx = new HMContext(new HMContextOptions { Backend = HMBackend.Umdf2 }, fake);
        ctx.LoadDefaultProfiles();
        Eq(3, ctx.AllProfiles.Count, "runtime-only allowlisted profile count");
        Eq(null, ctx.GetProfile("dualsense"), "dualsense not loaded");
        Eq(null, ctx.GetProfile("logitech-g29"), "gpl-risk profile not loaded");
        var xbox = ctx.GetProfile(HMProfileAllowlist.Xbox360Wired);
        True(xbox != null, "xbox-360-wired loaded");
        True(ctx.GetProfile(HMProfileAllowlist.Keyboard) != null, "keychron-q6 loaded");
        True(ctx.GetProfile(HMProfileAllowlist.RelativeMouse) != null, "logitech-g502-hero loaded");
        return (ctx, fake, xbox!);
    }

    private static void CreateRuntimeOnlyMissingDriverTypedNoSideEffects()
    {
        var (ctx, fake, xbox) = NewRuntimeContext(NeedsInstallResult());
        int lease = 0, setup = 0, teardown = 0;
        using (ctx)
        {
            WithLeaseSeams(() =>
            {
                var ex = Throws<HMDriverStatusException>(() => ctx.CreateController(xbox));
                Eq(HMDriverStatus.NeedsInstall, ex.Status, "exception status");
                Eq("NEEDS_INSTALL", ex.StatusCode, "exception code");
                Eq(HMBackend.Umdf2, ex.Backend, "exception backend");
            }, _ => lease++, () => setup++, () => teardown++);
            Eq(1, fake.ProbeCalls, "probe called once");
            Eq(0, fake.StagingCalls + fake.CatalogCalls + fake.ServiceCalls, "no prewarm");
            Eq(0, lease, "no lease/claim");
            Eq(0, setup, "no SetupController");
            Eq(0, teardown, "no teardown");
            Eq(0, ctx.ActiveControllers.Count, "no controller");
            Eq(null, ctx.LastDriverInstall, "no driver install outcome");
        }
    }

    private static void CreateRuntimeOnlySignatureInvalidTyped()
    {
        var bad = HMReadOnlyProbe.Evaluate(BaseSnapshot() with
        {
            InstalledDriverVersion = "2.4.2.0",
            DriverInstalled = true,
            SignatureStatus = HMSignatureStatus.Untrusted,
        });
        var (ctx, fake, xbox) = NewRuntimeContext(bad);
        int lease = 0, setup = 0, teardown = 0;
        using (ctx)
        {
            WithLeaseSeams(() =>
            {
                var ex = Throws<HMDriverStatusException>(() => ctx.CreateController(xbox));
                Eq(HMDriverStatus.DriverSignatureInvalid, ex.Status, "status");
                Eq("DRIVER_SIGNATURE_INVALID", ex.StatusCode, "code");
            }, _ => lease++, () => setup++, () => teardown++);
            Eq(1, fake.ProbeCalls, "probe called once");
            Eq(0, lease + setup + teardown, "no machine seams");
        }
    }

    private static void CreateRuntimeOnlyIncompatibleTyped()
    {
        var bad = HMReadOnlyProbe.Evaluate(BaseSnapshot() with
        {
            OsArchitecture = Architecture.Arm64,
            InstalledDriverVersion = "2.4.2.0",
            DriverInstalled = true,
            SignatureStatus = HMSignatureStatus.Trusted,
        });
        var (ctx, fake, xbox) = NewRuntimeContext(bad);
        int lease = 0, setup = 0, teardown = 0;
        using (ctx)
        {
            WithLeaseSeams(() =>
            {
                var ex = Throws<HMDriverStatusException>(() => ctx.CreateController(xbox));
                Eq(HMDriverStatus.Incompatible, ex.Status, "status");
                Eq("INCOMPATIBLE", ex.StatusCode, "code");
            }, _ => lease++, () => setup++, () => teardown++);
            Eq(1, fake.ProbeCalls, "probe called once");
            Eq(0, lease + setup + teardown, "no machine seams");
        }
    }

    private static void CreateRuntimeOnlyNonAllowlistedRejected()
    {
        var (ctx, fake, xbox) = NewRuntimeContext(NeedsInstallResult());
        var custom = new HMProfileBuilder()
            .FromProfile(xbox)
            .Id("xbox-360-custom")
            .Build();
        int lease = 0, setup = 0, teardown = 0;
        using (ctx)
        {
            WithLeaseSeams(() =>
            {
                var ex = Throws<HMProfileNotAllowedException>(() => ctx.CreateController(custom));
                Eq("xbox-360-custom", ex.ProfileId, "profile id");
            }, _ => lease++, () => setup++, () => teardown++);
            Eq(0, fake.ProbeCalls, "probe not reached for non-allowlisted profile");
            Eq(0, lease + setup + teardown, "no machine seams");
        }
    }

    private static void InstallDriverRuntimeOnlyRefused()
    {
        var fake = new FakeServices { Result = NeedsInstallResult() };
        using var ctx = new HMContext(new HMContextOptions(), fake);
        var ex = Throws<HMInstallNotAllowedException>(() => ctx.InstallDriver());
        True(ex.Message.Contains("runtime-only"), "message names runtime-only");
        var ex2 = Throws<HMInstallNotAllowedException>(() => ctx.InstallDriverExplicit(
            new HMInstallRequest { Backend = HMBackend.Umdf2, ExplicitUserConsent = true }));
        True(ex2.Message.Contains("runtime-only"), "explicit refused in runtime-only");
        Eq(null, ctx.LastDriverInstall, "no install happened");
        Counters(fake, 0, 0, 0, 0);
    }

    private static void InstallExplicitRequiresConsent()
    {
        var fake = new FakeServices { Result = NeedsInstallResult() };
        using var ctx = new HMContext(new HMContextOptions
        {
            Backend = HMBackend.Umdf2,
            Mode = HMRuntimeMode.ExplicitInstall,
        }, fake);
        ctx.Prewarmed.Wait(5000);
        var ex = Throws<HMInstallNotAllowedException>(() => ctx.InstallDriverExplicit(new HMInstallRequest()));
        True(ex.Message.Contains("ExplicitUserConsent"), "consent required");
        Eq(null, ctx.LastDriverInstall, "no install happened");
        // No real service/elevation/install call was reached: only the injected
        // fake staging/catalog prewarm ran; GameInputSvc prewarm is opt-in (TD-A06).
        Counters(fake, probe: 0, staging: 1, catalog: 1, service: 0);
    }

    private static void LoadProfilesFromDirectoryDisabled()
    {
        var fake = new FakeServices { Result = NeedsInstallResult() };
        using var ctx = new HMContext(new HMContextOptions(), fake);
        var ex = Throws<InvalidOperationException>(() => ctx.LoadProfilesFromDirectory(@"Z:\definitely\missing\profiles"));
        True(ex.Message.Contains("runtime-only"), "disabled before filesystem access");
        Counters(fake, 0, 0, 0, 0);
    }

    // ── Real read-only probe smoke (separate mode, no HMContext) ─────────

    private static void PrintRealProbe()
    {
        var info = HMReadOnlyProbe.GetInfo();
        Console.WriteLine($"Backend={info.Backend}");
        Console.WriteLine($"SdkVersion={info.SdkVersion}");
        Console.WriteLine($"Architecture={info.Architecture}");
        Console.WriteLine($"ArchitectureSupported={info.ArchitectureSupported}");
        Console.WriteLine($"DriverInstalled={info.DriverInstalled}");
        Console.WriteLine($"InstalledDriverVersion={info.InstalledDriverVersion ?? "(none)"}");
        Console.WriteLine($"EmbeddedDriverVersion={info.EmbeddedDriverVersion}");
        Console.WriteLine($"DriverOutdated={info.DriverOutdated}");
        Console.WriteLine($"SignatureStatus={info.SignatureStatus}");
        Console.WriteLine($"TestCertificateInTrustedStores={info.TestCertificateInTrustedStores}");
        Console.WriteLine($"CanInstallDriver={info.CanInstallDriver}");
        Console.WriteLine($"Elevated={info.Elevated}");
        Console.WriteLine($"Status={info.StatusCode}");
        Console.WriteLine($"NeedsInstall={info.NeedsInstall}");
        Console.WriteLine($"HasUmdf2Driver={info.HasUmdf2Driver}");
        Console.WriteLine($"HasUsbipTransport={info.HasUsbipTransport}");
        Console.WriteLine($"HasOpenVrDriver={info.HasOpenVrDriver}");
        Console.WriteLine($"AllowedProfiles={string.Join(',', info.AllowedProfiles)}");
        Console.WriteLine($"GamepadSupported={info.GamepadSupported}");
        Console.WriteLine($"KeyboardSupported={info.KeyboardSupported}");
        Console.WriteLine($"MouseSupported={info.MouseSupported}");
        Console.WriteLine($"Reason={info.Reason ?? "(none)"}");
    }

    // ── Harness helpers ──────────────────────────────────────────────────

    private static void Run(string name, Action test)
    {
        try
        {
            test();
            s_passed++;
            Console.WriteLine($"PASS {name}");
        }
        catch (Exception ex)
        {
            s_failed++;
            Console.WriteLine($"FAIL {name}: {ex.GetType().Name}: {ex.Message}");
        }
    }

    private static void Eq<T>(T expected, T actual, string what)
    {
        if (!EqualityComparer<T>.Default.Equals(expected, actual))
            throw new Exception($"{what}: expected <{expected}>, got <{actual}>");
    }

    private static void True(bool value, string what)
    {
        if (!value) throw new Exception($"{what}: expected true");
    }

    private static TException Throws<TException>(Action action) where TException : Exception
    {
        try { action(); }
        catch (TException ex) { return ex; }
        catch (Exception ex)
        {
            throw new Exception($"expected {typeof(TException).Name}, got {ex.GetType().Name}: {ex.Message}");
        }
        throw new Exception($"expected {typeof(TException).Name}, but no exception was thrown");
    }

    private static void Counters(FakeServices fake, int probe, int staging, int catalog, int service)
    {
        Eq(probe, fake.ProbeCalls, "probe calls");
        Eq(staging, fake.StagingCalls, "staging prewarm calls");
        Eq(catalog, fake.CatalogCalls, "catalog prewarm calls");
        Eq(service, fake.ServiceCalls, "service prewarm calls");
    }
}
