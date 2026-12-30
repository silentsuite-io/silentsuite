// SPDX-License-Identifier: AGPL-3.0-only
using SilentSuite.Core;

namespace SilentSuite;

internal sealed record ReplicaReview(SessionState Owner, string CalendarId, ReplicaProposal Proposal)
{
    internal bool SameProposal(ReplicaProposal other) =>
        (other with { Changes = Proposal.Changes }) == Proposal && other.Changes.SequenceEqual(Proposal.Changes);

    internal bool Matches(ProviderStatus? provider) =>
        provider is { Stale: false, Replica: { State: "active" } replica } && replica.Proposals.Any(SameProposal);
}

public sealed partial class MainPage
{
    // A reply may be lost. Only a fresh review from the core can offer another choice.
    private readonly HashSet<string> submittedReviews = [];

    internal bool CanReview(ProviderStatus provider, ReplicaProposal proposal) =>
        PlanningSynced && provider is { Stale: false, Replica.State: "active" }
        && !proposal.Paused && proposal.State is "conflict" or "denied" or "unsupported"
        && !string.IsNullOrWhiteSpace(proposal.ReviewId) && !submittedReviews.Contains(proposal.ReviewId);

    internal async Task ResolveReplica(CalendarSection calendar, ReplicaReview review, string details, bool apply)
    {
        const string changed = "The proposal or sync status changed. Sync and review the proposal again.";
        void Unconfirmed() => ShowMoveWarning(Translate("Could not confirm this choice. Sync and review the current provider version.")
            + " " + Translate("Do not repeat this choice."));
        var (owner, id, proposal) = review;
        if (proposal.ReviewId is not { } handle || (apply && !proposal.CanApply)) return;
        bool CurrentReview() => ReferenceEquals(session, owner) && Current == calendar && calendar.IsLoaded
            && PlanningReady && calendar.Collections.Any(c => c.Id == id && c.Provider is { } provider
                && CanReview(provider, proposal) && review.Matches(provider));
        if (IsSaving || !CurrentReview()) return;

        HoldPlanning();
        var submitted = false;
        try
        {
            using var stop = new CancellationTokenSource();
            planQuestion = stop;
            var delete = apply && proposal.Action == "delete";
            var title = Translate(apply ? "Apply my change" : "Keep provider version") + "?";
            var effect = Translate(!apply ? "Only this proposal will be discarded. The provider’s event will stay unchanged."
                : delete ? "This will queue a request to delete the event from the provider’s calendar."
                : "This will queue your changes for the provider and replace this proposal.");
            var action = Translate(!apply ? "Discard proposal" : delete ? "Queue deletion" : "Queue change");
            if (!await Messages.Confirm(XamlRoot, title, $"{effect}\n\n{details}", action, Translate("Cancel"), stop.Token))
                return;

            if (!CurrentReview() || !(await core.Calendars()).Any(c => c.Id == id && review.Matches(c.Provider))
                || (await core.WaitingChanges()).Length != 0
                || await core.SyncStatus() is not { Phase: SyncPhase.Idle, LastSynced: not null, WaitingChanges: 0,
                    CopyState: not (OfflineCopy.Locked or OfflineCopy.Failed) }
                || await core.SessionState() != owner || stop.IsCancellationRequested || !CurrentReview())
            {
                if (ReferenceEquals(session, owner) && !IsLocked) Tell(Translate(changed));
                return;
            }

            Problem.IsOpen = false;
            submitted = submittedReviews.Add(handle);
            if (!submitted) return;
            var result = apply ? await core.ApplyReplica(owner, handle) : await core.KeepReplica(owner, handle);
            switch (result)
            {
                case ListStatus.Done:
                    break; // The core publishes the refreshed calendars.
                case ListStatus.Conflict:
                    if (ReferenceEquals(session, owner) && !IsLocked) Tell(Translate(changed));
                    break;
                case ListStatus.Refused:
                    if (ReferenceEquals(session, owner) && !IsLocked)
                        Tell(Translate("The choice was refused. Sync and check calendar access."));
                    break;
                case ListStatus.Unconfirmed:
                default:
                    Unconfirmed();
                    break;
            }
        }
        catch (CoreException)
        {
            if (submitted) Unconfirmed();
            else if (ReferenceEquals(session, owner) && !IsLocked) Tell(Translate(changed));
        }
        finally
        {
            planQuestion = null;
            if (submitted) calendar.ShowProviders();
            EndPlanning(owner);
        }
    }
}
