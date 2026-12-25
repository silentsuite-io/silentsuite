// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace SilentSuite;

// A page that this app does not have yet. The settings have the one about reminders.
public sealed partial class NotYetView : UserControl
{
    internal NotYetView(Place place, Action? openReminders = null)
    {
        InitializeComponent();
        Sign.Symbol = place.Symbol;
        Heading.Text = Messages.NotAvailable;
        Text.Text = Messages.UseWeb;
        if (openReminders is null) return;
        RemindersButton.Visibility = Visibility.Visible;
        RemindersButton.Click += (_, _) => openReminders();
    }
}
