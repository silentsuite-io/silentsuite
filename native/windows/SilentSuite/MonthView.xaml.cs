// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace SilentSuite;

// `End` is exclusive.
internal sealed record MonthEvent(
    string Title, DateTime Start, DateTime End, bool AllDay, SolidColorBrush Brush);

public sealed partial class MonthView : UserControl
{
    private const int Weeks = 6;
    private const double WeekdayHeight = 24;
    private const double DayHeaderHeight = 34; // Padding, top line and day number.
    private const double EventHeight = 22; // Event height and spacing.

    private DateOnly month;
    private MonthEvent[] events = [];
    private int linesPerDay;

    public MonthView()
    {
        InitializeComponent();
        for (var i = 0; i < 7; i++)
        {
            Days.ColumnDefinitions.Add(new ColumnDefinition());
        }
        Days.RowDefinitions.Add(new RowDefinition { Height = new GridLength(WeekdayHeight) });
        for (var i = 0; i < Weeks; i++)
        {
            Days.RowDefinitions.Add(new RowDefinition());
        }
    }

    internal void Show(DateOnly newMonth, MonthEvent[] newEvents)
    {
        month = newMonth;
        events = newEvents;
        Render();
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs e)
    {
        var dayHeight = (e.NewSize.Height - WeekdayHeight) / Weeks;
        var lines = Math.Max(0, (int)((dayHeight - DayHeaderHeight) / EventHeight));
        if (lines == linesPerDay) return;
        linesPerDay = lines;
        Render();
    }

    private void Render()
    {
        Days.Children.Clear();
        var format = CultureInfo.CurrentCulture.DateTimeFormat;
        var offset = ((int)month.DayOfWeek - (int)format.FirstDayOfWeek + 7) % 7;
        var first = month.AddDays(-offset);
        var today = DateOnly.FromDateTime(DateTime.Today);

        for (var i = 0; i < 7; i++)
        {
            Place(Text(format.GetAbbreviatedDayName(first.AddDays(i).DayOfWeek), "WeekdayStyle"), 0, i);
        }
        for (var i = 0; i < Weeks * 7; i++)
        {
            Place(Day(first.AddDays(i), today), 1 + i / 7, i % 7);
        }
    }

    private Border Day(DateOnly day, DateOnly today)
    {
        var numberStyle = day == today ? "TodayNumberStyle"
            : day.Month == month.Month ? "DayNumberStyle" : "OtherMonthStyle";
        var number = Text(day.Day.ToString(CultureInfo.CurrentCulture), numberStyle);
        AutomationProperties.SetName(number, day.ToString("D", CultureInfo.CurrentCulture));

        var lines = new StackPanel { Spacing = 2 };
        lines.Children.Add(new Border
        {
            Style = StyleFor(day == today ? "TodayStyle" : "NumberStyle"),
            Child = number,
        });

        var start = day.ToDateTime(TimeOnly.MinValue);
        var onDay = events
            .Where(e => e.Start < start.AddDays(1) && (e.End > start || e.Start >= start))
            .OrderByDescending(e => e.AllDay).ThenBy(e => e.Start).ToArray();
        // Keep the last line for the count when they do not all fit.
        var visible = onDay.Length <= linesPerDay ? onDay.Length : Math.Max(0, linesPerDay - 1);
        foreach (var item in onDay.Take(visible))
        {
            var label = item.AllDay || item.Start < start
                ? item.Title
                : $"{item.Start.ToString("t", CultureInfo.CurrentCulture)} {item.Title}";
            var text = Text(label, "EventTextStyle");
            ToolTipService.SetToolTip(text, label);
            lines.Children.Add(new Border
            {
                Style = StyleFor("EventStyle"),
                BorderBrush = item.Brush,
                Child = text,
            });
        }
        if (visible < onDay.Length && linesPerDay > 0)
        {
            lines.Children.Add(Text($"+{onDay.Length - visible}", "EventTextStyle"));
        }
        return new Border { Style = StyleFor("DayStyle"), Child = lines };
    }

    private void Place(FrameworkElement element, int row, int column)
    {
        Grid.SetRow(element, row);
        Grid.SetColumn(element, column);
        Days.Children.Add(element);
    }

    private TextBlock Text(string text, string style) => new() { Text = text, Style = StyleFor(style) };

    private Style StyleFor(string key) => (Style)Resources[key];
}
