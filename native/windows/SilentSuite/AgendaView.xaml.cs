// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class AgendaView : UserControl
{
    private DateOnly scrolledTo;

    public AgendaView() => InitializeComponent();

    // The days with events, scrolled to `from` when that is another day than before.
    internal void Show(DateOnly from, DayEvents[] days, EventButtons buttons)
    {
        List.Children.Clear();
        FrameworkElement? target = null;
        foreach (var events in days)
        {
            var onDay = buttons.On(events);
            if (onDay.Length == 0) continue;
            var day = events.Date.ToDate();
            var header = Text(
                day.ToString("D", CultureInfo.CurrentCulture),
                day == Dates.Today ? "TodayStyle" : "DayStyle");
            List.Children.Add(header);
            if (day >= from) target ??= header;
            foreach (var item in onDay) List.Children.Add(Row(item, events.Date, buttons));
        }
        if (List.Children.Count == 0) List.Children.Add(Text("No events", "TimeStyle"));

        if (target is null || from == scrolledTo) return;
        scrolledTo = from;
        target.Loaded += (_, _) => target.StartBringIntoView(
            new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
    }

    private Button Row(Occurrence item, CivilDate day, EventButtons buttons)
    {
        var content = new Grid { ColumnSpacing = 12 };
        content.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(150) });
        content.ColumnDefinitions.Add(new ColumnDefinition());
        content.Children.Add(Text(EventButtons.TimesOn(item, day), "TimeStyle"));
        var title = Text(
            item.Location.Length > 0
                ? $"{EventButtons.TitleOf(item)} · {item.Location}"
                : EventButtons.TitleOf(item),
            "TitleStyle");
        Grid.SetColumn(title, 1);
        content.Children.Add(title);
        var button = buttons.Create(item, day, content);
        button.Height = 36;
        return button;
    }

    private TextBlock Text(string text, string style) =>
        new() { Text = text, Style = (Style)Resources[style] };
}
