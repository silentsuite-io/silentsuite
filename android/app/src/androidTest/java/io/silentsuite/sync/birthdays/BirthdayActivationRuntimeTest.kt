package io.silentsuite.sync.birthdays

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.os.Bundle
import android.os.SystemClock
import android.provider.CalendarContract
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import at.bitfire.ical4android.TaskProvider
import com.etebase.client.Client
import com.etebase.client.Collection
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.CollectionManager
import com.etebase.client.Item
import com.etebase.client.ItemMetadata
import com.etebase.client.User
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.syncadapter.CollectionListRefresh
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWrite
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWriterBlock
import io.silentsuite.sync.birthdays.BirthdayMaintenance.State
import io.silentsuite.sync.syncadapter.requestSyncDispatchOverride
import io.silentsuite.sync.syncadapter.syncMainIdentity
import io.silentsuite.sync.utils.AndroidCompat
import io.silentsuite.sync.ui.NativeSyncSettings
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import okhttp3.OkHttpClient
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.net.URI
import java.util.concurrent.Callable
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit

/**
 * The Android Birthdays setting, end to end: what the web settings call for reading and changing it, the account's
 * real stored session and the pinned SDK against the in-process [FakeEtebaseServer]. Server state is seeded and read
 * back through the SDK.
 */
@RunWith(AndroidJUnit4::class)
class BirthdayActivationRuntimeTest {
    @get:Rule
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(
        Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
    )

    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val fake = FakeEtebaseServer()
    /** The exact account and generation the current account fixture owns; set by [withActivationAccount]. */
    private var activationIdentity: Pair<Account, String>? = null

    private val server by lazy {
        com.etebase.client.Account.restore(Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl), session, null)
    }

    @Test fun turningOnInSettingsCreatesOnePrivateMarkedCalendarFilledFromContacts() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        val contact = uploadItem(book, "contact-alex", VCARD)
        val ordinary = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", "")
        fake.setMembers(ordinary.uid, listOf(username to ADMIN))
        uploadItem(ordinary, "ordinary-dentist", ORDINARY_ICS)
        val shared = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(shared.uid, listOf(OTHER_MEMBER to ADMIN, username to READ_WRITE))
        uploadItem(shared, "shared-dentist", ORDINARY_ICS)
        uploadItem(shared, "shared-generated", GENERATED_ICS)
        // Received from its owner: this user may write but is not Admin, so C3 rejects it on access alone.
        fake.setAccessLevel(shared.uid, READ_WRITE)
        // Preconditions, read fresh through the SDK: the role the run will see (as BirthdayReconciliationRuntimeTest).
        val listedCalendars = colMgr.list(Constants.ETEBASE_TYPE_CALENDAR)
        assertTrue("PREREQUISITE: the calendar listing is complete", listedCalendars.isDone)
        assertEquals("PREREQUISITE: the received calendar is listed as ReadWrite for this user", CollectionAccessLevel.ReadWrite,
            listedCalendars.data.single { it.uid == shared.uid }.accessLevel)
        assertEquals("PREREQUISITE: the received calendar is fetched as ReadWrite for this user", CollectionAccessLevel.ReadWrite,
            colMgr.fetch(shared.uid).accessLevel)
        val seeded = fake.collectionUids()
        val held = mapOf("address book" to book.uid, "ordinary calendar named Birthdays" to ordinary.uid,
            "received read-write active calendar" to shared.uid).mapValues { (_, uid) -> uid to state(colMgr, uid) }
        val birthday = BirthdayCalendar.birthdayOf(VCARD)
        assertNotNull("PREREQUISITE: the fixture contact has a birthday", birthday)
        val expectedUid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val expectedIcs = BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(expectedUid, birthday!!.name, birthday.month, birthday.day))
        val known = seeded.joinToString("|") { Regex.escape(it) }

        withActivationSettings(seeded) { settings ->
            awaitState(settings, on = false, "PREREQUISITE: the setting reads off: no calendar qualifies")
            val newCalendarMembers = fake.hold("GET", Regex("collection/(?!($known)/)[^/]+/member/"))
            val since = fake.uploadDeps.size
            settings.turn(on = true)
            assertTrue("FEATURE_ACTIVATION: turning on verifies a new calendar's members before filling it",
                newCalendarMembers.arrivesWithin(60_000))
            val created = MEMBER_PATH.find(newCalendarMembers.request!!)!!.groupValues[1]
            assertTrue("FEATURE_ACTIVATION: the verified calendar is a newly created one", created !in seeded && created in fake.collectionUids())
            assertTrue("nothing is written into it before its members are verified", fake.itemUids(created).isEmpty())
            assertBusy(settings)
            // The server lists a collection's creator as its only, Admin, member.
            fake.setMembers(created, listOf(username to ADMIN))
            newCalendarMembers.release()
            awaitState(settings, on = true, "the setting to read on after the turn-on")

            assertEquals("FEATURE_ACTIVATION: exactly one calendar is created", seeded + created, fake.collectionUids())
            val fresh = colMgr.fetch(created)
            assertFalse(fresh.isDeleted)
            assertEquals("it is a calendar", Constants.ETEBASE_TYPE_CALENDAR, fresh.collectionType)
            assertEquals("FEATURE_ACTIVATION: it carries the active marker", MARKER_ACTIVE, String(fresh.content, Charsets.UTF_8))
            val itemMgr = colMgr.getItemManager(fresh)
            val live = fake.itemUids(created).map { itemMgr.fetch(it) }.filter { !it.isDeleted }
            assertEquals("FEATURE_ACTIVATION: it holds exactly the contact's generated birthday", listOf(expectedIcs),
                live.map { String(it.content, Charsets.UTF_8) })
            assertTrue("FEATURE_ACTIVATION: written fenced on the new calendar's root", listOf(created) in fake.uploadDeps.drop(since))
            for ((label, entry) in held) assertEquals("the $label is unchanged", entry.second, state(colMgr, entry.first))
        }
    }

    @Test fun turningOffInSettingsRetiresEveryQualifyingCalendarAndRemovesOnlyGeneratedEvents() {
        val colMgr = server.collectionManager
        val qualifying = (1..2).map { collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE) }
        val generated = HashMap<String, Item>()
        val ordinaryBefore = HashMap<String, Pair<String, ItemState>>()
        for (calendar in qualifying) {
            fake.setMembers(calendar.uid, listOf(username to ADMIN))
            generated[calendar.uid] = uploadItem(calendar, "generated", GENERATED_ICS)
            val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
            ordinaryBefore[calendar.uid] = ordinary.uid to state(colMgr, calendar.uid).items.getValue(ordinary.uid)
        }
        val shared = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(shared.uid, listOf(username to ADMIN, OTHER_MEMBER to ADMIN))
        uploadItem(shared, "shared-dentist", ORDINARY_ICS)
        uploadItem(shared, "shared-generated", GENERATED_ICS)
        val sharedBefore = state(colMgr, shared.uid)
        val rootsBefore = qualifying.associate { it.uid to colMgr.fetch(it.uid).etag }
        val seeded = fake.collectionUids()
        val alternatives = qualifying.joinToString("|") { Regex.escape(it.uid) }

        withActivationSettings(seeded) { settings ->
            awaitState(settings, on = true, "PREREQUISITE: the setting reads on: this user's own calendars qualify")
            // Armed after the state check, which lists the same members.
            val verify = fake.hold("GET", Regex("collection/($alternatives)/member/"))
            val since = fake.uploadDeps.size
            settings.turn(on = false)
            assertTrue("FEATURE_ACTIVATION: turning off verifies a qualifying calendar's members", verify.arrivesWithin(60_000))
            assertEquals("nothing is written before the members are verified", since, fake.uploadDeps.size)
            assertBusy(settings)
            verify.release()
            awaitState(settings, on = false, "the setting to read off after the turn-off")

            for (calendar in qualifying) {
                val fresh = colMgr.fetch(calendar.uid)
                assertFalse("FEATURE_ACTIVATION: a turned-off calendar is kept", fresh.isDeleted)
                assertEquals("FEATURE_ACTIVATION: every qualifying calendar is retired", MARKER_RETIRED, String(fresh.content, Charsets.UTF_8))
                assertNotEquals("its root moved", rootsBefore.getValue(calendar.uid), fresh.etag)
                val itemMgr = colMgr.getItemManager(fresh)
                assertTrue("FEATURE_ACTIVATION: its generated event is removed", itemMgr.fetch(generated.getValue(calendar.uid).uid).isDeleted)
                val (ordinaryUid, before) = ordinaryBefore.getValue(calendar.uid)
                assertEquals("its ordinary event and metadata are unchanged", before, state(colMgr, calendar.uid).items.getValue(ordinaryUid))
                assertTrue("FEATURE_ACTIVATION: its cleanup is fenced on its root", listOf(calendar.uid) in fake.uploadDeps.drop(since))
            }
            assertEquals("the extra-member active calendar is untouched", sharedBefore, state(colMgr, shared.uid))
            assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
        }
    }

    @Test fun turningOnAfterARecentCollectionRefreshPublishesTheNewCalendarToTheCache() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        val contact = uploadItem(book, "contact-alex", VCARD)
        val shared = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(shared.uid, listOf(OTHER_MEMBER to ADMIN, username to READ_WRITE))
        uploadItem(shared, "shared-dentist", ORDINARY_ICS)
        // Received from its owner: this user may write but is not Admin, so C3 rejects it on access alone.
        fake.setAccessLevel(shared.uid, READ_WRITE)
        // Preconditions, read fresh through the SDK: the role the run will see (as BirthdayReconciliationRuntimeTest).
        val listedCalendars = colMgr.list(Constants.ETEBASE_TYPE_CALENDAR)
        assertTrue("PREREQUISITE: the calendar listing is complete", listedCalendars.isDone)
        assertEquals("PREREQUISITE: the received calendar is listed as ReadWrite for this user", CollectionAccessLevel.ReadWrite,
            listedCalendars.data.single { it.uid == shared.uid }.accessLevel)
        assertEquals("PREREQUISITE: the received calendar is fetched as ReadWrite for this user", CollectionAccessLevel.ReadWrite,
            colMgr.fetch(shared.uid).accessLevel)
        val seeded = fake.collectionUids()
        val birthday = BirthdayCalendar.birthdayOf(VCARD)
        assertNotNull("PREREQUISITE: the fixture contact has a birthday", birthday)
        val expectedUid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        val expectedIcs = BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(expectedUid, birthday!!.name, birthday.month, birthday.day))
        val known = seeded.joinToString("|") { Regex.escape(it) }

        withActivationAccount(seeded) {
            val (account, generation) = checkNotNull(activationIdentity)
            val fetchKey = "${account.name}\u0000$generation"
            var created = ""
            withSettings { settings ->
                awaitState(settings, on = false, "PREREQUISITE: the setting reads off: no calendar qualifies")
                val newCalendarMembers = fake.hold("GET", Regex("collection/(?!($known)/)[^/]+/member/"))
                val since = fake.uploadDeps.size
                settings.turn(on = true)
                assertTrue("FEATURE_ACTIVATION: turning on verifies a new calendar's members before filling it",
                    newCalendarMembers.arrivesWithin(60_000))
                created = MEMBER_PATH.find(newCalendarMembers.request!!)!!.groupValues[1]
                assertTrue("FEATURE_ACTIVATION: the verified calendar is a newly created one", created !in seeded && created in fake.collectionUids())
                assertBusy(settings)
                assertFalse("PREREQUISITE: the new calendar is not in this account's cache yet", created in cachedCalendarUids(account, colMgr))

                // While the action is parked after its create and before its fill: this exact generation has just
                // finished a full collection-list refresh, as CollectionListRefresh.run leaves it.
                assertTrue("PREREQUISITE: the discovery-complete key is written",
                    AccountSettings.writeCollectionListTypes(manager, account, CollectionListRefresh.discoveryTypesKey))
                assertEquals("PREREQUISITE: the discovery-complete key reads back", CollectionListRefresh.discoveryTypesKey,
                    AccountSettings.collectionListTypes(manager, account))
                val recentFetch = System.currentTimeMillis()
                CollectionListRefresh.collectionLastFetchMap[fetchKey] = recentFetch
                // A normal, non-forced refresh of this generation now skips: it sends nothing, caches nothing and leaves
                // the entry. The action is parked, so no other request can arrive meanwhile.
                val requestsBefore = fake.requests.size
                CollectionListRefresh.run(context, account, AccountSettings(context, account),
                    OkHttpClient.Builder().addInterceptor(fake).build(), false, generation)
                assertEquals("PREREQUISITE: a normal refresh of this generation is skipped now", requestsBefore, fake.requests.size)
                assertEquals("PREREQUISITE: the skipped refresh leaves the recent-fetch entry", recentFetch,
                    CollectionListRefresh.collectionLastFetchMap[fetchKey])
                assertFalse("PREREQUISITE: the skipped refresh caches nothing", created in cachedCalendarUids(account, colMgr))

                // The server lists a collection's creator as its only, Admin, member.
                fake.setMembers(created, listOf(username to ADMIN))
                newCalendarMembers.release()
                awaitState(settings, on = true, "the setting to read on after the turn-on")

                // The server side succeeded before the cache is looked at.
                assertEquals("FEATURE_ACTIVATION: exactly one calendar is created", seeded + created, fake.collectionUids())
                val fresh = colMgr.fetch(created)
                assertFalse(fresh.isDeleted)
                assertEquals("FEATURE_ACTIVATION: it carries the active marker", MARKER_ACTIVE, String(fresh.content, Charsets.UTF_8))
                val itemMgr = colMgr.getItemManager(fresh)
                val live = fake.itemUids(created).map { itemMgr.fetch(it) }.filter { !it.isDeleted }
                assertEquals("FEATURE_ACTIVATION: it holds exactly the contact's generated birthday", listOf(expectedIcs),
                    live.map { String(it.content, Charsets.UTF_8) })
                assertTrue("FEATURE_ACTIVATION: written fenced on the new calendar's root", listOf(created) in fake.uploadDeps.drop(since))

                val entryUnchanged = CollectionListRefresh.collectionLastFetchMap[fetchKey] == recentFetch
                assertTrue("FEATURE_ACTIVATION_CACHE: the new calendar is published in this account's cache after the turn-on " +
                    "[recentFetchEntryUnchanged=$entryUnchanged]", created in cachedCalendarUids(account, colMgr))
            }
        }
    }

    /**
     * C5: a turn-off whose cleanup did not finish leaves the calendar retired, so the setting reads off; the leftover
     * generated event is not touched by passive maintenance (C4), and the next explicit turn-on removes it.
     */
    @Test fun turningOnAgainAfterAnUnfinishedTurnOffRemovesTheRemainingGeneratedEvents() {
        val colMgr = server.collectionManager
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        val generatedItem = uploadItem(calendar, "generated", GENERATED_ICS)
        val ordinary = uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val ordinaryBefore = state(colMgr, calendar.uid).items.getValue(ordinary.uid)
        val activeRoot = colMgr.fetch(calendar.uid).etag
        val seeded = fake.collectionUids()
        val writes = Regex("collection/${Regex.escape(calendar.uid)}/item/(batch|transaction)/")
        val known = seeded.joinToString("|") { Regex.escape(it) }

        withActivationSettings(seeded) { settings ->
            val (account, generation) = checkNotNull(activationIdentity)
            awaitState(settings, on = true, "PREREQUISITE: the setting reads on")
            // The retirement (the calendar's own root-item transaction) passes; the cleanup after it is parked.
            val cleanup = fake.hold("POST", writes, skip = 1)
            assertEquals("PREREQUISITE: no scripted answer is armed", 0, fake.pendingAnswers())
            val since = fake.uploadDeps.size
            settings.turn(on = false)
            assertTrue("PREREQUISITE: the turn-off reaches the cleanup of the retired calendar", cleanup.arrivesWithin(60_000))
            val retired = colMgr.fetch(calendar.uid)
            assertEquals("PREREQUISITE: the calendar is retired before its cleanup", MARKER_RETIRED, String(retired.content, Charsets.UTF_8))
            assertNotEquals("PREREQUISITE: the retirement moved the root", activeRoot, retired.etag)
            assertFalse("PREREQUISITE: its generated event is still there", colMgr.getItemManager(retired).fetch(generatedItem.uid).isDeleted)
            assertBusy(settings)
            try {
                // Only the parked cleanup of this calendar is answered with a server error, and it is not applied.
                fake.answer("POST", writes, 500)
                cleanup.release()
                awaitState(settings, on = false, "the setting to read off after the unfinished turn-off")
                assertEquals("PREREQUISITE: the armed failure was consumed by that cleanup", 0, fake.pendingAnswers())
            } finally {
                fake.clearAnswers()
            }
            val afterFirst = colMgr.fetch(calendar.uid)
            assertEquals("PREREQUISITE: the calendar stays retired", MARKER_RETIRED, String(afterFirst.content, Charsets.UTF_8))
            assertEquals("PREREQUISITE: the failed cleanup changed no root", retired.etag, afterFirst.etag)
            assertFalse("PREREQUISITE: the failed cleanup left the generated event",
                colMgr.getItemManager(afterFirst).fetch(generatedItem.uid).isDeleted)
            assertFalse("PREREQUISITE: no fenced cleanup was routed", listOf(calendar.uid) in fake.uploadDeps.drop(since))
            assertEquals("PREREQUISITE: the ordinary event and metadata are unchanged", ordinaryBefore,
                state(colMgr, calendar.uid).items.getValue(ordinary.uid))
            assertEquals("PREREQUISITE: no calendar is created or removed", seeded, fake.collectionUids())

            // C4: passive maintenance never cleans up without a qualifying active calendar.
            val passive = fake.uploadDeps.size
            BirthdayMaintenance.run(context, account, SyncStatusStore(context).identity(account, generation), "address-book sync")
            assertEquals("FEATURE_PASSIVE_GATE: a passive run writes nothing while only a retired calendar is left", passive, fake.uploadDeps.size)
            assertFalse("FEATURE_PASSIVE_GATE: the leftover generated event stays after a passive run",
                colMgr.getItemManager(colMgr.fetch(calendar.uid)).fetch(generatedItem.uid).isDeleted)

            // The next explicit turn-on, with every route answering normally.
            val newCalendarMembers = fake.hold("GET", Regex("collection/(?!($known)/)[^/]+/member/"))
            val again = fake.uploadDeps.size
            settings.turn(on = true)
            assertTrue("PREREQUISITE: the turn-on verifies its new calendar's members", newCalendarMembers.arrivesWithin(60_000))
            val created = MEMBER_PATH.find(newCalendarMembers.request!!)!!.groupValues[1]
            assertBusy(settings)
            fake.setMembers(created, listOf(username to ADMIN))
            newCalendarMembers.release()
            awaitState(settings, on = true, "the setting to read on after the turn-on")

            val after = colMgr.fetch(calendar.uid)
            assertFalse("the retired calendar is kept", after.isDeleted)
            assertEquals("it stays retired", MARKER_RETIRED, String(after.content, Charsets.UTF_8))
            assertEquals("exactly one calendar is created", seeded + created, fake.collectionUids())
            assertEquals("the ordinary event and metadata are unchanged", ordinaryBefore,
                state(colMgr, calendar.uid).items.getValue(ordinary.uid))
            assertTrue("FEATURE_ACTIVATION_RETRY: the turn-on removes the retired calendar's remaining generated event",
                colMgr.getItemManager(after).fetch(generatedItem.uid).isDeleted)
            assertTrue("FEATURE_ACTIVATION_RETRY: that cleanup is fenced on the retired calendar's current root",
                listOf(calendar.uid) in fake.uploadDeps.drop(again))
            assertEquals("the retired calendar itself is not updated again", afterFirst.etag, after.etag)
        }
    }

    /**
     * The setting (C5, C7) reads the server's state and writes nothing by reading it. A change that fails leaves the
     * state it was in and says so, and the next one can succeed.
     */
    @Test fun theSettingReadsTheServerStateAndAFailedChangeLeavesIt() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        uploadItem(book, "contact-alex", VCARD)
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val seeded = fake.collectionUids()
        val known = seeded.joinToString("|") { Regex.escape(it) }

        withActivationSettings(seeded) { settings ->
            // An existing install that had the retired per-account opt-in stored as off: the marker decides, and the
            // stored value is never read, migrated or cleared.
            manager.setUserData(settings.account, LEGACY_BIRTHDAYS_FLAG, "false")
            val uploads = fake.uploadDeps.size
            val requests = fake.requests.size
            awaitState(settings, on = true, "the setting to read the server's state")
            assertEquals("reading writes nothing", uploads, fake.uploadDeps.size)
            assertTrue("reading creates nothing", fake.requests.drop(requests).none { it.substringBefore('?') == "POST collection/" })

            settings.turn(on = false)
            awaitState(settings, on = false, "the setting to read off after the turn-off")
            assertEquals("the calendar is retired", MARKER_RETIRED, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
            assertEquals(BirthdayReconciler.RunStatus.DONE, (settings.outcome() as? ContactsWrite.Admitted)?.result?.status)

            // On, but the create is answered with a server error and not applied: the setting reads off again.
            try {
                fake.answer("POST", Regex("collection/"), 500)
                settings.turn(on = true)
                awaitState(settings, on = false, "the setting to read off after the failed turn-on")
                assertEquals("PREREQUISITE: the armed failure was consumed by the create", 0, fake.pendingAnswers())
            } finally {
                fake.clearAnswers()
            }
            assertNotEquals("the failed change is not reported as done", BirthdayReconciler.RunStatus.DONE,
                (settings.outcome() as? ContactsWrite.Admitted)?.result?.status)
            assertEquals("no calendar was created", seeded, fake.collectionUids())

            val newCalendarMembers = fake.hold("GET", Regex("collection/(?!($known)/)[^/]+/member/"))
            settings.turn(on = true)
            assertTrue("PREREQUISITE: the turn-on verifies its new calendar's members", newCalendarMembers.arrivesWithin(60_000))
            val created = MEMBER_PATH.find(newCalendarMembers.request!!)!!.groupValues[1]
            fake.setMembers(created, listOf(username to ADMIN))
            newCalendarMembers.release()
            awaitState(settings, on = true, "the setting to read on after the turn-on")
            assertEquals("the retired opt-in value is left as stored", "false",
                manager.getUserData(settings.account, LEGACY_BIRTHDAYS_FLAG))
        }
    }

    @Test fun pausedContactsLeavesBirthdaysOnAndRefusesAChange() {
        val colMgr = server.collectionManager
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        withActivationSettings(fake.collectionUids()) { settings ->
            val policy = SystemSyncPolicy(context)
            val contacts = SystemSyncPolicy.Type.CONTACTS
            fun settle(description: String) = waitUntil(description) {
                policy.reconcile(settings.account, settings.generation, contacts) == SystemSyncPolicy.Result.APPLIED
            }
            policy.setMode(settings.account, settings.generation, contacts, SystemSyncPolicy.Mode.WEB_ONLY)
            settle("Contacts pause settles")
            val uploads = fake.uploadDeps.size
            assertEquals(ContactsWriterBlock.PAUSED, settings.block)
            assertEquals(State.ON, settings.state)
            settings.turn(on = false)
            assertEquals(ContactsWrite.Refused(ContactsWriterBlock.PAUSED), settings.outcome())
            assertEquals(MARKER_ACTIVE, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
            assertEquals(uploads, fake.uploadDeps.size)

            policy.setMode(settings.account, settings.generation, contacts, SystemSyncPolicy.Mode.BOTH)
            settle("Contacts enablement settles")
            waitUntil("Birthdays sees that Contacts sync again") { settings.block == null }
            settings.turn(on = false)
            awaitState(settings, on = false, "Birthdays turns off after Contacts settles")
            assertEquals(MARKER_RETIRED, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
        }
    }

    @Test fun enablingContactsLeavesBirthdaysOffUntilTheTransitionSettles() {
        val colMgr = server.collectionManager
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_RETIRED)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        withActivationSettings(fake.collectionUids()) { settings ->
            val policy = SystemSyncPolicy(context)
            val contacts = SystemSyncPolicy.Type.CONTACTS
            fun settle(description: String) = waitUntil(description) {
                policy.reconcile(settings.account, settings.generation, contacts) == SystemSyncPolicy.Result.APPLIED
            }
            val previousPermission = SystemSyncPolicy.permissionGrantedForTesting
            SystemSyncPolicy.permissionGrantedForTesting = { false }
            try {
                policy.setMode(settings.account, settings.generation, contacts, SystemSyncPolicy.Mode.WEB_ONLY)
                settle("Contacts pause settles")
                assertEquals(SystemSyncPolicy.Result.WAITING,
                    policy.setMode(settings.account, settings.generation, contacts, SystemSyncPolicy.Mode.BOTH))
                val uploads = fake.uploadDeps.size
                assertEquals(ContactsWriterBlock.ENABLING, settings.block)
                assertEquals(State.OFF, settings.state)
                settings.turn(on = true)
                assertEquals(ContactsWrite.Refused(ContactsWriterBlock.ENABLING), settings.outcome())
                assertEquals(MARKER_RETIRED, String(colMgr.fetch(calendar.uid).content, Charsets.UTF_8))
                assertEquals(uploads, fake.uploadDeps.size)

                SystemSyncPolicy.permissionGrantedForTesting = { true }
                settle("Contacts enablement settles")
                waitUntil("Birthdays sees that Contacts sync again") { settings.block == null }
                assertEquals(State.OFF, settings.state)
            } finally {
                SystemSyncPolicy.permissionGrantedForTesting = previousPermission
            }
        }
    }

    @Test fun anExplicitTurnOffAndAnOverlappingMaintenanceTriggerRunOnePassAtATime() {
        val colMgr = server.collectionManager
        val qualifying = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(qualifying.uid, listOf(username to ADMIN))
        uploadItem(qualifying, "ordinary-dentist", ORDINARY_ICS)
        // Active and Admin but shared with another member: every engine pass checks its complete member list (C3) and
        // it never qualifies, so a turn-off leaves it untouched. Its member checks count the passes that were run.
        val witness = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(witness.uid, listOf(username to ADMIN, OTHER_MEMBER to ADMIN))
        uploadItem(witness, "shared-dentist", ORDINARY_ICS)
        val seeded = fake.collectionUids()
        val witnessBefore = state(colMgr, witness.uid)
        val memberCheck = Regex("collection/${Regex.escape(witness.uid)}/member/")
        val passes = { fake.requests.count { memberCheck.matches(it.substringAfter(' ').substringBefore('?')) } }

        withActivationAccount(seeded) {
            val (account, generation) = checkNotNull(activationIdentity)
            val admitted = SyncStatusStore(context).identity(account, generation)

            // Positive control: one uncontended maintenance trigger is exactly one pass.
            val beforeControl = passes()
            BirthdayMaintenance.run(context, account, admitted, "control trigger")
            assertEquals("PREREQUISITE: one uncontended trigger runs exactly one pass", beforeControl + 1, passes())

            // A genuine explicit turn-off pass is parked at its member check; a maintenance trigger arrives meanwhile.
            val turnCheck = fake.hold("GET", memberCheck)
            val start = passes()
            val turnResult = java.util.concurrent.atomic.AtomicReference<SystemSyncPolicy.ContactsWrite<BirthdayReconciler.RunResult?>>()
            val turnRun = Thread { turnResult.set(BirthdayMaintenance.turn(context, account, generation, false) { true }) }
            val maintenance = Thread { BirthdayMaintenance.run(context, account, admitted, "address-book sync") }
            try {
                turnRun.start()
                assertTrue("PREREQUISITE: the turn-off's pass has started and is parked at its member check",
                    turnCheck.arrivesWithin(60_000))
                assertTrue("PREREQUISITE: the parked pass is the turn-off's own", turnCheck.parkedThread === turnRun)
                maintenance.start()
                maintenance.join(60_000)
                assertFalse("PREREQUISITE: the maintenance trigger has returned", maintenance.isAlive)
                assertTrue("PREREQUISITE: the turn-off's pass is still parked", turnRun.isAlive)
                assertEquals("FEATURE_BIRTHDAY_TURN_SERIALIZATION: no maintenance pass for the account starts while an explicit turn is running",
                    start + 1, passes())
                turnCheck.release()
                turnRun.join(60_000)
                assertFalse("the turn-off, with any follow-up, has finished", turnRun.isAlive)
                assertEquals("FEATURE_BIRTHDAY_TURN_SERIALIZATION: the trigger that arrived during the turn is coalesced into exactly one more pass",
                    start + 2, passes())
            } finally {
                // No Birthdays thread may outlive this block: the fixture then removes the account and its transport.
                turnCheck.release()
                listOf(turnRun, maintenance).forEach { it.join(60_000) }
            }
            assertTrue("no Birthdays thread is still running", listOf(turnRun, maintenance).none { it.isAlive })

            // The explicit action's own outcome is kept.
            val result = (turnResult.get() as? ContactsWrite.Admitted)?.result
            assertEquals("the turn-off finished", BirthdayReconciler.RunStatus.DONE, result?.status)
            assertEquals("the turn-off wrote exactly the qualifying calendar", listOf(qualifying.uid), result?.written)
            assertEquals("the qualifying calendar is retired", MARKER_RETIRED, String(colMgr.fetch(qualifying.uid).content, Charsets.UTF_8))
            assertEquals("the shared active calendar is untouched", witnessBefore, state(colMgr, witness.uid))
            assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
            assertEquals("the row still holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
        }
    }

    @Test fun birthdaysWritesRequestACalendarSyncForTheirOwnAccountOnly() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        val contact = uploadItem(book, "contact-alex", VCARD)
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val seeded = fake.collectionUids()
        assertNotNull("PREREQUISITE: the fixture contact has a birthday", BirthdayCalendar.birthdayOf(VCARD))
        val generatedUid = BirthdayCalendar.eventUid(book.uid, contact.uid)
        fun generatedLive() = state(colMgr, calendar.uid).items.values
            .count { !it.deleted && BirthdayCalendar.eventFields(it.content)?.uid == generatedUid }

        // Every sync request the app dispatches passes this existing test-only hold instead of ContentResolver.
        val previousDispatch = requestSyncDispatchOverride
        val dispatched = CopyOnWriteArrayList<Triple<Account?, String, Bundle>>()
        requestSyncDispatchOverride = { requested, authority, extras -> dispatched += Triple(requested, authority, Bundle(extras)) }
        try {
            withActivationAccount(seeded) {
                val (account, generation) = checkNotNull(activationIdentity)
                val store = SyncStatusStore(context)
                fun calendarRequests() = dispatched.filter { it.second == CalendarContract.AUTHORITY }
                // Only requests from here on are this test's subject; whatever the fixture's setup dispatched is not.
                dispatched.clear()

                // Control: while this account's cache holds no active Birthdays calendar, Birthdays is off and a trigger
                // stops at once; it writes and requests nothing. The calendar is then published back for the rest of
                // this test, through the cache's own write path as a collection refresh does.
                val cache = EtebaseLocalCache.getInstance(context, account.name)
                synchronized(cache) { cache.collectionUnset(colMgr, calendar.uid) }
                BirthdayMaintenance.run(context, account, store.identity(account, generation), "address-book sync")
                assertEquals("OFF: nothing is generated while Birthdays is off", 0, generatedLive())
                assertTrue("OFF: no sync is requested while Birthdays is off", dispatched.isEmpty())
                synchronized(cache) { cache.collectionSet(colMgr, colMgr.fetch(calendar.uid)) }

                // Control: a trigger admitted for another generation is skipped; it writes and requests nothing.
                BirthdayMaintenance.run(context, account, store.identity(account, "not-$generation"), "stale trigger")
                assertEquals("PREREQUISITE: a skipped run writes nothing", 0, generatedLive())
                assertTrue("a skipped run requests no sync", dispatched.isEmpty())

                // The real maintenance entry point, admitted as a sync hook admits it, writes the contact's birthday.
                BirthdayMaintenance.run(context, account, store.identity(account, generation), "address-book sync")
                assertEquals("PREREQUISITE: the run wrote the contact's birthday", 1, generatedLive())
                assertEquals("FEATURE_BIRTHDAY_CALENDAR_SYNC: a maintenance run that wrote requests a calendar sync for its own account",
                    listOf(account), calendarRequests().map { it.first })
                assertEquals("the calendar request carries the account's current identity, so a replaced account skips it",
                    store.identity(account), syncMainIdentity(calendarRequests().single().third))
                assertTrue("only the calendar authority is requested (no contacts sync that would trigger Birthdays again)",
                    dispatched.all { it.second == CalendarContract.AUTHORITY })

                // Control: a run with nothing left to write requests no further sync.
                BirthdayMaintenance.run(context, account, store.identity(account, generation), "address-book sync")
                assertEquals("a run with nothing to write leaves the birthday as it was", 1, generatedLive())
                assertEquals("a run that wrote nothing requests no further sync", 1, calendarRequests().size)

                // The explicit turn-off writes (retirement, then cleanup of the generated event).
                val turn = BirthdayMaintenance.turn(context, account, generation, false) { true }
                assertEquals(BirthdayReconciler.RunStatus.DONE, (turn as? ContactsWrite.Admitted)?.result?.status)
                assertEquals("the turn-off removed the generated birthday", 0, generatedLive())
                assertEquals("FEATURE_BIRTHDAY_CALENDAR_SYNC: an explicit turn-off that wrote requests a calendar sync for its own account",
                    listOf(account, account), calendarRequests().map { it.first })
                assertTrue("no sync is requested for any other account", dispatched.all { it.first == account })
                assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
                assertEquals("the row still holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
            }
        } finally {
            requestSyncDispatchOverride = previousDispatch
        }
    }

    @Test fun overlappingMaintenanceTriggersForOneAccountRunOnePassAtATimeAndCoalesceIntoOneRerun() {
        val colMgr = server.collectionManager
        val book = collection(colMgr, Constants.ETEBASE_TYPE_ADDRESS_BOOK, "Contacts", "")
        val contact = uploadItem(book, "contact-alex", VCARD)
        val calendar = collection(colMgr, Constants.ETEBASE_TYPE_CALENDAR, "Birthdays", MARKER_ACTIVE)
        fake.setMembers(calendar.uid, listOf(username to ADMIN))
        uploadItem(calendar, "ordinary-dentist", ORDINARY_ICS)
        val seeded = fake.collectionUids()
        val birthday = BirthdayCalendar.birthdayOf(VCARD)
        assertNotNull("PREREQUISITE: the fixture contact has a birthday", birthday)
        val expectedIcs = BirthdayCalendar.eventIcs(BirthdayCalendar.BirthdayEvent(
            BirthdayCalendar.eventUid(book.uid, contact.uid), birthday!!.name, birthday.month, birthday.day))
        val expectedContents = listOf(ORDINARY_ICS, expectedIcs).sorted()
        // Every engine pass checks the destination's complete member list exactly once (C3); the post-check does not.
        // So the member-list requests for this calendar count the passes that were run.
        val memberCheck = Regex("collection/${Regex.escape(calendar.uid)}/member/")
        val passes = { fake.requests.count { memberCheck.matches(it.substringAfter(' ').substringBefore('?')) } }
        fun liveContents() = state(colMgr, calendar.uid).items.values.filter { !it.deleted }.map { it.content }.sorted()

        withActivationAccount(seeded) {
            val (account, generation) = checkNotNull(activationIdentity)
            val admitted = SyncStatusStore(context).identity(account, generation)

            // Positive control: one uncontended trigger through the real maintenance entry point is one pass, and it
            // fills the calendar with the contact's birthday.
            val beforeControl = passes()
            BirthdayMaintenance.run(context, account, admitted, "control trigger")
            assertEquals("PREREQUISITE: one uncontended trigger runs exactly one pass", beforeControl + 1, passes())
            assertEquals("PREREQUISITE: that pass wrote the contact's birthday next to the ordinary event", expectedContents, liveContents())

            // The first trigger's pass is parked at its member check; two more triggers for the same account arrive.
            val firstCheck = fake.hold("GET", memberCheck)
            val start = passes()
            val firstRun = Thread { BirthdayMaintenance.run(context, account, admitted, "first trigger") }
            val overlapping = listOf("second trigger", "third trigger").map { trigger ->
                Thread { BirthdayMaintenance.run(context, account, admitted, trigger) }
            }
            try {
                firstRun.start()
                assertTrue("PREREQUISITE: the first trigger's pass has started and is parked at its member check",
                    firstCheck.arrivesWithin(60_000))
                overlapping.forEach { it.start() }
                overlapping.forEach { it.join(60_000) }
                assertTrue("PREREQUISITE: the overlapping triggers have returned", overlapping.none { it.isAlive })
                assertTrue("PREREQUISITE: the first trigger's pass is still parked", firstRun.isAlive)
                assertEquals("FEATURE_BIRTHDAY_SERIALIZATION: no second Birthdays pass for the account starts while one is running",
                    start + 1, passes())
                firstCheck.release()
                firstRun.join(60_000)
                assertFalse("the first trigger's run, with its follow-up, has finished", firstRun.isAlive)
                assertEquals("FEATURE_BIRTHDAY_SERIALIZATION: the triggers that arrived during the run are coalesced into exactly one more pass",
                    start + 2, passes())
            } finally {
                // No maintenance thread may outlive this block: the fixture then removes the account and its transport.
                firstCheck.release()
                (overlapping + firstRun).forEach { it.join(60_000) }
            }
            assertTrue("no maintenance thread is still running", (overlapping + firstRun).none { it.isAlive })
            assertEquals("the calendar still holds exactly the ordinary event and one generated birthday", expectedContents, liveContents())
            assertEquals("no calendar is created or removed", seeded, fake.collectionUids())
            assertEquals("the row still holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
        }
    }

    private data class ItemState(val deleted: Boolean, val content: String, val name: String?, val mtime: Long?)
    private data class CollectionState(val root: String, val content: String, val name: String?, val items: Map<String, ItemState>)

    private fun state(colMgr: CollectionManager, uid: String): CollectionState {
        val collection = colMgr.fetch(uid)
        val itemMgr = colMgr.getItemManager(collection)
        return CollectionState(collection.etag, String(collection.content, Charsets.UTF_8), collection.meta.name,
            fake.itemUids(uid).associateWith { itemUid ->
                itemMgr.fetch(itemUid).let { ItemState(it.isDeleted, String(it.content, Charsets.UTF_8), it.meta.name, it.meta.mtime) }
            })
    }

    private fun collection(colMgr: CollectionManager, type: String, name: String, content: String): Collection =
        colMgr.create(type, ItemMetadata().apply { this.name = name }, content).also { colMgr.upload(it) }

    private fun uploadItem(collection: Collection, name: String, content: String): Item {
        val itemMgr = server.collectionManager.getItemManager(collection)
        val item = itemMgr.create(ItemMetadata().apply {
            this.name = name
            mtime = 1_000L
        }, content)
        itemMgr.batch(arrayOf(item))
        return item
    }

    /** The Birthdays switch of the web settings, without its page: it reads the state, and one change runs at a time. */
    private inner class BirthdaysSetting(val account: Account, val generation: String) : AutoCloseable {
        private val worker = Executors.newSingleThreadExecutor()
        private var change: Future<ContactsWrite<BirthdayReconciler.RunResult?>>? = null
        val state get() = NativeSyncSettings.readNativeBirthdays(context, account, generation) { true }
        val block get() = SystemSyncPolicy(context).contactsWriterBlock(account, generation)
        val busy get() = change?.isDone == false

        fun turn(on: Boolean) {
            check(!busy)
            change = worker.submit(Callable {
                NativeSyncSettings.setNativeBirthdaysEnabled(context, account, generation, on) { true }
            })
        }

        fun outcome(): ContactsWrite<BirthdayReconciler.RunResult?> = checkNotNull(change).get(60, TimeUnit.SECONDS)

        /** No Birthdays work may outlive the account. */
        override fun close() {
            worker.shutdown()
            assertTrue("the Birthdays change ends before the account goes", worker.awaitTermination(60, TimeUnit.SECONDS))
        }
    }

    private fun assertBusy(setting: BirthdaysSetting) = assertTrue("the change is still running", setting.busy)

    /** Waits until the change has ended, then asserts what the server says now. */
    private fun awaitState(setting: BirthdaysSetting, on: Boolean, description: String) {
        waitUntil(description) { !setting.busy }
        assertEquals(description, if (on) State.ON else State.OFF, setting.state)
        assertNull("$description: nothing blocks a change", setting.block)
    }

    /** The calendar uids this account's own collection cache holds now, decoded with the SDK user's keys. */
    private fun cachedCalendarUids(account: Account, colMgr: CollectionManager): Set<String> {
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        return synchronized(cache) { cache.collectionList(colMgr, type = Constants.ETEBASE_TYPE_CALENDAR) }.map { it.col.uid }.toSet()
    }

    /** Runs [block] with the Birthdays setting of a fresh account whose cache holds the [published] collections. */
    private fun withActivationSettings(published: Set<String>, block: (BirthdaysSetting) -> Unit) =
        withActivationAccount(published) { withSettings(block) }

    /** Runs [block] with the Birthdays setting of the fixture's account. Every hold is released before it closes. */
    private fun withSettings(block: (BirthdaysSetting) -> Unit) {
        val (account, generation) = checkNotNull(activationIdentity)
        BirthdaysSetting(account, generation).use { setting ->
            try {
                block(setting)
            } finally {
                fake.releaseAll()
            }
        }
    }

    /** Runs [block] for a fresh account ([activationIdentity]) whose cache holds the [published] collections. */
    private fun withActivationAccount(published: Set<String>, block: () -> Unit) {
        val generation = "birthday-activation-${System.nanoTime()}"
        val account = Account("birthday-activation-${System.nanoTime()}@example.invalid", App.accountType)
        val other = Account("birthday-activation-other-${System.nanoTime()}@example.invalid", App.accountType)
        val otherGeneration = "birthday-activation-other-${System.nanoTime()}"
        activationIdentity = account to generation
        // Everything this fixture changes is captured first and restored from these values, never to a default.
        val previousMasterSync = ContentResolver.getMasterSyncAutomatically()
        val previousInterceptor = HttpClient.testInterceptor
        val previousBootstrap = App.postLoginBootstrapSucceeded
        // ActiveAccountManager's two preference keys exactly as found: absent, or their literal string. One getAll()
        // copy; a stored non-string fails here, before anything is changed, and is never normalized.
        val previousActive: Map<String, String?> = context.getSharedPreferences(ACTIVE_ACCOUNT_PREFS, Context.MODE_PRIVATE).all
            .let { all ->
                ACTIVE_ACCOUNT_KEYS.associateWith { key ->
                    all[key]?.let { value -> value as? String ?: error("PREREQUISITE: the active-account preference $key is not a string") }
                }
            }
        var primary: Throwable? = null
        try {
            ContentResolver.setMasterSyncAutomatically(false)
            HttpClient.testInterceptor = fake
            for (row in listOf(account, other)) {
                check(manager.addAccountExplicitly(row, null, null))
                for (authority in TaskProvider.TASK_PROVIDERS.map { it.authority } + CalendarContract.AUTHORITY + App.addressBooksAuthority) {
                    ContentResolver.setIsSyncable(row, authority, 0)
                }
            }
            AccountSettings.setUserData(manager, account, URI(fake.baseUrl), username)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
            check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
            AccountSettings(context, account).etebaseSession = session
            check(AccountSettings.writeVerified(manager, other, AccountSettings.KEY_CREATION_ID, otherGeneration))
            // The passive Birthdays gate reads the calendars in this account's cache only. Publish the seeded server
            // state there through the cache's own write path, as a collection refresh does.
            val colMgr = server.collectionManager
            val cache = EtebaseLocalCache.getInstance(context, account.name)
            synchronized(cache) { published.sorted().map { colMgr.fetch(it) }.forEach { cache.collectionSet(colMgr, it) } }
            App.postLoginBootstrapSucceeded = true
            assertEquals("PREREQUISITE: the account's stored username is the SDK user", username, AccountSettings(context, account).username())
            assertEquals("PREREQUISITE: the account holds the SDK user's session", session, AccountSettings(context, account).etebaseSession)
            assertTrue("PREREQUISITE: this exact account row is present", account in manager.getAccountsByType(account.type))
            assertEquals("PREREQUISITE: the row holds this generation", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))

            block()

            assertEquals("the account generation is unchanged", generation, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
            assertTrue("the other account is still present", other in manager.getAccountsByType(other.type))
            assertEquals("the other account's generation is unchanged", otherGeneration,
                manager.getUserData(other, AccountSettings.KEY_CREATION_ID))
        } catch (t: Throwable) {
            primary = t
        }

        // Every step is attempted. A body failure stays
        // the reported failure, with cleanup failures attached.
        val cleanup = ArrayList<Throwable>()
        fun attempt(step: () -> Unit) {
            try {
                step()
            } catch (t: Throwable) {
                cleanup += t
            }
        }
        attempt { fake.releaseAll() }
        attempt { removeAccount(account) }
        attempt { removeAccount(other) }
        attempt {
            EtebaseLocalCache.clearUserCache(context, account.name)
            CollectionListRefresh.collectionLastFetchMap.keys.filter { it.startsWith("${account.name}\u0000") }
                .forEach { CollectionListRefresh.collectionLastFetchMap.remove(it) }
        }
        attempt {
            // Exactly the captured keys: each removed or written back as found, committed, then read back.
            val prefs = context.getSharedPreferences(ACTIVE_ACCOUNT_PREFS, Context.MODE_PRIVATE)
            val editor = prefs.edit()
            for ((key, value) in previousActive) {
                if (value == null) editor.remove(key) else editor.putString(key, value)
            }
            check(editor.commit()) { "the active-account preference could not be committed back" }
            val restored = prefs.all
            check(ACTIVE_ACCOUNT_KEYS.all { key -> restored[key] == previousActive[key] }) {
                "the active-account preference was not restored exactly"
            }
        }
        attempt { HttpClient.testInterceptor = previousInterceptor }
        attempt { App.postLoginBootstrapSucceeded = previousBootstrap }
        attempt { ContentResolver.setMasterSyncAutomatically(previousMasterSync) }
        primary?.let { failure ->
            cleanup.forEach(failure::addSuppressed)
            throw failure
        }
        cleanup.firstOrNull()?.let { failure ->
            cleanup.drop(1).forEach(failure::addSuppressed)
            throw failure
        }
    }

    private fun removeAccount(account: Account) {
        if (account !in manager.getAccountsByType(account.type)) return
        val removed = CountDownLatch(1)
        var confirmed = false
        AndroidCompat.removeAccount(manager, account) {
            confirmed = it
            removed.countDown()
        }
        assertTrue("account removal callback timed out", removed.await(10, TimeUnit.SECONDS))
        assertTrue("account removal was not confirmed", confirmed)
        assertFalse("the account is still present after its confirmed removal", account in manager.getAccountsByType(account.type))
    }

    private fun waitUntil(description: String, timeoutMillis: Long = 60_000, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (SystemClock.uptimeMillis() < deadline) {
            if (predicate()) return
            SystemClock.sleep(50)
        }
        assertTrue("Timed out waiting for $description", predicate())
    }

    companion object {
        /** The account data key of the retired per-account Birthdays opt-in; no app code reads or writes it any more. */
        private const val LEGACY_BIRTHDAYS_FLAG = "birthdays_enabled_v1"
        private const val ADMIN = 1L
        /** The server's access level for read-write (Etebase: read-only 0, admin 1, read-write 2). */
        private const val READ_WRITE = 2L
        /** ActiveAccountManager's preference file and its two keys (ActiveAccountManager.kt:11-13), for an exact restore. */
        private const val ACTIVE_ACCOUNT_PREFS = "active_account"
        private val ACTIVE_ACCOUNT_KEYS = listOf("account_name", "creation_id")
        private const val OTHER_MEMBER = "birthday-activation-sharer"
        private val MEMBER_PATH = Regex("collection/([^/]+)/member/")
        private const val MARKER_ACTIVE = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"active\"}"
        private const val MARKER_RETIRED = "{\"type\":\"silentsuite.birthdays\",\"v\":1,\"state\":\"retired\"}"
        private const val VCARD = "BEGIN:VCARD\r\nVERSION:4.0\r\nUID:contact-alex\r\nFN:Alex Example\r\nBDAY:19900315\r\nEND:VCARD\r\n"
        private const val GENERATED_ICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//SilentSuite//Birthdays v1//EN\r\n" +
            "BEGIN:VEVENT\r\nUID:ss-bday1-c8970a5b3457981540f4ee428f84a1f4\r\nDTSTAMP:19720101T000000Z\r\n" +
            "DTSTART;VALUE=DATE:19720315\r\nDTEND;VALUE=DATE:19720316\r\nRRULE:FREQ=YEARLY\r\n" +
            "SUMMARY:🎂 Alex Example\r\nTRANSP:TRANSPARENT\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
        private const val ORDINARY_ICS = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Other client//EN\r\n" +
            "BEGIN:VEVENT\r\nUID:ordinary-dentist\r\nDTSTAMP:20261031T120000Z\r\n" +
            "DTSTART:20261105T090000Z\r\nDTEND:20261105T100000Z\r\nSUMMARY:Dentist\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"

        private val username = "birthday-activation-${System.nanoTime()}"

        /** One Etebase signup for the whole class; the session works against any stand-in server. */
        private val session: String by lazy {
            val fake = FakeEtebaseServer()
            val client = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
            com.etebase.client.Account.signup(client, User(username, "birthday-activation@example.invalid"), "stand-in-server-only").save(null)
        }
    }
}
