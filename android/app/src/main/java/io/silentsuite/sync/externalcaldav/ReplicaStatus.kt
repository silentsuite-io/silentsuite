/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.externalcaldav

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.os.Bundle
import android.provider.CalendarContract
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.R
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/**
 * What this phone still holds for one linked calendar, also after access to it ended, and the choices
 * that settle it. Only the exact account generation and collection are read. Call off the main thread.
 */
internal class ReplicaStatus(
    private val context: Context, private val account: Account, private val generation: String, private val collection: String,
) {
    enum class Kind { CREATE, UPDATE, DELETE, SAVED, PROVIDER, DEVICE, MOVED, TEXT }
    enum class Choice(val label: Int) {
        DISCARD_DRAFT(R.string.linked_discard_draft), KEEP_PROVIDER(R.string.linked_keep_provider),
        APPLY_MINE(R.string.linked_apply_mine), CONFIRM(R.string.linked_confirm)
    }
    data class Part(val kind: Kind, val text: String = "")
    data class Line(val state: String, val parts: List<Part>, val uid: String? = null, val revision: String? = null,
        val draft: Boolean = false, val choices: List<Choice> = emptyList())
    /** Without a name the calendar is gone from this phone. */
    data class Screen(val name: String?, val state: String, val changes: List<Line>)

    fun current() = ExactAccountRouting.validate(account, generation, App.accountType, AccountManager.get(context)) != null

    private fun <T : Any> readJournal(read: (ReplicaJournal, Boolean) -> T): T {
        check(current())
        val settings = AccountSettings(context, account)
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        val server = requireNotNull(settings.uri?.toHttpUrlOrNull()).toString()
        HttpClient.Builder(context, settings).build().use { http ->
            val manager = EtebaseLocalCache.getEtebase(context, http.okHttpClient, settings).collectionManager
            val file = cache.replicaJournalFile(server, generation, collection)
            return synchronized(cache) {
                var result: T? = null
                check(cache.writeIfCurrent(::current) {
                    ReplicaMembership(requireNotNull(file.parentFile)).use { links ->
                        links.retireIfPermitted(context, account) { manager }
                        val recovery = links.recoveryCollection(manager, collection)
                        val col = recovery ?: cache.collectionGet(manager, collection).col
                        check(col.collectionType == ExternalCalDavWire.COLLECTION_TYPE)
                        ReplicaJournal(file, manager.getItemManager(col), col.uid != collection).use { journal ->
                            result = read(journal, recovery != null)
                        }
                    }
                })
                requireNotNull(result)
            }
        }
    }

    fun read(): Screen = readJournal { journal, removed ->
        if (removed) {
            val drafts = journal.keys("drafts").mapNotNull { uid -> journal.draft(uid)?.let { draft ->
                Line("device-pending", listOfNotNull(Part(Kind.DELETE).takeIf { draft.deletions.isNotEmpty() },
                    if (draft.proposal.isEmpty()) Part(Kind.SAVED) else Part(Kind.DEVICE, draft.proposal)), uid,
                    draft = true, choices = listOfNotNull(Choice.DISCARD_DRAFT.takeIf { draft.row == null }))
            } }
            return@readJournal Screen(null, "removed", drafts)
        }
        val info = journal.marker("connection")?.let { connection -> journal.marker("control")?.let {
            ExternalCalDavWire.ReplicaHeader(connection, it)
        } }
        val lines = mutableListOf<Line>()
        if (info != null) for (uid in journal.keys("drafts")) {
            val draft = journal.draft(uid) ?: continue
            val provider = draft.target?.let(journal::record)?.let {
                ExternalCalDavWire.readReplicaRecord(info, it) as? ExternalCalDavWire.Record.Event
            }
            val parts = listOfNotNull(
                if (draft.deletions.isNotEmpty()) Part(Kind.DELETE) else null,
                provider?.takeIf { it.meta["visibility"] == "live" }?.let {
                    Part(Kind.PROVIDER, ExternalCalDavWire.calendarText(it.body))
                }, Part(Kind.DEVICE, draft.proposal)
            )
            val choice = if (draft.reason == "removed" || draft.target == null) Choice.DISCARD_DRAFT else Choice.KEEP_PROVIDER
            lines += Line(draft.reason, parts, uid, draft = true, choices = listOfNotNull(choice.takeIf { draft.row == null }))
        }
        if (info != null) for (uid in journal.keys("edits")) {
            val edit = journal.edit(uid) ?: continue
            val op = ExternalCalDavWire.readReplicaRecord(info, edit.op) as? ExternalCalDavWire.Record.Operation ?: continue
            val target = op.body["eventUid"] as String
            val currentItem = journal.record(target)
            val provider = currentItem?.let { ExternalCalDavWire.readReplicaRecord(info, it) } as? ExternalCalDavWire.Record.Event
            val providerText = provider?.takeIf { it.meta["visibility"] != "pending" }?.let {
                ExternalCalDavWire.calendarText(it.body)
            }.orEmpty()
            val action = when (op.body["action"]) {
                "create" -> Kind.CREATE
                "delete" -> Kind.DELETE
                else -> Kind.UPDATE
            }
            val parts = listOfNotNull(Part(action),
                providerText.takeIf { it.isNotEmpty() }?.let { Part(Kind.PROVIDER, it) },
                edit.proposal.takeIf { it.isNotEmpty() }?.let { Part(Kind.DEVICE, it) }
            )
            val revision = currentItem?.etag
            val choices = buildList {
                if (edit.status == "needs-confirmation") add(Choice.CONFIRM)
                if (edit.status in setOf("conflict", "denied", "unsupported") && revision != null) {
                    add(Choice.KEEP_PROVIDER)
                    if (edit.status == "conflict" && op.body["action"] == "update") add(Choice.APPLY_MINE)
                }
            }
            lines += Line(edit.status, parts, uid, revision, choices = choices)
        }
        // Operations authored by another enrolled client live only in the SDK inventory.
        if (info != null) {
            val control = journal.record(info.controlUid)?.let {
                ExternalCalDavWire.readReplicaRecord(info, it) as? ExternalCalDavWire.Record.Control
            }
            val mine = journal.keys("edits").toSet()
            if (control != null) for (uid in journal.keys("records")) {
                if (uid in mine) continue
                val op = journal.record(uid)?.let {
                    ExternalCalDavWire.readReplicaRecord(info, it) as? ExternalCalDavWire.Record.Operation
                } ?: continue
                if (op.meta["epoch"] != control.meta["epoch"]) continue
                val state = op.body["state"] as String
                if (state in setOf("applied", "discarded")) continue
                val detail = if (op.body["action"] == "create") {
                    val bytes = java.util.Base64.getDecoder().decode(op.body["createVevent"] as String)
                    ExternalCalDavWire.calendarText(bytes)
                } else ReplicaWriter.json(op.body["componentKey"]) + "\n" + ReplicaWriter.json(op.body["changes"])
                lines += Line(if (state == "queued") "provider-pending" else state, listOf(Part(Kind.TEXT, detail)))
            }
        }
        var name: String? = null
        context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY)?.let { client ->
            try {
                LocalCalendar.findByName(account, client, LocalCalendar.Factory, collection)?.let { calendar ->
                    name = calendar.displayName ?: name
                    if (calendar.hasMovedLinkedRows())
                        lines += Line("moved", listOf(Part(Kind.MOVED)))
                    for (row in calendar.linkedMasters()) {
                        val id = requireNotNull(row.id)
                        if (calendar.hasPendingUpload(id) && journal.editAt(id) == null)
                            lines += Line(journal.marker("row-$id") ?: "device-pending", listOf(Part(Kind.TEXT, row.event?.summary.orEmpty())))
                    }
                }
            } finally { @Suppress("DEPRECATION") client.release() }
        }
        Screen(name, journal.marker("state") ?: "paused", lines)
    }

    /** False when the shown state is no longer the stored one; the caller reads again. */
    fun settle(line: Line, choice: Choice): Boolean {
        val uid = line.uid ?: return false
        if (choice !in line.choices) return false
        val changed = readJournal { journal, removed ->
            if (line.draft) journal.discardDraft(uid)
            else !removed && journal.statusIf(uid, line.state, when (choice) {
                Choice.CONFIRM -> "confirm-requested"
                Choice.KEEP_PROVIDER -> "keep-provider@${line.revision}"
                Choice.APPLY_MINE -> "apply-mine@${line.revision}"
                Choice.DISCARD_DRAFT -> "discarded"
            })
        }
        if (changed && !line.draft && current()) ContentResolver.requestSync(account, CalendarContract.AUTHORITY,
            Bundle().apply { putBoolean(ContentResolver.SYNC_EXTRAS_MANUAL, true) })
        return changed
    }

    companion object {
        /** Linked calendars whose access ended. Their drafts stay readable here while no list shows them. */
        fun removed(context: Context, account: Account, generation: String): List<String> {
            fun current() = ExactAccountRouting.validate(account, generation, App.accountType, AccountManager.get(context)) != null
            check(current())
            val server = requireNotNull(AccountSettings(context, account).uri?.toHttpUrlOrNull()).toString()
            val cache = EtebaseLocalCache.getInstance(context, account.name)
            var uids = emptyList<String>()
            synchronized(cache) {
                check(cache.writeIfCurrent(::current) {
                    uids = ReplicaMembership(cache.replicaDirectory(server, generation)).use { it.removals() }
                })
            }
            return uids
        }
    }
}
