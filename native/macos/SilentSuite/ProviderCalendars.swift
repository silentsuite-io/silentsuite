// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The calendar snapshot already includes provider freshness and counts. Visibility is
/// the same device preference as the sidebar, keyed by the full calendar ID including epoch.
struct ProviderCalendars: View {
    let model: AppModel
    let state: WindowState
    let calendars: [Calendar]
    let choices: ListChoices

    var body: some View {
        Group {
            if calendars.contains(where: { $0.provider?.replica?.proposals.isEmpty == false }) {
                ScrollView {
                    LazyVStack(alignment: .leading, spacing: 6) { sources }
                }
                .frame(height: 164)
            } else if calendars.count > 3 {
                ScrollView { rows }.frame(height: 100)
            } else {
                rows
            }
        }
        .padding(.horizontal, 4)
        .frame(maxWidth: .infinity, alignment: .leading)
        .disabled(!choices.ready || model.preferences.signingOut)
    }

    private var rows: some View {
        VStack(alignment: .leading, spacing: 8) { sources }
    }

    private var sources: some View {
        ForEach(calendars, id: \.id) { calendar in
            if let provider = calendar.provider {
                row(calendar, provider)
                if let replica = provider.replica {
                    ForEach(replica.proposals.indices, id: \.self) { index in
                        proposal(replica.proposals[index])
                    }
                }
            }
        }
    }

    private func proposal(_ item: ReplicaProposal) -> some View {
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
        }
        .padding(.leading, 22)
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
