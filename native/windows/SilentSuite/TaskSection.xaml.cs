// SPDX-License-Identifier: AGPL-3.0-only
using System.Collections.ObjectModel;
using System.Globalization;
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
        var request = ++latestRequest;
        var answer = await Core.Tasks(Dates.Today.ToCivil(), SilentsuiteCoreMethods.DeviceZone());
        if (request != latestRequest) return;
        tasks = answer;
        Read(answer.Select(task => (task.Id, task.Revision)));
        ShowItems();
    }

    internal override void ShowItems()
    {
        if (tasks is null) return;
        var shown = Collections.Where(c => c.IsShown).ToDictionary(c => c.Id);
        // The core has them in the order of the headings.
        var search = SearchBox.Text.Trim();
        var showsCompleted = CompletedButton.IsChecked == true || search.Length > 0;
        var now = tasks
            .Where(task => shown.ContainsKey(task.ListId))
            .Where(task => search.Length == 0 || task.Labels.Append(task.Title).Any(text => Contains(text, search)))
            .Where(task => showsCompleted || task.Group is not (TaskGroup.Completed or TaskGroup.Cancelled))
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
        return new TaskForm(Core, Collections, details, kept.Draft ?? details!.Draft);
    }

    private void OnOpen(object sender, ItemClickEventArgs e) => Page.Try(async () =>
    {
        if (e.ClickedItem is not TaskLine line) return;
        var details = await Core.TaskDetails(line.Id);
        if (Page.IsEditing) return;
        lastOpened = line.Id;
        Page.Edit(new TaskForm(Core, Collections, details, details.Draft));
    });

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

    // As in the contacts, but these are all here already.
    private static bool Contains(string text, string search) => CultureInfo.CurrentCulture.CompareInfo.IndexOf(
        text, search, CompareOptions.IgnoreCase | CompareOptions.IgnoreNonSpace) >= 0;

    private void OnSearch(AutoSuggestBox sender, AutoSuggestBoxTextChangedEventArgs e) => ShowItems();

    private void OnSearchKey(KeyboardAccelerator sender, KeyboardAcceleratorInvokedEventArgs e)
    {
        e.Handled = true;
        if (!Page.IsEditing) SearchBox.Focus(FocusState.Keyboard);
    }

    private void OnCompleted(object sender, RoutedEventArgs e) => ShowItems();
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
        task.Due switch
        {
            TaskDate.Day day => Dates.Name(day.On.ToDate()),
            TaskDate.Timed timed => $"{Dates.Name(timed.At.Date.ToDate())} {Dates.Time(timed.At)}",
            _ => "",
        },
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
