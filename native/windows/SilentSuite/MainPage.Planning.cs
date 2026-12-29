// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using SilentSuite.Core;

namespace SilentSuite;

internal sealed record PlanningOptions(bool Enabled, PlannedTaskAction Action, int Minutes)
{
    internal const string Key = "calendar.planning";
    internal const string DurationError = "Enter a whole number of minutes from 5 to 1440.";

    internal static async Task<PlanningOptions> Read(CoreClient core)
    {
        var enabled = await core.DeviceValue(Key) == "true";
        if (!enabled) return new(false, PlannedTaskAction.Label, 30);
        var action = (await core.DeviceValue(Key + ".action")) switch
        {
            "complete" => PlannedTaskAction.Complete,
            "delete" => PlannedTaskAction.Delete,
            _ => PlannedTaskAction.Label,
        };
        var minutes = int.TryParse(await core.DeviceValue(Key + ".minutes"), out var value)
            && value is >= 5 and <= 1440 ? value : 30;
        return new(true, action, minutes);
    }
}

public sealed partial class MainPage
{
    private int planningRequest;
    private CancellationTokenSource? planQuestion;
    internal PlanningOptions? Planning { get; private set; }
    internal bool PlanningBusy { get; private set; }

    private bool PlanningAccount => IsLoaded && isStored && !IsLocked && copyState != OfflineCopy.Failed
        && session is SessionState.SignedIn { Hosted: false, Access: AccountAccess.ReadWrite, Remembered: true };

    internal void CancelPlanningQuestion() => planQuestion?.Cancel();

    internal bool PlanningReady => PlanningControlsReady && !Messages.IsAsking;

    internal bool PlanningControlsReady => PlanningSynced && !IsEditing && !SavingLabel && !writingList
        && !Side.EditingList && !savingSettings;

    internal bool PlanningSynced => PlanningAccount && waiting.Length == 0
        && CopyStatus is { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0,
            CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) };

    private async void ReadPlanning()
    {
        planQuestion?.Cancel();
        var request = ++planningRequest;
        var owner = session;
        Planning = null;
        ShowPlanning();
        if (!PlanningAccount || PlanningBusy) return;
        try
        {
            var options = await PlanningOptions.Read(core);
            if (request != planningRequest || !ReferenceEquals(session, owner) || !PlanningAccount) return;
            Planning = options;
            ShowPlanning();
        }
        catch (CoreException) { } // An unreadable preference cannot enable planning.
    }

    private void ShowPlanning(bool reload = false)
    {
        if (SectionArea.Content is SettingsPage settings) settings.ShowPlanning();
        var visible = PlanningAccount && place == Place.Calendar && Planning?.Enabled == true && ActualWidth >= 1024;
        Planner.Show(visible, reload);
    }

    internal void WeekChanged() => Planner.WeekChanged();
    internal bool HasArmedTask => Planner.Armed;
    internal bool PlaceArmedTask(DateTime start) => PlanningBusy || Planner.PlaceSlot(start);

    // Keep navigation, reminder activations and shutdown behind the same barrier as import.
    private void HoldPlanning()
    {
        PlanningBusy = true;
        Workspace.IsEnabled = false;
    }

    private void EndPlanning(SessionState owner)
    {
        PlanningBusy = false;
        Workspace.IsEnabled = !IsEditing;
        if (Planning is null) ReadPlanning();
        else ShowPlanning(reload: true);
        var target = deferredReminder;
        deferredReminder = null;
        if (target is not null && IsLoaded && !IsLocked && ReferenceEquals(session, owner)) Open(target);
    }

    internal async Task<bool> SavePlanning(SettingsPage source, string suffix, string value)
    {
        if (!ReferenceEquals(source, SectionArea.Content) || !PlanningReady || IsSaving || Planning is null) return false;
        var owner = session;
        HoldPlanning();
        try
        {
            if (await core.SessionState() != owner || !ReferenceEquals(session, owner) || !PlanningReady) return false;
            Planning = null;
            var key = PlanningOptions.Key + suffix;
            await core.SetDeviceValue(key, value);
            if (await core.DeviceValue(key) != value) return false;
            var options = await PlanningOptions.Read(core);
            if (!ReferenceEquals(session, owner) || !PlanningAccount) return false;
            Planning = options;
            return true;
        }
        catch (CoreException) { return false; }
        finally { EndPlanning(owner); }
    }

    internal async Task PlaceTask(TaskEntry task, Collection destination, DateTime start, int minutes)
    {
        if (!PlanningReady || IsSaving || Planning is not { Enabled: true } options ||
            Current is not CalendarSection calendar || !calendar.CanPlace || Planner.Visibility != Visibility.Visible) return;
        var owner = session;
        var slot = new TaskPlacement(destination.Id, start.ToCivilTime(), Dates.Zone, minutes, options.Action);
        bool CurrentSlot() => ReferenceEquals(session, owner) && PlanningReady && Planning == options
            && Current == calendar && calendar.CanPlace && Dates.Zone == slot.Zone && Planner.Visibility == Visibility.Visible;
        HoldPlanning();
        var submitted = false;
        try
        {
            if (options.Action == PlannedTaskAction.Delete)
            {
                using var stop = new CancellationTokenSource();
                planQuestion = stop;
                try
                {
                    if (!await Messages.Confirm(XamlRoot, "Delete the task after scheduling?",
                        "The event won’t keep all task details. Delete the original task after the event is saved?",
                        "Add and delete task", stop: stop.Token)) return;
                }
                finally { planQuestion = null; }
            }
            if (!CurrentSlot()) return;
            Problem.IsOpen = false;
            var details = await core.TaskDetails(task.Id);
            if (details.HasRelations && options.Action == PlannedTaskAction.Delete)
            {
                Tell("Linked tasks can’t be deleted. Change the planning action in Experimental.");
                return;
            }
            // Calendar write access also covers shared calendars the account cannot rename.
            if (details.TaskId != task.Id || details.Revision != task.Revision || !details.CanWrite || details.Repeats
                || details.Draft.ListId != task.ListId || details.Draft.Progress is TaskProgress.Completed or TaskProgress.Cancelled
                || !(await core.Calendars()).Any(c => c.Id == destination.Id && c.CanWrite
                    && c.Name == destination.Name && c.Color == destination.Hex)
                || await PlanningOptions.Read(core) != options || (await core.WaitingChanges()).Length != 0
                || await core.SyncStatus() is not { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0,
                    CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) }
                || await core.SessionState() != owner || !CurrentSlot())
            {
                if (ReferenceEquals(owner, session)) Tell("Nothing was added. Check the task, calendar and sync status.");
                return;
            }

            submitted = true;
            var result = await core.PlanTask(owner, task.Id, task.Revision, slot);
            // The follow-up task save can leave only a task notification. Read the
            // calendar again after either event outcome that changes the local copy.
            if (result.Event is (SaveResult.Saved or SaveResult.Waiting) && IsLoaded && !IsLocked
                && ReferenceEquals(session, owner) && Current == calendar)
                calendar.OnCoreChanged(CoreChange.Events);
            // These notices contain no item data. The account's MainPage keeps them through a lock or reauthentication.
            switch (result.Event)
            {
                case SaveResult.Waiting:
                    ShowMoveWarning("The event is queued for sync. The task was left unchanged. Do not repeat the placement.");
                    break;
                case SaveResult.Saved when result.Task is not SaveResult.Saved:
                    var reason = result.Task switch
                    {
                        SaveResult.Waiting => "The task change is queued for sync.",
                        SaveResult.Conflict => "The task changed elsewhere.",
                        SaveResult.Refused => "The task change was refused.",
                        _ => "The task change could not be confirmed.",
                    };
                    ShowMoveWarning($"The event was saved. {reason} Check both after sync. Do not repeat the placement.");
                    break;
                case SaveResult.Saved:
                    Planner.Outcome(options.Action switch
                    {
                        PlannedTaskAction.Complete => "Event added. Task marked completed.",
                        PlannedTaskAction.Delete => "Event added. Task deleted.",
                        _ => "Event added. Task still open with the label “Scheduled”.",
                    });
                    break;
                case SaveResult.Refused refused:
                    Tell(Messages.NotSaved("The event", refused.Reason) + " The task was left unchanged.");
                    break;
                default:
                    Tell("The task changed elsewhere. No event was added.");
                    break;
            }
        }
        catch (CoreException.InvalidInput) { Tell("Check the date, duration and time. Avoid skipped or repeated hours."); }
        catch (CoreException error) when (error is CoreException.ReadOnly or CoreException.AccessUnconfirmed
            or CoreException.Unsupported or CoreException.NotFound or CoreException.WaitingChanges)
        {
            if (ReferenceEquals(owner, session))
                Tell("Couldn’t verify this placement. Check the task, calendar and sync status. No event was added.");
        }
        catch (CoreException error)
        {
            if (submitted) ShowMoveWarning("The event could not be confirmed. Check the calendar and task after sync. Do not repeat the placement.");
            else if (ReferenceEquals(owner, session)) Tell(Messages.For(error));
        }
        finally { EndPlanning(owner); }
    }
}
