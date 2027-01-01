// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// The core owns storage, encryption and account cleanup. Each sign-in gets a
/// fresh instance so a delayed read or a queued write cannot cross accounts.
@MainActor @Observable
final class ListChoices {
    let firstNotebook = FirstNotebook()
    let planning = TaskPlanning()
    private(set) var holidays = HolidayOptions()
    private(set) var holidayRows: [CivilDate: [Occurrence]] = [:]
    private(set) var holidaysReady = false

    func displayHolidays(in language: AppLanguage) {
        holidayRows = [:]
        guard !holidays.country.isEmpty else { return }
        for item in publicHolidays(language: language.rawValue, country: holidays.country, region: holidays.region) {
            if case .allDay(let first, _) = item.span { holidayRows[first, default: []].append(item) }
        }
    }

    func chooseHolidays(_ next: HolidayOptions, model: AppModel, language: AppLanguage) {
        guard holidaysReady, model.listChoices === self, !model.isLocked, !model.hasEnded else { return }
        holidays = next
        displayHolidays(in: language)
        save(model, name: "calendar.holidays", value: next.value)
    }

    private static let keys: [WindowArea: String] = [
        .calendar: "event", .tasks: "task", .contacts: "contact", .notes: "note"
    ]
    private(set) var defaults: [WindowArea: String] = [:]
    private(set) var hidden: [WindowArea: Set<String>] = [:]
    // nil means unavailable. An unreadable table must never be replaced with an empty one.
    private var labelColors: [String: String]?
    private(set) var markdownImport = false
    private(set) var savingMarkdown = false
    private(set) var ready = false
    private(set) var failed = false
    private var reading = false
    @ObservationIgnored private var lastWrite: Task<Void, Never>?

    func load(_ model: AppModel) async {
        guard !ready, !reading, !model.isLocked, !model.hasEnded, let owner = model.account else { return }
        reading = true
        failed = false
        defer { reading = false }
        do {
            var storedDefaults: [WindowArea: String] = [:]
            var storedHidden: [WindowArea: Set<String>] = [:]
            for (area, key) in Self.keys {
                guard model.listChoices === self, model.account == owner else { return }
                storedDefaults[area] = try await model.client.deviceValue(name: "default." + key)
                guard model.listChoices === self, model.account == owner else { return }
                if let json = try await model.client.deviceValue(name: "hidden." + key) {
                    storedHidden[area] = try JSONDecoder().decode(Set<String>.self, from: Data(json.utf8))
                }
            }
            guard model.listChoices === self, model.account == owner else { return }
            if !owner.hosted {
                await firstNotebook.restore(model)
                guard model.listChoices === self, model.account == owner else { return }
                markdownImport = (try? await model.client.deviceValue(name: "import.markdown")) == "true"
                guard model.listChoices === self, model.account == owner else { return }
            }
            let colors = try? await readLabelColors(model)
            guard model.listChoices === self, model.account == owner, !model.isLocked, !model.hasEnded else { return }
            do {
                let stored = try await model.client.deviceValue(name: "calendar.holidays")
                guard model.listChoices === self, model.account == owner, !model.isLocked, !model.hasEnded else { return }
                holidays = HolidayOptions(stored ?? "")
                let language = model.settings.string(forKey: "appLanguage") ?? "en"
                displayHolidays(in: AppLanguage(rawValue: language) ?? .en)
                holidaysReady = true
            } catch { holidaysReady = false }
            guard model.listChoices === self, model.account == owner, !model.isLocked, !model.hasEnded else { return }
            labelColors = colors
            defaults = storedDefaults
            hidden = storedHidden
            ready = true
        } catch {
            failed = true
        }
    }

    private func readLabelColors(_ model: AppModel) async throws -> [String: String] {
        guard let json = try await model.client.deviceValue(name: "label.colors") else { return [:] }
        let colors = try JSONDecoder().decode([String: String].self, from: Data(json.utf8))
        for (key, hex) in colors {
            guard !key.isEmpty, labelStyle(label: key, custom: nil).key == key, Self.validColor(hex) else {
                throw CocoaError(.fileReadCorruptFile)
            }
        }
        return colors
    }

    nonisolated static func validColor(_ hex: String) -> Bool {
        hex.utf8.count == 7 && hex.first == "#" && hex.dropFirst().allSatisfy { $0.isASCII && $0.isHexDigit }
    }

    func style(for label: String) -> LabelStyle {
        let base = labelStyle(label: label, custom: nil)
        guard let custom = labelColors?[base.key] else { return base }
        return labelStyle(label: label, custom: custom)
    }

    func canColorLabels(_ model: AppModel) -> Bool {
        guard case .signedIn(_, _, _, .readWrite, _) = model.session else { return false }
        return labelColors != nil && model.listChoices === self && !model.isLocked && !model.preferences.signingOut
    }

    func setLabelColor(_ hex: String, for label: String, model: AppModel) {
        struct AccessChanged: Error {}
        let base = labelStyle(label: label, custom: nil)
        guard canColorLabels(model), !base.key.isEmpty, Self.validColor(hex),
              let session = model.session, let owner = model.account else { return }
        let earlier = lastWrite
        lastWrite = Task {
            await earlier?.value
            do {
                guard canColorLabels(model), model.session == session, var colors = labelColors else {
                    throw AccessChanged()
                }
                colors[base.key] = hex.lowercased() == base.background ? nil : hex.lowercased()
                let data = try JSONEncoder().encode(colors)
                guard try await model.client.sessionState() == session, model.session == session,
                      canColorLabels(model) else { throw AccessChanged() }
                // The core keeps device values in memory for temporary sessions.
                try await model.client.setDeviceValue(name: "label.colors", value: String(decoding: data, as: UTF8.self))
                // Keep the next queued write based on the committed table even if access refreshed.
                guard model.listChoices === self, model.account == owner else { return }
                labelColors = colors
            } catch {
                guard model.listChoices === self, model.account == owner, !model.preferences.signingOut else { return }
                let reason = error is AccessChanged || model.session != session
                    ? String(localized: "Account access changed. Check your access and try again.")
                    : message(for: error)
                await NSAlert.say(String(localized: "Couldn’t save the label color on this Mac."), reason)
            }
        }
    }

    func setMarkdownImport(_ enabled: Bool, model: AppModel) {
        guard !savingMarkdown, model.canImportFiles, model.importID == nil else { return }
        savingMarkdown = true
        let owner = model.account
        Task {
            defer { savingMarkdown = false }
            guard model.listChoices === self, model.account == owner, model.canImportFiles else { return }
            do {
                try await model.client.setDeviceValue(name: "import.markdown", value: enabled ? "true" : nil)
                guard model.listChoices === self, model.account == owner else { return }
                markdownImport = enabled
            } catch {
                if model.listChoices === self, model.account == owner {
                    await NSAlert.say(String(localized: "Couldn’t save the Markdown import setting."), message(for: error))
                }
            }
        }
    }

    func setDefault(_ id: String, in area: WindowArea, model: AppModel) {
        guard ready, let key = Self.keys[area] else { return }
        defaults[area] = id
        save(model, name: "default." + key, value: id)
    }

    func show(_ id: String, _ shown: Bool, in area: WindowArea, model: AppModel) {
        guard ready, let key = Self.keys[area] else { return }
        var ids = hidden[area] ?? []
        if shown { ids.remove(id) } else { ids.insert(id) }
        guard ids != (hidden[area] ?? []), let data = try? JSONEncoder().encode(ids.sorted()) else { return }
        hidden[area] = ids
        save(model, name: "hidden." + key, value: String(decoding: data, as: UTF8.self))
    }

    private func save(_ model: AppModel, name: String, value: String) {
        let earlier = lastWrite
        let owner = model.account
        lastWrite = Task {
            await earlier?.value
            guard model.listChoices === self, model.account == owner, owner != nil else { return }
            do {
                try await model.client.setDeviceValue(name: name, value: value)
            } catch {
                if model.listChoices === self && model.account == owner {
                    await NSAlert.say(String(localized: "Couldn’t save this preference on this Mac."), message(for: error))
                }
            }
        }
    }
}

struct HolidayOptions {
    var country = ""
    var region = ""
    var highlight = false

    init(_ stored: String = "") {
        let parts = stored.components(separatedBy: "|")
        guard parts.count == 3 else { return }
        country = parts[0]
        region = parts[1]
        highlight = parts[2] == "1"
    }

    var value: String { [country, region, highlight ? "1" : "0"].joined(separator: "|") }
}
