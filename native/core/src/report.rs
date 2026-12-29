//! Text for the user to inspect before copying. The renderer accepts only
//! finite states and a count, never an account, item, timestamp or error text.
use crate::{OfflineCopy, RefusalReason, SyncPhase, SyncStatus, WaitingState};
use std::collections::BTreeSet;

fn refusal(reason: RefusalReason) -> &'static str {
    match reason {
        RefusalReason::Server => "server_refused",
        RefusalReason::RepeatDaysFixed => "repeat_days_fixed",
        RefusalReason::NotWritable => "not_writable",
        RefusalReason::PlanLimit => "plan_limit",
        RefusalReason::NotStored => "not_stored",
    }
}

pub(crate) fn details(
    sync: &SyncStatus,
    queue: impl Iterator<Item = (WaitingState, Option<RefusalReason>)>,
) -> String {
    let phase = match sync.phase {
        SyncPhase::Idle => "idle",
        SyncPhase::Syncing => "syncing",
        SyncPhase::Offline => "offline",
        SyncPhase::Failed => "failed",
    };
    let copy = match sync.copy_state {
        OfflineCopy::Kept => "kept",
        OfflineCopy::NotKept => "off",
        OfflineCopy::Locked => "locked",
        OfflineCopy::Failed => "failed",
    };
    let mut codes = BTreeSet::new();
    for (state, reason) in queue {
        let code = match state {
            WaitingState::Waiting => match reason {
                Some(reason) => refusal(reason),
                None => continue,
            },
            WaitingState::Conflict => "conflict",
            WaitingState::Refused { reason } => refusal(reason),
            WaitingState::Unreadable => "unreadable",
        };
        codes.insert(code);
    }
    let errors = if codes.is_empty() {
        "none".to_owned()
    } else {
        codes.into_iter().collect::<Vec<_>>().join(", ")
    };
    let count = sync.waiting_changes.max(0);
    format!("Sync: {phase}\nOffline copy: {copy}\nWaiting changes: {count}\nQueue errors: {errors}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_fixed_codes_and_counts_without_times_or_queue_order() {
        let status = SyncStatus {
            phase: SyncPhase::Offline,
            last_synced: Some(std::time::SystemTime::UNIX_EPOCH),
            waiting_changes: 4,
            copy_state: OfflineCopy::NotKept,
        };
        let queue = [
            (WaitingState::Waiting, Some(RefusalReason::PlanLimit)),
            (WaitingState::Conflict, None),
            (WaitingState::Waiting, None),
            (WaitingState::Conflict, None),
        ];
        let expected =
            "Sync: offline\nOffline copy: off\nWaiting changes: 4\nQueue errors: conflict, plan_limit";
        assert_eq!(details(&status, queue.into_iter()), expected);
        assert_eq!(details(&status, queue.into_iter().rev()), expected);
    }
}
