// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;
using Windows.ApplicationModel.DataTransfer;

namespace SilentSuite;

public sealed partial class SettingsPage : UserControl
{
    private readonly Action reminders;
    private readonly Dictionary<string, Button> links = [];
    private readonly TextBlock status;
    private string selected = "Account";
    private bool narrow;
    private bool overview;

    private readonly MainPage page;
    private readonly Dictionary<string, ComboBox> fields = [];
    private readonly Button send = new() { Content = "Send settings" };
    private readonly TextBlock notice = new() { TextWrapping = TextWrapping.Wrap };
    private bool filling;
    private bool signedIn;
    private bool busy;
    private readonly CoreClient core;
    private int detailRequest;

    internal SettingsPage(CoreClient core, MainPage page, SessionState session, Action reminders)
    {
        this.core = core;
        this.page = page;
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
        Value(Preferences, "Language", "English");
        AddChoice("timeFormat", "Time format", [("12h", "12-hour"), ("24h", "24-hour")]);
        AddChoice("firstDayOfWeek", "First day of week", [("monday", "Monday"), ("sunday", "Sunday")]);
        AddChoice("defaultReminder", "Default reminder", EventForm.ReminderOptions);
        AddChoice("defaultTimezone", "Time zone", [("system", "System default")]);
        string[] formats = ["DD/MM/YYYY", "MM/DD/YYYY", "DD.MM.YYYY", "YYYY/MM/DD", "YYYY-MM-DD"];
        AddChoice("dateFormat", "Date format", formats.Select(f => (f, f)).Prepend(("system", "System default")));
        AddChoice("dayStartHour", "Day starts", Hours(0));
        AddChoice("dayEndHour", "Day ends", Hours(1));
        AutomationProperties.SetAutomationId(send, "SendSettings");
        AutomationProperties.SetLiveSetting(notice, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Polite);
        send.Click += (_, _) => page.SendSettings();
        Preferences.Children.Add(notice);
        Preferences.Children.Add(send);
        SetSession(session);
        Show();
        Unloaded += (_, _) => ClearDetails();
        Loaded += (_, _) => page.Try(async () =>
        {
            ShowDetails();
            page.ReadSettings();
            var zones = await core.TimeZones();
            if (!IsLoaded || fields["defaultTimezone"].Items.Count > 1) return;
            foreach (var zone in zones)
                fields["defaultTimezone"].Items.Add(new ComboBoxItem { Content = zone, Tag = zone });
            ShowValues();
        });
    }

    private static IEnumerable<(string, string)> Hours(int start) =>
        Enumerable.Range(start, 24).Select(h => (h.ToString(CultureInfo.InvariantCulture), $"{h:00}:00"));

    private void AddChoice(string key, string label, IEnumerable<(string Value, string Label)> choices)
    {
        var box = new ComboBox { Header = label, Width = 240 };
        AutomationProperties.SetAutomationId(box, key);
        AutomationProperties.SetName(box, label);
        foreach (var (value, text) in choices)
            box.Items.Add(new ComboBoxItem { Content = text, Tag = value });
        box.SelectionChanged += (_, _) =>
        {
            if (!filling && box.IsEnabled && box.SelectedItem is ComboBoxItem { Tag: string value })
                page.ChangeSetting(key, value);
        };
        fields.Add(key, box);
        Preferences.Children.Add(box);
    }

    internal void Busy(bool value)
    {
        busy = value;
        ShowValues();
    }

    internal void ShowValues()
    {
        var settings = Dates.Settings;
        var enabled = !busy && signedIn && settings is not null;
        send.Visibility = page.CanManageLists ? Visibility.Visible : Visibility.Collapsed;
        send.IsEnabled = enabled && settings?.Unsent == true;
        notice.Text = settings is null ? "Settings unavailable." : settings.Unsent
            ? "Changes saved on this device only." : settings.Loaded ? "" : "Showing local settings.";
        filling = true;
        foreach (var (key, box) in fields)
        {
            var bounds = key is "dayStartHour" or "dayEndHour";
            box.IsEnabled = enabled && (!bounds || page.HasDayBounds);
            if (settings is null) continue;
            var value = key switch
            {
                "timeFormat" => settings.TimeFormat,
                "firstDayOfWeek" => settings.FirstDayOfWeek,
                "defaultReminder" => settings.DefaultReminder,
                "defaultTimezone" => settings.DefaultTimezone,
                "dateFormat" => settings.DateFormat,
                "dayStartHour" => settings.DayStartHour.ToString(CultureInfo.InvariantCulture),
                _ => settings.DayEndHour.ToString(CultureInfo.InvariantCulture),
            };
            foreach (ComboBoxItem item in box.Items)
            {
                if (bounds)
                {
                    var hour = uint.Parse((string)item.Tag, CultureInfo.InvariantCulture);
                    item.IsEnabled = key == "dayStartHour" ? hour < settings.DayEndHour : hour > settings.DayStartHour;
                }
                if (Equals(item.Tag, value)) box.SelectedItem = item;
            }
        }
        filling = false;
    }

    internal void SetSession(SessionState session)
    {
        signedIn = session is SessionState.SignedIn;
        status.Text = session switch
        {
            SessionState.Ended => "Session ended",
            SessionState.SignedIn { Hosted: true } => "Hosted",
            SessionState.SignedIn => "Self-Hosted",
            _ => "—",
        };
        ShowValues();
        ShowDetails();
    }

    private void ClearDetails()
    {
        detailRequest++;
        AccountDetails.Children.Clear();
    }

    internal void ShowDetails()
    {
        ClearDetails();
        if (!IsLoaded || overview || !signedIn || page.IsLocked || selected is not ("Security" or "Subscription")) return;
        var request = detailRequest;
        page.Try(async () =>
        {
            var account = await core.AccountDetails();
            if (request != detailRequest || !IsLoaded || page.IsLocked) return;
            if (selected == "Subscription")
            {
                if (account.Plan is { } plan) Value(AccountDetails, "Plan", plan == "premium" ? "Premium" : "Free");
                if (account.StoragePercent is { } used) Value(AccountDetails, "Storage used", $"{used}%");
                if (account.TrialDaysLeft is { } days) Value(AccountDetails, "Trial days left", days.ToString());
                return;
            }
            if (account.Fingerprint is not { Length: > 0 } fingerprint) return;
            var reveal = new Button { Content = "Reveal fingerprint" };
            var text = new TextBlock { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
            var copy = new Button { Content = "Copy fingerprint", Visibility = Visibility.Collapsed };
            AutomationProperties.SetAutomationId(text, "Fingerprint");
            reveal.Click += (_, _) =>
            {
                if (request != detailRequest || !IsLoaded || page.IsLocked) return;
                var show = text.Text.Length == 0;
                text.Text = show ? fingerprint : "";
                reveal.Content = show ? "Hide fingerprint" : "Reveal fingerprint";
                copy.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
            };
            copy.Click += (_, _) =>
            {
                if (request != detailRequest || !IsLoaded || page.IsLocked || text.Text.Length == 0) return;
                try
                {
                    var data = new DataPackage();
                    data.SetText(fingerprint);
                    Clipboard.SetContent(data);
                }
                catch (Exception) { page.Tell("Could not copy the fingerprint."); }
            };
            AccountDetails.Children.Add(reveal);
            AccountDetails.Children.Add(text);
            AccountDetails.Children.Add(copy);
        });
    }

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
        ShowDetails();
    }
}
