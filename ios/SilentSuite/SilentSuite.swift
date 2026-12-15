// SPDX-License-Identifier: AGPL-3.0-only
import CryptoKit
import SwiftUI
import WebKit

@main
struct SilentSuiteApp: App {
    var body: some Scene {
        WindowGroup { AppLockContainer { Workspace() } }
    }
}

private struct Workspace: UIViewRepresentable {
    func makeCoordinator() -> LocalPages { LocalPages() }

    func makeUIView(context: Context) -> WKWebView {
        let pages = context.coordinator
        let config = WKWebViewConfiguration()
        config.userContentController.addScriptMessageHandler(Reminders(), contentWorld: .page, name: "reminders")
        config.userContentController.addScriptMessageHandler(ContactShare(), contentWorld: .page, name: "shareContact")
        if let id = try? Self.installationID() {
            let script = "Object.defineProperty(window, 'silentSuiteInstallationId', {value:'\(id.uuidString)'})"
            config.userContentController.addUserScript(WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        config.websiteDataStore = .default()
        config.setURLSchemeHandler(pages, forURLScheme: LocalPages.scheme)
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        #if IOS_FIXTURE
        installProbes(config.userContentController)
        #endif
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = pages
        view.allowsLinkPreview = false
        #if IOS_FIXTURE
        if ProcessInfo.processInfo.arguments.contains("-simulateTermination") {
            pages.observeResume(view)
        }
        #endif
        view.load(URLRequest(url: LocalPages.login))
        return view
    }

    // A restored backup must not inherit offline admission from another installation.
    private static func installationID() throws -> UUID? {
        let manager = FileManager.default
        let root = try manager.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        var folder = root.appendingPathComponent("Installation", isDirectory: true)
        try manager.createDirectory(at: folder, withIntermediateDirectories: true)
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try folder.setResourceValues(flags)
        let file = folder.appendingPathComponent("id")
        if manager.fileExists(atPath: file.path) {
            return UUID(uuidString: try String(contentsOf: file, encoding: .utf8))
        }
        let id = UUID()
        try Data(id.uuidString.utf8).write(to: file, options: [.atomic, .completeFileProtection])
        return id
    }

    func updateUIView(_ view: WKWebView, context: Context) {}
}

@MainActor
final class LocalPages: NSObject, WKURLSchemeHandler, WKNavigationDelegate {
    // Sync and Billing already allow this origin. A new scheme requires coordinated server changes.
    static let scheme = "silentsuite-desktop"
    static let login = URL(string: "\(scheme)://app/login/")!
    private static let security = "https://app.silentsuite.io/settings/security"

    struct Manifest: Decodable {
        let schemaVersion: Int
        let profile, config: String
        let files: [String: Entry]
    }

    struct Entry: Decodable {
        let asset, contentType, sha256: String
        let contentSecurityPolicy: String?
    }

    private let root = Bundle.main.bundleURL.appendingPathComponent("WebBundle")
    private lazy var files: [String: Entry] = {
        #if IOS_FIXTURE
        let expected = "fixture"
        #else
        let expected = "production"
        #endif
        guard let data = try? Data(contentsOf: root.appendingPathComponent("manifest.json")),
              let manifest = try? JSONDecoder().decode(Manifest.self, from: data),
              manifest.schemaVersion == 1, manifest.profile == "ios-store",
              manifest.config == expected else { return [:] }
        return manifest.files
    }()

    static func trusts(_ message: WKScriptMessage) -> Bool {
        let origin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame, origin.protocol == scheme, origin.host == "app", origin.port == 0,
              let web = message.webView, let pages = web.navigationDelegate as? LocalPages,
              let url = web.url else { return false }
        return pages.entry(url)?.contentSecurityPolicy != nil
    }

    private func entry(_ url: URL) -> Entry? {
        guard url.scheme == Self.scheme, url.host == "app", url.port == nil,
              url.user == nil, url.password == nil else { return nil }
        let path = url.path(percentEncoded: true)
            .replacingOccurrences(of: "%28", with: "(")
            .replacingOccurrences(of: "%29", with: ")")
        guard !path.contains("%"), !path.contains("//"), !path.contains("\\"),
              !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) else { return nil }
        return files[path] ?? files[path + "/"]
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard action.targetFrame?.isMainFrame == true, action.sourceFrame.isMainFrame,
              let url = action.request.url, action.request.httpMethod == "GET" else {
            decisionHandler(.cancel)
            return
        }
        if action.navigationType == .linkActivated, url.absoluteString == "\(Self.scheme)://app/native/app-lock",
           let source = webView.url, entry(source)?.contentSecurityPolicy != nil,
           source.path == "/settings/experimental" || source.path == "/settings/experimental/" {
            decisionHandler(.cancel)
            AppLock.shared.showSettings()
            return
        }
        if action.navigationType == .linkActivated, url.absoluteString == Self.security,
           let source = webView.url, entry(source) != nil,
           source.path == "/settings/security" || source.path == "/settings/security/" {
            decisionHandler(.cancel)
            #if IOS_FIXTURE
            webView.evaluateJavaScript("document.body.append('Security handoff verified')")
            #else
            UIApplication.shared.open(url)
            #endif
            return
        }
        decisionHandler(entry(url)?.contentSecurityPolicy == nil ? .cancel : .allow)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        // Preserve the page, never its query or fragment. The app shell still checks admission.
        var target = Self.login
        if let current = webView.url, entry(current)?.contentSecurityPolicy != nil {
            target = URL(string: "\(Self.scheme)://app" + current.path(percentEncoded: true)) ?? Self.login
        }
        webView.load(URLRequest(url: target))
    }

    #if IOS_FIXTURE
    private weak var fixtureView: WKWebView?
    private var recovering = false
    func observeResume(_ web: WKWebView) {
        fixtureView = web
        NotificationCenter.default.addObserver(self, selector: #selector(simulateTermination),
            name: UIApplication.willEnterForegroundNotification, object: nil)
    }

    @objc private func simulateTermination() {
        guard let web = fixtureView, web.url?.path == "/contacts" else { return }
        recovering = true
        webViewWebContentProcessDidTerminate(web)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if recovering {
            recovering = false
            webView.evaluateJavaScript("document.body.append('Recovered page')")
        }
    }
    #endif

    // Complete each small local read synchronously on the same actor as stop.
    func webView(_ webView: WKWebView, start task: WKURLSchemeTask) {
        let request = task.request
        guard let url = request.url, request.httpMethod == "GET" || request.httpMethod == "HEAD",
              let item = entry(url),
              item.sha256.range(of: "^[a-f0-9]{64}$", options: .regularExpression) != nil,
              item.asset == "files/\(item.sha256).\((item.asset as NSString).pathExtension)",
              let type = Self.types[(item.asset as NSString).pathExtension], type == item.contentType,
              type != "text/html" || item.contentSecurityPolicy?.isEmpty == false,
              let data = try? Data(contentsOf: root.appendingPathComponent(item.asset)),
              SHA256.hash(data: data).map({ String(format: "%02x", $0) }).joined() == item.sha256 else {
            task.didFailWithError(URLError(.cannotDecodeContentData))
            return
        }
        var headers = ["Content-Type": type, "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store"]
        headers["Content-Security-Policy"] = item.contentSecurityPolicy
        guard let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers) else {
            task.didFailWithError(URLError(.badServerResponse))
            return
        }
        task.didReceive(response)
        if request.httpMethod == "GET" { task.didReceive(data) }
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: WKURLSchemeTask) {}

    private static let types = [
        "css": "text/css", "html": "text/html", "ico": "image/x-icon", "js": "text/javascript",
        "json": "application/json", "png": "image/png", "svg": "image/svg+xml", "txt": "text/plain",
        "wasm": "application/wasm", "woff2": "font/woff2"
    ]
}
