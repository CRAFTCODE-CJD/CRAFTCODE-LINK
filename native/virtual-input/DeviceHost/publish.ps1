<#
.SYNOPSIS
  Publishes the bundled real-backend DeviceHost for the LINK Windows app.

.DESCRIPTION
  Stages a fresh copy of native/virtual-input/DeviceHost in temp, publishes it
  as a normal self-contained win-x64 folder (apphost exe + .NET runtime DLLs +
  pinned runtime-only HIDMaestro.Core; no PublishSingleFile/self-extraction),
  and copies the runtime files (without .pdb) into the output directory
  (default: <repo>\bin\devicehost). No driver, certificate, service, registry
  key, trust-store entry or machine setting is touched, and nothing is built
  inside the repository. The app starts this executable from
  resources/app/bin/devicehost with --allow-real-backend.
#>
[CmdletBinding()]
param(
    [string]$OutDir = '',
    [string]$StageRoot = (Join-Path ([IO.Path]::GetTempPath()) 'opencode\devicehost-publish-stage'),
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
if (-not $OutDir) { $OutDir = Join-Path $repoRoot 'bin\devicehost' }
$OutDir = [IO.Path]::GetFullPath($OutDir)
$appVersion = (Get-Content -LiteralPath (Join-Path $repoRoot 'package.json') -Raw | ConvertFrom-Json).version
if ($appVersion -notmatch '^\d+\.\d+\.\d+$') { throw "Unexpected package.json version: $appVersion" }
$fileVersion = "$appVersion.0"
$hostSrc = $PSScriptRoot
$forkRepo = Join-Path $repoRoot 'third-party-sources\HIDMaestro'
$dotnet = Join-Path $DotnetRoot 'dotnet.exe'
$stageHost = Join-Path $StageRoot 'native\virtual-input\DeviceHost'
$hostProj = Join-Path $stageHost 'CraftCodeLink.DeviceHost.csproj'
$publishDir = Join-Path $StageRoot 'publish'

foreach ($required in @($hostSrc, (Join-Path $forkRepo 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj'), $dotnet)) {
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
if (-not (Test-Path -LiteralPath (Join-Path $buildFork 'build\HIDMaestro.dll'))) {
    if ($SkipNative) { throw "-SkipNative requested but staged fork payload is missing in $buildFork" }
    Write-Host "[1/4] Building x64 UMDF2-only fork payload in temp"
    Push-Location $buildFork
    try { $nativeOut = & cmd.exe /c 'scripts\build_all.cmd' 2>&1; $nativeCode = $LASTEXITCODE }
    finally { Pop-Location }
    if ($nativeCode -ne 0) { $nativeOut | Select-Object -Last 30 | Write-Host; throw "Native payload build failed with exit code $nativeCode" }
    Write-Host '[1/4] Native payload built'
}
$coreProj = Join-Path $buildFork 'sdk\HIDMaestro.Core\HIDMaestro.Core.csproj'

Write-Host "[2/4] Staging fresh DeviceHost sources into $stageHost"
if (Test-Path -LiteralPath $stageHost) { Remove-Item -LiteralPath $stageHost -Recurse -Force }
New-Item -ItemType Directory -Force -Path (Split-Path $stageHost -Parent) | Out-Null
Copy-Item -LiteralPath $hostSrc -Destination $stageHost -Recurse -Force
foreach ($junk in @((Join-Path $stageHost 'bin'), (Join-Path $stageHost 'obj'))) {
    if (Test-Path -LiteralPath $junk) { Remove-Item -LiteralPath $junk -Recurse -Force }
}

Write-Host "[3/4] Publishing self-contained x64 DeviceHost folder (no single-file) -> $publishDir"
if (Test-Path -LiteralPath $publishDir) { Remove-Item -LiteralPath $publishDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $publishDir | Out-Null
Push-Location $stageHost
try {
    # Deliberately NO PublishSingleFile / EnableCompressionInSingleFile /
    # IncludeNativeLibrariesForSelfExtract: the SmartScreen/reputation stage
    # ships a normal self-contained folder (apphost + runtime DLLs) so the host
    # executable does not self-extract native libraries to temp at launch.
    $publishOut = & $dotnet publish $hostProj -c Release -r win-x64 --self-contained true -o $publishDir --nologo -v minimal `
        '-p:UseSharedCompilation=false' '-p:DebugType=None' '-p:DebugSymbols=false' `
        "-p:Version=$appVersion" "-p:FileVersion=$fileVersion" "-p:AssemblyVersion=$fileVersion" "-p:InformationalVersion=$appVersion" `
        "-p:HIDMaestroCoreProject=$coreProj" 2>&1
    $publishCode = $LASTEXITCODE
} finally { Pop-Location }
$publishLog = Join-Path $StageRoot 'devicehost-publish.log'
$publishOut | Set-Content -LiteralPath $publishLog -Encoding UTF8
if ($publishCode -ne 0) {
    $publishOut | Select-Object -Last 40 | Write-Host
    throw "DeviceHost publish failed with exit code $publishCode (log: $publishLog)"
}

$publishedExe = Join-Path $publishDir 'CraftCodeLink.DeviceHost.exe'
if (-not (Test-Path -LiteralPath $publishedExe)) { throw "Published DeviceHost missing: $publishedExe (LINK_PUBLISH_FILE_MISSING)" }
$brandScript = Join-Path $repoRoot 'scripts\brand-dotnet-exe.cjs'
& node $brandScript $publishedExe 'CRAFTCODE LINK DeviceHost' $appVersion
if ($LASTEXITCODE -ne 0) { throw "DeviceHost PE metadata branding failed (LINK_PE_METADATA_INVALID)" }

foreach ($required in @('CraftCodeLink.DeviceHost.exe','CraftCodeLink.DeviceHost.dll','CraftCodeLink.DeviceHost.runtimeconfig.json','CraftCodeLink.DeviceHost.deps.json','HIDMaestro.Core.dll','coreclr.dll')) {
    $requiredPath = Join-Path $publishDir $required
    if (-not (Test-Path -LiteralPath $requiredPath)) { throw "Published DeviceHost file missing: $required (LINK_PUBLISH_FILE_MISSING)" }
}

Write-Host "[4/4] Copying self-contained DeviceHost folder to $OutDir"
if (Test-Path -LiteralPath $OutDir) { Remove-Item -LiteralPath $OutDir -Recurse -Force }
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$publishedFiles = @(Get-ChildItem -LiteralPath $publishDir -Recurse -File | Where-Object { $_.Extension -notin @('.pdb') })
foreach ($item in $publishedFiles) {
    $relative = $item.FullName.Substring($publishDir.Length).TrimStart('\')
    $destination = Join-Path $OutDir $relative
    New-Item -ItemType Directory -Force -Path (Split-Path $destination -Parent) | Out-Null
    Copy-Item -LiteralPath $item.FullName -Destination $destination -Force
}
$targetExe = Join-Path $OutDir 'CraftCodeLink.DeviceHost.exe'
if (-not (Test-Path -LiteralPath $targetExe)) { throw "DeviceHost output missing: $targetExe (LINK_PUBLISH_COPY_FAILED)" }

$processIdsAfter = @(Get-Process -Name 'VBCSCompiler', 'MSBuild' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)
$newIds = @($processIdsAfter | Where-Object { $processIdsBefore -notcontains $_ })
$stopped = @()
foreach ($id in $newIds) { try { Stop-Process -Id $id -Force -ErrorAction Stop; $stopped += $id } catch { } }

$file = Get-Item -LiteralPath $targetExe
$hash = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Host ("{0}  {1} bytes  sha256={2}  version={3}" -f $file.FullName, $file.Length, $hash, $appVersion)
Write-Host ("DeviceHost folder published in {0}: {1} files (started {2}, leftover compiler processes stopped: {3})." -f $OutDir, $publishedFiles.Count, $startedAt, $stopped.Count)
