<#
.SYNOPSIS
  Builds the isolated RP-01A.3 HIDMaestro POC harness in a temporary staging
  copy and outputs the binaries to a temporary folder.

.DESCRIPTION
  Nothing is built inside the repository and nothing is installed on the host.
  The pinned CRAFTCODE-LINK HIDMaestro fork and the harness sources are copied
  into -StageRoot (temp), the x64 UMDF2-only fork build runs there with the
  portable .NET SDK and WDK from temp, and the harness is built with a project
  reference to the staged HIDMaestro.Core (Release x64). Outputs go to -OutDir
  (temp). No driver, certificate, package, service, registry key or trust-store
  entry is touched.

  Fork build switches (child process env only):
    HMSkipArm64=true, HMSkipUsbip=true, HMSkipOpenVr=true, HMRuntimeProfileAllowlist=true
#>
[CmdletBinding()]
param(
    [string]$StageRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\hidmaestro-poc-build'),
    [string]$OutDir = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\hidmaestro-poc-out'),
    [string]$InstallerOutDir = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\hidmaestro-installer-out'),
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
$forkSrc = Join-Path $repoRoot 'third-party-sources\HIDMaestro'
$pocSrc = $PSScriptRoot
$installerSrc = Join-Path $repoRoot 'native\virtual-input\hidmaestro-installer'
$dotnet = Join-Path $DotnetRoot 'dotnet.exe'
$stageFork = Join-Path $StageRoot 'third-party-sources\HIDMaestro'
$stagePoc = Join-Path $StageRoot 'native\virtual-input\hidmaestro-poc'
$stageInstaller = Join-Path $StageRoot 'native\virtual-input\hidmaestro-installer'
$pocProj = Join-Path $stagePoc 'CraftCodeLink.HIDMaestro.Poc.csproj'
$installerProj = Join-Path $stageInstaller 'CraftCodeLink.HIDMaestro.Installer.csproj'

foreach ($required in @(
    $forkSrc,
    (Join-Path $forkSrc 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj'),
    (Join-Path $forkSrc 'scripts\build_all.cmd'),
    $dotnet,
    $WdkRoot
)) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Prerequisite missing: $required" }
}

$startedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$processIdsBefore = @(Get-Process -Name 'VBCSCompiler', 'MSBuild' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)

$reuseNative = [bool]$SkipNative -and
    (Test-Path -LiteralPath (Join-Path $stageFork 'build\HIDMaestro.dll')) -and
    (Test-Path -LiteralPath (Join-Path $stageFork 'build\hidmaestro.inf')) -and
    (Test-Path -LiteralPath (Join-Path $stageFork 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj'))

Write-Host "[1/4] Staging sources into $StageRoot"
if ($reuseNative) {
    Write-Host '      reusing the staged fork and its native payload (-SkipNative)'
    if (Test-Path -LiteralPath $stagePoc) { Remove-Item -LiteralPath $stagePoc -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Split-Path $stagePoc -Parent) | Out-Null
    Copy-Item -LiteralPath $pocSrc -Destination $stagePoc -Recurse -Force
} else {
    if (Test-Path -LiteralPath $stageFork) { Remove-Item -LiteralPath $stageFork -Recurse -Force }
    if (Test-Path -LiteralPath $stagePoc) { Remove-Item -LiteralPath $stagePoc -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Split-Path $stageFork -Parent) | Out-Null
    New-Item -ItemType Directory -Force -Path (Split-Path $stagePoc -Parent) | Out-Null
    Copy-Item -LiteralPath $forkSrc -Destination $stageFork -Recurse -Force
    Copy-Item -LiteralPath $pocSrc -Destination $stagePoc -Recurse -Force
}
if ($stageInstaller -and (Test-Path -LiteralPath $stageInstaller)) { Remove-Item -LiteralPath $stageInstaller -Recurse -Force }
if (Test-Path -LiteralPath $installerSrc) {
    New-Item -ItemType Directory -Force -Path (Split-Path $stageInstaller -Parent) | Out-Null
    Copy-Item -LiteralPath $installerSrc -Destination $stageInstaller -Recurse -Force
}
# Drop any build output that could have been copied from the harness/installer folders.
foreach ($junk in @((Join-Path $stagePoc 'bin'), (Join-Path $stagePoc 'obj'), (Join-Path $stageInstaller 'bin'), (Join-Path $stageInstaller 'obj'))) {
    if (Test-Path -LiteralPath $junk) { Remove-Item -LiteralPath $junk -Recurse -Force }
}

# Child-process-only environment: no machine, user or persistent PATH changes.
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

$buildLog = Join-Path $StageRoot 'build_all.log'
$harnessLog = Join-Path $StageRoot 'harness-build.log'
$nativeCode = 0

if ($reuseNative) {
    Write-Host '[2/4] Native payload build skipped (-SkipNative; staged temp payload exists)'
} else {
    Write-Host '[2/4] Building x64 UMDF2-only fork payload in temp (scripts\build_all.cmd)'
    Push-Location $stageFork
    try {
        $nativeOut = & cmd.exe /c 'scripts\build_all.cmd' 2>&1
        $nativeCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    $nativeOut | Set-Content -LiteralPath $buildLog -Encoding UTF8
    if ($nativeCode -ne 0) {
        $nativeOut | Select-Object -Last 30 | Write-Host
        throw "Native payload build failed with exit code $nativeCode (log: $buildLog)"
    }
}

Write-Host "[3/4] Building harness ($Configuration, x64) -> $OutDir"
if (Test-Path -LiteralPath $OutDir) { Remove-Item -LiteralPath $OutDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
Push-Location $stagePoc
try {
    $harnessOut = & $dotnet build $pocProj -c $Configuration -o $OutDir --nologo -v minimal -p:UseSharedCompilation=false 2>&1
    $harnessCode = $LASTEXITCODE
} finally {
    Pop-Location
}
$harnessOut | Set-Content -LiteralPath $harnessLog -Encoding UTF8
if ($harnessCode -ne 0) {
    $harnessOut | Select-Object -Last 40 | Write-Host
    throw "Harness build failed with exit code $harnessCode (log: $harnessLog)"
}

Write-Host "[3b/4] Building explicit installer ($Configuration, x64) -> $InstallerOutDir"
$installerLog = Join-Path $StageRoot 'installer-build.log'
$installerCode = 0
$installerOut = @()
if (Test-Path -LiteralPath $installerProj) {
    if (Test-Path -LiteralPath $InstallerOutDir) { Remove-Item -LiteralPath $InstallerOutDir -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $InstallerOutDir | Out-Null
    Push-Location $stageInstaller
    try {
        $installerOut = & $dotnet build $installerProj -c $Configuration -o $InstallerOutDir --nologo -v minimal -p:UseSharedCompilation=false 2>&1
        $installerCode = $LASTEXITCODE
    } finally {
        Pop-Location
    }
    $installerOut | Set-Content -LiteralPath $installerLog -Encoding UTF8
    if ($installerCode -ne 0) {
        $installerOut | Select-Object -Last 40 | Write-Host
        throw "Installer build failed with exit code $installerCode (log: $installerLog)"
    }
}

Write-Host '[4/4] Recording artifacts'
$exePath = Join-Path $OutDir 'CraftCodeLink.HIDMaestro.Poc.exe'
$dllPath = Join-Path $OutDir 'CraftCodeLink.HIDMaestro.Poc.dll'
if (-not (Test-Path -LiteralPath $exePath) -or -not (Test-Path -LiteralPath $dllPath)) {
    throw "Harness outputs missing in $OutDir"
}

$artifacts = @()
foreach ($file in (Get-ChildItem -LiteralPath $OutDir -File | Sort-Object Name)) {
    $artifacts += [ordered]@{
        name   = $file.Name
        bytes  = $file.Length
        sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
}
$installerArtifacts = @()
if (Test-Path -LiteralPath (Join-Path $InstallerOutDir 'CraftCodeLink.HIDMaestro.Installer.exe')) {
    foreach ($file in (Get-ChildItem -LiteralPath $InstallerOutDir -File | Sort-Object Name)) {
        $installerArtifacts += [ordered]@{
            name   = $file.Name
            bytes  = $file.Length
            sha256 = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
        }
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
    schema           = 'rp01a3-harness-build-v1'
    startedAtUtc     = $startedAt
    finishedAtUtc    = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    stageRoot        = $StageRoot
    outDir           = $OutDir
    configuration    = $Configuration
    platform         = 'x64'
    dotnetSdk        = $dotnetVersion
    flags            = [ordered]@{
        HMSkipArm64              = $env:HMSkipArm64
        HMSkipUsbip              = $env:HMSkipUsbip
        HMSkipOpenVr             = $env:HMSkipOpenVr
        HMRuntimeProfileAllowlist = $env:HMRuntimeProfileAllowlist
        HM_WDK_ROOT              = $env:HM_WDK_ROOT
        HM_STAMP_TIME            = $env:HM_STAMP_TIME
        NuGetPackages            = $env:NUGET_PACKAGES
    }
    nativeBuild      = [ordered]@{ exitCode = $nativeCode; skipped = $reuseNative; log = $buildLog }
    harnessBuild     = [ordered]@{ exitCode = $harnessCode; log = $harnessLog }
    artifacts        = $artifacts
    installerBuild   = [ordered]@{ exitCode = $installerCode; outDir = $InstallerOutDir; log = $installerLog; executed = (Test-Path -LiteralPath $installerProj) }
    installerArtifacts = $installerArtifacts
    leftoverCompilerProcessesStopped = $stopped
    note             = 'Temp-only staging/build. No install, certificate, service, registry or trust-store change.'
}
$infoPath = Join-Path $StageRoot 'build-info.json'
$info | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $infoPath -Encoding UTF8

Write-Host "BUILD OK: $exePath"
Write-Host "Build info: $infoPath"
Write-Host "dotnet SDK: $dotnetVersion; nativeExit=$nativeCode; harnessExit=$harnessCode; leftoverStopped=$($stopped.Count)"
