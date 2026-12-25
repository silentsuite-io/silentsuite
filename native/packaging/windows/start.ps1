# SPDX-License-Identifier: AGPL-3.0-only
# Unpacks the app and waits for its sign-in, which it shows only once the core is open.
param([Parameter(Mandatory)] [string] $Archive)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes

$folder = "$([IO.Path]::GetTempPath())/$([Guid]::NewGuid())"
Expand-Archive $Archive $folder
# Without the .NET of this machine, which a tester does not have.
$env:DOTNET_ROOT = ''
$env:PATH = "$env:SystemRoot\System32;$env:SystemRoot"
$app = Start-Process "$folder/SilentSuite Test/SilentSuite.exe" -PassThru
$end = (Get-Date).AddSeconds(60)
while ($app.MainWindowHandle -eq 0) {
    if ($app.HasExited) { throw "It ended with $($app.ExitCode)" }
    if ((Get-Date) -gt $end) { throw 'No window' }
    Start-Sleep 1
    $app.Refresh()
}
if ($app.MainWindowTitle -ne 'SilentSuite Test') { throw "The window is called $($app.MainWindowTitle)" }
$auto = [Windows.Automation.AutomationElement]
$hint = [Windows.Automation.PropertyCondition]::new($auto::NameProperty, 'Test build. Use a test account.')
while (-not $auto::FromHandle($app.MainWindowHandle).FindFirst('Descendants', $hint)) {
    if ($app.HasExited) { throw "It ended with $($app.ExitCode)" }
    if ((Get-Date) -gt $end) { throw 'No sign-in' }
    Start-Sleep 1
}
'Started'
$app.Kill()
