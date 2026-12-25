$ProgressPreference = 'SilentlyContinue'
$ev = 'C:\hmvm\evidence'
function Run([string]$name, [scriptblock]$sb) {
  $out = & $sb 2>&1 | Out-String
  $code = $global:LASTEXITCODE
  [IO.File]::WriteAllText("$ev\$name.json", $out, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText("$ev\$name.exit.txt", [string]$code, [Text.ASCIIEncoding]::new())
  "$name exit=$code"
}
Remove-Item Env:HM_POC_VM, Env:HM_INSTALL_VM -ErrorAction SilentlyContinue
Run 'system-facts-after-reboot' { & C:\hmvm\scripts\system-facts.ps1 }
Run 'probe-after-reboot' { & C:\hmvm\scripts\run-poc.ps1 probe }
Run 'snapshot-after-reboot' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
$p = Get-Content "$ev\probe-after-reboot.json" -Raw | ConvertFrom-Json
"probe after reboot: status=$($p.status) installed=$($p.driverInstalled) version=$($p.installedDriverVersion) sig=$($p.signatureStatus) elevated=$($p.elevated)"
$env:HM_POC_VM = '1'
Run 'poc-after-reboot' { & C:\hmvm\scripts\run-poc.ps1 poc --vm-poc-approved }
Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
if (Test-Path "$ev\poc-after-reboot.json") {
  try {
    $poc = Get-Content "$ev\poc-after-reboot.json" -Raw | ConvertFrom-Json
    "poc after reboot: status=$($poc.status) exit=$($poc.exitCode) passed=$($poc.summary.passed) failed=$($poc.summary.failed)"
  } catch { "poc after reboot json parse error (probably refused): $((Get-Content "$ev\poc-after-reboot.json" -Raw).Substring(0, [Math]::Min(200, (Get-Content "$ev\poc-after-reboot.json" -Raw).Length)))" }
}
# second explicit install: idempotent / already current
$env:HM_INSTALL_VM = '1'
Run 'reinstall-idempotent' { & C:\hmvm\scripts\run-installer.ps1 install --vm-install-approved --consent-ref 'vm-lab:L1:2026-12-24:owner-approved-reinstall-check' }
Remove-Item Env:HM_INSTALL_VM -ErrorAction SilentlyContinue
$ri = Get-Content "$ev\reinstall-idempotent.json" -Raw
$outcome = if ($ri -match '"installOutcome":\s*"([^"]+)"') { $matches[1] } else { '(none)' }
$st = if ($ri -match '"status":\s*"([^"]+)"') { $matches[1] } else { '(none)' }
"reinstall: status=$st outcome=$outcome"
Run 'snapshot-after-reinstall' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
Run 'observe-after-reboot' { & C:\hmvm\scripts\run-poc.ps1 observe }
