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
Run 'cycle-pad-50' { & C:\hmvm\scripts\run-poc.ps1 cycle --vm-poc-approved --cycles 50 --profile pad }
Run 'cycle-keyboard-10' { & C:\hmvm\scripts\run-poc.ps1 cycle --vm-poc-approved --cycles 10 --profile keyboard }
Run 'cycle-mouse-10' { & C:\hmvm\scripts\run-poc.ps1 cycle --vm-poc-approved --cycles 10 --profile mouse }
Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
foreach ($n in @('cycle-pad-50','cycle-keyboard-10','cycle-mouse-10')) {
  $c = Get-Content "$ev\$n.json" -Raw | ConvertFrom-Json
  "cycle[$n]: status=$($c.status) requested=$($c.cyclesRequested) completed=$($c.cyclesCompleted) failures=$($c.failures) identityStable=$($c.identityStable) durationMs=$($c.durationMs) afterXinput=$($c.observer.afterDispose.xinputConnectedCount) afterPnpXbox=$($c.observer.afterDispose.pnp.matches.xbox360_045E_028E) pnpSamples=" + (($c.pnpSamples | ForEach-Object { "$($_.cycle):xbox=$($_.pnpXbox360)/xi=$($_.xinputConnectedCount)" }) -join ',')
}
Run 'observe-after-cycles' { & C:\hmvm\scripts\run-poc.ps1 observe }
Run 'snapshot-after-cycles' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
