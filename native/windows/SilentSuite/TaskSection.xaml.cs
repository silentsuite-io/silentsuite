// SPDX-License-Identifier: AGPL-3.0-only
using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

public sealed partial class TaskSection : Section
{
    internal const string DraftWarning = "Save or discard your task changes first.";
    private List<TaskHeading> headings = [];
    private TaskEntry[]? tasks;
    private string search = ""; // What `tasks` was found with.
    private string? lastOpened;
    private int latestRequest;
    private int latestOpen;
    private Border? rowHost;
    internal ItemEditor? InlineEditor { get; private set; }
    private bool adding;
    private DateOnly? quickDue;

    internal TaskSection(CoreClient core, MainPage page) : base(core, page)
    {
        InitializeComponent();
        Grouped.Source = headings;
        List.ItemsSource = Grouped.View;
        Unloaded += (_, _) => latestOpen++;
        MenuItem.EnableNavigation(DueMenu, DueButton);
        ActualThemeChanged += (_, _) => ShowItems();
    }

    private protected override Button New => NewButton;
    private protected override CoreChange CollectionsChange => CoreChange.Tasks;
    private protected override CoreChange ItemsChange => CoreChange.Tasks;

    private protected override async Task<Collection[]> ReadCollections() => Lists(await Core.TaskLists());

    private protected override async Task LoadItems()
    {
        var (request, typed, saved) = (++latestRequest, SearchBox.Text, SavedChanges());
        var answer = await Core.Tasks(typed, Dates.Today.ToCivil(), Dates.Zone);
        if (request != latestRequest) return;
        (tasks, search) = (answer, typed);
        OnRead(saved);
        Page.OnTasksLoaded();
        ShowItems();
        if (InlineEditor is not null) return;
        var takenBack = answer.Select(task => (task.Id, task.Revision)).Intersect(saved).ToHashSet();
        if (takenBack.Count > 0) Lines.KeepFocus(List, () => Renew(takenBack));
    }

    // A tick can be taken back before any list had it. Then the line is the same as before, but not its box.
    private void Renew(HashSet<(string, string)> versions)
    {
        foreach (var heading in headings)
        {
            for (var i = 0; i < heading.Count; i++)
            {
                if (versions.Contains((heading[i].Id, heading[i].Revision))) heading[i] = heading[i] with { };
            }
        }
    }

    internal override void ShowItems()
    {
        UpdateQuickAdd();
        // Keep the row attached even if a sync moves or removes it. CloseRow renders the latest snapshot.
        if (tasks is null || InlineEditor is not null) return;
        var shown = Collections.Where(c => c.IsShown).ToDictionary(c => c.Id);
        // The core has them in the order of the headings.
        var showsCompleted = CompletedButton.IsChecked == true || !string.IsNullOrWhiteSpace(search);
        var showsCancelled = CancelledButton.IsChecked == true || !string.IsNullOrWhiteSpace(search);
        var visible = tasks.Where(task => shown.ContainsKey(task.ListId)).ToLookup(task => task.Group);
        CompletedButton.Content = $"Completed · {visible[TaskGroup.Completed].Count()}";
        CancelledButton.Content = $"Cancelled · {visible[TaskGroup.Cancelled].Count()}";
        var now = visible.Where(group => (showsCompleted || group.Key != TaskGroup.Completed)
            && (showsCancelled || group.Key != TaskGroup.Cancelled)).ToArray();
        Lines.KeepFocus(List, () =>
        {
            TaskLine[] Rows(IGrouping<TaskGroup, TaskEntry> group) =>
                [.. group.Select(task => TaskLine.For(task, shown[task.ListId], ActualTheme == ElementTheme.Dark, Page))];

            // WinUI can leave blank slots when an earlier group appears during sync.
            // Replace the grouped view together, but retain row containers for normal edits.
            if (!headings.Select(h => h.Group).SequenceEqual(now.Select(group => group.Key)))
            {
                headings = [.. now.Select(group => new TaskHeading(group.Key, Rows(group)))];
                Grouped.Source = headings;
                List.ItemsSource = Grouped.View;
            }
            else
            {
                for (var i = 0; i < now.Length; i++) Lines.Update(headings[i], Rows(now[i]));
            }
        });
        EmptyText.Text = string.IsNullOrWhiteSpace(search) ? "No tasks" : "No tasks match your search";
        EmptyText.Visibility = VisibleIf(headings.Count == 0 && !Page.IsLocked);
    }

    internal override void OnEditorClosed()
    {
        if (!Page.IsLocked && !Lines.Focus(List, lastOpened)) base.OnEditorClosed();
        lastOpened = null;
    }

    internal override async Task<EditorForm?> FormFor(WaitingChange change)
    {
        if (change.Content is not WaitingContent.ForTask kept) return null;
        TaskDetails? details = null;
        try
        {
            if (kept.TaskId is { } id) details = await Core.TaskDetails(id);
        }
        catch (CoreException.NotFound) when (kept.Draft is not null)
        {
            // It is gone, so this becomes a new task.
        }
        if (kept.Draft is not null && details is not null && MustMove(details.Draft.ListId, details.CanWrite)) details = null;
        // The draft fits this version. Without one the next save is a conflict.
        if (kept.Draft is not null && details is not null) details = details with { Revision = kept.Revision ?? "" };
        return new TaskForm(Core, Collections, details, kept.Draft ?? details!.Draft);
    }

    private void OnOpen(object sender, ItemClickEventArgs e)
    {
        if (e.ClickedItem is not TaskLine line) return;
        if (line.Expanded && FocusManager.GetFocusedElement(XamlRoot) is not ListViewItem) return;
        if (!LeaveRow() || line.Expanded) return;
        Page.Try(() => Expand(line));
    }

    internal async Task<bool> CurrentVersion(TaskLine line, string listId)
    {
        var snapshot = tasks?.FirstOrDefault(task => task.Id == line.Id);
        // A late search or an old access state can leave a stale list after the account is writable again.
        if (snapshot is null or { CanWrite: false })
            snapshot = (await Core.Tasks("", Dates.Today.ToCivil(), Dates.Zone)).FirstOrDefault(task => task.Id == line.Id);
        if (lastOpened != line.Id || InlineEditor is null || IsChanging(line.Id, line.Revision)) return false;
        if (snapshot is { CanWrite: false } || !Collections.Any(list => list.Id == listId && list.CanWrite && list.IsShown))
            throw new CoreException.ReadOnly();
        return snapshot is not null && snapshot.Revision == line.Revision && snapshot.ListId == listId && !snapshot.Waiting;
    }

    // A refused or conflicting draft can still be in the queue after its optimistic row is gone.
    internal async Task<bool> HasPendingChange(string id) => (await Core.WaitingChanges()).Any(change =>
        change.Content is WaitingContent.ForTask task && task.TaskId == id);

    private async Task Expand(TaskLine line)
    {
        if (Page.IsEditing || Page.IsLocked || IsChanging(line.Id, line.Revision)) return;
        var request = ++latestOpen;
        var owner = Page.TaskSession;
        var details = await Core.TaskDetails(line.Id);
        if (details.CanWrite && !line.Waiting && await HasPendingChange(line.Id))
            details = details with { CanWrite = false };
        if (!IsLoaded || Page.IsEditing || Page.IsLocked || request != latestOpen || owner != Page.TaskSession
            || IsChanging(line.Id, line.Revision) || !List.Items.Contains(line)) return;
        if (details.TaskId != line.Id || details.Revision != line.Revision)
        {
            Page.Tell("This task changed. Open it again.");
            await LoadItems();
            return;
        }
        Page.Edit(new TaskExpansion(Core, this, Page, owner as SessionState.SignedIn, line, details));
    }

    internal void Host(TaskLine line, ItemEditor editor)
    {
        lastOpened = line.Id;
        InlineEditor = editor;
        SearchBox.IsReadOnly = true;
        UpdateQuickAdd();
        var group = headings.First(h => h.Group == line.Group);
        var expanded = line with { Expanded = true };
        group[group.IndexOf(line)] = expanded;
        List.ScrollIntoView(expanded);
    }

    // Virtualized rows can be recycled. The editor belongs to this task, never to its container.
    private void OnHostLoaded(object sender, RoutedEventArgs e) => Attach((Border)sender);
    private void OnHostChanged(FrameworkElement sender, DataContextChangedEventArgs args) => Attach((Border)sender);

    private void Attach(Border host)
    {
        if (host == rowHost && host.DataContext is not TaskLine { Expanded: true })
        {
            host.Child = null;
            rowHost = null;
        }
        if (InlineEditor is null || host.DataContext is not TaskLine { Expanded: true } line || line.Id != lastOpened
            || host == rowHost) return;
        if (rowHost is not null) rowHost.Child = null;
        rowHost = host;
        if (!Page.IsLocked) host.Child = InlineEditor;
    }

    // Keep only the open editor reachable. The frozen list may still hold other tasks from before the lock.
    internal void ShowLock(bool locked)
    {
        if (locked == (LockedPane.Visibility == Visibility.Visible)) return;
        if (!locked) LockedHost.Child = null;
        TaskHeader.Visibility = QuickBar.Visibility = SearchBox.Visibility = List.Visibility =
            GroupButtons.Visibility = VisibleIf(!locked);
        EmptyText.Visibility = VisibleIf(!locked && headings.Count == 0);
        LockedPane.Visibility = VisibleIf(locked);
        if (locked)
        {
            if (rowHost is not null) rowHost.Child = null;
            LockedHost.Child = InlineEditor;
        }
        else
        {
            if (rowHost is not null && rowHost.Child is null) rowHost.Child = InlineEditor;
            if (InlineEditor is not null) ScrollToRow();
        }
    }

    private void ScrollToRow() => List.ScrollIntoView(List.Items.OfType<TaskLine>().First(line => line.Expanded));

    internal bool LeaveRow()
    {
        if (InlineEditor is null) return true;
        if (InlineEditor.IsSaving || InlineEditor.HasUnsavedText)
        {
            Page.Tell(DraftWarning);
            if (!Page.IsLocked) ScrollToRow();
            return false;
        }
        Page.CloseEditor();
        return true;
    }

    internal void CloseRow()
    {
        LockedHost.Child = null;
        if (rowHost is not null) rowHost.Child = null;
        rowHost = null;
        InlineEditor = null;
        SearchBox.IsReadOnly = false;
        ShowItems();
    }

    internal bool CanMove(TaskDetails task) =>
        task.CanWrite && !task.HasRelations && !IsChanging(task.TaskId, task.Revision)
        && tasks?.Any(t => t.Id == task.TaskId && t.Revision == task.Revision
            && t.ListId == task.Draft.ListId && t.CanWrite && !t.Waiting) == true;

    internal override async Task Open(string id)
    {
        if (!LeaveRow()) return;
        var request = ++latestOpen;
        var owner = Page.TaskSession;
        var details = await Core.TaskDetails(id);
        if (!ReferenceEquals(owner, Page.TaskSession)) return;
        if (Page.IsEditing || request != latestOpen || Page.IsLocked || !Page.IsLoaded) return;
        lastOpened = id;
        Page.Edit(new TaskForm(Core, Collections, details, details.Draft));
    }

    private static TaskDraft NewDraft(string list, string title, DateOnly? due) => new(
        ListId: list, Title: title, Notes: "", Place: "", Link: "", Start: null,
        Due: due is { } day ? new TaskDate.Day(day.ToCivil()) : null, Priority: null,
        Progress: TaskProgress.NeedsAction, Percent: 0, Labels: [], Reminder: new TaskReminder.Off());

    private void OnNew(object sender, RoutedEventArgs e)
    {
        if (!LeaveRow() || DefaultCollection is not { } list || Page.IsEditing) return;
        Page.Edit(new TaskForm(Core, Collections, null, NewDraft(list, "", null)));
    }

    private void UpdateQuickAdd()
    {
        var writable = DefaultCollection is not null && !Page.IsLocked;
        QuickTitle.IsEnabled = writable;
        QuickTitle.IsReadOnly = adding || InlineEditor is not null;
        DueButton.IsEnabled = QuickDate.IsEnabled = RemoveDue.IsEnabled = writable && !QuickTitle.IsReadOnly;
        AddButton.IsEnabled = writable && !QuickTitle.IsReadOnly && !string.IsNullOrWhiteSpace(QuickTitle.Text);
    }

    private void OnQuickText(object sender, TextChangedEventArgs e) => UpdateQuickAdd();

    private void OnQuickKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter || e.Handled) return;
        e.Handled = true;
        AddQuickTask();
    }

    private void OnAdd(object sender, RoutedEventArgs e) => AddQuickTask();

    private async void AddQuickTask()
    {
        if (adding || !AddButton.IsEnabled || Page.IsEditing || Page.IsLocked || DefaultCollection is not { } list) return;
        var title = QuickTitle.Text.Trim();
        if (title.Length == 0) return;
        var draft = NewDraft(list, title, quickDue);
        QuickTitle.Focus(FocusState.Programmatic);
        adding = true;
        UpdateQuickAdd();
        try
        {
            // A queued creation already has an identity. Submitting it again would make a second task.
            if (!await Page.Save(title, () => Core.CreateTask(draft, null))) return;
            QuickTitle.Text = "";
            SetDue(null);
        }
        finally
        {
            adding = false;
            UpdateQuickAdd();
        }
    }

    private void SetDue(DateOnly? day)
    {
        quickDue = day;
        DueText.Text = day is { } date ? $"Due {date:ddd, MMM d}" : "Due";
        AutomationProperties.SetName(DueButton, DueText.Text);
        DueButton.Visibility = Visibility.Visible;
        QuickDate.Visibility = Visibility.Collapsed;
        RemoveDue.Visibility = VisibleIf(day is not null);
        if (day is null) QuickDate.Date = null;
    }

    private void OnToday(object sender, RoutedEventArgs e) => SetDue(Dates.Today);
    private void OnTomorrow(object sender, RoutedEventArgs e) => SetDue(Dates.Today.AddDays(1));

    private void OnChooseDate(object sender, RoutedEventArgs e)
    {
        QuickDate.Date = quickDue is { } day ? MomentField.ToPicker(day) : null;
        DueButton.Visibility = Visibility.Collapsed;
        RemoveDue.Visibility = QuickDate.Visibility = Visibility.Visible;
        // Open the calendar after the menu has released focus.
        DispatcherQueue.TryEnqueue(() =>
        {
            if (!IsLoaded || !QuickDate.IsEnabled || QuickDate.Visibility != Visibility.Visible) return;
            QuickDate.Focus(FocusState.Keyboard);
            QuickDate.IsCalendarOpen = true;
        });
    }

    private void OnDateChanged(CalendarDatePicker sender, CalendarDatePickerDateChangedEventArgs args)
    {
        if (sender.Visibility == Visibility.Visible && !adding)
            quickDue = args.NewDate is { } picked ? MomentField.FromPicker(picked) : null;
    }

    private void OnRemoveDue(object sender, RoutedEventArgs e)
    {
        SetDue(null);
        DueButton.Focus(FocusState.Keyboard);
    }

    private void OnRowEntered(object sender, PointerRoutedEventArgs e) => ShowActions(sender, 1);
    private void OnRowExited(object sender, PointerRoutedEventArgs e) => ShowActions(sender, 0);

    private static void ShowActions(object sender, double opacity)
    {
        if (((Grid)sender).FindName("Actions") is StackPanel actions) actions.Opacity = opacity;
    }

    private void OnEdit(object sender, RoutedEventArgs e)
    {
        if (((Button)sender).DataContext is TaskLine line) Page.Try(() => Open(line.Id));
    }

    private void OnDelete(object sender, RoutedEventArgs e)
    {
        if (((Button)sender).DataContext is TaskLine line) Delete(line);
    }

    private async void Delete(TaskLine line)
    {
        if (!line.CanDelete || !LeaveRow() || Page.IsEditing || Page.IsLocked || !List.Items.Contains(line)
            || IsChanging(line.Id, line.Revision)) return;
        if (!await Messages.Confirm(XamlRoot, "Delete task?", line.Title, "Delete task")) return;
        if (!IsLoaded || Page.IsEditing || Page.IsLocked || !List.Items.Contains(line)) return;
        await SaveOnce(line.Id, line.Revision, line.Title, () => Core.DeleteTask(line.Id, line.Revision, null));
    }

    private async void OnDone(object sender, RoutedEventArgs e)
    {
        var box = (CheckBox)sender;
        if (box.Tag is not TaskLine line || await SetDone(line, box.IsChecked == true)) return;
        // The box may show another task by the time the answer is here.
        if (ReferenceEquals(box.Tag, line)) box.IsChecked = IsChanging(line.Id, line.Revision) ? !line.IsDone : line.IsDone;
    }

    // Tab goes past the boxes, because the list is one stop.
    private async void OnListKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key is not (VirtualKey.Space or VirtualKey.Delete or VirtualKey.Enter)
            || FocusManager.GetFocusedElement(XamlRoot) is not ListViewItem container) return;
        e.Handled = true;
        if (List.ItemFromContainer(container) is not TaskLine line) return;
        if (e.Key == VirtualKey.Enter) Page.Try(() => Open(line.Id));
        else if (e.Key == VirtualKey.Delete) Delete(line);
        else await SetDone(line, !line.IsDone);
    }

    private Task<bool> SetDone(TaskLine line, bool isDone) =>
        !line.CanToggle || !LeaveRow() || Page.IsEditing || Page.IsLocked || !List.Items.Contains(line) ? Task.FromResult(false)
            : SaveOnce(line.Id, line.Revision, line.Title, () => Core.SetTaskDone(line.Id, line.Revision, isDone));

    private void OnSearch(object sender, TextChangedEventArgs e) => Page.Try(LoadItems);

    private void OnSearchKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        if (!Page.IsEditing) SearchBox.Focus(FocusState.Keyboard);
    }

    internal void SavingPreferences(bool saving)
    {
        CompletedButton.IsEnabled = CancelledButton.IsEnabled = !saving;
        if (!saving && Dates.Settings is { } settings) ApplySettings(settings);
    }

    internal void ApplySettings(DesktopSettings settings)
    {
        CompletedButton.IsChecked = settings.TasksCompletedExpanded;
        CancelledButton.IsChecked = settings.TasksCancelledExpanded;
        OnTimeChanged();
    }

    private void OnCompleted(object sender, RoutedEventArgs e)
    {
        var completed = ReferenceEquals(sender, CompletedButton);
        var button = completed ? CompletedButton : CancelledButton;
        if (!LeaveRow())
        {
            button.IsChecked = button.IsChecked != true;
            return;
        }
        Page.ChangeSetting(completed ? "tasksCompletedExpanded" : "tasksCancelledExpanded",
            button.IsChecked == true ? "true" : "false");
        ShowItems();
    }
}

internal sealed partial class TaskHeading(TaskGroup group, TaskLine[] rows) : ObservableCollection<TaskLine>(rows)
{
    public TaskGroup Group => group;
    public string Name => group switch
    {
        TaskGroup.NextDays => "Next 7 days",
        TaskGroup.NoDate => "No date",
        _ => group.ToString(),
    };

    public override string ToString() => Name;
}

internal sealed partial record TaskLine(
    string Id, string Revision, string Title, string Labels, string Due, string Priority, string List,
    TaskGroup Group, bool Dark, bool IsDone, bool Repeats, bool CanWrite, bool Waiting, MainPage Page) : ILine
{
    public bool Expanded { get; init; }
    public bool HasLabels => !Expanded && Labels.Length > 0;
    public bool HasPriority => !Expanded && Priority.Length > 0;
    public bool ShowDue => !Expanded && Due.Length > 0;
    // Completion can be toggled repeatedly offline. The core coalesces these changes.
    public bool CanToggle => CanWrite && !Expanded;
    public bool CanDelete => CanToggle && !Waiting;
    public string DoneName => IsDone ? "Mark incomplete" : "Mark complete";
    public string EditName => CanWrite ? $"Edit task: {Title}" : $"View task: {Title}";
    public string DeleteName => $"Delete task: {Title}";
    public Windows.UI.Text.TextDecorations Decoration => IsDone
        ? Windows.UI.Text.TextDecorations.Strikethrough : Windows.UI.Text.TextDecorations.None;

    public TaskChip[] Chips => [.. Labels.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(Page.LabelChip)];

    public SolidColorBrush DueInk => Collection.BrushFor(Group switch
    {
        TaskGroup.Overdue => Dark ? "#F87171" : "#B91C1C",
        TaskGroup.Today => Dark ? "#FBBF24" : "#92400E",
        _ => Dark ? "#94A3B8" : "#475569",
    });

    private (string Background, string Text) Colors => Priority switch
    {
        "Urgent" => Dark ? ("#50252A", "#FCA5A5") : ("#FEE2E2", "#991B1B"),
        "High" => Dark ? ("#52311D", "#FDBA74") : ("#FFEDD5", "#9A3412"),
        "Medium" => Dark ? ("#503B19", "#FCD34D") : ("#FEF3C7", "#92400E"),
        "Low" => Dark ? ("#103F36", "#6EE7B7") : ("#D1FAE5", "#065F46"),
        _ => Dark ? ("#1E293B", "#CBD5E1") : ("#E2E8F0", "#475569"),
    };

    public SolidColorBrush PriorityFill => Collection.BrushFor(Colors.Background);
    public SolidColorBrush PriorityInk => Collection.BrushFor(Colors.Text);

    private static string DueLabel(TaskEntry task)
    {
        var date = task.Due switch
        {
            TaskDate.Day day => day.On.ToDate(),
            TaskDate.Timed timed => timed.At.Date.ToDate(),
            _ => (DateOnly?)null,
        };
        if (date is not { } on) return "";
        var days = on.DayNumber - Dates.Today.DayNumber;
        if (days < -1 && task.Group == TaskGroup.Overdue) return $"{-days}d overdue";
        var label = days switch
        {
            >= -1 and <= 1 => Dates.Name(on),
            >= 2 and <= 6 => $"In {days}d",
            _ => Dates.Date(on, "MMM d"),
        };
        return task.Due is TaskDate.Timed time ? $"{label} {Dates.Time(time.At)}" : label;
    }

    public static TaskLine For(TaskEntry task, Collection list, bool dark, MainPage page) => new(
        task.Id,
        task.Revision,
        string.IsNullOrWhiteSpace(task.Title) ? "Untitled task" : task.Title,
        string.Join("\n", task.Labels),
        DueLabel(task),
        task.Priority?.ToString() ?? "",
        list.Name,
        task.Group,
        dark,
        task.Progress == TaskProgress.Completed,
        task.Repeats,
        task.CanWrite && list.CanWrite,
        task.Waiting, page);

    public override string ToString() => string.Join(", ", new[]
    {
        Title, Due, Priority, Repeats ? "repeats" : "", Labels.Replace("\n", ", "), List, Waiting ? "not confirmed" : "",
    }.Where(text => text.Length > 0));
}

internal sealed partial class TaskChip(string text, SolidColorBrush fill, SolidColorBrush ink)
{
    public string Text { get; } = text;
    public SolidColorBrush Fill { get; } = fill;
    public SolidColorBrush Ink { get; } = ink;
}
