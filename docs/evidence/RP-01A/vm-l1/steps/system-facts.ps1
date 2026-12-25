#requires -Version 5.1
# Read-only VM system facts for the RP-01A L1 POC evidence.
$ErrorActionPreference = 'SilentlyContinue'
function Try-Run([scriptblock]$sb) { try { return (& $sb) } catch { return $null } }

$os = Get-CimInstance Win32_OperatingSystem
$bcd = (& bcdedit /enum '{current}' 2>&1) -join "`n"
$secureBoot = $null
try { $secureBoot = Confirm-SecureBootUEFI } catch { $secureBoot = 'unavailable (BIOS or unsupported)' }
$dg = $null
try {
  $d = Get-CimInstance -ClassName Win32_DeviceGuard -Namespace root\Microsoft\Windows\DeviceGuard
  $dg = [ordered]@{
    virtualizationBasedSecurityStatus = $d.VirtualizationBasedSecurityStatus
    securityServicesRunning = @($d.SecurityServicesRunning)
    securityServicesConfigured = @($d.SecurityServicesConfigured)
    codeIntegrityPolicyEnforcementStatus = $d.CodeIntegrityPolicyEnforcementStatus
    usermodeCodeIntegrityPolicyEnforcementStatus = $d.UsermodeCodeIntegrityPolicyEnforcementStatus
  }
} catch { $dg = $null }
$mp = $null
try {
  $m = Get-MpComputerStatus
  $mp = [ordered]@{
    antivirusEnabled = $m.AntivirusEnabled
    realTimeProtectionEnabled = $m.RealTimeProtectionEnabled
    behaviorMonitorEnabled = $m.BehaviorMonitorEnabled
    isTamperProtected = $m.IsTamperProtected
  }
} catch { $mp = $null }
$uac = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue).EnableLUA
$svc = @{}
foreach ($name in @('GameInputSvc', 'WUDFRd', 'Winmgmt', 'sshd')) {
  $s = Get-Service -Name $name -ErrorAction SilentlyContinue
  if ($s) { $svc[$name] = [string]$s.Status + '|' + [string]$s.StartType } else { $svc[$name] = 'not-installed' }
}
$certs = [ordered]@{}
foreach ($store in @('My', 'Root', 'TrustedPublisher')) {
  $n = 0
  try {
    $s = New-Object System.Security.Cryptography.X509Certificates.X509Store($store, 'LocalMachine')
    $s.Open('ReadOnly')
    $n = @($s.Certificates | Where-Object { $_.Subject -eq 'CN=HIDMaestroTestCert' }).Count
    $s.Close()
  } catch { }
  $certs[$store] = $n
}
$repo = Join-Path $env:SystemRoot 'System32\DriverStore\FileRepository'
$drv = @(Get-ChildItem -LiteralPath $repo -Directory -Filter 'hidmaestro*' -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name)
$pf = Join-Path $env:ProgramFiles 'HIDMaestro'
$pd = Join-Path $env:ProgramData 'HIDMaestro'
$procs = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.ProcessName -match '^(hmswd|HIDMaestro)' } | Select-Object -ExpandProperty ProcessName)
$defaultRoute = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue | ForEach-Object { "$($_.NextHop)|$($_.InterfaceAlias)" })

$out = [ordered]@{
  schema = 'rp01a-vm-system-facts-v1'
  collectedAtUtc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  computerName = $env:COMPUTERNAME
  user = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
  os = [ordered]@{ caption = $os.Caption; version = $os.Version; build = $os.BuildNumber; architecture = $os.OSArchitecture }
  secureBoot = $secureBoot
  deviceGuard = $dg
  defender = $mp
  uacEnableLua = $uac
  testSigningLine = @($bcd -split "`n" | Where-Object { $_ -match 'testsigning|nointegritychecks|vsmlaunchtype|hypervisorlaunchtype' } | ForEach-Object { $_.Trim() })
  bcdSummary = @($bcd -split "`n" | Where-Object { $_ -match '^(identifier|description|testsigning|nointegritychecks|hypervisorlaunchtype|vsmlaunchtype)' } | ForEach-Object { $_.Trim() })
  services = $svc
  hidmaestroTestCertCounts = $certs
  driverStoreHidmaestro = $drv
  programFilesHidMaestroExists = (Test-Path -LiteralPath $pf)
  programDataHidMaestroExists = (Test-Path -LiteralPath $pd)
  hidmaestroProcesses = $procs
  defaultRoutes = $defaultRoute
  pendingReboot = [ordered]@{
    componentBasedServicing = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')
    windowsUpdate = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\WindowsUpdate\Auto Update\RebootRequired')
  }
}
$out | ConvertTo-Json -Depth 8
