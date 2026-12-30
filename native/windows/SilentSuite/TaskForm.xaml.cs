// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class TaskForm : EditorForm
{
    private readonly CoreClient core;
    private readonly Collection[] lists;
    private readonly TaskDetails? opened; // Null for a new task.
    private readonly TaskDraft original; // What is stored. For a new task, what it started with.
    private readonly TaskDraft shown; // What the fields started with.
    private readonly TextField title;
    private readonly TextField place;
    private readonly TextField link;
    private readonly TextField notes;
    internal override LabelEditor LabelInput => LabelChips;

    // `draft` is not what is stored if it comes from a change that was not saved.
    internal TaskForm(CoreClient core, Collection[] lists, TaskDetails? opened, TaskDraft draft)
    {
        this.core = core;
        this.lists = lists;
        this.opened = opened;
        original = opened?.Draft ?? draft;
        shown = draft;
        InitializeComponent();

        title = new TextField(TitleBox, draft.Title);
        place = new TextField(PlaceBox, draft.Place);
        link = new TextField(LinkBox, draft.Link);
        notes = new TextField(NotesBox, draft.Notes);
        LabelChips.Fill(draft.Labels, CanWrite);
        CollectionField.Fill("List", lists, draft.ListId, isNew: opened is null);
        CollectionField.Compact();
        StatusBox.ItemsSource = new[] { "Needs action", "In progress", "Completed", "Cancelled" };
        StatusBox.SelectedIndex = (int)draft.Progress;
        PriorityBox.ItemsSource = new[] { "None", "Low", "Medium", "High", "Urgent" };
        PriorityBox.SelectedIndex = draft.Priority is { } priority ? 1 + (int)priority : 0;
        PercentBox.Value = draft.Percent;
        RepeatText.Visibility = VisibleIf(opened?.Repeats == true);

        if (CanWrite)
        {
            PercentBox.IsEnabled = Progress != TaskProgress.Completed;
            StatusBox.SelectionChanged += (_, _) => OnStatusChanged();
        }
        else
        {
            foreach (var box in new[] { TitleBox, PlaceBox, LinkBox, NotesBox }) box.IsReadOnly = true;
            foreach (var control in new Control[] { StartField, DueField, StatusBox, PercentBox, PriorityBox })
            {
                control.IsEnabled = false;
            }
        }
        StartField.Fill("Start", draft.Start);
        DueField.Fill("Due", draft.Due, showTime: false);
        FillTime();
    }

    internal override string Kind => "task";
    internal override bool IsNew => opened is null;
    internal override bool CanWrite => opened?.CanWrite ?? true;
    internal override string? Revision => opened?.Revision;
    internal override Control FirstField => TitleBox;

    private TaskProgress Progress => (TaskProgress)StatusBox.SelectedIndex;

    // As the core has it: what is completed is at 100 percent, and nothing else is.
    private void OnStatusChanged()
    {
        PercentBox.IsEnabled = Progress != TaskProgress.Completed;
        if (Progress == TaskProgress.Completed) PercentBox.Value = 100;
        else if (PercentBox.Value == 100) PercentBox.Value = shown.Percent < 100 ? shown.Percent : 0;
    }

    private TaskDraft Read() => new(
        ListId: CollectionField.Id ?? original.ListId,
        Title: title.Value,
        Notes: notes.Value,
        Place: place.Value,
        Link: link.Value,
        Start: StartField.Value,
        Due: Due,
        Priority: PriorityBox.SelectedIndex > 0 ? (TaskPriority)(PriorityBox.SelectedIndex - 1) : null,
        Progress: Progress,
        Percent: NumberField.Read(PercentBox),
        Labels: LabelChips.Value,
        Reminder: Reminder);

    internal override bool HasChanges(bool isKept) => Mistake is not null || DiffersFrom(isKept ? shown : original);

    private bool DiffersFrom(TaskDraft safe)
    {
        var now = Read();
        // Generated records compare their lists by reference.
        return now with { Labels = safe.Labels } != safe || !now.Labels.SequenceEqual(safe.Labels);
    }

    internal override void Save(Button at, Action<Func<string?, Task<SaveResult>>> submit) => submit(
        replaces => opened is null ? core.CreateTask(Read(), replaces)
            : core.UpdateTask(opened.TaskId, opened.Revision, Read(), replaces));

    internal override void Delete(Button at, Action<Func<string?, Task<SaveResult>>> submit) => ConfirmDelete(
        at, () => submit(replaces => core.DeleteTask(opened!.TaskId, opened.Revision, replaces)));

    internal override async Task<StoredItem> ReadStored()
    {
        var stored = await core.TaskDetails(opened!.TaskId);
        var choices = lists;
        if (Moving)
        {
            var live = await core.TaskLists();
            if (page is null || page.IsLocked || !ReferenceEquals(page.TaskSession, owner)
                || await core.SessionState() != owner || !ReferenceEquals(page.TaskSession, owner) || page.IsLocked)
                throw new CoreException.SessionEnded();
            choices = [.. live.Select(c => new Collection(c, true, !c.CanWrite))];
        }
        return new StoredItem(stored.Revision, stored.CanWrite, () => new TaskForm(core, choices, stored, stored.Draft));
    }
}
