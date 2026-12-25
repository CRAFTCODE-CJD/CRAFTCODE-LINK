$ProgressPreference = 'SilentlyContinue'
$ev = 'C:\hmvm\evidence'
function Run([string]$name, [scriptblock]$sb) {
  $out = & $sb 2>&1 | Out-String
  $code = $global:LASTEXITCODE
  [IO.File]::WriteAllText("$ev\$name.json", $out, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText("$ev\$name.exit.txt", [string]$code, [Text.ASCIIEncoding]::new())
  "$name exit=$code"
}
Run 'probe-after-install' { & C:\hmvm\scripts\run-poc.ps1 probe }
Run 'snapshot-after-install' { & C:\hmvm\scripts\run-poc.ps1 snapshot }
Run 'observe-after-install' { & C:\hmvm\scripts\run-poc.ps1 observe }
Run 'install-inventory' { & C:\hmvm\scripts\inventory-after-install.ps1 }
$p = Get-Content C:\hmvm\evidence\probe-after-install.json -Raw | ConvertFrom-Json
"probeAfter: status=$($p.status) installed=$($p.driverInstalled) version=$($p.installedDriverVersion) sig=$($p.signatureStatus) elevated=$($p.elevated)"
$i = Get-Content C:\hmvm\evidence\install-inventory.json -Raw | ConvertFrom-Json
"pnputil blocks: $(@($i.pnputilHidmaestroBlocks).Count); staging files: $($i.programFilesHidMaestro.fileCount); certs: $(@($i.testCertificates).Count)"
foreach ($c in $i.testCertificates) { "cert: $($c.store) $($c.subject) $($c.thumbprint) privKey=$($c.hasPrivateKey) notAfter=$($c.notAfter)" }
foreach ($f in $i.programFilesHidMaestro.files) { "file: $($f.relativePath) $($f.bytes) $($f.signatureStatus) $($f.signerSubject)" }
"registry: " + (($i.registryHidMaestro | ForEach-Object { $_.key + '=' + (($_.values.PSObject.Properties | ForEach-Object { $_.Name + ':' + $_.Value }) -join ',') }) -join ' | ')
"services: " + (($i.services.PSObject.Properties | ForEach-Object { $_.Name + '=' + $_.Value }) -join '; ')
"gameInputSvcStartRegistry: $($i.gameInputSvcStartRegistry)"
"driverStore: " + (($i.driverStoreHidmaestro | ForEach-Object { $_.name + '[' + ($_.files -join ',') + ']' }) -join ' ; ')
