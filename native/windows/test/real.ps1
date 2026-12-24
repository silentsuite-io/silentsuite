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
$folder = "$env:LOCALAPPDATA/SilentSuite Desktop"

# An event of the other client, at ten in the morning in Berlin.
function New-Text([string] $Title, [DateTime] $Day = [DateTime]::Today, [string[]] $More) {
    $date = $Day.ToString('yyyyMMdd')
    $lines = @('BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', "UID:$([guid]::NewGuid())", "SUMMARY:$Title",
        "DTSTART;TZID=Europe/Berlin:${date}T100000", "DTEND;TZID=Europe/Berlin:${date}T110000") +
        $More + @('END:VEVENT', 'END:VCALENDAR', '')
    ($lines | Where-Object { $null -ne $_ }) -join "`r`n"
}

# The events the other client finds on the server that contain this text.
function Get-Stored([string] $Text) {
    node $otherClient show | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object { $_.content.Contains($Text) }
}

function Set-Server {
    Set-Text 'NameField' $env:SS_FIXTURE_USER
    (Get-Pattern (Wait-Id 'OwnServer') ([Windows.Automation.TogglePattern]::Pattern)).Toggle()
    Set-Text 'ServerField' $env:SS_FIXTURE_SERVER
}

# Typed, because a password box takes no text from UI Automation.
function Send-Password([string] $Password) {
    (Wait-Id 'PasswordField').SetFocus()
    Send "^a$Password{ENTER}"
}

function Send-RecoveryCode([string] $Code) {
    Wait-Id 'CodeField' | Out-Null
    Invoke-Element (Wait-Name 'Use a recovery code')
    Set-Text 'CodeField' $Code
    Invoke-Element (Wait-Id 'ConfirmButton')
}

function Save-As([string] $Title, [string] $Which) {
    Set-Text 'TitleBox' $Title
    Invoke-Element (Wait-Id 'SaveButton')
    if ($Which) { Invoke-Element (Wait-Name $Which $types::MenuItem) }
}

node $otherClient signup
$uid = New-Text 'Müller 日本' | node $otherClient add

Check 'a real account from sign-in to sign-out' {
    Assert (-not (Find-Id 'NewButton')) 'no calendar before the sign-in'
    Set-Server
    Send-Password 'wrong'
    Wait-Name 'Wrong name or password.' | Out-Null
    Send-Password $env:SS_FIXTURE_PASSWORD
    Wait-Event 'Müller 日本' | Out-Null
    Wait-Name 'Fixture calendar' | Out-Null
    Save-Screenshot 'real-month'
    (Wait-Id 'NewButton').SetFocus()
    Send '^3' # The agenda has room for all events of a day.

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
    Open-Event 'Made here'
    Save-As 'Changed here'
    Wait-Closed
    Wait-Event 'Changed here' | Out-Null
    Assert (@(Get-Stored 'SUMMARY:Changed here').Count -eq 1) 'the change on the server'
    Assert (-not (Get-Stored 'SUMMARY:Made here')) 'the same event on the server'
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
    Save-As 'Mine'
    $reload = Wait-Name 'Discard and reload' $types::Button
    Assert ((Get-Text 'TitleBox') -eq 'Mine') 'the typed title'
    Assert (-not (Get-Stored 'SUMMARY:Mine')) 'their version on the server'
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
    Send-RecoveryCode '0000-0000-0000-0000'
    Wait-Name 'Wrong code.' | Out-Null
    Set-Text 'CodeField' $script:codes[0]
    Invoke-Element (Wait-Id 'ConfirmButton')
    Wait-For 'the editor as it was' { (Get-Text 'TitleBox') -eq 'Kept' } | Out-Null
    # The core has to read the calendars again before it can save.
    Wait-For 'the editor to save' {
        $save = Find-Id 'SaveButton'
        if ($save -and $save.Current.IsEnabled) { Invoke-Element $save }
        Start-Sleep -Milliseconds 500
        -not (Find-Id 'TitleBox')
    } | Out-Null
    Wait-Event 'Kept' | Out-Null
    Assert (@(Get-Stored 'SUMMARY:Kept').Count -eq 1) 'the kept change on the server'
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

    (Get-Pattern (Wait-Id 'AccountButton') ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
    Invoke-Element (Wait-Name 'Sign out' $types::MenuItem)
    Invoke-Element (Wait-Name 'Sign out' $types::Button)
    Wait-Id 'NameField' | Out-Null
    Assert ((Get-Text 'NameField') -eq '') 'an empty name'
}

Check 'signing in again with the app closed in between' {
    Set-Server
    Send-Password $env:SS_FIXTURE_PASSWORD
    Send-RecoveryCode $script:codes[1]
    Wait-Event 'Kept' | Out-Null
}

# Closed without signing out. The next start knows nothing, and the disk holds only key fingerprints.
Check 'nothing readable stays on disk' {
    Assert (-not (Find-Id 'NewButton')) 'no calendar before the sign-in'
    $files = @(Get-ChildItem $folder -Recurse -File)
    Assert ($files.Count -eq 2) "the lock and one file of fingerprints, not $($files.Name -join ', ')"
    $secrets = 'Kept', 'Fixture calendar', $env:SS_FIXTURE_USER, $env:SS_FIXTURE_PASSWORD
    foreach ($file in $files) {
        if ($file.Name -eq 'lock') { Assert ($file.Length -eq 0) 'an empty lock file'; continue }
        $text = Get-Content $file.FullName -Raw
        # Not which one: this goes to a public log.
        Assert (-not ($secrets | Where-Object { $text.Contains($_) })) 'no account data in the file'
    }
}

if ($script:failed) { throw "$($script:failed) checks failed" }
