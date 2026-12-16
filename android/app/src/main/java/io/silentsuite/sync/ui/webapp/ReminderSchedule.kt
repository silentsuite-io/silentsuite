/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import java.time.LocalDateTime
import java.time.ZoneId
import java.util.UUID

/** Indexed by a collection/item digest and a stable alarm slot, scoped to one owner and type. */
internal data class ReminderEntry(
    val item: String, val id: String, val at: Long, val title: String,
    val wall: String = "", val offset: Long = 0,
) {
    fun inZone(zone: ZoneId): ReminderEntry = if (wall.isEmpty()) this else
        copy(at = Math.addExact(LocalDateTime.parse(wall).atZone(zone).toInstant().toEpochMilli(), offset))
}

internal data class ReminderSchedule(
    val modeRevision: Long,
    val token: String = UUID.randomUUID().toString(),
    val entries: List<ReminderEntry> = emptyList(),
    val consumed: List<String> = emptyList(),
    val truncated: Boolean = false,
) {
    // Re-publication may confirm an existing late alarm but must never discover a new overdue one.
    fun replace(rows: List<ReminderEntry>, item: String, now: Long, limited: Boolean): ReminderSchedule {
        require(rows.size <= MAX && rows.all { item.isEmpty() || it.item == item })
        require(rows.distinctBy { it.id }.size == rows.size)
        val old = entries.associateBy { it.id }
        val next = if (item.isEmpty()) rows else entries.filter { it.item != item } + rows
        val sorted = next.filter { it.id !in consumed && (it.at > now || old[it.id]?.at == it.at) }
            .sortedWith(order)
        return copy(token = UUID.randomUUID().toString(), entries = sorted.take(MAX),
            truncated = limited || sorted.size > MAX || (item.isNotEmpty() && truncated))
    }

    /** Persist the returned state before posting. Exact and fallback wakes compete for one claim. */
    fun claim(now: Long, zone: ZoneId): Pair<ReminderSchedule, List<ReminderEntry>> {
        val active = entries.map { it.inZone(zone) }.filter { it.at >= now - GRACE && it.id !in consumed }
            .sortedWith(order)
        val (due, future) = active.partition { it.at <= now }
        return copy(entries = future, consumed = (consumed + due.map { it.id }).takeLast(MAX * 4)) to due
    }

    companion object {
        const val MAX = 128
        const val GRACE = 60 * 60 * 1000L
        const val HORIZON = 14 * 24 * GRACE
        private val order = compareBy<ReminderEntry> { it.at }.thenBy { it.id }
    }
}
