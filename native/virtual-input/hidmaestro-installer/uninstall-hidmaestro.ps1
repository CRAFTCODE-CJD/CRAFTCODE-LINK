#requires -Version 5.1
<#
CRAFTCODE-LINK - reusable HIDMaestro 2.4.2 uninstaller (TD-A05 / TD-A06 follow-up).
Elevated-only for actual removal; supports -DryRun for read-only inspection.

Removes only CRAFTCODE-LINK / HIDMaestro artifacts:
  - leftover DeviceHost processes (dotnet.exe ...CraftCodeLink.DeviceHost.dll
    and the packaged CraftCodeLink.DeviceHost.exe)
  - present HIDMaestro-owned PnP devices (HIDMAESTRO*, HMCOMPANION*,
    ROOT\VID_045E&PID_028E|0291|0719&IG_00; a HID\VID_045E... child is removed
    only when its DEVPKEY_Device_Parent is HIDMaestro-owned — physical Xbox
    controllers have the same HID instance prefix and are never touched)
  - non-present phantom HIDMaestro-owned PnP records (including SWD\HIDMAESTRO*)
    via pnputil /remove-device, verifying Enum\SWD\HIDMAESTRO is absent
  - published hidmaestro*.inf driver packages via pnputil /delete-driver oemXX.inf /uninstall /force
  - CN=HIDMaestroTestCert certificates in LocalMachine My/Root/TrustedPublisher
  - %ProgramFiles%\HIDMaestro, %ProgramData%\HIDMaestro, %TEMP%\HIDMaestro
  - HKLM\SOFTWARE\HIDMaestro* keys (after reading HIDMaestroGameInputSvc\Start if needed)
  - explicit GameInputSvc rollback (when installed): restores from -BeforeFactsPath
    or from HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start recorded by legacy prewarm
  - WUDFRd status restored when -BeforeFactsPath recorded it as Running and it stopped

Safety:
  - Strictly matches HIDMaestro-owned InstanceIds; never removes physical USB gamepads.
  - Supports -DryRun (no elevation required, zero machine changes).
#>
[CmdletBinding()]
param(
    [string]$BeforeFactsPath = '',
    [string]$ResultPath = '',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$PnpUtil = Join-Path $env:SystemRoot 'System32\pnputil.exe'
if (-not $BeforeFactsPath) {
    $BeforeFactsPath = if ($env:HM_UNINSTALL_BEFORE_FACTS) { $env:HM_UNINSTALL_BEFORE_FACTS } elseif ($env:NIGHT25_BEFORE_FACTS) { $env:NIGHT25_BEFORE_FACTS } else { '' }
}
if (-not $ResultPath) {
    $ResultPath = if ($env:HM_UNINSTALL_RESULT) { $env:HM_UNINSTALL_RESULT } elseif ($env:NIGHT25_UNINSTALL_RESULT) { $env:NIGHT25_UNINSTALL_RESULT } elseif ($PSScriptRoot) { Join-Path $PSScriptRoot 'uninstall-result.json' } else { Join-Path (Get-Location).Path 'uninstall-result.json' }
}

function Write-Utf8NoBom([string]$Path, [string]$Text) {
    $dir = Split-Path -Parent $Path
    if ($dir -and -not (Test-Path -LiteralPath $dir)) {
        New-Item -ItemType Directory -Force -Path $dir | Out-Null
    }
    [IO.File]::WriteAllText($Path, $Text, [Text.UTF8Encoding]::new($false))
}

function Invoke-PnpUtil([string[]]$Arguments, [int]$TimeoutMs = 120000) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $PnpUtil
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $escaped = @()
    foreach ($a in $Arguments) {
        if ($a -match '[\s"]') { $escaped += ('"' + ($a -replace '"', '\"') + '"') } else { $escaped += $a }
    }
    $psi.Arguments = ($escaped -join ' ')
    $p = New-Object System.Diagnostics.Process
    $p.StartInfo = $psi
    [void]$p.Start()
    $outTask = $p.StandardOutput.ReadToEndAsync()
    $errTask = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit($TimeoutMs)) {
        try { $p.Kill() } catch { }
        return [ordered]@{ exitCode = 124; output = 'pnputil timeout' }
    }
    $out = $outTask.Result
    $err = $errTask.Result
    $text = (($out + "`n" + $err) -replace "`r`n", "`n").Trim()
    return [ordered]@{ exitCode = [int]$p.ExitCode; output = $text }
}

function Test-HmRootInstanceId([string]$InstanceId) {
    if (-not $InstanceId) { return $false }
    return ($InstanceId -match '(?i)^(SWD|ROOT|HID)\\HIDMAESTRO') -or
           ($InstanceId -match '(?i)^(SWD|ROOT|HID)\\HMCOMPANION') -or
           ($InstanceId -match '(?i)^ROOT\\VID_045E&PID_(028E|0291|0719)&IG_00')
}

function Get-HmParentInstanceId([string]$InstanceId) {
    # A real Xbox controller's HID child has the same instance prefix as the
    # HIDMaestro virtual pad (HID\VID_045E&PID_028E&IG_00\...). Only the parent
    # tells them apart: HIDMaestro children sit under ROOT\VID_...\HM_* or
    # SWD\HIDMAESTRO*. Unknown/unreadable parent => not ours (never remove a
    # physical device).
    try {
        $p = Get-PnpDeviceProperty -InstanceId $InstanceId -KeyName 'DEVPKEY_Device_Parent' -ErrorAction Stop
        if ($p -and $p.Data) { return [string]$p.Data }
    } catch { }
    return ''
}

function Test-HmInstanceId([string]$InstanceId, [string]$ParentId = '') {
    if (-not $InstanceId) { return $false }
    if (Test-HmRootInstanceId $InstanceId) { return $true }
    if ($InstanceId -match '(?i)^HID\\VID_045E&PID_(028E|0291|0719)&IG_00') {
        if (-not $ParentId) { $ParentId = Get-HmParentInstanceId $InstanceId }
        return [bool]($ParentId -and (Test-HmRootInstanceId $ParentId))
    }
    return $false
}

function Get-HmHostProcesses {
    return @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object {
        (($_.Name -match '^(?i)dotnet\.exe$') -and ([string]$_.CommandLine -match '(?i)CraftCodeLink\.DeviceHost\.dll')) -or
        ($_.Name -match '^(?i)CraftCodeLink\.DeviceHost\.exe$')
    })
}

function Get-HmPublishedNames {
    $r = Invoke-PnpUtil @('/enum-drivers') 60000
    if ($r.exitCode -ne 0) {
        $script:hmEnumErrors += ('pnputil-enum-drivers-failed: exit=' + $r.exitCode)
        return @()
    }
    $blocks = @($r.output -split "(`r?`n){2,}")
    $names = @()
    foreach ($b in $blocks) {
        if ($b -match '(?i)hidmaestro') {
            if ($b -match '(?i)\b(oem\d+\.inf)\b') { $names += $Matches[1].ToLowerInvariant() }
        }
    }
    return @($names | Sort-Object -Unique)
}

function Get-HmDeviceCandidates {
    $all = @()
    try {
        $all = @(Get-PnpDevice -ErrorAction Stop)
    }
    catch {
        try {
            $all = @(Get-CimInstance Win32_PnPEntity -ErrorAction Stop | ForEach-Object {
                [pscustomobject]@{ InstanceId = [string]$_.PNPDeviceID; FriendlyName = [string]$_.Name; Status = [string]$_.Status; Present = $true }
            })
        } catch {
            $script:hmEnumErrors += ('device-enumeration-failed: ' + $_.Exception.Message)
            return @()
        }
    }
    $out = @()
    foreach ($d in $all) {
        $id = [string]$d.InstanceId
        if (-not (Test-HmRootInstanceId $id)) {
            # HID\VID_045E... children need a HIDMaestro-owned parent; real Xbox
            # pads (USB/BTHENUM parents) are skipped without any pnputil call.
            if ($id -notmatch '(?i)^HID\\VID_045E&PID_(028E|0291|0719)&IG_00') { continue }
            $parentId = Get-HmParentInstanceId $id
            if (-not (Test-HmInstanceId $id $parentId)) { continue }
        }
        $out += [ordered]@{
            instanceId   = $id
            friendlyName = [string]$d.FriendlyName
            status       = [string]$d.Status
            present      = if ($d.PSObject.Properties.Name -contains 'Present') { [bool]$d.Present } else { $true }
        }
    }
    return @($out | Sort-Object { $_.instanceId })
}

function Get-CertCount([string]$StoreName) {
    $count = 0
    try {
        $store = New-Object System.Security.Cryptography.X509Certificates.X509Store($StoreName, 'LocalMachine')
        $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadOnly -bor [System.Security.Cryptography.X509Certificates.OpenFlags]::OpenExistingOnly)
        foreach ($c in $store.Certificates) {
            if ($c.Subject -eq 'CN=HIDMaestroTestCert') { $count++ }
            $c.Dispose()
        }
        $store.Close()
    }
    catch {
        $script:hmEnumErrors += ('cert-store-read-failed ' + $StoreName + ': ' + $_.Exception.Message)
    }
    return $count
}

function Remove-HmCertificates([string]$StoreName) {
    $removed = @()
    $store = New-Object System.Security.Cryptography.X509Certificates.X509Store($StoreName, 'LocalMachine')
    $store.Open([System.Security.Cryptography.X509Certificates.OpenFlags]::ReadWrite)
    try {
        $found = @($store.Certificates | Where-Object { $_.Subject -eq 'CN=HIDMaestroTestCert' })
        foreach ($cert in $found) {
            $tp = $cert.Thumbprint
            $store.Remove($cert)
            $removed += $tp
            $cert.Dispose()
        }
    }
    finally {
        $store.Close()
    }
    return @($removed)
}

function Remove-DirForce([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $true }
    for ($i = 0; $i -lt 3; $i++) {
        try {
            Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop
            if (-not (Test-Path -LiteralPath $Path)) { return $true }
        }
        catch {
            try { & takeown.exe /F $Path /R /A *> $null } catch { }
            try { & icacls.exe $Path /grant '*S-1-5-32-544:(OI)(CI)F' /T /C /Q *> $null } catch { }
            Start-Sleep -Milliseconds 400
        }
    }
    return (-not (Test-Path -LiteralPath $Path))
}

function Get-HmRegistryNames {
    try {
        return @(Get-ChildItem -LiteralPath 'HKLM:\SOFTWARE' -ErrorAction Stop |
            Where-Object { $_.PSChildName -match '(?i)^HIDMaestro' } |
            Select-Object -ExpandProperty PSChildName | Sort-Object)
    }
    catch {
        $script:hmEnumErrors += ('registry-enum-failed: ' + $_.Exception.Message)
        return @()
    }
}

function ConvertFrom-ServiceStartValue([int]$StartValue) {
    switch ($StartValue) {
        2 { return 'Automatic' }
        3 { return 'Manual' }
        4 { return 'Disabled' }
        default { return 'Manual' }
    }
}

$isElevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$result = [ordered]@{
    schema            = 'craftcode-link-hidmaestro-uninstall-result-v2'
    dryRun            = [bool]$DryRun
    startedAtUtc      = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    scriptPath        = $PSCommandPath
    elevated          = [bool]$isElevated
    beforeFactsPath   = if ($BeforeFactsPath) { $BeforeFactsPath } else { $null }
    beforeFactsSha256 = if ($BeforeFactsPath -and (Test-Path -LiteralPath $BeforeFactsPath)) { (Get-FileHash -LiteralPath $BeforeFactsPath -Algorithm SHA256).Hash.ToLowerInvariant() } else { $null }
    targets           = [ordered]@{}
    actions           = @()
    errors            = @()
    verification      = $null
    verified          = $false
}
$script:hmEnumErrors = @()

function Add-Action([string]$Area, [string]$Name, [bool]$Ok, [string]$Detail) {
    $result.actions += [ordered]@{
        area   = $Area
        name   = $Name
        ok     = $Ok
        detail = if ($Detail.Length -gt 1500) { $Detail.Substring(0, 1500) + '...' } else { $Detail }
    }
}

try {
    if (-not $DryRun -and -not $isElevated) {
        throw 'NOT_ELEVATED: uninstall-hidmaestro.ps1 must run elevated (or pass -DryRun for read-only preview)'
    }

    # Resolve GameInputSvc / WUDFRd rollback targets from before-facts snapshot,
    # or fall back to HKLM\SOFTWARE\HIDMaestroGameInputSvc\Start (legacy prewarm).
    $giRollbackSource = 'none'
    $targetGiStatus = $null
    $targetGiStart = $null
    $targetGiReg = $null
    $targetWudfStatus = $null
    $targetWudfStart = $null
    $beforePnpXbox = $null

    if ($BeforeFactsPath -and (Test-Path -LiteralPath $BeforeFactsPath)) {
        $before = Get-Content -LiteralPath $BeforeFactsPath -Raw -Encoding UTF8 | ConvertFrom-Json
        if ($before.gameInputSvc -and $before.gameInputSvc.status -and $before.gameInputSvc.status -ne 'not-installed') {
            $giRollbackSource = 'before-facts'
            $targetGiStatus = [string]$before.gameInputSvc.status
            if ($before.gameInputSvc.startType) { $targetGiStart = [string]$before.gameInputSvc.startType }
            if ($null -ne $before.gameInputSvc.serviceRegistryStart) { $targetGiReg = [int]$before.gameInputSvc.serviceRegistryStart }
        }
        if ($before.wudfRd) {
            if ($before.wudfRd.status) { $targetWudfStatus = [string]$before.wudfRd.status }
            if ($before.wudfRd.startType) { $targetWudfStart = [string]$before.wudfRd.startType }
        }
        if ($before.pnp -and $null -ne $before.pnp.xbox360_045E_028E) { $beforePnpXbox = [int]$before.pnp.xbox360_045E_028E }
    }

    if ($giRollbackSource -eq 'none' -and (Test-Path -LiteralPath 'HKLM:\SOFTWARE\HIDMaestroGameInputSvc')) {
        try {
            $recordedStart = (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\HIDMaestroGameInputSvc' -Name 'Start' -ErrorAction Stop).Start
            if ($null -ne $recordedStart) {
                $giRollbackSource = 'registry-record'
                $targetGiReg = [int]$recordedStart
                $targetGiStart = ConvertFrom-ServiceStartValue $targetGiReg
                $targetGiStatus = 'Stopped'
            }
        } catch { }
    }

    $devicesBefore = @(Get-HmDeviceCandidates)
    $presentBefore = @($devicesBefore | Where-Object { $_.present -eq $true })
    $phantomBefore = @($devicesBefore | Where-Object { $_.present -ne $true })
    $packagesBefore = @(Get-HmPublishedNames)
    $keysBefore = @(Get-HmRegistryNames)
    $enumSwdPath = 'HKLM:\SYSTEM\CurrentControlSet\Enum\SWD\HIDMAESTRO'

    $result.targets = [ordered]@{
        gameInputSvcRollback = [ordered]@{
            source               = $giRollbackSource
            targetStatus         = $targetGiStatus
            targetStartType      = $targetGiStart
            serviceRegistryStart = $targetGiReg
        }
        wudfRd = [ordered]@{ status = $targetWudfStatus; startType = $targetWudfStart }
        pnpXbox360 = $beforePnpXbox
        presentDevicesBefore = $presentBefore
        phantomDevicesBefore = $phantomBefore
        driverPackagesBefore = $packagesBefore
        registryKeysBefore = $keysBefore
        enumSwdHidMaestroBefore = (Test-Path -LiteralPath $enumSwdPath)
    }

    if ($DryRun) {
        Add-Action 'dry-run' 'preview' $true ('present=' + $presentBefore.Count + ' phantom=' + $phantomBefore.Count + ' packages=' + $packagesBefore.Count + ' regKeys=' + $keysBefore.Count + ' giRollback=' + $giRollbackSource)
        $result.verified = $true
    }
    else {
        # 1. Stop leftover DeviceHost processes (dotnet ...dll and packaged exe).
        $ourHostProcs = @(Get-HmHostProcesses)
        foreach ($proc in $ourHostProcs) {
            try {
                Stop-Process -Id ([int]$proc.ProcessId) -Force -ErrorAction Stop
                Add-Action 'processes' ('stop-devicehost-pid-' + $proc.ProcessId) $true ([string]$proc.CommandLine)
            }
            catch {
                Add-Action 'processes' ('stop-devicehost-pid-' + $proc.ProcessId) $false $_.Exception.Message
            }
        }
        if ($ourHostProcs.Count -eq 0) { Add-Action 'processes' 'leftover-devicehost' $true 'none found' }
        Start-Sleep -Milliseconds 500

        # 2a. Remove present HIDMaestro-owned PnP devices first (HID -> SWD -> ROOT).
        $orderedPresent = @()
        foreach ($group in @('^HID\\', '^SWD\\', '^ROOT\\')) {
            $orderedPresent += @($presentBefore | Where-Object { $_.instanceId -match $group })
        }
        foreach ($dev in $orderedPresent) {
            $id = $dev.instanceId
            $r = Invoke-PnpUtil @('/remove-device', $id) 90000
            if ($r.exitCode -ne 0) {
                Add-Action 'devices' ('remove-device-fallback-disable ' + $id) $true ('remove exit=' + $r.exitCode + '; trying disable then remove')
                $rd = Invoke-PnpUtil @('/disable-device', $id) 60000
                Add-Action 'devices' ('disable-device ' + $id) ($rd.exitCode -eq 0) ('exit=' + $rd.exitCode + ' ' + $rd.output)
                $r = Invoke-PnpUtil @('/remove-device', $id) 90000
            }
            Add-Action 'devices' ('remove-present-device ' + $id) ($r.exitCode -eq 0) ('exit=' + $r.exitCode + ' ' + $r.output)
        }
        if ($presentBefore.Count -eq 0) { Add-Action 'devices' 'present-hidmaestro-devices' $true 'none present before removal' }

        # 2b. Remove non-present phantom HIDMaestro-owned PnP records (TD-A05/TD-A06:
        # SWD\HIDMAESTRO phantom records remained after driver deletion on Host).
        $scanMid = Invoke-PnpUtil @('/scan-devices') 60000
        Add-Action 'devices' 'scan-devices-mid' ($scanMid.exitCode -eq 0) ('exit=' + $scanMid.exitCode)
        Start-Sleep -Milliseconds 500

        # 3. Delete hidmaestro*.inf packages via pnputil /delete-driver oemXX.inf /uninstall /force.
        for ($pass = 1; $pass -le 3; $pass++) {
            $pkgs = @(Get-HmPublishedNames)
            if ($pkgs.Count -eq 0) { break }
            foreach ($oem in $pkgs) {
                $r = Invoke-PnpUtil @('/delete-driver', $oem, '/uninstall', '/force') 180000
                Add-Action 'driver-packages' ('delete-driver ' + $oem + ' pass ' + $pass) ($r.exitCode -eq 0) ('exit=' + $r.exitCode + ' ' + $r.output)
            }
            Start-Sleep -Milliseconds 1000
        }
        $packagesLeft = @(Get-HmPublishedNames)
        Add-Action 'driver-packages' 'hidmaestro-packages-remaining' ($packagesLeft.Count -eq 0) ('remaining=' + ($packagesLeft -join ','))

        # 3b. Re-enumerate and remove all non-present phantom HIDMaestro records
        # (including any SWD\HIDMAESTRO* entries left behind by driver uninstall).
        for ($phantomPass = 1; $phantomPass -le 2; $phantomPass++) {
            $phantoms = @(Get-HmDeviceCandidates | Where-Object { $_.present -ne $true })
            if ($phantoms.Count -eq 0) { break }
            foreach ($pDev in $phantoms) {
                $id = $pDev.instanceId
                if (-not (Test-HmInstanceId $id)) { continue }
                $r = Invoke-PnpUtil @('/remove-device', $id) 90000
                Add-Action 'phantom-devices' ('remove-phantom pass ' + $phantomPass + ' ' + $id) ($r.exitCode -eq 0) ('exit=' + $r.exitCode + ' ' + $r.output)
            }
            Start-Sleep -Milliseconds 500
        }
        $phantomsAfter = @(Get-HmDeviceCandidates | Where-Object { $_.present -ne $true })
        Add-Action 'phantom-devices' 'phantom-hidmaestro-remaining' ($phantomsAfter.Count -eq 0) ('remaining=' + $phantomsAfter.Count)

        # 4. Remove only CN=HIDMaestroTestCert from LocalMachine stores.
        foreach ($storeName in @('My', 'Root', 'TrustedPublisher')) {
            try {
                $removed = @(Remove-HmCertificates $storeName)
                Add-Action 'certificates' ('remove ' + $storeName + ' CN=HIDMaestroTestCert') $true ('removed=' + $removed.Count + ' ' + ($removed -join ','))
            }
            catch {
                Add-Action 'certificates' ('remove ' + $storeName + ' CN=HIDMaestroTestCert') $false $_.Exception.Message
            }
        }

        # 5. Remove HIDMaestro directories created by the installer.
        foreach ($dirSpec in @(
                @{ area = 'staging'; path = (Join-Path $env:ProgramFiles 'HIDMaestro'); name = 'ProgramFiles\HIDMaestro' },
                @{ area = 'staging'; path = (Join-Path $env:ProgramData 'HIDMaestro'); name = 'ProgramData\HIDMaestro' },
                @{ area = 'staging'; path = (Join-Path $env:TEMP 'HIDMaestro'); name = 'Temp\HIDMaestro' }
            )) {
            $ok = Remove-DirForce $dirSpec.path
            Add-Action $dirSpec.area ('remove ' + $dirSpec.name) $ok ('existsAfter=' + (Test-Path -LiteralPath $dirSpec.path))
        }

        # 6. Remove HKLM\SOFTWARE\HIDMaestro* keys (after GameInputSvc target was read).
        $keysToRemove = @(Get-HmRegistryNames)
        foreach ($name in $keysToRemove) {
            $keyPath = 'HKLM:\SOFTWARE\' + $name
            try {
                Remove-Item -LiteralPath $keyPath -Recurse -Force -ErrorAction Stop
                Add-Action 'registry' ('remove ' + $keyPath) (-not (Test-Path -LiteralPath $keyPath)) ('existsAfter=' + (Test-Path -LiteralPath $keyPath))
            }
            catch {
                Add-Action 'registry' ('remove ' + $keyPath) $false $_.Exception.Message
            }
        }
        if ($keysToRemove.Count -eq 0) { Add-Action 'registry' 'hklm-software-hidmaestro' $true 'none present before removal' }

        # 7. Explicit GameInputSvc rollback (when installed and a rollback target exists).
        $giSvcNow = Get-Service -Name 'GameInputSvc' -ErrorAction SilentlyContinue
        if ($giSvcNow -and $giRollbackSource -ne 'none') {
            try {
                if ($targetGiStatus -eq 'Stopped' -and $giSvcNow.Status -ne 'Stopped') {
                    Stop-Service -Name 'GameInputSvc' -Force -ErrorAction Stop
                    $giSvcNow.WaitForStatus('Stopped', [TimeSpan]::FromSeconds(20))
                }
                if ($targetGiStart -in @('Automatic', 'Manual', 'Disabled')) {
                    Set-Service -Name 'GameInputSvc' -StartupType $targetGiStart -ErrorAction Stop
                }
                if ($null -ne $targetGiReg) {
                    Set-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\GameInputSvc' -Name 'Start' -Value ([int]$targetGiReg) -Type DWord -ErrorAction Stop
                }
                if ($targetGiStatus -eq 'Running') {
                    $giSvcCheck = Get-Service -Name 'GameInputSvc' -ErrorAction Stop
                    if ($giSvcCheck.Status -ne 'Running') {
                        Start-Service -Name 'GameInputSvc' -ErrorAction Stop
                        $giSvcCheck.WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
                    }
                }
                Add-Action 'services' 'rollback GameInputSvc' $true ('source=' + $giRollbackSource + ' target=' + $targetGiStatus + '|' + $targetGiStart + ' Start=' + $targetGiReg)
            }
            catch {
                Add-Action 'services' 'rollback GameInputSvc' $false $_.Exception.Message
            }
        }
        else {
            Add-Action 'services' 'rollback GameInputSvc' $true ('skipped: installed=' + [bool]$giSvcNow + ' source=' + $giRollbackSource)
        }

        # 8. Restore WUDFRd status only if it was Running before the experiment and stopped.
        if ($targetWudfStatus) {
            try {
                $w = Get-Service -Name 'WUDFRd' -ErrorAction Stop
                if ($targetWudfStart -and ([string]$w.StartType -ne $targetWudfStart) -and $targetWudfStart -in @('Automatic', 'Manual', 'Disabled')) {
                    Set-Service -Name 'WUDFRd' -StartupType $targetWudfStart -ErrorAction Stop
                }
                $w = Get-Service -Name 'WUDFRd' -ErrorAction Stop
                if ($targetWudfStatus -eq 'Running' -and $w.Status -ne 'Running') {
                    Start-Service -Name 'WUDFRd' -ErrorAction Stop
                    $w.WaitForStatus('Running', [TimeSpan]::FromSeconds(15))
                }
                Add-Action 'services' 'restore WUDFRd' $true ('target=' + $targetWudfStatus + '|' + $targetWudfStart)
            }
            catch {
                Add-Action 'services' 'restore WUDFRd' $false $_.Exception.Message
            }
        }

        # 9. Final PnP rescan and independent verification (present + phantom).
        $scanFinal = Invoke-PnpUtil @('/scan-devices') 60000
        Add-Action 'devices' 'final-scan-devices' ($scanFinal.exitCode -eq 0) ('exit=' + $scanFinal.exitCode)
        Start-Sleep -Milliseconds 700

        $pkgLeft = @(Get-HmPublishedNames)
        $dsRepo = Join-Path $env:SystemRoot 'System32\DriverStore\FileRepository'
        $dsDirs = @()
        if (Test-Path -LiteralPath $dsRepo) {
            $dsDirs = @(Get-ChildItem -LiteralPath $dsRepo -Directory -Filter 'hidmaestro*' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name | Sort-Object)
        }
        $certNow = [ordered]@{ my = Get-CertCount 'My'; root = Get-CertCount 'Root'; trustedPublisher = Get-CertCount 'TrustedPublisher' }
        $pf = Join-Path $env:ProgramFiles 'HIDMaestro'
        $pd = Join-Path $env:ProgramData 'HIDMaestro'
        $tmp = Join-Path $env:TEMP 'HIDMaestro'
        $keysNow = @(Get-HmRegistryNames)
        $giSvc = Get-Service -Name 'GameInputSvc' -ErrorAction SilentlyContinue
        $giRegNow = $null
        try { $giRegNow = (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\GameInputSvc' -Name 'Start' -ErrorAction Stop).Start } catch { }
        $wSvc = Get-Service -Name 'WUDFRd' -ErrorAction SilentlyContinue
        $allDevNow = @(Get-HmDeviceCandidates)
        $devPresentNow = @($allDevNow | Where-Object { $_.present -eq $true } | Select-Object -ExpandProperty instanceId)
        $devPhantomNow = @($allDevNow | Where-Object { $_.present -ne $true } | Select-Object -ExpandProperty instanceId)
        $enumSwdAfter = (Test-Path -LiteralPath $enumSwdPath)
        $xboxPresentNow = @()
        try {
            $xboxPresentNow = @(Get-PnpDevice -PresentOnly -ErrorAction Stop | Where-Object { $_.InstanceId -match '(?i)VID_045E&PID_028E' } | Select-Object -ExpandProperty InstanceId)
        } catch { }
        $procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '(?i)^(HIDMaestro|hmswd)' } | Select-Object -ExpandProperty ProcessName | Sort-Object -Unique)
        $leftoverHost = @(Get-HmHostProcesses | Select-Object -ExpandProperty ProcessId)
        $enumErrors = @($script:hmEnumErrors | Sort-Object -Unique)

        $giOk = $true
        if ($giSvc -and $giRollbackSource -ne 'none') {
            $giOk = ($null -eq $targetGiStatus -or [string]$giSvc.Status -eq $targetGiStatus) -and
                    ($null -eq $targetGiStart -or [string]$giSvc.StartType -eq $targetGiStart) -and
                    ($null -eq $targetGiReg -or [int]$giRegNow -eq [int]$targetGiReg)
        }
        $wudfOk = $true
        if ($targetWudfStatus) {
            $wudfOk = ($wSvc -and [string]$wSvc.Status -eq $targetWudfStatus) -and (-not $targetWudfStart -or [string]$wSvc.StartType -eq $targetWudfStart)
        }
        $xboxTarget = if ($null -ne $beforePnpXbox) { [int]$beforePnpXbox } else { $null }
        $xboxOk = ($null -eq $xboxTarget) -or ($xboxPresentNow.Count -eq $xboxTarget)

        $verify = [ordered]@{
            driverPackagesHidmaestro     = [string[]]$pkgLeft
            driverStoreHidmaestroDirs    = [string[]]$dsDirs
            certificatesLocalMachine     = $certNow
            programFilesHidMaestroExists = (Test-Path -LiteralPath $pf)
            programDataHidMaestroExists  = (Test-Path -LiteralPath $pd)
            tempHidMaestroExists         = (Test-Path -LiteralPath $tmp)
            hklmSoftwareHidMaestro       = [string[]]$keysNow
            hidMaestroGameInputSvcExists = (Test-Path -LiteralPath 'HKLM:\SOFTWARE\HIDMaestroGameInputSvc')
            enumSwdHidMaestroExists      = $enumSwdAfter
            gameInputSvc                 = [ordered]@{
                exists               = [bool]$giSvc
                status               = if ($giSvc) { [string]$giSvc.Status } else { 'not-installed' }
                startType            = if ($giSvc) { [string]$giSvc.StartType } else { 'not-installed' }
                serviceRegistryStart = $giRegNow
                rollbackSource       = $giRollbackSource
            }
            wudfRd = [ordered]@{
                exists    = [bool]$wSvc
                status    = if ($wSvc) { [string]$wSvc.Status } else { 'not-installed' }
                startType = if ($wSvc) { [string]$wSvc.StartType } else { 'not-installed' }
            }
            pnpMatches = [ordered]@{
                hidmaestroPresent      = [string[]]$devPresentNow
                hidmaestroPresentCount = $devPresentNow.Count
                hidmaestroPhantom      = [string[]]$devPhantomNow
                hidmaestroPhantomCount = $devPhantomNow.Count
                xbox360Ids             = [string[]]$xboxPresentNow
                xbox360Count           = $xboxPresentNow.Count
            }
            processes              = [string[]]$procs
            leftoverDeviceHostPids = [int[]]$leftoverHost
            enumerationErrors      = [string[]]$enumErrors
        }

        $verifyOk = ($pkgLeft.Count -eq 0) -and ($dsDirs.Count -eq 0) -and
                    ($certNow.my -eq 0 -and $certNow.root -eq 0 -and $certNow.trustedPublisher -eq 0) -and
                    (-not $verify.programFilesHidMaestroExists) -and (-not $verify.programDataHidMaestroExists) -and (-not $verify.tempHidMaestroExists) -and
                    ($keysNow.Count -eq 0) -and (-not $verify.hidMaestroGameInputSvcExists) -and
                    (-not $enumSwdAfter) -and
                    $giOk -and $wudfOk -and
                    ($devPresentNow.Count -eq 0) -and ($devPhantomNow.Count -eq 0) -and $xboxOk -and
                    ($procs.Count -eq 0) -and ($leftoverHost.Count -eq 0) -and
                    ($enumErrors.Count -eq 0)

        $result.verification = $verify
        $result.verificationChecks = [ordered]@{
            noDriverPackages          = ($pkgLeft.Count -eq 0)
            noDriverStoreDirs         = ($dsDirs.Count -eq 0)
            noTestCertificates        = ($certNow.my -eq 0 -and $certNow.root -eq 0 -and $certNow.trustedPublisher -eq 0)
            noStagingDirs             = (-not $verify.programFilesHidMaestroExists) -and (-not $verify.programDataHidMaestroExists) -and (-not $verify.tempHidMaestroExists)
            noHidMaestroRegistryKeys  = ($keysNow.Count -eq 0)
            noEnumSwdHidMaestro       = (-not $enumSwdAfter)
            gameInputSvcRestored      = $giOk
            wudfRdRestored            = $wudfOk
            noHidMaestroPresent       = ($devPresentNow.Count -eq 0)
            noHidMaestroPhantom       = ($devPhantomNow.Count -eq 0)
            xbox360CountMatchesBefore = $xboxOk
            noLeftoverProcesses       = ($procs.Count -eq 0 -and $leftoverHost.Count -eq 0)
            noEnumerationErrors       = ($enumErrors.Count -eq 0)
        }
        if ($enumErrors.Count -gt 0) { $result.errors += $enumErrors }
        $result.verified = [bool]$verifyOk
    }
}
catch {
    $result.errors += [string]$_.Exception.Message
}

$result.finishedAtUtc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
if (-not $DryRun) {
    $json = ($result | ConvertTo-Json -Depth 12) -replace "`r`n", "`n"
    Write-Utf8NoBom $ResultPath ($json + "`n")
}
Write-Output ("uninstall dryRun={0} verified={1} errors={2} result={3}" -f $result.dryRun, $result.verified, $result.errors.Count, $(if ($DryRun) { '<none>' } else { $ResultPath }))
if ($result.verified) { exit 0 } else { exit 1 }
