// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

/// Questions in the middle of a task. `NSAlert` says what they are about, and the window shows them as the
/// web app does. It stays a sheet of macOS, so whatever counts on those goes on working.
extension NSAlert {
    /// Gives the button.
    func ask(over window: NSWindow? = nil) async -> NSButton? {
        // Nobody would know what the question is about without the window.
        AppDelegate.current?.showWindow()
        let answer: NSApplication.ModalResponse
        if let window = window ?? NSApp.mainWindow {
            let sheet = QuestionWindow()
            sheet.contentViewController = NSHostingController(rootView: QuestionView(alert: self) { index in
                window.endSheet(sheet, returnCode: .init(NSApplication.ModalResponse.alertFirstButtonReturn.rawValue + index))
            })
            let shade = NSView(frame: window.contentView?.bounds ?? .zero)
            shade.autoresizingMask = [.width, .height]
            shade.wantsLayer = true
            shade.layer?.backgroundColor = CGColor(gray: 0, alpha: 0.5)
            window.contentView?.addSubview(shade)
            answer = await window.beginSheet(sheet)
            shade.removeFromSuperview()
            // Makes room for what comes next.
            sheet.orderOut(nil)
            sheet.contentViewController = nil
        } else {
            answer = runModal()
        }
        let index = answer.rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
        return buttons.indices.contains(index) ? buttons[index] : nil
    }

    static func say(_ what: String, _ text: String = "", over window: NSWindow? = nil) async {
        let alert = NSAlert()
        alert.messageText = what
        alert.informativeText = text
        alert.addButton(withTitle: String(localized: "OK"))
        _ = await alert.ask(over: window)
    }

    /// Where the web app has something that this app does not have yet.
    static func sayNotYet() {
        Task { await say(String(localized: "Not available yet"), String(localized: "Use the web app for this.")) }
    }
}

private final class QuestionWindow: NSWindow {
    init() {
        super.init(contentRect: .zero, styleMask: .borderless, backing: .buffered, defer: true)
        isOpaque = false
        backgroundColor = .clear
        isReleasedWhenClosed = false
    }

    // A window without a bar has no keys otherwise.
    override var canBecomeKey: Bool { true }
}

private struct QuestionView: View {
    let title: String
    let text: String
    let answers: [Answer]
    let choose: (Int) -> Void

    struct Answer {
        let title: String
        let isDanger: Bool
        let key: String
    }

    init(alert: NSAlert, choose: @escaping (Int) -> Void) {
        title = alert.messageText
        text = alert.informativeText
        answers = alert.buttons.map { Answer(title: $0.title, isDanger: $0.hasDestructiveAction, key: $0.keyEquivalent) }
        self.choose = choose
    }

    var body: some View {
        VStack(alignment: .trailing, spacing: 20) {
            HStack(alignment: .top, spacing: 12) {
                if answers.contains(where: \.isDanger) {
                    Icon(.triangleAlert, 20)
                        .foregroundStyle(Look.dangerText)
                        .frame(width: 40, height: 40)
                        .background(Look.Shade.red500.opacity(0.1), in: .circle)
                }
                VStack(alignment: .leading, spacing: 4) {
                    Text(title).paragraph(.base, .semibold).foregroundStyle(Look.foreground)
                    if !text.isEmpty { Text(text).paragraph(.sm).foregroundStyle(Look.muted) }
                }
                Spacer(minLength: 0)
            }
            // The first one is on the right, as in every question of macOS.
            HStack(spacing: 8) {
                ForEach(answers.indices.reversed(), id: \.self) { index in
                    Button(answers[index].title) { choose(index) }
                        .buttonStyle(WebButton(kind: kind(index)))
                        .keyboardShortcut(key(index))
                }
            }
        }
        .padding(20)
        .frame(width: 384)
        .panel(Look.background, radius: Look.Radius.xl)
        .focusEffectDisabled()
    }

    private func kind(_ index: Int) -> WebButton.Kind {
        if answers[index].isDanger { return .danger }
        return answers[index].key == "\u{1b}" ? .quiet : .main
    }

    private func key(_ index: Int) -> KeyboardShortcut? {
        switch answers[index].key {
        case "\r": .defaultAction
        case "\u{1b}": .cancelAction
        default: nil
        }
    }
}
