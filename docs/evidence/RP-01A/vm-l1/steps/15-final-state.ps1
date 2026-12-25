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
Run 'system-facts-final' { & C:\hmvm\scripts\system-facts.ps1 }
Run 'probe-final' { & C:\hmvm\scripts\run-poc.ps1 probe }
Run 'snapshot-final' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
Run 'observe-final' { & C:\hmvm\scripts\run-poc.ps1 observe }
Run 'install-inventory-final' { & C:\hmvm\scripts\inventory-after-install.ps1 }
$p = Get-Content "$ev\probe-final.json" -Raw | ConvertFrom-Json
"probe final: status=$($p.status) installed=$($p.driverInstalled) version=$($p.installedDriverVersion) sig=$($p.signatureStatus)"
$f = Get-Content "$ev\system-facts-final.json" -Raw | ConvertFrom-Json
"final facts: certs=$($f.hidmaestroTestCertCounts | ConvertTo-Json -Compress) driverStore=$(@($f.driverStoreHidmaestro).Count) hidmaestroProcesses=$(@($f.hidmaestroProcesses).Count) services.GameInputSvc=$($f.services.GameInputSvc)"
"evidence files: $((Get-ChildItem $ev -File).Count), total bytes: $((Get-ChildItem $ev -File | Measure-Object Length -Sum).Sum)"
