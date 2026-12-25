#requires -Version 5.1
# Read-only inventory of HIDMaestro artifacts after install (driver packages, staging, certs, registry, signatures).
$ErrorActionPreference = 'SilentlyContinue'
$out = [ordered]@{ schema = 'rp01a-vm-install-inventory-v1'; collectedAtUtc = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }

# pnputil /enum-drivers: keep only blocks mentioning hidmaestro
$pnputil = (& pnputil /enum-drivers 2>&1) -join "`n"
$blocks = $pnputil -split "(`r?`n){2,}"
$hmBlocks = @($blocks | Where-Object { $_ -match '(?i)hidmaestro' } | ForEach-Object { ($_ -replace "`r", '') })
$out.pnputilHidmaestroBlocks = $hmBlocks

# Staging / ProgramFiles tree (relative paths, size, sha256, signature)
$stagingRoot = Join-Path $env:ProgramFiles 'HIDMaestro'
$files = @()
if (Test-Path -LiteralPath $stagingRoot) {
  foreach ($f in (Get-ChildItem -LiteralPath $stagingRoot -Recurse -File -ErrorAction SilentlyContinue)) {
    $entry = [ordered]@{
      relativePath = $f.FullName.Substring($stagingRoot.Length).TrimStart('\')
      bytes = $f.Length
      sha256 = (Get-FileHash -LiteralPath $f.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    }
    if ($f.Extension -match '^\.(dll|exe|cat|sys)$') {
      $sig = Get-AuthenticodeSignature -LiteralPath $f.FullName
      $entry.signatureStatus = [string]$sig.Status
      $entry.signerSubject = if ($sig.SignerCertificate) { $sig.SignerCertificate.Subject } else { $null }
      $entry.signerThumbprint = if ($sig.SignerCertificate) { $sig.SignerCertificate.Thumbprint } else { $null }
    }
    $files += $entry
  }
}
$out.programFilesHidMaestro = [ordered]@{ exists = (Test-Path -LiteralPath $stagingRoot); fileCount = $files.Count; files = $files }

# Certificates CN=HIDMaestroTestCert in LocalMachine stores
$certs = @()
foreach ($store in @('My', 'Root', 'TrustedPublisher')) {
  try {
    $s = New-Object System.Security.Cryptography.X509Certificates.X509Store($store, 'LocalMachine')
    $s.Open('ReadOnly')
    foreach ($c in @($s.Certificates | Where-Object { $_.Subject -eq 'CN=HIDMaestroTestCert' })) {
      $certs += [ordered]@{
        store = $store
        subject = $c.Subject
        thumbprint = $c.Thumbprint
        notBefore = $c.NotBefore.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        notAfter = $c.NotAfter.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        hasPrivateKey = $c.HasPrivateKey
        keyExportable = if ($c.HasPrivateKey) { try { $k = $c.GetRSAPrivateKey(); $true } catch { $false } } else { $false }
      }
    }
    $s.Close()
  } catch { }
}
$out.testCertificates = $certs

# Registry keys HKLM\SOFTWARE\HIDMaestro* with values
$reg = @()
try {
  $sw = Get-ChildItem 'HKLM:\SOFTWARE' -ErrorAction SilentlyContinue | Where-Object { $_.PSChildName -match '(?i)^HIDMaestro' }
  foreach ($k in $sw) {
    $props = Get-ItemProperty -LiteralPath $k.PSPath -ErrorAction SilentlyContinue
    $vals = [ordered]@{}
    foreach ($p in $props.PSObject.Properties) {
      if ($p.Name -notmatch '^PS') { $vals[$p.Name] = [string]$p.Value }
    }
    $reg += [ordered]@{ key = $k.PSPath -replace '^Microsoft\.PowerShell\.Core\\Registry::HKEY_LOCAL_MACHINE\\', 'HKLM\'; values = $vals }
  }
} catch { }
$out.registryHidMaestro = $reg

# Services and GameInputSvc start type
$svc = [ordered]@{}
foreach ($name in @('GameInputSvc', 'WUDFRd', 'HIDMaestro', 'hidmaestro')) {
  $s = Get-Service -Name $name -ErrorAction SilentlyContinue
  $svc[$name] = if ($s) { [string]$s.Status + '|' + [string]$s.StartType } else { 'not-installed' }
}
$out.services = $svc
$out.gameInputSvcStartRegistry = try { (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Services\GameInputSvc' -ErrorAction Stop).Start } catch { $null }

# DriverStore dirs
$repo = Join-Path $env:SystemRoot 'System32\DriverStore\FileRepository'
$out.driverStoreHidmaestro = @(Get-ChildItem -LiteralPath $repo -Directory -Filter 'hidmaestro*' -ErrorAction SilentlyContinue | ForEach-Object {
  [ordered]@{ name = $_.Name; files = @(Get-ChildItem -LiteralPath $_.FullName -File -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Name) }
})

$out | ConvertTo-Json -Depth 10
