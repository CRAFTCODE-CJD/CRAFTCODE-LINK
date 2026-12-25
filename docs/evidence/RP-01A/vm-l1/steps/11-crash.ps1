$ProgressPreference = 'SilentlyContinue'
$ev = 'C:\hmvm\evidence'
function Run([string]$name, [scriptblock]$sb) {
  $out = & $sb 2>&1 | Out-String
  $code = $global:LASTEXITCODE
  [IO.File]::WriteAllText("$ev\$name.json", $out, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText("$ev\$name.exit.txt", [string]$code, [Text.ASCIIEncoding]::new())
  "$name exit=$code"
}
Remove-Item "$ev\crash-ready.json", "$ev\crash-hold.json" -ErrorAction SilentlyContinue
$env:HM_POC_VM = '1'
$hp = Start-Process -FilePath 'powershell.exe' -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'C:\hmvm\scripts\run-poc.ps1', 'hold', '--vm-poc-approved', '--seconds', '60', '--pads', '1', '--ready-file', "$ev\crash-ready.json") -RedirectStandardOutput "$ev\crash-hold.json" -RedirectStandardError "$ev\crash-hold.err.txt" -PassThru -WindowStyle Hidden
Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
$t0 = Get-Date
while (-not (Test-Path "$ev\crash-ready.json") -and ((Get-Date) - $t0).TotalSeconds -lt 40) { Start-Sleep -Milliseconds 300 }
"crash ready=$((Test-Path "$ev\crash-ready.json")) after $([int]((Get-Date) - $t0).TotalSeconds)s"
if (Test-Path "$ev\crash-ready.json") {
  $r = Get-Content "$ev\crash-ready.json" -Raw | ConvertFrom-Json
  $target = [int]$r.pid
  "target pid=$target controllers=$($r.controllers.Count) xinput=$($r.observer.xinputConnectedCount) pnpXbox=$($r.observer.pnp.matches.xbox360_045E_028E)"
  Run 'observe-before-kill' { & C:\hmvm\scripts\run-poc.ps1 observe }
  Stop-Process -Id $target -Force -ErrorAction SilentlyContinue
  "killed pid $target; wait 3s"
  Start-Sleep -Seconds 3
  "target still alive=$([bool](Get-Process -Id $target -ErrorAction SilentlyContinue)); hold wrapper exited=$($hp.HasExited)"
  Run 'observe-after-kill' { & C:\hmvm\scripts\run-poc.ps1 observe }
  Start-Sleep -Seconds 1
  Run 'snapshot-after-crash' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
  Run 'observe-after-kill-2' { & C:\hmvm\scripts\run-poc.ps1 observe }
  $o = Get-Content "$ev\observe-after-kill.json" -Raw
  $m = [regex]::Matches($o, '"connected":\s*(true|false)')
  "observe after kill xinput connected flags: " + (($m | ForEach-Object { $_.Groups[1].Value }) -join ',')
  $o2 = Get-Content "$ev\observe-after-kill-2.json" -Raw
  $m2 = [regex]::Matches($o2, '"connected":\s*(true|false)')
  "observe after kill 2 xinput connected flags: " + (($m2 | ForEach-Object { $_.Groups[1].Value }) -join ',')
  $lines = Select-String -Path "$ev\observe-after-kill.json" -Pattern 'xbox360_045E_028E|hidmaestro"|keychron|g502' | ForEach-Object { $_.Line.Trim() }
  "after kill pnp match lines: $($lines -join ' | ')"
}
