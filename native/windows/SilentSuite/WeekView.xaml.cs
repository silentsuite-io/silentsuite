// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class WeekView : UserControl
{
    private const double HourHeight = 48;
    private const int ShortestMinutes = 25; // What a shorter event is drawn as, to fit its title.

    private bool scrolled;

    // Asks for a new event at this time.
    internal event Action<DateTime>? NewRequested;

    public WeekView()
    {
        InitializeComponent();
        foreach (var grid in new[] { Top, Hours })
        {
            grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(64) });
            for (var i = 0; i < 7; i++) grid.ColumnDefinitions.Add(new ColumnDefinition());
        }
        Top.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        Top.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        for (var i = 0; i < 24; i++)
        {
            Hours.RowDefinitions.Add(new RowDefinition { Height = new GridLength(HourHeight) });
        }
    }

    internal void Show(DayEvents[] days, EventButtons buttons)
    {
        Top.Children.Clear();
        Hours.Children.Clear();
        for (var hour = 0; hour < 24; hour++)
        {
            var line = new Border { Style = StyleFor("LineStyle") };
            Grid.SetColumnSpan(line, 8);
            Place(Hours, line, hour, 0);
            var label = new TimeOnly(hour, 0).ToString("t", CultureInfo.CurrentCulture);
            Place(Hours, Text(label, "HourStyle"), hour, 0);
        }
        for (var i = 0; i < days.Length; i++) ShowDay(days[i], i + 1, buttons);
    }

    private void ShowDay(DayEvents events, int column, EventButtons buttons)
    {
        var day = events.Date.ToDate();
        var header = Text(
            day.ToString("ddd d", CultureInfo.CurrentCulture),
            day == Dates.Today ? "TodayStyle" : "HeaderStyle");
        Place(Top, header, 0, column);

        var onDay = buttons.On(events);
        var allDay = new StackPanel { Spacing = 2, Margin = new Thickness(2, 0, 2, 4) };
        foreach (var item in onDay.Where(o => o.Span is EventSpan.AllDay))
        {
            var button = buttons.Create(item, events.Date, EventText(item));
            button.Height = 20;
            allDay.Children.Add(button);
        }
        Place(Top, allDay, 1, column);

        var area = new Grid { Style = StyleFor("DayStyle") };
        area.DoubleTapped += (_, e) =>
        {
            if (e.OriginalSource is not Grid source || source != area) return;
            NewRequested?.Invoke(day.ToDateTime(new TimeOnly((int)(e.GetPosition(area).Y / HourHeight) % 24, 0)));
        };
        Grid.SetRowSpan(area, 24);
        Place(Hours, area, 0, column);

        var timed = onDay.Where(o => o.Span is EventSpan.Timed)
            .Select(o => (Item: o, Minutes: MinutesOn((EventSpan.Timed)o.Span, events.Date)))
            .OrderBy(e => e.Minutes.Start).ToArray();
        var places = DayLayout.Arrange([.. timed.Select(e => e.Minutes)]);
        for (var i = 0; i < timed.Length; i++)
        {
            var (start, end) = timed[i].Minutes;
            var button = buttons.Create(timed[i].Item, events.Date, EventText(timed[i].Item));
            button.VerticalAlignment = VerticalAlignment.Stretch;
            button.Margin = new Thickness(1);
            var lanes = new Grid
            {
                Height = (end - start) * HourHeight / 60,
                Margin = new Thickness(1, start * HourHeight / 60, 1, 0),
                VerticalAlignment = VerticalAlignment.Top,
            };
            for (var lane = 0; lane < places[i].Lanes; lane++)
            {
                lanes.ColumnDefinitions.Add(new ColumnDefinition());
            }
            Place(lanes, button, 0, places[i].Lane);
            area.Children.Add(lanes);
        }
    }

    private static (int Start, int End) MinutesOn(EventSpan.Timed span, CivilDate day)
    {
        const int dayEnd = 24 * 60;
        var start = span.Start.Date == day ? span.Start.Hour * 60 + span.Start.Minute : 0;
        var end = span.End.Date == day ? span.End.Hour * 60 + span.End.Minute : dayEnd;
        start = Math.Min(start, dayEnd - ShortestMinutes);
        return (start, Math.Max(end, start + ShortestMinutes));
    }

    // Opens at the morning instead of midnight. Later the user's own position stays.
    private void OnScrollerSizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (!scrolled && e.NewSize.Height > 0) scrolled = Scroller.ChangeView(null, 7 * HourHeight, null, true);
    }

    private TextBlock EventText(Occurrence item) => Text(EventButtons.TitleOf(item), "EventTextStyle");

    private static void Place(Grid grid, FrameworkElement element, int row, int column)
    {
        Grid.SetRow(element, row);
        Grid.SetColumn(element, column);
        grid.Children.Add(element);
    }

    private TextBlock Text(string text, string style) => new() { Text = text, Style = StyleFor(style) };

    private Style StyleFor(string key) => (Style)Resources[key];
}
