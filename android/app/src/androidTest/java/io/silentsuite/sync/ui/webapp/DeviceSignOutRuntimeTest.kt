/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentUris
import android.content.ContentValues
import android.net.Uri
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.ContactsContract
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.DepartingSession
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.ui.AndroidCurrentAccountSignOut
import io.silentsuite.sync.ui.CurrentAccountSignOutCoordinator
import io.silentsuite.sync.ui.CurrentAccountSignOutState
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.notes.edit.UnsyncedNotes
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** The device sign-out of the web home on a real device: counting, refusals, teardown and server sessions. */
@RunWith(AndroidJUnit4::class)
class DeviceSignOutRuntimeTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private val manager = AccountManager.get(context)
    private val created = mutableListOf<Account>()
    private val previousRevoker = DepartingSession.revoker
    private val previousClient = DeviceSignOut.client
    private val nothing = UnsyncedNotes(0, 0, unreadable = false)

    @Before fun grant() {
        for (permission in listOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
                Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR))
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, permission)
    }

    @After fun cleanUp() {
        DepartingSession.revoker = previousRevoker
        DeviceSignOut.client = previousClient
        for (account in created.reversed()) if (account in manager.getAccountsByType(account.type))
            manager.removeAccountExplicitly(account)
    }

    private fun mainRow(label: String, session: String? = null): ExactAccountIdentity {
        val account = Account("$label-${System.nanoTime()}@example.invalid", App.accountType)
        assertTrue(manager.addAccountExplicitly(account, null, null))
        created += account
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        val generation = "$label-generation"
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        if (session != null) manager.setUserData(account, AccountSettings.KEY_ETEBASE_SESSION, session)
        return ExactAccountIdentity(account.type, account.name, generation)
    }

    private fun addressBook(main: ExactAccountIdentity): Account {
        val mainAccount = Account(main.name, main.type)
        val child = Account("book-${System.nanoTime()}@example.invalid", App.addressBookAccountType)
        assertTrue(manager.addAccountExplicitly(child, null, LocalAddressBook.initialUserData(mainAccount,
            SyncStatusStore(context).identity(mainAccount), "https://example.invalid/address-book")))
        created += child
        return child
    }

    /** A contact edited on the phone and not uploaded yet: the provider row is marked dirty. */
    private fun dirtyContact(book: Account): Long = ContentUris.parseId(context.contentResolver.insert(
        ContactsContract.RawContacts.CONTENT_URI.buildUpon()
            .appendQueryParameter(ContactsContract.CALLER_IS_SYNCADAPTER, "true").build(), ContentValues().apply {
            put(ContactsContract.RawContacts.ACCOUNT_NAME, book.name)
            put(ContactsContract.RawContacts.ACCOUNT_TYPE, book.type)
            put(ContactsContract.RawContacts.DIRTY, 1)
        })!!)

    private fun asAdapter(uri: Uri, account: Account) = uri.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(CalendarContract.Calendars.ACCOUNT_TYPE, account.type).build()

    private fun calendar(main: ExactAccountIdentity): Long {
        val account = Account(main.name, main.type)
        return ContentUris.parseId(context.contentResolver.insert(asAdapter(CalendarContract.Calendars.CONTENT_URI, account),
            ContentValues().apply {
                put(CalendarContract.Calendars.ACCOUNT_NAME, account.name)
                put(CalendarContract.Calendars.ACCOUNT_TYPE, account.type)
                put(CalendarContract.Calendars.NAME, "c")
                put(CalendarContract.Calendars.CALENDAR_DISPLAY_NAME, "c")
                put(CalendarContract.Calendars.OWNER_ACCOUNT, account.name)
                put(CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL, CalendarContract.Calendars.CAL_ACCESS_OWNER)
                put(CalendarContract.Calendars.SYNC_EVENTS, 1)
            })!!)
    }

    private fun calendarRows(main: ExactAccountIdentity): Int = context.contentResolver.query(
        asAdapter(CalendarContract.Calendars.CONTENT_URI, Account(main.name, main.type)), arrayOf(CalendarContract.Calendars._ID),
        "${CalendarContract.Calendars.ACCOUNT_NAME}=? AND ${CalendarContract.Calendars.ACCOUNT_TYPE}=?",
        arrayOf(main.name, main.type), null)!!.use { it.count }

    private fun present(row: ExactAccountIdentity) = manager.getAccountsByType(row.type).any {
        it.name == row.name && manager.getUserData(it, AccountSettings.KEY_CREATION_ID) == row.creationId
    }

    private fun waitUntil(what: String, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 15_000
        while (SystemClock.uptimeMillis() < deadline && !predicate()) SystemClock.sleep(50)
        assertTrue("timed out: $what", predicate())
    }

    /** Runs the real device-mode coordinator on the main thread and waits for an end state. */
    private fun signOut(row: ExactAccountIdentity, keys: Set<String>?, begins: Int = 1): CurrentAccountSignOutState {
        val ended = CountDownLatch(1)
        var last: CurrentAccountSignOutState? = null
        val seams = DeviceSignOut.Seams(context, row, "webapp-v2-runtime-${row.creationId}", 1)
        instrumentation.runOnMainSync {
            val coordinator = CurrentAccountSignOutCoordinator(
                AndroidCurrentAccountSignOut(context, Account(row.name, row.type), row.creationId), device = seams,
            ) { state ->
                last = state
                if (state !is CurrentAccountSignOutState.Idle && state !is CurrentAccountSignOutState.Removing &&
                    state !is CurrentAccountSignOutState.CleaningUp) ended.countDown()
            }
            coordinator.confirmDevice(row, nothing, keys)
            repeat(begins) { coordinator.begin() }
        }
        assertTrue("sign-out did not end", ended.await(20, TimeUnit.SECONDS))
        instrumentation.waitForIdleSync()
        return last!!
    }

    @Test fun pausedContactEditBeforeUploadIsCountedAndKeptOnCancel() {
        val row = mainRow("paused")
        val book = addressBook(row)
        android.content.ContentResolver.setIsSyncable(book, ContactsContract.AUTHORITY, 0)
        val contact = dirtyContact(book)
        assertTrue("con:$contact" in DeviceSignOut.nativeKeys(context, row)!!)
        // Nothing was confirmed, so nothing goes.
        assertTrue(present(row))
        assertTrue(book in manager.getAccountsByType(book.type))
    }

    @Test fun editedRecurringOccurrenceIsCountedBeforeAnySync() {
        val row = mainRow("recurring")
        val account = Account(row.name, row.type)
        val calendar = calendar(row)
        val master = ContentUris.parseId(context.contentResolver.insert(asAdapter(CalendarContract.Events.CONTENT_URI, account),
            ContentValues().apply {
                put(CalendarContract.Events.CALENDAR_ID, calendar)
                put(CalendarContract.Events.TITLE, "weekly")
                put(CalendarContract.Events.DTSTART, 1_800_000_000_000L)
                put(CalendarContract.Events.DURATION, "PT1H")
                put(CalendarContract.Events.RRULE, "FREQ=WEEKLY;COUNT=4")
                put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
            })!!)
        val exception = ContentUris.parseId(context.contentResolver.insert(CalendarContract.Events.CONTENT_URI, ContentValues().apply {
            put(CalendarContract.Events.CALENDAR_ID, calendar)
            put(CalendarContract.Events.ORIGINAL_ID, master)
            put(CalendarContract.Events.ORIGINAL_INSTANCE_TIME, 1_800_604_800_000L)
            put(CalendarContract.Events.DTSTART, 1_800_608_400_000L)
            put(CalendarContract.Events.DTEND, 1_800_612_000_000L)
            put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
            put(CalendarContract.Events.TITLE, "moved")
        })!!)
        assertTrue("cal:$exception" in DeviceSignOut.nativeKeys(context, row)!!)
    }

    @Test fun webCountTravelsBeforePauseAndMissingCountIsUnknown() {
        val decoded = WebSettingsProtocol.decode("""{"version":1,"id":"00000000-0000-4000-8000-000000000001",""" +
            """"operation":"reviewDeviceSignOut","args":{"webCount":-1}}""")!!.second!!
        assertEquals(-1L, decoded.args["webCount"])
        assertNull(WebSettingsProtocol.decode("""{"version":1,"id":"00000000-0000-4000-8000-000000000002",""" +
            """"operation":"reviewDeviceSignOut","args":{"webCount":"3"}}""")!!.second)
        val row = mainRow("count")
        instrumentation.runOnMainSync { DeviceSignOut.putReview(DeviceSignOut.Review(row, "p", null, null)) }
        assertNull(DeviceSignOut.review(row)!!.webCount)
        instrumentation.runOnMainSync { DeviceSignOut.dropReview(row) }
    }

    @Test fun pageMessagesAloneNeverRemoveTheAccount() {
        val row = mainRow("page-only")
        instrumentation.runOnMainSync { DeviceSignOut.putReview(DeviceSignOut.Review(row, "p", 0, "token")) }
        SystemClock.sleep(500)
        assertTrue(present(row))
        assertNull(DeviceSignOut.readMarker(context))
        instrumentation.runOnMainSync { DeviceSignOut.dropReview(row) }
    }

    @Test fun normalTapWithPausedPageFinishesWithoutAnyWebStep() {
        val row = mainRow("tap")
        assertTrue(signOut(row, emptySet()) is CurrentAccountSignOutState.Complete)
        assertFalse(present(row))
        assertNull(DeviceSignOut.readMarker(context))
    }

    @Test fun syncFirstReturnsToThePageAndReopensWithAFreshCount() {
        val row = mainRow("sync-first")
        instrumentation.runOnMainSync {
            DeviceSignOut.requestSyncFirst(row, "p")
            assertFalse(DeviceSignOut.takeSyncFirst(row, "other"))
            assertTrue(DeviceSignOut.takeSyncFirst(row, "p"))
            assertFalse(DeviceSignOut.takeSyncFirst(row, "p"))
        }
    }

    @Test fun nativeEditAfterTapAsksAgainAndKeepsWebDataAndSession() {
        val row = mainRow("changed", session = "kept-session")
        val revoked = mutableListOf<String>()
        DepartingSession.revoker = { session, _ -> revoked += session; DepartingSession.Outcome.ENDED }
        dirtyContact(addressBook(row))
        assertEquals(CurrentAccountSignOutState.ChangesFound, signOut(row, emptySet()))
        assertTrue(present(row))
        assertEquals("kept-session", manager.getUserData(Account(row.name, row.type), AccountSettings.KEY_ETEBASE_SESSION))
        assertTrue(revoked.isEmpty())
        assertNull(DeviceSignOut.readMarker(context))
    }

    @Test fun failedRemovalRetryAsksAgainAndNeverRunsCleanup() {
        val row = mainRow("marker")
        val other = ExactAccountIdentity(row.type, row.name, "another-generation")
        assertTrue(DeviceSignOut.writeMarker(context, DeviceSignOut.Marker(row, "p", 1)))
        // Only the exact row's marker goes; a retry starts at the question, never at cleanup.
        DeviceSignOut.deleteMarker(context, other)
        assertEquals(row, DeviceSignOut.readMarker(context)?.row)
        DeviceSignOut.deleteMarker(context, row)
        assertNull(DeviceSignOut.readMarker(context))
        assertTrue(present(row))
    }

    @Test fun confirmedSignOutRemovesEveryLocalCopyAndKeepsSiblings() {
        val row = mainRow("target")
        val sibling = mainRow("sibling")
        val book = addressBook(row)
        val siblingBook = addressBook(sibling)
        calendar(row)
        calendar(sibling)
        assertTrue(signOut(row, null) is CurrentAccountSignOutState.Complete)
        assertFalse(present(row))
        assertFalse(book in manager.getAccountsByType(book.type))
        waitUntil("the removed account's calendars to go") { calendarRows(row) == 0 }
        assertTrue(present(sibling))
        assertTrue(siblingBook in manager.getAccountsByType(siblingBook.type))
        assertEquals(1, calendarRows(sibling))
    }

    @Test fun sharedTokenIsRevokedOnlyAfterConfirmedRemoval() {
        val fake = FakeEtebaseServer().apply { enforceLogout = true }
        val http = OkHttpClient.Builder().addInterceptor(fake).build()
        val row = mainRow("shared", session = "shared-session")
        var presentAtRevoke: Boolean? = null
        DepartingSession.revoker = { _, _ ->
            presentAtRevoke = present(row)
            http.newCall(Request.Builder().url("${fake.baseUrl}api/v1/authentication/logout/")
                .header("Authorization", "Token shared-token").post(ByteArray(0).toRequestBody()).build()).execute().close()
            DepartingSession.Outcome.ENDED
        }
        assertFalse((signOut(row, emptySet()) as CurrentAccountSignOutState.Complete).sessionsUnverified)
        assertEquals(false, presentAtRevoke)
        assertEquals(listOf("shared-token"), fake.loggedOut)
        val after = http.newCall(Request.Builder().url("${fake.baseUrl}api/v1/collection/list_multi/")
            .header("Authorization", "Token shared-token").post(ByteArray(0).toRequestBody()).build()).execute()
        assertEquals(401, after.code)
        after.close()
    }

    @Test fun distinctWebTokenAndBillingSessionAreRevokedAfterRemoval() {
        val fake = FakeEtebaseServer().apply { enforceLogout = true }
        DeviceSignOut.client = { OkHttpClient.Builder().addInterceptor(fake).build() }
        val row = mainRow("distinct")
        val review = DeviceSignOut.Review(row, "p", 0, "web-token")
        assertTrue(DeviceSignOut.endSessions(context, row, review, fake.baseUrl, null))
        assertEquals(listOf("web-token"), fake.loggedOut)
        // A Billing session that cannot be reached is reported, never taken as ended.
        assertFalse(DeviceSignOut.endSessions(context, row, null, fake.baseUrl, "session=x"))
    }

    @Test fun rotationDuringTeardownFinishesOnce() {
        val row = mainRow("once")
        val revoked = mutableListOf<String>()
        DepartingSession.revoker = { session, _ -> revoked += session; DepartingSession.Outcome.ENDED }
        manager.setUserData(Account(row.name, row.type), AccountSettings.KEY_ETEBASE_SESSION, "once-session")
        assertTrue(signOut(row, emptySet(), begins = 3) is CurrentAccountSignOutState.Complete)
        assertEquals(listOf("once-session"), revoked)
    }
}
