// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

internal sealed record ManagedList(ItemList List, ListControls Controls)
{
    internal bool CanDelete => List.CanWrite && Controls.CanEdit && Controls.DeleteBlock is null;
    internal bool CanClear => List.CanWrite && Controls.CanEdit && Controls.Count > 0 &&
        Controls.DeleteBlock is null or ListBlock.LastOne;

    // A queue can settle without changing the last sync time. Duplicate idle
    // notifications must not start another read if the server still has gaps.
    internal static bool SyncFinished(SyncStatus? previous, SyncStatus status) =>
        status is { Phase: SyncPhase.Idle, WaitingChanges: 0, LastSynced: not null } &&
        (previous is not { Phase: SyncPhase.Idle, WaitingChanges: 0 } || previous.LastSynced != status.LastSynced);

    internal static async Task<ListStatus?> Clear(string revision, Func<Task<bool>> mayContinue,
        Func<string, Task<ClearBatch>> step, Action<uint> progress)
    {
        uint deleted = 0;
        while (await mayContinue())
        {
            var batch = await step(revision);
            if (batch.Status != ListStatus.Done) return batch.Status;
            deleted += batch.Deleted;
            progress(deleted);
            if (batch.NextRevision is not { } next) return ListStatus.Done;
            // A periodic sync page can return zero deletions and the same revision.
            // Yield to Stop and session notifications even when that page is already available.
            revision = next;
            await Task.Yield();
        }
        return null;
    }
}
