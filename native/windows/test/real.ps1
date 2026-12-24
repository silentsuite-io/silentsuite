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

function New-Text([string] $Title) {
    $day = [DateTime]::Today.ToString('yyyyMMdd')
    'BEGIN:VCALENDAR', 'VERSION:2.0', 'BEGIN:VEVENT', 'UID:windows-app', "SUMMARY:$Title",
        "DTSTART;TZID=Europe/Berlin:${day}T100000", "DTEND;TZID=Europe/Berlin:${day}T110000",
        'END:VEVENT', 'END:VCALENDAR', '' -join "`r`n"
}

# Typed, because a password box takes no text from UI Automation.
function Sign-In([string] $Password) {
    (Wait-Id 'PasswordField').SetFocus()
    Send "^a$Password{ENTER}"
}

node $otherClient signup
$uid = New-Text 'Müller 日本' | node $otherClient add

Check 'a real account from sign-in to sign-out' {
    Assert (-not (Find-Id 'NewButton')) 'no calendar before the sign-in'
    Set-Text 'NameField' $env:SS_FIXTURE_USER
    (Get-Pattern (Wait-Id 'OwnServer') ([Windows.Automation.TogglePattern]::Pattern)).Toggle()
    Set-Text 'ServerField' $env:SS_FIXTURE_SERVER
    Sign-In 'wrong'
    Wait-Name 'Wrong name or password.' | Out-Null
    Sign-In $env:SS_FIXTURE_PASSWORD
    Wait-Event 'Müller 日本' | Out-Null
    Wait-Name 'Fixture calendar' | Out-Null
    Save-Screenshot 'real-month'

    # Without a word from the user: the core looks every 30 seconds.
    New-Text 'Renamed' | node $otherClient edit $uid | Out-Null
    Wait-For 'the change from the other client' { Get-Events 'Renamed' } 50 | Out-Null
    Assert (-not (Get-Events 'Müller 日本')) 'no event with the old title'

    node $otherClient delete $uid | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-For 'the event to go' { -not (Get-Events 'Renamed') } | Out-Null
    New-Text 'Last' | node $otherClient add | Out-Null
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Event 'Last' | Out-Null

    # The core cannot save yet. What was typed must stay.
    New-Event 'Typed'
    Wait-Name 'This is not supported yet.' | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Typed') 'the typed title'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed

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
    Wait-Event 'Last' | Out-Null

    # The password changes elsewhere, which ends this session.
    node "$PSScriptRoot/change-password.mjs"
    Invoke-Element (Wait-Id 'SyncButton')
    Wait-Name 'Your session ended. Sign in to sync and make changes.' | Out-Null
    Wait-Event 'Last' | Out-Null
    Wait-For 'changes to be off' { -not (Find-Id 'NewButton').Current.IsEnabled } | Out-Null
    Save-Screenshot 'real-session-ended'
    Invoke-Element (Wait-Id 'SignInButton')
    Wait-Id 'PasswordField' | Out-Null
    Assert ((Get-Text 'NameField') -eq $env:SS_FIXTURE_USER) 'the name filled in'
    Assert ((Get-Text 'ServerField') -eq $env:SS_FIXTURE_SERVER) 'the server filled in'
    Sign-In $env:SS_FIXTURE_NEW_PASSWORD
    Wait-Event 'Last' | Out-Null
    Assert (-not (Find-Name 'Your session ended. Sign in to sync and make changes.')) 'no note'
    Wait-For 'changes to be on' { (Find-Id 'NewButton').Current.IsEnabled } | Out-Null

    (Get-Pattern (Wait-Id 'AccountButton') ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
    Invoke-Element (Wait-Name 'Sign out' $types::MenuItem)
    Invoke-Element (Wait-Name 'Sign out' $types::Button)
    Wait-Id 'NameField' | Out-Null
    Assert ((Get-Text 'NameField') -eq '') 'an empty name'
}

Check 'signing in again with the app closed in between' {
    Set-Text 'NameField' $env:SS_FIXTURE_USER
    (Get-Pattern (Wait-Id 'OwnServer') ([Windows.Automation.TogglePattern]::Pattern)).Toggle()
    Set-Text 'ServerField' $env:SS_FIXTURE_SERVER
    Sign-In $env:SS_FIXTURE_NEW_PASSWORD
    Wait-Event 'Last' | Out-Null
}

# Closed without signing out. The next start knows nothing, and the disk holds only key fingerprints.
Check 'nothing readable stays on disk' {
    Assert (-not (Find-Id 'NewButton')) 'no calendar before the sign-in'
    $files = @(Get-ChildItem $folder -Recurse -File)
    Assert ($files.Count -eq 2) "the lock and one file of fingerprints, not $($files.Name -join ', ')"
    $secrets = 'Last', 'Fixture calendar', $env:SS_FIXTURE_USER, $env:SS_FIXTURE_PASSWORD, $env:SS_FIXTURE_NEW_PASSWORD
    foreach ($file in $files) {
        if ($file.Name -eq 'lock') { Assert ($file.Length -eq 0) 'an empty lock file'; continue }
        $text = Get-Content $file.FullName -Raw
        # Not which one: this goes to a public log.
        Assert (-not ($secrets | Where-Object { $text.Contains($_) })) 'no account data in the file'
    }
}

if ($script:failed) { throw "$($script:failed) checks failed" }
