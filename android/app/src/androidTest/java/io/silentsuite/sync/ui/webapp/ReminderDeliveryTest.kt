/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.Manifest
import android.accounts.Account
import android.app.Notification
import android.app.NotificationManager
import android.content.BroadcastReceiver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.rule.GrantPermissionRule
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class ReminderDeliveryTest {
    @get:Rule val grants: GrantPermissionRule = GrantPermissionRule.grant(*buildList {
        add(Manifest.permission.READ_CALENDAR)
        add(Manifest.permission.WRITE_CALENDAR)
        if (Build.VERSION.SDK_INT >= 33) add(Manifest.permission.POST_NOTIFICATIONS)
    }.toTypedArray())

    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val fixture = WebAppActivityRuntimeTest()
    private val hooks = ReminderDelivery.TestHooks()
    private val type = Type.CALENDAR
    private lateinit var owner: ReminderDelivery.Owner
    private lateinit var id: String
    private lateinit var storage: ReminderStorage
    private val alarms = mutableMapOf<String, Long>()
    private val start = hooks.now
    private val manager get() = checkNotNull(context.getSystemService(NotificationManager::class.java))
    private fun posted() = manager.activeNotifications.filter { it.tag?.startsWith("$id-${type.name}/") == true }
    private fun <T> writer(block: () -> T) = runBlocking(ReminderDelivery.writer) { block() }

    @Before
    fun setUp() {
        fixture.setUp()
        owner = fixture.newReminderOwner() ?: return // Unsupported WebViews exercised the refusal fixture.
        hooks.alarm = { token, at -> if (at == null) alarms.remove(token) else alarms[token] = at }
        ReminderDelivery.testing = hooks
        writer {
            ReminderDelivery.enable(context, owner)
            id = checkNotNull(owner.installation(context))
            storage = ReminderStorage(context, id, type.name)
        }
    }

    @After
    fun tearDown() {
        try {
            if (::owner.isInitialized) writer { ReminderDelivery.revoke(context, owner.key) }
        } finally {
            SystemSyncPolicy.permissionGrantedForTesting = null
            ReminderDelivery.testing = null
            fixture.tearDown()
        }
    }

    private fun await(condition: () -> Boolean) {
        val deadline = SystemClock.elapsedRealtime() + 10_000
        while (!condition()) {
            check(SystemClock.elapsedRealtime() < deadline) { "Reminder state did not settle" }
            SystemClock.sleep(50)
        }
    }

    // Ordered completion waits for the real receiver's goAsync work. A data-less wake follows
    // the same rebuild path as BOOT_COMPLETED and TIME_SET, which only Android can broadcast.
    private fun wake(token: String? = null) {
        val done = CountDownLatch(1)
        val intent = Intent(context, ReminderReceiver::class.java)
        if (token != null) intent.data = Uri.parse("reminder://wake/$token/true")
        context.sendOrderedBroadcast(intent, null, object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) = done.countDown()
        }, null, 0, null, null)
        assertTrue(done.await(15, TimeUnit.SECONDS))
        writer { Unit }
    }

    private fun schedule(vararg offsets: Long): ReminderSchedule = writer {
        val revision = checkNotNull(ReminderDelivery.revision(context, owner, type))
        val entries = offsets.map { ReminderEntry("item", "slot-$it", start + it, "Fixture $it") }
        ReminderDelivery.replace(context, owner, id, type, revision, "", entries, false) { true }
        checkNotNull(storage.read())
    }

    @Test
    fun receiverGroupsUnreadSecretNotificationsAndRejectsLateAndStaleWakes() {
        if (!::owner.isInitialized) return
        val old = schedule(1)
        val current = schedule(1, 2, 4_000_000, 5_000_000)
        assertFalse(alarms.containsKey(old.token))
        hooks.now = start + ReminderSchedule.GRACE + 2
        wake(old.token)
        assertTrue(posted().isEmpty())
        assertEquals(current, storage.read())
        wake()
        await { posted().size == 1 }
        assertEquals(listOf("slot-2"), storage.read()?.consumed)
        assertEquals(start + 4_000_000, alarms.getValue(current.token))
        hooks.now = start + 4_000_000
        wake(current.token)
        wake(current.token)
        await { posted().size == 2 }
        val visible = posted()
        assertEquals(2, visible.map { it.id }.distinct().size)
        assertEquals(1, visible.map { it.notification.group }.distinct().size)
        for (post in visible) {
            assertEquals(Notification.VISIBILITY_SECRET, post.notification.visibility)
            assertNull(post.notification.publicVersion)
        }
        hooks.denyNotifications = true
        hooks.now = start + 5_000_000
        wake()
        await { posted().isEmpty() }
        assertEquals(1, storage.read()?.entries?.size)
        hooks.denyNotifications = false
        wake()
        await { posted().size == 1 }
        fixture.checkReminderAndAccountNavigation(owner, id)
        fixture.replaceReminderAccount(owner.row)
        wake(current.token)
        await { posted().isEmpty() }
        assertNull(owner.installation(context))
        assertNull(storage.read())
    }

    @Test
    fun receiverRetainsOptInAndRetriesAnAlarmFailureThenIsolatesCorruption() {
        if (!::owner.isInitialized) return
        val state = schedule(1, 60_000)
        val arm = hooks.alarm
        hooks.alarm = { _, _ -> error("Alarm service unavailable") }
        hooks.now = start + 1
        wake(state.token)
        assertEquals(id, owner.installation(context))
        assertTrue(writer { ReminderDelivery.retrying(id) })
        assertTrue(hooks.retries > 0)
        assertEquals(state, storage.read())
        assertTrue(posted().isEmpty())
        hooks.alarm = arm
        wake()
        await { posted().size == 1 }
        assertFalse(writer { ReminderDelivery.retrying(id) })
        val sibling = ReminderStorage(context, id, Type.TASKS.name)
        val saved = ReminderSchedule(1)
        writer {
            sibling.save(saved)
            val file = File(context.noBackupFilesDir, "reminders-v1-$id-CALENDAR")
            val bytes = file.readBytes()
            bytes[bytes.lastIndex] = (bytes.last().toInt() xor 1).toByte()
            file.writeBytes(bytes)
        }
        wake(state.token)
        await { posted().isEmpty() }
        assertEquals(id, owner.installation(context))
        assertNull(storage.read())
        assertEquals(saved, sibling.read())
        val recovered = schedule(120_000)
        assertFalse(writer { ReminderDelivery.retrying(id) })
        writer { storage.destroyKey() }
        wake(recovered.token)
        assertEquals(id, owner.installation(context))
        assertNull(storage.read())
        assertNull(sibling.read())
        assertEquals(1, schedule(180_000).entries.size)
    }

    @Test
    fun retainedCalendarBlocksTheTypeAndSwitchingBackCannotReuseSetupAuthority() {
        if (!::owner.isInitialized) return
        val row = owner.row
        val account = Account(row.name, row.type)
        val policy = SystemSyncPolicy(context)
        hooks.denyProvider = true
        val initial = schedule(1, 60_000)
        assertTrue(checkNotNull(policy.reminderOwner(account, row.creationId, type)).webFromSetup)
        hooks.denyProvider = false
        val uri = Calendars.CONTENT_URI.buildUpon()
            .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(Calendars.ACCOUNT_NAME, row.name)
            .appendQueryParameter(Calendars.ACCOUNT_TYPE, row.type).build()
        val resolver = context.contentResolver
        val calendar = checkNotNull(resolver.insert(uri, ContentValues().apply {
            put(Calendars.ACCOUNT_NAME, row.name)
            put(Calendars.ACCOUNT_TYPE, row.type)
            put(Calendars.NAME, "retained")
            put(Calendars.CALENDAR_DISPLAY_NAME, "Retained")
            put(Calendars.OWNER_ACCOUNT, row.name)
            put(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_ACCESS_OWNER)
            put(Calendars.CALENDAR_COLOR, 0xff336699.toInt())
            put(Calendars.SYNC_EVENTS, 1)
        }))
        try {
            assertNull(ReminderDelivery.revision(context, owner, type))
            hooks.now = start + 1
            wake(initial.token)
            assertNull(storage.read())
            assertFalse(alarms.containsKey(initial.token))
            assertTrue(posted().isEmpty())
            // A change made in Android's calendar app keeps the copies until it is synced.
            val event = checkNotNull(resolver.insert(CalendarContract.Events.CONTENT_URI, ContentValues().apply {
                put(CalendarContract.Events.CALENDAR_ID, checkNotNull(calendar.lastPathSegment).toLong())
                put(CalendarContract.Events.TITLE, "Unsent")
                put(CalendarContract.Events.DTSTART, start)
                put(CalendarContract.Events.DTEND, start + 60_000)
                put(CalendarContract.Events.EVENT_TIMEZONE, "UTC")
            }))
            assertEquals(PhoneCopies.Result.UNSENT, PhoneCopies.remove(context, row, type))
            val synced = CalendarContract.Events.CONTENT_URI.buildUpon().encodedQuery(uri.encodedQuery).build()
            assertEquals(1, resolver.delete(synced, "${CalendarContract.Events._ID}=?", arrayOf(checkNotNull(event.lastPathSegment))))
            assertEquals(PhoneCopies.Result.REMOVED, PhoneCopies.remove(context, row, type))
            assertEquals(checkNotNull(policy.reminderOwner(account, row.creationId, type)).revision,
                ReminderDelivery.revision(context, owner, type))
        } finally {
            resolver.delete(uri, "${Calendars._ID}=?", arrayOf(checkNotNull(calendar.lastPathSegment)))
        }
        val next = schedule(2, 60_000)
        hooks.now = start + 2
        wake(next.token)
        await { posted().size == 1 }
        SystemSyncPolicy.permissionGrantedForTesting = { false }
        // Hold the writer across both policy mutations so queued cleanup only sees the final mode.
        writer {
            val result = policy.setMode(account, row.creationId, type, SystemSyncPolicy.Mode.BOTH)
            assertTrue(result in setOf(SystemSyncPolicy.Result.APPLIED, SystemSyncPolicy.Result.WAITING))
            assertNull(ReminderDelivery.revision(context, owner, type))
            policy.setMode(account, row.creationId, type, SystemSyncPolicy.Mode.WEB_ONLY)
        }
        await { policy.reconcile(account, row.creationId, type) == SystemSyncPolicy.Result.APPLIED }
        writer { Unit }
        await { posted().isEmpty() }
        assertFalse(alarms.containsKey(next.token))
        assertNull(storage.read())
        val changed = checkNotNull(policy.reminderOwner(account, row.creationId, type))
        assertTrue(changed.revision > next.modeRevision)
        assertFalse(changed.webFromSetup)
        hooks.denyProvider = true
        assertNull(ReminderDelivery.revision(context, owner, type))
        wake(next.token)
        assertTrue(posted().isEmpty())
        assertEquals(id, owner.installation(context))
    }
}
