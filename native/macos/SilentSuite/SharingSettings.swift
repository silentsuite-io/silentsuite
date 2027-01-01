// SPDX-License-Identifier: AGPL-3.0-only
import SwiftUI

private enum SharingRead<Item> {
    case loading, failed, ready([Item])

    var items: [Item] {
        if case .ready(let rows) = self { return rows }
        return []
    }

    var didFail: Bool {
        if case .failed = self { return true }
        return false
    }

    var isLoading: Bool {
        if case .loading = self { return true }
        return false
    }
}

private struct SharingRow: Identifiable {
    let snapshot: UUID
    let list: SharingList
    let name: String
    var people: SharingRead<SharingMember> = .loading
    var invites: SharingRead<SentInvitation> = .loading
    var id: String { list.listId }
    var administered: Bool { list.role == .admin && !list.managed }
    var canInvite: Bool {
        administered && !people.isLoading && !people.didFail && !invites.isLoading && !invites.didFail
    }

    enum Group { case shared, checking, unknown, unshared }

    var group: Group {
        if list.managed { return .unshared }
        if !administered || !people.items.isEmpty || !invites.items.isEmpty { return .shared }
        // An empty result only establishes privacy if both reads succeeded.
        if people.didFail || invites.didFail { return .unknown }
        if people.isLoading || invites.isLoading { return .checking }
        return .unshared
    }
}

struct SharingSettings: View {
    let model: AppModel
    let state: WindowState

    fileprivate struct Request: Equatable {
        let session: SessionState
        let owner: ObjectIdentifier
        let refresh: Int
    }

    private struct InventoryRead: Equatable {
        let request: Request?
        let generation: Int
    }

    fileprivate struct Presentation: Identifiable {
        let id = UUID()
        let key: Request
        let targets: [InviteTarget]
        let single: Bool
    }

    fileprivate struct Review: Identifiable {
        let id = UUID()
        let row: SharingRow
        let change: SharingChange
        let warning: SharingChange.Warning
    }

    // The sheet can open without another render of Settings. Its callbacks must read the
    // live presentation ID, not the value captured when the action was drawn.
    @MainActor @Observable
    fileprivate final class SheetPresentation {
        var invite: Presentation?
        var review: Review?
        var refresh = 0
    }

    @State private var sheets = SheetPresentation()
    @State private var displayed: Request?
    @State private var receivedFor: Request?
    @State private var inbox: SharingRead<ReceivedInvitation> = .loading
    @State private var scheduled: InventoryRead?
    @State private var inventoryTask: Task<Void, Never>?
    @State private var checkedGeneration: Int?
    @State private var rows: [SharingRow] = []
    @State private var failed = false
    @State private var loading = true
    @State private var showAll = false
    @State private var expanded: String?

    private var language: AppLanguage { state.language }
    private var request: Request? {
        guard state.area == .settings, state.settingsTopic == .sharing, !state.isSigningInAgain,
              !model.isLocked, !model.preferences.signingOut, let session = model.session,
              case .signedIn(_, _, _, let access, _) = session, access != .unconfirmed else { return nil }
        return Request(session: session, owner: ObjectIdentifier(model.preferences), refresh: sheets.refresh)
    }

    private var canReview: Bool {
        guard case .signedIn(_, _, false, .readWrite, _) = model.session else { return false }
        return request != nil && !model.failed && state.canOpenAccountSettings(model)
    }

    private var canShare: Bool { canReview && model.sync?.phase == .idle }

    private var writable: Bool {
        canShare && !loading && !failed && displayed == request && checkedGeneration == model.listGeneration
    }

    private var canManage: Bool {
        guard writable, let sync = model.sync, sync.waitingChanges == 0, model.waiting.isEmpty,
              sync.copyState == .kept || sync.copyState == .notKept else { return false }
        return !model.preferences.busy
    }

    private func canOffer(_ change: SharingChange, on row: SharingRow) -> Bool {
        guard canManage, !row.list.managed else { return false }
        switch change {
        case .leave:
            return !row.administered
        case .cancel(let sent):
            return row.canInvite && sent.listId == row.id && !sent.username.isEmpty
        case .member(let member, let role):
            return row.canInvite && !member.username.isEmpty && member.username != model.username && role != member.role
        }
    }

    private func allowed(_ change: SharingChange, on row: SharingRow) -> Bool {
        guard let current = rows.first(where: { $0.id == row.id }), current.snapshot == row.snapshot,
              current.list == row.list, canOffer(change, on: current) else { return false }
        switch change {
        case .leave: return true
        case .cancel(let sent): return current.invites.items.contains(sent)
        case .member(let member, _): return current.people.items.contains(member)
        }
    }

    private func propose(_ change: SharingChange, on row: SharingRow) {
        guard !state.navigationBlocked, sheets.review == nil, sheets.invite == nil, allowed(change, on: row) else { return }
        if let warning = change.warning(row.name) {
            sheets.review = Review(row: row, change: change, warning: warning)
        } else {
            apply(change, on: row)
        }
    }

    private func apply(_ change: SharingChange, on row: SharingRow) {
        guard !state.navigationBlocked, let key = request, allowed(change, on: row) else { return }
        let owner = model.preferences
        // Use the same window and quit interlock as sending an invite. Retire this snapshot
        // before releasing it, including when the server's acknowledgement was lost.
        state.sendingInvitation = true
        Task {
            defer {
                state.sendingInvitation = false
                if model.preferences === owner, request == key {
                    sheets.refresh += 1
                    // Start the read here as well as observing view changes. The
                    // sheet may dismiss while the window publishes list changes.
                    schedule(InventoryRead(request: request, generation: model.listGeneration))
                }
            }
            guard model.preferences === owner else { return }
            guard request == key, allowed(change, on: row) else {
                owner.invitationResults = [change.result(.refused, for: row.name)]
                return
            }
            let status: ListStatus
            do {
                switch change {
                case .cancel(let sent):
                    status = try await model.client.cancelInvitation(session: key.session, sent: sent)
                case .member(let member, let role):
                    status = try await model.client.changeMember(session: key.session, listId: row.id,
                                                                 member: member, newRole: role)
                case .leave:
                    status = try await model.client.leaveList(session: key.session, list: row.list)
                }
            } catch let error as CoreError {
                if case .Internal = error { status = .unconfirmed } else { status = .refused }
            } catch {
                status = .unconfirmed
            }
            guard model.preferences === owner else { return }
            owner.invitationResults = [change.result(status, for: row.name)]
        }
    }

    private func readInbox(_ key: Request?) async {
        guard let key, !Task.isCancelled, canShare, request == key, receivedFor != key else { return }
        // Every call replaces all core checks, including on failure. Never retain the previous
        // snapshot while its replacement is in flight, or reread it on unrelated item syncs.
        receivedFor = nil
        inbox = .loading
        let result = try? await model.client.receivedInvitations(session: key.session)
        guard !Task.isCancelled, canShare, request == key else { return }
        inbox = result.map { SharingRead.ready($0) } ?? .failed
        receivedFor = key
    }

    private func startInvite(only selected: SharingRow? = nil) {
        guard let key = request, writable, sheets.invite == nil, !state.navigationBlocked else { return }
        var targets: [InviteTarget] = []
        for row in rows where row.canInvite {
            let kind = row.list.kind
            let title = row.name
            if let selected, selected.id != row.id { continue }
            let existing = row.people.items.map(\.username) + row.invites.items.map(\.username)
            targets.append(InviteTarget(id: row.id, kind: kind, name: title,
                                        label: title + " · " + language.string(label(kind, plural: false)),
                                        existing: Set(existing.map { $0.lowercased() })))
        }
        guard !targets.isEmpty else { return }
        sheets.invite = Presentation(key: key, targets: targets, single: selected != nil)
    }

    private func schedule(_ next: InventoryRead?) {
        guard scheduled != next else { return }
        scheduled = next
        inventoryTask?.cancel()
        inventoryTask = nil
        guard let next else { return }
        inventoryTask = Task {
            await load(next)
            // Notifications may arrive in the same frame as the refresh.
            if !Task.isCancelled, !state.sendingInvitation, next.request == request,
               next.generation != model.listGeneration {
                schedule(InventoryRead(request: request, generation: model.listGeneration))
            }
        }
    }

    private func load(_ read: InventoryRead) async {
        @MainActor func current() -> Bool {
            !Task.isCancelled && read.request == request && read.generation == model.listGeneration
        }
        guard current() else { return }
        guard let key = read.request else {
            receivedFor = nil
            inbox = .loading
            displayed = nil
            sheets.invite = nil
            sheets.review = nil
            rows = []
            return
        }
        let inventory = try? await model.client.sharingLists(session: key.session)
        guard current() else { return }
        checkedGeneration = read.generation
        // Item edits also increment listGeneration. Only changes to the collections themselves
        // invalidate the form and member snapshot. Explicit refresh always reads both again.
        if displayed == key, !failed, !loading, let inventory,
           inventory.sorted(by: { $0.listId < $1.listId }) == rows.map(\.list).sorted(by: { $0.listId < $1.listId }) {
            return
        }
        sheets.invite = nil
        sheets.review = nil
        expanded = nil
        showAll = false
        rows = []
        loading = true
        failed = false
        displayed = key
        guard let inventory else {
            failed = true
            loading = false
            return
        }
        let snapshot = UUID()
        var counts: [ListKind: Int] = [:]
        var used: [ListKind: Set<String>] = [:]
        rows = inventory.map { list in
            counts[list.kind, default: 0] += 1
            let index = counts[list.kind, default: 1]
            let fallback = language.string(label(list.kind, plural: false)) + (index > 1 ? " \(index)" : "")
            let base = list.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? fallback : list.name
            var title = base
            var number = 1
            while !used[list.kind, default: []].insert(title).inserted {
                number += 1
                title = "\(base) (\(number))"
            }
            return SharingRow(snapshot: snapshot, list: list, name: title)
        }
        let sent = try? await model.client.sentInvitations(session: key.session)
        guard current() else { return }
        let grouped = sent.map { Dictionary(grouping: $0, by: \.listId) }
        for index in rows.indices where rows[index].administered {
            let id = rows[index].id
            rows[index].invites = grouped.map { SharingRead.ready($0[id] ?? []) } ?? .failed
        }
        for index in rows.indices where rows[index].administered {
            guard current() else { return }
            let members = try? await model.client.sharingMembers(session: key.session, listId: rows[index].id)
            guard current() else { return }
            rows[index].people = members.map { SharingRead.ready($0) } ?? .failed
        }
        loading = false
    }

    var body: some View {
        @Bindable var presentation = sheets
        let key = request
        // Leaving a collection publishes several list changes before the result.
        // Wait for that result and its refresh key before replacing the inventory.
        let read = state.sendingInvitation ? nil : InventoryRead(request: key, generation: model.listGeneration)
        let inboxRequest = canShare ? key : nil
        VStack(alignment: .leading, spacing: 24) {
            HStack(spacing: 8) {
                Icon(.lock, 16)
                Text(language.text("sharing.encrypted")).line(.sm, .medium)
            }
            .padding(.horizontal, 12).frame(maxWidth: .infinity, minHeight: 38, alignment: .leading)
            .panel(Look.primary.opacity(0.08), line: Look.primary.opacity(0.45), radius: 8)
            VStack(alignment: .leading, spacing: 8) {
                Text(language.text("Sharing")).line(.base, .semibold).accessibilityAddTraits(.isHeader)
                    .accessibilityIdentifier("settings-heading-sharing")
                Button { state.settingsTopic = .security } label: {
                    Text(language.text("sharing.ownFingerprint")).paragraph(.xs)
                        .foregroundStyle(Look.primaryText).underline().focusMark()
                }
                .buttonStyle(Bare())
                .accessibilityIdentifier("sharing-security")
            }
            if let key {
                if writable && rows.contains(where: \.canInvite) {
                    Button { startInvite() } label: {
                        HStack(spacing: 6) {
                            Icon(.plus, 14)
                            Text(language.text("sharing.share"))
                        }
                    }
                    .buttonStyle(WebButton(kind: .main, isSmall: true))
                    .disabled(sheets.invite != nil)
                    .accessibilityIdentifier("sharing-new")
                }
                if !model.preferences.invitationResults.isEmpty {
                    VStack(alignment: .leading, spacing: 6) {
                        ForEach(Array(model.preferences.invitationResults.enumerated()), id: \.offset) { index, result in
                            Text(language.text(result)).paragraph(.sm)
                                .accessibilityIdentifier("sharing-result-\(index)")
                        }
                        Button { model.preferences.invitationResults = [] } label: {
                            Text(language.text("sharing.close"))
                        }.buttonStyle(WebButton(isSmall: true))
                    }
                    .padding(12).frame(maxWidth: .infinity, alignment: .leading)
                    .panel(Look.surface, radius: 8)
                }
                if receivedFor == key {
                    if inbox.didFail {
                        Text(language.text("sharing.inboxFailed")).paragraph(.sm).foregroundStyle(Look.dangerText)
                            .accessibilityIdentifier("inbox-error")
                    } else if !inbox.items.isEmpty {
                        IncomingInvitations(model: model, state: state, session: key.session, items: inbox.items,
                                            role: { role($0) },
                                            kindName: { language.string(label($0, plural: false)) },
                                            current: { request == key && receivedFor == key && canReview },
                                            reload: { if request == key { sheets.refresh += 1 } })
                            .id(key.refresh)
                    }
                } else if inboxRequest != nil {
                    Text(language.text("sharing.loading")).paragraph(.xs).foregroundStyle(Look.muted)
                        .accessibilityIdentifier("inbox-loading")
                }
                VStack(alignment: .leading, spacing: 12) {
                    HStack {
                        heading("sharing.shared")
                        Spacer()
                        Button { sheets.refresh += 1 } label: {
                            HStack(spacing: 6) {
                                Icon(.refreshCw, 14)
                                Text(language.text("sharing.refresh"))
                            }
                        }
                        .buttonStyle(WebButton(isSmall: true))
                        .disabled(loading || displayed != key)
                        .accessibilityIdentifier("sharing-refresh")
                    }
                    if displayed != key || (loading && rows.isEmpty) {
                        heading("sharing.checking")
                    } else if failed {
                        heading("sharing.unknownMembers").accessibilityIdentifier("sharing-error")
                    } else {
                        groups(.shared)
                        if !loading && rows.allSatisfy({ $0.group == .unshared }) {
                            Text(language.text("sharing.nothingShared")).paragraph(.sm).foregroundStyle(Look.muted)
                        }
                    }
                }
                if displayed == key && !failed {
                    if rows.contains(where: { $0.group == .checking }) {
                        section("sharing.checking", .checking)
                    }
                    if rows.contains(where: { $0.group == .unknown }) {
                        section("sharing.unknownMembers", .unknown)
                    }
                    let count = rows.filter { $0.group == .unshared }.count
                    if count > 0 {
                        VStack(alignment: .leading, spacing: 12) {
                            Button { showAll.toggle() } label: {
                                HStack(spacing: 6) {
                                    Icon(showAll ? .chevronDown : .chevronRight, 16)
                                    Text(language.text("Not shared (\(count))")).line(.sm, .semibold)
                                }.focusMark()
                            }
                            .buttonStyle(Bare())
                            .accessibilityLabel(Text(language.text("Not shared (\(count))")))
                            .accessibilityIdentifier("sharing-all")
                            .accessibilityValue(Text(language.text(showAll ? "Expanded" : "Collapsed")))
                            if showAll { groups(.unshared) }
                        }
                    }
                }
            } else {
                heading("sharing.unknownMembers").accessibilityIdentifier("sharing-unavailable")
            }
        }
        .disabled(state.sendingInvitation)
        // A routine sync temporarily disables confirmation. A changed inventory
        // dismisses the review in load(), even if the owner stays the same.
        .onChange(of: canReview && displayed == request) { _, ready in
            if !ready { sheets.review = nil }
        }
        .sheet(item: $presentation.review) { item in
            if sheets.review?.id == item.id && canReview && displayed == request {
                SharingWarning(language: language, warning: item.warning, cancel: {
                    if sheets.review?.id == item.id { sheets.review = nil }
                }, confirm: {
                    guard sheets.review?.id == item.id, allowed(item.change, on: item.row) else { return }
                    sheets.review = nil
                    apply(item.change, on: item.row)
                }, canConfirm: allowed(item.change, on: item.row))
            }
        }
        .onChange(of: read, initial: true) { _, next in schedule(next) }
        .onDisappear { schedule(nil) }
        .task(id: inboxRequest) { await readInbox(inboxRequest) }
        .sheet(item: $presentation.invite) { item in
            InviteSheet(model: model, state: state, session: item.key.session,
                        targets: item.targets, single: item.single,
                        current: { sheets.invite?.id == item.id && request == item.key && displayed == item.key },
                        ready: { writable },
                        finish: { reload in
                            guard sheets.invite?.id == item.id else { return }
                            sheets.invite = nil
                            if reload { sheets.refresh += 1 }
                        })
        }
    }

    private func heading(_ title: LocalizedStringResource) -> some View {
        Text(language.text(title)).line(.sm, .semibold).accessibilityAddTraits(.isHeader)
    }

    private func section(_ title: LocalizedStringResource, _ group: SharingRow.Group) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            heading(title)
            groups(group)
        }
    }

    private func groups(_ group: SharingRow.Group) -> some View {
        let kinds: [ListKind] = [.event, .contact, .task, .note]
        let matches = rows.filter { $0.group == group }
        return ForEach(kinds, id: \.self) { kind in
            let items = matches.filter { $0.list.kind == kind }
            if !items.isEmpty {
                VStack(alignment: .leading, spacing: 4) {
                    Text(language.text(label(kind, plural: true))).textCase(.uppercase)
                        .tracking(0.5).line(.px11, .semibold).foregroundStyle(Look.muted)
                        .padding(.leading, 4).accessibilityAddTraits(.isHeader)
                    VStack(spacing: 0) {
                        ForEach(items) { row in
                            if row.id != items.first?.id { Look.border.frame(height: 1) }
                            collection(row)
                        }
                    }
                    .panel(Look.background, radius: 8)
                }
            }
        }
    }

    private func label(_ kind: ListKind, plural: Bool) -> LocalizedStringResource {
        switch kind {
        case .event: plural ? "sharing.calendars" : "sharing.calendar"
        case .contact: plural ? "sharing.books" : "sharing.book"
        case .task: plural ? "sharing.tasks" : "sharing.task"
        case .note: plural ? "sharing.notes" : "sharing.note"
        }
    }

    private func role(_ role: SharingRole) -> String {
        switch role {
        case .admin: language.string("sharing.admin")
        case .reader: language.string("sharing.readOnly")
        case .editor: language.string("sharing.readWrite")
        }
    }

    private func recipient(_ invite: SentInvitation) -> String {
        invite.username.isEmpty ? language.string("sharing.unknownRecipient") : invite.username
    }

    private func summary(_ row: SharingRow) -> String {
        if row.list.managed { return language.string("sharing.birthdaysSummary") }
        if !row.administered { return language.string("Shared with you · \(role(row.list.role))") }
        switch row.group {
        case .checking: return language.string("sharing.loading")
        case .unknown: return language.string("sharing.unknownMembers")
        case .unshared: return language.string("sharing.onlyYou")
        case .shared:
            let members = row.people.items
            let invites = row.invites.items
            let names = members.isEmpty ? invites.map { recipient($0) } : members.map(\.username)
            let first = names.prefix(2).joined(separator: ", ")
            let short = names.count > 2 ? language.string("\(first) +\(names.count - 2) more") : first
            if members.isEmpty {
                return language.string(invites.count == 1 ? "\(short) (invite pending)" : "\(short) (invites pending)")
            }
            guard !invites.isEmpty else { return short }
            let pending = invites.count == 1 ? language.string("sharing.onePending")
                : language.string("\(invites.count) invites pending")
            return short + " · " + pending
        }
    }

    // A positive result in one list can establish sharing even if the other read failed.
    private func incompleteRead(_ row: SharingRow) -> String {
        guard row.administered, row.group == .shared else { return "" }
        if row.people.didFail { return " · " + language.string("sharing.unknownOthers") }
        if row.invites.didFail { return " · " + language.string("sharing.unknownInvites") }
        if row.people.isLoading { return " · " + language.string("sharing.loading") }
        return ""
    }

    @ViewBuilder private func memberControls(_ member: SharingMember, on row: SharingRow) -> some View {
        if canOffer(.member(member, nil), on: row) {
            HStack(spacing: 8) {
                Text(verbatim: member.username).paragraph(.sm)
                Spacer(minLength: 0)
                Picker(selection: Binding(get: { member.role }, set: { propose(.member(member, $0), on: row) })) {
                    ForEach([SharingRole.reader, .editor, .admin], id: \.self) { choice in
                        Text(verbatim: role(choice)).tag(choice)
                    }
                } label: { Text(language.text("Access for \(member.username)")) }
                .labelsHidden().pickerStyle(.menu).fixedSize()
                // Recreate the popup from the confirmed role when an admin warning closes.
                .id(sheets.review?.id)
                .accessibilityIdentifier("sharing-role")
                Button { propose(.member(member, nil), on: row) } label: { Text(language.text("sharing.remove")) }
                    .buttonStyle(WebButton(isSmall: true))
                    .accessibilityLabel(Text(language.text("Remove \(member.username)")))
                    .accessibilityIdentifier("sharing-remove")
            }
        } else {
            Text(verbatim: member.username + " · " + role(member.role)).paragraph(.sm)
        }
    }

    @ViewBuilder private func collection(_ row: SharingRow) -> some View {
        let name = row.name
        let open = expanded == row.id
        let description = summary(row) + incompleteRead(row)
        Button { expanded = open ? nil : row.id } label: {
            HStack(spacing: 8) {
                Text(verbatim: name).line(.sm, .medium).lineLimit(1)
                Text(verbatim: description).line(.xs).foregroundStyle(Look.muted).lineLimit(1)
                Spacer(minLength: 0)
                Icon(open ? .chevronDown : .chevronRight, 16).foregroundStyle(Look.muted)
            }
            .padding(.horizontal, 12).frame(minHeight: 40)
            .contentShape(.rect).focusMark()
        }
        .buttonStyle(Bare())
        .accessibilityLabel(Text(verbatim: name + " · " + description))
        .accessibilityValue(Text(language.text(open ? "Expanded" : "Collapsed")))
        .accessibilityIdentifier("sharing-row-" + row.id)
        if open {
            VStack(alignment: .leading, spacing: 8) {
                Text(verbatim: name).paragraph(.sm, .medium)
                if row.list.managed {
                    Text(language.text("sharing.birthdays")).paragraph(.sm)
                } else if !row.administered {
                    Text(language.text("Shared with you · \(role(row.list.role)). Only its admins can change who has access."))
                        .paragraph(.sm).accessibilityIdentifier("sharing-incoming")
                    if canOffer(.leave, on: row) {
                        Button { propose(.leave, on: row) } label: { Text(language.text("sharing.leave")) }
                            .buttonStyle(WebButton(isSmall: true))
                            .accessibilityIdentifier("sharing-leave")
                    }
                } else {
                    heading("sharing.people")
                    Text(verbatim: language.string("sharing.you") + " · " + role(.admin)).paragraph(.sm)
                    ForEach(Array(row.people.items.enumerated()), id: \.offset) { _, member in
                        memberControls(member, on: row)
                    }
                    if row.people.didFail {
                        Text(language.text("sharing.unknownOthers")).paragraph(.sm).foregroundStyle(Look.dangerText)
                            .accessibilityIdentifier("sharing-members-error")
                    } else if row.people.isLoading {
                        Text(language.text("sharing.loading")).paragraph(.sm)
                    }
                    if !row.invites.items.isEmpty || row.invites.didFail || row.invites.isLoading {
                        heading("sharing.invitesYouSent")
                        ForEach(row.invites.items, id: \.invitationId) { invite in
                            HStack {
                                Text(verbatim: recipient(invite) + " · " + role(invite.role)).paragraph(.sm)
                                if canOffer(.cancel(invite), on: row) {
                                    Spacer()
                                    Button { propose(.cancel(invite), on: row) } label: {
                                        Text(language.text("sharing.cancel"))
                                    }
                                    .buttonStyle(WebButton(isSmall: true))
                                    .accessibilityLabel(Text(language.text("Cancel invite for \(invite.username)")))
                                    .accessibilityIdentifier("sharing-cancel-invite")
                                }
                            }
                        }
                        if row.invites.didFail {
                            Text(language.text("sharing.unknownInvites")).paragraph(.sm).foregroundStyle(Look.dangerText)
                                .accessibilityIdentifier("sharing-invites-error")
                        } else if row.invites.isLoading {
                            Text(language.text("sharing.loading")).paragraph(.sm)
                        }
                    }
                    if writable && row.canInvite {
                        Button { startInvite(only: row) } label: {
                            Text(language.text("sharing.addSomeone"))
                        }
                        .buttonStyle(WebButton(isSmall: true))
                        .accessibilityIdentifier("sharing-add")
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12).padding(.bottom, 12)
        }
    }
}
