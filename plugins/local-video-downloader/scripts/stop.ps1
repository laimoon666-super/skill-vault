#requires -Version 5.1
$ErrorActionPreference = "SilentlyContinue"
$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$Target = (Join-Path $RootDir "server\app.py")

$procs = Get-CimInstance Win32_Process | Where-Object {
    ($_.Name -eq "python.exe" -or $_.Name -eq "pythonw.exe") -and
    $_.CommandLine -and
    $_.CommandLine.Contains($Target)
}
foreach ($p in $procs) {
    Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
}