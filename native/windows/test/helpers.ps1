# SPDX-License-Identifier: AGPL-3.0-only
# What ui.ps1 and real.ps1 share. They set $App, $Out and $ProcessList, and may set $arguments for the
# app and $ready, which waits until the app can be used.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Drawing, System.Windows.Forms
Add-Type -Path "$PSScriptRoot/Native.cs"
$auto = [Windows.Automation.AutomationElement]
$scope = [Windows.Automation.TreeScope]
$types = [Windows.Automation.ControlType]
$App = (Resolve-Path $App).Path
New-Item -ItemType Directory -Force $Out | Out-Null
$failed = 0
$stage = [IO.Path]::GetFileNameWithoutExtension($MyInvocation.ScriptName)
$arguments = @()
$ready = { }
$asUser = $false # Whether the app starts with the rights of a normal user. The runner is an administrator.
$privateView = $false # Keep account verification out of screenshots and UI dumps.

# With the sidebar open. On a screen as small as that of the runner the app would start with it closed.
foreach ($id in 'SilentSuite.Desktop.Test', 'SilentSuite.Desktop.Test.Demo') {
    New-Item "HKCU:/Software/$id" -Force | Out-Null
    Set-ItemProperty "HKCU:/Software/$id" SidebarCollapsed 0 -Type DWord
}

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

function Get-Frame { Get-Pattern $script:window ([Windows.Automation.WindowPattern]::Pattern) }

function Save-Screenshot([string] $Name, [switch] $WholeScreen) {
    Start-Sleep -Milliseconds 1200 # Let animations finish.
    $box = if ($WholeScreen) { [Windows.Forms.SystemInformation]::VirtualScreen } else { $script:window.Current.BoundingRectangle }
    $image = [Drawing.Bitmap]::new([int]$box.Width, [int]$box.Height)
    $graphics = [Drawing.Graphics]::FromImage($image)
    $graphics.CopyFromScreen([int]$box.X, [int]$box.Y, 0, 0, $image.Size)
    $image.Save((Join-Path $Out "$Name.png"))
    $graphics.Dispose(); $image.Dispose()
}

function Start-App([string] $Words) {
    if ($script:asUser) {
        $script:process = Get-Process -Id ([Native]::StartNormal($App, $Words))
        [void]$script:process.Handle # Without it there is no exit code later.
    }
    else {
        $options = if ($Words) { @{ ArgumentList = $Words } } else { @{} }
        $script:process = Start-Process $App -PassThru @options
    }
    Add-Content $ProcessList $script:process.Id
}

# Windows can still restore the initial size during startup. A short month has no room for event rows.
function Maximize-Window {
    $maximized = [Windows.Automation.WindowVisualState]::Maximized
    Wait-For 'a maximized window' {
        $frame = Get-Frame
        if ($frame.Current.WindowVisualState -eq $maximized) { return $true }
        $frame.SetWindowVisualState($maximized)
    } | Out-Null
}

function Check([string] $Name, [scriptblock] $Test) {
    Start-App "$script:arguments"
    $script:window = $null
    try {
        Wait-For 'the main window' {
            $script:process.Refresh()
            $script:process.HasExited -or $script:process.MainWindowHandle -ne 0
        } 30 | Out-Null
        if ($script:process.HasExited) { throw "The app exited with code $($script:process.ExitCode)" }
        $script:window = $auto::FromHandle($script:process.MainWindowHandle)
        $script:handle = $script:process.MainWindowHandle
        Maximize-Window
        & $script:ready
        & $Test
        if (-not $script:process.HasExited) { (Get-Frame).Close() }
        Assert $script:process.WaitForExit(15000) 'the app exits after its window closed'
        Assert ($script:process.ExitCode -eq 0) "exit code 0, not $($script:process.ExitCode)"
        "ok - $Name"
    }
    catch {
        $script:failed++
        $keys = (Get-Process -Id ([Native]::Foreground()) -ErrorAction Ignore).Name
        "FAILED - $Name`n  $_`n  The keys go to: $keys`n  $($_.ScriptStackTrace -replace "`n", "`n  ")"
        if (-not $script:privateView -and $script:window -and -not $script:process.HasExited) {
            try {
                Save-Screenshot "failed-$stage-$($script:failed)" -WholeScreen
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

# Settings disables its controls as soon as the choice is committed. Drive the
# open dropdown with keys so UI Automation need not select a disappearing item.
function Choose-Preference([string] $Box, [string] $Label, [string] $Keys, [string] $Expected) {
    $field = Wait-Id $Box
    $field.SetFocus()
    (Get-Pattern $field ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
    Wait-Name $Expected $types::ListItem | Out-Null
    Send "$Keys{ENTER}"
    Wait-For "$Label set to $Expected" { $field.Current.IsEnabled -and (Get-Choice $Label) -eq $Expected } | Out-Null
}

function Select-Item([string] $Box, [string] $Item) {
    $pattern = Get-Pattern (Wait-Id $Box) ([Windows.Automation.ExpandCollapsePattern]::Pattern)
    $pattern.Expand()
    (Get-Pattern (Wait-Name $Item $types::ListItem) ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    $pattern.Collapse()
}

function Select-TaskDestination([string] $Name) {
    Wait-For 'eligible task list picker' { (Find-Id 'CollectionBox').Current.IsEnabled } | Out-Null
    Select-Item 'CollectionBox' $Name
    Wait-For 'task move ready' {
        $save = Find-Id 'SaveButton'
        (Get-Choice 'List') -eq $Name -and $save.Current.Name -eq 'Move' -and $save.Current.IsEnabled
    } | Out-Null
}

function Select-NoteDestination([string] $Name) {
    Wait-For 'eligible notebook picker' { (Find-Id 'CollectionBox').Current.IsEnabled } | Out-Null
    Select-Item 'CollectionBox' $Name
    Wait-For 'selected notebook' { (Get-Choice 'Notebook') -eq $Name } | Out-Null
}

function Open-EventZone {
    $field = Wait-For 'event time zones loaded' {
        $box = Find-Id 'EventZone'
        if ($box.Current.IsEnabled) { $box }
    }
    $field.SetFocus()
    # Let the focus-driven scroll finish so it cannot close the popup.
    Wait-For 'event time zone in view' {
        $before = $field.Current.BoundingRectangle
        Start-Sleep -Milliseconds 200
        $field.Current.HasKeyboardFocus -and -not $field.Current.IsOffscreen -and
            $before.Equals($field.Current.BoundingRectangle)
    } | Out-Null
    $popup = Get-Pattern $field ([Windows.Automation.ExpandCollapsePattern]::Pattern)
    $popup.Expand()
    Wait-For 'event time zone picker open' { $popup.Current.ExpandCollapseState -eq 'Expanded' } | Out-Null
    $popup
}

# The time zone list is virtualized. Use its first entry via the keyboard.
function Choose-FirstZone {
    Open-EventZone | Out-Null
    Send '{HOME}'
    Wait-Name 'Africa/Abidjan' $types::ListItem | Out-Null
    Send '{ENTER}'
    Wait-For 'new event zone' { (Get-Choice 'Event time zone') -eq 'Africa/Abidjan' } | Out-Null
}

function Show-RepeatOptions {
    Invoke-Element (Wait-Id 'RepeatToggle')
    Wait-Id 'IntervalBox' | Out-Null
}

function Select-RepeatEnd([string] $End) {
    $choice = Get-Pattern (Wait-Id "Ends$End") ([Windows.Automation.SelectionItemPattern]::Pattern)
    $choice.Select()
    Wait-For "Ends $End" { $choice.Current.IsSelected } | Out-Null
}

# Into the text of a number box, which stays focused.
function Send-Number([string] $Box, [string] $Number) {
    $isText = [Windows.Automation.PropertyCondition]::new($auto::ControlTypeProperty, $types::Edit)
    $inputField = Wait-For "the text of $Box" { (Wait-Id $Box).FindFirst($scope::Descendants, $isText) }
    $inputField.SetFocus()
    # NumberBox selects its text on focus. Let that finish before sending the digits.
    Wait-For "keyboard focus in $Box" { $inputField.Current.HasKeyboardFocus } | Out-Null
    Send '^a'
    Send $Number
    Wait-For "typed value in $Box" { (Get-FocusedField).Current.Value -eq $Number } | Out-Null
}

function Get-Number([string] $Box) {
    (Get-Pattern (Wait-Id $Box) ([Windows.Automation.RangeValuePattern]::Pattern)).Current.Value
}

function Expand-TaskRow([string] $Title) {
    $line = Wait-Line $Title
    $line.SetFocus()
    $box = $line.Current.BoundingRectangle
    [Native]::Click($box.X + 100, $box.Y + 16)
    Wait-Id 'RowDescription' | Out-Null
    Assert ((Find-Id 'QuickTitle') -and -not (Find-Id 'TitleBox')) 'details appear inside Tasks'
}

function Wait-TaskFolded {
    Wait-For 'task folded' { -not (Find-Id 'RowDescription') } | Out-Null
}

function Set-LabelColor([string] $Label, [string] $Hex, [switch] $Cancel) {
    $button = Wait-Name "Change label color: $Label" $types::Button
    Invoke-Element $button
    $old = Get-Text 'LabelColorHex'
    Set-Text 'LabelColorHex' $Hex
    $action = if ($Cancel) { 'Cancel' } else { 'Apply' }
    Invoke-Element (Wait-Name $action $types::Button)
    $expected = if ($Cancel) { $old } else { $Hex }
    Wait-For "the $Label chip with $expected and focus back on its palette" {
        -not (Find-Id 'LabelColorHex') -and $button.Current.HasKeyboardFocus -and
            $button.Current.HelpText.StartsWith("Background $expected,")
    } | Out-Null
    return $old
}

function Assert-LightLabel([string] $Label) {
    Wait-For "dark text on the light $Label label" {
        (Find-Name "Change label color: $Label" $types::Button).Current.HelpText -eq 'Background #fef08a, text #0f172a'
    } | Out-Null
}

function Show-TaskSuggestions {
    (Wait-Id 'NewLabel').SetFocus()
    Wait-For 'the first suggestion with focus still in the label field' {
        (Find-Id 'NewLabel').Current.HasKeyboardFocus -and
            (Find-Name 'Suggest Friends' $types::Button).Current.ItemStatus -eq 'Selected' -and
            -not (Find-Name 'Suggest Friends' $types::Button).Current.IsOffscreen
    } | Out-Null
    Assert (-not (Find-Name 'Suggest Money') -and -not (Find-Name 'Suggest Zuhause')) 'chosen labels are excluded'
}

function Hide-LabelSuggestions {
    Send '{ESC}'
    Wait-For 'the suggestions to close' { -not (Find-Id 'LabelSuggestions') } | Out-Null
}

function Add-EventLabel([string] $Label) {
    Set-Text 'LabelsBox' $Label
    (Wait-Id 'LabelsBox').SetFocus()
    Send '{ENTER}'
    Wait-Name "Remove label: $Label" $types::Button | Out-Null
}

function Select-MoveCalendar([string] $Name) {
    $choice = Wait-For "eligible calendar $Name" {
        $pill = Find-Name $Name $types::RadioButton
        if ($pill.Current.IsEnabled) { $pill }
    }
    $choice.SetFocus()
    Send ' '
    Wait-For 'move selected' {
        (Find-Id 'SaveButton').Current.Name -eq 'Move' -and (Find-Id 'SaveButton').Current.IsEnabled
    } | Out-Null
    Assert (-not (Wait-Id 'DeleteButton').Current.IsEnabled) 'cannot delete while reviewing a move'
}

function Open-Event([string] $Title) {
    Invoke-Element (Wait-Event $Title)
    Wait-Id 'TitleBox' | Out-Null
}

function New-Event([string] $Title) {
    Invoke-Element (Wait-Id 'NewButton')
    Set-Text 'TitleBox' $Title
    # WinUI processes TextChanged after SetValue returns. Wait for the title
    # to enable Done, and invoke it only once even if the response is delayed.
    $done = Wait-For 'Done enabled with the new event title' {
        $button = Find-Id 'SaveButton'
        if ($button.Current.IsEnabled -and $button.Current.Name -eq 'Done') { $button }
    }
    Invoke-Element $done
}

function Wait-Closed { Wait-For 'the editor to close' { -not (Find-Id 'TitleBox') } | Out-Null }

function Choose-Page([string] $Name) {
    (Get-Pattern (Wait-Name $Name $types::RadioButton) ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
}

function Open-Section([string] $Name) {
    Choose-Page $Name
    Wait-For "the list '$Name'" { Find-Name $Name $types::List } | Out-Null
}

# In the menu of the account.
function Choose-Account([string] $Item) {
    (Get-Pattern (Wait-Id 'AccountButton') ([Windows.Automation.ExpandCollapsePattern]::Pattern)).Expand()
    Invoke-Element (Wait-Name $Item $types::MenuItem)
}

function Send-Name([string] $Name) {
    Set-Text 'NameField' $Name
    (Wait-Id 'PasswordField').SetFocus()
    Send '^asynthetic{ENTER}'
}

function Open-EmptyAccount {
    Log-Out
    Invoke-Element (Wait-Id 'AdvancedSettings')
    Set-Text 'ServerField' 'https://sync.example.org'
    Assert (Test-On 'RememberBox') 'remembered own server'
    Send-Name 'welcome'
    Wait-Id 'BringData' | Out-Null
    Assert (-not (Find-Id 'WelcomeFiles')) 'no automatic import screen'
    Assert ($auto::FocusedElement.Current.AutomationId -notin 'BringData', 'SkipWelcome') 'offer does not take focus'
}

function Open-WelcomeFiles {
    (Wait-Id 'WelcomeFiles').SetFocus()
    Send '{ENTER}'
    Wait-For 'three file choices ready' {
        (Find-Id 'ImportEvent').Current.IsEnabled -and (Find-Id 'ImportContact').Current.IsEnabled -and
            (Find-Id 'ImportTask').Current.IsEnabled
    } | Out-Null
    Assert (-not (Find-Id 'ImportNote') -and -not (Find-Id 'ClearEvent0')) 'no notes or management in welcome'
}

function Switch-Account([string] $Name) {
    Log-Out
    Send-Name $Name
}

function Log-Out {
    Choose-Account 'Log out'
    Invoke-Element (Wait-Name 'Log out' $types::Button)
}

# A calendar, a list of tasks or an address book in the sidebar.
function Hide-List([string] $Name) {
    Invoke-Element (Wait-Name "Hide $Name" $types::Button)
    Wait-Name "Show $Name" $types::Button | Out-Null
}

# What the button for the sync says about it.
function Get-Sync { (Find-Id 'SyncButton').Current.HelpText }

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
    if ($Field -in 'GivenBox', 'CompanyBox', 'JobBox') {
        # Contacts open in the detail view. Enter the editable or read-only fields.
        (Wait-Id 'DetailsButton').SetFocus()
        Send '{ENTER}'
    }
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

# --- Reminders, and the app without a window

function Show-SettingsSection([string] $Section) {
    if (Find-Name 'Back to Settings' $types::Button) {
        Invoke-Element (Wait-Name 'Back to Settings' $types::Button)
    }
    Invoke-Element (Wait-Id "Settings$Section")
}

function Open-Preferences([string] $Section = 'Region') {
    Choose-Account 'Account settings'
    Show-SettingsSection $Section
}

function Wait-OfflineCopy([bool] $Keep) {
    # ToggleState changes immediately, before the core confirms or rolls back the edit.
    Wait-For "offline copy confirmed ($Keep)" {
        (Find-Id 'KeepOfflineCopy').Current.IsEnabled -and (Test-On 'KeepOfflineCopy') -eq $Keep
    } | Out-Null
}

function Open-Settings {
    Open-Preferences 'Appearance'
    Invoke-Element (Wait-Id 'RemindersButton')
    Wait-Id 'RemindersSwitch' | Out-Null
}

function Close-Settings {
    Send '{ESC}'
    Wait-For 'the settings to close' { -not (Find-Id 'RemindersSwitch') } | Out-Null
    Choose-Page 'Calendar'
}

function Test-On([string] $Switch) {
    (Get-Pattern (Wait-Id $Switch) ([Windows.Automation.TogglePattern]::Pattern)).Current.ToggleState -eq 'On'
}

function Switch-To([string] $Switch, [bool] $On) {
    Wait-For "$Switch to be enabled" { (Find-Id $Switch).Current.IsEnabled } | Out-Null
    Assert ((Test-On $Switch) -ne $On) "$Switch to be $(if ($On) { 'off' } else { 'on' }) before"
    Toggle-Element (Wait-Id $Switch)
    Wait-For "$Switch to change" { (Test-On $Switch) -eq $On } | Out-Null
}

function Test-Shown { [Native]::IsWindowVisible($script:handle) }

function Wait-Hidden {
    Wait-For 'the window to hide' { -not (Test-Shown) } | Out-Null
    Assert (-not $script:process.HasExited) 'the app still runs'
    Wait-Icon
}

# On a CI machine Explorer runs as administrator, and Windows does not let a normal program talk to it. On
# the computer of a user both are normal programs.
function Test-Taskbar {
    $explorer = Get-Process explorer | Select-Object -First 1
    [Native]::Level($script:process.Id) -ge [Native]::Level($explorer.Id)
}

function Wait-Icon {
    if (Test-Taskbar) { Wait-For 'the icon in the notification area' { [Native]::HasIcon($script:handle) } | Out-Null }
    else { '  (the icon is not checked: Explorer runs as administrator here, and the app does not)' }
}

function Wait-Shown([int] $Seconds = 70) { Wait-For 'the window to come back' { Test-Shown } $Seconds | Out-Null }

# What the icon tells the app when the user clicks on it. It can be in a part of the taskbar that is closed.
function Send-IconClick { [Native]::ClickIcon($script:handle, 0x400) }

function Send-Quit {
    [Native]::ClickIcon($script:handle, 0x7B)
    Wait-For 'the menu of the icon' { [Native]::HasMenu() } | Out-Null
    Start-Sleep -Milliseconds 300
    [Native]::Click(345, 286) # "Quit" is the last entry of a menu that ends at 300, 300.
}

function Wait-Exit {
    Wait-For 'the app to end' { $script:process.HasExited } | Out-Null
    Assert (-not [Native]::HasIcon($script:handle)) 'no icon'
}

# What Windows shows for the app now, each as XML. Only Windows PowerShell can ask for it.
function Get-Notifications([string] $AppId) {
    powershell.exe -NoProfile -Command {
        param($id)
        [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
        [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]
        try { [Windows.UI.Notifications.ToastNotificationManager]::History.GetHistory($id) | ForEach-Object { $_.Content.GetXml() } }
        catch { if ($_.Exception.Message -notmatch 'Element not found') { "error: $($_.Exception.Message)" } } # It never had one.
    } -args $AppId
}

# As the switch for all apps in the settings of Windows, which this service reads.
function Set-Notifications([bool] $On) {
    $settings = 'HKCU:/Software/Microsoft/Windows/CurrentVersion/PushNotifications'
    if (-not (Test-Path $settings)) { New-Item $settings -Force | Out-Null }
    Set-ItemProperty $settings ToastEnabled ([int]$On) -Type DWord
    "  Windows about the app before its service starts again: $(Get-Setting)"
    Get-Service 'WpnUserService_*' | Restart-Service -Force
    # This one shows the notifications and would go on with the service that is gone. Windows starts it when needed.
    Stop-Process -Name ShellExperienceHost -Force -ErrorAction Ignore
    Start-Sleep -Seconds 2
}

# What Windows answers to another program that asks for this app.
function Get-Setting {
    powershell.exe -NoProfile -Command {
        param($id)
        [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
        try { "$([Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($id).Setting)" } catch { "no answer: $($_.Exception.Message)" }
    } -args $id
}

function Get-RunValue([string] $AppId) {
    (Get-ItemProperty 'HKCU:/Software/Microsoft/Windows/CurrentVersion/Run' -ErrorAction Ignore).$AppId
}

function Test-Key([string] $AppId) { Test-Path "HKCU:/Software/Classes/AppUserModelId/$AppId" }
