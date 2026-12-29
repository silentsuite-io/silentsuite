// SPDX-License-Identifier: AGPL-3.0-only

/// Only core knows whether all queued edits target one collection and none may
/// already have reached the server. Never infer that exception from local titles.
enum FreeChoiceAccess: Equatable {
    case all
    case only(String)
    case blocked

    init(waitingCount: Int32?, planWaitIDs: [String]?, limitedTo: String?) {
        // Sync status and the pending entries arrive separately. A nil array means
        // at least one entry is not waiting on a plan limit.
        guard let waitingCount, let planWaitIDs, Int(waitingCount) == planWaitIDs.count else {
            self = .blocked
            return
        }
        if waitingCount == 0 {
            self = limitedTo == nil ? .all : .blocked
        } else if let limitedTo, !limitedTo.isEmpty {
            self = .only(limitedTo)
        } else {
            self = .blocked
        }
    }

    var allowsNotes: Bool { self == .all }

    func allowsList(_ id: String) -> Bool {
        switch self {
        case .all: true
        case .only(let target): id.utf8.elementsEqual(target.utf8)
        case .blocked: false
        }
    }
}
