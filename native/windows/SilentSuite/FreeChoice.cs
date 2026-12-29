// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

internal static class FreeChoice
{
    internal static bool CanReadLists(SyncStatus? status) =>
        status is { Phase: SyncPhase.Idle, WaitingChanges: >= 0, LastSynced: not null,
            CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) };

    internal static bool CanChooseNotes(SyncStatus? status) =>
        CanReadLists(status) && status?.WaitingChanges == 0;

    // Only the core knows whether all pending changes can safely resume on one list.
    // A missing restriction is not permission to switch while changes are queued.
    internal static bool CanChooseList(SyncStatus? status, string? limitedTo, PlanList row)
    {
        if (!CanReadLists(status) || row.Selected || string.IsNullOrEmpty(row.Id)) return false;
        return status?.WaitingChanges == 0 ? limitedTo is null : row.Id == limitedTo;
    }
}
