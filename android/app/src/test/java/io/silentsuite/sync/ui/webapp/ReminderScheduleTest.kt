/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import com.google.gson.JsonParser
import java.io.File
import java.time.Instant
import java.time.ZoneId
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ReminderScheduleTest {
    private val zone = ZoneId.of("UTC")
    private val now = 1_800_000_000_000L
    private fun entry(id: String, delta: Long) = ReminderEntry(id, id, now + delta, "Example")

    @Test
    fun coreVectorsReplaceOrCancelPreviousSchedule() {
        val vectors = JsonParser.parseString(File("../../packages/core/fixtures/reminders.json").readText()).asJsonObject
        val start = Instant.parse(vectors["now"].asString).toEpochMilli()
        for (element in vectors["cases"].asJsonArray) {
            val vector = element.asJsonObject
            fun rows(key: String) = vector[key]?.asJsonArray?.map {
                val pair = it.asJsonArray
                ReminderEntry("item", pair[0].asString, Instant.parse(pair[1].asString).toEpochMilli(), "")
            }.orEmpty()
            val old = ReminderSchedule(1, entries = rows("previous"))
            val expected = rows("expected")
            val next = old.replace(expected, "", start, false)
            assertEquals(vector["name"].asString, expected.toSet(), next.entries.toSet())
            assertEquals(vector["cancel"]?.asJsonArray?.map { it.asString }.orEmpty(),
                old.entries.filter { it !in next.entries }.map { it.id })
        }
    }

    @Test
    fun inexactAndRebootClaimAllWithinInclusiveGraceOnce() {
        val entries = listOf(entry("late", -ReminderSchedule.GRACE - 1), entry("boundary", -ReminderSchedule.GRACE),
            entry("delayed", -3000), entry("due", 0), entry("early", 1000))
        val scheduled = ReminderSchedule(1, entries = entries)
        val (claimed, due) = scheduled.claim(now, zone)
        assertEquals(listOf("boundary", "delayed", "due"), due.map { it.id })
        assertEquals(listOf(entries.last()), claimed.entries)
        assertTrue(claimed.claim(now, zone).second.isEmpty())
        assertEquals(listOf(entries.last()), claimed.claim(now + 1000, zone).second)
        assertEquals(due, scheduled.replace(entries, "", now, false).claim(now, zone).second)
        assertTrue(ReminderSchedule(1).replace(entries, "", now, false).claim(now, zone).second.isEmpty())
    }

    @Test
    fun exactThenSafetyAndClockRollbackCannotRepeat() {
        val alarm = entry("a", 0)
        val (claimed, posted) = ReminderSchedule(1, entries = listOf(alarm)).claim(now, zone)
        assertEquals(listOf(alarm), posted)
        assertTrue(claimed.claim(now + 1, zone).second.isEmpty())
        assertTrue(claimed.replace(listOf(alarm), "", now - 1, false).claim(now, zone).second.isEmpty())
    }

    @Test
    fun partialReplacementPreservesSiblingAndSortsNearestFirst() {
        val rows = (1..128).map { entry("r$it", it.toLong()) }
        val schedule = ReminderSchedule(1, entries = rows)
        val next = schedule.replace(listOf(entry("first", 1)), "first", now, false)
        assertTrue(next.truncated)
        assertEquals(128, next.entries.size)
        assertEquals("first", next.entries.first().id)
        assertEquals(rows[126], next.entries.last())
        assertEquals(rows.drop(1), schedule.replace(emptyList(), "r1", now, false).entries)
    }

    @Test
    fun travelReanchorsPendingLocalDatesAndPreservesConsumedWallSlots() {
        val travel = JsonParser.parseString(File("../../packages/core/fixtures/reminders.json").readText())
            .asJsonObject["travel"].asJsonObject
        val from = ZoneId.of(travel["from"].asString)
        val to = ZoneId.of(travel["to"].asString)
        val rows = travel["slots"].asJsonArray.map {
            val slot = it.asJsonObject
            ReminderEntry("item", slot["wall"].asString, 0, "", slot["wall"].asString).inZone(from)
        }
        val (first, due) = ReminderSchedule(1, entries = rows).claim(rows.first().at, from)
        assertEquals(1, due.size)
        val rebuilt = first.claim(rows.first().at, to).first
        assertEquals(Instant.parse(travel["pendingAt"].asString).toEpochMilli(), rebuilt.entries.single().at)
        val republished = rebuilt.replace(rows.map { it.inZone(to) }, "", rows.first().at, false)
        assertEquals(rebuilt.entries, republished.entries)
    }
}
