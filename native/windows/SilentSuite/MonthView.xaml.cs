// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MonthView : UserControl
{
    public const int DayCount = Weeks * 7;

    private const int Weeks = 6;
    private const double WeekdayHeight = 24;
    private const double DayHeaderHeight = 34; // Padding, top line and day number.
    private const double EventHeight = 22; // Event height and spacing.

    private DateOnly month;
    private DayEvents[] days = [];
    private Dictionary<string, SolidColorBrush> brushes = [];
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

    public static DateOnly FirstDay(DateOnly month)
    {
        var firstOfWeek = CultureInfo.CurrentCulture.DateTimeFormat.FirstDayOfWeek;
        return month.AddDays(-(((int)month.DayOfWeek - (int)firstOfWeek + 7) % 7));
    }

    // `newDays` starts on FirstDay(newMonth). Only events of the calendars in `newBrushes` show.
    internal void Show(DateOnly newMonth, DayEvents[] newDays, Dictionary<string, SolidColorBrush> newBrushes)
    {
        month = newMonth;
        days = newDays;
        brushes = newBrushes;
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
        if (days.Length == 0) return;
        var format = CultureInfo.CurrentCulture.DateTimeFormat;
        var today = DateOnly.FromDateTime(DateTime.Today);

        for (var i = 0; i < 7; i++)
        {
            var weekday = days[i].Date.ToDate().DayOfWeek;
            Place(Text(format.GetAbbreviatedDayName(weekday), "WeekdayStyle"), 0, i);
        }
        for (var i = 0; i < days.Length; i++)
        {
            Place(Day(days[i], today), 1 + i / 7, i % 7);
        }
    }

    private Border Day(DayEvents events, DateOnly today)
    {
        var day = events.Date.ToDate();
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

        var onDay = events.Occurrences.Where(o => brushes.ContainsKey(o.CalendarId)).ToArray();
        // Keep the last line for the count when they do not all fit.
        var visible = onDay.Length <= linesPerDay ? onDay.Length : Math.Max(0, linesPerDay - 1);
        foreach (var item in onDay.Take(visible))
        {
            // The time is that of the start, so later days of the same event leave it out.
            var label = item.Span is EventSpan.Timed timed && timed.Start.Date == events.Date
                ? $"{timed.Start.ToTime().ToString("t", CultureInfo.CurrentCulture)} {item.Title}"
                : item.Title;
            var text = Text(label, "EventTextStyle");
            ToolTipService.SetToolTip(text, label);
            lines.Children.Add(new Border
            {
                Style = StyleFor("EventStyle"),
                BorderBrush = brushes[item.CalendarId],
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
