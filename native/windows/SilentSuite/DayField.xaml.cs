// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

// A day that can be left out. Changing the day keeps an imported time and zone.
public sealed partial class DayField : UserControl
{
    private TaskDate? original;
    private DateOnly? shown;
    private bool isClearing;
    internal event Action? Changed;

    public DayField() => InitializeComponent();

    private DateOnly? Day => Picker.Date is { } picked ? MomentField.FromPicker(picked) : null;

    internal TaskDate? Value => Day is not { } day ? null
        : day == shown ? original : Dates.TaskOnDay(original, day.ToCivil());

    internal void Fill(string header, TaskDate? date, bool showTime = true)
    {
        original = date;
        DayLabel.Text = header;
        AutomationProperties.SetName(Picker, header);
        AutomationProperties.SetName(ClearButton, $"Remove {header.ToLowerInvariant()}");
        Picker.Date = date switch
        {
            TaskDate.Day day => MomentField.ToPicker(day.On.ToDate()),
            TaskDate.Timed timed => MomentField.ToPicker(timed.At.Date.ToDate()),
            _ => null,
        };
        shown = Day;
        if (showTime && date is TaskDate.Timed at)
        {
            var zone = at.Zone is null || at.Zone == Dates.Zone ? "" : $" ({at.Zone})";
            TimeText.Text = Dates.Time(at.At) + zone;
        }
        Picker.DateChanged += (_, change) =>
        {
            // Choosing the chosen day again clears the picker. Only the button is meant to do that.
            if (change.NewDate is null && !isClearing) Picker.Date = change.OldDate;
            Show();
            Changed?.Invoke();
        };
        Show();
    }

    private void Show()
    {
        TimeText.Visibility = !string.IsNullOrEmpty(TimeText.Text) && Picker.Date is not null ? Visibility.Visible : Visibility.Collapsed;
        ClearButton.Visibility = Picker.Date is not null && IsEnabled ? Visibility.Visible : Visibility.Collapsed;
    }

    private void OnClear(object sender, RoutedEventArgs e)
    {
        isClearing = true;
        Picker.Date = null;
        isClearing = false;
        Picker.Focus(FocusState.Programmatic);
    }
}
