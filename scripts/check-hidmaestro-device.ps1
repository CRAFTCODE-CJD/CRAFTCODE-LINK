# Manual, read-only Windows QA for the pinned HIDMaestro v2.4.2 wired profile.
# Never called by LINK. Keep instance IDs and driver metadata in this process.
function Get-LinkControllerSummary {
    param([object[]]$Nodes, [object[]]$Drivers)
    $hid = 'ROOT\VID_045E&PID_028E&IG_00'
    $xusb = 'ROOT\VID_045E&PID_028E&XI_00'
    $pairs = @{}
    $incompatible = $false
    foreach ($node in $Nodes) {
        $id = [string]$node.PNPDeviceID
        if ($id -match '^ROOT\\VID_045E&PID_028E&IG_00\\([^\\]+)$') {
            $side = 'primary'
            $expected = $hid
            $generic = 'ROOT\HIDMaestro'
            $class = '{745a17a0-74d3-11d0-b6fe-00a0c90f57da}'
            $inf = 'hidmaestro.inf'
        } elseif ($id -match '^SWD\\HIDMAESTRO\\([^\\]+)$' -and $node.HardwareID -contains $xusb) {
            $side = 'companion'
            $expected = $xusb
            $generic = 'ROOT\HIDMaestroXUSB'
            $class = '{4d36e97d-e325-11ce-bfc1-08002be10318}'
            $inf = 'hidmaestro_xusb.inf'
        } else {
            continue
        }
        $token = $Matches[1]
        $metadata = @($Drivers | Where-Object { $_.DeviceID -eq $id })
        if ($node.HardwareID -notcontains $expected -or $node.HardwareID -notcontains $generic -or
            $node.ClassGuid -ne $class -or $node.ConfigManagerErrorCode -ne 0 -or
            $metadata.Count -ne 1 -or $metadata[0].DriverProviderName -ne 'HIDMaestro' -or
            $metadata[0].DriverVersion -notmatch '^2\.4\.2\.[0-9]{1,5}$' -or
            ($metadata[0].InfName -ne $inf -and $metadata[0].InfName -notmatch '^oem[0-9]+\.inf$')) {
            $incompatible = $true
            continue
        }
        if (!$pairs.ContainsKey($token)) { $pairs[$token] = @{} }
        if ($pairs[$token].ContainsKey($side)) { $incompatible = $true }
        $pairs[$token][$side] = $metadata[0].DriverVersion
    }
    $complete = 0
    foreach ($pair in $pairs.Values) {
        if ($pair.Count -ne 2) { continue }
        if ($pair.primary -ne $pair.companion) { $incompatible = $true }
        else { $complete++ }
    }
    $status = if ($incompatible) { 'incompatible' }
              elseif (!$pairs.Count) { 'not-detected' }
              elseif ($complete -lt $pairs.Count) { 'incomplete' }
              else { 'present-unverified' }
    [pscustomobject]@{ status = $status; matchingPairs = $complete; canActivate = $false }
}

# The fixture test dot-sources only the pure classifier above.
if ($MyInvocation.InvocationName -eq '.') { return }
$ErrorActionPreference = 'Stop'
try {
    $filter = "Present=True AND (PNPDeviceID LIKE 'ROOT\\VID[_]045E&PID[_]028E&IG[_]00\\%' OR PNPDeviceID LIKE 'SWD\\HIDMAESTRO\\%')"
    $nodes = @(Get-CimInstance -ClassName Win32_PnPEntity -Filter $filter -OperationTimeoutSec 5 -Property PNPDeviceID,HardwareID,ClassGuid,ConfigManagerErrorCode)
    $drivers = @()
    if ($nodes.Count) {
        $drivers = @(Get-CimInstance -ClassName Win32_PnPSignedDriver -Filter "DriverProviderName='HIDMaestro'" -OperationTimeoutSec 12 -Property DeviceID,DriverProviderName,InfName,DriverVersion)
    }
    Get-LinkControllerSummary -Nodes $nodes -Drivers $drivers | ConvertTo-Json -Compress
} catch {
    [pscustomobject]@{ status = 'unavailable'; matchingPairs = $null; canActivate = $false } | ConvertTo-Json -Compress
    exit 1
}
