using System;
using System.Collections.Generic;

namespace CraftCodeLink.HIDMaestroInstaller;

internal sealed class InstallApproval
{
    public bool FlagPresent { get; init; }
    public bool EnvPresent { get; init; }
    public bool DeclineRequested { get; init; }
    public string? ConsentReference { get; init; }
    public bool ConsentReferenceValid { get; init; }
    public bool Approved { get; init; }
    public string Detail { get; init; } = "";
}

/// <summary>
/// Hard gates for the separate elevated explicit installer. Nothing here touches
/// the machine. Installing requires all of:
///   --vm-install-approved, env HM_INSTALL_VM=1, a non-empty safe --consent-ref,
///   and no --decline flag. A declined or ungated run is refused before probe
///   and before any HMContext is created.
/// </summary>
internal static class InstallGate
{
    public const string Flag = "--vm-install-approved";
    public const string EnvVar = "HM_INSTALL_VM";
    public const string ConsentRefFlag = "--consent-ref";
    public const string DeclineFlag = "--decline";
    public const int MaxConsentReferenceLength = 120;

    public static InstallApproval Check(string[] args, Func<string, string?>? env)
    {
        args ??= Array.Empty<string>();
        bool flag = Array.IndexOf(args, Flag) >= 0;
        bool decline = Array.IndexOf(args, DeclineFlag) >= 0;
        string? value = env?.Invoke(EnvVar);
        bool envOk = string.Equals(value?.Trim(), "1", StringComparison.Ordinal);
        string? reference = null;
        for (int i = 0; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], ConsentRefFlag, StringComparison.Ordinal))
            {
                reference = args[i + 1]?.Trim();
                break;
            }
        }
        bool referenceValid = IsSafeConsentReference(reference);

        string detail;
        bool approved;
        if (decline)
        {
            approved = false;
            detail = "the local user declined the installation (--decline); nothing is changed";
        }
        else if (!flag || !envOk)
        {
            approved = false;
            detail = "requires both --vm-install-approved and HM_INSTALL_VM=1";
        }
        else if (!referenceValid)
        {
            approved = false;
            detail = "--consent-ref with a non-empty opaque consent reference (1..120 chars, no control characters) is required";
        }
        else
        {
            approved = true;
            detail = "explicitly approved for a disposable VM only";
        }

        return new InstallApproval
        {
            FlagPresent = flag,
            EnvPresent = envOk,
            DeclineRequested = decline,
            ConsentReference = reference,
            ConsentReferenceValid = referenceValid,
            Approved = approved,
            Detail = detail,
        };
    }

    public static bool IsSafeConsentReference(string? reference)
    {
        if (string.IsNullOrWhiteSpace(reference)) return false;
        string trimmed = reference.Trim();
        if (trimmed.Length < 1 || trimmed.Length > MaxConsentReferenceLength) return false;
        foreach (char c in trimmed)
            if (char.IsControl(c)) return false;
        return true;
    }

    public static string RefusalStatus(InstallApproval approval)
    {
        if (approval.DeclineRequested) return "CONSENT_DECLINED";
        return "NOT_APPROVED";
    }

    public static Dictionary<string, object?> Describe(InstallApproval approval) => new()
    {
        ["vmInstallApprovedFlag"] = approval.FlagPresent,
        ["hmInstallVmEnv"] = approval.EnvPresent,
        ["consentReferencePresent"] = approval.ConsentReferenceValid,
        ["consentDeclined"] = approval.DeclineRequested,
        ["approved"] = approval.Approved,
        ["state"] = approval.DeclineRequested ? "declined" : (approval.Approved ? "approved" : "not-approved"),
        ["detail"] = approval.Detail,
    };
}
