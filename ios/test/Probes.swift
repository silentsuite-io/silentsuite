// SPDX-License-Identifier: AGPL-3.0-only
#if IOS_FIXTURE
import WebKit
import Security

// Run in the tested app's sandbox. Only status codes leave the simulator.
func checkFixtureKeychain() {
    let identity: [String: Any] = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "io.silentsuite.ios.fixture",
        kSecAttrAccount as String: UUID().uuidString
    ]
    let data = Data("simulator".utf8)
    var item = identity
    item[kSecValueData as String] = data
    let add = SecItemAdd(item as CFDictionary, nil)
    var query = identity
    query[kSecReturnData as String] = true
    var value: CFTypeRef?
    let read = SecItemCopyMatching(query as CFDictionary, &value)
    let remove = SecItemDelete(identity as CFDictionary)
    let status = "Keychain add=\(add) read=\(read) match=\((value as? Data) == data) delete=\(remove)"
    print(status)
    let file = FileManager.default.temporaryDirectory.appendingPathComponent("keychain-\(UUID().uuidString).txt")
    try? status.write(to: file, atomically: true, encoding: .utf8)
}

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
    } else if ProcessInfo.processInfo.arguments.contains("-checkStorage") ||
                ProcessInfo.processInfo.arguments.contains("-checkSave") {
        let saving = ProcessInfo.processInfo.arguments.contains("-checkSave")
        probe = """
        // Observe only the storage mode and whether WebKit can use the persisted key.
        const marker = "silentsuite-desktop-admission"
        if (\(saving)) {
          while (!location.pathname.startsWith("/calendar")) await new Promise(resolve => setTimeout(resolve, 200))
        }
        if (sessionStorage.getItem(marker)) {
          // Distinguish a tab-only login from WebKit refusing to persist CryptoKey objects.
          const probe = indexedDB.open("key-probe")
          probe.onupgradeneeded = () => probe.result.createObjectStore("test")
          probe.onerror = () => result("Storage probe open failed")
          probe.onsuccess = async () => {
            const db = probe.result
            try {
              const key = await crypto.subtle.generateKey({name:"AES-GCM", length:256}, false, ["encrypt","decrypt"])
              const tx = db.transaction("test", "readwrite")
              tx.onabort = () => result("Storage key transaction aborted")
              tx.oncomplete = () => result("Storage temporary despite key support")
              tx.objectStore("test").put(key, "test")
            } catch (error) {
              result(error.name === "DataCloneError" ? "Storage key clone failed" : "Storage key write failed")
            } finally { db.close(); indexedDB.deleteDatabase("key-probe") }
          }
          return
        }
        if (!localStorage.getItem(marker)) return result("Storage admission missing")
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
