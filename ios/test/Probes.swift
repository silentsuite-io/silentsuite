// SPDX-License-Identifier: AGPL-3.0-only
#if IOS_FIXTURE
import WebKit

@MainActor
func installProbes(_ controller: WKUserContentController) {
    if ProcessInfo.processInfo.arguments.contains("-offline") {
        let outage = """
        const originalFetch = window.fetch
        window.fetch = (...args) => String(args[0]?.url ?? args[0]).startsWith("https:")
          ? Promise.reject(new TypeError("Offline fixture")) : originalFetch(...args)
        Object.defineProperty(navigator, "onLine", {get: () => false})
        """
        controller.addUserScript(WKUserScript(source: outage, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        return
    }
    let probe: String
    if ProcessInfo.processInfo.arguments.contains("-checkOrigin") {
        probe = """
        if (!isSecureContext || !crypto.subtle) return result("Insecure context")
        const handlers = window.webkit.messageHandlers
        if (!window.silentSuiteInstallationId) return result("Missing installation")
        if (!await handlers.reminders.postMessage("clear")) return result("Reminder bridge unavailable")
        const invalid = await handlers.reminders.postMessage([{ time: 1e15, title: "Test" }]).then(() => true, () => false)
        if (invalid || await handlers.shareContact.postMessage({})) return result("Invalid message accepted")
        await WebAssembly.compile(new Uint8Array([0,97,115,109,1,0,0,0]))
        const blocked = new Promise(resolve => document.addEventListener("securitypolicyviolation", e => {
          if (e.blockedURI === "inline" && e.effectiveDirective.startsWith("script-src")) resolve()
        }))
        const script = document.createElement("script")
        script.textContent = "window.unapproved = true"
        document.head.append(script)
        if (window.unapproved) return result("CSP missing")
        await blocked
        for (const host of ["server.ss-fixture.test:8445", "appliance.ss-fixture.test:8447"]) {
          const readable = await fetch("https://" + host + "/api/v1/authentication/whoami/",
            {headers:{Authorization:"Token fixture"}, credentials:"omit"}).then(() => true, () => false)
          if (readable !== host.startsWith("server.")) return result("Unexpected CORS")
        }
        if (!(await fetch("/icon-192.png")).ok) return result("Local fetch failed")
        for (const path of ["/signup/", "/settings/subscription/", "/missing.js", "/corrupt.js"]) {
          if (await fetch(path).then(r => r.ok, () => false)) return result("Unexpected local resource")
        }
        if (window.open("/signup/")) return result("Unexpected popup")
        result("Origin verified")
        """
    } else if ProcessInfo.processInfo.arguments.contains("-checkStorage") {
        probe = """
        const open = indexedDB.open("silentsuite-secure")
        open.onerror = () => result("Storage open failed")
        open.onupgradeneeded = () => open.transaction.abort()
        open.onsuccess = () => {
          const db = open.result
          const store = db.transaction("keyval").objectStore("keyval")
          const key = store.get("etebase_session_key"), blob = store.get("etebase_session")
          store.transaction.onabort = () => result("Storage read failed")
          store.transaction.oncomplete = async () => {
            db.close()
            if (!(blob.result?.ct instanceof ArrayBuffer)) return result("Storage ciphertext missing")
            if (!(key.result instanceof CryptoKey) || key.result.extractable ||
                key.result.algorithm.name !== "AES-GCM") return result("Storage key unusable")
            try {
              await crypto.subtle.decrypt({ name: "AES-GCM", iv: blob.result.iv }, key.result, blob.result.ct)
              result("Storage verified")
            } catch { result("Storage decrypt failed") }
          }
        }
        """
    } else { return }
    let source = """
    (async () => {
      function result(text) {
        const marker = document.createElement("output")
        marker.textContent = text
        marker.style.cssText = "position:fixed;top:0;left:0;z-index:9999;pointer-events:none"
        document.body.appendChild(marker)
      }
      \(probe)
    })()
    """
    controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
}
#endif
