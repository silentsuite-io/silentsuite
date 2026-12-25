# SPDX-License-Identifier: AGPL-3.0-only
# Reminders and the app without a window, on the core's made-up account. Three seconds after the app
# has asked for them, an event and a task are due.
param(
    [Parameter(Mandatory)] [string] $App,
    [Parameter(Mandatory)] [string] $Out,
    # One line for each process started, for network.ps1.
    [Parameter(Mandatory)] [string] $ProcessList
)
. "$PSScriptRoot/helpers.ps1"
$arguments = '--demo'
$ready = { Wait-Event 'Stand-up' | Out-Null }
$asUser = $true
$id = 'SilentSuite.Desktop.Test.Demo'

function Wait-Reminders {
    Wait-For 'two notifications' {
        $now = @(Get-Notifications $id)
        if ($now.Count -eq 2) { return $now -join "`n" }
        $script:last = $now -join ' '
    } 30
}

function Close-Window { (Get-Frame).Close() }

function Turn-On {
    Open-Settings
    Switch-To 'RemindersSwitch' $true
    Assert (Test-Key $id) 'the entry that notifications need'
}

Check 'closing the window quits while reminders are off' {
    Open-Settings
    Assert (-not (Test-On 'RemindersSwitch')) 'reminders are off at first'
    Assert (-not (Wait-Id 'StartSwitch').Current.IsEnabled -and -not (Wait-Id 'TitlesSwitch').Current.IsEnabled) 'the others need reminders'
    Assert (-not [Native]::HasIcon($handle)) 'no icon'
    Close-Settings
}

Check 'reminders come while the window is closed, and a click opens one' {
    Turn-On
    Close-Settings
    Close-Window
    Wait-Hidden
    $shown = Wait-Reminders
    Assert ($shown.Contains('<text>Stand-up</text>') -and $shown.Contains('<text>Send the offer</text>')) "both titles, not: $shown"
    Assert (-not (Test-Shown)) 'no window'
    Save-Screenshot 'reminder' -WholeScreen

    # Neither the list of windows nor UI Automation has a notification, so click at its place.
    $screen = [Windows.Forms.SystemInformation]::PrimaryMonitorSize
    [Native]::Click($screen.Width - 180, $screen.Height - 150)
    Wait-Shown
    Wait-Id 'TitleBox' | Out-Null
    Assert ((Get-Text 'TitleBox') -in 'Stand-up', 'Send the offer') 'what the reminder was about'
    Save-Screenshot 'reminder-opened'

    Close-Window
    Wait-Hidden
    Send-Quit
    Wait-Exit
    Assert (-not (Get-Notifications $id)) 'no notification after quitting'
    Assert (Test-Key $id) 'reminders are still on'
}

Check 'a start with Windows shows no window, and turning reminders off removes everything' {
    # Still on from the check before.
    Open-Settings
    Switch-To 'StartSwitch' $true
    Switch-To 'TitlesSwitch' $false
    Save-Screenshot 'settings'
    $command = Get-RunValue $id
    Assert ($command -eq "`"$App`" --demo --background") "the command, not: $command"
    Close-Settings
    Send-Quit
    Wait-Exit

    Start-App '--demo --background'
    $script:handle = Wait-For 'the window' {
        $found = [Native]::FindWindow($script:process.Id, 'SilentSuite Test')
        if ($found -ne [IntPtr]::Zero) { $found }
    }
    Wait-Hidden
    $shown = Wait-Reminders
    Assert ($shown -match '<text>Event at \d' -and $shown.Contains('<text>Task due</text>')) "no titles, but: $shown"
    Assert (-not ($shown -match 'Stand-up|offer')) 'no titles'
    Assert (-not (Test-Shown)) 'still no window'
    Send-IconClick
    Wait-Shown
    $script:window = $auto::FromHandle($handle)
    Wait-Event 'Stand-up' | Out-Null

    Open-Settings
    Assert ((Test-On 'StartSwitch') -and -not (Test-On 'TitlesSwitch')) 'the switches as they were'
    Switch-To 'RemindersSwitch' $false
    Assert (-not (Test-Key $id) -and -not (Get-RunValue $id)) 'nothing left in the registry'
    Assert (-not [Native]::HasIcon($handle)) 'no icon'
    Assert (-not (Test-On 'StartSwitch') -and (Test-On 'TitlesSwitch')) 'the switches as at first'
    Assert (-not (Get-Notifications $id)) 'no notification'
    Close-Settings
    # Now closing the window quits again.
}

Check 'closing asks about typed text, and so does the end of Windows' {
    Turn-On
    Close-Settings
    Assert ([Native]::AskToEnd($handle) -eq 1) 'Windows may end'
    Open-Event 'Stand-up'
    Set-Text 'TitleBox' 'Half written'
    Assert ([Native]::AskToEnd($handle) -eq 0) 'Windows asks the user first'
    Close-Window
    Wait-Name 'The open event is not saved.' | Out-Null
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'the question to go' { -not (Find-Name 'Lose unsaved changes?') } | Out-Null
    Assert ((Test-Shown) -and (Get-Text 'TitleBox') -eq 'Half written') 'the typed title'
    Close-Window
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Hidden
    Assert ([Native]::AskToEnd($handle) -eq 1) 'Windows may end while the window is hidden'
    Assert (-not $process.HasExited) 'the question alone ends nothing'
    Send-IconClick
    Wait-Shown
    Wait-Event 'Stand-up' | Out-Null
    Assert (-not (Find-Id 'TitleBox')) 'no editor'

    # Quitting asks about the same.
    Open-Event 'Stand-up'
    Set-Text 'TitleBox' 'Half written'
    Send-Quit
    Wait-Name 'The open event is not saved.' | Out-Null
    Invoke-Element (Wait-Name 'Close anyway' $types::Button)
    Wait-Exit
}

Check 'signing out turns reminders off' {
    Open-Settings
    Switch-To 'StartSwitch' $true
    Close-Settings
    (Get-Pattern (Wait-Id 'AccountButton') ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
    Invoke-Element (Wait-Name 'Sign out' $types::MenuItem)
    Invoke-Element (Wait-Name 'Sign out' $types::Button)
    Wait-Id 'NameField' | Out-Null
    Wait-For 'the registry to be empty' { -not (Test-Key $id) -and -not (Get-RunValue $id) } | Out-Null
    Assert (-not [Native]::HasIcon($handle)) 'no icon'
}

if ($script:failed) { throw "$($script:failed) checks failed" }
