$ProgressPreference = 'SilentlyContinue'
$ev = 'C:\hmvm\evidence'
New-Item -ItemType Directory -Force -Path $ev | Out-Null
function Run([string]$name, [scriptblock]$sb) {
  $out = & $sb 2>&1 | Out-String
  $code = $global:LASTEXITCODE
  [IO.File]::WriteAllText("$ev\$name.json", $out, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText("$ev\$name.exit.txt", [string]$code, [Text.ASCIIEncoding]::new())
  "$name exit=$code"
}
Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
Remove-Item Env:HM_INSTALL_VM -ErrorAction SilentlyContinue
Run 'system-facts' { & C:\hmvm\scripts\system-facts.ps1 }
Run 'snapshot-before' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
Run 'observe-before' { & C:\hmvm\scripts\run-poc.ps1 observe }
Run 'probe-before' { & C:\hmvm\scripts\run-poc.ps1 probe }
Run 'poc-before-nogate' { & C:\hmvm\scripts\run-poc.ps1 poc }
Run 'poc-before-gate-nodriver' { $env:HM_POC_VM = '1'; & C:\hmvm\scripts\run-poc.ps1 poc --vm-poc-approved }
Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
Run 'installer-plan' { & C:\hmvm\scripts\run-installer.ps1 plan }
Run 'installer-selftest' { & C:\hmvm\scripts\run-installer.ps1 selftest }
Run 'install-decline' { & C:\hmvm\scripts\run-installer.ps1 install --vm-install-approved --consent-ref 'vm-l1:decline-test' --decline }
Run 'install-nogates' { & C:\hmvm\scripts\run-installer.ps1 install --consent-ref 'vm-l1:nogates' }
Run 'poc-selftest' { & C:\hmvm\scripts\run-poc.ps1 selftest }
Run 'snapshot-after-refusals' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
$b = Get-Content C:\hmvm\evidence\snapshot-before.json -Raw
$a = Get-Content C:\hmvm\evidence\snapshot-after-refusals.json -Raw
"snapshotBeforeEqualsAfterRefusals=$($b -eq $a)"
"baseline files: $((Get-ChildItem $ev -File).Count)"

