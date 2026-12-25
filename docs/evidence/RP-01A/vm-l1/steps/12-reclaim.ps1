$ProgressPreference = 'SilentlyContinue'
$ev = 'C:\hmvm\evidence'
function Run([string]$name, [scriptblock]$sb) {
  $out = & $sb 2>&1 | Out-String
  $code = $global:LASTEXITCODE
  [IO.File]::WriteAllText("$ev\$name.json", $out, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText("$ev\$name.exit.txt", [string]$code, [Text.ASCIIEncoding]::new())
  "$name exit=$code"
}
$env:HM_POC_VM = '1'
Run 'poc-after-crash-reclaim' { & C:\hmvm\scripts\run-poc.ps1 poc --vm-poc-approved }
Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
$p = Get-Content "$ev\poc-after-crash-reclaim.json" -Raw | ConvertFrom-Json
"poc after crash: status=$($p.status) exit=$($p.exitCode) steps=$($p.summary.passed)/$($p.summary.failed)"
$p.steps | Where-Object { $_.name -like 'create.*' } | ForEach-Object { "  $($_.name): $($_.detail)" }
"  observer baseline: xinput=$($p.observer.baseline.xinputConnectedCount) pnpXbox=$($p.observer.baseline.pnp.matches.xbox360_045E_028E)"
"  observer during: xinput=$($p.observer.during.xinputConnectedCount) pnpXbox=$($p.observer.during.pnp.matches.xbox360_045E_028E)"
"  observer after: xinput=$($p.observer.afterDispose.xinputConnectedCount) pnpXbox=$($p.observer.afterDispose.pnp.matches.xbox360_045E_028E)"
Run 'observe-after-reclaim' { & C:\hmvm\scripts\run-poc.ps1 observe }
Run 'snapshot-after-crash-reclaim' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
