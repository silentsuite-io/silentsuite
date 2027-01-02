# SPDX-License-Identifier: AGPL-3.0-only
# Uses the app with a real account on the repo's own sync server. The other client is the library the
# web app uses. real.mjs starts the server and this script.
param(
    [Parameter(Mandatory)] [string] $App,
    [Parameter(Mandatory)] [string] $Out,
    [Parameter(Mandatory)] [string] $ProcessList
)
. "$PSScriptRoot/helpers.ps1"
$PSNativeCommandUseErrorActionPreference = $true
$ready = { Wait-Id 'NameField' | Out-Null }
$otherClient = Resolve-Path "$PSScriptRoot/../../core/tests/second-client.mjs"
$folder = "$env:LOCALAPPDATA/SilentSuite Desktop Test"
$lose = "$env:SS_FIXTURE_WORK/lose" # What does not come through to the app, see real.mjs.

# An event of the other client, at ten in the morning in Berlin.
function New-Text([string] $Title, [DateTime] $Day = [DateTime]::Today, [string[]] $More) {
    $date = $Day.ToString('yyyyMMdd')
    $lines = @('BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', "UID:$([guid]::NewGuid())", "SUMMARY:$Title",
        "DTSTART;TZID=Europe/Berlin:${date}T100000", "DTEND;TZID=Europe/Berlin:${date}T110000") +
        $More + @('END:VEVENT', 'END:VCALENDAR', '')
    ($lines | Where-Object { $null -ne $_ }) -join "`r`n"
}

# The events the other client finds on the server that contain this text. With 'tasks' or 'contacts'
# those instead.
function Get-Stored([string] $Text, [string] $List) {
    node $otherClient @($List | Where-Object { $_ }) show | ConvertFrom-Json | ForEach-Object { $_ } |
        Where-Object { $_.content.Contains($Text) }
}

# A change goes to the server a little later if the app was not connected yet.
function Wait-Stored([string] $Text, [string] $List) {
    Wait-For "'$Text' on the server" { Get-Stored $Text $List } 70 | Out-Null
    Assert (@(Get-Stored $Text $List).Count -eq 1) "'$Text' only once on the server"
}

# What this app has no field for, as other apps write it.
$unknown = 'X-OTHER;X-A=1:kept'

function New-TaskText([string] $Title) {
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VTODO', "UID:$([guid]::NewGuid())", "SUMMARY:$Title", $unknown,
        'END:VTODO', 'END:VCALENDAR', '' -join "`r`n"
}

$photo = [Convert]::ToBase64String([IO.File]::ReadAllBytes((Resolve-Path "$PSScriptRoot/../../core/src/fake/photo.jpg")))
function New-ContactText([string] $Given, [string] $Family) {
    'BEGIN:VCARD', 'VERSION:3.0', "UID:$([guid]::NewGuid())", "FN:$Given $Family", "N:${Family};${Given};;;",
        'item1.TEL:+49 30 1', 'item1.X-ABLabel:Boat', "PHOTO;ENCODING=b;TYPE=JPEG:$photo", $unknown,
        'END:VCARD', '' -join "`r`n"
}

$whole = 'FN:Ada Lovelace', 'N:Lovelace;Ada;;;', 'item1.TEL:+49 30 1', 'item1.X-ABLabel:Boat',
    "PHOTO;ENCODING=b;TYPE=JPEG:$photo", 'item2.URL;TYPE=archive:https://example.test/ada', 'X-SKYPE;LANGUAGE=it:changed'

# The one that the other client made still is the same item and has all that this app does not show.
function Assert-Whole([string] $List, [string] $Uid, [string[]] $Lines) {
    $stored = @(Get-Stored $unknown $List | Where-Object { $_.uid -eq $Uid })
    Assert ($stored.Count -eq 1) 'the same item with the unknown line'
    Assert $stored[0].meta.other.kept 'the unknown entry beside it'
    foreach ($line in $Lines) { Assert (($stored[0].content -split "`r`n") -contains $line) "the line '$line'" }
}

# Nothing waits any more.
function Wait-Synced {
    Wait-For 'the end of the sync' { (Get-Sync) -match '^Synced [^(]*$' } 70 | Out-Null
}

function Set-Server {
    Set-Text 'NameField' $env:SS_FIXTURE_USER
    Invoke-Element (Wait-Id 'AdvancedSettings')
    Set-Text 'ServerField' $env:SS_FIXTURE_SERVER
    Wait-Name 'Log in to own server' $types::Button | Out-Null
}

# Typed, because a password box takes no text from UI Automation.
function Send-Password([string] $Password) {
    (Wait-Id 'PasswordField').SetFocus()
    Send "^a$Password{ENTER}"
}

function Send-RecoveryCode([string] $Code) {
    Wait-Id 'CodeField' | Out-Null
    Invoke-Element (Wait-Name 'Use a recovery code')
    Submit-FixtureCode $Code
}

function Submit-FixtureCode([string] $Code) {
    # A failure while the sign-in field is populated must suppress screenshots
    # and UI Automation dumps. Restore diagnostics only after the field is gone.
    $before = $script:privateView
    $script:privateView = $true
    Set-Text 'CodeField' $Code
    Invoke-Element (Wait-Id 'ConfirmButton')
    Wait-For 'sign-in code field closed' { -not (Find-Id 'CodeField') } | Out-Null
    $script:privateView = $before
}

function Save-As([string] $Title, [string] $Which) {
    Set-Text 'TitleBox' $Title
    Invoke-Element (Wait-Id 'SaveButton')
    if ($Which) { Invoke-Element (Wait-Name $Which $types::Button) }
}

function Send-SignOut {
    Log-Out
}

function Exit-Account {
    Send-SignOut
    Wait-Id 'NameField' | Out-Null
}

# The folder has the lock, files of key fingerprints and what is named here: the session, the offline
# copy, or the note that a sign-out is not finished. None is readable.
function Assert-Disk([string[]] $More) {
    $files = @(Get-ChildItem $folder -Recurse -File)
    $names = @($files | Where-Object { $_.FullName -notlike '*\collection-keys\*' } | ForEach-Object {
            switch -Wildcard ($_.FullName) {
                '*\offline\*.db*' { 'copy' }
                '*\offline\*.device' { 'device' }
                '*\offline\*.wipe' { 'wipe' }
                default { Split-Path $_ -Leaf }
            }
        } | Sort-Object -Unique)
    $expected = @(@('lock') + $More | Where-Object { $_ } | Sort-Object)
    Assert (($names -join ' ') -eq ($expected -join ' ')) "$expected on the disk, not $names"
    $secrets = 'Kept', 'Fixture calendar', 'Fixture tasks', 'Fixture contacts', 'Fixture notes', $env:SS_FIXTURE_USER, $env:SS_FIXTURE_PASSWORD, $env:SS_FIXTURE_DIRECT,
        $env:SS_FIXTURE_SERVER
    foreach ($file in $files) {
        if ($file.Name -eq 'lock') { Assert ($file.Length -eq 0) 'an empty lock file'; continue }
        $text = "$(Get-Content $file.FullName -Raw -Encoding latin1)"
        # Not which one: this goes to a public log.
        Assert (-not ($secrets | Where-Object { $text.Contains($_) })) 'no account data in the file'
    }
}

node $otherClient signup
$alarmLines = @(
    'DESCRIPTION:Bring drawings', 'CATEGORIES:Work,Trip',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT5M', 'DESCRIPTION:First', 'END:VALARM',
    'BEGIN:VALARM', 'ACTION:AUDIO', 'TRIGGER:-PT30M', 'X-KEEP:original', 'END:VALARM',
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT60M', 'DESCRIPTION:Last', 'END:VALARM'
)
$uid = New-Text 'Müller 日本' ([DateTime]::Today) $alarmLines | node $otherClient add

Check 'a real account from sign-in to sign-out' {
    Assert (-not (Find-Id 'NewButton')) 'no calendar before the sign-in'
    Set-Server
    Send-Password 'wrong'
    Wait-Name 'Wrong name or password.' | Out-Null
    $sample = "$env:SS_FIXTURE_WORK/provider-event.ics"
    try {
        $eventText = (New-Text 'Studio visit').Replace('T100000', 'T140000').Replace('T110000', 'T150000')
        Set-Content -LiteralPath $sample -Value $eventText -Encoding utf8NoBOM -NoNewline
        Send-Password $env:SS_FIXTURE_PASSWORD
        Wait-Event 'Müller 日本' | Out-Null
        Wait-Name 'Fixture calendar' | Out-Null
        Save-Screenshot 'real-week'
        Wait-Synced
        Wait-For 'calendar connections checked before opening Settings' {
            Test-Path "$env:SS_FIXTURE_WORK/connection-checks"
        } | Out-Null
        $source = Wait-Id 'ProviderCalendar0'
        Assert ($source.Current.Name -eq 'Fixture provider' -and $source.Current.HelpText -like '*Pending changes (2)*') 'own-server source status'
        Open-Event 'Studio visit'
        Wait-Name 'Connected event · View only' | Out-Null
        Wait-Name 'Event (read-only)' | Out-Null
        Assert (-not (Find-Id 'SaveButton') -and -not (Find-Id 'DeleteButton')) 'provider preview only'
        Save-Screenshot 'real-connected-event'
        Invoke-Element (Wait-Id 'CloseButton')
        Wait-Closed
    } finally { Remove-Item -LiteralPath $sample -ErrorAction Ignore }
    $script:privateView = $true
    Open-Preferences 'Security'
    Wait-For 'enrollment is available after sync' { (Find-Id 'EnableTwoFactor').Current.IsEnabled } | Out-Null
    Assert (-not (Find-Id 'ReplaceCodes') -and -not (Find-Id 'DisableTwoFactor')) 'only setup before enrollment'
    (Wait-Id 'EnableTwoFactor').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Turn on two-factor authentication?' | Out-Null
    Assert (-not (Find-Id 'SecurityFactor')) 'setup asks before requesting a key'
    Send '{ESC}'
    Wait-For 'setup dismissed with Escape' {
        -not (Find-Name 'Turn on two-factor authentication?') -and (Find-Id 'EnableTwoFactor').Current.IsEnabled
    } | Out-Null
    Invoke-Element (Wait-Id 'EnableTwoFactor')
    Wait-Name 'Turn on two-factor authentication?' | Out-Null
    (Get-Frame).Close()
    Wait-For 'setup cancelled before requesting a key' {
        -not (Find-Name 'Turn on two-factor authentication?') -and (Find-Id 'EnableTwoFactor').Current.IsEnabled
    } | Out-Null
    Assert (-not (Test-Path "$env:SS_FIXTURE_WORK/unexpected-security-write")) 'no setup request'
    Choose-Page 'Calendar'
    Wait-Event 'Müller 日本' | Out-Null
    $script:privateView = $false
    (Wait-Id 'NewButton').SetFocus()
    Send '^3' # The agenda has room for all events of a day.

    Wait-For 'agenda notes and both labels' {
        Get-Events 'Müller 日本' | Where-Object { $_.Current.HelpText -match 'Bring drawings.*Work, Trip' }
    } | Out-Null
    Save-Screenshot 'real-agenda-labels'

    Open-Event 'Müller 日本'
    Wait-Id 'ImportedReminder2' | Out-Null
    Assert (-not (Find-Id 'RemoveReminder2') -and -not (Find-Id 'Reminder2')) 'an imported alarm cannot be edited or removed'
    Invoke-Element (Wait-Id 'RemoveReminder1')
    Wait-Id 'ImportedReminder1' | Out-Null
    Select-Item 'Reminder2' 'Custom…'
    Set-Text 'ReminderMinutes2' '45'
    Save-Editor
    $alarms = (Get-Stored 'X-KEEP:original').content
    Assert ($alarms.Contains('ACTION:AUDIO') -and $alarms.Contains('X-KEEP:original') -and
        $alarms.Contains('TRIGGER:-PT30M') -and $alarms.Contains('TRIGGER:-PT45M') -and
        ([regex]::Matches($alarms, 'BEGIN:VALARM')).Count -eq 2) 'earlier removal kept the imported alarm and updated the last row'

    # Without a word from the user: the core looks every 30 seconds.
    New-Text 'Renamed' | node $otherClient edit $uid | Out-Null
    Wait-For 'the change from the other client' { Get-Events 'Renamed' } 50 | Out-Null
    Assert (-not (Get-Events 'Müller 日本')) 'no event with the old title'
    node $otherClient delete $uid | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'the event to go' { -not (Get-Events 'Renamed') } | Out-Null

    # New, changed and deleted here.
    New-Event 'Made here'
    Wait-Closed
    Wait-Event 'Made here' | Out-Null
    Assert (@(Get-Stored 'SUMMARY:Made here').Count -eq 1) 'the new event on the server'
    Assert ((Get-Stored 'SUMMARY:Made here').content.Contains('TRIGGER:-PT15M')) 'stored default alarm'
    Open-Event 'Made here'
    Assert ((Get-Choice 'Reminder 1') -eq '15 minutes before' -and -not (Find-Id 'Reminder2')) 'editing cannot add a second default alarm'
    Save-As 'Changed here'
    Wait-Closed
    Wait-Event 'Changed here' | Out-Null
    Assert (@(Get-Stored 'SUMMARY:Changed here').Count -eq 1) 'the change on the server'
    Assert (-not (Get-Stored 'SUMMARY:Made here')) 'the same event on the server'
    Assert ((Get-Stored 'SUMMARY:Changed here').content.Contains('TRIGGER:-PT15M')) 'existing alarm preserved'
    Open-Event 'Changed here'
    Toggle-Element (Wait-Id 'AllDayBox')
    Wait-Id 'ReminderTime1' | Out-Null
    Invoke-Element (Wait-Id 'AddReminder')
    Select-Item 'Reminder2' '1 day before'
    Save-Editor
    $alarms = (Get-Stored 'SUMMARY:Changed here').content
    Assert ($alarms.Contains('TRIGGER;X-SILENTSUITE-LOCAL=TRUE:PT9H') -and
        $alarms.Contains('TRIGGER;X-SILENTSUITE-LOCAL=TRUE:-PT15H')) 'both local 09:00 alarms'
    Open-Event 'Changed here'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete event' $types::MenuItem)
    Wait-Closed
    Assert (-not (Get-Stored 'SUMMARY:Changed here')) 'no deleted event on the server'

    # One and all of a series.
    $first = [DateTime]::new([DateTime]::Today.Year, [DateTime]::Today.Month, 1)
    New-Text 'Series' $first 'RRULE:FREQ=DAILY;COUNT=5' | node $otherClient add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'the series' { @(Get-Events 'Series').Count -eq 5 } | Out-Null
    Open-Event 'Series'
    Save-As 'Single' 'This event'
    Wait-Closed
    Wait-Event 'Single' | Out-Null
    Assert (@(Get-Events 'Series').Count -eq 4) 'four others'
    Open-Event 'Series'
    Save-As 'Renamed series' 'All events'
    Wait-Closed
    Wait-For 'the renamed series' { @(Get-Events 'Renamed series').Count -eq 4 } | Out-Null
    Assert (@(Get-Stored 'SUMMARY:Renamed series').Count -eq 1) 'the series on the server'
    Assert (@(Get-Stored 'SUMMARY:Single').Count -eq 1) 'the single event on the server'

    # Someone else is faster.
    $uid = New-Text 'Disputed' | node $otherClient add
    Invoke-Element (Wait-Id 'SyncButton')
    Open-Event 'Disputed'
    New-Text 'Theirs' | node $otherClient edit $uid | Out-Null
    Set-Content $lose 'lists' # So the app cannot fetch their version.
    Save-As 'Mine'
    $reload = Wait-Name 'Discard and reload' $types::Button
    Assert ((Get-Text 'TitleBox') -eq 'Mine') 'the typed title'
    Assert (-not (Get-Stored 'SUMMARY:Mine')) 'their version on the server'
    Invoke-Element $reload
    $reload = Wait-For 'the end of the wait' {
        if (Find-Name 'The other version is not here yet. Try again.') { Find-Name 'Discard and reload' $types::Button }
    }
    Assert ((Get-Text 'TitleBox') -eq 'Mine') 'the typed title without their version'
    Remove-Item $lose
    Invoke-Element $reload
    Wait-For 'their title' { (Get-Text 'TitleBox') -eq 'Theirs' } | Out-Null

    # Two-factor sign-in is turned on elsewhere, which ends this session with the editor open.
    $script:codes = @(node $otherClient two-factor)
    Save-As 'Kept'
    Wait-Name 'Your session ended. Sign in to save.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Kept') 'the typed title after the session ended'
    Save-Screenshot 'real-session-ended'
    Invoke-Element (Wait-Name 'Sign in' $types::Button)
    Wait-Id 'PasswordField' | Out-Null
    Assert ((Get-Text 'NameField') -eq $env:SS_FIXTURE_USER) 'the name filled in'
    Assert ((Get-Text 'ServerField') -eq $env:SS_FIXTURE_SERVER) 'the server filled in'
    Send-Password $env:SS_FIXTURE_PASSWORD
    Wait-Id 'CodeField' | Out-Null
    Invoke-Element (Wait-Name 'Use a recovery code')
    Set-Text 'CodeField' '0000-0000-0000-0000'
    Invoke-Element (Wait-Id 'ConfirmButton')
    Wait-Name 'Wrong code.' | Out-Null
    Submit-FixtureCode $script:codes[0]
    Wait-For 'the editor as it was' { (Get-Text 'TitleBox') -eq 'Kept' } | Out-Null
    # The core has to read the calendars again before it can save.
    Wait-For 'the editor to save' {
        $save = Find-Id 'SaveButton'
        if ($save -and $save.Current.IsEnabled) { Invoke-Element $save }
        Start-Sleep -Milliseconds 500
        -not (Find-Id 'TitleBox')
    } | Out-Null
    Wait-Event 'Kept' | Out-Null
    Wait-Stored 'SUMMARY:Kept'
    Assert (-not (Find-Name 'Your session ended. Sign in to sync and make changes.')) 'no note'

    # A second start ends at once and shows the first window again.
    $frame = Get-Pattern $script:window ([Windows.Automation.WindowPattern]::Pattern)
    $frame.SetWindowVisualState([Windows.Automation.WindowVisualState]::Minimized)
    $second = Start-Process $App -PassThru
    Add-Content $ProcessList $second.Id
    Assert ($second.WaitForExit(15000)) 'the second start to end'
    Assert ($second.ExitCode -eq 0) "exit code 0, not $($second.ExitCode)"
    Wait-For 'the window' {
        $frame.Current.WindowVisualState -ne [Windows.Automation.WindowVisualState]::Minimized
    } | Out-Null
    Wait-Event 'Kept' | Out-Null

    Assert (Test-Path "$folder/session") 'a stored session'
    Exit-Account
    Assert ((Get-Text 'NameField') -eq '') 'an empty name'
    Assert-Disk
}

Check 'signing in to stay signed in' {
    Set-Server
    Send-Password $env:SS_FIXTURE_PASSWORD
    Send-RecoveryCode $script:codes[1]
    Wait-Event 'Kept' | Out-Null
    Wait-Synced
    Open-Preferences 'Experimental'
    Wait-OfflineCopy $false
    Choose-Page 'Calendar'
    Open-Event 'Kept'
    Set-Text 'LocationBox' 'Room 4'
    Set-Content $lose 'everything'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-For 'one edit queued without an offline copy' { (Get-Sync) -match '^Offline \(1 queued\)' } | Out-Null
    Wait-Event 'Kept' | Out-Null
    Assert (-not (Find-Id 'UnavailableText')) 'losing the connection keeps data loaded in this session'
    Open-Preferences 'Extras'
    Wait-Name 'Birthdays state is unavailable.' | Out-Null
    Assert (-not (Wait-Id 'BirthdaysCalendar').Current.IsEnabled) 'no birthday changes with a pending edit offline'
    Show-SettingsSection 'Security'
    Wait-Name "Couldn't check two-factor status." | Out-Null
    Assert (-not (Find-Id 'EnableTwoFactor') -and -not (Find-Id 'ReplaceCodes') -and
        -not (Find-Id 'DisableTwoFactor')) 'no security actions while offline with pending changes'
}

$ready = { Wait-For 'offline restart with one edit' { (Get-Sync) -match '^Offline \(1 queued\)' } | Out-Null }
Check 'an offline restart without a copy explains the missing lists and preserves the queue' {
    foreach ($section in 'Calendar', 'Tasks', 'Contacts', 'Notes') {
        Choose-Page $section
        Wait-Name "You’re offline. Reconnect to load your data. 1 change is pending." | Out-Null
        Assert (-not (Find-Id 'NewButton')) "$section does not show a misleading empty view"
    }
    Save-Screenshot 'real-offline-no-copy'
    Open-Preferences 'Experimental'
    Wait-OfflineCopy $false
    Assert (-not (Find-Id 'UnavailableText')) 'Settings stays reachable without data'
    Choose-Page 'Calendar'
    Wait-Id 'UnavailableText' | Out-Null
    Assert (-not (Get-Stored 'LOCATION:Room 4')) 'the queued edit has not reached the server'
    Remove-Item $lose
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Synced
    Wait-Event 'Kept' | Out-Null
    Assert (-not (Find-Id 'UnavailableText')) 'the calendar returns on reconnect'
    Wait-Stored 'LOCATION:Room 4'
    Assert (@(Get-Stored 'SUMMARY:Kept').Count -eq 1) 'the edited event was not duplicated'

    # The following offline restarts need synced records, not just a remembered session.
    Open-Preferences 'Experimental'
    Wait-OfflineCopy $false
    Switch-To 'KeepOfflineCopy' $true
    Wait-OfflineCopy $true
    Wait-For 'last sync shown for the saved copy' { (Find-Id 'CopyMessage').Current.Name -like 'Offline copy enabled. Last synced *' } | Out-Null
}

Remove-Item $lose -ErrorAction Ignore
$ready = { Wait-Event 'Kept' | Out-Null; Wait-Synced }
Check 'the next start is signed in and can save' {
    Assert-Disk 'copy', 'session'
    Open-Preferences 'Experimental'
    Wait-OfflineCopy $true
    Choose-Page 'Calendar'
    Wait-Event 'Kept' | Out-Null
    # The session is too old, so the core renews it, and only the new one opens the app again.
    node $otherClient expire
    Open-Event 'Kept'
    Set-Text 'LocationBox' 'Room 5'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Assert (@(Get-Stored 'LOCATION:Room 5').Count -eq 1) 'the change on the server'
    Assert ([int](node $otherClient renewals) -ge 1) 'a renewed session'
}

Check 'the renewed session is stored too' {
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'the end of the sync' { (Get-Sync).StartsWith('Synced') } | Out-Null
    Assert (-not (Find-Id 'SignInButton')) 'no ended session'
}

Check 'a save whose answer was lost settles by itself' {
    Set-Content $lose 'answers'
    New-Event 'Lost answer'
    Wait-Closed
    Wait-For 'the sync to say so' { (Get-Sync) -match '^Offline \(1 queued\)' } | Out-Null
    Assert (@(Get-Stored 'SUMMARY:Lost answer').Count -eq 1) 'the event on the server'
    Remove-Item $lose
    # Without a word from the user: the core looks every 30 seconds.
    Wait-Synced
    Assert (-not (Find-Id 'WaitingButton')) 'no note'
    Wait-Event 'Lost answer' | Out-Null
    Assert (@(Get-Stored 'SUMMARY:Lost answer').Count -eq 1) 'one event'
}

Set-Content $lose 'everything'
$ready = {
    (Wait-Id 'NewButton').SetFocus()
    Send '^3' # The agenda has room for all events of a day.
    Wait-Event 'Kept' | Out-Null
}
Check 'a start without a connection shows the calendar and keeps changes' {
    Wait-For 'the sync to say so' { (Get-Sync) -match '^Offline( ·|$)' } | Out-Null
    Save-Screenshot 'real-offline'
    Open-Preferences 'Experimental'
    Wait-OfflineCopy $true
    Wait-For 'last saved data while offline' { (Find-Id 'CopyMessage').Current.Name -like 'Offline. Showing the last saved data.*' } | Out-Null
    Choose-Page 'Calendar'
    Open-Event 'Kept'
    Set-Text 'LocationBox' 'Room 5b'
    Wait-Name 'No reminders' | Out-Null
    Invoke-Element (Wait-Id 'AddReminder')
    Select-Item 'Reminder1' 'Custom…'
    Set-Text 'ReminderMinutes1' '45'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    New-Event 'Made offline'
    Wait-Closed
    Wait-Event 'Made offline' | Out-Null
    Open-Event 'Lost answer'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete event' $types::MenuItem)
    Wait-Closed
    Wait-For 'the event to go' { -not (Get-Events 'Lost answer') } | Out-Null
    Wait-For 'the count' { (Get-Sync) -match '^Offline \(3 queued\)' } | Out-Null
    Open-Preferences 'Experimental'
    Switch-To 'KeepOfflineCopy' $false
    Wait-OfflineCopy $false
    Wait-For 'three edits still queued with the copy off' { (Get-Sync) -match '^Offline \(3 queued\)' } | Out-Null
    # Opt back in before the next offline start. It checks all three edits and their delivery.
    Switch-To 'KeepOfflineCopy' $true
    Wait-OfflineCopy $true
    Assert-Disk 'copy', 'session'
    # All three are stored, so the window closes without a question.
}

Check 'changes that wait outlast a restart and are sent once' {
    Wait-For 'the count' { (Get-Sync) -match '^Offline \(3 queued\)' } | Out-Null
    Wait-Event 'Made offline' | Out-Null
    Assert (-not (Get-Events 'Lost answer')) 'the deleted event is still gone'
    Assert (-not (Find-Id 'WaitingButton')) 'no note, because nothing is wrong'
    Open-Event 'Kept'
    Assert ((Get-Text 'LocationBox') -eq 'Room 5b') 'the change from before'
    Assert ((Get-Text 'ReminderMinutes1') -eq '45' -and -not (Find-Id 'Reminder2')) 'one edited reminder after offline restart'
    Send '{ESC}'
    Wait-Closed
    Assert (-not (Get-Stored 'Room 5b') -and -not (Get-Stored 'SUMMARY:Made offline')) 'nothing on the server yet'

    Open-Preferences 'Import'
    Wait-Name 'Resolve unsaved changes or sync pending edits before clearing or deleting.' | Out-Null
    Wait-For 'the offline list read to finish' { -not (Find-Id 'ImportStatus') -and (Find-Id 'ImportEvent') } | Out-Null
    # A list that has not loaded its item pages yet is omitted until sync.
    $offlineClear = Find-Id 'ClearEvent0'
    if ($offlineClear) { Assert (-not $offlineClear.Current.IsEnabled) 'offline clear unavailable' }
    Remove-Item $lose
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Synced
    Wait-For 'calendar can be cleared without leaving Import' { (Find-Id 'ClearEvent0').Current.IsEnabled } 70 | Out-Null
    Choose-Page 'Calendar'
    Wait-Event 'Made offline' | Out-Null
    Wait-Stored 'LOCATION:Room 5b'
    $sent = (Get-Stored 'SUMMARY:Kept').content
    Assert ($sent.Contains('TRIGGER:-PT45M') -and ([regex]::Matches($sent, 'BEGIN:VALARM')).Count -eq 1) 'queued alarm arrived once'
    Wait-Stored 'SUMMARY:Made offline'
    Assert (-not (Get-Stored 'SUMMARY:Lost answer')) 'the deleted event is gone on the server'
    Assert (@(Get-Stored 'SUMMARY:Kept').Count -eq 1) 'one changed event'
    Assert (@(Get-Events 'Made offline').Count -eq 1) 'one new event'
    Assert (-not (Find-Id 'WaitingButton')) 'no note'
}
Remove-Item $lose -ErrorAction Ignore # If the check before has failed.

Check 'a new event that the server has after all is not made twice' {
    Wait-Synced
    Set-Content $lose 'answers'
    New-Event 'Unclear'
    Wait-Closed
    Wait-For 'the sync to say so' { (Get-Sync) -match '^Offline \(1 queued\)' } | Out-Null
    Set-Content $lose 'unreadable'
    # After three answers that nobody can read the core gives up.
    Wait-For 'the note' {
        Invoke-Element (Wait-Id 'SyncButton')
        Start-Sleep -Seconds 2
        Find-Name "$([char]0x201C)Unclear$([char]0x201D) was not saved."
    } 120 | Out-Null
    Invoke-Element (Wait-Name 'Open' $types::Button)
    Set-Text 'TitleBox' 'Unclear and more'
    Set-Content $lose 'everything'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'The server cannot be reached.' | Out-Null
    Remove-Item $lose
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'This event was saved already. Copy your changes, then open it again.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Unclear and more') 'the typed title'
    Assert (-not (Find-Id 'SaveButton')) 'no way to make a second one'
    Save-Screenshot 'real-saved-already'
    Send '^s'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
    Wait-Event 'Unclear' | Out-Null
    Assert (@(Get-Events 'Unclear').Count -eq 1) 'one event'
    Assert (@(Get-Stored 'SUMMARY:Unclear').Count -eq 1) 'one event on the server'
    Open-Event 'Unclear'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete event' $types::MenuItem)
    Wait-Closed
    Wait-Synced
}
Remove-Item $lose -ErrorAction Ignore

$ready = { Wait-Synced }
Check 'a default reminder is kept on this device' {
    Open-Preferences 'CalendarPreferences'
    Wait-For 'loaded preferences' { (Find-Id 'dayStartHour').Current.IsEnabled } | Out-Null
    Choose-Preference 'defaultReminder' 'Default reminder for new events' '{END}' '1 day before'
}

Set-Content $lose 'hold-sync'
$ready = {
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    Wait-Event 'Kept' | Out-Null
}
Check 'a new event gets the default reminder before the server answers' {
    Invoke-Element (Wait-Id 'NewButton')
    Assert ((Get-Choice 'Reminder 1') -eq '1 day before') 'the default without an answer'
    Assert (-not (Get-Sync).StartsWith('Synced')) 'the server has not answered'
    Send '{ESC}'
    Wait-Closed
    Remove-Item $lose
    Wait-Synced
    Open-Preferences 'CalendarPreferences'
    Wait-For 'loaded preferences' { (Find-Id 'dayStartHour').Current.IsEnabled } | Out-Null
    Choose-Preference 'defaultReminder' 'Default reminder for new events' '{HOME}{DOWN 2}' '15 minutes before'
}
Remove-Item $lose -ErrorAction Ignore

$ready = { Wait-Synced }
Check 'event time zones keep wall times and imported identifiers on the server' {
    Wait-Event 'Kept' | Out-Null
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'New zoned event'
    Choose-FirstZone
    Save-Editor
    Wait-Synced
    $made = (Get-Stored 'SUMMARY:New zoned event').content
    Assert ($made.Contains('DTSTART;TZID=Africa/Abidjan:') -and $made.Contains('DTEND;TZID=Africa/Abidjan:')) 'new event keeps chosen zone'

    $day = [DateTime]::new([DateTime]::Today.Year, [DateTime]::Today.Month, 12)
    $date = $day.ToString('yyyyMMdd')
    New-Text 'Zone change' $day | node $otherClient add | Out-Null
    (New-Text 'No zone' $day).Replace(';TZID=Europe/Berlin', '') | node $otherClient add | Out-Null
    (New-Text 'Offset time' $day).Replace('Europe/Berlin', '+0530') | node $otherClient add | Out-Null
    (New-Text 'Legacy time' $day 'RRULE:FREQ=DAILY;COUNT=3').Replace('Europe/Berlin', 'Example/Legacy_Zone') |
        node $otherClient add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Open-Event 'Zone change'
    Wait-For 'Berlin event' { (Get-Choice 'Event time zone') -eq 'Europe/Berlin' } | Out-Null
    Choose-FirstZone
    Save-Editor
    Wait-Synced
    $changed = (Get-Stored 'SUMMARY:Zone change').content
    Assert ($changed.Contains("DTSTART;TZID=Africa/Abidjan:${date}T100000") -and
        $changed.Contains("DTEND;TZID=Africa/Abidjan:${date}T110000")) 'only the zone changed'
    Open-Event 'Zone change'
    Wait-For 'stored event zone' { (Get-Choice 'Event time zone') -eq 'Africa/Abidjan' } | Out-Null
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed

    Open-Event 'No zone'
    Wait-For 'floating time' { (Get-Choice 'Event time zone') -eq 'Floating time' } | Out-Null
    Save-As 'Still floating'
    Wait-Closed
    $floating = (Get-Stored 'SUMMARY:Still floating').content
    Assert (($floating -split "`r`n") -contains "DTSTART:${date}T100000") 'floating title edit keeps no zone'
    Open-Event 'Offset time'
    Wait-For 'numeric offset available' { (Get-Choice 'Event time zone') -eq '+0530' } | Out-Null
    Invoke-Element (Wait-Id 'AddReminder')
    Save-Editor
    $offset = (Get-Stored 'SUMMARY:Offset time').content
    Assert ($offset.Contains('TZID=+0530') -and $offset.Contains('BEGIN:VALARM')) 'fixed offsets allow alarm edits'

    Open-Event 'Legacy time'
    Wait-For 'raw imported time zone' { (Get-Choice 'Event time zone') -eq 'Example/Legacy_Zone' } | Out-Null
    $warning = 'This time zone is not recognized. Keep the schedule and reminders unchanged. For recurring events, edit the text for all events.'
    Invoke-Element (Wait-Id 'AddReminder')
    Save-As 'Legacy title' 'All events'
    Wait-Name $warning | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Legacy title') 'refused alarm keeps the typed title'
    Assert (-not (Get-Stored 'SUMMARY:Legacy title')) 'no partial alarm edit'
    Invoke-Element (Wait-Id 'RemoveReminder1')
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Closed
    $legacy = (Get-Stored 'SUMMARY:Legacy title').content
    Assert ($legacy.Contains('TZID=Example/Legacy_Zone') -and $legacy.Contains('COUNT=3') -and
        -not $legacy.Contains('BEGIN:VALARM')) 'whole-series text edit preserves the unknown time zone'
    Open-Event 'Legacy title'
    Show-RepeatOptions
    Send-Number 'IntervalBox' '2'
    Send '^s'
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Name $warning | Out-Null
    Assert ((Get-Stored 'SUMMARY:Legacy title').content -eq $legacy) 'unknown zone schedule cannot be rewritten'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
}

Check 'split a series through the editor and review changed future dates before deletion' {
    Wait-Event 'Kept' | Out-Null
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    $first = [DateTime]::new([DateTime]::Today.Year, [DateTime]::Today.Month, 1)
    $later = $first.AddDays(5).ToString('yyyyMMdd')
    $series = New-Text 'Original dates' $first 'RRULE:FREQ=DAILY;COUNT=6'
    $uid = ($series -split "`r`n" | Where-Object { $_.StartsWith('UID:') })
    $exception = 'BEGIN:VEVENT', $uid, 'SUMMARY:Moved date', "RECURRENCE-ID;TZID=Europe/Berlin:${later}T100000",
        "DTSTART;TZID=Europe/Berlin:${later}T140000", "DTEND;TZID=Europe/Berlin:${later}T150000", 'END:VEVENT', 'END:VCALENDAR' -join "`r`n"
    $series.Replace('END:VCALENDAR', $exception) | node $otherClient add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'all six dates' { @(Get-Events 'Original dates').Count -eq 5 -and (Get-Events 'Moved date') } | Out-Null
    $future = 'This and all future events'
    Open-Event 'Original dates'
    Invoke-Element (Wait-Id 'DeleteButton')
    Wait-Name 'All events' $types::Button | Out-Null
    Assert (-not (Find-Name $future $types::Button)) 'no split at the first date'
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'delete focus' { (Find-Id 'DeleteButton').Current.HasKeyboardFocus } | Out-Null
    Send '{ESC}'
    Wait-Closed

    Invoke-Element (@(Get-Events 'Original dates')[2])
    Set-Text 'TitleBox' 'Later dates'
    (Wait-Id 'TitleBox').SetFocus()
    Send '^s'
    $one = Wait-Name 'This event' $types::Button
    $cut = Wait-Name $future $types::Button
    Wait-Name 'All events' $types::Button | Out-Null
    $firstCard = $one.Current.BoundingRectangle
    $futureCard = $cut.Current.BoundingRectangle
    Assert ($firstCard.Height -ge 68 -and $futureCard.Height -ge 68) 'the two lines in a series choice have room'
    Assert ($futureCard.Top -ge $firstCard.Bottom + 7) 'series choices are separated'
    Save-Screenshot 'calendar-series-question'
    $one.SetFocus()
    Send '{TAB}'
    Wait-For 'future scope by keyboard' { $cut.Current.HasKeyboardFocus } | Out-Null
    Send '{ESC}'
    Wait-For 'save focus' { (Find-Id 'SaveButton').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Later dates') 'cancel keeps the title'
    Assert (-not (Get-Stored 'SUMMARY:Later dates')) 'cancel wrote nothing'

    # A new interval would hide the exception. Do not retry with a broader scope.
    Show-RepeatOptions
    Send-Number 'IntervalBox' '2'
    Send '^s'
    Invoke-Element (Wait-Name $future $types::Button)
    Wait-Name 'This series cannot be split safely. Review your changes or choose another scope.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Later dates') 'refusal keeps the draft'
    Assert (-not (Get-Stored 'SUMMARY:Later dates')) 'refusal wrote nothing'
    Send-Number 'IntervalBox' '1'
    Send '^s'
    (Wait-Name $future $types::Button).SetFocus()
    Send '{ENTER}'
    Wait-Closed
    Wait-Synced
    Wait-For 'the two halves' {
        @(Get-Events 'Original dates').Count -eq 2 -and @(Get-Events 'Later dates').Count -eq 3
    } | Out-Null
    $early = (Get-Stored 'SUMMARY:Original dates').content
    $late = (Get-Stored 'SUMMARY:Later dates').content
    Assert ($early.Contains($uid) -and $early.Contains('UNTIL=') -and -not $early.Contains('RECURRENCE-ID')) 'earlier series intact'
    Assert ($late.Contains('COUNT=4') -and $late.Contains('RECURRENCE-ID') -and -not $late.Contains($uid)) 'exception follows the new series'

    Invoke-Element (@(Get-Events 'Original dates')[1])
    Invoke-Element (Wait-Id 'DeleteButton')
    Wait-Name $future $types::Button | Out-Null
    Send '{ESC}'
    Wait-For 'zero exceptions still allow a split' { (Find-Id 'DeleteButton').Current.HasKeyboardFocus } | Out-Null
    Send '{ESC}'
    Wait-Closed
    Invoke-Element (@(Get-Events 'Later dates')[1])
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name $future $types::Button)
    Wait-Name '1 individually changed event will also be deleted. Earlier events stay unchanged.' | Out-Null
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'delete focus after the warning' { (Find-Id 'DeleteButton').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Stored 'SUMMARY:Later dates').content -eq $late) 'cancel preserved the override'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name $future $types::Button)
    Invoke-Element (Wait-Name 'Delete future events' $types::Button)
    Wait-Closed
    Wait-Synced
    Wait-For 'only the first later date' { @(Get-Events 'Later dates').Count -eq 1 -and -not (Get-Events 'Moved date') } | Out-Null
    Assert ((Get-Stored 'SUMMARY:Original dates').content -eq $early) 'earlier series unchanged on the server'
    $remaining = (Get-Stored 'SUMMARY:Later dates').content
    Assert ($remaining.Contains('UNTIL=') -and -not $remaining.Contains('RECURRENCE-ID')) 'future dates and override removed'
}

Check 'editing a stored day pattern keeps the original days until replacement is confirmed' {
    Wait-Event 'Kept' | Out-Null
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    $first = [DateTime]::new([DateTime]::Today.Year, [DateTime]::Today.Month, 1)
    # The other client owns the calendar days and the exact time-of-day cutoff.
    $limit = $first.AddMonths(12).AddDays(14).ToString('yyyyMMdd') + 'T090000Z'
    $rule = "RRULE:FREQ=MONTHLY;BYMONTHDAY=1;INTERVAL=2;UNTIL=$limit"
    New-Text 'Imported days' $first $rule | node $otherClient add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Open-Event 'Imported days'
    Wait-Id 'PatternNote' | Out-Null
    Assert ((Get-Choice 'Repeat frequency') -eq 'Monthly') 'stored monthly frequency'
    Save-As 'Calendar days' 'All events'
    Wait-Closed
    Assert ((Get-Stored 'SUMMARY:Calendar days').content.Contains($rule)) 'title edit leaves the rule intact'
    Open-Event 'Calendar days'
    Show-RepeatOptions
    Assert ((Get-Number 'IntervalBox') -eq 2 -and (Wait-Id 'UntilDate').Current.IsEnabled) 'stored interval and end date'
    Send-Number 'IntervalBox' '3'
    Send '^s'
    Assert (-not (Wait-Name 'This event' $types::Button).Current.IsEnabled) 'interval applies only to the series'
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Closed
    $changed = (Get-Stored 'SUMMARY:Calendar days').content
    Assert ($changed.Contains("RRULE:FREQ=MONTHLY;BYMONTHDAY=1;UNTIL=$limit;INTERVAL=3")) 'new interval keeps the exact cutoff'
    Open-Event 'Calendar days'
    Show-RepeatOptions
    Select-RepeatEnd 'After'
    Send-Number 'CountBox' '4'
    Send '^s'
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Closed
    $counted = 'RRULE:FREQ=MONTHLY;BYMONTHDAY=1;INTERVAL=3;COUNT=4'
    $changed = (Get-Stored 'SUMMARY:Calendar days').content
    Assert ($changed.Contains($counted) -and -not $changed.Contains('UNTIL=')) 'count replaces the cutoff and keeps the days'
    Open-Event 'Calendar days'
    Show-RepeatOptions
    Assert ((Get-Number 'CountBox') -eq 4) 'stored pattern count'
    Select-Item 'RepeatBox' 'Weekly'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Name 'Replace the original repeat days?' | Out-Null
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'replacement canceled' { -not (Find-Name 'Replace the original repeat days?') } | Out-Null
    Select-Item 'RepeatBox' 'Monthly'
    Wait-Id 'PatternNote' | Out-Null
    Save-As 'One calendar day' 'This event'
    Wait-Closed
    Assert ((Get-Stored 'SUMMARY:Calendar days').content.Contains($counted)) 'single edit keeps the original pattern'
    Wait-Event 'One calendar day' | Out-Null

    # A weekly pattern with a month restriction must not offer ordinary weekday edits.
    $rule = "RRULE:FREQ=WEEKLY;BYMONTH=$($first.Month);COUNT=2"
    New-Text 'Restricted weeks' $first $rule | node $otherClient add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Open-Event 'Restricted weeks'
    Show-RepeatOptions
    Wait-Id 'PatternNote' | Out-Null
    Assert (-not (Find-Name 'Monday' $types::Button)) 'stored weekdays are not editable'
    Select-Item 'RepeatBox' 'Does not repeat'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Wait-Name 'Stop repeating?' | Out-Null
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'stopping canceled' { -not (Find-Name 'Stop repeating?') } | Out-Null
    Select-Item 'RepeatBox' 'Daily'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'All events' $types::Button)
    Invoke-Element (Wait-Name 'Replace repeat days' $types::Button)
    Wait-Closed
    $changed = (Get-Stored 'SUMMARY:Restricted weeks').content
    Assert ($changed.Contains('RRULE:FREQ=DAILY;COUNT=2') -and -not $changed.Contains('BYMONTH=')) 'confirmed replacement keeps the end'
}

$uids = @{} # Of what the other client made.
Check 'tasks with a real account, which the other client reads whole' {
    Open-Section 'Tasks'
    Wait-Name 'No tasks' | Out-Null
    node $otherClient tasks make
    $uids.Milk = New-TaskText 'Milk' | node $otherClient tasks add
    New-TaskText 'Old errand' | node $otherClient tasks add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Name 'Hide Fixture tasks' $types::Button | Out-Null
    Wait-Line 'Old errand' | Out-Null

    # Done and not done.
    Wait-Line 'Milk' | Out-Null
    Toggle-Element (Wait-Name 'Milk' $types::CheckBox)
    Wait-NoLine 'Milk'
    Wait-Stored 'STATUS:COMPLETED' 'tasks'
    if (-not (Test-On 'CompletedButton')) { Toggle-Element (Wait-Id 'CompletedButton') }
    Wait-Line 'Milk' | Out-Null
    Toggle-Element (Wait-Name 'Milk' $types::CheckBox)
    Wait-Stored 'STATUS:NEEDS-ACTION' 'tasks'
    Wait-Synced

    Open-Line 'Milk' 'NotesBox'
    Set-Text 'NotesBox' 'Two bottles'
    Select-Item 'PriorityBox' 'High'
    Save-Editor
    Wait-Stored 'DESCRIPTION:Two bottles' 'tasks'
    Assert-Whole 'tasks' $uids.Milk 'SUMMARY:Milk', 'PRIORITY:2'

    # New here, found by its notes, and deleted.
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Made here'
    Set-Text 'NotesBox' 'Only here'
    Save-Editor
    Wait-Line 'Made here' | Out-Null
    Wait-Stored 'SUMMARY:Made here' 'tasks'
    Save-Screenshot 'real-tasks'
    Send '^f'
    Send 'ONLY here'
    Wait-NoLine 'Milk'
    Open-Line 'Made here' 'NotesBox'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete task' $types::MenuItem)
    Wait-NoLine 'Made here'
    Assert (-not (Get-Stored 'SUMMARY:Made here' 'tasks')) 'no deleted task on the server'
    Assert (@(Get-Stored 'BEGIN:VTODO' 'tasks').Count -eq 2) 'the two others'
}

Check 'planning leaves out a list that was hidden while the server is silent' {
    Open-Preferences 'Experimental'
    Switch-To 'PlanningEnabled' $true
    Wait-For 'planning defaults saved' { (Find-Id 'PlanLabel').Current.IsEnabled } | Out-Null
    Choose-Page 'Calendar'
    Invoke-Element (Wait-Id 'ShowPlanner')
    Wait-Name 'Place Milk' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'HidePlanner')
    Remove-Item "$env:SS_FIXTURE_WORK/sync-held" -ErrorAction Ignore
    Set-Content $lose 'hold-sync'
    try {
        # It asks the server for the settings, and the choice has to wait behind that.
        Open-Preferences
        Wait-For 'the server reply to wait' { Test-Path "$env:SS_FIXTURE_WORK/sync-held" } | Out-Null
        Open-Section 'Tasks'
        Hide-List 'Fixture tasks'
        Choose-Page 'Calendar'
        Invoke-Element (Wait-Id 'ShowPlanner')
        Start-Sleep -Seconds 3
        Assert (Test-Path $lose) 'the server is still silent'
        Assert (-not (Find-Name 'Place Milk')) 'no task of the hidden list before the answer'
    } finally {
        Remove-Item $lose -ErrorAction Ignore
    }
    Wait-For 'the panel to be ready' { (Find-Id 'ShowScheduled').Current.IsEnabled } | Out-Null
    Assert (-not (Find-Name 'Place Milk')) 'no task of the hidden list'
    Invoke-Element (Wait-Id 'HidePlanner')
    Open-Section 'Tasks'
    Invoke-Element (Wait-Name 'Show Fixture tasks' $types::Button)
    Wait-Line 'Milk' | Out-Null
    Open-Preferences 'Experimental'
    Switch-To 'PlanningEnabled' $false
}

Check 'task clocks and reminders round trip through the other client' {
    Open-Section 'Tasks'
    $plain = "DTSTART;VALUE=DATE:20300601`r`nDUE;VALUE=DATE:20300602"
    $start = 'DTSTART;TZID=Europe/Berlin:20300601T080017'
    $due = 'DUE;TZID=Europe/Berlin:20300602T164537'
    $custom = 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER;RELATED=END:-PT37M', 'DESCRIPTION:Keep this', 'END:VALARM'
    $foreign = 'BEGIN:VALARM', 'ACTION:AUDIO', 'TRIGGER;RELATED=END:-PT9M', 'X-KEEP:original', 'END:VALARM'
    $fixtures = @{
        'Plain dates' = $plain
        'Custom alarm' = (@($start, $due) + $custom) -join "`r`n"
        'Foreign alarm' = (@($due, 'RRULE:FREQ=WEEKLY;COUNT=3') + $foreign) -join "`r`n"
    }
    $ids = @{}
    try {
        foreach ($title in $fixtures.Keys) {
            $text = (New-TaskText $title).Replace('END:VTODO', ($fixtures[$title] + "`r`nEND:VTODO"))
            $ids[$title] = $text | node $otherClient tasks add
        }
        $stored = @(Get-Stored 'BEGIN:VTODO' 'tasks')
        foreach ($title in $fixtures.Keys) {
            $matching = @($stored | Where-Object { $_.uid -eq $ids[$title] -and $_.content.Contains("SUMMARY:$title") })
            Assert ($matching.Count -eq 1) "the other client stored $title once"
        }
        Invoke-Element (Wait-Id 'SyncButton')
        # Allow the same sync window as the other peer checks, including a sync already in flight.
        Wait-For 'all three clock fixtures to reach Tasks' {
            (Get-Lines 'Plain dates') -and (Get-Lines 'Custom alarm') -and (Get-Lines 'Foreign alarm')
        } 70 | Out-Null
        Save-Screenshot 'real-clock-rows'
        Open-Line 'Plain dates' 'DueTimeBox'
        Set-Text 'DueTimeBox' '4:30 PM'
        Wait-Id 'TaskReminderBox' | Out-Null
        Save-Editor
        Wait-Stored 'TRIGGER;RELATED=END:PT0S' 'tasks'
        $saved = (Get-Stored 'SUMMARY:Plain dates' 'tasks').content
        Assert ($saved -match 'DUE(?<zone>;TZID=[^:]+)?:20300602T163000(?<utc>Z?)') 'new due time'
        Assert ($Matches.zone -or $Matches.utc) 'new time is zoned'
        Assert ($saved.Contains("DTSTART$($Matches.zone):20300601T000000$($Matches.utc)")) 'midnight in the same zone'
        Open-Line 'Plain dates' 'DueTimeBox'
        Set-Text 'DueTimeBox' ''
        Save-Editor
        Wait-Stored 'DUE;VALUE=DATE:20300602' 'tasks'
        Assert-Whole 'tasks' $ids['Plain dates'] 'DTSTART;VALUE=DATE:20300601', 'DUE;VALUE=DATE:20300602'
        Assert (-not (Get-Stored 'SUMMARY:Plain dates' 'tasks').content.Contains('BEGIN:VALARM')) 'editable alarm removed'

        Open-Line 'Custom alarm' 'DueTimeBox'
        Assert ((Get-Choice 'Reminder') -eq '37 minutes before') 'custom offset selected'
        $clock = Get-Text 'DueTimeBox'
        (Wait-Id 'DueTimeBox').SetFocus()
        Set-Text 'DueTimeBox' ''
        (Wait-Id 'TitleBox').SetFocus()
        Wait-For 'a real start time requires a timed due' { (Get-Text 'DueTimeBox') -eq $clock } | Out-Null
        Set-Text 'NotesBox' 'Clock retained'
        Save-Editor
        Wait-Stored 'DESCRIPTION:Clock retained' 'tasks'
        Assert-Whole 'tasks' $ids['Custom alarm'] (@($start, $due) + $custom)
        Open-Line 'Custom alarm' 'DueTimeBox'
        Set-Text 'DueTimeBox' '6:10 PM'
        (Wait-Id 'DueTimeBox').SetFocus()
        Set-Text 'DueTimeBox' ''
        (Wait-Id 'TitleBox').SetFocus()
        Wait-For 'required time retains the latest edit' { (Get-Text 'DueTimeBox') -eq '6:10 PM' } | Out-Null
        Select-Item 'TaskReminderBox' '15 minutes before'
        Save-Editor
        Wait-Stored 'TRIGGER;RELATED=END:-PT15M' 'tasks'
        Assert-Whole 'tasks' $ids['Custom alarm'] $start, 'DUE;TZID=Europe/Berlin:20300602T181000', 'TRIGGER;RELATED=END:-PT15M'

        Open-Line 'Foreign alarm' 'DueTimeBox'
        Assert (-not (Wait-Id 'TaskReminderBox').Current.IsEnabled) 'foreign alarm is read-only'
        Invoke-Element (Wait-Id 'Picker') # Start would replace the timed due as the recurrence anchor.
        $day = Wait-For 'a day in the start calendar' {
            Search ([Windows.Automation.PropertyCondition]::new($auto::ClassNameProperty, 'CalendarViewDayItem')) |
                Where-Object { -not $_.Current.IsOffscreen -and $_.Current.IsEnabled } | Select-Object -First 1
        }
        (Get-Pattern $day ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
        Wait-Name 'Remove start' $types::Button | Out-Null
        Invoke-Element (Wait-Id 'SaveButton')
        Wait-Name 'Clear the start date to keep this task repeating from its due date.' | Out-Null
        Invoke-Element (Wait-Name 'Remove start' $types::Button)
        Set-Text 'DueTimeBox' '5:20 PM'
        Save-Editor
        Wait-Stored 'DUE;TZID=Europe/Berlin:20300602T172000' 'tasks'
        Assert-Whole 'tasks' $ids['Foreign alarm'] (@('RRULE:FREQ=WEEKLY;COUNT=3') + $foreign)
    } catch {
        # Check's failure screenshot runs after finally removes the fixtures.
        if (-not $script:privateView -and $script:window -and -not $script:process.HasExited) {
            try { Save-Screenshot 'real-clock-before-cleanup' }
            catch { "  (no clock screenshot: $_)" }
        }
        throw
    } finally {
        foreach ($id in $ids.Values) { node $otherClient tasks delete $id | Out-Null }
        Invoke-Element (Wait-Id 'SyncButton')
        foreach ($title in $fixtures.Keys) { Wait-NoLine $title }
    }
}

Check 'Apply survives rebuilding the chips and closing the row while a sync is waiting' {
    Open-Section 'Tasks'
    Expand-TaskRow 'Milk'
    Set-Text 'NewLabel' 'Budget'
    (Wait-Id 'NewLabel').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Change label color: Budget' $types::Button | Out-Null
    Set-Content $lose 'hold-sync'
    try {
        Invoke-Element (Wait-Id 'SyncButton')
        Wait-For 'the server reply to wait' { Test-Path "$env:SS_FIXTURE_WORK/sync-held" } | Out-Null
        Set-LabelColor 'Budget' '#fef08a' | Out-Null
        Assert-LightLabel 'Budget'
        Invoke-Element (Wait-Name 'Remove label: Budget' $types::Button)
        Invoke-Element (Wait-Id 'CloseButton')
        Wait-TaskFolded
        (Wait-Id 'QuickTitle').SetFocus()
    } finally {
        Remove-Item $lose -ErrorAction Ignore
    }
    Wait-Synced
    Assert ($auto::FocusedElement.Current.AutomationId -eq 'QuickTitle') 'keyboard focus stayed on quick add'
}

Check 'the color applied before closing the editor survives restart' {
    Open-Section 'Tasks'
    Expand-TaskRow 'Milk'
    Set-Text 'NewLabel' 'Budget'
    (Wait-Id 'NewLabel').SetFocus()
    Send '{ENTER}'
    Assert-LightLabel 'Budget'
    Invoke-Element (Wait-Name 'Remove label: Budget' $types::Button)
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-TaskFolded
}

Check 'first notebook setup waits for explicit retry after a failed server listing' {
    Wait-Synced
    # Open the name editor between sync attempts. The first collection read
    # needs the core worker too, so do not hold a server request open here.
    Set-Content $lose 'everything'
    try {
        Invoke-Element (Wait-Id 'SyncButton')
        Wait-For 'sync unavailable before opening Notes' {
            $state = Get-Sync
            $state -and $state -notmatch '^(Synced|Syncing)'
        } 70 | Out-Null
        Open-Section 'Notes'
        $add = Wait-For 'manual creation while disconnected' {
            $button = Find-Name 'New notebook' $types::Button
            if ($button.Current.IsEnabled) { $button }
        }
        Invoke-Element $add
        Set-Text 'ListName' 'My own notebook'
    } finally { Remove-Item $lose -ErrorAction Ignore }
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Synced
    Assert ((Get-Text 'ListName') -eq 'My own notebook') 'sync retained the notebook name'
    Assert (-not (Wait-Id 'NewButton').Current.IsEnabled) 'no automatic notebook while typing'
    Set-Content $lose 'everything'
    try {
        (Wait-Id 'ListName').SetFocus()
        Send '{ESC}'
        Wait-For 'failed first notebook listing' { Find-Id 'RetryNotebook' } 70 | Out-Null
        Assert (-not (Wait-Id 'NewButton').Current.IsEnabled) 'no notebook inferred from an incomplete listing'
        Assert (-not (Find-Name 'Hide Personal Notes')) 'no speculative creation'
    } finally { Remove-Item $lose -ErrorAction Ignore }
    Choose-Page 'Calendar'
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Synced
    Open-Section 'Notes'
    Wait-For 'Retry still required after sync and re-entry' { (Find-Id 'RetryNotebook').Current.IsEnabled } | Out-Null
}

Check 'retry checks the server for a peer notebook after restart' {
    Wait-Synced
    Open-Section 'Notes'
    Wait-For 'restart did not replay setup' { (Find-Id 'RetryNotebook').Current.IsEnabled } | Out-Null
    node $otherClient notes make
    Remove-Item "$env:SS_FIXTURE_WORK/sync-held" -ErrorAction Ignore
    Set-Content $lose 'hold-sync'
    try {
        (Wait-Id 'RetryNotebook').SetFocus()
        Send '{ENTER}'
        Wait-For 'fresh server check held' { Test-Path "$env:SS_FIXTURE_WORK/sync-held" } | Out-Null
        Assert ((Wait-Id 'RetryNotebook').Current.HasKeyboardFocus) 'retry retains keyboard focus during setup'
    } finally { Remove-Item $lose -ErrorAction Ignore }
    Wait-Name 'Hide Fixture notes' $types::Button | Out-Null
    Wait-Synced
    Assert (-not (Find-Name 'Hide Personal Notes')) 'peer notebook prevented duplicate setup'
    Assert (-not (Find-Id 'RetryNotebook')) 'setup completed'
}

Check 'a second client reads the Markdown and title written on Windows' {
    Open-Section 'Notes'
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Name 'Hide Fixture notes' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Shopping'
    Set-Text 'BodyBox' '- Milk'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-Stored '- Milk' 'notes'
    $before = Get-Stored '- Milk' 'notes'
    Assert ($before.meta.name -eq 'Shopping') 'the title in metadata'
    Open-Line 'Shopping' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Set-Text 'BodyBox' '- Oats'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-Stored '- Oats' 'notes'
    $after = Get-Stored '- Oats' 'notes'
    Assert ($before.uid -eq $after.uid -and $after.content -ceq '- Oats') 'only Markdown on the same item'
}

Check 'contacts with a real account, which the other client reads whole' {
    Open-Section 'Contacts'
    Wait-Name 'No contacts' | Out-Null
    node $otherClient contacts make
    $ada = (New-ContactText 'Ada' 'Lovelace').Replace('END:VCARD',
        "item2.URL;TYPE=archive:https://example.test/ada`r`nX-SKYPE;LANGUAGE=it:initial`r`nEND:VCARD")
    $uids.Ada = $ada | node $otherClient contacts add
    (New-ContactText 'Old' 'Card').Replace('END:VCARD', "BDAY:1990-06-15`r`nEND:VCARD") | node $otherClient contacts add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Name 'Hide Fixture contacts' $types::Button | Out-Null
    Wait-Line 'Old Card' | Out-Null

    Invoke-Element (Wait-Name 'Add Ada Lovelace to favorites' $types::Button)
    Wait-Name 'Remove Ada Lovelace from favorites' $types::Button | Out-Null
    Wait-Stored 'X-SILENTSUITE-FAVORITE:1' 'contacts'
    Wait-Synced
    Open-Line 'Ada Lovelace' 'GivenBox'
    Assert ((Get-Choice 'Kind of phone') -eq 'Boat') 'the kind on the card'
    Wait-Name 'Change photo' $types::Button | Out-Null
    Invoke-Element (Wait-Id 'DetailsButton')
    Wait-Name 'X-OTHER: kept' | Out-Null
    Wait-Name 'Website (archive): https://example.test/ada' | Out-Null
    Invoke-Element (Wait-Id 'DetailsButton')
    Assert ((Get-Choice 'Website label') -eq 'archive') 'imported label available on its own row'
    (Get-Pattern (Wait-Name 'Instant messaging' $types::Edit) ([Windows.Automation.ValuePattern]::Pattern)).SetValue('changed')
    Set-Text 'CompanyBox' 'Engine Ltd'
    Invoke-Element (Wait-Id 'AddEmailButton')
    Wait-For 'the new address to have the focus' { $auto::FocusedElement.Current.Name -eq 'Email address' } | Out-Null
    (Get-FocusedField).SetValue('ada@example.test')
    Save-Editor
    Wait-Stored 'ada@example.test' 'contacts'
    Assert-Whole 'contacts' $uids.Ada ($whole + 'ORG:Engine Ltd')

    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'GivenBox' 'Grace'
    Set-Text 'FamilyBox' 'Hopper'
    Set-Text 'MiddleBox' 'Brewster'
    Set-Text 'CompanyBox' 'Engine Lab'
    Invoke-Element (Wait-Id 'AddDepartmentButton')
    Wait-For 'department focus' { $auto::FocusedElement.Current.Name -eq 'Department' } | Out-Null
    (Get-FocusedField).SetValue('Research; Maps')
    Invoke-Element (Wait-Id 'AddAddressButton')
    (Get-Pattern (Wait-Name 'PO box' $types::Edit) ([Windows.Automation.ValuePattern]::Pattern)).SetValue('Box 42')
    (Get-Pattern (Wait-Name 'Address line 2' $types::Edit) ([Windows.Automation.ValuePattern]::Pattern)).SetValue('Floor 3')
    (Wait-Id 'MoreButton').SetFocus()
    Send '{ENTER}'
    Invoke-Element (Wait-Name 'Role' $types::MenuItem)
    Wait-For 'role focus' { $auto::FocusedElement.Current.Name -eq 'Role' -and
        $auto::FocusedElement.Current.ControlType -eq $types::Edit } | Out-Null
    (Get-FocusedField).SetValue('Engineer')
    Save-Editor
    Wait-Line 'Grace Hopper' | Out-Null
    Wait-Stored 'N:Hopper;Grace;Brewster' 'contacts'
    $card = (Get-Stored 'N:Hopper;Grace;Brewster' 'contacts').content
    Assert ($card.Contains('ORG:Engine Lab;Research\; Maps') -and $card.Contains(':Box 42;Floor 3;;;;;')) 'structured vCard components'
    Assert ($card.Contains('ROLE:Engineer')) 'additional property stored on the same vCard'
    Save-Screenshot 'real-contacts'
    Open-Line 'Grace Hopper' 'GivenBox'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete contact' $types::MenuItem)
    Wait-NoLine 'Grace Hopper'
    Assert (-not (Get-Stored 'N:Hopper;Grace' 'contacts')) 'no deleted contact on the server'
    Assert (@(Get-Stored 'BEGIN:VCARD' 'contacts').Count -eq 2) 'the two others'
}

function Wait-Birthdays([bool] $Enabled) {
    Wait-For "confirmed Birthdays calendar ($Enabled)" {
        (Find-Id 'BirthdaysCalendar').Current.IsEnabled -and (Test-On 'BirthdaysCalendar') -eq $Enabled
    } 70 | Out-Null
}

Check 'the private birthday calendar opens its source contact and can be turned off' {
    Wait-Synced
    Open-Preferences 'Extras'
    Wait-Birthdays $false
    (Wait-Id 'BirthdaysCalendar').SetFocus()
    Send ' '
    Wait-Birthdays $true
    Save-Screenshot 'real-birthdays'
    Set-Content $lose 'everything'
    try {
        Invoke-Element (Wait-Id 'RefreshBirthdays')
        Wait-Name 'Birthdays state is unavailable.' | Out-Null
        Assert ((Test-On 'BirthdaysCalendar') -and -not (Wait-Id 'BirthdaysCalendar').Current.IsEnabled) 'failed listing preserves the confirmed value without allowing changes'
    } finally {
        Remove-Item $lose
    }
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Synced
    Invoke-Element (Wait-For 'Refresh after connection returns' {
        $button = Find-Id 'RefreshBirthdays'
        if ($button.Current.IsEnabled) { $button }
    })
    Wait-Birthdays $true
    Open-Section 'Contacts'
    Set-Text 'SearchBox' 'Ada'
    Wait-NoLine 'Old Card'
    Wait-Line 'Ada Lovelace' | Out-Null
    Choose-Page 'Calendar'
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Name 'Hide Birthdays' $types::Button | Out-Null
    Wait-Synced
    Invoke-Element (Wait-Id 'SearchButton')
    Wait-For 'birthday search focus' { (Find-Id 'SearchBox').Current.HasKeyboardFocus } | Out-Null
    Set-Text 'SearchBox' 'Old Card'
    Open-Line "$([char]::ConvertFromUtf32(0x1f382)) Old Card" 'TitleBox'
    Wait-Name 'This birthday comes from your contacts. Edit the contact to change it.' | Out-Null
    Save-Screenshot 'real-birthday-event'
    (Wait-Id 'OpenBirthdayContact').SetFocus()
    Send '{ENTER}'
    Wait-For 'linked card in Contacts' { (Find-Id 'ContactDisplayName').Current.Name -eq 'Old Card' -and
        (Find-Name 'Contacts' $types::List) } | Out-Null
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Name 'Select a contact' | Out-Null
    Assert ((Get-Text 'SearchBox') -eq '') 'the previous search no longer excludes the linked contact'
    Invoke-Element (Wait-Name 'Hide Fixture contacts' $types::Button)
    Wait-NoLine 'Old Card'
    Choose-Page 'Calendar'
    if (-not (Find-Id 'SearchBox')) { Invoke-Element (Wait-Id 'SearchButton') }
    Set-Text 'SearchBox' 'Old Card'
    Open-Line "$([char]::ConvertFromUtf32(0x1f382)) Old Card" 'TitleBox'
    Wait-Name 'Open Contacts' $types::Button | Out-Null
    Assert (-not (Find-Name 'Open contact' $types::Button)) 'no direct link into a hidden address book'
    Invoke-Element (Wait-Id 'OpenBirthdayContact')
    Wait-Name 'Contacts' $types::List | Out-Null
    Assert (-not (Find-Id 'DetailsButton') -and -not (Get-Lines 'Old Card')) 'the hidden card stays hidden'
    Invoke-Element (Wait-Name 'Show Fixture contacts' $types::Button)
    Wait-Line 'Old Card' | Out-Null
    Open-Preferences 'Extras'
    Wait-Birthdays $true
    (Wait-Id 'BirthdaysCalendar').SetFocus()
    Send ' '
    Wait-Birthdays $false
    Choose-Page 'Calendar'
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Synced
    Wait-For 'retired calendar is hidden' { -not (Find-Name 'Hide Birthdays' $types::Button) } | Out-Null
    Assert (@(Get-Stored 'BDAY:1990-06-15' 'contacts').Count -eq 1) 'turning off birthdays leaves the source card intact'
}

Set-Content $lose 'everything'
$ready = { Wait-For 'the sync to say so' { (Get-Sync).StartsWith('Offline') } | Out-Null }
Check 'tasks and contacts without a connection' {
    Open-Section 'Tasks'
    if (-not (Test-On 'CompletedButton')) { Toggle-Element (Wait-Id 'CompletedButton') }
    # Done, not done, done. Each click counts.
    foreach ($state in 'On', 'Off', 'On') {
        Toggle-Element (Wait-Name 'Milk' $types::CheckBox)
        Start-Sleep -Seconds 1
        $box = Get-Pattern (Wait-Name 'Milk' $types::CheckBox) ([Windows.Automation.TogglePattern]::Pattern)
        Assert ($box.Current.ToggleState -eq $state) "the box $state"
    }
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' 'Made offline'
    Save-Editor
    Wait-For 'the sign on the new task' { (Get-Lines 'Made offline').Current.Name -match ', not confirmed$' } | Out-Null
    Open-Line 'Old errand' 'TitleBox'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete task' $types::MenuItem)
    Wait-NoLine 'Old errand'

    Open-Section 'Contacts'
    Open-Line 'Ada Lovelace' 'GivenBox'
    Set-Text 'JobBox' 'Countess'
    Save-Editor
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'GivenBox' 'Joan'
    Set-Text 'FamilyBox' 'Offline'
    Save-Editor
    Wait-Line 'Joan Offline' | Out-Null
    Open-Line 'Old Card' 'GivenBox'
    Invoke-Element (Wait-Id 'DeleteButton')
    Invoke-Element (Wait-Name 'Delete contact' $types::MenuItem)
    Wait-NoLine 'Old Card'
    Wait-For 'the count' { (Get-Sync) -match '^Offline \(\d+ queued\)' } | Out-Null
    Assert (-not (Find-Id 'WaitingButton')) 'no note, because nothing is wrong'
    Assert-Disk 'copy', 'session', 'device'
    # All of it is stored, so the window closes without a question.
}

Check 'tasks and contacts that wait outlast a restart and are sent once' {
    Open-Section 'Tasks'
    Wait-Line 'Made offline' | Out-Null
    Wait-Line 'Milk' | Out-Null
    Assert (Test-On 'CompletedButton') 'completed tasks stay expanded after restart'
    Toggle-Element (Wait-Id 'CompletedButton')
    Wait-NoLine 'Milk'
    Assert (-not (Get-Lines 'Old errand')) 'the deleted task is still gone'
    Open-Section 'Contacts'
    Wait-Line 'Joan Offline' | Out-Null
    Assert (-not (Get-Lines 'Old Card')) 'the deleted contact is still gone'
    Open-Line 'Ada Lovelace' 'GivenBox'
    Assert ((Get-Text 'JobBox') -eq 'Countess') 'the change from before'
    Send '{ESC}'
    Wait-For 'the editor to close' { -not (Find-Id 'SaveButton') } | Out-Null
    Assert (-not (Get-Stored 'SUMMARY:Made offline' 'tasks') -and -not (Get-Stored 'Countess' 'contacts')) 'nothing on the server yet'

    Remove-Item $lose
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Synced
    Wait-Stored 'SUMMARY:Made offline' 'tasks'
    Assert-Whole 'tasks' $uids.Milk 'STATUS:COMPLETED', 'DESCRIPTION:Two bottles'
    Assert (@(Get-Stored 'BEGIN:VTODO' 'tasks').Count -eq 2) 'two tasks on the server'
    Wait-Stored 'N:Offline;Joan' 'contacts'
    Assert-Whole 'contacts' $uids.Ada ($whole + 'TITLE:Countess', 'ORG:Engine Ltd')
    Assert (@(Get-Stored 'BEGIN:VCARD' 'contacts').Count -eq 2) 'two contacts on the server'
    Assert (-not (Find-Id 'WaitingButton')) 'no note'
}
Remove-Item $lose -ErrorAction Ignore # If the check before has failed.

# The other client puts one more line before the end of a stored item.
function Add-Line([string] $List, [string] $Uid, [string] $Line, [string] $End) {
    $content = (Get-Stored $unknown $List | Where-Object { $_.uid -eq $Uid }).content
    $content.Replace($End, "$Line`r`n$End") | node $otherClient $List edit $Uid | Out-Null
}

$ready = { Wait-Synced }
Check 'a task and a contact that another client changed at the same time keep both changes' {
    Open-Section 'Tasks'
    if (-not (Test-On 'CompletedButton')) { Toggle-Element (Wait-Id 'CompletedButton') }
    Set-Content $lose 'changes'
    Open-Line 'Milk' 'TitleBox'
    Set-Text 'TitleBox' 'Oat milk'
    Save-Editor
    Add-Line 'tasks' $uids.Milk 'LOCATION:Market' 'END:VTODO'
    Open-Section 'Contacts'
    Open-Line 'Ada Lovelace' 'GivenBox'
    Set-Text 'NotesBox' 'Mine'
    Save-Editor
    Add-Line 'contacts' $uids.Ada 'TEL;TYPE=work:+49 30 2' 'END:VCARD'
    Remove-Item $lose
    Invoke-Element (Wait-Id 'SyncButton')
    $task = "$(Quoted 'Oat milk') was changed elsewhere. Your changes are not saved."
    $contact = "$(Quoted 'Ada Lovelace') was changed elsewhere. Your changes are not saved."
    Wait-For 'both notes' { (Find-Name $task) -and (Find-Name $contact) } 70 | Out-Null
    Wait-For 'the end of the sync' { (Get-Sync).StartsWith('Synced') } 70 | Out-Null

    Invoke-Element (Get-NoteButton $task 'WaitingButton' 'Open')
    Wait-Id 'PlaceBox' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Oat milk') 'the typed title'
    Assert ((Get-Text 'PlaceBox') -eq 'Market') 'their place'
    Save-Screenshot 'real-task-kept'
    Save-Editor
    Wait-Stored 'SUMMARY:Oat milk' 'tasks'
    Assert-Whole 'tasks' $uids.Milk 'LOCATION:Market', 'STATUS:COMPLETED'

    Invoke-Element (Get-NoteButton $contact 'WaitingButton' 'Open')
    Wait-Id 'GivenBox' | Out-Null
    Assert ((Get-Text 'NotesBox') -eq 'Mine') 'the typed notes'
    Save-Editor
    Wait-Stored 'NOTE:Mine' 'contacts'
    Assert-Whole 'contacts' $uids.Ada ($whole + 'TEL;TYPE=work:+49 30 2', 'TITLE:Countess')
    Wait-Synced
    Assert (-not (Find-Id 'WaitingButton')) 'no note'
}
Remove-Item $lose -ErrorAction Ignore

$ready = { Wait-Event 'Kept' | Out-Null; Wait-Synced }
# Use a native file dialog, not a path passed directly to the app. Keep the dialog
# and preview out of failure logs. Only synthetic fixture data is used here.
function Choose-ImportFile([string] $Kind, [string] $File) {
    $button = Wait-For 'an available destination' {
        $element = Find-Id "Import$Kind"
        if ($element -and $element.Current.IsEnabled) { $element }
    } 70
    Invoke-Element $button
    Wait-For 'the native open dialog' {
        -not $script:window.Current.IsEnabled -and [Native]::Foreground() -eq $script:process.Id -and (Find-Id '2')
    } | Out-Null
    # The shell picker can publish the focused combo instead of its edit.
    # Use File name's access key, then verify the exact fixture path in the
    # foreground picker before opening anything.
    Assert (Test-Path -LiteralPath $File -PathType Leaf) 'the import fixture exists'
    # A short Windows directory name can contain ~, which SendKeys treats as Enter.
    Assert ($File -cmatch '^[a-zA-Z0-9_ .:/~\\-]+$') 'literal SendKeys path'
    Send '%n'
    Assert ([Native]::Foreground() -eq $script:process.Id -and -not $script:window.Current.IsEnabled) 'open dialog active'
    Send ('^a' + $File.Replace('~', '{~}'))
    Wait-For 'the selected file name in the open dialog' {
        if ($script:window.Current.IsEnabled -or [Native]::Foreground() -ne $script:process.Id) { return $false }
        $items = @(Search ([Windows.Automation.Condition]::TrueCondition) |
            Where-Object { $_.Current.AutomationId -in '1001', '1148' -or $_.Current.Name -like 'File name*' })
        foreach ($item in $items) {
            if ($item.Current.Name -ceq $File) { return $true }
            $value = $null
            if ($item.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern, [ref]$value) -and
                $value.Current.Value -ceq $File) { return $true }
        }
        return $false
    } | Out-Null
    Send '{ENTER}'
}

function Review-File([string] $Kind, [string] $File, [int] $MatchCount) {
    Choose-ImportFile $Kind $File
    $expected = if ($MatchCount -eq 1) { '1 match' } else { "$MatchCount matches" }
    Wait-For 'the duplicate decision and expected count' {
        (Find-Id 'ContinueImport').Current.IsEnabled -and (Find-Id 'ImportStatus').Current.Name -like "*· $expected ·*"
    } 70 | Out-Null
    $skip = Get-Pattern (Wait-Id 'ImportSkip') ([Windows.Automation.SelectionItemPattern]::Pattern)
    Assert $skip.Current.IsSelected 'each selection starts at Skip'
    Assert (-not (Wait-Id 'SettingsAccount').Current.IsEnabled) 'navigation locked during review'
    Assert (-not (Wait-Id 'AccountButton').Current.IsEnabled) 'account locked during review'
}

function Finish-Import([int] $Saved, [int] $Skipped) {
    Invoke-Element (Wait-Id 'ContinueImport')
    Wait-For 'final import counts and unlocked navigation' {
        (Find-Id 'ImportStatus').Current.Name -eq "Import finished. $Saved saved · $Skipped skipped · 0 pending · 0 refused" -and
            (Find-Id 'AccountButton').Current.IsEnabled
    } 70 | Out-Null
}

$script:privateView = $true
Check 'a populated account can start from Settings and leave a file review without writing' {
    $source = Join-Path $env:SS_FIXTURE_WORK 'welcome.vcf'
    [IO.File]::WriteAllText($source, (New-ContactText 'Welcome' 'Example'))
    Open-Preferences 'Import'
    Invoke-Element (Wait-Id 'ResumeWelcome')
    Open-WelcomeFiles
    Choose-ImportFile 'Contact' $source
    Wait-Id 'ContinueImport' | Out-Null
    Assert (Get-Pattern (Wait-Id 'ImportSkip') ([Windows.Automation.SelectionItemPattern]::Pattern)).Current.IsSelected 'default Skip'
    Assert ((Wait-Id 'CancelImport').Current.Name -eq 'Not now') 'leave before writing'
    Invoke-Element (Wait-Id 'CancelImport')
    Wait-For 'return to settings' { (Find-Id 'ResumeWelcome').Current.IsEnabled -and -not (Find-Id 'WelcomeLater') } | Out-Null
    Assert (-not (Get-Stored 'FN:Welcome Example' 'contacts')) 'no write on Not now'
}

Check 'Bring your data saves a reviewed file across two batches' {
    $source = Join-Path $env:SS_FIXTURE_WORK 'welcome-batches.vcf'
    $cards = 1..21 | ForEach-Object { New-ContactText "Batch$_" 'Example' }
    [IO.File]::WriteAllText($source, ($cards -join ""))
    Open-Preferences 'Import'
    Invoke-Element (Wait-Id 'ResumeWelcome')
    Open-WelcomeFiles
    Choose-ImportFile 'Contact' $source
    Invoke-Element (Wait-Id 'ContinueImport')
    Wait-For 'both batches confirmed' {
        (Find-Id 'ImportStatus').Current.Name -eq 'Import finished. 21 saved · 0 skipped · 0 pending · 0 refused'
    } 70 | Out-Null
    Assert (@(Get-Stored 'FN:Batch' 'contacts').Count -eq 21) 'each card saved once'
    Invoke-Element (Wait-Id 'WelcomeLater')
    Wait-For 'welcome closed' { -not (Find-Id 'WelcomeLater') } | Out-Null
}

Check 'review each local import and verify cancellation, copies and replacement from another client' {
    $source = Join-Path $env:SS_FIXTURE_WORK 'selection.vcf'
    $card = New-ContactText 'Imported' 'Sample'
    [IO.File]::WriteAllText($source, $card)
    Open-Preferences 'Import'
    Wait-Id 'ImportContact' | Out-Null
    Assert (-not (Find-Id 'ImportNote')) 'Markdown requires opt-in'
    Review-File 'Contact' $source 0
    Invoke-Element (Wait-Id 'CancelImport')
    Wait-For 'cancelled without submitting a batch' { (Find-Id 'ImportStatus').Current.Name -like 'Import cancelled.*' } | Out-Null
    Assert (-not (Get-Stored 'FN:Imported Sample' 'contacts')) 'cancel wrote nothing'

    Review-File 'Contact' $source 0
    Finish-Import 1 0
    $first = @(Get-Stored 'FN:Imported Sample' 'contacts')
    Assert ($first.Count -eq 1) 'one new card'
    [IO.File]::WriteAllText($source, $card.Replace('Imported Sample', 'Updated Sample'))
    Review-File 'Contact' $source 1
    Save-Screenshot 'real-import-duplicates'
    Finish-Import 0 1
    Assert (-not (Get-Stored 'FN:Updated Sample' 'contacts')) 'Skip left the stored card unchanged'
    Review-File 'Contact' $source 1
    Choose-Page 'Update'
    Finish-Import 1 0
    $updated = @(Get-Stored 'FN:Updated Sample' 'contacts')
    Assert ($updated.Count -eq 1 -and $first[0].uid -eq $updated[0].uid) 'Update preserved item identity'
    Review-File 'Contact' $source 1
    Choose-Page 'Add copies'
    Finish-Import 1 0
    $copies = @(Get-Stored 'FN:Updated Sample' 'contacts')
    Assert ($copies.Count -eq 2) 'one additional copy'
    $ids = @($copies | ForEach-Object { ($_.content -split "\r?\n") -match '^UID:' } | Sort-Object -Unique)
    Assert ($ids.Count -eq 2) 'copy has a different vCard UID'
}

Check 'the other client reads calendar, task and restored Markdown imports' {
    $eventFile = Join-Path $env:SS_FIXTURE_WORK 'event.ics'
    $tasks = Join-Path $env:SS_FIXTURE_WORK 'tasks.csv'
    $note = Join-Path $env:SS_FIXTURE_WORK 'short.md'
    [IO.File]::WriteAllText($eventFile, (New-Text 'From file' ([DateTime]::Today.AddDays(40))))
    # Cross the 20-item boundary so only the first step can carry the decision.
    $lines = @('TYPE,CONTENT,DATE,DURATION,DEADLINE', 'task,From CSV 1,every monday,45,2026-12-24') +
        @(2..21 | ForEach-Object { "task,From CSV $_,,None," })
    [IO.File]::WriteAllLines($tasks, [string[]]$lines)
    [IO.File]::WriteAllText($note, "---`ntitle: `"Restored`"`n---`nMarkdown example")
    Open-Preferences 'Experimental'
    Switch-To 'MarkdownImport' $true
    Wait-For 'the saved device preference' { (Find-Id 'MarkdownImport').Current.IsEnabled -and (Test-On 'MarkdownImport') } | Out-Null
    Show-SettingsSection 'Import'
    Wait-For 'note import ready' { (Find-Id 'ImportNote').Current.IsEnabled } | Out-Null
    Toggle-Element (Wait-Id 'RestoreHeaders')
    Review-File 'Note' $note 0
    Finish-Import 1 0
    $notes = @(Get-Stored 'Markdown example' 'notes')
    Assert ($notes.Count -eq 1 -and $notes[0].meta.name -ceq 'Restored' -and $notes[0].content -ceq 'Markdown example') 'restored title and body'
    $tooMany = Join-Path $env:SS_FIXTURE_WORK 'too-many.csv'
    [IO.File]::WriteAllText($tooMany, "TYPE,CONTENT`n" + ("task,Example`n" * 100001))
    Choose-ImportFile 'Task' $tooMany
    Wait-For 'smaller selection guidance before review' {
        (Find-Id 'ImportStatus').Current.Name -like 'No files were imported.*smaller selection*' -and
            (Find-Id 'AccountButton').Current.IsEnabled
    } 70 | Out-Null
    Assert (-not (Find-Id 'ContinueImport')) 'no approval for an oversized selection'
    Review-File 'Task' $tasks 0
    Assert ((Wait-Id 'ImportIncomplete').Current.Name -eq '1 task will lose a repeat, date, duration or deadline during import.') 'count affected tasks once before confirmation'
    Save-Screenshot 'real-import-schedule'
    # Hold the first reply until Stop is requested. Only the current batch can finish.
    try {
        Set-Content $lose 'hold'
        Invoke-Element (Wait-Id 'ContinueImport')
        Wait-For 'the first task transaction' { Get-Stored 'SUMMARY:From CSV' 'tasks' } 70 | Out-Null
        Assert (-not (Wait-Id 'AccountButton').Current.IsEnabled) 'account locked during a batch'
        Invoke-Element (Wait-Id 'CancelImport')
        Wait-For 'Stop acknowledged while the current batch finishes' {
            $stopButton = Find-Id 'CancelImport'
            $stopButton -and -not $stopButton.Current.IsEnabled
        } | Out-Null
    } finally { Remove-Item $lose -ErrorAction Ignore }
    Wait-For 'stopped after the first batch' {
        (Find-Id 'ImportStatus').Current.Name -like 'Import stopped.*20 saved · 0 skipped · 0 pending · 0 refused'
    } 70 | Out-Null
    Assert (@(Get-Stored 'SUMMARY:From CSV' 'tasks').Count -eq 20) 'no second batch after Stop'
    Review-File 'Task' $tasks 20
    Finish-Import 1 20
    Assert (@(Get-Stored 'SUMMARY:From CSV' 'tasks').Count -eq 21) 'mixed reimport skipped duplicates'
    Invoke-Element (Wait-Id 'ImportGuide')
    Invoke-Element (Wait-Id 'GuideFile')
    Review-File 'Event' $eventFile 0
    Assert (-not (Find-Id 'ImportIncomplete')) 'no stale task warning in the next review'
    Assert (-not (Wait-Id 'GuideLater').Current.IsEnabled -and -not (Wait-Id 'GuideNext').Current.IsEnabled) 'guide locked during review'
    Invoke-Element (Wait-Id 'CancelImport')
    Wait-For 'guide stays on calendar after cancellation' {
        (Find-Id 'ImportEvent').Current.IsEnabled -and (Find-Id 'GuideNext').Current.Name -eq 'Skip to contacts'
    } | Out-Null
    Assert (-not (Get-Stored 'SUMMARY:From file')) 'cancel wrote nothing from the guide'
    Review-File 'Event' $eventFile 0
    Finish-Import 1 0
    Wait-Id 'GuideCalendar' | Out-Null
    Assert ((Wait-Id 'GuideNext').Current.Name -eq 'Continue to contacts') 'confirmed save unlocks continuation'
    Assert (@(Get-Stored 'SUMMARY:From file').Count -eq 1) 'event on the server'
    Invoke-Element (Wait-Id 'GuideCalendar')
    Wait-Event 'Kept' | Out-Null
    Open-Preferences 'Import'
    Invoke-Element (Wait-Id 'ImportGuide')
    Invoke-Element (Wait-Id 'GuideFile')
    Review-File 'Event' $eventFile 1
    Finish-Import 0 1
    Assert (-not (Find-Id 'GuideCalendar')) 'skipping every match does not claim success'
    Invoke-Element (Wait-Id 'GuideNext')
    Wait-Id 'ImportContact' | Out-Null
    Show-SettingsSection 'Experimental'
    Switch-To 'MarkdownImport' $false
    Wait-For 'Markdown disabled' { (Find-Id 'MarkdownImport').Current.IsEnabled -and -not (Test-On 'MarkdownImport') } | Out-Null
}
# Only the disposable fixture's tasks. Later tests still need its calendar and contacts.
function Review-TaskClear([int] $Count) {
    Open-Preferences 'Import'
    Wait-For 'last task list ready with the reviewed count' {
        $button = Find-Id 'ClearTask0'
        $button.Current.IsEnabled -and $button.Current.Name -eq "Clear tasks · Fixture tasks · $Count tasks"
    } 70 | Out-Null
    Assert (-not (Find-Id 'DeleteTask0')) 'cannot delete the last task list'
    Invoke-Element (Wait-Id 'ClearTask0')
    Wait-Name 'Clear tasks?' | Out-Null
    Wait-Name "Delete all $Count tasks from $(Quoted 'Fixture tasks')? The task list will remain. This syncs to all devices and cannot be undone." | Out-Null
}

Check 'an edit from the other client invalidates clear consent' {
    $count = @(Get-Stored '' 'tasks').Count
    Review-TaskClear $count
    New-TaskText 'After review' | node $otherClient tasks add | Out-Null
    Invoke-Element (Wait-Name 'Clear tasks' $types::Button)
    Wait-For 'clear rejected the stale review' {
        (Find-Id 'ManageStatus').Current.Name -like "The list changed.*Confirmed deletions · 0 of $count."
    } 70 | Out-Null
    Assert (@(Get-Stored '' 'tasks').Count -eq ($count + 1)) 'all tasks remain'
}

Check 'stop after a confirmed clear batch keeps the rest on the server' {
    $count = @(Get-Stored '' 'tasks').Count
    Assert ($count -gt 21) 'enough tasks for a second batch'
    Review-TaskClear $count
    try {
        Set-Content $lose 'hold'
        Invoke-Element (Wait-Name 'Clear tasks' $types::Button)
        Wait-For 'first clear batch reached the server' { @(Get-Stored '' 'tasks').Count -eq ($count - 20) } 70 | Out-Null
        Assert (-not (Wait-Id 'AccountButton').Current.IsEnabled) 'no account switch while clearing'
        Invoke-Element (Wait-Id 'StopClear')
        Wait-For 'stop acknowledged' {
            $stopButton = Find-Id 'StopClear'
            $stopButton -and -not $stopButton.Current.IsEnabled
        } | Out-Null
    } finally { Remove-Item $lose -ErrorAction Ignore }
    Wait-For 'partial count after stop' {
        (Find-Id 'ManageStatus').Current.Name -like "Clearing stopped.*Confirmed deletions · 20 of $count."
    } 70 | Out-Null
    Assert (@(Get-Stored '' 'tasks').Count -eq ($count - 20)) 'no further deletions'
}

Check 'the other client sees an empty task list after a new review' {
    $count = @(Get-Stored '' 'tasks').Count
    Review-TaskClear $count
    Invoke-Element (Wait-Name 'Clear tasks' $types::Button)
    Wait-For 'confirmed clear and empty list' {
        (Find-Id 'ManageStatus').Current.Name -eq "List cleared. Confirmed deletions · $count of $count." -and
            (Find-Id 'ClearTask0').Current.Name -like '*0 tasks'
    } 70 | Out-Null
    Assert (-not (Wait-Id 'ClearTask0').Current.IsEnabled) 'cannot clear an empty list'
    Wait-For 'focus on the section after clearing' { $auto::FocusedElement.Current.AutomationId -eq 'ManageHeading' } | Out-Null
    Assert (@(Get-Stored '' 'tasks').Count -eq 0) 'the fixture list still exists with no tasks'
    Assert (@(Get-Stored 'FN:Updated Sample' 'contacts').Count -eq 2) 'other collections untouched'
}

# The second client reads Fixture tasks. Return both tasks there to verify the stored iCalendar.
$taskMoves = @{}
Check 'move standalone tasks on the isolated server and keep a parent and child together' {
    Open-Section 'Tasks'
    Invoke-Element (Wait-Name 'New task list' $types::Button)
    Set-Text 'ListName' 'Errands'
    Invoke-Element (Wait-Name 'Create' $types::Button)
    Wait-For 'second task list created' { Find-Name 'Open Errands actions' $types::Button } 70 | Out-Null
    Wait-Synced
    $parent = New-TaskText 'Move parent'
    $uid = [regex]::Match($parent, 'UID:([a-f0-9-]+)').Groups[1].Value
    Assert ($uid.Length -gt 0) 'parent UID'
    $parent | node $otherClient tasks add | Out-Null
    (New-TaskText 'Move child').Replace($unknown, "RELATED-TO;RELTYPE=PARENT:$uid") | node $otherClient tasks add | Out-Null
    foreach ($title in 'Move unchanged', 'Move renamed') {
        New-TaskText $title | node $otherClient tasks add | Out-Null
        $taskMoves[$title] = (Get-Stored "SUMMARY:$title" 'tasks').content
    }
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Line 'Move parent' | Out-Null
    Wait-Synced
    foreach ($title in 'Move parent', 'Move child') {
        Open-Line $title 'TitleBox'
        Wait-Name "Subtasks and tasks with subtasks can't be moved." | Out-Null
        Assert (-not (Wait-Id 'CollectionBox').Current.IsEnabled) 'both sides of a relationship stay put'
        Send '{ESC}'
        Wait-Closed
    }
    foreach ($title in 'Move unchanged', 'Move renamed') {
        Open-Line $title 'TitleBox'
        $name = $title
        if ($title -eq 'Move renamed') {
            $name = 'Renamed in transit'
            Set-Text 'TitleBox' $name
        }
        Select-TaskDestination 'Errands'
        Invoke-Element (Wait-Id 'SaveButton')
        Invoke-Element (Wait-Name 'Move task' $types::Button)
        Wait-Closed
        Wait-Synced
        Wait-For 'task in Errands' { Get-Lines $name | Where-Object { $_.Current.Name.EndsWith(', Errands') } } | Out-Null
        Assert (-not (Get-Stored "SUMMARY:$title" 'tasks')) 'original removed'
    }
    Assert (@(Get-Stored '' 'tasks').Count -eq 2) 'only parent and child remain'
}

Check 'after restart moving tasks back preserves the iCalendar identity and untouched fields' {
    Open-Section 'Tasks'
    foreach ($title in 'Move unchanged', 'Renamed in transit') {
        Open-Line $title 'TitleBox'
        Assert ((Get-Choice 'List') -eq 'Errands') 'destination after restart'
        Select-TaskDestination 'Fixture tasks'
        Invoke-Element (Wait-Id 'SaveButton')
        Invoke-Element (Wait-Name 'Move task' $types::Button)
        Wait-Closed
        Wait-Synced
        Wait-Stored "SUMMARY:$title" 'tasks'
    }
    $unchanged = (Get-Stored 'SUMMARY:Move unchanged' 'tasks').content
    Assert ($unchanged -ceq $taskMoves['Move unchanged']) 'move alone preserves exact iCalendar content'
    $renamed = (Get-Stored 'SUMMARY:Renamed in transit' 'tasks').content
    $identity = [regex]::Match($taskMoves['Move renamed'], 'UID:[a-f0-9-]+').Value
    Assert ($identity.Length -gt 4 -and ($renamed -split '\r?\n') -ccontains $identity) 'title edit keeps the exact UID'
    Assert (($renamed -split '\r?\n') -ccontains $unknown) 'title edit keeps unknown fields'
}

Check 'delete only a newly created empty calendar from Import' {
    Invoke-Element (Wait-Name 'New calendar' $types::Button)
    Set-Text 'ListName' 'Disposable calendar'
    Invoke-Element (Wait-Name 'Create' $types::Button)
    Wait-For 'additional calendar on the server' { Find-Name 'Open Disposable calendar actions' $types::Button } 70 | Out-Null
    Wait-Synced
    Open-Preferences 'Import'
    $remove = Wait-For 'delete only the empty calendar' {
        $button = Find-Name 'Delete calendar · Disposable calendar · 0 events' $types::Button
        if ($button.Current.IsEnabled) { $button }
    } 70
    Invoke-Element $remove
    Wait-Name "Delete calendar $(Quoted 'Disposable calendar') (0 events)? This syncs to all devices and cannot be undone." | Out-Null
    Invoke-Element (Wait-Name 'Delete calendar' $types::Button)
    Wait-For 'empty calendar deleted and focus restored' {
        (Find-Id 'ManageStatus').Current.Name -like 'List deleted.*' -and
            $auto::FocusedElement.Current.AutomationId -eq 'ManageHeading'
    } 70 | Out-Null
    Choose-Page 'Calendar'
    Wait-Event 'Kept' | Out-Null
    Wait-For 'the original calendar remains after sync' {
        (Find-Name 'Fixture calendar') -and -not (Find-Name 'Disposable calendar')
    } 70 | Out-Null
    Assert (@(Get-Stored 'SUMMARY:Kept').Count -eq 1) 'original event intact'
}

Check 'a stale note stays in its original notebook on the isolated server' {
    Open-Section 'Notes'
    Wait-Line 'Shopping' | Out-Null
    Invoke-Element (Wait-Name 'New notebook' $types::Button)
    Set-Text 'ListName' 'Archive notes'
    Invoke-Element (Wait-Name 'Create' $types::Button)
    Wait-For 'notebook created' { Find-Name 'Open Archive notes actions' $types::Button } 70 | Out-Null
    Wait-Synced
    Open-Line 'Shopping' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    $source = Get-Stored '- Oats' 'notes'
    'Changed elsewhere' | node $otherClient notes edit $source.uid | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'other revision appears in list' { (Wait-Line 'Shopping').Current.Name.Contains('Changed elsewhere') } 70 | Out-Null
    Wait-Synced
    Select-NoteDestination 'Archive notes'
    Invoke-Element (Wait-Id 'MoveNoteButton')
    Invoke-Element (Wait-Name 'Move note' $types::Button)
    Wait-Name 'The note or destination changed. Sync and review both notebooks before trying again.' | Out-Null
    Assert ((Get-Text 'BodyBox') -eq '- Oats') 'stale editor retained its original revision'
    Wait-Stored 'Changed elsewhere' 'notes'
    Set-Text 'BodyBox' 'Keep my local edit'
    Send '{ESC}'
    Wait-Name 'Save as a copy' $types::Button | Out-Null
    Assert ((Get-Text 'BodyBox') -eq 'Keep my local edit') 'move warning did not block the conflict check'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
}

Check 'an offline note opens locally and loads links only after reconnecting' {
    Set-Content $lose 'everything'
    try {
        Invoke-Element (Wait-Id 'SyncButton')
        Wait-For 'lost connection after sync' { (Get-Sync).StartsWith('Offline') } | Out-Null
        # While offline, any new server read would block at the fixture proxy.
        Remove-Item "$env:SS_FIXTURE_WORK/sync-held" -ErrorAction Ignore
        Set-Content $lose 'hold-sync'
        Open-Section 'Notes'
        Open-Line 'Shopping' 'NoteBody'
        Assert ((Wait-Id 'NoteBody').Current.Name.Contains('Changed elsewhere')) 'saved Markdown available offline'
        Invoke-Element (Wait-Name 'Edit note' $types::Button)
        Wait-Id 'BodyBox' | Out-Null
        Send '{ESC}'
        Wait-Closed
        Wait-Id 'NoteBody' | Out-Null
        Assert (-not (Find-Name 'Could not load links.') -and -not (Find-Name 'Reload links' $types::Button)) 'no link error offline'
        Assert (-not (Test-Path "$env:SS_FIXTURE_WORK/sync-held")) 'opening a saved note did not request links offline'
    } finally { Remove-Item $lose -ErrorAction Ignore }
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Synced
    Wait-For 'links available on reconnect' { (Find-Id 'LinkContacts').Current.IsEnabled } | Out-Null
}

Check 'link a saved note to a visible contact and follow both directions' {
    Open-Section 'Contacts'
    Wait-Line 'Ada Lovelace' | Out-Null
    Invoke-Element (Wait-Name 'Hide Fixture contacts' $types::Button)
    Wait-Name 'Show Fixture contacts' $types::Button | Out-Null
    Open-Section 'Notes'
    Open-Line 'Shopping' 'NoteBody'
    $originalMarkdown = (Get-Stored 'Changed elsewhere' 'notes').content
    Wait-For 'ready to link' { (Find-Id 'LinkContacts').Current.IsEnabled } | Out-Null
    Invoke-Element (Wait-Id 'LinkContacts')
    Set-Text 'LinkSearch' 'Ada Lovelace'
    Wait-Name 'No matching contacts.' | Out-Null
    Assert (-not (Wait-Name 'Link contacts' $types::Button).Current.IsEnabled) 'no implicit selection'
    Send '{ESC}'
    Wait-For 'picker dismissed' { -not (Find-Id 'LinkSearch') } | Out-Null
    Open-Section 'Contacts'
    Invoke-Element (Wait-Name 'Show Fixture contacts' $types::Button)
    Wait-Line 'Ada Lovelace' | Out-Null
    Open-Section 'Notes'
    Open-Line 'Shopping' 'NoteBody'
    Wait-For 'visible address book' { (Find-Id 'LinkContacts').Current.IsEnabled } | Out-Null
    (Wait-Id 'LinkContacts').SetFocus()
    Send '{ENTER}'
    Set-Text 'LinkSearch' 'Ada Lovelace'
    $ada = Wait-For 'Ada in the visible address book' {
        Search ([Windows.Automation.PropertyCondition]::new($auto::ControlTypeProperty, $types::CheckBox)) |
            Where-Object { $_.Current.Name.StartsWith('Ada Lovelace · Fixture contacts') } | Select-Object -First 1
    }
    $ada.SetFocus()
    Send ' '
    Wait-Name 'Link 1 contact' $types::Button | Out-Null
    Save-Screenshot 'real-note-link-picker'
    Invoke-Element (Wait-Name 'Link 1 contact' $types::Button)
    Wait-Name 'Remove link to Ada Lovelace' $types::Button | Out-Null
    Save-Screenshot 'real-note-linked-contacts'
    $open = Wait-Name 'Ada Lovelace' $types::Button
    $rowId = $open.GetRuntimeId() -join '.'
    Remove-Item "$env:SS_FIXTURE_WORK/sync-held" -ErrorAction Ignore
    Set-Content $lose 'hold-sync'
    try {
        Invoke-Element (Wait-Id 'SyncButton')
        Wait-For 'held refresh of linked note' { Test-Path "$env:SS_FIXTURE_WORK/sync-held" } | Out-Null
        $open.SetFocus()
    } finally { Remove-Item $lose -ErrorAction Ignore }
    Wait-Synced
    Wait-For 'link actions ready' { (Find-Id 'LinkContacts').Current.IsEnabled } | Out-Null
    $open = Wait-Name 'Ada Lovelace' $types::Button
    Assert ($open.Current.HasKeyboardFocus -and ($open.GetRuntimeId() -join '.') -eq $rowId) 'unchanged link keeps focus across sync'
    Invoke-Element (Wait-Name 'Ada Lovelace' $types::Button)
    Wait-Id 'AllContacts' | Out-Null
    Wait-Line 'Ada Lovelace' | Out-Null
    Wait-For 'linked contact' { (Find-Id 'ContactDisplayName').Current.Name -eq 'Ada Lovelace' } | Out-Null
    Wait-Name 'Remove link to Shopping' $types::Button | Out-Null
    Save-Screenshot 'real-contact-linked-notes'
    Set-Text 'SearchBox' 'unmatched-contact-search'
    Wait-Name 'No contacts found' | Out-Null
    Wait-NoLine 'Ada Lovelace'
    Assert ((Wait-Id 'ContactDisplayName').Current.Name -eq 'Ada Lovelace') 'search kept the open contact'
    Wait-Name 'Remove link to Shopping' $types::Button | Out-Null
    Invoke-Element (Wait-Name 'Shopping' $types::Button)
    Wait-Name 'Remove link to Ada Lovelace' $types::Button | Out-Null
    Assert ((Wait-Id 'NoteBody').Current.Name.Contains('Changed elsewhere')) 'opened the saved note'
    Assert ((Get-Stored 'Changed elsewhere' 'notes').content -ceq $originalMarkdown) 'link kept out of Markdown'

    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Wait-For 'editable linked note' { (Find-Name 'Remove link to Ada Lovelace' $types::Button).Current.IsEnabled } | Out-Null
    $top = (Wait-Id 'BodyBox').Current.BoundingRectangle.Y
    $editorLink = (Wait-Name 'Ada Lovelace' $types::Button).GetRuntimeId() -join '.'
    foreach ($title in 'Shopping list', 'Shopping') {
        Set-Text 'TitleBox' $title
        Wait-Name 'Unsaved changes' | Out-Null
        Assert (-not (Wait-Name 'Remove link to Ada Lovelace' $types::Button).Current.IsEnabled) 'no unlink on a dirty draft'
        Assert ((Wait-Id 'BodyBox').Current.BoundingRectangle.Y -eq $top) 'typing did not move the body'
        Wait-Name 'Saved' | Out-Null
        Wait-For 'saved link enabled' { (Find-Name 'Remove link to Ada Lovelace' $types::Button).Current.IsEnabled } | Out-Null
        Assert ((Wait-Id 'BodyBox').Current.BoundingRectangle.Y -eq $top) 'autosave kept the same body position'
        Assert (((Wait-Name 'Ada Lovelace' $types::Button).GetRuntimeId() -join '.') -eq $editorLink) 'autosave kept the existing link row'
    }
    Send '{ESC}'
    Wait-Closed
}

Check 'move a note with pending text on the isolated server' {
    Open-Section 'Notes'
    Open-Line 'Shopping' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Select-NoteDestination 'Archive notes'
    Assert ((Get-Stored 'Changed elsewhere' 'notes').meta.name -eq 'Shopping') 'selection left the source alone'
    Remove-Item "$env:SS_FIXTURE_WORK/sync-held" -ErrorAction Ignore
    Set-Content $lose 'hold-sync'
    try {
        Invoke-Element (Wait-Id 'SyncButton')
        Wait-For 'sync held with notebook selected' { Test-Path "$env:SS_FIXTURE_WORK/sync-held" } | Out-Null
        Wait-For 'sync disables move' {
            $move = Find-Id 'MoveNoteButton'
            $move -and -not $move.Current.IsEnabled
        } | Out-Null
        Assert ((Get-Choice 'Notebook') -eq 'Archive notes') 'sync retained the choice'
    } finally { Remove-Item $lose -ErrorAction Ignore }
    Wait-Synced
    Wait-For 'move enabled again' { (Find-Id 'MoveNoteButton').Current.IsEnabled } | Out-Null
    Assert ((Get-Choice 'Notebook') -eq 'Archive notes') 'sync restored move for the chosen notebook'
    Set-Text 'BodyBox' '## Packed oats'
    Invoke-Element (Wait-Id 'MoveNoteButton')
    Invoke-Element (Wait-Name 'Move note' $types::Button)
    Wait-Closed
    Wait-Synced
    Wait-For 'new item selected' { (Find-Id 'PreviewBook').Current.Name -eq 'Archive notes' } | Out-Null
    Assert (-not (Get-Stored 'Changed elsewhere' 'notes') -and -not (Get-Stored 'Packed oats' 'notes')) 'original gone'
}

Check 'moved note survives restart and returns with the same Markdown' {
    Open-Section 'Notes'
    Wait-Synced
    Assert ((Wait-Line 'Shopping').Current.Name.Contains('Archive notes')) 'reopened the destination'
    Open-Line 'Shopping' 'NoteBody'
    Wait-Name 'Remove link to Ada Lovelace' $types::Button | Out-Null
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Assert ((Get-Text 'BodyBox') -ceq '## Packed oats') 'Markdown survived restart'
    Select-NoteDestination 'Fixture notes'
    Invoke-Element (Wait-Id 'MoveNoteButton')
    Invoke-Element (Wait-Name 'Move note' $types::Button)
    Wait-Closed
    Wait-Synced
    Wait-Stored '## Packed oats' 'notes'
    Assert ((Get-Stored '## Packed oats' 'notes').meta.name -eq 'Shopping') 'title preserved on return'
    Wait-For 'link followed both moves' { (Find-Name 'Remove link to Ada Lovelace' $types::Button).Current.IsEnabled } | Out-Null
    Invoke-Element (Wait-Name 'Remove link to Ada Lovelace' $types::Button)
    Wait-For 'link removed' {
        (Find-Id 'LinkContacts').Current.IsEnabled -and -not (Find-Name 'Remove link to Ada Lovelace' $types::Button)
    } | Out-Null
    Assert ((Get-Stored '## Packed oats' 'notes').content -ceq '## Packed oats') 'unlink left Markdown untouched'
}

Check 'move an event to a second owned calendar on the isolated server' {
    Invoke-Element (Wait-Name 'New calendar' $types::Button)
    Set-Text 'ListName' 'Move destination'
    Invoke-Element (Wait-Name 'Create' $types::Button)
    Wait-For 'destination created' { Find-Name 'Open Move destination actions' $types::Button } 70 | Out-Null
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    $day = [DateTime]::new([DateTime]::Today.Year, [DateTime]::Today.Month, 20)
    New-Text 'Move source' $day 'LOCATION:Original room' | node $otherClient add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Event 'Move source' | Out-Null
    Wait-Synced
    Open-Event 'Move source'
    Select-MoveCalendar 'Move destination'
    Set-Text 'TitleBox' 'Moved on Windows'
    Invoke-Element (Wait-Id 'SaveButton')
    # The editor also has a Cancel button. Wait for the modal question first.
    Wait-Name "Move this event from $(Quoted 'Fixture calendar') to $(Quoted 'Move destination') with your edits?" | Out-Null
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'move cancelled' { (Find-Id 'SaveButton').Current.HasKeyboardFocus } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Moved on Windows') 'cancel keeps the edited title'
    Assert (@(Get-Stored 'SUMMARY:Move source').Count -eq 1) 'cancel retains original'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Move event' $types::Button)
    Wait-Closed
    Wait-Synced
    Wait-Event 'Moved on Windows' | Out-Null
    Assert (-not (Get-Stored 'SUMMARY:Move source') -and -not (Get-Stored 'SUMMARY:Moved on Windows')) 'source calendar has neither copy'
}

Check 'a moved event survives restart and can return to the original calendar' {
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    Assert ((Wait-Event 'Moved on Windows').Current.Name -match ', Move destination$') 'read back from destination'
    Open-Event 'Moved on Windows'
    Assert ((Get-Text 'LocationBox') -eq 'Original room') 'other fields survived'
    Select-MoveCalendar 'Fixture calendar'
    Invoke-Element (Wait-Id 'SaveButton')
    Invoke-Element (Wait-Name 'Move event' $types::Button)
    Wait-Closed
    Wait-Synced
    Wait-Stored 'SUMMARY:Moved on Windows'
    Wait-For 'one event back on the original calendar' {
        $events = @(Get-Events 'Moved on Windows')
        $events.Count -eq 1 -and $events[0].Current.Name -match ', Fixture calendar$'
    } | Out-Null
}

Check 'an invitation requires a fresh fingerprint match for the selected collections' {
    # second-client.mjs only accepts loopback fixtures, and stores each user's session separately.
    $owner = $env:SS_FIXTURE_USER
    $recipient = 'windows-invited@example.test'
    try {
        $env:SS_FIXTURE_USER = $recipient
        node $otherClient signup
        $expected = (node $otherClient fingerprint) -join "`n"
    } finally { $env:SS_FIXTURE_USER = $owner }
    Assert ($expected.Length -gt 0) 'independent fixture fingerprint available'

    function Compare-Invite {
        Invoke-Element (Wait-Name 'Continue' $types::Button)
        $shown = Wait-Id 'InviteFingerprint'
        Assert (($shown.Current.Name -replace "`r", '') -ceq $expected) 'all characters match the recipient client'
        Wait-Id 'FingerprintMatches' | Out-Null
    }

    Open-Preferences 'Sharing'
    Wait-For 'sharing ready' { (Find-Id 'ShareButton').Current.IsEnabled } | Out-Null
    Invoke-Element (Wait-Id 'ShowUnshared')
    Invoke-Element (Wait-Name 'Add someone · Calendars · Fixture calendar' $types::Button)
    Set-Text 'ShareRecipient' $owner
    Assert (-not (Wait-Name 'Continue' $types::Button).Current.IsEnabled) 'cannot invite self'
    Set-Text 'ShareRecipient' $recipient
    Compare-Invite
    Assert (-not (Wait-Name 'Send invitation' $types::Button).Current.IsEnabled) 'no send before comparing'
    Send '{ESC}'
    Wait-For 'cancelled confirmation' { -not (Find-Id 'InviteFingerprint') } | Out-Null
    Invoke-Element (Wait-Id 'RefreshSharing')
    Wait-For 'access checked again' { (Find-Id 'ShareButton').Current.IsEnabled } | Out-Null
    if (-not (Find-Name 'Fixture calendar, Only you')) { Invoke-Element (Wait-Id 'ShowUnshared') }
    Wait-Name 'Fixture calendar, Only you' | Out-Null

    Invoke-Element (Wait-Name 'Add someone · Calendars · Fixture calendar' $types::Button)
    Set-Text 'ShareRecipient' $recipient
    Compare-Invite
    Toggle-Element (Wait-Id 'FingerprintMatches')
    Invoke-Element (Wait-Id 'EditShare')
    Wait-Id 'ShareRecipient' | Out-Null
    Assert (-not (Find-Id 'InviteFingerprint')) 'editing discards the old check'
    Select-Item 'ShareRole' 'Read/write'
    Toggle-Element (Wait-Name 'Task lists · Fixture tasks' $types::CheckBox)
    Compare-Invite
    $send = Wait-Name 'Send invitations' $types::Button
    Assert (-not $send.Current.IsEnabled) 'new selection requires a new comparison'
    (Wait-Id 'FingerprintMatches').SetFocus()
    Send ' '
    Wait-For 'explicit confirmation enabled' { $send.Current.IsEnabled } | Out-Null
    $send.SetFocus()
    Send '{ENTER}'
    Wait-For 'both invitations acknowledged' {
        $text = (Find-Id 'InviteReport').Current.Name
        $text.Contains("Shared Calendars · Fixture calendar with $recipient.") -and
            $text.Contains("Shared Task lists · Fixture tasks with $recipient.")
    } | Out-Null
    foreach ($list in 'Fixture calendar', 'Fixture tasks') {
        Wait-Name "$list, $recipient · Invited · Read/write" | Out-Null
    }
    Invoke-Element (Wait-Id 'ShareButton')
    Set-Text 'ShareRecipient' $recipient
    foreach ($label in 'Calendars · Fixture calendar', 'Task lists · Fixture tasks') {
        Assert (-not (Wait-Name "$label · already shared" $types::CheckBox).Current.IsEnabled) 'pending invitations cannot be repeated'
    }
    Send '{ESC}'
    Wait-For 'share closed' { -not (Find-Id 'ShareRecipient') } | Out-Null
}

Check 'cancel a pending invitation and manage the confirmed member on the isolated server' {
    $recipient = 'windows-invited@example.test'
    $blockMembers = "$env:SS_FIXTURE_WORK/block-members"
    $lost = "$env:SS_FIXTURE_WORK/lose-role"
    $writes = "$env:SS_FIXTURE_WORK/access-writes"
    function Open-Access([string] $Label) {
        $button = Wait-For 'enabled collection access button' {
            $entry = Find-Name "People with access · $Label" $types::Button
            if ($entry -and $entry.Current.IsEnabled) { $entry }
        }
        $button.SetFocus()
        Send '{ENTER}'
        Wait-Name 'People with access' | Out-Null
        Assert (-not (Find-Name 'Leave' $types::Button)) 'administrators cannot leave'
    }
    function Open-Role([string] $Before, [string] $After) {
        Open-Access 'Fixture calendar · Calendar'
        (Wait-Name "Access for $recipient · $Before").SetFocus()
        Send '{ENTER}'
        Invoke-Element (Wait-Name $After $types::MenuItem)
    }
    try {
        Set-Content $blockMembers 'block'
        Open-Preferences 'Sharing'
        Wait-For 'incomplete membership' { (Find-Id 'RefreshSharing').Current.IsEnabled } | Out-Null
        Wait-Name "Fixture tasks, $recipient · Invited · Read/write`nCouldn’t check who else has access." | Out-Null
        Assert (-not (Find-Name 'People with access · Fixture tasks · Task list')) 'no access changes on partial reads'
        Remove-Item $blockMembers
        Invoke-Element (Wait-Id 'RefreshSharing')
        Open-Access 'Fixture tasks · Task list'
        Save-Screenshot 'real-sharing-pending'
        Invoke-Element (Wait-Name "Cancel invite for $recipient" $types::Button)
        Wait-Name "Cancelled the invite for $recipient to Fixture tasks · Task list." | Out-Null
        Wait-For 'cancelled invitation gone' {
            (Find-Id 'RefreshSharing').Current.IsEnabled -and -not (Find-Name 'People with access · Fixture tasks · Task list')
        } | Out-Null

        node $otherClient fingerprint | node "$PSScriptRoot/incoming.mjs" accept
        Invoke-Element (Wait-Id 'RefreshSharing')
        Wait-Name "Fixture calendar, $recipient · Read/write" | Out-Null
        Open-Role 'Read/write' 'Admin'
        Wait-Name "Make $recipient an admin of Fixture calendar · Calendar? Admins can invite and remove people, including you." | Out-Null
        Save-Screenshot 'real-sharing-admin-warning'
        Send '{ESC}'
        Wait-For 'admin promotion cancelled' { -not (Find-Name 'Make admin' $types::Button) } | Out-Null
        Assert (((Get-Content $writes) -join ',') -eq 'cancel') 'no writes from cancelled promotion'
        Open-Role 'Read/write' 'Admin'
        Invoke-Element (Wait-Name 'Make admin' $types::Button)
        Wait-Name "$recipient is now an admin of Fixture calendar · Calendar." | Out-Null
        Wait-Name "Fixture calendar, $recipient · Admin" | Out-Null

        Set-Content $lost 'drop'
        Open-Role 'Admin' 'Read-only'
        Wait-Name 'Change unconfirmed. Sync and check access before trying again.' | Out-Null
        Wait-Name "Fixture calendar, $recipient · Read-only" | Out-Null
        Remove-Item $lost
        Open-Role 'Read-only' 'Read/write'
        Wait-Name "Fixture calendar, $recipient · Read/write" | Out-Null
        Open-Access 'Fixture calendar · Calendar'
        Save-Screenshot 'real-sharing-members'
        Invoke-Element (Wait-Name "Remove $recipient" $types::Button)
        Wait-Name "Remove $recipient from Fixture calendar · Calendar? Removing someone does not revoke a key they already received." | Out-Null
        Send '{ESC}'
        Wait-For 'removal cancelled' { -not (Find-Name 'Remove' $types::Button) } | Out-Null
        Open-Access 'Fixture calendar · Calendar'
        Invoke-Element (Wait-Name "Remove $recipient" $types::Button)
        Invoke-Element (Wait-Name 'Remove' $types::Button)
        Wait-Name "Removed $recipient from Fixture calendar · Calendar." | Out-Null
        Invoke-Element (Wait-Id 'ShowUnshared')
        Wait-Name 'Fixture calendar, Only you' | Out-Null
        Assert (((Get-Content $writes) -join ',') -eq 'cancel,PATCH,PATCH,PATCH,DELETE') 'one write per confirmed change, no retry after a lost response'
    } finally { Remove-Item $blockMembers, $lost -ErrorAction Ignore }
}

Check 'the calendar stores the label name and keeps its color on this device' {
    Open-Event 'Kept'
    Add-EventLabel 'Money'
    Set-LabelColor 'Money' '#fef08a' | Out-Null
    Assert-LightLabel 'Money'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    $eventText = (Get-Stored 'SUMMARY:Kept').content
    Assert ($eventText -match 'CATEGORIES:Money' -and $eventText -notmatch 'fef08a') 'only the name reached the server'
}

Check 'after restart the color remains and clearing the last label removes categories' {
    Open-Event 'Kept'
    Assert-LightLabel 'Money'
    Set-Text 'LocationBox' 'Room with labels'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Assert ((Get-Stored 'SUMMARY:Kept').content -match 'CATEGORIES:Money') 'unrelated edits preserve labels'
    Assert ((Get-Stored 'SUMMARY:Kept').content.Contains('TRIGGER:-PT45M')) 'unrelated label and location edits preserve the alarm'
    Open-Event 'Kept'
    Invoke-Element (Wait-Name 'Remove label: Money' $types::Button)
    Wait-Name 'Suggest Money' $types::Button | Out-Null
    # Saving with a suggestion open must not add the highlighted label back.
    Send '^s'
    Wait-Closed
    Assert ((Get-Stored 'SUMMARY:Kept').content -notmatch 'CATEGORIES:') 'explicitly cleared categories'
}

$script:privateView = $false

Check 'closing the window while a change is being saved' {
    Open-Event 'Kept'
    Set-Text 'LocationBox' 'Room 6'
    Set-Content $lose 'hold'
    Invoke-Element (Wait-Id 'SaveButton')
    Send '%{F4}'
    Wait-Name 'A change is still being saved.' | Out-Null
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'the question to go' { -not (Find-Name 'Lose unsaved changes?') } | Out-Null
    Assert ((Get-Text 'LocationBox') -eq 'Room 6') 'the editor while it waits'
    Remove-Item $lose
    Wait-Closed
    Assert (@(Get-Stored 'LOCATION:Room 6').Count -eq 1) 'the change on the server'
}

$other = "friend-$env:SS_FIXTURE_USER"
Check 'a change that was not saved survives signing in again and makes no second event' {
    node $otherClient share
    (Wait-Id 'NewButton').SetFocus()
    Send '^1'
    # A day without other events, because the month shows only a few of each. The 10th or the 11th.
    $day = [DateTime]::new([DateTime]::Today.Year, [DateTime]::Today.Month, 11 - [DateTime]::Today.Day % 2)
    $original = New-Text 'Overtaken' $day 'BEGIN:VALARM', 'ACTION:DISPLAY', 'TRIGGER:-PT15M', 'DESCRIPTION:Meeting', 'END:VALARM'
    $uid = $original | node $otherClient add
    Invoke-Element (Wait-Id 'SyncButton')
    Open-Event 'Overtaken'
    Select-Item 'Reminder1' '5 minutes before'
    Set-Content $lose 'changes'
    Save-As 'Typed'
    Wait-Closed
    # Both clients have changed the same alarm. Keep the remote row for review.
    $original.Replace('SUMMARY:Overtaken', 'SUMMARY:Theirs again').Replace('TRIGGER:-PT15M', 'TRIGGER:-PT30M') |
        node $otherClient edit $uid | Out-Null
    Remove-Item $lose
    Invoke-Element (Wait-Id 'SyncButton')
    $note = "$([char]0x201C)Typed$([char]0x201D) was changed elsewhere. Your changes are not saved."
    Wait-Name $note | Out-Null

    node "$PSScriptRoot/end-sessions.mjs"
    Invoke-Element (Wait-Id 'SyncButton')
    Invoke-Element (Wait-Id 'SignInButton')

    # Someone else cannot sign in over it.
    Set-Text 'NameField' $other
    Send-Password $env:SS_FIXTURE_PASSWORD
    Wait-Name 'The other account still has unsaved changes. Log out of it first.' | Out-Null
    Save-Screenshot 'sign-in-other-account'

    # Signed in again, but the events are not there yet. That does not mean this one was deleted.
    Set-Content $lose 'lists'
    Set-Text 'NameField' $env:SS_FIXTURE_USER
    Send-Password $env:SS_FIXTURE_PASSWORD
    Send-RecoveryCode $script:codes[2]
    Wait-Name $note | Out-Null
    Assert (-not (Get-Events 'Theirs again')) 'no events yet'
    Invoke-Element (Wait-Id 'WaitingButton')
    Wait-Name 'The server cannot be reached.' | Out-Null
    Assert (-not (Find-Id 'TitleBox')) 'no editor for a new event'
    Remove-Item $lose
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'the events' { Get-Events 'Theirs again' } 70 | Out-Null
    Wait-For 'the end of the sync' { (Get-Sync).StartsWith('Synced') } 70 | Out-Null
    Invoke-Element (Wait-Id 'WaitingButton')
    Wait-Name 'Your changes are not saved.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Typed') 'the typed title'
    Wait-Name 'The schedule changed. Review the date, repeat and reminders before saving.' | Out-Null
    Assert ((Get-Choice 'Reminder 1') -eq '30 minutes before') 'the conflicting server reminder is shown'
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Closed
    Wait-Event 'Typed' | Out-Null
    Wait-Stored 'SUMMARY:Typed'
    $retried = (Get-Stored 'SUMMARY:Typed').content
    Assert ($retried.Contains('TRIGGER:-PT30M') -and ([regex]::Matches($retried, 'BEGIN:VALARM')).Count -eq 1) 'retry preserved the reviewed reminder'
    Assert (-not (Get-Stored 'SUMMARY:Theirs again')) 'the same event'
}

Check 'another account gets nothing of the one before' {
    Open-Event 'Kept'
    Set-Text 'TitleBox' 'Half written'
    node "$PSScriptRoot/end-sessions.mjs"
    Invoke-Element (Wait-Id 'SaveButton')
    Wait-Name 'Your session ended. Sign in to save.' | Out-Null
    Invoke-Element (Wait-Name 'Sign in' $types::Button)
    Set-Text 'NameField' $other
    Send-Password $env:SS_FIXTURE_PASSWORD
    Wait-Name 'Use the same account and server to continue editing. Close the editor to switch accounts.' | Out-Null
    Save-Screenshot 'sign-in-editor-account'
    Invoke-Element (Wait-Id 'CancelButton')
    Assert ((Get-Text 'TitleBox') -eq 'Half written') 'the typed title'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed

    Invoke-Element (Wait-Id 'SignInButton')
    Set-Text 'NameField' $other
    Send-Password $env:SS_FIXTURE_PASSWORD
    Wait-Name 'Shared' | Out-Null
    Assert (-not (Get-Events 'Kept') -and -not (Find-Name 'Fixture calendar')) 'nothing of the first account'
    Exit-Account
    Assert-Disk
}

$ready = { Wait-Id 'NameField' | Out-Null }
Check 'signing in for this time only' {
    Set-Server
    (Get-Pattern (Wait-Id 'RememberBox') ([Windows.Automation.TogglePattern]::Pattern)).Toggle()
    Send-Password $env:SS_FIXTURE_PASSWORD
    Send-RecoveryCode $script:codes[3]
    Wait-Event 'Kept' | Out-Null
    Open-Preferences 'Import'
    Wait-Name 'Choose “Keep me signed in on this device” when signing in to import files.' | Out-Null
    Wait-For 'temporary session destinations loaded' {
        (Find-Id 'ImportContact') -and -not (Find-Id 'ImportStatus')
    } | Out-Null
    Assert (-not (Wait-Id 'ImportContact').Current.IsEnabled) 'temporary session cannot import'
    Assert (-not (Wait-Id 'ClearEvent0').Current.IsEnabled) 'temporary session cannot clear'
    Invoke-Element (Wait-Id 'ImportGuide')
    Invoke-Element (Wait-Id 'GuideFile')
    Wait-Id 'GuideRestriction' | Out-Null
    Assert (-not (Wait-Id 'ImportEvent').Current.IsEnabled) 'guide respects the same temporary session restriction'
    Assert-Disk
}

Set-Content "$folder/session" 'damaged'
$notRead = 'Your session could not be read. Sign in again.'
Check 'a session that cannot be read, and one that cannot be stored' {
    Wait-Name $notRead | Out-Null
    Assert (-not (Find-Id 'NewButton')) 'no calendar before the sign-in'
    Save-Screenshot 'session-not-read'

    # A folder in the place of the new file, so that nothing can be written.
    New-Item -ItemType Directory "$folder/session.new" | Out-Null
    Set-Server
    Send-Password $env:SS_FIXTURE_PASSWORD
    Send-RecoveryCode $script:codes[4]
    Wait-Event 'Kept' | Out-Null
    Wait-Name 'Windows could not store your session. Sign in again at the next start.' | Out-Null
    Assert ((Wait-Id 'NewButton').Current.IsEnabled) 'changes are possible'
    Save-Screenshot 'session-not-stored'
    Open-Preferences 'Experimental'
    Wait-Name 'Windows could not store your data. Check device storage and sign in again.' | Out-Null
    Assert ((Find-Id 'CopyUnavailable') -or -not (Wait-Id 'KeepOfflineCopy').Current.IsEnabled) 'failed session storage cannot enable an offline copy'
    Remove-Item "$folder/session.new"
}

Check 'the next sign-in stores the session again' {
    Set-Server
    Send-Password $env:SS_FIXTURE_PASSWORD
    Send-RecoveryCode $script:codes[5]
    Wait-Event 'Kept' | Out-Null
    Assert-Disk 'copy', 'session'
    Choose-Page 'Settings'
    Invoke-Element (Wait-Id 'SettingsSecurity')
    $script:privateView = $true
    # This account has used the first six recovery codes for sign-in.
    $remaining = "Recovery codes left: $($script:codes.Count - 6)"
    Wait-Name $remaining | Out-Null
    Assert ((Wait-Id 'TwoFactorMessage').Current.Name -eq 'On') 'server confirms two-factor protection'
    Assert (-not (Find-Id 'EnableTwoFactor')) 'no enrollment on an enabled account'
    foreach ($action in 'ReplaceCodes', 'DisableTwoFactor') {
        Wait-For 'security change enabled' { (Find-Id $action).Current.IsEnabled } | Out-Null
        (Wait-Id $action).SetFocus()
        Send '{ENTER}'
        Wait-Id 'SecurityFactor' | Out-Null
        Assert (-not (Wait-Name 'Confirm' $types::Button).Current.IsEnabled) 'no confirmation without an explicit factor'
        (Wait-Name 'Use a recovery code' $types::Button).SetFocus()
        Send ' '
        Wait-Name 'Enter one of your recovery codes.' | Out-Null
        Assert (-not (Wait-Name 'Confirm' $types::Button).Current.IsEnabled) 'switching factor never submits'
        Send '{ESC}'
        Wait-For 'security change cancelled' {
            -not (Find-Id 'SecurityFactor') -and (Find-Id $action).Current.IsEnabled
        } | Out-Null
        Wait-Name $remaining | Out-Null
    }
    Assert (-not (Test-Path "$env:SS_FIXTURE_WORK/unexpected-security-write")) 'no security write on cancellation'
    $failure = "$env:SS_FIXTURE_WORK/mfa-failure"
    try {
        Set-Content $failure 'unsupported'
        (Wait-Id 'RefreshTwoFactor').SetFocus()
        Send '{ENTER}'
        Wait-Name 'This server does not report two-factor status.' | Out-Null
        Assert (-not (Find-Name $remaining)) 'no previous count on unsupported servers'
        Set-Content $failure 'unavailable'
        Invoke-Element (Wait-Id 'RefreshTwoFactor')
        Wait-Name "Couldn't check two-factor status." | Out-Null
        Assert (-not (Find-Id 'TwoFactorHint')) 'a failed read does not imply disabled protection'
        Assert (-not (Find-Id 'ReplaceCodes') -and -not (Find-Id 'DisableTwoFactor')) 'failed read clears prior actions'

        # Change the visible status first so a stale 503 result cannot pass the next check.
        Set-Content $failure 'unsupported'
        Invoke-Element (Wait-Id 'RefreshTwoFactor')
        Wait-Name 'This server does not report two-factor status.' | Out-Null
        Set-Content $failure 'bare-404'
        Invoke-Element (Wait-Id 'RefreshTwoFactor')
        Wait-Name "Couldn't check two-factor status." | Out-Null
        Assert (-not (Find-Id 'TwoFactorHint') -and -not (Find-Id 'EnableTwoFactor') -and
            -not (Find-Id 'ReplaceCodes') -and -not (Find-Id 'DisableTwoFactor')) 'a bare 404 supplies no status or actions'
    } finally { Remove-Item $failure }
    Invoke-Element (Wait-Id 'RefreshTwoFactor')
    Wait-Name $remaining | Out-Null
    Assert (-not (Find-Name 'Copy fingerprint')) 'copy unavailable before reveal'
    Invoke-Element (Wait-Name 'Reveal fingerprint' $types::Button)
    Wait-Name 'Copy fingerprint' $types::Button | Out-Null
    Invoke-Element (Wait-Name 'Hide fingerprint' $types::Button)
    Wait-For 'fingerprint hidden again' { -not (Find-Name 'Copy fingerprint') } | Out-Null
    $script:privateView = $false
    Show-SettingsSection 'CalendarPreferences'
    Wait-For 'server preferences loaded' { (Find-Id 'dayStartHour').Current.IsEnabled } | Out-Null
    Choose-Preference 'dayStartHour' 'Start' '{HOME}{DOWN 8}' '08:00'
    Wait-Name 'Changes saved on this device only.' | Out-Null
    Invoke-Element (Wait-Id 'SendSettings')
    Wait-For 'settings confirmed' { -not (Find-Name 'Changes saved on this device only.') } | Out-Null
    Assert-Disk 'copy', 'session', 'device'
}

# While another program has the file open like this, it can be read but not deleted.
function Lock-Session { [IO.File]::Open("$folder/session", 'Open', 'Read', 'Read') }

$ready = { Wait-Event 'Kept' | Out-Null }
Check 'signing out with a session that cannot be deleted' {
    $held = Lock-Session
    try { Exit-Account } finally { $held.Dispose() }
    Assert (-not (Find-Name $notRead)) 'nothing about reading'
    Assert-Disk 'session', 'wipe'
}

$ready = { Wait-For 'the sign-in' { (Find-Id 'NameField') -or (Find-Id 'SignInButton') } | Out-Null }
Check 'the session that was left cannot be used' {
    Assert (-not (Get-Events 'Kept')) 'no events'
    Save-Screenshot 'session-left'
    Assert-Disk # This start has finished the sign-out.
}

$ready = { Wait-Id 'NameField' | Out-Null }
Check 'signing out with neither the session deleted nor the server there' {
    Set-Server
    Send-Password $env:SS_FIXTURE_PASSWORD
    Send-RecoveryCode $script:codes[6]
    Wait-Event 'Kept' | Out-Null
    $held = Lock-Session
    try {
        Set-Content $lose 'everything'
        Send-SignOut
        Wait-Name 'You are still signed in. Windows could not remove the session. Try again.' | Out-Null
        Assert ([bool](Get-Events 'Kept')) 'the calendar is still there'
        Save-Screenshot 'session-not-deleted'
    }
    finally { $held.Dispose() }
    Exit-Account
    Assert-Disk
}

Remove-Item $lose -ErrorAction Ignore # The check before has left it.
$script:privateView = $true
Check 'review incoming invitations with a separate loopback sender' {
    $originalUser = $env:SS_FIXTURE_USER
    $peer = "$PSScriptRoot/incoming.mjs"
    $lost = "$env:SS_FIXTURE_WORK/lose-acceptance"
    $blockInbox = "$env:SS_FIXTURE_WORK/block-inbox"
    $mixedInbox = "$env:SS_FIXTURE_WORK/mixed-inbox"
    $answers = "$env:SS_FIXTURE_WORK/invitation-answers"
    $sender = 'windows-inviter@example.test'
    function Open-Review([string] $Label) {
        $review = Wait-For 'enabled review for the chosen invitation' {
            $button = Find-Name "Review · $sender · $Label" $types::Button
            if ($button -and $button.Current.IsEnabled) { $button }
        }
        $review.SetFocus()
        Send '{ENTER}'
        $shown = Wait-Id 'SenderFingerprint'
        Assert (($shown.Current.Name -replace "`r", '') -ceq $expected) 'sender fingerprint matches the independent peer'
        Assert (-not (Wait-Name 'Accept' $types::Button).Current.IsEnabled) 'each review requires a fresh comparison'
    }
    function Confirm-Review {
        (Wait-Id 'SenderMatches').SetFocus()
        Send ' '
        $accept = Wait-Name 'Accept' $types::Button
        Assert $accept.Current.IsEnabled 'matching the fingerprint enables acceptance'
        $accept.SetFocus()
        Send '{ENTER}'
    }
    try {
        $env:SS_FIXTURE_USER = 'windows-inbox@example.test'
        node $otherClient signup
        $expected = (node $peer prepare) -join "`n"
        Assert ($expected.Length -gt 0) 'sender has a fingerprint'
        Set-Server
        Send-Password $env:SS_FIXTURE_PASSWORD
        Wait-Synced
        Open-Preferences 'Sharing'
        Wait-Name 'Invitations for you (4)' | Out-Null
        Assert ((Wait-Id 'InboxStatus').Current.Name -eq 'Invitations for you (4)') 'the inbox heading is exposed'
        Wait-Name 'This invitation is for a kind of collection the app does not use.' | Out-Null
        Assert (-not (Find-Name "Review · $sender · Shared collection · Read-only")) 'unsupported kind cannot be accepted'
        Open-Review 'Calendar · Read-only'
        Send '{ESC}'
        Wait-For 'review dismissed' { -not (Find-Id 'SenderFingerprint') } | Out-Null
        Assert (-not (Test-Path $answers)) 'cancel sent no response'
        Set-Content $blockInbox 'block'
        Invoke-Element (Wait-Id 'RefreshSharing')
        Wait-Name "Couldn’t load invitations. Refresh to try again." | Out-Null
        Assert ((Wait-Id 'InboxStatus').Current.Name -eq "Couldn’t load invitations. Refresh to try again.") 'the inbox error is exposed'
        Assert (-not (Find-Name 'Invitations for you (4)')) 'failed read drops the previous snapshot'
        Remove-Item $blockInbox
        Wait-For 'sharing inventory still readable' { (Find-Id 'RefreshSharing').Current.IsEnabled } | Out-Null
        Invoke-Element (Wait-Id 'RefreshSharing')
        Wait-For 'the fresh inbox is actionable' {
            (Find-Name "Decline · $sender · Shared collection · Read-only" $types::Button).Current.IsEnabled
        } | Out-Null
        Invoke-Element (Wait-Name "Decline · $sender · Shared collection · Read-only" $types::Button)
        Wait-Name "Declined the invitation from $sender." | Out-Null
        Wait-Name 'Invitations for you (3)' | Out-Null

        Open-Review 'Calendar · Read-only'
        Confirm-Review
        Wait-Name 'Invitation accepted. Shared collections are refreshing now.' | Out-Null
        Wait-Name 'Peer calendar, Shared with you · Read-only' | Out-Null
        Wait-Name 'Invitations for you (2)' | Out-Null

        Open-Review 'Task list · Read/write'
        Set-Content $lost 'drop'
        Confirm-Review
        Wait-Name 'Acceptance unconfirmed. Sync and check your shared collections before trying again.' | Out-Null
        Wait-Name 'Peer tasks, Shared with you · Read/write' | Out-Null
        Remove-Item $lost
        Wait-Name 'Invitation for you' | Out-Null

        # Mix four damaged rows with the last real invitation.
        Wait-For 'ready to refresh the inbox' { (Find-Id 'RefreshSharing').Current.IsEnabled } | Out-Null
        Set-Content $mixedInbox 'mix'
        Invoke-Element (Wait-Id 'RefreshSharing')
        Wait-Name 'Invitations for you (5)' | Out-Null
        Wait-Name 'This invitation cannot be uniquely identified. No action is available.' | Out-Null
        Wait-Name "The sender’s identity could not be verified." | Out-Null
        Wait-Name 'This invitation cannot be opened.' | Out-Null
        Wait-For 'mixed inbox ready' { (Find-Id 'RefreshSharing').Current.IsEnabled } | Out-Null
        $duplicate = 'duplicate@example.test · Shared collection · Read-only'
        foreach ($label in $duplicate, "$duplicate (2)") {
            Wait-Name $label | Out-Null
            Assert (-not (Find-Name "Review · $label") -and -not (Find-Name "Decline · $label")) 'ambiguous invitations have no actions'
        }
        Open-Review 'Address book · Read-only'
        Send '{ESC}'
        Wait-For 'valid invitation still reviewable' { -not (Find-Id 'SenderFingerprint') } | Out-Null
        foreach ($name in 'Unknown sender', $sender) {
            $label = "$name · Shared collection · Read-only"
            Assert (-not (Find-Name "Review · $label")) 'damaged invitations cannot be accepted'
            (Wait-Name "Decline · $label" $types::Button).SetFocus()
            Send '{ENTER}'
            Wait-Name 'Decline invitation?' | Out-Null
            Send '{ESC}'
            Wait-For 'decline cancelled' { -not (Find-Name 'Decline invitation?') } | Out-Null
        }
        Assert (((Get-Content $answers) -join ',') -eq 'decline,accept,accept') 'cancelling never answered a damaged invitation'
        Invoke-Element (Wait-Name "Decline · $sender · Shared collection · Read-only" $types::Button)
        Invoke-Element (Wait-Name 'Decline' $types::Button)
        Wait-Name 'Invitation declined.' | Out-Null
        Wait-Name 'Invitation for you' | Out-Null
        Open-Review 'Address book · Read-only'
        node $peer withdraw
        Confirm-Review
        Wait-Name 'The invitation changed or is no longer available.' | Out-Null
        Wait-For 'inbox read completed' { (Find-Id 'RefreshSharing').Current.IsEnabled } | Out-Null
        Assert (-not (Find-Id 'InboxStatus')) 'all invitations resolved'
        Assert (((Get-Content $answers) -join ',') -eq 'decline,accept,accept,decline-unreadable') 'one response each, no retry after a lost answer or withdrawal'
        Invoke-Element (Wait-Name 'People with access · Peer calendar · Calendar' $types::Button)
        Wait-Name 'Shared with you · Read-only. Only its admins can change who has access.' | Out-Null
        Invoke-Element (Wait-Name 'Leave' $types::Button)
        Wait-Name 'Leave shared Peer calendar · Calendar? This removes it from this account.' | Out-Null
        Invoke-Element (Wait-Name 'Leave' $types::Button)
        Wait-Name 'Left Peer calendar · Calendar.' | Out-Null
        Wait-Synced
        Wait-For 'membership refreshed after leaving' {
            (Find-Id 'RefreshSharing').Current.IsEnabled -and (Find-Name 'Peer tasks, Shared with you · Read/write') -and
                -not (Find-Name 'Peer calendar, Shared with you · Read-only')
        } | Out-Null
        Assert (@(Get-Content "$env:SS_FIXTURE_WORK/access-writes" | Where-Object { $_ -eq 'POST' }).Count -eq 1) 'one leave request'
        Exit-Account
    } finally {
        Remove-Item $lost, $blockInbox, $mixedInbox -ErrorAction Ignore
        $env:SS_FIXTURE_USER = $originalUser
    }
}

$script:privateView = $false
$asUser = $true
$id = 'SilentSuite.Desktop.Test'
Check 'a reminder of a real event, and the window comes back when the session ends' {
    Set-Server
    Send-Password $env:SS_FIXTURE_PASSWORD
    Send-RecoveryCode $script:codes[7]
    Wait-Event 'Kept' | Out-Null
    (Wait-Id 'NewButton').SetFocus()
    Send '^1' # The moved event was saved on the 10th or 11th of the month.
    Wait-Event 'Typed' | Out-Null
    Open-Settings
    Switch-To 'RemindersSwitch' $true
    Close-Settings
    $at = [DateTime]::UtcNow.AddSeconds(75).ToString("yyyyMMdd'T'HHmmss'Z'")
    New-Text 'Rings soon' ([DateTime]::Today.AddDays(1)) 'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:Rings', "TRIGGER;VALUE=DATE-TIME:$at", 'END:VALARM' |
        node $otherClient add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    # Month can collapse tomorrow's event into +N. Agenda shows every event.
    (Wait-Id 'NewButton').SetFocus()
    Send '^3'
    Wait-Event 'Rings soon' | Out-Null
    (Wait-Id 'NewButton').SetFocus()
    Send '^1'
    Wait-Event 'Typed' | Out-Null
    # The window waits for the answer of the server before it hides.
    Open-Event 'Typed'
    Set-Text 'LocationBox' 'Room 7'
    Set-Content $lose 'hold'
    Invoke-Element (Wait-Id 'SaveButton')
    (Get-Frame).Close()
    Start-Sleep -Seconds 1
    Assert (Test-Shown) 'the window while the change is being saved'
    Remove-Item $lose
    Wait-Hidden
    Assert (@(Get-Stored 'LOCATION:Room 7').Count -eq 1) 'the change on the server'
    Assert (-not (Get-Notifications $id)) 'nothing before its time'

    # Turned off while the window is hidden. The core looks at every full minute.
    Set-Notifications $false
    try {
        Wait-Shown 150
        Wait-Name 'Notifications are off for this app in Windows.' | Out-Null
        Assert ("$(Get-Notifications $id)" -notmatch 'Rings soon') 'no notification while they are off'
        Save-Screenshot 'real-blocked-hidden'
    }
    finally { Set-Notifications $true }
    (Get-Frame).Close()
    Wait-Hidden
    Wait-For 'the notification' { "$(Get-Notifications $id)".Contains('<text>Rings soon</text>') } 150 | Out-Null
    Assert (-not (Test-Shown)) 'no window'

    node "$PSScriptRoot/end-sessions.mjs"
    Wait-Shown
    Wait-Name 'Your session ended. Sign in to sync and make changes.' | Out-Null
    Save-Screenshot 'real-session-ended-hidden'
    Send-Quit
    Wait-Exit
    Assert (Test-Key $id) 'reminders are still on'
}

# Check waits for the window, so each of these also says that there is one.
$arguments = '--background'
$ready = { Wait-Id 'SignInButton' | Out-Null }
Check 'a start without a window shows it if the session has ended' {
    Wait-Name 'Your session ended. Sign in to sync and make changes.' | Out-Null
    Exit-Account
    Wait-For 'reminders to be off' { -not (Test-Key $id) } | Out-Null
}

New-Item "HKCU:/Software/Classes/AppUserModelId/$id" | Out-Null # As if the session had gone in another way.
$ready = { Wait-Id 'NameField' | Out-Null }
Check 'a start without a window shows it if nobody is signed in' {
    Wait-For 'reminders to be off' { -not (Test-Key $id) } | Out-Null
    Assert-Disk
}

if ($script:failed) { throw "$($script:failed) checks failed" }
