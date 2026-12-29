// SPDX-License-Identifier: AGPL-3.0-only
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using SilentSuite.Core;

namespace SilentSuite;

// One note for each change that the server has not confirmed or not taken.
public sealed partial class WaitingNotes : UserControl
{
    private string shown = "";

    public WaitingNotes() => InitializeComponent();

    // Shows the current version with what was typed.
    internal event Action<WaitingChange>? OpenRequested;

    internal event Action<WaitingChange>? DiscardRequested;

    internal Func<WaitingChange, Task>? Retry { get; set; }

    internal static bool IsPlanWait(WaitingChange change) =>
        change is { State: WaitingState.Waiting, WaitingReason: RefusalReason.PlanLimit };

    internal void Show(WaitingChange[] changes)
    {
        // Notes that stay the same also keep the focus.
        var now = string.Join('\n', changes.Select(change => $"{change.ChangeId} {change.State} {change.WaitingReason} {change.Title}"));
        if (now == shown) return;
        shown = now;
        Visibility = changes.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
        List.Children.Clear();
        // First what does not settle by itself.
        foreach (var change in changes.OrderBy(change => change.State is WaitingState.Waiting))
        {
            List.Children.Add(Note(change));
        }
    }

    private InfoBar Note(WaitingChange change)
    {
        var note = new InfoBar
        {
            IsOpen = true,
            IsClosable = change.State is not WaitingState.Waiting,
            Message = Text(change),
            Severity = InfoBarSeverity.Warning,
        };
        note.Closing += (_, e) =>
        {
            if (e.Reason != InfoBarCloseReason.CloseButton) return;
            e.Cancel = true; // The note goes when the core has forgotten the change.
            DiscardRequested?.Invoke(change);
        };

        var button = new Button();
        AutomationProperties.SetAutomationId(button, "WaitingButton");
        if (change.State is not WaitingState.Waiting && change.Content is
            (WaitingContent.ForNote { Draft: null } or WaitingContent.ForEvent { Scope: EditScope.ThisAndFuture, Draft: null }))
        {
            // Only dismiss the rejected deletion. Never retry on newer data.
            return note;
        }
        if (change.State is WaitingState.Conflict || (change.State is WaitingState.Refused && !IsDeletion(change)))
        {
            button.Content = "Open";
            button.Click += (_, _) => OpenRequested?.Invoke(change);
            note.ActionButton = button;
        }
        else if (change.State is not WaitingState.Unreadable)
        {
            button.Content = change.State is WaitingState.Waiting ? "Check again" : "Try again";
            button.Click += async (_, _) =>
            {
                button.IsEnabled = false;
                await (Retry?.Invoke(change) ?? Task.CompletedTask);
                button.IsEnabled = true;
            };
            note.ActionButton = button;
        }
        return note;
    }

    private static string Text(WaitingChange change)
    {
        var name = Messages.Quoted(change.Title);
        return change.State switch
        {
            WaitingState.Waiting when IsPlanWait(change) =>
                $"{name} is pending on this device because of a plan limit. Sync will try again.",
            WaitingState.Waiting => $"{name} is not confirmed by the server.",
            WaitingState.Unreadable => "Changes on this device could not be read.",
            _ when change.Content is WaitingContent.ForEvent { Scope: EditScope.ThisAndFuture, Draft: null } =>
                $"{name} was not deleted. Open the series again to review which events to delete.",
            _ when change.Content is WaitingContent.ForEvent { Scope: EditScope.ThisAndFuture } =>
                $"{name} could not be split. Open your changes to save them as a new event.",
            WaitingState.Conflict when IsDeletion(change) => $"{name} was changed elsewhere and not deleted.",
            WaitingState.Conflict when !IsNew(change) => $"{name} was changed elsewhere. Your changes are not saved.",
            WaitingState.Refused refused => Messages.NotSaved(name, refused.Reason, IsDeletion(change)),
            _ => $"{name} was not saved.",
        };
    }

    internal static bool IsDeletion(WaitingChange change) => change.Content is
        WaitingContent.ForEvent { Draft: null } or WaitingContent.ForTask { Draft: null }
        or WaitingContent.ForContact { Draft: null } or WaitingContent.ForNote { Draft: null };

    private static bool IsNew(WaitingChange change) => change.Content is
        WaitingContent.ForEvent { OccurrenceId: null } or WaitingContent.ForTask { TaskId: null }
        or WaitingContent.ForContact { ContactId: null } or WaitingContent.ForNote { NoteId: null };
}
