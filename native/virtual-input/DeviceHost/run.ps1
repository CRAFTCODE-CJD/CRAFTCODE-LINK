<#
.SYNOPSIS
  Runs the already-built RP-03 DeviceHost from the temporary output folder.

.EXAMPLE
  .\run.ps1 --mock --lease-ms 180
  .\run.ps1 --selftest
  .\run.ps1 --probe-only
  .\run.ps1 --allow-real-backend

.NOTES
  No driver is installed by this script. --mock never touches HIDMaestro.
  --allow-real-backend only uses the runtime-only path: on a host without a
  READY/trusted driver it returns typed NEEDS_INSTALL/INCOMPATIBLE and never
  creates HMContext. Production creation/runtime tests require the separately
  approved disposable VM.
#>
[CmdletBinding()]
param(
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$ArgsList = @(),
    [string]$OutDir = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\devicehost-out'),
    [string]$DotnetRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\dotnet10')
)

$ErrorActionPreference = 'Stop'
$dll = Join-Path $OutDir 'CraftCodeLink.DeviceHost.dll'
if (-not (Test-Path -LiteralPath $dll)) { throw "DeviceHost is not built: $dll (run build.ps1 first)" }
$dotnet = Join-Path $DotnetRoot 'dotnet.exe'
if (-not (Test-Path -LiteralPath $dotnet)) { throw "Portable dotnet not found: $dotnet" }

$env:DOTNET_ROOT = $DotnetRoot
$env:PATH = $DotnetRoot + ';' + $env:PATH
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'

& $dotnet $dll @ArgsList
exit $LASTEXITCODE
