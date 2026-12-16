/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.externalcaldav

import android.content.ContentProviderOperation
import android.provider.CalendarContract.Events
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent

/** Archive under the marker's original grant before retiring the destination's system rows. */
internal class HostedMovedRows(private val calendar: LocalCalendar) {
    private val events = calendar.eventsSyncURI()
    private val marker = LocalEvent.COLUMN_LINKED_ORIGIN
    private val own = "linked-v1:${calendar.name}"

    private data class Component(val id: Long, val parent: Long?, val origin: String?, val resource: String?,
                                 val parentResource: String?, val deleted: Boolean)

    data class Snapshot(val row: Long, val target: String?, val ics: String, val occurrence: String?,
                        val deleted: List<Long>, val intent: String?, val unchanged: Boolean, val deviceRow: Boolean)

    private fun components(selection: String, args: Array<String>): List<Component> {
        val columns = arrayOf(Events._ID, Events.ORIGINAL_ID, marker, Events._SYNC_ID, Events.ORIGINAL_SYNC_ID, Events.DELETED)
        return requireNotNull(calendar.provider.query(events, columns, "${Events.CALENDAR_ID}=? AND ($selection)",
            arrayOf(calendar.id.toString()) + args, Events._ID)).use { cursor ->
            buildList {
                while (cursor.moveToNext()) add(Component(cursor.getLong(0), if (cursor.isNull(1)) null else cursor.getLong(1),
                    cursor.getString(2), cursor.getString(3), cursor.getString(4), cursor.getInt(5) != 0))
            }
        }
    }

    private fun Component.link() = origin?.takeIf { it.startsWith("linked-v1:") }

    fun retire(save: (String, Snapshot) -> Unit) {
        val rows = components("1=1", emptyArray()).associateBy { it.id }
        // An override can have moved without its parent, or carry a different origin.
        for (row in rows.values) {
            val parent = row.parent ?: continue
            val link = row.link() ?: continue
            val parentLink = rows[parent]?.link()
            if (link != parentLink && (link != own || parentLink != null))
                retire(row, link, save)
        }
        for (row in rows.values) {
            val link = row.link() ?: continue
            if (row.parent == null && link != own) retire(row, link, save)
        }
    }

    private fun retire(root: Component, link: String, save: (String, Snapshot) -> Unit) {
        val selection = if (root.parent == null) "${Events._ID}=? OR ${Events.ORIGINAL_ID}=?" else "${Events._ID}=?"
        val id = root.id.toString()
        val args = if (root.parent == null) arrayOf(id, id) else arrayOf(id)
        val scoped = "${Events.CALENDAR_ID}=? AND ($selection)"
        val scopedArgs = arrayOf(calendar.id.toString()) + args
        val originName = link.removePrefix("linked-v1:")

        fun archive(): List<Component> {
            val parts = components(selection, args)
            val master = parts.single { it.id == root.id }
            check(master.parent == root.parent && master.link() == link)
            val row = calendar.findById(root.id)
            val event = row.archiveComponent()
            if (event.uid.isNullOrBlank()) event.uid = "device-$id"
            for (child in parts.filter { it.id != root.id }) {
                check(child.parent == root.id && (child.link() == null || child.link() == link))
                event.exceptions.add(calendar.findById(child.id).archiveComponent())
            }
            // A lone override is displayed as an independent held appointment when the
            // original resource is readable. Its original recurrence identifier stays in the archive.
            val occurrence = event.recurrenceId?.toString() ?: row.hostedOccurrence
            if (root.parent != null) {
                check(occurrence != null)
                if (originName.startsWith("hosted:")) event.recurrenceId = null
            }
            val ics = row.content
            check(ics.lineSequence().count { it.equals("BEGIN:VEVENT", ignoreCase = true) } == parts.size)
            val deleted = parts.filter { it.deleted }.map { it.id }
            val target = if (root.parent == null) row.fileName ?: row.hostedDraftTarget else
                master.parentResource ?: requireNotNull(calendar.provider.query(events, arrayOf(Events._SYNC_ID),
                    "${Events._ID}=? AND $marker=?", arrayOf(root.parent.toString(), link), null)).use {
                    if (it.moveToFirst()) it.getString(0) else null
                }
            val base = row.hostedBase
            val unchanged = target != null && root.parent == null && deleted.isEmpty() && row.hostedProposal == null &&
                base != null && !base.startsWith("held:") && ReplicaChanges.sameDeviceSnapshot(base, ics)
            check(parts == components(selection, args))
            save(originName, Snapshot(root.id, target, ics, occurrence, deleted, row.hostedProposal, unchanged,
                root.parent == null && row.fileName == null))
            return parts
        }

        fun guardedWrite(parts: List<Component>, delete: Boolean) {
            val batch = arrayListOf(ContentProviderOperation.newAssertQuery(events)
                .withSelection(scoped, scopedArgs).withExpectedCount(parts.size).build())
            for (part in parts) {
                val proof = ContentProviderOperation.newAssertQuery(events).withExpectedCount(1)
                    .withSelection("${Events._ID}=? AND ${Events.CALENDAR_ID}=?", arrayOf(part.id.toString(), calendar.id.toString()))
                    .withValue(marker, part.origin).withValue(Events.ORIGINAL_ID, part.parent)
                    .withValue(Events._SYNC_ID, part.resource).withValue(Events.ORIGINAL_SYNC_ID, part.parentResource)
                    .withValue(Events.DELETED, if (part.deleted) 1 else 0)
                if (delete) proof.withValue(Events.DIRTY, 0)
                batch.add(proof.build())
            }
            val change = if (delete) ContentProviderOperation.newDelete(events)
                else ContentProviderOperation.newUpdate(events).withValue(Events.DIRTY, 0)
            batch.add(change.withSelection(scoped, scopedArgs).build())
            calendar.provider.applyBatch(batch)
        }
        guardedWrite(archive(), delete = false)
        guardedWrite(archive(), delete = true)
    }
}
