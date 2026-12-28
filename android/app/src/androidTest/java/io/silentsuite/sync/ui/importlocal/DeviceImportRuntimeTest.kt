package io.silentsuite.sync.ui.importlocal

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentProviderClient
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.ExtendedProperties
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.GroupMembership
import android.provider.ContactsContract.CommonDataKinds.StructuredName
import android.provider.ContactsContract.Data
import android.provider.ContactsContract.Groups
import android.provider.ContactsContract.RawContacts
import android.view.View
import android.widget.ExpandableListView
import android.widget.TextView
import androidx.fragment.app.DialogFragment
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import at.bitfire.ical4android.AndroidCalendar
import at.bitfire.ical4android.AndroidEvent.Companion.EXT_CATEGORIES
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.R
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.requestSyncDispatchOverride
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.Callable
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * "Import from an account on this phone" (#48) against the real calendar and contacts providers.
 * Source data is written the way another app's sync adapter writes it: calendars of a LOCAL calendar
 * account and contacts of a separate registered account, through sync-adapter URIs. Every fixture row
 * and account is removed again afterwards. Permission denial and revocation can't be driven here
 * (revoking a runtime permission kills the instrumentation process); those paths are checked by hand.
 */
@RunWith(AndroidJUnit4::class)
class DeviceImportRuntimeTest {
    @get:Rule
    val permissionRule: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CALENDAR,
        Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.READ_CONTACTS,
        Manifest.permission.WRITE_CONTACTS,
    )

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val installation = GuideEvent.installation(context)
    private val manager = AccountManager.get(context)
    private val registeredAccounts = mutableListOf<Account>()
    private val localCalendarAccounts = mutableListOf<Account>()
    private val phoneOnlyRawContacts = mutableListOf<Long>()
    private lateinit var calendarProvider: ContentProviderClient
    private lateinit var contactsProvider: ContentProviderClient

    private val berlin = "Europe/Berlin"
    private val start = 1_900_000_800_000L
    private val hour = 3_600_000L
    private val week = 7 * 24 * hour
    private val allDayStart = 86_400_000L * 21_991
    private val seriesUid = "series@device-import.invalid"

    @Before fun setUp() {
        calendarProvider = checkNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
        contactsProvider = checkNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
    }

    @After fun tearDown() {
        val problems = mutableListOf<Throwable>()
        for (account in localCalendarAccounts + registeredAccounts) runCatching {
            calendarProvider.delete(calendarSyncUri(Calendars.CONTENT_URI, account),
                "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
        }.exceptionOrNull()?.let(problems::add)
        for (account in registeredAccounts) runCatching {
            contactsProvider.delete(contactsSyncUri(RawContacts.CONTENT_URI),
                "${RawContacts.ACCOUNT_NAME}=? AND ${RawContacts.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
            contactsProvider.delete(contactsSyncUri(Groups.CONTENT_URI),
                "${Groups.ACCOUNT_NAME}=? AND ${Groups.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
        }.exceptionOrNull()?.let(problems::add)
        for (id in phoneOnlyRawContacts) runCatching {
            contactsProvider.delete(contactsSyncUri(ContentUris.withAppendedId(RawContacts.CONTENT_URI, id)), null, null)
        }.exceptionOrNull()?.let(problems::add)
        // CalendarProvider drops a removed account's calendars on a background thread, using the account list
        // from the change broadcast. Left running, that pass can delete a calendar the next test creates for its
        // new account. A marker calendar per account shows when the provider has caught up; each removal gets
        // its own pass, so wait for each one before removing the next account.
        for (account in registeredAccounts) runCatching {
            AndroidCalendar.create(account, calendarProvider, ContentValues().apply { put(Calendars.NAME, "removal-marker") })
        }.exceptionOrNull()?.let(problems::add)
        for (account in registeredAccounts.reversed()) runCatching {
            manager.removeAccountExplicitly(account)
            awaitNoCalendars(account)
        }.exceptionOrNull()?.let(problems::add)
        @Suppress("DEPRECATION") calendarProvider.release()
        @Suppress("DEPRECATION") contactsProvider.release()
        problems.firstOrNull()?.let { throw it }
    }

    @Test
    fun aRecurringSeriesWithExceptionsAllDayAndTimeZonesIsCopiedAsDirtyRowsAndAReimportReplacesIt() = runBlocking {
        val source = sourceCalendar("Personal")
        seedSeries(source, seriesUid, "series-sync")
        val allDayRow = insertEvent(source, ContentValues().apply {
            put(Events.TITLE, "All day")
            put(Events.ALL_DAY, 1)
            put(Events.DTSTART, allDayStart)
            put(Events.DTEND, allDayStart + 24 * hour)
            put(Events.EVENT_TIMEZONE, "UTC")
        })
        insertEvent(source, ContentValues().apply {
            put(Events.TITLE, "New York")
            put(Events.DTSTART, start + 3 * hour)
            put(Events.DTEND, start + 4 * hour)
            put(Events.EVENT_TIMEZONE, "America/New_York")
            put(Events._SYNC_ID, "ny-sync")
        })
        val destination = destinationCalendar()

        val first = DeviceImporter.copyCalendar(installation, source, destination, stillCurrent = { true }, choose = { DuplicateChoice.UPDATE })
        assertEquals(3L, first.total)
        assertEquals(3L, first.added)
        assertEquals(0L, first.failed)
        assertCompleteCopy(destination)
        val copied = rows(destination)
        val allDay = copied.single { it.title == "All day" }
        assertEquals(1, allDay.allDay)
        assertEquals(allDayStart, allDay.dtStart)
        assertEquals("an event without its own UID gets the derived UID",
            GuideEvent.qualified(GuideEvent.sourceKey(source.account.type, source.account.name,
                GuideEvent.calendarKey(source), "row:$allDayRow", installation)), allDay.uid)
        val newYork = copied.single { it.title == "New York" }
        assertEquals("America/New_York", newYork.timeZone)
        assertEquals(start + 3 * hour, newYork.dtStart)
        assertTrue("every copied row is dirty: $copied", copied.all { it.dirty == 1 })
        assertEquals("the calendar sync uploads all three copies", 3, destination.findDirty(null).size)

        val master = copied.single { it.title == "Weekly" && it.originalId == null }
        val sourceMaster = rows(source).single { it.title == "Weekly" && it.originalId == null }
        insertProperty(destination, master.id, EXT_CATEGORIES, "Home\\Home\\home")
        assertEquals(listOf("Home", "home"), destination.findById(master.id)?.event?.categories)
        insertProperty(destination, master.id, EXT_CATEGORIES, "Home\\ Home \\Work")
        val historical = checkNotNull(destination.findById(master.id)?.event).categories
        assertEquals(4, historical.size)
        assertEquals(setOf("Home", "home", " Home ", "Work"), historical.toSet())
        val unrelated = "device-import-fixture" to "keep"
        insertProperty(destination, master.id, unrelated.first, unrelated.second)
        insertProperty(destination, allDay.id, EXT_CATEGORIES, "Sibling")
        insertProperty(source, allDayRow, EXT_CATEGORIES, "Sibling")

        val changed = listOf("Updated", " Updáted ", "updated")
        val encoded = changed.joinToString("\\")
        insertProperty(source, sourceMaster.id, EXT_CATEGORIES, "$encoded\\Updated")
        suspend fun reimportAndCheck(expected: List<String>) {
            val again = DeviceImporter.copyCalendar(installation, source, destination, stillCurrent = { true }, choose = { DuplicateChoice.UPDATE })
            assertEquals(0L, again.added)
            assertEquals(3L, again.updated)
            assertEquals(0L, again.failed)
            assertCompleteCopy(destination)
            assertEquals(expected, destination.findById(master.id)?.event?.categories)
            val properties = eventProperties(destination, master.id)
            assertEquals(listOf(unrelated), properties.filter { it.first == unrelated.first })
            assertEquals(if (expected.isEmpty()) emptyList() else listOf(EXT_CATEGORIES to encoded),
                properties.filter { it.first == EXT_CATEGORIES })
            assertEquals(listOf("Sibling"), destination.findById(allDay.id)?.event?.categories)
        }
        repeat(2) { reimportAndCheck(changed) }
        calendarProvider.delete(calendarSyncUri(ExtendedProperties.CONTENT_URI, source.account),
            "${ExtendedProperties.EVENT_ID}=? AND ${ExtendedProperties.NAME}=?", arrayOf(sourceMaster.id.toString(), EXT_CATEGORIES))
        reimportAndCheck(emptyList())
    }

    @Test
    fun equalLocalRowNumbersOnTwoPhonesNeverSkipOrReplaceTheOtherPhonesEvent() = runBlocking {
        val source = sourceCalendar("Local")
        val id = insertEvent(source, ContentValues().apply {
            put(Events.TITLE, "Dentist")
            put(Events.DTSTART, start)
            put(Events.DTEND, start + hour)
            put(Events.EVENT_TIMEZONE, berlin)
        })
        val eventUri = calendarSyncUri(ContentUris.withAppendedId(Events.CONTENT_URI, id), source.account)
        fun rename(title: String) {
            assertEquals(1, calendarProvider.update(eventUri, ContentValues().apply {
                put(Events.TITLE, title)
            }, null, null))
        }
        // Reuse the exact same account, owner, calendar and event row IDs on both phones.
        val otherPhone = lazyOf("second-installation")
        for (guided in listOf(true, false)) for (choice in listOf(DuplicateChoice.SKIP, DuplicateChoice.UPDATE)) {
            val target = destinationCalendar()
            suspend fun copy(phone: Lazy<String>, decision: DuplicateChoice) =
                if (guided) DeviceImporter.copyCalendars(phone, listOf(source), target, { true }, { decision })
                else DeviceImporter.copyCalendar(phone, source, target, { true }, { decision })

            rename("Dentist")
            assertEquals(1L, copy(installation, DuplicateChoice.SKIP).added)
            assertEquals(1L, copy(GuideEvent.installation(context), DuplicateChoice.SKIP).skipped)
            rename("Flight")
            val second = copy(otherPhone, choice)
            assertEquals(1L, second.added)
            assertEquals(0L, second.updated)
            assertEquals(1L, copy(otherPhone, DuplicateChoice.SKIP).skipped)
            rename("Later flight")
            assertEquals(1L, copy(otherPhone, DuplicateChoice.UPDATE).updated)
            val actual = rows(target)
            assertEquals(2, actual.size)
            assertEquals(setOf("Dentist", "Later flight"), actual.map { it.title }.toSet())
            assertEquals(2, actual.map { it.uid }.distinct().size)
        }
    }

    @Test
    fun uidlessEventsMatchBothPickersAndSurviveCalendarRecreation() = runBlocking {
        val account = localCalendarAccount()
        fun makeSource(): LocalCalendar {
            val source = calendar(account, "same")
            source.update(ContentValues().apply { put(Calendars._SYNC_ID, "server-calendar-id") })
            insertEvent(source, ContentValues().apply {
                put(Events._SYNC_ID, "server-event-id")
                put(Events.TITLE, "No UID")
                put(Events.DTSTART, start)
                put(Events.DTEND, start + hour)
                put(Events.EVENT_TIMEZONE, berlin)
            })
            return source
        }
        val first = makeSource()
        val legacy = destinationCalendar()
        DeviceImporter.copyCalendar(installation, first, legacy, { true }, { error("empty") })
        val previous = DeviceImporter.copyCalendars(installation, listOf(first), legacy, { true }, { DuplicateChoice.SKIP })
        assertEquals(1L, previous.skipped)
        assertEquals(1, rows(legacy).size)

        val target = destinationCalendar()
        DeviceImporter.copyCalendars(installation, listOf(first), target, { true }, { error("empty") })
        assertEquals(1L, DeviceImporter.copyCalendar(installation, first, target, { true }, { DuplicateChoice.SKIP }).skipped)
        first.delete()
        val second = makeSource()
        assertTrue(second.id != first.id)
        assertEquals(1L, DeviceImporter.copyCalendars(installation, listOf(second), target, { true }, { DuplicateChoice.SKIP }).skipped)
        assertEquals(1L, DeviceImporter.copyCalendar(installation, second, target, { true }, { DuplicateChoice.SKIP }).skipped)
        assertEquals(1, rows(target).size)
    }

    @Test
    fun fileMetadataDoesNotDuplicateTheSamePhoneEventOrAuthorizeAnUpdate() = runBlocking {
        val source = sourceCalendar("Phone")
        val target = destinationCalendar()
        insertEvent(source, ContentValues().apply {
            put(Events.UID_2445, seriesUid)
            put(Events.TITLE, "Lunch")
            put(Events.DTSTART, start)
            put(Events.DTEND, start + hour)
            put(Events.EVENT_TIMEZONE, berlin)
        })
        val event = requireNotNull(source.importMatches(seriesUid).single().event)
        event.sequence = 4
        event.unknownProperties += net.fortuna.ical4j.model.property.XProperty("X-GOOGLE-EXAMPLE", "vendor")
        event.unknownProperties += net.fortuna.ical4j.model.property.XProperty("X-SILENTSUITE-IMPORT-SOURCE", "file")
        io.silentsuite.sync.resource.LocalEvent(target, event, seriesUid, null).addAsDirty()
        val result = DeviceImporter.copyCalendars(installation, listOf(source), target, { true }, { DuplicateChoice.UPDATE })
        assertEquals(1L, result.skipped)
        assertEquals(0L, result.updated)
        assertEquals(1, rows(target).size)
        assertTrue(target.importMatches(seriesUid).single().content.contains("X-GOOGLE-EXAMPLE:vendor"))
    }

    @Test
    fun sameSyncIdentityAfterAccountRecreationSupportsSkipAndUpdate() = runBlocking {
        val account = localCalendarAccount()
        fun makeSource(title: String): LocalCalendar {
            val source = calendar(account, "same")
            source.update(ContentValues().apply { put(Calendars._SYNC_ID, "server-calendar-id") })
            insertEvent(source, ContentValues().apply {
                put(Events.UID_2445, seriesUid)
                put(Events.TITLE, title)
                put(Events.DTSTART, start)
                put(Events.DTEND, start + hour)
                put(Events.EVENT_TIMEZONE, berlin)
            })
            return source
        }
        val first = makeSource("Original")
        // Keep a higher row alive so CalendarProvider cannot reuse the deleted source ID.
        val destination = destinationCalendar()
        suspend fun copy(source: LocalCalendar, choice: DuplicateChoice) =
            DeviceImporter.copyCalendars(installation, listOf(source), destination, { true }, { choice })
        assertEquals(1L, copy(first, DuplicateChoice.SKIP).added)
        assertEquals(seriesUid, rows(destination).single().uid)
        first.delete()
        val again = makeSource("Original")
        assertTrue(first.id != again.id)
        assertEquals(1L, copy(again, DuplicateChoice.SKIP).skipped)
        val edited = rows(again).single()
        calendarProvider.update(calendarSyncUri(ContentUris.withAppendedId(Events.CONTENT_URI, edited.id), account),
            ContentValues().apply { put(Events.TITLE, "Edited") }, null, null)
        assertEquals(1L, copy(again, DuplicateChoice.SKIP).skipped)
        assertEquals("Original", rows(destination).single().title)
        assertEquals(1L, copy(again, DuplicateChoice.UPDATE).updated)
        assertEquals("Edited", rows(destination).single().title)
        assertEquals(1L, copy(again, DuplicateChoice.SKIP).skipped)
    }

    @Test
    fun legacyAndGuidedSeriesSurviveProviderVisibilityEmailAndCancelledDateChanges() = runBlocking {
        val account = Account("calendar-${System.nanoTime()}@example.org", CalendarContract.ACCOUNT_TYPE_LOCAL)
        localCalendarAccounts += account
        val source = calendar(account, "Calendar")
        seedSeries(source, seriesUid, "weekly")
        val master = rows(source).single { it.originalId == null }
        insertEvent(source, exception(master.id, "weekly", start + 3 * week, "Weekly", start + 3 * week, cancelled = true))
        checkNotNull(calendarProvider.insert(calendarSyncUri(CalendarContract.Reminders.CONTENT_URI, account),
            ContentValues().apply {
                put(CalendarContract.Reminders.EVENT_ID, master.id)
                put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_EMAIL)
                put(CalendarContract.Reminders.MINUTES, 15)
            }))
        for (legacy in listOf(true, false)) {
            val target = destinationCalendar()
            if (legacy) DeviceImporter.copyCalendar(installation, source, target, { true }, { error("empty") })
            else DeviceImporter.copyCalendars(installation, listOf(source), target, { true }, { error("empty") })
            val second = DeviceImporter.copyCalendars(installation, listOf(source), target, { true }, { DuplicateChoice.SKIP })
            assertEquals(0L, second.added)
            assertEquals(1L, second.skipped)
            val copied = rows(target).single { it.originalId == null }
            assertEquals(seriesUid, copied.uid)
            assertEquals(2, requireNotNull(copied.exDate).split(',').size)
            assertEquals("Moved", rows(target).single { it.originalId == copied.id }.title)
            checkNotNull(calendarProvider.query(calendarSyncUri(CalendarContract.Reminders.CONTENT_URI, target.account),
                arrayOf(CalendarContract.Reminders.MINUTES, CalendarContract.Reminders.METHOD),
                CalendarContract.Reminders.EVENT_ID + "=?", arrayOf(copied.id.toString()), null)).use {
                assertTrue(it.moveToFirst())
                assertEquals(15, it.getInt(0))
                assertEquals(CalendarContract.Reminders.METHOD_ALERT, it.getInt(1))
            }
        }
    }

    @Test
    fun mergeKeepsBothVariantsAndRemindersAcrossAnInterruptedRetry() = runBlocking {
        val first = sourceCalendar("A")
        val second = sourceCalendar("B")
        seedSeries(first, seriesUid, "weekly")
        val master = rows(first).single { it.originalId == null }
        val reminders = CalendarContract.Reminders.CONTENT_URI
        checkNotNull(calendarProvider.insert(calendarSyncUri(reminders, first.account), ContentValues().apply {
            put(CalendarContract.Reminders.EVENT_ID, master.id)
            put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT)
            put(CalendarContract.Reminders.MINUTES, 25)
        }))
        insertEvent(second, ContentValues().apply {
            put(Events.UID_2445, seriesUid)
            put(Events.TITLE, "Different")
            put(Events.DTSTART, start)
            put(Events.DTEND, start + hour)
            put(Events.EVENT_TIMEZONE, berlin)
        })
        val target = destinationCalendar()
        var checks = 0
        try {
            DeviceImporter.copyCalendars(installation, listOf(second, first), target, { checks++ == 0 }, { error("unexpected duplicate") })
            fail("stale route")
        } catch (_: DeviceImporter.StaleRoute) {}
        val before = rows(target)
        assertEquals(1, before.count { it.originalId == null })
        try {
            DeviceImporter.copyCalendars(installation, listOf(first, second), target, { true }, { throw ImportCancelled() })
            fail("cancelled duplicate prompt")
        } catch (_: ImportCancelled) {}
        assertEquals(before.size, rows(target).size)
        val retry = DeviceImporter.copyCalendars(installation, listOf(first, second), target, { true }, { DuplicateChoice.SKIP })
        assertEquals(1L, retry.added)
        val repeat = DeviceImporter.copyCalendars(installation, listOf(second, first), target, { true }, { DuplicateChoice.SKIP })
        assertEquals(2L, repeat.skipped)
        val copied = rows(target)
        assertEquals(2, copied.filter { it.originalId == null }.map { it.uid }.distinct().size)
        val series = copied.single { it.title == "Weekly" && it.originalId == null }
        assertNotNull(series.exDate)
        assertEquals("Moved", copied.single { it.originalId == series.id }.title)
        checkNotNull(calendarProvider.query(calendarSyncUri(reminders, target.account),
            arrayOf(CalendarContract.Reminders.MINUTES), CalendarContract.Reminders.EVENT_ID + "=?",
            arrayOf(series.id.toString()), null)).use {
            assertTrue(it.moveToFirst())
            assertEquals(25, it.getInt(0))
        }
    }

    @Test
    fun alarmVariantsRemainDistinctWhenTheSelectionChanges() = runBlocking {
        val sources = listOf(sourceCalendar("A"), sourceCalendar("B"))
        val reminders = CalendarContract.Reminders.CONTENT_URI
        sources.forEachIndexed { index, source ->
            val eventId = insertEvent(source, ContentValues().apply {
                put(Events.UID_2445, seriesUid)
                put(Events.TITLE, "Same")
                put(Events.DTSTART, start)
                put(Events.DTEND, start + hour)
                put(Events.EVENT_TIMEZONE, berlin)
            })
            checkNotNull(calendarProvider.insert(calendarSyncUri(reminders, source.account), ContentValues().apply {
                put(CalendarContract.Reminders.EVENT_ID, eventId)
                put(CalendarContract.Reminders.METHOD, CalendarContract.Reminders.METHOD_ALERT)
                put(CalendarContract.Reminders.MINUTES, 10 + index)
            }))
        }
        fun alarms(target: LocalCalendar) = rows(target).map { row ->
            checkNotNull(calendarProvider.query(calendarSyncUri(reminders, target.account),
                arrayOf(CalendarContract.Reminders.MINUTES), CalendarContract.Reminders.EVENT_ID + "=?",
                arrayOf(row.id.toString()), null)).use {
                check(it.moveToFirst())
                it.getInt(0)
            }
        }.sorted()
        for (one in sources) {
            val target = destinationCalendar()
            DeviceImporter.copyCalendar(installation, one, target, { true }, { error("empty") })
            val prior = rows(target).single().id
            val merge = DeviceImporter.copyCalendars(installation, sources, target, { true }, { DuplicateChoice.UPDATE })
            assertEquals(1L, merge.added)
            assertEquals(0L, merge.updated)
            assertTrue(rows(target).any { it.id == prior })
            assertEquals(listOf(10, 11), alarms(target))
            val interrupted = destinationCalendar()
            var checks = 0
            try {
                DeviceImporter.copyCalendars(installation, sources, interrupted, { checks++ == 0 }, { error("empty") })
                fail("stale route")
            } catch (_: DeviceImporter.StaleRoute) {}
            DeviceImporter.copyCalendars(installation, listOf(one), interrupted, { true }, { DuplicateChoice.UPDATE })
            DeviceImporter.copyCalendars(installation, sources.reversed(), interrupted, { true }, { DuplicateChoice.UPDATE })
            assertEquals(listOf(10, 11), alarms(interrupted))
        }
    }

    @Test
    fun matchingUidAndContentsCountAsOneCopy() = runBlocking {
        val sources = listOf(sourceCalendar("A"), sourceCalendar("B"))
        for (source in sources) insertEvent(source, ContentValues().apply {
            put(Events.UID_2445, seriesUid)
            put(Events.TITLE, "Same")
            put(Events.DTSTART, start)
            put(Events.DTEND, start + hour)
            put(Events.EVENT_TIMEZONE, berlin)
        })
        val destination = destinationCalendar()
        val result = DeviceImporter.copyCalendars(installation, sources, destination, { true }, { error("unexpected duplicate") })
        val again = DeviceImporter.copyCalendars(installation, listOf(sources.last()), destination, { true }, { DuplicateChoice.UPDATE })
        assertEquals(1L, again.skipped)
        assertEquals(1, rows(destination).size)
        assertEquals(1L, result.added)
        assertEquals(1L, result.skipped)
    }

    @Test
    fun anInterruptedImportIsCompletedByTheRetryWithoutDuplicatesOrALostException() = runBlocking {
        val source = sourceCalendar("Personal")
        seedSeries(source, seriesUid, "series-sync")
        insertEvent(source, ContentValues().apply {
            put(Events.TITLE, "New York")
            put(Events.DTSTART, start + 3 * hour)
            put(Events.DTEND, start + 4 * hour)
            put(Events.EVENT_TIMEZONE, "America/New_York")
        })
        val destination = destinationCalendar()

        var checks = 0
        try {
            DeviceImporter.copyCalendar(installation, source, destination, stillCurrent = { checks++ == 0 }, choose = { DuplicateChoice.UPDATE })
            fail("the copy continued after its route became stale")
        } catch (expected: DeviceImporter.StaleRoute) {
        }
        assertEquals("one unit was written before the stop", 1, rows(destination).count { it.originalId == null })
        // As if an earlier run had left the series without its exception: the retry must restore it.
        calendarProvider.delete(calendarSyncUri(Events.CONTENT_URI, destination.account),
            "${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID} IS NOT NULL", arrayOf(destination.id.toString()))

        val retry = DeviceImporter.copyCalendar(installation, source, destination, stillCurrent = { true }, choose = { DuplicateChoice.UPDATE })
        assertEquals(2L, retry.total)
        assertEquals(1L, retry.added)
        assertEquals(1L, retry.updated)
        val copied = rows(destination)
        assertEquals(2, copied.count { it.originalId == null })
        // Exception rows carry their series' UID_2445 too (RFC 5545: one UID per series), so look at masters.
        val series = copied.single { it.originalId == null && it.uid == seriesUid }
        assertEquals("the series UID is on its master and its one exception row", 2, copied.count { it.uid == seriesUid })
        assertNotNull(series.exDate)
        assertEquals("Moved", copied.single { it.originalId == series.id }.title)

        // The lookup a file import uses to update an event: the series, never an exception on its own.
        assertEquals(series.id, destination.findByUid(seriesUid)?.id)
        val other = calendar(destination.account, "other-uid")
        insertEvent(other, exception(series.id, "series-sync", start + week, "Moved", start + week, cancelled = false).apply {
            put(Events.UID_2445, seriesUid)
        })
        assertNull("an exception row is not its series", other.findByUid(seriesUid))
    }

    @Test
    fun calendarsSharingANameStaySeparateAndARenamedCalendarIsStillRecognised() = runBlocking {
        val sourceAccount = localCalendarAccount()
        val first = calendar(sourceAccount, "work")
        val second = calendar(sourceAccount, "work")
        for ((calendar, title) in listOf(first to "From the first", second to "From the second"))
            insertEvent(calendar, ContentValues().apply {
                put(Events.TITLE, title)
                put(Events.DTSTART, start)
                put(Events.DTEND, start + hour)
                put(Events.EVENT_TIMEZONE, berlin)
                put(Events._SYNC_ID, "event-1")
            })
        val destination = destinationCalendar()

        DeviceImporter.copyCalendar(installation, first, destination, stillCurrent = { true }, choose = { DuplicateChoice.UPDATE })
        DeviceImporter.copyCalendar(installation, second, destination, stillCurrent = { true }, choose = { DuplicateChoice.UPDATE })
        assertEquals(setOf("From the first", "From the second"), rows(destination).map { it.title }.toSet())

        calendarProvider.update(calendarSyncUri(ContentUris.withAppendedId(Calendars.CONTENT_URI, first.id), sourceAccount),
            ContentValues().apply { put(Calendars.NAME, "renamed") }, null, null)
        val renamed = AndroidCalendar.findByID(sourceAccount, calendarProvider, LocalCalendar.Factory, first.id)
        assertEquals("renamed", renamed.name)
        val again = DeviceImporter.copyCalendar(installation, renamed, destination, stillCurrent = { true }, choose = { DuplicateChoice.UPDATE })
        assertEquals(0L, again.added)
        assertEquals(1L, again.updated)
        assertEquals(2, rows(destination).size)
    }

    @Test
    fun contactsCopyUserGroupsAsLabelsLeavePhoneOnlyContactsOutAndAReimportReplaces() = runBlocking {
        val sourceAccount = contactsAccount("device-import-contacts-source")
        val family = insertGroup(sourceAccount, "Family", null)
        val myContacts = insertGroup(sourceAccount, "My Contacts", "Contacts")
        val ada = insertRawContact(sourceAccount, "Ada", "Lovelace", "ada-source")
        addMembership(ada, family)
        addMembership(ada, myContacts)
        insertRawContact(sourceAccount, "Bob", "Builder", null)
        insertPhoneOnlyContact("Phone", "Only")
        assertTrue(DeviceImporter.phoneOnlyContactCount(context.contentResolver) >= 1)

        val destinationAccount = contactsAccount("device-import-contacts-destination")
        val destination = LocalAddressBook(context, destinationAccount, contactsProvider)
        val source = LocalAddressBook(context, sourceAccount, contactsProvider)

        val first = DeviceImporter.copyContacts(source, destination, stillCurrent = { true }, choose = { DuplicateChoice.UPDATE })
        assertEquals("only the source account's two contacts", 2L, first.total)
        assertEquals(2L, first.added)
        assertEquals(0L, first.failed)
        assertContactCopy(destination, sourceAccount, ada)

        val skipped = DeviceImporter.copyContacts(source, destination, { true }, { DuplicateChoice.SKIP })
        assertEquals(2L, skipped.skipped)
        assertContactCopy(destination, sourceAccount, ada)

        val again = DeviceImporter.copyContacts(source, destination, stillCurrent = { true }, choose = { DuplicateChoice.UPDATE })
        assertEquals(0L, again.added)
        assertEquals(2L, again.updated)
        assertContactCopy(destination, sourceAccount, ada)

        val copies = DeviceImporter.copyContacts(source, destination, { true }, { DuplicateChoice.COPY })
        assertEquals(2L, copies.added)
        assertEquals(4, destination.findAllContacts().map { it.uuid }.toSet().size)
    }

    @Test
    fun cancellingAMixedBatchWritesNothingAndCopyKeepsTheWholeSeries() = runBlocking {
        val source = sourceCalendar("Personal")
        seedSeries(source, seriesUid, "series-sync")
        val destination = destinationCalendar()
        DeviceImporter.copyCalendar(installation, source, destination, { true }, { error("Unexpected prompt") })
        val original = rows(destination)
        insertEvent(source, ContentValues().apply {
            put(Events.TITLE, "New")
            put(Events.DTSTART, start)
            put(Events.DTEND, start + hour)
            put(Events.EVENT_TIMEZONE, berlin)
        })
        try {
            DeviceImporter.copyCalendar(installation, source, destination, { true }, { throw ImportCancelled() })
            fail("cancelled import returned")
        } catch (_: ImportCancelled) {
            assertEquals(original, rows(destination))
        }
        var current = true
        try {
            DeviceImporter.copyCalendar(installation, source, destination, { current }, { current = false; DuplicateChoice.UPDATE })
            fail("stale import returned")
        } catch (_: DeviceImporter.StaleRoute) {
            assertEquals(original, rows(destination))
        }
        var prompts = 0
        val copy = DeviceImporter.copyCalendar(installation, source, destination, { true }, { prompts++; DuplicateChoice.COPY })
        assertEquals(2L, copy.added)
        val after = rows(destination)
        assertTrue(after.containsAll(original))
        val fresh = after.single { it.originalId == null && it.title == "Weekly" && it.uid != seriesUid }
        assertNotNull(fresh.uid)
        assertEquals(fresh.uid, after.single { it.originalId == fresh.id }.uid)
        val skipped = DeviceImporter.copyCalendar(installation, source, destination, { true }, { prompts++; DuplicateChoice.SKIP })
        assertEquals(2, prompts)
        assertEquals(2L, skipped.skipped)
        assertEquals(after, rows(destination))
    }

    @Test
    fun missingAndReadOnlyDestinationsAreRefusedBeforeAnythingIsCopied() {
        val creationId = "device-import-${System.nanoTime()}"
        val main = mainAccount(creationId)
        assertSame(DeviceImporter.Destination.Missing,
            DeviceImporter.destinationCalendar(main, calendarProvider, "no-such-calendar"))
        calendar(main, "read-only-calendar", Calendars.CAL_ACCESS_READ)
        assertSame(DeviceImporter.Destination.ReadOnly,
            DeviceImporter.destinationCalendar(main, calendarProvider, "read-only-calendar"))
        calendar(main, "own-calendar")
        assertTrue(DeviceImporter.destinationCalendar(main, calendarProvider, "own-calendar") is DeviceImporter.Destination.Ready)

        assertSame(DeviceImporter.Destination.Missing,
            DeviceImporter.destinationAddressBook(context, main, contactsProvider, "no-such-book"))
        val bookAccount = Account("device-import-book-${System.nanoTime()}", App.addressBookAccountType)
        check(manager.addAccountExplicitly(bookAccount, null, Bundle().apply {
            putString(LocalAddressBook.USER_DATA_MAIN_ACCOUNT_NAME, main.name)
            putString(LocalAddressBook.USER_DATA_MAIN_ACCOUNT_TYPE, main.type)
            putString(LocalAddressBook.USER_DATA_URL, "book-uid")
        }))
        registeredAccounts += bookAccount
        disableSync(bookAccount)
        assertTrue(DeviceImporter.destinationAddressBook(context, main, contactsProvider, "book-uid") is DeviceImporter.Destination.Ready)
        LocalAddressBook(context, bookAccount, contactsProvider).readOnly = true
        assertSame(DeviceImporter.Destination.ReadOnly,
            DeviceImporter.destinationAddressBook(context, main, contactsProvider, "book-uid"))

        // The picker says why and lists no source to copy from.
        assertPickerRefuses(main, creationId, "no-such-calendar", R.string.import_device_destination_missing)
        assertPickerRefuses(main, creationId, "read-only-calendar", R.string.edit_owner_only_anon)
    }

    /** The copies are written past the sync framework, so without a request they wait for the periodic sync. */
    @Test
    fun copyingFromAnotherAccountRequestsASyncAndTheResultSaysWhenTheEntriesAppear() {
        checkCalendarCopy(recreate = false)
    }

    @Test
    fun recreatingDuringACopyFinishesTheBatchAndRequestsSync() {
        checkCalendarCopy(recreate = true)
    }

    private fun checkCalendarCopy(recreate: Boolean) {
        val source = sourceCalendar("Personal")
        seedSeries(source, seriesUid, "series-sync")
        val creationId = "device-import-${System.nanoTime()}"
        val main = mainAccount(creationId)
        val destination = calendar(main, "own-calendar")
        if (recreate) seedSeries(source, "second-series", "second-sync")
        val info = CollectionInfo().apply {
            uid = "own-calendar"
            enumType = CollectionInfo.Type.CALENDAR
        }
        val requests = CopyOnWriteArrayList<Pair<Account?, String>>()
        val previousDispatch = requestSyncDispatchOverride
        requestSyncDispatchOverride = { account, authority, _ -> requests += account to authority }
        try {
            ActivityScenario.launch<ImportActivity>(ImportActivity.newIntent(context, main, creationId, info)).use { scenario ->
                val first = CountDownLatch(1)
                val resume = CountDownLatch(1)
                try {
                    selectCalendar(scenario, source, beforePick = { picker ->
                        assertTrue("nothing is requested before the copy: $requests", requests.isEmpty())
                        if (recreate) picker.afterRowForTest = { done ->
                            if (done == 1) {
                                first.countDown()
                                check(resume.await(20, TimeUnit.SECONDS))
                            }
                        }
                    })
                    if (recreate) {
                        assertTrue(first.await(10, TimeUnit.SECONDS))
                        assertEquals(1, rows(destination).count { it.originalId == null })
                        scenario.recreate()
                    }
                } finally {
                    resume.countDown()
                }
                waitUntil("import result") {
                    var shown = false
                    scenario.onActivity { activity ->
                        val dialog = (activity.supportFragmentManager.findFragmentByTag("importResult") as? DialogFragment)?.dialog
                        shown = dialog?.findViewById<TextView>(android.R.id.message)?.text?.toString()
                            ?.endsWith(context.getString(R.string.import_dialog_after_sync)) == true
                    }
                    shown
                }
            }
            if (recreate) assertEquals(setOf(seriesUid, "second-series"),
                rows(destination).filter { it.originalId == null }.map { it.uid }.toSet())
            assertTrue("the copies are uploaded right away: $requests", (main to CalendarContract.AUTHORITY) in requests)
        } finally {
            requestSyncDispatchOverride = previousDispatch
        }
    }

    @Test
    fun dismissingTheDuplicatePromptLeavesTheSourcePickerAndResetsSkip() {
        val source = sourceCalendar("Personal")
        seedSeries(source, seriesUid, "series-sync")
        val creationId = "device-import-${System.nanoTime()}"
        val main = mainAccount(creationId)
        val destination = calendar(main, "own-calendar")
        seedSeries(destination, seriesUid, "existing")
        val before = rows(destination)
        val info = CollectionInfo().apply {
            uid = "own-calendar"
            enumType = CollectionInfo.Type.CALENDAR
        }
        val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
        val skip = By.text(context.getString(R.string.import_skip))
        val copies = By.text(context.getString(R.string.import_copies))
        ActivityScenario.launch<ImportActivity>(ImportActivity.newIntent(context, main, creationId, info)).use { scenario ->
            repeat(2) { attempt ->
                selectCalendar(scenario, source, openPicker = attempt == 0)
                assertTrue(checkNotNull(device.wait(Until.findObject(skip), 5_000)).isChecked)
                checkNotNull(device.findObject(copies)).click()
                assertTrue(device.wait(Until.hasObject(By.text(context.getString(R.string.import_copies)).checked(true)), 5_000))
                device.pressBack()
                assertTrue(device.wait(Until.gone(skip), 5_000))
                assertEquals(before, rows(destination))
            }
        }
    }

    private fun selectCalendar(
        scenario: ActivityScenario<ImportActivity>, source: LocalCalendar, openPicker: Boolean = true,
        beforePick: (LocalCalendarImportFragment) -> Unit = {},
    ) {
        if (openPicker) waitUntil("import chooser") {
            var shown = false
            scenario.onActivity { shown = it.findViewById<View>(R.id.import_account)?.isShown == true }
            shown
        }
        if (openPicker) scenario.onActivity { it.findViewById<View>(R.id.import_account).performClick() }
        waitUntil("source calendar") {
            var picked = false
            scenario.onActivity { activity ->
                val list = activity.findViewById<ExpandableListView>(android.R.id.list) ?: return@onActivity
                val adapter = list.expandableListAdapter ?: return@onActivity
                val group = (0 until adapter.groupCount).firstOrNull {
                    (adapter.getGroup(it) as CalendarAccount).account == source.account
                } ?: return@onActivity
                beforePick(activity.supportFragmentManager.fragments.filterIsInstance<LocalCalendarImportFragment>().single())
                list.expandGroup(group)
                val position = list.getFlatListPosition(ExpandableListView.getPackedPositionForChild(group, 0))
                list.performItemClick(list, position, adapter.getChildId(group, 0))
                picked = true
            }
            picked
        }
    }

    // fixtures

    private fun assertCompleteCopy(destination: LocalCalendar) {
        val copied = rows(destination)
        assertEquals("three units, no duplicates: $copied", 3, copied.count { it.originalId == null })
        // Exception rows carry their series' UID_2445 too (RFC 5545: one UID per series), so look at masters.
        val series = copied.single { it.originalId == null && it.uid == seriesUid }
        assertEquals("the series UID is on its master and its one exception row: $copied", 2, copied.count { it.uid == seriesUid })
        assertTrue(series.rrule.orEmpty().contains("FREQ=WEEKLY"))
        assertTrue(series.rrule.orEmpty().contains("COUNT=5"))
        assertEquals(berlin, series.timeZone)
        assertEquals(start, series.dtStart)
        assertNotNull("the cancelled occurrence is excluded", series.exDate)
        val exceptions = copied.filter { it.originalId != null }
        assertEquals("only the modified occurrence is an exception row: $copied", 1, exceptions.size)
        val moved = exceptions.single()
        assertEquals(series.id, moved.originalId)
        assertEquals("Moved", moved.title)
        assertEquals(start + week, moved.originalInstanceTime)
        assertEquals(start + week + 2 * hour, moved.dtStart)
    }

    private fun assertContactCopy(destination: LocalAddressBook, sourceAccount: Account, adaRow: Long) {
        val copies = destination.findAllContacts()
        assertEquals(2, copies.size)
        val names = copies.map { requireNotNull(it.contact).displayName }.toSet()
        assertEquals(setOf("Ada Lovelace", "Bob Builder"), names)
        val adaUid = DeviceImport.contactImportUid(sourceAccount.type, sourceAccount.name, "ada-source", adaRow)
        val ada = requireNotNull(destination.findContactByUID(adaUid)) { "Ada's copy has the derived UID" }
        assertEquals("a user group becomes a label, a system group does not",
            listOf("Family"), requireNotNull(ada.contact).categories.toList())
        val bob = copies.single { requireNotNull(it.contact).displayName == "Bob Builder" }
        assertTrue(requireNotNull(bob.contact).categories.isEmpty())
        val dirty = contactsProvider.query(destination.syncAdapterURI(RawContacts.CONTENT_URI), arrayOf(RawContacts.DIRTY),
            "${RawContacts.ACCOUNT_NAME}=? AND ${RawContacts.ACCOUNT_TYPE}=? AND ${RawContacts.DELETED}=0",
            arrayOf(destination.account.name, destination.account.type), null)!!.use { cursor ->
            val flags = mutableListOf<Int>()
            while (cursor.moveToNext()) flags += cursor.getInt(0)
            flags
        }
        assertEquals("both copies are dirty for the contacts sync", listOf(1, 1), dirty)
    }

    private fun assertPickerRefuses(main: Account, creationId: String, collectionUid: String, message: Int) {
        val info = CollectionInfo().apply {
            uid = collectionUid
            enumType = CollectionInfo.Type.CALENDAR
        }
        ActivityScenario.launch<ImportActivity>(ImportActivity.newIntent(context, main, creationId, info)).use { scenario ->
            waitUntil("import chooser") {
                var shown = false
                scenario.onActivity { shown = it.findViewById<View>(R.id.import_account)?.isShown == true }
                shown
            }
            scenario.onActivity { it.findViewById<View>(R.id.import_account).performClick() }
            val expected = context.getString(message)
            waitUntil("refusal for $collectionUid") {
                var refused = false
                scenario.onActivity { activity ->
                    refused = activity.supportFragmentManager.fragments.any { it is LocalCalendarImportFragment } &&
                        activity.findViewById<TextView>(R.id.import_notice)?.text?.toString() == expected
                }
                refused
            }
            scenario.onActivity { activity ->
                assertNull("no source is listed", activity.findViewById<ExpandableListView>(android.R.id.list).expandableListAdapter)
            }
        }
    }

    private data class Row(
        val id: Long, val title: String?, val uid: String?, val originalId: Long?, val dirty: Int, val allDay: Int,
        val timeZone: String?, val dtStart: Long, val rrule: String?, val exDate: String?, val originalInstanceTime: Long?,
    )

    private fun rows(calendar: LocalCalendar): List<Row> =
        checkNotNull(calendarProvider.query(calendarSyncUri(Events.CONTENT_URI, calendar.account),
            arrayOf(Events._ID, Events.TITLE, Events.UID_2445, Events.ORIGINAL_ID, Events.DIRTY, Events.ALL_DAY,
                Events.EVENT_TIMEZONE, Events.DTSTART, Events.RRULE, Events.EXDATE, Events.ORIGINAL_INSTANCE_TIME),
            "${Events.CALENDAR_ID}=? AND ${Events.DELETED}=0", arrayOf(calendar.id.toString()), null)).use { c ->
            val rows = mutableListOf<Row>()
            while (c.moveToNext()) rows += Row(
                c.getLong(0), c.getString(1), c.getString(2), if (c.isNull(3)) null else c.getLong(3), c.getInt(4),
                c.getInt(5), c.getString(6), c.getLong(7), c.getString(8), c.getString(9), if (c.isNull(10)) null else c.getLong(10),
            )
            rows
        }

    private fun seedSeries(calendar: LocalCalendar, uid: String?, syncId: String?) {
        val master = insertEvent(calendar, ContentValues().apply {
            put(Events.TITLE, "Weekly")
            put(Events.DTSTART, start)
            put(Events.DURATION, "PT1H")
            put(Events.EVENT_TIMEZONE, berlin)
            put(Events.RRULE, "FREQ=WEEKLY;COUNT=5")
            uid?.let { put(Events.UID_2445, it) }
            syncId?.let { put(Events._SYNC_ID, it) }
        })
        // A modified occurrence (one week in, two hours later) and a cancelled one (two weeks in).
        insertEvent(calendar, exception(master, syncId, start + week, "Moved", start + week + 2 * hour, cancelled = false))
        insertEvent(calendar, exception(master, syncId, start + 2 * week, "Weekly", start + 2 * week, cancelled = true))
    }

    private fun exception(master: Long, syncId: String?, instance: Long, title: String, dtStart: Long, cancelled: Boolean) =
        ContentValues().apply {
            put(Events.ORIGINAL_ID, master)
            syncId?.let { put(Events.ORIGINAL_SYNC_ID, it) }
            put(Events.ORIGINAL_INSTANCE_TIME, instance)
            put(Events.ORIGINAL_ALL_DAY, 0)
            put(Events.TITLE, title)
            put(Events.DTSTART, dtStart)
            put(Events.DTEND, dtStart + hour)
            put(Events.EVENT_TIMEZONE, berlin)
            if (cancelled) put(Events.STATUS, Events.STATUS_CANCELED)
        }

    private fun insertEvent(calendar: LocalCalendar, values: ContentValues): Long {
        values.put(Events.CALENDAR_ID, calendar.id)
        return ContentUris.parseId(checkNotNull(calendarProvider.insert(calendarSyncUri(Events.CONTENT_URI, calendar.account), values)))
    }

    private fun insertProperty(calendar: LocalCalendar, eventId: Long, name: String, value: String) {
        checkNotNull(calendarProvider.insert(calendarSyncUri(ExtendedProperties.CONTENT_URI, calendar.account), ContentValues().apply {
            put(ExtendedProperties.EVENT_ID, eventId)
            put(ExtendedProperties.NAME, name)
            put(ExtendedProperties.VALUE, value)
        }))
    }

    private fun eventProperties(calendar: LocalCalendar, eventId: Long): List<Pair<String, String>> =
        checkNotNull(calendarProvider.query(calendarSyncUri(ExtendedProperties.CONTENT_URI, calendar.account),
            arrayOf(ExtendedProperties.NAME, ExtendedProperties.VALUE),
            "${ExtendedProperties.EVENT_ID}=?", arrayOf(eventId.toString()), null)).use { cursor ->
            buildList {
                while (cursor.moveToNext()) add(cursor.getString(0) to cursor.getString(1))
            }
        }

    private fun localCalendarAccount() =
        Account("device-import-source-${System.nanoTime()}", CalendarContract.ACCOUNT_TYPE_LOCAL).also { localCalendarAccounts += it }

    private fun sourceCalendar(name: String) = calendar(localCalendarAccount(), name)

    private fun destinationCalendar(): LocalCalendar = calendar(mainAccount("device-import-${System.nanoTime()}"), "destination-uid")

    private fun calendar(account: Account, name: String, accessLevel: Int = Calendars.CAL_ACCESS_OWNER): LocalCalendar {
        val uri = AndroidCalendar.create(account, calendarProvider, ContentValues().apply {
            put(Calendars.NAME, name)
            put(Calendars.CALENDAR_DISPLAY_NAME, name)
            put(Calendars.CALENDAR_COLOR, 0xff336699.toInt())
            put(Calendars.CALENDAR_ACCESS_LEVEL, accessLevel)
            put(Calendars.OWNER_ACCOUNT, account.name)
            put(Calendars.VISIBLE, 1)
            put(Calendars.SYNC_EVENTS, 1)
        })
        return AndroidCalendar.findByID(account, calendarProvider, LocalCalendar.Factory, ContentUris.parseId(uri))
    }

    private fun mainAccount(creationId: String): Account {
        val account = Account("device-import-${System.nanoTime()}@example.invalid", App.accountType)
        check(manager.addAccountExplicitly(account, null, Bundle().apply {
            putString(AccountSettings.KEY_CREATION_ID, creationId)
            putString(AccountSettings.KEY_SETTINGS_VERSION, AccountSettings.CURRENT_VERSION.toString())
        }))
        registeredAccounts += account
        disableSync(account)
        return account
    }

    /** ContactsProvider purges rows of accounts AccountManager does not know, so the source is registered too. */
    private fun contactsAccount(prefix: String): Account {
        val account = Account("$prefix-${System.nanoTime()}", App.addressBookAccountType)
        check(manager.addAccountExplicitly(account, null, null))
        registeredAccounts += account
        disableSync(account)
        return account
    }

    private fun disableSync(account: Account) {
        ContentResolver.getSyncAdapterTypes().filter { it.accountType == account.type }.forEach { adapter ->
            ContentResolver.setSyncAutomatically(account, adapter.authority, false)
            ContentResolver.setIsSyncable(account, adapter.authority, 0)
            ContentResolver.removePeriodicSync(account, adapter.authority, Bundle())
        }
    }

    private fun insertGroup(account: Account, title: String, systemId: String?): Long =
        ContentUris.parseId(checkNotNull(contactsProvider.insert(contactsSyncUri(Groups.CONTENT_URI), ContentValues().apply {
            put(Groups.ACCOUNT_NAME, account.name)
            put(Groups.ACCOUNT_TYPE, account.type)
            put(Groups.TITLE, title)
            systemId?.let { put(Groups.SYSTEM_ID, it) }
        })))

    private fun insertRawContact(account: Account, given: String, family: String, sourceId: String?): Long {
        val id = ContentUris.parseId(checkNotNull(contactsProvider.insert(contactsSyncUri(RawContacts.CONTENT_URI), ContentValues().apply {
            put(RawContacts.ACCOUNT_NAME, account.name)
            put(RawContacts.ACCOUNT_TYPE, account.type)
            sourceId?.let { put(RawContacts.SOURCE_ID, it) }
        })))
        insertName(id, given, family, contactsSyncUri(Data.CONTENT_URI))
        return id
    }

    private fun insertPhoneOnlyContact(given: String, family: String) {
        val id = ContentUris.parseId(checkNotNull(context.contentResolver.insert(RawContacts.CONTENT_URI, ContentValues().apply {
            putNull(RawContacts.ACCOUNT_NAME)
            putNull(RawContacts.ACCOUNT_TYPE)
        })))
        phoneOnlyRawContacts += id
        insertName(id, given, family, Data.CONTENT_URI)
    }

    private fun insertName(rawContact: Long, given: String, family: String, uri: Uri) {
        checkNotNull(contactsProvider.insert(uri, ContentValues().apply {
            put(Data.RAW_CONTACT_ID, rawContact)
            put(Data.MIMETYPE, StructuredName.CONTENT_ITEM_TYPE)
            put(StructuredName.GIVEN_NAME, given)
            put(StructuredName.FAMILY_NAME, family)
            put(StructuredName.DISPLAY_NAME, "$given $family")
        }))
    }

    private fun addMembership(rawContact: Long, group: Long) {
        checkNotNull(contactsProvider.insert(contactsSyncUri(Data.CONTENT_URI), ContentValues().apply {
            put(Data.RAW_CONTACT_ID, rawContact)
            put(Data.MIMETYPE, GroupMembership.CONTENT_ITEM_TYPE)
            put(GroupMembership.GROUP_ROW_ID, group)
        }))
    }

    /** Polls only the provider, on its own thread, so the deadline holds even if a query stalls. */
    private fun awaitNoCalendars(account: Account, timeoutSeconds: Long = 10) {
        val poll = Executors.newSingleThreadExecutor()
        try {
            poll.submit(Callable {
                while (calendarProvider.query(calendarSyncUri(Calendars.CONTENT_URI, account), arrayOf(Calendars._ID),
                        "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type), null)
                        ?.use { it.count } != 0)
                    Thread.sleep(25)
            }).get(timeoutSeconds, TimeUnit.SECONDS)
        } catch (e: TimeoutException) {
            throw AssertionError("CalendarProvider kept the calendars of removed account ${account.name}", e)
        } finally {
            poll.shutdownNow()
        }
    }

    private fun calendarSyncUri(uri: Uri, account: Account): Uri = uri.buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type)
        .build()

    private fun contactsSyncUri(uri: Uri): Uri = uri.buildUpon()
        .appendQueryParameter(ContactsContract.CALLER_IS_SYNCADAPTER, "true")
        .build()

    private fun waitUntil(description: String, timeoutMillis: Long = 10_000, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (SystemClock.uptimeMillis() < deadline) {
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            if (predicate()) return
            SystemClock.sleep(25)
        }
        assertTrue("Timed out waiting for $description", predicate())
    }
}
