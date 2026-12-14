// SPDX-License-Identifier: AGPL-3.0-only
#if IOS_FIXTURE
import WebKit

@MainActor
func installProbes(_ controller: WKUserContentController) {
    let probe: String
    if ProcessInfo.processInfo.arguments.contains("-checkOrigin") {
        probe = """
        if (!isSecureContext || !crypto.subtle) return result("Insecure context")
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
        result("Origin verified")
        """
    } else if ProcessInfo.processInfo.arguments.contains("-checkStorage") {
        probe = """
        const open = indexedDB.open("silentsuite-secure")
        open.onsuccess = () => {
          const db = open.result
          const store = db.transaction("keyval").objectStore("keyval")
          const key = store.get("etebase_session_key"), blob = store.get("etebase_session")
          store.transaction.oncomplete = () => {
            db.close()
            if (key.result instanceof CryptoKey && !key.result.extractable &&
                key.result.algorithm.name === "AES-GCM" && blob.result?.ct instanceof ArrayBuffer)
              result("Storage verified")
          }
        }
        """
    } else { return }
    let source = """
    (async () => {
      function result(text) {
        const marker = document.createElement("output")
        marker.textContent = text
        marker.style.cssText = "position:fixed;top:0;left:0;z-index:9999"
        document.body.appendChild(marker)
      }
      \(probe)
    })()
    """
    controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentEnd, forMainFrameOnly: true))
}
#endif
