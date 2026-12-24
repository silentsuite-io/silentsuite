// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace SilentSuite;

public sealed partial class MainWindow : Window
{
    private readonly List<CalendarItem> calendars;
    private DateOnly month;

    public MainWindow()
    {
        InitializeComponent();
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(AppTitleBar);
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "SilentSuite.ico"));

        calendars = [.. SampleData.Calendars.Select(
            c => new CalendarItem(c.Id, c.Name, CalendarColor.Brush(c.Color)))];
        CalendarList.ItemsSource = calendars;
        GoTo(DateOnly.FromDateTime(DateTime.Today));
    }

    private void OnPrevious(object sender, RoutedEventArgs e) => GoTo(month.AddMonths(-1));

    private void OnNext(object sender, RoutedEventArgs e) => GoTo(month.AddMonths(1));

    private void OnToday(object sender, RoutedEventArgs e) =>
        GoTo(DateOnly.FromDateTime(DateTime.Today));

    private void OnCalendarToggled(object sender, RoutedEventArgs e)
    {
        var box = (CheckBox)sender;
        // The first Checked event comes from the binding, not from the user.
        if (box.DataContext is not CalendarItem item || item.IsShown == (box.IsChecked == true)) return;
        item.IsShown = box.IsChecked == true;
        ShowMonth();
    }

    private void GoTo(DateOnly day)
    {
        month = new DateOnly(day.Year, day.Month, 1);
        MonthTitle.Text = month.ToString("Y", CultureInfo.CurrentCulture);
        ShowMonth();
    }

    private void ShowMonth()
    {
        var shown = calendars.Where(c => c.IsShown).ToDictionary(c => c.Id, c => c.Brush);
        Month.Show(month, [.. SampleData.EventsIn(month)
            .Where(e => shown.ContainsKey(e.CalendarId))
            .Select(e => new MonthEvent(e.Title, e.Start, e.End, e.AllDay, shown[e.CalendarId]))]);
    }
}

internal sealed partial class CalendarItem(string id, string name, SolidColorBrush brush)
{
    public string Id => id;
    public string Name => name;
    public SolidColorBrush Brush => brush;
    public bool IsShown { get; set; } = true;
}
