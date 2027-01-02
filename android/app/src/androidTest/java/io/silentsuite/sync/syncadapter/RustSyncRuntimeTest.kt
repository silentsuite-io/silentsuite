package io.silentsuite.sync.syncadapter

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.app.Notification
import android.app.NotificationManager
import android.content.ContentProviderClient
import android.content.ContentUris
import android.content.ContentValues
import android.content.SyncResult
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.CalendarContract.Attendees
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import at.bitfire.ical4android.Event
import com.etebase.client.Collection
import com.etebase.client.Item
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.R
import io.silentsuite.sync.birthdays.BirthdayCalendar
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import java.io.StringReader
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The Rust sync against the app's own: two device accounts sync encrypted calendars from the in-process
 * [FakeEtebaseServer], one through [SyncManager.performSync] as it ships and one with [RustSync] driving the
 * uploads, the discarded changes and the listing. Outcome, provider rows, cached revisions, cursor and failed
 * items must match after every step. Where the phones change something, each side has a server calendar of its
 * own with the same start, so what the two send can be compared as well.
 */
@RunWith(AndroidJUnit4::class)
class RustSyncRuntimeTest {
    @get:Rule
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(*listOfNotNull(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.POST_NOTIFICATIONS.takeIf { Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU },
    ).toTypedArray())

    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private lateinit var fixture: RustSyncFixture
    private val fake get() = fixture.fake
    private lateinit var provider: ContentProviderClient
    private lateinit var remote: Collection
    private val items get() = fixture.items(remote)
    private val listingPath get() = Regex(Regex.escape("collection/${remote.uid}/item/"))

    @Before fun setUp() {
        fixture = RustSyncFixture()
        provider = checkNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
        remote = newCalendar()
    }

    private fun newCalendar() = fixture.newCollection(Constants.ETEBASE_TYPE_CALENDAR)

    @After fun tearDown() {
        try {
            fixture.close { account ->
                provider.delete(asSyncAdapter(Calendars.CONTENT_URI, account),
                    "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
            }
        } finally {
            provider.close()
        }
    }

    private fun deletingAnOldImportBeforeUploadOnlyRemovesTheLocalRow() {
        for (side in ownCalendars().toList()) {
            val text = timed("Imported")
            val event = Event.eventsFromReader(StringReader(text)).single()
            LocalEvent(side.calendar, event, event.uid, null).add()
            side.remove("Imported")
            assertEquals(1, side.calendar.findDeleted().size)
            repeat(2) {
                val result = side.upload()
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, result.outcome)
                assertTrue(result.sent.isEmpty() && result.server.isEmpty() && result.rows.isEmpty())
            }
        }
    }

    @Test fun pagesEditsAndDeletionsGiveTheSameCalendar() {
        deletingAnOldImportBeforeUploadOnlyRemovesTheLocalRow()
        fake.itemPageSize = 3
        val added = add(timed("Timed"), allDay("All day"), weekly("Weekly"), *Array(5) { timed("Event $it") })
        val (kotlin, rust) = pair()

        val first = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, first.outcome)
        assertEquals(added.size, first.rows.size)

        change(added[0], timed("Timed, moved"))
        delete(added[1])
        change(added[2], weekly("Weekly, renamed"))
        add(timed("Later"))
        val second = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, second.outcome)
        assertEquals(added.size, second.rows.size)
        assertTrue(second.rows.none { it.title == "All day" })
        assertEquals(1, second.rows.count { it.title == "Timed, moved" })

        assertEquals("nothing new changes nothing", second, both(kotlin, rust))
    }

    private fun anOversizedConflictRestoreDoesNotStopLaterEvents() {
        for (side in ownCalendars(timed("Original")).toList()) {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.upload().outcome)
            side.rename("Original", "Phone")
            side.onServer("Original") { setContent(timed("Large", "DESCRIPTION:" + "x".repeat(480000))) }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.upload(false).outcome)
            fixture.add(side.remote, timed("Later"))
            val held = side.upload(false)
            assertTrue(held.rows.any { it.title == "Later" })
            side.onServer("Large") { setContent(timed("Fixed")) }
            val repaired = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, repaired.outcome)
            assertEquals(listOf("Fixed", "Later", "Phone (conflict copy)"), repaired.titles)
            assertTrue(side.upload().sent.isEmpty())
        }
    }

    @Test fun anUnreadableItemIsRetriedTheSameWayUntilItsFixArrives() {
        anOversizedConflictRestoreDoesNotStopLaterEvents()
        val (good, bad) = add(timed("Good"), "not a calendar")
        val (kotlin, rust) = pair()

        val failed = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, failed.outcome)
        assertEquals(setOf(bad.uid), failed.retry)
        assertEquals(listOf(good.uid), failed.rows.map { it.syncId })

        change(bad, timed("Repaired"))
        val fixed = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, fixed.outcome)
        assertEquals(emptySet<String>(), fixed.retry)
        assertEquals(setOf("Good", "Repaired"), fixed.rows.map { it.title }.toSet())
    }

    private fun aDeletedUnreadableSeriesKeepsThePhoneEditOnce() {
        for (side in ownCalendars(weekly("Weekly")).toList()) {
            side.upload()
            side.changeOccurrence("Weekly", 1) { put(Events.TITLE, "Exception") }
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.upload().outcome)
            side.onServer("Weekly") { setContent("not a calendar") }
            assertEquals(1, side.upload(false).failed)
            side.rename("Weekly", "Phone")
            assertEquals(1, side.upload(false).failed)
            val before = rows(side.calendar)
            val original = checkNotNull(before.single { it.title == "Phone" }.syncId)
            val local = checkNotNull(side.calendar.findByFilename(original))
            // A stop while reserving the copy must leave the series under its old identity.
            try {
                local.detachForRepair(original) { throw InterruptedException() }
                error("The reservation should have stopped")
            } catch (_: InterruptedException) {
                assertEquals(before, rows(side.calendar))
            }
            side.onServer(null) { delete() }
            val stopped = fixture.atLog("Detached pending conflict", 1, { throw InterruptedException() }) {
                side.upload(false)
            }
            assertEquals(SyncManager.ProviderOutcome.CANCELLED, stopped.outcome)
            assertEquals(1, stopped.pendingCreates)
            side.rust = !side.rust
            val recovered = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, recovered.outcome)
            assertEquals(0, recovered.failed)
            assertEquals(listOf(1), recovered.sent)
            assertEquals(2, recovered.server.size)
            assertEquals(1, recovered.titles.count { it == null })
            val copy = recovered.server.single { "RECURRENCE-ID" in it }
            assertTrue("SUMMARY:Phone (conflict copy)" in copy)
            assertTrue("SUMMARY:Exception (conflict copy)" in copy)
            assertTrue(side.upload().sent.isEmpty())
        }
    }

    @Test fun aDeviceEditOfAFailedItemSurvivesTheRetry() {
        aDeletedUnreadableSeriesKeepsThePhoneEditOnce()
        val (kotlin, rust) = ownCalendars(timed("Server"), timed("Other"), timed("Deleted"))
        upload(kotlin, rust)
        val sides = listOf(kotlin, rust)
        val original = sides.associateWith { side -> checkNotNull(rows(side.calendar).single { it.title == "Server" }.syncId) }
        for (side in sides) {
            side.onServer("Server") { setContent("not a calendar") }
            side.onServer("Deleted") { setContent("also broken") }
        }
        assertEquals(2, upload(kotlin, rust).failed)
        for (side in sides) {
            editAsCalendarApp(side, original.getValue(side), "Edited on the phone")
            side.remove("Deleted")
        }
        val blocked = upload(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, blocked.outcome)
        assertEquals(2, blocked.failed)
        assertTrue(blocked.sent.isEmpty())
        assertEquals(1L, blocked.rows.single { it.title == "Edited on the phone" }.dirty)
        for (side in sides) {
            val manager = fixture.items(side.remote)
            manager.batch(arrayOf(manager.fetch(original.getValue(side)).apply { setContent(timed("Server, repaired")) }))
            side.onServer(null) { setContent(timed("Restored")) }
            side.onServer("Other") { setContent(timed("Other, changed")) }
        }
        val kept = upload(kotlin, rust, mirrored = false)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, kept.outcome)
        assertEquals(1, kept.pendingCreates)
        assertEquals(0, kept.failed)
        assertTrue(kept.sent.isEmpty())
        val copy = "Edited on the phone (conflict copy)"
        assertEquals(copy, kept.rows.single { it.dirty == 1L }.title)
        assertEquals(setOf("Server, repaired", "Other, changed", "Restored", copy), kept.rows.map { it.title }.toSet())
        for (side in sides)
            assertEquals("Server, repaired", rows(side.calendar).single { it.syncId == original.getValue(side) }.title)
        val sent = upload(kotlin, rust)
        assertEquals(listOf(1), sent.sent)
        assertEquals(listOf(copy, "Other, changed", "Restored", "Server, repaired"), sent.titles)
        assertEquals(0, sent.pendingCreates)
        assertTrue(upload(kotlin, rust).sent.isEmpty())
    }

    @Test fun aListingTheServerCannotFinishFailsAndTheNextSyncCompletesIt() {
        fake.itemPageSize = 2
        add(*Array(5) { timed("Event $it") })
        val (kotlin, rust) = pair()

        val offline = both(kotlin, rust, before = { fake.answer("GET", listingPath, null) })
        assertEquals(SyncManager.ProviderOutcome.FAILURE, offline.outcome)
        assertEquals(0, offline.rows.size)

        for (how in FakeEtebaseServer.Stall.entries) {
            fake.stallItemList(remote.uid, how)
            val stalled = both(kotlin, rust)
            assertEquals("$how", SyncManager.ProviderOutcome.FAILURE, stalled.outcome)
            assertTrue("$how keeps the pages that arrived", stalled.rows.isNotEmpty())
        }
        fake.stallItemList(remote.uid, null)
        val complete = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, complete.outcome)
        assertEquals(5, complete.rows.size)
    }

    private fun twoCalendarsConvergeAfterConcurrentChanges() {
        val shared = newCalendar()
        fixture.add(shared, timed("A"), timed("B"), timed("C"), timed("D"))
        val first = Side(false, shared)
        val second = Side(true, shared)
        first.upload()
        second.upload()
        first.rename("A", "First A")
        first.remove("B")
        first.rename("C", "First C")
        first.remove("D")
        second.rename("A", "Second A")
        second.rename("B", "Second B")
        second.remove("C")
        second.remove("D")
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, first.upload().outcome)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, second.upload(false).outcome)
        second.rust = false
        first.rust = true
        val expected = listOf("First A", "First C", "Second A (conflict copy)", "Second B (conflict copy)")
        for (side in listOf(second, first, second, first)) {
            val result = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, result.outcome)
            assertEquals(expected, result.titles.filterNotNull())
            assertEquals(expected, result.rows.mapNotNull { it.title }.sorted())
            assertTrue(result.rows.none { it.dirty != 0L || it.deleted != 0 })
        }
        assertTrue(second.upload().sent.isEmpty())
    }

    private fun aMoveInPlaceGetsANewIdentityInTheTargetCalendar(deleted: Boolean) {
        for (side in ownCalendars().toList()) {
            val source = fixture.newCollection(Constants.ETEBASE_TYPE_CALENDAR)
            val text = timed("Moved")
            val item = fixture.add(source, text).single()
            fixture.refreshCollections(side.account, AccountSettings(context, side.account))
            val cache = EtebaseLocalCache.getInstance(context, side.account.name)
            synchronized(cache) { cache.itemSet(fixture.items(source), source.uid, item) }
            // Some calendar apps change just CALENDAR_ID, retaining the source identity.
            LocalEvent(side.calendar, Event.eventsFromReader(StringReader(text)).single(), item.uid, item.etag).add()
            if (deleted) {
                side.remove("Moved")
                assertEquals(1, side.calendar.findDeleted().size)
                val result = side.upload()
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, result.outcome)
                assertTrue(result.sent.isEmpty() && result.server.isEmpty() && result.rows.isEmpty())
            } else {
                side.rename("Moved", "Target")
                val moved = side.upload()
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, moved.outcome)
                assertEquals(listOf("Target"), moved.titles)
                assertFalse(item.uid in fake.itemUids(side.remote.uid))
            }
            assertEquals(item.etag, fixture.items(source).fetch(item.uid).etag)
            val idle = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, idle.outcome)
            assertTrue(idle.sent.isEmpty())
        }
    }

    @Test fun newChangedAndDeletedEventsReachTheServerTheSameWay() {
        aMoveInPlaceGetsANewIdentityInTheTargetCalendar(deleted = true)
        aMoveInPlaceGetsANewIdentityInTheTargetCalendar(deleted = false)
        twoCalendarsConvergeAfterConcurrentChanges()
        val (kotlin, rust) = ownCalendars(timed("Moved"), timed("Removed"), weekly("Weekly"))
        assertEquals(emptyList<Int>(), upload(kotlin, rust).sent)

        for (side in listOf(kotlin, rust)) {
            side.rename("Moved", "Moved on the phone")
            side.remove("Removed")
            side.insert("New")
        }
        val sent = upload(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf(3), sent.sent)
        assertEquals(setOf("Moved on the phone", "New", "Weekly"), sent.rows.map { it.title }.toSet())
        assertTrue("nothing is left to upload", sent.rows.all { it.dirty == 0L && it.deleted == 0 })
        assertEquals(listOf("Moved on the phone", "New", "Weekly", null), sent.titles)

        val after = upload(kotlin, rust)
        assertEquals("the uploads are not sent again", emptyList<Int>(), after.sent)
        assertEquals(sent.server, after.server)
        assertEquals(sent.rows.map { it.title }.toSet(), after.rows.map { it.title }.toSet())

        // A later device has changed the same saved revision. Neither a retry nor switching
        // engines may replace that revision or discard the waiting edit.
        for (side in listOf(kotlin, rust)) {
            side.remove("Weekly")
            side.rename("Moved on the phone", "Keep on phone")
            side.onServer("Weekly") { setContent(timed("Updated series")) }
            side.onServer("Moved on the phone") { delete() }
            side.rename("New", "Phone")
            side.insert("Independent")
            side.onServer("New") { setContent(timed("Other device")) }
            fixture.add(side.remote, timed("Later page"))
            fake.itemPageSize = 1
            side.forgetTimeZoneReread()
            val held = side.upload(false)
            assertEquals(listOf("Independent", "Later page", "Other device", "Updated series", null, null), held.titles)
            assertTrue(held.rows.any { it.title == "Later page" })
            assertTrue(held.rows.any { it.title == "Keep on phone" })
            assertTrue(held.rows.any { it.title == "Phone" })
            assertEquals(SyncManager.ProviderOutcome.FAILURE, held.outcome)

            side.rename("Independent", "Independent again")
            side.rust = !side.rust
            // Recovery precedes selection of the engine. Stop on either side of
            // installing the original, then switch engines for the retry.
            side.bySwitch = true
            val phase = if (side.rust) "Detached pending conflict" else "Restored conflict original"
            val stopped = fixture.atLog(phase, 1, { throw InterruptedException() }) { side.upload(false) }
            assertEquals(SyncManager.ProviderOutcome.CANCELLED, stopped.outcome)
            side.bySwitch = false
            val resolved = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, resolved.outcome)
            assertEquals(listOf("Independent again", "Keep on phone (conflict copy)", "Later page",
                "Other device", "Phone (conflict copy)", "Updated series", null, null), resolved.titles)
            assertEquals(6, resolved.rows.size)
            assertTrue(side.upload().sent.isEmpty())
        }
    }

    @Test fun changedAndCancelledOccurrencesTravelWithTheirSeries() {
        val (kotlin, rust) = ownCalendars(weekly("Weekly"))
        upload(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.changeOccurrence("Weekly", 1) { put(Events.TITLE, "Only this week") }
            try {
                assertTrue(side.calendar.keepUnsentChanges(context))
            } finally {
                cancelUnsentChanges(context)
            }
            side.changeOccurrence("Weekly", 2) { put(Events.STATUS, Events.STATUS_CANCELED) }
        }
        val sent = upload(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals("one item for the whole series", listOf(1), sent.sent)
        assertTrue(sent.server.single(), sent.server.single().contains("SUMMARY:Only this week"))
        val after = upload(kotlin, rust)
        assertEquals("the series is not sent again", emptyList<Int>(), after.sent)
        assertEquals(sent.server, after.server)

        for (side in listOf(kotlin, rust)) {
            side.rename("Weekly", "My series")
            side.onServer("Weekly") { setContent(weekly("Their series")) }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.upload(false).outcome)
            side.rust = !side.rust
            val copied = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, copied.outcome)
            assertEquals(2, copied.server.size)
            val copy = copied.server.single { "SUMMARY:My series (conflict copy)" in it }
            assertTrue("SUMMARY:Only this week (conflict copy)" in copy)
            assertTrue("RECURRENCE-ID" in copy)
            assertTrue(side.upload().sent.isEmpty())
        }
    }

    private fun twoDevicesDeleteThirtyEventsWithOneNewerRevision() {
        val shared = newCalendar()
        fixture.add(shared, *Array(30) { timed("Event $it") })
        val first = Side(false, shared)
        val second = Side(true, shared)
        first.upload()
        second.upload()
        repeat(30) { second.remove("Event $it") }
        // Identical content is still a different revision. It must not be deleted.
        first.onServer("Event 17") { meta = meta.apply { mtime = 1_901_000_000_000L } }
        val mixed = second.upload(false)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, mixed.outcome)
        assertEquals(listOf(30) + List(30) { 1 }, mixed.sent)
        assertEquals(listOf("Event 17"), mixed.titles.filterNotNull())
        assertEquals(29, mixed.titles.count { it == null })
        second.rust = false
        for (side in listOf(second, first, second)) {
            val quiet = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, quiet.outcome)
            assertEquals("Event 17", quiet.rows.single().title)
            assertTrue(quiet.sent.isEmpty())
        }
    }

    @Test fun moreChangesThanOneBatchHoldsAreAllSent() {
        twoDevicesDeleteThirtyEventsWithOneNewerRevision()
        // A whole page of legacy filenames with no revision cannot be safely
        // rebased onto the cache. The first new event must still get through.
        for (side in ownCalendars(*Array(30) { timed("Legacy $it") }).toList()) {
            side.upload()
            assertEquals(30, provider.update(asSyncAdapter(Events.CONTENT_URI, side.account), ContentValues().apply {
                putNull(LocalEvent.COLUMN_ETAG)
                put(Events.DIRTY, 1)
            }, "${Events.CALENDAR_ID}=?", arrayOf(side.calendar.id.toString())))
            side.insert("After legacy rows")
            val partial = side.upload(false)
            assertEquals(SyncManager.ProviderOutcome.FAILURE, partial.outcome)
            assertEquals(listOf(1), partial.sent)
            assertTrue("After legacy rows" in partial.titles)
            assertEquals(30, partial.rows.count { it.dirty != 0L })
        }
        val (kotlin, rust) = ownCalendars()
        for (side in listOf(kotlin, rust)) repeat(33) { side.insert("Event $it") }
        val sent = upload(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf(30, 3), sent.sent)
        assertEquals(33, sent.titles.toSet().size)
        assertTrue(sent.rows.all { it.dirty == 0L })
    }

    private fun recoveryNeedsProofForTheSpecificRow() {
        for (side in ownCalendars().toList()) {
            side.insert("Original")
            fake.loseAnswer("POST", side.batchPath)
            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.upload(false).outcome)
            side.rename("Original", "Phone after loss")
            side.onServer("Original") { setContent(timed("Later device")) }
            side.rust = !side.rust
            val result = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, result.outcome)
            assertEquals(listOf("Later device", "Phone after loss (conflict copy)"), result.titles)
            assertTrue(side.upload().sent.isEmpty())
        }
        for (side in ownCalendars(timed("Original")).toList()) {
            side.upload()
            side.rename("Original", "Phone")
            side.onServer("Original") { setContent(timed("New revision")) }
            side.advanceCacheOnly()
            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.upload(false).outcome)
            // A permission error during recovery proves neither version won.
            val uid = fake.itemUids(side.remote.uid).single()
            fake.answer("GET", Regex.escape("collection/${side.remote.uid}/item/$uid/").toRegex(), 403)
            side.bySwitch = true
            val denied = side.upload(false)
            side.bySwitch = false
            assertEquals(SyncManager.ProviderOutcome.FAILURE, denied.outcome)
            assertEquals("Phone", denied.rows.single().title)
            assertEquals(listOf("New revision"), denied.titles)
            assertTrue(denied.sent.isEmpty())
            val restored = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, restored.outcome)
            assertEquals(listOf("New revision", "Phone (conflict copy)"), restored.titles)
        }
        for (side in ownCalendars(timed("Original")).toList()) {
            side.upload()
            side.rename("Original", "Waiting")
            fake.answer("POST", side.batchPath, null)
            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.upload(false).outcome)
            val uid = fake.itemUids(side.remote.uid).single()
            fake.answer("GET", Regex.escape("collection/${side.remote.uid}/item/$uid/").toRegex(), 500, times = 2)
            side.insert("Independent")
            val missing = side.upload(false)
            assertEquals(SyncManager.ProviderOutcome.FAILURE, missing.outcome)
            assertEquals(listOf("Independent", "Original"), missing.titles)
            side.truncateAttempt()
            side.insert("Unrelated")
            val retry = side.upload(false)
            assertEquals(SyncManager.ProviderOutcome.FAILURE, retry.outcome)
            assertEquals(listOf("Independent", "Original", "Unrelated"), retry.titles)
            assertTrue(retry.rows.any { it.title == "Waiting" })
            repeat(5) { round ->
                side.rust = !side.rust
                if (round == 2) {
                    side.rename("Independent", "Independent again")
                    fixture.add(side.remote, timed("Incoming"))
                }
                val start = System.currentTimeMillis() / 1000
                val held = side.upload(false)
                assertEquals(SyncManager.ProviderOutcome.FAILURE, held.outcome)
                assertTrue(held.rows.any { it.title == "Waiting" })
                assertEquals(if (round == 2) listOf(1) else emptyList<Int>(), held.sent)
                if (round >= 2) {
                    assertTrue("Independent again" in held.titles)
                    assertTrue(held.rows.any { it.title == "Incoming" })
                }
                val result = side.lastResult
                assertTrue(result.hasSoftError() && !result.hasHardError() && !result.fullSyncRequested)
                assertTrue("retry deadline ${result.delayUntil} already elapsed at $start",
                    result.delayUntil >= start + Constants.DEFAULT_RETRY_DELAY)
                assertEquals("one unresolved item", 1L, result.stats.numSkippedEntries)
            }
        }
    }

    private fun undoDuringDeletionAndReplacementDuringUpload() {
        val undo = ownCalendars(timed("Undo"))
        for (side in undo.toList()) {
            side.upload()
            side.remove("Undo")
        }
        val refused = during(undo, { fake.hold("POST", it.batchPath, answerFirst = true) }, false) { side, _ ->
            assertEquals(1, provider.update(asSyncAdapter(Events.CONTENT_URI, side.account), ContentValues().apply {
                put(Events.DELETED, 0)
                put(Events.DIRTY, 1)
                put(Events.TITLE, "Restored")
            }, "${Events.CALENDAR_ID}=? AND ${Events.DELETED}!=0", arrayOf(side.calendar.id.toString())))
        }
        assertEquals(SyncManager.ProviderOutcome.FAILURE, refused.outcome)
        assertEquals("Restored", refused.rows.single().title)
        for (side in undo.toList()) {
            side.rust = !side.rust
            val result = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, result.outcome)
            assertEquals(listOf("Restored (conflict copy)", null), result.titles)
            assertTrue(side.upload().sent.isEmpty())
        }

        val sides = ownCalendars(timed("Original"))
        for (side in sides.toList()) {
            side.upload()
            side.rename("Original", "Outstanding")
        }
        val manager = AccountManager.get(context)
        val key = AccountSettings.KEY_CREATION_ID
        val generations = sides.toList().associate { it.account to checkNotNull(manager.getUserData(it.account, key)) }
        try {
            val stopped = during(sides, { fake.hold("POST", it.batchPath, answerFirst = true) }, false) { side, _ ->
                check(AccountSettings.writeVerified(manager, side.account, key, "replacement"))
            }
            assertEquals(SyncManager.ProviderOutcome.CANCELLED, stopped.outcome)
            assertEquals(listOf("Outstanding"), stopped.titles)
            for (side in sides.toList()) side.assertUnacknowledged()
        } finally {
            for ((account, generation) in generations)
                check(AccountSettings.writeVerified(manager, account, key, generation))
        }
        val resumed = upload(sides.first, sides.second)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, resumed.outcome)
        assertTrue(resumed.sent.isEmpty())
    }

    private fun aLostReplyDoesNotHideAnEventAfterProviderStorageIsCleared() {
        for (side in ownCalendars(timed("Original")).toList()) {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.upload().outcome)
            side.rename("Original", "Saved")
            fake.loseAnswer("POST", side.batchPath)
            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.upload(false).outcome)
            assertEquals(1, provider.delete(asSyncAdapter(Events.CONTENT_URI, side.account),
                "${Events.CALENDAR_ID}=?", arrayOf(side.calendar.id.toString())))
            val restored = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, restored.outcome)
            assertEquals(listOf("Saved"), restored.rows.map { it.title })
            assertTrue(restored.sent.isEmpty())
            assertTrue(side.upload().sent.isEmpty())
        }
    }

    @Test fun anUploadWithoutAnAnswerIsRepeatedWithoutADuplicate() {
        aLostReplyDoesNotHideAnEventAfterProviderStorageIsCleared()
        undoDuringDeletionAndReplacementDuringUpload()
        recoveryNeedsProofForTheSpecificRow()
        val interrupted = ownCalendars(timed("Original"))
        upload(interrupted.first, interrupted.second)
        for (side in interrupted.toList()) {
            var title = "Original"
            for ((index, phase) in listOf("Dispatching conditional uploads", "Cached confirmed upload",
                "Retiring confirmed upload").withIndex()) {
                val next = "Edited $index"
                side.rename(title, next)
                val stopped = fixture.atLog(phase, 1, { throw InterruptedException() }) { side.upload(false) }
                assertEquals(phase, SyncManager.ProviderOutcome.CANCELLED, stopped.outcome)
                side.rust = !side.rust
                val resumed = side.upload()
                assertEquals(phase, SyncManager.ProviderOutcome.SUCCESS, resumed.outcome)
                assertEquals(listOf(next), resumed.titles)
                assertEquals(phase, if (index == 0) listOf(1) else emptyList<Int>(), resumed.sent)
                assertTrue(side.upload().sent.isEmpty())
                title = next
            }
        }

        val deletion = ownCalendars(timed("Deleted offline"))
        upload(deletion.first, deletion.second)
        for (side in deletion.toList()) {
            side.remove("Deleted offline")
            fake.loseAnswer("POST", side.batchPath)
            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.upload(false).outcome)
            side.rust = !side.rust
            val finished = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, finished.outcome)
            assertTrue(finished.rows.isEmpty())
            assertTrue(finished.sent.isEmpty())
        }
        for (reached in listOf(true, false)) {
            val (kotlin, rust) = ownCalendars()
            for (side in listOf(kotlin, rust)) side.insert("New")
            val lost = upload(kotlin, rust) { side ->
                if (reached) fake.loseAnswer("POST", side.batchPath) else fake.answer("POST", side.batchPath, null)
            }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, lost.outcome)
            assertEquals(if (reached) listOf("New") else emptyList(), lost.titles)
            assertEquals("the event still waits for its upload", 1, lost.rows.count { it.title == "New" })

            for (side in listOf(kotlin, rust)) side.rename("New", "New with an edit")
            val sent = upload(kotlin, rust)
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
            assertEquals("the same item carries the latest edit", listOf("New with an edit"), sent.titles)
            assertEquals(listOf(0L), sent.rows.map { it.dirty })
        }
    }

    @Test fun peopleInvitedToAnEventTravelWithIt() {
        val (kotlin, rust) = ownCalendars(timed("Invited", "ORGANIZER:mailto:boss@example.invalid",
            "ATTENDEE;CN=Boss;PARTSTAT=ACCEPTED:mailto:boss@example.invalid",
            "ATTENDEE;CN=Ada;ROLE=OPT-PARTICIPANT;PARTSTAT=TENTATIVE:mailto:ada@example.invalid"))
        upload(kotlin, rust)
        assertEquals(2, kotlin.people().size)
        assertEquals(kotlin.people(), rust.people())

        val notifications = context.getSystemService(NotificationManager::class.java)
        val asked = mutableListOf<List<String>>()
        for (side in listOf(kotlin, rust)) {
            side.rename("Invited", "Invited, renamed")
            side.insert("Mine") { put(Events.ORGANIZER, side.account.name) }
            side.invite("Mine", "ada@example.invalid")
        }
        val sent = listOf(kotlin, rust).map { side ->
            notifications.cancelAll()
            side.upload().also { asked += titlesOfInvitations(notifications) }
        }
        assertEquals(sent[0], sent[1])
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent[0].outcome)
        assertEquals(kotlin.people(), rust.people())
        assertTrue(sent[0].server.toString(), sent[0].server.all { "ATTENDEE" in it && "mailto:ada@example.invalid" in it })
        assertEquals("only the organizer is asked to send invitations", listOf("Mine"), asked[0])
        assertEquals(asked[0], asked[1])
        assertEquals("nothing is sent again", emptyList<Int>(), upload(kotlin, rust).sent)
    }

    @Test fun aCancelledSyncStopsAtTheSamePlaceAndTheNextOneGoesOn() {
        add(*Array(4) { timed("Event $it") })
        val (kotlin, rust) = pair()
        val stopped = listOf(kotlin, rust).map { side ->
            fixture.atLog("Adding local event resource", 2, { Thread.currentThread().interrupt() }) { side.sync() }
        }
        assertEquals(stopped[0], stopped[1])
        assertEquals(SyncManager.ProviderOutcome.CANCELLED, stopped[0].outcome)
        assertEquals(2, stopped[0].rows.size)
        val complete = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, complete.outcome)
        assertEquals(4, complete.rows.size)

        val own = ownCalendars()
        for (side in own.toList()) repeat(33) { side.insert("Event $it") }
        val halfway = during(own, { fake.hold("POST", it.batchPath, answerFirst = true) }) { _, hold ->
            checkNotNull(hold.parkedThread).interrupt()
            assertTrue(hold.interruptedWhileParkedWithin(10))
        }
        assertEquals(SyncManager.ProviderOutcome.CANCELLED, halfway.outcome)
        assertEquals(listOf(30), halfway.sent)
        assertEquals(3, halfway.rows.count { it.dirty == 1L })
        val rest = upload(own.first, own.second)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, rest.outcome)
        assertEquals(listOf(3), rest.sent)
        assertEquals(33, rest.titles.toSet().size)
        assertEquals(33, rest.rows.size)
    }

    @Test fun editsDuringAListingFromTheStartWaitForTheNextUpload() {
        val sides = ownCalendars(timed("Edited"), timed("Edited and gone"), timed("Removed"), timed("Changed elsewhere"))
        upload(sides.first, sides.second)
        for (side in sides.toList()) {
            side.onServer("Edited and gone") { delete() }
            side.onServer("Changed elsewhere") { setContent(timed("Changed there")) }
            side.forgetTimeZoneReread()
        }
        val kept = during(sides, { fake.hold("GET", it.listingPath, answerFirst = true) }, mirrored = false) { side, _ ->
            side.rename("Edited", "Edited on the phone")
            side.rename("Edited and gone", "Still wanted")
            side.remove("Removed")
        }
        assertEquals(SyncManager.ProviderOutcome.FAILURE, kept.outcome)
        assertEquals(emptyList<Int>(), kept.sent)
        assertEquals(setOf("Edited on the phone", "Still wanted", "Removed", "Changed there"), kept.rows.map { it.title }.toSet())
        val sent = upload(sides.first, sides.second)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf("Changed there", "Edited on the phone", "Still wanted (conflict copy)", null, null), sent.titles)
        assertEquals(3, sent.rows.size)
        assertTrue(upload(sides.first, sides.second).sent.isEmpty())
    }

    /** The owner can repair or remove a broken item while this phone can only read it. */
    private fun readOnlyRepair(side: Side, first: String, second: String, replacement: String, title: String, birthdays: Boolean = false) {
        val manager = fixture.items(side.remote)
        val ids = rows(side.calendar).associate { it.title to it.syncId }
        val live = checkNotNull(ids[first])
        val gone = checkNotNull(ids[second])
        fun ownerWrite(change: () -> Unit) {
            if (!birthdays) fake.setAccessLevel(side.remote.uid, 1L)
            change()
            if (!birthdays) fake.setAccessLevel(side.remote.uid, 0L)
        }
        ownerWrite {
            manager.batch(arrayOf(live, gone).map { manager.fetch(it).apply { setContent("not a calendar") } }.toTypedArray())
        }
        val broken = side.upload(false)
        assertEquals(2, broken.failed)
        side.rename(first, "Phone edit")
        side.remove(second)
        ownerWrite {
            manager.batch(arrayOf(manager.fetch(live).apply { setContent(replacement) }, manager.fetch(gone).apply { delete() }))
        }
        val repaired = side.upload(false)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, repaired.outcome)
        assertEquals(0, repaired.failed)
        assertTrue(repaired.sent.isEmpty())
        assertEquals(listOf(title), repaired.rows.map { it.title })
        assertTrue(repaired.rows.none { it.dirty != 0L || it.deleted != 0 })
        assertTrue(side.upload(false).sent.isEmpty())
    }

    @Test fun theBirthdaysCalendarShowsOnlyBirthdaysAndUndoesChangesOnThePhone() {
        fun birthday(name: String) = BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(
            BirthdayCalendar.eventUid("book", name), name, 3, 14))
        val foreign = timed("Not a birthday")
        fun side(rust: Boolean): Side {
            val calendar = fixture.newCollection(Constants.ETEBASE_TYPE_CALENDAR,
                """{"type":"${BirthdayCalendar.MARKER_TYPE}","v":1,"state":"active"}""")
            val item = fixture.add(calendar, foreign, birthday("Ada"), birthday("Grace"), birthday("Alan"))[0]
            return Side(rust, calendar).also { side ->
                // An older app stored every event of this calendar.
                LocalEvent(side.calendar, Event.eventsFromReader(StringReader(foreign)).single(), item.uid, item.etag).add()
            }
        }
        val sides = side(false) to side(true)
        val names = listOf("Ada", "Alan", "Grace").map { "🎂 $it" }
        val first = upload(sides.first, sides.second, mirrored = false)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, first.outcome)
        assertEquals(names, first.rows.map { it.title }.sortedBy { it })
        assertEquals("the server keeps the other event", 4, first.server.size)

        for (side in sides.toList()) {
            side.rename("🎂 Ada", "Changed on the phone")
            side.remove("🎂 Grace")
            side.insert("Only on the phone")
            side.onServer("🎂 Alan") { delete() }
        }
        val restored = upload(sides.first, sides.second, mirrored = false)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, restored.outcome)
        assertEquals("nothing is ever sent", emptyList<Int>(), restored.sent)
        assertEquals(listOf("🎂 Ada", "🎂 Grace"), restored.rows.map { it.title }.sortedBy { it })
        assertTrue(restored.rows.all { it.dirty == 0L && it.deleted == 0 })
        for (side in sides.toList()) readOnlyRepair(side, "🎂 Ada", "🎂 Grace",
            birthday("Ada").replace("🎂 Ada", "🎂 Ada Marie"), "🎂 Ada Marie", birthdays = true)
    }

    /** The first side always syncs with Kotlin. The other two switch after every sync, one the other way round. */
    @Test fun aCalendarCanSwitchBetweenTheTwoAfterEverySync() {
        fake.itemPageSize = 2
        val sides = List(3) {
            Side(false, newCalendar().also { fixture.add(it, timed("One"), "not a calendar", weekly("Weekly"), timed("Two"), timed("Three")) })
        }
        var round = 0
        fun sync(before: (Side) -> Unit = {}): Uploaded {
            val results = sides.mapIndexed { index, side ->
                side.rust = index > 0 && (round + index) % 2 == 0
                side.upload { before(side) }
            }
            round++
            assertEquals("every scripted answer was used", 0, fake.pendingAnswers())
            for (result in results) assertEquals("sync $round", results[0], result)
            return results[0]
        }
        val first = sync()
        assertEquals(SyncManager.ProviderOutcome.FAILURE, first.outcome)
        assertEquals(1, first.failed)
        assertEquals(4, first.rows.size)

        for (side in sides) {
            side.rename("One", "One moved")
            side.remove("Two")
            side.insert("New")
            side.changeOccurrence("Weekly", 1) { put(Events.TITLE, "Only this week") }
            side.onServer(null) { setContent(timed("Repaired")) }
            side.onServer("Three") { delete() }
        }
        val second = sync()
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, second.outcome)
        assertEquals(0, second.failed)
        assertTrue(second.upToDate)
        assertEquals(listOf("New", "One moved", "Repaired", "Weekly", null, null), second.titles)

        // The server takes the upload, but its answer is lost: the other sync must not send a second copy.
        for (side in sides) {
            side.rename("New", "New changed")
            side.insert("Newer")
        }
        val lost = sync { fake.loseAnswer("POST", it.batchPath) }
        assertEquals(SyncManager.ProviderOutcome.FAILURE, lost.outcome)
        assertEquals(1, lost.pendingCreates)
        for (side in sides) side.rename("Newer", "Newer changed")
        val repeated = sync()
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, repeated.outcome)
        assertEquals(0, repeated.pendingCreates)
        assertEquals(listOf("New changed", "Newer changed", "One moved", "Repaired", "Weekly", null, null), repeated.titles)

        // A listing that stops after its first page.
        for (side in sides) {
            fixture.add(side.remote, timed("Late 1"), timed("Late 2"), timed("Late 3"))
            side.rename("Repaired", "Repaired renamed")
            fake.stallItemList(side.remote.uid, FakeEtebaseServer.Stall.NO_CURSOR)
        }
        assertEquals(SyncManager.ProviderOutcome.FAILURE, sync().outcome)
        for (side in sides) {
            fake.stallItemList(side.remote.uid, null)
            side.forgetTimeZoneReread()
        }
        val complete = sync()
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, complete.outcome)
        assertEquals(8, complete.rows.count { it.title != "Only this week" })
        assertEquals("nothing is left to do", emptyList<Int>(), sync().sent)
        assertEquals(complete.server, sync().server)
    }

    @Test fun theSwitchChoosesTheSyncAndAFailureOfTheNewOneFallsBack() {
        val manager = AccountManager.get(context)
        val side = Side(false).apply { bySwitch = true }
        val engine = NewSync.engine
        var titles = 0
        /** Syncs one more event and tells whether Rust did it. */
        fun rustSyncs(): Boolean {
            add(timed("Event ${++titles}"))
            val runs = RustSync.runs
            val state = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, state.outcome)
            assertEquals(titles, state.rows.size)
            return RustSync.runs > runs
        }
        try {
            assertEquals(NewSync.State.OFF, NewSync.state(manager, side.account))
            assertFalse("off by default", rustSyncs())
            assertTrue(NewSync.set(manager, side.account, true))
            assertTrue("on", rustSyncs())

            NewSync.engine = { null }
            assertFalse("a library that does not load", rustSyncs())
            NewSync.engine = { { throw IOException("offline") } }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.sync().outcome)
            assertEquals("neither pauses it", NewSync.State.ON, NewSync.state(manager, side.account))

            NewSync.engine = { { throw RustSyncException("test") } }
            assertEquals(SyncManager.ProviderOutcome.CANCELLED, side.sync().outcome)
            assertTrue("Android repeats the sync", side.lastResult.fullSyncRequested)
            assertEquals("and shows no failure", 0L, side.lastResult.stats.numParseExceptions)
            NewSync.engine = engine
            assertEquals(NewSync.State.PAUSED, NewSync.state(manager, side.account))
            assertFalse("paused", rustSyncs())

            assertTrue(NewSync.set(manager, side.account, true))
            assertTrue("on again", rustSyncs())
            assertTrue(NewSync.set(manager, side.account, false))
            assertFalse("off again", rustSyncs())
        } finally {
            NewSync.engine = engine
        }
    }

    @Test fun onlyACalendarThatEndsTheAppThreeTimesInARowPausesTheNewSync() {
        val manager = AccountManager.get(context)
        val account = fixture.newAccount()
        assertTrue(NewSync.set(manager, account, true))
        /** Stops in the middle of a run and returns what was stored at that moment. */
        fun run(calendar: String, type: CollectionInfo.Type = CollectionInfo.Type.CALENDAR): String? {
            var stored: String? = null
            runCatching {
                NewSync.run(context, account, type, calendar) {
                    stored = manager.getUserData(account, NewSync.KEY_UNFINISHED)
                    throw IOException("stopped")
                }
            }
            return stored
        }
        // Nothing after that moment happens when the app dies.
        fun dies(calendar: String) = manager.setUserData(account, NewSync.KEY_UNFINISHED, checkNotNull(run(calendar)))

        assertNull("tasks stay with the app's own sync", run("a", CollectionInfo.Type.TASKS))
        repeat(2) { dies("b") }
        assertNotNull("a run that comes back starts the count again", run("b"))
        repeat(3) {
            assertNotNull("another calendar does not", run("a"))
            dies("b")
        }
        assertEquals(NewSync.State.ON, NewSync.state(manager, account))
        assertNull("the fourth run is not started", run("b"))
        assertEquals(NewSync.State.PAUSED, NewSync.state(manager, account))
        assertNull(run("a"))
        val paused = checkNotNull(manager.getUserData(account, NewSync.KEY_PAUSED))
        manager.setUserData(account, NewSync.KEY_UNFINISHED, """{"b":3}""")
        assertTrue(NewSync.set(manager, account, false))
        assertEquals(NewSync.State.OFF, NewSync.state(manager, account))
        assertNull(run("b"))
        assertEquals(paused, manager.getUserData(account, NewSync.KEY_PAUSED))
        assertEquals("""{"b":3}""", manager.getUserData(account, NewSync.KEY_UNFINISHED))
        assertTrue(NewSync.set(manager, account, true))
        assertNotNull("turning it on again starts afresh", run("b"))

        repeat(3) {
            runCatching { NewSync.run(context, account, CollectionInfo.Type.CALENDAR, "b") { throw UnsatisfiedLinkError("test") } }
        }
        assertNull("an Error ends the app as well", run("b"))
        assertEquals(NewSync.State.PAUSED, NewSync.state(manager, account))
    }

    private fun aLaterListingOfOurUploadKeepsChangesMadeAfterReadingThePage() {
        val (kotlin, rust) = ownCalendars(timed("First"), timed("Edit"), timed("Remove"))
        val first = upload(kotlin, rust) { it.insert("New") }
        assertTrue(first.upToDate)
        for (side in listOf(kotlin, rust))
            assertEquals("the first listing leaves its own upload alone", 0L, side.lastResult.stats.numUpdates)
        // After the collection refresh, change an unrelated event first on the same page.
        // This upload skips listing, so the next run sees all three of its own revisions.
        val sent = upload(kotlin, rust, mirrored = false) {
            it.onServer("First") { setContent(timed("Changed elsewhere")) }
            it.rename("Edit", "Uploaded")
            it.rename("Remove", "Also uploaded")
            it.rename("New", "Untouched")
        }
        assertFalse(sent.upToDate)
        val kept = listOf(kotlin, rust).map { side ->
            fixture.atLog("Updating local event resource", 1, {
                side.rename("Uploaded", "Later")
                side.remove("Also uploaded")
            }) { side.upload() }
        }
        assertEquals(kept[0], kept[1])
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, kept[0].outcome)
        for (side in listOf(kotlin, rust))
            assertEquals("only the changed server revision is rewritten", 1L, side.lastResult.stats.numUpdates)
        assertEquals(1L, kept[0].rows.single { it.title == "Later" }.dirty)
        assertEquals(1, kept[0].rows.single { it.title == "Also uploaded" }.deleted)
        val next = upload(kotlin, rust)
        assertEquals(listOf("Changed elsewhere", "Later", "Untouched", null), next.titles)
        assertTrue(next.rows.none { it.dirty != 0L })

        // A later rebuild must still reapply the stored rows with current time-zone rules.
        for (side in listOf(kotlin, rust)) side.forgetTimeZoneReread()
        val rebuilt = upload(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, rebuilt.outcome)
        for (side in listOf(kotlin, rust))
            assertEquals(next.rows.size.toLong(), side.lastResult.stats.numUpdates)
    }

    @Test fun anEditDuringTheUploadIsKeptAndSentNext() {
        val (kotlin, rust) = ownCalendars(timed("First"))
        upload(kotlin, rust)
        val other = timed("From another device")
        for (side in listOf(kotlin, rust)) {
            // The other device's event makes this sync list its own upload too.
            fixture.add(side.remote, other)
            side.rename("First", "Second")
        }
        val sent = during(kotlin to rust, { fake.hold("POST", it.batchPath) }) { side, _ -> side.rename("Second", "Third") }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf("From another device", "Second"), sent.titles)
        assertEquals(1L, sent.rows.single { it.title == "Third" }.dirty)
        val next = upload(kotlin, rust)
        assertEquals(listOf("From another device", "Third"), next.titles)
        assertTrue(next.rows.all { it.dirty == 0L })

        aLaterListingOfOurUploadKeepsChangesMadeAfterReadingThePage()
    }

    /** In a listing from the start, Rust learns with each page which events have changes on the phone. These come after that. */
    @Test fun editsAfterThePageWasReadAreKept() {
        val migration = ownCalendars(weekly("Migrating"))
        upload(migration.first, migration.second)
        for (side in migration.toList()) {
            side.forgetTimeZoneReread()
            val stopped = fixture.atLog("Updating local event resource", 1, {
                side.changeOccurrence("Migrating", 1) { put(Events.STATUS, Events.STATUS_CANCELED) }
            }) { side.sync() }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, stopped.outcome)
            assertFalse(stopped.completed)
            side.rust = !side.rust
            val rebuilt = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, rebuilt.outcome)
            val series = rebuilt.server.single()
            assertTrue(series, "STATUS:CANCELLED" in series || "EXDATE" in series)
            assertTrue(side.sync().completed)
        }

        val race = ownCalendars(timed("Original"))
        upload(race.first, race.second)
        for (side in race.toList()) {
            side.onServer("Original") { setContent(timed("Changed elsewhere")) }
            val result = fixture.atLog("Updating local event resource", 1, {
                side.rename("Original", "Changed during apply")
            }) { side.upload(mirrored = false) }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, result.outcome)
            assertEquals("Changed during apply", result.rows.single().title)
            assertEquals(listOf("Changed elsewhere"), result.titles)
            assertFalse(result.upToDate)
        }

        val (kotlin, rust) = ownCalendars(timed("First"), timed("Edited"), timed("Edited and gone"))
        upload(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.onServer("First") { setContent(timed("First from the server")) }
            side.onServer("Edited") { setContent(timed("Edited on the server")) }
            side.onServer("Edited and gone") { delete() }
            side.forgetTimeZoneReread()
        }
        val kept = listOf(kotlin, rust).map { side ->
            fixture.atLog("Updating local event resource", 1, {
                side.rename("Edited", "Edited meanwhile")
                side.rename("Edited and gone", "Still wanted")
            }) { side.upload(mirrored = false) }
        }
        assertEquals(kept[0], kept[1])
        assertEquals(SyncManager.ProviderOutcome.FAILURE, kept[0].outcome)
        assertEquals(listOf("Edited meanwhile", "Still wanted"), kept[0].rows.filter { it.dirty != 0L }.map { it.title }.sortedBy { it })
        val next = upload(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, next.outcome)
        assertEquals(listOf("Edited meanwhile (conflict copy)", "Edited on the server", "First from the server",
            "Still wanted (conflict copy)", null), next.titles)
        assertEquals(next.titles.filterNotNull().toSet(), next.rows.map { it.title }.toSet())
        assertTrue(upload(kotlin, rust).sent.isEmpty())
    }

    @Test fun aReadOnlyCalendarGetsTheServersEventsBack() {
        val (kotlin, rust) = ownCalendars(timed("Kept"), timed("Also kept"))
        for (side in listOf(kotlin, rust)) fake.setAccessLevel(side.remote.uid, 0L)
        val before = upload(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.rename("Kept", "Changed on the phone")
            side.remove("Also kept")
            side.insert("Only on the phone")
        }
        val restored = upload(kotlin, rust)
        assertEquals(before, restored)
        assertEquals(setOf("Kept", "Also kept"), restored.rows.map { it.title }.toSet())
        assertTrue(restored.rows.all { it.dirty == 0L && it.deleted == 0 })
        for (side in listOf(kotlin, rust)) readOnlyRepair(side, "Kept", "Also kept", timed("Owner"), "Owner")
    }

    /** Unlike the ones above, these edits were made while the phone could still write. */
    @Test fun editsMadeBeforeACalendarBecameReadOnlyStayOnThePhone() {
        val (kotlin, rust) = ownCalendars(timed("Edited"), timed("Removed"), weekly("Weekly"))
        upload(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.rename("Edited", "Phone")
            side.changeOccurrence("Weekly", 1) { put(Events.TITLE, "Only this week") }
            side.remove("Removed")
            side.insert("New")
            fake.setAccessLevel(side.remote.uid, 0L)
        }
        // The connection drops after the edits were secured and before anything was listed.
        val offline = upload(kotlin, rust, mirrored = false) { fake.answer("GET", it.listingPath, null) }
        assertEquals(SyncManager.ProviderOutcome.FAILURE, offline.outcome)
        val copies = listOf("New", "Only this week (conflict copy)", "Phone (conflict copy)", "Weekly (conflict copy)")
        assertTrue("$offline", offline.rows.map { it.title }.containsAll(copies))

        val kept = upload(kotlin, rust, mirrored = false)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, kept.outcome)
        assertTrue(kept.sent.isEmpty())
        assertEquals(0, kept.failed)
        assertEquals((copies + listOf("Edited", "Removed", "Weekly")).sorted(), kept.rows.mapNotNull { it.title }.sorted())
        assertTrue(kept.rows.none { it.deleted != 0 })

        // Later edits are still undone, and the kept ones stay out of their way.
        for (side in listOf(kotlin, rust)) side.rename("Edited", "Later")
        assertEquals(kept.rows, upload(kotlin, rust, mirrored = false).rows)

        for (side in listOf(kotlin, rust)) {
            fake.setAccessLevel(side.remote.uid, 1L)
            side.rust = !side.rust
        }
        val sent = listOf(kotlin, rust).map { it.upload() }
        assertEquals(sent[0], sent[1])
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent[0].outcome)
        assertEquals(listOf(3), sent[0].sent)
        assertEquals(listOf("Edited", "New", "Phone (conflict copy)", "Removed", "Weekly", "Weekly (conflict copy)"),
            sent[0].titles)
        assertTrue(sent[0].rows.none { it.dirty != 0L })
    }

    /**
     * Times whole syncs, provider writes and decryption included. `-e listingEvents 500` sets the size.
     * See [RustSyncFixture.timedOrder].
     */
    private fun anOversizedSeriesUpdateDoesNotBlockLaterPages() {
        val original = weekly("Weekly").replace("COUNT=8", "COUNT=100")
        val id = original.lines().first { it.startsWith("UID:") }
        val large = buildString {
            append(original.substringBefore("END:VCALENDAR"))
            for (week in 1L..90L) {
                val day = java.time.LocalDate.of(2030, 3, 4).plusWeeks(week)
                    .format(java.time.format.DateTimeFormatter.BASIC_ISO_DATE)
                append("BEGIN:VEVENT\r\n$id\r\nDTSTAMP:20300301T100000Z\r\n")
                append("RECURRENCE-ID:${day}T080000Z\r\nDTSTART:${day}T090000Z\r\nDTEND:${day}T093000Z\r\n")
                append("SUMMARY:Change $week\r\nDESCRIPTION:$week").append("x".repeat(7500))
                append("\r\nEND:VEVENT\r\n")
            }
            append("END:VCALENDAR\r\n")
        }
        fake.itemPageSize = 1
        for (side in ownCalendars(original).toList()) {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.upload().outcome)
            side.onServer("Weekly") { setContent(large) }
            fixture.add(side.remote, timed("Later"))
            val held = side.upload(false)
            assertEquals(1, held.failed)
            assertEquals(listOf("Later", "Weekly"), held.rows.map { it.title }.sortedBy { it })
            side.onServer("Weekly") { setContent(original.replace("Weekly", "Fixed")) }
            val repaired = side.upload()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, repaired.outcome)
            assertEquals(listOf("Fixed", "Later"), repaired.rows.map { it.title }.sortedBy { it })
        }
    }

    @Test fun aLargeCalendarMatchesAndReportsItsTimes() {
        anOversizedSeriesUpdateDoesNotBlockLaterPages()
        val count = InstrumentationRegistry.getArguments().getString("listingEvents")?.toInt() ?: 60
        add(*Array(count) { if (it % 10 == 0) weekly("Weekly $it") else timed("Event $it") })
        val sides = fixture.timedOrder.map { Side(it) }
        val times = Bundle()
        val states = sides.mapIndexed { index, side ->
            side.sync().also { times.putLong("first${index}${side.label}Ms", side.lastMs) }
        }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, states[0].outcome)
        assertEquals(count, states[0].rows.size)
        for (state in states) assertEquals(states[0], state)
        add(timed("One more"))
        val updated = sides.mapIndexed { index, side ->
            side.sync().also { times.putLong("update${index}${side.label}Ms", side.lastMs) }
        }
        for (state in updated) assertEquals(updated[0], state)
        assertEquals(count + 1, updated[0].rows.size)
        times.putInt("events", count)
        // 2 is a report during a test. 0 would end it.
        instrumentation.sendStatus(2, times)
    }

    private data class Row(val syncId: String?, val title: String?, val start: Long, val end: String?,
        val duration: String?, val allDay: Int, val rule: String?, val zone: String?, val dirty: Long,
        val deleted: Int, val etag: String?)

    private data class State(val outcome: SyncManager.ProviderOutcome, val rows: List<Row>, val retry: Set<String>,
        val cached: Map<String, String>, val token: String?, val completed: Boolean)

    /** What a side's phone and its own server calendar hold after a sync, without the ids that differ by side. */
    private data class Uploaded(val outcome: SyncManager.ProviderOutcome, val rows: List<Row>, val server: List<String>,
        val sent: List<Int>, val failed: Int, val pendingCreates: Int, val upToDate: Boolean) {
        /** Sorted, with null for each deleted item at the end. */
        val titles get() = server.map { text -> text.lines().firstOrNull { it.startsWith("SUMMARY:") }?.removePrefix("SUMMARY:") }
            .sortedWith(nullsLast())
    }

    /** One device account with its own copy of [remote], synced through Kotlin or Rust. */
    private inner class Side(var rust: Boolean, val remote: Collection = this@RustSyncRuntimeTest.remote) {
        val label get() = if (rust) "Rust" else "Kotlin"
        val account = fixture.newAccount()
        private val settings = AccountSettings(context, account)
        private val cache = EtebaseLocalCache.getInstance(context, account.name)
        val calendar: LocalCalendar
        var lastMs = 0L
            private set
        var lastResult = SyncResult()
            private set
        /** Leaves the choice to the account's own switch, as in the app. */
        var bySwitch = false

        init {
            fixture.refreshCollections(account, settings)
            val cached = synchronized(cache) { cache.collectionGet(fixture.server.collectionManager, remote.uid) }
            LocalCalendar.create(account, provider, cached)
            calendar = checkNotNull(LocalCalendar.findByName(account, provider, LocalCalendar.Factory, remote.uid))
        }

        val batchPath = Regex(Regex.escape("collection/${remote.uid}/item/transaction/"))
        val listingPath = Regex(Regex.escape("collection/${remote.uid}/item/"))

        /** Syncs a side that has its server calendar to itself. [mirrored]: a success leaves the phone with what the server has. */
        fun upload(mirrored: Boolean = true, before: () -> Unit = {}): Uploaded {
            val earlier = fake.uploadSizes.size
            val state = sync(before)
            val sent = fake.uploadSizes.drop(earlier)
            val itemMgr = fixture.items(remote)
            val stored = fake.itemUids(remote.uid).map { itemMgr.fetch(it) }
            if (mirrored && state.outcome == SyncManager.ProviderOutcome.SUCCESS) {
                assertEquals("$label caches the server's revisions", stored.associate { it.uid to it.etag }, state.cached)
                assertEquals("$label stores the server's revisions", stored.filterNot { it.isDeleted }.associate { it.uid to it.etag },
                    state.rows.filter { it.syncId != null }.associate { it.syncId to it.etag })
            }
            return Uploaded(state.outcome, state.rows.map { it.copy(syncId = null, etag = null) }.sortedBy { it.toString() },
                stored.map { comparable(it).replace(account.name, "the owner") }.sorted(), sent, state.retry.size,
                synchronized(cache) {
                    state.rows.count { row -> row.syncId?.let { cache.pendingCreateLoad(remote.uid, it) } != null }
                },
                state.token == fake.itemStoken(remote.uid))
        }

        /** Rewrites the server's item of the event [title], or the only one that is no calendar. */
        fun onServer(title: String?, change: Item.() -> Unit) {
            val itemMgr = fixture.items(remote)
            val item = fake.itemUids(remote.uid).map { itemMgr.fetch(it) }.filterNot { it.isDeleted }.single {
                val lines = String(it.content, Charsets.UTF_8).lines()
                if (title == null) lines.none { line -> line == "BEGIN:VEVENT" } else "SUMMARY:$title" in lines
            }
            itemMgr.batch(arrayOf(item.apply(change)))
        }

        fun assertUnacknowledged() {
            val manager = fixture.items(remote)
            val uid = fake.itemUids(remote.uid).single()
            val accepted = manager.fetch(uid).etag
            val base = rows(calendar).single().etag
            assertTrue(base != null && base != accepted)
            assertEquals(base, synchronized(cache) { cache.itemEtag(manager, remote.uid, uid) })
        }

        fun advanceCacheOnly() {
            val manager = fixture.items(remote)
            val current = manager.fetch(fake.itemUids(remote.uid).single())
            synchronized(cache) {
                cache.itemSet(manager, remote.uid, current)
                cache.collectionSaveStoken(remote.uid, fake.itemStoken(remote.uid))
            }
        }

        fun truncateAttempt() {
            val generation = AccountManager.get(context).getUserData(account, AccountSettings.KEY_CREATION_ID)
            val uid = cache.uploadAttempts(remote.uid, generation).single()
            cache.uploadAttempt(remote.uid, uid, generation).writeBytes(byteArrayOf(1))
        }

        /** As after an update of the time-zone rules: the next sync lists the calendar from the start. */
        fun forgetTimeZoneReread() {
            calendar.update(ContentValues().apply { putNull(LocalCalendar.COLUMN_TIME_ZONE_REREAD) })
        }

        /** Everyone invited, by event. */
        fun people(): List<String> = checkNotNull(context.contentResolver.query(Attendees.CONTENT_URI,
            arrayOf(Events.TITLE, Attendees.ATTENDEE_EMAIL, Attendees.ATTENDEE_NAME, Attendees.ATTENDEE_STATUS, Attendees.ATTENDEE_TYPE,
                Attendees.ATTENDEE_RELATIONSHIP), "${Events.CALENDAR_ID}=?", arrayOf(calendar.id.toString()), null)).use {
            val people = mutableListOf<String>()
            while (it.moveToNext()) people += (0 until it.columnCount).joinToString("|") { column ->
                it.getString(column).orEmpty().replace(account.name, "the owner")
            }
            people.sorted()
        }

        fun invite(title: String, email: String) {
            checkNotNull(context.contentResolver.insert(Attendees.CONTENT_URI, ContentValues().apply {
                put(Attendees.EVENT_ID, ContentUris.parseId(uriOf(title)))
                put(Attendees.ATTENDEE_EMAIL, email)
                put(Attendees.ATTENDEE_RELATIONSHIP, Attendees.RELATIONSHIP_ATTENDEE)
                put(Attendees.ATTENDEE_TYPE, Attendees.TYPE_REQUIRED)
                put(Attendees.ATTENDEE_STATUS, Attendees.ATTENDEE_STATUS_INVITED)
            }))
        }

        private fun uriOf(title: String): Uri = ContentUris.withAppendedId(Events.CONTENT_URI,
            checkNotNull(context.contentResolver.query(Events.CONTENT_URI, arrayOf(Events._ID),
                "${Events.CALENDAR_ID}=? AND ${Events.TITLE}=? AND ${Events.ORIGINAL_ID} IS NULL",
                arrayOf(calendar.id.toString(), title), null)).use {
                assertTrue("$label has the event $title", it.moveToFirst())
                it.getLong(0)
            })

        // As a calendar app does it, so the provider marks the rows itself.
        fun rename(title: String, to: String) = assertEquals(1, context.contentResolver.update(uriOf(title),
            ContentValues().apply { put(Events.TITLE, to) }, null, null))

        fun remove(title: String) = assertEquals(1, context.contentResolver.delete(uriOf(title), null, null))

        fun insert(title: String, more: ContentValues.() -> Unit = {}) {
            checkNotNull(context.contentResolver.insert(Events.CONTENT_URI, ContentValues().apply {
                put(Events.CALENDAR_ID, calendar.id)
                put(Events.TITLE, title)
                put(Events.DTSTART, START)
                put(Events.DTEND, START + 3_600_000)
                put(Events.EVENT_TIMEZONE, "UTC")
                more()
            }))
        }

        /** Changes the occurrence [weeks] after the first one of the series. */
        fun changeOccurrence(title: String, weeks: Int, change: ContentValues.() -> Unit) {
            val master = uriOf(title)
            val first = checkNotNull(context.contentResolver.query(master, arrayOf(Events.DTSTART), null, null, null)).use {
                assertTrue(it.moveToFirst())
                it.getLong(0)
            }
            checkNotNull(context.contentResolver.insert(
                ContentUris.withAppendedId(Events.CONTENT_EXCEPTION_URI, ContentUris.parseId(master)),
                ContentValues().apply {
                    put(Events.ORIGINAL_INSTANCE_TIME, first + weeks * 7 * 86_400_000L)
                    change()
                }))
        }

        fun sync(before: () -> Unit = {}): State {
            // As a real sync does first, so the run knows the calendar's newest token.
            fixture.refreshCollections(account, settings)
            before()
            val started = SystemClock.elapsedRealtime()
            lastResult = SyncResult()
            val run = {
                CalendarSyncManager(context, account, settings, Bundle(), CalendarContract.AUTHORITY, lastResult,
                    calendar, fake.baseUrl.toHttpUrl()).use { it.performSync() }
            }
            val outcome = if (bySwitch) run() else fixture.run(rust, run)
            lastMs = SystemClock.elapsedRealtime() - started
            return synchronized(cache) {
                State(outcome, rows(calendar), cache.failedItems(remote.uid),
                    cache.itemList(fixture.items(remote), remote.uid, withDeleted = true).associate { it.item.uid to it.item.etag },
                    cache.collectionLoadStoken(remote.uid), calendar.timeZoneRereadDone())
            }
        }
    }

    private fun pair() = Side(false) to Side(true)

    /** Both sides start with [contents], each on a server calendar of its own. */
    private fun ownCalendars(vararg contents: String): Pair<Side, Side> {
        fun side(rust: Boolean) = Side(rust, newCalendar().also { fixture.add(it, *contents) })
        return side(false) to side(true)
    }

    private fun upload(kotlin: Side, rust: Side, mirrored: Boolean = true, before: (Side) -> Unit = {}): Uploaded {
        val expected = kotlin.upload(mirrored) { before(kotlin) }
        assertEquals(expected, rust.upload(mirrored) { before(rust) })
        assertEquals("every scripted answer was used", 0, fake.pendingAnswers())
        return expected
    }

    /** Syncs each side and does [change] while the request that [hold] parks is under way. */
    private fun during(sides: Pair<Side, Side>, hold: (Side) -> FakeEtebaseServer.Hold, mirrored: Boolean = true,
        change: (Side, FakeEtebaseServer.Hold) -> Unit): Uploaded {
        val executor = Executors.newSingleThreadExecutor()
        try {
            val results = sides.toList().map { side ->
                val parked = hold(side)
                val run = executor.submit<Uploaded> { side.upload(mirrored) }
                parked.awaitArrival()
                change(side, parked)
                parked.release()
                run.get(60, TimeUnit.SECONDS)
            }
            assertEquals(results[0], results[1])
            return results[0]
        } finally {
            fake.releaseAll()
            executor.shutdownNow()
        }
    }

    /** The events this app asks about sending invitations for. A notification takes a moment to show. */
    private fun titlesOfInvitations(notifications: NotificationManager): List<String> {
        val question = context.getString(R.string.sync_calendar_attendees_notification_content)
        val deadline = SystemClock.elapsedRealtime() + 5_000
        while (true) {
            val titles = notifications.activeNotifications.map { it.notification.extras }
                .filter { it.getCharSequence(Notification.EXTRA_TEXT)?.toString() == question }
                .map { it.getCharSequence(Notification.EXTRA_TITLE).toString() }.sorted()
            if (titles.isNotEmpty() || SystemClock.elapsedRealtime() > deadline) return titles
            SystemClock.sleep(50)
        }
    }

    /** The parts of an event the two sides must agree on. */
    private fun comparable(item: Item): String = if (item.isDeleted) "deleted" else
        String(item.content, Charsets.UTF_8).replace(Regex("\r?\n[ \t]"), "").lines().filter { line -> COMPARED.any(line::startsWith) }.joinToString("\n")

    private fun both(kotlin: Side, rust: Side, before: () -> Unit = {}): State {
        val expected = kotlin.sync(before)
        assertEquals(expected, rust.sync(before))
        assertEquals("every scripted answer was used", 0, fake.pendingAnswers())
        return expected
    }

    private fun add(vararg contents: String): List<Item> = fixture.add(remote, *contents)

    private fun change(item: Item, content: String) {
        val itemMgr = items
        itemMgr.batch(arrayOf(itemMgr.fetch(item.uid).apply { setContent(content) }))
    }

    private fun delete(item: Item) {
        val itemMgr = items
        itemMgr.batch(arrayOf(itemMgr.fetch(item.uid).apply { delete() }))
    }

    private var uid = 0

    private fun event(vararg lines: String) = (listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:synthetic", "BEGIN:VEVENT",
        "UID:listing-${uid++}@example.invalid", "DTSTAMP:20300301T100000Z") + lines +
        listOf("END:VEVENT", "END:VCALENDAR")).joinToString("\r\n", postfix = "\r\n")

    private fun timed(title: String, vararg more: String) =
        event("DTSTART:20300301T120000Z", "DTEND:20300301T130000Z", "SUMMARY:$title", *more)

    private fun allDay(title: String) =
        event("DTSTART;VALUE=DATE:20300302", "DTEND;VALUE=DATE:20300303", "SUMMARY:$title")

    private fun weekly(title: String) =
        event("DTSTART:20300304T080000Z", "DTEND:20300304T083000Z", "RRULE:FREQ=WEEKLY;COUNT=8", "SUMMARY:$title")

    private fun editAsCalendarApp(side: Side, syncId: String, title: String) {
        val id = checkNotNull(side.calendar.findByFilename(syncId)?.id)
        assertEquals(1, context.contentResolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, id),
            ContentValues().apply { put(Events.TITLE, title) }, null, null))
    }

    private fun rows(calendar: LocalCalendar): List<Row> =
        checkNotNull(provider.query(asSyncAdapter(Events.CONTENT_URI, calendar.account),
            arrayOf(Events._SYNC_ID, Events.TITLE, Events.DTSTART, Events.DTEND, Events.DURATION, Events.ALL_DAY, Events.RRULE,
                Events.EVENT_TIMEZONE, Events.DIRTY, Events.DELETED, LocalEvent.COLUMN_ETAG),
            "${Events.CALENDAR_ID}=?", arrayOf(calendar.id.toString()), Events._SYNC_ID)).use {
            val rows = mutableListOf<Row>()
            while (it.moveToNext()) rows += Row(it.getString(0), it.getString(1), it.getLong(2), it.getString(3),
                it.getString(4), it.getInt(5), it.getString(6), it.getString(7), it.getLong(8), it.getInt(9), it.getString(10))
            rows
        }

    private fun asSyncAdapter(uri: Uri, account: Account): Uri = uri.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type)
        .build()

    companion object {
        private val COMPARED = listOf("BEGIN:VEVENT", "SUMMARY", "DTSTART", "DTEND", "DURATION", "RRULE", "EXDATE", "RECURRENCE-ID",
            "SEQUENCE", "STATUS", "ORGANIZER", "ATTENDEE")
        private const val START = 1_900_000_000_000L
    }
}
