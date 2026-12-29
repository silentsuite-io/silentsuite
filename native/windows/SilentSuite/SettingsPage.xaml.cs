// SPDX-License-Identifier: AGPL-3.0-only
using System.Globalization;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;
using Windows.ApplicationModel.DataTransfer;

namespace SilentSuite;

// A plain StackPanel has no automation peer to expose the navigation landmark.
public sealed partial class SettingsNavigationPanel : StackPanel
{
    protected override AutomationPeer OnCreateAutomationPeer() => new FrameworkElementAutomationPeer(this);
}

// Keep a keyboard and automation target when a clear or delete replaces the row.
public sealed partial class SettingsHeading : ContentControl
{
    protected override AutomationPeer OnCreateAutomationPeer() => new FrameworkElementAutomationPeer(this);
}

public sealed partial class SettingsPage : UserControl
{
    private readonly Action reminders;
    private readonly Dictionary<string, Button> links = [];
    private readonly List<StackPanel> groups = [];
    private readonly StackPanel? administration;
    private readonly TextBlock status;
    private string selected = "Account";
    private bool narrow;
    private bool overview;

    private readonly MainPage page;
    private readonly Dictionary<string, ComboBox> fields = [];
    private readonly Dictionary<string, (TextBlock Title, List<RadioButton> Buttons)> segments = [];
    private readonly Dictionary<TextBlock, string> translated = [];
    private bool filling;
    private bool signedIn;
    private bool hostedSession;
    private bool busy;
    private readonly CoreClient core;
    private int detailRequest;

    internal SettingsPage(CoreClient core, MainPage page, SessionState session, Action reminders, bool welcome = false)
    {
        Welcome = welcome;
        this.core = core;
        this.page = page;
        this.reminders = reminders;
        InitializeComponent();
        if (Welcome)
        {
            status = new TextBlock();
            SetUpWelcome();
            return;
        }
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

        if (!hosted) administration = Group("Administration", ("Admin", "Server administration"));

        Value(Profile, "Email address", user);
        Value(Profile, "Member since", "—");
        status = Value(Profile, "Status", "");
        Value(Profile, "Connected server", hosted ? "silentsuite.io" : server);
        AddSegments(RegionFields, "language", "Language", [("en", "English"), ("de", "Deutsch"), ("it", "Italiano")]);
        var hint = new TextBlock { Style = (Style)Resources["Label"] };
        translated.Add(hint, "German and Italian are partial; some screens stay in English. Saved in this app.");
        RegionFields.Children.Add(hint);
        AddSegments(RegionFields, "timeFormat", "Time format", [("12h", "12-hour"), ("24h", "24-hour")]);
        string[] formats = ["DD/MM/YYYY", "MM/DD/YYYY", "DD.MM.YYYY", "YYYY/MM/DD", "YYYY-MM-DD"];
        AddField(RegionFields, "dateFormat", "Date format", formats.Select(f => (f, f)).Prepend(("system", "System locale")));
        AddField(RegionFields, "defaultTimezone", "Default timezone", [("system", $"System default ({Dates.DeviceZone.Replace('_', ' ')})")]);

        AddSegments(CalendarFields, "firstDayOfWeek", "First day of week", [("monday", "Monday"), ("sunday", "Sunday")]);
        CalendarFields.Children.Add(new TextBlock { Text = "Visible calendar day", Margin = new Thickness(0, 8, 0, 0), Style = (Style)Resources["Label"] });
        var bounds = new Grid { ColumnSpacing = 8 };
        bounds.ColumnDefinitions.Add(new ColumnDefinition());
        bounds.ColumnDefinitions.Add(new ColumnDefinition());
        bounds.Children.Add(Choice("dayStartHour", "Start", Hours(0)));
        var end = Choice("dayEndHour", "End", Hours(1));
        Grid.SetColumn(end, 1);
        bounds.Children.Add(end);
        CalendarFields.Children.Add(bounds);
        CalendarFields.Children.Add(new TextBlock { Text = "Choose 00:00–24:00 to show the full day.", Style = (Style)Resources["Label"] });
        AddField(CalendarFields, "defaultReminder", "Default reminder for new events", EventForm.ReminderOptions);

        AddSegments(ThemeFields, "theme", "Theme", [("Light", "Light"), ("Dark", "Dark"), ("Default", "System")]);
        IncreaseContrast.IsOn = page.WindowPreferences.IncreaseContrast;
        AddAccents();
        PlayReminderSound.IsOn = page.ReminderSound;
        ShowSnooze();
        SnoozeDuration.SelectionChanged += OnSnooze;
        EndedCardExport.Click += (_, _) =>
        {
            if (IsLoaded && ShowsEndedCard) page.OpenNoticeSettings(export: true);
        };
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
            ShowDetails();
            FocusNoticeSection();
            page.ReadSettings();
            var zones = await core.TimeZones();
            if (!IsLoaded || fields["defaultTimezone"].Items.Count > 1) return;
            foreach (var zone in zones)
                fields["defaultTimezone"].Items.Add(new ComboBoxItem { Content = zone.Replace('_', ' '), Tag = zone });
            ShowValues();
        });
    }

    private static IEnumerable<(string, string)> Hours(int start) =>
        Enumerable.Range(start, 24).Select(h => (h.ToString(CultureInfo.InvariantCulture), $"{h:00}:00"));

    private void AddSegments(StackPanel panel, string key, string label, (string Value, string Label)[] choices)
    {
        var title = new TextBlock { Text = label, Style = (Style)Resources["Label"] };
        if (panel.Children.Count != 0) title.Margin = new Thickness(0, 8, 0, 0);
        translated.Add(title, label);
        panel.Children.Add(title);
        var row = new Grid { ColumnSpacing = 8 };
        segments.Add(key, (title, []));
        foreach (var (value, text) in choices)
        {
            var button = new RadioButton
            {
                Content = text,
                GroupName = key, Tag = value, Style = (Style)Resources["SettingsSegment"],
                HorizontalAlignment = HorizontalAlignment.Stretch,
            };
            AutomationProperties.SetAutomationId(button, key + "-" + value);
            if (key is "language" or "timeFormat")
            {
                var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
                if (key == "language")
                {
                    button.Language = value;
                    button.MinHeight = 44;
                    var flag = new Grid { Width = 20, Height = 14, CornerRadius = new CornerRadius(2) };
                    flag.Children.Add((UIElement)((DataTemplate)Resources["Flag-" + value]).LoadContent());
                    flag.Children.Add(new Border { Style = (Style)Resources["FlagOutline"] });
                    line.Children.Add(flag);
                }
                line.Children.Add(new TextBlock { Text = text });
                if (key == "timeFormat")
                    line.Children.Add(new TextBlock { Text = value == "12h" ? "7:00 PM" : "19:00", FontSize = 12, VerticalAlignment = VerticalAlignment.Center });
                button.Content = line;
            }
            AutomationProperties.SetName(button, text);
            Grid.SetColumn(button, row.ColumnDefinitions.Count);
            row.ColumnDefinitions.Add(new ColumnDefinition());
            row.Children.Add(button);
            segments[key].Buttons.Add(button);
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

    private void AddField(StackPanel panel, string key, string label, IEnumerable<(string Value, string Label)> choices)
    {
        panel.Children.Add(Choice(key, label, choices));
        fields[key].Margin = new Thickness(0, 8, 0, 0);
    }

    private ComboBox Choice(string key, string label, IEnumerable<(string Value, string Label)> choices)
    {
        var box = new ComboBox
        {
            Header = new TextBlock { Text = label, Style = (Style)Resources["Label"] },
            HorizontalAlignment = HorizontalAlignment.Stretch,
        };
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
        if (PlayReminderSound.IsOn == page.ReminderSound || page.SetReminderSound(PlayReminderSound.IsOn)) return;
        PlayReminderSound.IsOn = page.ReminderSound;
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

    private void OnOfflineCopy(object sender, RoutedEventArgs e)
    {
        if (page.ChangingOfflineCopy || !KeepOfflineCopy.IsEnabled || !IsLoaded ||
            KeepOfflineCopy.IsOn == (page.CopyStatus?.CopyState == OfflineCopy.Kept)) return;
        page.ChangeOfflineCopy(this, KeepOfflineCopy.IsOn);
    }

    internal void SettingsBusy(bool saving)
    {
        if (Welcome)
        {
            WelcomeActions.Visibility = saving ? Visibility.Collapsed : Visibility.Visible;
            ShowImportAccess();
            return;
        }
        foreach (var link in links.Values) link.IsEnabled = !saving;
        Back.IsEnabled = !saving;
        RefreshConnections.IsEnabled = ManageConnections.IsEnabled = !saving;
        ShowImportAccess();
        ShowOfflineCopy();
    }

    internal bool CopyHasFocus => KeepOfflineCopy.FocusState is FocusState.Keyboard or FocusState.Programmatic;

    internal void RestoreCopyFocus()
    {
        if (KeepOfflineCopy.IsEnabled) KeepOfflineCopy.Focus(FocusState.Keyboard);
    }

    internal void ShowOfflineCopy()
    {
        if (selected != "Experimental") return;
        var status = page.CopyStatus;
        var restriction = page.CopyRestriction;
        // Locked and failed are storage states, not the user's saved choice.
        var known = status?.CopyState is OfflineCopy.Kept or OfflineCopy.NotKept;
        KeepOfflineCopy.Visibility = known ? Visibility.Visible : Visibility.Collapsed;
        CopyUnavailable.Visibility = known ? Visibility.Collapsed : Visibility.Visible;
        if (known && !page.ChangingOfflineCopy) KeepOfflineCopy.IsOn = status?.CopyState == OfflineCopy.Kept;
        KeepOfflineCopy.IsEnabled = known && restriction is null && !page.IsSaving;
        var message = page.ChangingOfflineCopy
            ? (KeepOfflineCopy.IsOn ? "Saving your offline copy…" : "Removing offline copy…")
            : restriction ?? CopyProgress(status);
        if (page.ClosingAfterCopy) message = "Waiting for the offline copy change to finish before closing…";
        CopyMessage.Text = message;
        CopyMessage.Visibility = message.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        AutomationProperties.SetHelpText(KeepOfflineCopy, (CopyGuidance.Text + " " + message).TrimEnd());
    }

    private static string CopyProgress(SyncStatus? status)
    {
        if (status is not { CopyState: OfflineCopy.Kept }) return "";
        if (status.Phase == SyncPhase.Syncing) return "Syncing your offline copy…";
        if (status.Phase == SyncPhase.Failed) return "Sync failed. Check your connection and device storage, then sync again.";
        if (status.LastSynced is not { } last)
            return status.Phase == SyncPhase.Offline ? "You’re offline. Reconnect to finish syncing your offline copy."
                : "Sync to finish saving your offline copy.";
        var note = status.Phase == SyncPhase.Offline ? "Offline. Showing the last saved data." : "Offline copy enabled.";
        return $"{note} Last synced {last.ToLocalTime():g}.";
    }

    internal void ShowValues()
    {
        ShowOfflineCopy();
        ShowPlanning();
        var settings = Dates.Settings;
        var enabled = !busy && signedIn && !page.IsLocked && settings is not null;
        var showSync = !page.IsLocked && page.CanManageLists && (selected != "Calendar" || settings?.Unsent == true);
        SyncCard.Visibility = showSync ? Visibility.Visible : Visibility.Collapsed;
        SendSettings.IsEnabled = enabled && settings?.Unsent == true;
        Notice.Text = settings is null ? "Settings unavailable." : settings.Unsent
            ? "Changes saved on this device only." : settings.Loaded ? "" : "Showing local settings.";
        Notice.Visibility = Notice.Text.Length == 0 ? Visibility.Collapsed : Visibility.Visible;
        PreferenceSync.Visibility = showSync || Notice.Text.Length != 0 ? Visibility.Visible : Visibility.Collapsed;
        ShowCompleted.IsEnabled = ShowCancelled.IsEnabled = enabled;
        if (!busy)
        {
            ShowCompleted.IsChecked = settings?.TasksCompletedExpanded == true;
            ShowCancelled.IsChecked = settings?.TasksCancelledExpanded == true;
        }
        filling = true;
        foreach (var (key, group) in segments)
        {
            var value = key switch
            {
                "language" => page.AppLanguage,
                "theme" => page.WindowPreferences.Theme.ToString(),
                "timeFormat" => settings?.TimeFormat,
                _ => settings?.FirstDayOfWeek,
            };
            var local = key is "language" or "theme";
            foreach (var button in group.Buttons)
            {
                AutomationProperties.SetHelpText(button, group.Title.Text);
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
        access = (session as SessionState.SignedIn)?.Access;
        signedIn = session is SessionState.SignedIn;
        hostedSession = session is SessionState.SignedIn { Hosted: true };
        status.Text = session switch
        {
            SessionState.Ended => "Session ended",
            SessionState.SignedIn { Hosted: true } => "Hosted",
            SessionState.SignedIn => "Self-Hosted",
            _ => "—",
        };
        ShowDetails();
    }

    private void ClearDetails()
    {
        detailRequest++;
        ClearSubscription();
        checkingTwoFactor = false;
        TwoFactorCard.Visibility = Visibility.Collapsed;
        TwoFactorMessage.Text = TwoFactorHint.Text = "";
        choiceFailed = false;
        ClearSharing();
        ClearConnections();
        ClearImport();
        if (hostedSession) status.Text = "Hosted";
        AccountDetails.Children.Clear();
        ExportRows.Children.Clear();
        ExportAll.IsEnabled = false;
        ExportMessage = "";
    }

    internal void ShowDetails()
    {
        ShowValues();
        ClearDetails();
        ShowAccountNotice();
        if (administration is not null)
            administration.Visibility = narrow && signedIn && !page.IsLocked ? Visibility.Visible : Visibility.Collapsed;
        if (!IsLoaded || overview) return;
        if (selected is "Import" or "Experimental")
        {
            if (selected == "Import") ShowConnections();
            LoadImport(detailRequest);
            return;
        }
        if (selected == "Sharing")
        {
            LoadSharing();
            return;
        }
        if (selected == "Export")
        {
            ExportMessage = "Connect and sync before exporting.";
            if (signedIn && !page.IsLocked)
            {
                ExportMessage = "Loading lists…";
                page.Try(() => ShowExport(detailRequest));
            }
            return;
        }
        if (!signedIn || page.IsLocked) return;
        if (selected == "Subscription")
        {
            if (hostedSession && !page.ChoosingFree) LoadSubscription();
            return;
        }
        if (selected == "Security") LoadTwoFactor();
        if (selected != "Security" && !(selected == "Account" && hostedSession)) return;
        var request = detailRequest;
        page.Try(async () =>
        {
            var account = await core.AccountDetails();
            if (request != detailRequest || !IsLoaded || page.IsLocked) return;
            if (selected == "Account")
            {
                if (account.Plan == "free") status.Text = "Free";
                return;
            }
            if (account.Fingerprint is not { Length: > 0 } fingerprint) return;
            AccountDetails.Children.Add(new TextBlock
            {
                Text = page.Translate("Account fingerprint"), FontWeight = Microsoft.UI.Text.FontWeights.SemiBold,
                TextWrapping = TextWrapping.Wrap,
            });
            AccountDetails.Children.Add(new TextBlock
            {
                Text = page.Translate("Before sharing, compare this fingerprint in person or on a call."),
                Style = (Style)Resources["Label"], TextWrapping = TextWrapping.Wrap,
            });
            var reveal = new Button { Content = page.Translate("Reveal fingerprint") };
            var text = new TextBlock { TextWrapping = TextWrapping.Wrap, IsTextSelectionEnabled = true };
            var copy = new Button { Content = page.Translate("Copy fingerprint"), Visibility = Visibility.Collapsed };
            AutomationProperties.SetAutomationId(text, "Fingerprint");
            reveal.Click += (_, _) =>
            {
                if (request != detailRequest || !IsLoaded || page.IsLocked) return;
                var show = text.Text.Length == 0;
                text.Text = show ? fingerprint : "";
                reveal.Content = page.Translate(show ? "Hide fingerprint" : "Reveal fingerprint");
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
                catch (Exception) { page.Tell(page.Translate("Could not copy the fingerprint.")); }
            };
            AccountDetails.Children.Add(reveal);
            AccountDetails.Children.Add(text);
            AccountDetails.Children.Add(copy);
        });
    }

    private bool checkingTwoFactor;

    private void OnRefreshTwoFactor(object sender, RoutedEventArgs e) => LoadTwoFactor();

    private void LoadTwoFactor()
    {
        if (checkingTwoFactor || !IsLoaded || overview || selected != "Security" || !signedIn || page.IsLocked
            || page.TaskSession is not SessionState.SignedIn owner) return;

        TwoFactorCard.Visibility = Visibility.Visible;
        TwoFactorTitle.Text = page.Translate("Two-factor authentication");
        RefreshTwoFactor.Content = page.Translate("Refresh");
        AutomationProperties.SetName(RefreshTwoFactor, page.Translate("Refresh two-factor status"));
        RefreshTwoFactor.IsEnabled = owner.Access != AccountAccess.Unconfirmed;
        TwoFactorHint.Visibility = Visibility.Collapsed;
        TwoFactorHint.Text = "";
        var failed = page.Translate("Couldn't check two-factor status.");
        if (!RefreshTwoFactor.IsEnabled)
        {
            TwoFactorMessage.Text = failed;
            return;
        }

        // Keep keyboard focus on Refresh while suppressing repeated requests.
        checkingTwoFactor = true;
        TwoFactorMessage.Text = page.Translate("Checking two-factor status…");
        var request = detailRequest;
        bool Current() => request == detailRequest && IsLoaded && !overview && selected == "Security"
            && signedIn && !page.IsLocked && ReferenceEquals(page.TaskSession, owner);
        page.Try(async () =>
        {
            var message = failed;
            try
            {
                if (await core.SessionState() != owner || !Current()) return;
                var status = await core.TwoFactorStatus(owner);
                if (!Current() || (await core.SyncStatus()).CopyState == OfflineCopy.Locked
                    || await core.SessionState() != owner || !Current()) return;
                if (status is null)
                {
                    message = page.Translate("This server does not report two-factor status.");
                    return;
                }
                message = page.Translate(status.Enabled ? "On" : "Off");
                if (status.Enabled)
                {
                    var count = status.RecoveryCodesRemaining;
                    var hint = count <= 2
                        ? "Recovery codes left: {n}. Create new ones in the web app."
                        : "Recovery codes left: {n}";
                    TwoFactorHint.Text = page.Translate(hint).Replace("{n}", count.ToString(CultureInfo.CurrentCulture));
                }
                else
                {
                    TwoFactorHint.Text = page.Translate(status.EnrollmentAvailable
                        ? "An authenticator code protects sign-in, and your password still unlocks your encrypted data."
                        : "Two-factor setup is unavailable on this server.");
                }
                TwoFactorHint.Visibility = Visibility.Visible;
            }
            catch (CoreException)
            {
                message = failed;
            }
            finally
            {
                if (Current())
                {
                    checkingTwoFactor = false;
                    TwoFactorMessage.Text = message;
                }
            }
        });
    }

    private TextBlock Value(StackPanel card, string label, string value)
    {
        var row = new StackPanel { MinHeight = 36 };
        row.Children.Add(new TextBlock { Text = label, Style = (Style)Resources["Label"] });
        var text = new TextBlock { Text = value, IsTextSelectionEnabled = true, TextWrapping = TextWrapping.Wrap };
        row.Children.Add(text);
        card.Children.Add(row);
        return text;
    }

    private StackPanel Group(string name, params (string Title, string Hint)[] pages)
    {
        var group = new StackPanel { Spacing = 4 };
        var heading = new TextBlock { Style = (Style)Resources["GroupTitle"] };
        group.Children.Add(heading);
        var rows = new StackPanel();
        groups.Add(rows);
        group.Children.Add(rows);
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
                if (title == "Admin")
                {
                    page.OpenAdministration();
                    return;
                }
                selected = title;
                overview = false;
                Show();
                if (narrow) Back.Focus(FocusState.Keyboard);
            };
            links.Add(title, button);
            rows.Children.Add(button);
        }
        Sections.Children.Add(group);
        return group;
    }

    private void OnSizeChanged(object sender, SizeChangedEventArgs e)
    {
        if (Welcome) return;
        var compact = XamlRoot is { } root && root.Size.Width < 1024;
        if (narrow == compact) return;
        narrow = compact;
        overview = narrow && !page.HoldingSettings;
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
        if (selected != "Experimental") PlanningStatus.Text = "";
        NavWidth.Width = narrow ? overview ? new GridLength(1, GridUnitType.Star) : new GridLength(0) : new GridLength(232);
        SettingsContent.Margin = narrow ? new Thickness(0, 4, 0, 24) : new Thickness(0, 28, 10, 24);
        Heading.Visibility = narrow && !overview ? Visibility.Collapsed : Visibility.Visible;
        Sections.Spacing = narrow ? 24 : 16;
        foreach (var rows in groups)
        {
            rows.Style = narrow ? (Style)Resources["OverviewGroup"] : null;
            rows.Spacing = narrow ? 0 : 4;
            foreach (Button button in rows.Children)
                button.BorderThickness = narrow
                    ? new Thickness(0, button == rows.Children[0] ? 0 : 1, 0, 0)
                    : new Thickness(2, 0, 0, 0);
        }
        Sections.Margin = new Thickness(0, 0, narrow ? 0 : 32, 0);
        Sections.Visibility = !narrow || overview ? Visibility.Visible : Visibility.Collapsed;
        Detail.Visibility = overview ? Visibility.Collapsed : Visibility.Visible;
        Back.Visibility = narrow ? Visibility.Visible : Visibility.Collapsed;
        Heading.Text = BackLabel.Text = page.Translate("Settings");
        AutomationProperties.SetName(Sections, Heading.Text);
        AutomationProperties.SetName(Back, page.AppLanguage == "en" ? "Back to Settings" : page.Translate("Settings"));
        foreach (var (block, text) in translated)
            block.Text = block.Style == (Style)Resources["GroupTitle"] ? page.Translate(text).ToUpperInvariant() : page.Translate(text);
        foreach (var (title, button) in links)
        {
            var active = !narrow && title == selected;
            button.Style = (Style)Resources[narrow ? "OverviewOption" : active ? "Selected" : "Option"];
            AutomationProperties.SetItemStatus(button, active ? "Selected" : "");
            AutomationProperties.SetName(button, page.Translate(title));
            AutomationProperties.SetHelpText(button, page.Translate((string)button.Tag));
            if (!narrow) button.Content = page.Translate(title);
            else
            {
                var row = new Grid { ColumnSpacing = 12 };
                row.ColumnDefinitions.Add(new ColumnDefinition());
                row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                var text = new StackPanel { Spacing = 2 };
                text.Children.Add(new TextBlock { Text = page.Translate(title) });
                text.Children.Add(new TextBlock { Text = page.Translate((string)button.Tag), Style = (Style)Resources["Label"] });
                var arrow = new Icon { Symbol = "chevron-right", FontSize = 16, VerticalAlignment = VerticalAlignment.Center };
                Grid.SetColumn(arrow, 1);
                row.Children.Add(text);
                row.Children.Add(arrow);
                button.Content = row;
            }
        }
        var preference = selected is "Language and time" or "Calendar" or "Appearance" or "Extras";
        Profile.Visibility = selected == "Account" ? Visibility.Visible : Visibility.Collapsed;
        Preferences.Visibility = preference && selected != "Appearance" ? Visibility.Visible : Visibility.Collapsed;
        PreferenceTitle.Text = page.Translate(selected);
        RegionFields.Visibility = selected == "Language and time" ? Visibility.Visible : Visibility.Collapsed;
        CalendarFields.Visibility = selected == "Calendar" ? Visibility.Visible : Visibility.Collapsed;
        AppearanceFields.Visibility = selected == "Appearance" ? Visibility.Visible : Visibility.Collapsed;
        ExtrasFields.Visibility = selected == "Extras" ? Visibility.Visible : Visibility.Collapsed;
        AppearanceTitle.Text = page.Translate("Appearance");
        ProfileTitle.Text = page.Translate("Profile");
        ImportFields.Visibility = selected == "Import" ? Visibility.Visible : Visibility.Collapsed;
        SharingFields.Visibility = selected == "Sharing" ? Visibility.Visible : Visibility.Collapsed;
        ExportArea.Visibility = selected == "Export" ? Visibility.Visible : Visibility.Collapsed;
        ExportHeading.Content = page.Translate("Export Data");
        AutomationProperties.SetName(ExportHeading, page.Translate("Export Data"));
        ExperimentalFields.Visibility = selected == "Experimental" ? Visibility.Visible : Visibility.Collapsed;
        ExperimentalTitle.Text = page.Translate("Experimental");
        Other.Visibility = preference || selected is "Account" or "Sharing" or "Import" or "Export" or "Experimental" ? Visibility.Collapsed : Visibility.Visible;
        if (Other.Visibility == Visibility.Visible)
        {
            SectionTitle.Content = page.Translate(selected);
            SectionTitle.IsTabStop = selected == "Subscription";
            AutomationProperties.SetName(SectionTitle, page.Translate(selected));
            Description.Text = selected switch
            {
                "Subscription" => page.Translate("To manage billing, open Settings in the web app."),
                "Security" => page.Translate("To manage two-factor authentication or change your password, open Settings → Security in the web app."),
                _ => $"{links[selected].Tag}. Open Settings in the web app to use this section.",
            };
        }
        if (page.Importing || page.ChoosingFree || page.SendingInvite) return;
        Scroll.ChangeView(null, 0, null, true);
        ShowDetails();
    }
}
