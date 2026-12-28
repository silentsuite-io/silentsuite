/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.app.Activity
import android.app.AlarmManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.CalendarContract.Calendars
import androidx.core.app.NotificationCompat
import at.bitfire.ical4android.TaskProvider
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.HomeActivity
import io.silentsuite.sync.utils.NotificationUtils
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.dmfs.tasks.contract.TaskContract.TaskLists
import java.time.ZoneId
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors

internal object ReminderDelivery {
    const val CHANNEL = "local-reminders"
    val types = listOf(Type.CALENDAR, Type.TASKS)
    val writer = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + writer)
    private val revoking = ConcurrentHashMap.newKeySet<String>()
    private fun prefs(app: Context) = app.getSharedPreferences("local-reminders", Context.MODE_PRIVATE)

    // Only the writer touches retry state. Never persist an exception, profile name or title.
    private val failures = mutableSetOf<String>()
    private var retryQueued = false
    fun retrying(id: String) = types.any { group(id, it) in failures }
    fun retry(app: Context, id: String, type: Type) {
        failures.add(group(id, type))
        if (retryQueued) return
        testing?.let {
            it.retries++
            return
        }
        retryQueued = true
        // A system wake survives process death. Fall back to the writer if AlarmManager itself failed.
        runCatching {
            val intent = Intent(app, ReminderReceiver::class.java).setAction("retry-reminders")
            val pending = PendingIntent.getBroadcast(app, 0, intent, PendingIntent.FLAG_IMMUTABLE)
            checkNotNull(app.getSystemService(AlarmManager::class.java)).setAndAllowWhileIdle(
                AlarmManager.ELAPSED_REALTIME_WAKEUP, android.os.SystemClock.elapsedRealtime() + 60_000, pending)
        }.onFailure {
            scope.launch {
                delay(60_000)
                rebuild(app)
            }
        }
    }

    class TestHooks {
        var now = System.currentTimeMillis()
        var retries = 0
        var denyNotifications = false
        var denyProvider = false
        var alarm: (String, Long?) -> Unit = { _, _ -> }
    }

    @Volatile var testing: TestHooks? = null
        set(value) {
            check(BuildConfig.DEBUG)
            field = value
        }

    private fun now() = testing?.now ?: System.currentTimeMillis()

    // A recovered WebView profile can belong to a different creation ID. Bind to both.
    data class Owner(val row: ExactAccountIdentity, val profile: String) {
        val key = profile + "-" + checkNotNull(WebAppAccountBinding.profileName(row.type, row.name, row.creationId))
        fun active(app: Context): Boolean {
            if (key in revoking || WebCalendar.get().reminderProfile(row)?.name != profile) return false
            // Propagate account service failures. An unavailable choice is not a request to disable.
            return checkNotNull(AccountSettings.webHomeChoice(AccountManager.get(app),
                Account(row.name, row.type), row.creationId))
        }
        fun installation(app: Context): String? = prefs(app).getString(key, null)
    }

    private fun owners(): List<Owner>? {
        val calendar = WebCalendar.get()
        return calendar.records()?.mapNotNull { profile ->
            profile.owner?.takeIf { profile.allowsCalendar }?.let { Owner(it, profile.name) }
        }
    }

    fun channel(app: Context) = NotificationChannel(CHANNEL, app.getString(R.string.journal_item_reminders),
        NotificationManager.IMPORTANCE_HIGH).apply { lockscreenVisibility = Notification.VISIBILITY_SECRET }

    fun enable(app: Context, owner: Owner) {
        check(owner.active(app))
        checkNotNull(app.getSystemService(NotificationManager::class.java)).createNotificationChannel(channel(app))
        if (owner.installation(app) != null) return
        val id = UUID.randomUUID().toString()
        val storage = ReminderStorage(app, id, Type.CALENDAR.name)
        storage.createKey()
        if (!owner.active(app) || !prefs(app).edit().putString(owner.key, id).commit()) {
            storage.destroyKey()
            error("Reminder owner changed")
        }
    }

    /** Only the choice of the person. A sign-out or a removed profile revokes without being one. */
    private fun declined(app: Context) = app.getSharedPreferences("local-reminders-off", Context.MODE_PRIVATE)

    fun choose(app: Context, owner: Owner, enabled: Boolean) {
        check(declined(app).edit().apply { if (enabled) remove(owner.key) else putBoolean(owner.key, true) }.commit())
        if (enabled) enable(app, owner) else revoke(app, owner.key)
    }

    /** On until the person turns it off: events kept only here would otherwise never ring, and nothing says so. */
    fun enableByDefault(app: Context, owner: Owner) {
        if (owner.installation(app) != null || declined(app).getBoolean(owner.key, false)) return
        val policy = SystemSyncPolicy(app)
        if (kept(policy, owner.row).isNotEmpty()) enable(app, owner)
    }

    /** The types whose Android copy is switched off, so only SilentSuite can ring for them. */
    fun kept(policy: SystemSyncPolicy, row: ExactAccountIdentity): List<Type> =
        types.filter { policy.reminderOwner(Account(row.name, row.type), row.creationId, it) != null }

    fun revoke(app: Context, key: String) {
        val id = prefs(app).getString(key, null) ?: return
        // Remove admission before cancelling OS work. Old broadcasts cannot address a new opt-in.
        prefs(app).edit().remove(key).commit()
        for (type in types) {
            failures.remove(group(id, type))
            val storage = ReminderStorage(app, id, type.name)
            val token = runCatching { storage.read()?.token }.getOrNull()
            runCatching { cancel(app, id, type, token) }
            storage.clear()
        }
        runCatching { ReminderStorage(app, id, Type.CALENDAR.name).destroyKey() }
    }

    fun disable(app: Context, owner: Owner) {
        // Block a claim already running on the writer before queueing cleanup behind it.
        if (!revoking.add(owner.key)) return
        scope.launch {
            try {
                revoke(app.applicationContext, owner.key)
            } finally {
                revoking.remove(owner.key)
            }
        }
    }

    fun exact(app: Context): Boolean = Build.VERSION.SDK_INT < 31 ||
        app.getSystemService(AlarmManager::class.java)?.canScheduleExactAlarms() == true

    fun permitted(app: Context): Boolean {
        if (testing?.denyNotifications == true) return false
        val nm = app.getSystemService(NotificationManager::class.java) ?: return false
        return (Build.VERSION.SDK_INT < 33 || app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED) && nm.areNotificationsEnabled() &&
            nm.getNotificationChannel(CHANNEL)?.let { it.importance != NotificationManager.IMPORTANCE_NONE } == true
    }

    /** A paused adapter leaves its lists behind. Even a single retained list owns the whole type. */
    fun revision(app: Context, owner: Owner, type: Type): Long? {
        if (!owner.active(app)) return null
        val row = owner.row
        val policy = SystemSyncPolicy(app)
        val account = Account(row.name, row.type)
        val state = policy.reminderOwner(account, row.creationId, type) ?: return null
        fun clear(uri: Uri, name: String, kind: String, permission: String): Boolean {
            if (testing?.denyProvider == true || app.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED)
                return state.webFromSetup
            return checkNotNull(app.contentResolver.query(uri, arrayOf("_id"), "$name=? AND $kind=?",
                arrayOf(row.name, row.type), null)).use { !it.moveToFirst() }
        }
        val empty = when (type) {
            Type.CALENDAR -> clear(Calendars.CONTENT_URI, Calendars.ACCOUNT_NAME, Calendars.ACCOUNT_TYPE,
                Manifest.permission.READ_CALENDAR)
            Type.TASKS -> TaskProvider.TASK_PROVIDERS.all { provider ->
                app.packageManager.resolveContentProvider(provider.authority, 0) == null ||
                    clear(TaskLists.getContentUri(provider.authority), TaskLists.ACCOUNT_NAME,
                        TaskLists.ACCOUNT_TYPE, provider.permissions.first())
            }
            Type.CONTACTS -> false
        }
        return state.revision.takeIf { empty && policy.reminderOwner(account, row.creationId, type) == state }
    }

    private fun wake(app: Context, token: String, backup: Boolean): PendingIntent {
        val intent = Intent(app, ReminderReceiver::class.java)
            .setData(Uri.parse("reminder://wake/$token/$backup"))
        return PendingIntent.getBroadcast(app, 0, intent, PendingIntent.FLAG_IMMUTABLE)
    }

    private fun disarm(app: Context, token: String) {
        testing?.let {
            it.alarm(token, null)
            return
        }
        val alarms = app.getSystemService(AlarmManager::class.java) ?: return
        alarms.cancel(wake(app, token, false))
        alarms.cancel(wake(app, token, true))
    }

    private fun group(id: String, type: Type) = "$id-${type.name}"

    private fun cancel(app: Context, id: String, type: Type, token: String?) {
        val manager = checkNotNull(app.getSystemService(NotificationManager::class.java))
        val tag = group(id, type)
        for (posted in manager.activeNotifications) {
            if (posted.tag?.startsWith("$tag/") == true) manager.cancel(posted.tag, posted.id)
        }
        if (token != null) disarm(app, token)
    }

    private fun arm(app: Context, token: String, at: Long) {
        testing?.let {
            it.alarm(token, at)
            return
        }
        val alarms = checkNotNull(app.getSystemService(AlarmManager::class.java))
        // Revocation kills the process and drops all exact alarms. Keep a distinct safety wake.
        alarms.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, wake(app, token, true))
        if (exact(app)) try {
            alarms.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at, wake(app, token, false))
        } catch (_: SecurityException) {
            // Access changed between the check and scheduling. The inexact wake remains.
        }
    }

    fun rebuild(context: Context, token: String? = null, finished: () -> Unit = {}) {
        val app = context.applicationContext
        scope.launch {
            try {
                if (token == null) retryQueued = false
                val installations = prefs(app).all
                if (installations.isEmpty()) return@launch
                val active = owners()?.associateBy { it.key }
                for ((key, value) in installations) {
                    val id = value as? String ?: continue
                    try {
                        val owner = checkNotNull(active)[key]
                        if (owner == null || !owner.active(app)) {
                            revoke(app, key)
                            continue
                        }
                        restore(app, owner, id, token)
                    } catch (_: Exception) {
                        types.forEach { retry(app, id, it) }
                    }
                }
            } catch (_: Exception) {
                // Inaccessible credential storage cannot authorize a notification.
            } finally {
                finished()
            }
        }
    }

    private fun restore(app: Context, owner: Owner, id: String, token: String?) {
        for (type in types) {
            val storage = ReminderStorage(app, id, type.name)
            try {
                val state = storage.read()
                if (token != null && token != state?.token) continue
                if (state != null) deliver(app, owner, id, type, state)
                failures.remove(group(id, type))
            } catch (_: ReminderStorage.Corrupt) {
                // Only an authenticated decryption failure or invalid file size is conclusive.
                cancel(app, id, type, null)
                storage.clear()
                failures.add(group(id, type))
            } catch (_: ReminderStorage.MissingKey) {
                // Both files depend on the missing key. Require fresh authorized publications.
                storage.createKey()
                for (affected in types) {
                    cancel(app, id, affected, null)
                    ReminderStorage(app, id, affected.name).clear()
                    failures.add(group(id, affected))
                }
                return
            } catch (_: Exception) {
                retry(app, id, type)
            }
        }
    }

    private fun deliver(app: Context, owner: Owner, id: String, type: Type, state: ReminderSchedule) {
        val storage = ReminderStorage(app, id, type.name)
        fun current() = owner.installation(app) == id && revision(app, owner, type) == state.modeRevision
        if (!current()) {
            cancel(app, id, type, state.token)
            storage.clear()
            return
        }
        if (!permitted(app)) {
            cancel(app, id, type, state.token)
            return
        }
        val (next, due) = state.claim(now(), ZoneId.systemDefault())
        // A failed arm must not consume this wake's due reminders.
        val first = next.entries.firstOrNull()
        if (first != null) arm(app, next.token, first.at) else disarm(app, next.token)
        if (next != state) storage.save(next)
        for (entry in due) {
            val notification = notification(app, id, type, entry)
            if (!permitted(app) || !current() || owner.key in revoking) return
            // Keep distinct slots separate even if their 32-bit notification IDs collide.
            val tag = "${group(id, type)}/${UUID.randomUUID()}"
            NotificationUtils.notify(app, tag, entry.id.hashCode(), notification)
        }
    }

    fun notification(app: Context, id: String, type: Type, entry: ReminderEntry): Notification {
        val launch = Intent(app, ReminderOpenActivity::class.java).setData(Uri.parse("reminder://open/$id/${type.name}/${entry.item}/${entry.at}"))
        val label = app.getString(if (type == Type.CALENDAR) R.string.settings_caldav else R.string.settings_taskdav)
        return NotificationUtils.newBuilder(app, CHANNEL)
            .setSmallIcon(R.drawable.ic_event_light)
            .setContentTitle(entry.title.ifBlank { label })
            .setContentText(label)
            .setGroup(group(id, type))
            .setVisibility(NotificationCompat.VISIBILITY_SECRET)
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(app, 0, launch, PendingIntent.FLAG_IMMUTABLE))
            .build()
    }

    fun replace(app: Context, owner: Owner, id: String, type: Type, revision: Long, item: String,
                entries: List<ReminderEntry>, limited: Boolean, valid: () -> Boolean) {
        val storage = ReminderStorage(app, id, type.name)
        val old = try {
            storage.read()
        } catch (failure: Exception) {
            retry(app, id, type)
            throw failure
        }
        val base = old?.takeIf { it.modeRevision == revision } ?: ReminderSchedule(revision)
        val next = base.replace(entries, item, now(), limited)
        check(owner.installation(app) == id && ReminderDelivery.revision(app, owner, type) == revision && valid())
        try {
            if (old == null) storage.createKey()
            storage.save(next)
            if (old != null) disarm(app, old.token)
            deliver(app, owner, id, type, next)
            failures.remove(group(id, type))
        } catch (failure: Exception) {
            retry(app, id, type)
            throw failure
        }
    }

    /** Where a tapped reminder leads: [item] is the digest the page published, and [at] tells which occurrence. */
    data class Destination(val id: String, val type: Type, val item: String?, val at: Long?)

    private var destination: Destination? = null
    fun takeDestination(id: String): Destination? = destination?.takeIf { it.id == id }?.also { destination = null }

    fun open(activity: Activity, to: Destination) {
        val (id, type) = to
        scope.launch {
            val app = activity.applicationContext
            val row = runCatching {
                val owner = owners()?.singleOrNull { it.installation(app) == id } ?: return@runCatching null
                val saved = ReminderStorage(app, id, type.name).read() ?: return@runCatching null
                if (revision(app, owner, type) != saved.modeRevision) return@runCatching null
                destination = to
                owner.row
            }.getOrNull()
            withContext(Dispatchers.Main) {
                // A reminder must open something even while this home cannot: recovery or the way in.
                if (row != null && !activity.isDestroyed && !WebHome.open(activity, row))
                    activity.startActivity(HomeActivity.newIntent(activity, row))
                activity.finish()
            }
        }
    }
}

class ReminderReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val pending = goAsync()
        ReminderDelivery.rebuild(context, intent.data?.pathSegments?.firstOrNull()) { pending.finish() }
    }
}

class ReminderOpenActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val parts = intent.data?.pathSegments
        val type = ReminderDelivery.types.firstOrNull { it.name == parts?.getOrNull(1) }
        // A notification of an earlier version names no item. It opens the page only.
        val item = parts?.getOrNull(2)?.takeIf { it.matches(Regex("[a-f0-9]{64}")) }
        if (parts == null || type == null) finish() else ReminderDelivery.open(this,
            ReminderDelivery.Destination(parts.first(), type, item, parts.getOrNull(3)?.toLongOrNull()))
    }
}
