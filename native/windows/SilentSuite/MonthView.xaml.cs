// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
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
    private EventButtons? buttons;
    private int linesPerDay;

    // Asks for a new event on this day.
    internal event Action<DateOnly>? NewRequested;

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

    // `newDays` starts with the week that holds the first of `newMonth`.
    internal void Show(DateOnly newMonth, DayEvents[] newDays, EventButtons newButtons)
    {
        month = newMonth;
        days = newDays;
        buttons = newButtons;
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
        if (buttons is null) return;
        var format = CultureInfo.CurrentCulture.DateTimeFormat;

        for (var i = 0; i < 7; i++)
        {
            var weekday = days[i].Date.ToDate().DayOfWeek;
            Place(Text(format.GetAbbreviatedDayName(weekday), "WeekdayStyle"), 0, i);
        }
        for (var i = 0; i < days.Length; i++)
        {
            Place(Day(days[i], buttons), 1 + i / 7, i % 7);
        }
    }

    private Border Day(DayEvents events, EventButtons buttons)
    {
        var day = events.Date.ToDate();
        var numberStyle = day == Dates.Today ? "TodayNumberStyle"
            : day.Month == month.Month ? "DayNumberStyle" : "OtherMonthStyle";
        var number = Text(day.Day.ToString(CultureInfo.CurrentCulture), numberStyle);
        AutomationProperties.SetName(number, day.ToString("D", CultureInfo.CurrentCulture));

        var lines = new StackPanel { Spacing = 2 };
        lines.Children.Add(new Border
        {
            Style = StyleFor(day == Dates.Today ? "TodayStyle" : "NumberStyle"),
            Child = number,
        });

        var onDay = buttons.On(events);
        // Keep the last line for the count when they do not all fit.
        var visible = onDay.Length <= linesPerDay ? onDay.Length : Math.Max(0, linesPerDay - 1);
        foreach (var item in onDay.Take(visible)) lines.Children.Add(Line(item, events.Date, buttons));
        if (visible < onDay.Length && linesPerDay > 0)
        {
            lines.Children.Add(More([.. onDay.Skip(visible)], events.Date, buttons));
        }

        var cell = new Border { Style = StyleFor("DayStyle"), Child = lines };
        cell.DoubleTapped += (_, e) =>
        {
            if (e.OriginalSource is Border source && source == cell) NewRequested?.Invoke(day);
        };
        return cell;
    }

    private Button Line(Occurrence item, CivilDate day, EventButtons buttons)
    {
        var start = EventButtons.StartOn(item, day);
        var title = EventButtons.TitleOf(item);
        var button = buttons.Create(
            item, day, Text(start is null ? title : $"{start} {title}", "EventTextStyle"));
        button.Height = EventHeight - 2;
        return button;
    }

    private Button More(Occurrence[] hidden, CivilDate day, EventButtons buttons)
    {
        var list = new StackPanel { Spacing = 2, Width = 240 };
        var flyout = new Flyout { Content = list };
        // Filled when it opens: most days are never opened.
        flyout.Opening += (_, _) =>
        {
            list.Children.Clear();
            foreach (var item in hidden)
            {
                var line = Line(item, day, buttons);
                line.Height = 32;
                line.Click += (_, _) => flyout.Hide();
                list.Children.Add(line);
            }
        };
        var more = new Button
        {
            Content = Text($"+{hidden.Length}", "EventTextStyle"),
            Flyout = flyout,
            Height = EventHeight - 2,
            Padding = new Thickness(6, 0, 6, 0),
            Style = (Style)Application.Current.Resources["SubtleButtonStyle"],
        };
        AutomationProperties.SetName(more, $"{hidden.Length} more");
        return more;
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
