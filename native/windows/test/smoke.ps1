# SPDX-License-Identifier: AGPL-3.0-only
# Starts the app, checks through UI Automation that the core's made-up month is on screen, uses the
# month buttons and a calendar check box, saves a screenshot per theme, and closes the window.
param(
    [Parameter(Mandatory)] [string] $App,
    [Parameter(Mandatory)] [string] $Out
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing
$auto = [Windows.Automation.AutomationElement]
$descendants = [Windows.Automation.TreeScope]::Descendants

function Wait-For([string] $What, [scriptblock] $Test) {
    $until = [DateTime]::UtcNow.AddSeconds(30)
    while ([DateTime]::UtcNow -lt $until) {
        $value = & $Test
        if ($value) { return $value }
        Start-Sleep -Milliseconds 200
    }
    throw "Timed out waiting for $What"
}

function Find([string] $Name) {
    $condition = [Windows.Automation.PropertyCondition]::new($auto::NameProperty, $Name)
    $window.FindFirst($descendants, $condition)
}

function Get-Title {
    $condition = [Windows.Automation.PropertyCondition]::new($auto::AutomationIdProperty, 'MonthTitle')
    $window.FindFirst($descendants, $condition).Current.Name
}

function Get-Pattern($Element, $Pattern) {
    try { $Element.GetCurrentPattern($Pattern) }
    catch { throw "'$($Element.Current.Name)' ($($Element.Current.ClassName)) has no $($Pattern.ProgrammaticName)" }
}

function Invoke-Button([string] $Name) {
    Get-Pattern (Find $Name) ([Windows.Automation.InvokePattern]::Pattern) | ForEach-Object Invoke
}

New-Item -ItemType Directory -Force $Out | Out-Null
$themes = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
$app = (Resolve-Path $App).Path

foreach ($theme in 'light', 'dark') {
    New-Item -Path $themes -Force -ErrorAction SilentlyContinue | Out-Null
    Set-ItemProperty $themes AppsUseLightTheme ([int]($theme -eq 'light')) -Type DWord
    $process = Start-Process $app -PassThru
    try {
        Wait-For 'the main window' { $process.Refresh(); $process.HasExited -or $process.MainWindowHandle -ne 0 } | Out-Null
        if ($process.HasExited) { throw "The app exited with code $($process.ExitCode)" }
        $window = $auto::FromHandle($process.MainWindowHandle)
        $frame = Get-Pattern $window ([Windows.Automation.WindowPattern]::Pattern)
        $frame.SetWindowVisualState([Windows.Automation.WindowVisualState]::Maximized)

        foreach ($name in 'Personal', 'Familie', 'Team holidays', 'Lisbon') {
            Wait-For "'$name'" { Find $name } | Out-Null
        }
        Start-Sleep -Seconds 2 # Let the opening animations finish before the screenshot.
        $box = $window.Current.BoundingRectangle
        $image = [Drawing.Bitmap]::new([int]$box.Width, [int]$box.Height)
        $graphics = [Drawing.Graphics]::FromImage($image)
        $graphics.CopyFromScreen([int]$box.X, [int]$box.Y, 0, 0, $image.Size)
        $image.Save((Join-Path $Out "month-$theme.png"))
        $graphics.Dispose(); $image.Dispose()

        $title = Get-Title
        Invoke-Button 'Next month'
        Wait-For 'the next month' { (Get-Title) -ne $title } | Out-Null
        Invoke-Button 'Previous month'
        Wait-For 'the first month again' { (Get-Title) -eq $title } | Out-Null

        $toggle = Get-Pattern (Find 'Familie') ([Windows.Automation.TogglePattern]::Pattern)
        $toggle.Toggle()
        Wait-For 'the hidden calendar to leave the month' { -not (Find 'Lisbon') } | Out-Null

        $frame.Close()
        if (-not $process.WaitForExit(15000)) { throw 'The app did not exit after its window closed' }
        if ($process.ExitCode -ne 0) { throw "The app exited with code $($process.ExitCode)" }
        "ok - $theme"
    }
    finally {
        if (-not $process.HasExited) { $process.Kill() }
    }
}
