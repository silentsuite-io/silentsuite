// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

@main
struct SilentSuiteApp: App {
    var body: some Scene {
        Window("SilentSuite", id: "main") {
            ContentView()
                .frame(minWidth: 720, minHeight: 480)
        }
        .defaultSize(width: 1100, height: 720)
    }
}

struct ContentView: View {
    @State private var model = CalendarModel()
    @State private var month = Date.now
    @State private var today = Date.now
    @State private var hidden: Set<String> = []

    var body: some View {
        NavigationSplitView {
            List(model.calendars, id: \.id) { calendar in
                Toggle(isOn: isShown(calendar.id)) {
                    Label {
                        Text(calendar.name)
                    } icon: {
                        Image(systemName: "circle.fill").foregroundStyle(Color(hex: calendar.color))
                    }
                }
                .toggleStyle(.checkbox)
            }
            .navigationSplitViewColumnWidth(min: 160, ideal: 200)
        } detail: {
            MonthView(month: month, today: today, model: model, hidden: hidden)
                .navigationTitle(month.formatted(.dateTime.month(.wide).year()))
                .toolbar {
                    ToolbarItemGroup {
                        Button("Previous Month", systemImage: "chevron.backward") { move(by: -1) }
                            .keyboardShortcut(.leftArrow)
                        Button("Today") { month = .now }
                            .keyboardShortcut("t")
                        Button("Next Month", systemImage: "chevron.forward") { move(by: 1) }
                            .keyboardShortcut(.rightArrow)
                    }
                }
        }
        .onReceive(NotificationCenter.default.publisher(for: .NSCalendarDayChanged).receive(on: RunLoop.main)) { _ in
            today = .now
        }
    }

    private func isShown(_ id: String) -> Binding<Bool> {
        Binding(
            get: { !hidden.contains(id) },
            set: { shown in
                if shown { hidden.remove(id) } else { hidden.insert(id) }
            }
        )
    }

    private func move(by months: Int) {
        // From the first day, so that stepping from the 31st never skips or clips a month.
        let calendar = SystemCalendar.current
        let start = calendar.dateInterval(of: .month, for: month)!.start
        month = calendar.date(byAdding: .month, value: months, to: start)!
    }
}

extension Color {
    /// `hex` is `#RRGGBB`, as the core writes every colour.
    init(hex: String) {
        let rgb = UInt32(hex.dropFirst(), radix: 16) ?? 0x808080
        self.init(.sRGB, red: Double(rgb >> 16 & 0xFF) / 255, green: Double(rgb >> 8 & 0xFF) / 255,
                  blue: Double(rgb & 0xFF) / 255)
    }
}
