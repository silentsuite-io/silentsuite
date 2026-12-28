/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.importlocal.DuplicateChoice
import io.silentsuite.sync.ui.importlocal.ImportDuplicates
import io.silentsuite.sync.ui.importlocal.ImportTarget
import io.silentsuite.sync.ui.webapp.WebGuideImport.Batch
import io.silentsuite.sync.ui.webapp.WebGuideImport.Review
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class WebGuideImportTest {
    @Test fun collectionReviewCannotBecomeAGuideOrSwitchDestinations() {
        val ticket = Review(Type.TASKS, "work")
        assertThrows(IllegalStateException::class.java) { ticket.consume(Type.TASKS, ticket.id) }
        assertThrows(IllegalStateException::class.java) { ticket.consume(Type.TASKS, ticket.id, "personal") }
        ticket.consume(Type.TASKS, ticket.id, "work")
        assertThrows(IllegalStateException::class.java) { ticket.consume(Type.TASKS, ticket.id, "work") }
    }

    @Test fun onlyTheReviewedDomainCanConsumeTheTicketOnce() {
        val ticket = Review(Type.CALENDAR)
        val newer = Review(Type.CALENDAR)
        assertThrows(IllegalStateException::class.java) { newer.verify(Type.CALENDAR, ticket.id) }
        assertThrows(IllegalStateException::class.java) { ticket.consume(Type.CONTACTS, ticket.id) }
        ticket.verify(Type.CALENDAR, ticket.id)
        ticket.consume(Type.CALENDAR, ticket.id)
        assertThrows(IllegalStateException::class.java) { ticket.consume(Type.CALENDAR, ticket.id) }
        assertThrows(IllegalStateException::class.java) { ticket.verify(Type.CALENDAR, ticket.id) }
    }

    @Test fun selectionRequiresDistinctCurrentSourcesAndAllowsOneOrAllOnFree() {
        val all = (0..511).toList()
        assertEquals(all, WebGuideImport.selection(all.joinToString(","), 512, true))
        assertEquals(listOf(4), WebGuideImport.selection("4", 5, false))
        for (invalid in listOf("", "0,", "1,1", "-1", "+1", "01", " 1", "5", "4294967296")) {
            assertThrows(IllegalArgumentException::class.java) { WebGuideImport.selection(invalid, 5, true) }
        }
        assertThrows(IllegalArgumentException::class.java) { WebGuideImport.selection("0,1", 5, false) }
    }

    @Test fun labelsDropControlsAndNeverSplitASurrogatePair() {
        assertEquals("Home", WebGuideImport.label("H\u0000o\nm\te"))
        val prefix = "A".repeat(79)
        assertEquals(prefix, WebGuideImport.label(prefix + "🌿"))
        assertEquals(80, WebGuideImport.label("A".repeat(90)).length)
    }

    @Test fun choiceResumesOriginalInspectionAndCannotOverwriteChangedMatches() = runBlocking {
        val row = ImportTarget(String::class.java, 1)
        val other = ImportTarget(String::class.java, 2)
        for (now in listOf(emptyList(), listOf(other), listOf(row, other))) {
            for (choice in DuplicateChoice.values()) {
                val batch = Batch(Type.CALENDAR, "batch")
                assertThrows(IllegalStateException::class.java) { batch.decide(choice) }
                val plan = async(start = CoroutineStart.UNDISPATCHED) {
                    ImportDuplicates.inspect(listOf("old", "new"), {
                        if (it == "old") listOf(row) else emptyList()
                    }, batch::choose)
                }
                assertTrue(batch.waiting)
                assertFalse(plan.isCompleted)
                batch.decide(choice)
                assertFalse(batch.waiting)
                assertThrows(IllegalStateException::class.java) { batch.decide(choice) }
                val result = plan.await()
                assertNull(result.writeUid("new", listOf(other)))
                val uid = result.writeUid("old", now)
                if (choice == DuplicateChoice.COPY) assertNotEquals("old", checkNotNull(uid))
                else assertNull(uid)
            }
        }
    }

    @Test fun cancellationDiscardsThePromptAndRetryStartsWithFreshProgress() = runBlocking {
        val first = Batch(Type.CONTACTS, "first")
        val suspended = async(start = CoroutineStart.UNDISPATCHED) { first.choose() }
        suspended.cancelAndJoin()
        assertFalse(first.waiting)
        assertThrows(IllegalStateException::class.java) { first.decide(DuplicateChoice.UPDATE) }
        val retry = Batch(Type.CONTACTS, "retry")
        assertEquals(0 to 0, retry.progress)
        retry.update(100_000, 120_000)
        assertEquals(100_000 to 120_000, retry.progress)
        assertEquals(0 to 0, first.progress)
    }
}
