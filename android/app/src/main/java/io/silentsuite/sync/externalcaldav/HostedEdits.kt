/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.externalcaldav

import android.content.ContentValues
import android.provider.CalendarContract.Events
import at.bitfire.ical4android.Event
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.syncadapter.SyncRunGuard
import org.json.JSONObject
import java.io.StringReader
import java.security.MessageDigest
import java.util.UUID

private const val HOLDING_CREATE = "holding-create-v1"

/** SYNC_DATA4 stores the device rendering of a provider row or the fingerprint of a held create.
 * SYNC_DATA5 keeps one operation ID across crashes, timeouts and later device edits. */
internal class HostedEdits(
    private val calendar: LocalCalendar,
    private val source: HostedSource,
    private val api: HostedDavApi,
    private val guard: SyncRunGuard,
    private val cache: EtebaseLocalCache,
) {
    private fun update(id: Long, values: ContentValues) {
        check(calendar.provider.update(calendar.eventsSyncURI(), values,
            "${Events._ID}=? AND ${Events.CALENDAR_ID}=?", arrayOf(id.toString(), calendar.id.toString())) == 1)
    }

    fun rememberProjection(resource: String) {
        val row = calendar.findByFilename(resource) ?: return
        val id = requireNotNull(row.id)
        val projection = row.content
        if (projection.toByteArray().size <= 64 * 1024 && !calendar.hasPendingUpload(id))
            update(id, ContentValues().apply { put(Events.SYNC_DATA4, projection) })
    }

    private fun deleted(id: Long) =
        calendar.queryEvents("${Events._ID}=? AND ${Events.DELETED}!=0", arrayOf(id.toString())).isNotEmpty()

    companion object {
        fun fingerprint(calendar: LocalCalendar, row: LocalEvent): String {
            val id = requireNotNull(row.id)
            val deleted = calendar.queryEvents(
                "(${Events._ID}=? OR ${Events.ORIGINAL_ID}=?) AND ${Events.DELETED}!=0",
                arrayOf(id.toString(), id.toString())).mapNotNull { it.id }.sorted()
            return fingerprint(row.content, deleted)
        }

        fun fingerprint(content: String, deleted: List<Long>): String {
            val snapshot = deleted.joinToString(",") + "\n" + ReplicaChanges.stableSnapshot(content).joinToString("\n")
            return MessageDigest.getInstance("SHA-256").digest(snapshot.toByteArray()).joinToString("") { "%02x".format(it) }
        }
    }

    private fun fingerprint(row: LocalEvent) = fingerprint(calendar, row)

    // A create has no provider projection in SYNC_DATA4. Keep its local
    // fingerprint there so unchanged device-only data cannot become a new operation.
    private fun holdCreate(row: LocalEvent, digest: String, reason: String): String {
        val id = requireNotNull(row.id)
        guard.write(cache) {
            // Keep a resumable marker until both the provider dirty bits and
            // the content fingerprint agree. A process death can split these writes.
            update(id, ContentValues().apply {
                put(Events.SYNC_DATA4, "held:$reason:$digest")
                put(Events.SYNC_DATA5, HOLDING_CREATE)
                put(LocalEvent.COLUMN_LINKED_ORIGIN, "linked-v1:" + calendar.name)
            })
            if (fingerprint(calendar.findById(id)) == digest)
                calendar.claimLinkedChanges(id)
            val changed = fingerprint(calendar.findById(id)) != digest
            update(id, ContentValues().apply {
                if (changed) put(Events.DIRTY, 1)
                putNull(Events.SYNC_DATA5)
            })
        }
        return "$reason, saved on device"
    }

    fun reconcile(row: LocalEvent, snapshot: Map<String, HostedResource>, reserved: MutableSet<String>,
                  previousGrant: Boolean): String? {
        if (source.stale) return "stale"
        val id = requireNotNull(row.id)
        if (row.fileName == null && !deleted(id) && row.event?.uid.isNullOrBlank()) {
            val uid = UUID.randomUUID().toString()
            guard.write(cache) {
                check(calendar.provider.update(calendar.eventsSyncURI(), ContentValues().apply { put(Events.UID_2445, uid) },
                    "${Events._ID}=? AND ${Events.CALENDAR_ID}=? AND (${Events.UID_2445} IS NULL OR ${Events.UID_2445}='')",
                    arrayOf(id.toString(), calendar.id.toString())) == 1)
            }
            row.event?.uid = uid
        }
        if (row.hostedProposal == HOLDING_CREATE) {
            val held = requireNotNull(row.hostedBase).removePrefix("held:")
            return holdCreate(row, held.substringAfterLast(':'), held.substringBefore(':'))
        }
        val pending = row.hostedProposal?.let { JSONObject(it) }
        val opId = pending?.hostedId("opId") ?: UUID.randomUUID().toString()
        val observed = fingerprint(row)
        val digest = pending?.getString("digest") ?: observed
        fun retire(status: String = "conflict", baseline: String = observed) =
            if (row.fileName == null && !deleted(id)) holdCreate(row, baseline, status)
            else restore(row, row.fileName, observed, snapshot, reserved, status)
        val held = row.hostedBase?.takeIf { row.fileName == null && it.startsWith("held:") }
        if (held != null && pending == null) {
            if (deleted(id)) return restore(row, null, observed, snapshot, reserved, null)
            val reason = held.removePrefix("held:").substringBefore(':')
            if (row.hostedDraftTarget != null || reason == "check provider" || held.substringAfterLast(':') == observed)
                return holdCreate(row, observed, reason)
        }
        if (pending != null) {
            val receipt = try {
                api.post("${source.path}/operation-status", JSONObject().put("opId", opId))
            } catch (failure: HostedDavFailure) {
                if (failure.code != 404) throw failure
                null
            }
            if (receipt != null) return finish(row, receipt, opId, digest, observed, snapshot, reserved, previousGrant)
            if (pending.optBoolean("refused"))
                return retire(baseline = if (previousGrant) observed else digest)
            // With a missing receipt, a newer epoch fences any late submission.
            // In the same epoch a timed-out create could still arrive after the lookup.
            if (pending.getLong("epoch") != source.epoch) return retire()
            if (observed != digest) return retire(if (row.fileName == null) "check provider" else "conflict")
        }
        if (previousGrant) return retire()
        val remote = row.fileName?.let { snapshot[it] }
        if (row.fileName != null && (remote == null || remote.version != row.eTag)) return retire()
        val action = when {
            deleted(id) -> "delete"
            row.fileName == null -> "create"
            else -> "update"
        }
        if (action !in source.rights || (remote != null && action !in remote.rights)) return retire("read only")
        if (calendar.queryEvents("${Events.ORIGINAL_ID}=? AND ${Events.DELETED}!=0", arrayOf(id.toString())).isNotEmpty())
            return retire("unsupported")
        val proposal = try {
            proposal(row, opId, action, remote)
        } catch (_: IllegalArgumentException) {
            return retire("unsupported")
        }
        val intent = pending ?: JSONObject().put("opId", opId).put("epoch", source.epoch).put("digest", digest)
        if (pending == null) guard.write(cache) {
            update(id, ContentValues().apply {
                put(Events.SYNC_DATA5, intent.toString())
                if (held != null) putNull(Events.SYNC_DATA4)
                put(LocalEvent.COLUMN_LINKED_ORIGIN, "linked-v1:" + calendar.name)
            })
        }
        if (fingerprint(calendar.findById(id)) != digest) {
            if (pending == null && action == "create") return holdCreate(row, digest, "conflict")
            return "conflict"
        }
        val receipt = try {
            api.post("${source.path}/operations", proposal)
        } catch (failure: HostedDavFailure) {
            if (failure.code !in setOf(400, 403, 404, 409, 413)) throw failure
            // A refusal can race a poll becoming stale. Keep the proposal until
            // we have a fresh snapshot, but never submit the refused ID again.
            guard.write(cache) {
                update(id, ContentValues().apply { put(Events.SYNC_DATA5, intent.put("refused", true).toString()) })
            }
            val listing = api.post("sources", JSONObject())
            val sources = listing.getJSONArray("sources")
            val current = (0 until sources.length()).map { sources.getJSONObject(it) }
                .singleOrNull { it.hostedId("sourceId") == source.id }
            if (!listing.getBoolean("enabled") || current == null || current.getString("state") != "active" ||
                current.getBoolean("stale") || current.getLong("epoch") != source.epoch ||
                current.getLong("revision") != source.revision || "read" !in current.rights()) return "stale"
            return retire(baseline = digest)
        }
        return finish(row, receipt, opId, digest, observed, snapshot, reserved, previousGrant)
    }

    private fun finish(row: LocalEvent, receipt: JSONObject, opId: String, digest: String, observed: String,
                       snapshot: Map<String, HostedResource>, reserved: MutableSet<String>, previousGrant: Boolean): String? {
        require(receipt.hostedId("opId") == opId)
        val result = when (receipt.getString("phase")) {
            "queued", "dispatched" -> return "pending"
            "applied" -> receipt.getJSONObject("result")
            "conflict", "denied", "unsupported", "unknown" -> null
            else -> error("Invalid operation phase")
        }
        if (result == null && row.fileName == null && !deleted(requireNotNull(row.id))) {
            val unknown = receipt.getString("phase") == "unknown"
            return holdCreate(row, if (unknown || previousGrant) observed else digest,
                if (unknown) "check provider" else "conflict")
        }
        val target = result?.hostedId("resourceId") ?: row.fileName
        require(row.fileName == null || row.fileName == target)
        if (result != null) {
            val removed = result.optBoolean("removed", false)
            val item = target?.let { snapshot[it] }
            val matches = if (removed) item == null else item?.version == result.hostedId("version")
            if (row.fileName == null && !deleted(requireNotNull(row.id)) &&
                ((matches && digest != observed) || (previousGrant && !matches)))
                return holdCreate(row, observed, "check provider")
            if (digest != observed || !matches) {
                if (target != null) reserved.add(target)
                return "conflict"
            }
        }
        return restore(row, target, observed, snapshot, reserved, if (result == null) "conflict" else null)
    }

    // Retire both local rejections and finished operations using a complete
    // snapshot. An edit during the request must survive for the next sync.
    private fun restore(row: LocalEvent, target: String?, observed: String, snapshot: Map<String, HostedResource>,
                        reserved: MutableSet<String>, outcome: String?): String? {
        if (target != null) reserved.add(target)
        val item = target?.let { snapshot[it] }
        val replacement = item?.let {
            LocalEvent(calendar, Event.eventsFromReader(StringReader(it.ics)).single(), target, it.version)
        }
        val id = requireNotNull(row.id)
        var status: String? = "conflict"
        guard.write(cache) {
            if (fingerprint(calendar.findById(id)) != observed) return@write
            calendar.claimLinkedChanges(id)
            if (fingerprint(calendar.findById(id)) != observed) {
                update(id, ContentValues().apply { put(Events.DIRTY, 1) })
                return@write
            }
            calendar.replaceLinkedIfClean(row, replacement, allowDeleted = true)
            if (target != null && item != null && "update" in item.rights) rememberProjection(target)
            status = outcome
        }
        return status
    }

    private fun proposal(row: LocalEvent, opId: String, action: String, remote: HostedResource?): JSONObject {
        val body = JSONObject().put("epoch", source.epoch).put("opId", opId).put("action", action)
        if (action == "create") {
            val event = requireNotNull(row.event)
            require(event.rRules.isEmpty() && event.rDates.isEmpty() && event.exceptions.isEmpty())
            listOfNotNull<net.fortuna.ical4j.model.property.DateProperty>(event.dtStart, event.dtEnd).forEach {
                if (it.date is net.fortuna.ical4j.model.DateTime && it.timeZone != null) it.isUtc = true
            }
        }
        val device = row.content
        require(!ReplicaChanges.scheduling(device))
        if (action == "create") {
            val part = requireNotNull(ReplicaChanges.parts(device).singleOrNull())
            // Never flatten a series, time-zone definition or alarm into a plain event.
            require(part.other.all { it.startsWith("SEQUENCE:") || it == "STATUS:CONFIRMED" })
            require(part.values.keys.containsAll(listOf("SUMMARY", "DTSTART", "DTEND")))
            require(listOf("DTSTART", "DTEND").all {
                ((part.values[it] as? Map<*, *>)?.get("form") as? String) in setOf("date", "utc", "floating")
            })
            return body.put("fields", JSONObject(part.values))
        }
        require(remote != null && !ReplicaChanges.scheduling(remote.ics))
        body.put("resourceId", row.fileName).put("baseVersion", remote.version)
        if (action == "delete") return body.put("scope", "series")
        val edit = requireNotNull(ReplicaChanges.edit(remote.ics, requireNotNull(row.hostedBase), device))
        return body.put("componentKey", JSONObject(edit.component.key))
            .put("changes", org.json.JSONArray(edit.changes))
    }
}
