// SPDX-License-Identifier: AGPL-3.0-only
// Made by native/parity/swift.py from tokens.json. Do not edit.
import SwiftUI

/// What the web app looks like. A colour has a value for the light theme and one for the dark one.
enum Look {
    static let background = Color(light: 0xfcfdff, dark: 0x0a1018)
    static let surface = Color(light: 0xf3f5f9, dark: 0x111b27)
    static let foreground = Color(light: 0x111b27, dark: 0xd9dfe8)
    static let muted = Color(light: 0x475569, dark: 0xa3b3c9)
    static let border = Color(light: 0xc8d2de, dark: 0x253549)
    static let primary = Color(light: 0x10b981, dark: 0x34d399)
    static let primaryHover = Color(light: 0x059669, dark: 0x10b981)
    static let focusRing = Color(light: 0x059669, dark: 0x34d399)
    static let primaryText = Color(light: 0x047857, dark: 0x34d399)
    static let primaryStrong = Color(light: 0x047857, dark: 0x047857)
    static let primaryStrongHover = Color(light: 0x065f46, dark: 0x065f46)
    static let dangerText = Color(light: 0xb91c1c, dark: 0xf87171)
    static let success = Color(light: 0x10b981, dark: 0x34d399)
    static let successText = Color(light: 0x047857, dark: 0x34d399)
    static let accentLine300 = Color(light: 0x6ee7b7, dark: 0x6ee7b7)
    static let accentLine400 = Color(light: 0x34d399, dark: 0x34d399)
    static let accentLine500 = Color(light: 0x10b981, dark: 0x10b981)
    static let accentLine600 = Color(light: 0x059669, dark: 0x059669)
    static let accentLine700 = Color(light: 0x047857, dark: 0x047857)
    static let accentSolid = Color(light: 0x10b981, dark: 0x10b981)
    static let accentSolidHover = Color(light: 0x059669, dark: 0x059669)
    static let accentText700 = Color(light: 0x047857, dark: 0x047857)
    static let accentLinkHover = Color(light: 0x6ee7b7, dark: 0x6ee7b7)
    static let accentTealText400 = Color(light: 0x34d399, dark: 0x34d399)
    static let accentTealText500 = Color(light: 0x10b981, dark: 0x10b981)
    static let accentTealText600 = Color(light: 0x059669, dark: 0x059669)

    /// The same in both themes.
    enum Shade {
        static let accent50 = Color(0xecfdf5)
        static let accent100 = Color(0xd1fae5)
        static let accent200 = Color(0xa7f3d0)
        static let accent300 = Color(0x6ee7b7)
        static let accent400 = Color(0x34d399)
        static let accent500 = Color(0x10b981)
        static let accent600 = Color(0x059669)
        static let accent700 = Color(0x047857)
        static let accent800 = Color(0x065f46)
        static let accent900 = Color(0x064e3b)
        static let accent950 = Color(0x022c22)
        static let slate100 = Color(0xf1f5f9)
        static let slate400 = Color(0x94a3b8)
        static let slate500 = Color(0x64748b)
        static let slate600 = Color(0x475569)
        static let slate700 = Color(0x334155)
        static let slate800 = Color(0x1e293b)
        static let slate900 = Color(0x0f172a)
        static let slate950 = Color(0x020617)
        static let gray200 = Color(0xe5e7eb)
        static let gray400 = Color(0x9ca3af)
        static let gray500 = Color(0x6b7280)
        static let gray600 = Color(0x4b5563)
        static let gray700 = Color(0x374151)
        static let gray800 = Color(0x1f2937)
        static let gray900 = Color(0x111827)
        static let red100 = Color(0xfee2e2)
        static let red200 = Color(0xfecaca)
        static let red300 = Color(0xfca5a5)
        static let red400 = Color(0xf87171)
        static let red500 = Color(0xef4444)
        static let red600 = Color(0xdc2626)
        static let red700 = Color(0xb91c1c)
        static let red800 = Color(0x991b1b)
        static let rose200 = Color(0xfecdd3)
        static let rose300 = Color(0xfda4af)
        static let rose400 = Color(0xfb7185)
        static let rose500 = Color(0xf43f5e)
        static let rose600 = Color(0xe11d48)
        static let rose700 = Color(0xbe123c)
        static let orange100 = Color(0xffedd5)
        static let orange200 = Color(0xfed7aa)
        static let orange300 = Color(0xfdba74)
        static let orange400 = Color(0xfb923c)
        static let orange500 = Color(0xf97316)
        static let orange600 = Color(0xea580c)
        static let orange800 = Color(0x9a3412)
        static let amber100 = Color(0xfef3c7)
        static let amber200 = Color(0xfde68a)
        static let amber300 = Color(0xfcd34d)
        static let amber400 = Color(0xfbbf24)
        static let amber500 = Color(0xf59e0b)
        static let amber600 = Color(0xd97706)
        static let amber700 = Color(0xb45309)
        static let amber800 = Color(0x92400e)
        static let amber900 = Color(0x78350f)
        static let amber950 = Color(0x451a03)
        static let blue200 = Color(0xbfdbfe)
        static let blue300 = Color(0x93c5fd)
        static let blue400 = Color(0x60a5fa)
        static let blue500 = Color(0x3b82f6)
        static let blue600 = Color(0x2563eb)
        static let blue700 = Color(0x1d4ed8)
        static let blue800 = Color(0x1e40af)
        static let violet400 = Color(0xa78bfa)
        static let violet500 = Color(0x8b5cf6)
        static let purple400 = Color(0xc084fc)
        static let purple500 = Color(0xa855f7)
        static let purple700 = Color(0x7e22ce)
        static let pink700 = Color(0xbe185d)
        static let cyan700 = Color(0x0e7490)
        static let indigo700 = Color(0x4338ca)
        static let navy50 = Color(0xf0f3f7)
        static let navy100 = Color(0xd9dfe8)
        static let navy200 = Color(0xb3bfd1)
        static let navy300 = Color(0x8d9fba)
        static let navy400 = Color(0x677fa3)
        static let navy500 = Color(0x455b7a)
        static let navy600 = Color(0x334562)
        static let navy700 = Color(0x253549)
        static let navy800 = Color(0x1b2838)
        static let navy900 = Color(0x111b27)
        static let navy950 = Color(0x0a1018)
        static let success50 = Color(0xecfdf5)
        static let success100 = Color(0xd1fae5)
        static let success200 = Color(0xa7f3d0)
        static let success300 = Color(0x6ee7b7)
        static let success400 = Color(0x34d399)
        static let success500 = Color(0x10b981)
        static let success600 = Color(0x059669)
        static let success700 = Color(0x047857)
        static let success800 = Color(0x065f46)
        static let success900 = Color(0x064e3b)
        static let success950 = Color(0x022c22)
    }

    /// Of the corners.
    enum Radius {
        static let sm: CGFloat = 2
        static let base: CGFloat = 4
        static let md: CGFloat = 6
        static let lg: CGFloat = 8
        static let xl: CGFloat = 12
        static let xxl: CGFloat = 16
        static let xxxl: CGFloat = 24
        static let full: CGFloat = 9999
    }

    enum Layout {
        static let sidebarExpanded: CGFloat = 240
        static let sidebarCollapsed: CGFloat = 56
        static let sidebarHeaderHeight: CGFloat = 48
        static let headerHeight: CGFloat = 48
        static let headerPaddingX: CGFloat = 16
        static let contentPadding: CGFloat = 16
        static let rightPanelOpen: CGFloat = 288
        static let rightPanelClosed: CGFloat = 56
        static let settingsMaxWidth: CGFloat = 896
        static let settingsRail: CGFloat = 200
        static let settingsGap: CGFloat = 32
        static let bannerMarginX: CGFloat = 16
        static let bannerMarginTop: CGFloat = 8
    }

    enum Shadows {
        static let sm = [Shadow(y: 1, blur: 2, spread: 0, opacity: 0.05)]
        static let base = [Shadow(y: 1, blur: 3, spread: 0, opacity: 0.1), Shadow(y: 1, blur: 2, spread: -1, opacity: 0.1)]
        static let md = [Shadow(y: 4, blur: 6, spread: -1, opacity: 0.1), Shadow(y: 2, blur: 4, spread: -2, opacity: 0.1)]
        static let lg = [Shadow(y: 10, blur: 15, spread: -3, opacity: 0.1), Shadow(y: 4, blur: 6, spread: -4, opacity: 0.1)]
        static let xl = [Shadow(y: 20, blur: 25, spread: -5, opacity: 0.1), Shadow(y: 8, blur: 10, spread: -6, opacity: 0.1)]
        static let xxl = [Shadow(y: 25, blur: 50, spread: -12, opacity: 0.25)]
    }
}

/// The size of a text and the height of its line.
enum TextSize: CaseIterable {
    case px8, px10, px11, xs, sm, px15, base, lg, xl, xxl

    var points: CGFloat {
        switch self {
        case .px8: 8
        case .px10: 10
        case .px11: 11
        case .xs: 12
        case .sm: 14
        case .px15: 15
        case .base: 16
        case .lg: 18
        case .xl: 20
        case .xxl: 24
        }
    }

    var height: CGFloat {
        switch self {
        case .px8: 12
        case .px10: 15
        case .px11: 16.5
        case .xs: 16
        case .sm: 20
        case .px15: 22.5
        case .base: 24
        case .lg: 28
        case .xl: 28
        case .xxl: 32
        }
    }
}
