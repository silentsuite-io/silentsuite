// SPDX-License-Identifier: AGPL-3.0-only
using System.Collections.ObjectModel;
using System.Globalization;
using Windows.System;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class CalendarSection : Section
{
    // All of the month and of the weeks at its ends, as the sidebar shows it.
    private DayEvents[] days = [];
    private DateOnly shownDay; // The one that `days` were read for.
    private RadioButton shownView;
    private RadioButton view;
    private DateOnly day = Dates.Today; // The day the period on screen is around.
    private object? lastOpened; // The button the editor was opened from.
    private int latestRequest;
    private readonly ObservableCollection<EventLine> results = [];
    private Occurrence[]? matches;
    private string? openedResult;
    private int searchRequest;

    internal CalendarSection(CoreClient core, MainPage page) : base(core, page)
    {
        InitializeComponent();
        PeriodTitle.Click += (_, _) =>
        {
            OpenPicker();
            DatePickerFlyout.ShowAt(Caption);
        };
        DatePickerFlyout.Closed += (_, _) => PickerArrow.Symbol = "chevron-down";
        Results.ItemsSource = results;
        Loaded += (_, _) => ShowProviders();
        Month.DayPicked += date =>
        {
            if (Page.IsEditing) return;
            day = date;
            WeekItem.IsChecked = true;
            WeekItem.Focus(FocusState.Programmatic);
        };
        Week.HasArmedTask = () => Page.HasArmedTask;
        Week.NewRequested += (start, end) =>
        {
            if (!Page.PlaceArmedTask(start)) NewEvent(start, end);
        };
        Week.MoveRequested += OnMove;
        view = shownView = WeekItem;
        WeekItem.IsChecked = true;
        MenuItem.EnableNavigation(ViewMenu, ViewButton);
        WeekChoice.Click += (_, _) => WeekItem.IsChecked = true;
        MonthChoice.Click += (_, _) => MonthItem.IsChecked = true;
        AgendaChoice.Click += (_, _) => AgendaItem.IsChecked = true;
        foreach (var choice in new[] { WeekItem, MonthItem, AgendaItem })
        {
            choice.Checked += (_, _) =>
            {
                view = choice;
                GoTo(day);
            };
        }
        ShowTitle();
    }

    // Another day, other events or other calendars.
    internal event Action? Shown;

    internal DateOnly Day => day;
    internal bool CanPlace => view == WeekItem && shownView == WeekItem && day == shownDay && days.Length > 0;
    internal WeekView GridWeek => Week;

    internal DateOnly FirstDay => Dates.StartOfWeek(FirstOfMonth(day));

    private protected override Button New => NewButton;
    private protected override CoreChange CollectionsChange => CoreChange.Calendars;
    private protected override CoreChange ItemsChange => CoreChange.Events;

    private protected override async Task<Collection[]> ReadCollections()
    {
        // Keep metadata and permissions in the same versioned read, including count-only changes.
        var calendars = await Core.Calendars();
        var writable = calendars.Any(c => c.Provider is null && c.CanWrite);
        return [.. calendars.Select(c => ListFor(
            new ItemList(c.Id, c.Name, c.Color, c.Provider is null && c.CanWrite), writable, c.Provider))];
    }

    internal bool CanShowProviders => !Page.IsLocked &&
        Page.TaskSession is SessionState.SignedIn { Access: not AccountAccess.Unconfirmed };

    private string? proposalLanguage;

    internal void ShowProviders()
    {
        var rows = ProviderRows.Children;
        var hasProposals = false;
        var index = 0;
        if (CanShowProviders)
        {
            foreach (var list in Collections)
            {
                if (list.Provider is not { } status) continue;
                // The core includes this suffix on real stale snapshots for plain list consumers.
                const string suffix = " (out of date)";
                var label = status.Stale && list.Name.EndsWith(suffix, StringComparison.Ordinal)
                    ? list.Name[..^suffix.Length] : list.Name;
                if (string.IsNullOrWhiteSpace(label)) label = Page.Translate("Connected calendar");
                var hint = status.Stale ? Page.Translate("Out of date · View only") : Page.Translate("View only");
                if (status.Replica is { } replica && ReplicaFreshness(replica) is { } freshness)
                    hint = $"{freshness} · {hint}";
                if (status.Pending > 0) hint += $" · {Page.Translate("Pending changes")} ({status.Pending})";

                // Preserve keyboard focus on a count-only refresh or a toggle from either location.
                var row = index < rows.Count ? (StackPanel)rows[index] : null;
                if (row is null || row.Children[0] is not CheckBox box || (string)box.Tag != list.Id)
                {
                    if (row is not null) rows.RemoveAt(index);
                    row = new StackPanel { Spacing = 4 };
                    box = new CheckBox { Tag = list.Id, HorizontalAlignment = HorizontalAlignment.Stretch };
                    box.Content = ((DataTemplate)Resources["ProviderLabel"]).LoadContent();
                    AutomationProperties.SetAutomationId(box, $"ProviderCalendar{index}");
                    box.Checked += OnProviderChanged;
                    box.Unchecked += OnProviderChanged;
                    row.Children.Add(box);
                    rows.Insert(index, row);
                }
                var text = (TextBlock)box.Content;
                ((Run)text.Inlines[0]).Text = label;
                ((Run)text.Inlines[1]).Text = "  " + hint;
                box.IsChecked = list.IsShown;
                AutomationProperties.SetName(box, label);
                AutomationProperties.SetHelpText(box, hint);

                // Keep proposal text outside the visibility toggle, including for screen readers.
                var child = 1;
                if (status.Replica is { } source)
                {
                    foreach (var proposal in source.Proposals)
                    {
                        var id = $"ProviderCalendar{index}Proposal{child}";
                        if (child == row.Children.Count)
                        {
                            var block = new TextBlock { TextWrapping = TextWrapping.Wrap };
                            AutomationProperties.SetAutomationId(block, id);
                            row.Children.Add(new StackPanel { Margin = new Thickness(32, 0, 8, 0), Children = { block } });
                        }
                        var group = (StackPanel)row.Children[child++];
                        ((TextBlock)group.Children[0]).Text = ProposalText(proposal);
                        ShowChoices(group, box, id, status, proposal);
                    }
                }
                while (row.Children.Count > child) row.Children.RemoveAt(row.Children.Count - 1);
                hasProposals |= child > 1;
                index++;
            }
        }
        while (rows.Count > index) rows.RemoveAt(rows.Count - 1);
        proposalLanguage = Page.AppLanguage;
        ProviderArea.MaxHeight = hasProposals ? 208 : 112;
        ProviderArea.Visibility = VisibleIf(index > 0);
    }

    private void ShowChoices(StackPanel group, CheckBox box, string id, ProviderStatus status, ReplicaProposal proposal)
    {
        var eligible = Page.CanReview(status, proposal);
        // Keep keyboard focus through ordinary refreshes. Never retarget a button to a different review.
        if (group.Tag is ReplicaReview previous)
        {
            if (eligible && proposalLanguage == Page.AppLanguage && ReferenceEquals(previous.Owner, Page.TaskSession)
                && previous.SameProposal(proposal)) return;
            group.Children.RemoveAt(1);
            group.Tag = null;
        }
        if (!eligible) return;
        var review = new ReplicaReview(Page.TaskSession, (string)box.Tag, proposal);
        group.Tag = review;
        var choices = new Grid { ColumnSpacing = 8 };
        choices.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto, MaxWidth = 200 });
        choices.ColumnDefinitions.Add(new ColumnDefinition());
        group.Children.Add(choices);
        AddChoice(false);
        if (proposal.CanApply) AddChoice(true);

        void AddChoice(bool apply)
        {
            var label = Page.Translate(apply ? "Apply my change" : "Keep provider version");
            var button = new Button
            {
                Style = (Style)Application.Current.Resources["QuietButton"],
                HorizontalAlignment = HorizontalAlignment.Left, MinHeight = 28, Padding = new Thickness(2),
                Content = new TextBlock { Text = label, TextWrapping = TextWrapping.Wrap,
                    TextDecorations = Windows.UI.Text.TextDecorations.Underline }
            };
            AutomationProperties.SetName(button, label);
            AutomationProperties.SetAutomationId(button, id + (apply ? "Apply" : "Keep"));
            Grid.SetColumn(button, apply ? 1 : 0);
            choices.Children.Add(button);
            button.Click += async (_, _) =>
            {
                if (!button.IsLoaded || !ReferenceEquals(group.Tag, review)) return;
                var details = $"{AutomationProperties.GetName(box)}\n{ProposalText(proposal)}";
                await Page.ResolveReplica(this, review, details, apply);
                if (!IsLoaded || !ReferenceEquals(Page.TaskSession, review.Owner) || Page.IsLocked || Page.IsEditing) return;
                if (button.IsLoaded && ReferenceEquals(group.Tag, review)) button.Focus(FocusState.Keyboard);
                else if (box.IsLoaded) box.Focus(FocusState.Keyboard);
            };
        }
    }

    private string ProposalText(ReplicaProposal proposal)
    {
        var state = proposal.Paused ? "Paused" : proposal.State switch
        {
            "queued" => "Waiting for provider",
            "conflict" => "Conflict",
            "denied" => "Permission denied",
            "unsupported" => "Unsupported change",
            "needs-confirmation" => "Needs confirmation",
            _ => proposal.State
        };
        var lines = new List<string>
        {
            $"{proposal.Title} · {Page.Translate(proposal.Action)} · {Page.Translate(state)}"
        };
        if (proposal.State != "queued")
        {
            foreach (var change in proposal.Changes)
            {
                var field = change.Field switch
                {
                    "SUMMARY" => "Title",
                    "LOCATION" => "Location",
                    "DESCRIPTION" => "Notes",
                    "DTSTART" => "Start",
                    "DTEND" => "End",
                    _ => change.Field
                };
                var value = change.Proposed ?? Page.Translate("(empty)");
                var proposed = string.Format(Page.Translate("Proposed {0}"), value);
                var line = $"{Page.Translate(field)} · {proposed}";
                if (change.Provider is { } provider)
                {
                    var current = provider.Value ?? Page.Translate("(empty)");
                    line += " · " + string.Format(Page.Translate("Provider {0}"), current);
                }
                lines.Add(line);
            }
        }
        if (proposal.Occurrence is { } occurrence)
            lines.Add(string.Format(Page.Translate("Occurrence {0}"), occurrence));
        return string.Join(Environment.NewLine, lines);
    }

    private string? ReplicaFreshness(ReplicaStatus replica)
    {
        if (replica.State != "active")
            return replica.State switch
            {
                "initializing" or "paused" or "disconnected" => Page.Translate(replica.State),
                _ => null
            };

        if (replica.LastConfirmedExchange is null) return Page.Translate("Awaiting first exchange");
        if (!DateTimeOffset.TryParse(replica.LastConfirmedExchange, CultureInfo.InvariantCulture,
                DateTimeStyles.None, out var stamp)) return null;
        var local = TimeZoneInfo.TryFindSystemTimeZoneById(Dates.Zone, out var zone)
            ? TimeZoneInfo.ConvertTime(stamp, zone).DateTime : stamp.LocalDateTime;
        return $"{Page.Translate("Last confirmed exchange")} {Dates.Date(DateOnly.FromDateTime(local), "d")} {Dates.Time(local)}";
    }

    private void OnProviderChanged(object sender, RoutedEventArgs e)
    {
        var box = (CheckBox)sender;
        var list = Collections.FirstOrDefault(c => c.Provider is not null && c.Id == (string)box.Tag);
        if (list is null || list.IsShown == box.IsChecked) return; // Rendering or sidebar update.
        if (!IsLoaded || !CanShowProviders || Page.IsEditing)
        {
            box.IsChecked = list.IsShown;
            return;
        }
        list.IsShown = box.IsChecked == true;
        Toggle(list);
        Page.ShowCollections(this);
    }

    internal override async Task<EditorForm?> FormFor(WaitingChange change)
    {
        if (change.Content is not WaitingContent.ForEvent kept) return null;
        EventDetails? details = null;
        try
        {
            if (kept.OccurrenceId is { } id) details = await Core.EventDetails(id);
        }
        catch (CoreException.NotFound) when (kept.Draft is not null)
        {
            // It is gone, so this becomes a new event.
        }
        if (kept.Draft is null && details is null) return null;
        var draft = kept.Draft ?? details!.Draft;
        if (kept.Draft is not null && details is not null && MustMove(details.Draft.CalendarId, details.CanWrite))
        {
            // A new event has no existing categories for the core to preserve.
            draft = draft with { Labels = draft.Labels ?? details.Draft.Labels };
            details = null;
        }
        // A kept draft from an older version called stored patterns Custom.
        if (details?.Draft.Repeat is RepeatRule.Pattern pattern && draft.Repeat is RepeatRule.Custom)
            draft = draft with { Repeat = pattern };
        // A new event has no original rule to supply the calendar days. As in the core,
        // never restart a single occurrence or invent a day pattern when the series is gone.
        var lostPattern = details is null && draft.Repeat is RepeatRule.Pattern;
        if (lostPattern || (details is null && kept.Scope == EditScope.ThisOccurrence))
            draft = draft with { Repeat = new RepeatRule.Never() };
        // The occurrence and the draft fit this version. Without one the next save is a conflict.
        if (details is not null) details = details with { Revision = kept.Revision ?? "" };
        return new EventForm(Core, Collections, details, draft, kept.ScheduleReplaced || lostPattern,
            keptDraft: kept.Draft is not null);
    }

    private protected override async Task LoadItems()
    {
        var (request, wanted, requestedView) = (++latestRequest, day, view);
        var answer = await Core.Days(FirstDay.ToCivil(), MonthView.DayCount, Dates.Zone);
        // The user may have gone on meanwhile.
        if (request != latestRequest) return;
        (days, shownDay, shownView) = (answer, wanted, requestedView);
        ShowItems();
        if (!string.IsNullOrWhiteSpace(SearchBox.Text)) await Search();
    }

    private void OnSearchKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        OpenSearch();
    }

    private void OnOpenSearch(object sender, RoutedEventArgs e) => OpenSearch();

    private void OpenSearch()
    {
        if (Page.IsEditing || Page.IsLocked) return;
        NavigationBar.Opacity = 0;
        NavigationBar.IsEnabled = false;
        SearchPanel.Visibility = Visibility.Visible;
        SearchBox.Focus(FocusState.Keyboard);
    }

    private void OnCloseSearch(object sender, RoutedEventArgs e) => CloseSearch();

    private void CloseSearch()
    {
        ++searchRequest;
        SearchBox.Text = "";
        matches = null;
        ShowResults();
        SearchPanel.Visibility = Visibility.Collapsed;
        NavigationBar.Opacity = 1;
        NavigationBar.IsEnabled = true;
        SearchButton.Focus(FocusState.Keyboard);
    }

    private void OnSearchInput(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key == VirtualKey.Escape)
        {
            CloseSearch();
            e.Handled = true;
        }
        else if (e.Key == VirtualKey.Down && SearchBox.FocusState != FocusState.Unfocused && results.Count > 0)
        {
            e.Handled = Lines.Focus(Results, results[0].Id);
        }
    }

    private void OnSearch(object sender, TextChangedEventArgs e)
    {
        matches = null;
        ShowResults();
        Page.Try(Search);
    }

    private async Task Search()
    {
        var request = ++searchRequest;
        var query = SearchBox.Text.Trim();
        if (query.Length == 0) return;
        var found = await Core.SearchEvents(query, Dates.Today.ToCivil(), Dates.Zone);
        if (request != searchRequest) return;
        matches = found;
        ShowResults();
    }

    private void ShowResults()
    {
        SearchResults.Visibility = VisibleIf(matches is not null);
        if (matches is null && results.Count == 0)
        {
            NoResults.Visibility = Visibility.Collapsed;
            return;
        }
        var shown = Collections.Where(calendar => calendar.IsShown).ToDictionary(calendar => calendar.Id);
        EventLine[] lines = [.. (matches ?? []).Where(item => shown.ContainsKey(item.CalendarId))
            .Select(item => EventLine.For(item, shown[item.CalendarId]))];
        Lines.KeepFocus(Results, () => Lines.Update(results, lines));
        Results.Visibility = VisibleIf(lines.Length != 0);
        NoResults.Visibility = VisibleIf(matches is not null && lines.Length == 0);
    }

    private void OnResult(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is not EventLine line || Page.IsEditing) return;
        Page.Try(async () =>
        {
            var owner = Page.TaskSession;
            var details = await Core.EventDetails(line.Id);
            if (!IsLoaded || Page.IsLocked || Page.IsEditing || !ReferenceEquals(owner, Page.TaskSession) ||
                !results.Contains(line)) return;
            openedResult = line.Id;
            GoTo(line.Date);
            ShowEvent(details);
        });
    }

    internal void GoTo(DateOnly newDay)
    {
        day = newDay;
        ShowTitle();
        Shown?.Invoke();
        Page.WeekChanged();
        Page.Try(LoadItems);
    }

    internal void ApplySettings(DateOnly oldToday) => GoTo(day == oldToday ? Dates.Today : day);

    internal void GoToMonth(int direction) => GoTo(FirstOfMonth(day).AddMonths(direction));

    private static DateOnly FirstOfMonth(DateOnly day) => new(day.Year, day.Month, 1);

    // The colors of what is shown on a day, each once.
    internal Brush[] BrushesOf(DateOnly date)
    {
        var at = date.DayNumber - Dates.StartOfWeek(FirstOfMonth(shownDay)).DayNumber;
        if (at < 0 || at >= days.Length) return [];
        var used = days[at].Occurrences.Select(item => item.CalendarId).ToHashSet();
        return [.. Collections.Where(c => c.IsShown && used.Contains(c.Id)).Select(c => (Brush)c.Brush).Distinct()];
    }

    private void OnPickerKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Escape || PickerYear.IsDropDownOpen) return;
        e.Handled = true;
        DatePickerFlyout.Hide();
        PeriodTitle.Focus(FocusState.Keyboard);
    }

    private void OpenPicker()
    {
        PickerArrow.Symbol = "chevron-up";
        AutomationProperties.SetName(PickerYear, Page.Translate("Year"));
        ShowYears();
        PickerMonths.Children.Clear();
        var culture = CultureInfo.GetCultureInfo(Page.AppLanguage);
        for (var index = 0; index < 12; index++)
        {
            var month = index + 1;
            var name = culture.DateTimeFormat.GetMonthName(month);
            var selected = month == day.Month;
            var button = new Button
            {
                Content = name[..Math.Min(name.Length, 3)],
                Style = (Style)Application.Current.Resources[selected ? "MainButton" : "QuietButton"],
                CornerRadius = new CornerRadius(12),
                HorizontalAlignment = HorizontalAlignment.Stretch,
                Padding = new Thickness(6, 0, 6, 0),
                FontSize = 12,
            };
            AutomationProperties.SetAutomationId(button, $"PickerMonth{month}");
            AutomationProperties.SetName(button, name);
            if (selected) AutomationProperties.SetItemStatus(button, "Selected");
            button.Click += (_, _) =>
            {
                DatePickerFlyout.Hide();
                if (Page.IsEditing) return;
                GoTo(new DateOnly(day.Year, month, 1));
                PeriodTitle.Focus(FocusState.Programmatic);
            };
            Grid.SetRow(button, index / 3);
            Grid.SetColumn(button, index % 3);
            PickerMonths.Children.Add(button);
        }
    }

    private void OnYearChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!int.TryParse(PickerYear.SelectedItem as string, out var year) || year == day.Year || Page.IsEditing) return;
        GoTo(new DateOnly(year, day.Month, 1));
        // Recenter only after the combo box has committed its selection.
        DispatcherQueue.TryEnqueue(ShowYears);
    }

    private void ShowYears()
    {
        // Leave room for the weeks before and after the month in the grid.
        var first = Math.Max(2, day.Year - 10);
        var last = Math.Min(9998, day.Year + 10);
        PickerYear.SelectionChanged -= OnYearChanged;
        PickerYear.ItemsSource = Enumerable.Range(first, last - first + 1).Select(year => year.ToString()).ToArray();
        PickerYear.SelectedIndex = day.Year - first;
        PickerYear.SelectionChanged += OnYearChanged;
    }

    private void ShowTitle()
    {
        var culture = CultureInfo.CurrentCulture;
        var (start, end) = (Dates.StartOfWeek(day), Dates.StartOfWeek(day).AddDays(6));
        PeriodLabel.Text = view != WeekItem ? day.ToString("Y", culture)
            : start.Year != end.Year ? $"{start:MMMM d, yyyy} – {end:MMMM d, yyyy}"
            : start.Month != end.Month ? $"{start:MMMM d} – {end:MMMM d, yyyy}"
            : $"{start:MMMM d}–{end:d, yyyy}";
        AutomationProperties.SetName(PeriodTitle, PeriodLabel.Text);
        Badge.Visibility = VisibleIf(view == WeekItem);
        Caption.ColumnSpacing = view == WeekItem ? 8 : 4;
        AgendaItem.Visibility = VisibleIf(view == AgendaItem);
        WeekNumber.Text = $"Week {(start.AddDays(3).DayOfYear - 1) / 7 + 1}";
        var zone = Dates.Zone;
        var local = TimeZoneInfo.TryFindSystemTimeZoneById(zone, out var found) ? found : TimeZoneInfo.Local;
        var offset = local.GetUtcOffset(day.ToDateTime(new TimeOnly(12, 0)));
        var minutes = offset.Minutes == 0 ? "" : $":{Math.Abs(offset.Minutes):00}";
        Zone.Text = $"Times in {zone} (GMT{(offset < TimeSpan.Zero ? "−" : "+")}{Math.Abs(offset.Hours)}{minutes})";
        ToolTipService.SetToolTip(Zone, Zone.Text);
        ArrangeCaption();
    }

    private double toolbarWidth;

    private void OnLayoutChanged(object sender, SizeChangedEventArgs e)
    {
        toolbarWidth = e.NewSize.Width;
        ArrangeCaption();
    }

    private void ArrangeCaption()
    {
        if (toolbarWidth == 0) return;
        NewLabel.Visibility = VisibleIf(XamlRoot?.Size.Width >= 1024);
        // Keep the date, week and time zone together. A range across years takes more space.
        var available = new Windows.Foundation.Size(float.PositiveInfinity, float.PositiveInfinity);
        double WidthOf(FrameworkElement element)
        {
            element.Measure(available);
            return element.DesiredSize.Width;
        }
        var navigation = WidthOf(TodayButton) + WidthOf(PreviousButton) + WidthOf(NextButton) + 3 * Toolbar.ColumnSpacing;
        var titleSpace = toolbarWidth - navigation - WidthOf(Badge) - 2 * Caption.ColumnSpacing;
        PeriodLabel.MaxWidth = Math.Max(100, titleSpace - PeriodTitle.Padding.Left - PeriodTitle.Padding.Right - 22);
        var wrap = navigation + WidthOf(Caption) + Toolbar.ColumnSpacing + WidthOf(Actions) > toolbarWidth;
        // The extra views menu goes in the spare space beside the web controls.
        Grid.SetColumn(ViewButton, wrap ? 1 : 0);
        Grid.SetColumn(ViewActions, wrap ? 0 : 1);
        Grid.SetRow(Actions, wrap ? 1 : 0);
        Grid.SetColumn(Actions, wrap ? 0 : 4);
        Grid.SetColumnSpan(Actions, wrap ? 5 : 1);
        Actions.Margin = new Thickness(0, wrap ? 8 : 0, 0, 0);
        Grid.SetColumnSpan(Caption, wrap ? 2 : 1);
    }

    private void Step(int direction) => GoTo(
        view == WeekItem ? day.AddDays(7 * direction) : day.AddMonths(direction));

    internal override void ShowItems()
    {
        ShowProviders();
        ShowResults();
        if (days.Length == 0) return;
        var focused = XamlRoot is null ? null : (FocusManager.GetFocusedElement(XamlRoot) as Button)?.Tag;
        var buttons = new EventButtons(
            Collections.Where(c => c.IsShown).ToDictionary(c => c.Id), OpenEvent, focused ?? lastOpened,
            (Style)Resources["EventButton"], Page.Holidays, Page.AppLanguage, Page.Translate("Public holidays"));
        if (!Page.IsEditing) lastOpened = null;

        var first = FirstOfMonth(shownDay);
        var from = Dates.StartOfWeek(first);
        Month.Visibility = VisibleIf(shownView == MonthItem);
        Week.Visibility = VisibleIf(shownView == WeekItem);
        Agenda.Visibility = VisibleIf(shownView == AgendaItem);
        if (shownView == MonthItem)
        {
            Month.Show(shownDay, days, buttons);
        }
        else if (shownView == WeekItem)
        {
            var start = Dates.StartOfWeek(shownDay).DayNumber - from.DayNumber;
            Week.Show(days[start..(start + 7)], buttons);
        }
        else
        {
            var start = first.DayNumber - from.DayNumber;
            Agenda.Show(shownDay, days[start..(start + DateTime.DaysInMonth(first.Year, first.Month))], buttons, Page);
        }
        Shown?.Invoke();
        Page.WeekChanged();
    }

    internal override void OnEditorClosed()
    {
        if (openedResult is null) base.OnEditorClosed();
        else if (!Lines.Focus(Results, openedResult)) SearchBox.Focus(FocusState.Programmatic);
        openedResult = null;
        ShowItems();
    }

    internal bool IsPending(EventDetails item) =>
        days.SelectMany(day => day.Occurrences).Concat(matches ?? [])
            .Any(row => row.Id == item.OccurrenceId && row.Revision == item.Revision && row.Waiting);

    private void OpenEvent(Occurrence item) => Page.Try(() => Open(item.Id));

    internal override async Task Open(string id)
    {
        var owner = Page.TaskSession;
        var details = await Core.EventDetails(id);
        if (Page.IsLocked || Page.IsEditing || !ReferenceEquals(owner, Page.TaskSession)) return;
        lastOpened = XamlRoot is null ? null : (FocusManager.GetFocusedElement(XamlRoot) as Button)?.Tag;
        ShowEvent(details);
    }

    private void ShowEvent(EventDetails details)
    {
        var form = new EventForm(Core, Collections, details, details.Draft);
        // Only the core can match a generated event to a contact. Neither the
        // calendar name nor the title is an identity.
        string? Match() => days.SelectMany(day => day.Occurrences).Concat(matches ?? [])
            .FirstOrDefault(row => row.Id == details.OccurrenceId && row.Revision == details.Revision)?.BirthdayOf;
        Page.Edit(form);
        if (Match() is not { } id) return;
        var owner = Page.TaskSession;
        Page.Try(async () =>
        {
            var visible = await Page.VisibleContact(owner, id);
            if (Page.IsLocked || !ReferenceEquals(owner, Page.TaskSession)) return;
            form.ShowBirthday(Page, visible, () =>
                Page.OpenBirthdayContact(owner, visible && Match() == id ? id : null));
        });
    }

    private void OnMove(Occurrence item, DateTime start, DateTime end) => Page.Try(async () =>
    {
        var details = await Core.EventDetails(item.Id);
        if (Page.IsEditing || view != WeekItem) return;
        if (details.Revision != item.Revision || !details.CanWrite || details.Draft.Span is not EventSpan.Timed original)
        {
            Page.Tell("This event has changed. Open it again.");
            return;
        }
        // The grid uses display time. Never reinterpret it in an imported event's original zone.
        if (original.Zone is { } zone && zone != Dates.Zone)
        {
            if (!TimeZoneInfo.TryFindSystemTimeZoneById(zone, out var target)
                || !TimeZoneInfo.TryFindSystemTimeZoneById(Dates.Zone, out var local)
                || local.IsInvalidTime(start) || local.IsInvalidTime(end))
            {
                Page.Tell("Open this event to change its time.");
                return;
            }
            start = TimeZoneInfo.ConvertTime(start, local, target);
            end = TimeZoneInfo.ConvertTime(end, local, target);
        }
        var span = new EventSpan.Timed(start.ToCivilTime(), end.ToCivilTime(), original.Zone);
        lastOpened = (item.Id, ((EventSpan.Timed)item.Span).Start.Date);
        Page.Edit(new EventForm(Core, Collections, details, details.Draft with { Span = span }));
    });

    private void NewEvent(DateTime start, DateTime end)
    {
        var calendar = DefaultCollection;
        if (calendar is null || Page.IsEditing) return;
        Page.Edit(new EventForm(Core, Collections, null, new EventDraft(
            CalendarId: calendar, Title: "", Location: "", Description: "",
            Span: new EventSpan.Timed(
                start.ToCivilTime(), end.ToCivilTime(), Dates.Zone),
            Repeat: new RepeatRule.Never(), Labels: null, Reminders: ReminderDraft.Defaults(Dates.Settings?.DefaultReminder))));
    }

    // Keyboard shortcuts reach these also while the editor covers the calendar.
    private void OnPrevious(object sender, RoutedEventArgs e) => MainPage.Unless(Page.IsEditing, () => Step(-1));

    private void OnNext(object sender, RoutedEventArgs e) => MainPage.Unless(Page.IsEditing, () => Step(1));

    private void OnToday(object sender, RoutedEventArgs e) => MainPage.Unless(Page.IsEditing, () => GoTo(Dates.Today));

    private void OnNew(object sender, RoutedEventArgs e)
    {
        var now = Dates.Now;
        var start = now.Date.AddMinutes(DayLayout.Snap(now.Hour * 60 + now.Minute));
        NewEvent(start, start.AddHours(1));
    }

    private void OnMonthKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e) => Select(MonthItem, e);

    private void OnWeekKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e) => Select(WeekItem, e);

    private void OnAgendaKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e) =>
        Select(AgendaItem, e);

    private void Select(RadioButton choice, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        MainPage.Unless(Page.IsEditing, () => choice.IsChecked = true);
    }
}

internal sealed partial record EventLine(string Id, DateOnly Date, Brush Color, string Name, string Detail) : ILine
{
    internal static EventLine For(Occurrence item, Collection calendar)
    {
        var date = item.Span is EventSpan.Timed span ? span.Start.Date : ((EventSpan.AllDay)item.Span).FirstDay;
        var detail = $"{calendar.Name} · {Dates.Date(date.ToDate(), "MMM d, yyyy")}";
        if (EventButtons.StartOn(item, date) is { } time) detail += $", {time}";
        var title = string.IsNullOrWhiteSpace(item.Title) ? "Untitled" : item.Title;
        return new EventLine(item.Id, date.ToDate(), calendar.Brush, title, detail);
    }

    public override string ToString() => $"{Name}, {Detail}";
}
