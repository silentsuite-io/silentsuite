// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

// A day that can be left out. A time from another app stays as long as the day does.
public sealed partial class DayField : UserControl
{
    private TaskDate? original;
    private DateOnly? shown;
    private bool isClearing;

    public DayField() => InitializeComponent();

    internal TaskDate? Value => Picker.Date is not { } picked ? null
        : IsOriginalDay ? original : new TaskDate.Day(MomentField.FromPicker(picked).ToCivil());

    private DateOnly? Day => Picker.Date is { } picked ? MomentField.FromPicker(picked) : null;
    private bool IsOriginalDay => shown is not null && Day == shown;

    internal void Fill(string header, TaskDate? date)
    {
        original = date;
        Picker.Header = header;
        AutomationProperties.SetName(ClearButton, $"Remove {header.ToLowerInvariant()}");
        Picker.Date = date switch
        {
            TaskDate.Day day => MomentField.ToPicker(day.On.ToDate()),
            TaskDate.Timed timed => MomentField.ToPicker(timed.At.Date.ToDate()),
            _ => null,
        };
        shown = Day;
        if (date is TaskDate.Timed at)
        {
            var zone = at.Zone is null || at.Zone == SilentsuiteCoreMethods.DeviceZone() ? "" : $" ({at.Zone})";
            TimeText.Text = Dates.Time(at.At) + zone;
        }
        Picker.DateChanged += (_, change) =>
        {
            // Choosing the chosen day again clears the picker. Only the button is meant to do that.
            if (change.NewDate is null && !isClearing) Picker.Date = change.OldDate;
            Show();
        };
        Show();
    }

    private void Show()
    {
        TimeText.Visibility = original is TaskDate.Timed && IsOriginalDay ? Visibility.Visible : Visibility.Collapsed;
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
