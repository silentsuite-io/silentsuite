// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class TaskForm
{
    private MainPage? page;
    private ItemEditor? editor;
    private SessionState? owner;
    private bool? ready;
    private bool linked;
    private int request;
    private HashSet<string> allowed = [];
    private Dictionary<string, string> names = [];

    internal bool ListOpen => CollectionField.IsOpen;
    internal bool Moving => owner is not null && CollectionField.Id is { } id && id != original.ListId;
    private bool Ready => IsLoaded && opened is not null && owner is not null && editor is not null
        && page?.CanMoveTask(owner, opened, editor) == true;
    internal bool CanSubmitMove => Ready && !linked && Moving && allowed.Contains(CollectionField.Id!);

    internal void ExplainKeptTask()
    {
        if (IsNew || !CanWrite) return;
        TaskMoveHint.Text = "Resolve your pending changes before moving this task.";
        TaskMoveHint.Visibility = Microsoft.UI.Xaml.Visibility.Visible;
    }

    internal void Connect(MainPage host, ItemEditor container)
    {
        if (IsNew || !CanWrite) return;
        (page, editor, owner) = (host, container, host.TaskSession);
        linked = opened!.HasRelations;
        names = ImportReader.DestinationNames([.. lists.Select(c => new ItemList(c.Id, c.Name, c.Hex, c.CanWrite))]);
        CollectionField.OnChoice(ShowMove);
        Loaded += (_, _) => RefreshMoves(force: true);
    }

    private async Task<bool> Owned(string id)
    {
        if (id.StartsWith("caldav:hosted:", StringComparison.Ordinal)) return false;
        var controls = await core.ListControls(id);
        return controls.CanEdit && controls.DeleteBlock is null;
    }

    private async Task<bool> CurrentTask(int check)
    {
        if (opened is null) return false;
        var current = await core.TaskDetails(opened.TaskId);
        if (request != check || !Ready) return false;
        linked = current.HasRelations;
        return current.TaskId == opened.TaskId && current.Revision == opened.Revision
            && current.Draft.ListId == original.ListId && current.CanWrite && !current.HasRelations;
    }

    internal async void RefreshMoves(bool force = false)
    {
        if (owner is null || !IsLoaded || (!force && ready == Ready)) return;
        var check = ++request;
        // Cache only a completed check. Sync can interrupt a read and finish before OnWaiting.
        var eligible = Ready;
        ready = null;
        var targets = new HashSet<string>();
        var source = original.ListId;
        if (eligible && lists.Any(c => c.Id == source && c.CanWrite))
        {
            try
            {
                if (await CurrentTask(check) && await Owned(source))
                {
                    foreach (var list in lists)
                    {
                        if (check != request || !Ready) return;
                        if (list.Id != source && list.CanWrite && await Owned(list.Id)) targets.Add(list.Id);
                    }
                }
            }
            catch (CoreException)
            {
                targets.Clear();
            }
        }
        if (!IsLoaded || check != request || eligible != Ready) return;
        ready = eligible;
        allowed = targets;
        // Never silently turn a proposed move into an edit of the original during sync.
        var selected = CollectionField.Id ?? source;
        var choices = lists.Where(c => c.Id == source || c.Id == selected || targets.Contains(c.Id))
            .Select(c => new Collection(new ItemList(c.Id, names[c.Id], c.Hex, c.CanWrite), c.IsShown, c.IsLocked));
        CollectionField.SetDestinations([.. choices], selected, Moving || targets.Count > 0);
        ShowMove();
    }

    private void ShowMove()
    {
        TaskMoveHint.Text = linked
            ? "Subtasks and tasks with subtasks can't be moved." + (Moving ? " Select the original list to keep editing." : "")
            : Moving
            ? $"From {Messages.Quoted(names[original.ListId])}. " + (CanSubmitMove
                ? "Review the move before saving."
                : "Sync and review both lists, or select the original to keep editing.")
            : owner is SessionState.SignedIn { Hosted: true } ? "Moving tasks is unavailable for this account."
            : owner is SessionState.SignedIn { Remembered: false } ? "Keep this account signed in to move tasks."
            : owner is SessionState.SignedIn { Hosted: false } && !Ready ? "Connect and finish syncing to move this task."
            : "";
        TaskMoveHint.Visibility = VisibleIf(TaskMoveHint.Text.Length != 0);
        editor!.ShowTaskAction(this);
    }

    internal async Task<MoveResult?> Move()
    {
        if (opened is null || !CanSubmitMove) return null;
        var draft = Read();
        var source = original.ListId;
        var target = draft.ListId;
        var question = $"Move this task from {Messages.Quoted(names[source])} to {Messages.Quoted(names[target])} with your edits?";
        if (!await Messages.Confirm(XamlRoot, "Move task?", question, "Move task")) return null;

        bool Unchanged() => CanSubmitMove && !DiffersFrom(draft);
        if (!Unchanged()) return new MoveResult.Conflict();
        var live = await core.TaskLists();
        foreach (var id in new[] { source, target })
        {
            var shown = lists.First(c => c.Id == id);
            if (!Ready || !live.Any(c => c.Id == id && c.CanWrite && c.Name == shown.Name && c.Color == shown.Hex)
                || !await Owned(id)) return new MoveResult.Conflict();
        }
        // A child can be attached without changing the parent's revision.
        if (!Ready || !await CurrentTask(request) || (await core.WaitingChanges()).Length != 0
            || await core.SyncStatus() is not { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0,
                CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) }
            || await core.SessionState() != owner || !Unchanged()) return new MoveResult.Conflict();

        var result = await core.MoveTask(opened.TaskId, opened.Revision, draft);
        var warning = result switch
        {
            MoveResult.CopyPending => "The original stays. The copy may still arrive.",
            MoveResult.RemovalPending => "The copy was confirmed. Removal of the original is pending.",
            MoveResult.CheckBoth => "The copy was confirmed. Removal of the original could not be confirmed.",
            _ => null,
        };
        if (warning is not null)
            page!.ShowMoveWarning(warning + " Check both task lists after sync. Do not repeat the move.");
        return result;
    }
}
