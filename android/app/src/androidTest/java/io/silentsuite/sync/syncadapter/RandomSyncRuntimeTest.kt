package io.silentsuite.sync.syncadapter

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.app.NotificationManager
import android.content.ContentProviderClient
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.content.SyncResult
import android.database.Cursor
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.ContactsContract
import android.provider.ContactsContract.CommonDataKinds.GroupMembership
import android.provider.ContactsContract.CommonDataKinds.Note
import android.provider.ContactsContract.CommonDataKinds.StructuredName
import android.provider.ContactsContract.Data
import android.provider.ContactsContract.Groups
import android.provider.ContactsContract.RawContacts
import android.util.Log
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import at.bitfire.ical4android.Task
import at.bitfire.ical4android.TaskProvider
import at.bitfire.vcard4android.AndroidContact
import at.bitfire.vcard4android.AndroidGroup
import at.bitfire.vcard4android.Contact
import com.etebase.client.Collection
import com.etebase.client.Item
import com.etebase.client.ItemMetadata
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.notes.TestMsgPack
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalContact
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.resource.LocalGroup
import io.silentsuite.sync.resource.LocalTask
import io.silentsuite.sync.resource.LocalTaskList
import io.silentsuite.sync.resource.isPendingUpload
import net.fortuna.ical4j.model.property.Status
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.dmfs.tasks.contract.TaskContract
import org.dmfs.tasks.contract.TaskContract.TaskLists
import org.dmfs.tasks.contract.TaskContract.Tasks
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.IOException
import java.net.SocketTimeoutException
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneOffset
import java.time.temporal.ChronoUnit
import java.util.TreeMap
import java.util.logging.Handler
import java.util.logging.LogRecord
import kotlin.random.Random

/** What a person sees of one item, on the phone or on the server. */
private typealias Shown = Map<String, String>

/**
 * Random orders of events. For each seed, two device accounts with a server collection of their own get the same
 * random changes, one synced with Rust and one with the app's own loops. After every sync the two must agree. What
 * must hold whichever of them ran is checked apart from that ([Track]): the latest change of an item wins, nothing is
 * doubled, and once nothing changes any more, the phone equals the server and another sync writes nothing.
 *
 * `-e randomSeed N` starts with that seed and `-e randomRounds N` sets how many sync rounds run at least, so
 * `-e randomSeed N -e randomRounds 1` repeats one seed. `-e randomSeconds N` ends the test after the seed under way.
 */
@RunWith(AndroidJUnit4::class)
class RandomSyncRuntimeTest {
    @get:Rule
    val permissions: GrantPermissionRule = GrantPermissionRule.grant(*listOfNotNull(
        Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR,
        Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS,
        Manifest.permission.POST_NOTIFICATIONS.takeIf { Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU },
    ).toTypedArray())

    private val copySuffix = " (conflict copy)"
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private lateinit var fixture: RustSyncFixture
    private val fake get() = fixture.fake

    @Test fun calendarsSurviveRandomOrders() = eachSide(Type.CALENDAR) { newSide, clear -> explore(Type.CALENDAR, newSide, clear) }
    @Test fun addressBooksSurviveRandomOrders() = eachSide(Type.CONTACTS) { newSide, clear -> explore(Type.CONTACTS, newSide, clear) }
    @Test fun taskListsSurviveRandomOrders() = eachSide(Type.TASKS) { newSide, clear -> explore(Type.TASKS, newSide, clear) }

    private fun eachSide(type: Type, use: (newSide: (Boolean) -> Side, clear: (Account) -> Unit) -> Unit) = when (type) {
        Type.CALENDAR -> withCalendars(use)
        Type.CONTACTS -> withContacts(use)
        Type.TASKS -> withTasks(use)
    }

    private fun withCalendars(use: ((Boolean) -> Side, (Account) -> Unit) -> Unit) {
        val provider = checkNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY))
        try {
            use({ CalendarSide(it, provider) }) { account ->
                provider.delete(Calendars.CONTENT_URI.asSyncAdapter(account),
                    "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
            }
        } finally {
            provider.close()
        }
    }

    private fun withContacts(use: ((Boolean) -> Side, (Account) -> Unit) -> Unit) {
        val provider = checkNotNull(context.contentResolver.acquireContentProviderClient(ContactsContract.AUTHORITY))
        val books = HashMap<Account, LocalAddressBook>()
        try {
            use({ rust -> ContactSide(rust, provider).also { books[it.account] = it.book } }) { account ->
                books.remove(account)?.let { book ->
                    book.deleteAll()
                    AccountManager.get(context).removeAccountExplicitly(book.androidAccount)
                }
            }
        } finally {
            provider.close()
        }
    }

    private fun withTasks(use: ((Boolean) -> Side, (Account) -> Unit) -> Unit) {
        val installed = TaskProvider.TASK_PROVIDERS.firstOrNull { LocalTaskList.tasksProviderAvailable(context, it) }
        val provider = if (installed == null) TestTaskProvider.open() else {
            for (permission in installed.permissions)
                ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(
                    "pm grant ${context.packageName} $permission")).use { it.readBytes() }
            checkNotNull(TaskProvider.acquire(context, installed))
        }
        try {
            use({ TaskSide(it, provider) }) { account ->
                provider.client.delete(TaskProvider.syncAdapterUri(provider.taskListsUri(), account),
                    "${TaskContract.ACCOUNT_NAME}=? AND ${TaskContract.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
            }
        } finally {
            provider.close()
        }
    }

    /** Short scripts of what the random ones found. Logs what each side ends up with after every sync. */
    @Test fun tellsWhatWasFound() {
        fun round(vararg ops: Op, faults: List<Fault> = emptyList()) = Round(ops.toList(), faults, 50, true, null)
        val calm = List(3) { round() }
        val brokenThenEdited = listOf(round(Op(Do.S_NEW, 1, 1)), round(Op(Do.S_BREAK, 1, 2)), round(Op(Do.P_EDIT, 1, 3)),
            round(Op(Do.S_EDIT, 1, 4))) + calm
        val editedWhileListed = listOf(round(), round(Op(Do.P_NEW, 1, 1)),
            round(faults = listOf(Fault(Trouble.EDIT, Where.LIST, 0, listOf(Op(Do.P_EDIT, 1, 2)))))) + calm
        val deletedWhileListed = listOf(round(), round(Op(Do.P_NEW, 1, 1)),
            round(faults = listOf(Fault(Trouble.EDIT, Where.LIST, 0, listOf(Op(Do.P_DELETE, 1, 2)))))) + calm
        val oneBroken = listOf(round(Op(Do.S_NEW, 1, 1)), round(Op(Do.S_BREAK, 1, 2), Op(Do.S_NEW, 2, 3), Op(Do.P_NEW, 3, 4))) + calm +
            round(Op(Do.S_EDIT, 1, 5)) + calm
        val group = Op(Do.S_NEW, 1, 1, 0, group = true)
        val scripts = mapOf(
            "an unreadable item is edited on the phone and then repaired" to brokenThenEdited,
            "an edit during the listing that returns an earlier upload" to editedWhileListed,
            "a deletion during the listing that returns an earlier upload" to deletedWhileListed,
            "one item is unreadable" to oneBroken,
            // Both must keep this edit.
            "an edit during the upload of that item" to listOf(round(), round(Op(Do.P_NEW, 1, 1), Op(Do.S_NEW, 2, 2),
                faults = listOf(Fault(Trouble.EDIT_AFTER, Where.UPLOAD, 0, listOf(Op(Do.P_EDIT, 1, 3))))), round()),
        )
        val forContacts = mapOf(
            "a contact joins a group while another contact is unreadable" to
                (listOf(round(group, Op(Do.S_NEW, 2, 2), Op(Do.S_NEW, 3, 3)), round(Op(Do.S_BREAK, 2, 4)), round(Op(Do.P_JOIN, 3, 5))) + calm +
                    round(Op(Do.S_EDIT, 2, 6)) + calm),
            "a contact joins a group while another device edits the contact" to
                listOf(round(group, Op(Do.S_NEW, 2, 2)), round(Op(Do.P_JOIN, 2, 3), Op(Do.S_EDIT, 2, 4))),
            "a contact joins a group while another device deletes the contact" to
                listOf(round(group, Op(Do.S_NEW, 2, 2)), round(Op(Do.P_JOIN, 2, 3), Op(Do.S_DELETE, 2, 4))),
            "a group is renamed during the listing that returns its earlier upload" to
                (listOf(round(), round(group.copy(what = Do.P_NEW)),
                    round(faults = listOf(Fault(Trouble.EDIT, Where.LIST, 0, listOf(group.copy(what = Do.P_EDIT, v = 2)))))) + calm),
            "a label is deleted during the listing that returns an earlier upload of its contact" to
                (listOf(round(Op(Do.S_NEW, 1, 1)), round(Op(Do.P_EDIT, 1, 2)),
                    round(faults = listOf(Fault(Trouble.EDIT, Where.LIST, 0, listOf(Op(Do.P_LABEL_DELETE, 1, 3)))))) + calm),
            "a group with a member arrives while another contact is unreadable" to
                (listOf(round(Op(Do.S_NEW, 2, 1), Op(Do.S_NEW, 3, 2)), round(Op(Do.S_BREAK, 2, 3)), round(Op(Do.S_NEW, 4, 4, 1, group = true))) + calm +
                    round(Op(Do.S_EDIT, 2, 5)) + calm),
            "a deleted member comes back" to listOf(round(group, Op(Do.S_NEW, 2, 2)), round(Op(Do.P_JOIN, 2, 3)), round(Op(Do.P_DELETE, 2, 4)),
                round(Op(Do.S_UNDELETE, 2, 5))) + calm,
        )
        val secondWrite = listOf(round(), round(Op(Do.FORGET_TOKEN), Op(Do.P_NEW, 2, 2, 5),
            faults = listOf(Fault(Trouble.EDIT, Where.ANY, 2, listOf(Op(Do.S_EDIT, 2, 4, 57), Op(Do.P_DELETE, 2, 5, 1)))))) + calm
        val failures = mutableListOf<String>()
        for (type in Type.entries) {
            val extra = when (type) {
                Type.CONTACTS -> forContacts
                Type.CALENDAR -> mapOf("342610088 identical content with a newer revision" to secondWrite)
                Type.TASKS -> emptyMap()
            }
            for ((what, script) in scripts + extra) repeat(2) { time ->
                eachSide(type) { newSide, clear ->
                    fixture = RustSyncFixture()
                    HttpClient.testInterceptor = chaos
                    val case = "$type $what (time ${time + 1})"
                    try {
                        val sides = listOf(newSide(false), newSide(true))
                        val runs = RustSync.runs
                        val key = sides.first().name(Op(Do.S_NEW, 1))
                        val originals = mutableMapOf<Side, String>()
                        for ((index, round) in (script + calm).withIndex()) {
                            fake.itemPageSize = round.pageSize
                            for (side in sides) check(round.ops.all(side::act)) { "$round" }
                            val states = sides.map { it.sync(round.faults, round.refresh) }
                            for ((side, state) in sides.zip(states)) {
                                say("$case ${index + 1} ${side.label} ${state.fields.filterKeys { it in setOf("outcome", "phone", "server", "waiting", "failed", "sent", "faults") }}")
                                assertEquals(round.faults.size, state.faultsHit)
                                if (script === brokenThenEdited && type != Type.TASKS) {
                                    if (index == 0) originals[side] = checkNotNull(side.look().uids[key])
                                    if (index in 1..2) assertEquals(listOf(key), state.fields["failed"])
                                    if (index == 2) assertEquals("3", side.look().shown[key]?.get("v"))
                                }
                            }
                            assertEquals(states.first().fields, states.last().fields)
                        }
                        assertTrue("Rust ran", RustSync.runs > runs)
                        for (side in sides) {
                            val look = side.look()
                            val phone = look.shown
                            val server = side.served()
                            check(side.quiet() && side.last.fields["failed"] == emptyList<String>())
                            if (what == "a deleted member comes back") {
                                // Keep the membership discrepancy visible even though the contact returns.
                                assertEquals("5", phone["C2"]?.get("v"))
                                assertEquals("yes", server["G1"]?.get("member C2"))
                                assertEquals(server - "G1", phone - "G1")
                                if (phone != server) {
                                    assertEquals(server.getValue("G1") - "member C2", phone["G1"])
                                    say("MEMBERSHIP DIFFERENCE $case ${side.label} $phone $server")
                                }
                            } else assertEquals(server, phone)
                            when {
                                script === brokenThenEdited -> {
                                    assertEquals("4", phone[key]?.get("v"))
                                    if (type != Type.TASKS) {
                                        assertEquals(originals[side], look.uids[key])
                                        assertEquals(setOf(key, key + copySuffix), phone.keys)
                                        assertEquals("3", phone[key + copySuffix]?.get("v"))
                                        if (type == Type.CONTACTS) assertEquals("yes", phone[key + copySuffix]?.get("label L0"))
                                        side.verifyCopy(key, look)
                                    }
                                }
                                script === editedWhileListed -> assertEquals("2", phone[key]?.get("v"))
                                script === deletedWhileListed -> assertTrue(phone.isEmpty())
                                script === secondWrite -> {
                                    assertEquals(1, side.sameContentWrites)
                                    assertEquals(mapOf("E2" to mapOf("v" to "2")), phone)
                                }
                                script === oneBroken -> assertEquals(setOf("5", "3", "4"), phone.values.map { it["v"] }.toSet())
                                what.startsWith("an edit during the upload") -> assertEquals("3", phone[key]?.get("v"))
                                what.startsWith("a group is renamed") -> assertEquals("2", phone["G1"]?.get("v"))
                                what.startsWith("a label is deleted") -> assertEquals(mapOf("v" to "2"), phone["C1"])
                                what.startsWith("a group with") -> assertEquals("yes", phone["G4"]?.get("member C3"))
                                what.startsWith("a contact joins") -> assertEquals("yes", phone["G1"]?.get(
                                    if ("unreadable" in what) "member C3" else "member C2"))
                            }
                        }
                        say("PASS $case")
                    } catch (e: Throwable) {
                        failures += "$case $e"
                        say("FAILED $case ${Log.getStackTraceString(e)}")
                    } finally {
                        running = null
                        fixture.close(clear)
                    }
                }
            }
        }
        assertTrue(failures.joinToString("\n"), failures.isEmpty())
        say("FOUND DONE")
    }

    // Keep the original PRNG and type order. Every seed and reduction gets fresh accounts.
    private var replayId: String? = null
    private var traceMembership = false
    private var missedWrites = 0

    @Test fun replayFailedOrders() {
        val failures = mutableListOf<String>()
        fun replay(type: Type, seed: Long, category: String, reduced: List<Round>? = null) {
            for (rounds in listOfNotNull(script(type, seed), reduced)) {
                val id = "$type $seed $category " + if (rounds === reduced) "reduced" else "full"
                val counts = Counts()
                val runs = RustSync.runs
                replayId = id
                traceMembership = seed == 342610196L
                missedWrites = 0
                say("BEGIN $id")
                try {
                    eachSide(type) { newSide, clear ->
                        val problem = play(rounds, newSide, clear, counts)
                        if (problem != null) error("${problem.kind}: ${problem.text}")
                    }
                    assertEquals("all rounds", rounds.size, counts.rounds)
                    assertTrue("Rust ran", RustSync.runs > runs)
                    assertEquals("overwritten changes", 0, counts.racedLosses)
                    assertEquals("returned without membership", 0, counts.lostMembers)
                    say("RESULT $id $counts missedWrites=$missedWrites")
                } catch (e: Throwable) {
                    failures += "$id ${e.message?.take(160)}"
                    say("FAILED $id $counts ${Log.getStackTraceString(e)}")
                } finally {
                    replayId = null
                    traceMembership = false
                    missedWrites = 0
                }
            }
        }
        fun round(vararg ops: Op, fault: Fault? = null, page: Int = 50, refresh: Boolean = true,
                  stall: FakeEtebaseServer.Stall? = null) = Round(ops.toList(), listOfNotNull(fault), page, refresh, stall)
        fun write(index: Int, edit: Op) = Fault(Trouble.EDIT, Where.WRITE, index, listOf(edit))
        when (Build.VERSION.SDK_INT) {
            29 -> {
                replay(Type.CALENDAR, 342600049, "write", listOf(
                    round(Op(Do.S_NEW, 3, 7, 11)),
                    round(Op(Do.P_OCCURRENCE, 3, 11, 39), Op(Do.S_NEW, 4, 12, 53)),
                    round(Op(Do.FORGET_LISTING), fault = write(1, Op(Do.P_OCCURRENCE, 3, 20, 31)))))
                replay(Type.CALENDAR, 342600125, "fixture")
                replay(Type.CALENDAR, 342600157, "write")
            }
            34 -> {
                replay(Type.CALENDAR, 342610088, "second-write")
                replay(Type.CONTACTS, 342610006, "write", listOf(
                    round(Op(Do.P_NEW, 3, 7, 57), fault = write(0, Op(Do.P_DELETE, 3, 11, 52)))))
                replay(Type.CONTACTS, 342610036, "blocked-group", listOf(
                    round(Op(Do.S_NEW, 6, 6, 40, true)), round(Op(Do.S_BREAK, 6, 14, 32, true)),
                    round(Op(Do.P_EDIT, 6, 17, 17, true))))
                replay(Type.CONTACTS, 342610127, "blocked-group")
                replay(Type.CONTACTS, 342610166, "blocked-group")
                replay(Type.CONTACTS, 342610188, "label")
                replay(Type.CONTACTS, 342610196, "membership")
                replay(Type.CONTACTS, 342610207, "blocked-group")
                replay(Type.TASKS, 342610599, "write", listOf(
                    round(Op(Do.S_NEW, 1, 1, 43), Op(Do.S_NEW, 2, 2, 2), Op(Do.S_NEW, 3, 3, 52),
                        Op(Do.S_NEW, 5, 5, 14), Op(Do.S_NEW, 6, 6, 51), fault = Fault(Trouble.CANCEL, Where.WRITE, 3)),
                    round(Op(Do.S_NEW, 7, 8, 2), stall = FakeEtebaseServer.Stall.SAME_CURSOR),
                    round(fault = Fault(Trouble.EDIT_AFTER, Where.LIST, 1, listOf(Op(Do.S_DELETE, 7, 9, 24))), page = 5),
                    round(Op(Do.P_EDIT, 5, 12, 19), Op(Do.S_EDIT, 6, 14, 20), refresh = false),
                    round(fault = write(2, Op(Do.P_EDIT, 5, 19, 34)))))
            }
            36 -> {
                replay(Type.CALENDAR, 342620040, "write", listOf(
                    round(Op(Do.S_NEW, 1, 1, 61), Op(Do.S_NEW, 2, 2, 36), Op(Do.S_NEW, 3, 3, 60),
                        Op(Do.S_NEW, 4, 4, 31), fault = Fault(Trouble.CANCEL, Where.WRITE, 2)),
                    round(Op(Do.P_EDIT, 1, 6, 28), fault = write(3, Op(Do.P_EDIT, 1, 8, 6)))))
                replay(Type.CALENDAR, 342620127, "blocked-tombstone", listOf(
                    round(Op(Do.S_NEW, 1, 1, 52), Op(Do.P_MANY_NEW, 8, 9, 33), page = 1),
                    round(Op(Do.S_BREAK, 39, 11, 33)), round(Op(Do.P_MANY_EDIT, 13, 20, 29)),
                    round(Op(Do.S_DELETE, 39, 24, 25))))
                replay(Type.CONTACTS, 342620185, "blocked-group", listOf(
                    round(Op(Do.S_NEW, 1, 1, 7, true), Op(Do.S_BREAK, 1, 2, 51, true)),
                    round(Op(Do.S_EDIT, 1, 5, 20, true), stall = FakeEtebaseServer.Stall.NO_CURSOR),
                    round(Op(Do.P_EDIT, 1, 11, 44, true))))
                replay(Type.CONTACTS, 342620252, "blocked-group")
                replay(Type.TASKS, 342620173, "write", listOf(
                    round(Op(Do.S_NEW, 4, 4, 63)),
                    round(Op(Do.S_NEW, 6, 9, 38), Op(Do.P_TICK, 4, 10, 3), fault = write(1, Op(Do.P_EDIT, 4, 11, 25)))))
                replay(Type.TASKS, 342620300, "write")
            }
            else -> error("No replay ledger for API ${Build.VERSION.SDK_INT}")
        }
        assertTrue(failures.joinToString("\n"), failures.isEmpty())
    }

    /** Delete between runs, after the server committed the upload but before the phone received an acknowledgement. */
    @Test fun deletionsAfterLostReplies() {
        val failures = mutableListOf<String>()
        for (type in Type.entries) for (existing in listOf(false, true)) {
            val id = "$type lost-reply " + if (existing) "existing" else "new"
            replayId = id
            say("BEGIN $id")
            try {
                eachSide(type) { newSide, clear ->
                    fixture = RustSyncFixture()
                    HttpClient.testInterceptor = chaos
                    loose = false
                    try {
                        val sides = listOf(newSide(false), newSide(true))
                        val key = sides.first().name(Op(Do.P_NEW, 1))
                        val counts = Counts()
                        fun runRound(ops: List<Op>, faults: List<Fault> = emptyList()) {
                            val problem = step(sides, Round(ops, faults, 50, true, null), counts, false)
                            if (problem != null) error("${problem.kind}: ${problem.text}")
                        }
                        runRound(if (existing) listOf(Op(Do.S_NEW, 1, 1)) else emptyList())
                        val prior = sides.associateWith { side ->
                            assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.last.fields["outcome"])
                            if (existing) {
                                assertEquals("1", side.look().shown[key]?.get("v"))
                                side.stored().single()
                            } else null
                        }
                        val runs = RustSync.runs
                        runRound(listOf(Op(if (existing) Do.P_EDIT else Do.P_NEW, 1, 2)),
                            listOf(Fault(Trouble.LOSE, Where.UPLOAD, 0)))
                        assertTrue("Rust upload ran", RustSync.runs > runs)
                        val accepted = sides.associateWith { side ->
                            assertEquals(1, side.last.faultsHit)
                            assertEquals(SyncManager.ProviderOutcome.FAILURE, side.last.fields["outcome"])
                            val item = side.stored().single()
                            val phone = side.look()
                            assertEquals("2", side.served()[key]?.get("v"))
                            assertEquals("2", phone.shown[key]?.get("v"))
                            assertEquals(item.uid, phone.uids[key])
                            prior[side]?.let { assertEquals(it.uid, item.uid) }
                            assertTrue(item.etag != prior[side]?.etag)
                            say("$id ${side.label} accepted=${item.uid} rev=${item.etag} prior=${prior[side]?.etag} provider=${phone.revisions[item.uid]}")
                            item.uid
                        }
                        for (side in sides) {
                            check(side.act(Op(Do.P_DELETE, 1, 3)))
                            val deleted = side.look()
                            check(key !in deleted.shown && key in deleted.waiting) { "Deletion not pending: ${deleted.dump}" }
                            say("$id ${side.label} deleted before retry waiting=${deleted.waiting} uid=${deleted.uids[key]}")
                        }
                        val retryRuns = RustSync.runs
                        val problem = settle(sides, counts)
                        if (problem != null) error("${problem.kind}: ${problem.text}")
                        assertTrue("Rust retry ran", RustSync.runs > retryRuns)
                        for (side in sides) {
                            val tombstone = side.stored().single()
                            assertEquals(accepted.getValue(side), tombstone.uid)
                            check(tombstone.text == null && side.look().shown.isEmpty() && side.quiet())
                            check(side.last.fields["failed"] == emptyList<String>())
                            check(side.last.fields["unconfirmed"] == emptySet<String>())
                        }
                    } finally {
                        running = null
                        Thread.interrupted()
                        fixture.close(clear)
                    }
                }
                say("PASS $id")
            } catch (e: Throwable) {
                failures += "$id ${e.message?.take(160)}"
                say("FAILED $id ${Log.getStackTraceString(e)}")
            } finally {
                replayId = null
            }
        }
        assertTrue(failures.joinToString("\n"), failures.isEmpty())
    }

    // ---------------------------------------------------------------- the random script

    private enum class Type(val etebase: String) {
        CALENDAR(Constants.ETEBASE_TYPE_CALENDAR),
        CONTACTS(Constants.ETEBASE_TYPE_ADDRESS_BOOK),
        TASKS(Constants.ETEBASE_TYPE_TASKS),
    }

    /** P is done on the phone, S on the server. An operation that does not fit the item's state is left out. */
    private enum class Do {
        P_NEW, P_EDIT, P_DELETE, P_MANY_NEW, P_MANY_EDIT, P_MANY_DELETE,
        /** One occurrence of a series: arg % 8 is the week, an odd arg / 8 cancels it, else it is renamed. */
        P_OCCURRENCE,
        P_TICK,
        P_LABEL, P_UNLABEL, P_LABEL_RENAME, P_LABEL_DELETE, P_JOIN, P_LEAVE,
        S_NEW, S_EDIT, S_DELETE, S_UNDELETE, S_BREAK, S_MANY_NEW, S_TOUCH,
        /** The app lists the collection from the start, as after an update of the app. */
        FORGET_LISTING,
        /** The saved sync token is gone. */
        FORGET_TOKEN,
    }

    /** [item] is an item's number. [group] says that it is a contact group. */
    private data class Op(val what: Do, val item: Int = 0, val v: Int = 0, val arg: Int = 0, val group: Boolean = false) {
        override fun toString() = "$what(${if (group) "G" else ""}$item v$v arg$arg)"
    }

    private enum class Trouble {
        DROP, TIMEOUT, LOSE, LATE_TIMEOUT, E409, E429, E500, E502, E503, CUT, CANCEL, CANCEL_AFTER, EDIT, EDIT_AFTER,
    }

    /** The [nth] request of that kind, or for WRITE the nth item that the listing stores on the phone. */
    private enum class Where { ANY, UPLOAD, LIST, WRITE }

    /** When a change is made: between syncs, during one, or while its listing writes that very item. */
    private enum class Moment { BETWEEN, DURING, WRITING }

    private data class Fault(val what: Trouble, val where: Where, val nth: Int, val ops: List<Op> = emptyList()) {
        override fun toString() = "$what@$where#$nth" + if (ops.isEmpty()) "" else ops.toString()
    }

    private data class Round(val ops: List<Op>, val faults: List<Fault>, val pageSize: Int, val refresh: Boolean,
        val stall: FakeEtebaseServer.Stall?) {
        override fun toString() = "ops=$ops faults=$faults page=$pageSize" + (if (refresh) "" else " no-refresh") +
            if (stall == null) "" else " stall=$stall"
    }

    private fun script(type: Type, seed: Long): List<Round> {
        val random = Random(seed * 31 + type.ordinal)
        val calm = random.nextInt(4) == 0
        // A change on the phone of an item whose server copy cannot be read is never resolved, see settle().
        val editsBroken = random.nextInt(8) == 0
        var version = 0
        var lastItem = 0
        val known = ArrayList<Pair<Int, Boolean>>()
        val broken = HashSet<Int>()
        var many = false
        val pages = listOf(1, 2, 3, 5, 50)

        fun pick(group: Boolean?, series: Boolean): Pair<Int, Boolean>? {
            val fitting = known.filter { (group == null || it.second == group) && (!series || it.first % 3 == 0) }
            if (fitting.isEmpty()) return null
            // Mostly the same few, so that changes meet.
            return if (random.nextInt(3) > 0) fitting.takeLast(4).random(random) else fitting.random(random)
        }

        fun new(server: Boolean): Op {
            val group = type == Type.CONTACTS && random.nextInt(4) == 0
            known += ++lastItem to group
            return Op(if (server) Do.S_NEW else Do.P_NEW, lastItem, ++version, random.nextInt(64), group)
        }

        fun op(): Op {
            val choice = random.nextInt(100)
            fun on(what: Do, group: Boolean? = null): Op {
                val (item, isGroup) = pick(group, series = what == Do.P_OCCURRENCE) ?: return new(what.name.startsWith("S"))
                if (what == Do.S_BREAK) broken += item
                else if (what == Do.S_EDIT) broken -= item
                else if (item in broken && what.name.startsWith("P") && !editsBroken)
                    return Op(Do.S_EDIT, item, ++version, random.nextInt(64), isGroup).also { broken -= item }
                return Op(what, item, ++version, random.nextInt(64), isGroup)
            }
            return when {
                choice < 14 -> new(server = false)
                choice < 24 -> new(server = true)
                choice < 40 -> on(Do.P_EDIT)
                choice < 48 -> on(Do.P_DELETE)
                choice < 64 -> when (type) {
                    Type.CALENDAR -> on(Do.P_OCCURRENCE)
                    Type.TASKS -> on(Do.P_TICK)
                    Type.CONTACTS -> on(listOf(Do.P_JOIN, Do.P_JOIN, Do.P_LEAVE, Do.P_LABEL, Do.P_LABEL, Do.P_UNLABEL,
                        Do.P_LABEL_RENAME, Do.P_LABEL_DELETE).random(random), group = false)
                }
                choice < 78 -> on(Do.S_EDIT)
                choice < 85 -> on(Do.S_DELETE)
                choice < 90 -> on(Do.S_UNDELETE)
                choice < 93 -> on(Do.S_BREAK)
                choice < 95 -> Op(Do.S_TOUCH)
                choice < 98 -> Op(Do.FORGET_LISTING)
                else -> Op(Do.FORGET_TOKEN)
            }
        }

        fun fault(before: List<Op>): Fault {
            val what = Trouble.entries.random(random)
            val sent = before.filter { it.what in setOf(Do.P_NEW, Do.P_EDIT, Do.P_TICK, Do.P_OCCURRENCE) && it.item !in broken }
            // Half of the changes made during a sync are to what it uploads.
            fun during(): Op = if (sent.isEmpty() || random.nextBoolean()) op() else sent.random(random).let {
                Op(if (random.nextInt(4) == 0) Do.P_DELETE else Do.P_EDIT, it.item, ++version, random.nextInt(64), it.group)
            }
            val edits = what == Trouble.EDIT || what == Trouble.EDIT_AFTER
            val atWrite = (edits || what == Trouble.CANCEL) && random.nextInt(4) == 0
            val where = if (atWrite) Where.WRITE else listOf(Where.ANY, Where.UPLOAD, Where.LIST).random(random)
            return Fault(if (atWrite && edits) Trouble.EDIT else what, where, random.nextInt(if (where == Where.UPLOAD) 2 else 4),
                if (edits) List(1 + random.nextInt(3)) { during() } else emptyList())
        }

        return List(4 + random.nextInt(6)) { index ->
            val ops = ArrayList<Op>()
            if (index == 0) repeat(random.nextInt(7)) { ops += new(server = true) }
            repeat(if (random.nextInt(8) == 0) 0 else 1 + random.nextInt(5)) { ops += op() }
            if (!many && random.nextInt(24) == 0) {
                many = true
                val server = random.nextInt(3) == 0
                val count = (if (server) listOf(7, 49, 50, 51) else listOf(28, 29, 30, 31, 33, 59, 60, 61)).random(random)
                ops += Op(if (server) Do.S_MANY_NEW else Do.P_MANY_NEW, lastItem + 1, ++version, count)
                repeat(count) { known += ++lastItem to false }
            } else if (many && random.nextInt(4) == 0) {
                val count = listOf(5, 29, 30, 31, 35).random(random).coerceAtMost(lastItem)
                ops += Op(if (random.nextBoolean()) Do.P_MANY_EDIT else Do.P_MANY_DELETE, lastItem - count + 1, ++version, count)
            }
            Round(ops, if (calm) emptyList() else List(listOf(0, 0, 1, 1, 1, 2).random(random)) { fault(ops) },
                pages.random(random), refresh = random.nextInt(12) > 0,
                stall = if (!calm && random.nextInt(20) == 0) FakeEtebaseServer.Stall.entries.random(random) else null)
        }
    }

    // ---------------------------------------------------------------- running it

    /** [kind] is short and equal for the same kind of problem. */
    private class Problem(val kind: String, val text: String)

    private class Counts {
        var ops = 0
        var skipped = 0
        var syncs = 0
        var rounds = 0
        var faults = 0
        var stuck = 0
        var racedLosses = 0
        var mostSettling = 0
        var lostMembers = 0
        var apart = 0
        val outcomes = TreeMap<String, Int>()
        override fun toString() = "rounds=$rounds syncs=$syncs operations=$ops left-out=$skipped faults-hit=$faults " +
            "waiting-for-ever=$stuck returned-without-group=$lostMembers cancelled-apart=$apart lost-during-a-sync=$racedLosses most-syncs-to-settle=$mostSettling outcomes=$outcomes"
    }

    private fun say(text: String) = text.chunked(3500).forEach { Log.i(TAG, it) }

    private fun explore(type: Type, newSide: (Boolean) -> Side, clear: (Account) -> Unit) {
        val arguments = InstrumentationRegistry.getArguments()
        val first = arguments.getString("randomSeed")?.toLong() ?: 1L
        val rounds = arguments.getString("randomRounds")?.toInt() ?: 40
        val started = SystemClock.elapsedRealtime()
        val deadline = started + (arguments.getString("randomSeconds")?.toLong() ?: 720L) * 1000
        val counts = Counts()
        val problems = LinkedHashMap<String, String>()
        val failing = TreeMap<String, MutableList<Long>>()
        val rustBefore = RustSync.runs
        var seed = first
        while (counts.rounds < rounds && SystemClock.elapsedRealtime() < deadline) {
            val script = script(type, seed)
            val losses = counts.racedLosses
            val problem = play(script, newSide, clear, counts)
            if (counts.racedLosses > losses) say("$type RACE seed $seed $script")
            if (problem != null) {
                say("$type seed $seed FAILED [${problem.kind}] ${problem.text}\nscript:\n${script.joinToString("\n")}")
                if (problem.kind !in problems) {
                    val short = shrink(script, problem.kind) { play(it, newSide, clear, Counts()) }
                    val text = "seed $seed [${problem.kind}]\n${short.second.text}\nshortest script:\n${short.first.joinToString("\n")}"
                    problems[problem.kind] = text
                    say("$type SHORTEST $text")
                }
                failing.getOrPut(problem.kind) { ArrayList() } += seed
            }
            seed++
        }
        val seconds = (SystemClock.elapsedRealtime() - started) / 1000
        say("$type DONE seeds $first..${seed - 1} in ${seconds}s: $counts rust-runs=${RustSync.runs - rustBefore} failing=$failing")
        assertTrue("Rust ran", RustSync.runs > rustBefore)
        if (problems.isNotEmpty()) fail("$type failing seeds $failing\n${problems.values.joinToString("\n\n")}")
    }

    /** Leaves out rounds, troubles and operations while the same kind of problem remains. */
    private fun shrink(script: List<Round>, kind: String, play: (List<Round>) -> Problem?): Pair<List<Round>, Problem> {
        val deadline = SystemClock.elapsedRealtime() + 300_000
        var best = script
        var problem = Problem(kind, "it did not happen again")
        fun attempt(smaller: List<Round>): Boolean {
            if (SystemClock.elapsedRealtime() > deadline) return false
            val found = play(smaller)?.takeIf { it.kind == kind } ?: return false
            best = smaller
            problem = found
            return true
        }
        if (!attempt(script)) return script to problem
        fun with(index: Int, round: Round) = best.toMutableList().also { it[index] = round }
        do {
            val before = best
            for (index in best.indices.reversed()) if (best.size > 1) attempt(best.toMutableList().also { it.removeAt(index) })
            for (index in best.indices.reversed()) {
                for (fault in best[index].faults) attempt(with(index, best[index].copy(faults = best[index].faults - fault)))
                for (op in best[index].ops.reversed()) attempt(with(index, best[index].copy(ops = best[index].ops - op)))
                for ((at, fault) in best[index].faults.withIndex()) for (op in fault.ops) {
                    val faults = best[index].faults.toMutableList()
                    faults[at] = faults[at].copy(ops = faults[at].ops - op)
                    attempt(with(index, best[index].copy(faults = faults)))
                }
                if (best[index].stall != null) attempt(with(index, best[index].copy(stall = null)))
                if (best[index].pageSize != 50) attempt(with(index, best[index].copy(pageSize = 50)))
                if (!best[index].refresh) attempt(with(index, best[index].copy(refresh = true)))
            }
        } while (best != before && SystemClock.elapsedRealtime() < deadline)
        return best to problem
    }

    private fun play(script: List<Round>, newSide: (Boolean) -> Side, clear: (Account) -> Unit, counts: Counts): Problem? {
        fixture = RustSyncFixture()
        HttpClient.testInterceptor = chaos
        loose = false
        try {
            val sides = listOf(newSide(false), newSide(true))
            for ((index, round) in script.withIndex()) {
                counts.rounds++
                step(sides, round, counts, index % 2 == 1)?.let { if (it.kind == ENOUGH) return null else return Problem(it.kind, "after round ${index + 1}: ${it.text}") }
            }
            return settle(sides, counts)
        } catch (e: Throwable) {
            return Problem("crash ${e.javaClass.simpleName}", Log.getStackTraceString(e))
        } finally {
            running = null
            Thread.interrupted()
            fixture.close(clear)
        }
    }

    private fun step(sides: List<Side>, round: Round, counts: Counts, rustFirst: Boolean): Problem? {
        fake.itemPageSize = round.pageSize
        val done = sides.map { side -> round.ops.map(side::act) }
        if (done[0] != done[1] && loose) {
            // One side has an item already that the cancelled other one has not. This script has no more to tell.
            counts.apart++
            return Problem(ENOUGH, "")
        }
        if (done[0] != done[1]) return Problem("differ before", "the same operations fit differently: $done")
        counts.ops += done[0].count { it }
        counts.skipped += done[0].count { !it }
        for (side in sides) fake.stallItemList(side.remote.uid, round.stall)
        val results = (if (rustFirst) sides.reversed() else sides).associateWith { it.sync(round.faults, round.refresh) }
        for (side in sides) fake.stallItemList(side.remote.uid, null)
        val (kotlin, rust) = sides.map(results::getValue)
        counts.syncs += 2
        replayId?.let { id ->
            for (side in sides) {
                val sync = results.getValue(side)
                say("STEP $id ${side.label} planned=${round.faults} hit=${sync.faultsHit} stats=${sync.fields["stats"]} waiting=${sync.fields["waiting"]}")
                if (traceMembership) for (item in side.stored()) {
                    val fields = item.text?.replace("\r\n ", "")?.lines()?.filter {
                        it.startsWith("UID:") || it.startsWith("MEMBER") || it.startsWith("FN:")
                    }
                    say("MEMBER $id ${side.label} item=${item.uid} fields=$fields")
                }
            }
            if (round.faults.any { it.where == Where.WRITE } && kotlin.faultsHit < round.faults.size) {
                say("UNREACHED $id ${round.faults}")
                missedWrites++
            }
        }
        counts.faults += kotlin.faultsHit
        counts.outcomes.merge(kotlin.fields.getValue("outcome").toString(), 1, Int::plus)
        context.getSystemService(NotificationManager::class.java).cancelAll()
        val broken = sides.mapNotNull { side -> side.broken()?.let { side.label to it } }
        counts.racedLosses += sides.sumOf { it.racedLosses }
        for (side in sides) side.racedLosses = 0
        val different = kotlin.fields.keys.filter { kotlin.fields[it] != rust.fields[it] }
        if (broken.isNotEmpty()) return Problem(
            broken.joinToString(" + ") { (label, it) -> "$label ${it.kind}" },
            broken.joinToString("\n") { (label, it) -> "$label: ${it.text}" } + "\nKotlin: ${kotlin.fields}\nRust: ${rust.fields}")
        if (kotlin.cancelled) loose = true
        if (different.isEmpty() && sides.all { it.quiet() }) loose = false
        if (different.isNotEmpty() && loose) {
            // Rust looks for a cancellation at more places, so either may have got further. Both must catch up.
            counts.apart++
            repeat(3) {
                for (side in sides) {
                    side.sync(emptyList(), refresh = true)
                    counts.syncs++
                    side.broken()?.let { return Problem("${side.label} ${it.kind}", "after a cancellation: ${it.text}") }
                }
            }
            val (one, other) = sides.map { it.last.fields }
            for (field in listOf("outcome", "phone", "waiting", "server", "texts", "sent", "failed", "token"))
                if (one[field] != other[field]) return Problem("differ in $field after a cancellation", "Kotlin: ${one[field]}\nRust: ${other[field]}")
            return null
        }
        if (different.isNotEmpty()) return Problem("differ in ${different.first()}",
            different.joinToString("\n") { "$it\n  Kotlin: ${kotlin.fields[it]}\n  Rust:   ${rust.fields[it]}" })
        return null
    }

    /** Nothing goes wrong and nothing changes any more. */
    private fun settle(sides: List<Side>, counts: Counts): Problem? {
        for (side in sides) side.repair()
        var syncs = 0
        val calm = Round(emptyList(), emptyList(), fake.itemPageSize, refresh = true, stall = null)
        do {
            if (syncs == MOST_SYNCS) {
                counts.stuck++
                return Problem("never settles", sides.joinToString("\n") { "${it.label}: ${it.last.fields}" })
            }
            syncs++
            step(sides, calm, counts, syncs % 2 == 0)?.let { return Problem(it.kind, "settling, sync $syncs: ${it.text}") }
        } while (!sides.all { it.quiet() })
        counts.mostSettling = maxOf(counts.mostSettling, syncs)

        val problems = sides.mapNotNull { side ->
            val before = side.look()
            val served = side.served()
            val stored = side.storedRevisions()
            val cached = side.cachedRevisions()
            when {
                before.shown != served && side.withoutReturned(before.shown) == side.withoutReturned(served) -> null.also { counts.lostMembers++ }
                before.shown != served -> Problem("phone is not the server", "phone: ${before.shown}\nserver: $served")
                stored.filterValues { it != null } != before.revisions ->
                    Problem("revisions differ", "phone: ${before.revisions}\nserver: $stored")
                stored.keys != cached.keys || stored.any { (uid, etag) -> etag != null && cached[uid] != etag } ->
                    Problem("cache differs", "cache: $cached\nserver: $stored")
                else -> null
            }?.let { side to it }
        }
        if (problems.isNotEmpty()) return Problem(problems.joinToString(" + ") { (side, it) -> "${side.label} ${it.kind}" },
            problems.joinToString("\n") { (side, it) -> "${side.label}: ${it.text}" })

        for (side in sides) {
            val before = side.look().dump
            val idle = side.sync(emptyList(), refresh = true)
            counts.syncs++
            val after = side.look().dump
            val writes = idle.requests.filter { it.startsWith("POST") }
            if (idle.fields["outcome"] != SyncManager.ProviderOutcome.SUCCESS || writes.isNotEmpty() || before != after ||
                side.lastResult.stats.numInserts + side.lastResult.stats.numUpdates + side.lastResult.stats.numDeletes > 0)
                return Problem("${side.label} syncs for ever", "requests: ${idle.requests}\nstats: ${side.lastResult.stats}\n" +
                    "before: ${before - after.toSet()}\nafter: ${after - before.toSet()}")
        }
        return null
    }

    // ---------------------------------------------------------------- trouble on the way

    /** One sync under way. Everything here happens on the sync's own thread. */
    private inner class Running(val side: Side, val faults: List<Fault>) : Handler() {
        private val passed = IntArray(faults.size)
        private val used = BooleanArray(faults.size)
        val requests = ArrayList<String>()
        val hit get() = used.count { it }
        val cancelled get() = faults.indices.any { used[it] && faults[it].what in setOf(Trouble.CANCEL, Trouble.CANCEL_AFTER) }
        var error: Throwable? = null
        /** The uids of the items this sync has uploaded. */
        val uploaded = HashSet<String>()

        /** Lets the server answer. */
        private fun pass(chain: Interceptor.Chain): Response {
            if (chain.request().method != "POST") return fake.intercept(chain)
            val before = fake.revisions(side.remote.uid)
            return fake.intercept(chain).also {
                uploaded += fake.revisions(side.remote.uid).filter { (uid, revision) -> before[uid] != revision }.keys
            }
        }

        private fun due(kinds: Set<Where>): Fault? {
            var found: Fault? = null
            for ((index, fault) in faults.withIndex()) {
                if (used[index] || fault.where !in kinds) continue
                if (passed[index]++ == fault.nth && found == null) {
                    used[index] = true
                    found = fault
                }
            }
            return found
        }

        private fun act(ops: List<Op>, moment: Moment) {
            // Android delivers a cancelled sync's interrupt to the sync, not to the app that makes the change.
            val interrupted = Thread.interrupted()
            running = null
            try {
                for (op in ops) {
                    val applied = side.act(op, moment)
                    replayId?.let { say("CHANGE $it ${side.label} $moment $op applied=$applied") }
                }
            } catch (e: Throwable) {
                error = error ?: e
            } finally {
                running = this
                if (interrupted) Thread.currentThread().interrupt()
            }
        }

        fun answer(chain: Interceptor.Chain): Response {
            val request = chain.request()
            val path = request.url.encodedPath.removePrefix("/api/v1/")
            requests += "${request.method} ${path.replace(side.remote.uid, "*")}" + (request.url.query?.let { "?" + it.substringBefore('=') } ?: "")
            val kinds = when {
                request.method == "POST" && path.endsWith("/item/batch/") -> setOf(Where.ANY, Where.UPLOAD)
                request.method == "GET" && path.endsWith("/item/") -> setOf(Where.ANY, Where.LIST)
                else -> setOf(Where.ANY)
            }
            val fault = due(kinds) ?: return pass(chain)
            return when (fault.what) {
                Trouble.DROP -> throw IOException("the connection was refused")
                Trouble.TIMEOUT -> throw SocketTimeoutException("no answer in time")
                Trouble.LOSE -> pass(chain).let { throw IOException("the answer was lost") }
                Trouble.LATE_TIMEOUT -> pass(chain).let { throw SocketTimeoutException("no answer in time") }
                Trouble.E409, Trouble.E429, Trouble.E500, Trouble.E502, Trouble.E503 -> Response.Builder().request(request)
                    .protocol(Protocol.HTTP_1_1).code(fault.what.name.drop(1).toInt()).message("Error")
                    .body(TestMsgPack.encode(linkedMapOf("code" to "scripted", "detail" to "scripted"))
                        .toResponseBody("application/msgpack".toMediaType())).build()
                Trouble.CUT -> pass(chain).let { whole ->
                    val bytes = checkNotNull(whole.body).bytes()
                    whole.newBuilder().body(bytes.copyOf(bytes.size / 2).toResponseBody("application/msgpack".toMediaType())).build()
                }
                Trouble.CANCEL -> {
                    Thread.currentThread().interrupt()
                    pass(chain)
                }
                Trouble.CANCEL_AFTER -> pass(chain).also { Thread.currentThread().interrupt() }
                Trouble.EDIT -> {
                    act(fault.ops, Moment.DURING)
                    pass(chain)
                }
                Trouble.EDIT_AFTER -> pass(chain).also { act(fault.ops, Moment.DURING) }
            }
        }

        override fun publish(record: LogRecord) {
            if (running !== this || record.message !in WRITES) return
            val fault = due(setOf(Where.WRITE)) ?: return
            if (fault.what == Trouble.CANCEL) Thread.currentThread().interrupt()
            // The item being stored right now was looked at a moment ago, so a change of just that one is written over.
            else act(fault.ops, Moment.WRITING)
        }

        override fun flush() = Unit
        override fun close() = Unit
    }

    /** After a cancellation, how far each side got may show only later. */
    private var loose = false

    @Volatile private var running: Running? = null

    private val chaos = Interceptor { chain -> running?.answer(chain) ?: fake.intercept(chain) }

    // ---------------------------------------------------------------- one phone and its server collection

    /** What may be left of an item in the end, worked out from the changes alone and not from any sync. */
    private class Track(var base: Shown?) {
        var phone: Shown? = null
        var server: Shown? = null
        var phoneChanged = false
        var serverChanged = false
        /** What the server had in between. The phone may have taken a group's members from it and kept its own name. */
        val past = ArrayList<Shown?>()
        /** What a change made in the middle of a write replaced. */
        val raced = ArrayList<Shown?>()

        /**
         * The latest change wins. With changes on both sides, either of the two latest ones may (the phone's usually
         * replaces the server's).
         */
        fun allowed(): List<Shown?> = when {
            phoneChanged && serverChanged -> listOf(phone, server)
            phoneChanged -> listOf(phone)
            serverChanged -> listOf(server)
            else -> listOf(base)
        }

        override fun toString() = "base=$base" + (if (phoneChanged) " phone=$phone" else "") +
            (if (serverChanged) " server=$server" else "") + if (raced.isEmpty()) "" else " raced=$raced"
    }

    /** [shown] by item name; a second copy of an item gets a name with #. */
    private class Look(val shown: Map<String, Shown>, val waiting: Set<String>, val uids: Map<String, String?>,
        /** By item uid. */
        val revisions: Map<String, String?>, val dump: List<String>)

    private class Synced(val fields: Map<String, Any?>, val requests: List<String>, val faultsHit: Int,
        val cancelled: Boolean)

    /** An item as the server has it, [text] null when deleted. */
    private class Served(val uid: String, val revision: String?, val etag: String, val text: String?, val item: Item)

    private abstract inner class Side(val rust: Boolean, private val type: Type) {
        val label = if (rust) "Rust" else "Kotlin"
        val remote: Collection = fixture.newCollection(type.etebase)
        val account = fixture.newAccount()
        protected val settings = AccountSettings(context, account)
        protected val cache = EtebaseLocalCache.getInstance(context, account.name)
        protected val items = fixture.items(remote)
        private val read = HashMap<String, Served>()
        /** The latest live copy of each item, by name, as another device that was offline still has it. */
        private val old = HashMap<String, Served>()
        private val names = HashMap<String, String>()
        private val tracks = TreeMap<String, Track>()
        var racedLosses = 0
        var lastResult = SyncResult()
        lateinit var last: Synced
            private set

        init {
            fixture.refreshCollections(account, settings)
        }

        protected fun cachedCollection() = synchronized(cache) { cache.collectionGet(fixture.server.collectionManager, remote.uid) }

        abstract fun perform(result: SyncResult): SyncManager.ProviderOutcome
        abstract fun look(): Look
        /** Returns false when it does not fit. */
        abstract fun onPhone(op: Op): Boolean
        abstract fun forgetListing()
        /** The item's name in [text], or null when it cannot be read. */
        abstract fun nameIn(text: String): String?
        abstract fun shownIn(texts: Map<String, String>): Map<String, Shown>
        /** A new text for the item, given its present one. */
        abstract fun write(op: Op, present: String?): String
        abstract fun comparable(text: String): String
        abstract fun name(op: Op): String

        // ---- the server

        fun stored(): List<Served> = fake.revisions(remote.uid).map { (uid, revision) ->
            read[uid]?.takeIf { it.revision == revision } ?: items.fetch(uid).let { item ->
                Served(uid, revision, item.etag, if (item.isDeleted) null else String(item.content, Charsets.UTF_8), item)
            }.also { served ->
                read[uid] = served
                served.text?.let { text ->
                    val name = nameIn(text) ?: BROKEN.find(text)?.groupValues?.get(1)
                    if (name != null) {
                        names[uid] = name
                        if (nameIn(text) != null) old[name] = served
                    }
                }
            }
        }

        /** Unreadable items show as such. */
        fun served(): Map<String, Shown> {
            val shown = TreeMap<String, Shown>()
            val live = stored().filter { it.text != null }
            for ((name, what) in shownIn(live.filter { nameIn(it.text!!) != null }.associate { it.uid to it.text!! })) shown[name] = what
            for (item in live) if (nameIn(item.text!!) == null) shown.add(names[item.uid] ?: "?${item.uid}", mapOf("broken" to item.text))
            return shown
        }

        var sameContentWrites = 0

        fun verifyCopy(original: String, look: Look) {
            val pair = listOf(original, original + copySuffix)
            val ids = pair.map { checkNotNull(look.uids[it]) }
            check(ids.distinct().size == 2) { "Shared item UID for $original" }
            val contentIds = ids.zip(pair).map { (id, name) ->
                val text = checkNotNull(stored().single { it.uid == id }.text)
                assertEquals(name, nameIn(text))
                text.unfolded().lines().first { it.startsWith("UID:") }.substringAfter(':').removePrefix("urn:uuid:")
            }
            check(contentIds.all { it.isNotBlank() } && contentIds.distinct().size == 2) { "Shared content UID for $original" }
        }

        fun storedRevisions(): Map<String, String?> = stored().associate { it.uid to if (it.text == null) null else it.etag }

        fun cachedRevisions(): Map<String, String?> = synchronized(cache) {
            cache.itemList(items, remote.uid, withDeleted = true).associate { it.item.uid to it.item.etag }
        }

        private fun serverItem(name: String) = stored().firstOrNull { it.text != null && names[it.uid] == name }

        private fun onServer(op: Op): Boolean {
            if (op.what == Do.S_TOUCH) {
                fake.touchItems(remote.uid)
                return true
            }
            if (op.what == Do.S_NEW || op.what == Do.S_MANY_NEW) {
                val all = if (op.what == Do.S_NEW) listOf(op) else List(op.arg) { op.copy(item = op.item + it, arg = 0) }
                val made = all.map { items.create(ItemMetadata().apply { name = "item"; mtime = 1_900_000_000_000L }, write(it, null)) }
                for (chunk in made.chunked(30)) items.batch(chunk.toTypedArray())
                return true
            }
            val name = name(op)
            val present = serverItem(name)
            if (op.what == Do.S_UNDELETE) {
                val offline = old[name]
                if (present != null || offline == null) return false
                items.batch(arrayOf(offline.item.apply { setContent(write(op, offline.text)) }))
                return true
            }
            if (present == null) return false
            val item = items.fetch(present.uid)
            when (op.what) {
                Do.S_EDIT -> item.setContent(write(op, old[name]?.text))
                Do.S_DELETE -> item.delete()
                Do.S_BREAK -> item.setContent("unreadable $name v${op.v}")
                else -> error("$op")
            }
            items.batch(arrayOf(item))
            return true
        }

        // ---- changes

        fun act(op: Op): Boolean = act(op, Moment.BETWEEN)

        fun act(op: Op, moment: Moment): Boolean = when {
            op.what == Do.FORGET_LISTING -> true.also {
                forgetListing()
                listsFromStart = true
            }
            op.what == Do.FORGET_TOKEN ->
                File(context.filesDir, "${account.name}/cols/${remote.uid}/stoken").let { it.delete() || true }.also {
                    check(synchronized(cache) { cache.collectionLoadStoken(remote.uid) } == null) { "the token is still there" }
                }
            op.what.name.startsWith("S") -> {
                val before = served()
                val prior = if (op.what == Do.S_EDIT) serverItem(name(op)) else null
                onServer(op).also { applied ->
                    val after = served()
                    val revised = if (applied && prior != null) serverItem(name(op))?.takeIf { it.etag != prior.etag } else null
                    if (revised != null && revised.text == prior?.text) sameContentWrites++
                    // A deleted contact is not shown in its groups either, though nobody changed those.
                    gone += before.keys - after.filterValues { "broken" !in it }.keys
                    for (name in before.keys + after.keys) if (before[name] != after[name] || revised != null && name == this.name(op)) track(name).apply {
                        past += before[name]
                        server = after[name]
                        serverChanged = true
                    }
                }
            }
            else -> {
                val lookBefore = look()
                val before = lookBefore.shown
                onPhone(op).also {
                    val lookAfter = look()
                    val after = lookAfter.shown
                    // Joining a group or losing a label is a change of the contact as well, for the store and the sync.
                    val touched = lookAfter.waiting - lookBefore.waiting
                    noteGone(after)
                    for (name in before.keys + after.keys) if (before[name] != after[name] || name in touched) track(name).apply {
                        val replaced = allowed() + before[name] + (if (moment == Moment.DURING) listOf(base) else emptyList())
                        // An unchanged listing must never undo a pending edit, including group and label edits.
                        val uid = lookBefore.uids[name]
                        val same = uid != null && lookBefore.revisions[uid]?.let { it == storedRevisions()[uid] } == true
                        if (!same && moment == Moment.WRITING) raced += replaced
                        else if (!same && moment == Moment.DURING) during += name to replaced
                        phone = after[name]
                        phoneChanged = true
                    }
                }
            }
        }

        /** Contacts that were on the phone and are not, or were not for a while. */
        private val gone = HashSet<String>()
        private var here = emptySet<String>()

        private fun noteGone(shown: Map<String, Shown>) {
            gone += here - shown.keys
            here = shown.keys.toSet()
        }

        /** Known, in both: a contact that comes back is not put into its groups again, so leave those members out. */
        fun withoutReturned(shown: Map<String, Shown>): Map<String, Shown> =
            if (type != Type.CONTACTS) shown else shown.mapValues { (_, item) -> item.filterKeys { it.removePrefix("member ") !in gone || !it.startsWith("member ") } }

        private var listsFromStart = true
        private val during = ArrayList<Pair<String, List<Shown?>>>()

        private fun track(name: String) = tracks.getOrPut(name) { Track(null) }

        fun repair() {
            for ((name, shown) in served()) if ("broken" in shown)
                act(Op(Do.S_EDIT, name.drop(1).toInt(), 900 + name.drop(1).toInt(), 0, name.startsWith("G")))
        }

        // ---- syncing

        fun sync(faults: List<Fault>, refresh: Boolean): Synced {
            // As a real sync does first, so the run knows the collection's newest token.
            if (refresh) fixture.refreshCollections(account, settings)
            val uploads = fake.uploadSizes.size
            val fromStart = listsFromStart || synchronized(cache) { cache.failedItems(remote.uid) }.isNotEmpty()
            listsFromStart = false
            val run = Running(this, faults)
            val result = SyncResult()
            lastResult = result
            val rustRuns = RustSync.runs
            Logger.log.addHandler(run)
            remoteSyncOverride = if (rust) RustSync::run else null
            running = run
            val outcome = try {
                perform(result)
            } finally {
                running = null
                remoteSyncOverride = null
                Logger.log.removeHandler(run)
                // A late cancellation may find nothing left to stop.
                Thread.interrupted()
            }
            run.error?.let { throw it }
            if (!rust) assertEquals("the app's own loops ran", rustRuns, RustSync.runs)
            val sent = fake.uploadSizes.drop(uploads)
            val look = look()
            val failed = synchronized(cache) { cache.failedItems(remote.uid) }
            val stored = stored()
            if (outcome != SyncManager.ProviderOutcome.SUCCESS && fromStart) listsFromStart = true
            val uploaded = run.uploaded.mapNotNull { names[it] }
            for ((name, replaced) in during) if (!fromStart && name !in uploaded) track(name).raced += replaced
            during.clear()
            val owner = account.name
            last = Synced(linkedMapOf(
                "outcome" to outcome,
                "phone" to look.shown,
                "waiting" to look.waiting.toSortedSet(),
                "server" to served(),
                "texts" to stored.map { it.text?.let(::comparable)?.replace(owner, "the owner") ?: "deleted" }.sorted(),
                "sent" to sent,
                "failed" to failed.map { names[it] ?: "?" }.sorted(),
                "unconfirmed" to synchronized(cache) {
                    look.uids.filter { (_, uid) -> uid != null && cache.pendingCreateLoad(remote.uid, uid) != null }.keys.toSortedSet()
                },
                "token" to (synchronized(cache) { cache.collectionLoadStoken(remote.uid) } == fake.itemStoken(remote.uid)),
                "requests" to run.requests.toList(),
                "stats" to result.stats.let { listOf(it.numInserts, it.numUpdates, it.numIoExceptions, it.numParseExceptions, it.numAuthExceptions) } +
                    listOf(result.databaseError, result.fullSyncRequested, result.delayUntil),
                "faults" to run.hit,
            ), run.requests.toList(), run.hit, run.cancelled)
            return last
        }

        fun quiet() = last.fields["outcome"] == SyncManager.ProviderOutcome.SUCCESS && last.fields["token"] == true &&
            (last.fields["sent"] as List<*>).isEmpty() && look().waiting.isEmpty()

        /** What must hold after every sync, whichever way it ended. */
        fun broken(): Problem? {
            val look = look()
            noteGone(look.shown)
            val served = served()
            val revisions = storedRevisions()
            for (name in look.shown.keys) if ('#' in name) return Problem("doubles on the phone", "$name in ${look.shown}")
            for (name in served.keys) if ('#' in name) return Problem("doubles on the server", "$name in $served")
            for (copy in look.shown.keys.filter { it.endsWith(copySuffix) }) {
                val original = copy.removeSuffix(copySuffix)
                if (copy !in tracks) {
                    val edit = track(original).phone
                    if (edit == null || look.shown[copy] != edit)
                        return Problem("unexpected conflict copy", "$copy shows ${look.shown[copy]} instead of $edit")
                    tracks[copy] = Track(edit)
                }
                if (copy in served && original in served && original in look.shown) verifyCopy(original, look)
            }
            for (name in tracks.keys + look.shown.keys + served.keys) {
                val track = track(name)
                val here = look.shown[name]
                val there = served[name]
                if (name in look.waiting) {
                    // A change still to be uploaded must stay as it was made.
                    if (type != Type.CONTACTS && track.phoneChanged && !track.serverChanged && here != track.phone && here !in track.raced)
                        return Problem("changes a waiting edit", "$name shows $here, but $track")
                    continue
                }
                if (here != there || here != null && look.uids[name]?.let { look.revisions[it] == revisions[it] } != true) continue
                // The phone and the server agree on it, so this is what came of all changes so far.
                if (!right(here, track.allowed(), look, track.past)) {
                    if (!right(here, track.allowed() + track.raced, look) || track.raced.isEmpty())
                        return Problem(if (here == null) "loses an item" else "loses a change", "$name is $here, but $track")
                    say("$label RACE $name is $here, but $track")
                    racedLosses++
                }
                tracks[name] = Track(here)
            }
            return null
        }

        private fun right(state: Shown?, allowed: List<Shown?>, look: Look, past: List<Shown?> = emptyList()): Boolean {
            if (state in allowed) return true
            if (type != Type.CONTACTS || state == null) return false
            // Labels and members are merged one by one. A member without a contact cannot be shown.
            if (allowed.all { it == null }) return false
            val some = (allowed + past).filterNotNull()
            return some.isNotEmpty() && (state.keys + some.flatMap { it.keys }).toSet().all { key ->
                key.startsWith("member ") && key.removePrefix("member ").let { it !in look.shown || it in gone } || some.any { it[key] == state[key] }
            }
        }
    }

    private fun MutableMap<String, Shown>.add(name: String, shown: Shown) {
        var free = name
        while (free in this) free += "#"
        this[free] = shown
    }

    private fun Cursor.text(column: String): String? = getColumnIndex(column).let { if (it < 0) null else getString(it) }
    private fun Cursor.number(column: String): Long = getColumnIndex(column).let { if (it < 0) 0 else getLong(it) }

    // ---------------------------------------------------------------- calendars

    private inner class CalendarSide(rust: Boolean, private val provider: ContentProviderClient) : Side(rust, Type.CALENDAR) {
        private val calendar: LocalCalendar = run {
            LocalCalendar.create(account, provider, cachedCollection())
            checkNotNull(LocalCalendar.findByName(account, provider, LocalCalendar.Factory, remote.uid))
        }
        private val resolver = context.contentResolver

        override fun perform(result: SyncResult) =
            CalendarSyncManager(context, account, settings, Bundle(), CalendarContract.AUTHORITY, result, calendar,
                fake.baseUrl.toHttpUrl()).use { it.performSync() }

        override fun forgetListing() {
            calendar.update(ContentValues().apply { putNull(LocalCalendar.COLUMN_TIME_ZONE_REREAD) })
        }

        private inner class Row(cursor: Cursor) {
            val id = cursor.number(Events._ID)
            val title = cursor.text(Events.TITLE).orEmpty()
            val master = cursor.text(Events.ORIGINAL_ID)?.toLong()
            val instance = cursor.number(Events.ORIGINAL_INSTANCE_TIME)
            val cancelled = cursor.text(Events.STATUS)?.toInt() == Events.STATUS_CANCELED
            val excluded = cursor.text(Events.EXDATE)
            val series = cursor.text(Events.RRULE) != null
            val deleted = cursor.number(Events.DELETED) != 0L
            val waits = deleted || isPendingUpload(cursor.number(Events.DIRTY) != 0L, cursor.text(LocalEvent.COLUMN_UPLOAD))
            val uid = cursor.text(Events._SYNC_ID)
            val etag = cursor.text(LocalEvent.COLUMN_ETAG)
            val all = (0 until cursor.columnCount).joinToString("|") { cursor.getString(it).orEmpty() }
            val name = title.substringBefore(' ') + if (title.endsWith(copySuffix)) copySuffix else ""
            val v = title.substringAfter(" v", title).removeSuffix(copySuffix)
        }

        private fun rows(): List<Row> = checkNotNull(provider.query(Events.CONTENT_URI.asSyncAdapter(account),
            arrayOf(Events._ID, Events.TITLE, Events.ORIGINAL_ID, Events.ORIGINAL_INSTANCE_TIME, Events.STATUS, Events.EXDATE, Events.RRULE,
                Events.DELETED, Events.DIRTY, LocalEvent.COLUMN_UPLOAD, Events._SYNC_ID, LocalEvent.COLUMN_ETAG, Events.DTSTART, Events.DTEND,
                Events.DURATION, LocalEvent.COLUMN_SEQUENCE),
            "${Events.CALENDAR_ID}=?", arrayOf(calendar.id.toString()), Events._ID)).use {
            val rows = ArrayList<Row>()
            while (it.moveToNext()) rows += Row(it)
            rows
        }

        override fun look(): Look {
            val rows = rows()
            val exceptions = rows.filter { it.master != null }.groupBy { it.master!! }
            val shown = TreeMap<String, Shown>()
            val waiting = HashSet<String>()
            val uids = HashMap<String, String?>()
            val revisions = HashMap<String, String?>()
            for (row in rows.filter { it.master == null }) {
                val changed = exceptions[row.id].orEmpty()
                if (row.waits || changed.any { it.waits }) waiting += row.name
                if (row.name !in uids || !row.deleted) uids[row.name] = row.uid
                if (row.deleted) continue
                if (row.uid != null) revisions[row.uid] = row.etag
                shown.add(row.name, TreeMap<String, String>().apply {
                    put("v", row.v)
                    row.excluded?.let { DAY.findAll(it) }?.forEach { put(week(it.value), "cancelled") }
                    for (one in changed) if (!one.deleted)
                        put("week ${(one.instance - SERIES) / WEEK}", if (one.cancelled) "cancelled" else one.v)
                })
            }
            // A changed occurrence whose series is gone would show up as an event of its own.
            for ((master, orphans) in exceptions) if (rows.none { it.id == master }) for (one in orphans) if (!one.deleted)
                shown.add("orphan of ${one.name}", mapOf("v" to one.v))
            return Look(shown, waiting, uids, revisions, rows.map { it.all })
        }

        override fun name(op: Op) = "E${op.item}"

        override fun onPhone(op: Op): Boolean {
            val name = name(op)
            if (op.what == Do.P_NEW) {
                insert(op.item, op.v)
                return true
            }
            if (op.what.name.startsWith("P_MANY")) {
                val present = if (op.what == Do.P_MANY_NEW) emptyMap() else rows().filter { it.master == null && !it.deleted }.associateBy { it.name }
                var any = false
                for (item in op.item until op.item + op.arg) when (op.what) {
                    Do.P_MANY_NEW -> insert(item, op.v).also { any = true }
                    Do.P_MANY_EDIT -> present["E$item"]?.let { rename(it.id, "E$item v${op.v}"); any = true }
                    else -> present["E$item"]?.let { delete(it.id); any = true }
                }
                return any
            }
            val rows = rows()
            val row = rows.firstOrNull { it.master == null && !it.deleted && it.name == name } ?: return false
            when (op.what) {
                Do.P_EDIT -> rename(row.id, "$name v${op.v}")
                Do.P_DELETE -> delete(row.id)
                Do.P_OCCURRENCE -> {
                    if (!row.series) return false
                    val week = op.arg % 8
                    val at = SERIES + week * WEEK
                    val present = rows.firstOrNull { it.master == row.id && !it.deleted && it.instance == at }
                    if (row.excluded?.let { DAY.findAll(it) }?.any { week(it.value) == "week $week" } == true) return false
                    val change = ContentValues()
                    if (op.arg / 8 % 2 == 0) change.put(Events.TITLE, "$name v${op.v}")
                    else change.put(Events.STATUS, Events.STATUS_CANCELED)
                    if (present != null) {
                        if (present.cancelled) return false
                        assertEquals(1, resolver.update(event(present.id), change, null, null))
                    } else checkNotNull(resolver.insert(ContentUris.withAppendedId(Events.CONTENT_EXCEPTION_URI, row.id),
                        change.apply { put(Events.ORIGINAL_INSTANCE_TIME, at) }))
                }
                else -> error("$op")
            }
            return true
        }

        private fun event(id: Long) = ContentUris.withAppendedId(Events.CONTENT_URI, id)
        private fun rename(id: Long, title: String) =
            assertEquals(1, resolver.update(event(id), ContentValues().apply { put(Events.TITLE, title) }, null, null))
        private fun delete(id: Long) = assertEquals(1, resolver.delete(event(id), null, null))

        // As a calendar app does it, so the provider marks the rows itself.
        private fun insert(item: Int, v: Int) {
            checkNotNull(resolver.insert(Events.CONTENT_URI, ContentValues().apply {
                put(Events.CALENDAR_ID, calendar.id)
                put(Events.TITLE, "E$item v$v")
                put(Events.EVENT_TIMEZONE, "UTC")
                when (item % 3) {
                    0 -> {
                        put(Events.DTSTART, SERIES)
                        put(Events.DURATION, "PT30M")
                        put(Events.RRULE, "FREQ=WEEKLY;COUNT=8")
                    }
                    1 -> {
                        put(Events.DTSTART, SERIES + 7_200_000)
                        put(Events.DTEND, SERIES + 10_800_000)
                    }
                    else -> {
                        put(Events.ALL_DAY, 1)
                        put(Events.DTSTART, SERIES - SERIES % DAY_MS)
                        put(Events.DTEND, SERIES - SERIES % DAY_MS + DAY_MS)
                    }
                }
            }))
        }

        override fun nameIn(text: String): String? =
            if ("BEGIN:VEVENT" in text) Regex("\nSUMMARY:(E\\d+) v[^\\r\\n]*").find(text)?.let {
                it.groupValues[1] + if (it.value.endsWith(copySuffix)) copySuffix else ""
            } else null

        override fun shownIn(texts: Map<String, String>): Map<String, Shown> {
            val shown = TreeMap<String, Shown>()
            for (text in texts.values) shown.add(nameIn(text)!!, TreeMap<String, String>().apply {
                for (block in text.unfolded().split("BEGIN:VEVENT").drop(1)) {
                    val lines = block.lines()
                    fun line(name: String) = lines.firstOrNull { it.startsWith("$name:") || it.startsWith("$name;") }?.substringAfter(':')
                    val v = line("SUMMARY").orEmpty().substringAfter(" v").removeSuffix(copySuffix)
                    val one = line("RECURRENCE-ID")
                    if (one != null) put(week(one.take(8)), if (line("STATUS") == "CANCELLED") "cancelled" else v)
                    else {
                        put("v", v)
                        for (excluded in lines.filter { it.startsWith("EXDATE") })
                            DAY.findAll(excluded.substringAfter(':')).forEach { put(week(it.value), "cancelled") }
                    }
                }
            })
            return shown
        }

        private fun week(day: String): String =
            "week ${ChronoUnit.DAYS.between(FIRST_DAY, LocalDate.of(day.take(4).toInt(), day.substring(4, 6).toInt(), day.substring(6, 8).toInt())) / 7}"

        override fun write(op: Op, present: String?): String {
            // Now and then another device stores an item again without a change.
            if (present != null && op.arg / 8 == 7) return present
            val uid = present?.unfolded()?.lines()?.firstOrNull { it.startsWith("UID:") }?.removePrefix("UID:") ?: "uid-e${op.item}@example.invalid"
            fun block(vararg lines: String) = listOf("BEGIN:VEVENT", "UID:$uid", "DTSTAMP:20300301T100000Z", "SUMMARY:E${op.item} v${op.v}") + lines + "END:VEVENT"
            fun at(week: Int) = FIRST_DAY.plusDays(7L * week).toString().replace("-", "") + "T080000Z"
            fun until(week: Int) = at(week).replace("T080000Z", "T083000Z")
            val blocks = when (op.item % 3) {
                0 -> block("DTSTART:${at(0)}", "DTEND:${until(0)}", "RRULE:FREQ=WEEKLY;COUNT=8",
                    *listOfNotNull("EXDATE:${at(2)}".takeIf { op.arg and 2 != 0 }).toTypedArray()) +
                    listOf(1, 3).filter { op.arg and it == it && op.arg and 4 != 0 }.flatMap {
                        block("RECURRENCE-ID:${at(it)}", "DTSTART:${at(it)}", "DTEND:${until(it)}")
                    }
                1 -> block("DTSTART:20300304T100000Z", "DTEND:20300304T110000Z")
                else -> block("DTSTART;VALUE=DATE:20300304", "DTEND;VALUE=DATE:20300305")
            }
            return (listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:synthetic") + blocks + "END:VCALENDAR").joinToString("\r\n", postfix = "\r\n")
        }

        override fun comparable(text: String) = text.unfolded().lines().filter { line -> COMPARED_EVENT.any(line::startsWith) }.joinToString("\n")
    }

    // ---------------------------------------------------------------- task lists

    private inner class TaskSide(rust: Boolean, private val provider: TaskProvider) : Side(rust, Type.TASKS) {
        private val list: LocalTaskList = run {
            LocalTaskList.create(account, provider, cachedCollection())
            checkNotNull(LocalTaskList.findByName(account, provider, LocalTaskList.Factory, remote.uid))
        }

        override fun perform(result: SyncResult) =
            TasksSyncManager(context, account, settings, Bundle(), provider.name.authority, result, list,
                fake.baseUrl.toHttpUrl()).use { it.performSync() }

        override fun forgetListing() {
            assertEquals(1, list.update(ContentValues().apply { putNull(TaskLists.SYNC1) }))
        }

        private inner class Row(cursor: Cursor) {
            val id = cursor.number(Tasks._ID)
            val title = cursor.text(Tasks.TITLE).orEmpty()
            val done = cursor.number(Tasks.STATUS) == Tasks.STATUS_COMPLETED.toLong()
            val deleted = cursor.number(Tasks._DELETED) != 0L
            val waits = deleted || isPendingUpload(cursor.number(Tasks._DIRTY) != 0L, cursor.text(LocalTask.COLUMN_UPLOAD))
            val uid = cursor.text(Tasks._SYNC_ID)
            val etag = cursor.text(LocalTask.COLUMN_ETAG)
            val all = (0 until cursor.columnCount).joinToString("|") { cursor.getString(it).orEmpty() }
            val name = title.substringBefore(' ')
        }

        private var reads = 0

        private fun rows(): List<Row> = checkNotNull(provider.client.query(list.tasksSyncUri(), null,
            // The in-memory store adds columns as they come, and a repeated "every column" would keep the old names.
            "${Tasks.LIST_ID}=? AND ${reads}=${reads++}",
            arrayOf(list.id.toString()), Tasks._ID)).use {
            val rows = ArrayList<Row>()
            while (it.moveToNext()) rows += Row(it)
            rows
        }

        override fun look(): Look {
            val rows = rows()
            val shown = TreeMap<String, Shown>()
            val uids = HashMap<String, String?>()
            for (row in rows) {
                if (row.name !in uids || !row.deleted) uids[row.name] = row.uid
                if (!row.deleted) shown.add(row.name, mapOf("v" to row.title.substringAfter(" v"), "done" to row.done.toString()))
            }
            return Look(shown, rows.filter { it.waits }.map { it.name }.toSet(), uids,
                rows.filter { !it.deleted && it.uid != null }.associate { it.uid!! to it.etag }, rows.map { it.all })
        }

        override fun name(op: Op) = "T${op.item}"

        override fun onPhone(op: Op): Boolean {
            if (op.what == Do.P_NEW || op.what == Do.P_MANY_NEW) {
                repeat(if (op.what == Do.P_NEW) 1 else op.arg) {
                    LocalTask(list, Task().apply { summary = "T${op.item + it} v${op.v}" }, null, null).addAsDirty()
                }
                return true
            }
            val many = op.what == Do.P_MANY_EDIT || op.what == Do.P_MANY_DELETE
            val wanted = (if (many) op.item until op.item + op.arg else op.item..op.item).map { "T$it" }.toSet()
            val rows = rows().filter { !it.deleted && it.name in wanted }
            for (row in rows) when (op.what) {
                // As a tasks app does it, so the store only marks the row.
                Do.P_DELETE, Do.P_MANY_DELETE -> assertEquals(1, provider.client.delete(ContentUris.withAppendedId(provider.tasksUri(), row.id), null, null))
                else -> list.findById(row.id).let { task ->
                    task.updateAsDirty(checkNotNull(task.task).apply {
                        if (op.what == Do.P_TICK) status = if (row.done) Status.VTODO_NEEDS_ACTION else Status.VTODO_COMPLETED
                        else summary = "${row.name} v${op.v}"
                    })
                }
            }
            return rows.isNotEmpty()
        }

        override fun nameIn(text: String): String? =
            if ("BEGIN:VTODO" in text) Regex("\nSUMMARY:(T\\d+) v").find(text)?.groupValues?.get(1) else null

        override fun shownIn(texts: Map<String, String>): Map<String, Shown> {
            val shown = TreeMap<String, Shown>()
            for (text in texts.values) shown.add(nameIn(text)!!, mapOf(
                "v" to Regex("\nSUMMARY:T\\d+ v(\\d+)").find(text)!!.groupValues[1], "done" to ("STATUS:COMPLETED" in text).toString()))
            return shown
        }

        override fun write(op: Op, present: String?): String {
            if (present != null && op.arg / 8 == 7) return present
            val uid = present?.unfolded()?.lines()?.firstOrNull { it.startsWith("UID:") }?.removePrefix("UID:") ?: "uid-t${op.item}@example.invalid"
            return (listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:synthetic", "BEGIN:VTODO", "UID:$uid", "DTSTAMP:20300301T100000Z",
                "SUMMARY:T${op.item} v${op.v}") + listOfNotNull("STATUS:COMPLETED".takeIf { op.arg % 4 == 0 }, "PRIORITY:1".takeIf { op.arg % 4 == 1 }) +
                listOf("END:VTODO", "END:VCALENDAR")).joinToString("\r\n", postfix = "\r\n")
        }

        override fun comparable(text: String) = text.unfolded().lines().filter { line -> COMPARED_TASK.any(line::startsWith) }.joinToString("\n")
    }

    // ---------------------------------------------------------------- address books

    private inner class ContactSide(rust: Boolean, private val provider: ContentProviderClient) : Side(rust, Type.CONTACTS) {
        val book: LocalAddressBook = LocalAddressBook.create(context, provider, account, cachedCollection()).also {
            // Only this test may sync it.
            ContentResolver.setIsSyncable(it.androidAccount, ContactsContract.AUTHORITY, 0)
        }
        /** The store no longer gives a deleted contact's name. */
        private val contactNames = HashMap<Long, String>()

        override fun perform(result: SyncResult) =
            ContactsSyncManager(context, book.androidAccount, settings, Bundle(), ContactsContract.AUTHORITY, provider, result, book,
                fake.baseUrl.toHttpUrl()).use { it.performSync() }

        override fun forgetListing() {
            book.syncState = null
        }

        private inner class Row(cursor: Cursor, val group: Boolean) {
            val id = cursor.getLong(0)
            val deleted = cursor.getInt(1) != 0
            val waits = deleted || isPendingUpload(cursor.getInt(2) != 0, if (group) null else cursor.getString(3))
            val label = group && cursor.getString(3) == LocalAddressBook.CATEGORY_GROUP_MARKER
            val uid: String? = cursor.getString(4)
            val etag: String? = cursor.getString(5)
            val title = if (group) cursor.getString(6).orEmpty() else ""
            val all = (if (group) "group " else "contact ") + (0 until cursor.columnCount).joinToString("|") { cursor.getString(it).orEmpty() }
        }

        private inner class Table {
            val contacts = query(RawContacts.CONTENT_URI, arrayOf(RawContacts._ID, RawContacts.DELETED, RawContacts.DIRTY,
                LocalContact.COLUMN_UPLOAD, AndroidContact.COLUMN_FILENAME, AndroidContact.COLUMN_ETAG, RawContacts.VERSION)) { Row(it, false) }
            val groups = query(Groups.CONTENT_URI, arrayOf(Groups._ID, Groups.DELETED, Groups.DIRTY, LocalAddressBook.CATEGORY_GROUP_COLUMN,
                AndroidGroup.COLUMN_FILENAME, AndroidGroup.COLUMN_ETAG, Groups.TITLE, Groups.VERSION)) { Row(it, true) }
            val notes = HashMap<Long, String>()
            val memberships = ArrayList<Pair<Long, Long>>()

            init {
                query(Data.CONTENT_URI, arrayOf(Data.RAW_CONTACT_ID, Data.MIMETYPE, Data.DATA1)) { row ->
                    val contact = row.getLong(0)
                    when (row.getString(1)) {
                        StructuredName.CONTENT_ITEM_TYPE -> contactNames[contact] = row.getString(2).orEmpty()
                        Note.CONTENT_ITEM_TYPE -> notes[contact] = row.getString(2).orEmpty()
                        GroupMembership.CONTENT_ITEM_TYPE -> memberships += contact to row.getLong(2)
                    }
                    Unit
                }
            }
        }

        private fun <T> query(uri: Uri, columns: Array<String>, read: (Cursor) -> T): List<T> =
            checkNotNull(provider.query(book.syncAdapterURI(uri), columns, null, null, null)).use {
                val rows = ArrayList<T>()
                while (it.moveToNext()) rows += read(it)
                rows
            }

        override fun look(): Look {
            val table = Table()
            val shown = TreeMap<String, Shown>()
            val waiting = HashSet<String>()
            val uids = HashMap<String, String?>()
            val live = table.contacts.filterNot { it.deleted }.associate { it.id to contactNames[it.id].orEmpty() }
            val labels = table.groups.filter { it.label && !it.deleted }.associate { it.id to it.title }
            for (row in table.contacts) {
                val name = contactNames[row.id].orEmpty()
                if (row.waits) waiting += name
                if (name !in uids || !row.deleted) uids[name] = row.uid
                if (!row.deleted) shown.add(name, TreeMap<String, String>().apply {
                    put("v", table.notes[row.id].orEmpty())
                    for ((contact, group) in table.memberships) if (contact == row.id) labels[group]?.let { put("label $it", "yes") }
                })
            }
            for (row in table.groups) {
                if (row.label) {
                    // Settled with the next upload.
                    if (row.waits) waiting += "labels"
                    continue
                }
                val name = row.title.substringBefore(' ')
                if (row.waits) waiting += name
                if (name !in uids || !row.deleted) uids[name] = row.uid
                if (!row.deleted) shown.add(name, TreeMap<String, String>().apply {
                    put("v", row.title.substringAfter(" v"))
                    for ((contact, group) in table.memberships) if (group == row.id) live[contact]?.let { put("member $it", "yes") }
                })
            }
            return Look(shown, waiting, uids,
                (table.contacts + table.groups.filterNot { it.label }).filter { !it.deleted && it.uid != null }.associate { it.uid!! to it.etag },
                (table.contacts + table.groups).map { it.all } + table.memberships.map { "membership $it" }.sorted())
        }

        override fun name(op: Op) = (if (op.group) "G" else "C") + op.item

        override fun onPhone(op: Op): Boolean {
            if (op.what == Do.P_NEW || op.what == Do.P_MANY_NEW) {
                if (op.group) checkNotNull(provider.insert(Groups.CONTENT_URI, ContentValues().apply {
                    put(Groups.ACCOUNT_NAME, book.androidAccount.name)
                    put(Groups.ACCOUNT_TYPE, book.androidAccount.type)
                    put(Groups.TITLE, "${name(op)} v${op.v}")
                })) else repeat(if (op.what == Do.P_NEW) 1 else op.arg) { index ->
                    LocalContact(book, Contact().apply {
                        displayName = "C${op.item + index}"
                        note = op.v.toString()
                        if (op.what == Do.P_NEW && op.arg % 3 == 0) categories += "L${op.arg % 4}"
                    }, null, null).createAsDirty()
                }
                return true
            }
            val table = Table()
            val labels = table.groups.filter { it.label && !it.deleted }.sortedBy { it.title }
            val groups = table.groups.filter { !it.label && !it.deleted }.sortedBy { it.title.substringBefore(' ').drop(1).toInt() }
            // These two are about a label and not about a contact.
            if (op.what == Do.P_LABEL_RENAME || op.what == Do.P_LABEL_DELETE) {
                val label = labels.takeIf { it.isNotEmpty() }?.let { it[op.arg % it.size] } ?: return false
                if (op.what == Do.P_LABEL_RENAME) rename(label.id, "L${op.v + 10}")
                else assertEquals(1, provider.delete(ContentUris.withAppendedId(Groups.CONTENT_URI, label.id), null, null))
                return true
            }
            if (op.group) {
                val row = groups.firstOrNull { it.title.substringBefore(' ') == name(op) } ?: return false
                when (op.what) {
                    Do.P_EDIT -> rename(row.id, "${name(op)} v${op.v}")
                    Do.P_DELETE -> assertEquals(1, provider.delete(ContentUris.withAppendedId(Groups.CONTENT_URI, row.id), null, null))
                    else -> return false
                }
                return true
            }
            val many = op.what == Do.P_MANY_EDIT || op.what == Do.P_MANY_DELETE
            val wanted = (if (many) op.item until op.item + op.arg else op.item..op.item).map { "C$it" }.toSet()
            var any = false
            for (row in table.contacts) if (!row.deleted && contactNames[row.id] in wanted) when (op.what) {
                Do.P_EDIT, Do.P_MANY_EDIT -> any = true.also {
                    val changed = provider.update(Data.CONTENT_URI, ContentValues().apply { put(Note.NOTE, op.v.toString()) },
                        "${Data.RAW_CONTACT_ID}=? AND ${Data.MIMETYPE}=?", arrayOf(row.id.toString(), Note.CONTENT_ITEM_TYPE))
                    assertEquals("notes of ${contactNames[row.id]}", 1, changed)
                }
                Do.P_DELETE, Do.P_MANY_DELETE -> any = true.also {
                    assertEquals(1, provider.delete(ContentUris.withAppendedId(RawContacts.CONTENT_URI, row.id), null, null))
                }
                Do.P_LABEL -> {
                    val label = book.findOrCreateCategoryGroup("L${op.arg % 4}")
                    if (row.id to label !in table.memberships) any = true.also { join(row.id, label) }
                }
                Do.P_JOIN -> {
                    val group = groups.takeIf { it.isNotEmpty() }?.let { it[op.arg % it.size] } ?: return false
                    if (row.id to group.id !in table.memberships) any = true.also { join(row.id, group.id) }
                }
                Do.P_UNLABEL, Do.P_LEAVE -> {
                    val fitting = (if (op.what == Do.P_LEAVE) groups else labels).map { it.id }
                    val group = table.memberships.filter { it.first == row.id && it.second in fitting }.map { it.second }
                        .sortedBy { fitting.indexOf(it) }.takeIf { it.isNotEmpty() }?.let { it[op.arg % it.size] } ?: return false
                    any = provider.delete(Data.CONTENT_URI,
                        "${Data.RAW_CONTACT_ID}=? AND ${Data.MIMETYPE}=? AND ${GroupMembership.GROUP_ROW_ID}=?",
                        arrayOf(row.id.toString(), GroupMembership.CONTENT_ITEM_TYPE, group.toString())) > 0
                }
                else -> error("$op")
            }
            return any
        }

        private fun rename(group: Long, title: String) = assertEquals(1, provider.update(
            ContentUris.withAppendedId(Groups.CONTENT_URI, group), ContentValues().apply { put(Groups.TITLE, title) }, null, null))

        private fun join(contact: Long, group: Long) {
            checkNotNull(provider.insert(Data.CONTENT_URI, ContentValues().apply {
                put(Data.RAW_CONTACT_ID, contact)
                put(Data.MIMETYPE, GroupMembership.CONTENT_ITEM_TYPE)
                put(GroupMembership.GROUP_ROW_ID, group)
            }))
        }

        override fun nameIn(text: String): String? =
            if ("BEGIN:VCARD" in text) Regex("\nFN:([CG]\\d+(?: \\(conflict copy\\))?)").find(text)?.groupValues?.get(1) else null

        private fun uidIn(text: String) = text.unfolded().lines().first { it.startsWith("UID:") }.removePrefix("UID:").removePrefix("urn:uuid:")

        override fun shownIn(texts: Map<String, String>): Map<String, Shown> {
            val contacts = texts.values.filter { nameIn(it)!!.startsWith("C") }.associate { uidIn(it) to nameIn(it)!! }
            val shown = TreeMap<String, Shown>()
            for (text in texts.values) shown.add(nameIn(text)!!, TreeMap<String, String>().apply {
                val lines = text.unfolded().lines()
                put("v", if (nameIn(text)!!.startsWith("G")) lines.first { it.startsWith("FN:") }.substringAfter(" v")
                    else lines.firstOrNull { it.startsWith("NOTE:") }.orEmpty().removePrefix("NOTE:"))
                for (line in lines) {
                    if (line.startsWith("CATEGORIES:")) line.substringAfter(':').split(',').filter { it.isNotBlank() }.forEach { put("label $it", "yes") }
                    if (line.startsWith("MEMBER:")) contacts[line.removePrefix("MEMBER:").removePrefix("urn:uuid:")]?.let { put("member $it", "yes") }
                }
            })
            return shown
        }

        override fun write(op: Op, present: String?): String {
            if (present != null && op.arg / 8 == 7) return present
            val uid = present?.let(::uidIn) ?: "uid-${name(op).lowercase()}"
            if (!op.group) {
                val labels = present?.unfolded()?.lines()?.filter { it.startsWith("CATEGORIES:") }
                    ?.flatMap { it.substringAfter(':').split(',') }.orEmpty().filter { it.isNotBlank() }.toSet()
                val toggled = "L${op.arg % 4}"
                val wanted = (if (toggled in labels) labels - toggled else labels + toggled).sorted()
                return (listOf("BEGIN:VCARD", "VERSION:4.0", "UID:$uid", "FN:${name(op)}", "N:;${name(op)};;;", "NOTE:${op.v}") +
                    listOfNotNull("CATEGORIES:${wanted.joinToString(",")}".takeIf { wanted.isNotEmpty() }) + "END:VCARD")
                    .joinToString("\r\n", postfix = "\r\n")
            }
            // Another device knows the contacts that the server has now.
            val contacts = stored().mapNotNull { it.text }.filter { nameIn(it)?.startsWith("C") == true }.sortedBy { nameIn(it)!!.removeSuffix(copySuffix).drop(1).toInt() }.map(::uidIn)
            val members = present?.unfolded()?.lines()?.filter { it.startsWith("MEMBER:") }
                ?.map { it.removePrefix("MEMBER:").removePrefix("urn:uuid:") }.orEmpty().toSet()
            val toggled = listOfNotNull(contacts.getOrNull(op.arg % 8), contacts.getOrNull(op.arg / 8)).toSet()
            return (listOf("BEGIN:VCARD", "VERSION:4.0", "UID:$uid", "KIND:group", "FN:${name(op)} v${op.v}") +
                ((members - toggled) + (toggled - members)).map { "MEMBER:urn:uuid:$it" } + "END:VCARD").joinToString("\r\n", postfix = "\r\n")
        }

        override fun comparable(text: String): String {
            val contacts = stored().mapNotNull { it.text }.filter { nameIn(it)?.startsWith("C") == true }.associate { uidIn(it) to nameIn(it)!! }
            return text.unfolded().lines().filterNot { line -> line.isEmpty() || listOf("UID:", "PRODID:", "REV:").any(line::startsWith) }.map { line ->
                when {
                    line.startsWith("MEMBER:") -> "MEMBER:" + contacts[line.removePrefix("MEMBER:").removePrefix("urn:uuid:")]
                    line.startsWith("CATEGORIES:") -> "CATEGORIES:" + line.substringAfter(':').split(',').sorted().joinToString(",")
                    else -> line
                }
            }.sorted().joinToString("\n")
        }
    }

    private fun Uri.asSyncAdapter(account: Account): Uri = buildUpon()
        .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
        .appendQueryParameter(Calendars.ACCOUNT_NAME, account.name)
        .appendQueryParameter(Calendars.ACCOUNT_TYPE, account.type)
        .build()

    private fun String.unfolded() = replace(Regex("\r?\n[ \t]"), "")

    private companion object {
        const val TAG = "RandomSync"
        const val ENOUGH = "enough"
        const val MOST_SYNCS = 8
        const val DAY_MS = 86_400_000L
        const val WEEK = 7 * DAY_MS
        val SERIES = Instant.parse("2030-03-04T08:00:00Z").toEpochMilli()
        val FIRST_DAY: LocalDate = Instant.ofEpochMilli(SERIES).atZone(ZoneOffset.UTC).toLocalDate()
        val DAY = Regex("\\d{8}")
        val BROKEN = Regex("^unreadable ([ECGT]\\d+) ")
        val COMPARED_EVENT = listOf("BEGIN:VEVENT", "SUMMARY", "DTSTART", "DTEND", "DURATION", "RRULE", "EXDATE", "RECURRENCE-ID", "SEQUENCE", "STATUS")
        val COMPARED_TASK = listOf("BEGIN:VTODO", "SUMMARY", "DTSTART", "DUE", "PRIORITY", "STATUS", "PERCENT", "SEQUENCE")

        /** What the app logs, whichever sync runs, right before the listing changes a row. */
        val WRITES = setOf("Adding local event resource", "Updating local event resource",
            "Removing local event resource which has been deleted on the server",
            "Adding local task resource", "Updating local task resource",
            "Removing local task resource which has been deleted on the server",
            "Creating local contact", "Creating local group", "Updating local address book resource",
            "Removing local record which has been deleted on the server")
    }
}
