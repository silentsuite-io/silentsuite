/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.importlocal

import kotlinx.coroutines.runBlocking
import net.fortuna.ical4j.model.property.Status
import org.junit.Assert.*
import org.junit.Test
import java.io.IOException
import java.time.Instant
import java.util.concurrent.CancellationException

class GuideTasksTest {
    private fun parse(text: String) = readGuideTasks(text.reader()) {
        DeviceImport.fileUid("account", "list", "tasks", it)
    }

    @Test fun quotedTodoistFieldsPreserveLineBreaksCommasAndQuotes() {
        for (eol in listOf("\n", "\r\n")) {
            val tasks = parse(listOf(
                "\uFEFFTYPE,CONTENT,DESCRIPTION,PRIORITY,INDENT,AUTHOR,RESPONSIBLE,DATE,DATE_LANG,TIMEZONE,DURATION,DURATION_UNIT",
                "task,\"Buy eggs,${eol}milk\",\"Say \"\"hi\"\"${eol}next\",2,1,me,,Oct 15 2025,,,,",
                "section,Section name,,,,,,,,,,",
                "completed,Later task,\"After, with comma\",1,2,me,,Oct 16 2025,,,,"
            ).joinToString(eol, postfix = eol))
            assertEquals(2, tasks.size)
            assertEquals("Buy eggs,${eol}milk", tasks[0].summary)
            assertEquals("Say \"hi\"${eol}next", tasks[0].description)
            assertEquals("After, with comma", tasks[1].description)
            assertEquals(listOf(5, 1), tasks.map { it.priority })
            assertEquals(listOf(Status.VTODO_NEEDS_ACTION, Status.VTODO_COMPLETED), tasks.map { it.status })
            assertEquals(listOf("20251015", "20251016"), tasks.map { it.due?.value })
        }
    }

    @Test fun commentsFollowTheirTaskAndStopAtSectionAndMetadataRows() {
        val tasks = parse("""
            TYPE,CONTENT,DESCRIPTION,DATE
            note,Orphan,,
            task,Inspect boiler,Annual service,every january 31
            note,"Bring the key, call Pat first",,
            note,Second comment,,
            section,Maintenance,,
            note,Section comment,,
            task,Order filters,,Dec 5
            meta,view_style=board,,
            note,Project comment,,
            completed,Check meter,,every other 5
            note,Done,,
        """.trimIndent())
        assertEquals(listOf("Inspect boiler", "Order filters", "Check meter"), tasks.map { it.summary })
        assertEquals("Annual service\n\nBring the key, call Pat first\n\nSecond comment", tasks[0].description)
        assertEquals("", tasks[1].description)
        assertEquals("Done", tasks[2].description)
        tasks.forEach { assertNull(it.due) }
    }

    @Test fun retryIdsIncludeCommentsBeforeCountingEqualTasks() {
        val csv = "TYPE,CONTENT\ntask,Milk\nnote,First\ntask,Milk\nnote,Second\ntask,Milk\nnote,First"
        val ids = parse(csv).map { it.uid }
        assertEquals(3, ids.distinct().size)
        assertEquals(ids, parse(csv.replace("\n", "\r\n")).map { it.uid })
        assertEquals(ids[1], parse("TYPE,CONTENT\ntask,Milk\nnote,Second").single().uid)
        assertEquals(ids[0], parse("TYPE,CONTENT,DESCRIPTION\ntask,Milk,First").single().uid)
    }

    @Test fun onlyKnownZonesAnchorTimedTasks() {
        val tasks = parse("""
            TYPE,CONTENT,DATE,TIMEZONE,PRIORITY
            task,Zoned,2026-12-05 14:30,Europe/Berlin,3
            task,Floating,Dec 5 2026 14:30,Not/AZone,4
            task,Day,2026-12-05,Europe/Berlin,
            task,Fallback,12/05/2026,,
            task,Repeat,every day,,
            task,ISO,2026-12-05T14:30:15,,
        """.trimIndent())
        assertEquals(listOf("20261205T143000", "20261205T143000", "20261205", "20261205", null, "20261205T143000"),
            tasks.map { it.due?.value })
        assertEquals("Europe/Berlin", tasks[0].due?.timeZone?.id)
        assertEquals(Instant.parse("2026-12-05T13:30:00Z").toEpochMilli(), tasks[0].due!!.date.time)
        assertNull(tasks[1].due?.timeZone)
        assertFalse(tasks[1].due!!.isUtc)
        assertNull(tasks[2].due?.timeZone)
        assertEquals(9, tasks[0].priority)
        assertEquals(0, tasks[1].priority)
    }

    @Test fun retrySkipsOnlyTheWrittenSibling() = runBlocking {
        val text = "TYPE,CONTENT,AUTHOR\ntask,Milk,A\ntask,Milk,B\ntask,Milk,B"
        val ids = parse(text).map { requireNotNull(it.uid) }
        assertEquals(3, ids.distinct().size)
        val retry = parse(text.replace("Milk,A", "Milk,B").replace("\n", "\r\n"))
            .map { requireNotNull(it.uid) }
        assertEquals(ids, retry)
        val written = listOf(ImportTarget(String::class.java, 1))
        fun lookup(uid: String) = if (uid == ids.first()) written else emptyList()
        val plan = ImportDuplicates.inspect(retry, ::lookup) { DuplicateChoice.SKIP }
        assertEquals(ids.drop(1), retry.mapNotNull { plan.writeUid(it, lookup(it)) })
    }

    @Test fun cancellationDuringImportPropagates() {
        var calls = 0
        assertThrows(CancellationException::class.java) {
            readGuideTasks("TYPE,CONTENT\ntask,Milk\ntask,Bread".reader()) {
                if (++calls == 2) throw CancellationException()
                "first"
            }
        }
    }

    @Test fun unrelatedAndMalformedFilesFailBeforeReturningPartialResults() {
        for (text in listOf(
            "", "CONTENT\nMilk", "TYPE,CONTENT\nother,Milk", "TYPE,CONTENT,CONTENT\ntask,a,b",
            "TYPE,CONTENT\ntask,Milk\ntask,\"open", "TYPE,CONTENT\ntask,\"close\"extra",
            "TYPE,CONTENT\ntask,mi\"lk", "TYPE,CONTENT\ntask", "TYPE,CONTENT\ntask,a,b",
            "TYPE,CONTENT\ntask,a\u0000b", "TYPE,CONTENT\ntask,",
            "TYPE,CONTENT" + (1..255).joinToString("") { ",x$it" }
        )) {
            assertThrows(IOException::class.java) { parse(text) }
        }
    }

    @Test fun bomPrefixedCalendarKeepsExistingUidAndUsesFallbackForMissingUid() {
        val calendar = "\uFEFFBEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n" +
            "BEGIN:VTODO\r\nUID:existing\r\nDTSTAMP:20300101T000000Z\r\nEND:VTODO\r\n" +
            "BEGIN:VTODO\r\nDTSTAMP:20300101T000000Z\r\nSUMMARY:Milk\r\nEND:VTODO\r\nEND:VCALENDAR\r\n"
        assertEquals(listOf("existing", "fallback"),
            readGuideTasks(calendar.reader()) { "fallback" }.map { it.uid })
    }
}
