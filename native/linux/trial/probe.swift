// SPDX-License-Identifier: AGPL-3.0-only
// Looks at an app from outside and presses real keys. For the trial of GTK on macOS only.
import AppKit
import ApplicationServices
import Carbon
import CoreVideo

setvbuf(stdout, nil, _IOLBF, 0)
let args = Array(CommandLine.arguments.dropFirst())

func windows(of pid: pid_t, onScreen: Bool = true) -> [[String: Any]] {
    let options: CGWindowListOption = onScreen ? [.optionOnScreenOnly] : [.optionAll]
    let all = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    return all.filter { ($0[kCGWindowOwnerPID as String] as? Int) == Int(pid) }
}

func bounds(_ window: [String: Any]) -> CGRect {
    CGRect(dictionaryRepresentation: window[kCGWindowBounds as String] as! CFDictionary) ?? .zero
}

/// The big window of the app, which is not its menu bar or status item.
func mainWindow(of pid: pid_t) -> [String: Any]? {
    windows(of: pid).filter { bounds($0).height > 150 && ($0[kCGWindowLayer as String] as? Int) == 0 }
        .max { bounds($0).width * bounds($0).height < bounds($1).width * bounds($1).height }
}

func wait(_ seconds: Double, step: Double = 0.005, until isTrue: () -> Bool) -> Bool {
    let end = Date(timeIntervalSinceNow: seconds)
    while !isTrue() {
        if Date() > end { return false }
        Thread.sleep(forTimeInterval: step)
    }
    return true
}

func post(_ code: CGKeyCode, _ flags: CGEventFlags) {
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)!
        event.flags = flags
        event.post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.04)
    }
}

let codes: [String: CGKeyCode] = [
    "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13,
    "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "o": 31, "u": 32, "i": 34, "p": 35,
    "l": 37, "j": 38, "k": 40, "n": 45, "m": 46, ",": 43, ".": 47, "return": 36, "tab": 48, "space": 49,
    "escape": 53, "delete": 51, "left": 123, "right": 124, "down": 125, "up": 126,
]

func value(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var found: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &found) == .success ? found : nil
}

func line(_ element: AXUIElement) -> String {
    let role = value(element, kAXRoleAttribute) as? String ?? "?"
    var text = role
    for name in [kAXSubroleAttribute, kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute] {
        if let found = value(element, name) as? String, !found.isEmpty { text += " \(name)='\(found)'" }
    }
    if let found = value(element, kAXValueAttribute) { text += " value='\(found)'" }
    if value(element, kAXFocusedAttribute) as? Bool == true { text += " focused" }
    if value(element, kAXEnabledAttribute) as? Bool == false { text += " disabled" }
    if let position = value(element, kAXPositionAttribute), let size = value(element, kAXSizeAttribute) {
        var (point, extent) = (CGPoint.zero, CGSize.zero)
        AXValueGetValue(position as! AXValue, .cgPoint, &point)
        AXValueGetValue(size as! AXValue, .cgSize, &extent)
        text += " [\(Int(point.x)),\(Int(point.y)) \(Int(extent.width))x\(Int(extent.height))]"
    }
    return text
}

var count = 0
func dump(_ element: AXUIElement, _ depth: Int) {
    guard count < 1500, depth < 40 else { return }
    count += 1
    print(String(repeating: "  ", count: depth) + line(element))
    for child in value(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] { dump(child, depth + 1) }
}

func inputSource(_ id: String) -> TISInputSource? {
    let filter = [kTISPropertyInputSourceID as String: id] as CFDictionary
    return (TISCreateInputSourceList(filter, true)?.takeRetainedValue() as? [TISInputSource])?.first
}

func id(of source: TISInputSource) -> String {
    let pointer = TISGetInputSourceProperty(source, kTISPropertyInputSourceID)!
    return Unmanaged<CFString>.fromOpaque(pointer).takeUnretainedValue() as String
}

switch args.first {
case "wait":
    let pid = pid_t(args[1])!
    let isThere = wait(40, step: 0.05) { mainWindow(of: pid) != nil }
    print(isThere ? "window \(bounds(mainWindow(of: pid)!))" : "NO WINDOW \(windows(of: pid, onScreen: false))")
case "id":
    print(mainWindow(of: pid_t(args[1])!)?[kCGWindowNumber as String] ?? 0)
case "windows":
    for window in windows(of: pid_t(args[1])!) {
        print(window[kCGWindowNumber as String]!, window[kCGWindowLayer as String]!, bounds(window),
              window[kCGWindowName as String] ?? "")
    }
case "start":
    // From the start of the process until its window is on the screen.
    for _ in 0..<6 {
        let app = Process()
        app.executableURL = URL(filePath: args[1])
        app.arguments = Array(args.dropFirst(2))
        app.standardOutput = FileHandle.nullDevice
        let begin = Date()
        try app.run()
        let isThere = wait(40) { mainWindow(of: app.processIdentifier) != nil }
        print("start \(Int(Date().timeIntervalSince(begin) * 1000)) ms \(isThere ? "" : "NO WINDOW")")
        Thread.sleep(forTimeInterval: 2)
        app.terminate()
        app.waitUntilExit()
        Thread.sleep(forTimeInterval: 1)
    }
case "front":
    let app = NSRunningApplication(processIdentifier: pid_t(args[1])!)
    print("activate", app?.activate(options: [.activateAllWindows]) ?? false)
    Thread.sleep(forTimeInterval: 1)
    print("in front:", NSWorkspace.shared.frontmostApplication?.localizedName ?? "nobody")
case "keys":
    // Such as cmd+a or alt+e.
    for combination in args.dropFirst() {
        var flags: CGEventFlags = []
        for part in combination.split(separator: "+") {
            switch part {
            case "cmd": flags.insert(.maskCommand)
            case "ctrl": flags.insert(.maskControl)
            case "alt": flags.insert(.maskAlternate)
            case "shift": flags.insert(.maskShift)
            default: post(codes[String(part)]!, flags)
            }
        }
        Thread.sleep(forTimeInterval: 0.12)
    }
case "click":
    let point = CGPoint(x: Double(args[1])!, y: Double(args[2])!)
    for type in [CGEventType.mouseMoved, .leftMouseDown, .leftMouseUp] {
        CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: .left)?
            .post(tap: .cghidEventTap)
        Thread.sleep(forTimeInterval: 0.1)
    }
case "ax":
    print("trusted", AXIsProcessTrusted())
    let app = AXUIElementCreateApplication(pid_t(args[1])!)
    AXUIElementSetMessagingTimeout(app, 10)
    // The first question may only wake the app's side up.
    _ = value(app, kAXWindowsAttribute)
    Thread.sleep(forTimeInterval: 2)
    for window in value(app, kAXWindowsAttribute) as? [AXUIElement] ?? [] { dump(window, 0) }
    print("elements", count)
    if let menu = value(app, kAXMenuBarAttribute) { dump(menu as! AXUIElement, 0) }
    if let focused = value(app, kAXFocusedUIElementAttribute) { print("focus:", line(focused as! AXUIElement)) }
case "ime":
    for wanted in args.dropFirst() {
        guard let source = inputSource(wanted) else { print("no input source \(wanted)"); continue }
        print("enable \(wanted):", TISEnableInputSource(source), "select:", TISSelectInputSource(source))
    }
    Thread.sleep(forTimeInterval: 1)
    print("now:", id(of: TISCopyCurrentKeyboardInputSource().takeRetainedValue()))
case "imes":
    for source in TISCreateInputSourceList(nil, true)?.takeRetainedValue() as? [TISInputSource] ?? [] {
        let id = id(of: source)
        if id.contains("Kotoeri") || id.contains("Pinyin") || id.contains("US") { print(id) }
    }
case "modes", "mode":
    let options = [kCGDisplayShowDuplicateLowResolutionModes: true] as CFDictionary
    let modes = CGDisplayCopyAllDisplayModes(CGMainDisplayID(), options) as? [CGDisplayMode] ?? []
    if args[0] == "modes" {
        for mode in modes { print("\(mode.width)x\(mode.height) pixels \(mode.pixelWidth)x\(mode.pixelHeight)") }
        break
    }
    let scale = Int(args[1])!
    // The smallest one with room for the window, the Dock and the menu bar.
    let fitting = modes.filter { $0.pixelWidth == $0.width * scale && $0.width >= 1300 && $0.height >= 900 }
    guard let mode = fitting.min(by: { $0.width * $0.height < $1.width * $1.height }) else {
        print("no mode with scale \(scale)")
        break
    }
    let result = CGDisplaySetDisplayMode(CGMainDisplayID(), mode, nil)
    print("\(mode.width)x\(mode.height) scale \(scale): \(result == .success)")
    // It lasts as long as this process.
    Thread.sleep(forTimeInterval: Double(args[2])!)
case "link":
    // GTK starts one for each frame and stops it again after the first call.
    var link: CVDisplayLink?
    print("create", CVDisplayLinkCreateWithCGDisplay(CGMainDisplayID(), &link))
    guard let link else { break }
    let period = CVDisplayLinkGetNominalOutputVideoRefreshPeriod(link)
    print("nominal period \(period.timeValue)/\(period.timeScale), mode says",
          CGDisplayCopyDisplayMode(CGMainDisplayID())?.refreshRate ?? -1, "Hz")
    let called = DispatchSemaphore(value: 0)
    CVDisplayLinkSetOutputHandler(link) { _, _, _, _, _ in called.signal(); return kCVReturnSuccess }
    for _ in 0..<12 {
        let begin = Date()
        CVDisplayLinkStart(link)
        let isCalled = called.wait(timeout: .now() + 5) == .success
        CVDisplayLinkStop(link)
        print("first call after \(Int(Date().timeIntervalSince(begin) * 1000)) ms", isCalled ? "" : "NONE IN 5 S")
        while called.wait(timeout: .now()) == .success {}
    }
    CVDisplayLinkStart(link)
    var calls = 0
    let end = Date(timeIntervalSinceNow: 2)
    while Date() < end { if called.wait(timeout: .now() + 0.1) == .success { calls += 1 } }
    CVDisplayLinkStop(link)
    print("calls in two seconds: \(calls)")
default:
    print("unknown")
}
