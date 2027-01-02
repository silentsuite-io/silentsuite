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

function Open-Month {
    (Wait-Id 'NewButton').SetFocus()
    Send '^1'
    Wait-Name "Show week of $([DateTime]::Today.ToString('D'))" $types::Button | Out-Null
    Wait-Event 'Lisbon' | Out-Null
}

function Open-Agenda {
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    # Rows of the agenda are taller than events in the month. A row that is scrolled away has no size.
    Wait-For 'the agenda' { Get-Events 'Stand-up' | Where-Object { $_.Current.BoundingRectangle.Height -gt 30 } } | Out-Null
}

# The button of an event says that the server has not confirmed it.
function Wait-Marked([string] $Title) {
    Wait-For "the sign on '$Title'" { Get-Events $Title | Where-Object { $_.Current.Name.EndsWith(', not confirmed') } } | Out-Null
}

function Wait-Unmarked([string] $Title) {
    Wait-For "'$Title' without a sign" { Get-Events $Title | Where-Object { -not $_.Current.Name.EndsWith(', not confirmed') } } | Out-Null
}

# Lines outside the screen do not exist for UI Automation.
function Show-End {
    Start-Sleep -Milliseconds 300
    $scroll = Get-Pattern (Wait-Id 'List') ([Windows.Automation.ScrollPattern]::Pattern)
    if ($scroll.Current.VerticallyScrollable) { $scroll.SetScrollPercent(-1, 100) }
}

function Set-Theme([bool] $Light) {
    $key = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize'
    if (-not (Test-Path $key)) { New-Item $key -Force | Out-Null }
    Set-ItemProperty $key AppsUseLightTheme ([int]$Light) -Type DWord
}

Set-Theme $true
Check 'a button with only a symbol says what it does' {
    foreach ($name in 'New calendar', 'Hide Work', 'Open Work actions', 'Toggle theme', 'User menu', 'Previous month') {
        (Wait-Name $name).SetFocus()
        Send '{TAB}+{TAB}'
        Wait-Name $name $types::ToolTip | Out-Null
    }
    (Wait-Name 'Sync now' $types::Button).SetFocus()
    Send '{TAB}+{TAB}'
    Wait-For 'the last sync' {
        Search ([Windows.Automation.PropertyCondition]::new($auto::ControlTypeProperty, $types::ToolTip)) |
            Where-Object { $_.Current.Name -match '^Sync now\s+\S' }
    } | Out-Null
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Collapse sidebar' $types::Button)
    try {
        (Wait-Name 'Expand sidebar' $types::Button).SetFocus()
        Send '{TAB}+{TAB}'
        Wait-Name 'Expand sidebar' $types::ToolTip | Out-Null
    } finally { Invoke-Element (Wait-Name 'Expand sidebar' $types::Button) }
}

Check 'calendar actions, default and confirmed deletion' {
    Invoke-Element (Wait-Name 'New calendar' $types::Button)
    Set-Text 'ListName' 'New calendar'
    Send '{ESC}'
    Assert (-not (Find-Name 'Hide New calendar')) 'cancel does not create a calendar'
    Invoke-Element (Wait-Name 'New calendar' $types::Button)
    Assert (-not (Wait-Name 'Create' $types::Button).Current.IsEnabled) 'a name is required'
    Set-Text 'ListName' 'Travel'
    Invoke-Element (Wait-Name 'Select color #3b82f6' $types::Button)
    Wait-For 'blue selected without creating the calendar' { (Find-Name 'Select color #3b82f6').Current.ItemStatus -eq 'Selected' } | Out-Null
    Invoke-Element (Wait-Name 'Create' $types::Button)
    Invoke-Element (Wait-Name 'Open Travel actions' $types::Button)
    Invoke-Element (Wait-Name 'Rename' $types::MenuItem)
    Set-Text 'ListName' 'Trips'
    Send '{ENTER}'
    Invoke-Element (Wait-Name 'Open Trips actions' $types::Button)
    Invoke-Element (Wait-Name 'Set as default' $types::MenuItem)
    Invoke-Element (Wait-Id 'NewButton')
    Assert ((Get-Choice 'Calendar') -eq 'Trips') 'the calendar for a new event'
    Send '{ESC}'
    Wait-Closed
    Invoke-Element (Wait-Name 'Open Trips actions' $types::Button)
    Invoke-Element (Wait-Name 'Delete calendar' $types::MenuItem)
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Invoke-Element (Wait-Name 'Open Trips actions' $types::Button)
    Invoke-Element (Wait-Name 'Delete calendar' $types::MenuItem)
    Invoke-Element (Wait-Name 'Delete calendar' $types::Button)
    Wait-For 'the calendar to go' { -not (Find-Name 'Hide Trips') } | Out-Null
}

Check 'calendar pills select the destination and a zone change alone needs confirmation' {
    Open-Agenda
    Invoke-Element (Wait-Id 'NewButton')
    $personal = Wait-Name 'Personal' $types::RadioButton
    $work = Wait-Name 'Work' $types::RadioButton
    Assert ($personal.Current.HelpText -eq 'Calendar' -and $work.Current.HelpText -eq 'Calendar') 'calendar group announced with each destination'
    Assert (-not (Find-Name 'Team holidays' $types::RadioButton)) 'no read-only destination'
    $personal.SetFocus()
    Send '{RIGHT}'
    Wait-For 'keyboard selects Work' {
        (Get-Pattern $work ([Windows.Automation.SelectionItemPattern]::Pattern)).Current.IsSelected
    } | Out-Null
    Assert (-not (Wait-Id 'SaveButton').Current.IsEnabled) 'no empty event title'
    Set-Text 'TitleBox' '   '
    Assert (-not (Wait-Id 'SaveButton').Current.IsEnabled) 'no whitespace-only event title'
    Set-Text 'TitleBox' 'Work appointment'
    Wait-For 'Done enabled with an event title' { (Find-Id 'SaveButton').Current.IsEnabled } | Out-Null
    Save-Editor
    Assert ((Wait-Event 'Work appointment').Current.Name -match ', Work$') 'saved in Work'

    Open-Event 'Zahnarzt Müller'
    Wait-For 'the stored zone' { (Get-Choice 'Event time zone') -eq 'Europe/Berlin' } | Out-Null
    Choose-FirstZone
    Toggle-Element (Wait-Id 'AllDayBox')
    Assert (-not (Find-Id 'EventZone')) 'all day hides the time zone'
    Toggle-Element (Wait-Id 'AllDayBox')
    Assert ((Get-Choice 'Event time zone') -eq 'Africa/Abidjan') 'timed restores the selected zone'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
    Open-Event 'Zahnarzt Müller'
    Assert ((Get-Choice 'Event time zone') -eq 'Europe/Berlin') 'discard preserves the stored zone'
    Send '{ESC}'
    Wait-Closed
}

Check 'the named picker offers a fourth calendar for a stored event' {
    Invoke-Element (Wait-Name 'New calendar' $types::Button)
    Set-Text 'ListName' 'Move list'
    Invoke-Element (Wait-Name 'Create' $types::Button)
    Wait-Name 'Open Move list actions' $types::Button | Out-Null
    Open-Agenda
    Open-Event 'Zahnarzt Müller'
    Wait-For 'enabled calendar picker' { (Find-Id 'CollectionBox').Current.IsEnabled } | Out-Null
    Assert ((Get-Choice 'Calendar') -eq 'Personal') 'picker starts at the original'
    Select-Item 'CollectionBox' 'Move list'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Move event' $types::Button)
    Wait-Closed
    Wait-For 'event now in fourth calendar' { Get-Events 'Zahnarzt Müller' | Where-Object { $_.Current.Name -match ', Move list$' } } | Out-Null
}

Check 'keyboard calendar move reviews a series, preserves edits on cancel and moves every date' {
    Open-Agenda
    $before = @(Get-Events 'Stand-up').Count
    Open-Event 'Stand-up'
    Set-Text 'TitleBox' 'Moved meeting'
    Select-MoveCalendar 'Personal'
    Send '^s'
    Wait-Name "Move all events in this series from $(Quoted 'Work') to $(Quoted 'Personal') with your edits?" | Out-Null
    Assert (-not (Find-Name 'This event' $types::Button) -and -not (Find-Name 'This and all future events' $types::Button)) 'never cut a series across calendars'
    Save-Screenshot 'calendar-move-series'
    Send '{ESC}'
    Wait-For 'cancel keeps move focus' { (Find-Id 'SaveButton').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Moved meeting') 'cancel keeps the title'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Move all events' $types::Button)
    Wait-Closed
    Wait-For 'all moved dates' { @(Get-Events 'Moved meeting').Count -eq $before } | Out-Null
    Assert (-not (Get-Events 'Stand-up')) 'no original dates remain'
    Assert (-not (Get-Events 'Moved meeting' | Where-Object { $_.Current.Name -notmatch ', Personal$' })) 'all dates in Personal'
}

Check 'a refused move keeps the editor and an unconfirmed copy warns after close' {
    Open-Agenda
    Open-Event 'Zahnarzt Müller'
    Select-MoveCalendar 'Work'
    Set-Text 'TitleBox' 'refused'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Move event' $types::Button)
    Wait-Name 'The move was refused. Sync and review both calendars before trying again. Your edits are still here.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'refused') 'refusal keeps the draft'
    Assert ((Wait-Id 'MoveHint').Current.Name.Contains('Personal')) 'the original calendar stays visible'
    Set-Text 'TitleBox' 'unconfirmed'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Move event' $types::Button)
    Wait-Closed
    Wait-Name 'The original stays. The copy may still arrive. Check both calendars after sync. Do not repeat the move.' | Out-Null
}

Check 'calendar choices stay with the signed-in account' {
    Wait-Event 'Stand-up' | Out-Null
    Hide-List 'Familie'
    Open-Section 'Notes'
    Choose-Page 'Calendar'
    Wait-Name 'Show Familie' $types::Button | Out-Null
    Switch-Account 'other'
    Wait-Name 'Hide Familie' $types::Button | Out-Null
    Assert (-not (Wait-Name 'New calendar' $types::Button).Current.IsEnabled) 'no hosted list writes'
    Open-Section 'Tasks'
    Open-Line 'Tax return' 'TitleBox'
    Wait-Name 'Moving tasks is unavailable for this account.' | Out-Null
    Assert (-not (Wait-Id 'CollectionBox').Current.IsEnabled) 'no hosted task moves'
}

Check 'the month shows the core''s events' {
    Open-Month
    foreach ($name in 'Personal', 'Work', 'Familie', 'Team holidays') { Wait-Name $name | Out-Null }
    Wait-Event 'Lisbon' | Out-Null
    Assert ((Wait-Name 'Hide Team holidays' $types::Button).Current.HelpText -eq 'Read-only') 'the sign for a read-only calendar'
    Assert ((Wait-Name 'Hide Work' $types::Button).Current.HelpText -eq '') 'no sign for others'
    Save-Screenshot 'month-light'
}

Check 'going to other months and back' {
    Open-Month
    $title = (Wait-Id 'PeriodTitle').Current.Name
    Invoke-Element (Wait-Id 'NextButton')
    Wait-For 'the next month' { (Find-Id 'PeriodTitle').Current.Name -ne $title } | Out-Null
    Invoke-Element (Wait-Name 'Today' $types::Button)
    Wait-For 'this month' { (Find-Id 'PeriodTitle').Current.Name -eq $title } | Out-Null
}

Check 'hiding a calendar' {
    Open-Month
    Wait-Event 'Lisbon' | Out-Null
    Hide-List 'Familie'
    Wait-For 'its events to go' { -not (Get-Events 'Lisbon') } | Out-Null
}

Check 'week navigation and opening a week from the month' {
    $period = (Wait-Id 'PeriodTitle').Current.Name
    Assert ($period.Contains([char]0x2013)) 'week range at startup'
    Wait-Id 'WeekNumber' | Out-Null
    Invoke-Element (Wait-Id 'NextButton')
    Wait-For 'next week' { (Find-Id 'PeriodTitle').Current.Name -ne $period } | Out-Null
    Invoke-Element (Wait-Id 'PreviousButton')
    Wait-For 'previous week' { (Find-Id 'PeriodTitle').Current.Name -eq $period } | Out-Null
    Open-Month
    $today = [DateTime]::Today.ToString('D')
    Invoke-Element (Wait-Name "Show week of $today" $types::Button)
    Wait-For 'the selected week' { (Find-Id 'PeriodTitle').Current.Name -eq $period } | Out-Null
    Wait-Id 'WeekNumber' | Out-Null
    Wait-Event 'Stand-up' | Out-Null
}

$priorDate = $env:SILENTSUITE_DEMO_NOW
try {
    $env:SILENTSUITE_DEMO_NOW = '2026-12-24T10:05:00'
    Check 'public holidays require a region, start without highlighting and never open an editor' {
        Assert (-not (Get-Events 'Christmas Day')) 'no holiday calendar by default'
        Open-Preferences 'Experimental'
        Wait-For 'holiday settings loaded' { (Find-Id 'HolidayCountry').Current.IsEnabled } | Out-Null
        Assert (-not (Test-On 'HolidayHighlight')) 'highlight starts off'
        Choose-Preference 'HolidayCountry' 'Public holidays' '{HOME}{DOWN 9}' 'Germany'
        Wait-Name 'Choose a state or region to show holidays.' | Out-Null
        Choose-Preference 'HolidayRegion' 'State or region' '{HOME}{DOWN 3}' 'Berlin'
        Wait-For 'regional dates' { (Find-Id 'HolidayInfo').Current.Name -like '2026*2028*' } | Out-Null
        Choose-Page 'Calendar'
        $holiday = Wait-Event 'Christmas Day'
        Assert (-not $holiday.Current.IsEnabled) 'holidays are display only'
        Save-Screenshot 'calendar-holidays'
        (Wait-Id 'NewButton').SetFocus()
        Send '^1'
        Wait-Name 'Show week of Friday, December 25, 2026' | Out-Null
        Wait-Event 'Christmas Day' | Out-Null
        Open-Preferences 'Experimental'
        Switch-To 'HolidayHighlight' $true
        Wait-For 'highlight saved' { (Find-Id 'HolidayCountry').Current.IsEnabled } | Out-Null
        Choose-Preference 'HolidayCountry' 'Public holidays' '{HOME}' 'None'
        Wait-For 'region reset' { -not (Find-Id 'HolidayRegion') } | Out-Null
        Choose-Page 'Calendar'
        Wait-Event 'Stand-up' | Out-Null
        Assert (-not (Get-Events 'Christmas Day')) 'clearing country removes holidays'
    }
}
finally { $env:SILENTSUITE_DEMO_NOW = $priorDate }

Check 'searching across dates, opening the result and hiding a calendar' {
    (Wait-Id 'TodayButton').SetFocus()
    Send '^f'
    Wait-For 'calendar search focus' { $auto::FocusedElement.Current.AutomationId -eq 'SearchBox' } | Out-Null
    Send 'MULLER'
    Open-Line 'Zahnarzt Müller' 'TitleBox'
    Assert ((Get-Text 'TitleBox') -eq 'Zahnarzt Müller') 'the matching appointment'
    Send '{ESC}'
    Wait-Closed
    Wait-Event 'Zahnarzt Müller' | Out-Null
    Assert ((Get-Text 'SearchBox') -eq 'MULLER') 'the search is still there'
    Wait-For 'the result has focus again' { $auto::FocusedElement.Current.Name.StartsWith('Zahnarzt Müller, ') } | Out-Null
    Set-Text 'SearchBox' 'Room 2'
    Wait-Line 'Planning' | Out-Null
    Assert (@(Get-Lines 'Planning').Count -eq 1) 'one result for a series'
    Hide-List 'Work'
    Wait-Name 'No results' | Out-Null
    Assert (-not (Get-Lines 'Planning')) 'no results from a hidden calendar'
    Invoke-Element (Wait-Name 'Show Work' $types::Button)
    Wait-Line 'Planning' | Out-Null
    Set-Text 'SearchBox' 'Lisbon'
    Set-Text 'SearchBox' 'xyz'
    Wait-Name 'No results' | Out-Null
    Assert (-not (Get-Lines 'Lisbon')) 'the latest search wins'
    (Wait-Id 'SearchBox').SetFocus()
    Send '{ESC}'
    Wait-For 'Escape closes search and restores focus' { (Find-Id 'SearchButton').Current.HasKeyboardFocus -and -not (Find-Name 'No results') } | Out-Null
    Send ' '
    Wait-For 'search reopens empty' { (Find-Id 'SearchBox').Current.HasKeyboardFocus -and (Get-Text 'SearchBox') -eq '' } | Out-Null
    Set-Text 'SearchBox' 'Lisbon'
    Wait-Line 'Lisbon' | Out-Null
    Invoke-Element (Wait-Id 'CloseSearchButton')
    Wait-For 'close restores focus' { (Find-Id 'SearchButton').Current.HasKeyboardFocus -and -not (Find-Id 'SearchBox') } | Out-Null
}

Check 'the date picker changes year and month, and Escape restores focus' {
    $today = [DateTime]::Today
    $year = $today.Year + 1
    $month = $today.Month % 12 + 1
    $chosen = [DateTime]::new($year, $month, 1)
    Open-Month
    (Wait-Id 'PeriodTitle').SetFocus()
    Send '{ENTER}'
    Assert ((Wait-Id "PickerMonth$($today.Month)").Current.ItemStatus -eq 'Selected') 'the active month'
    Select-Item 'PickerYear' "$year"
    Wait-For 'same month in the next year' {
        (Find-Id 'PeriodTitle').Current.Name -eq $today.AddYears(1).ToString('Y')
    } | Out-Null
    (Wait-Id "PickerMonth$month").SetFocus()
    Send '{ENTER}'
    Wait-For 'month choice closes the picker and returns focus' {
        -not (Find-Id 'PickerYear') -and $auto::FocusedElement.Current.AutomationId -eq 'PeriodTitle'
    } | Out-Null
    Assert ((Wait-Id 'PeriodTitle').Current.Name -eq $chosen.ToString('Y')) 'the chosen month and year'
    Wait-Name "Show week of $($chosen.AddDays(14).ToString('D'))" $types::Button | Out-Null
    Send '^2'
    Wait-Id 'WeekNumber' | Out-Null
    Wait-Name ($chosen.ToString('ddd d')) | Out-Null
    $period = (Wait-Id 'PeriodTitle').Current.Name
    (Wait-Id 'PeriodTitle').SetFocus()
    Send '{ENTER}'
    Assert ((Wait-Id "PickerMonth$month").Current.ItemStatus -eq 'Selected') 'the choice is retained in Week'
    Send '{ESC}'
    Wait-For 'Escape closes the picker and returns focus' {
        -not (Find-Id 'PickerYear') -and $auto::FocusedElement.Current.AutomationId -eq 'PeriodTitle'
    } | Out-Null
    Assert ((Wait-Id 'PeriodTitle').Current.Name -eq $period) 'Escape keeps the same week'
    Invoke-Element (Wait-Id 'TodayButton')
    Wait-Event 'Stand-up' | Out-Null
}

Check 'the views menu opens Agenda with the keyboard' {
    Open-Month
    Assert (-not (Find-Id 'AgendaItem')) 'just Week and Month in the grid switcher'
    (Wait-Id 'ViewButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Agenda' $types::MenuItem | Out-Null
    Send '{ESC}'
    Wait-For 'focus back on calendar views' { $auto::FocusedElement.Current.AutomationId -eq 'ViewButton' } | Out-Null
    Send '{ENTER}'
    Wait-Name 'Agenda' $types::MenuItem | Out-Null
    Send '{END}'
    Assert ($auto::FocusedElement.Current.Name -eq 'Agenda') 'the last view is Agenda'
    Send '{ENTER}'
    Wait-Id 'AgendaItem' | Out-Null
    Wait-Name 'Lisbon, All day, Familie' $types::Button | Out-Null
    Send '^2'
    Wait-Id 'WeekNumber' | Out-Null
    Assert (-not (Find-Id 'AgendaItem')) 'the two grid choices again'
}

Check 'the week and the agenda' {
    (Wait-Id 'NewButton').SetFocus()
    Send '^2'
    Wait-Name ([DateTime]::Today.AddHours(13).ToString('h:mm tt')) | Out-Null
    Wait-Event 'Stand-up' | Out-Null
    Save-Screenshot 'week'
    Open-Agenda
    Save-Screenshot 'agenda'
    Assert (@(Get-Events 'Lisbon').Count -eq 1) 'one card for a multi-day event'
    Wait-Name 'Lisbon, All day, Familie' $types::Button | Out-Null
    $meeting = Wait-Event 'Planning'
    Assert ($meeting.Current.HelpText -match 'Repeats.*Room 2') 'repeat and location on the agenda card'
    $meeting.SetFocus()
    Send '{ENTER}'
    Assert ((Get-Text 'TitleBox') -eq 'Planning') 'the focused card opens with Enter'
    Send '{ESC}'
    Wait-Closed
    Wait-For 'focus on the card after closing' { $auto::FocusedElement.Current.Name.StartsWith('Planning, ') } | Out-Null
    foreach ($calendar in 'Work', 'Familie', 'Team holidays', 'Personal') { Hide-List $calendar }
    Wait-Name 'No events in this view' | Out-Null
    Assert (-not (Get-Events 'Stand-up')) 'no cards from hidden calendars'
}

# Nothing in the app reads again after a save except the core's change listener.
Check 'a new event with the keyboard only, shown through the change listener' {
    Open-Agenda
    Send '^n'
    Wait-For 'the title to have the focus' { $auto::FocusedElement.Current.AutomationId -eq 'TitleBox' } | Out-Null
    Send 'Keyboard event'
    Wait-For 'the typed title' { (Get-Text 'TitleBox') -ceq 'Keyboard event' } | Out-Null
    Save-Screenshot 'editor-new'
    Send '^s'
    Wait-Closed
    Wait-Event 'Keyboard event' | Out-Null
}

Check 'keyboard reminder edits validate custom minutes and round trip through all day' {
    Open-Agenda
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Concert'
    Assert ((Get-Choice 'Reminder 1') -eq '15 minutes before') 'one default row'
    (Wait-Id 'AddReminder').SetFocus()
    Send '{ENTER}'
    Wait-For 'focus on the added reminder' { $auto::FocusedElement.Current.AutomationId -eq 'Reminder2' } | Out-Null
    Select-Item 'Reminder2' 'Custom…'
    Assert ((Get-Text 'ReminderMinutes2') -eq '10') 'custom starts at ten'
    Set-Text 'ReminderMinutes2' '1.5'
    Wait-Id 'ReminderError' | Out-Null
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Enter whole minutes from 0 to 525600.' | Out-Null
    Assert ((Get-Text 'ReminderMinutes2') -eq '1.5') 'invalid minutes stay editable'
    Set-Text 'ReminderMinutes2' '525601'
    Toggle-Element (Wait-Id 'AllDayBox')
    Assert (-not (Test-On 'AllDayBox') -and (Get-Text 'ReminderMinutes2') -eq '525601') 'invalid rows block conversion'
    Set-Text 'ReminderMinutes2' '45'
    Toggle-Element (Wait-Id 'AllDayBox')
    Wait-Id 'ReminderTime2' | Out-Null
    Assert ((Get-Choice 'Reminder 2') -eq 'On the day') 'custom maps to the morning'
    Toggle-Element (Wait-Id 'AllDayBox')
    Assert ((Get-Text 'ReminderMinutes2') -eq '45') 'switching back restores custom minutes'
    (Wait-Id 'ReminderMinutes2').SetFocus()
    Send '^s'
    Wait-Closed
    Open-Event 'Concert'
    Assert ((Get-Text 'ReminderMinutes2') -eq '45' -and -not (Find-Id 'Reminder3')) 'two rows saved exactly once'
    Invoke-Element (Wait-Id 'RemoveReminder1')
    Assert ((Get-Text 'ReminderMinutes1') -eq '45') 'the remaining reminder moves up'
    Toggle-Element (Wait-Id 'AllDayBox')
    Select-Item 'Reminder1' '1 day before'
    Toggle-Element (Wait-Id 'AllDayBox')
    Wait-For 'edited day replaces the earlier custom value' {
        -not (Find-Id 'ReminderTime1') -and (Get-Choice 'Reminder 1') -eq '1 day before'
    } | Out-Null
    Invoke-Element (Wait-Id 'RemoveReminder1')
    Save-Editor
    Open-Event 'Concert'
    Wait-Name 'No reminders' | Out-Null
    Assert (-not (Find-Id 'Reminder1')) 'opening a stored event never adds the default'
    Send '{ESC}'
    Wait-Closed
}

Check 'remove a default before creating and add a reminder to only one occurrence' {
    Open-Agenda
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Quiet event'
    Invoke-Element (Wait-Id 'RemoveReminder1')
    Save-Editor
    Open-Event 'Quiet event'
    Wait-Name 'No reminders' | Out-Null
    Send '{ESC}'
    Wait-Closed
    Open-Event 'Stand-up'
    Wait-Name 'No reminders' | Out-Null
    Invoke-Element (Wait-Id 'AddReminder')
    Set-Text 'TitleBox' 'One reminder'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'This event' $types::Button)
    Wait-Closed
    Open-Event 'One reminder'
    Assert ((Get-Choice 'Reminder 1') -eq '15 minutes before') 'one occurrence has the reminder'
    Send '{ESC}'
    Wait-Closed
    Open-Event 'Stand-up'
    Wait-Name 'No reminders' | Out-Null
    Send '{ESC}'
    Wait-Closed
}

Check 'changing one and all of a repeating event' {
    Open-Agenda
    $before = @(Get-Events 'Stand-up').Count
    Open-Event 'Stand-up'
    Save-Screenshot 'editor-repeating'
    Set-Text 'TitleBox' 'Moved'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'This event' $types::Button)
    Wait-Closed
    Wait-Event 'Moved' | Out-Null
    Assert (@(Get-Events 'Moved').Count -eq 1) 'one changed event'
    Assert (@(Get-Events 'Stand-up').Count -eq $before - 1) 'the others unchanged'
    Open-Event 'Stand-up'
    Set-Text 'TitleBox' 'Daily'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::Button)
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
    Assert (Wait-Name 'This event' $types::Button).Current.IsEnabled 'one date can still change'
    Invoke-Element (Wait-Name 'All events' $types::Button)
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
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Name $warning | Out-Null
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'the warning to close' { -not (Find-Name $warning) } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Final planning') 'cancel keeps the draft'

    # Stopping the repeat takes precedence even when the all-day setting also changed.
    Select-Item 'RepeatBox' 'Does not repeat'
    Invoke-Element (Wait-Id 'SaveButton')
    Assert (-not (Wait-Name 'This event' $types::Button).Current.IsEnabled) 'only the series can stop'
    Invoke-Element (Wait-Name 'All events' $types::Button)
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
    Select-Item 'RepeatBox' 'Monthly'
    Invoke-Element (Wait-Id 'SaveButton')
    Assert (-not (Wait-Name 'This event' $types::Button).Current.IsEnabled) '"This event" is off'
    Assert (Wait-Name 'All events' $types::Button).Current.IsEnabled '"All events" is on'
    Assert (-not (Find-Name 'This and all future events' $types::Button)) 'demo does not offer a cut'
    Send '{ESC}'
    Wait-For 'the scope dialog to close' { -not (Find-Name 'All events') } | Out-Null
    Close-Losing 'The open event is not saved.'
}

Check 'repeat options keep their values and changing only the view leaves a series untouched' {
    Open-Agenda
    Open-Event 'Planning'
    Assert (-not (Find-Id 'IntervalBox')) 'starts in simple mode'
    (Wait-Id 'RepeatToggle').SetFocus()
    Send ' '
    Wait-Id 'IntervalBox' | Out-Null
    Assert ((Get-Number 'IntervalBox') -eq 2) 'stored interval'
    Assert (-not (Wait-Id 'CountBox').Current.IsEnabled -and -not (Wait-Id 'UntilDate').Current.IsEnabled) 'never disables both fields'
    (Wait-Id 'EndsNever').SetFocus()
    Send '{DOWN}'
    Wait-For 'arrow selects After' { (Find-Id 'CountBox').Current.IsEnabled } | Out-Null
    Send-Number 'CountBox' '17'
    Invoke-Element (Wait-Id 'RepeatToggle')
    Wait-For 'collapse repeat options' { -not (Find-Id 'IntervalBox') } | Out-Null
    Show-RepeatOptions
    Assert ((Get-Number 'CountBox') -eq 17) 'count survived collapse'
    Select-RepeatEnd 'On'
    Assert ((Wait-Id 'UntilDate').Current.IsEnabled -and -not (Wait-Id 'CountBox').Current.IsEnabled) 'only the date is enabled'
    Select-RepeatEnd 'After'
    Assert ((Get-Number 'CountBox') -eq 17) 'switching end types keeps the count'
    Select-RepeatEnd 'Never'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
}

# The box itself takes the number over only when it loses the focus.
Check 'a number that was just typed counts' {
    Open-Agenda
    Send '^n'
    Set-Text 'TitleBox' 'Typed number'
    Select-Item 'RepeatBox' 'Weekly'
    Show-RepeatOptions
    Send-Number 'IntervalBox' '2'
    Send '^s'
    Wait-Closed
    Open-Event 'Typed number'
    Show-RepeatOptions
    Assert ((Get-Number 'IntervalBox') -eq 2) 'every two weeks'
    Send-Number 'IntervalBox' '3'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed

    Send '^n'
    Set-Text 'TitleBox' 'Counted'
    Select-Item 'RepeatBox' 'Daily'
    Show-RepeatOptions
    Select-RepeatEnd 'After'
    Send-Number 'CountBox' '2'
    Send '^s'
    Wait-Closed
    Open-Event 'Counted'
    Show-RepeatOptions
    Assert ((Get-Number 'CountBox') -eq 2) 'two times'
}

Check 'a series cannot end before it starts' {
    Open-Agenda
    Send '^n'
    Set-Text 'TitleBox' 'No day left'
    Select-Item 'RepeatBox' 'Daily'
    Show-RepeatOptions
    Select-RepeatEnd 'On'
    $day = { param($Id) [DateTime]::Parse(((Get-Text $Id) -replace '\u200e')) }
    $last = & $day 'UntilDate'
    # The last day is a month after the start. Move the start past it.
    Invoke-Element (Wait-Id 'StartDate')
    # The calendar behind the editor also has a NextButton. Wait for the
    # picker, then follow its own month header through each transition.
    $nextId = [Windows.Automation.PropertyCondition]::new($auto::AutomationIdProperty, 'NextButton')
    $picker = Wait-Id 'CalendarView'
    foreach ($i in 1..3) {
        $month = (Wait-Id 'HeaderButton').Current.Name
        $next = Wait-For 'enabled next month in the date picker' {
            $button = $picker.FindFirst($scope::Descendants, $nextId)
            if ($button -and $button.Current.IsEnabled -and -not $button.Current.IsOffscreen) { $button }
        }
        Invoke-Element $next
        Wait-For 'the next month header' {
            $name = (Find-Id 'HeaderButton').Current.Name
            $name -and $name -ne $month
        } | Out-Null
        Start-Sleep -Milliseconds 800
    }
    $item = $picker.FindAll($scope::Descendants, [Windows.Automation.PropertyCondition]::new($auto::NameProperty, '15')) |
        Where-Object { $_.GetCurrentPropertyValue($auto::IsSelectionItemPatternAvailableProperty) } | Select-Object -Last 1
    (Get-Pattern $item ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    Wait-For 'a start after the last day' { (& $day 'StartDate') -gt $last } | Out-Null
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'With this last day, the event never takes place.' | Out-Null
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
    # Escape is for the question, not for the editor behind it.
    Send '%{F4}'
    Wait-Name 'The open event is not saved.' | Out-Null
    Send '{ESC}'
    Wait-For 'the question to go' { -not (Find-Name 'Lose unsaved changes?') } | Out-Null
    Start-Sleep -Milliseconds 500
    Assert (-not (Find-Name 'Discard changes?')) 'no second question'
    Assert ((Get-Text 'TitleBox') -eq 'Half written') 'the typed title after Escape'
    Close-Losing 'The open event is not saved.'
}

function Pick-SeriesDay([int] $next) {
    $day = Get-Text 'StartDate'
    Invoke-Element (Wait-Id 'StartDate')
    $item = Wait-For 'the chosen date in the picker' {
        Search ([Windows.Automation.PropertyCondition]::new($auto::NameProperty, "$next")) |
            Where-Object { $_.GetCurrentPropertyValue($auto::IsSelectionItemPatternAvailableProperty) } | Select-Object -First 1
    }
    (Get-Pattern $item ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    Wait-For 'the chosen date' { (Get-Text 'StartDate') -ne $day } | Out-Null
}

Check 'moving one named weekday to a free day persists' {
    Open-Agenda
    Open-Event 'Stand-up'
    $date = [DateTime]::Parse(((Get-Text 'StartDate') -replace '\u200e'))
    Pick-SeriesDay ($date.AddDays(1).Day)
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Closed
    # The editor can close before the agenda refreshes. The old card has the same title.
    $moved = $date.AddDays(1).ToString('ddd, MMM d')
    Wait-For 'the first Stand-up card on the moved day' {
        $first = Get-Events 'Stand-up' | Select-Object -First 1
        $first -and $first.Current.HelpText.StartsWith("$moved, ")
    } | Out-Null
    Open-Event 'Stand-up'
    $saved = [DateTime]::Parse(((Get-Text 'StartDate') -replace '\u200e'))
    Assert ($saved.Date -eq $date.AddDays(1).Date) 'the weekday moved forward one day'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
}

Check 'a weekday move cannot overwrite another day in the same series' {
    Open-Agenda
    Open-Event 'Stand-up'
    $day = Get-Text 'StartDate'
    # Stand-up runs Monday, Wednesday and Friday.
    $date = [DateTime]::Parse(($day -replace '\u200e'))
    $offset = if ($date.DayOfWeek -eq 'Friday') { 3 } else { 2 }
    Pick-SeriesDay ($date.AddDays($offset).Day)
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Name 'The change was not saved. Change the repeat days to move all events, or save only this event.' | Out-Null
    Assert ((Get-Text 'StartDate') -ne $day) 'the chosen day after the refusal'
    Save-Screenshot 'editor-repeat-days'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'This event' $types::Button)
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
    Invoke-Element (Wait-Name 'This event' $types::Button)
    Wait-Closed
    Wait-For 'one event less' { @(Get-Events 'Stand-up').Count -eq $before - 1 } | Out-Null
}

Check 'a save that fails keeps what was typed' {
    Open-Agenda
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'refused'
    Select-Item 'Reminder1' 'Custom…'
    Set-Text 'ReminderMinutes1' '45'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'The change was not saved.' | Out-Null
    Assert ((Get-Text 'ReminderMinutes1') -eq '45') 'a refused save keeps the reminder'
    Assert ((Get-Text 'TitleBox') -eq 'refused') 'the title after a refusal'
    Set-Text 'TitleBox' 'plan limit'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'The change was not saved. Your plan does not allow it.' | Out-Null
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

Check 'a change without an answer is checked, not repeated' {
    Open-Agenda
    New-Event 'unconfirmed'
    Wait-Closed
    Wait-Name "$(Quoted 'unconfirmed') is not confirmed by the server." | Out-Null
    Wait-Marked 'unconfirmed'
    Save-Screenshot 'agenda-unconfirmed'
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Wait-Unmarked 'unconfirmed'
    Assert (@(Get-Events 'unconfirmed').Count -eq 1) 'one event'
    Wait-For 'the note to go' { -not (Find-Id 'WaitingButton') } | Out-Null
    # The core keeps a change that still waits, so closing does not ask.
    New-Event 'unconfirmed'
    Wait-Closed
    Wait-Id 'WaitingButton' | Out-Null
}

Check 'a change that turns out as not saved' {
    Open-Agenda
    New-Event 'unconfirmed conflict'
    Wait-Closed
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    $note = "$(Quoted 'unconfirmed conflict') was not saved."
    Wait-Name $note | Out-Null
    Save-Screenshot 'agenda-not-saved'
    Open-Preferences 'Import'
    Wait-Name 'Resolve unsaved changes or sync pending edits before clearing or deleting.' | Out-Null
    Assert (-not (Wait-Id 'ClearEvent0').Current.IsEnabled) 'the kept draft blocks clearing'
    Choose-Page 'Calendar'
    Wait-Name $note | Out-Null
    Invoke-Element (Wait-Name 'Open' $types::Button)
    Assert ((Get-Text 'TitleBox') -eq 'unconfirmed conflict') 'the typed title'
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
    Wait-For 'no other note' { -not (Find-Id 'WaitingButton') } | Out-Null
}

Check 'a kept text that fails again stays kept' {
    Open-Agenda
    New-Event 'unconfirmed conflict'
    Wait-Closed
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Invoke-Element (Wait-Name 'Open' $types::Button)
    Set-Text 'TitleBox' 'refused'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'The change was not saved.' | Out-Null
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
    # Without an answer once more. The new entry takes the place of the old one.
    Invoke-Element (Wait-Name 'Open' $types::Button)
    Assert ((Get-Text 'TitleBox') -eq 'unconfirmed conflict') 'the text that was kept'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-Name "$(Quoted 'unconfirmed conflict') is not confirmed by the server." | Out-Null
    Assert (-not (Find-Name 'Open' $types::Button)) 'one entry'
}

Check 'a change that was not saved goes back to its own event' {
    Open-Agenda
    Open-Event 'Zahnarzt Müller'
    Set-Text 'TitleBox' 'unconfirmed conflict'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Wait-Name "$(Quoted 'unconfirmed conflict') was changed elsewhere. Your changes are not saved." | Out-Null
    Start-Sleep -Seconds 3 # Until the other version is there.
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
    Wait-For 'the note to go' { -not (Find-Id 'WaitingButton') } | Out-Null
}

Check 'a late answer opens nothing over an open editor' {
    Open-Agenda
    New-Event 'unconfirmed conflict late'
    Wait-Closed
    Invoke-Element (Wait-Name 'Check again' $types::Button) # The answer takes four seconds.
    (Wait-Id 'NewButton').SetFocus()
    Send '^n'
    Set-Text 'TitleBox' 'Half written'
    Start-Sleep -Seconds 6
    Assert ((Get-Text 'TitleBox') -eq 'Half written') 'the typed title'
    Assert (-not (Find-Name 'Discard changes?')) 'no question'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
    Wait-Name "$(Quoted 'unconfirmed conflict late') was not saved." | Out-Null
}

Check 'changes made without a connection wait for one' {
    Switch-Account 'offline'
    Wait-Event 'Stand-up' | Out-Null
    Open-Agenda
    New-Event 'Made offline'
    Wait-Closed
    Wait-Marked 'Made offline'
    Assert ((Get-Sync) -match '^Offline \(1 queued\)') 'the state of the sync'
    Assert (-not (Find-Id 'WaitingButton')) 'no note, because nothing is wrong'
    Save-Screenshot 'agenda-offline'
    New-Event 'online' # Brings the connection back.
    Wait-Closed
    Wait-Unmarked 'Made offline'
    Wait-For 'the end of the sync' { (Get-Sync) -match '^Synced [^(]*$' } | Out-Null
}

Check 'data that is locked until there is a connection' {
    Switch-Account 'locked'
    Wait-Name 'Connect to the internet to see your data.' | Out-Null
    Assert (-not (Find-Id 'WaitingButton')) 'nothing to do for a change that waits'
    Assert (-not (Find-Id 'NewButton')) 'no empty calendar'
    Save-Screenshot 'locked'
    Open-Preferences 'Import'
    Wait-Name 'Connect and sync to see connected calendars.' | Out-Null
    Assert (-not (Find-Id 'RefreshConnections')) 'no provider details while locked'
    Assert (-not (Find-Id 'ImportEvent')) 'no import destinations while locked'
    Assert (-not (Find-Id 'ImportGuide')) 'no manual guide for this account state'
    Assert (-not (Find-Id 'ClearEvent0')) 'no management while locked'
    Show-SettingsSection 'Sharing'
    Wait-Name 'Connect and sync to see sharing details.' | Out-Null
    Assert (-not (Find-Id 'RefreshSharing') -and -not (Find-Id 'ShowUnshared')) 'no sharing reads while locked'
    Assert (-not (Find-Id 'InboxStatus')) 'locked accounts have no incoming controls'
    Show-SettingsSection 'Security'
    Wait-Name 'To manage two-factor authentication or change your password, open Settings → Security in the web app.' | Out-Null
    Assert (-not (Find-Id 'RefreshTwoFactor') -and -not (Find-Id 'TwoFactorMessage')) 'no two-factor status while locked'
    Show-SettingsSection 'Subscription'
    Wait-Name 'To manage billing, open Settings in the web app.' | Out-Null
    Assert (-not (Find-Id 'CheckUsage') -and -not (Find-Id 'FreeStorage')) 'billing guidance without locked details'
    Show-SettingsSection 'Experimental'
    Wait-Name 'Connect to the internet to change the offline copy.' | Out-Null
    Wait-Name 'Offline copy setting unavailable' | Out-Null
    Assert (-not (Find-Id 'KeepOfflineCopy')) 'a locked copy does not appear to be off'
    Choose-Page 'Calendar'
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Event 'Stand-up' | Out-Null
    Wait-Name "$(Quoted 'Dinner with the neighbours') is not confirmed by the server." | Out-Null

    # It can also happen while the user types.
    New-Event 'locked'
    Wait-Name 'Access is not confirmed yet. Try again later.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'locked') 'the typed title'
    Close-Losing 'The open event is not saved.'
}

Check 'a remembered account refuses an edit when storage fails' {
    Switch-Account 'full-disk'
    Wait-Name 'Windows could not store your data. New changes are not kept on this device.' | Out-Null
    Wait-Name 'Changes on this device could not be read.' | Out-Null
    Open-Preferences 'Experimental'
    Wait-Name 'Windows could not store your data. Check device storage and sign in again.' | Out-Null
    Wait-Name 'Offline copy setting unavailable' | Out-Null
    Assert (-not (Find-Id 'KeepOfflineCopy')) 'failed storage does not appear to be an opt-out'
    Choose-Page 'Calendar'
    New-Event 'unconfirmed'
    Wait-Name 'The change was not saved. Check device storage and try again.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'unconfirmed') 'the refused edit stays open'
    Save-Screenshot 'full-disk'
    Close-Losing 'The open event is not saved.'
}

Check 'a temporary account warns before closing with an unconfirmed change' {
    Log-Out
    # Use the demo's own-server path so Notes is writable without remembering the account.
    Invoke-Element (Wait-Id 'AdvancedSettings')
    Set-Text 'ServerField' 'https://sync.example.org'
    Switch-To 'RememberBox' $false
    Send-Name 'temporary'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Experimental'
    Wait-Name 'Choose “Keep me signed in on this device” when signing in to use an offline copy.' | Out-Null
    Assert (-not (Wait-Id 'KeepOfflineCopy').Current.IsEnabled) 'a temporary account cannot keep a copy'
    Open-Section 'Tasks'
    Open-Line 'Tax return' 'TitleBox'
    Wait-Name 'Keep this account signed in to move tasks.' | Out-Null
    Assert (-not (Wait-Id 'CollectionBox').Current.IsEnabled) 'no task moves for a temporary account'
    Send '{ESC}'
    Wait-Closed
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Temporary note'
    Wait-Name 'Saved' | Out-Null
    Set-Text 'BodyBox' 'Second save'
    Wait-Name 'Saved' | Out-Null
    Wait-For 'second autosave' { Get-Lines 'Temporary note' | Where-Object { $_.Current.Name.EndsWith(', Second save') } } | Out-Null
    Assert (-not (Wait-Id 'CollectionBox').Current.IsEnabled) 'a later autosave cannot unlock moves'
    Send '{ESC}'
    Wait-Closed
    Choose-Page 'Calendar'
    New-Event 'unconfirmed'
    Wait-Closed
    Wait-Name 'Check again' $types::Button | Out-Null
    Close-Losing '1 change is not confirmed by the server.'
}

Check 'an ended session allows local deletion only after the editor closes and explicit confirmation' {
    Open-Agenda
    New-Event 'waiting for plan'
    Wait-Closed
    Wait-Marked 'waiting for plan'
    New-Event 'ended'
    Wait-Name 'Your session ended. Sign in to save.' | Out-Null
    Invoke-Element (Wait-For 'editor sign-in action' {
        Search ([Windows.Automation.PropertyCondition]::new($auto::NameProperty, 'Sign in')) | Where-Object {
            $_.Current.ControlType -eq $types::Button -and $_.Current.AutomationId -ne 'SignInButton'
        } | Select-Object -First 1
    })
    Wait-Id 'KeptSummary' | Out-Null
    Assert (-not (Find-Id 'DeleteKept')) 'no deletion with an editor open'
    Invoke-Element (Wait-Id 'CancelButton')
    Assert ((Get-Text 'TitleBox') -eq 'ended') 'cancel kept the open draft'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed

    (Wait-Id 'SignInButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Changes kept on this device' | Out-Null
    $summary = (Wait-Id 'KeptSummary').Current.Name
    Assert ($summary -like 'This device detected the end of your session on ?*. Sign in to the same account to send 1 unconfirmed change.') 'one stored change and local date'
    Assert (-not $summary.Contains('waiting for plan')) 'the notice does not expose a title'
    Wait-Id 'DeleteKept' | Out-Null
    Save-Screenshot 'sign-in-kept-changes'
    $owner = Get-Text 'NameField'
    Set-Text 'NameField' 'other'
    Wait-For 'no notice for a different account' { -not (Find-Id 'KeptSummary') -and -not (Find-Id 'DeleteKept') } | Out-Null
    Set-Text 'NameField' $owner
    Toggle-Element (Wait-Id 'OwnServer')
    Wait-For 'no delete for a different server' { -not (Find-Id 'DeleteKept') } | Out-Null
    Toggle-Element (Wait-Id 'OwnServer')
    (Wait-Id 'DeleteKept').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Delete 1 kept change?' | Out-Null
    Wait-Name 'These changes will be deleted from this device. This cannot be undone.' | Out-Null
    Send '{ENTER}'
    Wait-For 'default cancel restores keyboard focus' { (Find-Id 'DeleteKept').Current.HasKeyboardFocus } | Out-Null
    Assert ((Wait-Id 'KeptSummary').Current.Name -eq $summary) 'cancel preserved the reviewed change'
    Send ' '
    Wait-Name 'Delete 1 kept change?' | Out-Null
    (Wait-Name 'Delete' $types::Button).SetFocus()
    Send ' '
    Wait-Name 'The kept changes were deleted from this device.' | Out-Null
    Assert (-not (Find-Id 'DeleteKept') -and (Wait-Id 'SignInButton').Current.IsEnabled) 'no repeat action, login remains usable'
    Invoke-Element (Wait-Id 'CancelButton')
    Wait-For 'local queue cleared without signing in' {
        (Find-Id 'SignInButton') -and -not (Find-Id 'NameField') -and -not (Find-Id 'WaitingButton')
    } | Out-Null
    Invoke-Element (Wait-Id 'SignInButton')
    Wait-Id 'PasswordField' | Out-Null
    Wait-For 'fresh read confirms the empty queue' {
        (Find-Id 'SignInButton').Current.ItemStatus -eq 'No kept changes on this device.'
    } | Out-Null
    Assert (-not (Find-Id 'KeptSummary') -and -not (Find-Id 'DeleteKept')) 'the notice stays gone when reopened'
}

Check 'an ended temporary session explains which changes will be lost on quit' {
    Log-Out
    Invoke-Element (Wait-Id 'AdvancedSettings')
    Set-Text 'ServerField' 'https://sync.example.org'
    Switch-To 'RememberBox' $false
    Send-Name 'temporary'
    Wait-Event 'Stand-up' | Out-Null
    New-Event 'waiting for plan'
    Wait-Closed
    New-Event 'ended later'
    Wait-Closed
    Wait-Name 'Your session ended. Sign in to sync and make changes.' | Out-Null
    Invoke-Element (Wait-Id 'SignInButton')
    Wait-For 'temporary loss warning' {
        $summary = (Find-Id 'KeptSummary').Current.Name
        $summary -and $summary.Contains('1 change will be lost if you quit before signing in.')
    } | Out-Null
    Invoke-Element (Wait-Id 'CancelButton')
    Wait-For 'back to the ended account' { -not (Find-Id 'NameField') } | Out-Null
    Close-Losing '1 change is not confirmed by the server.'
}

Check 'a locked ended account reveals no queue and can still sign in' {
    New-Event 'waiting for plan'
    Wait-Closed
    New-Event 'locked and ended later'
    Wait-Closed
    Wait-For 'session ends with the copy locked' { Find-Name 'Your session ended. Sign in to sync and make changes.' } 30 | Out-Null
    Invoke-Element (Wait-Id 'SignInButton')
    Wait-Name 'Could not check for kept changes. You can still sign in.' | Out-Null
    Assert (-not (Find-Id 'KeptSummary') -and -not (Find-Id 'DeleteKept')) 'locked queue hidden'
    Assert ((Wait-Id 'SignInButton').Current.IsEnabled) 'login is available without a summary'
}

Check 'own-server registration is explicit and can be cancelled by keyboard' {
    Log-Out
    Assert ((Wait-Id 'SignUpLink').Current.Name -eq 'Sign up' -and -not (Find-Id 'SignupServer')) 'hosted login keeps the web link'
    (Wait-Id 'AdvancedSettings').SetFocus()
    Send ' '
    Wait-Name 'Sign up on your server' | Out-Null
    Set-Text 'ServerField' 'https://sync.example.org/Team'
    Switch-To 'RememberBox' $false
    (Wait-Id 'SignUpLink').SetFocus()
    Send '{ENTER}'
    Wait-Id 'SignupEmail' | Out-Null
    Assert ((Get-Text 'SignupServer') -eq 'https://sync.example.org/Team' -and -not (Test-On 'SignupRemember')) 'keep destination and remember choice'
    Assert (-not (Find-Id 'PasswordField') -and (Wait-Id 'SignupPassword').Current.IsPassword -and
        (Wait-Id 'ConfirmPassword').Current.IsPassword) 'separate protected password inputs'
    foreach ($rule in 'At least 8 characters', 'Uppercase letter', 'Lowercase letter', 'Number') { Wait-Name "• $rule" | Out-Null }
    Assert (-not (Wait-Id 'CreateAccountButton').Current.IsEnabled) 'no blank submission'
    Set-Text 'SignupServer' 'https://app.silentsuite.io'
    Wait-Name "Enter your own server’s HTTPS address." | Out-Null
    Set-Text 'SignupServer' 'https://sync.example.org'
    Set-Text 'SignupEmail' 'first@example.org'
    Set-Text 'ConfirmEmail' 'second@example.org'
    Wait-Name 'Email addresses do not match.' | Out-Null
    Set-Text 'ConfirmEmail' 'FIRST@example.org'
    Wait-For 'normalized comparison' { -not (Find-Name 'Email addresses do not match.') } | Out-Null
    Assert (-not (Wait-Id 'CreateAccountButton').Current.IsEnabled) 'email alone cannot register'
    (Wait-Id 'BackToLogin').SetFocus()
    Send '{ESC}'
    Wait-Id 'PasswordField' | Out-Null
    Assert ((Get-Text 'NameField') -eq '' -and (Get-Text 'ServerField') -eq 'https://sync.example.org/Team') 'cancel preserves login'
    Invoke-Element (Wait-Id 'SignUpLink')
    Wait-Id 'SignupEmail' | Out-Null
    Assert ((Get-Text 'SignupEmail') -eq '' -and (Get-Text 'ConfirmEmail') -eq '') 'reopening starts fresh'
    Invoke-Element (Wait-Id 'BackToLogin')
    Invoke-Element (Wait-Id 'AdvancedSettings')
    Wait-Name 'Sign up' | Out-Null
}

Check 'the task list' {
    Open-Section 'Tasks'
    foreach ($heading in 'Overdue', 'Today', 'Next 7 days', 'Later') { Wait-Name $heading | Out-Null }
    Assert ((Wait-Line 'Send the offer').Current.Name -match 'Today .*, Urgent, Work$') 'day, priority and list of a task'
    Assert (-not (Get-Lines 'Bake bread')) 'completed tasks are folded'
    Assert (-not (Wait-Name 'Order coffee' $types::CheckBox).Current.IsEnabled) 'no changes in a read-only list'
    Assert ((Wait-Name 'Hide Shared' $types::Button).Current.HelpText -eq 'Read-only') 'the sign for a read-only list'
    Save-Screenshot 'tasks'
    Hide-List 'Work'
    Wait-NoLine 'Send the offer'
    Toggle-Element (Wait-Id 'CompletedButton')
    Wait-For 'ready to save another preference' { (Find-Id 'CancelledButton').Current.IsEnabled } | Out-Null
    Toggle-Element (Wait-Id 'CancelledButton')
    Show-End
    Wait-Line 'Bake bread' | Out-Null
    Wait-Line 'Sell the old bike' | Out-Null
}

function Start-TaskDraft([string] $Trigger) {
    Open-Section 'Tasks'
    Wait-Line 'Tax return' | Out-Null
    # The demo core delivers the account change three seconds after creating this task.
    Set-Text 'QuickTitle' $Trigger
    Wait-For 'quick add ready' { (Find-Id 'AddButton').Current.IsEnabled } | Out-Null
    Invoke-Element (Wait-Id 'AddButton')
    Wait-For 'trigger saved' { (Get-Text 'QuickTitle') -eq '' } | Out-Null
    Expand-TaskRow 'Tax return'
    Set-Text 'RowDescription' 'Draft in progress'
}

Check 'a lock leaves just the expanded task draft accessible until discard' {
    Start-TaskDraft 'locked later'
    $locked = 'Connect to the internet to see your data.'
    Wait-Name $locked | Out-Null
    Assert ((Get-Text 'RowDescription') -eq 'Draft in progress') 'the draft stays visible'
    Assert (-not (Find-Name 'Tasks' $types::List) -and -not (Get-Lines 'Send the offer') -and -not (Find-Id 'QuickTitle')) 'the list stays hidden'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Access is not confirmed yet. Try again later.' | Out-Null
    Assert (-not (Find-Name 'Discard and reload')) 'access failure is not a revision conflict'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-TaskFolded
    Wait-Name $locked | Out-Null
    Assert (-not (Find-Name 'Tasks' $types::List)) 'discard cannot reveal the locked list'
    Invoke-Element (Wait-Id 'SyncButton')
    Open-Line 'Tax return' 'TitleBox'
    Assert ((Get-Text 'NotesBox') -eq 'The papers are in the blue folder.') 'the locked edit was never written'
    Send '{ESC}'
    Wait-Closed
}

Check 'unlocking returns the same draft to the list' {
    Start-TaskDraft 'locked later'
    Wait-Name 'Connect to the internet to see your data.' | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'the list is writable again' { (Find-Id 'NewButton').Current.IsEnabled } | Out-Null
    Assert ((Get-Text 'RowDescription') -eq 'Draft in progress') 'unlock keeps the draft'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-TaskFolded
    Open-Line 'Tax return' 'TitleBox'
    Assert ((Get-Text 'NotesBox') -eq 'Draft in progress') 'saved after unlock'
    Send '{ESC}'
    Wait-Closed
}

function Start-ContactLock([string] $Field) {
    Open-Section 'Contacts'
    Wait-Line 'Ada Lovelace' | Out-Null
    if ($Field -eq 'GivenBox') {
        # The demo rejects a save named "locked" and locks immediately. Type the
        # whole draft before triggering it, independent of UI automation speed.
        Open-Line 'Ada Lovelace' 'GivenBox'
        Set-Text 'MiddleBox' 'Draft in progress'
        Set-Text 'GivenBox' 'locked'
        Set-Text 'FamilyBox' ''
        Invoke-Element (Wait-Id 'SaveButton')
        Wait-Name 'Access is not confirmed yet. Try again later.' | Out-Null
    } else {
        # Only the clean preview needs the delayed lock. Stay in Contacts so
        # the only action after the trigger is opening an already loaded row.
        Invoke-Element (Wait-Id 'NewButton')
        Set-Text 'GivenBox' 'locked later'
        Save-Editor
        Open-Line 'Ada Lovelace' 'DetailsButton'
    }
    Wait-Name 'Connect to the internet to see your data.' | Out-Null
    Assert (-not (Find-Name 'Contacts' $types::List) -and -not (Get-Lines 'Choir') -and
        -not (Find-Id 'SearchBox') -and -not (Find-Id 'NewButton') -and -not (Find-Id 'FavoriteContacts')) 'no list or header while locked'
}

Check 'a lock hides clean contact details' {
    Start-ContactLock 'DetailsButton'
    Assert (-not (Find-Id 'DetailsButton') -and -not (Find-Id 'ContactDisplayName')) 'no clean preview'
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Line 'Ada Lovelace' | Out-Null
}

Check 'only the unsaved contact draft stays reachable until discard' {
    Start-ContactLock 'GivenBox'
    Assert ((Get-Text 'MiddleBox') -eq 'Draft in progress') 'the locked draft is readable'
    Assert (-not (Wait-Id 'SaveButton').Current.IsEnabled -and -not (Wait-Id 'DeleteButton').Current.IsEnabled) 'no locked writes'
    (Wait-Id 'MiddleBox').SetFocus()
    Send '^s'
    Assert ((Get-Text 'MiddleBox') -eq 'Draft in progress') 'the shortcut cannot save'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-For 'discard hides the editor' { -not (Find-Id 'MiddleBox') } | Out-Null
    Wait-Name 'Connect to the internet to see your data.' | Out-Null
    Assert (-not (Find-Name 'Contacts' $types::List)) 'discard cannot reveal locked contacts'
    Invoke-Element (Wait-Id 'SyncButton')
    Open-Line 'Ada Lovelace' 'GivenBox'
    Assert ((Get-Text 'MiddleBox') -eq '') 'discarded edit was never written'
    Send '{ESC}'
    Wait-Name 'Select a contact' | Out-Null
}

Check 'unlock keeps the contact draft and enables explicit save' {
    Start-ContactLock 'GivenBox'
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'contact actions available again' { (Find-Id 'SaveButton').Current.IsEnabled -and
        (Find-Id 'DeleteButton').Current.IsEnabled } | Out-Null
    Assert ((Get-Text 'MiddleBox') -eq 'Draft in progress') 'the draft survived unlock'
    Assert ((Get-Text 'GivenBox') -eq 'locked' -and (Get-Text 'FamilyBox') -eq '') 'rejected name stays in the draft'
    Set-Text 'GivenBox' 'Ada'
    Set-Text 'FamilyBox' 'Lovelace'
    Save-Editor
    Open-Line 'Ada Lovelace' 'GivenBox'
    Assert ((Get-Text 'MiddleBox') -eq 'Draft in progress') 'saved after unlock'
    Set-Text 'MiddleBox' ''
    Save-Editor
}

Check 'a session ending before Save offers sign-in and keeps the expanded task draft' {
    Start-TaskDraft 'ended later'
    Wait-Name 'Your session ended. Sign in to sync and make changes.' | Out-Null
    Invoke-Element (Wait-Id 'SaveButton')
    $ended = 'Your session ended. Sign in to save.'
    Wait-Name $ended | Out-Null
    Assert (-not (Find-Name 'Discard and reload')) 'an ended session is not a revision conflict'
    # The account banner has its own SignInButton. Use the editor's recovery action.
    $action = [Windows.Automation.PropertyCondition]::new($auto::NameProperty, 'Sign in')
    Invoke-Element (Wait-For 'sign-in action in the task editor' {
        Search $action | Where-Object {
            $_.Current.ControlType -eq $types::Button -and $_.Current.AutomationId -ne 'SignInButton'
        } | Select-Object -First 1
    })
    (Wait-Id 'PasswordField').SetFocus()
    Send 'synthetic{ENTER}'
    Wait-For 'write access restored' { (Find-Id 'NewButton').Current.IsEnabled } | Out-Null
    Assert (-not (Find-Name $ended)) 'the session warning cleared'
    Assert ((Get-Text 'RowDescription') -eq 'Draft in progress') 'the draft survived sign-in'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-TaskFolded
    Open-Line 'Tax return' 'TitleBox'
    Assert ((Get-Text 'NotesBox') -eq 'Draft in progress') 'the same account saved the draft'
    Send '{ESC}'
    Wait-Closed
}

Check 'a clean expansion allows another task to be completed or deleted' {
    Open-Section 'Tasks'
    Expand-TaskRow 'Tax return'
    Toggle-Element (Wait-Name 'Send the offer' $types::CheckBox)
    Wait-TaskFolded
    Wait-NoLine 'Send the offer'
    Expand-TaskRow 'Tax return'
    Invoke-Element (Wait-Name 'Delete task: Water the plants' $types::Button)
    Invoke-Element (Wait-Name 'Delete task' $types::Button)
    Wait-TaskFolded
    Wait-NoLine 'Water the plants'
}

Check 'keyboard and pointer label suggestions across editors' {
    Open-Section 'Tasks'
    Expand-TaskRow 'Tax return'
    Show-TaskSuggestions
    Set-Text 'NewLabel' 'ZZZ'
    Set-Text 'NewLabel' 'iEN'
    Wait-Name 'Suggest Friends' $types::Button | Out-Null
    Hide-LabelSuggestions
    Assert ((Get-Text 'NewLabel') -ceq 'iEN') 'Escape keeps the typed fragment and editor open'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-TaskFolded
    Open-Line 'Tax return' 'TitleBox'
    (Wait-Id 'LabelsBox').SetFocus()
    Wait-Name 'Suggest Friends' $types::Button | Out-Null
    Send '{ENTER}'
    Wait-Name 'Remove label: Friends' $types::Button | Out-Null
    Send '^s'
    Wait-Closed
    Expand-TaskRow 'Tax return'
    Wait-Name 'Remove label: Friends' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-TaskFolded
    Open-Section 'Contacts'
    Open-Line 'Ada Lovelace' 'GivenBox'
    (Wait-Id 'LabelsBox').SetFocus()
    Wait-Name 'Suggest Money' $types::Button | Out-Null
    Assert (-not (Find-Name 'Suggest Friends')) 'contact label is excluded'
    Send '{UP}'
    Wait-For 'Up wraps to the last match' { (Find-Name 'Suggest Zuhause').Current.ItemStatus -eq 'Selected' } | Out-Null
    Send '{DOWN}'
    Wait-For 'Down wraps to the first match' { (Find-Name 'Suggest Money').Current.ItemStatus -eq 'Selected' } | Out-Null
    Set-Text 'LabelsBox' 'AuS'
    Wait-For 'only the matching task label' {
        (Find-Name 'Suggest Zuhause') -and -not (Find-Name 'Suggest Money')
    } | Out-Null
    Wait-For 'the matching button in view' {
        $match = Find-Name 'Suggest Zuhause' $types::Button
        $match -and -not $match.Current.IsOffscreen
    } | Out-Null
    Start-Sleep -Milliseconds 300 # Let the editor scroll into place before the pointer goes down.
    $box = (Wait-Name 'Suggest Zuhause' $types::Button).Current.BoundingRectangle
    [Native]::Click($box.X + $box.Width / 2, $box.Y + $box.Height / 2)
    Wait-Name 'Remove label: Zuhause' $types::Button | Out-Null
    Assert ((Get-Text 'LabelsBox') -eq '') 'the choice replaced the partial text'
    Assert ((Wait-Id 'LabelsBox').Current.HasKeyboardFocus) 'a pointer choice leaves focus in the field'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-For 'contact closed' { -not (Find-Id 'GivenBox') } | Out-Null
}

Check 'label colors follow the account and label across tasks and events' {
    Open-Section 'Tasks'
    Expand-TaskRow 'Tax return'
    $old = Set-LabelColor 'Money' '#112233' -Cancel
    Assert ((Set-LabelColor 'Money' '#fef08a') -eq $old) 'cancel kept the original color'
    Assert-LightLabel 'Money'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-TaskFolded
    Choose-Page 'Calendar'
    Wait-Event 'Stand-up' | Out-Null
    Open-Agenda
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Label sample'
    (Wait-Id 'LabelsBox').SetFocus()
    Set-Text 'LabelsBox' 'money'
    Wait-Name 'Suggest Money' $types::Button | Out-Null
    Hide-LabelSuggestions
    Send '{ENTER}'
    Assert-LightLabel 'money'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-For 'agenda shows the saved label' {
        Get-Events 'Label sample' | Where-Object { $_.Current.HelpText -cmatch 'money' }
    } | Out-Null
    Open-Event 'Label sample'
    Assert-LightLabel 'money'
    Invoke-Element (Wait-Name 'Remove label: money' $types::Button)
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Open-Event 'Label sample'
    Wait-Id 'LabelsBox' | Out-Null
    Assert (-not (Find-Name 'Remove label: money')) 'the last label was removed'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
    Switch-Account 'another'
    Wait-Event 'Stand-up' | Out-Null
    Open-Section 'Tasks'
    Expand-TaskRow 'Tax return'
    Assert ((Set-LabelColor 'Money' '#112233' -Cancel) -eq $old) 'the next account has its own colors'
}

Check 'edit an expanded task and keep the other fields' {
    Open-Section 'Tasks'
    Set-Text 'SearchBox' 'Tax return'
    Wait-NoLine 'Send the offer'
    Expand-TaskRow 'Tax return'
    Assert ((Get-Text 'RowDescription') -eq 'The papers are in the blue folder.') 'the description'
    Assert ((Wait-Id 'RowPriority').Current.Name -eq 'Priority: High') 'the priority'
    Invoke-Element (Wait-Id 'ClearDue')
    Invoke-Element (Wait-Id 'RowPriority')
    Invoke-Element (Wait-Name 'Medium' $types::MenuItem)
    Invoke-Element (Wait-Name 'Remove label: Money' $types::Button)
    Set-Text 'RowDescription' 'In the green folder.'
    Set-Text 'NewLabel' 'Receipts'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-TaskFolded
    Wait-For 'no due date, changed priority and labels' {
        (Get-Lines 'Tax return').Current.Name -match '^Tax return, Medium, Zuhause, Receipts, Personal$'
    } | Out-Null
    Open-Line 'Tax return' 'TitleBox'
    Assert ((Get-Text 'NotesBox') -eq 'In the green folder.') 'saved description'
    Assert ((Get-Number 'PercentBox') -eq 40) 'original progress'
    Wait-Name 'Remove start' $types::Button | Out-Null
    Send '{ESC}'
    Wait-Closed
}

Check 'expanded task drafts survive navigation and require explicit discard' {
    Open-Section 'Tasks'
    Expand-TaskRow 'Tax return'
    Set-Text 'RowDescription' 'Not saved'
    Choose-Page 'Contacts'
    Wait-Name 'Save or discard your task changes first.' | Out-Null
    Assert ((Get-Text 'RowDescription') -eq 'Not saved') 'navigation keeps the draft'
    # The navigation warning has a CloseButton of its own outside the task row.
    $close = [Windows.Automation.PropertyCondition]::new($auto::AutomationIdProperty, 'CloseButton')
    Invoke-Element ((Wait-Line 'Tax return').FindFirst($scope::Descendants, $close))
    Invoke-Element (Wait-Name 'Keep editing' $types::Button)
    Wait-For 'discard dialog dismissed' { -not (Find-Name 'Keep editing') } | Out-Null
    Assert ((Get-Text 'RowDescription') -eq 'Not saved') 'cancel discard'
    Invoke-Element ((Wait-Line 'Tax return').FindFirst($scope::Descendants, $close))
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-TaskFolded
    Expand-TaskRow 'Tax return'
    Assert ((Get-Text 'RowDescription') -eq 'The papers are in the blue folder.') 'discard restores the original'
    (Wait-Id 'NewLabel').SetFocus()
    Set-Text 'NewLabel' 'Fri'
    Wait-Name 'Suggest Friends' $types::Button | Out-Null
    Choose-Account 'Log out'
    Wait-Name 'Save or discard your task changes first.' | Out-Null
    Assert ((Get-Text 'NewLabel') -ceq 'Fri') 'sign-out keeps the pending label'
    Close-Losing 'The open task is not saved.'
}

Check 'expanded tasks preserve times, recurrence and read-only access' {
    Open-Section 'Tasks'
    Expand-TaskRow 'Order coffee'
    Assert (-not (Find-Id 'SaveButton') -and -not (Find-Id 'DeleteButton')) 'no read-only writes'
    Wait-Name 'Task (read-only)' | Out-Null
    Assert ((Get-Pattern (Wait-Id 'RowDescription') ([Windows.Automation.ValuePattern]::Pattern)).Current.IsReadOnly) 'read-only description'
    Assert (-not (Wait-Id 'RowPriority').Current.IsEnabled) 'read-only priority'
    Assert (-not (Find-Id 'NewLabel') -and -not (Find-Id 'LabelSuggestions')) 'no read-only label input'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-TaskFolded
    foreach ($title in 'Send the offer', 'Water the plants') {
        $before = (Wait-Line $title).Current.Name
        Expand-TaskRow $title
        Assert (-not (Wait-Id 'RowDue').Current.IsEnabled -and -not (Find-Id 'ClearDue')) 'no date-only replacement'
        Set-Text 'RowDescription' 'Keep the schedule'
        Invoke-Element (Wait-Id 'SaveButton')
        Wait-TaskFolded
        Open-Line $title 'TitleBox'
        Assert ((Get-Text 'NotesBox') -eq 'Keep the schedule') 'saved the description'
        Send '{ESC}'
        Wait-Closed
        Assert ((Wait-Line $title).Current.Name -eq $before) 'same time or recurrence'
    }
}

Check 'quick task entry, row actions and unconfirmed changes' {
    Open-Section 'Tasks'
    Wait-Line 'Tax return' | Out-Null
    Assert (-not (Wait-Id 'AddButton').Current.IsEnabled) 'no blank quick task'
    Assert (-not (Find-Name 'Delete task: Order coffee')) 'no read-only deletion'
    Invoke-Element (Wait-Name 'Edit task: Tax return' $types::Button)
    Wait-Id 'TitleBox' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Tax return') 'the pencil opens the full editor'
    Send '{ESC}'
    Wait-Closed

    Set-Text 'QuickTitle' 'refused'
    Invoke-Element (Wait-Id 'DueButton')
    Invoke-Element (Wait-Name 'Tomorrow' $types::MenuItem)
    Wait-Id 'RemoveDue' | Out-Null
    Invoke-Element (Wait-Id 'AddButton')
    Wait-Name "$(Quoted 'refused') was not saved." | Out-Null
    Assert ((Get-Text 'QuickTitle') -eq 'refused' -and (Find-Id 'RemoveDue')) 'keep both fields on refusal'

    Set-Text 'QuickTitle' 'Collect flowers'
    (Wait-Id 'QuickTitle').SetFocus()
    Send '{ENTER}'
    Wait-For 'a date-only task due tomorrow' { (Get-Lines 'Collect flowers').Current.Name -match '^Collect flowers, Tomorrow, ' } | Out-Null
    Wait-For 'quick fields cleared' { (Get-Text 'QuickTitle') -eq '' -and -not (Find-Id 'RemoveDue') } | Out-Null
    Invoke-Element (Wait-Name 'Delete task: Collect flowers' $types::Button)
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'delete question closed' { -not (Find-Name 'Delete task?') } | Out-Null
    (Wait-Line 'Collect flowers').SetFocus()
    Send '{DELETE}'
    Invoke-Element (Wait-Name 'Delete task' $types::Button)
    Wait-NoLine 'Collect flowers'

    Set-Text 'QuickTitle' 'unconfirmed'
    Invoke-Element (Wait-Id 'DueButton')
    Invoke-Element (Wait-Name 'Today' $types::MenuItem)
    Wait-Id 'RemoveDue' | Out-Null
    Invoke-Element (Wait-Id 'AddButton')
    Wait-For 'one queued creation' {
        $items = @(Get-Lines 'unconfirmed')
        $items.Count -eq 1 -and $items[0].Current.Name.EndsWith(', not confirmed')
    } | Out-Null
    Assert (-not (Find-Name 'Delete task: unconfirmed')) 'no direct deletion of a pending task'
    Assert ((Get-Text 'QuickTitle') -eq '') 'queued creation cannot be submitted again'
    Expand-TaskRow 'unconfirmed'
    Assert (-not (Find-Id 'SaveButton') -and -not (Find-Id 'DeleteButton')) 'pending details are read-only'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-TaskFolded
}

Check 'searching tasks' {
    Open-Section 'Tasks'
    Send '^f'
    Send 'VERLANG' # Without the umlaut.
    Wait-NoLine 'Tax return'
    Wait-Line 'Pass verlängern' | Out-Null
    Send '^azuhause' # A label.
    Wait-NoLine 'Pass verlängern'
    Wait-Line 'Tax return' | Out-Null
    Send '^abake' # Also what is completed.
    Wait-Line 'Bake bread' | Out-Null
    Save-Screenshot 'tasks-search'
    Send '^ablue folder' # The notes.
    Wait-NoLine 'Bake bread'
    Wait-Line 'Tax return' | Out-Null
    Send '^anothing like it'
    Wait-Name 'No tasks match your search' | Out-Null
    Send '^a{DEL}'
    Wait-Line 'Tax return' | Out-Null
    Assert (-not (Get-Lines 'Bake bread')) 'completed tasks are out of the way again'
}

Check 'ticking a task and taking it back' {
    Open-Section 'Tasks'
    # Fewer lines, so that all of them are on screen.
    Hide-List 'Work'
    Hide-List 'Shared'
    Toggle-Element (Wait-Name 'Tax return' $types::CheckBox)
    Wait-NoLine 'Tax return'
    Assert (-not (Find-Name 'Overdue')) 'no empty heading'
    Toggle-Element (Wait-Id 'CompletedButton')
    Show-End
    # With the keyboard, on the line itself.
    (Wait-Line 'Tax return').SetFocus()
    Send ' '
    Wait-Name 'Overdue' | Out-Null
    Assert ((Wait-Line 'Tax return').Current.Name -match 'High') 'the task as it was'
    # Faster than the list is read again.
    foreach ($click in 1..4) { Toggle-Element (Wait-Name 'Tax return' $types::CheckBox) }
    Start-Sleep -Seconds 1
    Wait-Line 'Tax return' | Out-Null
    Assert (-not (Find-Name "$(Quoted 'Tax return') was changed elsewhere. Try again.")) 'no conflict with oneself'
}

function Get-Days {
    Search ([Windows.Automation.PropertyCondition]::new($auto::ClassNameProperty, 'CalendarViewDayItem')) |
        Sort-Object { $_.Current.BoundingRectangle.Y }, { $_.Current.BoundingRectangle.X }
}

# In the calendar of the due date, the day so many days after the chosen one.
function Select-DueDay([int] $After) {
    $isPicker = [Windows.Automation.PropertyCondition]::new($auto::AutomationIdProperty, 'Picker')
    Invoke-Element @(Search $isPicker)[1] # The first is the start.
    $day = Wait-For 'the calendar' {
        $days = @(Get-Days)
        for ($i = 0; $i -lt $days.Count; $i++) {
            $item = Get-Pattern $days[$i] ([Windows.Automation.SelectionItemPattern]::Pattern)
            if ($item.Current.IsSelected) { $days[$i + $After] }
        }
    }
    Start-Sleep -Milliseconds 500 # Until it has opened.
    $day.SetFocus()
    Send '{ENTER}'
    Start-Sleep -Milliseconds 500
    if (Get-Days) { Send '{ESC}' }
    Wait-For 'the calendar to close' { -not (Get-Days) } | Out-Null
}

Check 'Birthdays in Extras requires a known state and a writable self-hosted account' {
    Open-Preferences 'Extras'
    Wait-Name 'Birthdays state is unavailable.' | Out-Null
    $box = Wait-Id 'BirthdaysCalendar'
    Assert (-not $box.Current.IsEnabled -and $box.Current.Name -eq 'Birthdays calendar') 'no change from an unknown demo state'
    Assert ((Get-Pattern $box ([Windows.Automation.TogglePattern]::Pattern)).Current.ToggleState -eq 'Indeterminate') 'unknown is not off'
    (Wait-Id 'RefreshBirthdays').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Birthdays state is unavailable.' | Out-Null
    Assert (-not (Wait-Id 'BirthdaysCalendar').Current.IsEnabled) 'refresh cannot grant write access'
    Choose-Page 'Calendar'
    Open-Event 'Stand-up'
    Assert (-not (Find-Id 'OpenBirthdayContact')) 'an ordinary event has no contact link'
    Send '{ESC}'
    Wait-Closed
    Switch-Account 'free'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Extras'
    Wait-Name 'The birthday calendar is available on Premium.' | Out-Null
    Assert (-not (Wait-Id 'BirthdaysCalendar').Current.IsEnabled) 'Free never enables the switch'
}

Check 'plan an open task with the keyboard and show scheduled tasks' {
    Assert (-not (Find-Id 'ShowPlanner')) 'planning starts off'
    Open-Preferences 'Extras'
    Invoke-Element (Wait-Id 'PlanningExtras')
    Wait-For 'planning available' { (Find-Id 'PlanningEnabled').Current.IsEnabled } | Out-Null
    Assert (-not (Test-On 'PlanningEnabled')) 'Experimental requires opting in'
    (Wait-Id 'PlanningEnabled').SetFocus()
    Send ' '
    Wait-For 'planning defaults saved' { (Find-Id 'PlanLabel').Current.IsEnabled } | Out-Null
    Choose-Page 'Calendar'
    (Wait-Id 'ShowPlanner').SetFocus()
    Send '{ENTER}'
    Wait-For 'the open task can be scheduled' { (Find-Name 'Place Tax return' $types::Button).Current.IsEnabled } | Out-Null
    Assert ((Get-Choice 'Add events to') -eq 'Personal') 'the preferred calendar'
    Assert (-not (Wait-Name 'Place Order coffee' $types::Button).Current.IsEnabled) 'read-only task'
    Assert (-not (Wait-Name 'Place Water the plants' $types::Button).Current.IsEnabled) 'repeating task'
    Assert (-not (Find-Name 'Place Bake bread') -and -not (Find-Name 'Place Sell the old bike')) 'only open tasks'
    (Wait-Name 'Place Tax return' $types::Button).SetFocus()
    Send '{ENTER}'
    Assert ((Get-Text 'PlanMinutes') -eq '30') 'default event length'
    (Wait-Id 'PlanAdd').SetFocus()
    Send '{ESC}'
    Wait-For 'Escape restores Place' { $auto::FocusedElement.Current.Name -eq 'Place Tax return' } | Out-Null
    Assert (-not (Get-Events 'Tax return')) 'no event on cancel'
    Send '{ENTER}'
    Set-Text 'PlanMinutes' '4'
    Invoke-Element (Wait-Id 'PlanAdd')
    Wait-Name 'Enter a whole number of minutes from 5 to 1440.' | Out-Null
    Assert (-not (Get-Events 'Tax return')) 'invalid duration cannot submit'
    Set-Text 'PlanMinutes' '45'
    Select-Item 'PlaceCalendar' 'Work'
    (Wait-Id 'PlanAdd').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Event added. Task still open with the label “Scheduled”.' | Out-Null
    # Late on the last day of the week, the next whole hour belongs to the next grid.
    if ([DateTime]::Now.Hour -eq 23 -and [DateTime]::Today.DayOfWeek -eq 'Sunday') {
        Invoke-Element (Wait-Id 'NextButton')
    }
    Assert ((Wait-Event 'Tax return').Current.Name.EndsWith(', Work')) 'the form chose Work for this event'
    Wait-For 'scheduled task hidden' {
        (Find-Id 'ShowScheduled').Current.IsEnabled -and -not (Find-Name 'Place Tax return')
    } | Out-Null
    (Wait-Id 'ShowScheduled').SetFocus()
    Send ' '
    Wait-Name 'Place Tax return' $types::Button | Out-Null
    Assert (@(Get-Events 'Tax return').Count -eq 1) 'exactly one event'
    Invoke-Element (Wait-Id 'HidePlanner')
    Wait-Id 'ShowPlanner' | Out-Null
    Switch-Account 'another'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Experimental'
    Assert (-not (Wait-Id 'PlanningEnabled').Current.IsEnabled) 'hosted account cannot enable planning'
    Choose-Page 'Calendar'
    Wait-Event 'Stand-up' | Out-Null
    Assert (-not (Find-Id 'ShowPlanner')) 'no panel carried to the next account'
}

Check 'planning rechecks the week and pending changes before placing' {
    Open-Preferences 'Experimental'
    Switch-To 'PlanningEnabled' $true
    Wait-For 'planning defaults saved' { (Find-Id 'PlanLabel').Current.IsEnabled } | Out-Null
    Set-Text 'CustomMinutes' '1441'
    Invoke-Element (Wait-Id 'SetMinutes')
    Wait-Name 'Enter a whole number of minutes from 5 to 1440.' | Out-Null
    Set-Text 'CustomMinutes' '25'
    Invoke-Element (Wait-Id 'SetMinutes')
    Wait-For 'duration confirmed' { (Find-Id 'SetMinutes').Current.IsEnabled -and (Get-Text 'CustomMinutes') -eq '25' } | Out-Null
    (Wait-Id 'PlanDelete').SetFocus()
    Send ' '
    Wait-For 'deletion choice saved' {
        $choice = Find-Id 'PlanDelete'
        $choice.Current.IsEnabled -and (Get-Pattern $choice ([Windows.Automation.SelectionItemPattern]::Pattern)).Current.IsSelected
    } | Out-Null
    Choose-Page 'Calendar'
    Invoke-Element (Wait-Id 'ShowPlanner')
    Wait-For 'place ready' { (Find-Name 'Place Tax return' $types::Button).Current.IsEnabled } | Out-Null
    Invoke-Element (Wait-Name 'Place Tax return' $types::Button)
    Assert ((Get-Text 'PlanMinutes') -eq '25') 'per-account duration'
    Invoke-Element (Wait-Id 'PlanAdd')
    Wait-Name 'Delete the task after scheduling?' | Out-Null
    Send '{ESC}'
    Wait-For 'cancel keeps the task' { (Find-Name 'Place Tax return' $types::Button).Current.IsEnabled } | Out-Null
    Assert (-not (Get-Events 'Tax return')) 'no event after declining deletion'
    Invoke-Element (Wait-Name 'Place Tax return' $types::Button)
    Wait-Id 'PlanAdd' | Out-Null
    Open-Month
    Wait-For 'only place in Week' {
        -not (Find-Id 'PlanAdd') -and -not (Wait-Name 'Place Tax return' $types::Button).Current.IsEnabled
    } | Out-Null
    (Wait-Id 'NewButton').SetFocus()
    Send '^2'
    Wait-For 'Week is writable' { (Find-Name 'Place Tax return' $types::Button).Current.IsEnabled } | Out-Null
    Open-Agenda
    New-Event 'unconfirmed'
    Wait-Closed
    Wait-Marked 'unconfirmed'
    Wait-Name 'Connect and finish syncing pending changes to plan tasks.' | Out-Null
    Assert (-not (Find-Name 'Place Tax return')) 'queued changes block placement'
}

Check 'a new task with the keyboard only' {
    Open-Section 'Tasks'
    (Wait-Id 'NewButton').SetFocus()
    Send '^n'
    Wait-For 'the title to have the focus' { $auto::FocusedElement.Current.AutomationId -eq 'TitleBox' } | Out-Null
    Send 'Paint the door'
    Select-Item 'PriorityBox' 'High'
    Set-Text 'LabelsBox' 'House, Spring,, House'
    Set-Text 'NotesBox' 'Blue'
    Save-Screenshot 'task-new'
    Send '^s'
    Wait-For 'the editor to close' { -not (Find-Id 'SaveButton') } | Out-Null
    Assert ((Wait-Line 'Paint the door').Current.Name -match ', High, House, Spring, ') 'priority and labels'
    Open-Line 'Paint the door' 'NotesBox'
    Assert ((Get-Text 'NotesBox') -eq 'Blue') 'the notes'
    Send '{ESC}'
    Wait-For 'the editor to close without a question' { -not (Find-Id 'SaveButton') } | Out-Null
    # Back on the line, not at the top.
    Wait-For 'the line to have the focus' { $auto::FocusedElement.Current.Name.StartsWith('Paint the door') } | Out-Null
    Open-Line 'Paint the door' 'NotesBox'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete task' $types::MenuItem)
    Wait-NoLine 'Paint the door'
}

Check 'due time and reminder follow the date in the full task editor' {
    Open-Section 'Tasks'
    Invoke-Element (Wait-Id 'NewButton')
    Wait-Id 'TitleBox' | Out-Null
    Assert (-not (Find-Id 'DueTimeBox')) 'no time without a date'
    Send '{ESC}'
    Wait-Closed
    Open-Line 'Tax return' 'DueTimeBox'
    Assert (-not (Find-Id 'TaskReminderBox')) 'no reminder for a plain date'
    Set-Text 'DueTimeBox' '4:30'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Enter a time like 4:30 PM.' | Out-Null
    Set-Text 'DueTimeBox' '4:30 PM'
    Assert ((Get-Choice 'Reminder') -eq 'At due time') 'first time comes with a reminder'
    Select-Item 'TaskReminderBox' 'No reminder'
    Set-Text 'DueTimeBox' ''
    Wait-For 'no reminder without a clock' { -not (Find-Id 'TaskReminderBox') } | Out-Null
    Set-Text 'DueTimeBox' '5:30 PM'
    Assert ((Get-Choice 'Reminder') -eq 'No reminder') 'explicit choice survives retyping'
    Save-Editor
    Open-Line 'Tax return' 'DueTimeBox'
    Assert ((Get-Choice 'Reminder') -eq 'No reminder') 'explicit choice survives reopening'
    foreach ($option in '1 hour before', '1 day before', '15 minutes before') {
        Select-Item 'TaskReminderBox' $option
        Assert ((Get-Choice 'Reminder') -eq $option) 'selected reminder'
    }
    Save-Editor
    Expand-TaskRow 'Tax return'
    Set-Text 'RowDescription' 'Filed'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-TaskFolded
    Open-Line 'Tax return' 'DueTimeBox'
    Assert ((Get-Choice 'Reminder') -eq '15 minutes before') 'inline edit keeps the reminder'
    Set-Text 'DueTimeBox' '5:'
    Invoke-Element (Wait-Name 'Remove due' $types::Button)
    Wait-For 'date removed with its unfinished time' { -not (Find-Id 'DueTimeBox') } | Out-Null
    Save-Editor
    Open-Line 'Tax return' 'TitleBox'
    Assert (-not (Find-Id 'DueTimeBox') -and -not (Find-Id 'TaskReminderBox')) 'no due date left'
    Send '{ESC}'
    Wait-Closed
    Open-Line 'Water the plants' 'TitleBox'
    Assert (-not (Find-Id 'DueTimeBox')) 'a date-only series stays date-only'
}

Check 'the dates and the state of a task' {
    Open-Section 'Tasks'
    $before = (Wait-Line 'Send the offer').Current.Name
    Open-Line 'Send the offer' 'TitleBox'
    Save-Screenshot 'task'
    Set-Text 'TitleBox' 'Send it'
    Save-Editor
    # Renaming the task keeps its time.
    Wait-Line 'Send it' | Out-Null
    Assert ((Wait-Line 'Send it').Current.Name -eq $before.Replace('Send the offer', 'Send it')) 'the same day and time'
    $before = (Wait-Line 'Send it').Current.Name
    Open-Line 'Send it' 'TitleBox'
    Select-DueDay 0 # Choosing the chosen day again would clear a picker.
    Wait-Name 'Remove due' $types::Button | Out-Null
    Select-DueDay 1
    Select-DueDay -1
    Save-Editor
    Assert ((Wait-Line 'Send it').Current.Name -eq $before) 'the time of the day it came back to'
    Open-Line 'Send it' 'TitleBox'
    Select-DueDay 1
    Save-Editor
    Assert ($before -match '^Send it, Today [^,]+, ') 'the task starts with a time today'
    Wait-For 'the other day with the original time' { (Get-Lines 'Send it').Current.Name -eq $before.Replace('Today ', 'Tomorrow ') } | Out-Null
    Open-Line 'Send it' 'TitleBox'
    Invoke-Element (Wait-Name 'Remove due' $types::Button)
    Select-Item 'StatusBox' 'Completed'
    Assert ((Get-Number 'PercentBox') -eq 100) '100 percent'
    Assert (-not (Wait-Id 'PercentBox').Current.IsEnabled) 'no other number for what is completed'
    Select-Item 'StatusBox' 'In progress'
    Assert ((Get-Number 'PercentBox') -lt 100) 'less for what is not'
    Send-Number 'PercentBox' '30'
    Send '^s'
    Wait-For 'the editor to close' { -not (Find-Id 'SaveButton') } | Out-Null
    Wait-Name 'No date' | Out-Null
    Wait-For 'the task without a date' { (Get-Lines 'Send it').Current.Name -match '^Send it, Urgent' } | Out-Null
    Open-Line 'Send it' 'TitleBox'
    Assert ((Get-Number 'PercentBox') -eq 30) 'the typed percentage'
    Send '{ESC}'
    Open-Line 'Water the plants' 'TitleBox'
    Wait-Name 'This task repeats. Completing it ends all repeats.' | Out-Null
}

Check 'move a task with the keyboard and preserve edits across cancellation' {
    Open-Section 'Tasks'
    Open-Line 'Tax return' 'TitleBox'
    Wait-For 'task list ready' { (Find-Id 'CollectionBox').Current.IsEnabled } | Out-Null
    Assert ((Get-Choice 'List') -eq 'Personal') 'the task starts in Personal'
    Set-Text 'TitleBox' 'Work receipts'
    (Wait-Id 'CollectionBox').SetFocus()
    Send '%{DOWN}'
    Wait-Name 'Work' $types::ListItem | Out-Null
    Assert (-not (Find-Name 'Shared' $types::ListItem)) 'no read-only destination'
    Send '{END}{ENTER}'
    Wait-For 'moving to Work' { (Get-Choice 'List') -eq 'Work' -and (Find-Id 'SaveButton').Current.Name -eq 'Move' } | Out-Null
    Assert (-not (Wait-Id 'DeleteButton').Current.IsEnabled) 'no deletion while moving'
    Send '^s'
    Wait-Name "Move this task from $(Quoted 'Personal') to $(Quoted 'Work') with your edits?" | Out-Null
    Send '{ESC}'
    Wait-For 'move cancelled' { (Find-Id 'SaveButton').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Work receipts' -and (Get-Choice 'List') -eq 'Work') 'cancel retains the draft and destination'
    Send '^s'
    Invoke-Element (Wait-Name 'Move task' $types::Button)
    Wait-Closed
    Wait-NoLine 'Tax return'
    Assert ((Wait-Line 'Work receipts').Current.Name.EndsWith(', Work')) 'the edited task moved'
    Open-Line 'Work receipts' 'TitleBox'
    Assert ((Get-Choice 'List') -eq 'Work') 'reopens in Work'
}

Check 'discarding a task move conflict reloads both fields and lists' {
    Open-Section 'Tasks'
    Open-Line 'Tax return' 'TitleBox'
    Set-Text 'TitleBox' 'conflict'
    Select-TaskDestination 'Work'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Move task' $types::Button)
    $reload = Wait-Name 'Discard and reload' $types::Button
    Assert ((Get-Text 'TitleBox') -eq 'conflict') 'the draft stays until discarded'
    Invoke-Element $reload
    Wait-For 'reloaded original task list' {
        (Get-Text 'TitleBox') -ne 'conflict' -and (Get-Choice 'List') -eq 'Personal' -and
            (Find-Id 'SaveButton').Current.Name -eq 'Save'
    } | Out-Null
}

Check 'a refused task move retains edits and an uncertain move closes without replay' {
    Open-Section 'Tasks'
    Open-Line 'Tax return' 'TitleBox'
    Set-Text 'TitleBox' 'refused'
    Select-TaskDestination 'Work'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Move task' $types::Button)
    Wait-Name 'Task not moved. Sync and review both task lists. Your edits are still here.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'refused' -and (Get-Choice 'List') -eq 'Work') 'refusal keeps the draft'
    Set-Text 'TitleBox' 'unconfirmed'
    Wait-For 'ready for an explicit move' { (Find-Id 'SaveButton').Current.IsEnabled } | Out-Null
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Move task' $types::Button)
    Wait-Closed
    Wait-Name 'The original stays. The copy may still arrive. Check both task lists after sync. Do not repeat the move.' | Out-Null
    Open-Line 'Send the offer' 'TitleBox'
    Wait-Name 'Connect and finish syncing to move this task.' | Out-Null
    Assert (-not (Wait-Id 'CollectionBox').Current.IsEnabled) 'pending changes block other task moves'
}

Check 'a task that was not saved' {
    Open-Section 'Tasks'
    Open-Line 'Tax return' 'TitleBox'
    Set-Text 'TitleBox' 'conflict'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'This was changed elsewhere. Your changes are not saved.' | Out-Null
    Close-Losing 'The open task is not saved.'
}

Check 'read notes from visible notebooks with the keyboard' {
    Open-Section 'Notes'
    Wait-Line 'Lisbon in December' | Out-Null
    Open-Line 'Planning' 'NoteBody'
    Assert ((Wait-Id 'NoteBody').Current.Name.Contains('Agenda')) 'Markdown heading'
    Save-Screenshot 'note-preview'
    Send '{ESC}'
    Wait-For 'focus restored to the note' { (Wait-Line 'Planning').Current.HasKeyboardFocus } | Out-Null
    Send '^f'
    Send 'muskat'
    Wait-Line 'Grießnockerl' | Out-Null
    Wait-NoLine 'Planning'
    Send '^a{DEL}'
    Wait-Line 'Planning' | Out-Null
    Hide-List 'Work'
    Wait-NoLine 'Planning'
    Hide-List 'Personal Notes'
    Wait-Name 'No visible notes' | Out-Null
}

Check 'notebook selection is independent of visibility, search and the current visit' {
    Open-Section 'Notes'
    Wait-Line 'Lisbon in December' | Out-Null
    (Wait-Name 'Show notes from: Work' $types::Button).SetFocus()
    Send '{ENTER}'
    Wait-NoLine 'Lisbon in December'
    Wait-Line 'Planning' | Out-Null
    Assert ((Wait-Id 'FilterLabel').Current.Name -eq 'Work') 'single notebook'
    Wait-Name 'Hide Personal Notes' $types::Button | Out-Null
    (Wait-Name 'Show notes from: Personal Notes' $types::Button).SetFocus()
    Send '^{ENTER}'
    Wait-Line 'Lisbon in December' | Out-Null
    Assert ((Wait-Id 'FilterLabel').Current.Name -eq 'Personal Notes, Work') 'all chosen explicitly'
    $row = (Wait-Name 'Show notes from: Personal Notes' $types::Button).Current.BoundingRectangle
    # Keep Control down until WinUI has dispatched the button click.
    [Native]::HoldControl($true)
    try {
        [Native]::Click($row.Left + $row.Width / 2, $row.Top + $row.Height / 2)
        Wait-For 'Control-click removes only Personal Notes' {
            (Find-Id 'FilterLabel').Current.Name -eq 'Work'
        } | Out-Null
    } finally { [Native]::HoldControl($false) }
    Wait-NoLine 'Lisbon in December'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Name 'Open Personal Notes actions' $types::Button)
    Invoke-Element (Wait-Name 'Add to selection' $types::MenuItem)
    Wait-Line 'Lisbon in December' | Out-Null
    Invoke-Element (Wait-Name 'Open Work actions' $types::Button)
    Invoke-Element (Wait-Name 'Remove from selection' $types::MenuItem)
    Wait-NoLine 'Planning'
    Invoke-Element (Wait-Name 'Open Personal Notes actions' $types::Button)
    Invoke-Element (Wait-Name 'Hide notebook' $types::MenuItem)
    Wait-Name 'Show Personal Notes' $types::Button | Out-Null
    Wait-Line 'Planning' | Out-Null
    Assert (-not (Find-Id 'FilterLabel')) 'hiding the last selection clears narrowing'
    Invoke-Element (Wait-Name 'Show notes from: Work' $types::Button)
    Wait-Id 'FilterLabel' | Out-Null
    Invoke-Element (Wait-Name 'All notebooks' $types::Button)
    Wait-For 'all still excludes hidden notebooks' { -not (Find-Id 'FilterLabel') -and (Find-Name 'Show Personal Notes') } | Out-Null
    Wait-NoLine 'Lisbon in December'
    Invoke-Element (Wait-Name 'Show notes from: Personal Notes' $types::Button)
    Wait-Name 'Hide Personal Notes' $types::Button | Out-Null
    Wait-Line 'Lisbon in December' | Out-Null
    Set-Text 'SearchBox' 'planning'
    Wait-Name 'No matching notes' | Out-Null
    Invoke-Element (Wait-Name 'Show all notebooks' $types::Button)
    Wait-Line 'Planning' | Out-Null
    Assert ((Get-Text 'SearchBox') -eq 'planning') 'clearing selection keeps search'
    Set-Text 'SearchBox' ''
    Invoke-Element (Wait-Name 'Show notes from: Work' $types::Button)
    Wait-Id 'FilterLabel' | Out-Null
    Invoke-Element (Wait-Name 'Show notes from: Work' $types::Button)
    Wait-Line 'Lisbon in December' | Out-Null
    Invoke-Element (Wait-Name 'Show notes from: Work' $types::Button)
    Wait-NoLine 'Lisbon in December'
    Open-Section 'Tasks'
    Open-Section 'Notes'
    Wait-Line 'Lisbon in December' | Out-Null
    Assert (-not (Find-Id 'FilterLabel')) 'selection ended with the visit'
}

Check 'a wide preview survives narrowing until its notebook is hidden' {
    Open-Section 'Notes'
    Open-Line 'Planning' 'NoteBody'
    Invoke-Element (Wait-Name 'Show notes from: Personal Notes' $types::Button)
    Wait-NoLine 'Planning'
    Wait-Line 'Lisbon in December' | Out-Null
    Assert ((Wait-Id 'NoteBody').Current.Name.Contains('Agenda')) 'narrowing keeps the open note'
    Hide-List 'Work'
    Wait-For 'hidden notebook preview closed' { -not (Find-Id 'NoteBody') } | Out-Null
}

Check 'deleting the selected notebook restores the visible list' {
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Name 'New notebook' $types::Button)
    Set-Text 'ListName' 'Spare'
    Invoke-Element (Wait-Name 'Create' $types::Button)
    Invoke-Element (Wait-Name 'Show notes from: Spare' $types::Button)
    Wait-Name 'No notes in Spare' | Out-Null
    Invoke-Element (Wait-Name 'Open Spare actions' $types::Button)
    Invoke-Element (Wait-Name 'Delete notebook' $types::MenuItem)
    Invoke-Element (Wait-Name 'Delete notebook' $types::Button)
    Wait-Line 'Planning' | Out-Null
    Assert (-not (Find-Id 'FilterLabel')) 'deleted selection removed'
}

Check 'a resized reader and draft survive a notebook refresh outside the selection' {
    Open-Section 'Notes'
    Open-Line 'Planning' 'NoteBody'
    Invoke-Element (Wait-Name 'Show notes from: Personal Notes' $types::Button)
    Wait-NoLine 'Planning'
    Wait-Line 'Lisbon in December' | Out-Null
    (Get-Frame).SetWindowVisualState([Windows.Automation.WindowVisualState]::Normal)
    Wait-For 'restored window' { (Get-Frame).Current.WindowVisualState -eq 'Normal' } | Out-Null
    [Native]::Resize($handle, 880, 660) | Out-Null
    Wait-For 'only the reader remains' { (Find-Id 'NoteBody') -and -not (Find-Id 'SearchBox') } | Out-Null
    Invoke-Element (Wait-Name 'New notebook' $types::Button)
    Set-Text 'ListName' 'Spare'
    Invoke-Element (Wait-Name 'Create' $types::Button)
    Wait-Name 'Open Spare actions' $types::Button | Out-Null
    Assert ((Wait-Id 'NoteBody').Current.Name.Contains('Agenda')) 'refresh kept the open reader'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Set-Text 'BodyBox' 'Draft across resize'
    Maximize-Window
    Wait-Line 'Lisbon in December' | Out-Null
    Wait-NoLine 'Planning'
    Assert ((Get-Text 'BodyBox') -eq 'Draft across resize') 'same draft beside the filtered list'
    (Wait-Id 'BodyBox').SetFocus()
    Send '^s'
    Wait-Closed
    Wait-For 'saved text in the reader' { (Find-Id 'NoteBody').Current.Name -eq 'Draft across resize' } | Out-Null
}

Check 'filtering flushes a new note to the selected notebook' {
    Open-Section 'Notes'
    Invoke-Element (Wait-Name 'Show notes from: Work' $types::Button)
    Wait-Id 'FilterLabel' | Out-Null
    Invoke-Element (Wait-Id 'NewButton')
    Assert ((Get-Choice 'Notebook') -eq 'Work') 'new note follows selection'
    Set-Text 'TitleBox' 'Filter draft'
    Set-Text 'BodyBox' 'Last words'
    Invoke-Element (Wait-Name 'Show notes from: Personal Notes' $types::Button)
    Wait-Closed
    Wait-Line 'Lisbon in December' | Out-Null
    Wait-NoLine 'Filter draft'
    Invoke-Element (Wait-Name 'All notebooks' $types::Button)
    Assert ((Wait-Line 'Filter draft, Work').Current.Name.EndsWith(', Last words')) 'flushed before filtering'
}

Check 'new note from a hidden sidebar notebook' {
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Name 'Hide Work' $types::Button)
    Wait-Name 'Show Work' $types::Button | Out-Null
    Invoke-Element (Wait-Name 'Show notes from: Personal Notes' $types::Button)
    Set-Text 'SearchBox' 'Lisbon'
    Invoke-Element (Wait-Name 'New note in Work' $types::Button)
    Wait-Id 'TitleBox' | Out-Null
    Assert ((Get-Choice 'Notebook') -eq 'Work') 'sidebar targets Work'
    Set-Text 'TitleBox' 'From the sidebar'
    Send '{ESC}'
    Wait-Closed
    Wait-Name 'Hide Work' $types::Button | Out-Null
    Wait-Line 'From the sidebar, Work' | Out-Null
    Assert ((Get-Text 'SearchBox') -eq '') 'create clears search'
    Assert ((Wait-Id 'FilterLabel').Current.Name -eq 'Personal Notes, Work') 'creation expands selection'
    Wait-Line 'Planning' | Out-Null
}

Check 'new note notebook choice and actions keep keyboard focus' {
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Id 'ChooseBook')
    Wait-For 'notebook search focused' { (Find-Id 'BookSearch').Current.HasKeyboardFocus } | Out-Null
    Send 'zzzzz'
    Wait-Name 'No matching notebooks' | Out-Null
    Send '^awork'
    Wait-For 'filtered notebooks' { -not (Find-Name 'No matching notebooks') } | Out-Null
    Send '{ENTER}'
    Set-Text 'TitleBox' 'Notebook choice'
    Set-Text 'BodyBox' 'From the split button'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Assert ((Wait-Line 'Notebook choice').Current.Name.Contains('Work')) 'created in the selected notebook'
    Open-Line 'Planning' 'NoteBody'
    Invoke-Element (Wait-Id 'ChooseBook')
    Wait-For 'preview notebook search' { (Find-Id 'BookSearch').Current.HasKeyboardFocus } | Out-Null
    Send '{ESC}'
    Wait-For 'chooser returned focus' { (Find-Id 'ChooseBook').Current.HasKeyboardFocus } | Out-Null
    Assert ((Wait-Id 'NoteBody').Current.Name.Contains('Agenda')) 'Escape preserved preview'
    Assert (-not (Find-Id 'LinkContacts')) 'no real contact picker in demo'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Set-Text 'BodyBox' 'Still editing'
    Invoke-Element (Wait-Id 'ChooseBook')
    Wait-For 'editor notebook search' { (Find-Id 'BookSearch').Current.HasKeyboardFocus } | Out-Null
    Send '{ESC}'
    Wait-For 'chooser returned focus to split button' { (Find-Id 'ChooseBook').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Text 'BodyBox') -eq 'Still editing') 'Escape preserved the draft'
    Wait-Name 'Saved' | Out-Null
    (Wait-Id 'DeleteButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Delete note' $types::MenuItem | Out-Null
    Assert (-not (Find-Name 'Link contacts…' $types::MenuItem)) 'no link writes in demo'
    Send '{END}'
    Wait-For 'last action' { (Find-Name 'Delete note' $types::MenuItem).Current.HasKeyboardFocus } | Out-Null
    Send '{ESC}'
    Wait-For 'actions button refocused' { (Find-Id 'DeleteButton').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Planning') 'escape dismissed only the menu'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Save' $types::MenuItem)
    Wait-Closed
}

Check 'only a confirmed move changes a saved note notebook' {
    Open-Section 'Notes'
    Invoke-Element (Wait-Name 'Show notes from: Work' $types::Button)
    Set-Text 'SearchBox' 'Planning'
    Open-Line 'Planning' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Select-NoteDestination 'Personal Notes'
    (Wait-Id 'CollectionBox').SetFocus()
    Send '{TAB}'
    Assert ((Wait-Line 'Planning').Current.Name.StartsWith('Planning, Work, ')) 'tabbing does not move'
    Select-NoteDestination 'Work'
    Wait-For 'original clears Move' { -not (Find-Id 'MoveNoteButton') } | Out-Null
    Select-NoteDestination 'Personal Notes'
    Set-Text 'BodyBox' 'Edited in Work'
    Wait-Name 'Saved' | Out-Null
    Wait-For 'autosave still in Work' {
        Get-Lines 'Planning, Work' | Where-Object { $_.Current.Name.EndsWith(', Edited in Work') }
    } | Out-Null
    (Wait-Id 'MoveNoteButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Move note' $types::Button | Out-Null
    Save-Screenshot 'notes-move'
    Send '{ESC}'
    Wait-For 'cancel keeps move focus' { (Find-Id 'MoveNoteButton').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Text 'BodyBox') -eq 'Edited in Work') 'cancel keeps text'
    Assert ((Wait-Line 'Planning').Current.Name.StartsWith('Planning, Work, ')) 'cancel keeps the original'
    Set-Text 'BodyBox' '## Last change'
    Invoke-Element (Wait-Id 'MoveNoteButton')
    Invoke-Element (Wait-Name 'Move note' $types::Button)
    Wait-Closed
    Wait-For 'destination preview' { (Find-Id 'PreviewBook').Current.Name -eq 'Personal Notes' } | Out-Null
    Assert ((Wait-Id 'NoteBody').Current.Name.Contains('Last change')) 'flushed before moving'
    Assert (@(Get-Lines 'Planning').Count -eq 1) 'only one copy'
    Assert ((Get-Text 'SearchBox') -eq '') 'move clears search'
    Assert ((Wait-Id 'FilterLabel').Current.Name -eq 'Personal Notes, Work') 'destination joins selection'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Assert ((Get-Text 'BodyBox') -eq '## Last change') 'destination read before editing'
    Send '{ESC}'
    Wait-Closed
    Wait-For 'closing the editor restores the moved note' {
        (Find-Id 'PreviewBook').Current.Name -eq 'Personal Notes' -and
            (Find-Id 'NoteBody').Current.Name.Contains('Last change')
    } | Out-Null
}

Check 'an expired session keeps the reader open and other local notes readable' {
    New-Event 'ended later'
    Wait-Closed
    Open-Section 'Notes'
    Open-Line 'Planning' 'NoteBody'
    Wait-Name 'Your session ended. Sign in to sync and make changes.' | Out-Null
    Assert ((Wait-Id 'NoteBody').Current.Name.Contains('Agenda')) 'the open preview survived expiry'
    Assert (-not (Find-Id 'EditButton')) 'no editing after expiry'
    Invoke-Element (Wait-Name 'Close note preview' $types::Button)
    Open-Line 'Lisbon in December' 'NoteBody'
    Assert ((Wait-Id 'Cell1_1').Current.Name -eq 'Castle') 'a new local preview renders after expiry'
    Invoke-Element (Wait-Id 'SignInButton')
    Invoke-Element (Wait-Id 'CancelButton')
    Assert ((Wait-Id 'Cell1_1').Current.Name -eq 'Castle') 'cancel returns to the same reader'
}

Check 'an expired session keeps an unsaved Markdown preview and its source' {
    Open-Section 'Notes'
    Open-Line 'Planning' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Set-Text 'BodyBox' '## Local draft'
    Set-Text 'TitleBox' 'ended'
    Toggle-Element (Wait-Id 'PreviewButton')
    Wait-Name 'Your session ended. Sign in to save.' | Out-Null
    Assert ((Wait-Id 'FormattedText').Current.Name -eq 'Local draft') 'preview still open after failed autosave'
    Invoke-Element (Wait-Id 'SignInButton')
    Invoke-Element (Wait-Id 'CancelButton')
    Assert ((Wait-Id 'FormattedText').Current.Name -eq 'Local draft') 'cancel restores the draft preview'
    Toggle-Element (Wait-Id 'PreviewButton')
    Assert ((Get-Text 'BodyBox') -ceq '## Local draft') 'original draft retained'
    Toggle-Element (Wait-Id 'PreviewButton')
    Assert ((Wait-Id 'FormattedText').Current.Name -eq 'Local draft') 'preview can be reopened while expired'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
    Assert ((Wait-Id 'NoteBody').Current.Name.Contains('Agenda')) 'discard returns to the stored note'
}

Check 'native Markdown tables, read-only tasks and safe editor preview' {
    Open-Section 'Notes'
    Open-Line 'Lisbon in December' 'NoteBody'
    Assert ((Wait-Id 'Cell0_0').Current.Name -eq 'Day') 'table header'
    Assert ((Wait-Id 'Cell1_1').Current.Name -eq 'Castle') 'table body'
    Assert ((Wait-Id 'Cell2_1').Current.Name -eq 'Palace') 'second row'
    foreach ($name in 'Checked', 'Not checked') {
        $taskBox = Wait-Name $name $types::CheckBox
        Assert (-not $taskBox.Current.IsEnabled -and -not $taskBox.Current.IsKeyboardFocusable) 'tasks are read-only'
        $state = (Get-Pattern $taskBox ([Windows.Automation.TogglePattern]::Pattern)).Current.ToggleState
        $expected = if ($name -eq 'Checked') { 'On' } else { 'Off' }
        Assert ($state -eq $expected) "task state exposed to screen readers ($name)"
    }
    Invoke-Element (Wait-Name 'Close note preview' $types::Button)
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Preview checks'
    $nl = [Environment]::NewLine
    Set-Text 'BodyBox' ('<div>**literal**</div>' + $nl + $nl + '[blocked](file:///invalid) [safe](https://example.invalid/path) ![tiny](https://images.invalid/private)')
    $source = Get-Text 'BodyBox'
    (Wait-Id 'PreviewButton').SetFocus()
    Send ' '
    $preview = (Wait-Id 'FormattedText').Current.Name
    Assert (Test-On 'PreviewButton') 'Space activates Preview'
    Assert ($preview.Contains('<div>**literal**</div>') -and $preview.Contains('blocked safe Image not shown: tiny')) 'HTML and image alt'
    Assert (-not $preview.Contains('images.invalid')) 'no image address'
    Assert (-not (Find-Name 'blocked' $types::Hyperlink)) 'local link is inert'
    Wait-Name 'safe' $types::Hyperlink | Out-Null
    Toggle-Element (Wait-Id 'PreviewButton')
    Assert ((Get-Text 'BodyBox') -ceq $source) 'preview preserves all source markup'

    $table = ('|head' * 100) + $nl + ('|---' * 100) + $nl + (('|body|' + $nl) * 99)
    Set-Text 'BodyBox' $table
    Toggle-Element (Wait-Id 'PreviewButton')
    Wait-Id 'Cell1_0' | Out-Null
    (Wait-Name 'Next preview page' $types::Button).SetFocus()
    Send '{ENTER}'
    Wait-For 'page advanced' { -not (Find-Id 'Cell1_0') -and (Find-Id 'Cell0_0') } | Out-Null
    $second = (Wait-Id 'PageNumber').Current.Name
    Send '{ENTER}'
    Wait-For 'page advanced again' { (Find-Id 'PageNumber').Current.Name -ne $second } | Out-Null
    (Wait-Name 'Previous preview page' $types::Button).SetFocus()
    Send '{ENTER}'
    Wait-For 'previous retains focus' {
        (Find-Id 'PageNumber').Current.Name -eq $second -and (Find-Id 'Previous').Current.HasKeyboardFocus
    } | Out-Null
    Send '{ENTER}'
    Wait-Id 'Cell1_0' | Out-Null
    Assert ((Wait-Name 'Next preview page' $types::Button).Current.HasKeyboardFocus) 'focus transfers at the first page'
    Toggle-Element (Wait-Id 'PreviewButton')
    Set-Text 'BodyBox' ($table + '|extra|')
    Toggle-Element (Wait-Id 'PreviewButton')
    Wait-Id 'PlainNotice' | Out-Null
    Assert ((Wait-Id 'FormattedText').Current.Name.StartsWith('|head')) 'over-limit table shows source'
    Assert (-not (Find-Id 'Cell1_0')) 'no stale table'
    Send '{ESC}'
    Wait-Closed
}

Check 'create, edit and delete a Markdown note' {
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    (Wait-Id 'NewButton').SetFocus()
    Send '^n'
    Assert (-not (Find-Id 'MoveNoteButton')) 'no move on an unsaved note'
    Set-Text 'TitleBox' 'Train tickets'
    Set-Text 'BodyBox' '![badge](https://example.invalid/image)'
    Toggle-Element (Wait-Id 'PreviewButton')
    Assert ((Wait-Id 'FormattedText').Current.Name -eq 'Image not shown: badge') 'no external images'
    Toggle-Element (Wait-Id 'PreviewButton')
    Assert ((Get-Text 'BodyBox') -eq '![badge](https://example.invalid/image)') 'preview preserves source'
    Set-Text 'BodyBox' '## Tickets'
    Send '^s'
    Wait-Closed
    Open-Line 'Train tickets' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Assert ((Get-Text 'BodyBox') -eq '## Tickets') 'the Markdown source'
    Set-Text 'TitleBox' 'refused'
    Set-Text 'BodyBox' '## Keep this'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'The change was not saved.' | Out-Null
    Assert ((Get-Text 'BodyBox') -eq '## Keep this') 'a refused edit keeps the draft'
    Set-Text 'TitleBox' 'Return tickets'
    Save-Screenshot 'note-edit'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-Line 'Return tickets' | Out-Null
    Wait-For 'updated note preview' { (Find-Id 'NoteBody').Current.Name -eq 'Keep this' } | Out-Null
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete note' $types::MenuItem)
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'actions focused on cancel' { (Find-Id 'DeleteButton').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Text 'BodyBox') -eq '## Keep this') 'cancel keeps the editor'
    Set-Text 'BodyBox' '## Keep this too'
    Invoke-Element (Wait-Id 'DeleteButton')
    Wait-Name 'Delete note' $types::MenuItem | Out-Null
    Start-Sleep -Milliseconds 1800 # Autosave advances the revision while the menu is open.
    Invoke-Element (Wait-Name 'Delete note' $types::MenuItem)
    Wait-Name 'Delete note' $types::Button | Out-Null
    Send '{ESC}'
    Wait-For 'delete dialog closed' { -not (Find-Name 'Cancel' $types::Button) } | Out-Null
    Wait-For 'delete cancel returns focus to actions' { (Find-Id 'DeleteButton').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Text 'BodyBox') -eq '## Keep this too') 'cancel keeps the editor'
    Wait-Name 'Saved' | Out-Null
    Set-Text 'BodyBox' '## Delete after saving'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete note' $types::MenuItem)
    Wait-Name 'Delete note' $types::Button | Out-Null
    Start-Sleep -Milliseconds 1800 # Autosave can also complete inside confirmation.
    Invoke-Element (Wait-Name 'Delete note' $types::Button)
    Wait-Closed
    Wait-NoLine 'Return tickets'
}

Check 'the first autosave keeps a later search and sidebar rows survive a deferred refresh' {
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Saved during search'
    Set-Text 'SearchBox' 'Lisbon'
    Wait-Name 'Saved' | Out-Null
    Assert ((Get-Text 'SearchBox') -eq 'Lisbon') 'first save preserved the newer search'
    Wait-NoLine 'Saved during search'
    Set-Text 'SearchBox' ''
    Wait-Line 'Saved during search' | Out-Null
    Invoke-Element (Wait-Name 'New notebook' $types::Button)
    Wait-Id 'ListName' | Out-Null
    Set-Text 'BodyBox' 'New excerpt'
    Wait-For 'note list refreshed with the notebook form open' {
        Get-Lines 'Saved during search' | Where-Object { $_.Current.Name.EndsWith(', New excerpt') }
    } | Out-Null
    Invoke-Element (Wait-Name 'Show notes from: Work' $types::Button)
    Wait-Closed
    Assert ((Wait-Id 'FilterLabel').Current.Name -eq 'Work') 'matched the refreshed notebook by ID'
    Hide-List 'Work'
    Wait-NoLine 'Planning'
    Wait-Line 'Lisbon in December' | Out-Null
    (Wait-Id 'ListName').SetFocus()
    Send '{ESC}'
}

Check 'confirmation restores the notebook picker without reopening an edited note' {
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'unconfirmed'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Open-Line 'unconfirmed' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Assert (-not (Wait-Id 'CollectionBox').Current.IsEnabled) 'no move while waiting for confirmation'
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Select-NoteDestination 'Work'
    (Wait-Id 'MoveNoteButton').SetFocus()
    Assert ((Get-Text 'TitleBox') -eq 'unconfirmed') 'the same editor is open'
    Send '{ESC}'
    Wait-Closed
}

Check 'autosave keeps editing the same note and Escape flushes the last change' {
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Train timetable'
    Set-Text 'BodyBox' 'First'
    Wait-Name 'Saved' | Out-Null
    Set-Text 'BodyBox' 'Last train'
    Send '{ESC}'
    Wait-Closed
    Wait-Line 'Train timetable' | Out-Null
    Assert (@(Get-Lines 'Train timetable').Count -eq 1) 'one note across saves'
    Open-Line 'Train timetable' 'NoteBody'
    Assert ((Wait-Id 'NoteBody').Current.Name -eq 'Last train') 'final typing flushed before leaving'
}

Check 'a conflicting autosave can only create an explicit copy' {
    Open-Section 'Notes'
    Open-Line 'Planning' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Set-Text 'TitleBox' 'conflict'
    Set-Text 'BodyBox' 'Keep these words'
    Wait-Name 'Save as a copy' $types::Button | Out-Null
    Assert (-not (Find-Id 'DeleteButton')) 'no deletion against another revision'
    Assert (-not (Find-Id 'MoveNoteButton')) 'no move of a conflict copy'
    Invoke-Element (Wait-Name 'Show notes from: Personal Notes' $types::Button)
    Assert (((Get-Text 'BodyBox') -eq 'Keep these words') -and -not (Find-Id 'FilterLabel')) 'failed flush keeps draft and selection'
    Set-Text 'TitleBox' 'Planning (conflicted copy)'
    Start-Sleep -Milliseconds 1800
    Invoke-Element (Wait-Name 'Save as a copy' $types::Button)
    Wait-Closed
    Wait-Line 'Changed elsewhere' | Out-Null
    Assert ((Wait-Line 'Planning (conflicted copy)').Current.Name.Contains('Keep these words')) 'suffix added only once'
}

Check 'recover a queued note and protect newer typing' {
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'unconfirmed conflict'
    Set-Text 'BodyBox' 'Original draft'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Invoke-Element (Wait-Name 'Open' $types::Button)
    Assert ((Get-Text 'BodyBox') -eq 'Original draft') 'the kept note'
    Assert (-not (Find-Id 'MoveNoteButton')) 'no move of a kept note'
    Set-Text 'BodyBox' 'Later draft'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Keep editing' $types::Button)
    Assert ((Get-Text 'BodyBox') -eq 'Later draft') 'the new text is protected'
    Set-Text 'TitleBox' 'Recovered'
    Invoke-Element (Wait-Name 'Save as a copy' $types::Button)
    Wait-Closed
    Assert ((Wait-Line 'Recovered (conflicted copy)').Current.Name.Contains('Later draft')) 'the replacement saves the latest text'
}

Check 'contact selection and navigation protect the open draft' {
    Open-Section 'Contacts'
    Wait-Name 'Select a contact' | Out-Null
    Open-Line 'Ada Lovelace' 'DetailsButton'
    Wait-Name 'Edit' $types::Button | Out-Null
    Assert (-not (Find-Id 'GivenBox')) 'details before editing'
    Assert ((Wait-Line 'Ada Lovelace').Current.Name.EndsWith(', selected')) 'selected contact announced'
    Wait-Name 'Favorite: Yes' | Out-Null
    Invoke-Element (Wait-Name 'Remove Ada Lovelace from favorites' $types::Button)
    Wait-For 'updated preview without closing' { (Find-Id 'ContactDisplayName').Current.Name -eq 'Ada Lovelace' -and
        -not (Find-Name 'Favorite: Yes') } | Out-Null
    Invoke-Element (Wait-Name 'Add Ada Lovelace to favorites' $types::Button)
    Wait-Name 'Favorite: Yes' | Out-Null
    (Wait-Line 'Choir').SetFocus()
    Send '{ENTER}'
    Wait-For 'another contact selected' { (Find-Id 'ContactDisplayName').Current.Name -eq 'Choir' } | Out-Null
    (Wait-Id 'DetailsButton').SetFocus()
    Send '{ENTER}'
    Set-Text 'MiddleBox' 'Draft'
    # The warning InfoBar also exposes CloseButton. Keep the editor's button
    # before opening the warning and use it while both are on screen.
    $closeDraft = Wait-Id 'CloseButton'
    (Wait-Line 'Ada Lovelace').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Save or close this contact before leaving it.' | Out-Null
    Choose-Page 'Calendar'
    Assert ((Get-Text 'MiddleBox') -eq 'Draft') 'switching row or section cannot replace unsaved changes'
    Invoke-Element $closeDraft
    Wait-Name 'Discard changes?' | Out-Null
    Invoke-Element (Wait-Name 'Keep editing' $types::Button)
    Wait-For 'discard question closes' { -not (Find-Name 'Keep editing') } | Out-Null
    Assert ((Get-Text 'MiddleBox') -eq 'Draft') 'keep editing preserves the unsaved draft'
    Wait-Name 'Save or close this contact before leaving it.' | Out-Null
    Invoke-Element $closeDraft
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Name 'Select a contact' | Out-Null
    Assert (-not (Find-Name 'Save or close this contact before leaving it.')) 'discard clears the warning'
    Open-Line 'Ada Lovelace' 'DetailsButton'
    Choose-Page 'Calendar'
    Wait-Event 'Stand-up' | Out-Null
    Assert (-not (Find-Id 'DetailsButton')) 'clean preview released on navigation'
}

Check 'a favorite change refreshes open fields before saving a contact' {
    Open-Section 'Contacts'
    Open-Line 'Ada Lovelace' 'GivenBox'
    Assert (Test-On 'FavoriteBox') 'Ada starts as a favorite'
    Invoke-Element (Wait-Name 'Remove Ada Lovelace from favorites' $types::Button)
    Wait-For 'open fields show the saved star' {
        (Find-Id 'MiddleBox').Current.IsEnabled -and -not (Test-On 'FavoriteBox')
    } | Out-Null
    Set-Text 'MiddleBox' 'First edit'
    Invoke-Element (Wait-Name 'Add Ada Lovelace to favorites' $types::Button)
    Wait-Name 'Save or close this contact before leaving it.' | Out-Null
    Assert ((Get-Text 'MiddleBox') -eq 'First edit' -and -not (Test-On 'FavoriteBox')) 'dirty fields resist a second star'
    Save-Editor
    Open-Line 'Ada Lovelace' 'DetailsButton'
    Wait-Name 'Middle name: First edit' | Out-Null
    Assert (-not (Find-Name 'Favorite: Yes')) 'unstar and first edit saved together'

    # Take the first available Edit action without waiting for the preview or list to update.
    Invoke-Element (Wait-Name 'Add Ada Lovelace to favorites' $types::Button)
    Invoke-Element (Wait-For 'Edit available after the star' {
        $edit = Find-Id 'DetailsButton'
        if ($edit.Current.IsEnabled) { $edit }
    })
    Wait-Id 'MiddleBox' | Out-Null
    Assert (Test-On 'FavoriteBox') 'immediate Edit uses the new favorite state'
    Set-Text 'MiddleBox' 'Second edit'
    Save-Editor
    Open-Line 'Ada Lovelace' 'GivenBox'
    Assert ((Get-Text 'MiddleBox') -eq 'Second edit' -and (Test-On 'FavoriteBox')) 'immediate Edit saved against the new revision'
}

Check 'the contact list' {
    Open-Section 'Contacts'
    foreach ($name in 'Ada Lovelace', 'Zoë Müller', 'Beispiel Sanitär GmbH', 'Choir', 'Front Desk') { Wait-Line $name | Out-Null }
    Save-Screenshot 'contacts'
    Send '^f'
    Send 'lovel'
    Wait-NoLine 'Choir'
    Wait-Line 'Ada Lovelace' | Out-Null
    Send '^a{DEL}'
    Wait-Line 'Choir' | Out-Null
    Invoke-Element (Wait-Name 'Remove Ada Lovelace from favorites' $types::Button)
    Invoke-Element (Wait-Name 'Add Ada Lovelace to favorites' $types::Button)
    Wait-Name 'Remove Ada Lovelace from favorites' $types::Button | Out-Null
    Assert (-not (Wait-Name 'Add Old Card to favorites' $types::Button).Current.IsEnabled) 'no changes to a card that cannot be changed'
    Open-Line 'Old Card' 'GivenBox'
    Wait-Name 'Contact (read-only)' | Out-Null
    Assert (!(Find-Id 'PhotoButton') -and !(Find-Id 'MoreButton') -and !(Find-Id 'SaveButton')) 'old card stays read-only'
}

function Get-ContactValues([string] $Name) {
    Search ([Windows.Automation.PropertyCondition]::new($auto::NameProperty, $Name)) |
        Where-Object { $_.Current.ControlType -eq $types::Edit } |
        ForEach-Object { Get-Pattern $_ ([Windows.Automation.ValuePattern]::Pattern) }
}

function Add-ContactField([string] $Name, [string] $Value) {
    (Wait-Id 'MoreButton').SetFocus()
    Send '{ENTER}'
    Invoke-Element (Wait-Name $Name $types::MenuItem)
    Wait-For "$Name ready to type" { $auto::FocusedElement.Current.Name -eq $Name -and
        $auto::FocusedElement.Current.ControlType -eq $types::Edit } | Out-Null
    (Get-FocusedField).SetValue($Value)
}

Check 'group member edits keep the other rows and a new group appears as a group' {
    Open-Section 'Contacts'
    Open-Line 'Choir' 'GivenBox'
    Assert (@(Get-ContactValues 'Contact kind')[0].Current.Value -eq 'group') 'Choir starts as a group'
    (Wait-Id 'MoreButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Nickname' $types::MenuItem | Out-Null
    Assert (!(Find-Name 'Contact kind' $types::MenuItem)) 'only one kind'
    Send '{ESC}'
    Wait-For 'Escape closes only the field menu' { (Find-Id 'MoreButton').Current.HasKeyboardFocus } | Out-Null
    Send '{ENTER}'
    Wait-Name 'Nickname' $types::MenuItem | Out-Null
    Send '{END}'
    Wait-For 'last field reached by keyboard' {
        $auto::FocusedElement.Current.Name -eq 'Mailing label' -and !$auto::FocusedElement.Current.IsOffscreen
    } | Out-Null
    Send '{HOME}{ENTER}'
    Wait-For 'first field ready' { $auto::FocusedElement.Current.Name -eq 'Nickname' -and
        $auto::FocusedElement.Current.ControlType -eq $types::Edit } | Out-Null
    (Get-FocusedField).SetValue('Singers')
    Add-ContactField 'Group member' 'mailto:first@example.test'
    Add-ContactField 'Group member' 'mailto:second@example.test'
    Save-Editor
    Open-Line 'Choir' 'GivenBox'
    $members = @(Get-ContactValues 'Group member')
    Assert ($members.Count -eq 2 -and $members[0].Current.Value -eq 'mailto:first@example.test' -and
        $members[1].Current.Value -eq 'mailto:second@example.test') 'both saved members'
    $members[1].SetValue('mailto:third@example.test')
    Invoke-Element (Wait-Name 'Remove Group member' $types::Button)
    Wait-For 'focus after removing the first member' { (Find-Id 'MoreButton').Current.HasKeyboardFocus } | Out-Null
    Save-Editor
    Open-Line 'Choir' 'GivenBox'
    $members = @(Get-ContactValues 'Group member')
    Assert ($members.Count -eq 1 -and $members[0].Current.Value -eq 'mailto:third@example.test') 'edited member survived removal'
    Invoke-Element (Wait-Id 'DetailsButton')
    foreach ($line in 'Contact kind: group', 'Nickname: Singers', 'Group member: mailto:third@example.test') {
        Wait-Name $line | Out-Null
    }
    Send '{ESC}'
    Wait-For 'no draft prompt after preview' { !(Find-Id 'SaveButton') } | Out-Null
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'CompanyBox' 'Book club'
    Add-ContactField 'Contact kind' 'group'
    Add-ContactField 'Group member' 'mailto:reader@example.test'
    Save-Editor
    Assert ((Wait-Line 'Book club').Current.Name -match '^Book club, group(,|$)') 'new group announced'
    Open-Line 'Book club' 'GivenBox'
    Assert (@(Get-ContactValues 'Group member')[0].Current.Value -eq 'mailto:reader@example.test') 'new group member saved'
}

Check 'labels and social profile validation protect the draft' {
    Open-Section 'Contacts'
    Open-Line 'Ada Lovelace' 'GivenBox'
    Add-ContactField 'Website' 'https://example.test/work'
    $websiteLabel = Get-Pattern (Wait-Name 'Website label' $types::ComboBox) ([Windows.Automation.ExpandCollapsePattern]::Pattern)
    $websiteLabel.Expand()
    (Get-Pattern (Wait-Name 'Work' $types::ListItem) ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    $websiteLabel.Collapse()
    Wait-For 'website label' { (Get-Choice 'Website label') -eq 'Work' } | Out-Null
    (Wait-Id 'MoreButton').SetFocus()
    Send '{ENTER}'
    Invoke-Element (Wait-Name 'Social profile' $types::MenuItem)
    Wait-For 'network first' { $auto::FocusedElement.Current.Name -eq 'Social network' -and
        $auto::FocusedElement.Current.ControlType -eq $types::Edit } | Out-Null
    @(Get-ContactValues 'Social profile')[0].SetValue('ada')
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Enter a profile URL or fill in the social network first to use a username.' | Out-Null
    @(Get-ContactValues 'Social network')[0].SetValue('Example')
    Save-Editor
    Open-Line 'Ada Lovelace' 'GivenBox'
    Invoke-Element (Wait-Id 'DetailsButton')
    Wait-Name 'Website (Work): https://example.test/work' | Out-Null
    Wait-Name 'Social profile (Example): ada' | Out-Null
    Invoke-Element (Wait-Id 'DetailsButton')
    (Wait-Name 'Website' $types::Edit).SetFocus()
    (Get-FocusedField).SetValue('')
    Invoke-Element (Wait-Id 'DetailsButton')
    Wait-Name 'Edit' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Enter a value for Website or remove the field.' | Out-Null
    Wait-Name 'Website' $types::Edit | Out-Null
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-For 'discarded only the unsaved value' { !(Find-Id 'SaveButton') } | Out-Null
    Open-Line 'Ada Lovelace' 'GivenBox'
    Assert (@(Get-ContactValues 'Website')[0].Current.Value -eq 'https://example.test/work') 'restored website'
}

Check 'structured contact fields survive preview, save and unrelated edits' {
    Open-Section 'Contacts'
    Open-Line 'Ada Lovelace' 'GivenBox'
    Set-Text 'MiddleBox' 'Augusta'
    foreach ($value in 'Research; Labs', 'Maps, West') {
        (Wait-Id 'AddDepartmentButton').SetFocus()
        Send '{ENTER}'
        Wait-For 'department focus' { $auto::FocusedElement.Current.Name -eq 'Department' } | Out-Null
        (Get-FocusedField).SetValue($value)
    }
    # Two distinct new addresses with only one component each.
    foreach ($part in 'PO box', 'Address line 2') {
        Invoke-Element (Wait-Id 'AddAddressButton')
        Wait-For 'new address' { $auto::FocusedElement.Current.Name -eq 'Street' } | Out-Null
        @(Get-ContactValues $part)[-1].SetValue("$part value")
    }
    (Wait-Id 'DetailsButton').SetFocus()
    Send '{ENTER}'
    foreach ($line in 'Middle name: Augusta', 'Department: Research; Labs', 'Department: Maps, West',
        'PO box: PO box value', 'Address line 2: Address line 2 value') {
        Wait-Name $line | Out-Null
    }
    Invoke-Element (Wait-Id 'DetailsButton')
    Assert ((Get-Text 'MiddleBox') -eq 'Augusta') 'preview kept the draft'
    Save-Editor
    Open-Line 'Ada Lovelace' 'GivenBox'
    Set-Text 'JobBox' 'Programmer'
    Save-Editor
    Open-Line 'Ada Lovelace' 'GivenBox'
    Assert ((Get-Text 'MiddleBox') -eq 'Augusta') 'middle name stored'
    $departments = @(Get-ContactValues 'Department')
    Assert ($departments.Count -eq 2 -and $departments[0].Current.Value -eq 'Research; Labs' -and
        $departments[1].Current.Value -eq 'Maps, West') 'ordered departments with literal punctuation'
    $boxes = @(Get-ContactValues 'PO box')
    $lines = @(Get-ContactValues 'Address line 2')
    Assert ($boxes.Count -eq 3 -and $lines.Count -eq 3 -and $boxes[1].Current.Value -eq 'PO box value' -and
        !$lines[1].Current.Value -and !$boxes[2].Current.Value -and $lines[2].Current.Value -eq 'Address line 2 value') 'separate addresses'
    Send '{ESC}'
    Wait-For 'unchanged arrays close without a prompt' { -not (Find-Id 'GivenBox') } | Out-Null
    Open-Line 'Ada Lovelace' 'GivenBox'
    Invoke-Element (Wait-Name 'Remove department' $types::Button)
    Wait-For 'one department' { @(Get-ContactValues 'Department').Count -eq 1 } | Out-Null
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-For 'discarded removal' { -not (Find-Id 'GivenBox') } | Out-Null
    Open-Line 'Front Desk' 'GivenBox'
    Assert ((Get-Pattern (Wait-Id 'MiddleBox') ([Windows.Automation.ValuePattern]::Pattern)).Current.IsReadOnly -and
        !(Find-Id 'AddDepartmentButton') -and !(Find-Id 'AddAddressButton') -and !(Find-Id 'MoreButton')) 'read-only fields stay protected'
}

Check 'changing a contact' {
    Open-Section 'Contacts'
    Open-Line 'Ada Lovelace' 'GivenBox'
    Save-Screenshot 'contact'
    Invoke-Element (Wait-Id 'AddPhoneButton')
    Wait-For 'the new number to have the focus' { $auto::FocusedElement.Current.Name -eq 'Phone number' } | Out-Null
    Send '{+}49 30 1234'
    Set-Text 'FamilyBox' 'King'
    Save-Editor
    # The name in the list follows.
    Open-Line 'Ada King' 'GivenBox'
    Wait-For 'three numbers' { @(Search ([Windows.Automation.PropertyCondition]::new($auto::NameProperty, 'Phone number'))).Count -eq 3 } | Out-Null
    # An empty new row is nothing to ask about.
    Invoke-Element (Wait-Id 'AddEmailButton')
    Wait-For 'the new email to have the focus' { $auto::FocusedElement.Current.Name -eq 'Email address' } | Out-Null
    Send 'ada@example.test'
    Wait-For 'the typed address' { (Get-FocusedField).Current.Value -eq 'ada@example.test' } | Out-Null
    (Get-FocusedField).SetValue('')
    Send '{ESC}'
    Wait-For 'the editor to close' { -not (Find-Id 'SaveButton') } | Out-Null

    # A kind of number and a birthday that this app does not know as such stay.
    Open-Line 'Zoë Müller' 'GivenBox'
    Assert ((Get-Choice 'Kind of phone') -eq 'Boat') 'the kind on the card'
    Assert ((Get-Pattern (Wait-Id 'NoYearBox') ([Windows.Automation.TogglePattern]::Pattern)).Current.ToggleState -eq 'On') 'no year'
    Set-Text 'JobBox' 'Captain'
    Save-Editor
    Open-Line 'Zoë Müller' 'GivenBox'
    Assert ((Get-Choice 'Kind of phone') -eq 'Boat') 'the kind on the card after saving'
    Assert ((Get-Text 'JobBox') -eq 'Captain') 'the new job'
    Send '{ESC}'
    Open-Line 'Dr. Grace Hopper' 'GivenBox'
    Assert ((Get-Text 'BornBox') -eq 'in winter') 'the words on the card'
    Invoke-Element (Wait-Name 'Remove birthday' $types::Button)
    Save-Editor
    Open-Line 'Dr. Grace Hopper' 'GivenBox'
    Assert (-not (Find-Id 'BornBox')) 'no birthday'
}

Check 'a new contact with a photo' {
    Open-Section 'Contacts'
    (Wait-Id 'NewButton').SetFocus()
    Send '^n'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Enter a given name, family name, or organization.' | Out-Null
    Set-Text 'CompanyBox' 'Lighthouse Ltd'
    # A picture that says it is far larger than any memory. The path has no `~`, which would be Enter.
    $file = Join-Path (Split-Path $ProcessList) 'huge-picture.bmp'
    $size = [BitConverter]::GetBytes(1000000)
    [IO.File]::WriteAllBytes($file, [byte[]]([Text.Encoding]::ASCII.GetBytes('BM') + @(154, 0, 0, 0, 0, 0, 0, 0, 54, 0, 0, 0) +
            @(40, 0, 0, 0) + $size + $size + @(1, 0, 32, 0) + @(0) * 124))
    Invoke-Element (Wait-Name 'Add photo' $types::Button)
    Wait-For 'the dialog for files' { Find-Id '1148' } | Out-Null # The box for the file name.
    Send "$file{ENTER}"
    Wait-Name 'This picture cannot be read.' | Out-Null
    Assert ((Get-Text 'CompanyBox') -eq 'Lighthouse Ltd') 'what was typed'

    $file = Join-Path (Split-Path $ProcessList) 'large-picture.png'
    $image = [Drawing.Bitmap]::new(2000, 1000)
    $graphics = [Drawing.Graphics]::FromImage($image)
    $graphics.Clear([Drawing.Color]::SeaGreen)
    $image.Save($file)
    $graphics.Dispose(); $image.Dispose()
    Invoke-Element (Wait-Name 'Add photo' $types::Button)
    Wait-For 'the dialog for files' { Find-Id '1148' } | Out-Null
    Send "$file{ENTER}"
    Wait-Name 'Change photo' $types::Button | Out-Null
    Save-Screenshot 'contact-new'
    Save-Editor
    Open-Line 'Lighthouse Ltd' 'CompanyBox'
    Wait-Name 'Change photo' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'RemovePhotoButton')
    Wait-Name 'Add photo' $types::Button | Out-Null
    Save-Editor
    Open-Line 'Lighthouse Ltd' 'CompanyBox'
    Wait-Name 'Add photo' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete contact' $types::MenuItem)
    Wait-NoLine 'Lighthouse Ltd'
}

function Open-Kept([string] $Note) { Invoke-Element (Get-NoteButton $Note 'WaitingButton' 'Open') }

Check 'every kind of change that was kept' {
    Switch-Account 'kept'
    Wait-Name 'Changes on this device could not be read.' | Out-Null
    Save-Screenshot 'kept'

    # Nobody knows what is in there, so it does not go without a question.
    $unreadable = 'Changes on this device could not be read.'
    Invoke-Element (Get-NoteButton $unreadable 'CloseButton' 'Close')
    Wait-Name 'Discard changes?' | Out-Null
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'the question to go' { -not (Find-Name 'Discard changes?') } | Out-Null
    Invoke-Element (Get-NoteButton $unreadable 'CloseButton' 'Close')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-For 'the note to go' { -not (Find-Name $unreadable) } | Out-Null

    Open-Section 'Contacts'
    Open-Line 'Choir' 'DetailsButton'
    Open-Kept "$(Quoted 'Ada Lovelace') was changed elsewhere. Your changes are not saved."
    Wait-Id 'GivenBox' | Out-Null
    Assert ((Find-Name 'Contacts' $types::RadioButton) -eq $null) 'the editor in place of the lists'
    Save-Screenshot 'contact-kept'
    Save-Editor
    Wait-Line 'Ada Lovelace' | Out-Null

    Open-Kept "$(Quoted 'Tax return') was not saved."
    Wait-Id 'PercentBox' | Out-Null
    Assert ((Get-Number 'PercentBox') -eq 80) 'the percentage that was typed'
    Wait-Name 'Resolve your pending changes before moving this task.' | Out-Null
    Assert (-not (Wait-Id 'CollectionBox').Current.IsEnabled) 'a kept task cannot move'
    Save-Editor
    Wait-Line 'Tax return' | Out-Null
    Show-End
    Wait-Line 'Buy flowers' | Out-Null
    Assert (@(Get-Lines 'Buy flowers')[0].Current.Name.EndsWith(', not confirmed')) 'the sign on a task that waits'

    # One of a series. Nobody else has changed its time.
    Open-Kept "$(Quoted 'Stand-up with Zoë') was changed elsewhere. Your changes are not saved."
    Wait-Name 'Your changes are not saved.' | Out-Null
    Assert (-not (Wait-Id 'CalendarOption1').Current.IsEnabled -and
        -not (Wait-Id 'CalendarOption2').Current.IsEnabled) 'no other calendar for an existing event'
    Assert ((Wait-Id 'CalendarOption2').Current.HelpText -eq 'Calendar cannot be changed for an existing event.') 'disabled calendar explains why'
    $reset = 'The schedule changed. Review the date, repeat and reminders before saving.'
    Assert (-not (Find-Name $reset)) 'the time as it was typed'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'This event' $types::Button)
    Wait-Closed

    Open-Kept "$(Quoted 'Planning and review') was changed elsewhere. Your changes are not saved."
    Assert ((Get-Text 'TitleBox') -eq 'Planning and review') 'the typed title'
    Wait-Name $reset | Out-Null
    Save-Screenshot 'event-kept'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Closed
    Open-Agenda
    Wait-Event 'Planning and review' | Out-Null
    Wait-For 'the notes of what was saved to go' {
        -not (Find-Name "$(Quoted 'Planning and review') was changed elsewhere. Your changes are not saved.")
    } | Out-Null

    # Its address book became read-only, so it moves to another one, with its photo.
    Open-Kept "$(Quoted 'Front Desk') was not saved. It is read-only now."
    Wait-Name 'Change photo' $types::Button | Out-Null
    Assert ((Get-Text 'JobBox') -eq 'Reception') 'the typed job title'
    Assert (-not (Find-Name 'This picture cannot be read.')) 'the picture'
    Assert ((Get-Choice 'Address book') -eq 'Personal') 'another address book'
    Save-Editor
    Hide-List 'Team'
    Open-Line 'Front Desk' 'JobBox'
    Wait-Name 'Change photo' $types::Button | Out-Null
    Assert ((Get-Text 'JobBox') -eq 'Reception') 'the saved job title'
    Send '{ESC}'
}

Check 'a read-only calendar cannot be changed' {
    Open-Agenda
    Open-Event 'Office closed'
    Assert (-not (Find-Id 'AddReminder')) 'no reminder edits in a read-only calendar'
    Assert (-not (Find-Id 'ConnectedHint')) 'ordinary shared events have no provider hint'
    Assert (-not (Find-Id 'SaveButton')) 'no save button'
    Assert (-not (Find-Id 'DeleteButton')) 'no delete button'
    $title = Get-Pattern (Wait-Id 'TitleBox') ([Windows.Automation.ValuePattern]::Pattern)
    Assert $title.Current.IsReadOnly 'a read-only title'
    Assert (-not (Wait-Id 'CollectionBox').Current.IsEnabled) 'the calendar is off'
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
    Wait-Closed

    $account = Wait-Id 'AccountButton'
    if (-not $account.Current.IsEnabled) { throw 'The account button is off' }
    (Get-Pattern $account ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
    Invoke-Element (Wait-Name 'Log out' $types::MenuItem)
    Invoke-Element (Wait-Name 'Log out' $types::Button)
    Wait-Name '1 change is not confirmed by the server.' | Out-Null
    Invoke-Element (Wait-Name 'Log out anyway' $types::Button)
    Wait-Id 'NameField' | Out-Null
    Assert (-not (Get-Events 'Stand-up')) 'no events after signing out'
    Save-Screenshot 'sign-in'

    # Keyboard only: name, password, Enter.
    Wait-For 'the name to have the focus' { $auto::FocusedElement.Current.AutomationId -eq 'NameField' } | Out-Null
    Send 'two-factor{TAB}wrong{TAB}'
    Wait-For 'password toggle focus' { $auto::FocusedElement.Current.AutomationId -eq 'RevealPassword' } | Out-Null
    Send ' '
    Wait-Name 'Hide password' | Out-Null
    Send '+{TAB}{ENTER}'
    Wait-Name 'Wrong name or password.' | Out-Null
    Wait-Name 'Show password' | Out-Null
    (Wait-Id 'PasswordField').SetFocus()
    Send '^asynthetic{ENTER}'
    Wait-Id 'CodeField' | Out-Null
    Save-Screenshot 'sign-in-code'
    Send '000000{ENTER}'
    Wait-Name 'Wrong code.' | Out-Null
    Set-Text 'CodeField' '123456'
    Invoke-Element (Wait-Id 'ConfirmButton')
    Wait-Event 'Stand-up' | Out-Null
    Choose-Page 'Settings'
    (Wait-Id 'SettingsSecurity').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Recovery codes left: 10' | Out-Null
    Assert ((Wait-Id 'TwoFactorMessage').Current.Name -eq 'On') 'the demo account reports two-factor protection'
    (Wait-Name 'Refresh two-factor status' $types::Button).SetFocus()
    Send ' '
    Wait-Name 'Recovery codes left: 10' | Out-Null
    Assert (-not (Find-Id 'ReplaceCodes') -and -not (Find-Id 'DisableTwoFactor')) 'demo protection is status only'
    Save-Screenshot 'settings-security-enabled'
    Choose-Page 'Calendar'
    Wait-Event 'Stand-up' | Out-Null
    Assert (-not (Find-Id 'RefreshTwoFactor')) 'security details leave with Settings'
}

Check 'signing in to an own server and recovering the same task' {
    Log-Out
    Set-Text 'NameField' 'someone'
    $advanced = Wait-Id 'AdvancedSettings'
    Assert ($advanced.Current.Name -eq 'Advanced Settings') 'the server disclosure'
    Assert (-not (Find-Id 'OwnServer') -and -not (Find-Id 'ServerField')) 'hosted sign-in by default'
    Assert (Test-On 'RememberBox') 'remember sign-in by default'
    $advanced.SetFocus()
    Send ' '
    Wait-For 'server address focus' { $auto::FocusedElement.Current.AutomationId -eq 'ServerField' } | Out-Null
    Assert ((Wait-Id 'ServerField').Current.Name -eq 'Own server URL') 'the destination field is named'
    Set-Text 'ServerField' 'http://sync.example.org'
    (Wait-Id 'PasswordField').SetFocus()
    Send 'synthetic{ENTER}'
    Wait-Name 'Check the address. It starts with https://.' | Out-Null
    Assert ((Get-Text 'ServerField') -eq 'http://sync.example.org') 'keep the rejected server visible'
    Wait-Name 'Log in to own server' $types::Button | Out-Null
    Set-Text 'ServerField' 'https://sync.example.org/Team'
    Invoke-Element (Wait-Id 'SignInButton')
    Wait-Event 'Stand-up' | Out-Null

    Open-Section 'Tasks'
    Open-Line 'Tax return' 'TitleBox'
    Set-Text 'TitleBox' 'ended'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Your session ended. Sign in to save.' | Out-Null
    # Undo the edit. The open task still belongs to this server.
    Set-Text 'TitleBox' 'Tax return'
    $guard = 'Use the same account and server to continue editing. Close the editor to switch accounts.'
    Invoke-Element (Wait-Name 'Sign in' $types::Button)
    Wait-Id 'OwnServer' | Out-Null
    Assert (-not (Find-Id 'AdvancedSettings')) 'keep the existing server selector for reauthentication'
    Assert (-not (Find-Name 'Sign up on your server')) 'no local registration during reauthentication'
    Set-Text 'ServerField' 'https://sync.example.org/team'
    Invoke-Element (Wait-Id 'SignInButton')
    Wait-Name $guard | Out-Null
    Invoke-Element (Wait-Id 'CancelButton')
    Assert ((Get-Text 'TitleBox') -eq 'Tax return') 'the unchanged task after cancel'

    Invoke-Element (Wait-Name 'Sign in' $types::Button)
    Toggle-Element (Wait-Id 'OwnServer')
    Invoke-Element (Wait-Id 'SignInButton')
    Wait-Name $guard | Out-Null
    Toggle-Element (Wait-Id 'OwnServer')
    Assert ((Get-Text 'ServerField') -ceq 'https://sync.example.org/Team') 'the original server path'
    (Wait-Id 'PasswordField').SetFocus()
    Send 'synthetic{ENTER}'
    Assert ((Get-Text 'TitleBox') -eq 'Tax return') 'the same task after sign-in'
    Send '{ESC}'
    Wait-Closed
}

function Get-Key($Element) { $Element.GetRuntimeId() -join '.' }

function Get-Description($Element) {
    $now = $Element.Current
    "$($now.ControlType.ProgrammaticName -replace '^ControlType\.') '$($now.Name)' $($now.AutomationId) ($($now.ClassName))"
}

# In this view, everything that can have the focus has a name for a screen reader, and Tab goes round
# and passes `$Ids`. What is wrong goes to `$gaps`, so that one run shows all of it.
function Test-View([string] $View, [string[]] $Ids) {
    $isFocusable = [Windows.Automation.AndCondition]::new(
        [Windows.Automation.PropertyCondition]::new($auto::IsKeyboardFocusableProperty, $true),
        [Windows.Automation.PropertyCondition]::new($auto::IsEnabledProperty, $true))
    # Areas that scroll say that they can have the focus. If Tab stops at one, it is looked at below.
    $focusable = @(Search $isFocusable | Where-Object { $_.Current.ControlType -notin $types::Pane, $types::Window })
    $focusable | Where-Object { -not "$($_.Current.Name)".Trim() } | ForEach-Object { Get-Description $_ } | Select-Object -Unique |
        ForEach-Object { $script:gaps += "$View, no name: $_" }

    $stops = [Collections.Generic.HashSet[string]]::new()
    $passed = [Collections.Generic.HashSet[string]]::new()
    $first = $null
    for ($i = 0; $i -lt 150; $i++) {
        Send '{TAB}'
        $focused = $auto::FocusedElement
        $key = Get-Key $focused
        if (-not $first) { $first = $key }
        if (-not $stops.Add($key)) { break }
        [void]$passed.Add($focused.Current.AutomationId)
        [void]$passed.Add(("$($focused.Current.Name)" -split ', ')[0])
        if (-not "$($focused.Current.Name)".Trim()) { $script:gaps += "$View, Tab stops at: $(Get-Description $focused)" }
    }
    if ($key -ne $first) { $script:gaps += "$View, Tab does not go round. It ended at: $(Get-Description $focused)" }
    $missing = $Ids | Where-Object { -not $passed.Contains($_) }
    if ($missing) { $script:gaps += "$View, Tab does not reach $($missing -join ', '). It reached: $($passed -join ', ')" }

    # What is in a list or in another stop is reached with other keys.
    $walker = [Windows.Automation.TreeWalker]::ControlViewWalker
    $inside = $types::List, $types::Tab
    $apart = $focusable | Where-Object {
        $element = $_
        while ($element -and -not $stops.Contains((Get-Key $element)) -and $element.Current.ControlType -notin $inside) {
            $element = $walker.GetParent($element)
        }
        -not $element
    } | ForEach-Object { Get-Description $_ } | Select-Object -Unique
    "  $View`: $($stops.Count) stops, $($focusable.Count) controls$(if ($apart) { ", not on the way of Tab: $($apart -join '; ')" })"
}

function Assert-NoGaps { Assert (-not $script:gaps) "no gaps, not:`n    $($script:gaps -join "`n    ")" }

Check 'an ended trial opens Subscription and Export by keyboard without duplicating the notice' {
    Assert (-not (Find-Id 'EndedPlan')) 'no ended notice on an own server'
    Switch-Account 'trial-ended'
    Wait-Event 'Stand-up' | Out-Null
    Wait-Name 'Your free trial ended. Your data is safe and read-only.' | Out-Null
    $plan = Wait-Id 'EndedPlan'
    Assert ($plan.Current.Name -eq 'Subscribe' -and $plan.Current.HelpText -eq 'Subscription details') 'trial action describes its destination'
    Assert (-not (Find-Id 'TrialLink') -and -not (Wait-Id 'NewButton').Current.IsEnabled) 'no countdown or writes'
    $plan.SetFocus()
    Send '{ENTER}'
    Wait-For 'Subscription heading receives focus' { $auto::FocusedElement.Current.AutomationId -eq 'SectionTitle' } | Out-Null
    Wait-Name 'Your free trial ended.' | Out-Null
    Wait-Name 'Your data is safe and read-only.' | Out-Null
    Wait-Name 'To manage billing, open Settings in the web app.' | Out-Null
    Assert (-not (Find-Id 'EndedPlan') -and -not (Find-Name 'This account is read-only.')) 'only the card explains read-only access'
    Send '{TAB}'
    Assert ($auto::FocusedElement.Current.AutomationId -eq 'EndedCardExport') 'export follows the Subscription heading'
    Send ' '
    Wait-For 'Export heading receives focus' { $auto::FocusedElement.Current.AutomationId -eq 'ExportHeading' } | Out-Null
    Wait-For 'read-only data can be exported' { (Find-Id 'ExportAll').Current.IsEnabled } | Out-Null
    Wait-Name 'Your free trial ended. Your data is safe and read-only.' | Out-Null
    Select-Item 'ExportEventList' 'Personal'
    Invoke-Element (Wait-Id 'EndedExport')
    Wait-For 'existing Export page receives focus' { $auto::FocusedElement.Current.AutomationId -eq 'ExportHeading' } | Out-Null
    Assert ((Get-Choice 'Calendar') -eq 'Personal') 'the selected export is preserved'
    Show-SettingsSection 'Region'
    try {
        Choose-Page 'Deutsch'
        Wait-Name 'Dein kostenloser Testzeitraum ist abgelaufen. Deine Daten sind sicher und schreibgeschützt.' | Out-Null
        Wait-Name 'Abonnieren' $types::Button | Out-Null
        Choose-Page 'Italiano'
        Wait-Name 'La tua prova gratuita è terminata. I tuoi dati sono al sicuro e in sola lettura.' | Out-Null
        Wait-Name 'Esporta dati' $types::Button | Out-Null
    } finally { Choose-Page 'English' }
    Switch-Account 'read-only'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Subscription'
    Wait-Id 'CheckUsage' | Out-Null
    Wait-Name 'This account is read-only.' | Out-Null
    Assert (-not (Find-Id 'EndedPlan') -and -not (Find-Id 'EndedCardExport')) 'unknown status inherits no trial or recovery links'
    Show-SettingsSection 'Sharing'
    Wait-Id 'ShowUnshared' | Out-Null
    Assert (-not (Find-Id 'ShareButton')) 'read-only accounts cannot invite'
    Assert (-not (Find-Id 'InboxStatus')) 'read-only accounts cannot answer invitations'
    Assert (-not (Find-Name 'People with access · Team holidays · Calendar')) 'read-only accounts cannot leave'
}

Check 'ended access protects the open editor and links to Export without guessing payment history' {
    Switch-Account 'access-ended'
    Wait-Event 'Stand-up' | Out-Null
    Wait-Name 'Your access ended. Your data is safe and read-only.' | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'read-only notice after sync' {
        (Get-Sync) -like 'Synced *' -and (Find-Id 'EndedText').Current.Name -eq 'Your access ended. Your data is safe and read-only.'
    } | Out-Null
    Assert ((Wait-Id 'EndedPlan').Current.Name -eq 'Subscription') 'neutral plan action'
    Open-Event 'Stand-up'
    Wait-Name 'Event (read-only)' | Out-Null
    foreach ($id in 'EndedPlan', 'EndedExport') {
        $action = Find-Id $id
        Assert (-not $action -or -not $action.Current.IsEnabled) 'the editor blocks notice navigation'
    }
    Assert ((Get-Text 'TitleBox') -eq 'Stand-up') 'the event stays open'
    Send '{ESC}'
    Wait-Closed
    (Wait-Id 'EndedPlan').SetFocus()
    Send '{TAB}'
    Assert ($auto::FocusedElement.Current.AutomationId -eq 'EndedExport') 'Export follows Subscription'
    Send '{ENTER}'
    Wait-For 'Export from the banner receives focus' { $auto::FocusedElement.Current.AutomationId -eq 'ExportHeading' } | Out-Null
    (Wait-Id 'EndedPlan').SetFocus()
    Send ' '
    Wait-Name 'Your access ended.' | Out-Null
    Wait-Id 'EndedCardExport' | Out-Null
    Assert (-not (Find-Id 'EndedPlan') -and -not (Find-Id 'TrialSummary')) 'one access notice in Subscription'
    Switch-Account 'trial'
    Wait-Id 'TrialLink' | Out-Null
    Assert (-not (Find-Id 'EndedPlan') -and -not (Find-Id 'EndedCardExport')) 'active trial inherits no ended notice'
}

Check 'hosted trial opens Subscription by keyboard and clears on account change' {
    Assert (-not (Find-Id 'TrialLink')) 'no trial on an own server'
    Switch-Account 'trial'
    Wait-Event 'Stand-up' | Out-Null
    if (Find-Name 'Expand sidebar') { Invoke-Element (Wait-Id 'CollapseButton') }
    $link = Wait-Id 'TrialLink'
    $label = 'Free trial · 3 days left'
    Assert ($link.Current.Name -eq 'Free trial, 3 days left. Subscription details') 'named trial action'
    Assert ($link.Current.HelpText -eq $label) 'expanded trial description'
    $link.SetFocus()
    Send '{ENTER}'
    Wait-For 'trial details receive focus' {
        $auto::FocusedElement.Current.AutomationId -eq 'SectionTitle' -and (Find-Id 'TrialSummary').Current.Name -eq $label
    } | Out-Null
    Show-SettingsSection 'Region'
    try {
        Choose-Page 'Deutsch'
        Wait-Name 'Gratis-Testphase, noch 3 Tage. Details zum Abonnement' $types::Button | Out-Null
        Choose-Page 'Italiano'
        Wait-Name "Prova gratuita, restano 3 giorni. Dettagli dell’abbonamento" $types::Button | Out-Null
    } finally { Choose-Page 'English' }
    Invoke-Element (Wait-Name 'Collapse sidebar' $types::Button)
    try {
        Wait-For 'compact trial link' { (Find-Id 'TrialLink').Current.BoundingRectangle.Width -le 56 } | Out-Null
        (Wait-Id 'TrialLink').SetFocus()
        Send '{TAB}+{TAB}'
        Assert ($auto::FocusedElement.Current.AutomationId -eq 'TrialLink' -and
            $auto::FocusedElement.Current.HelpText -eq $label) 'compact keyboard help'
        Send ' '
        Wait-For 'compact link switches Settings sections' { (Find-Id 'TrialSummary').Current.Name -eq $label } | Out-Null
    } finally { Invoke-Element (Wait-Name 'Expand sidebar' $types::Button) }
    Switch-Account 'another'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Subscription'
    Wait-Id 'CheckUsage' | Out-Null
    Assert (-not (Find-Id 'TrialLink') -and -not (Find-Id 'TrialSummary')) 'the next account inherits no trial'
}

Check 'the trial link respects expanded task drafts' {
    Switch-Account 'trial'
    Wait-Event 'Stand-up' | Out-Null
    Open-Section 'Tasks'
    Expand-TaskRow 'Tax return'
    Set-Text 'RowDescription' 'Unsaved change'
    Invoke-Element (Wait-Id 'TrialLink')
    Wait-Name 'Save or discard your task changes first.' | Out-Null
    Assert ((Get-Text 'RowDescription') -eq 'Unsaved change' -and -not (Find-Id 'TrialSummary')) 'trial navigation keeps the draft'
    Close-Losing 'The open task is not saved.'
}

Check 'hosted Free choices by keyboard use the confirmed calendar and ten personal notes' {
    Switch-Account 'free'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Subscription'
    Wait-Name '82%' | Out-Null
    Wait-Name 'Calendar: Personal' | Out-Null
    Wait-Name 'To manage billing, open Settings in the web app.' | Out-Null
    (Wait-Id 'FreeEvent').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Work' $types::MenuItem | Out-Null
    Wait-Name 'Familie' $types::MenuItem | Out-Null
    Assert (-not (Find-Name 'Team holidays' $types::MenuItem)) 'only eligible calendars'
    Send '{ESC}'
    Wait-For 'menu closed without changing the selection' {
        -not (Find-Name 'Work' $types::MenuItem) -and (Find-Id 'FreeEvent').Current.Name -eq 'Calendar: Personal'
    } | Out-Null
    (Wait-Id 'FreeEvent').SetFocus()
    Send '{ENTER}'
    # Wait for the flyout to take keyboard focus before navigating its choices.
    Wait-For 'calendar menu takes focus' {
        $auto::FocusedElement.Current.ControlType -eq $types::MenuItem
    } | Out-Null
    Send '{HOME}'
    Wait-For 'first calendar focused' { $auto::FocusedElement.Current.Name -eq 'Personal' } | Out-Null
    Send '{DOWN}'
    Wait-For 'Work focused' { $auto::FocusedElement.Current.Name -eq 'Work' } | Out-Null
    Send '{ENTER}'
    Wait-Name 'Calendar: Work' | Out-Null
    Wait-For 'calendar focus survives the account notification' {
        $auto::FocusedElement.Current.AutomationId -eq 'FreeEvent'
    } | Out-Null
    # F5 syncs without moving focus. Wait for a replacement control before checking it.
    $beforeSync = Get-Key (Wait-Id 'FreeEvent')
    Send '{F5}'
    Wait-For 'calendar focus after a later sync' {
        $calendar = Find-Id 'FreeEvent'
        $calendar -and $calendar.Current.IsEnabled -and (Get-Key $calendar) -ne $beforeSync -and
            $auto::FocusedElement.Current.AutomationId -eq 'FreeEvent'
    } | Out-Null
    Send '{ENTER}'
    Wait-Name 'Work' $types::MenuItem | Out-Null
    Send '{ESC}'
    Wait-Id 'FreeNote11' | Out-Null
    Assert (-not (Find-Id 'FreeNote12') -and -not (Find-Name 'Planning' $types::CheckBox)) 'twelve personal choices only'
    foreach ($index in 0..9) {
        $id = "FreeNote$index"
        Assert (-not (Test-On $id)) 'no guessed selection'
        (Wait-Id $id).SetFocus()
        Send ' '
        Wait-For "confirmed note $index keeps focus" {
            (Find-Id $id).Current.IsEnabled -and (Test-On $id) -and $auto::FocusedElement.Current.AutomationId -eq $id
        } | Out-Null
    }
    Assert (-not (Wait-Id 'FreeNote10').Current.IsEnabled) 'eleventh choice disabled'
    (Wait-Id 'FreeNote1').SetFocus()
    Send ' '
    Wait-For 'removing a note opens one slot' {
        (Find-Id 'FreeNote10').Current.IsEnabled -and -not (Test-On 'FreeNote1')
    } | Out-Null
    Show-SettingsSection 'Account'
    Show-SettingsSection 'Subscription'
    Wait-Name 'Calendar: Work' | Out-Null
    Assert ((Test-On 'FreeNote9') -and -not (Test-On 'FreeNote1')) 'read back the saved choices'
    Open-Section 'Notes'
    Open-Line 'Lisbon in December' 'NoteBody'
    Assert (-not (Find-Id 'NewButton') -and -not (Find-Id 'EditButton')) 'Free choices grant no hosted editor'
    Send '^n'
    Assert (-not (Find-Id 'TitleBox')) 'no hosted edit shortcut'
    Switch-Account 'another'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Subscription'
    Wait-Id 'CheckUsage' | Out-Null
    Assert (-not (Find-Id 'FreeStorage') -and -not (Find-Id 'FreeEvent') -and -not (Find-Id 'FreeNote0')) 'unknown plan inherits no usage or choices'
    Wait-Name 'To manage billing, open Settings in the web app.' | Out-Null
    Assert (-not (Find-Name "Couldn’t confirm your choices. Check your connection and try again.")) 'an unnamed plan does not imply a connection failure'
}

Check 'a plan limit keeps one event pending and explains why Free choices have to wait' {
    Log-Out
    Switch-To 'RememberBox' $false
    Send-Name 'free'
    Wait-Event 'Stand-up' | Out-Null
    Open-Agenda
    New-Event 'waiting for plan'
    Wait-Closed
    $pending = "$(Quoted 'waiting for plan') is pending on this device because of a plan limit. Sync will try again."
    Wait-Name $pending | Out-Null
    Wait-Marked 'waiting for plan'
    Save-Screenshot 'agenda-waiting-for-plan'

    (Wait-Name 'Check again' $types::Button).SetFocus()
    Send '{ENTER}'
    Wait-For 'manual check leaves one pending change' {
        (Find-Id 'WaitingButton').Current.IsEnabled -and (Get-Sync) -match '1 queued' -and (Find-Name $pending)
    } | Out-Null
    Wait-Marked 'waiting for plan'
    Assert (@(Get-Events 'waiting for plan').Count -eq 1) 'no duplicate event'
    Assert (-not (Find-Name 'The server did not answer.')) 'a plan limit is a known reason'

    Open-Preferences 'Subscription'
    Wait-Name 'Collection and note choices are paused until pending changes sync. Manage your plan or make space in the web app, then sync again.' | Out-Null
    Wait-Id 'CheckUsage' | Out-Null
    Assert (-not (Find-Id 'FreeEvent') -and -not (Find-Id 'FreeNote0')) 'choices stay unavailable with a plan wait'
    Wait-Name $pending | Out-Null
    Save-Screenshot 'settings-waiting-for-plan'
    Close-Losing '1 change is not confirmed by the server.'
}

Check 'hosted Free waits for pending changes before offering choices' {
    Switch-Account 'free'
    Wait-Event 'Stand-up' | Out-Null
    New-Event 'unconfirmed'
    Wait-Closed
    Wait-Name 'Check again' $types::Button | Out-Null
    Open-Preferences 'Subscription'
    Wait-Id 'CheckUsage' | Out-Null
    Assert (-not (Find-Id 'FreeEvent') -and -not (Find-Id 'FreeNote0')) 'no choices with pending changes'
    Assert (-not (Find-Name 'Collection and note choices are paused until pending changes sync. Manage your plan or make space in the web app, then sync again.')) 'an ordinary pending change has no plan warning'
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Wait-Id 'FreeEvent' | Out-Null
    Wait-Id 'FreeNote0' | Out-Null
}

Check 'hosted notes stay read-only and the old preview is gone after switching accounts' {
    Open-Section 'Notes'
    Invoke-Element (Wait-Name 'Show notes from: Work' $types::Button)
    Wait-Id 'FilterLabel' | Out-Null
    Open-Line 'Planning' 'NoteBody'
    Switch-Account 'another'
    Wait-Event 'Stand-up' | Out-Null
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Assert (-not (Find-Id 'NoteBody')) 'no preview from the other account'
    Assert (-not (Find-Id 'FilterLabel')) 'no selection from the other account'
    Assert (-not (Find-Id 'NewButton')) 'no new hosted note'
    Open-Line 'Planning' 'NoteBody'
    Assert (-not (Find-Id 'EditButton')) 'no hosted edit'
    Send '^n'
    Assert (-not (Find-Id 'TitleBox')) 'no hosted edit through a shortcut'
}

Check 'hosted accounts that may not do everything' {
    Switch-Account 'no-access'
    Wait-Name 'This account has no access.' | Out-Null
    Assert (-not (Find-Id 'NewButton')) 'no calendar'

    Send-Name 'read-only'
    Wait-Event 'Stand-up' | Out-Null
    Wait-Name 'This account is read-only.' | Out-Null
    Assert (-not (Wait-Id 'NewButton').Current.IsEnabled) 'no new events in a read-only account'
    Save-Screenshot 'account-read-only'
    Open-Preferences 'Import'
    Wait-Name 'No connected calendars.' | Out-Null
    Assert (-not (Find-Id 'ManageConnections')) 'no browser management on a read-only account'
    Assert (-not (Find-Id 'ImportGuide')) 'no manual guide for this account state'
    Show-SettingsSection 'Subscription'
    Wait-Id 'CheckUsage' | Out-Null
    Assert (-not (Find-Id 'FreeEvent') -and -not (Find-Id 'FreeNote0')) 'no choices with read-only access'
    Open-Section 'Tasks'
    Wait-Line 'Tax return' | Out-Null
    foreach ($id in 'QuickTitle', 'DueButton', 'AddButton') {
        Assert (-not (Wait-Id $id).Current.IsEnabled) "read-only tasks disable $id"
    }
    Choose-Page 'Calendar'
    Wait-Event 'Stand-up' | Out-Null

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
    Open-Preferences 'Subscription'
    Wait-Id 'CheckUsage' | Out-Null
    Assert (-not (Find-Id 'FreeEvent') -and -not (Find-Id 'FreeNote0')) 'no choices without confirmed access'
    Show-SettingsSection 'Security'
    Wait-Name "Couldn't check two-factor status." | Out-Null
    Assert (-not (Wait-Id 'RefreshTwoFactor').Current.IsEnabled) 'no status requests without confirmed access'
}

Check 'admin checks the self-hosted server without opening links' {
    Choose-Page 'Admin'
    Wait-Name 'Server responded' | Out-Null
    (Wait-Id 'CheckButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Server responded' | Out-Null
    Assert ((Wait-Id 'OpenPanel').Current.IsEnabled) 'the admin panel link'
    Wait-Name 'Setup guide' | Out-Null
}

Check 'changing language updates navigation and keeps a local choice' {
    Open-Preferences
    try {
        Choose-Page 'Deutsch'
        Wait-Name 'Kalender' $types::RadioButton | Out-Null
        Wait-Name 'Sprache' | Out-Null
        Choose-Page 'Italiano'
        Wait-Name 'Calendario' $types::RadioButton | Out-Null
        Wait-Name 'Lingua' | Out-Null
    } finally { Choose-Page 'English' }
    Wait-Name 'Calendar' $types::RadioButton | Out-Null
}

Check 'settling a queued edit enables management in place without resetting the chosen destination' {
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'demo sync' { (Get-Sync) -like 'Synced *' } | Out-Null
    New-Event 'unconfirmed'
    Wait-Closed
    Wait-Name "$(Quoted 'unconfirmed') is not confirmed by the server." | Out-Null
    Open-Preferences 'Import'
    Wait-For 'file destinations ready' { (Find-Id 'ImportEvent').Current.IsEnabled } | Out-Null
    Choose-Preference 'ImportEventList' 'Calendar' '{DOWN}' 'Work'
    Assert (-not (Wait-Id 'ClearEvent0').Current.IsEnabled) 'queued changes block clearing'
    Assert (-not (Find-Id 'DeleteEvent0')) 'no deletion while queued'
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Wait-For 'clear and delete available without reopening Import' {
        (Find-Id 'ClearEvent0').Current.IsEnabled -and (Find-Id 'DeleteEvent0').Current.IsEnabled
    } | Out-Null
    Assert ((Get-Choice 'Calendar') -eq 'Work') 'refresh kept the chosen calendar'
}

Check 'closing the app dismisses an unapproved clear' {
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'demo sync' { (Get-Sync) -like 'Synced *' } | Out-Null
    Open-Preferences 'Import'
    Wait-For 'management ready' { (Find-Id 'ClearEvent0').Current.IsEnabled } | Out-Null
    Invoke-Element (Wait-Id 'ClearEvent0')
    Wait-Name 'Clear events?' | Out-Null
    # Check closes the window with the confirmation still open and requires a clean exit.
}

Check 'manage imported data distinguishes clearing and deleting and protects read-only rows' {
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'demo sync' { (Get-Sync) -like 'Synced *' } | Out-Null
    Open-Preferences 'Import'
    Wait-For 'managed lists ready' { (Find-Id 'ClearEvent0').Current.IsEnabled } | Out-Null
    foreach ($row in 'Event3', 'Task1', 'Contact1') {
        Assert (-not (Wait-Id "Clear$row").Current.IsEnabled) 'read-only contents protected'
        Assert (-not (Find-Id "Delete$row")) 'no delete on read-only list'
    }
    Assert (-not (Find-Id 'ClearNote0')) 'no notebook actions'
    $clear = Wait-Id 'ClearEvent0'
    $items = ($clear.Current.Name -split ' · ')[-1]
    $clear.SetFocus()
    Send '{ENTER}'
    Wait-Name 'Clear events?' | Out-Null
    Wait-Name "Delete all $items from $(Quoted 'Personal')? The calendar will remain. This syncs to all devices and cannot be undone." | Out-Null
    Send '{ESC}'
    Wait-For 'cancel keeps the contents' { $clear.Current.IsEnabled -and $clear.Current.Name.EndsWith($items) } | Out-Null
    Invoke-Element (Wait-Id 'DeleteEvent0')
    Wait-Name 'Delete calendar?' | Out-Null
    Wait-Name "Delete calendar $(Quoted 'Personal') and all $items in it? This syncs to all devices and cannot be undone." | Out-Null
    Send '{ESC}'
    Wait-For 'cancel keeps the list' { $clear.Current.IsEnabled } | Out-Null
    Invoke-Element (Wait-Id 'DeleteEvent0')
    Invoke-Element (Wait-Name 'Delete calendar' $types::Button)
    Wait-For 'deletion removes the destination' {
        (Find-Id 'ClearEvent0').Current.Name -like '*Work*' -and
            (Find-Id 'ImportEvent').Current.IsEnabled -and (Get-Choice 'Calendar') -eq 'Work'
    } | Out-Null
}

function Enter-GuideStep([string] $Id, [string] $Heading) {
    (Wait-Id $Id).SetFocus()
    Send '{ENTER}'
    Wait-For "keyboard focus at $Heading" {
        $auto::FocusedElement.Current.AutomationId -eq 'GuideHeading' -and
            $auto::FocusedElement.Current.Name -eq $Heading
    } | Out-Null
}

Check 'the manual guide uses the selected destination and returns to the full import page' {
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'synced demo lists' { (Get-Sync) -like 'Synced *' } | Out-Null
    Open-Preferences 'Import'
    Wait-For 'writable calendar' { (Find-Id 'ImportEvent').Current.IsEnabled } | Out-Null
    Choose-Preference 'ImportEventList' 'Calendar' '{DOWN}' 'Work'
    $source = 'Bring your data'
    Enter-GuideStep 'ImportGuide' $source
    Assert (-not (Find-Id 'RefreshConnections') -and -not (Find-Id 'ClearEvent0')) 'no other import actions'
    Enter-GuideStep 'GuideAndroid' 'Continue on Android'
    Wait-Id 'GuideInstall' | Out-Null
    Enter-GuideStep 'GuideBack' $source
    Enter-GuideStep 'GuideFile' 'Import your calendar'
    Assert ((Wait-Id 'GuideHelp').Current.Name -like '*.ics*') 'local file instructions'
    Enter-GuideStep 'GuideBack' $source
    Enter-GuideStep 'GuideFile' 'Import your calendar'
    $help = Get-Pattern (Wait-Id 'GuideExportHelp') ([Windows.Automation.ExpandCollapsePattern]::Pattern)
    $help.Expand()
    foreach ($provider in 'Google', 'Apple', 'Outlook') {
        Assert ((Wait-Id "Guide$provider").Current.Name -like '*.ics*') "$provider export instructions"
    }
    $help.Collapse()
    Assert ((Get-Choice 'Calendar') -eq 'Work') 'calendar choice follows the guide'
    Assert (-not (Find-Id 'ImportContact') -and -not (Find-Id 'ImportTask')) 'only the calendar picker'
    Enter-GuideStep 'GuideNext' 'Import your contacts'
    Wait-Id 'ImportContact' | Out-Null
    Assert ((Wait-Id 'GuideHelp').Current.Name -like '*.vcf*') 'vCard instructions'
    $help = Get-Pattern (Wait-Id 'GuideExportHelp') ([Windows.Automation.ExpandCollapsePattern]::Pattern)
    $help.Expand()
    Assert ((Wait-Id 'GuideGoogle').Current.Name -like '*In Google Contacts*') 'export instructions follow the current step'
    $help.Collapse()
    Enter-GuideStep 'GuideNext' 'Import your tasks'
    Wait-Id 'ImportTask' | Out-Null
    Assert (-not (Find-Id 'ImportEvent') -and -not (Find-Id 'ImportContact')) 'only the task picker'
    Enter-GuideStep 'GuideNext' 'Your apps'
    Invoke-Element (Wait-Id 'GuideFinish')
    Wait-For 'return to manual entry' { $auto::FocusedElement.Current.AutomationId -eq 'ImportGuide' } | Out-Null
    Wait-Id 'RefreshConnections' | Out-Null
    Assert ((Get-Choice 'Calendar') -eq 'Work') 'guide exit keeps the selected calendar'
    Enter-GuideStep 'ImportGuide' $source
    Assert ((Wait-Id 'GuideFile').Current.Name -eq 'From a file') 'file is available without a connected account'
    Invoke-Element (Wait-Id 'GuideLater')
    Wait-Id 'ImportGuide' | Out-Null
}

Check 'file import requires synced writable destinations and explicit Markdown opt-in' {
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'synced demo lists' { (Get-Sync) -like 'Synced *' } | Out-Null
    Open-Preferences 'Import'
    foreach ($kind in 'Event', 'Task', 'Contact') {
        Wait-For "writable destination for $kind" { (Find-Id "Import${kind}List").Current.IsEnabled } | Out-Null
    }
    Assert (-not (Find-Id 'ImportNote')) 'Markdown off by default'
    (Wait-Id 'ImportEvent').SetFocus()
    Send '{ENTER}'
    Wait-For 'the native open picker' {
        -not $script:window.Current.IsEnabled -and [Native]::Foreground() -eq $script:process.Id -and (Find-Id '2')
    } | Out-Null
    Send '{ESC}'
    Wait-Name 'Import cancelled.' | Out-Null
    Show-SettingsSection 'Experimental'
    Switch-To 'MarkdownImport' $true
    Wait-For 'setting saved' { (Find-Id 'MarkdownImport').Current.IsEnabled } | Out-Null
    Show-SettingsSection 'Import'
    Wait-Id 'ImportNote' | Out-Null
    Wait-For 'note import ready' { (Find-Id 'ImportNote').Current.IsEnabled } | Out-Null
    Assert (-not (Test-On 'RestoreHeaders')) 'keep the whole body by default'
    Show-SettingsSection 'Experimental'
    Switch-To 'MarkdownImport' $false
    Wait-For 'setting saved' { (Find-Id 'MarkdownImport').Current.IsEnabled } | Out-Null
}

function Cancel-ExportPicker([string] $FilePattern) {
    # The native picker reuses 1001 for its address bar and can expose Cancel
    # without the WinUI button role. Wait for the complete foreground dialog.
    Wait-For "the native save dialog matching $FilePattern" {
        if ($script:window.Current.IsEnabled -or [Native]::Foreground() -ne $script:process.Id) { return $false }
        $items = @(Search ([Windows.Automation.Condition]::TrueCondition) |
            ForEach-Object { "$($_.Current.AutomationId)|$($_.Current.Name)" })
        ($items -match $FilePattern) -and ($items -contains '2|Cancel')
    } | Out-Null
    Send '{ESC}'
    Wait-Name 'Export cancelled.' | Out-Null
    Wait-For 'export available again' {
        $script:window.Current.IsEnabled -and (Find-Id 'ExportEvent').Current.IsEnabled
    } | Out-Null
}

Check 'export from Settings shows counts and cancelling the save picker writes nothing' {
    Choose-Page 'Settings'
    Invoke-Element (Wait-Id 'SettingsExport')
    Wait-For 'export available' { (Find-Id 'ExportAll').Current.IsEnabled } | Out-Null
    foreach ($kind in 'Event', 'Task', 'Contact', 'Note') {
        Assert ((Wait-Id "Export$kind").Current.Name -match '\([1-9][0-9]* ') "count for $kind"
    }
    Select-Item 'ExportEventList' 'Personal'
    Invoke-Element (Wait-Id 'ExportEvent')
    Cancel-ExportPicker '^1001\|silentsuite-calendar-personal(\.ics)?$'
    Select-Item 'ExportNoteList' 'Personal Notes'
    Invoke-Element (Wait-Id 'ExportNote')
    Cancel-ExportPicker '^1001\|silentsuite-notes-personal-notes(\.zip)?$'
    Invoke-Element (Wait-Id 'ExportAll')
    Cancel-ExportPicker '^1001\|silentsuite-export(\.zip)?$'
}

Check 'an empty notebook disables export until another notebook is chosen' {
    Open-Section 'Notes'
    Wait-Line 'Planning' | Out-Null
    Invoke-Element (Wait-Name 'New notebook' $types::Button)
    Set-Text 'ListName' 'Empty Book'
    Invoke-Element (Wait-Name 'Create' $types::Button)
    Wait-Name 'Open Empty Book actions' $types::Button | Out-Null
    Choose-Page 'Settings'
    Invoke-Element (Wait-Id 'SettingsExport')
    Wait-For 'export available' { (Find-Id 'ExportAll').Current.IsEnabled } | Out-Null
    Select-Item 'ExportNoteList' 'Empty Book'
    Wait-For 'empty notebook export disabled' {
        $button = (Find-Id 'ExportNote').Current
        $button.Name -eq 'Export Notes (0 notes)' -and -not $button.IsEnabled
    } | Out-Null
    Select-Item 'ExportNoteList' 'Personal Notes'
    Invoke-Element (Wait-Id 'ExportNote')
    Cancel-ExportPicker '^1001\|silentsuite-notes-personal-notes(\.zip)?$'
}

Check 'offline copy is opt-in and does not lose queued edits' {
    Open-Preferences 'Experimental'
    Wait-OfflineCopy $false
    Assert ((Wait-Id 'KeepOfflineCopy').Current.Name -eq 'Keep an offline copy on this device') 'named offline copy switch'
    (Wait-Id 'KeepOfflineCopy').SetFocus()
    Send ' '
    Wait-OfflineCopy $true
    Wait-For 'focus returns to the offline copy switch' { $auto::FocusedElement.Current.AutomationId -eq 'KeepOfflineCopy' } | Out-Null
    Wait-For 'last sync shown' { (Find-Id 'CopyMessage').Current.Name -like 'Offline copy enabled. Last synced *' } | Out-Null
    Choose-Page 'Calendar'
    Open-Agenda
    New-Event 'unconfirmed'
    Wait-Closed
    Wait-Marked 'unconfirmed'
    Open-Preferences 'Experimental'
    Wait-OfflineCopy $true
    Switch-To 'KeepOfflineCopy' $false
    Wait-OfflineCopy $false
    Choose-Page 'Calendar'
    Wait-Marked 'unconfirmed'
    Assert ((Get-Sync) -match '1 queued') 'the waiting edit survived removal of the offline copy'
    Invoke-Element (Wait-Name 'Check again' $types::Button)
    Wait-Unmarked 'unconfirmed'
    Open-Preferences 'Experimental'
    Switch-To 'KeepOfflineCopy' $true
    Wait-OfflineCopy $true
    Switch-Account 'another'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Experimental'
    Wait-OfflineCopy $false
}

Check 'empty account offers import without taking over and Settings can reopen it' {
    Assert (-not (Find-Id 'BringData')) 'no offer on a populated calendar'
    Open-EmptyAccount
    (Wait-Id 'SkipWelcome').SetFocus()
    Send '{ENTER}'
    Wait-For 'dismissed entry' { -not (Find-Id 'BringData') } | Out-Null
    Open-Preferences 'Import'
    Invoke-Element (Wait-Id 'ResumeWelcome')
    Open-WelcomeFiles
    (Wait-Id 'WelcomeBack').SetFocus()
    Send '{ENTER}'
    Wait-For 'back to the source choice without importing' {
        (Find-Id 'WelcomeFiles').Current.HasKeyboardFocus -and -not (Find-Id 'ImportEvent')
    } | Out-Null
    Open-WelcomeFiles
    Send '{ESC}'
    Wait-For 'back to import settings' { (Find-Id 'ResumeWelcome') -and -not (Find-Id 'WelcomeLater') } | Out-Null
    Choose-Page 'Calendar'
    Wait-Id 'NewButton' | Out-Null
    Assert (-not (Find-Id 'BringData')) 'calendar stays clear after Not now'
    Open-Section 'Notes'
    Wait-Name 'Hide Personal Notes' $types::Button | Out-Null
    Wait-Name 'No notes yet' | Out-Null
    Assert ((Wait-Id 'NewButton').Current.IsEnabled) 'first notebook is writable'
    Assert (-not (Find-Id 'RetryNotebook')) 'first notebook appeared without a retry'
    Choose-Page 'Calendar'
    Open-Section 'Notes'
    Wait-Name 'Hide Personal Notes' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'NewButton')
    Assert ((Get-Choice 'Notebook') -eq 'Personal Notes') 'new note uses the first notebook'
    Send '{ESC}'
    Wait-Closed
    Switch-Account 'another'
    Wait-Event 'Stand-up' | Out-Null
    Assert (-not (Find-Id 'BringData') -and -not (Find-Id 'WelcomeFiles')) 'no first account offer in the next account'
}

Check 'connected calendars do not block export of local collections' {
    Switch-Account 'connected'
    Wait-Id 'ProviderCalendar0' | Out-Null
    Choose-Page 'Settings'
    Invoke-Element (Wait-Id 'SettingsExport')
    Wait-For 'export available with a connected calendar' { (Find-Id 'ExportAll').Current.IsEnabled } | Out-Null
    foreach ($kind in 'Event', 'Task', 'Contact', 'Note') {
        Assert ((Wait-Id "Export$kind").Current.IsEnabled) "ordinary $kind export remains available"
    }
}

Check 'connected calendar visibility is shared with the sidebar and hidden on lock' {
    Wait-Event 'Stand-up' | Out-Null
    Assert (-not (Find-Id 'ProviderCalendar0')) 'ordinary calendars have no connection status'
    Switch-Account 'connected'
    Wait-Event 'Stand-up' | Out-Null
    $row = Wait-Id 'ProviderCalendar0'
    Assert ($row.Current.Name -eq 'Studio' -and $row.Current.HelpText -eq 'Out of date · View only · Pending changes (2)') 'one label, freshness, permission and pending count'
    Assert ($row.Current.BoundingRectangle.Top -ge (Wait-Id 'SearchButton').Current.BoundingRectangle.Bottom) 'provider appears below the toolbar'
    Assert ((Test-On 'ProviderCalendar0') -and -not (Find-Name 'Open Studio actions')) 'visible without provider actions'
    $row.SetFocus()
    Send ' '
    Wait-Name 'Show Studio' $types::Button | Out-Null
    Assert (-not (Test-On 'ProviderCalendar0')) 'keyboard hides the calendar'
    Assert ($auto::FocusedElement.Current.AutomationId -eq 'ProviderCalendar0') 'focus stays on the checkbox'
    Invoke-Element (Wait-Name 'Show Studio' $types::Button)
    Wait-For 'sidebar toggle reflected above search' { Test-On 'ProviderCalendar0' } | Out-Null
    Open-Event 'Studio visit'
    Wait-Name 'Connected event · View only' | Out-Null
    Assert (-not (Find-Id 'SaveButton') -and -not (Find-Id 'DeleteButton')) 'view only after showing again'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
    Wait-Name 'Hide Studio' $types::Button | Out-Null
    Hide-List 'Studio'
    New-Event 'locked later'
    Wait-Closed
    Wait-Name 'Connect to the internet to see your data.' | Out-Null
    Assert (-not (Find-Id 'ProviderCalendar0') -and -not (Find-Name 'Studio') -and
        -not (Find-Name 'Show Studio') -and -not (Find-Name 'Hide Studio')) 'lock conceals even hidden provider names'
}

function Open-ReplicaCalendar([switch] $Forget) {
    Log-Out
    Invoke-Element (Wait-Id 'AdvancedSettings')
    Set-Text 'ServerField' 'https://sync.example.org'
    if ($Forget) { Switch-To 'RememberBox' $false }
    Send-Name 'replica'
    Wait-Event 'Stand-up' | Out-Null
    Wait-For 'replica has synced' { (Get-Sync) -like 'Synced *' } | Out-Null
}

Check 'encrypted calendar freshness and visibility on an own server' {
    Open-ReplicaCalendar
    $workshop = Wait-Name 'Workshop' $types::CheckBox
    $archive = Wait-Name 'Archive' $types::CheckBox
    Assert ($workshop.Current.HelpText -like 'Last confirmed exchange *2026*:* · View only') 'active replica shows the exchange date and time'
    Assert ($archive.Current.HelpText -eq 'paused · View only') 'paused replica shows its state'
    $workshopId = $workshop.Current.AutomationId
    $archiveId = $archive.Current.AutomationId
    $conflict = Wait-Id "$($workshopId)Proposal1"
    $paused = Wait-Id "$($archiveId)Proposal1"
    Assert ($conflict.Current.Name -like 'Design review · update · Conflict*Location · Proposed Room 2 · Provider Room 1') 'Workshop shows the proposed and confirmed values together'
    Assert ($paused.Current.Name -like 'Design review · update · Paused*Location · Proposed Room 2') 'Archive pause overrides conflict without hiding the proposal'
    Assert (-not (Find-Id "$($archiveId)Proposal1Keep") -and -not (Find-Id "$($archiveId)Proposal1Apply")) 'paused mirror has no choices'
    $keep = Wait-Id "$($workshopId)Proposal1Keep"
    $apply = Wait-Id "$($workshopId)Proposal1Apply"
    Assert ($keep.Current.Name -eq 'Keep provider version' -and $apply.Current.Name -eq 'Apply my change') 'two choices outside the checkbox'
    $workshop.SetFocus()
    Send ' '
    Wait-Name 'Show Workshop' $types::Button | Out-Null
    Assert (-not (Test-On $workshopId) -and (Test-On $archiveId)) 'keyboard hides only Workshop'
    Invoke-Element (Wait-Name 'Show Workshop' $types::Button)
    Wait-For 'sidebar restores Workshop above search' { Test-On $workshopId } | Out-Null
    # Both Invoke and Toggle focus their target. Check the proposal survives
    # those changes, then refresh via a shortcut that does not take focus.
    $keepKey = Get-Key $keep
    Invoke-Element (Wait-Name 'Hide Archive' $types::Button)
    Wait-For 'sidebar hides Archive above search' { -not (Test-On $archiveId) } | Out-Null
    Assert ((Get-Key (Wait-Id "$($workshopId)Proposal1Keep")) -eq $keepKey) 'the same Keep button survives'
    Toggle-Element $archive
    Wait-For 'Archive has focus after it is shown' { (Test-On $archiveId) -and $archive.Current.HasKeyboardFocus } | Out-Null
    Toggle-Element $archive
    Wait-For 'Archive has focus after it is hidden' { -not (Test-On $archiveId) -and $archive.Current.HasKeyboardFocus } | Out-Null
    $workshop.SetFocus()
    Send '{TAB}'
    Assert ($keep.Current.HasKeyboardFocus) 'Keep follows the checkbox'
    Send '^1'
    Wait-Name "Show week of $([DateTime]::Today.ToString('D'))" $types::Button | Out-Null
    Wait-For 'list refresh keeps proposal focus' { -not (Test-On $archiveId) -and $keep.Current.HasKeyboardFocus } | Out-Null
    Send '{ENTER}'
    Wait-Name 'Keep provider version?' | Out-Null
    Wait-Name 'Discard proposal' $types::Button | Out-Null
    Send '{ENTER}'
    Wait-For 'default cancel restores Keep focus' { $keep.Current.HasKeyboardFocus } | Out-Null
    Send '{TAB}'
    Assert ($apply.Current.HasKeyboardFocus) 'Apply follows Keep'
    Send ' '
    Wait-Name 'Apply my change?' | Out-Null
    Wait-Name 'Queue change' $types::Button | Out-Null
    Send '{ESC}'
    Wait-For 'Escape restores Apply focus without submitting' { $apply.Current.HasKeyboardFocus } | Out-Null
    Assert ($conflict.Current.Name -like '*Proposed Room 2 · Provider Room 1') 'cancel keeps the proposal'
    Switch-Account 'connected'
    Wait-Event 'Stand-up' | Out-Null
    Wait-Name 'Studio' $types::CheckBox | Out-Null
    Assert (-not (Find-Id "$($workshopId)Proposal1") -and -not (Find-Id "$($archiveId)Proposal1")) 'account change removes both proposals'
    Assert (-not (Find-Name 'Keep provider version') -and -not (Find-Name 'Apply my change')) 'hosted counts never offer replica choices'
}

function Wait-ReplicaConfirmation([string] $Effect) {
    $expected = "$Effect Workshop Design review · update · Conflict Location · Proposed Room 2 · Provider Room 1"
    Wait-For 'confirmation shows the effect and the exact comparison' {
        Search ([Windows.Automation.Condition]::TrueCondition) |
            Where-Object { ($_.Current.Name -replace '\s+', ' ') -eq $expected } | Select-Object -First 1
    } | Out-Null
}

Check 'Keep discards just the selected proposal' {
    Open-ReplicaCalendar
    $id = (Wait-Name 'Workshop' $types::CheckBox).Current.AutomationId
    $paused = (Wait-Name 'Archive' $types::CheckBox).Current.AutomationId
    Invoke-Element (Wait-Id "${id}Proposal1Keep")
    Wait-ReplicaConfirmation "Only this proposal will be discarded. The provider’s event will stay unchanged."
    (Wait-Name 'Discard proposal' $types::Button).SetFocus()
    Send ' '
    Wait-For 'only the active proposal disappears' {
        -not (Find-Id "${id}Proposal1") -and (Find-Id "${paused}Proposal1") -and (Find-Id $id).Current.IsEnabled
    } | Out-Null
    Assert ((Test-On $id) -and -not (Find-Id "${id}Proposal1Keep") -and -not (Find-Id "${id}Proposal1Apply")) 'Workshop remains visible with no replay'
}

Check 'Apply queues one change and retires both choices' {
    Open-ReplicaCalendar
    $id = (Wait-Name 'Workshop' $types::CheckBox).Current.AutomationId
    Invoke-Element (Wait-Id "${id}Proposal1Apply")
    Wait-ReplicaConfirmation "This will queue your changes for the provider and replace this proposal."
    Invoke-Element (Wait-Name 'Queue change' $types::Button)
    Wait-For 'only the queued proposal is left' {
        (Find-Id "${id}Proposal1").Current.Name -eq 'Design review · update · Waiting for provider' -and (Find-Id $id).Current.IsEnabled
    } | Out-Null
    Assert ((Test-On $id) -and -not (Find-Id "${id}Proposal1Keep") -and -not (Find-Id "${id}Proposal1Apply") -and
        -not (Find-Id "${id}Proposal2")) 'one queued change without a second action'
}

Check 'proposal choices require a stored session and an empty queue' {
    Open-ReplicaCalendar -Forget
    $id = (Wait-Name 'Workshop' $types::CheckBox).Current.AutomationId
    Wait-Id "${id}Proposal1" | Out-Null
    Assert (-not (Find-Id "${id}Proposal1Keep") -and -not (Find-Id "${id}Proposal1Apply")) 'unstored account can only inspect'
    Open-ReplicaCalendar
    $id = (Wait-Name 'Workshop' $types::CheckBox).Current.AutomationId
    Wait-Id "${id}Proposal1Apply" | Out-Null
    New-Event 'unconfirmed'
    Wait-Closed
    Wait-Id 'WaitingButton' | Out-Null
    Wait-For 'pending local edit blocks both choices' {
        (Find-Id "${id}Proposal1") -and -not (Find-Id "${id}Proposal1Keep") -and -not (Find-Id "${id}Proposal1Apply")
    } | Out-Null
}

Check 'locking dismisses a proposal confirmation' {
    Open-ReplicaCalendar
    $id = (Wait-Name 'Workshop' $types::CheckBox).Current.AutomationId
    New-Event 'locked later'
    Wait-Closed
    Invoke-Element (Wait-Id "${id}Proposal1Apply")
    Wait-Name 'Queue change' $types::Button | Out-Null
    Wait-Name 'Connect to the internet to see your data.' | Out-Null
    Wait-For 'no private comparison or action after lock' {
        -not (Find-Id $id) -and -not (Find-Name 'Queue change') -and -not (Find-Id "${id}Proposal1")
    } | Out-Null
}

Check 'connected calendars use the current account and support keyboard refresh' {
    Choose-Page 'Settings'
    (Wait-Id 'SettingsImport').SetFocus()
    Send '{ENTER}'
    Wait-Name 'No connected calendars.' | Out-Null
    Assert (-not (Find-Id 'ManageConnections')) 'no hosted management link on an own server'
    Switch-Account 'connected'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Import'
    Wait-Name 'Studio' | Out-Null
    Wait-Name 'Use the web app to import files for this account.' | Out-Null
    Assert (-not (Find-Id 'ImportEvent')) 'no local file import for hosted accounts'
    Assert (-not (Find-Id 'ImportGuide')) 'no manual guide for this account state'
    Assert (-not (Find-Id 'ClearEvent0')) 'no management for hosted accounts'
    Assert ((Wait-Id 'ConnectionDetail0').Current.Name -like 'Out of date · Last synced * · 2 pending') 'status, last sync and pending count'
    (Wait-Id 'RefreshConnections').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Studio' | Out-Null
    Send '{TAB}'
    Wait-For 'browser management reachable without opening it' { $auto::FocusedElement.Current.AutomationId -eq 'ManageConnections' } | Out-Null
    Save-Screenshot 'settings-connected'
    Show-SettingsSection 'Appearance'
    Assert (-not (Find-Name 'Studio')) 'leaving Import removes source details'
    Show-SettingsSection 'Sharing'
    Wait-Id 'ShowUnshared' | Out-Null
    Assert (-not (Find-Id 'ShareButton')) 'hosted writable accounts stay view only'
    Assert (-not (Find-Id 'InboxStatus')) 'hosted accounts have no incoming controls'
    Assert (-not (Find-Name 'People with access · Team holidays · Calendar')) 'hosted accounts cannot leave'
    Switch-Account 'offline'
    Wait-Event 'Stand-up' | Out-Null
    Assert (-not (Find-Id 'ProviderCalendar0') -and -not (Find-Name 'Studio')) 'calendar status belongs to the previous account'
    Open-Preferences 'Import'
    Wait-Name 'Could not load connected calendars. Check your connection and refresh.' | Out-Null
    Assert (-not (Find-Name 'Studio') -and -not (Find-Id 'ManageConnections')) 'no old account data or actions on failure'
    Assert ((Wait-Id 'RefreshConnections').Current.IsEnabled) 'retry stays available'
    Save-Screenshot 'settings-connected-offline'
}

Check 'Sharing distinguishes incoming access from confirmed and unknown lists' {
    Choose-Page 'Settings'
    (Wait-Id 'SettingsSharing').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Not shared (8)' $types::Button | Out-Null
    foreach ($list in 'Team holidays', 'Team', 'Shared') {
        Wait-Name "$list, Shared with you · Read-only" | Out-Null
    }
    Wait-For 'Share enabled' { (Find-Id 'ShareButton').Current.IsEnabled } | Out-Null
    (Wait-Name 'People with access · Team holidays · Calendar' $types::Button).SetFocus()
    Send '{ENTER}'
    Wait-Name 'Shared with you · Read-only. Only its admins can change who has access.' | Out-Null
    (Wait-Name 'Leave' $types::Button).SetFocus()
    Send '{ENTER}'
    Wait-Name 'Leave shared Team holidays · Calendar? This removes it from this account.' | Out-Null
    Send '{ESC}'
    Wait-For 'leaving cancelled' { -not (Find-Name 'Leave' $types::Button) } | Out-Null
    Wait-Name 'Team holidays, Shared with you · Read-only' | Out-Null
    (Wait-Id 'ShareButton').SetFocus()
    Send '{ENTER}'
    Wait-For 'Share starts in recipient' { $auto::FocusedElement.Current.AutomationId -eq 'ShareRecipient' } | Out-Null
    Assert ((Get-Choice 'Access') -eq 'Read-only') 'least access by default'
    Assert (-not (Wait-Name 'Continue' $types::Button).Current.IsEnabled) 'no empty submission'
    foreach ($list in 'Calendars · Team holidays', 'Address books · Team', 'Task lists · Shared') {
        Assert (-not (Find-Name $list $types::CheckBox)) 'no incoming collection in Share'
    }
    Set-Text 'ShareRecipient' 'invitee@example.test'
    (Wait-Name 'Select all · Calendars' $types::CheckBox).SetFocus()
    Send ' '
    foreach ($name in 'Personal', 'Work', 'Familie') {
        $box = Wait-Name "Calendars · $name" $types::CheckBox
        Assert ((Get-Pattern $box ([Windows.Automation.TogglePattern]::Pattern)).Current.ToggleState -eq 'On') 'select all calendars'
    }
    Toggle-Element (Wait-Name 'Notebooks · Personal Notes' $types::CheckBox)
    Select-Item 'ShareRole' 'Read/write'
    Invoke-Element (Wait-Name 'Continue' $types::Button)
    Wait-Name 'Sharing requires a server. Nothing was sent.' | Out-Null
    Assert (-not (Find-Id 'FingerprintMatches')) 'demo cannot confirm or send'
    Send '{ESC}'
    Wait-For 'Share dismissed' { -not (Find-Id 'ShareRecipient') } | Out-Null
    Assert (-not (Find-Name 'Personal Notes, Only you')) 'unshared collections start collapsed'
    (Wait-Id 'ShowUnshared').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Personal Notes, Only you' | Out-Null
    Wait-Name 'Familie, Only you' | Out-Null
    Invoke-Element (Wait-Name 'Add someone · Calendars · Familie' $types::Button)
    $preselected = Wait-Name 'Calendars · Familie' $types::CheckBox
    Assert ((Get-Pattern $preselected ([Windows.Automation.TogglePattern]::Pattern)).Current.ToggleState -eq 'On') 'row action selects its calendar'
    Assert ((Get-Choice 'Access') -eq 'Read-only' -and (Get-Text 'ShareRecipient') -eq '') 'new invitation starts fresh'
    Send '{ESC}'
    Wait-For 'add someone dismissed' { -not (Find-Id 'ShareRecipient') } | Out-Null
    (Wait-Id 'ShowUnshared').SetFocus()
    Send ' '
    Wait-For 'keyboard collapses unshared lists' { -not (Find-Name 'Personal Notes, Only you') } | Out-Null
    (Wait-Id 'RefreshSharing').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Not shared (8)' $types::Button | Out-Null
    (Wait-Id 'SharingSecurity').SetFocus()
    Send '{ENTER}'
    Wait-For 'fingerprint link opens Security' { (Find-Id 'SectionTitle').Current.Name -eq 'Security' } | Out-Null
    Assert (-not (Find-Id 'ShowUnshared')) 'Security replaces sharing details'
    Wait-For 'two-factor off for the new account' { (Find-Id 'TwoFactorMessage').Current.Name -eq 'Off' } | Out-Null
    Assert (-not (Find-Name 'Recovery codes left: 10')) 'recovery count belongs to one account'
    Assert (-not (Find-Id 'EnableTwoFactor')) 'self-hosted demo cannot request a setup key'

    Switch-Account 'offline'
    Wait-Event 'Stand-up' | Out-Null
    Open-Preferences 'Security'
    Wait-Name "Couldn't check two-factor status." | Out-Null
    Assert (-not (Find-Id 'TwoFactorHint')) 'failed read does not infer a status'
    (Wait-Id 'RefreshTwoFactor').SetFocus()
    Send '{ENTER}'
    Show-SettingsSection 'Sharing'
    Wait-Name "Couldn’t check who has access" | Out-Null
    Wait-Name 'Team holidays, Shared with you · Read-only' | Out-Null
    Wait-Name "Personal Notes, Couldn’t check who else has access.`nCouldn’t load sent invitations." | Out-Null
    Assert (-not (Find-Id 'ShareButton')) 'offline checks cannot enable Share'
    Assert (-not (Find-Name 'People with access · Team holidays · Calendar')) 'incomplete sharing reads cannot enable Leave'
    Assert (-not (Find-Id 'ShowUnshared') -and -not (Find-Name 'Personal Notes, Only you')) 'failed reads never imply private access'
    Invoke-Element (Wait-Id 'RefreshSharing')
    Show-SettingsSection 'Appearance'
    Wait-Id 'SnoozeDuration' | Out-Null
    Assert (-not (Find-Name "Couldn’t check who has access")) 'leaving during refresh drops results'
}

Check 'keyboard navigation in Settings' {
    Choose-Page 'Settings'
    if (Find-Name 'Profile') {
        (Wait-Id 'SettingsSecurity').SetFocus()
        Send '{ENTER}'
        Wait-For 'Security instead of the profile' { -not (Find-Name 'Profile') } | Out-Null
        Invoke-Element (Wait-Id 'SettingsAccount')
    } else {
        Invoke-Element (Wait-Id 'SettingsAccount')
    }
    Wait-Name 'Profile' | Out-Null
    Assert (-not (Find-Id 'timeFormat-24h')) 'the profile is separate from preferences'
    if (Find-Name 'Back to Settings' $types::Button) { Invoke-Element (Wait-Name 'Back to Settings' $types::Button) }
    Wait-Name 'PREFERENCES' | Out-Null
    Assert ((Wait-Id 'Sections').Current.Name -eq 'Settings') 'settings navigation has an accessible name'
    Assert (-not (Find-Id 'SettingsSubscription')) 'self-hosted settings omit subscription'
    (Wait-Id 'SettingsRegion').SetFocus()
    Send '{ENTER}'
    Wait-For 'language and time ready' { (Find-Id 'dateFormat').Current.IsEnabled } | Out-Null
    Assert ((Wait-Id 'defaultTimezone').Current.Name -eq 'Default timezone') 'named timezone selector'
    Assert ((Wait-Id 'SendSettings').Current.Name -eq 'Sync account preferences') 'account preference sync'
    try {
        Choose-Page 'Deutsch'
        Wait-Name 'Sprache und Zeit' | Out-Null
        Assert ((Wait-Id 'language-en').Current.HelpText -eq 'Sprache') 'language group description in German'
        if (Find-Id 'Sections') {
            Assert ((Wait-Id 'Sections').Current.Name -eq 'Einstellungen') 'translated settings navigation'
        }
        Choose-Page 'Italiano'
        Wait-Name 'Lingua e ora' | Out-Null
        Assert ((Wait-Id 'language-de').Current.HelpText -eq 'Lingua') 'language group description in Italian'
    } finally {
        Choose-Page 'English'
    }
    Wait-Name 'Language and time' | Out-Null
    Assert (-not (Find-Id 'dayStartHour')) 'calendar settings have their own page'
    Show-SettingsSection 'CalendarPreferences'
    Wait-Id 'firstDayOfWeek-monday' | Out-Null
    Assert ((Wait-Id 'dayStartHour').Current.Name -eq 'Start') 'start time label'
    Assert ((Wait-Id 'dayEndHour').Current.Name -eq 'End') 'end time label'
    Wait-Name 'Choose 00:00–24:00 to show the full day.' | Out-Null
    Assert ((Wait-Id 'defaultReminder').Current.Name -eq 'Default reminder for new events') 'reminder label'
    Show-SettingsSection 'Appearance'
    Wait-Id 'theme-Default' | Out-Null
    Wait-Name 'Notification sound' | Out-Null
    Assert (-not (Find-Id 'SendSettings')) 'appearance choices stay local'
    Invoke-Element (Wait-Id 'RemindersButton')
    Wait-Id 'RemindersSwitch' | Out-Null
    Close-Settings
}

# Sample the solid part of the selected theme segment, away from its text and outline.
# Checking the radio selection alone would miss a stale brush on an existing control.
function Wait-Accent([string] $Theme, [string] $Hex) {
    # The theme row follows notification settings, below the fold on a 768px display.
    # UIA SetFocus alone can leave it outside the ScrollViewer.
    $viewer = Wait-Id 'SettingsScroll'
    $scroll = Get-Pattern $viewer ([Windows.Automation.ScrollPattern]::Pattern)
    (Wait-Id "theme-$Theme").SetFocus()
    $expected = [Drawing.ColorTranslator]::FromHtml($Hex)
    $image = [Drawing.Bitmap]::new(1, 1)
    $graphics = [Drawing.Graphics]::FromImage($image)
    try {
        Wait-For "$Hex on the $Theme button" {
            $box = (Wait-Id "theme-$Theme").Current.BoundingRectangle
            $view = $viewer.Current.BoundingRectangle
            if ($box.IsEmpty -or $box.Height -lt 24 -or $box.Top -lt $view.Top -or $box.Bottom -gt $view.Bottom) {
                $direction = if (-not $box.IsEmpty -and $box.Height -gt 0 -and $box.Top -lt $view.Top) { 'SmallDecrement' } else { 'SmallIncrement' }
                if ($scroll.Current.VerticallyScrollable) { $scroll.Scroll('NoAmount', $direction) }
                return $false
            }
            if ($box.Width -lt 24) { return $false }
            $graphics.CopyFromScreen([int]$box.Left + 10, [int]($box.Top + $box.Height / 2), 0, 0, $image.Size)
            $pixel = $image.GetPixel(0, 0)
            [Math]::Abs($pixel.R - $expected.R) -le 5 -and
                [Math]::Abs($pixel.G - $expected.G) -le 5 -and
                [Math]::Abs($pixel.B - $expected.B) -le 5
        } | Out-Null
    } finally {
        $graphics.Dispose()
        $image.Dispose()
    }
}

Check 'accent updates live in both themes and contrast is optional' {
    Open-Preferences 'Appearance'
    Wait-Accent 'Default' '#047857'
    Assert (-not (Test-On 'IncreaseContrast')) 'normal contrast by default'
    foreach ($accent in 'emerald', 'cyan', 'blue', 'violet', 'pink', 'graphite') {
        Wait-Id "Accent-$accent" | Out-Null
    }
    Choose-Page 'Blue'
    Wait-Accent 'Default' '#3b66ba'
    Switch-To 'IncreaseContrast' $true
    Save-Screenshot 'settings-contrast-light'
    Choose-Page 'Dark'
    Wait-Accent 'Dark' '#3b66ba'
    Choose-Page 'Violet'
    Wait-Accent 'Dark' '#7458b4'
    Save-Screenshot 'settings-contrast-dark'
    Choose-Page 'System'
    Wait-Accent 'Default' '#7458b4'
}

# A failed pixel check must not prevent the restart test from setting up its own choices.
Check 'set appearance choices for the restart check' {
    Open-Preferences 'Appearance'
    Choose-Page 'System'
    Choose-Page 'Violet'
    if (-not (Test-On 'IncreaseContrast')) { Switch-To 'IncreaseContrast' $true }
}

Check 'appearance preferences survive a restart and reset to the original colours' {
    Open-Preferences 'Appearance'
    try {
        Assert (Test-On 'IncreaseContrast') 'increased contrast after restarting'
        $violet = Get-Pattern (Wait-Id 'Accent-violet') ([Windows.Automation.SelectionItemPattern]::Pattern)
        Assert $violet.Current.IsSelected 'violet after restarting'
        Wait-Accent 'Default' '#7458b4'
    } finally {
        Choose-Page 'System'
        Choose-Page 'Emerald (original)'
        if (Test-On 'IncreaseContrast') { Switch-To 'IncreaseContrast' $false }
    }
    Wait-Accent 'Default' '#047857'
}

Check 'reminder sound and snooze are local and survive reopening Settings' {
    Open-Preferences 'Appearance'
    $sound = Test-On 'PlayReminderSound'
    $duration = Get-Choice 'Reminder snooze'
    try {
        Switch-To 'PlayReminderSound' (-not $sound)
        Choose-Preference 'SnoozeDuration' 'Reminder snooze' '{END}' '1 hour'
        Choose-Page 'Calendar'
        Wait-Event 'Stand-up' | Out-Null
        Open-Preferences 'Appearance'
        Assert ((Test-On 'PlayReminderSound') -ne $sound) 'saved sound choice'
        Assert ((Get-Choice 'Reminder snooze') -eq '1 hour') 'saved snooze choice'
        Choose-Preference 'SnoozeDuration' 'Reminder snooze' '{HOME}{DOWN}' '10 minutes'
        Choose-Preference 'SnoozeDuration' 'Reminder snooze' '{HOME}' '5 minutes'
        Show-SettingsSection 'Region'
        Wait-For 'loaded preferences' { (Find-Id 'timeFormat-12h').Current.IsEnabled } | Out-Null
        Assert (-not (Wait-Id 'SendSettings').Current.IsEnabled) 'local reminder choices do not create unsent account settings'
    } finally {
        Show-SettingsSection 'Appearance'
        if ((Test-On 'PlayReminderSound') -ne $sound) { Switch-To 'PlayReminderSound' $sound }
        if ((Get-Choice 'Reminder snooze') -ne $duration) {
            $keys = @{ '5 minutes' = '{HOME}'; '10 minutes' = '{HOME}{DOWN}'; '1 hour' = '{END}' }
            Choose-Preference 'SnoozeDuration' 'Reminder snooze' $keys[$duration] $duration
        }
    }
}

Check 'Extras and Tasks share the same group preferences' {
    Open-Preferences 'Extras'
    Switch-To 'ShowCompleted' $true
    Wait-Name 'Changes saved on this device only.' | Out-Null
    Wait-For 'task settings ready' { (Find-Id 'ShowCancelled').Current.IsEnabled } | Out-Null
    Open-Section 'Tasks'
    Wait-For 'completed tasks expanded' { Test-On 'CompletedButton' } | Out-Null
    Show-End
    Wait-Line 'Bake bread' | Out-Null
}

Check 'new events use the visible reminder preference and allow removal' {
    Open-Preferences 'CalendarPreferences'
    Wait-For 'loaded preferences' { (Find-Id 'dayStartHour').Current.IsEnabled } | Out-Null
    Choose-Preference 'defaultReminder' 'Default reminder for new events' '{END}' '1 day before'
    Wait-Name 'Changes saved on this device only.' | Out-Null
    Choose-Account 'Log out'
    Wait-Name 'Logging out discards unsent settings and removes your data from this device.' | Out-Null
    Send '{ESC}'
    Choose-Page 'Calendar'
    Invoke-Element (Wait-Id 'NewButton')
    Assert ((Get-Choice 'Reminder 1') -eq '1 day before') 'the saved default'
    Toggle-Element (Wait-Id 'AllDayBox')
    Wait-Id 'ReminderTime1' | Out-Null
    Assert ((Get-Choice 'Reminder 1') -eq '1 day before' -and
        (Wait-Id 'ReminderTime1').Current.HelpText -eq '09:00') 'all-day reminder at nine'
    Invoke-Element (Wait-Id 'RemoveReminder1')
    Wait-Name 'No reminders' | Out-Null
    Toggle-Element (Wait-Id 'AllDayBox')
    Assert (-not (Find-Id 'Reminder1')) 'no alarm after switching back'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
    Open-Preferences
    Wait-For 'unsent preferences ready' { (Find-Id 'SendSettings').Current.IsEnabled } | Out-Null
    Invoke-Element (Wait-Id 'SendSettings')
    Wait-For 'settings confirmed' { -not (Find-Name 'Changes saved on this device only.') } | Out-Null
}

Check 'keyboard navigation in the header and sidebar' {
    (Wait-Name 'Previous month').SetFocus()
    Send '+{TAB}'
    Assert ($auto::FocusedElement.Current.Name -eq 'Skip to content') 'skip link before the sidebar'
    Send '{ENTER}'
    Wait-For 'focus on the calendar toolbar' { $auto::FocusedElement.Current.AutomationId -eq 'TodayButton' } | Out-Null
    (Wait-Id 'ThemeButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Light' $types::MenuItem | Out-Null
    foreach ($step in ('{UP}', 'System'), ('{DOWN}', 'Light'), ('{END}', 'System'), ('{HOME}', 'Light')) {
        Send $step[0]
        Assert ($auto::FocusedElement.Current.Name -eq $step[1]) "focus on $($step[1])"
    }
    Send '{ESC}'
    Wait-For 'focus back on the theme button' { $auto::FocusedElement.Current.AutomationId -eq 'ThemeButton' } | Out-Null
    Send ' '
    Wait-Name 'Light' $types::MenuItem | Out-Null
    Send '{TAB}'
    Wait-For 'Tab to the account button' { $auto::FocusedElement.Current.AutomationId -eq 'AccountButton' } | Out-Null
    (Wait-Name 'Open Personal actions').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Rename' $types::MenuItem | Out-Null
    Send '{DOWN}'
    Assert ($auto::FocusedElement.Current.Name -eq 'Change color') 'skip the disabled default item'
    Send '{ESC}'
    Wait-For 'focus on the row actions' { $auto::FocusedElement.Current.Name -eq 'Open Personal actions' } | Out-Null
}

Check 'the keyboard reaches everything, and everything has a name' {
    Open-Month
    $script:gaps = @()
    (Wait-Id 'NewButton').SetFocus()
    Test-View 'Month' 'Skip to content', 'CalendarItem', 'TasksItem', 'NotesItem', 'ContactsItem', 'SettingsItem', 'CollapseButton', 'ThemeButton',
        'PreviousButton', 'NextButton', 'TodayButton', 'MonthItem', 'SyncButton', 'NewButton', 'Lisbon',
        'Hide Personal', 'AccountButton'
    Send '^2'
    Wait-Name ([DateTime]::Today.AddHours(13).ToString('h:mm tt')) | Out-Null
    Test-View 'Week' 'NewButton', 'PeriodTitle', 'ViewButton', 'WeekItem', 'Search events', 'Stand-up'
    Open-Settings
    Test-View 'Settings' 'RemindersSwitch' | ForEach-Object { ($_ -split ', not on')[0] } # The page behind it is off.
    Close-Settings
    Open-Agenda
    Test-View 'Agenda' 'NewButton', 'AgendaItem', 'Stand-up'
    Open-Event 'Lisbon'
    Test-View 'Event' 'CloseButton', 'DeleteButton', 'SaveButton', 'TitleBox', 'AllDayBox',
        'StartDate', 'EndDate', 'RepeatBox', 'AddReminder', 'LocationBox', 'DescriptionBox'
    Send '{ESC}'
    Wait-Closed
    Open-Event 'Stand-up'
    Show-RepeatOptions
    Test-View 'Repeating event' 'RepeatBox', 'RepeatToggle', 'EndsNever'
    Send '{ESC}'
    Wait-Closed
    Open-Section 'Tasks'
    Assert ((Wait-Line 'Tax return').Current.Name -match 'Money, Zuhause') 'the task row announces its labels'
    Test-View 'Tasks' 'Search tasks', 'NewButton', 'QuickTitle', 'DueButton', 'CompletedButton', 'CancelledButton',
        'Tax return', 'Hide Personal', 'AccountButton'
    Open-Line 'Tax return' 'TitleBox'
    Test-View 'Task' 'CloseButton', 'TitleBox', 'DueTimeBox', 'StatusBox', 'PlaceBox', 'LinkBox', 'PriorityBox', 'LabelsBox', 'NotesBox'
    Send '{ESC}'
    Wait-Closed
    Open-Section 'Contacts'
    Test-View 'Contacts' 'Search contacts', 'NewButton', 'Beispiel Sanitär GmbH', 'Hide Personal', 'AccountButton'
    Open-Line 'Ada Lovelace' 'GivenBox'
    Invoke-Element (Wait-Id 'AddAddressButton')
    Test-View 'Contact' 'CloseButton', 'PhotoButton', 'GivenBox', 'AddPhoneButton', 'AddAddressButton', 'CompanyBox',
        'NotesBox', 'FavoriteBox', 'Phone number', 'Street', 'Remove address', 'MiddleBox', 'AddDepartmentButton',
        'PO box', 'Address line 2', 'DetailsButton', 'MoreButton'
    Assert-NoGaps
}

Check 'the same for notes, questions and signing in' {
    $script:gaps = @()
    Switch-Account 'kept'
    $unreadable = 'Changes on this device could not be read.'
    Wait-Name $unreadable | Out-Null
    Test-View 'Notes' 'WaitingButton', 'CloseButton', 'NewButton'
    Invoke-Element (Get-NoteButton $unreadable 'CloseButton' 'Close')
    Wait-Name 'Discard changes?' | Out-Null
    Test-View 'Question' 'Discard', 'Cancel' | ForEach-Object { ($_ -split ', not on')[0] } # The page behind it is off.
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'the question to go' { -not (Find-Name 'Discard changes?') } | Out-Null

    Log-Out
    Invoke-Element (Wait-Name 'Log out anyway' $types::Button)
    Invoke-Element (Wait-Id 'AdvancedSettings')
    Wait-Id 'ServerField' | Out-Null
    Test-View 'Sign-in' 'SignInTheme', 'NameField', 'PasswordField', 'RevealPassword', 'ForgotPassword', 'RememberBox', 'AdvancedSettings', 'ServerField', 'SignInButton', 'SignUpLink'
    Invoke-Element (Wait-Name 'Use SilentSuite instead' $types::Button)
    Wait-For 'return to hosted sign-in' {
        -not (Find-Id 'ServerField') -and (Find-Id 'SignInButton').Current.Name -eq 'Log in'
    } | Out-Null
    Send-Name 'two-factor'
    Wait-Id 'CodeField' | Out-Null
    Test-View 'Code' 'CodeField', 'MethodButton', 'ConfirmButton', 'BackButton'
    Assert-NoGaps
}

Set-Theme $false
Check 'dark mode' {
    Open-Month
    Save-Screenshot 'month-dark'
    Open-Event 'Lisbon'
    Save-Screenshot 'editor-dark'
    Send '{ESC}'
    Wait-Closed
    Open-Section 'Tasks'
    Save-Screenshot 'tasks-dark'
    Open-Section 'Contacts'
    Save-Screenshot 'contacts-dark'
    Open-Line 'Ada Lovelace' 'GivenBox'
    Save-Screenshot 'contact-dark'
}
Set-Theme $true

$culture = Get-Culture
Set-Culture de-DE
Check 'weeks that start on Monday and 24-hour times' {
    Open-Preferences
    Wait-For 'loaded preferences' { (Find-Id 'timeFormat-24h').Current.IsEnabled } | Out-Null
    Choose-Page '24-hour'
    Wait-Name 'Changes saved on this device only.' | Out-Null
    Choose-Page 'Calendar'
    (Wait-Id 'NewButton').SetFocus()
    Send '^2'
    Wait-Name '13:00' | Out-Null
    $monday = Search ([Windows.Automation.PropertyCondition]::new($auto::ControlTypeProperty, $types::Text)) |
        Where-Object { $_.Current.Name -match '^(Mo|So)\.? \d+$' } | Sort-Object { $_.Current.BoundingRectangle.X }
    Assert ($monday[0].Current.Name.StartsWith('Mo')) 'Monday first'
    Save-Screenshot 'week-german-formats'
    Open-Section 'Tasks'
    Open-Line 'Tax return' 'DueTimeBox'
    Set-Text 'DueTimeBox' '16:30'
    Assert ((Get-Choice 'Reminder') -eq 'At due time') '24-hour due time accepted'
    Save-Editor
    Open-Line 'Tax return' 'DueTimeBox'
    Assert ((Get-Text 'DueTimeBox') -eq '16:30') '24-hour due time reopens unchanged'
}
Set-Culture $culture

if ($script:failed) { throw "$($script:failed) checks failed" }
