# SPDX-License-Identifier: AGPL-3.0-only
# Uses the app the way a person does, through UI Automation and the keyboard. It runs on the core's
# made-up account. Every check starts the app again, so each begins with the same data.
param(
    [Parameter(Mandatory)] [string] $App,
    [Parameter(Mandatory)] [string] $Out,
    # One line for each process started, for network.ps1.
    [Parameter(Mandatory)] [string] $ProcessList
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
$auto = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]
$types = [Windows.Automation.ControlType]
$App = (Resolve-Path $App).Path
New-Item -ItemType Directory -Force $Out | Out-Null
$script:failed = 0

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
        Where-Object { $_.Current.Name.StartsWith("$Title, ") }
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
    $script:process = Start-Process $App -PassThru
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
        Wait-Event 'Stand-up' | Out-Null
        & $Test
        $frame.Close()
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

function Open-Agenda {
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    # Rows of the agenda are taller than events in the month. A row that is scrolled away has no size.
    Wait-For 'the agenda' { Get-Events 'Stand-up' | Where-Object { $_.Current.BoundingRectangle.Height -gt 30 } } | Out-Null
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

function Set-Theme([bool] $Light) {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
    if (-not (Test-Path $key)) { New-Item $key -Force | Out-Null }
    Set-ItemProperty $key AppsUseLightTheme ([int]$Light) -Type DWord
}

Set-Theme $true
Check 'the month shows the core''s events' {
    foreach ($name in 'Personal', 'Work', 'Familie', 'Team holidays') { Wait-Name $name | Out-Null }
    Wait-Event 'Lisbon' | Out-Null
    Save-Screenshot 'month-light'
}

Check 'going to other months and back' {
    $title = (Wait-Id 'PeriodTitle').Current.Name
    Invoke-Element (Wait-Id 'NextButton')
    Wait-For 'the next month' { (Find-Id 'PeriodTitle').Current.Name -ne $title } | Out-Null
    Invoke-Element (Wait-Name 'Today' $types::Button)
    Wait-For 'this month' { (Find-Id 'PeriodTitle').Current.Name -eq $title } | Out-Null
}

Check 'hiding a calendar' {
    Wait-Event 'Lisbon' | Out-Null
    (Get-Pattern (Wait-Name 'Familie') ([Windows.Automation.TogglePattern]::Pattern)).Toggle()
    Wait-For 'its events to go' { -not (Get-Events 'Lisbon') } | Out-Null
}

Check 'the week and the agenda' {
    (Wait-Id 'NewButton').SetFocus()
    Send '^2'
    Wait-Name ([DateTime]::Today.AddHours(13).ToString('t')) | Out-Null
    Wait-Event 'Stand-up' | Out-Null
    Save-Screenshot 'week'
    Open-Agenda
    Save-Screenshot 'agenda'
}

# Nothing in the app reads again after a save except the core's change listener.
Check 'a new event with the keyboard only, shown through the change listener' {
    Open-Agenda
    Send '^n'
    Wait-For 'the title to have the focus' { $auto::FocusedElement.Current.AutomationId -eq 'TitleBox' } | Out-Null
    Send 'Keyboard event'
    Assert ((Get-Text 'TitleBox') -eq 'Keyboard event') 'the typed title'
    Save-Screenshot 'editor-new'
    Send '^s'
    Wait-Closed
    Wait-Event 'Keyboard event' | Out-Null
}

Check 'changing one and all of a repeating event' {
    Open-Agenda
    $before = @(Get-Events 'Stand-up').Count
    Open-Event 'Stand-up'
    Save-Screenshot 'editor-repeating'
    Set-Text 'TitleBox' 'Moved'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'This event' $types::MenuItem)
    Wait-Closed
    Wait-Event 'Moved' | Out-Null
    Assert (@(Get-Events 'Moved').Count -eq 1) 'one changed event'
    Assert (@(Get-Events 'Stand-up').Count -eq $before - 1) 'the others unchanged'
    Open-Event 'Stand-up'
    Set-Text 'TitleBox' 'Daily'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::MenuItem)
    Wait-Closed
    Wait-Event 'Daily' | Out-Null
    Assert (-not (Get-Events 'Stand-up')) 'no event with the old title'
}

Check 'a new repeat rule is for all events only' {
    Open-Agenda
    Open-Event 'Stand-up'
    $box = Wait-Id 'RepeatBox'
    (Get-Pattern $box ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
    (Get-Pattern (Wait-Name 'Monthly' $types::ListItem) ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    (Get-Pattern $box ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Collapse()
    Invoke-Element (Wait-Id 'SaveButton')
    Assert (-not (Wait-Name 'This event' $types::MenuItem).Current.IsEnabled) '"This event" is off'
    Assert (Wait-Name 'All events' $types::MenuItem).Current.IsEnabled '"All events" is on'
}

Check 'deleting one event and one of a repeating event' {
    Open-Agenda
    Open-Event 'Zahnarzt Müller'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete event' $types::MenuItem)
    Wait-Closed
    Wait-For 'the event to go' { -not (Get-Events 'Zahnarzt Müller') } | Out-Null
    $before = @(Get-Events 'Stand-up').Count
    Open-Event 'Stand-up'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'This event' $types::MenuItem)
    Wait-Closed
    Wait-For 'one event less' { @(Get-Events 'Stand-up').Count -eq $before - 1 } | Out-Null
}

Check 'a save that fails keeps what was typed' {
    Open-Agenda
    New-Event 'refused'
    Wait-Name 'The change was not saved.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'refused') 'the title after a refusal'
    Set-Text 'TitleBox' 'conflict'
    Set-Text 'LocationBox' 'Room 5'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-For 'the answer' { (Find-Id 'SaveButton').Current.IsEnabled } | Out-Null
    Assert ((Get-Text 'LocationBox') -eq 'Room 5') 'the location after a conflict'
    Set-Text 'TitleBox' 'Saved at last'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-Event 'Saved at last' | Out-Null
}

Check 'a conflict offers the stored event' {
    Open-Agenda
    Open-Event 'Zahnarzt Müller'
    Set-Text 'TitleBox' 'conflict'
    Invoke-Element (Wait-Id 'SaveButton')
    $reload = Wait-Name 'Discard and reload' $types::Button
    Assert ((Get-Text 'TitleBox') -eq 'conflict') 'the typed title'
    Save-Screenshot 'editor-conflict'
    Invoke-Element $reload
    Wait-For 'the stored title' { (Get-Text 'TitleBox') -eq 'Zahnarzt Müller' } | Out-Null
}

Check 'an unconfirmed save is checked, not repeated' {
    Open-Agenda
    New-Event 'unconfirmed'
    $again = Wait-Name 'Check again' $types::Button
    Assert (-not (Wait-Id 'SaveButton').Current.IsEnabled) 'no second save'
    Save-Screenshot 'editor-unconfirmed'
    Invoke-Element $again
    Wait-Closed
    Wait-Event 'unconfirmed' | Out-Null
    Assert (@(Get-Events 'unconfirmed').Count -eq 1) 'one event'
}

Check 'an unconfirmed save can be checked after its editor is closed' {
    Open-Agenda
    New-Event 'unconfirmed'
    Wait-Name 'Check again' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
    Wait-Name "$([char]0x201C)unconfirmed$([char]0x201D) is not confirmed by the server." | Out-Null
    Assert (-not (Get-Events 'unconfirmed')) 'no event yet'
    Save-Screenshot 'agenda-unconfirmed'
    Invoke-Element (Wait-Id 'CheckButton')
    Wait-Event 'unconfirmed' | Out-Null
    Wait-For 'the note to go' { -not (Find-Id 'CheckButton') } | Out-Null
}

Check 'a read-only calendar cannot be changed' {
    Open-Agenda
    Open-Event 'Office closed'
    Assert (-not (Find-Id 'SaveButton')) 'no save button'
    Assert (-not (Find-Id 'DeleteButton')) 'no delete button'
    $title = Get-Pattern (Wait-Id 'TitleBox') ([Windows.Automation.ValuePattern]::Pattern)
    Assert $title.Current.IsReadOnly 'a read-only title'
    Assert (-not (Wait-Id 'CalendarBox').Current.IsEnabled) 'the calendar is off'
    Save-Screenshot 'editor-read-only'
    Send '{ESC}'
    Wait-Closed
}

Check 'leaving with changes asks first' {
    Open-Agenda
    Open-Event 'Zahnarzt Müller'
    Send '{ESC}'
    Wait-Closed
    Open-Event 'Zahnarzt Müller'
    Set-Text 'TitleBox' 'Changed'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Keep editing' $types::Button)
    Wait-For 'the dialog to close' { -not (Find-Name 'Keep editing') } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Changed') 'the typed title'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
    Wait-Event 'Zahnarzt Müller' | Out-Null
}

Check 'signing out and in again' {
    New-Event 'unconfirmed'
    Wait-Name 'Check again' | Out-Null
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed

    $account = Wait-Id 'AccountButton'
    if (-not $account.Current.IsEnabled) { throw 'The account button is off' }
    (Get-Pattern $account ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
    Invoke-Element (Wait-Name 'Sign out' $types::MenuItem)
    Invoke-Element (Wait-Name 'Sign out' $types::Button)
    Wait-Name '1 change is not confirmed by the server.' | Out-Null
    Invoke-Element (Wait-Name 'Sign out anyway' $types::Button)
    Wait-Id 'NameField' | Out-Null
    Assert (-not (Get-Events 'Stand-up')) 'no events after signing out'
    Save-Screenshot 'sign-in'

    # Keyboard only: name, password, Enter.
    Wait-For 'the name to have the focus' { $auto::FocusedElement.Current.AutomationId -eq 'NameField' } | Out-Null
    Send 'two-factor{TAB}wrong{ENTER}'
    Wait-Name 'Wrong name or password.' | Out-Null
    (Wait-Id 'PasswordField').SetFocus()
    Send '^asynthetic{ENTER}'
    Wait-Id 'CodeField' | Out-Null
    Save-Screenshot 'sign-in-code'
    Send '000000{ENTER}'
    Wait-Name 'Wrong code.' | Out-Null
    Set-Text 'CodeField' '123456'
    Invoke-Element (Wait-Id 'ConfirmButton')
    Wait-Event 'Stand-up' | Out-Null
}

Check 'signing in to an own server' {
    (Get-Pattern (Wait-Id 'AccountButton') ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
    Invoke-Element (Wait-Name 'Sign out' $types::MenuItem)
    Invoke-Element (Wait-Name 'Sign out' $types::Button)
    Set-Text 'NameField' 'someone'
    (Get-Pattern (Wait-Id 'OwnServer') ([Windows.Automation.TogglePattern]::Pattern)).Toggle()
    Set-Text 'ServerField' 'http://sync.example.org'
    (Wait-Id 'PasswordField').SetFocus()
    Send 'synthetic{ENTER}'
    Wait-Name 'Enter an address that starts with https://.' | Out-Null
    Set-Text 'ServerField' 'https://sync.example.org'
    Invoke-Element (Wait-Id 'SignInButton')
    Wait-Event 'Stand-up' | Out-Null
}

function Assert-Reachable([string[]] $Ids) {
    $seen = [Collections.Generic.HashSet[string]]::new()
    for ($i = 0; $i -lt 90; $i++) {
        $focused = $auto::FocusedElement.Current
        [void]$seen.Add($focused.AutomationId)
        [void]$seen.Add(($focused.Name -split ', ')[0])
        Send '{TAB}'
    }
    $missing = $Ids | Where-Object { -not $seen.Contains($_) }
    Assert (-not $missing) "Tab reaches $($missing -join ', '). It reached: $($seen -join ', ')"
}

Check 'the keyboard reaches everything' {
    (Wait-Id 'NewButton').SetFocus()
    Assert-Reachable 'PreviousButton', 'NextButton', 'Today', 'MonthItem', 'SyncButton', 'NewButton', 'Lisbon',
        'Personal', 'AccountButton'
    Open-Event 'Lisbon'
    Assert-Reachable 'CloseButton', 'DeleteButton', 'SaveButton', 'TitleBox', 'CalendarBox', 'AllDayBox',
        'StartDate', 'EndDate', 'RepeatBox', 'LocationBox', 'DescriptionBox'
}

Set-Theme $false
Check 'dark mode' {
    Save-Screenshot 'month-dark'
    Open-Event 'Lisbon'
    Save-Screenshot 'editor-dark'
}
Set-Theme $true

$culture = Get-Culture
Set-Culture de-DE
Check 'weeks that start on Monday and 24-hour times' {
    (Wait-Id 'NewButton').SetFocus()
    Send '^2'
    Wait-Name '13:00' | Out-Null
    $monday = Search ([Windows.Automation.PropertyCondition]::new($auto::ControlTypeProperty, $types::Text)) |
        Where-Object { $_.Current.Name -match '^(Mo|So)\.? \d+$' } | Sort-Object { $_.Current.BoundingRectangle.X }
    Assert ($monday[0].Current.Name.StartsWith('Mo')) 'Monday first'
    Save-Screenshot 'week-german-formats'
}
Set-Culture $culture

if ($script:failed) { throw "$($script:failed) checks failed" }
