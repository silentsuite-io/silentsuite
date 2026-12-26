// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Shapes;
using Windows.System;

namespace SilentSuite;

// The month in the sidebar, with a dot for each color of the events of a day. A day in it opens the
// calendar there.
public sealed partial class SmallCalendar : UserControl
{
    private const int DayCount = MonthView.DayCount;

    private const int MostDots = 4;

    private readonly TextBlock[] weekdays = new TextBlock[7];
    private readonly Day[] days = new Day[DayCount];
    private DateOnly first;
    private DateOnly selected;

    public SmallCalendar()
    {
        InitializeComponent();
        for (var i = 0; i < 7; i++)
        {
            Weekdays.ColumnDefinitions.Add(new ColumnDefinition());
            Days.ColumnDefinitions.Add(new ColumnDefinition());
            weekdays[i] = new TextBlock { Style = StyleFor("WeekdayStyle") };
            Grid.SetColumn(weekdays[i], i);
            Weekdays.Children.Add(weekdays[i]);
        }
        for (var i = 0; i < DayCount; i++)
        {
            if (i % 7 == 0) Days.RowDefinitions.Add(new RowDefinition { Height = new GridLength(28) });
            var (at, day) = (i, new Day());
            day.Button.Click += (_, _) => DayPicked?.Invoke(first.AddDays(at));
            Grid.SetColumn(day.Button, i % 7);
            Grid.SetRow(day.Button, i / 7);
            Days.Children.Add(day.Button);
            days[i] = day;
        }
    }

    internal event Action<DateOnly>? DayPicked;

    // To the month before or after.
    internal event Action<int>? Stepped;

    // `firstDay` is the first of the days shown. `brushes` gives the colors of a day.
    internal void Show(DateOnly firstDay, DateOnly selectedDay, Func<DateOnly, Brush[]> brushes)
    {
        var culture = CultureInfo.CurrentCulture;
        var hasMoved = selected != selectedDay || first != firstDay;
        (first, selected) = (firstDay, selectedDay);
        Month.Text = selected.ToString("MMMM yyyy", culture);
        for (var i = 0; i < 7; i++) weekdays[i].Text = TwoLetters(first.AddDays(i));
        for (var i = 0; i < DayCount; i++)
        {
            var date = first.AddDays(i);
            var day = days[i];
            var style = StyleFor(date == Dates.Today ? "TodayStyle" : date == selected ? "SelectedStyle"
                : date.Month == selected.Month ? "DayStyle" : "OtherMonthStyle");
            if (day.Button.Style != style) day.Button.Style = style;
            day.Number.Text = date.Day.ToString(culture);
            AutomationProperties.SetName(day.Button, date.ToString("D", culture));
            day.Dots.Children.Clear();
            foreach (var brush in brushes(date).Take(MostDots))
            {
                day.Dots.Children.Add(new Ellipse { Fill = brush, Width = 4, Height = 4 });
            }
            if (hasMoved && date == selected) LeaveOneStop(i);
        }
    }

    // "Mo". Windows has only one letter for some languages.
    private static string TwoLetters(DateOnly day)
    {
        var name = new StringInfo(CultureInfo.CurrentCulture.DateTimeFormat.GetAbbreviatedDayName(day.DayOfWeek));
        return name.LengthInTextElements > 2 ? name.SubstringByTextElements(0, 2) : name.String;
    }

    // Tab stops at one day, and the arrows go to the others.
    private void LeaveOneStop(int stop)
    {
        var hasFocus = days.Any(day => day.Button.FocusState != FocusState.Unfocused);
        // Move before retiring the old stop so WinUI cannot send focus out of the grid.
        days[stop].Button.IsTabStop = true;
        if (hasFocus) days[stop].Button.Focus(FocusState.Keyboard);
        for (var i = 0; i < DayCount; i++)
        {
            if (i != stop) days[i].Button.IsTabStop = false;
        }
    }

    private void OnKey(object sender, KeyRoutedEventArgs e)
    {
        var step = e.Key switch
        {
            VirtualKey.Left => -1,
            VirtualKey.Right => 1,
            VirtualKey.Up => -7,
            VirtualKey.Down => 7,
            _ => 0,
        };
        var now = Array.FindIndex(days, day => day.Button.FocusState != FocusState.Unfocused);
        if (step == 0 || now < 0) return;
        e.Handled = true;
        if (now + step is >= 0 and < DayCount) LeaveOneStop(now + step);
    }

    private void OnPrevious(object sender, RoutedEventArgs e) => Stepped?.Invoke(-1);

    private void OnNext(object sender, RoutedEventArgs e) => Stepped?.Invoke(1);

    private Style StyleFor(string key) => (Style)Resources[key];

    private sealed class Day
    {
        public Day()
        {
            var both = new Grid { Height = 28 };
            both.Children.Add(Number);
            both.Children.Add(Dots);
            Button = new Button { Content = both };
        }

        public Button Button { get; }

        public TextBlock Number { get; } = new()
        {
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
        };

        public StackPanel Dots { get; } = new()
        {
            HorizontalAlignment = HorizontalAlignment.Center,
            Margin = new Thickness(0, 0, 0, 2),
            Orientation = Orientation.Horizontal,
            Spacing = 2,
            VerticalAlignment = VerticalAlignment.Bottom,
        };
    }
}
