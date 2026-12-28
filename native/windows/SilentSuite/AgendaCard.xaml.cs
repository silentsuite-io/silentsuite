// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class AgendaCard : UserControl
{
    internal DateOnly LastDay { get; }
    internal string Details { get; }

    internal AgendaCard(Occurrence item, Collection calendar, string displayZone, MainPage page)
    {
        InitializeComponent();
        Dot.Fill = SmallDot.Fill = calendar.Brush;
        Heading.Text = EventButtons.TitleOf(item);
        CalendarText.Text = calendar.Name;
        Repeat.Visibility = VisibleIf(item.Repeats);
        Waiting.Visibility = VisibleIf(item.Waiting);
        DateOnly first;
        if (item.Span is EventSpan.Timed timed)
        {
            first = timed.Start.Date.ToDate();
            LastDay = timed.End.Date.ToDate();
            TimeText.Text = $"{Dates.Time(timed.Start)} – {Dates.Time(timed.End)}";
            ZoneText.Text = OriginalTime(timed, item.OwnZone, displayZone);
        }
        else
        {
            var days = (EventSpan.AllDay)item.Span;
            first = days.FirstDay.ToDate();
            LastDay = days.LastDay.ToDate();
            Clock.Visibility = Visibility.Collapsed;
            TimeText.Text = "All day";
        }
        DateText.Text = first == LastDay ? $"{first:ddd, MMM d}" : $"{first:MMM d} – {LastDay:MMM d}";
        LocationText.Text = item.Location;
        PlaceRow.Visibility = VisibleIf(item.Location.Length != 0);
        Notes.Text = item.NotesStart;
        Notes.Visibility = VisibleIf(item.NotesStart.Length != 0);
        Chips.Visibility = VisibleIf(item.Labels.Length != 0);
        if (item.Labels.Length != 0) ShowLabels(item.Labels, page);

        // Keep the button name stable and expose the extra details without additional Tab stops.
        Details = string.Join(", ", new[]
        {
            DateText.Text, first != LastDay && item.Span is EventSpan.Timed ? TimeText.Text : "",
            item.Repeats ? "Repeats" : "", ZoneText.Text, item.Location,
            item.NotesStart, string.Join(", ", item.Labels),
        }.Where(value => value.Length > 0));
    }

    private static Visibility VisibleIf(bool visible) => visible ? Visibility.Visible : Visibility.Collapsed;

    private static string OriginalTime(EventSpan.Timed span, string? zone, string displayZone)
    {
        if (zone is null || zone == displayZone) return "";
        var start = span.Start.ToDateTime();
        var end = span.End.ToDateTime();
        // Display times do not identify which occurrence of a repeated hour we have.
        if (!TimeZoneInfo.TryFindSystemTimeZoneById(displayZone, out var from)
            || !TimeZoneInfo.TryFindSystemTimeZoneById(zone, out var to)
            || from.IsInvalidTime(start) || from.IsInvalidTime(end)
            || from.IsAmbiguousTime(start) || from.IsAmbiguousTime(end)) return zone;
        return $"{Dates.Time(TimeZoneInfo.ConvertTime(start, from, to))} – {Dates.Time(TimeZoneInfo.ConvertTime(end, from, to))} {zone}";
    }

    private void ShowLabels(string[] labels, MainPage page)
    {
        var row = new Paragraph();
        foreach (var label in labels)
        {
            var style = page.LabelChip(label);
            var ink = style.Ink;
            var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 4 };
            content.Children.Add(new Icon { Symbol = "tag", FontSize = 12, Foreground = ink });
            var text = EventButtons.Text(label, 12);
            text.MaxWidth = 240;
            text.Foreground = ink;
            content.Children.Add(text);
            var chip = new Border
            {
                Background = style.Fill,
                CornerRadius = new CornerRadius(10),
                Padding = new Thickness(8, 2, 8, 2),
                Child = content,
            };
            if (row.Inlines.Count != 0) row.Inlines.Add(new Run { Text = " " });
            row.Inlines.Add(new InlineUIContainer { Child = chip });
        }
        Chips.Blocks.Add(row);
    }
}
