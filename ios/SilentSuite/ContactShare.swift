// SPDX-License-Identifier: AGPL-3.0-only
import Contacts
import UniformTypeIdentifiers
import WebKit

@MainActor
final class ContactShare: NSObject, WKScriptMessageHandlerWithReply {
    private weak var presented: UIViewController?

    override init() {
        super.init()
        NotificationCenter.default.addObserver(self, selector: #selector(close),
            name: UIApplication.didEnterBackgroundNotification, object: nil)
    }

    @objc private func close() {
        presented?.dismiss(animated: false)
    }

    private func allowed(_ web: WKWebView) -> Bool {
        guard let url = web.url, url.scheme == "silentsuite-desktop", url.host == "app",
              url.port == nil, url.user == nil, url.password == nil,
              url.path == "/contacts" || url.path == "/contacts/" else { return false }
        return UIApplication.shared.applicationState == .active && !AppLock.shared.locked && !AppLock.shared.settings
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard LocalPages.trusts(message), let web = message.webView, allowed(web),
              let root = web.window?.rootViewController, root.presentedViewController == nil,
              let fields = message.body as? [String: Any],
              let name = fields["name"] as? String, let phones = fields["phones"] as? [String],
              let emails = fields["emails"] as? [String], phones.count + emails.count <= 100,
              ([name] + phones + emails).allSatisfy({ $0.utf8.count <= 1024 && !$0.contains(where: \.isNewline) })
        else {
            replyHandler(false, nil)
            return
        }

        // Build exactly one card from visible fields. Never pass through raw vCard properties.
        let contact = CNMutableContact()
        contact.givenName = name
        contact.phoneNumbers = phones.map { CNLabeledValue(label: nil, value: CNPhoneNumber(stringValue: $0)) }
        contact.emailAddresses = emails.map { CNLabeledValue(label: nil, value: $0 as NSString) }
        guard let data = try? CNContactVCardSerialization.data(with: [contact]) else {
            replyHandler(false, nil)
            return
        }
        let alert = UIAlertController(title: "Share contact?",
            message: "The vCard includes the name, phone numbers and email addresses.",
            preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
        alert.addAction(UIAlertAction(title: "Share", style: .default) { [weak self, weak web, weak root] _ in
            guard let self, let web, let root, self.allowed(web) else { return }
            let item = NSItemProvider()
            item.suggestedName = "Contact.vcf"
            item.registerDataRepresentation(forTypeIdentifier: UTType.vCard.identifier, visibility: .all) { finish in
                finish(data, nil)
                return nil
            }
            let sheet = UIActivityViewController(activityItemsConfiguration: UIActivityItemsConfiguration(itemProviders: [item]))
            sheet.popoverPresentationController?.sourceView = web
            self.presented = sheet
            root.present(sheet, animated: true)
        })
        presented = alert
        root.present(alert, animated: true)
        replyHandler(true, nil)
    }
}
