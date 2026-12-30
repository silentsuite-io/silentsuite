// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The calendar snapshot already includes provider freshness and counts. Visibility is
/// the same device preference as the sidebar, keyed by the full calendar ID including epoch.
struct ProviderCalendars: View {
    let model: AppModel
    let state: WindowState
    let calendars: [Calendar]
    let choices: ListChoices
    @State private var question: Decision?
    @State private var submitted: String?

    private struct Decision: Identifiable {
        let id: String
        let owner: SessionState
        let proposal: ReplicaProposal
        let apply: Bool
    }

    var body: some View {
        Group {
            if calendars.contains(where: { $0.provider?.replica?.proposals.isEmpty == false }) {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 6) { sources }
                }
                .frame(height: 208)
            } else if calendars.count > 3 {
                ScrollView { rows }.frame(height: 100)
            } else {
                rows
            }
        }
        .padding(.horizontal, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(!choices.ready || model.preferences.signingOut)
        .sheet(item: $question) { choice in
            confirmation(choice)
        }
    }

    private var rows: some View {
        VStack(alignment: .leading, spacing: 8) { sources }
    }

    private var sources: some View {
        ForEach(calendars, id: \.id) { calendar in
            if let provider = calendar.provider {
                // Proposal indices are unique only within their calendar.
                VStack(alignment: .leading, spacing: 6) {
                    row(calendar, provider)
                    if let replica = provider.replica {
                        ForEach(replica.proposals.indices, id: \.self) { index in
                            proposal(replica.proposals[index])
                        }
                    }
                }
            }
        }
    }

    private func proposal(_ item: ReplicaProposal, actions: Bool = true) -> some View {
        let language = state.language
        let status = item.paused ? "paused" : item.state
        let heading = [item.title, label(item.action), label(status)].joined(separator: " · ")
        return VStack(alignment: .leading, spacing: 0) {
            Text(verbatim: heading).paragraph(.sm)
            if item.state != "queued" {
                ForEach(item.changes.indices, id: \.self) { index in
                    let change = item.changes[index]
                    let value = change.proposed ?? language.string("proposal.empty")
                    let after = language.string("proposal.proposed \(value)")
                    let provider = change.provider.map { current in
                        let text = current.value ?? language.string("proposal.empty")
                        return " · " + language.string("proposal.provider \(text)")
                    } ?? ""
                    Text(verbatim: label(change.field) + " · " + after + provider)
                        .paragraph(.sm).foregroundStyle(Look.muted)
                }
            }
            if let occurrence = item.occurrence {
                Text(verbatim: language.string("proposal.occurrence \(occurrence)"))
                    .paragraph(.sm).foregroundStyle(Look.muted)
            }
            if actions, let id = item.reviewId, !item.paused, let owner = model.planningSession {
                HStack(spacing: 12) {
                    Button {
                        question = Decision(id: id, owner: owner, proposal: item, apply: false)
                    } label: {
                        Text(language.text("proposal.keep")).underline().line(.sm, .medium).focusMark()
                    }
                    .accessibilityIdentifier("replica-keep")
                    if item.canApply {
                        Button {
                            question = Decision(id: id, owner: owner, proposal: item, apply: true)
                        } label: {
                            Text(language.text("proposal.apply")).underline().line(.sm, .medium).focusMark()
                        }
                        .accessibilityIdentifier("replica-apply")
                    }
                }
                .buttonStyle(Bare())
                .foregroundStyle(Look.primaryText)
                .disabled(state.contentBlocked || !ready(owner, id))
            }
        }
        .padding(.leading, 22)
    }

    private func idle(_ sync: SyncStatus) -> Bool {
        sync.phase == .idle && sync.waitingChanges == 0 && sync.lastSynced != nil &&
            (sync.copyState == .kept || sync.copyState == .notKept)
    }

    private func ready(_ owner: SessionState, _ id: String) -> Bool {
        guard model.planningSession == owner, model.listChoices === choices, !model.failed,
              let sync = model.sync, idle(sync), model.waiting.isEmpty, !model.preferences.busy,
              state.area == .calendar, state.canOpenAccountSettings(model), submitted != id else { return false }
        return source(for: id) != nil
    }

    private func source(for id: String) -> Calendar? {
        model.calendars.first { calendar in
            guard let provider = calendar.provider, !provider.stale,
                  let replica = provider.replica, replica.state == "active" else { return false }
            return replica.proposals.contains { $0.reviewId == id && !$0.paused }
        }
    }

    private func confirmation(_ choice: Decision) -> some View {
        let language = state.language
        let title = choice.apply ? language.string("proposal.apply") : language.string("proposal.keep")
        let warning: LocalizedStringResource = !choice.apply ? "proposal.discardWarning" :
            (choice.proposal.action == "delete" ? "proposal.deleteWarning" : "proposal.applyWarning")
        return VStack(alignment: .leading, spacing: 16) {
            Text(verbatim: title).font(.headline)
            if model.planningSession == choice.owner, model.listChoices === choices,
               let source = source(for: choice.id) {
                Text(verbatim: source.name)
                    .accessibilityIdentifier("replica-source")
                ScrollView { proposal(choice.proposal, actions: false) }
                    .frame(maxHeight: 160)
                Text(verbatim: language.string(warning)).fixedSize(horizontal: false, vertical: true)
            }
            HStack {
                Button("Cancel") { question = nil }
                    .keyboardShortcut(.defaultAction)
                    .accessibilityIdentifier("replica-cancel")
                Spacer()
                Button(title) { resolve(choice) }
                    .disabled(state.contentBlocked || !ready(choice.owner, choice.id))
                    .accessibilityIdentifier("replica-confirm")
            }
        }
        .padding(24)
        .frame(width: 448)
        .onExitCommand { question = nil }
        .onChange(of: model.planningSession) { _, owner in
            if owner != choice.owner { question = nil }
        }
    }

    private func resolve(_ choice: Decision) {
        guard question?.id == choice.id, !state.contentBlocked, ready(choice.owner, choice.id) else { return }
        question = nil
        // Use the same navigation and quit barrier as placing a task in this calendar.
        state.planningBusy = true
        Task {
            defer { state.planningBusy = false }
            let client = model.client
            do {
                guard idle(try await client.syncStatus()), try await client.sessionState() == choice.owner,
                      ready(choice.owner, choice.id) else { throw CoreError.AccessUnconfirmed }
                submitted = choice.id
                let result: ListStatus
                if choice.apply {
                    result = try await client.applyReplica(session: choice.owner, reviewId: choice.id)
                } else {
                    result = try await client.keepReplica(session: choice.owner, reviewId: choice.id)
                }
                if result == .done { return }
            } catch {
                // A missing reply requires a fresh comparison, never a repeated submission.
            }
            if model.planningSession == choice.owner && model.listChoices === choices {
                await NSAlert.say(state.language.string("proposal.resolveError"))
            }
        }
    }

    private func label(_ key: String) -> String {
        let language = state.language
        switch key {
        case "create": return language.string("proposal.create")
        case "update": return language.string("proposal.update")
        case "delete": return language.string("proposal.delete")
        case "paused": return language.string("proposal.paused")
        case "queued": return language.string("proposal.queued")
        case "conflict": return language.string("proposal.conflict")
        case "denied": return language.string("proposal.denied")
        case "unsupported": return language.string("proposal.unsupported")
        case "needs-confirmation": return language.string("proposal.needsConfirmation")
        case "SUMMARY": return language.string("proposal.SUMMARY")
        case "LOCATION": return language.string("proposal.LOCATION")
        case "DESCRIPTION": return language.string("proposal.DESCRIPTION")
        case "DTSTART": return language.string("proposal.DTSTART")
        case "DTEND": return language.string("proposal.DTEND")
        default: return key
        }
    }

    private func row(_ calendar: Calendar, _ provider: ProviderStatus) -> some View {
        let name = label(calendar.name, stale: provider.stale)
        let info = status(provider)
        return Toggle(isOn: Binding(get: {
            choices.hidden[.calendar]?.contains(calendar.id) != true
        }, set: { shown in
            guard choices === model.listChoices, state.area == .calendar, !state.navigationBlocked,
                  !model.isLocked, !model.failed, !model.preferences.signingOut,
                  case .signedIn = model.session, model.isProvider(calendar.id) else { return }
            choices.show(calendar.id, shown, in: .calendar, model: model)
        })) {
            (Text(verbatim: name + " · ") + Text(verbatim: info).foregroundColor(Look.muted))
                .paragraph(.sm)
                .lineLimit(2)
        }
        .toggleStyle(WebCheckbox())
        .accessibilityLabel(Text(verbatim: name + " · " + info))
        .accessibilityIdentifier("provider-visibility")
        .help(name + " · " + info)
    }

    private func label(_ name: String, stale: Bool) -> String {
        // Real stale snapshots already have this English suffix in their sidebar name.
        let suffix = " (out of date)"
        if stale && name.hasSuffix(suffix) { return String(name.dropLast(suffix.count)) }
        return name
    }

    private func status(_ provider: ProviderStatus) -> String {
        let language = state.language
        if let replica = provider.replica {
            switch replica.state {
            case "active":
                guard let raw = replica.lastConfirmedExchange else {
                    return language.string("provider.awaiting")
                }
                if let date = exchangeDate(raw) {
                    return language.string("provider.confirmed \(date)")
                }
            case "initializing": return language.string("provider.initializing")
            case "paused": return language.string("provider.paused")
            case "disconnected": return language.string("provider.disconnected")
            default: break
            }
        }
        let view = language.string(provider.stale ? "provider.stale" : "provider.readOnly")
        let pending = Int(provider.pending)
        guard pending > 0 else { return view }
        return view + " · " + language.string("provider.pending \(pending)")
    }

    private func exchangeDate(_ raw: String) -> String? {
        let instant = (try? Date.ISO8601FormatStyle(includingFractionalSeconds: true).parse(raw))
            ?? (try? Date.ISO8601FormatStyle().parse(raw))
        guard let instant else { return nil }
        let display = state.display
        let zone = display.clock.timeZone
        let wall = instant.addingTimeInterval(Double(zone.secondsFromGMT(for: instant)))
        let style = Date.FormatStyle(timeZone: .gmt).locale(state.language.locale).year().month().day()
        let date = display.date(CivilDate(gmt: wall), fallback: wall.formatted(style))
        var locale = Locale.Components(locale: state.language.locale)
        locale.hourCycle = display.uses24Hours ? .zeroToTwentyThree : .oneToTwelve
        let time = Date.FormatStyle(timeZone: zone).locale(Locale(components: locale)).hour().minute().second()
        return date + ", " + instant.formatted(time)
    }
}
