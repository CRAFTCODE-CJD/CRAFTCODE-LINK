$ProgressPreference = 'SilentlyContinue'
$ev = 'C:\hmvm\evidence'
$env:HM_INSTALL_VM = '1'
$out = & C:\hmvm\scripts\run-installer.ps1 install --vm-install-approved --consent-ref 'vm-lab:L1:2026-12-24:owner-approved-explicit-install' 2>&1 | Out-String
$code = $LASTEXITCODE
[IO.File]::WriteAllText("$ev\install.json", $out, [Text.UTF8Encoding]::new($false))
[IO.File]::WriteAllText("$ev\install.exit.txt", [string]$code, [Text.ASCIIEncoding]::new())
Remove-Item Env:HM_INSTALL_VM -ErrorAction SilentlyContinue
"install exit=$code"
try {
  $j = $out | ConvertFrom-Json
  "status=$($j.status) outcome=$($j.installOutcome) probeAfter=$($j.probeAfter.status) diffCount=$(@($j.snapshotDiff).Count)"
  "deviations: gameInputSvc before=$($j.deviations.gameInputSvc.before) after=$($j.deviations.gameInputSvc.after) changed=$($j.deviations.gameInputSvc.changed)"
  "steps: " + (($j.steps | ForEach-Object { "$($_.name)=$($_.status)" }) -join '; ')
  "diff keys: " + ((@($j.snapshotDiff) | ForEach-Object { $_.key }) -join ', ')
} catch { "install json parse error: $($_.Exception.Message)" }
