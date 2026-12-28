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
$ready = {
    Wait-Id 'PreviousButton' | Out-Null
    Maximize-Window
    Wait-Event 'Stand-up' | Out-Null
}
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

# Each check begins with reminders off, also if the one before has failed.
function Reset-Reminders {
    Remove-Item "HKCU:/Software/Classes/AppUserModelId/$id" -Recurse -ErrorAction Ignore
    Remove-ItemProperty 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Run' $id -ErrorAction Ignore
}

# This has to be the first one: Windows has not seen a notification of the app yet.
"  Windows about the app before its first notification: $(Get-Setting)"
$noNotifications = 'Notifications are off for this app in Windows.'
Set-Notifications $false
try {
    Check 'with notifications off the switch says so, and no reminder is lost' {
        Turn-On
        Wait-Name $noNotifications | Out-Null
        "  Windows about the app now: $(Get-Setting)"
        Save-Screenshot 'settings-off'
        Close-Settings
        Wait-Name $noNotifications | Out-Null # In the window, too.
        # Longer than the core needs after it was asked for the first time.
        Start-Sleep -Seconds 6
        Assert ("$(Get-Notifications $id)" -notmatch '<text>') 'no notification'

        Set-Notifications $true
        Send '{F5}' # The app looks again with every sync.
        $shown = Wait-Reminders
        Assert ($shown.Contains('arguments="snooze"') -and $shown.Contains('arguments="dismiss"')) 'snooze and dismiss actions'
        Assert ($shown.Contains('<text>Stand-up</text>')) 'the reminder that was not taken before'
        Assert (-not (Find-Name $noNotifications)) 'no warning any more'
        Open-Settings
        Assert (-not (Find-Name $noNotifications)) 'no warning in the settings any more'
        Close-Settings
        Set-Notifications $false
        Send-Quit
        Wait-Exit

        # The next start says it in the window, also one that was to have none.
        Start-App '--demo --background'
        $script:handle = Wait-For 'the window' {
            $found = [Native]::FindWindow($script:process.Id, 'SilentSuite Test')
            if ($found -ne [IntPtr]::Zero) { $found }
        }
        Wait-Shown
        $script:window = $auto::FromHandle($handle)
        Wait-Name $noNotifications | Out-Null
        Send-Quit
        Wait-Exit
    }
}
finally { Set-Notifications $true }

Reset-Reminders
Check 'closing the window quits while reminders are off' {
    Open-Settings
    Assert (-not (Test-On 'RemindersSwitch')) 'reminders are off at first'
    Assert ((Wait-Id 'About').Current.Name -match '^SilentSuite Test \d+\.\d+\.\d+$') "the name and the version, not: $((Wait-Id 'About').Current.Name)"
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

    # The other one is still there, with its title.
    Send '{ESC}'
    Wait-Closed
    Assert ([bool](Get-Notifications $id)) 'the other reminder'
    Open-Settings
    Switch-To 'TitlesSwitch' $false
    Assert (-not (Get-Notifications $id)) 'no title any more'
    Switch-To 'TitlesSwitch' $true
    Close-Settings

    Close-Window
    Wait-Hidden
    Send-Quit
    Wait-Exit
    Assert (-not (Get-Notifications $id)) 'no notification after quitting'
    Assert (Test-Key $id) 'reminders are still on'
}

# Still on from the check before, if that one has worked.
Check 'a start with Windows shows no window, and turning reminders off removes everything' {
    Open-Settings
    if (-not (Test-On 'RemindersSwitch')) { Switch-To 'RemindersSwitch' $true }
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
    Maximize-Window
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

Reset-Reminders
$asUser = $false # For the icon.
Check 'an icon stands for the hidden window' {
    Assert ([Native]::CanTellIcons($handle)) 'a taskbar that takes icons'
    Turn-On
    Close-Settings
    Wait-Icon
    Close-Window
    Wait-Hidden
    # For the picture only: Windows puts a new icon behind an arrow.
    $taskbar = $auto::RootElement.FindFirst($scope::Children, [Windows.Automation.PropertyCondition]::new($auto::ClassNameProperty, 'Shell_TrayWnd'))
    $arrow = $taskbar.FindFirst($scope::Descendants, [Windows.Automation.PropertyCondition]::new($auto::NameProperty, 'Show Hidden Icons'))
    if ($arrow) { Invoke-Element $arrow } else { '  (no arrow in the taskbar)' }
    Save-Screenshot 'icon' -WholeScreen
    Send '{ESC}'
    Start-Sleep -Seconds 8
    "  notifications of an app that runs as administrator: $(@(Get-Notifications $id).Count)"

    # A new taskbar has no icons of the one before.
    Assert ([Native]::RemoveIcon($handle)) 'the icon to go'
    Assert (-not [Native]::HasIcon($handle)) 'no icon'
    # Not from here: the taskbar of a user is a normal program, and this app is not.
    [void][Native]::StartNormal("$PSHOME/pwsh.exe", "-NoProfile -Command Add-Type -Path '$PSScriptRoot/Native.cs'; [Native]::TellNewTaskbar($handle)")
    Wait-Icon
    Send-IconClick
    Wait-Shown
    Send-Quit
    Wait-Exit
}

Reset-Reminders
$asUser = $true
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

Reset-Reminders
Check 'signing out turns reminders off' {
    Turn-On
    Switch-To 'StartSwitch' $true
    Close-Settings
    Log-Out
    Wait-Id 'NameField' | Out-Null
    Wait-For 'the registry to be empty' { -not (Test-Key $id) -and -not (Get-RunValue $id) } | Out-Null
    Assert (-not [Native]::HasIcon($handle)) 'no icon'
}

# Three seconds after the core has saved an event with such a title.
$ends = @{
    'ended later' = 'Your session ended. Sign in to sync and make changes.'
    'locked later' = 'Connect to the internet to see your data.'
}
foreach ($title in $ends.Keys) {
    Reset-Reminders
    Check "the hidden window comes back when there are no reminders any more: $title" {
        Turn-On
        Close-Settings
        New-Event $title
        Wait-Closed
        Close-Window
        Wait-Hidden
        Wait-Shown
        Wait-Name $ends[$title] | Out-Null
        Send-Quit
        Wait-Exit
    }
}

# Eight seconds after the copy has locked, the session ends, too.
Reset-Reminders
Check 'the hidden window comes back for each new reason' {
    Turn-On
    Close-Settings
    New-Event 'locked and ended later'
    Wait-Closed
    Close-Window
    Wait-Hidden
    Wait-Shown
    Wait-Name $ends['locked later'] | Out-Null
    Assert (-not (Find-Name $ends['ended later'])) 'only locked for now'
    Close-Window
    Wait-Hidden
    Wait-Shown
    Wait-Name $ends['ended later'] | Out-Null
    # It is no news any more.
    Close-Window
    Wait-Hidden
    Start-Sleep -Seconds 3
    Assert (-not (Test-Shown)) 'no window without news'
    Send-Quit
    Wait-Exit
}

Reset-Reminders
Check 'the same if reminders were turned on only then' {
    New-Event 'locked and ended later'
    Wait-Closed
    Wait-Name $ends['locked later'] | Out-Null
    Turn-On
    Close-Settings
    Close-Window
    Wait-Hidden
    Wait-Shown
    Wait-Name $ends['ended later'] | Out-Null
    Send-Quit
    Wait-Exit
}

Reset-Reminders
$zone = tzutil /g
Check 'a new time zone shows at once' {
    # 8:30 in Berlin is in the afternoon in Tokyo.
    Wait-For 'the time before' { (Get-Events 'Stand-up')[0].Current.Name -match '\sAM\s' } | Out-Null
    try {
        tzutil /s 'Tokyo Standard Time'
        Wait-For 'the time in Tokyo' { (Get-Events 'Stand-up')[0].Current.Name -match '\sPM\s' } | Out-Null
    }
    finally { tzutil /s $zone }
    Wait-For 'the time as it was' { (Get-Events 'Stand-up')[0].Current.Name -match '\sAM\s' } | Out-Null
}

if ($script:failed) { throw "$($script:failed) checks failed" }
