// SPDX-License-Identifier: AGPL-3.0-only
using System.Collections.ObjectModel;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

public sealed partial class TaskSection : Section
{
    private readonly ObservableCollection<TaskHeading> headings = [];
    private TaskEntry[]? tasks;
    private string search = ""; // What `tasks` was found with.
    private string? lastOpened;
    private int latestRequest;

    internal TaskSection(CoreClient core, MainPage page) : base(core, page)
    {
        InitializeComponent();
        Grouped.Source = headings;
        List.ItemsSource = Grouped.View;
    }

    private protected override Button New => NewButton;
    private protected override CoreChange CollectionsChange => CoreChange.Tasks;
    private protected override CoreChange ItemsChange => CoreChange.Tasks;

    private protected override Task<ItemList[]> ReadCollections() => Core.TaskLists();

    private protected override async Task LoadItems()
    {
        var (request, typed, saved) = (++latestRequest, SearchBox.Text, SavedChanges());
        var answer = await Core.Tasks(typed, Dates.Today.ToCivil(), Dates.Zone);
        if (request != latestRequest) return;
        (tasks, search) = (answer, typed);
        OnRead(saved);
        ShowItems();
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
        if (tasks is null) return;
        var shown = Collections.Where(c => c.IsShown).ToDictionary(c => c.Id);
        // The core has them in the order of the headings.
        var showsCompleted = CompletedButton.IsChecked == true || !string.IsNullOrWhiteSpace(search);
        var showsCancelled = CancelledButton.IsChecked == true || !string.IsNullOrWhiteSpace(search);
        var now = tasks
            .Where(task => shown.ContainsKey(task.ListId))
            .Where(task => (showsCompleted || task.Group != TaskGroup.Completed)
                && (showsCancelled || task.Group != TaskGroup.Cancelled))
            .ToLookup(task => task.Group);
        Lines.KeepFocus(List, () =>
        {
            for (var i = headings.Count - 1; i >= 0; i--)
            {
                if (!now.Contains(headings[i].Group)) headings.RemoveAt(i);
            }
            var at = 0;
            foreach (var group in now)
            {
                if (at == headings.Count || headings[at].Group != group.Key) headings.Insert(at, new TaskHeading(group.Key));
                Lines.Update(headings[at++], [.. group.Select(task => TaskLine.For(task, shown[task.ListId]))]);
            }
        });
        EmptyText.Visibility = VisibleIf(headings.Count == 0);
    }

    internal override void OnEditorClosed()
    {
        if (!Lines.Focus(List, lastOpened)) base.OnEditorClosed();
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
        if (e.ClickedItem is TaskLine line) Page.Try(() => Open(line.Id));
    }

    internal override async Task Open(string id)
    {
        var details = await Core.TaskDetails(id);
        if (Page.IsEditing) return;
        lastOpened = id;
        Page.Edit(new TaskForm(Core, Collections, details, details.Draft));
    }

    private void OnNew(object sender, RoutedEventArgs e)
    {
        if (DefaultCollection is not { } list || Page.IsEditing) return;
        Page.Edit(new TaskForm(Core, Collections, null, new TaskDraft(
            ListId: list, Title: "", Notes: "", Place: "", Link: "", Start: null, Due: null, Priority: null,
            Progress: TaskProgress.NeedsAction, Percent: 0, Labels: [])));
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
        if (e.Key != VirtualKey.Space || FocusManager.GetFocusedElement(XamlRoot) is not ListViewItem container) return;
        e.Handled = true;
        if (List.ItemFromContainer(container) is TaskLine { CanWrite: true } line) await SetDone(line, !line.IsDone);
    }

    private Task<bool> SetDone(TaskLine line, bool isDone) =>
        SaveOnce(line.Id, line.Revision, line.Title, () => Core.SetTaskDone(line.Id, line.Revision, isDone));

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
        Page.ChangeSetting(completed ? "tasksCompletedExpanded" : "tasksCancelledExpanded",
            button.IsChecked == true ? "true" : "false");
        ShowItems();
    }
}

internal sealed partial class TaskHeading(TaskGroup group) : ObservableCollection<TaskLine>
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
    SolidColorBrush Brush, bool IsDone, bool Repeats, bool CanWrite, bool Waiting) : ILine
{
    public bool HasLabels => Labels.Length > 0;

    public static TaskLine For(TaskEntry task, Collection list) => new(
        task.Id,
        task.Revision,
        string.IsNullOrWhiteSpace(task.Title) ? "Untitled task" : task.Title,
        string.Join(", ", task.Labels),
        Dates.Text(task.Due),
        task.Priority?.ToString() ?? "",
        list.Name,
        list.Brush,
        task.Progress == TaskProgress.Completed,
        task.Repeats,
        task.CanWrite,
        task.Waiting);

    public override string ToString() => string.Join(", ", new[]
    {
        Title, Due, Priority, Repeats ? "repeats" : "", Labels, List, Waiting ? "not confirmed" : "",
    }.Where(text => text.Length > 0));
}
