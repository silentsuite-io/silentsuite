// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Shapes;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Text;
using SilentSuite.Core;

namespace SilentSuite;

// Makes the button that stands for an event in every view.
internal sealed class EventButtons(
    IReadOnlyDictionary<string, Collection> shown, Action<Occurrence> open, object? focused, Style eventStyle)
{
    public bool CanCreate => shown.Values.Any(calendar => calendar.CanWrite);

    public bool CanMove(Occurrence item) => shown[item.CalendarId].CanWrite && !item.Waiting
        && item.Span is EventSpan.Timed span && span.Start.Date == span.End.Date
        && span.End.ToDateTime() > span.Start.ToDateTime();

    public void Open(Occurrence item) => open(item);

    public Occurrence[] On(DayEvents day) =>
        [.. day.Occurrences.Where(o => shown.ContainsKey(o.CalendarId))];

    public static string TitleOf(Occurrence item) =>
        string.IsNullOrWhiteSpace(item.Title) ? "(No title)" : item.Title;

    // The start, if the event starts on this day at a time.
    public static string? StartOn(Occurrence item, CivilDate day) =>
        item.Span is EventSpan.Timed timed && timed.Start.Date == day ? Dates.Time(timed.Start) : null;

    public static string TimesOn(Occurrence item, CivilDate day)
    {
        if (item.Span is not EventSpan.Timed timed) return "All day";
        var start = timed.Start.Date == day ? Dates.Time(timed.Start) : "…";
        var end = timed.End.Date == day ? Dates.Time(timed.End) : "…";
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

        return Make(item, day, grid, calendar);
    }

    public Button Block(Occurrence item, CivilDate day, FrameworkElement content, double height, bool rounded)
    {
        var calendar = shown[item.CalendarId];
        var button = Make(item, day, content, calendar);
        button.Style = eventStyle;
        button.Height = height;
        button.CornerRadius = new CornerRadius(rounded ? 6 : 4);
        button.Background = calendar.Brush;
        var color = calendar.Brush.Color;
        static double Linear(double channel) => channel <= 0.04045 ? channel / 12.92 : Math.Pow((channel + 0.055) / 1.055, 2.4);
        var luminance = 0.2126 * Linear(color.R / 255d) + 0.7152 * Linear(color.G / 255d) + 0.0722 * Linear(color.B / 255d);
        button.Foreground = new SolidColorBrush(luminance > 0.19
            ? Windows.UI.Color.FromArgb(255, 10, 16, 24) : Microsoft.UI.Colors.White);
        return button;
    }

    public static string Caption(Occurrence item) => (item.Repeats ? "↻ " : "") + TitleOf(item);

    public static TextBlock Text(string text, double size = 11, bool bold = false) => new()
    {
        Text = text,
        FontSize = size,
        FontWeight = bold ? FontWeights.SemiBold : FontWeights.Medium,
        TextTrimming = TextTrimming.CharacterEllipsis,
        VerticalAlignment = VerticalAlignment.Center,
    };

    private Button Make(Occurrence item, CivilDate day, FrameworkElement grid, Collection calendar)
    {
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
        ToolTipService.SetToolTip(button, item.Location.Length == 0 ? name : $"{name} · {item.Location}");
        button.Click += (_, _) => open(item);
        // A refresh replaces the buttons. Keep a keyboard user where they were.
        if (key.Equals(focused)) button.Loaded += (_, _) => button.Focus(FocusState.Programmatic);
        return button;
    }
}
