// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

public sealed partial class MainPage
{
    private const string NotebookMarker = "notes.setup";
    private const string ListFailed = "Your first notebook was not created: Notes could not load your notebook list from the server, and it creates one only after checking that you have none.";
    private const string NotConfirmedNotebook = "The server did not confirm your first notebook. Notes checks the server for it before it creates another one.";

    private int notesVisit;
    private bool readNotebooks;
    private bool sawNotebook;
    private bool settingUpNotebook;
    private bool recheckNotebook;
    private bool markerChecked;
    private string? notebookFailure;

    private static bool SyncedForNotebook(SyncStatus? status) => status is
        { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0,
            CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) };

    private bool SetupPending => Current == Notes && Notes.Collections.Length == 0
        && (!readNotebooks || settingUpNotebook || notebookFailure is not null || NotebookReady);

    private bool NotebookReady => readNotebooks && IsLoaded && Current == Notes && Notes.IsLoaded && !sawNotebook
        && Notes.Collections.Length == 0 && !IsEditing && !HoldingSettings && !writingList && !Side.EditingNotebook
        && !unconfirmedLists.ContainsKey(Notes) && CanManageLists && !IsLocked
        && waiting.Length == 0 && SyncedForNotebook(CopyStatus);

    private void ShowNotebookSetup()
    {
        if (Current != Notes) return;
        Side.AllowListCreation(CanManageLists && !SetupPending);
        var relevant = readNotebooks && !sawNotebook && Notes.Collections.Length == 0 && !IsLocked
            && session is SessionState.SignedIn { Hosted: false };
        var message = !relevant ? null
            : !CanManageLists ? "Your account is currently read-only, so your first notebook can’t be created yet. Notes creates it once write access is restored."
            : notebookFailure ?? (CopyStatus?.Phase == SyncPhase.Offline ? "Connect to create your first notebook." : null);
        Notes.ShowSetup(message is null ? null : Translate(message), relevant && CanManageLists && notebookFailure is not null,
            NotebookReady || settingUpNotebook);
    }

    // A sync can find an unanswered creation, including on the next launch.
    private async void ClearResolvedMarker()
    {
        if (markerChecked || settingUpNotebook || !IsLoaded || IsLocked ||
            session is not SessionState.SignedIn { Hosted: false } owner) return;
        markerChecked = true;
        try
        {
            if (await core.DeviceValue(NotebookMarker) is not null && IsLoaded && !IsLocked
                && ReferenceEquals(session, owner) && !settingUpNotebook && Notes.Collections.Length > 0)
                await core.SetDeviceValue(NotebookMarker, null);
        }
        catch (CoreException) { markerChecked = false; }
    }

    internal async void CheckFirstNotebook(bool retry = false)
    {
        if (Current != Notes) return;
        // A deletion on another device must not create a replacement in an open tab.
        if (Notes.Collections.Length > 0)
        {
            sawNotebook = true;
            notebookFailure = null;
            ClearResolvedMarker();
        }
        ShowNotebookSetup();
        if (settingUpNotebook)
        {
            if (!retry) recheckNotebook = true;
            return;
        }
        if (!NotebookReady || retry != (notebookFailure is not null)) return;

        var owner = session;
        var visit = notesVisit;
        bool SameAccount() => IsLoaded && ReferenceEquals(session, owner);
        bool CurrentVisit() => SameAccount() && visit == notesVisit && NotebookReady;
        settingUpNotebook = true;
        recheckNotebook = false;
        var dispatched = false;
        ShowNotebookSetup();
        try
        {
            // Remember an unanswered attempt across navigation and restarts. A retry
            // still goes through the core's complete fresh server listing.
            var marker = await core.DeviceValue(NotebookMarker);
            if (!CurrentVisit()) return;
            if (marker is not null && !retry)
            {
                notebookFailure = marker == "list" ? ListFailed : NotConfirmedNotebook;
                return;
            }
            if ((await core.Notebooks()).Length != 0 || !CurrentVisit()) return;
            markerChecked = false;
            await core.SetDeviceValue(NotebookMarker, "pending");
            if (!CurrentVisit() || await core.SessionState() != owner ||
                !SyncedForNotebook(await core.SyncStatus()) || !CurrentVisit())
            {
                if (SameAccount()) await core.SetDeviceValue(NotebookMarker, marker);
                return;
            }

            dispatched = true;
            var result = await core.EnsureFirstNotebook(owner, Translate("Personal Notes"));
            if (!SameAccount()) return;
            if (result.Status != ListStatus.Done && Notes.Collections.Length == 0)
            {
                notebookFailure = NotConfirmedNotebook;
                return;
            }
            notebookFailure = null;
            if (visit == notesVisit) sawNotebook = true;
            await core.SetDeviceValue(NotebookMarker, null);
            if (SameAccount()) markerChecked = true;
            if (SameAccount() && Current == Notes) await Notes.LoadCollections();
        }
        catch (CoreException)
        {
            if (!SameAccount() || sawNotebook) return;
            // Do not weaken the warning if a fresh check after an unanswered creation fails.
            notebookFailure ??= ListFailed;
            if (notebookFailure == ListFailed)
            {
                markerChecked = false;
                try { await core.SetDeviceValue(NotebookMarker, "list"); }
                catch (CoreException) { } // Keep the in-memory retry gate even without storage.
            }
        }
        finally
        {
            settingUpNotebook = false;
            ShowNotebookSetup();
            if (SameAccount() && Notes.Collections.Length > 0) ClearResolvedMarker();
            if (retry && SameAccount() && visit == notesVisit && notebookFailure is not null) Notes.AnnounceSetupFailure();
            // Coalesce a completed sync during preflight. Never replay a dispatched write.
            if (Current == Notes && (visit != notesVisit || !ReferenceEquals(session, owner)
                || (!dispatched && recheckNotebook))) CheckFirstNotebook();
        }
    }
}
