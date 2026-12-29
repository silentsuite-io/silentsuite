/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.importlocal.DuplicateChoice
import io.silentsuite.sync.ui.importlocal.ImportDuplicates
import io.silentsuite.sync.ui.importlocal.ImportTarget
import io.silentsuite.sync.ui.webapp.WebGuideImport.Batch
import io.silentsuite.sync.ui.webapp.WebGuideImport.Review
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Operation
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.runBlocking
import org.junit.Assert.*
import org.junit.Test

class WebGuideImportTest {
    @Test fun onlyExplicitFileRequestsMayChooseFileSourcesWithoutACollection() {
        val id = java.util.UUID.randomUUID().toString()
        for (type in Type.entries) {
            val domain = mapOf("type" to type.name.lowercase(), "file" to true)
            val page = domain + mapOf("offset" to 0L, "id" to "")
            val start = domain + mapOf("id" to id, "sources" to "file", "target" to 511L)
            assertTrue(Operation.readGuideStatus.accepts(domain))
            assertTrue(Operation.reviewGuide.accepts(page))
            assertTrue(Operation.reviewGuide.accepts(page + mapOf("offset" to 510L, "id" to id)))
            assertTrue(Operation.startGuide.accepts(start))
            assertTrue(Operation.decideGuide.accepts(domain + mapOf("id" to id, "choice" to "cancel")))
            assertFalse(Operation.readGuideStatus.accepts(domain + ("file" to false)))
            assertFalse(Operation.reviewGuide.accepts(page + ("uid" to "book")))
            assertFalse(Operation.startGuide.accepts(start - "file"))
            assertFalse(Operation.startGuide.accepts(start + ("sources" to "0")))
            assertFalse(Operation.startGuide.accepts(start + ("target" to 512L)))
            assertFalse(Operation.startGuide.accepts(start + ("uid" to "book")))
            assertFalse(Operation.startGuide.accepts(start + ("uri" to "content://other")))
            assertEquals(type != Type.TASKS, Operation.reviewGuide.accepts(page - "file"))
        }
    }

    @Test fun accountAndFileReviewsCannotShareTicketsResultsOrInterruptionMarkers() {
        for (type in Type.entries) {
            val ticket = Review(type, file = true)
            assertThrows(IllegalStateException::class.java) { ticket.consume(type, ticket.id) }
            ticket.consume(type, ticket.id, fromFile = true)
            val batch = Batch(type, ticket.id, file = true)
            assertTrue(batch.requiresConfirmation)
            assertEquals(ticket.domain, batch.domain)
            for (other in listOf(Batch(type, "account"), Batch(type, "collection", "file"))) {
                assertNotEquals(batch.domain, other.domain)
                assertNotEquals(batch.domain.pending("one"), other.domain.pending("one"))
            }
            assertNotEquals(batch.domain.pending("one"), batch.domain.pending("two"))
        }
    }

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
