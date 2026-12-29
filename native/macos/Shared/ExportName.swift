// SPDX-License-Identifier: AGPL-3.0-only
import Foundation

// Foundation controlCharacters also includes legitimate format marks such as U+06DD.
enum ExportName {
    // Even the suggested panel name must be one component, never a path.
    static func checkedName(_ name: String) throws -> String {
        let normalized = name.precomposedStringWithCompatibilityMapping
        let forbidden = CharacterSet(charactersIn: "/\\:")
        guard !normalized.isEmpty, normalized == normalized.trimmingCharacters(in: .whitespacesAndNewlines),
              !normalized.hasPrefix("."), !normalized.hasSuffix("."),
              !normalized.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }),
              normalized.rangeOfCharacter(from: forbidden) == nil else {
            throw CocoaError(.fileWriteInvalidFileName)
        }
        return name
    }
}
