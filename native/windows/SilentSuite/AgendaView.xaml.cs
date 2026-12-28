// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class AgendaView : UserControl
{
    private DateOnly scrolledTo;

    public AgendaView() => InitializeComponent();

    internal void Show(DateOnly from, DayEvents[] days, EventButtons buttons, MainPage page)
    {
        List.Children.Clear();
        var seen = new HashSet<string>();
        var zone = Dates.Zone;
        Button? target = null;
        foreach (var day in days)
        {
            foreach (var item in buttons.On(day))
            {
                // A multi-day occurrence is in each day of the grid, but has one agenda card.
                if (!seen.Add(item.Id)) continue;
                var card = new AgendaCard(item, buttons.CalendarOf(item), zone, page);
                var button = buttons.Create(item, day.Date, card);
                button.Style = (Style)Resources["Card"];
                AutomationProperties.SetHelpText(button, card.Details);
                List.Children.Add(button);
                if (card.LastDay >= from) target ??= button;
            }
        }
        Empty.Visibility = List.Children.Count == 0 ? Visibility.Visible : Visibility.Collapsed;

        if (target is null || from == scrolledTo) return;
        scrolledTo = from;
        target.Loaded += (_, _) => target.StartBringIntoView(
            new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
    }
}
