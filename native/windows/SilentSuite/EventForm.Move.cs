// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class EventForm
{
    private SessionState? moveOwner;
    private bool? ready;
    private int moveRequest;
    private readonly HashSet<string> allowed = [];
    internal event Action? SaveStateChanged;
    internal event Action<EventDraft>? MoveRequested;

    internal bool Moving => !IsNew && CalendarId != original.CalendarId;
    internal bool CanSubmitMove => MoveReady && allowed.Contains(CalendarId);
    private bool MoveReady => IsLoaded && !keptDraft && opened is { CanWrite: true }
        && moveOwner is not null && Owner?.CanMoveEvent(moveOwner, opened) == true;

    internal void Connect(MainPage page)
    {
        Owner = page;
        if (connected)
        {
            ConnectedHint.Text = page.Translate("Connected event") + " · " + page.Translate("View only");
            ConnectedHint.Visibility = Visibility.Visible;
            AutomationProperties.GetDescribedBy(TitleBox).Add(ConnectedHint);
        }
        moveOwner = page.TaskSession;
    }

    private async Task<bool> Owned(string id)
    {
        if (id.StartsWith("caldav:hosted:", StringComparison.Ordinal)) return false;
        var controls = await core.ListControls(id);
        return controls.CanEdit && controls.DeleteBlock is null;
    }

    // Only re-read permissions when the editor becomes eligible. Saving checks both
    // calendars again, including changes made while the question was open.
    internal async void RefreshMoves()
    {
        if (IsNew || !CanWrite || !IsLoaded || ready == MoveReady) return;
        var request = ++moveRequest;
        ready = MoveReady;
        var targets = new HashSet<string>();
        var source = original.CalendarId;
        if (ready == true && collections.Any(c => c.CanWrite && c.Id == source))
        {
            try
            {
                if (await Owned(source))
                {
                    foreach (var list in collections)
                    {
                        if (request != moveRequest || !MoveReady) return;
                        if (list.CanWrite && list.Id != source && await Owned(list.Id)) targets.Add(list.Id);
                    }
                }
            }
            catch (CoreException)
            {
                targets.Clear();
            }
        }
        if (!IsLoaded || request != moveRequest || ready != MoveReady) return;
        allowed.Clear();
        allowed.UnionWith(targets);
        ShowDestinations();
    }

    private void ShowDestinations()
    {
        var source = original.CalendarId;
        var selected = CalendarId;
        var canChoose = allowed.Count != 0 || Moving;
        if (CalendarPills.Visibility == Visibility.Visible)
        {
            foreach (var pill in CalendarOptions.Children.Cast<RadioButton>())
            {
                var id = (string)pill.Tag;
                pill.IsEnabled = canChoose && (id == source || allowed.Contains(id));
                AutomationProperties.SetHelpText(pill, pill.IsEnabled ? CalendarHeading.Text
                    : Owner is null ? "Calendar cannot be changed for an existing event."
                    : "This calendar is unavailable for moves.");
            }
        }
        else if (canChoose || CollectionField.Id == source)
        {
            // Keep a selected destination visible if access changes. Never convert
            // an unconfirmed move into an ordinary edit of the original.
            CollectionField.SetDestinations([.. collections.Where(c =>
                c.Id == source || c.Id == selected || allowed.Contains(c.Id))], selected, canChoose);
        }
        ShowMoveHint();
    }

    private string CalendarName(string id)
    {
        var lists = collections.Select(c => new ItemList(c.Id, c.Name, c.Hex, c.CanWrite)).ToArray();
        return Messages.Quoted(ImportReader.DestinationNames(lists)[id]);
    }

    private void ShowMoveHint()
    {
        if (IsNew || !IsLoaded) return;
        MoveHint.Text = Moving
            ? $"From {CalendarName(original.CalendarId)}. " + (!CanSubmitMove
                ? "Sync and review both calendars, or select the original to keep editing."
                : opened!.Repeats ? "Moving changes the calendar for all events in this series." : "Review the move before saving.")
            : allowed.Count > 0 ? ""
            : Owner is null ? "Open the saved event to move it after resolving your changes."
            : moveOwner is SessionState.SignedIn { Hosted: true } ? "Moving events is unavailable for this account."
            : moveOwner is SessionState.SignedIn { Remembered: false } ? "Keep this account signed in to move events."
            : !MoveReady ? "Finish syncing your changes before moving events."
            : "To move events, you need two fully synced calendars you own.";
        MoveHint.Visibility = VisibleIf(MoveHint.Text.Length != 0);
        SaveStateChanged?.Invoke();
    }

    private async void ConfirmMove(Button at, EventDraft draft)
    {
        if (!CanSubmitMove || CalendarId != draft.CalendarId) { ShowMoveHint(); return; }
        var action = opened!.Repeats ? "Move all events" : "Move event";
        var what = opened.Repeats ? "all events in this series" : "this event";
        var message = $"Move {what} from {CalendarName(original.CalendarId)} to {CalendarName(draft.CalendarId)} with your edits?";
        if (!await Messages.Confirm(XamlRoot, action + "?", message, action))
        {
            if (at.IsLoaded) at.Focus(FocusState.Keyboard);
            return;
        }
        if (IsLoaded && CalendarId == draft.CalendarId) MoveRequested?.Invoke(draft);
    }

    internal async Task<MoveResult?> Move(EventDraft draft)
    {
        if (!CanSubmitMove || CalendarId != draft.CalendarId) return null;
        // A rename during confirmation invalidates the displayed destination.
        var live = await core.Calendars();
        foreach (var id in new[] { original.CalendarId, draft.CalendarId })
        {
            var shown = collections.First(c => c.Id == id);
            if (!live.Any(c => c.CanWrite && c.Id == id && c.Name == shown.Name && c.Color == shown.Hex)
                || !await Owned(id)) return null;
        }
        if (await core.SyncStatus() is not
                { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0, CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) }
            || await core.SessionState() != moveOwner || !CanSubmitMove || CalendarId != draft.CalendarId) return null;
        var result = await core.MoveEvent(opened!.OccurrenceId, opened.Revision, draft);
        // The account-scoped banner survives closing the editor. None of these
        // outcomes can safely be retried from the draft.
        var warning = result switch
        {
            MoveResult.CopyPending => "The original stays. The copy may still arrive.",
            MoveResult.RemovalPending => "The copy was confirmed. Removal of the original is pending.",
            MoveResult.CheckBoth => "The copy was confirmed. Removal of the original could not be confirmed.",
            _ => null,
        };
        if (warning is not null)
            Owner!.ShowMoveWarning(warning + " Check both calendars after sync. Do not repeat the move.");
        return result;
    }
}
