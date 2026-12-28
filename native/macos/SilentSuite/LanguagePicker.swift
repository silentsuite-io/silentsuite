// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

enum AppLanguage: String, CaseIterable {
    case en, de, it

    var name: String {
        switch self {
        case .en: "English"
        case .de: "Deutsch"
        case .it: "Italiano"
        }
    }

    var flag: String {
        switch self {
        case .en: "🇬🇧"
        case .de: "🇩🇪"
        case .it: "🇮🇹"
        }
    }

    var locale: Locale {
        let system = Locale.current
        // A language-only identifier would also change date order and the clock in DatePicker.
        var parts = Locale.Components(locale: system)
        parts.languageComponents.languageCode = Locale.LanguageCode(rawValue)
        parts.languageComponents.script = nil
        parts.languageComponents.region = system.region
        parts.hourCycle = system.hourCycle
        return Locale(components: parts)
    }

    func string(_ resource: LocalizedStringResource) -> String {
        String(localized: text(resource))
    }

    func text(_ resource: LocalizedStringResource) -> LocalizedStringResource {
        var localized = resource
        localized.locale = locale
        return localized
    }

    var detail: String {
        switch self {
        case .en: "German and Italian are partially translated. Some screens stay in English. Saved in this app."
        case .de: "Die Übersetzungen ins Deutsche und Italienische sind unvollständig. Einige Ansichten bleiben auf Englisch. Die Auswahl wird in dieser App gespeichert."
        case .it: "Le traduzioni in tedesco e in italiano sono parziali. Alcune schermate restano in inglese. La scelta viene salvata in questa app."
        }
    }
}

struct LanguagePicker: View {
    let state: WindowState

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(state.language.text("Language")).line(.xs).foregroundStyle(Look.muted)
            HStack(spacing: 8) {
                ForEach(AppLanguage.allCases, id: \.self) { language in
                    let selected = state.language == language
                    Button { state.language = language } label: {
                        HStack(spacing: 8) {
                            Text(verbatim: language.flag).font(.system(size: 18))
                            Text(verbatim: language.name).line(.sm, .medium)
                        }
                        .frame(maxWidth: .infinity, minHeight: 44)
                        .foregroundStyle(selected ? Color.white : Look.foreground)
                        .panel(selected ? Look.primaryStrong : Look.surface,
                               line: selected ? Look.primaryStrong : Look.border, radius: 6)
                        .contentShape(.rect)
                        .focusMark()
                    }
                    .buttonStyle(Bare())
                    .accessibilityLabel(Text(verbatim: language.name))
                    .accessibilityAddTraits(selected ? .isSelected : [])
                }
            }
            Text(verbatim: state.language.detail).paragraph(.xs).foregroundStyle(Look.muted)
        }
    }
}
