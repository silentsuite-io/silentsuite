// SPDX-License-Identifier: AGPL-3.0-only
import Foundation
import Security

/// Keeps the session in the user's login keychain. There is one session, so one item.
///
/// The data protection keychain needs an entitlement that only a signed release can have. In the login
/// keychain an item belongs to the build that made it, so macOS asks once after each new build.
final class KeychainStore: SecretStore {
    private var item: [CFString: Any] {
        [
            kSecClass: kSecClassGenericPassword,
            kSecAttrService: Bundle.main.bundleIdentifier!,
            kSecAttrAccount: "session",
        ]
    }

    func load() throws -> Data? {
        var found: CFTypeRef?
        let query = item.merging([kSecReturnData: true, kSecMatchLimit: kSecMatchLimitOne]) { $1 }
        switch SecItemCopyMatching(query as CFDictionary, &found) {
        case errSecSuccess: return found as? Data
        case errSecItemNotFound: return nil
        default: throw SecretStoreError.Failed
        }
    }

    func save(secret: Data) throws {
        let data: [CFString: Any] = [kSecValueData: secret, kSecAttrLabel: "SilentSuite"]
        var status = SecItemUpdate(item as CFDictionary, data as CFDictionary)
        if status == errSecItemNotFound {
            status = SecItemAdd(item.merging(data) { $1 } as CFDictionary, nil)
        }
        guard status == errSecSuccess else { throw SecretStoreError.Failed }
    }

    func delete() throws {
        let status = SecItemDelete(item as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw SecretStoreError.Failed }
    }
}

/// Like a keychain that is damaged or stays locked.
final class FailingStore: SecretStore {
    func load() throws -> Data? { throw SecretStoreError.Failed }
    func save(secret: Data) throws { throw SecretStoreError.Failed }
    func delete() throws { throw SecretStoreError.Failed }
}
