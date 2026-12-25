// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Shapes;
using SilentSuite.Core;

namespace SilentSuite;

// Makes the button that stands for an event in every view.
internal sealed class EventButtons(
    IReadOnlyDictionary<string, CalendarItem> shown, Action<Occurrence> open, object? focused)
{
    public Occurrence[] On(DayEvents day) =>
        [.. day.Occurrences.Where(o => shown.ContainsKey(o.CalendarId))];

    public static string TitleOf(Occurrence item) =>
        string.IsNullOrWhiteSpace(item.Title) ? "(No title)" : item.Title;

    // The start, if the event starts on this day at a time.
    public static string? StartOn(Occurrence item, CivilDate day) =>
        item.Span is EventSpan.Timed timed && timed.Start.Date == day ? Time(timed.Start) : null;

    public static string TimesOn(Occurrence item, CivilDate day)
    {
        if (item.Span is not EventSpan.Timed timed) return "All day";
        var start = timed.Start.Date == day ? Time(timed.Start) : "…";
        var end = timed.End.Date == day ? Time(timed.End) : "…";
        return $"{start} – {end}";
    }

    public Button Create(Occurrence item, CivilDate day, FrameworkElement content)
    {
        var calendar = shown[item.CalendarId];
        var grid = new Grid();
        grid.Children.Add(new Rectangle { Fill = calendar.Brush, Opacity = 0.18 });
        grid.Children.Add(new Rectangle
        {
            Width = 3,
            Fill = calendar.Brush,
            HorizontalAlignment = HorizontalAlignment.Left,
        });
        content.Margin = new Thickness(8, 0, item.Waiting ? 18 : 4, 0);
        grid.Children.Add(content);
        if (item.Waiting)
        {
            grid.Children.Add(new FontIcon
            {
                FontSize = 10,
                Glyph = "\uE823",
                HorizontalAlignment = HorizontalAlignment.Right,
                Margin = new Thickness(0, 0, 4, 0),
            });
        }

        // The same event can be on several days, so the day is part of what identifies a button.
        var key = (item.Id, day);
        var button = new Button
        {
            Tag = key,
            Content = grid,
            Padding = new Thickness(0),
            BorderThickness = new Thickness(0),
            CornerRadius = new CornerRadius(3),
            HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch,
            VerticalContentAlignment = VerticalAlignment.Stretch,
        };
        var name = $"{TitleOf(item)}, {TimesOn(item, day)}, {calendar.Name}{(item.Waiting ? ", not confirmed" : "")}";
        AutomationProperties.SetName(button, name);
        ToolTipService.SetToolTip(button, name);
        button.Click += (_, _) => open(item);
        // A refresh replaces the buttons. Keep a keyboard user where they were.
        if (key.Equals(focused)) button.Loaded += (_, _) => button.Focus(FocusState.Programmatic);
        return button;
    }

    private static string Time(CivilDateTime time) =>
        time.ToDateTime().ToString("t", CultureInfo.CurrentCulture);
}
