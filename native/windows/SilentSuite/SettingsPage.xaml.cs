// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class SettingsPage : UserControl
{
    private readonly Action reminders;
    private readonly Dictionary<string, Button> links = [];
    private readonly TextBlock status;
    private string selected = "Account";
    private bool narrow;
    private bool overview;

    internal SettingsPage(SessionState session, Action reminders)
    {
        this.reminders = reminders;
        InitializeComponent();
        var (user, server, hosted) = session switch
        {
            SessionState.SignedIn s => (s.Username, s.ServerUrl, s.Hosted),
            SessionState.Ended e => (e.Username, e.ServerUrl, e.Hosted),
            _ => ("—", "—", false),
        };
        Group("Account", ("Account", "Profile, language, date & time, reminders"),
            ("Security", "Password & account fingerprint"), (hosted ? "Subscription" : "", "Plan & billing"));
        Group("Data", ("Sharing", "Invitations & members"), ("Import", "Calendars, tasks & contacts"),
            ("Export", "Download your data"));
        Group("Get the apps", ("Mobile app", "Android install options"), ("Desktop bridge", "Use desktop calendar clients"));
        Group("Advanced", ("Experimental", "Optional features in development"));
        Group("Help", ("Report a problem", "Problems & feature requests"));

        Value(Profile, "Email address", user);
        Value(Profile, "Member since", "—");
        status = Value(Profile, "Status", "");
        Value(Profile, "Connected server", server);
        SetSession(session);
        var format = CultureInfo.CurrentCulture.DateTimeFormat;
        Value(Preferences, "Language", "English");
        Value(Preferences, "Time format", new TimeOnly(19, 0).ToString("t"));
        Value(Preferences, "First day of week", format.GetDayName(format.FirstDayOfWeek));
        Value(Preferences, "Time zone", Dates.Zone);
        Value(Preferences, "Date format", Dates.Today.ToString("d"));
        Show();
    }

    internal void SetSession(SessionState session) => status.Text = session switch
    {
        SessionState.Ended => "Session ended",
        SessionState.SignedIn { Hosted: true } => "Hosted",
        SessionState.SignedIn => "Self-Hosted",
        _ => "—",
    };

    private TextBlock Value(StackPanel card, string label, string value)
    {
        var row = new StackPanel();
        row.Children.Add(new TextBlock { Text = label, Style = (Style)Resources["Label"] });
        var text = new TextBlock { Text = value, IsTextSelectionEnabled = true, TextWrapping = TextWrapping.Wrap };
        row.Children.Add(text);
        card.Children.Add(row);
        return text;
    }

    private void Group(string name, params (string Title, string Hint)[] pages)
    {
        var group = new StackPanel { Spacing = 4 };
        group.Children.Add(new TextBlock { Text = name.ToUpperInvariant(), Style = (Style)Resources["GroupTitle"] });
        foreach (var (title, hint) in pages)
        {
            if (title == "") continue;
            var button = new Button { Content = title, Tag = hint };
            AutomationProperties.SetName(button, title);
            AutomationProperties.SetHelpText(button, hint);
            AutomationProperties.SetAutomationId(button, "Settings" + title.Replace(" ", ""));
            button.Click += (_, _) =>
            {
                selected = title;
                overview = false;
                Show();
                if (narrow) Back.Focus(FocusState.Keyboard);
            };
            links.Add(title, button);
            group.Children.Add(button);
        }
        Sections.Children.Add(group);
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs e)
    {
        var compact = XamlRoot is { } root && root.Size.Width < 1024;
        if (narrow == compact) return;
        narrow = compact;
        overview = narrow;
        Show();
    }

    private void OnBack(object sender, RoutedEventArgs e)
    {
        overview = true;
        Show();
        links[selected].Focus(FocusState.Keyboard);
    }

    private void OnReminders(object sender, RoutedEventArgs e) => reminders();

    private void Show()
    {
        NavWidth.Width = narrow ? overview ? new GridLength(1, GridUnitType.Star) : new GridLength(0) : new GridLength(232);
        Sections.Margin = new Thickness(0, 0, narrow ? 0 : 32, 0);
        Sections.Visibility = !narrow || overview ? Visibility.Visible : Visibility.Collapsed;
        Detail.Visibility = overview ? Visibility.Collapsed : Visibility.Visible;
        Back.Visibility = narrow ? Visibility.Visible : Visibility.Collapsed;
        foreach (var (title, button) in links)
        {
            var active = !narrow && title == selected;
            button.Style = (Style)Resources[active ? "Selected" : "Option"];
            AutomationProperties.SetItemStatus(button, active ? "Selected" : "");
            if (!narrow) button.Content = title;
            else
            {
                var text = new StackPanel { Spacing = 2 };
                text.Children.Add(new TextBlock { Text = title });
                text.Children.Add(new TextBlock { Text = (string)button.Tag, Style = (Style)Resources["Label"] });
                button.Content = text;
            }
        }
        Profile.Visibility = Preferences.Visibility = selected == "Account" ? Visibility.Visible : Visibility.Collapsed;
        Other.Visibility = selected == "Account" ? Visibility.Collapsed : Visibility.Visible;
        SectionTitle.Text = selected;
        Description.Text = $"{links[selected].Tag}. Open Settings in the web app to use this section.";
        Scroll.ChangeView(null, 0, null, true);
    }
}
