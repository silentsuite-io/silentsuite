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
            if calendars.count > 3 {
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
        VStack(alignment: .leading, spacing: 8) {
            ForEach(calendars, id: \.id) { calendar in
                if let provider = calendar.provider {
                    row(calendar, provider)
                }
            }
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
