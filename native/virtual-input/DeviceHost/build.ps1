<#
.SYNOPSIS
  Builds the RP-03 DeviceHost (C# .NET 10 x64) in a temporary staging copy.

.DESCRIPTION
  Nothing is built inside the repository and nothing is installed on the host.
  DeviceHost sources are copied into -StageRoot (temp). The project references
  the already staged runtime-only HIDMaestro.Core fork in temp (default:
  hidmaestro-poc-build) or, when absent, a temp copy of the pinned fork.
  Outputs go to -OutDir (temp). No driver, certificate, package, service,
  registry key or trust-store entry is touched. No --mock/--selftest process is
  started by this script.
#>
[CmdletBinding()]
param(
    [string]$StageRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\devicehost-build'),
    [string]$OutDir = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\devicehost-out'),
    [string]$ForkStageRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\hidmaestro-poc-build\third-party-sources\HIDMaestro'),
    [ValidateSet('Release', 'Debug')]
    [string]$Configuration = 'Release',
    [string]$DotnetRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\dotnet10'),
    [string]$WdkRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\wdk-nuget\microsoft.windows.wdk.x64.10.0.26100.6584\c'),
    [string]$NugetPackages = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\nuget-packages'),
    [string]$DotnetHome = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\dotnet-home'),
    [string]$StampTime = '',
    [switch]$SkipNative
)

$ErrorActionPreference = 'Stop'

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
$hostSrc = $PSScriptRoot
$forkRepo = Join-Path $repoRoot 'third-party-sources\HIDMaestro'
$dotnet = Join-Path $DotnetRoot 'dotnet.exe'
$stageHostRoot = Join-Path $StageRoot 'native\virtual-input\DeviceHost'
$hostProj = Join-Path $stageHostRoot 'CraftCodeLink.DeviceHost.csproj'

foreach ($required in @($forkRepo, (Join-Path $forkRepo 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj'), $dotnet)) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Prerequisite missing: $required" }
}

$startedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$processIdsBefore = @(Get-Process -Name 'VBCSCompiler', 'MSBuild' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)

# Fork staging: prefer the already built temp stage used by RP-01A; otherwise
# fall back to a temp copy of the pinned repository fork and build its payload.
if (Test-Path -LiteralPath (Join-Path $ForkStageRoot 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj')) {
    $stageFork = $ForkStageRoot
} else {
    $stageFork = Join-Path $StageRoot 'third-party-sources\HIDMaestro'
    if (-not (Test-Path -LiteralPath (Join-Path $stageFork 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj'))) {
        if (Test-Path -LiteralPath $stageFork) { Remove-Item -LiteralPath $stageFork -Recurse -Force }
        New-Item -ItemType Directory -Force -Path (Split-Path $stageFork -Parent) | Out-Null
        Copy-Item -LiteralPath $forkRepo -Destination $stageFork -Recurse -Force
    }
}
$coreProj = Join-Path $stageFork 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj'

# Child-process-only environment: no machine or user PATH/registry changes.
$env:HMSkipArm64 = 'true'
$env:HMSkipUsbip = 'true'
$env:HMSkipOpenVr = 'true'
$env:HMRuntimeProfileAllowlist = 'true'
$env:HM_WDK_ROOT = $WdkRoot
if ($StampTime) { $env:HM_STAMP_TIME = $StampTime } else { Remove-Item Env:HM_STAMP_TIME -ErrorAction SilentlyContinue }
$env:DOTNET_ROOT = $DotnetRoot
$env:PATH = $DotnetRoot + ';' + $env:PATH
$env:DOTNET_CLI_HOME = $DotnetHome
$env:NUGET_PACKAGES = $NugetPackages
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'
$env:UseSharedCompilation = 'false'
$env:MSBUILDDISABLENODEREUSE = '1'
$env:DOTNET_CLI_DO_NOT_USE_MSBUILD_SERVER = '1'

$nativeSkipped = $true
if (-not (Test-Path -LiteralPath (Join-Path $stageFork 'build\HIDMaestro.dll')) -or
    -not (Test-Path -LiteralPath (Join-Path $stageFork 'build\hidmaestro.inf'))) {
    if ($SkipNative) { throw "-SkipNative requested but staged fork payload is missing in $stageFork" }
    if (-not (Test-Path -LiteralPath (Join-Path $stageFork 'scripts\build_all.cmd'))) {
        throw "Staged fork lacks scripts\build_all.cmd and native payload: $stageFork"
    }
    Write-Host "[1/3] Building x64 UMDF2-only fork payload in temp"
    Push-Location $stageFork
    try {
        $nativeOut = & cmd.exe /c 'scripts\build_all.cmd' 2>&1
        $nativeCode = $LASTEXITCODE
    } finally { Pop-Location }
    $nativeOut | Set-Content -LiteralPath (Join-Path $StageRoot 'native-build.log') -Encoding UTF8
    if ($nativeCode -ne 0) { throw "Native payload build failed with exit code $nativeCode" }
    $nativeSkipped = $false
}

Write-Host "[2/3] Staging DeviceHost sources into $stageHostRoot"
if (Test-Path -LiteralPath $stageHostRoot) { Remove-Item -LiteralPath $stageHostRoot -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Split-Path $stageHostRoot -Parent) | Out-Null
Copy-Item -LiteralPath $hostSrc -Destination $stageHostRoot -Recurse -Force
foreach ($junk in @((Join-Path $stageHostRoot 'bin'), (Join-Path $stageHostRoot 'obj'))) {
    if (Test-Path -LiteralPath $junk) { Remove-Item -LiteralPath $junk -Recurse -Force }
}

Write-Host "[3/3] Building DeviceHost ($Configuration, x64) -> $OutDir"
if (Test-Path -LiteralPath $OutDir) { Remove-Item -LiteralPath $OutDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
Push-Location $stageHostRoot
try {
    $buildOut = & $dotnet build $hostProj -c $Configuration -o $OutDir --nologo -v minimal `
        '-p:UseSharedCompilation=false' "-p:HIDMaestroCoreProject=$coreProj" 2>&1
    $buildCode = $LASTEXITCODE
} finally { Pop-Location }
$buildLog = Join-Path $StageRoot 'devicehost-build.log'
$buildOut | Set-Content -LiteralPath $buildLog -Encoding UTF8
if ($buildCode -ne 0) {
    $buildOut | Select-Object -Last 50 | Write-Host
    throw "DeviceHost build failed with exit code $buildCode (log: $buildLog)"
}

$dllPath = Join-Path $OutDir 'CraftCodeLink.DeviceHost.dll'
$exePath = Join-Path $OutDir 'CraftCodeLink.DeviceHost.exe'
if (-not (Test-Path -LiteralPath $dllPath)) { throw "DeviceHost output missing: $dllPath" }

$artifacts = @()
foreach ($file in (Get-ChildItem -LiteralPath $OutDir -File | Sort-Object Name)) {
    $artifacts += [ordered]@{
        name   = $file.Name
        bytes  = $file.Length
        sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
}

$processIdsAfter = @(Get-Process -Name 'VBCSCompiler', 'MSBuild' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$newIds = @($processIdsAfter | Where-Object { $processIdsBefore -notcontains $_ })
$stopped = @()
foreach ($id in $newIds) {
    try { Stop-Process -Id $id -Force -ErrorAction Stop; $stopped += $id } catch { }
}

$dotnetVersion = (& $dotnet --version) | Select-Object -First 1
$info = [ordered]@{
    schema            = 'rp03-devicehost-build-v1'
    startedAtUtc      = $startedAt
    finishedAtUtc     = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    stageRoot         = $StageRoot
    outDir            = $OutDir
    forkStageRoot     = $stageFork
    configuration     = $Configuration
    platform          = 'x64'
    dotnetSdk         = $dotnetVersion
    nativeBuildSkipped = $nativeSkipped
    build             = [ordered]@{ exitCode = $buildCode; log = $buildLog }
    artifacts         = $artifacts
    leftoverCompilerProcessesStopped = $stopped
    note              = 'Temp-only staging/build. Binary artifacts stay in temp; not added to resources/app/bin or install-integrity.'
}
$infoPath = Join-Path $StageRoot 'devicehost-build-info.json'
$info | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $infoPath -Encoding UTF8
Write-Host "BUILD OK: $dllPath"
Write-Host "Build info: $infoPath (exit=$buildCode, dotnet=$dotnetVersion, leftoversStopped=$($stopped.Count))"
