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
    private readonly Dictionary<string, List<RadioButton>> segments = [];
    private readonly Dictionary<TextBlock, string> translated = [];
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
        Group("Account", ("Account", "Profile"),
            ("Security", "Password & account fingerprint"), (hosted ? "Subscription" : "", "Plan & billing"));
        Group("Preferences", ("Language and time", "Date, time zone and formats"), ("Calendar", "Day hours and reminders"),
            ("Appearance", "Contrast, colour and sound"), ("Extras", "Task list views"));
        Group("Data", ("Sharing", "Invitations & members"), ("Import", "Calendars, tasks & contacts"),
            ("Export", "Download your data"));
        Group("Get the apps", ("Mobile app", "Android install options"), ("Desktop bridge", "Use desktop calendar clients"));
        Group("Advanced", ("Experimental", "Optional features in development"));
        Group("Help", ("Report a problem", "Problems & feature requests"));

        Value(Profile, "Email address", user);
        Value(Profile, "Member since", "—");
        status = Value(Profile, "Status", "");
        Value(Profile, "Connected server", server);
        AddSegments(RegionFields, "language", "Language", [("en", "English"), ("de", "Deutsch"), ("it", "Italiano")]);
        var hint = new TextBlock { Style = (Style)Resources["Label"], TextWrapping = TextWrapping.Wrap };
        translated.Add(hint, "German and Italian are partial; some screens stay in English. Saved in this app.");
        RegionFields.Children.Add(hint);
        AddSegments(RegionFields, "timeFormat", "Time format", [("12h", "12-hour"), ("24h", "24-hour")]);
        string[] formats = ["DD/MM/YYYY", "MM/DD/YYYY", "DD.MM.YYYY", "YYYY/MM/DD", "YYYY-MM-DD"];
        RegionFields.Children.Add(Choice("dateFormat", "Date format", formats.Select(f => (f, f)).Prepend(("system", "System default"))));
        RegionFields.Children.Add(Choice("defaultTimezone", "Time zone", [("system", "System default")]));

        AddSegments(CalendarFields, "firstDayOfWeek", "First day of week", [("monday", "Monday"), ("sunday", "Sunday")]);
        CalendarFields.Children.Add(new TextBlock { Text = "Visible calendar day", Style = (Style)Resources["Label"] });
        var bounds = new Grid { ColumnSpacing = 8 };
        bounds.ColumnDefinitions.Add(new ColumnDefinition());
        bounds.ColumnDefinitions.Add(new ColumnDefinition());
        bounds.Children.Add(Choice("dayStartHour", "Day starts", Hours(0)));
        var end = Choice("dayEndHour", "Day ends", Hours(1));
        Grid.SetColumn(end, 1);
        bounds.Children.Add(end);
        CalendarFields.Children.Add(bounds);
        CalendarFields.Children.Add(Choice("defaultReminder", "Default reminder", EventForm.ReminderOptions));

        AddSegments(ThemeFields, "theme", "Theme", [("Light", "Light"), ("Dark", "Dark"), ("Default", "System")]);
        IncreaseContrast.IsOn = page.WindowPreferences.IncreaseContrast;
        AddAccents();
        PlayReminderSound.IsChecked = page.ReminderSound;
        ShowSnooze();
        SnoozeDuration.SelectionChanged += OnSnooze;
        SetSession(session);
        Show();
        Unloaded += (_, _) =>
        {
            page.WindowPreferences.ThemeChanged -= ShowValues;
            ClearDetails();
        };
        Loaded += (_, _) => page.Try(async () =>
        {
            page.WindowPreferences.ThemeChanged += ShowValues;
            ShowValues();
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

    private void AddSegments(StackPanel panel, string key, string label, (string Value, string Label)[] choices)
    {
        var title = new TextBlock { Text = label, Style = (Style)Resources["Label"] };
        translated.Add(title, label);
        panel.Children.Add(title);
        var row = new Grid { Style = (Style)Resources["ChoiceBorder"] };
        segments.Add(key, []);
        foreach (var (value, text) in choices)
        {
            var button = new RadioButton
            {
                Content = text, GroupName = key, Tag = value, Style = (Style)Application.Current.Resources["Segment"],
                HorizontalAlignment = HorizontalAlignment.Stretch,
            };
            AutomationProperties.SetAutomationId(button, key + "-" + value);
            AutomationProperties.SetLabeledBy(button, title);
            AutomationProperties.SetName(button, text);
            Grid.SetColumn(button, row.ColumnDefinitions.Count);
            row.ColumnDefinitions.Add(new ColumnDefinition());
            row.Children.Add(button);
            segments[key].Add(button);
            button.Checked += (_, _) =>
            {
                if (filling) return;
                if (key == "language")
                {
                    page.AppLanguage = value;
                    Show();
                }
                else if (key == "theme") page.WindowPreferences.Theme = Enum.Parse<ElementTheme>(value);
                else page.ChangeSetting(key, value);
            };
        }
        panel.Children.Add(row);
    }

    private ComboBox Choice(string key, string label, IEnumerable<(string Value, string Label)> choices)
    {
        var box = new ComboBox { Header = label, HorizontalAlignment = HorizontalAlignment.Stretch };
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
        return box;
    }

    private void AddAccents()
    {
        foreach (var (name, swatch) in PaletteData.Accents)
        {
            var index = AccentOptions.Children.Count;
            var label = name == "emerald" ? "Emerald (original)" : char.ToUpperInvariant(name[0]) + name[1..];
            var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
            content.Children.Add(new Microsoft.UI.Xaml.Shapes.Ellipse
            {
                Width = 20, Height = 20, Fill = Collection.BrushFor(swatch),
            });
            content.Children.Add(new TextBlock { Text = label, VerticalAlignment = VerticalAlignment.Center, TextWrapping = TextWrapping.Wrap });
            var button = new RadioButton
            {
                Content = content, GroupName = "Accent", MinHeight = 44, MinWidth = 0,
                IsChecked = index == page.WindowPreferences.AccentIndex,
            };
            AutomationProperties.SetAutomationId(button, "Accent-" + name);
            AutomationProperties.SetName(button, label);
            if (index % 2 == 0) AccentOptions.RowDefinitions.Add(new RowDefinition());
            Grid.SetRow(button, index / 2);
            Grid.SetColumn(button, index % 2);
            AccentOptions.Children.Add(button);
            button.Checked += (_, _) =>
            {
                var choices = page.WindowPreferences;
                if (choices.SetAccent(index)) return;
                ((RadioButton)AccentOptions.Children[choices.AccentIndex]).IsChecked = true;
                page.Tell("Windows could not save the accent colour.");
            };
        }
    }

    private void OnContrast(object sender, RoutedEventArgs e)
    {
        var choices = page.WindowPreferences;
        if (choices.SetContrast(IncreaseContrast.IsOn)) return;
        IncreaseContrast.IsOn = choices.IncreaseContrast;
        page.Tell("Windows could not save the contrast setting.");
    }

    private void OnReminderSound(object sender, RoutedEventArgs e)
    {
        if (page.SetReminderSound(PlayReminderSound.IsChecked == true)) return;
        PlayReminderSound.IsChecked = page.ReminderSound;
        page.Tell("Windows could not save the reminder sound setting.");
    }

    private void ShowSnooze()
    {
        var saved = page.SnoozeMinutes.ToString(CultureInfo.InvariantCulture);
        SnoozeDuration.SelectedItem = SnoozeDuration.Items.OfType<ComboBoxItem>().FirstOrDefault(item => Equals(item.Tag, saved));
    }

    private void OnSnooze(object sender, SelectionChangedEventArgs e)
    {
        if (SnoozeDuration.SelectedItem is not ComboBoxItem { Tag: string value }) return;
        var minutes = int.Parse(value, CultureInfo.InvariantCulture);
        if (minutes == page.SnoozeMinutes || page.SetSnoozeMinutes(minutes)) return;
        ShowSnooze();
        page.Tell("Windows could not save the snooze duration.");
    }

    private void OnTaskPreference(object sender, RoutedEventArgs e)
    {
        if (busy || !signedIn || Dates.Settings is null) return;
        var key = ReferenceEquals(sender, ShowCompleted) ? "tasksCompletedExpanded" : "tasksCancelledExpanded";
        page.ChangeSetting(key, ((CheckBox)sender).IsChecked == true ? "true" : "false");
    }

    private void OnSendSettings(object sender, RoutedEventArgs e) => page.SendSettings();

    internal void Busy(bool value)
    {
        busy = value;
        ShowValues();
    }

    internal void ShowValues()
    {
        var settings = Dates.Settings;
        var enabled = !busy && signedIn && settings is not null;
        SendSettings.Visibility = page.CanManageLists ? Visibility.Visible : Visibility.Collapsed;
        SendSettings.IsEnabled = enabled && settings?.Unsent == true;
        Notice.Text = settings is null ? "Settings unavailable." : settings.Unsent
            ? "Changes saved on this device only." : settings.Loaded ? "" : "Showing local settings.";
        Notice.Visibility = Notice.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        ShowCompleted.IsEnabled = ShowCancelled.IsEnabled = enabled;
        if (!busy)
        {
            ShowCompleted.IsChecked = settings?.TasksCompletedExpanded == true;
            ShowCancelled.IsChecked = settings?.TasksCancelledExpanded == true;
        }
        filling = true;
        foreach (var (key, buttons) in segments)
        {
            var value = key switch
            {
                "language" => page.AppLanguage,
                "theme" => page.WindowPreferences.Theme.ToString(),
                "timeFormat" => settings?.TimeFormat,
                _ => settings?.FirstDayOfWeek,
            };
            var local = key is "language" or "theme";
            foreach (var button in buttons)
            {
                button.IsEnabled = local || enabled;
                if ((local || !busy) && value is not null) button.IsChecked = Equals(button.Tag, value);
            }
        }
        foreach (var (key, box) in fields)
        {
            var bounds = key is "dayStartHour" or "dayEndHour";
            box.IsEnabled = enabled && (!bounds || page.HasDayBounds);
            // Do not reselect the previous value inside SelectionChanged while saving.
            if (busy || settings is null) continue;
            var value = key switch
            {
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
        ExportRows.Children.Clear();
        ExportAll.IsEnabled = false;
        ExportStatus.Text = "";
    }

    internal void ShowDetails()
    {
        ClearDetails();
        if (!IsLoaded || overview) return;
        if (selected == "Export")
        {
            ExportStatus.Text = "Connect and sync before exporting.";
            if (signedIn && !page.IsLocked)
            {
                ExportStatus.Text = "Loading lists…";
                page.Try(() => ShowExport(detailRequest));
            }
            return;
        }
        if (!signedIn || page.IsLocked || selected is not ("Security" or "Subscription")) return;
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
        var heading = new TextBlock { Style = (Style)Resources["GroupTitle"] };
        group.Children.Add(heading);
        translated.Add(heading, name);
        foreach (var (title, hint) in pages)
        {
            if (title == "") continue;
            var button = new Button { Content = title, Tag = hint };
            AutomationProperties.SetName(button, title);
            AutomationProperties.SetHelpText(button, hint);
            AutomationProperties.SetAutomationId(button, title switch
            {
                "Language and time" => "SettingsRegion",
                "Calendar" => "SettingsCalendarPreferences",
                _ => "Settings" + title.Replace(" ", ""),
            });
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

    private void OnExportAll(object sender, RoutedEventArgs e) => Export(null, null);

    private void OnReminders(object sender, RoutedEventArgs e) => reminders();

    private void Show()
    {
        NavWidth.Width = narrow ? overview ? new GridLength(1, GridUnitType.Star) : new GridLength(0) : new GridLength(232);
        Sections.Margin = new Thickness(0, 0, narrow ? 0 : 32, 0);
        Sections.Visibility = !narrow || overview ? Visibility.Visible : Visibility.Collapsed;
        Detail.Visibility = overview ? Visibility.Collapsed : Visibility.Visible;
        Back.Visibility = narrow ? Visibility.Visible : Visibility.Collapsed;
        Heading.Text = BackLabel.Text = page.Translate("Settings");
        AutomationProperties.SetName(Back, page.AppLanguage == "en" ? "Back to Settings" : page.Translate("Settings"));
        foreach (var (block, text) in translated)
            block.Text = block.Style == (Style)Resources["GroupTitle"] ? page.Translate(text).ToUpperInvariant() : page.Translate(text);
        foreach (var (title, button) in links)
        {
            var active = !narrow && title == selected;
            button.Style = (Style)Resources[active ? "Selected" : "Option"];
            AutomationProperties.SetItemStatus(button, active ? "Selected" : "");
            AutomationProperties.SetName(button, page.Translate(title));
            AutomationProperties.SetHelpText(button, page.Translate((string)button.Tag));
            if (!narrow) button.Content = page.Translate(title);
            else
            {
                var text = new StackPanel { Spacing = 2 };
                text.Children.Add(new TextBlock { Text = page.Translate(title) });
                text.Children.Add(new TextBlock { Text = page.Translate((string)button.Tag), Style = (Style)Resources["Label"] });
                button.Content = text;
            }
        }
        var preference = selected is "Language and time" or "Calendar" or "Appearance" or "Extras";
        Profile.Visibility = selected == "Account" ? Visibility.Visible : Visibility.Collapsed;
        Preferences.Visibility = preference ? Visibility.Visible : Visibility.Collapsed;
        PreferenceTitle.Text = page.Translate(selected);
        RegionFields.Visibility = selected == "Language and time" ? Visibility.Visible : Visibility.Collapsed;
        CalendarFields.Visibility = selected == "Calendar" ? Visibility.Visible : Visibility.Collapsed;
        AppearanceFields.Visibility = selected == "Appearance" ? Visibility.Visible : Visibility.Collapsed;
        ExtrasFields.Visibility = selected == "Extras" ? Visibility.Visible : Visibility.Collapsed;
        PreferenceSync.Visibility = selected == "Appearance" ? Visibility.Collapsed : Visibility.Visible;
        ExportArea.Visibility = selected == "Export" ? Visibility.Visible : Visibility.Collapsed;
        Other.Visibility = preference || selected is "Account" or "Export" ? Visibility.Collapsed : Visibility.Visible;
        if (Other.Visibility == Visibility.Visible)
        {
            SectionTitle.Text = page.Translate(selected);
            Description.Text = $"{links[selected].Tag}. Open Settings in the web app to use this section.";
        }
        Scroll.ChangeView(null, 0, null, true);
        ShowDetails();
    }
}
