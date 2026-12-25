<#
.SYNOPSIS
  Runs the already-built explicit HIDMaestro installer from the temporary output folder.

.EXAMPLE
  .\run.ps1 plan
  .\run.ps1 selftest
  .\run.ps1 install --decline
  $env:HM_INSTALL_VM='1'; .\run.ps1 install --vm-install-approved --consent-ref 'vm-l1:2026-12-24:owner-approved'

.NOTES
  `install` requires --vm-install-approved, HM_INSTALL_VM=1, --consent-ref,
  elevation and a READY-capable x64 UMDF2 probe. Use it only in an
  owner-approved disposable VM. No consent -> refused before HMContext.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Mode,
    [Parameter(ValueFromRemainingArguments = $true)]
    [string[]]$Rest = @(),
    [string]$OutDir = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\hidmaestro-installer-out'),
    [string]$DotnetRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\dotnet10')
)

$ErrorActionPreference = 'Stop'
$dll = Join-Path $OutDir 'CraftCodeLink.HIDMaestro.Installer.dll'
if (-not (Test-Path -LiteralPath $dll)) { throw "Installer is not built: $dll (run ..\hidmaestro-poc\build.ps1 first)" }
$dotnet = Join-Path $DotnetRoot 'dotnet.exe'
if (-not (Test-Path -LiteralPath $dotnet)) { throw "Portable dotnet not found: $dotnet" }

$env:DOTNET_ROOT = $DotnetRoot
$env:PATH = $DotnetRoot + ';' + $env:PATH
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'

& $dotnet $dll $Mode @Rest
exit $LASTEXITCODE
