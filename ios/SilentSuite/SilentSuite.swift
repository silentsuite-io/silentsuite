// SPDX-License-Identifier: AGPL-3.0-only
import CryptoKit
import SwiftUI
import WebKit

@main
struct SilentSuiteApp: App {
    var body: some Scene {
        WindowGroup { Workspace() }
    }
}

private struct Workspace: UIViewRepresentable {
    func makeCoordinator() -> LocalPages { LocalPages() }

    func makeUIView(context: Context) -> WKWebView {
        let pages = context.coordinator
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .default()
        config.setURLSchemeHandler(pages, forURLScheme: LocalPages.scheme)
        config.preferences.javaScriptCanOpenWindowsAutomatically = false
        #if IOS_FIXTURE
        installProbes(config.userContentController)
        #endif
        let view = WKWebView(frame: .zero, configuration: config)
        view.navigationDelegate = pages
        view.allowsLinkPreview = false
        view.load(URLRequest(url: LocalPages.login))
        return view
    }

    func updateUIView(_ view: WKWebView, context: Context) {}
}

@MainActor
private final class LocalPages: NSObject, WKURLSchemeHandler, WKNavigationDelegate {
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
        webView.load(URLRequest(url: Self.login))
    }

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
