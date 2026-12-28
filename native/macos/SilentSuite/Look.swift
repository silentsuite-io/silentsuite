// SPDX-License-Identifier: AGPL-3.0-only
// Made by native/parity/swift.py from tokens.json. Do not edit.
import SwiftUI

/// What the web app looks like. A colour has a value for the light theme and one for the dark one.
enum Look {
    static let accents = ["emerald", "cyan", "blue", "violet", "pink", "graphite"]
    static let swatches = [Color(0x059669), Color(0x0391a8), Color(0x4d81e3), Color(0x9171dd), Color(0xd15a8f), Color(0x7a8493)]
    static let background = Color(light: 0xfcfdff, dark: 0x0a1018)
    static let surface = Color(light: 0xf3f5f9, dark: 0x111b27)
    @MainActor static var foreground: Color { foregroundValues[LocalPalette.shared.contrast ? 1 : 0] }
    private static let foregroundValues = [
        Color(light: 0x111b27, dark: 0xd9dfe8), Color(light: 0x000000, dark: 0xffffff),
    ]
    @MainActor static var muted: Color { mutedValues[LocalPalette.shared.contrast ? 1 : 0] }
    private static let mutedValues = [
        Color(light: 0x475569, dark: 0xa3b3c9), Color(light: 0x334155, dark: 0xe2e8f0),
    ]
    @MainActor static var border: Color { borderValues[LocalPalette.shared.contrast ? 1 : 0] }
    private static let borderValues = [
        Color(light: 0xc8d2de, dark: 0x253549), Color(0x64748b),
    ]
    @MainActor static var primary: Color { primaryValues[LocalPalette.shared.accent] }
    private static let primaryValues = [
        Color(light: 0x10b981, dark: 0x34d399), Color(light: 0x03b2d0, dark: 0x07ccee),
        Color(light: 0x70a2ff, dark: 0x97bbfe), Color(light: 0xaf91ff, dark: 0xc3afff),
        Color(light: 0xfe73af, dark: 0xff9dc4), Color(light: 0x98a3b2, dark: 0xb1bccb),
    ]
    @MainActor static var primaryHover: Color { primaryHoverValues[LocalPalette.shared.accent] }
    private static let primaryHoverValues = [
        Color(light: 0x059669, dark: 0x10b981), Color(light: 0x0391a8, dark: 0x03b2d0),
        Color(light: 0x4d81e3, dark: 0x70a2ff), Color(light: 0x9171dd, dark: 0xaf91ff),
        Color(light: 0xd15a8f, dark: 0xfe73af), Color(light: 0x7a8493, dark: 0x98a3b2),
    ]
    @MainActor static var focusRing: Color { focusRingValues[LocalPalette.shared.index] }
    private static let focusRingValues = [
        Color(light: 0x059669, dark: 0x34d399), Color(light: 0x047857, dark: 0x6ee7b7),
        Color(light: 0x0391a8, dark: 0x07ccee), Color(light: 0x037387, dark: 0x5de1ff),
        Color(light: 0x4d81e3, dark: 0x97bbfe), Color(light: 0x3b66ba, dark: 0xbad2fe),
        Color(light: 0x9171dd, dark: 0xc3afff), Color(light: 0x7458b4, dark: 0xd6caff),
        Color(light: 0xd15a8f, dark: 0xff9dc4), Color(light: 0xaa4672, dark: 0xffc0d7),
        Color(light: 0x7a8493, dark: 0xb1bccb), Color(light: 0x606a78, dark: 0xc7d3e2),
    ]
    @MainActor static var primaryText: Color { primaryTextValues[LocalPalette.shared.index] }
    private static let primaryTextValues = [
        Color(light: 0x047857, dark: 0x34d399), Color(light: 0x065f46, dark: 0x6ee7b7),
        Color(light: 0x035c6b, dark: 0x07ccee), Color(light: 0x035c6b, dark: 0x5de1ff),
        Color(light: 0x315290, dark: 0x97bbfe), Color(light: 0x315290, dark: 0xbad2fe),
        Color(light: 0x5b478c, dark: 0xc3afff), Color(light: 0x5b478c, dark: 0xd6caff),
        Color(light: 0x85395a, dark: 0xff9dc4), Color(light: 0x85395a, dark: 0xffc0d7),
        Color(light: 0x4a5461, dark: 0xb1bccb), Color(light: 0x4a5461, dark: 0xc7d3e2),
    ]
    @MainActor static var primaryStrong: Color { primaryStrongValues[LocalPalette.shared.accent] }
    private static let primaryStrongValues = [
        Color(0x047857), Color(0x037387),
        Color(0x3b66ba), Color(0x7458b4),
        Color(0xaa4672), Color(0x606a78),
    ]
    @MainActor static var primaryStrongHover: Color { primaryStrongHoverValues[LocalPalette.shared.accent] }
    private static let primaryStrongHoverValues = [
        Color(0x065f46), Color(0x035c6b),
        Color(0x315290), Color(0x5b478c),
        Color(0x85395a), Color(0x4a5461),
    ]
    @MainActor static var dangerText: Color { dangerTextValues[LocalPalette.shared.contrast ? 1 : 0] }
    private static let dangerTextValues = [
        Color(light: 0xb91c1c, dark: 0xf87171), Color(light: 0x991b1b, dark: 0xfca5a5),
    ]
    static let success = Color(light: 0x10b981, dark: 0x34d399)
    @MainActor static var successText: Color { successTextValues[LocalPalette.shared.contrast ? 1 : 0] }
    private static let successTextValues = [
        Color(light: 0x047857, dark: 0x34d399), Color(light: 0x065f46, dark: 0x6ee7b7),
    ]
    @MainActor static var accentLine300: Color { accentLine300Values[LocalPalette.shared.index] }
    private static let accentLine300Values = [
        Color(0x6ee7b7), Color(light: 0x047857, dark: 0x6ee7b7),
        Color(light: 0x0391a8, dark: 0x07ccee), Color(light: 0x037387, dark: 0x5de1ff),
        Color(light: 0x4d81e3, dark: 0x97bbfe), Color(light: 0x3b66ba, dark: 0xbad2fe),
        Color(light: 0x9171dd, dark: 0xc3afff), Color(light: 0x7458b4, dark: 0xd6caff),
        Color(light: 0xd15a8f, dark: 0xff9dc4), Color(light: 0xaa4672, dark: 0xffc0d7),
        Color(light: 0x7a8493, dark: 0xb1bccb), Color(light: 0x606a78, dark: 0xc7d3e2),
    ]
    @MainActor static var accentLine400: Color { accentLine400Values[LocalPalette.shared.index] }
    private static let accentLine400Values = [
        Color(0x34d399), Color(light: 0x047857, dark: 0x6ee7b7),
        Color(light: 0x0391a8, dark: 0x07ccee), Color(light: 0x037387, dark: 0x5de1ff),
        Color(light: 0x4d81e3, dark: 0x97bbfe), Color(light: 0x3b66ba, dark: 0xbad2fe),
        Color(light: 0x9171dd, dark: 0xc3afff), Color(light: 0x7458b4, dark: 0xd6caff),
        Color(light: 0xd15a8f, dark: 0xff9dc4), Color(light: 0xaa4672, dark: 0xffc0d7),
        Color(light: 0x7a8493, dark: 0xb1bccb), Color(light: 0x606a78, dark: 0xc7d3e2),
    ]
    @MainActor static var accentLine500: Color { accentLine500Values[LocalPalette.shared.index] }
    private static let accentLine500Values = [
        Color(0x10b981), Color(light: 0x047857, dark: 0x6ee7b7),
        Color(light: 0x0391a8, dark: 0x07ccee), Color(light: 0x037387, dark: 0x5de1ff),
        Color(light: 0x4d81e3, dark: 0x97bbfe), Color(light: 0x3b66ba, dark: 0xbad2fe),
        Color(light: 0x9171dd, dark: 0xc3afff), Color(light: 0x7458b4, dark: 0xd6caff),
        Color(light: 0xd15a8f, dark: 0xff9dc4), Color(light: 0xaa4672, dark: 0xffc0d7),
        Color(light: 0x7a8493, dark: 0xb1bccb), Color(light: 0x606a78, dark: 0xc7d3e2),
    ]
    @MainActor static var accentLine600: Color { accentLine600Values[LocalPalette.shared.index] }
    private static let accentLine600Values = [
        Color(0x059669), Color(light: 0x047857, dark: 0x6ee7b7),
        Color(light: 0x0391a8, dark: 0x07ccee), Color(light: 0x037387, dark: 0x5de1ff),
        Color(light: 0x4d81e3, dark: 0x97bbfe), Color(light: 0x3b66ba, dark: 0xbad2fe),
        Color(light: 0x9171dd, dark: 0xc3afff), Color(light: 0x7458b4, dark: 0xd6caff),
        Color(light: 0xd15a8f, dark: 0xff9dc4), Color(light: 0xaa4672, dark: 0xffc0d7),
        Color(light: 0x7a8493, dark: 0xb1bccb), Color(light: 0x606a78, dark: 0xc7d3e2),
    ]
    @MainActor static var accentLine700: Color { accentLine700Values[LocalPalette.shared.index] }
    private static let accentLine700Values = [
        Color(0x047857), Color(light: 0x047857, dark: 0x6ee7b7),
        Color(light: 0x0391a8, dark: 0x07ccee), Color(light: 0x037387, dark: 0x5de1ff),
        Color(light: 0x4d81e3, dark: 0x97bbfe), Color(light: 0x3b66ba, dark: 0xbad2fe),
        Color(light: 0x9171dd, dark: 0xc3afff), Color(light: 0x7458b4, dark: 0xd6caff),
        Color(light: 0xd15a8f, dark: 0xff9dc4), Color(light: 0xaa4672, dark: 0xffc0d7),
        Color(light: 0x7a8493, dark: 0xb1bccb), Color(light: 0x606a78, dark: 0xc7d3e2),
    ]
    @MainActor static var accentSolid: Color { accentSolidValues[LocalPalette.shared.index] }
    private static let accentSolidValues = [
        Color(0x10b981), Color(0x047857),
        Color(0x037387), Color(0x037387),
        Color(0x3b66ba), Color(0x3b66ba),
        Color(0x7458b4), Color(0x7458b4),
        Color(0xaa4672), Color(0xaa4672),
        Color(0x606a78), Color(0x606a78),
    ]
    @MainActor static var accentSolidHover: Color { accentSolidHoverValues[LocalPalette.shared.index] }
    private static let accentSolidHoverValues = [
        Color(0x059669), Color(0x065f46),
        Color(0x035c6b), Color(0x035c6b),
        Color(0x315290), Color(0x315290),
        Color(0x5b478c), Color(0x5b478c),
        Color(0x85395a), Color(0x85395a),
        Color(0x4a5461), Color(0x4a5461),
    ]
    @MainActor static var accentText700: Color { accentText700Values[LocalPalette.shared.index] }
    private static let accentText700Values = [
        Color(0x047857), Color(light: 0x064e3b, dark: 0x047857),
        Color(light: 0x014b59, dark: 0x037387), Color(light: 0x014b59, dark: 0x037387),
        Color(light: 0x294375, dark: 0x3b66ba), Color(light: 0x294375, dark: 0x3b66ba),
        Color(light: 0x4a3b71, dark: 0x7458b4), Color(light: 0x4a3b71, dark: 0x7458b4),
        Color(light: 0x6c314a, dark: 0xaa4672), Color(light: 0x6c314a, dark: 0xaa4672),
        Color(light: 0x3b4552, dark: 0x606a78), Color(light: 0x3b4552, dark: 0x606a78),
    ]
    @MainActor static var accentLinkHover: Color { accentLinkHoverValues[LocalPalette.shared.index] }
    private static let accentLinkHoverValues = [
        Color(0x6ee7b7), Color(light: 0x064e3b, dark: 0x6ee7b7),
        Color(light: 0x014b59, dark: 0x5de1ff), Color(light: 0x014b59, dark: 0x5de1ff),
        Color(light: 0x294375, dark: 0xbad2fe), Color(light: 0x294375, dark: 0xbad2fe),
        Color(light: 0x4a3b71, dark: 0xd6caff), Color(light: 0x4a3b71, dark: 0xd6caff),
        Color(light: 0x6c314a, dark: 0xffc0d7), Color(light: 0x6c314a, dark: 0xffc0d7),
        Color(light: 0x3b4552, dark: 0xc7d3e2), Color(light: 0x3b4552, dark: 0xc7d3e2),
    ]
    @MainActor static var accentTealText400: Color { accentTealText400Values[LocalPalette.shared.index] }
    private static let accentTealText400Values = [
        Color(0x34d399), Color(light: 0x065f46, dark: 0x6ee7b7),
        Color(light: 0x035c6b, dark: 0x07ccee), Color(light: 0x035c6b, dark: 0x5de1ff),
        Color(light: 0x315290, dark: 0x97bbfe), Color(light: 0x315290, dark: 0xbad2fe),
        Color(light: 0x5b478c, dark: 0xc3afff), Color(light: 0x5b478c, dark: 0xd6caff),
        Color(light: 0x85395a, dark: 0xff9dc4), Color(light: 0x85395a, dark: 0xffc0d7),
        Color(light: 0x4a5461, dark: 0xb1bccb), Color(light: 0x4a5461, dark: 0xc7d3e2),
    ]
    @MainActor static var accentTealText500: Color { accentTealText500Values[LocalPalette.shared.index] }
    private static let accentTealText500Values = [
        Color(0x10b981), Color(light: 0x065f46, dark: 0x6ee7b7),
        Color(light: 0x035c6b, dark: 0x07ccee), Color(light: 0x035c6b, dark: 0x5de1ff),
        Color(light: 0x315290, dark: 0x97bbfe), Color(light: 0x315290, dark: 0xbad2fe),
        Color(light: 0x5b478c, dark: 0xc3afff), Color(light: 0x5b478c, dark: 0xd6caff),
        Color(light: 0x85395a, dark: 0xff9dc4), Color(light: 0x85395a, dark: 0xffc0d7),
        Color(light: 0x4a5461, dark: 0xb1bccb), Color(light: 0x4a5461, dark: 0xc7d3e2),
    ]
    @MainActor static var accentTealText600: Color { accentTealText600Values[LocalPalette.shared.index] }
    private static let accentTealText600Values = [
        Color(0x059669), Color(light: 0x065f46, dark: 0x6ee7b7),
        Color(light: 0x035c6b, dark: 0x07ccee), Color(light: 0x035c6b, dark: 0x5de1ff),
        Color(light: 0x315290, dark: 0x97bbfe), Color(light: 0x315290, dark: 0xbad2fe),
        Color(light: 0x5b478c, dark: 0xc3afff), Color(light: 0x5b478c, dark: 0xd6caff),
        Color(light: 0x85395a, dark: 0xff9dc4), Color(light: 0x85395a, dark: 0xffc0d7),
        Color(light: 0x4a5461, dark: 0xb1bccb), Color(light: 0x4a5461, dark: 0xc7d3e2),
    ]

    enum Shade {
        @MainActor static var accent50: Color { accent50Values[LocalPalette.shared.accent] }
        private static let accent50Values = [
            Color(0xecfdf5), Color(0xeffbff),
            Color(0xf6faff), Color(0xfaf8fe),
            Color(0xfff7f9), Color(0xf6f9ff),
        ]
        @MainActor static var accent100: Color { accent100Values[LocalPalette.shared.accent] }
        private static let accent100Values = [
            Color(0xd1fae5), Color(0xd7f7ff),
            Color(0xe9f1ff), Color(0xf2efff),
            Color(0xffecf2), Color(0xe7f2ff),
        ]
        @MainActor static var accent200: Color { accent200Values[LocalPalette.shared.accent] }
        private static let accent200Values = [
            Color(0xa7f3d0), Color(0xa9eeff),
            Color(0xd6e4fe), Color(0xe6dfff),
            Color(0xffd9e6), Color(0xd8e5f4),
        ]
        @MainActor static var accent300: Color { accent300Values[LocalPalette.shared.accent] }
        private static let accent300Values = [
            Color(0x6ee7b7), Color(0x5de1ff),
            Color(0xbad2fe), Color(0xd6caff),
            Color(0xffc0d7), Color(0xc7d3e2),
        ]
        @MainActor static var accent400: Color { accent400Values[LocalPalette.shared.accent] }
        private static let accent400Values = [
            Color(0x34d399), Color(0x07ccee),
            Color(0x97bbfe), Color(0xc3afff),
            Color(0xff9dc4), Color(0xb1bccb),
        ]
        @MainActor static var accent500: Color { accent500Values[LocalPalette.shared.accent] }
        private static let accent500Values = [
            Color(0x10b981), Color(0x03b2d0),
            Color(0x70a2ff), Color(0xaf91ff),
            Color(0xfe73af), Color(0x98a3b2),
        ]
        @MainActor static var accent600: Color { accent600Values[LocalPalette.shared.accent] }
        private static let accent600Values = [
            Color(0x059669), Color(0x0391a8),
            Color(0x4d81e3), Color(0x9171dd),
            Color(0xd15a8f), Color(0x7a8493),
        ]
        @MainActor static var accent700: Color { accent700Values[LocalPalette.shared.accent] }
        private static let accent700Values = [
            Color(0x047857), Color(0x037387),
            Color(0x3b66ba), Color(0x7458b4),
            Color(0xaa4672), Color(0x606a78),
        ]
        @MainActor static var accent800: Color { accent800Values[LocalPalette.shared.accent] }
        private static let accent800Values = [
            Color(0x065f46), Color(0x035c6b),
            Color(0x315290), Color(0x5b478c),
            Color(0x85395a), Color(0x4a5461),
        ]
        @MainActor static var accent900: Color { accent900Values[LocalPalette.shared.accent] }
        private static let accent900Values = [
            Color(0x064e3b), Color(0x014b59),
            Color(0x294375), Color(0x4a3b71),
            Color(0x6c314a), Color(0x3b4552),
        ]
        @MainActor static var accent950: Color { accent950Values[LocalPalette.shared.accent] }
        private static let accent950Values = [
            Color(0x022c22), Color(0x012a33),
            Color(0x162543), Color(0x2a2141),
            Color(0x3e1a29), Color(0x1e2732),
        ]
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
