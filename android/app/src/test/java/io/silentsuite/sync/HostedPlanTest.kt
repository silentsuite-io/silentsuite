package io.silentsuite.sync

import com.etebase.client.exceptions.EtebaseException
import io.silentsuite.sync.notes.FreeNotes
import io.silentsuite.sync.notes.edit.PendingEntry.State
import io.silentsuite.sync.notes.edit.PendingNotesStore.EntryHeader
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test

class HostedPlanTest {
    private val plan = FreePlan(32, 7L, setOf("owned", "ordinary"), setOf("incoming"), setOf("ordinary"))

    @Test fun generatedOrUnreadableCalendarsCannotBeSelected() {
        for (uid in listOf("owned", "incoming")) {
            for (state in listOf("active", "retired")) {
                val marker = """{"type":"silentsuite.birthdays","v":1,"state":"$state"}""".toByteArray()
                assertFalse(plan.canSelect(uid, Constants.ETEBASE_TYPE_CALENDAR) { marker })
            }
            assertFalse(plan.canSelect(uid, Constants.ETEBASE_TYPE_CALENDAR) { throw EtebaseException("unreadable") })
            assertTrue(plan.canSelect(uid, Constants.ETEBASE_TYPE_CALENDAR) { ByteArray(0) })
        }
    }

    @Test fun aChangedRevisionOrIneligibleUidMakesNoRequest() {
        val state = HostedPlan()
        state.free.value = plan
        val client = OkHttpClient.Builder().addInterceptor { error("unexpected network request") }.build()
        assertEquals(HostedPlan.Selection.STALE, state.submit(client, "unused", "owned", 6L))
        for (uid in listOf("unknown", "ordinary"))
            assertEquals(HostedPlan.Selection.FAILED, state.submit(client, "unused", uid, 7L))
        assertEquals(plan, state.free.value)
    }

    @Test fun aRenewedSessionReadsThePlanAtOnce() {
        val state = HostedPlan()
        val sent = mutableListOf<String?>()
        val client = OkHttpClient.Builder().addInterceptor { chain ->
            sent += chain.request().header("Authorization")
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(401)
                .message("test").body("".toResponseBody()).build()
        }.build()
        val expired = "Token " + "a".repeat(40)
        val renewed = "Token " + "b".repeat(40)
        state.refresh(client, expired)
        state.refresh(client, expired)
        assertEquals("one session keeps the pause between reads", listOf<String?>(expired), sent)
        state.refresh(client, renewed)
        state.refresh(client, renewed)
        assertEquals(listOf<String?>(expired, renewed), sent)
    }

    @Test fun onlyAnEditableOwnedGeneratedCalendarCanBeVacated() {
        val marker = """{"type":"silentsuite.birthdays","v":1,"state":"active"}""".toByteArray()
        val type = Constants.ETEBASE_TYPE_CALENDAR
        assertTrue(plan.canVacate("ordinary", type) { marker })
        assertFalse(plan.canVacate("ordinary", type) { ByteArray(0) })
        assertFalse(plan.canVacate("ordinary", type) { throw EtebaseException("unreadable") })
        assertFalse(plan.canVacate("owned", type) { marker })
        assertFalse(plan.canVacate("incoming", type) { marker })
        assertFalse(plan.canVacate("ordinary", Constants.ETEBASE_TYPE_TASKS) { marker })
    }

    @Test fun overLimitNeverFillsMissingChoicesOrGuessesTheFirstTen() {
        val ids = (1..11).map { it.toString() }.toSet()
        assertTrue(FreeNotes.editable(ids, null).isEmpty())
        val chosen = FreeNotes.Choice(setOf("7", "11", "gone"), "revision")
        assertEquals(setOf("7", "11"), FreeNotes.editable(ids, chosen))
        assertEquals(ids - "11", FreeNotes.editable(ids - "11", chosen))
    }

    @Test fun pickerCannotReplaceDivergentChoicesOrCreateOverAnExistingChoice() {
        val choice = FreeNotes.Choice(setOf("7"), "r")
        val shown = FreeNotes.Snapshot(7, "prefs", "item", "etag", choice)
        val selected = setOf("8")
        assertTrue(shown.accepts(shown.copy(), selected))
        assertFalse(shown.accepts(null, selected))
        assertFalse(shown.accepts(shown.copy(planRevision = 8), selected))
        assertFalse(shown.accepts(shown.copy(collection = "other"), selected))
        assertFalse(shown.accepts(shown.copy(item = null, etag = null, choice = null), selected))
        assertFalse(shown.accepts(shown.copy(etag = "other"), selected))
        assertFalse(shown.accepts(shown.copy(choice = choice.copy(revision = "other")), selected))
        assertFalse(shown.accepts(shown.copy(choice = choice.copy(notes = setOf("8"))), selected))
        assertFalse(shown.accepts(shown, (1..11).map { it.toString() }.toSet()))
    }

    @Test fun pausedBooksConsumeSlotsButSharesDoNotAndIdsAreScopedByNotebook() {
        val five = (1..5).map { it.toString() }.toSet()
        val full = mapOf("owned" to five, "ordinary" to five, "incoming" to five)
        assertTrue(plan.paused("owned"))
        assertTrue(FreeNotes.atLimit(plan, full))
        assertFalse(FreeNotes.atLimit(plan, full - "owned"))
        assertFalse(FreeNotes.atLimit(plan, full + ("owned" to (five - "5"))))
    }

    @Test fun pendingCreateReservesOneSlotEditsDoNotAndDeletesWaitForConfirmation() {
        val nine = mapOf("owned" to (1..8).map { it.toString() }.toSet(), "ordinary" to setOf("a"))
        val edit = EntryHeader("a", "ordinary", State.UPSERT, 1)
        val create = EntryHeader("b", "ordinary", State.UPSERT, 2)
        val incoming = EntryHeader("c", "incoming", State.UPSERT, 3)
        val deletion = EntryHeader("1", "owned", State.DELETE, 4)
        assertFalse(FreeNotes.atLimit(plan, nine, listOf(edit, incoming)))
        assertTrue(FreeNotes.atLimit(plan, nine, listOf(edit, create, incoming, deletion)))
        val landed = nine + ("ordinary" to setOf("a", "b"))
        assertTrue(FreeNotes.atLimit(plan, landed, listOf(deletion)))
        assertFalse(FreeNotes.atLimit(plan, landed + ("owned" to (nine.getValue("owned") - "1")), listOf(create)))
    }

    @Test fun setupOnlyReplacesASoleOwnedBirthdayAndWaitsForUnknownCalendarOwnership() {
        val birthday = setOf("ordinary")
        assertEquals("ordinary", plan.soleBirthday(birthday + "incoming", birthday))
        assertEquals("ordinary", plan.copy(editable = emptySet()).soleBirthday(birthday, birthday))
        assertNull(plan.soleBirthday(birthday + "newly-created", birthday))
        assertNull(plan.soleBirthday(birthday + "owned", birthday))
        assertNull(plan.soleBirthday(birthday, emptySet()))
        assertNull(plan.soleBirthday(setOf("incoming"), setOf("incoming")))
    }

    @Test fun unsafeOrUnconfirmedPreferencesDoNotOfferSelectionOrGuessEditableNotes() {
        val hosted = HostedPlan()
        hosted.free.value = plan
        assertFalse(hosted.notes.canChoose())
        assertTrue(hosted.notes.editable((1..11).map { it.toString() }.toSet()).isEmpty())
    }
}
