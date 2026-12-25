$ProgressPreference = 'SilentlyContinue'
$ev = 'C:\hmvm\evidence'
function Run([string]$name, [scriptblock]$sb) {
  $out = & $sb 2>&1 | Out-String
  $code = $global:LASTEXITCODE
  [IO.File]::WriteAllText("$ev\$name.json", $out, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText("$ev\$name.exit.txt", [string]$code, [Text.ASCIIEncoding]::new())
  "$name exit=$code"
}
# 1) independent read-only watcher running while poc creates, submits and disposes devices
$watchOut = "$ev\watch-during-poc.json"
$watchErr = "$ev\watch-during-poc.err.txt"
Remove-Item $watchOut, $watchErr, "$ev\poc-vm.json" -ErrorAction SilentlyContinue
$wp = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\hmvm\scripts\run-poc.ps1', 'watch', '--seconds', '30') -RedirectStandardOutput $watchOut -RedirectStandardError $watchErr -PassThru -WindowStyle Hidden
Start-Sleep -Seconds 2
$env:HM_POC_VM = '1'
Run 'poc-vm' { & C:\hmvm\scripts\run-poc.ps1 poc --vm-poc-approved }
Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
$wp.WaitForExit(45000) | Out-Null
"watch process exited=$($wp.HasExited) code=$($wp.ExitCode)"
Run 'observe-after-poc' { & C:\hmvm\scripts\run-poc.ps1 observe }
Run 'snapshot-after-poc' { & C:\hmvm\scripts\run-poc.ps1 snapshot }

$p = Get-Content "$ev\poc-vm.json" -Raw | ConvertFrom-Json
"poc: status=$($p.status) exit=$($p.exitCode) steps=$($p.summary.passed)/$($p.summary.failed) contextCreated=$($p.gates.hmContextCreated)"
"poc controllers: " + (($p.steps | Where-Object { $_.name -like 'create.*' } | ForEach-Object { $_.name + ' -> ' + $_.detail }) -join ' | ')
"poc observer: baseline xinput=$($p.observer.baseline.xinputConnectedCount) pnpXbox=$($p.observer.baseline.pnp.matches.xbox360_045E_028E) raw=$($p.observer.baseline.rawInputCounts | ConvertTo-Json -Compress)"
"poc observer during: xinput=$($p.observer.during.xinputConnectedCount) pnpXbox=$($p.observer.during.pnp.matches.xbox360_045E_028E) raw=$($p.observer.during.rawInputCounts | ConvertTo-Json -Compress)"
"poc observer after: xinput=$($p.observer.afterDispose.xinputConnectedCount) pnpXbox=$($p.observer.afterDispose.pnp.matches.xbox360_045E_028E) raw=$($p.observer.afterDispose.rawInputCounts | ConvertTo-Json -Compress)"
if (Test-Path $watchOut) {
  $w = Get-Content $watchOut -Raw | ConvertFrom-Json
  "watch: raw reg=$($w.rawInput.registered) kb=$($w.rawInput.keyboardEvents) kd=$($w.rawInput.keyDownEvents) ku=$($w.rawInput.keyUpEvents) mb=$($w.rawInput.mouseButtonEvents) mw=$($w.rawInput.mouseWheelEvents) mm=$($w.rawInput.mouseMoveEvents) hid=$($w.rawInput.hidEvents)"
  foreach ($s in $w.xinput.slots) { "watch slot $($s.index): connected=$($s.connectedObserved) connChg=$($s.connectionChanges) btnChg=$($s.buttonChanges) axisChg=$($s.axisChanges) neutral=$($s.neutralSamples)" }
} else { "watch output missing" }
$o = Get-Content "$ev\observe-after-poc.json" -Raw | ConvertFrom-Json
"observeAfterPoc: xinput=" + (($o.xinput | ForEach-Object { "$($_.index):$($_.connected)" }) -join ',') + " pnpMatches=" + ($o.pnp.matches | ConvertTo-Json -Compress) + " rawCounts=" + ($o.rawInput.counts | ConvertTo-Json -Compress)
