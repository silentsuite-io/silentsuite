/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.externalcaldav

import android.content.ContentProviderOperation
import android.content.ContentValues
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.util.AtomicFile
import at.bitfire.ical4android.Event
import com.etebase.client.Collection
import com.etebase.client.CollectionManager
import com.etebase.client.ItemMetadata
import io.silentsuite.sync.clearPendingUploads
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import org.json.JSONObject
import java.io.File
import java.io.StringReader
import java.util.UUID

/** Device-only SDK collection key and ciphertext under the account's sign-out cleanup fence. */
internal class HostedDrafts(
    private val root: File,
    private val binding: UUID,
    private val manager: CollectionManager,
    private val replicaDirectory: File,
    private val cachedReplica: (String) -> Collection? = { null },
) {
    private val directory = File(root, binding.toString())

    private fun save(file: File, bytes: ByteArray) {
        val parent = requireNotNull(file.parentFile)
        check(parent.mkdirs() || parent.isDirectory)
        val atomic = AtomicFile(file)
        val out = atomic.startWrite()
        try {
            out.write(bytes)
            atomic.finishWrite(out)
        } catch (e: Exception) {
            atomic.failWrite(out)
            throw e
        }
    }

    private fun exists(file: File) = file.exists() || File(file.path + ".bak").exists()

    private val key by lazy {
        val file = File(directory, "key")
        val collection = if (exists(file)) manager.cacheLoad(AtomicFile(file).readFully()) else {
            manager.create("hosted-device-drafts", ItemMetadata(), "").also { save(file, manager.cacheSave(it)) }
        }
        manager.getItemManager(collection)
    }

    fun clearOtherBindings() {
        root.listFiles()?.filter { it != directory }?.forEach(::clearPendingUploads)
    }

    fun storedSources(): List<String> = directory.listFiles().orEmpty().filter { it.isDirectory }.map { it.name }

    fun clear(source: String) = clearPendingUploads(File(directory, source))

    private fun files(source: String) = File(directory, source).listFiles().orEmpty().mapNotNull {
        val name = it.name.removeSuffix(".bak")
        if (name.toLongOrNull() == null) null else File(it.parentFile, name)
    }.distinct()

    private fun remove(file: File) {
        AtomicFile(file).delete()
        check(!exists(file))
    }

    fun hasDrafts(source: String) = files(source).isNotEmpty()

    private fun draftFile(calendar: LocalCalendar, source: String, row: LocalEvent): File {
        require(calendar.name == "hosted:$binding:$source")
        val key = row.hostedRecoveryId?.removePrefix("restored:")?.toLongOrNull() ?: requireNotNull(row.id)
        return File(File(directory, source), key.toString())
    }

    fun capture(calendar: LocalCalendar, source: String, row: LocalEvent, stamp: String?): List<Long> {
        val id = requireNotNull(row.id)
        val file = draftFile(calendar, source, row)
        val current = calendar.findById(id)
        val origin = current.linkedOrigin
        check(origin?.startsWith("linked-v1:") != true || origin == "linked-v1:${calendar.name}")
        val deleted = calendar.queryEvents("(${Events._ID}=? OR ${Events.ORIGINAL_ID}=?) AND ${Events.DELETED}!=0",
            arrayOf(id.toString(), id.toString())).mapNotNull { it.id }.sorted()
        if (current.event?.uid.isNullOrBlank()) current.event?.uid = "local-$id"
        val data = JSONObject().put("binding", binding.toString()).put("source", source).put("row", file.name)
            .put("ics", current.content).put("stamp", stamp).put("occurrence", current.hostedOccurrence)
            .put("target", current.fileName ?: current.hostedDraftTarget).put("version", current.eTag)
            .put("held", current.hostedBase?.takeIf { it.startsWith("held:") }).put("intent", current.hostedProposal)
            .put("deviceRow", current.fileName == null).put("deleted", id in deleted).put("deletedExceptions", org.json.JSONArray(deleted.filter { it != id }))
            .put("fingerprint", HostedEdits.fingerprint(calendar, current))
        save(file, key.cacheSaveWithContent(key.create(ItemMetadata(), data.toString())))
        return deleted
    }

    private fun finishPublication(calendar: LocalCalendar, source: String) {
        val uri = calendar.calendarSyncURI()
        val marker = requireNotNull(calendar.provider.query(uri, arrayOf(Calendars.CAL_SYNC7), null, null, null)).use {
            check(it.moveToFirst())
            it.getString(0)
        } ?: return
        val id = marker.removePrefix("restored:").toLong()
        val restored = calendar.queryEvents("${Events.SYNC_DATA6}=?", arrayOf(marker)).singleOrNull()
        if (restored?.hostedBase?.startsWith("held:") == true && !calendar.hasPendingUpload(requireNotNull(restored.id))) {
            // CalendarProvider can normalize the restored ICS. Compare a future edit to
            // the actual device rendering before admitting any fresh create operation.
            val reason = requireNotNull(restored.hostedBase).substringBeforeLast(':')
            calendar.provider.update(calendar.eventsSyncURI(), ContentValues().apply {
                put(Events.SYNC_DATA4, "$reason:${HostedEdits.fingerprint(calendar, restored)}")
            }, "${Events._ID}=? AND ${Events.CALENDAR_ID}=? AND ${Events.DIRTY}=0",
                arrayOf(restored.id.toString(), calendar.id.toString()))
        }
        remove(File(File(directory, source), id.toString()))
        calendar.update(ContentValues().apply { putNull(Calendars.CAL_SYNC7) })
    }

    private fun saveMoved(origin: String, snapshot: HostedMovedRows.Snapshot, retained: Set<String>) {
        if (origin.startsWith("hosted:")) {
            val source = origin.removePrefix("hosted:$binding:")
            // Only a source listed for this exact account binding can recover its content.
            if (source !in retained) return
            val file = File(File(directory, source), snapshot.row.toString())
            val data = JSONObject().put("binding", binding.toString()).put("source", source).put("row", file.name)
                .put("ics", snapshot.ics).put("target", snapshot.target).put("occurrence", snapshot.occurrence)
                .put("unchangedMove", snapshot.unchanged).put("movedRow", snapshot.row)
                .put("intent", snapshot.intent).put("held", "held:check provider:")
                .put("deviceRow", snapshot.deviceRow)
                .put("deleted", snapshot.row in snapshot.deleted)
                .put("deletedExceptions", org.json.JSONArray(snapshot.deleted.filter { it != snapshot.row }))
                .put("fingerprint", HostedEdits.fingerprint(snapshot.ics, snapshot.deleted))
            save(file, key.cacheSaveWithContent(key.create(ItemMetadata(), data.toString())))
        } else {
            // Replica proposals use the replica's collection key and its existing
            // discardable drafts. The hosted calendar has no right to publish them.
            require(origin.matches(Regex("[A-Za-z0-9_-]+")))
            ReplicaMembership(replicaDirectory).use { membership ->
                val collection = requireNotNull(membership.archiveCollection(manager, origin) ?: cachedReplica(origin))
                check(collection.collectionType == ExternalCalDavWire.COLLECTION_TYPE)
                val localKey = collection.uid != origin
                check(!localKey || membership.removed(origin))
                ReplicaJournal(File(replicaDirectory, "$origin.db"), manager.getItemManager(collection), localKey).use { journal ->
                    val deletions = if (snapshot.row in snapshot.deleted) "master" else snapshot.deleted.joinToString(",")
                    journal.holdMoved(snapshot.row, snapshot.target, snapshot.ics, deletions)
                }
            }
        }
    }

    // CAL_SYNC6 survives a process exit between the encrypted save and the guarded provider delete.
    fun withdraw(calendar: LocalCalendar, source: String, stamp: String?, status: String, retained: Set<String>) {
        calendar.update(ContentValues().apply {
            put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_READ)
            put(Calendars.CALENDAR_DISPLAY_NAME, "CalDAV ($status)")
            put(Calendars.CAL_SYNC6, "suspending")
        })
        HostedMovedRows(calendar).retire { origin, snapshot -> saveMoved(origin, snapshot, retained) }
        finishPublication(calendar, source)
        // The atomic delete also checks the row's calendar and pending changes.
        for (row in calendar.linkedMasters()) {
            val id = requireNotNull(row.id)
            val file = draftFile(calendar, source, row)
            if (exists(file) || row.fileName == null || row.hostedProposal != null || calendar.hasPendingUpload(id)) {
                capture(calendar, source, row, stamp)
                calendar.claimLinkedChanges(id, requireNotNull(calendar.name))
                val deleted = capture(calendar, source, row, stamp)
                calendar.replaceLinkedIfClean(row, null, allowDeleted = true, retiredSource = calendar.name, retiredDeleted = deleted)
            } else calendar.replaceLinkedIfClean(row, null, retiredSource = calendar.name)
        }
        // Force a complete snapshot before restoring any device proposal, even at the same revision.
        calendar.provider.applyBatch(arrayListOf(
            ContentProviderOperation.newAssertQuery(calendar.eventsSyncURI()).withExpectedCount(0)
                .withSelection("${Events.CALENDAR_ID}=?", arrayOf(calendar.id.toString())).build(),
            ContentProviderOperation.newUpdate(calendar.calendarSyncURI())
                .withValue(Calendars.CAL_SYNC1, stamp?.substringBefore(':').orEmpty() + ":suspended")
                .withValue(Calendars.CAL_SYNC6, "suspended").build()
        ))
    }

    private fun read(file: File, source: String): JSONObject {
        val data = JSONObject(key.cacheLoad(AtomicFile(file).readFully()).contentString)
        require(data.getString("binding") == binding.toString() && data.getString("source") == source &&
            data.getString("row") == file.name)
        return data
    }

    private fun intent(data: JSONObject) = data.optString("intent").takeIf { it.startsWith("{") }?.let(::JSONObject)

    // Status spans epochs. Fetch the receipt first, then require a complete snapshot
    // under the currently listed epoch before publishing provider or draft content.
    fun receipts(source: HostedSource, api: HostedDavApi): Map<String, JSONObject?> = buildMap {
        for (file in files(source.id)) {
            val opId = intent(read(file, source.id))?.hostedId("opId") ?: continue
            val receipt = try {
                api.post("${source.path}/operation-status", JSONObject().put("opId", opId))
            } catch (failure: HostedDavFailure) {
                if (failure.code != 404) throw failure
                null
            }
            if (receipt != null) require(receipt.hostedId("opId") == opId)
            put(opId, receipt)
        }
    }

    /** Called only after validating a complete, fresh, authorized snapshot. Never submits a proposal. */
    fun restore(calendar: LocalCalendar, source: HostedSource, snapshot: Map<String, HostedResource>, receipts: Map<String, JSONObject?>,
                write: (() -> Unit) -> Unit): String? {
        var status: String? = null
        require(calendar.name == "hosted:$binding:${source.id}")
        write { finishPublication(calendar, source.id) }
        for (file in files(source.id)) {
            val data = read(file, source.id)
            val marker = "restored:" + file.name
            val target = data.optString("target").takeIf { it.isNotEmpty() }
            // A linked proposal includes fields from the provider. Keep it private unless
            // this resource is still readable. Never turn a recovered update into a create.
            if (target != null && snapshot[target]?.rights?.contains("read") != true) {
                write { remove(file) }
                continue
            }
            if (data.has("movedRow")) {
                // Capture and CalendarProvider deletion are separate commits. A retry
                // can still replace the encrypted copy while the moved row exists.
                val present = requireNotNull(calendar.provider.query(calendar.eventsSyncURI(), arrayOf(Events._ID),
                    "${Events._ID}=?", arrayOf(data.getLong("movedRow").toString()), null)).use { it.moveToFirst() }
                if (present) continue
                if (data.optBoolean("unchangedMove")) {
                    write { remove(file) }
                    continue
                }
                if (target == null && data.has("occurrence")) {
                    status = "check provider"
                    continue
                }
            }
            val intent = intent(data)
            var reason = data.optString("held").takeIf { it.startsWith("held:") }
                ?.removePrefix("held:")?.substringBefore(':') ?: "conflict"
            if (intent != null) {
                val receipt = receipts.getValue(intent.hostedId("opId"))
                when (receipt?.getString("phase")) {
                    "queued", "dispatched" -> {
                        status = "pending"
                        continue
                    }
                    "applied" -> {
                        val result = receipt.getJSONObject("result")
                        val resource = result.hostedId("resourceId")
                        require(target == null || target == resource)
                        val matches = if (result.optBoolean("removed")) resource !in snapshot
                            else snapshot[resource]?.version == result.hostedId("version")
                        if (matches && intent.getString("digest") == data.getString("fingerprint")) {
                            write { remove(file) }
                            continue
                        }
                        reason = "check provider"
                    }
                    "unknown" -> {
                        status = "check provider"
                        continue
                    }
                    null -> if (intent.getLong("epoch") == source.epoch && !intent.optBoolean("refused")) reason = "check provider"
                    "denied", "conflict", "unsupported" -> Unit
                    else -> error("Invalid operation phase")
                }
            }
            if (data.getBoolean("deviceRow") && data.getBoolean("deleted")) {
                // Receipt reconciliation above still runs for an already submitted create.
                write { remove(file) }
                continue
            }
            if (target != null && reason != "check provider") {
                reason = if (data.getBoolean("deleted") || data.getJSONArray("deletedExceptions").length() > 0)
                    "deletion held" else "update held"
            }
            val event = Event.eventsFromReader(StringReader(data.getString("ics"))).single()
            write {
                LocalEvent(calendar, event, null, null).addHostedDraft(marker, target, reason, data.getString("fingerprint"),
                    data.optString("occurrence").takeIf { it.isNotEmpty() })
                finishPublication(calendar, source.id)
            }
            status = "$reason, saved on device"
        }
        return status
    }
}
