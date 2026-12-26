# SPDX-License-Identifier: AGPL-3.0-only
# Uses the app the way a person does, through UI Automation and the keyboard. It runs on the core's
# made-up account. Every check starts the app again, so each begins with the same data.
param(
    [Parameter(Mandatory)] [string] $App,
    [Parameter(Mandatory)] [string] $Out,
    # One line for each process started, for network.ps1.
    [Parameter(Mandatory)] [string] $ProcessList
)
. "$PSScriptRoot/helpers.ps1"
$arguments = '--demo'
$ready = { Wait-Event 'Stand-up' | Out-Null }

function Open-Agenda {
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    # Rows of the agenda are taller than events in the month. A row that is scrolled away has no size.
    Wait-For 'the agenda' { Get-Events 'Stand-up' | Where-Object { $_.Current.BoundingRectangle.Height -gt 30 } } | Out-Null
}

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

Check 'changing the series warns before losing individual edits' {
    Open-Agenda
    Open-Event 'Planning'
    Set-Text 'TitleBox' 'Team planning'
    (Get-Pattern (Wait-Id 'AllDayBox') ([Windows.Automation.TogglePattern]::Pattern)).Toggle()
    Invoke-Element (Wait-Id 'SaveButton')
    Assert (Wait-Name 'This event' $types::MenuItem).Current.IsEnabled 'one date can still change'
    Invoke-Element (Wait-Name 'All events' $types::MenuItem)
    $warning = 'Saving all events removes changes you made to individual dates.'
    Wait-Name $warning | Out-Null
    Save-Screenshot 'editor-change-all-day'
    Invoke-Element (Wait-Name 'Save all events' $types::Button)
    Wait-Closed

    Wait-Name 'Team planning, All day, Work' $types::Button | Out-Null
    Open-Event 'Team planning'
    Set-Text 'TitleBox' 'Final planning'
    (Get-Pattern (Wait-Id 'AllDayBox') ([Windows.Automation.TogglePattern]::Pattern)).Toggle()
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::MenuItem)
    Wait-Name $warning | Out-Null
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'the warning to close' { -not (Find-Name $warning) } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Final planning') 'cancel keeps the draft'

    # Stopping the repeat takes precedence even when the all-day setting also changed.
    Select-Item 'RepeatBox' 'Never'
    Invoke-Element (Wait-Id 'SaveButton')
    Assert (-not (Wait-Name 'This event' $types::MenuItem).Current.IsEnabled) 'only the series can stop'
    Invoke-Element (Wait-Name 'All events' $types::MenuItem)
    Wait-Name 'Only the first event in the series remains. All later dates and all individual edits are deleted.' | Out-Null
    Save-Screenshot 'editor-stop-repeating'
    Invoke-Element (Wait-Name 'Stop repeating' $types::Button)
    Wait-Closed
    Wait-For 'only the first event' { @(Get-Events 'Final planning').Count -eq 1 } | Out-Null
    Assert (-not (Get-Events 'Team planning')) 'no later dates'
}

Check 'a new repeat rule is for all events only' {
    Open-Agenda
    Open-Event 'Stand-up'
    Assert (-not (Wait-Id 'CalendarBox').Current.IsEnabled) 'no other calendar for an existing event'
    Select-Item 'RepeatBox' 'Monthly'
    Invoke-Element (Wait-Id 'SaveButton')
    Assert (-not (Wait-Name 'This event' $types::MenuItem).Current.IsEnabled) '"This event" is off'
    Assert (Wait-Name 'All events' $types::MenuItem).Current.IsEnabled '"All events" is on'
    Send '{ESC}'
    Wait-For 'the menu to close' { -not (Find-Name 'All events') } | Out-Null
    Close-Losing 'The open event is not saved.'
}

# The box itself takes the number over only when it loses the focus.
Check 'a number that was just typed counts' {
    Open-Agenda
    Send '^n'
    Set-Text 'TitleBox' 'Typed number'
    Select-Item 'RepeatBox' 'Weekly'
    Send-Number 'IntervalBox' '2'
    Send '^s'
    Wait-Closed
    Open-Event 'Typed number'
    Assert ((Get-Number 'IntervalBox') -eq 2) 'every two weeks'
    Send-Number 'IntervalBox' '3'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
}

Check 'a series cannot end before it starts' {
    Open-Agenda
    Send '^n'
    Set-Text 'TitleBox' 'No day left'
    Select-Item 'RepeatBox' 'Daily'
    Select-Item 'EndsBox' 'On'
    $day = { param($Id) [DateTime]::Parse(((Get-Text $Id) -replace '\u200e')) }
    $last = & $day 'UntilDate'
    # The last day is a month after the start. Move the start past it.
    Invoke-Element (Wait-Id 'StartDate')
    foreach ($i in 1..3) { Invoke-Element (Wait-Id 'NextButton'); Start-Sleep -Milliseconds 800 }
    $item = Search ([Windows.Automation.PropertyCondition]::new($auto::NameProperty, '15')) |
        Where-Object { $_.GetCurrentPropertyValue($auto::IsSelectionItemPatternAvailableProperty) } | Select-Object -Last 1
    (Get-Pattern $item ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    Wait-For 'a start after the last day' { (& $day 'StartDate') -gt $last } | Out-Null
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'The last day is before the start.' | Out-Null
    Save-Screenshot 'editor-last-day'
    Close-Losing 'The open event is not saved.'
}

Check 'closing the window asks before something is lost' {
    Open-Agenda
    Send '^n'
    Set-Text 'TitleBox' 'Half written'
    Send '%{F4}'
    Wait-Name 'The open event is not saved.' | Out-Null
    Save-Screenshot 'close-with-text'
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'the question to go' { -not (Find-Name 'Lose unsaved changes?') } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Half written') 'the typed title'
    Set-Text 'TitleBox' 'unconfirmed'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Check again' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
    Wait-Id 'UnconfirmedButton' | Out-Null
    Close-Losing '1 change is not confirmed by the server.'
}

Check 'a series on several weekdays does not move to another day' {
    Open-Agenda
    Open-Event 'Stand-up'
    $day = Get-Text 'StartDate'
    Invoke-Element (Wait-Id 'StartDate')
    # The first of this month's events, so the next day is the first with its number.
    $next = [DateTime]::Parse(($day -replace '\u200e')).AddDays(1).Day
    $item = Wait-For 'the next day in the picker' {
        Search ([Windows.Automation.PropertyCondition]::new($auto::NameProperty, "$next")) |
            Where-Object { $_.GetCurrentPropertyValue($auto::IsSelectionItemPatternAvailableProperty) } | Select-Object -First 1
    }
    (Get-Pattern $item ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    Wait-For 'the next day' { (Get-Text 'StartDate') -ne $day } | Out-Null
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::MenuItem)
    Wait-Name 'Change the repeat days to move all events, or save only this event.' | Out-Null
    Assert ((Get-Text 'StartDate') -ne $day) 'the chosen day after the refusal'
    Save-Screenshot 'editor-repeat-days'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'This event' $types::MenuItem)
    Wait-Closed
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
    # The other version comes two seconds after the conflict.
    Invoke-Element $reload
    Wait-For 'the other version' { (Get-Text 'LocationBox') -eq 'Changed elsewhere' } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Zahnarzt Müller') 'the stored title'
    Set-Text 'TitleBox' 'Dentist'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-Event 'Dentist' | Out-Null
}

Check 'without the other version the typed text stays' {
    Open-Agenda
    Open-Event 'Zahnarzt Müller'
    Set-Text 'TitleBox' 'unconfirmed conflict'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    # Here no other version ever comes. The one the editor has would conflict again.
    Invoke-Element (Wait-Name 'Discard and reload' $types::Button)
    Wait-Name 'The other version is not here yet. Try again.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'unconfirmed conflict') 'the typed title'
    Close-Losing 'The open event is not saved.'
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
    Invoke-Element (Wait-Id 'UnconfirmedButton')
    Wait-Event 'unconfirmed' | Out-Null
    Wait-For 'the note to go' { -not (Find-Id 'UnconfirmedButton') } | Out-Null
}

Check 'an unconfirmed save that turns out as not saved' {
    Open-Agenda
    New-Event 'unconfirmed conflict'
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Wait-Name 'The change was not saved.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'unconfirmed conflict') 'the typed title'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Check again' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
    Invoke-Element (Wait-Id 'UnconfirmedButton')
    $note = "$([char]0x201C)unconfirmed conflict$([char]0x201D) was not saved."
    Wait-Name $note | Out-Null
    Save-Screenshot 'agenda-not-saved'
    Invoke-Element (Wait-Name 'Open' $types::Button)
    Assert ((Get-Text 'TitleBox') -eq 'unconfirmed conflict') 'the typed title in a new editor'
    Send '{ESC}'
    Wait-Closed
    Wait-Name $note | Out-Null

    # Dismissing the note deletes what was typed, so it asks.
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'the question to go' { -not (Find-Name 'Discard changes?') } | Out-Null
    Assert ([bool](Find-Name $note)) 'the note after Cancel'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-For 'no other note' { -not (Find-Name $note) -and -not (Find-Id 'UnconfirmedButton') } | Out-Null
}

Check 'a kept text that fails again is still not dropped silently' {
    Open-Agenda
    New-Event 'unconfirmed conflict'
    Wait-Name 'Check again' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
    Invoke-Element (Wait-Id 'UnconfirmedButton')
    Invoke-Element (Wait-Name 'Open' $types::Button)
    Wait-Id 'TitleBox' | Out-Null
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Wait-Name 'The change was not saved.' | Out-Null
    # Only the editor has it now.
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
}

Check 'a change that was not saved goes back to its own event' {
    Open-Agenda
    Open-Event 'Zahnarzt Müller'
    Set-Text 'TitleBox' 'unconfirmed conflict'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Check again' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
    Invoke-Element (Wait-Id 'UnconfirmedButton')
    Invoke-Element (Wait-Name 'Open' $types::Button)
    Wait-Name 'Your changes are not saved.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'unconfirmed conflict') 'the typed title'
    Save-Screenshot 'editor-not-saved'
    Set-Text 'TitleBox' 'Dentist'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-Event 'Dentist' | Out-Null
    Assert (@(Get-Events 'Dentist').Count -eq 1) 'one event'
    Assert (-not (Get-Events 'Zahnarzt Müller')) 'no second event'
    Wait-For 'the note to go' { -not (Find-Id 'UnconfirmedButton') } | Out-Null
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
    Wait-Name 'Check the address. It starts with https://.' | Out-Null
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

Check 'hosted accounts that may not do everything' {
    function Switch-Account([string] $Name) {
        (Get-Pattern (Wait-Id 'AccountButton') ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
        Invoke-Element (Wait-Name 'Sign out' $types::MenuItem)
        Invoke-Element (Wait-Name 'Sign out' $types::Button)
        Send-Name $Name
    }
    function Send-Name([string] $Name) {
        Set-Text 'NameField' $Name
        (Wait-Id 'PasswordField').SetFocus()
        Send '^asynthetic{ENTER}'
    }

    Switch-Account 'no-access'
    Wait-Name 'This account has no access.' | Out-Null
    Assert (-not (Find-Id 'NewButton')) 'no calendar'

    Send-Name 'read-only'
    Wait-Event 'Stand-up' | Out-Null
    Wait-Name 'This account is read-only.' | Out-Null
    Assert (-not (Wait-Id 'NewButton').Current.IsEnabled) 'no new events in a read-only account'
    Save-Screenshot 'account-read-only'

    Switch-Account 'unconfirmed'
    Wait-Event 'Stand-up' | Out-Null
    $note = 'Access is not confirmed yet. Changes are off.'
    Assert (-not (Find-Name $note)) 'no note at once'
    Wait-Name $note | Out-Null
    Assert (-not (Wait-Id 'NewButton').Current.IsEnabled) 'no new events without confirmed access'
    Open-Event 'Stand-up'
    Wait-Name 'Event (read-only)' | Out-Null
    Assert (-not (Find-Id 'SaveButton')) 'nothing to save with'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
}

Check 'the keyboard reaches everything' {
    (Wait-Id 'NewButton').SetFocus()
    Assert-Reachable 'PreviousButton', 'NextButton', 'Today', 'MonthItem', 'SyncButton', 'NewButton', 'Lisbon',
        'Personal', 'AccountButton'
    Open-Event 'Lisbon'
    Assert-Reachable 'CloseButton', 'DeleteButton', 'SaveButton', 'TitleBox', 'AllDayBox',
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
