// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

struct InviteTarget: Identifiable {
    let id: String
    let kind: ListKind
    let name: String
    let label: String
    let existing: Set<String>
}

struct InviteSheet: View {
    let model: AppModel
    let state: WindowState
    let session: SessionState
    let targets: [InviteTarget]
    let single: Bool
    let current: () -> Bool
    let ready: () -> Bool
    let finish: (Bool) -> Void

    private struct Draft: Equatable {
        var username = ""
        var role = SharingRole.reader
        var selected: Set<String> = []
        var recipient: String { username.trimmingCharacters(in: .whitespacesAndNewlines) }
    }

    @State private var draft = Draft()
    @State private var preparing = false
    @State private var failed = false
    @State private var review: (input: Draft, check: InviteCheck)?
    @State private var compared = false
    @State private var closed = false
    @FocusState private var fieldFocused: Bool
    @FocusState private var cancelFocused: Bool

    private var check: InviteCheck? { review?.check }
    private var language: AppLanguage { state.language }
    private var busy: Bool { preparing || state.sendingInvitation }
    private var active: Bool { !closed && current() }
    private var isSelf: Bool { draft.recipient.lowercased() == model.username?.lowercased() }
    private func existing(_ target: InviteTarget) -> Bool {
        target.existing.contains(draft.recipient.lowercased())
    }
    private var chosen: [InviteTarget] {
        targets.filter { (single || draft.selected.contains($0.id)) && !existing($0) }
    }
    private var valid: Bool {
        active && ready() && !isSelf && !draft.recipient.isEmpty &&
            draft.recipient.rangeOfCharacter(from: .controlCharacters) == nil && !chosen.isEmpty
    }

    private func discard() {
        guard let check else { return }
        review = nil
        compared = false
        Task { try? await model.client.discardInvite(checkId: check.checkId) }
    }

    private func close() {
        guard !state.sendingInvitation, !closed else { return }
        closed = true
        discard()
        finish(false)
    }

    private func cancel() {
        guard !state.sendingInvitation else { return }
        if check != nil {
            discard()
        } else {
            close()
        }
    }

    private func prepare() {
        guard valid, !busy, check == nil, !state.navigationBlocked else { return }
        let input = draft
        let ids = chosen.map(\.id)
        preparing = true
        failed = false
        Task {
            defer { preparing = false }
            guard valid, draft == input else { return }
            let result = try? await model.client.prepareInvite(session: session, listIds: ids,
                                                               username: input.recipient, role: input.role)
            guard let result else {
                if active && draft == input { failed = true }
                return
            }
            // Cancellation can win while the server is looking up the recipient.
            guard valid, draft == input, !result.fingerprint.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
                try? await model.client.discardInvite(checkId: result.checkId)
                if active && draft == input { failed = true }
                return
            }
            review = (input, result)
            compared = false
            cancelFocused = true
        }
    }

    private func send(_ verified: InviteCheck) {
        guard valid, !busy, !state.navigationBlocked, compared,
              review?.input == draft, check?.checkId == verified.checkId else { return }
        let owner = model.preferences
        let input = draft
        let selected = chosen
        let username = draft.recipient
        // Consume before yielding. A lost reply must never re-enable this confirmation.
        review = nil
        compared = false
        state.sendingInvitation = true
        Task {
            defer { state.sendingInvitation = false }
            let notSent = selected.map { target -> LocalizedStringResource in
                "Invitation not sent for \(target.label)."
            }
            guard valid, draft == input, model.preferences === owner, model.session == session else {
                if model.preferences === owner { owner.invitationResults = notSent }
                try? await model.client.discardInvite(checkId: verified.checkId)
                finish(false)
                return
            }
            let replies: [ListOutcome]?
            do {
                replies = try await model.client.sendInvite(session: session, checkId: verified.checkId)
            } catch let error as CoreError {
                // Core checks every target before the first send. After that it returns per-list
                // statuses, unless the worker itself failed and we can't know how far it got.
                if case .Internal = error {
                    replies = nil
                } else {
                    if model.preferences === owner { owner.invitationResults = notSent }
                    try? await model.client.discardInvite(checkId: verified.checkId)
                    finish(true)
                    return
                }
            } catch {
                replies = nil
            }
            if replies == nil { try? await model.client.discardInvite(checkId: verified.checkId) }
            guard model.preferences === owner else { return }
            // Once dispatched the result belongs to this account even if its session just ended.
            owner.invitationResults = selected.map { target -> LocalizedStringResource in
                switch replies?.first(where: { $0.id == target.id })?.status {
                case .done: return "Shared \(target.label) with \(username)."
                case .refused, .conflict: return "Invitation not sent for \(target.label)."
                case .unconfirmed, nil: return "Invitation to \(username) for \(target.label) unconfirmed. Check before sending again."
                }
            }
            finish(true)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(language.text(check == nil ? (single ? "sharing.addSomeone" : "sharing.share") : "sharing.verifyRecipient"))
                    .line(.sm, .semibold).accessibilityAddTraits(.isHeader)
                Spacer()
                Button(action: close) { Icon(.x, 18).frame(width: 26, height: 26).focusMark() }
                    .buttonStyle(Bare())
                    .accessibilityLabel(Text(language.text("sharing.close")))
                    .hint(language.text("sharing.close"))
                    .accessibilityIdentifier("invite-close")
            }
            .padding(.horizontal, 16).frame(height: 56)
            Look.border.frame(height: 1)
            ScrollView {
                VStack(alignment: .leading, spacing: 16) {
                    if state.sendingInvitation {
                        ProgressView().frame(maxWidth: .infinity)
                    } else if let check {
                        verification(check)
                    } else {
                        form.disabled(busy)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(16)
            }
            .scrollBounceBehavior(.basedOnSize)
            .frame(height: single && check == nil && !state.sendingInvitation ? 280 : 510)
            Look.border.frame(height: 1)
            HStack(spacing: 8) {
                if preparing { ProgressView().controlSize(.small) }
                Spacer()
                Button(action: cancel) { Text(language.text("sharing.cancel")) }
                    .buttonStyle(WebButton(isSmall: true))
                    .keyboardShortcut(.cancelAction)
                    .focused($cancelFocused)
                    .accessibilityIdentifier("invite-cancel")
                if let check {
                    Button { send(check) } label: {
                        Text(language.text(chosen.count == 1 ? "sharing.confirmOne" : "sharing.confirmMany"))
                    }
                    .buttonStyle(WebButton(kind: .main, isSmall: true))
                    .disabled(!valid || busy || !compared || review?.input != draft)
                    .accessibilityIdentifier("invite-send")
                } else {
                    Button(action: prepare) { Text(language.text("sharing.continue")) }
                        .buttonStyle(WebButton(kind: .main, isSmall: true))
                        .disabled(!valid || busy)
                        .accessibilityIdentifier("invite-continue")
                }
            }
            .padding(.horizontal, 16).frame(height: 58)
        }
        .frame(width: 512)
        .foregroundStyle(Look.foreground)
        .background(Look.background)
        .disabled(state.sendingInvitation || !active)
        .interactiveDismissDisabled()
        .onChange(of: draft) {
            discard()
            failed = false
        }
        // An ordinary sync can interrupt a comparison. Keep the form, but require a new check.
        .onChange(of: ready()) { if !ready() { discard() } }
        .onChange(of: active, initial: true) { if !active { close() } }
        .onDisappear {
            closed = true
            discard()
        }
    }

    private var roles: [Choice<SharingRole>] {
        [Choice(value: .reader, title: language.text("sharing.readOnly")),
         Choice(value: .editor, title: language.text("sharing.readWrite")),
         Choice(value: .admin, title: language.text("sharing.admin"))]
    }

    private var form: some View {
        Group {
            if single, let target = targets.first {
                Text(verbatim: target.label).paragraph(.sm, .medium)
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(language.text("sharing.shareWith")).line(.xs, .semibold)
                TextField("", text: $draft.username, prompt: Text(language.text("sharing.example")))
                    .autocorrectionDisabled().focused($fieldFocused)
                    .field(isFocused: fieldFocused)
                    .onExitCommand { cancel() }
                    .task {
                        // Cancel recreates this field. Wait for it to be mounted before requesting focus.
                        await Task.yield()
                        if !Task.isCancelled && active && !busy { fieldFocused = true }
                    }
                    .accessibilityLabel(Text(language.text("sharing.usernameOrEmail")))
                    .accessibilityIdentifier("invite-recipient")
                if isSelf {
                    Text(language.text("sharing.notYourself")).paragraph(.xs).foregroundStyle(Look.dangerText)
                } else if single && chosen.isEmpty {
                    Text(language.text("sharing.alreadyShared")).paragraph(.xs).foregroundStyle(Look.muted)
                } else if failed {
                    let demo = CommandLine.arguments.contains("--demo")
                    Text(language.text(demo ? "sharing.demo" : "sharing.prepareFailed"))
                        .paragraph(.xs).foregroundStyle(Look.dangerText)
                        .accessibilityIdentifier("invite-error")
                }
            }
            VStack(alignment: .leading, spacing: 4) {
                Text(language.text("sharing.access")).line(.xs, .semibold)
                Picker(selection: $draft.role) {
                    ForEach(roles) { choice in Text(choice.title).tag(choice.value) }
                } label: { Text(language.text("sharing.access")) }
                .labelsHidden().pickerStyle(.menu).controlSize(.large)
                .frame(maxWidth: .infinity, minHeight: 38)
                .accessibilityIdentifier("invite-role")
            }
            if !single {
                VStack(alignment: .leading, spacing: 10) {
                    Text(language.text("sharing.collections")).line(.xs, .semibold)
                    targetGroup(.event, "sharing.calendars", "sharing.allCalendars")
                    targetGroup(.contact, "sharing.books", "sharing.allBooks")
                    targetGroup(.task, "sharing.tasks", "sharing.allTasks")
                    targetGroup(.note, "sharing.notes", "sharing.allNotes")
                }
                .toggleStyle(WebCheckbox(box: 14))
            }
        }
    }

    private func selection(_ ids: Set<String>) -> Binding<Bool> {
        Binding(get: { !ids.isEmpty && ids.isSubset(of: draft.selected) }, set: { on in
            if on { draft.selected.formUnion(ids) } else { draft.selected.subtract(ids) }
        })
    }

    @ViewBuilder private func targetGroup(_ kind: ListKind, _ title: LocalizedStringResource,
                                          _ selectAll: LocalizedStringResource) -> some View {
        let group = targets.filter { $0.kind == kind }
        let ids = Set(group.filter { !existing($0) }.map(\.id))
        if !group.isEmpty {
            VStack(alignment: .leading, spacing: 4) {
                HStack {
                    Text(language.text(title)).textCase(.uppercase).tracking(0.5)
                        .line(.px11, .semibold).foregroundStyle(Look.muted)
                    Spacer()
                    Toggle(isOn: selection(ids)) { Text(language.text("sharing.selectAll")).line(.xs) }
                        .disabled(ids.isEmpty)
                        .accessibilityLabel(Text(language.text(selectAll)))
                }
                ForEach(group) { item in
                    let shared = existing(item)
                    Toggle(isOn: shared ? .constant(true) : selection([item.id])) {
                        HStack(spacing: 8) {
                            Text(verbatim: item.name).paragraph(.sm)
                            if shared { Text(language.text("sharing.alreadyShared")).line(.xs).foregroundStyle(Look.muted) }
                        }
                    }
                    .disabled(shared)
                    .accessibilityLabel(Text(verbatim: item.name))
                    .accessibilityHint(shared ? Text(language.text("sharing.alreadyShared")) : Text(""))
                    .accessibilityIdentifier("invite-list-" + item.id)
                }
            }
        }
    }

    @ViewBuilder private func verification(_ verified: InviteCheck) -> some View {
        let role = roles.first { $0.value == draft.role }?.title ?? "sharing.unknownAccess"
        ForEach(chosen) { item in
            Text(language.text("Sharing \(item.label) with \(draft.recipient) as \(language.string(role))."))
                .paragraph(.sm, .medium)
        }
        Text(language.text("sharing.notVerified")).paragraph(.sm).foregroundStyle(Look.muted)
        Text(language.text("Ask \(draft.recipient) to open Settings → Security → Account fingerprint and read it to you over a channel other than SilentSuite, such as in person or on a call. Continue only if every character matches."))
            .paragraph(.sm)
        InvitationFingerprint(fingerprint: verified.fingerprint, language: language, compared: $compared)
    }
}

struct InvitationFingerprint: View {
    let fingerprint: String
    let language: AppLanguage
    @Binding var compared: Bool

    var body: some View {
        Text(verbatim: fingerprint)
            .font(.system(size: 15, weight: .medium, design: .monospaced))
            .fixedSize(horizontal: false, vertical: true)
            .privacySensitive()
            .padding(12)
            .frame(maxWidth: .infinity, alignment: .leading)
            .panel(Look.surface, radius: 8)
            .accessibilityIdentifier("invite-fingerprint")
        // A second click in the same location must never count as a fingerprint comparison.
        Toggle(isOn: $compared) { Text(language.text("sharing.compared")).paragraph(.sm) }
            .toggleStyle(WebCheckbox())
            .accessibilityIdentifier("invite-compared")
    }
}
