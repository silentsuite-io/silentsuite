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
import android.app.Application
import android.app.NotificationManager
import android.content.ContentUris
import android.content.ContentValues
import android.content.Intent
import android.database.sqlite.SQLiteDatabase
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.ContactsContract
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.etebase.client.Account as EtebaseAccount
import com.etebase.client.Client
import com.etebase.client.User
import io.silentsuite.sync.AccountSessionStore
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.DepartingSession
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.SessionBlob
import io.silentsuite.sync.SessionGrant
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalContact
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.resource.UPLOAD_MARKER_PREFIX
import io.silentsuite.sync.syncadapter.SyncNotification
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.AndroidCurrentAccountSignOut
import io.silentsuite.sync.ui.CurrentAccountSignOutState
import io.silentsuite.sync.ui.CurrentAccountSignOutViewModel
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
import java.io.File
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
        assertTrue("Could not create main row", manager.addAccountExplicitly(account, null, null))
        created += account
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        val generation = "$label-generation"
        assertTrue("Could not store main row generation",
            AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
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
    private fun dirtyContact(book: Account, dirty: Int = 1, marker: String? = null): Long = ContentUris.parseId(context.contentResolver.insert(
        ContactsContract.RawContacts.CONTENT_URI.buildUpon()
            .appendQueryParameter(ContactsContract.CALLER_IS_SYNCADAPTER, "true").build(), ContentValues().apply {
            put(ContactsContract.RawContacts.ACCOUNT_NAME, book.name)
            put(ContactsContract.RawContacts.ACCOUNT_TYPE, book.type)
            put(ContactsContract.RawContacts.DIRTY, dirty)
            put(LocalContact.COLUMN_UPLOAD, marker)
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

    private fun waitUntil(what: String, timeoutMs: Long = 15_000, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMs
        while (SystemClock.uptimeMillis() < deadline && !predicate()) SystemClock.sleep(50)
        assertTrue("timed out: $what", predicate())
    }

    // Use the app's IO dispatcher: awaiting logout inline blocks the main-thread certificate service binding.
    private fun signOut(row: ExactAccountIdentity, keys: Set<String>?, begins: Int = 1, reviewed: Boolean = false,
                        profile: String = "webapp-v2-runtime-${row.creationId}"): CurrentAccountSignOutState {
        val store = ViewModelStore()
        lateinit var model: CurrentAccountSignOutViewModel
        try {
            instrumentation.runOnMainSync {
                val factory = ViewModelProvider.AndroidViewModelFactory(context.applicationContext as Application)
                model = ViewModelProvider(store, factory)[CurrentAccountSignOutViewModel::class.java]
                if (reviewed) DeviceSignOut.putReview(DeviceSignOut.Review(row, profile, 0, null))
                val seams = DeviceSignOut.Seams(context, row, profile, 1)
                model.initialize(Account(row.name, row.type), row.creationId, seams)
                model.confirmDevice(nothing, keys)
                repeat(begins) { model.begin() }
            }
            waitUntil("sign-out to end", timeoutMs = 20_000) {
                val state = model.state.value
                state != null && state !is CurrentAccountSignOutState.Idle &&
                    state !is CurrentAccountSignOutState.Removing && state !is CurrentAccountSignOutState.CleaningUp
            }
            instrumentation.waitForIdleSync()
            return requireNotNull(model.state.value)
        } finally {
            instrumentation.runOnMainSync { store.clear() }
        }
    }

    @Test fun pausedContactEditBeforeUploadIsCountedAndKeptOnCancel() {
        val row = mainRow("paused")
        val book = addressBook(row)
        android.content.ContentResolver.setIsSyncable(book, ContactsContract.AUTHORITY, 0)
        val contact = dirtyContact(book)
        assertTrue("con:$contact" in DeviceSignOut.nativeKeys(context, row)!!)
        // An upload clears the dirty flag before it sends. One that never finished is still only on the phone.
        val interrupted = dirtyContact(book, dirty = 0, marker = "${UPLOAD_MARKER_PREFIX}one")
        val clean = dirtyContact(book, dirty = 0)
        assertEquals(setOf("con:$contact", "con:$interrupted"), DeviceSignOut.nativeKeys(context, row))
        assertFalse("con:$clean" in DeviceSignOut.nativeKeys(context, row)!!)
        fun waiting() = UnsentPhoneCopies.count(context, row, SystemSyncPolicy.Type.CONTACTS, "https://example.invalid/address-book", null)
        assertEquals(2, waiting())
        // A switch to web-only after the edit keeps the copy: once the pause has settled it is still counted.
        val account = Account(row.name, row.type)
        val policy = SystemSyncPolicy(context)
        val switched = policy.setMode(account, row.creationId, SystemSyncPolicy.Type.CONTACTS, SystemSyncPolicy.Mode.WEB_ONLY)
        assertTrue("could not switch Contacts to web-only: $switched",
            switched in setOf(SystemSyncPolicy.Result.APPLIED, SystemSyncPolicy.Result.WAITING))
        val deadline = SystemClock.uptimeMillis() + 10_000
        var settled = policy.read(account, row.creationId)?.types?.get(SystemSyncPolicy.Type.CONTACTS)
        while (settled?.waiting != false && SystemClock.uptimeMillis() < deadline) {
            SystemClock.sleep(100)
            settled = policy.read(account, row.creationId)?.types?.get(SystemSyncPolicy.Type.CONTACTS)
        }
        assertEquals(SystemSyncPolicy.Mode.WEB_ONLY, settled?.mode)
        assertEquals("the pause did not settle", false, settled?.waiting)
        assertEquals("a paused copy is never sent, so it refuses no delete", 0, waiting())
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

        // The same for an event whose upload never finished, and for changes a connected calendar kept outside its rows.
        fun syncedEvent(marker: String?) = ContentUris.parseId(context.contentResolver.insert(
            asAdapter(CalendarContract.Events.CONTENT_URI, account), ContentValues().apply {
                put(CalendarContract.Events.CALENDAR_ID, calendar)
                put(CalendarContract.Events.TITLE, "single")
                put(CalendarContract.Events.DTSTART, 1_800_000_000_000L)
                put(CalendarContract.Events.DTEND, 1_800_003_600_000L)
                put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
                put(CalendarContract.Events.DIRTY, 0)
                put(LocalEvent.COLUMN_UPLOAD, marker)
            })!!)
        val interrupted = syncedEvent("${UPLOAD_MARKER_PREFIX}one")
        val clean = syncedEvent(null)
        assertTrue("cal:$interrupted" in DeviceSignOut.nativeKeys(context, row)!!)
        assertFalse("cal:$clean" in DeviceSignOut.nativeKeys(context, row)!!)
        val before = DeviceSignOut.nativeKeys(context, row)!!
        fun waiting(uid: String, item: String? = null) =
            UnsentPhoneCopies.count(context, row, SystemSyncPolicy.Type.CALENDAR, uid, item)
        assertEquals(before.size, waiting("c"))
        assertEquals(0, waiting("another"))
        assertEquals(0, waiting("c", "another-entry"))
        val hosted = File(EtebaseLocalCache.hostedDraftsDirectory(context, row.name), "binding/source")
        val linked = EtebaseLocalCache.linkedDirectory(context, row.name, "https://example.invalid/", row.creationId)
        try {
            for (directory in listOf(hosted, linked)) assertTrue(directory.mkdirs() || directory.isDirectory)
            File(hosted.parentFile, "key").writeText("key")
            File(hosted, "900000001").writeText("sealed")
            File(hosted, "900000002.bak").writeText("sealed")
            val journal = File(linked, "calendar.db")
            SQLiteDatabase.openOrCreateDatabase(journal, null).use {
                it.execSQL("CREATE TABLE drafts (uid TEXT, rowId INTEGER)")
                it.execSQL("CREATE TABLE edits (uid TEXT, rowId INTEGER, status TEXT)")
                it.execSQL("INSERT INTO drafts VALUES('kept',NULL),('bound',900000003)")
                it.execSQL("INSERT INTO edits VALUES('old',-1,'superseded'),('open',900000004,'conflict')")
            }
            assertEquals(before + setOf("cal:900000001", "cal:900000002", "cal:900000003", "cal:900000004", "link:calendar.db:kept"),
                DeviceSignOut.nativeKeys(context, row))
            // A file that cannot be read is an unknown count, never none, and it stays.
            val broken = File(linked, "broken.db").apply { writeText("not a database, and long enough to be read as one".repeat(40)) }
            assertNull(DeviceSignOut.nativeKeys(context, row))
            assertTrue(broken.length() > 0)
        } finally {
            EtebaseLocalCache.clearUserCache(context, row.name)
        }
        assertEquals(before, DeviceSignOut.nativeKeys(context, row))
    }

    @Test fun webCountTravelsBeforePauseAndMissingCountIsUnknown() {
        val decoded = WebSettingsProtocol.decode("""{"version":1,"id":"00000000-0000-4000-8000-000000000001",""" +
            """"operation":"reviewDeviceSignOut","args":{"webCount":-1}}""")!!.second!!
        assertEquals(-1L, decoded.args["webCount"])
        assertNull(WebSettingsProtocol.decode("""{"version":1,"id":"00000000-0000-4000-8000-000000000002",""" +
            """"operation":"reviewDeviceSignOut","args":{"webCount":"3"}}""")!!.second)
        fun count(args: String) = WebSettingsProtocol.decode("""{"version":1,"id":"00000000-0000-4000-8000-000000000003",""" +
            """"operation":"readSignOutCount","args":$args}""")!!.second
        assertEquals("a", count("""{"type":"tasks","uid":"list","item":"a"}""")!!.string("item"))
        assertEquals(emptyMap<String, Any>(), count("{}")!!.args)
        for (args in listOf("""{"type":"notes","uid":"list"}""", """{"type":"tasks"}""", """{"type":"tasks","uid":"a/b"}"""))
            assertNull(count(args))
        val row = mainRow("count")
        instrumentation.runOnMainSync { DeviceSignOut.putReview(DeviceSignOut.Review(row, "p", null, null)) }
        assertNull(DeviceSignOut.review(row)!!.webCount)
        instrumentation.runOnMainSync { DeviceSignOut.dropReview(row) }
    }

    @Test fun pageMessagesAloneNeverRemoveTheAccount() {
        val row = mainRow("page-only")
        // Exercise a failed read without touching the app's ledger. A successful retry must still check ownership.
        val dir = java.io.File(context.cacheDir, "ledger-${System.nanoTime()}")
        assertTrue(dir.mkdirs())
        try {
            val file = java.io.File(dir, "web_profiles")
            file.writeText("{")
            val calendar = WebCalendar(object : android.content.ContextWrapper(context) {
                override fun getNoBackupFilesDir() = dir
            })
            assertFalse(calendar.allowsRemoval(row))
            assertNull(calendar.records())
            assertEquals("{", file.readText())
            val kept = WebCalendarProfile("webapp-v2-" + "a".repeat(32), row, 1, WebCalendarProfileState.KEPT, 1)
            WebCalendarLedgerFile(file).save(WebCalendarLedger(1, listOf(kept)))
            assertEquals(kept, calendar.ownProfile(row))
            assertFalse(calendar.allowsRemoval(row))
            assertTrue(present(row))
        } finally {
            dir.deleteRecursively()
        }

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

        // An interrupted removal retries a failed cache wipe on the next launch.
        val marker = DeviceSignOut.Marker(row, DeviceSignOut.NO_PROFILE, 0)
        val cache = io.silentsuite.sync.EtebaseLocalCache.getInstance(context, row.name)
        val directory = cache.replicaDirectory("test", null)
        val pending = java.io.File(directory, "pending.db")
        fun restart() {
            val worker = requireNotNull(DeviceSignOut.finishIfRowGone(context))
            worker.join(15_000)
            assertFalse(worker.isAlive)
        }
        try {
            pending.writeText("pending")
            assertTrue(directory.setWritable(false))
            assertTrue(DeviceSignOut.writeMarker(context, marker))
            restart()
            assertTrue(pending.exists())
            assertEquals(marker, DeviceSignOut.readMarker(context))
        } finally {
            directory.setWritable(true)
        }
        restart()
        assertFalse(directory.exists())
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
        val book = addressBook(row)
        val contact = dirtyContact(book)
        // A successful insert alone does not establish that the account-scoped
        // inventory sees the edit while Android is processing account changes.
        fun assertPendingContact(stage: String) {
            assertTrue("$stage: address book disappeared", book in manager.getAccountsByType(book.type))
            val uri = ContentUris.withAppendedId(ContactsContract.RawContacts.CONTENT_URI, contact)
            val columns = arrayOf(ContactsContract.RawContacts.ACCOUNT_NAME, ContactsContract.RawContacts.ACCOUNT_TYPE,
                ContactsContract.RawContacts.DIRTY)
            requireNotNull(context.contentResolver.query(uri, columns, null, null, null)).use { cursor ->
                assertTrue("$stage: provider contact missing", cursor.moveToFirst())
                assertTrue("$stage: wrong address book", cursor.getString(0) == book.name && cursor.getString(1) == book.type)
                assertTrue("$stage: provider edit no longer pending", cursor.getInt(2) != 0)
            }
            val keys = requireNotNull(DeviceSignOut.nativeKeys(context, row)) { "$stage: inventory unreadable" }
            assertTrue("$stage: contact missing from pending edits", "con:$contact" in keys)
        }
        assertPendingContact("Before sign-out")
        assertEquals(CurrentAccountSignOutState.ChangesFound, signOut(row, emptySet()))
        assertTrue(present(row))
        assertPendingContact("After refusal")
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
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU)
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        val notifications = context.getSystemService(NotificationManager::class.java)
        fun posted() = notifications.activeNotifications.mapNotNull { it.tag }.filter { it.startsWith("sign-out-") }.toSet()
        for (owner in listOf(row, sibling)) SyncNotification(context, "sign-out-${owner.creationId}", 11, owner.name)
            .notify("Calendar", owner.name, null, Intent(context, WebAppActivity::class.java))
        SyncNotification(context, "sign-out-error", 10).apply {
            setThrowable(IllegalStateException("test"), ContactsContract.AUTHORITY)
            setAccount(book, row.creationId)
            notify("Contacts", "test")
        }
        waitUntil("the notifications to show") { posted().size == 3 }
        assertTrue(signOut(row, null) is CurrentAccountSignOutState.Complete)
        assertFalse(present(row))
        assertFalse(book in manager.getAccountsByType(book.type))
        waitUntil("the removed account's calendars to go") { calendarRows(row) == 0 }
        assertTrue(present(sibling))
        assertTrue(siblingBook in manager.getAccountsByType(siblingBook.type))
        assertEquals(1, calendarRows(sibling))
        try {
            waitUntil("the removed account's notifications to go") { posted() == setOf("sign-out-${sibling.creationId}") }
        } finally {
            SyncNotification(context, "sign-out-${sibling.creationId}", 11).cancel()
        }
    }

    @Test fun renewalGrantSurvivesRefusalAndIsRevokedOnlyAfterRemoval() {
        val fake = FakeEtebaseServer("https://example.invalid/")
        val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
        val signup = EtebaseAccount.signup(client, User("logout", "logout@example.invalid"), "fixture-only").save(null)
        val token = "T".repeat(40)
        val saved = requireNotNull(SessionBlob.withToken(signup, requireNotNull(SessionBlob.token(signup)), token))
        val previous = HttpClient.testInterceptor
        try {
            for (system in listOf(false, true)) {
                val grant = (if (system) "s" else "g").repeat(43)
                val row = mainRow("renewable-$system", saved)
                val account = Account(row.name, row.type)
                val store = AccountSessionStore(context, account, row.creationId)
                assertTrue("Could not store the renewal grant (system=$system)",
                    AccountSettings.writeVerified(manager, account, AccountSettings.KEY_ETEBASE_REFRESH,
                        SessionGrant.encode(token, grant)))
                var presentAtLogout: Boolean? = null
                HttpClient.testInterceptor = okhttp3.Interceptor { chain ->
                    if (chain.request().url.encodedPath.endsWith("/authentication/logout/")) presentAtLogout = present(row)
                    fake.intercept(chain)
                }
                if (system) {
                    DepartingSession.allowedRemoval(context, account)
                    assertNull(store.read())
                    DepartingSession.settleObserved(manager, Long.MAX_VALUE)
                } else {
                    val signOut = AndroidCurrentAccountSignOut(context, account, row.creationId)
                    val done = CountDownLatch(1)
                    var result: Boolean? = null
                    var blocked = false
                    try {
                        DepartingSession.afterCapture = {
                            blocked = store.read() == null
                            error("refuse removal after capture")
                        }
                        signOut.removeMain(row) { result = it; done.countDown() }
                        assertTrue("Explicit removal callback timed out", done.await(5, TimeUnit.SECONDS))
                        assertEquals(false, result)
                        assertTrue("Renewal was still allowed during explicit removal", blocked)
                    } finally {
                        DepartingSession.afterCapture = {}
                        signOut.close()
                    }
                }
                assertTrue("Refusal lost the account row (system=$system)", present(row))
                assertEquals(saved, store.read()?.session)
                assertEquals(grant, store.read()?.grant)
                assertNull(DepartingSession.awaitOutcome(row))
                assertTrue("Logout sent before removal (system=$system)", fake.loggedOut.isEmpty())

                if (system) {
                    DepartingSession.allowedRemoval(context, account)
                    assertTrue("System removal failed", manager.removeAccountExplicitly(account))
                    DepartingSession.settleObserved(manager)
                    assertEquals(DepartingSession.Outcome.ENDED, DepartingSession.awaitOutcome(row))
                } else {
                    assertFalse("Explicit sign-out could not verify logout",
                        (signOut(row, emptySet(), reviewed = true) as CurrentAccountSignOutState.Complete).sessionsUnverified)
                }
                assertEquals(false, presentAtLogout)
                assertEquals(listOf("Refresh $grant"), fake.loggedOut)
                fake.loggedOut.clear()
            }
        } finally {
            HttpClient.testInterceptor = previous
        }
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
        assertFalse((signOut(row, emptySet(), reviewed = true) as CurrentAccountSignOutState.Complete).sessionsUnverified)
        assertEquals(false, presentAtRevoke)
        assertEquals(listOf("shared-token"), fake.loggedOut)
        val after = http.newCall(Request.Builder().url("${fake.baseUrl}api/v1/collection/list_multi/")
            .header("Authorization", "Token shared-token").post(ByteArray(0).toRequestBody()).build()).execute()
        assertEquals(401, after.code)
        after.close()

        // Native logout can succeed even though the broken page could not confirm its own session.
        val recovery = mainRow("recovery", session = "recovery-session")
        DepartingSession.revoker = { _, _ -> DepartingSession.Outcome.ENDED }
        val completed = signOut(recovery, emptySet()) as CurrentAccountSignOutState.Complete
        assertTrue(completed.sessionsUnverified)
        assertFalse(present(recovery))

        // Without a web profile there is no other session left to verify.
        val nativeOnly = mainRow("native-only", session = "native-session")
        instrumentation.runOnMainSync {
            assertEquals(DeviceSignOut.Marker(nativeOnly, DeviceSignOut.NO_PROFILE, 0), DeviceSignOut.target(nativeOnly))
            assertNull(DeviceSignOut.target(nativeOnly.copy(creationId = "another-generation")))
        }
        val native = signOut(nativeOnly, emptySet(), profile = DeviceSignOut.NO_PROFILE) as CurrentAccountSignOutState.Complete
        assertFalse(native.sessionsUnverified)
        assertFalse(present(nativeOnly))

        // Another observer collected the outcome. Missing confirmation is not proof of logout.
        val lost = mainRow("lost", session = "lost-session")
        val removal = AndroidCurrentAccountSignOut(context, Account(lost.name, lost.type), lost.creationId)
        try {
            val result = java.util.concurrent.CompletableFuture<Boolean>()
            removal.removeMain(lost) { result.complete(it) }
            assertTrue(result.get(10, java.util.concurrent.TimeUnit.SECONDS))
            assertEquals(DepartingSession.Outcome.ENDED, DepartingSession.awaitOutcome(lost))
            assertEquals(DepartingSession.Outcome.UNVERIFIED, removal.departingOutcome(lost))
        } finally {
            removal.close()
        }
        assertNull(DeviceSignOut.readMarker(context))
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
