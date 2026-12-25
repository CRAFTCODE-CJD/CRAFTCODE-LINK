$ProgressPreference = 'SilentlyContinue'
$ev = 'C:\hmvm\evidence'
function Run([string]$name, [scriptblock]$sb) {
  $out = & $sb 2>&1 | Out-String
  $code = $global:LASTEXITCODE
  [IO.File]::WriteAllText("$ev\$name.json", $out, [Text.UTF8Encoding]::new($false))
  [IO.File]::WriteAllText("$ev\$name.exit.txt", [string]$code, [Text.ASCIIEncoding]::new())
  "$name exit=$code"
}
function Test-Tcp([string]$h, [int]$p, [int]$ms) {
  try {
    $c = New-Object System.Net.Sockets.TcpClient
    $ar = $c.BeginConnect($h, $p, $null, $null)
    $ok = $ar.AsyncWaitHandle.WaitOne($ms)
    if ($ok) { try { $c.EndConnect($ar) } catch { $ok = $false } }
    $c.Close()
    return $ok
  } catch { return $false }
}
$routes = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -ErrorAction SilentlyContinue)
$routeInfo = @($routes | ForEach-Object { "if=$($_.ifIndex) nh=$($_.NextHop) metric=$($_.RouteMetric) store=$($_.Store)" })
"default routes before: $($routeInfo -join ' | ')"
try {
  $onlineBefore = Test-Tcp '1.1.1.1' 443 3000
  "online before: $onlineBefore"
  foreach ($r in $routes) { Remove-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -Confirm:$false -ErrorAction Stop }
  Start-Sleep -Seconds 1
  $onlineAfter = Test-Tcp '1.1.1.1' 443 2500
  $dnsAfter = Test-Tcp '8.8.8.8' 53 2000
  "offline check: https-1.1.1.1=$onlineAfter dns-8.8.8.8=$dnsAfter"
  $routesNow = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -ErrorAction SilentlyContinue)
  "default routes while offline: $($routesNow.Count)"
  Run 'probe-offline' { & C:\hmvm\scripts\run-poc.ps1 probe }
  $p = Get-Content "$ev\probe-offline.json" -Raw | ConvertFrom-Json
  "probe offline: status=$($p.status) installed=$($p.driverInstalled) sig=$($p.signatureStatus)"
  $env:HM_POC_VM = '1'
  $t0 = Get-Date
  Run 'poc-offline' { & C:\hmvm\scripts\run-poc.ps1 poc --vm-poc-approved }
  $dur = [int]((Get-Date) - $t0).TotalSeconds
  Remove-Item Env:HM_POC_VM -ErrorAction SilentlyContinue
  $pocRaw = Get-Content "$ev\poc-offline.json" -Raw
  $st = if ($pocRaw -match '"status":\s*"([^"]+)"') { $matches[1] } else { '?' }
  "poc offline: status=$st duration=${dur}s"
  $routesStill = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -ErrorAction SilentlyContinue)
  "default routes during offline test (after poc): $($routesStill.Count)"
} finally {
  foreach ($r in $routes) {
    try {
      New-NetRoute -DestinationPrefix '0.0.0.0/0' -InterfaceIndex $r.ifIndex -NextHop $r.NextHop -RouteMetric $r.RouteMetric -ErrorAction Stop | Out-Null
    } catch { "route restore error: $($_.Exception.Message)" }
  }
  Start-Sleep -Seconds 1
  $routesAfter = @(Get-NetRoute -DestinationPrefix '0.0.0.0/0' -AddressFamily IPv4 -ErrorAction SilentlyContinue | ForEach-Object { "if=$($_.ifIndex) nh=$($_.NextHop)" })
  "default routes restored: $($routesAfter -join ' | ')"
  "online after restore: $(Test-Tcp '1.1.1.1' 443 3000)"
}
