param([Parameter(Mandatory=$true, Position=0)][string]$Mode, [Parameter(ValueFromRemainingArguments=$true)][string[]]$Rest = @())
$env:DOTNET_ROOT = 'C:\hmvm\dotnet'
$env:PATH = 'C:\hmvm\dotnet;' + $env:PATH
$env:DOTNET_CLI_TELEMETRY_OPTOUT = '1'
$env:DOTNET_NOLOGO = '1'
& 'C:\hmvm\dotnet\dotnet.exe' 'C:\hmvm\installer\CraftCodeLink.HIDMaestro.Installer.dll' $Mode @Rest
exit $LASTEXITCODE
