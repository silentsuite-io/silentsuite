// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The core matches a generated occurrence to its contact. A title or a date alone is never a link.
struct BirthdayContactLink: View {
    let editor: EditorState
    let event: EventDetails

    private struct Request: Equatable {
        let session: SessionState
        let owner: ObjectIdentifier
        let generation: Int
        let contacts: Int
    }

    @State private var match: (request: Request, id: String)?
    private var model: AppModel { editor.model }
    private var state: WindowState { editor.window }
    private var target: EditorTarget { .existing(occurrenceID: event.occurrenceId) }

    private var request: Request? {
        guard let session = model.session, case .signedIn = session, !model.isLocked, !model.failed,
              !model.contactsFailed, !model.preferences.signingOut, model.listChoices.ready,
              !editor.isClosed, !editor.canWrite, editor.revision == event.revision, state.editor == target,
              state.area == .calendar else { return nil }
        return Request(session: session, owner: ObjectIdentifier(model.preferences),
                       generation: model.listGeneration, contacts: model.contactsGeneration)
    }

    private func visible(_ id: String) -> Bool {
        model.contacts.contains { $0.id == id && model.listChoices.hidden[.contacts]?.contains($0.bookId) != true }
    }

    var body: some View {
        let key = request
        VStack(alignment: .leading, spacing: 0) {
            if let match, match.request == key {
                let showCard = visible(match.id)
                VStack(alignment: .leading, spacing: 4) {
                    Text(state.language.text("birthdays.source")).paragraph(.sm).foregroundStyle(Look.muted)
                    Button {
                        guard request == match.request, !editor.isBusy, !state.navigationBlocked,
                              state.canLeavePage(model, closing: target), visible(match.id) == showCard else { return }
                        state.birthdayContact = showCard ? (match.request.owner, match.id) : nil
                        state.editor = nil
                        state.area = .contacts
                    } label: {
                        Text(state.language.text(showCard ? "birthdays.openContact" : "birthdays.openContacts"))
                            .underline().line(.sm, .medium).foregroundStyle(Look.primaryText).focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityIdentifier("birthday-contact")
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(12)
                .panel(Look.surface, radius: 8)
                .padding(.horizontal, 24)
            }
        }
        .task(id: key) {
            guard !Task.isCancelled, request == key else { return }
            match = nil
            guard let key, case .allDay(let day, _) = event.draft.span else { return }
            // Read locally, including when a reminder opened a day outside the visible grid.
            let days = try? await model.client.days(firstDay: day, dayCount: 1, displayZone: state.display.zone)
            guard !Task.isCancelled, request == key, let item = days?.first?.occurrences.first(where: {
                $0.id == event.occurrenceId && $0.revision == event.revision && !$0.waiting
            }), let id = item.birthdayOf else { return }
            match = (key, id)
        }
    }
}
