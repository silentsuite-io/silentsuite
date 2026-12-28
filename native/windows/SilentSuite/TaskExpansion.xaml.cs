// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using SilentSuite.Core;
using Windows.System;

namespace SilentSuite;

// The same ItemEditor as the full form owns save, close, conflict and discard handling.
public sealed partial class TaskExpansion : EditorForm
{
    private readonly CoreClient core;
    private readonly TaskSection section;
    private readonly MainPage page;
    private readonly SessionState.SignedIn? owner;
    private readonly TaskDetails opened;
    private readonly TextField description;
    private readonly List<string> labels;
    private readonly bool fixedDate;
    private readonly DateTimeOffset? initialDate;
    private bool clearing;
    private TaskPriority? priority;

    internal TaskExpansion(CoreClient core, TaskSection section, MainPage page, SessionState.SignedIn? owner,
        TaskLine line, TaskDetails opened)
    {
        this.core = core;
        this.section = section;
        this.page = page;
        this.owner = owner;
        this.opened = opened;
        Line = line;
        InitializeComponent();
        var draft = opened.Draft;
        CanWrite = owner?.Access == AccountAccess.ReadWrite && line.CanWrite && !line.Waiting && opened.CanWrite;
        description = new TextField(RowDescription, draft.Notes);
        RowDescription.IsReadOnly = !CanWrite;
        labels = [.. draft.Labels];
        NewLabel.Visibility = VisibleIf(CanWrite);
        ShowLabels();

        priority = draft.Priority;
        RowPriority.IsEnabled = CanWrite;
        SilentSuite.MenuItem.EnableNavigation(Priorities, RowPriority);
        ActualThemeChanged += (_, _) => ShowPriority();
        ShowPriority();

        // A date-only picker cannot replace a zoned time or move the anchor of a series.
        fixedDate = opened.Repeats || draft.Due is TaskDate.Timed || draft.Start is TaskDate.Timed;
        RowDue.IsEnabled = CanWrite && !fixedDate;
        RowDue.Date = draft.Due switch
        {
            TaskDate.Day day => MomentField.ToPicker(day.On.ToDate()),
            TaskDate.Timed timed => MomentField.ToPicker(timed.At.Date.ToDate()),
            _ => null,
        };
        initialDate = RowDue.Date;
        ShowClear();
        if (fixedDate)
        {
            DateNote.Text = draft.Due is TaskDate.Timed time
                ? $"{Dates.Time(time.At)} {time.Zone} · Use the full editor for dates."
                : "Use the full editor for dates on this task.";
            DateNote.Visibility = Visibility.Visible;
        }
    }

    internal TaskLine Line { get; }
    internal override string Kind => "task";
    internal override bool IsNew => false;
    internal override bool CanWrite { get; }
    internal override string Revision => opened.Revision;
    internal override Control FirstField => RowDescription;

    private void OnDateChanged(CalendarDatePicker sender, CalendarDatePickerDateChangedEventArgs args)
    {
        // As in the full editor, only the remove button should clear a date.
        if (args.NewDate is null && !clearing) sender.Date = args.OldDate;
        ShowClear();
    }

    private void ShowClear() => ClearDue.Visibility = VisibleIf(CanWrite && !fixedDate && RowDue.Date is not null);
    private void OnClear(object sender, RoutedEventArgs e)
    {
        clearing = true;
        RowDue.Date = null;
        clearing = false;
        RowDue.Focus(FocusState.Programmatic);
    }

    private void OnPriority(object sender, RoutedEventArgs e)
    {
        priority = Enum.TryParse<TaskPriority>(((MenuItem)sender).Text, out var value) ? value : null;
        ShowPriority();
    }

    private void ShowPriority()
    {
        var current = Line with { Priority = priority?.ToString() ?? "", Dark = ActualTheme == ElementTheme.Dark };
        PriorityName.Text = priority?.ToString() ?? "Priority";
        AutomationProperties.SetName(RowPriority, $"Priority: {priority?.ToString() ?? "None"}");
        RowPriority.Background = current.PriorityFill;
        RowPriority.Foreground = current.PriorityInk;
    }

    private void OnLabelKey(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter) return;
        e.Handled = true;
        if (NewLabel.Text.Trim() is { Length: > 0 } text && !labels.Contains(text)) labels.Add(text);
        NewLabel.Text = "";
        ShowLabels();
        if (Chips.Children.LastOrDefault() is Border last) last.StartBringIntoView();
    }

    private void ShowLabels()
    {
        Chips.Children.Clear();
        foreach (var text in labels)
        {
            var chip = new TaskChip(text);
            var contents = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 5 };
            contents.Children.Add(new Icon { Symbol = "tag", FontSize = 12, Foreground = chip.Ink });
            contents.Children.Add(new TextBlock { Text = text, FontSize = 12, Foreground = chip.Ink });
            var pill = new Border
            {
                Background = chip.Fill, CornerRadius = new CornerRadius(12),
                Padding = new Thickness(8, 3, 8, 3), Child = contents, VerticalAlignment = VerticalAlignment.Center,
            };
            if (CanWrite)
            {
                var remove = new Button
                {
                    Style = (Style)Application.Current.Resources["TinyButton"],
                    Tag = "x", Width = 16, Height = 16, FontSize = 12, Foreground = chip.Ink,
                };
                AutomationProperties.SetName(remove, $"Remove label: {text}");
                remove.Click += (_, _) =>
                {
                    labels.Remove(text);
                    ShowLabels();
                    NewLabel.Focus(FocusState.Programmatic);
                };
                contents.Children.Add(remove);
            }
            Chips.Children.Add(pill);
        }
    }

    private TaskDraft Read()
    {
        var draft = opened.Draft;
        var pending = NewLabel.Text.Trim();
        return draft with
        {
            Due = fixedDate || RowDue.Date == initialDate ? draft.Due
                : RowDue.Date is { } date ? new TaskDate.Day(MomentField.FromPicker(date).ToCivil()) : null,
            Priority = priority,
            Notes = description.Value,
            Labels = pending.Length == 0 || labels.Contains(pending) ? [.. labels] : [.. labels, pending],
        };
    }

    internal override bool HasChanges(bool isKept)
    {
        var now = Read();
        return now.Due != opened.Draft.Due || now.Priority != opened.Draft.Priority ||
            now.Notes != opened.Draft.Notes || !now.Labels.SequenceEqual(opened.Draft.Labels);
    }

    private bool SameAccount(SessionState? state) =>
        owner is not null && state is SessionState.SignedIn { Access: AccountAccess.ReadWrite } account
        && account.Username == owner.Username && account.ServerUrl == owner.ServerUrl && account.Hosted == owner.Hosted;

    // Let ItemEditor offer sign-in or explain lost access without suggesting the draft be discarded.
    private void RequireAccess(SessionState state)
    {
        if (state is SessionState.Ended) throw new CoreException.SessionEnded();
        if (state is not SessionState.SignedIn account) throw new CoreException.NotSignedIn();
        if (page.IsLocked || account.Access == AccountAccess.Unconfirmed) throw new CoreException.AccessUnconfirmed();
        if (!CanWrite || !section.IsLoaded || !SameAccount(account)) throw new CoreException.ReadOnly();
    }

    private async Task<bool> Writable()
    {
        RequireAccess(await core.SessionState());
        var current = await core.TaskDetails(opened.TaskId);
        var pending = await section.HasPendingChange(opened.TaskId);
        var matches = await section.CurrentVersion(Line, opened.Draft.ListId);
        RequireAccess(await core.SessionState());
        RequireAccess(page.TaskSession);
        if (!current.CanWrite) throw new CoreException.ReadOnly();
        return !pending && matches && current.Revision == Revision && current.Draft.ListId == opened.Draft.ListId;
    }

    internal override void Save(Button at, Action<Func<string?, Task<SaveResult>>> submit)
    {
        if (!HasChanges(false)) { page.CloseEditor(); return; }
        var draft = Read();
        submit(async _ => await Writable()
            ? await core.UpdateTask(opened.TaskId, Revision, draft, null) : new SaveResult.Conflict());
    }

    internal override void Delete(Button at, Action<Func<string?, Task<SaveResult>>> submit) =>
        ConfirmDelete(at, () => submit(async _ => await Writable()
            ? await core.DeleteTask(opened.TaskId, Revision, null) : new SaveResult.Conflict()));

    internal override async Task<StoredItem> ReadStored()
    {
        var stored = await core.TaskDetails(opened.TaskId);
        if (await section.HasPendingChange(opened.TaskId) || !SameAccount(page.TaskSession))
            stored = stored with { CanWrite = false };
        return new StoredItem(stored.Revision, stored.CanWrite && !Line.Waiting,
            () => new TaskForm(core, section.Collections, stored, stored.Draft));
    }
}
