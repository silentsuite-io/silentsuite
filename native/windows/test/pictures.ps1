# SPDX-License-Identifier: AGPL-3.0-only
# Takes pictures of the app that can be laid beside those of the web app, with native/parity/compare.py.
# Both show the made-up account on Thursday, 24 December 2026, at 10:05 in Berlin, with weeks that start on
# Monday and a clock of twelve hours. The strip with the buttons of Windows, which the web has not, is cut off.
param(
    [Parameter(Mandatory)] [string] $App,
    [Parameter(Mandatory)] [string] $Out,
    [Parameter(Mandatory)] [string] $ProcessList
)
. "$PSScriptRoot/helpers.ps1"
$arguments = '--demo'
[void][Native]::SetProcessDpiAwarenessContext([IntPtr]-4) # Real pixels, also at 150 %.
$env:SILENTSUITE_DEMO_NOW = '2026-12-24T10:05:00'
$env:SILENTSUITE_DEMO_ZONE = 'Europe/Berlin'
$strip = 32
$edge = 1 # A line that Windows draws at the top of a window, inside it.

$region = 'HKCU:/Control Panel/International'
Set-ItemProperty $region iFirstDayOfWeek 0
Set-ItemProperty $region sShortTime 'h:mm tt'

function Set-Theme([string] $Name) {
    $key = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Themes/Personalize'
    if (-not (Test-Path $key)) { New-Item $key -Force | Out-Null }
    Set-ItemProperty $key AppsUseLightTheme ([int]($Name -eq 'light')) -Type DWord
}

$ready = {
    Wait-Event 'Stand-up' | Out-Null
    (Get-Frame).SetWindowVisualState([Windows.Automation.WindowVisualState]::Normal)
    Start-Sleep -Milliseconds 500
    $script:corner = [Native]::Resize($handle, $width * $scale, ($height + $strip) * $scale + $edge)
}

function Point-At([string] $Name, $Type, [switch] $Hover) {
    # Leave the last menu or button before entering the next one. WinUI can consume
    # the first pointer move after a flyout closes or the sidebar changes width.
    if ($Hover) {
        [Native]::Point($corner.Left + 310, $corner.Top + $strip + 22)
        Start-Sleep -Milliseconds 100
    }
    $box = (Wait-For "'$Name'" {
        $found = Find-Name $Name $Type
        if ($found -and -not $found.Current.IsOffscreen) { $found }
    }).Current.BoundingRectangle
    if ($Hover) {
        [Native]::Point($box.X + 3, $box.Y + $box.Height / 2)
        Start-Sleep -Milliseconds 100
    }
    [Native]::Point($box.X + $box.Width / 2, $box.Y + $box.Height / 2)
    Start-Sleep -Milliseconds 300
}

function Click-On([string] $Name, $Type = $types::Button) {
    Point-At $Name $Type
    $at = [Windows.Forms.Cursor]::Position
    [Native]::Click($at.X, $at.Y)
    Start-Sleep -Milliseconds 300
}

function Take([string] $Name, [switch] $KeepsPointer) {
    if (-not $KeepsPointer) {
        # First to an empty place in the window, or what was under the pointer looks as if it still was.
        [Native]::Point($corner.Left + $width * $scale - 5, $corner.Top + 5)
        Start-Sleep -Milliseconds 200
        [Native]::Point(1900, 1000)
    }
    Start-Sleep -Milliseconds 700
    $image = [Drawing.Bitmap]::new([int]($width * $scale), [int]($height * $scale), [Drawing.Imaging.PixelFormat]::Format24bppRgb)
    $graphics = [Drawing.Graphics]::FromImage($image)
    $graphics.CopyFromScreen($corner.Left, $corner.Top + $edge + $strip * $scale, 0, 0, $image.Size)
    $image.Save((Join-Path $Out "$Name-$theme-$width.png"))
    $graphics.Dispose(); $image.Dispose()
}

function Close-Menu([string] $Item) {
    Send '{ESC}'
    Wait-For 'the menu to close' { -not (Find-Name $Item) } | Out-Null
}

($width, $height, $scale) = (1280, 800, 1)
foreach ($theme in 'light', 'dark') {
    Set-Theme $theme
    Check "pictures, $theme" {
        Send '^1'
        Take 'calendar-month'
        Send '^2'
        Take 'calendar-week'
        Point-At 'Sync now' -Hover
        Take 'shell-sync' -KeepsPointer
        Point-At 'Contacts' $types::RadioButton -Hover
        Take 'shell-hover-navigation' -KeepsPointer
        foreach ($menu in ('calendar-menu-default', 'Personal'), ('calendar-menu', 'Work'), ('calendar-menu-shared', 'Team holidays')) {
            Click-On "Open $($menu[1]) actions"
            Wait-Name 'Change color' | Out-Null
            Take $menu[0]
            Close-Menu 'Change color'
        }
        Click-On 'Hide Work'
        Wait-Name 'Show Work' | Out-Null
        Take 'calendar-hidden'
        Click-On 'Show Work'
        foreach ($menu in ('shell-theme-menu', 'Toggle theme', 'System'), ('shell-account-menu', 'User menu', 'Log out')) {
            Click-On $menu[1]
            Wait-Name $menu[2] | Out-Null
            Take $menu[0]
            Close-Menu $menu[2]
        }
        (Wait-Name 'Notes' $types::RadioButton).SetFocus()
        Send '{TAB}'
        Take 'shell-focus-navigation'

        $pages = 'Tasks', 'Notes', 'Contacts', 'Calendar'
        foreach ($page in $pages[0..2]) {
            Click-On $page $types::RadioButton
            Take "$($page.ToLower())-list"
        }
        Click-On 'Settings' $types::RadioButton
        Take 'app-settings'
        Click-On 'Calendar' $types::RadioButton
        Click-On 'Add calendar'
        Wait-Name 'Not available yet' | Out-Null
        Take 'app-not-yet'
        Close-Menu 'Not available yet'

        Click-On 'Collapse sidebar'
        Wait-Name 'Expand sidebar' | Out-Null
        # The accessible name changes before the buttons move into the narrow rail.
        Wait-For 'Contacts in the collapsed sidebar' {
            $item = Find-Id 'ContactsItem'
            if (-not $item) { return $false }
            $box = $item.Current.BoundingRectangle
            $box.Width -gt 0 -and $box.Width -le 56 -and $box.Bottom -lt ($corner.Top + 300)
        } | Out-Null
        Point-At 'Contacts' $types::RadioButton -Hover
        Take 'shell-collapsed-hover' -KeepsPointer
        foreach ($page in $pages) {
            Click-On $page $types::RadioButton
            Take "shell-collapsed-$($page.ToLower())"
        }
        Click-On 'Expand sidebar'
    }
}

$answer = [Native]::Scale(150)
Start-Sleep -Seconds 3
($width, $height, $scale) = (1200, 620, 1.5)
Check "a picture at 150 % (Windows answered $answer)" { Take 'scale-150' }

if ($failed) { throw "$failed checks failed" }
