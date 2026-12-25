$ProgressPreference = 'SilentlyContinue'
$ev = 'C:\hmvm\evidence'
function Run([string]$name, [scriptblock]$sb) {
  $out = & $sb 2>&1 | Out-String
  $code = $global:LASTEXITCODE
  [IO.File]::WriteAllText("$ev\$name.json", $out, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText("$ev\$name.exit.txt", [string]$code, [Text.ASCIIEncoding]::new())
  "$name exit=$code"
}
$ready = "$ev\hold-ready.json"
$holdOut = "$ev\hold.json"
$holdErr = "$ev\hold.err.txt"
Remove-Item $ready, $holdOut, $holdErr -ErrorAction SilentlyContinue
$env:HM_POC_VM = '1'
$hp = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\hmvm\scripts\run-poc.ps1', 'hold', '--vm-poc-approved', '--seconds', '22', '--pads', '1', '--ready-file', $ready) -RedirectStandardOutput $holdOut -RedirectStandardError $holdErr -PassThru -WindowStyle Hidden
Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
$t0 = Get-Date
$deadline = (Get-Date).AddSeconds(40)
while (-not (Test-Path $ready) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
"readyFile=$((Test-Path $ready)) after $([int]((Get-Date) - $t0).TotalSeconds)s"
Run 'observe-while-hold' { & C:\hmvm\scripts\run-poc.ps1 observe }
Run 'watch-hold' { & C:\hmvm\scripts\run-poc.ps1 watch --seconds 4 }
$hp.WaitForExit(45000) | Out-Null
"hold process exited=$($hp.HasExited)"
if (Test-Path $holdErr) { $errText = Get-Content $holdErr -Raw; if ($errText) { "hold stderr: $errText" } }
Run 'observe-after-hold' { & C:\hmvm\scripts\run-poc.ps1 observe }
Run 'snapshot-after-hold' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
if (Test-Path $holdOut) {
  $h = Get-Content $holdOut -Raw | ConvertFrom-Json
  "hold: status=$($h.status) exit=$($h.exitCode) seconds=$($h.seconds) controllers=" + (($h.controllers | ForEach-Object { "$($_.kind):$($_.identityKey)@$($_.transportIndex)" }) -join ',')
  "hold observer: baseline xinput=$($h.observer.baseline.xinputConnectedCount) pnpXbox=$($h.observer.baseline.pnp.matches.xbox360_045E_028E); during xinput=$($h.observer.during.xinputConnectedCount) pnpXbox=$($h.observer.during.pnp.matches.xbox360_045E_028E) raw=$($h.observer.during.rawInputCounts | ConvertTo-Json -Compress); after xinput=$($h.observer.afterDispose.xinputConnectedCount) pnpXbox=$($h.observer.afterDispose.pnp.matches.xbox360_045E_028E)"
}
if (Test-Path $ready) {
  $r = Get-Content $ready -Raw | ConvertFrom-Json
  "ready: pid=$($r.pid) controllers=" + (($r.controllers | ForEach-Object { "$($_.kind):$($_.identityKey)@$($_.transportIndex)" }) -join ',') + " xinput=$($r.observer.xinputConnectedCount) pnpXbox=$($r.observer.pnp.matches.xbox360_045E_028E) raw=$($r.observer.rawInputCounts | ConvertTo-Json -Compress)"
}
