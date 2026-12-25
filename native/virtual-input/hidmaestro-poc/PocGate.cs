using System;

namespace CraftCodeLink.HIDMaestroPoc;

internal sealed class PocApproval
{
    public bool Approved { get; init; }
    public bool FlagPresent { get; init; }
    public bool EnvPresent { get; init; }
    public string Detail { get; init; } = "";
}

/// <summary>
/// Hard gates for the VM POC. Both the command-line flag
/// <c>--vm-poc-approved</c> and the environment marker <c>HM_POC_VM=1</c>
/// are required. Nothing here touches the machine.
/// </summary>
internal static class PocGate
{
    public const string Flag = "--vm-poc-approved";
    public const string EnvVar = "HM_POC_VM";

    public static PocApproval CheckApproval(string[] args) => CheckApproval(args, Environment.GetEnvironmentVariable);

    public static PocApproval CheckApproval(string[] args, Func<string, string?>? env)
    {
        bool flag = args != null && Array.IndexOf(args, Flag) >= 0;
        string? value = env?.Invoke(EnvVar);
        bool envOk = string.Equals(value?.Trim(), "1", StringComparison.Ordinal);
        bool approved = flag && envOk;
        return new PocApproval
        {
            Approved = approved,
            FlagPresent = flag,
            EnvPresent = envOk,
            Detail = approved
                ? "approved for an explicitly consented disposable VM only"
                : "requires both --vm-poc-approved and HM_POC_VM=1",
        };
    }
}
