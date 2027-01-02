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
    # A failed narrow run can leave the persisted sidebar collapsed for the next theme.
    if ($width -ge 1200) {
        $toggle = Wait-Id 'CollapseButton'
        if ($toggle.Current.Name -eq 'Expand sidebar') { Invoke-Element $toggle }
        Wait-Name 'Collapse sidebar' $types::Button | Out-Null
    }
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

# Compare client coordinates, excluding the Windows title strip as in Take.
function Wait-NotePane([string] $Id) {
    $left = if ($width -eq 768) { 72 } else { 256 }
    $top = if ($width -eq 768) { 261 } else { 217 }
    Wait-For "notebook list and $Id fit side by side at $width" {
        $search = (Find-Id 'SearchBox').Current.BoundingRectangle
        $pane = (Find-Id $Id).Current.BoundingRectangle
        $origin = $corner.Top + $edge + $strip * $scale
        [Math]::Abs($search.Left - $corner.Left - $left * $scale) -le 2 -and
            [Math]::Abs($search.Width - 303 * $scale) -le 2 -and
            [Math]::Abs($search.Top - $origin - 116 * $scale) -le 2 -and
            [Math]::Abs($pane.Left - $corner.Left - ($left + 336) * $scale) -le 2 -and
            [Math]::Abs($pane.Right - $corner.Left - ($width - 16) * $scale) -le 2 -and
            [Math]::Abs($pane.Top - $origin - $top * $scale) -le 2 -and
            $pane.Height -ge 500 * $scale
    } | Out-Null
}

function Take-Notes {
    Wait-For 'two panes before opening a note' {
        $search = (Find-Id 'SearchBox').Current.BoundingRectangle
        $prompt = (Find-Id 'PromptText').Current.BoundingRectangle
        [Math]::Abs($search.Width - 303 * $scale) -le 2 -and $prompt.Left -gt $search.Right
    } | Out-Null
    if ($width -eq 768) {
        $folder = Wait-Name 'Manage notebooks' $types::Button
        $box = $folder.Current.BoundingRectangle
        Assert ($box.Width -ge 39 -and $box.Right -le (Wait-Id 'NewButton').Current.BoundingRectangle.Left) 'folder fits before New note'
        $folder.SetFocus()
        Send '{ENTER}'
        Wait-For 'folder reveals and focuses the notebook list' {
            (Find-Name 'All notebooks' $types::Button).Current.HasKeyboardFocus -and
                -not (Find-Name 'Manage notebooks') -and
                [Math]::Abs((Find-Id 'SearchBox').Current.BoundingRectangle.Width - 496) -le 2
        } | Out-Null
    }
    else { Assert (-not (Find-Name 'Manage notebooks')) 'no folder beside an expanded sidebar' }
    Click-On 'Show notes from: Work'
    Wait-NoLine 'Lisbon in December'
    Wait-Line 'Planning' | Out-Null
    Wait-Name 'Show all notebooks' $types::Button | Out-Null
    if ($width -eq 768) { Click-On 'Collapse sidebar' }
    Take 'notes-notebook'
    if ($width -eq 768) { Click-On 'Manage notebooks' }
    Click-On 'Open Personal Notes actions'
    Invoke-Element (Wait-Name 'Add to selection' $types::MenuItem)
    Wait-Line 'Lisbon in December' | Out-Null
    Wait-For 'both notebooks selected' {
        (Find-Name 'Show notes from: Work' $types::Button).Current.ItemStatus -eq 'Selected' -and
        (Find-Name 'Show notes from: Personal Notes' $types::Button).Current.ItemStatus -eq 'Selected'
    } | Out-Null
    if ($width -eq 768) { Click-On 'Collapse sidebar' }
    Wait-For 'filter label fits' {
        $label = (Find-Id 'FilterLabel').Current.BoundingRectangle
        $clear = (Find-Name 'Show all notebooks' $types::Button).Current.BoundingRectangle
        $label.Width -gt 0 -and $label.Right -le $clear.Left -and $clear.Right -le $corner.Left + $width
    } | Out-Null
    Take 'notes-filter'
    Click-On 'Show all notebooks'
    Wait-For 'filter cleared' { -not (Find-Id 'FilterLabel') } | Out-Null

    Invoke-Element (Wait-Id 'ChooseBook')
    Wait-For 'notebook search focused' { (Find-Id 'BookSearch').Current.HasKeyboardFocus } | Out-Null
    Take 'notes-new-menu'
    Send '{ESC}'
    Wait-For 'notebook chooser closed' { -not (Find-Id 'BookSearch') } | Out-Null
    Open-Line 'Planning' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Invoke-Element (Wait-Id 'DeleteButton')
    Wait-Name 'Delete note' $types::MenuItem | Out-Null
    Take 'notes-actions'
    Invoke-Element (Wait-Name 'Delete note' $types::MenuItem)
    Wait-Name 'Delete note' $types::Button | Out-Null
    Take 'notes-delete'
    Invoke-Element (Wait-Name 'Cancel' $types::Button)
    Wait-For 'delete cancelled' { -not (Find-Name 'Cancel' $types::Button) } | Out-Null
    Wait-For 'actions button refocused' { (Find-Id 'DeleteButton').Current.HasKeyboardFocus } | Out-Null
    Select-NoteDestination 'Personal Notes'
    Wait-NotePane 'BodyBox'
    Take 'notes-move'
    # Check the painted rows in the saved picture. UI Automation can include
    # extra space around a control, so also check the actual keyboard targets.
    $shot = [Drawing.Bitmap]::new((Join-Path $Out "notes-move-$theme-$width.png"))
    try {
        $body = (Wait-Id 'BodyBox').Current.BoundingRectangle
        $right = $body.Left
        $row = 116
        $origin = $corner.Top + $edge + $strip
        foreach ($id in 'CollectionBox', 'MoveNoteButton', 'PreviewButton', 'DeleteButton', 'SaveButton', 'CloseButton') {
            if ($width -eq 768 -and $id -eq 'PreviewButton') {
                $right = $body.Left
                $row += 44
            }
            $command = Wait-Id $id
            $rect = $command.Current.BoundingRectangle
            $description = "$id at $rect on row $row"
            Assert ($command.Current.IsEnabled -and -not $command.Current.IsOffscreen) "available: $description"
            Assert ($rect.Width -ge 36 -and $rect.Left -ge $right - 1 -and $rect.Right -le $body.Right + 1) "fits: $description"
            Assert ([Math]::Abs($rect.Top + $rect.Height / 2 - $origin - $row - 20) -le 2) "centered: $description"
            if ($id -eq 'CollectionBox') { Assert ($rect.Width -ge 174) "notebook width: $description" }
            $right = $rect.Right
            if ($id -eq 'CloseButton') {
                Assert ([Math]::Abs($rect.Height - 40) -le 2) "back button height: $description"
                continue
            }
            # The other five controls have a visible border or fill. Sample
            # through the middle, away from their rounded corners.
            $x = [int]($rect.Left + $rect.Width / 2 - $corner.Left)
            $blank = $shot.GetPixel($x, $row - 1).ToArgb()
            Assert ($shot.GetPixel($x, $row).ToArgb() -ne $blank -and
                $shot.GetPixel($x, $row + 39).ToArgb() -ne $blank -and
                $shot.GetPixel($x, $row + 40).ToArgb() -eq $blank) "40px high: $description"
        }
    } finally { $shot.Dispose() }
    (Wait-Id 'MoveNoteButton').SetFocus()
    foreach ($id in 'PreviewButton', 'DeleteButton', 'SaveButton', 'CloseButton') {
        Send '{TAB}'
        Wait-For "keyboard reaches $id" { (Find-Id $id).Current.HasKeyboardFocus } | Out-Null
    }
    Select-NoteDestination 'Work'
    (Wait-Id 'DeleteButton').SetFocus()
    Send '{ESC}'
    Wait-Closed
    Invoke-Element (Wait-Name 'Close note preview' $types::Button)
    Open-Line 'Lisbon in December' 'NoteBody'
    Invoke-Element (Wait-Name 'Edit note' $types::Button)
    Wait-Id 'BodyBox' | Out-Null
    Wait-NotePane 'BodyBox'
    Wait-For 'note body below the last command row and title' {
        $body = (Find-Id 'BodyBox').Current.BoundingRectangle
        $tools = (Find-Id 'PreviewButton').Current.BoundingRectangle
        $title = (Find-Id 'TitleBox').Current.BoundingRectangle
        [Math]::Abs($body.Top - $tools.Top - 101 * $scale) -le 3 -and $body.Height -ge 500 * $scale -and
            [Math]::Abs($title.Left - $body.Left) -le 2 -and [Math]::Abs($title.Right - $body.Right) -le 2
    } | Out-Null
    Take 'notes-editor'
    Toggle-Element (Wait-Id 'PreviewButton')
    Wait-Id 'FormattedText' | Out-Null
    Wait-Id 'Cell1_1' | Out-Null
    Wait-NotePane 'Formatted'
    Assert (Test-On 'PreviewButton') 'Preview stays selected'
    Assert ((Get-Choice 'Notebook') -eq 'Personal Notes') 'preview notebook'
    # The dot, padding and arrow use about 68 px beside the notebook name.
    $book = (Wait-Id 'CollectionBox').Current.BoundingRectangle
    Assert ($book.Width -ge 174 * $scale) "Personal Notes fits beside the arrow ($book)"
    foreach ($name in 'Checked', 'Not checked') {
        $box = (Wait-Name $name $types::CheckBox).Current.BoundingRectangle
        Assert ([Math]::Abs($box.Width - 14 * $scale) -le 1 -and [Math]::Abs($box.Height - 14 * $scale) -le 1) "square Markdown task ($box)"
    }
    Take 'notes-preview'
    if ($width -eq 768) {
        Click-On 'Manage notebooks'
        Wait-For 'the preview fills a single pane with the sidebar open' {
            $pane = (Find-Id 'Formatted').Current.BoundingRectangle
            -not (Find-Id 'SearchBox') -and [Math]::Abs($pane.Width - 496) -le 2
        } | Out-Null
        Click-On 'Collapse sidebar'
        Wait-NotePane 'Formatted'
        Assert (Test-On 'PreviewButton') 'changing the sidebar did not exit Preview'
        (Wait-Id 'PreviewButton').SetFocus()
    }
    Send '{ESC}'
    Wait-Closed
    Invoke-Element (Wait-Name 'Close note preview' $types::Button)
}

function Take-LabelColor {
    Wait-For 'task actions beside the due date' {
        $due = (Find-Id 'RowDue').Current.BoundingRectangle
        $priority = (Find-Id 'RowPriority').Current.BoundingRectangle
        $close = (Find-Id 'CloseButton').Current.BoundingRectangle
        $save = (Find-Id 'SaveButton').Current.BoundingRectangle
        $body = (Find-Id 'RowDescription').Current.BoundingRectangle
        $due.Width -gt 0 -and $save.Width -gt 0 -and $priority.Right -le $close.Left -and
            $save.Top -lt $due.Bottom -and $save.Bottom -gt $due.Top -and
            $save.Right -le $body.Right + 1 -and $body.Top -gt $save.Bottom
    } | Out-Null
    Take 'tasks-open'
    $old = Set-LabelColor 'Money' '#fef08a'
    try {
        Assert-LightLabel 'Money'
        Take 'tasks-label-color'
    } finally {
        Set-LabelColor 'Money' $old | Out-Null
    }
    Show-TaskSuggestions
    Take 'tasks-label-suggestions'
    Hide-LabelSuggestions
    Wait-Id 'RowDescription' | Out-Null
}

function Assert-ViewSwitcher {
    # At 100% scale the two labels have 14 px of padding on each side inside one shared border.
    $week = (Wait-Id 'WeekItem').Current.BoundingRectangle
    $month = (Wait-Id 'MonthItem').Current.BoundingRectangle
    $add = (Wait-Id 'NewButton').Current.BoundingRectangle
    $lens = (Wait-Id 'SearchButton').Current.BoundingRectangle
    Assert ([Math]::Abs($week.Left - $lens.Right - 9) -le 1 -and $lens.Height -eq 40) 'search sits beside Week'
    Assert ([Math]::Abs($add.Left - $month.Right - 9) -le 1) 'the view switcher and new event button stay together'
    Assert ($week.Height -eq 40 -and $month.Height -eq 40 -and $week.Top -eq $month.Top) "40 px tall switcher ($week, $month)"
    Assert ([Math]::Abs($week.Width - 66) -le 1 -and [Math]::Abs($month.Width - 71) -le 1 -and
        $week.Right -eq $month.Left) "Week and Month keep their widths and meet without a gap ($week, $month)"
}

function Take-CalendarNames {
    Click-On 'New calendar'
    Wait-Id 'ListName' | Out-Null
    Set-Text 'ListName' 'Sport'
    Invoke-Element (Wait-Name 'Select color #10b981' $types::Button)
    Wait-For 'emerald selected before creation' { (Find-Name 'Select color #10b981').Current.ItemStatus -eq 'Selected' } | Out-Null
    Assert ((Get-Text 'ListName') -eq 'Sport') 'choosing a color preserves the new name'
    (Wait-Id 'ListName').SetFocus()
    Wait-For 'calendar input and actions leave room for the scrollbar' {
        $field = Find-Id 'ListName'
        $bounds = $field.Current.BoundingRectangle
        $plus = (Find-Name 'New calendar' $types::Button).Current.BoundingRectangle
        $menu = (Find-Name 'Open Work actions' $types::Button).Current.BoundingRectangle
        $field.Current.HasKeyboardFocus -and [Math]::Abs($bounds.Width - 197) -le 2 -and
            [Math]::Abs($bounds.Left - $corner.Left - 16) -le 2 -and
            [Math]::Abs($plus.Right - $bounds.Right - 4) -le 2 -and [Math]::Abs($menu.Right - $bounds.Right) -le 2
    } | Out-Null
    Take 'calendar-add'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Open Work actions' $types::Button)
    Invoke-Element (Wait-Name 'Rename' $types::MenuItem)
    Assert ((Get-Text 'ListName') -eq 'Work') 'rename starts with the calendar name'
    Wait-For 'focused rename between the calendar swatch and its actions' {
        $field = Find-Id 'ListName'
        $bounds = $field.Current.BoundingRectangle
        $swatch = (Find-Name 'Hide Work' $types::Button).Current.BoundingRectangle
        $menu = (Find-Name 'Open Work actions' $types::Button).Current.BoundingRectangle
        $field.Current.HasKeyboardFocus -and [Math]::Abs($bounds.Width - 143) -le 2 -and
            [Math]::Abs($bounds.Height - 24) -le 1 -and $swatch.Width -gt 0 -and $menu.Width -gt 0 -and
            $swatch.Right -le $bounds.Left -and $bounds.Right -lt $menu.Left
    } | Out-Null
    Take 'calendar-rename'
    Send '{ESC}'
    Wait-For 'calendar menu regains focus' { (Find-Name 'Open Work actions' $types::Button).Current.HasKeyboardFocus } | Out-Null
}

function Take-Holidays {
    Wait-For 'holiday preference' { (Find-Id 'HolidayCountry').Current.IsEnabled } | Out-Null
    (Wait-Id 'HolidayCountry').SetFocus()
    Choose-Preference 'HolidayCountry' 'Public holidays' '{HOME}{DOWN 9}' 'Germany'
    Wait-For 'holiday region' { (Find-Id 'HolidayRegion').Current.IsEnabled } | Out-Null
    Choose-Preference 'HolidayRegion' 'State or region' '{HOME}{DOWN 3}' 'Berlin'
    Wait-For 'holiday region loaded' { (Find-Id 'HolidayInfo').Current.Name -like '2026*2028*' } | Out-Null
    (Wait-Id 'HolidayHighlight').SetFocus()
    Assert (-not (Test-On 'HolidayHighlight')) 'no initial holiday highlight'
    Take 'settings-holidays'
    Choose-Preference 'HolidayCountry' 'Public holidays' '{HOME}' 'None'
    Wait-For 'country reset' { -not (Find-Id 'HolidayRegion') } | Out-Null
}

function Take-WeekAndPicker {
    Wait-For 'Planning has room for both times and compact events stay short' {
        $planning = Get-Events 'Planning' | Select-Object -First 1
        $short = Get-Events 'Stand-up' | Select-Object -First 1
        $planning.Current.Name -match '2:00 PM – 3:30 PM' -and
            $planning.Current.BoundingRectangle.Height -ge 60 -and
            $short.Current.BoundingRectangle.Height -ge 11 -and $short.Current.BoundingRectangle.Height -le 14
    } | Out-Null
    foreach ($title in 'Lisbon', 'Office closed') {
        $bar = (Wait-Event $title).Current.BoundingRectangle
        Assert ($bar.Height -eq 20) "$title uses the Week all-day height"
    }
    Assert-ViewSwitcher
    Take 'calendar-week'
    Click-On 'December 21–27, 2026'
    Wait-Id 'PickerMonth12' | Out-Null
    Take 'calendar-picker'
    Send '{ESC}'
    Wait-For 'the picker to close' { -not (Find-Id 'PickerYear') } | Out-Null

    $grid = (Wait-Event 'Office closed').Current.BoundingRectangle
    Click-On 'Search events' $types::Button
    Wait-For 'search focused' { (Find-Id 'SearchBox').Current.HasKeyboardFocus } | Out-Null
    Set-Text 'SearchBox' 'l'
    Wait-Line 'Planning' | Out-Null
    Assert ($grid.Equals((Wait-Event 'Office closed').Current.BoundingRectangle)) 'matches float above the grid'
    Take 'calendar-search'
    Set-Text 'SearchBox' 'xyz'
    Wait-Name 'No results' | Out-Null
    Take 'calendar-search-none'
    Assert ($grid.Equals((Wait-Event 'Office closed').Current.BoundingRectangle)) 'empty results keep the grid still'
    Invoke-Element (Wait-Id 'CloseSearchButton')
    Wait-For 'the search to close' { -not (Find-Name 'No results') -and (Find-Id 'SearchButton').Current.HasKeyboardFocus } | Out-Null
    Assert ($grid.Equals((Wait-Event 'Office closed').Current.BoundingRectangle)) 'closing search keeps the grid still'
}

function Take-Month {
    Wait-Name 'Show week of Thursday, December 24, 2026' $types::Button | Out-Null
    $trips = @(Get-Events 'Lisbon' | ForEach-Object { $_.Current.BoundingRectangle } | Sort-Object Top)
    Assert ($trips.Count -eq 2) 'one bar per week of a long event'
    $train = (Wait-Event 'Late train').Current.BoundingRectangle
    Assert ($train.Top - $trips[0].Top -eq 20) 'compact month bars start 20 pixels apart'
    $visit = (Wait-Event 'Zahnarzt Müller').Current.BoundingRectangle
    # Compare against the actual cells to allow for rounding in the seven columns.
    foreach ($span in @(
        @($visit, 'Thursday, December 10', 'Thursday, December 10', 23),
        @($trips[1], 'Monday, December 21', 'Tuesday, December 22', 36),
        @($trips[0], 'Friday, December 18', 'Sunday, December 20', 49)
    )) {
        $bar, $start, $end, $inset = $span
        $first = (Wait-Name "Show week of $start, 2026" $types::Button).Current.BoundingRectangle
        $last = (Wait-Name "Show week of $end, 2026" $types::Button).Current.BoundingRectangle
        Assert ($bar.Height -eq 18) "compact month bar height on $start"
        Assert ([Math]::Abs($bar.Top - $first.Top - 20) -le 1 -and $bar.Bottom -le $first.Bottom) "month bar fits on $start"
        Assert ([Math]::Abs($last.Right - $first.Left - $bar.Width - $inset) -le 1) "month bar width on $start"
    }
    Assert-ViewSwitcher
    Take 'calendar-month'
}

function Test-MonthResize {
    (Wait-Id 'NewButton').SetFocus()
    Send '^1'
    (Wait-Event 'Late train').SetFocus()
    Wait-For 'the train has focus before shrinking' { $auto::FocusedElement.Current.Name -like 'Late train, *' } | Out-Null
    $height = 495
    $corner = [Native]::Resize($handle, $width, $height + $strip + $edge)
    # Only Lisbon fits. Late train is hidden on both days, Stand-up only on Friday.
    $friday = Wait-Name '+ 2 events, Friday, December 18, 2026' $types::Button
    $saturday = Wait-Name '+ 1 event, Saturday, December 19, 2026' $types::Button
    Assert (-not (Get-Events 'Late train')) 'no hidden event button remains in the keyboard walk'
    Wait-For 'focus returns to the date of the hidden event' {
        $auto::FocusedElement.Current.Name -eq 'Show week of Friday, December 18, 2026'
    } | Out-Null
    Send '{RIGHT}'
    Wait-For 'date arrows still work after resize' {
        $auto::FocusedElement.Current.Name -eq 'Show week of Saturday, December 19, 2026'
    } | Out-Null
    $day = (Wait-Name 'Show week of Friday, December 18, 2026' $types::Button).Current.BoundingRectangle
    $count = $friday.Current.BoundingRectangle
    $trip = Get-Events 'Lisbon' | ForEach-Object { $_.Current.BoundingRectangle } | Sort-Object Top | Select-Object -First 1
    Assert ($count.Width -gt 0 -and $count.Left -ge $day.Left + 32 -and $count.Right -le $day.Right -and
        $count.Bottom -le $trip.Top -and $trip.Bottom -le $day.Bottom) 'count beside the date and above the event'
    Take 'calendar-month-overflow'
    $saturday.SetFocus()
    Send '{ENTER}'
    Wait-Name 'December 14–20, 2026' $types::Button | Out-Null
    Wait-Event 'Late train' | Out-Null

    $height = 720
    $corner = [Native]::Resize($handle, $width, $height + $strip + $edge)
    Send '^1'
    Wait-Name 'Show week of Saturday, December 19, 2026' $types::Button | Out-Null
    Wait-Event 'Late train' | Out-Null
    Invoke-Element (Wait-Id 'PreviousButton')
    # Each WeekLine has a one-pixel top border outside the date buttons.
    # Star sizing distributes fractional pixels among the six rows.
    $weeks = foreach ($date in 'Monday, October 26', 'Monday, November 2', 'Monday, November 9',
                                'Monday, November 16', 'Monday, November 23', 'Sunday, December 6') {
        (Wait-Name "Show week of $date, 2026" $types::Button).Current.BoundingRectangle
    }
    $heights = $weeks | Measure-Object Height -Minimum -Maximum
    Assert ($heights.Count -eq 6 -and $heights.Minimum -gt 0 -and $heights.Maximum - $heights.Minimum -le 1) 'six equal week heights'
    for ($i = 1; $i -lt 6; $i++) {
        $gap = $weeks[$i].Top - $weeks[$i - 1].Bottom
        Assert ($gap -eq 1) "week $i ends at the next separator (gap $gap)"
    }
    $bottom = $corner.Top + $strip + $edge + $height
    Assert ($weeks[-1].Bottom -le $bottom -and $weeks[-1].Bottom -ge $bottom - 20) 'six full equal weeks fit the laptop pane'
    Take 'calendar-month-six-weeks'

    # Four weeks in February have space for regular chips again.
    $height = 920
    $corner = [Native]::Resize($handle, $width, $height + $strip + $edge)
    foreach ($date in 'Tuesday, December 15, 2026', 'Friday, January 15, 2027', 'Monday, February 15, 2027') {
        Invoke-Element (Wait-Id 'NextButton')
        Wait-Name "Show week of $date" $types::Button | Out-Null
    }
    Assert ((Wait-Event 'Stand-up').Current.BoundingRectangle.Height -eq 22) 'regular month bar height'
}

function Center-Editor([string] $Top, [string] $Bottom, [string] $CheckBottom) {
    $viewer = Wait-Id 'EditorScroll'
    $scroll = Get-Pattern $viewer ([Windows.Automation.ScrollPattern]::Pattern)
    # WinUI can finish a focus-driven scroll after SetScrollPercent. Measure
    # the current row positions again before accepting the picture.
    $seek = @{ direction = 'SmallIncrement' }
    Wait-For "$Top and $CheckBottom in view" {
        $view = $viewer.Current.BoundingRectangle
        $first = (Find-Id $Top).Current.BoundingRectangle
        $last = (Find-Id $Bottom).Current.BoundingRectangle
        # WinUI clips the bounds of controls below the viewport. A zero
        # rectangle gives no position to centre until we scroll it into view.
        if ($first.IsEmpty -or $last.IsEmpty -or $first.Width -le 0 -or $last.Width -le 0 -or
            $first.Height -le 0 -or $last.Height -le 0) {
            if ($scroll.Current.VerticallyScrollable) {
                if ($scroll.Current.VerticalScrollPercent -ge 99) { $seek.direction = 'SmallDecrement' }
                if ($scroll.Current.VerticalScrollPercent -le 1) { $seek.direction = 'SmallIncrement' }
                $scroll.Scroll('NoAmount', $seek.direction)
            }
            return $false
        }
        $size = $scroll.Current.VerticalViewSize
        if ($scroll.Current.VerticallyScrollable -and $size -gt 0 -and $size -lt 100) {
            $range = $view.Height * (100 / $size - 1)
            $delta = ($first.Top + $last.Bottom - $view.Top - $view.Bottom) / 2
            $current = $scroll.Current.VerticalScrollPercent
            $goal = [Math]::Clamp($current + 100.0 * $delta / $range, 0.0, 100.0)
            if ([Math]::Abs($current - $goal) -gt 1) {
                $scroll.SetScrollPercent(-1, $goal)
                Start-Sleep -Milliseconds 300
                return $false
            }
        }
        Start-Sleep -Milliseconds 200
        $a = (Find-Id $Top).Current.BoundingRectangle
        $b = (Find-Id $CheckBottom).Current.BoundingRectangle
        $first.Equals($a) -and $a.Width -gt 0 -and $a.Top -ge $view.Top -and
            $b.Width -gt 0 -and $b.Height -gt 0 -and $b.Top -ge $view.Top -and $b.Bottom -le $view.Bottom -and $b.Right -le $view.Right
    } | Out-Null
}

function Select-SecondReminder([string] $Option) {
    # Adding a row and changing all-day both rebuild the controls. Opening a popup
    # during the ensuing scroll can close it before the list item is selected.
    Wait-For 'second reminder laid out' {
        $field = Find-Id 'Reminder2'
        if ($field -and $field.Current.IsEnabled -and $field.Current.BoundingRectangle.Height -gt 0) { $field }
    } | Out-Null
    Center-Editor 'Reminder1' 'Reminder2' 'RemoveReminder2'
    Wait-For 'focused reminder picker settled in view' {
        $picker = Find-Id 'Reminder2'
        if (-not $picker.Current.HasKeyboardFocus) { $picker.SetFocus() }
        $before = $picker.Current.BoundingRectangle
        Start-Sleep -Milliseconds 200
        $picker.Current.HasKeyboardFocus -and -not $picker.Current.IsOffscreen -and
            $before.Equals($picker.Current.BoundingRectangle)
    } | Out-Null
    Select-Item 'Reminder2' $Option
}

function Take-EventReminders {
    # The browser opens Week 52. Month also contains the earlier December 8 occurrence.
    Send '^2'
    Wait-Name 'Week 52' | Out-Null
    Open-Event 'Planning'
    $start = [DateTime]::Parse(((Get-Text 'StartDate') -replace '\u200e'))
    Assert ($start.Date -eq [datetime]::new(2026, 12, 22)) 'the same Planning occurrence as the web app'
    Show-RepeatOptions
    Assert ((Get-Number 'IntervalBox') -eq 2) 'Planning repeats every two weeks'
    Select-RepeatEnd 'After'
    Assert ((Get-Number 'CountBox') -eq 10) 'default occurrence count'
    # Move the title caret out of the way before editing the number.
    (Wait-Id 'RepeatToggle').SetFocus()
    Center-Editor 'CountBox' 'CountBox' 'UntilDate'
    $count = (Wait-Id 'CountBox').Current.BoundingRectangle
    [Native]::Click($count.Left + 18, $count.Top + $count.Height / 2)
    Send-Number 'CountBox' '10'
    Wait-For 'count text owns keyboard focus' {
        $box = Wait-Id 'CountBox'
        $edit = $box.FindFirst($scope::Descendants, [Windows.Automation.PropertyCondition]::new(
            $auto::ControlTypeProperty, $types::Edit))
        $edit -and $edit.Current.HasKeyboardFocus -and (Get-FocusedField).Current.Value -eq '10'
    } | Out-Null
    Assert ((Get-Text 'TitleBox') -eq 'Planning') 'repeat count editing keeps the title'
    Center-Editor 'CountBox' 'CountBox' 'UntilDate'
    Take 'calendar-repeat'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
    Send '^1'
    Wait-Name 'Show week of Thursday, December 24, 2026' $types::Button | Out-Null
    Open-Event 'Zahnarzt Müller'
    Wait-Name 'No reminders' | Out-Null
    Take 'calendar-edit'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
    Invoke-Element (Wait-Id 'NewButton')
    Wait-Id 'Reminder1' | Out-Null
    $view = (Wait-Id 'EditorScroll').Current.BoundingRectangle
    $title = (Wait-Id 'TitleBox').Current.BoundingRectangle
    $middle = $corner.Left + $width * $scale / 2
    Assert ([Math]::Abs($view.Width / $scale - 670) -le 2 -and
        [Math]::Abs($view.Left + $view.Width / 2 - $middle) -le 2) 'event panel matches the centered 672 px web dialog'
    Assert ([Math]::Abs(($title.Left - $view.Left) / $scale - 41) -le 2 -and
        $title.Right -le $view.Right) 'title fits inside the details card'
    $location = (Wait-Id 'LocationBox').Current.BoundingRectangle
    $allDay = (Wait-Id 'AllDayBox').Current.BoundingRectangle
    $startDate = (Wait-Id 'StartDate').Current.BoundingRectangle
    Assert ([Math]::Abs(($location.Width * 2 - $title.Width) / $scale + 12) -le 3 -and
        $location.Top -ge $title.Bottom) 'location and labels share a row below the title'
    Assert ($allDay.Top -ge $location.Bottom -and $allDay.Bottom -le $startDate.Top -and
        $startDate.Left -ge $view.Left -and $startDate.Right -le $view.Right) 'schedule controls fit below details'
    Assert (-not (Wait-Id 'NewButton').Current.IsEnabled) 'calendar is inactive behind the event'
    Assert ((Wait-Id 'SaveButton').Current.Name -eq 'Done') 'event action is Done'
    $lastCalendar = (Wait-Id 'CalendarOption3').Current.BoundingRectangle
    Assert ($lastCalendar.Right -le $title.Right -and $lastCalendar.Width -gt 0 -and
        $lastCalendar.Bottom -lt (Wait-Id 'StartDate').Current.BoundingRectangle.Top) 'calendar pills fit the details card'
    Take 'calendar-new'
    $zone = Wait-For 'new event uses display zone' {
        $field = Find-Id 'EventZone'
        if ($field.Current.IsEnabled -and (Get-Choice 'Event time zone') -eq 'Europe/Berlin') { $field }
    }
    $zone.SetFocus()
    Center-Editor 'EventZone' 'EventZone' 'EventZone'
    $popup = Open-EventZone
    Wait-Name 'Europe/Berlin' $types::ListItem | Out-Null
    Take 'calendar-zone'
    Send '{ESC}'
    Wait-For 'zone picker closed' { $popup.Current.ExpandCollapseState -eq 'Collapsed' } | Out-Null
    Set-Text 'TitleBox' 'Concert'
    (Wait-Id 'AddReminder').SetFocus()
    Send '{ENTER}'
    Select-SecondReminder 'Custom…'
    Set-Text 'ReminderMinutes2' '45'
    (Wait-Id 'ReminderMinutes2').SetFocus()
    Center-Editor 'Reminder1' 'Reminder2' 'RemoveReminder2'
    Take 'calendar-reminders'
    Toggle-Element (Wait-Id 'AllDayBox')
    Wait-Id 'ReminderTime2' | Out-Null
    Select-SecondReminder '1 day before'
    Wait-For 'day before at nine' {
        (Get-Choice 'Reminder 2') -eq '1 day before' -and (Find-Id 'ReminderTime2').Current.HelpText -eq '09:00'
    } | Out-Null
    Center-Editor 'Reminder1' 'Reminder2' 'RemoveReminder2'
    Take 'calendar-reminders-all-day'
    Invoke-Element (Wait-Id 'CloseButton')
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Closed
    (Wait-Id 'NewButton').SetFocus()
}

function Close-Menu([string] $Item) {
    Send '{ESC}'
    Wait-For 'the menu to close' { -not (Find-Name $Item) } | Out-Null
}

function Assert-CalendarFields {
    Wait-For 'calendar preferences ready' { (Find-Id 'dayStartHour').Current.IsEnabled } | Out-Null
    Wait-For 'calendar fields laid out' { (Find-Id 'defaultReminder').Current.BoundingRectangle.Width -gt 0 } | Out-Null
    $start = (Wait-Id 'dayStartHour').Current.BoundingRectangle
    $end = (Wait-Id 'dayEndHour').Current.BoundingRectangle
    $reminder = (Wait-Id 'defaultReminder').Current.BoundingRectangle
    Assert ($start.Width -gt 0 -and $end.Width -gt 0 -and $start.Right -le $end.Left + 1 -and
        $start.Top -eq $end.Top -and $start.Left -ge $corner.Left -and $end.Right -le $corner.Left + $width) 'day limits fit side by side'
    Assert ($reminder.Left -eq $start.Left -and $reminder.Right -eq $end.Right -and
        $reminder.Top -gt $end.Bottom -and $reminder.Bottom -le $corner.Top + $strip + $height) 'reminder spans both columns and fits'
}

function Wait-Import {
    Wait-For 'guide and file import share the top row' {
        $guide = (Find-Id 'ImportGuide').Current.BoundingRectangle
        $resume = (Find-Id 'ResumeWelcome').Current.BoundingRectangle
        $guide.Height -ge 44 -and $guide.Right -lt $resume.Left -and [Math]::Abs($guide.Top - $resume.Top) -lt 2
    } | Out-Null
    Wait-Name 'No connected calendars.' | Out-Null
    if ((Get-Sync) -notlike 'Synced *') { Invoke-Element (Wait-Id 'SyncButton') }
    Wait-For 'writable import destinations' { (Find-Id 'ImportContact').Current.IsEnabled } | Out-Null
    Wait-For 'enabled management buttons' { (Find-Id 'ClearEvent0').Current.IsEnabled } | Out-Null
}

function Take-ReportDetails {
    Assert (-not (Find-Id 'ReportDetails')) 'report details hidden until requested'
    Invoke-Element (Wait-Id 'ReportPreview')
    $summary = (Wait-Id 'ReportDetails').Current.Name
    Assert ($summary.Contains('Waiting changes:') -and -not $summary.Contains('@')) 'bounded report preview'
    Take 'settings-report-details'
    Invoke-Element (Wait-Id 'ReportPreview')
    Wait-For 'hide report details' { -not (Find-Id 'ReportDetails') } | Out-Null
}

function Take-Security {
    Show-SettingsSection 'Security'
    Wait-For 'confirmed two-factor status' { (Find-Id 'TwoFactorMessage').Current.Name -eq 'Off' } | Out-Null
    Wait-Id 'TwoFactorHint' | Out-Null
    Take 'settings-security'
}

function Take-Sharing {
    Show-SettingsSection 'Sharing'
    Wait-Name 'Team holidays, Shared with you · Read-only' | Out-Null
    Wait-Name 'Not shared (8)' $types::Button | Out-Null
    Take 'settings-sharing'
    Invoke-Element (Wait-Name 'People with access · Team holidays · Calendar' $types::Button)
    Wait-Name 'Shared with you · Read-only. Only its admins can change who has access.' | Out-Null
    Wait-Name 'Leave' $types::Button | Out-Null
    Take 'settings-sharing-one'
    Send '{ESC}'
    Wait-For 'collection closed' { -not (Find-Name 'Leave' $types::Button) } | Out-Null
    Invoke-Element (Wait-For 'Share ready' { $button = Find-Id 'ShareButton'; if ($button.Current.IsEnabled) { $button } })
    Wait-Id 'ShareRecipient' | Out-Null
    Wait-Name 'Notebooks · Personal Notes' $types::CheckBox | Out-Null
    Take 'settings-sharing-new'
    Send '{ESC}'
    Wait-For 'Share closed' { -not (Find-Id 'ShareRecipient') } | Out-Null
    Invoke-Element (Wait-Id 'ShowUnshared')
    Wait-Name 'Personal Notes, Only you' | Out-Null
    Take 'settings-sharing-all'
}

function Take-ImportGuide {
    Invoke-Element (Wait-Id 'ImportGuide')
    Wait-Id 'GuideFile' | Out-Null
    Take 'settings-import-guide'
    Invoke-Element (Wait-Id 'GuideFile')
    Wait-For 'calendar step ready' { (Find-Id 'ImportEvent').Current.IsEnabled } | Out-Null
    Take 'settings-import-guide-calendar'
    $view = (Wait-Id 'SettingsScroll').Current.BoundingRectangle
    $button = (Wait-Id 'ImportEvent').Current.BoundingRectangle
    Assert ($button.Width -gt 0 -and $button.Left -ge $view.Left -and $button.Right -le $view.Right -and
        $button.Top -ge $view.Top -and $button.Bottom -le $view.Bottom) 'guided file picker fits'
    Invoke-Element (Wait-Id 'GuideLater')
    Wait-Import
}

function Take-ManagedLists {
    $viewer = Wait-Id 'SettingsScroll'
    $scroll = Get-Pattern $viewer ([Windows.Automation.ScrollPattern]::Pattern)
    $view = $viewer.Current.BoundingRectangle
    $first = (Wait-Id 'ClearEvent0').Current.BoundingRectangle
    $range = $view.Height * (100 / $scroll.Current.VerticalViewSize - 1)
    if ($range -gt 0) {
        $percent = $scroll.Current.VerticalScrollPercent + 100 * ($first.Top - $view.Top - 125) / $range
        $scroll.SetScrollPercent(-1, [Math]::Min(100.0, [Math]::Max(0.0, $percent)))
    }
    Take 'settings-manage'
    $clear = (Wait-Id 'ClearEvent0').Current.BoundingRectangle
    $delete = (Wait-Id 'DeleteEvent0').Current.BoundingRectangle
    Assert ($clear.Top -ge $view.Top -and $clear.Bottom -le $view.Bottom -and $clear.Right -le $delete.Left -and
        $delete.Right -le $view.Right) 'management actions are visible and separated'
    Invoke-Element (Wait-Id 'ClearEvent0')
    Wait-Name 'Clear events?' | Out-Null
    Take 'settings-manage-confirm'
    Send '{ESC}'
    Wait-For 'review dismissed' { (Find-Id 'ImportContact').Current.IsEnabled } | Out-Null
    $scroll.SetScrollPercent(-1, 100)
    Take 'settings-import-files'
    $button = (Wait-Id 'ImportEvent').Current.BoundingRectangle
    Assert ($button.Width -gt 0 -and $button.Right -le $corner.Left + $width) 'file picker fits'
}

function Take-EndedNotice([string] $Account, [string] $Title) {
    Switch-Account $Account
    Wait-Event 'Stand-up' | Out-Null
    if ($width -eq 768 -and (Find-Name 'Collapse sidebar')) { Click-On 'Collapse sidebar' }
    Wait-Name "$Title Your data is safe and read-only." | Out-Null
    Wait-For 'read-only text and actions fit above the calendar' {
        $text = (Find-Id 'EndedText').Current.BoundingRectangle
        $plan = (Find-Id 'EndedPlan').Current.BoundingRectangle
        $export = (Find-Id 'EndedExport').Current.BoundingRectangle
        $today = (Find-Id 'TodayButton').Current.BoundingRectangle
        $text.Width -gt 0 -and $text.Height -gt 0 -and $text.Left -ge $corner.Left -and
            $text.Right -le $plan.Left -and $plan.Width -gt 0 -and $export.Width -gt 0 -and
            $plan.Right -le $export.Left -and $export.Right -le $corner.Left + $width -and
            [Math]::Max($text.Bottom, $export.Bottom) -lt $today.Top
    } | Out-Null
    Take "account-$Account"
    Invoke-Element (Wait-Id 'EndedPlan')
    Wait-Name $Title | Out-Null
    Wait-Name 'Your data is safe and read-only.' | Out-Null
    Wait-Id 'EndedCardExport' | Out-Null
    Wait-Id 'CheckUsage' | Out-Null
    Assert (-not (Find-Id 'EndedPlan')) 'no duplicate banner on Subscription'
    Take "settings-$Account"
    if ($width -eq 768) { Click-On 'Expand sidebar' }
}

function Take-Trial {
    Switch-Account 'trial'
    Wait-Event 'Stand-up' | Out-Null
    if ($width -eq 768 -and (Find-Name 'Collapse sidebar')) { Click-On 'Collapse sidebar' }
    $name = 'Free trial, 3 days left. Subscription details'
    Wait-For 'trial link fits above Settings' {
        $link = Find-Name $name $types::Button
        $box = $link.Current.BoundingRectangle
        $settings = (Find-Id 'SettingsItem').Current.BoundingRectangle
        $box.Height -ge 44 -and $box.Bottom -le $settings.Top -and $box.Left -eq $settings.Left -and
            $box.Width -eq $settings.Width -and $link.Current.HelpText -eq 'Free trial · 3 days left' -and
            (($width -eq 768 -and $box.Width -le 56) -or ($width -eq 1280 -and $box.Width -gt 200))
    } | Out-Null
    if ($width -eq 768) {
        Point-At $name $types::Button -Hover
        Take 'trial-status' -KeepsPointer
    } else {
        Take 'trial-status'
    }
    Click-On $name
    Wait-For 'live trial in Subscription' { (Find-Id 'TrialSummary').Current.Name -eq 'Free trial · 3 days left' } | Out-Null
    Wait-Name 'To manage billing, open Settings in the web app.' | Out-Null
    Take 'settings-trial'
    if ($width -eq 768) { Click-On 'Expand sidebar' }
}

function Take-Planning {
    Open-Preferences 'Experimental'
    Wait-For 'planning is available' { (Find-Id 'PlanningEnabled').Current.IsEnabled } | Out-Null
    (Wait-Id 'PlanningEnabled').SetFocus()
    Send ' '
    Wait-For 'planning defaults confirmed' { (Find-Id 'PlanLabel').Current.IsEnabled } | Out-Null
    (Wait-Id 'PlanLabel').SetFocus()
    Take 'experimental-planning-settings'
    Choose-Page 'Calendar'
    Wait-Id 'ShowPlanner' | Out-Null
    Take 'experimental-planning-closed'
    Invoke-Element (Wait-Id 'ShowPlanner')
    Wait-For 'tasks ready in the planning panel' { (Find-Name 'Place Send the offer' $types::Button).Current.IsEnabled } | Out-Null
    $panel = (Wait-Id 'PanelScroll').Current.BoundingRectangle
    Assert ([Math]::Abs($panel.Width / $scale - 287) -le 2 -and
        [Math]::Abs($panel.Right - $corner.Left - $width * $scale) -le 2) 'planning fits against the right edge'
    Take 'experimental-planning'
    Invoke-Element (Wait-Name 'Place Send the offer' $types::Button)
    Wait-Id 'PlanDate' | Out-Null
    Wait-For 'placement controls are inside the panel' {
        $add = (Find-Id 'PlanAdd').Current.BoundingRectangle
        $picker = (Find-Id 'PlaceCalendar').Current.BoundingRectangle
        $add.Width -gt 0 -and $add.Left -ge $panel.Left -and $add.Bottom -le $panel.Bottom -and $picker.Right -lt $panel.Right
    } | Out-Null
    Take 'experimental-planning-place'
    (Wait-Id 'PlanAdd').SetFocus()
    Send '{ESC}'
    Wait-For 'placement cancelled' { -not (Find-Id 'PlanAdd') } | Out-Null
    Invoke-Element (Wait-Name 'Place Send the offer' $types::Button)
    Wait-Id 'PlanAdd' | Out-Null
    $meeting = (Wait-Event 'Stand-up').Current.BoundingRectangle
    [Native]::Click($meeting.X + $meeting.Width / 2, $meeting.Y + 96)
    Wait-Name 'Event added. Task still open with the label “Scheduled”.' | Out-Null
    Wait-Event 'Send the offer' | Out-Null
    Wait-For 'slot placement finished' {
        (Find-Id 'ShowScheduled').Current.IsEnabled -and -not (Find-Name 'Place Send the offer')
    } | Out-Null
    Assert (-not (Find-Id 'TitleBox') -and @(Get-Events 'Send the offer').Count -eq 1) 'armed click placed one event'
    Wait-For 'event drawn at the clicked slot in Personal' {
        $placed = Get-Events 'Send the offer' | Select-Object -First 1
        if (!$placed -or $placed.Current.IsOffscreen) { return $false }
        $box = $placed.Current.BoundingRectangle
        $placed.Current.Name.EndsWith(', Personal') -and [Math]::Abs($box.Left - $meeting.Left) -lt 2 -and
            [Math]::Abs($box.Top - $meeting.Top - 96) -lt 2
    } | Out-Null
    Take 'experimental-planning-placed'
}

function Take-ContactFields {
    if ($width -eq 768 -and (Wait-Id 'CollapseButton').Current.Name -eq 'Collapse sidebar') {
        Click-On 'Collapse sidebar' $types::Button
    }
    Open-Section 'Contacts'
    Wait-Name 'Select a contact' | Out-Null
    Wait-Line 'Ada Lovelace' | Out-Null
    if ($width -eq 768) { Take 'contacts-list' }
    (Wait-Id 'FavoriteContacts').SetFocus()
    Send ' '
    Wait-NoLine 'Choir'
    Wait-Line 'Ada Lovelace' | Out-Null
    Wait-Name '8 contacts' | Out-Null
    Take 'contacts-favorites'
    (Wait-Id 'AllContacts').SetFocus()
    Send ' '
    Wait-Line 'Choir' | Out-Null
    Open-Line 'Ada Lovelace' 'DetailsButton'
    Wait-Name 'Cell: +49 30 23125 101' | Out-Null
    Wait-For 'split contacts list and detail' {
        $list = (Find-Name 'Contacts' $types::List).Current.BoundingRectangle
        $pane = (Find-Id 'EditorScroll').Current.BoundingRectangle
        $search = (Find-Id 'SearchBox').Current.BoundingRectangle
        [Math]::Abs($list.Top - $search.Top - 114 * $scale) -le 3 -and
            [Math]::Abs($pane.Left - $search.Left - 344 * $scale) -le 3 -and
            $list.Right -lt $pane.Left -and $pane.Width -ge 336 * $scale -and $pane.Right -le $search.Right + 3
    } | Out-Null
    Take 'contacts-detail'
    (Wait-Id 'DetailsButton').SetFocus()
    Send '{ENTER}'
    Wait-Id 'GivenBox' | Out-Null
    Take 'contacts-edit'
    Set-Text 'MiddleBox' 'Augusta'
    if ($width -eq 768) {
        Click-On 'Expand sidebar' $types::Button
        Wait-For 'single pane keeps the active draft' {
            -not (Find-Name 'Contacts' $types::List) -and (Get-Text 'MiddleBox') -eq 'Augusta'
        } | Out-Null
        Click-On 'Collapse sidebar' $types::Button
        Wait-Line 'Ada Lovelace' | Out-Null
        Assert ((Get-Text 'MiddleBox') -eq 'Augusta') 'restoring the split keeps the draft'
    }
    (Get-Pattern (Wait-Name 'PO box' $types::Edit) ([Windows.Automation.ValuePattern]::Pattern)).SetValue('412')
    (Get-Pattern (Wait-Name 'Address line 2' $types::Edit) ([Windows.Automation.ValuePattern]::Pattern)).SetValue('Building B')
    foreach ($value in 'Design; Research', 'Engines, East') {
        (Wait-Id 'AddDepartmentButton').SetFocus()
        Send '{ENTER}'
        Wait-For 'department focus' { $auto::FocusedElement.Current.Name -eq 'Department' } | Out-Null
        (Get-FocusedField).SetValue($value)
    }
    Take 'contacts-edit-structured'
    (Wait-Id 'DetailsButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Middle name: Augusta' | Out-Null
    Take 'contacts-detail-structured'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Line 'Ada Lovelace' | Out-Null

    Open-Line 'Choir' 'GivenBox'
    (Wait-Id 'MoreButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Nickname' $types::MenuItem | Out-Null
    Take 'contacts-more'
    Invoke-Element (Wait-Name 'Group member' $types::MenuItem)
    Wait-For 'member focus' { $auto::FocusedElement.Current.Name -eq 'Group member' -and
        $auto::FocusedElement.Current.ControlType -eq $types::Edit } | Out-Null
    (Get-FocusedField).SetValue('mailto:ada@example.org')
    (Wait-Id 'MoreButton').SetFocus()
    Send '{ENTER}'
    Invoke-Element (Wait-Name 'Website' $types::MenuItem)
    Wait-For 'website focus' { $auto::FocusedElement.Current.Name -eq 'Website' -and
        $auto::FocusedElement.Current.ControlType -eq $types::Edit } | Out-Null
    (Get-FocusedField).SetValue('https://example.org/choir')
    $websiteLabel = Get-Pattern (Wait-Name 'Website label' $types::ComboBox) ([Windows.Automation.ExpandCollapsePattern]::Pattern)
    $websiteLabel.Expand()
    (Get-Pattern (Wait-Name 'Work' $types::ListItem) ([Windows.Automation.SelectionItemPattern]::Pattern)).Select()
    $websiteLabel.Collapse()
    Wait-For 'website label' { (Get-Choice 'Website label') -eq 'Work' } | Out-Null
    (Wait-Id 'MoreButton').SetFocus()
    Take 'contacts-edit-more'
    (Wait-Id 'DetailsButton').SetFocus()
    Send '{ENTER}'
    Wait-Name 'Group member: mailto:ada@example.org' | Out-Null
    Wait-Name 'Website (Work): https://example.org/choir' | Out-Null
    Take 'contacts-detail-more'
    Send '{ESC}'
    Invoke-Element (Wait-Name 'Discard' $types::Button)
    Wait-Line 'Choir' | Out-Null
}

function Take-TaskMove {
    Open-Section 'Tasks'
    Open-Line 'Tax return' 'TitleBox'
    Wait-For 'task lists loaded' { (Find-Id 'CollectionBox').Current.IsEnabled } | Out-Null
    Wait-For 'task dialog is centered with the workspace disabled behind it' {
        $quick = Find-Id 'QuickTitle'
        $panel = (Find-Id 'EditorScroll').Current.BoundingRectangle
        $middle = $corner.Left + $width * $scale / 2
        [Math]::Abs($panel.Width / $scale - 510) -le 2 -and
            [Math]::Abs($panel.Left + $panel.Width / 2 - $middle) -le 2 -and
            $null -ne $quick -and !$quick.Current.IsEnabled
    } | Out-Null
    Wait-Id 'DueTimeBox' | Out-Null
    Take 'tasks-edit'
    Set-Text 'DueTimeBox' '4:30 PM'
    Wait-For 'the due time and reminder fit inside the task editor' {
        $panel = (Find-Id 'EditorScroll').Current.BoundingRectangle
        $time = (Find-Id 'DueTimeBox').Current.BoundingRectangle
        $reminder = (Find-Id 'TaskReminderBox').Current.BoundingRectangle
        $time.Width -ge 132 -and (Get-Text 'DueTimeBox') -eq '4:30 PM' -and
            $time.Right -le $panel.Right -and $reminder.Top -ge $time.Bottom -and
            $reminder.Height -gt 0 -and $reminder.Bottom -le $panel.Bottom -and $reminder.Right -le $panel.Right
    } | Out-Null
    Take 'tasks-edit-time'
    Set-Text 'DueTimeBox' ''
    Wait-For 'plain due date restored' { -not (Find-Id 'TaskReminderBox') } | Out-Null
    Select-TaskDestination 'Work'
    (Wait-Id 'CollectionBox').SetFocus()
    Wait-For 'task move hint fits in the editor' {
        $hint = (Find-Id 'TaskMoveHint').Current.BoundingRectangle
        $hint.Height -gt 0 -and $hint.Bottom -le $corner.Top + $strip + $height -and $hint.Right -le $corner.Left + $width
    } | Out-Null
    Take 'tasks-move'
    Select-Item 'CollectionBox' 'Personal'
    Wait-For 'ordinary save restored' { (Find-Id 'SaveButton').Current.Name -eq 'Save' } | Out-Null
    Send '{ESC}'
    Wait-Closed
}

function Take-FreePlan {
    Switch-Account 'free'
    Wait-Event 'Stand-up' | Out-Null
    if ($width -eq 768 -and (Find-Name 'Collapse sidebar')) { Click-On 'Collapse sidebar' }
    Open-Preferences 'Subscription'
    Wait-Name '82%' | Out-Null
    Wait-Id 'FreeNote0' | Out-Null
    Wait-For 'storage and choices fit the settings card' {
        $bar = (Find-Id 'FreeStorage').Current.BoundingRectangle
        $list = (Find-Id 'FreeEvent').Current.BoundingRectangle
        $note = (Find-Id 'FreeNote0').Current.BoundingRectangle
        $bar.Width -gt 0 -and $bar.Left -ge $corner.Left -and $bar.Right -le $corner.Left + $width -and
            $list.Width -gt 0 -and $list.Left -ge $bar.Left - 1 -and $list.Right -le $bar.Right + 1 -and
            $list.Top -gt $bar.Bottom -and $note.Top -gt $list.Bottom -and $note.Width -gt 0
    } | Out-Null
    Take 'settings-free'
    Show-SettingsSection 'Extras'
    Wait-Name 'The birthday calendar is available on Premium.' | Out-Null
    Assert (-not (Wait-Id 'BirthdaysCalendar').Current.IsEnabled) 'Free birthday setting is read-only'
    Take 'settings-birthdays-free'
    if ($width -eq 768) { Click-On 'Expand sidebar' }
}

function Take-FirstImport {
    Open-EmptyAccount
    if ($width -eq 768 -and (Find-Name 'Collapse sidebar')) { Click-On 'Collapse sidebar' }
    Take 'first-import-entry'
    (Wait-Id 'BringData').SetFocus()
    Send '{ENTER}'
    Wait-Id 'WelcomeFiles' | Out-Null
    Take 'first-import'
    Open-WelcomeFiles
    Take 'first-import-files'
    Invoke-Element (Wait-Id 'WelcomeLater')
    Wait-For 'back to the empty calendar' {
        -not (Find-Id 'WelcomeFiles') -and -not (Find-Id 'BringData') -and (Find-Id 'NewButton').Current.IsEnabled
    } | Out-Null
    Take 'first-import-before'
    if ($width -eq 768 -and (Find-Name 'Expand sidebar')) { Click-On 'Expand sidebar' }
}

function Take-Replica {
    Log-Out
    Invoke-Element (Wait-Id 'AdvancedSettings')
    Set-Text 'ServerField' 'https://sync.example.org'
    Send-Name 'replica'
    Wait-Event 'Stand-up' | Out-Null
    if ($width -eq 768 -and (Find-Name 'Collapse sidebar')) { Click-On 'Collapse sidebar' }
    $workshop = Wait-Name 'Workshop' $types::CheckBox
    $archive = Wait-Name 'Archive' $types::CheckBox
    Wait-Id "$($workshop.Current.AutomationId)Proposal1" | Out-Null
    Wait-Id "$($archive.Current.AutomationId)Proposal1" | Out-Null
    $keep = Wait-Id "$($workshop.Current.AutomationId)Proposal1Keep"
    $apply = Wait-Id "$($workshop.Current.AutomationId)Proposal1Apply"
    Wait-For 'both replica choices fit below the toolbar' {
        $left = $keep.Current.BoundingRectangle
        $right = $apply.Current.BoundingRectangle
        $lens = (Find-Id 'SearchButton').Current.BoundingRectangle
        $left.Width -gt 0 -and $right.Width -gt 0 -and $left.Right -le $right.Left -and
            $right.Right -le $archive.Current.BoundingRectangle.Left + 448 -and $left.Top -ge $lens.Bottom
    } | Out-Null
    Take 'calendar-replica'
    $apply.SetFocus()
    Send '{ENTER}'
    Wait-Name 'Apply my change?' | Out-Null
    Wait-Name 'Queue change' $types::Button | Out-Null
    Take 'calendar-replica-confirm'
    Send '{ESC}'
    Wait-For 'proposal review cancelled' { $apply.Current.HasKeyboardFocus } | Out-Null
    if ($width -eq 768 -and (Find-Name 'Expand sidebar')) { Click-On 'Expand sidebar' }
}

function Take-SignIn {
    Log-Out
    Wait-Id 'PasswordField' | Out-Null
    Take 'signin-form'
    Click-On 'Advanced Settings'
    Wait-For 'server address focus' { $auto::FocusedElement.Current.AutomationId -eq 'ServerField' } | Out-Null
    if ($width -eq 1280) { Take 'signin-server' }
    Invoke-Element (Wait-Id 'SignUpLink')
    Wait-Id 'SignupServer' | Out-Null
    foreach ($id in 'SignupServer', 'SignupEmail', 'ConfirmEmail') {
        Assert ((Get-Text $id) -eq '') 'blank registration form'
    }
    Assert (-not (Wait-Id 'CreateAccountButton').Current.IsEnabled) 'blank registration is disabled'
    Take 'signup-server'
    Invoke-Element (Wait-Id 'BackToLogin')
    Click-On 'Use SilentSuite instead'
    Wait-For 'hosted sign-in' { -not (Find-Id 'ServerField') } | Out-Null
    (Wait-Id 'PasswordField').SetFocus()
    Send 'Sample only'
    # Pointer activation avoids the keyboard tooltip over the recovery link.
    $eye = (Wait-Id 'RevealPassword').Current.BoundingRectangle
    [Native]::Click($eye.X + $eye.Width / 2, $eye.Y + $eye.Height / 2)
    Wait-Name 'Hide password' | Out-Null
    Take 'signin-reveal'
    Toggle-Element (Wait-Id 'RevealPassword')
    Wait-Name 'Show password' | Out-Null
    Send-Name 'connected'
    Wait-Event 'Stand-up' | Out-Null
    if ($width -eq 768 -and (Find-Name 'Collapse sidebar')) { Click-On 'Collapse sidebar' }
    $provider = Wait-Id 'ProviderCalendar0'
    Assert ($provider.Current.Name -eq 'Studio' -and $provider.Current.HelpText -eq 'Out of date · View only · Pending changes (2)') 'provider status ready'
    Take 'calendar-connected'
    Open-Event 'Studio visit'
    Wait-Name 'Connected event · View only' | Out-Null
    Take 'calendar-connected-event'
    Invoke-Element (Wait-Id 'CloseButton')
    Wait-Closed
    Open-Preferences 'Import'
    Wait-Name 'Studio' | Out-Null
    Wait-Id 'ManageConnections' | Out-Null
    Take 'settings-connected'
    if ($width -eq 768 -and (Find-Name 'Expand sidebar')) { Click-On 'Expand sidebar' }
}

($width, $height, $scale) = (1280, 800, 1)
foreach ($theme in 'light', 'dark') {
    Set-Theme $theme
    if ($theme -eq 'light') { Check 'month resize and keyboard overflow' { Test-MonthResize } }
    Check "pictures, $theme" {
        Wait-Name 'Week 52' | Out-Null
        Wait-Name 'December 21–27, 2026' | Out-Null
        Take-WeekAndPicker
        $stand = (Wait-Event 'Stand-up').Current.BoundingRectangle
        Assert ($stand.Height -ge 11 -and $stand.Height -le 14) 'fifteen minutes at 48 pixels per hour'
        $trip = (Wait-Event 'Lisbon').Current.BoundingRectangle
        Assert ($trip.Width -gt 1.9 * $stand.Width) 'one bar for both visible days'
        Point-At 'Today' $types::Button -Hover
        Take 'calendar-hover-button' -KeepsPointer
        Invoke-Element (Wait-Id 'PreviousButton')
        Wait-Name 'December 14–20, 2026' | Out-Null
        Wait-Event 'Late train' | Out-Null
        Take 'calendar-week-previous'
        Invoke-Element (Wait-Id 'TodayButton')
        Wait-Name 'Week 52' | Out-Null
        Send '^1'
        Take-Month
        Take-EventReminders
        Send '^3'
        Wait-For 'one card for Lisbon' {
            $cards = @(Get-Events 'Lisbon')
            $cards.Count -eq 1 -and $cards[0].Current.HelpText.Contains('Dec 18')
        } | Out-Null
        Take 'experimental-agenda'
        Send '^2'
        Wait-Name 'Week 52' | Out-Null
        Wait-Event 'Planning' | Out-Null
        # Let the week finish taking focus before entering the sync button.
        Start-Sleep -Milliseconds 500
        Point-At 'Sync now' -Hover
        Take 'shell-sync' -KeepsPointer
        foreach ($hint in ('theme', 'Toggle theme'), ('new-calendar', 'New calendar'), ('hide', 'Hide Personal'), ('actions', 'Open Personal actions'), ('month', 'Previous month')) {
            Point-At $hint[1] $types::Button -Hover
            Take "hint-$($hint[0])" -KeepsPointer
        }
        Point-At 'Contacts' $types::RadioButton -Hover
        Take 'shell-hover-navigation' -KeepsPointer
        foreach ($menu in ('calendar-menu-default', 'Personal'), ('calendar-menu', 'Work'), ('calendar-menu-shared', 'Team holidays')) {
            Click-On "Open $($menu[1]) actions"
            Wait-Name 'Change color' | Out-Null
            if ($menu[0] -eq 'calendar-menu-shared') {
                Wait-Name 'Only an admin of this shared calendar can delete it.' | Out-Null
                Assert (-not (Wait-Name 'Delete calendar' $types::MenuItem).Current.IsEnabled) 'shared calendar remains protected'
            }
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
            if ($page -eq 'Notes') { Wait-Line 'Lisbon in December' | Out-Null }
            if ($page -eq 'Tasks') { Wait-Line 'Tax return' | Out-Null }
            if ($page -eq 'Contacts') { Wait-Name 'Select a contact' | Out-Null }
            Take "$($page.ToLower())-list"
            if ($page -eq 'Tasks') {
                $task = (Wait-Line 'Tax return').Current.BoundingRectangle
                [Native]::Point($task.X + 80, $task.Y + 12)
                Take 'tasks-hover' -KeepsPointer
                [Native]::Click($task.X + 80, $task.Y + 16)
                Wait-Id 'RowDescription' | Out-Null
                Take-LabelColor
                Invoke-Element (Wait-Id 'RowPriority')
                Wait-Name 'High' $types::MenuItem | Out-Null
                Take 'tasks-priority'
                Invoke-Element (Wait-Name 'High' $types::MenuItem)
                Wait-For 'priority menu dismissed' { -not (Find-Name 'High' $types::MenuItem) } | Out-Null
                Invoke-Element (Wait-Id 'CloseButton')
                Wait-For 'task folded' { -not (Find-Id 'RowDescription') } | Out-Null
                Set-Text 'QuickTitle' 'Buy flowers'
                Click-On 'Due'
                Wait-Name 'Choose date…' $types::MenuItem | Out-Null
                Wait-For 'due menu aligned with the right edge of Due' {
                    $button = (Find-Id 'DueButton').Current.BoundingRectangle
                    $option = (Find-Name 'Tomorrow' $types::MenuItem).Current.BoundingRectangle
                    $option.Width -gt 0 -and [Math]::Abs($option.Right - $button.Right) -le 3
                } | Out-Null
                Take 'tasks-quick-add'
                Invoke-Element (Wait-Name 'Tomorrow' $types::MenuItem)
                Wait-Id 'RemoveDue' | Out-Null
                Take 'tasks-quick-add-due'
                Invoke-Element (Wait-Id 'RemoveDue')
                Set-Text 'QuickTitle' ''
                Send '^f'
                Send 'plan'
                Wait-NoLine 'Tax return'
                Wait-Line 'Prepare the planning' | Out-Null
                Take 'tasks-search'
                Send '^axyz'
                Wait-Name 'No tasks match your search' | Out-Null
                Take 'tasks-search-none'
                Send '^a{DEL}'
                Wait-Line 'Tax return' | Out-Null
            }
            if ($page -eq 'Notes') {
                Take-Notes
                Send '^f'
                Send 'plan'
                Wait-NoLine 'Empty page'
                Wait-Line 'Planning' | Out-Null
                Take 'notes-search'
                Send '^axyz'
                Wait-Name 'No matching notes' | Out-Null
                Take 'notes-search-none'
                Send '^a{DEL}'
                Wait-Line 'Lisbon in December' | Out-Null
            }
        }
        Click-On 'Admin' $types::RadioButton
        Wait-Name 'Server responded' | Out-Null
        Take 'admin-page'
        Click-On 'Settings' $types::RadioButton
        Take 'app-settings'
        Take 'settings-account'
        Show-SettingsSection 'Region'
        Wait-For 'region preferences ready' { (Find-Id 'timeFormat-12h').Current.IsEnabled } | Out-Null
        Take 'settings-region'
        Show-SettingsSection 'CalendarPreferences'
        Assert-CalendarFields
        Take 'settings-calendar'
        Show-SettingsSection 'Appearance'
        Wait-Id 'SnoozeDuration' | Out-Null
        Take 'settings-appearance'
        $contrast = (Wait-Id 'IncreaseContrast').Current.BoundingRectangle
        Assert ($contrast.Right -le $corner.Left + $width -and $contrast.Width -gt 0) 'contrast control fits the window'
        Show-SettingsSection 'Extras'
        Wait-Id 'ShowCompleted' | Out-Null
        Wait-Name 'Birthdays state is unavailable.' | Out-Null
        Take 'settings-extras'
        (Wait-Id 'RefreshBirthdays').SetFocus()
        Take 'settings-birthdays'
        Show-SettingsSection 'Export'
        Wait-For 'export available' { (Find-Id 'ExportAll').Current.IsEnabled } | Out-Null
        Take 'settings-export'
        # UI Automation includes a four-pixel focus margin on each side of the
        # ComboBox. The visible 320 px field starts at the same x as the button.
        $picker = (Wait-Id 'ExportEventList').Current.BoundingRectangle
        $download = (Wait-Id 'ExportEvent').Current.BoundingRectangle
        $margin = 4
        Assert ([Math]::Abs($picker.Width - 2 * $margin - 320) -lt 2 -and
            [Math]::Abs($picker.Left + $margin - $download.Left) -lt 2) "calendar export picker is left aligned ($picker vs $download)"
        Take-Sharing
        Take-Security
        foreach ($route in ('Import', 'import'),
                ('Mobileapp', 'mobile'), ('Desktopbridge', 'desktop'), ('Experimental', 'experimental'),
                ('Reportaproblem', 'report')) {
            Show-SettingsSection $route[0]
            if ($route[0] -eq 'Import') { Wait-Import }
            if ($route[0] -eq 'Experimental') { Wait-OfflineCopy $false }
            Take "settings-$($route[1])"
            if ($route[0] -eq 'Experimental') { Take-Holidays }
            if ($route[0] -eq 'Reportaproblem') { Take-ReportDetails }
            if ($route[0] -eq 'Import') {
                Take-ImportGuide
                Take-ManagedLists
            }
        }
        Click-On 'Calendar' $types::RadioButton
        Take-CalendarNames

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
        Take-SignIn
    }
    # Keep the new account independent of saved navigation and open editors.
    Check "first import at $width, $theme" { Take-FirstImport }
    Check "calendar replica at $width, $theme" { Take-Replica }
    Check "contact fields at $width, $theme" { Take-ContactFields }
    Check "task move at $width, $theme" { Take-TaskMove }
    Check "free plan at $width, $theme" { Take-FreePlan }
    Check "trial at $width, $theme" { Take-Trial }
    Check "ended trial at $width, $theme" { Take-EndedNotice 'trial-ended' 'Your free trial ended.' }
    Check "ended access at $width, $theme" { Take-EndedNotice 'access-ended' 'Your access ended.' }

    Check "experimental planning at $width, $theme" { Take-Planning }

    Check "calendar pointer interaction, $theme" {
        Wait-Name 'Week 52' | Out-Null
        Start-Sleep -Milliseconds 500
        $eventBox = (Wait-Event 'Stand-up').Current.BoundingRectangle
        $x = $eventBox.X + $eventBox.Width / 2
        $y = $eventBox.Y + 3
        [Native]::Point($x, $y)
        Take 'calendar-hover-event' -KeepsPointer
        [Native]::Drag($x, $y, 48)
        Assert ((Get-Text 'TitleBox') -eq 'Stand-up') 'the dragged recurring event in the editor'
        Send '{ESC}'
        Invoke-Element (Wait-Name 'Discard' $types::Button)
        Wait-Closed
        [Native]::Click($x, $y + 96)
        Assert ((Get-Text 'TitleBox') -eq '') 'a new event on free space'
        Send '{ESC}'
        Wait-Closed
    }

    $width = 768
    Check "narrow calendar, tasks, settings and sign-in, $theme" {
        # The harness maximizes before resizing. Match a fresh narrow web window.
        if (Find-Name 'Collapse sidebar') { Click-On 'Collapse sidebar' }
        Wait-Name 'Expand sidebar' | Out-Null
        Wait-Name 'Week 52' | Out-Null
        Take-WeekAndPicker
        Click-On 'Expand sidebar'
        Take-CalendarNames
        Click-On 'Collapse sidebar'
        Wait-Name 'Expand sidebar' | Out-Null
        $button = (Wait-Id 'NewButton').Current.BoundingRectangle
        Assert ($button.Right -le $corner.Left + $width -and $button.Width -gt 0) 'new event fits'
        Invoke-Element (Wait-Id 'NextButton')
        $crossYear = Wait-Name 'December 28, 2026 – January 3, 2027' $types::Button
        Wait-For 'space for the entire cross-year heading' {
            $box = $crossYear.Current.BoundingRectangle
            $box.Width -gt 350 -and $box.Right -le (Find-Id 'WeekNumber').Current.BoundingRectangle.Left
        } | Out-Null
        Take 'calendar-new-year'
        Invoke-Element (Wait-Id 'TodayButton')
        Wait-Name 'Week 52' | Out-Null
        Send '^1'
        Take-Month
        Take-EventReminders
        Click-On 'Tasks' $types::RadioButton
        Wait-Line 'Tax return' | Out-Null
        Take 'tasks-list'
        $task = (Wait-Line 'Tax return').Current.BoundingRectangle
        [Native]::Click($task.X + 80, $task.Y + 16)
        Wait-Id 'RowDescription' | Out-Null
        Take-LabelColor
        Invoke-Element (Wait-Id 'CloseButton')
        Wait-For 'task folded' { -not (Find-Id 'RowDescription') } | Out-Null
        $add = (Wait-Id 'AddButton').Current.BoundingRectangle
        Assert ($add.Width -gt 0 -and $add.Right -le $corner.Left + $width) 'quick add fits'
        Click-On 'Notes' $types::RadioButton
        Wait-Line 'Lisbon in December' | Out-Null
        Take 'notes-list'
        Take-Notes
        Click-On 'Settings' $types::RadioButton
        Wait-Id 'SettingsAccount' | Out-Null
        Assert (-not (Find-Id 'ProfileTitle')) 'narrow settings open on overview'
        Take 'app-settings'
        (Wait-Id 'SettingsAccount').SetFocus()
        Send '{ENTER}'
        Wait-Id 'ProfileTitle' | Out-Null
        Wait-For 'focus on settings back link' { $auto::FocusedElement.Current.Name -eq 'Back to Settings' } | Out-Null
        $back = (Wait-Name 'Back to Settings' $types::Button).Current.BoundingRectangle
        $contentTop = $corner.Top + $edge + $strip
        Assert ($back.Height -ge 44 -and [Math]::Abs($back.Top + $back.Height / 2 - $contentTop - 86) -le 2 -and
            [Math]::Abs($back.Left - $corner.Left - 72) -le 2) "narrow Settings back button keeps its position and hit target ($back)"
        Take 'settings-account'
        Send '{ENTER}'
        Wait-For 'focus returns to account' { $auto::FocusedElement.Current.AutomationId -eq 'SettingsAccount' } | Out-Null
        Show-SettingsSection 'CalendarPreferences'
        Assert-CalendarFields
        # The card starts at x=72 and ends at 752, with a 17 px inset and 4 px focus margins.
        $field = (Wait-Id 'defaultReminder').Current.BoundingRectangle
        Assert ([Math]::Abs($field.Left - $corner.Left - 85) -le 2 -and
            [Math]::Abs($field.Right - $corner.Left - 739) -le 2) "narrow Settings uses the full card width ($field)"
        Take 'settings-calendar'
        Show-SettingsSection 'Region'
        Wait-For 'region preferences ready' { (Find-Id 'timeFormat-12h').Current.IsEnabled } | Out-Null
        Take 'settings-region'
        Show-SettingsSection 'Appearance'
        Wait-Id 'SnoozeDuration' | Out-Null
        Take 'settings-appearance'
        Show-SettingsSection 'Experimental'
        Wait-OfflineCopy $false
        Take 'settings-experimental'
        Take-Holidays
        Take-Sharing
        Take-Security
        Show-SettingsSection 'Reportaproblem'
        Wait-Id 'ReportPreview' | Out-Null
        Take 'settings-report'
        Take-ReportDetails
        Show-SettingsSection 'Extras'
        Wait-Name 'Birthdays state is unavailable.' | Out-Null
        (Wait-Id 'RefreshBirthdays').SetFocus()
        Take 'settings-birthdays'
        Show-SettingsSection 'Import'
        Wait-Import
        Take 'settings-import'
        # Shrink the available slot after both actions have appeared.
        Click-On 'Expand sidebar'
        Wait-Name 'Collapse sidebar' | Out-Null
        # Measure the visible space beside the expanded sidebar from Back
        # to the window inset, independent of the scroll extent.
        $rightEdge = $corner.Left + $width * $scale
        Wait-For 'both import actions still fit after expanding the sidebar' {
            $guide = (Find-Id 'ImportGuide').Current.BoundingRectangle
            $resume = (Find-Id 'ResumeWelcome').Current.BoundingRectangle
            $back = (Find-Name 'Back to Settings' $types::Button).Current.BoundingRectangle
            $available = $rightEdge - $back.Left
            $back.Width -gt 0 -and $available -gt 0 -and $available -lt (600 * $scale) -and
                $guide.Width -gt 0 -and $resume.Width -gt 0 -and
                $guide.Left -ge ($back.Left - 1) -and $resume.Left -ge ($back.Left - 1) -and
                $guide.Right -le ($rightEdge - 15 * $scale) -and $resume.Right -le ($rightEdge - 15 * $scale) -and
                ($guide.Right -lt $resume.Left -or $guide.Bottom -lt $resume.Top)
        } | Out-Null
        Take 'settings-import-expanded'
        Click-On 'Collapse sidebar'
        Wait-Import
        Take-ImportGuide
        Take-ManagedLists
        Click-On 'Expand sidebar'
        Take-SignIn
    }
    # Keep the new account independent of saved navigation and open editors.
    Check "first import at $width, $theme" { Take-FirstImport }
    Check "calendar replica at $width, $theme" { Take-Replica }
    Check "contact fields at $width, $theme" { Take-ContactFields }
    Check "task move at $width, $theme" { Take-TaskMove }
    Check "free plan at $width, $theme" { Take-FreePlan }
    Check "trial at $width, $theme" { Take-Trial }
    Check "ended trial at $width, $theme" { Take-EndedNotice 'trial-ended' 'Your free trial ended.' }
    Check "ended access at $width, $theme" { Take-EndedNotice 'access-ended' 'Your access ended.' }
    $width = 1280
}

$answer = [Native]::Scale(150)
Start-Sleep -Seconds 3
($width, $height, $scale) = (1200, 620, 1.5)
Check "a picture at 150 % (Windows answered $answer)" { Take 'scale-150' }

if ($failed) { throw "$failed checks failed" }
