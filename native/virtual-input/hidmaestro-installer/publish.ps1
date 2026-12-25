<#
.SYNOPSIS
  Publishes the self-contained self-signed explicit HIDMaestro installer for the LINK UI.

.DESCRIPTION
  Builds a fresh staging copy in temp, publishes the C# explicit installer as
  a normal self-contained win-x64 folder (apphost exe + .NET runtime DLLs +
  pinned HIDMaestro.Core; no PublishSingleFile/self-extraction;
  PrewarmGameInputService=false is fixed in Program.cs), and copies the runtime
  files (without .pdb) plus uninstall-hidmaestro.ps1 into the output directory
  (default: <repo>\bin\hidmaestro):
    CraftCodeLink.HIDMaestro.Installer.exe (with companion runtime files)
    uninstall-hidmaestro.ps1
  No driver, certificate, service, registry or trust-store entry is touched.
#>
[CmdletBinding()]
param(
    [string]$OutDir = '',
    [string]$StageRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\hidmaestro-installer-stage'),
    [string]$ForkStageRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\hidmaestro-fork-stage'),
    [string]$DotnetRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\dotnet10'),
    [string]$WdkRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\wdk-nuget\microsoft.windows.wdk.x64.10.0.26100.6584\c'),
    [string]$NugetPackages = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\nuget-packages'),
    [string]$DotnetHome = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\dotnet-home'),
    [string]$StampTime = '',
    [switch]$SkipNative
)

$ErrorActionPreference = 'Stop'

# Optional overrides so the scripts work for any user/machine; the defaults
# above resolve under the current user's temp folder (opencode\*).
if ($env:CRAFTCODE_DOTNET_ROOT) { $DotnetRoot = $env:CRAFTCODE_DOTNET_ROOT }
if ($env:CRAFTCODE_WDK_ROOT) { $WdkRoot = $env:CRAFTCODE_WDK_ROOT }
if ($env:CRAFTCODE_NUGET_PACKAGES) { $NugetPackages = $env:CRAFTCODE_NUGET_PACKAGES }
if ($env:CRAFTCODE_FORK_STAGE) { $ForkStageRoot = $env:CRAFTCODE_FORK_STAGE }

$repoRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..'))
if (-not $OutDir) { $OutDir = Join-Path $repoRoot 'bin\hidmaestro' }
$OutDir = [IO.Path]::GetFullPath($OutDir)
$appVersion = (Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw | ConvertFrom-Json).version
if ($appVersion -notmatch '^\d+\.\d+\.\d+$') { throw "Unexpected package.json version: $appVersion" }
$fileVersion = "$appVersion.0"
$installerSrc = $PSScriptRoot
$forkRepo = Join-Path $repoRoot 'third-party-sources\HIDMaestro'
$dotnet = Join-Path $DotnetRoot 'dotnet.exe'
$stageInstaller = Join-Path $StageRoot 'native\virtual-input\hidmaestro-installer'
$installerProj = Join-Path $stageInstaller 'CraftCodeLink.HIDMaestro.Installer.csproj'
$publishDir = Join-Path $StageRoot 'publish'

foreach ($required in @($installerSrc, $dotnet)) {
    if (-not (Test-Path -LiteralPath $required)) { throw "Prerequisite missing: $required" }
}

$processIdsBefore = @(Get-Process -Name 'VBCSCompiler', 'MSBuild' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$startedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')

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

# Use a shared temp stage for the pinned repository fork. Sources are synced
# from the repository fork on every run (keeping build\ payload if present) so
# a stale temp fork can never be compiled silently; build the x64 UMDF2-only
# native payload in temp when it is missing.
$buildFork = if ($ForkStageRoot) { $ForkStageRoot } else { Join-Path $StageRoot 'third-party-sources\HIDMaestro' }
if (-not (Test-Path -LiteralPath (Join-Path $buildFork 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj'))) {
    if (Test-Path -LiteralPath $buildFork) { Remove-Item -LiteralPath $buildFork -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Split-Path $buildFork -Parent) | Out-Null
    Copy-Item -LiteralPath $forkRepo -Destination $buildFork -Recurse -Force
} else {
    # Mirror the fork sources: remove stale files first (keeping the built
    # native payload in build\) so a file deleted in the repository can never
    # linger in temp and be compiled silently.
    Get-ChildItem -LiteralPath $buildFork -Force | Where-Object { $_.Name -ne 'build' } | ForEach-Object {
        Remove-Item -LiteralPath $_.FullName -Recurse -Force
    }
    Get-ChildItem -LiteralPath $forkRepo -Force | ForEach-Object {
        if ($_.Name -eq 'build') { return }
        Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $buildFork $_.Name) -Recurse -Force
    }
}
$coreProj = Join-Path $buildFork 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj'
if (-not (Test-Path -LiteralPath (Join-Path $buildFork 'build\HIDMaestro.dll'))) {
    if ($SkipNative) { throw "-SkipNative requested but staged fork payload is missing in $buildFork" }
    Write-Host "[1/4] Building x64 UMDF2-only fork payload in temp"
    Push-Location $buildFork
    try { $nativeOut = & cmd.exe /c 'scripts\build_all.cmd' 2>&1; $nativeCode = $LASTEXITCODE }
    finally { Pop-Location }
    if ($nativeCode -ne 0) { $nativeOut | Select-Object -Last 30 | Write-Host; throw "Native payload build failed with exit code $nativeCode" }
    Write-Host '[1/4] Native payload built'
} else {
    Write-Host "[1/4] Using staged fork payload: $buildFork"
}

Write-Host "[2/4] Staging fresh installer sources into $stageInstaller"
if (Test-Path -LiteralPath $stageInstaller) { Remove-Item -LiteralPath $stageInstaller -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Split-Path $stageInstaller -Parent) | Out-Null
Copy-Item -LiteralPath $installerSrc -Destination $stageInstaller -Recurse -Force
foreach ($junk in @((Join-Path $stageInstaller 'bin'), (Join-Path $stageInstaller 'obj'), (Join-Path $stageInstaller 'Resources'))) {
    if (Test-Path -LiteralPath $junk) { Remove-Item -LiteralPath $junk -Recurse -Force }
}

Write-Host "[3/4] Publishing self-contained x64 installer folder (no single-file) -> $publishDir"
if (Test-Path -LiteralPath $publishDir) { Remove-Item -LiteralPath $publishDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $publishDir | Out-Null
Push-Location $stageInstaller
try {
    # Deliberately NO PublishSingleFile / EnableCompressionInSingleFile /
    # IncludeNativeLibrariesForSelfExtract: the SmartScreen/reputation stage
    # ships a normal self-contained folder (apphost + runtime DLLs) so the
    # installer does not self-extract native libraries to temp at launch.
    $publishOut = & $dotnet publish $installerProj -c Release -r win-x64 --self-contained true -o $publishDir --nologo -v minimal `
        '-p:UseSharedCompilation=false' '-p:DebugType=None' '-p:DebugSymbols=false' `
        "-p:Version=$appVersion" "-p:FileVersion=$fileVersion" "-p:AssemblyVersion=$fileVersion" "-p:InformationalVersion=$appVersion" `
        "-p:HIDMaestroCoreProject=$coreProj" 2>&1
    $publishCode = $LASTEXITCODE
} finally { Pop-Location }
$publishLog = Join-Path $StageRoot 'installer-publish.log'
$publishOut | Set-Content -LiteralPath $publishLog -Encoding UTF8
if ($publishCode -ne 0) {
    $publishOut | Select-Object -Last 40 | Write-Host
    throw "Installer publish failed with exit code $publishCode (log: $publishLog)"
}

$publishedExe = Join-Path $publishDir 'CraftCodeLink.HIDMaestro.Installer.exe'
if (-not (Test-Path -LiteralPath $publishedExe)) { throw "Published installer missing: $publishedExe (LINK_PUBLISH_FILE_MISSING)" }
$brandScript = Join-Path $repoRoot 'scripts\brand-dotnet-exe.cjs'
& node $brandScript $publishedExe 'CRAFTCODE LINK HIDMaestro Installer' $appVersion
if ($LASTEXITCODE -ne 0) { throw "Installer PE metadata branding failed (LINK_PE_METADATA_INVALID)" }

foreach ($required in @('CraftCodeLink.HIDMaestro.Installer.exe','CraftCodeLink.HIDMaestro.Installer.dll','CraftCodeLink.HIDMaestro.Installer.runtimeconfig.json','CraftCodeLink.HIDMaestro.Installer.deps.json','HIDMaestro.Core.dll','coreclr.dll')) {
    $requiredPath = Join-Path $publishDir $required
    if (-not (Test-Path -LiteralPath $requiredPath)) { throw "Published installer file missing: $required (LINK_PUBLISH_FILE_MISSING)" }
}

Write-Host "[4/4] Copying self-contained installer folder to $OutDir"
if (Test-Path -LiteralPath $OutDir) { Remove-Item -LiteralPath $OutDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$publishedFiles = @(Get-ChildItem -LiteralPath $publishDir -Recurse -File | Where-Object { $_.Extension -notin @('.pdb') })
foreach ($item in $publishedFiles) {
    $relative = $item.FullName.Substring($publishDir.Length).TrimStart('\')
    $destination = Join-Path $OutDir $relative
    New-Item -ItemType Directory -Force -Path (Split-Path $destination -Parent) | Out-Null
    Copy-Item -LiteralPath $item.FullName -Destination $destination -Force
}
$targetExe = Join-Path $OutDir 'CraftCodeLink.HIDMaestro.Installer.exe'
$targetPs1 = Join-Path $OutDir 'uninstall-hidmaestro.ps1'
if (-not (Test-Path -LiteralPath $targetExe)) { throw "Installer output missing: $targetExe (LINK_PUBLISH_COPY_FAILED)" }
Copy-Item -LiteralPath (Join-Path $installerSrc 'uninstall-hidmaestro.ps1') -Destination $targetPs1 -Force

$processIdsAfter = @(Get-Process -Name 'VBCSCompiler', 'MSBuild' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$newIds = @($processIdsAfter | Where-Object { $processIdsBefore -notcontains $_ })
$stopped = @()
foreach ($id in $newIds) { try { Stop-Process -Id $id -Force -ErrorAction Stop; $stopped += $id } catch { } }

foreach ($file in @((Get-Item -LiteralPath $targetExe), (Get-Item -LiteralPath $targetPs1))) {
    $hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-Host ("{0}  {1} bytes  sha256={2}" -f $file.FullName, $file.Length, $hash)
}
Write-Host ("HIDMaestro installer folder published in {0}: {1} files (version {2}, started {3}, leftover compiler processes stopped: {4}); PrewarmGameInputService=false." -f $OutDir, $publishedFiles.Count, $appVersion, $startedAt, $stopped.Count)
