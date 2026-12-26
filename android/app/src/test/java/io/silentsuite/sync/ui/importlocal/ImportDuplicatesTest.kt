package io.silentsuite.sync.ui.importlocal

import at.bitfire.ical4android.Event
import at.bitfire.ical4android.Task
import at.bitfire.vcard4android.Contact
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class ImportDuplicatesTest {
    private val row = ImportTarget(String::class.java, 1)
    private val other = ImportTarget(String::class.java, 2)

    @Test fun onlyDuplicatesPromptAndOnlyOneUnchangedTargetCanBeUpdated() = runBlocking {
        val fresh = ImportDuplicates.inspect(listOf("new"), { emptyList() }, { error("unexpected prompt") })
        assertNull(fresh.writeUid("new", listOf(row)))
        for (now in listOf(emptyList(), listOf(other), listOf(row, other), listOf(ImportTarget(Int::class.java, 1)))) {
            val plan = ImportDuplicates.inspect(listOf("old"), { listOf(row) }, { DuplicateChoice.UPDATE })
            assertNull(plan.writeUid("old", now))
        }
        val ambiguous = ImportDuplicates.inspect(listOf("old"), { listOf(row, other) }, { DuplicateChoice.UPDATE })
        assertNull(ambiguous.writeUid("old", listOf(row, other)))
        var prompts = 0
        for (choice in DuplicateChoice.values()) {
            val plan = ImportDuplicates.inspect(listOf("new", "old"), {
                if (it == "old") listOf(row) else emptyList()
            }, { prompts++; choice })
            assertEquals("new", plan.writeUid("new", emptyList()))
            val target = plan.writeUid("old", listOf(row))
            when (choice) {
                DuplicateChoice.SKIP -> assertNull(target)
                DuplicateChoice.COPY -> assertNotEquals("old", checkNotNull(target))
                DuplicateChoice.UPDATE -> assertEquals("old", target)
            }
        }
        assertEquals(3, prompts)
    }

    @Test fun identicalRowsWithinOneBatchNeverOverwriteEachOther() = runBlocking {
        for (choice in DuplicateChoice.values()) {
            var prompted = false
            val plan = ImportDuplicates.inspect(listOf("one", "one"), { emptyList() }, { prompted = true; choice })
            assertTrue(prompted)
            assertEquals("one", plan.writeUid("one", emptyList()))
            val second = plan.writeUid("one", listOf(row))
            if (choice == DuplicateChoice.COPY) assertNotEquals("one", checkNotNull(second))
            else assertNull(second)
        }
        val ambiguous = ImportDuplicates.inspect(listOf("one", "one"), { listOf(row) }, { DuplicateChoice.UPDATE })
        repeat(2) { assertNull(ambiguous.writeUid("one", listOf(row))) }
    }

    @Test fun repeatedFilesWithoutUidsMatchOnlyWithinTheirDestination() {
        val entry = "BEGIN:VCARD\r\nVERSION:3.0\r\nFN:Sam\r\nEND:VCARD\r\n"
        val event = "BEGIN:VEVENT\r\nDTSTAMP:20300101T000000Z\r\nDTSTART:20300101T100000Z\r\nSUMMARY:Sam\r\nEND:VEVENT\r\n"
        val task = "BEGIN:VTODO\r\nDTSTAMP:20300101T000000Z\r\nSUMMARY:Sam\r\nEND:VTODO\r\n"
        fun calendar(item: String) = ("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Test//EN\r\n" +
            item.repeat(2) + "END:VCALENDAR\r\n").reader()
        fun fallback(type: String) = { text: String -> DeviceImport.fileUid("a", "book", type, text) }
        fun parse() = listOf(
            Contact.fromReaderLenient(entry.repeat(2).reader(), null, fallback("card")).contacts.map { it.uid },
            Event.eventsFromReader(calendar(event), missingUid = fallback("event")).map { it.uid },
            Task.tasksFromReader(calendar(task), fallback("task")).map { it.uid },
        )
        val first = parse()
        assertEquals(first, parse())
        for (ids in first) {
            assertEquals(2, ids.size)
            assertNotNull(ids.first())
            assertEquals(ids.first(), ids.last())
        }
        val id = fallback("card")(entry)
        assertNotEquals(id, fallback("event")(entry))
        assertNotEquals(id, DeviceImport.fileUid("b", "book", "card", entry))
        assertNotEquals(id, DeviceImport.fileUid("a", "other", "card", entry))
        val named = entry.replace("FN:", "UID:existing\r\nFN:")
        assertEquals("existing", Contact.fromReaderLenient(named.reader(), null, fallback("card")).contacts.single().uid)
    }
}
