$ProgressPreference = 'SilentlyContinue'
if (Test-Path C:\hmpoc) { Remove-Item C:\hmpoc -Recurse -Force }
Expand-Archive -LiteralPath C:\hmpoc.zip -DestinationPath C:\ -Force
Get-ChildItem C:\hmpoc | Select-Object Name
"poc files: $((Get-ChildItem C:\hmpoc\poc -File).Count)"
"installer files: $((Get-ChildItem C:\hmpoc\installer -File).Count)"
& C:\hmpoc\dotnet\dotnet.exe --list-runtimes
