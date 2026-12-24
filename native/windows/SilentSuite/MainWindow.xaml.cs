// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainWindow : Window
{
    private static DateOnly Today => DateOnly.FromDateTime(DateTime.Today);

    // The made-up account. It uses no network and keeps nothing.
    private readonly CoreClient core = CoreClient.Fake(Today.ToCivil());
    private CalendarItem[] calendars = [];
    private DayEvents[] days = [];
    private DateOnly month;
    private int latestRequest;

    public MainWindow()
    {
        InitializeComponent();
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(AppTitleBar);
        AppWindow.SetIcon(Path.Combine(AppContext.BaseDirectory, "Assets", "SilentSuite.ico"));

        core.SetListener(new UiListener(DispatcherQueue, OnCoreChanged));
        Closed += (_, _) =>
        {
            core.ClearListener();
            core.Dispose();
        };
        LoadCalendars();
        GoTo(Today);
    }

    private void OnCoreChanged(CoreChange change)
    {
        if (change == CoreChange.Calendars) LoadCalendars();
        if (change == CoreChange.Events) LoadDays();
    }

    private async void LoadCalendars()
    {
        var hidden = calendars.Where(c => !c.IsShown).Select(c => c.Id).ToHashSet();
        calendars = [.. (await core.Calendars()).Select(
            c => new CalendarItem(c.Id, c.Name, CalendarColor.Brush(c.Color), !hidden.Contains(c.Id)))];
        CalendarList.ItemsSource = calendars;
        ShowMonth();
    }

    private async void LoadDays()
    {
        var request = ++latestRequest;
        var answer = await core.Days(
            MonthView.FirstDay(month).ToCivil(), MonthView.DayCount, SilentsuiteCoreMethods.DeviceZone());
        // The user may have gone on to another month meanwhile.
        if (request != latestRequest) return;
        days = answer;
        ShowMonth();
    }

    private void GoTo(DateOnly day)
    {
        month = new DateOnly(day.Year, day.Month, 1);
        MonthTitle.Text = month.ToString("Y", CultureInfo.CurrentCulture);
        LoadDays();
    }

    private void ShowMonth()
    {
        if (days.Length > 0)
        {
            Month.Show(month, days, calendars.Where(c => c.IsShown).ToDictionary(c => c.Id, c => c.Brush));
        }
    }

    private void OnPrevious(object sender, RoutedEventArgs e) => GoTo(month.AddMonths(-1));

    private void OnNext(object sender, RoutedEventArgs e) => GoTo(month.AddMonths(1));

    private void OnToday(object sender, RoutedEventArgs e) => GoTo(Today);

    private void OnCalendarToggled(object sender, RoutedEventArgs e)
    {
        var box = (CheckBox)sender;
        // The first Checked event comes from the binding, not from the user.
        if (box.DataContext is not CalendarItem item || item.IsShown == (box.IsChecked == true)) return;
        item.IsShown = box.IsChecked == true;
        ShowMonth();
    }
}

internal sealed partial class CalendarItem(string id, string name, SolidColorBrush brush, bool isShown)
{
    public string Id => id;
    public string Name => name;
    public SolidColorBrush Brush => brush;
    public bool IsShown { get; set; } = isShown;
}

// The core calls this on a thread of its own.
internal sealed class UiListener(DispatcherQueue queue, Action<CoreChange> changed) : ChangeListener
{
    public void Changed(CoreChange change) => queue.TryEnqueue(() => changed(change));
}
