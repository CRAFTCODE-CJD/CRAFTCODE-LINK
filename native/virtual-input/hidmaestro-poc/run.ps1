<#
.SYNOPSIS
  Runs the already-built RP-01A.3 harness from the temporary output folder.

.EXAMPLE
  .\run.ps1 probe
  .\run.ps1 observe
  .\run.ps1 selftest
  .\run.ps1 snapshot
  .\run.ps1 watch --seconds 3
  .\run.ps1 poc                      # refused (NOT_APPROVED) unless both VM gates are set

.NOTES
  The `poc` mode additionally requires HM_POC_VM=1 in the environment, a
  READY/trusted installed HIDMaestro UMDF2 driver, elevation and
  --vm-poc-approved. Use it only in an owner-approved disposable VM.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Mode,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Rest = @(),
    [string]$OutDir = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\hidmaestro-poc-out'),
    [string]$DotnetRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\dotnet10')
)

$ErrorActionPreference = 'Stop'
$dll = Join-Path $OutDir 'CraftCodeLink.HIDMaestro.Poc.dll'
if (-not (Test-Path -LiteralPath $dll)) { throw "Harness is not built: $dll (run build.ps1 first)" }
$dotnet = Join-Path $DotnetRoot 'dotnet.exe'
if (-not (Test-Path -LiteralPath $dotnet)) { throw "Portable dotnet not found: $dotnet" }

$env:DOTNET_ROOT = $DotnetRoot
$env:PATH = $DotnetRoot + ';' + $env:PATH
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'

& $dotnet $dll $Mode @Rest
exit $LASTEXITCODE
