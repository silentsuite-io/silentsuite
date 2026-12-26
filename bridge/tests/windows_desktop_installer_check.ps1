# Installs, starts, updates and uninstalls the desktop app with its real installer (#171).
# For throwaway CI machines: it writes to this user's Programs folder, Start menu and Run key.
param(
    [Parameter(Mandatory)][string]$Setup,
    [Parameter(Mandatory)][string]$Out
)
$ErrorActionPreference = "Stop"
$app = "$env:LOCALAPPDATA\Programs\SilentSuite Bridge"
$exe = "$app\SilentSuite Bridge.exe"
$shortcut = "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\SilentSuite Bridge.lnk"
$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"
$uninstallKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{40CB4181-4C08-4825-BDCA-A36988DB2A56}_is1"
$startCommand = "`"$exe`" --background"
$port = 47391
New-Item -ItemType Directory -Force $Out | Out-Null
$data = Join-Path ([IO.Path]::GetTempPath()) "ssb-installer-data"
Remove-Item -Recurse -Force $data -ErrorAction SilentlyContinue
$env:SILENTSUITE_DATA_DIR = $data
$env:SILENTSUITE_LISTEN_PORT = "$port"

function Assert($condition, $message) {
    if (-not $condition) { throw "FAILED: $message" }
    Write-Host "ok - $message"
}
function Wait-Until($seconds, [scriptblock]$condition) {
    $end = (Get-Date).AddSeconds($seconds)
    while ((Get-Date) -lt $end) {
        if (& $condition) { return $true }
        Start-Sleep -Milliseconds 500
    }
    return $false
}
function Get-StartEntry { (Get-ItemProperty $runKey -ErrorAction SilentlyContinue).SilentSuiteBridgeDesktop }
function Test-Running { [bool](Get-Process -Name "SilentSuite Bridge" -ErrorAction SilentlyContinue) }
function Get-Dashboard {
    try { (Invoke-WebRequest "http://127.0.0.1:$port/" -UseBasicParsing -TimeoutSec 5).Content } catch { $null }
}
function Install($log) {
    $arguments = "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG=`"$Out\installer-$log.log`""
    $process = Start-Process $Setup -ArgumentList $arguments -PassThru
    Assert ($process.WaitForExit(300000) -and $process.ExitCode -eq 0) "$log finished with exit code $($process.ExitCode)"
}

Assert (-not (Test-Path $app)) "the app is not installed before the test"
Install "first"
Assert (Test-Path $exe) "the program is in this user's Programs folder"
Assert (Test-Path "$app\NOTICES\AGPL-3.0.txt") "the licence texts are installed"
Assert (Test-Path "$app\SOURCE.txt") "the source notice is installed"
Assert (Test-Path "$app\BUILD-INFO.json") "the file list is installed"
Assert (Test-Path "$app\README.txt") "the Qt and LGPL notice is installed"
Assert (Test-Path $shortcut) "the Start menu entry exists"
Assert ((Get-StartEntry) -eq $startCommand) "start at sign-in is set up"
Assert ((Get-ItemProperty $uninstallKey).DisplayName -eq "SilentSuite Bridge") "Windows lists the app"

# As at sign-in: the registered command.
Start-Process $exe -ArgumentList "--background"
Assert (Wait-Until 90 { Get-Dashboard }) "the installed app serves its dashboard"
Assert ((Get-Dashboard) -match 'id="startAtLoginToggle"[^>]*data-editable="true"') "start at sign-in can be changed in the app"

# Update over a running app, with a file the new version no longer has and the setting turned off.
Set-Content "$app\_internal\left-over.txt" "old"
Remove-ItemProperty $runKey -Name SilentSuiteBridgeDesktop
Install "update"
Assert (-not (Test-Running)) "the update closed the running app"
Assert (-not (Get-Process -Name QtWebEngineProcess -ErrorAction SilentlyContinue)) "no browser helper is left behind"
Assert (-not (Test-Path "$app\_internal\left-over.txt")) "the update removed old files"
Assert ($null -eq (Get-StartEntry)) "the update kept start at sign-in off"

# Uninstall while the app runs hidden, with start at sign-in on.
Set-ItemProperty $runKey -Name SilentSuiteBridgeDesktop -Value $startCommand
Start-Process $exe -ArgumentList "--background"
Assert (Wait-Until 90 { Get-Dashboard }) "the updated app serves its dashboard"
Start-Process "$app\unins000.exe" -ArgumentList "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG=`"$Out\installer-uninstall.log`"" -Wait
Assert (Wait-Until 60 { -not (Test-Path $app) }) "the uninstaller removed the program folder"
Assert (-not (Test-Running)) "the uninstaller closed the running app"
Assert ($null -eq (Get-StartEntry)) "the start entry is gone"
Assert (-not (Test-Path $shortcut)) "the Start menu entry is gone"
Assert (-not (Test-Path $uninstallKey)) "Windows no longer lists the app"
Assert (Test-Path $data) "accounts and settings stay on the computer"
Remove-Item -Recurse -Force $data -ErrorAction SilentlyContinue
