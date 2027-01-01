package io.silentsuite.sync.syncadapter

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentProviderClient
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.SyncResult
import android.os.Bundle
import android.os.Process
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.importlocal.DuplicateChoice
import io.silentsuite.sync.ui.importlocal.GuideFileAccess
import io.silentsuite.sync.ui.importlocal.GuideImport
import io.silentsuite.sync.ui.importlocal.ImportResult
import io.silentsuite.sync.ui.importlocal.importFileEntries
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * The app process ends in the middle of a sync, and the other of the two syncs goes on in the next process.
 * android/scripts/run-registry-process-boundary.sh runs the two methods in this order and stops the app in
 * between, so this class is not in the focused ledger. The app's own sync, stopped and continued, says what is right.
 */
class RustSyncProcessBoundaryRuntimeTest {
    @get:Rule val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
    )

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val state = context.getSharedPreferences("rust_sync_process_fixture", Context.MODE_PRIVATE)
    private val serverFile = File(context.filesDir, "rust-sync-process-server")

    /** Where the process ends, and which sync runs before and after that. */
    private enum class Case(val uploading: Boolean, val rustFirst: Boolean, val rustNext: Boolean) {
        DOWNLOAD_KOTLIN(false, false, false),
        DOWNLOAD_KOTLIN_THEN_RUST(false, false, true),
        DOWNLOAD_RUST_THEN_KOTLIN(false, true, false),

        // Last, because the stand-in server holds an answer back for a minute only.
        UPLOAD_KOTLIN(true, false, false),
        UPLOAD_KOTLIN_THEN_RUST(true, false, true),
        UPLOAD_RUST_THEN_KOTLIN(true, true, false),
    }

    @Test fun everySyncIsInTheMiddleOfItsWorkWhenTheProcessEnds() {
        val master = ContentResolver.getMasterSyncAutomatically()
        val fixture = RustSyncFixture()
        val saved = state.edit().putInt("pid", Process.myPid()).putBoolean("master", master).putString("session", fixture.session)
        val syncs = mutableListOf<Thread>()
        withCalendars { provider ->
            for (case in Case.entries) {
                val remote = fixture.newCollection(Constants.ETEBASE_TYPE_CALENDAR)
                fixture.add(remote, *Array(4) { event("Event $it") })
                val account = fixture.newAccount()
                check(AccountSettings.writeSetupState(AccountManager.get(context), account, PostLoginSetupState.COMPLETE))
                saved.putString("${case.name}.account", account.name).putString("${case.name}.calendar", remote.uid)
                val settings = AccountSettings(context, account)
                fixture.refreshCollections(account, settings)
                val cache = EtebaseLocalCache.getInstance(context, account.name)
                LocalCalendar.create(account, provider, synchronized(cache) {
                    cache.collectionGet(fixture.server.collectionManager, remote.uid)
                })
                val side = Side(fixture, provider, account, remote.uid)
                if (case.uploading) {
                    assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.sync(rust = false))
                    side.changeOnThePhone()
                }
                if (case == Case.DOWNLOAD_KOTLIN) {
                    val destination = fixture.newCollection(Constants.ETEBASE_TYPE_CALENDAR)
                    saved.putString("importCalendar", destination.uid)
                    fixture.refreshCollections(account, settings)
                    LocalCalendar.create(account, provider, synchronized(cache) {
                        cache.collectionGet(fixture.server.collectionManager, destination.uid)
                    })
                    val importing = Side(fixture, provider, account, destination.uid)
                    val written = CountDownLatch(1)
                    syncs += thread(isDaemon = true, name = "import") {
                        importing.importPair {
                            written.countDown()
                            CountDownLatch(1).await()
                        }
                    }
                    assertTrue(written.await(60, TimeUnit.SECONDS))
                    assertTrue(importing.rows().single().waits)
                }
                val reached = CountDownLatch(1)
                val hold = if (!case.uploading) null else
                    // The server has the upload. The phone never sees the answer.
                    fixture.fake.hold("POST", Regex(Regex.escape("collection/${remote.uid}/item/transaction/")), answerFirst = true)
                if (hold == null) Logger.log.addHandler(RustSyncFixture.LogStep("Adding local event resource", 3) {
                    reached.countDown()
                    CountDownLatch(1).await()
                })
                fixture.refreshCollections(account, settings)
                val runs = RustSync.runs
                remoteSyncOverride = if (case.rustFirst) RustSync::run else null
                syncs += thread(isDaemon = true, name = case.name) { side.perform() }
                if (hold != null) hold.awaitArrival()
                else assertTrue("$case never got to its third event", reached.await(60, TimeUnit.SECONDS))
                assertEquals("$case", if (case.rustFirst) runs + 1 else runs, RustSync.runs)
                remoteSyncOverride = null
                assertEquals("$case", if (case.uploading) 4 else 2, side.rows().size)
            }
        }
        serverFile.writeBytes(fixture.fake.save())
        check(saved.commit())
        // The script now ends this process.
        assertTrue("every sync still stands where it stopped", syncs.all { it.isAlive })
    }

    @Test fun theOtherSyncFinishesTheWorkInANewProcess() {
        assertNotEquals("this must be another process", state.getInt("pid", Process.myPid()), Process.myPid())
        val fixture = RustSyncFixture(checkNotNull(state.getString("session", null)))
        val accounts = Case.entries.associateWith { Account(state.getString("${it.name}.account", null)!!, App.accountType) }
        accounts.values.forEach(fixture::adopt)
        try {
            fixture.fake.load(serverFile.readBytes())
            withCalendars { provider ->
                val importing = Side(fixture, provider, accounts.getValue(Case.DOWNLOAD_KOTLIN),
                    checkNotNull(state.getString("importCalendar", null)))
                assertTrue(importing.rows().single().waits)
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, importing.sync(rust = false))
                assertEquals(1, importing.result().second.size)
                val retry = importing.importPair()
                assertEquals(1L, retry.skipped)
                assertEquals(1L, retry.added)
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, importing.sync(rust = true))
                val expected = listOf("Imported first", "Imported second")
                assertEquals(expected, importing.rows().map { it.title }.sorted())
                assertTrue(importing.rows().none { it.waits })
                // An upload can skip listing. Its own revision advances the cursor on the next sync.
                val sent = fixture.fake.uploadSizes.size
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, importing.sync(rust = true))
                assertEquals(sent, fixture.fake.uploadSizes.size)
                assertEquals(expected to expected, importing.result())
                val results = Case.entries.associateWith { case ->
                    val side = Side(fixture, provider, accounts.getValue(case), state.getString("${case.name}.calendar", null)!!)
                    // One more edit, so that the next sync also has something of its own to send.
                    if (case.uploading) side.rename("New", "New edited later")
                    val outcome = side.sync(case.rustNext)
                    assertEquals("$case", SyncManager.ProviderOutcome.SUCCESS, outcome)
                    side.result().also {
                        assertEquals("$case has nothing left to do", SyncManager.ProviderOutcome.SUCCESS, side.sync(case.rustNext))
                        assertEquals("$case", it, side.result())
                    }
                }
                val upload = results.getValue(Case.UPLOAD_KOTLIN)
                assertEquals(listOf("Event 0 renamed", "Event 2", "Event 3", "New edited later"), upload.first)
                assertEquals("one copy of each, and one deletion", upload.first + "deleted", upload.second)
                val download = results.getValue(Case.DOWNLOAD_KOTLIN)
                assertEquals(List(4) { "Event $it" }, download.first)
                for ((case, result) in results) assertEquals("$case", if (case.uploading) upload else download, result)
            }
        } finally {
            try {
                fixture.close { account ->
                    withCalendars {
                        it.delete(asSyncAdapter(account), "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=?",
                            arrayOf(account.name, account.type))
                    }
                }
            } finally {
                ContentResolver.setMasterSyncAutomatically(state.getBoolean("master", true))
                serverFile.delete()
                state.edit().clear().commit()
            }
        }
    }

    private inner class Side(private val fixture: RustSyncFixture, private val provider: ContentProviderClient,
        private val account: Account, private val uid: String) {
        private val settings = AccountSettings(context, account)
        private val calendar = checkNotNull(LocalCalendar.findByName(account, provider, LocalCalendar.Factory, uid))

        fun importPair(afterFirst: () -> Unit = {}) = runBlocking {
            val generation = checkNotNull(AccountManager.get(context).getUserData(account, AccountSettings.KEY_CREATION_ID))
            val identity = CollectionLifecycleIdentity.existing(account, generation, uid, Constants.ETEBASE_TYPE_CALENDAR)
            val target = GuideImport.Target(uid, "Personal", calendar.id.toString(), false)
            val text = event("Imported first").substringBefore("END:VCALENDAR") +
                "BEGIN:VEVENT" + event("Imported second").substringAfter("BEGIN:VEVENT")
            text.byteInputStream().reader().use {
                importFileEntries(context, identity, null, it, ImportResult(), { DuplicateChoice.SKIP },
                    { done, _ -> if (done == 1) afterFirst() }, guide = GuideFileAccess(target, { true }, { true }))
            }
        }

        fun perform() = CalendarSyncManager(context, account, settings, Bundle(), CalendarContract.AUTHORITY, SyncResult(),
            calendar, fixture.fake.baseUrl.toHttpUrl()).use { it.performSync() }

        fun sync(rust: Boolean): SyncManager.ProviderOutcome {
            fixture.refreshCollections(account, settings)
            return fixture.run(rust) { perform() }
        }

        /** The titles on the phone and on the server. Checks that nothing waits and that all revisions agree. */
        fun result(): Pair<List<String>, List<String>> {
            val cache = EtebaseLocalCache.getInstance(context, account.name)
            val itemMgr = fixture.server.collectionManager.getItemManager(fixture.server.collectionManager.fetch(uid))
            val stored = fixture.fake.itemUids(uid).map { itemMgr.fetch(it) }
            val rows = rows()
            assertTrue("$rows", rows.none { it.waits })
            assertEquals(stored.filterNot { it.isDeleted }.associate { it.uid to it.etag }, rows.associate { it.syncId to it.etag })
            synchronized(cache) {
                assertEquals(stored.associate { it.uid to it.etag },
                    cache.itemList(itemMgr, uid, withDeleted = true).associate { it.item.uid to it.item.etag })
                assertEquals(emptySet<String>(), cache.failedItems(uid))
                assertTrue("no new item is kept for another try", stored.all { cache.pendingCreateLoad(uid, it.uid) == null })
                assertEquals(fixture.fake.itemStoken(uid), cache.collectionLoadStoken(uid))
            }
            return rows.map { it.title }.sorted() to stored.map { item ->
                if (item.isDeleted) "deleted" else String(item.content, Charsets.UTF_8).lines()
                    .single { it.startsWith("SUMMARY:") }.removePrefix("SUMMARY:")
            }.sorted()
        }

        fun changeOnThePhone() {
            rename("Event 0", "Event 0 renamed")
            assertEquals(1, context.contentResolver.delete(uriOf("Event 1"), null, null))
            checkNotNull(context.contentResolver.insert(Events.CONTENT_URI, ContentValues().apply {
                put(Events.CALENDAR_ID, calendar.id)
                put(Events.TITLE, "New")
                put(Events.DTSTART, 1_900_000_000_000L)
                put(Events.DTEND, 1_900_003_600_000L)
                put(Events.EVENT_TIMEZONE, "UTC")
            }))
        }

        fun rename(title: String, to: String) = assertEquals(1, context.contentResolver.update(uriOf(title),
            ContentValues().apply { put(Events.TITLE, to) }, null, null))

        private fun uriOf(title: String) = ContentUris.withAppendedId(Events.CONTENT_URI, rows().single { it.title == title }.id)

        /** The rows that a calendar app still shows. */
        fun rows(): List<Row> = checkNotNull(provider.query(Events.CONTENT_URI,
            arrayOf(Events._ID, Events.TITLE, Events._SYNC_ID, Events.SYNC_DATA1, Events.DIRTY),
            "${Events.CALENDAR_ID}=? AND ${Events.DELETED}=0", arrayOf(calendar.id.toString()), null)).use {
            val rows = mutableListOf<Row>()
            while (it.moveToNext()) rows += Row(it.getLong(0), it.getString(1), it.getString(2), it.getString(3), it.getInt(4) != 0)
            rows
        }
    }

    private data class Row(val id: Long, val title: String, val syncId: String?, val etag: String?, val waits: Boolean)

    private fun event(title: String) = listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:synthetic", "BEGIN:VEVENT",
        "UID:${title.replace(' ', '-')}@example.invalid", "DTSTAMP:20300301T100000Z", "DTSTART:20300301T120000Z",
        "DTEND:20300301T130000Z", "SUMMARY:$title", "END:VEVENT", "END:VCALENDAR").joinToString("\r\n", postfix = "\r\n")

    private fun withCalendars(use: (ContentProviderClient) -> Unit) {
        val provider = checkNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
        try {
            use(provider)
        } finally {
            provider.close()
        }
    }

    private fun asSyncAdapter(account: Account) = Calendars.CONTENT_URI.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type)
        .build()
}
