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
Remove-Item Env:HM_POC_VM, Env:HM_INSTALL_VM -ErrorAction SilentlyContinue
Run 'system-facts-after-rollback' { & C:\hmvm\scripts\system-facts.ps1 }
Run 'probe-after-rollback' { & C:\hmvm\scripts\run-poc.ps1 probe }
Run 'snapshot-after-rollback' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
Run 'observe-after-rollback' { & C:\hmvm\scripts\run-poc.ps1 observe }
Run 'poc-after-rollback-nogate' { & C:\hmvm\scripts\run-poc.ps1 poc }
$p = Get-Content "$ev\probe-after-rollback.json" -Raw | ConvertFrom-Json
"probe after rollback: status=$($p.status) installed=$($p.driverInstalled) sig=$($p.signatureStatus) needsInstall=$($p.needsInstall) elevated=$($p.elevated)"
$f = Get-Content "$ev\system-facts-after-rollback.json" -Raw | ConvertFrom-Json
"rollback facts: certs=$($f.hidmaestroTestCertCounts | ConvertTo-Json -Compress) driverStore=$(@($f.driverStoreHidmaestro).Count) pf=$($f.programFilesHidMaestroExists) os=$($f.os.build) services=$($f.services | ConvertTo-Json -Compress)"
$snap = Get-Content "$ev\snapshot-after-rollback.json" -Raw
"snapshot bytes=$($snap.Length)"
