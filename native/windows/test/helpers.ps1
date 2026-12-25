# SPDX-License-Identifier: AGPL-3.0-only
# What ui.ps1 and real.ps1 share. They set $App, $Out and $ProcessList, and may set $arguments for the
# app and $ready, which waits until the app can be used.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
$auto = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]
$types = [Windows.Automation.ControlType]
$App = (Resolve-Path $App).Path
New-Item -ItemType Directory -Force $Out | Out-Null
$failed = 0
$arguments = @()
$ready = { }

function Wait-For([string] $What, [scriptblock] $Test, [int] $Seconds = 15) {
    $until = [DateTime]::UtcNow.AddSeconds($Seconds)
    while ($true) {
        # Elements can disappear while they are read.
        try { $value = & $Test } catch [Windows.Automation.ElementNotAvailableException] { $value = $null }
        if ($value) { return $value }
        if ([DateTime]::UtcNow -gt $until) { throw "Timed out waiting for $What" }
        Start-Sleep -Milliseconds 150
    }
}

# Menus and pickers can be windows of their own, so search all windows of the process.
function Search([Windows.Automation.Condition] $Condition) {
    $mine = [Windows.Automation.PropertyCondition]::new($auto::ProcessIdProperty, $script:process.Id)
    foreach ($window in $auto::RootElement.FindAll($scope::Children, $mine)) {
        $window.FindAll($scope::Descendants, $Condition)
    }
}

function Find-Id([string] $Id) {
    Search ([Windows.Automation.PropertyCondition]::new($auto::AutomationIdProperty, $Id)) | Select-Object -First 1
}

function Find-Name([string] $Name, $Type) {
    Search ([Windows.Automation.PropertyCondition]::new($auto::NameProperty, $Name)) |
        Where-Object { -not $Type -or $_.Current.ControlType -eq $Type } | Select-Object -First 1
}

function Wait-Id([string] $Id) { Wait-For $Id { Find-Id $Id } }
function Wait-Name([string] $Name, $Type) { Wait-For "'$Name'" { Find-Name $Name $Type } }

# The buttons of the events with this title that are on screen or can be scrolled to.
function Get-Events([string] $Title) {
    Search ([Windows.Automation.PropertyCondition]::new($auto::ControlTypeProperty, $types::Button)) |
        Where-Object { "$($_.Current.Name)".StartsWith("$Title, ") } # One that is just going has no name.
}

function Wait-Event([string] $Title) { Wait-For "the event '$Title'" { Get-Events $Title | Select-Object -First 1 } }

function Get-Pattern($Element, $Pattern) {
    try { $Element.GetCurrentPattern($Pattern) }
    catch { throw "'$($Element.Current.Name)' ($($Element.Current.ClassName)) has no $($Pattern.ProgrammaticName)" }
}

function Invoke-Element($Element) { (Get-Pattern $Element ([Windows.Automation.InvokePattern]::Pattern)).Invoke() }
function Get-Text([string] $Id) { (Get-Pattern (Wait-Id $Id) ([Windows.Automation.ValuePattern]::Pattern)).Current.Value }
function Set-Text([string] $Id, [string] $Text) {
    (Get-Pattern (Wait-Id $Id) ([Windows.Automation.ValuePattern]::Pattern)).SetValue($Text)
}

function Send([string] $Keys) {
    [Windows.Forms.SendKeys]::SendWait($Keys)
    Start-Sleep -Milliseconds 100
}

function Get-FocusedField { Get-Pattern $auto::FocusedElement ([Windows.Automation.ValuePattern]::Pattern) }

function Assert([bool] $Value, [string] $What) { if (-not $Value) { throw "Expected: $What" } }

function Save-Screenshot([string] $Name) {
    Start-Sleep -Milliseconds 1200 # Let animations finish.
    $box = $script:window.Current.BoundingRectangle
    $image = [Drawing.Bitmap]::new([int]$box.Width, [int]$box.Height)
    $graphics = [Drawing.Graphics]::FromImage($image)
    $graphics.CopyFromScreen([int]$box.X, [int]$box.Y, 0, 0, $image.Size)
    $image.Save((Join-Path $Out "$Name.png"))
    $graphics.Dispose(); $image.Dispose()
}

function Check([string] $Name, [scriptblock] $Test) {
    $options = if ($script:arguments) { @{ ArgumentList = $script:arguments } } else { @{} }
    $script:process = Start-Process $App -PassThru @options
    Add-Content $ProcessList $script:process.Id
    $script:window = $null
    try {
        Wait-For 'the main window' {
            $script:process.Refresh()
            $script:process.HasExited -or $script:process.MainWindowHandle -ne 0
        } 30 | Out-Null
        if ($script:process.HasExited) { throw "The app exited with code $($script:process.ExitCode)" }
        $script:window = $auto::FromHandle($script:process.MainWindowHandle)
        $frame = Get-Pattern $script:window ([Windows.Automation.WindowPattern]::Pattern)
        $frame.SetWindowVisualState([Windows.Automation.WindowVisualState]::Maximized)
        & $script:ready
        & $Test
        if (-not $script:process.HasExited) { $frame.Close() }
        Assert $script:process.WaitForExit(15000) 'the app exits after its window closed'
        Assert ($script:process.ExitCode -eq 0) "exit code 0, not $($script:process.ExitCode)"
        "ok - $Name"
    }
    catch {
        $script:failed++
        "FAILED - $Name`n  $_`n  $($_.ScriptStackTrace -replace "`n", "`n  ")"
        if ($script:window -and -not $script:process.HasExited) {
            try {
                Save-Screenshot "failed-$($script:failed)"
                $seen = Search ([Windows.Automation.Condition]::TrueCondition) | Select-Object -First 80 |
                    ForEach-Object { "$($_.Current.AutomationId)|$($_.Current.Name)" }
                "  On screen: $($seen -join '; ')"
            }
            catch { "  (no screenshot: $_)" }
        }
    }
    finally {
        if (-not $script:process.HasExited) { $script:process.Kill(); $script:process.WaitForExit() }
    }
}

# As the user closes the window. The app asks if something would be lost.
function Close-Losing([string] $What) {
    Send '%{F4}'
    Wait-Name 'Lose unsaved changes?' | Out-Null
    Wait-Name $What | Out-Null
    Invoke-Element (Wait-Name 'Close anyway' $types::Button)
    Wait-For 'the app to end' { $script:process.HasExited } | Out-Null
}

function Select-Item([string] $Box, [string] $Item) {
    $pattern = Get-Pattern (Wait-Id $Box) ([Windows.Automation.ExpandCollapsePattern]::Pattern)
    $pattern.Expand()
    (Get-Pattern (Wait-Name $Item $types::ListItem) ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    $pattern.Collapse()
}

# Into the text of a number box, which stays focused.
function Send-Number([string] $Box, [string] $Number) {
    $isText = [Windows.Automation.PropertyCondition]::new($auto::ControlTypeProperty, $types::Edit)
    (Wait-For "the text of $Box" { (Find-Id $Box).FindFirst($scope::Descendants, $isText) }).SetFocus()
    Send "^a$Number"
}

function Get-Number([string] $Box) {
    (Get-Pattern (Wait-Id $Box) ([Windows.Automation.RangeValuePattern]::Pattern)).Current.Value
}

function Open-Event([string] $Title) {
    Invoke-Element (Wait-Event $Title)
    Wait-Id 'TitleBox' | Out-Null
}

function New-Event([string] $Title) {
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' $Title
    Invoke-Element (Wait-Id 'SaveButton')
}

function Wait-Closed { Wait-For 'the editor to close' { -not (Find-Id 'TitleBox') } | Out-Null }

function Open-Section([string] $Name) {
    (Get-Pattern (Wait-Name $Name $types::ListItem) ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    Wait-For "the list '$Name'" { Find-Name $Name $types::List } | Out-Null
}

# As the notes name an event.
function Quoted([string] $Title) { "$([char]0x201C)$Title$([char]0x201D)" }

# The tasks or contacts whose name begins with this.
function Get-Lines([string] $Name) {
    Search ([Windows.Automation.PropertyCondition]::new($auto::ControlTypeProperty, $types::ListItem)) |
        Where-Object { $_.Current.Name -eq $Name -or "$($_.Current.Name)".StartsWith("$Name, ") }
}

function Wait-Line([string] $Name) { Wait-For "the line '$Name'" { Get-Lines $Name | Select-Object -First 1 } }
function Wait-NoLine([string] $Name) { Wait-For "'$Name' to go" { -not (Get-Lines $Name) } | Out-Null }

# With the keyboard. `$Field` is one that the editor has.
function Open-Line([string] $Name, [string] $Field) {
    (Wait-Line $Name).SetFocus()
    Send '{ENTER}'
    Wait-Id $Field | Out-Null
}

# What the closed box shows.
function Get-Choice([string] $Name) {
    (Get-Pattern (Wait-Name $Name $types::ComboBox) ([Windows.Automation.SelectionPattern]::Pattern)).Current.GetSelection()[0].Current.Name
}

function Save-Editor {
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-For 'the editor to close' { -not (Find-Id 'SaveButton') } | Out-Null
}

function Toggle-Element($Element) { (Get-Pattern $Element ([Windows.Automation.TogglePattern]::Pattern)).Toggle() }

# The button with this ID and name in the same bar as the text.
function Get-NoteButton([string] $Note, [string] $Id, [string] $Name) {
    $bar = Wait-For "the note '$Note'" {
        Search ([Windows.Automation.PropertyCondition]::new($auto::NameProperty, $Note)) | Select-Object -First 1
    }
    $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
    $isButton = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new($auto::AutomationIdProperty, $Id),
        [Windows.Automation.PropertyCondition]::new($auto::NameProperty, $Name))
    while ($bar -and -not ($button = $bar.FindFirst($scope::Subtree, $isButton))) { $bar = $walker.GetParent($bar) }
    $button
}
