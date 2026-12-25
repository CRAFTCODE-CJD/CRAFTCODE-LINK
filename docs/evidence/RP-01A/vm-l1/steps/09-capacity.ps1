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
$t0 = Get-Date
Run 'capacity' { & C:\hmvm\scripts\run-poc.ps1 capacity --vm-poc-approved --pads 5 }
"capacity duration=$([int]((Get-Date)-$t0).TotalSeconds)s"
Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
$c = Get-Content "$ev\capacity.json" -Raw | ConvertFrom-Json
"capacity: status=$($c.status) exit=$($c.exitCode) requested=$($c.requestedPads) created=$($c.createdPads)"
foreach ($r in $c.records) {
  if ($r.created) { "  attempt $($r.attempt): created key=$($r.identityKey) transport=$($r.transportIndex) xinputConnected=$($r.xinputConnectedCount) pnpXbox=$($r.pnpXbox360)" }
  else { "  attempt $($r.attempt): REFUSED type=$($r.exceptionType) code=$($r.exceptionCode) resource=$($r.resource) msg=$($r.message)" }
}
"capacity observer after: xinput=$($c.observer.afterDispose.xinputConnectedCount) pnpXbox=$($c.observer.afterDispose.pnp.matches.xbox360_045E_028E)"
Run 'observe-after-capacity' { & C:\hmvm\scripts\run-poc.ps1 observe }
