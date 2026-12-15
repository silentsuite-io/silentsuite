/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.Manifest
import android.accounts.Account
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
import at.bitfire.ical4android.TaskProvider
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.utils.NotificationUtils
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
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

    // A recovered WebView profile can belong to a different creation ID. Bind to both.
    data class Owner(val row: ExactAccountIdentity, val profile: String) {
        val key = profile + "-" + checkNotNull(WebAppAccountBinding.profileName(row.type, row.name, row.creationId))
        fun active(app: Context) = key !in revoking && WebHome.choice(app, row) == true &&
            WebCalendar.get().reminderProfile(row)?.name == profile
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

    fun revoke(app: Context, key: String) {
        val id = prefs(app).getString(key, null) ?: return
        // Remove admission before cancelling OS work. Old broadcasts cannot address a new opt-in.
        prefs(app).edit().remove(key).commit()
        for (type in types) {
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
            if (app.checkSelfPermission(permission) != PackageManager.PERMISSION_GRANTED) return state.webFromSetup
            return runCatching {
                app.contentResolver.query(uri, arrayOf("_id"), "$name=? AND $kind=?",
                    arrayOf(row.name, row.type), null)?.use { !it.moveToFirst() } == true
            }.getOrDefault(false)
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
        val alarms = app.getSystemService(AlarmManager::class.java) ?: return
        alarms.cancel(wake(app, token, false))
        alarms.cancel(wake(app, token, true))
    }

    private fun cancel(app: Context, id: String, type: Type, token: String?) {
        app.getSystemService(NotificationManager::class.java)?.cancel(id, type.ordinal)
        if (token != null) disarm(app, token)
    }

    private fun arm(app: Context, token: String, at: Long) {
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
                val installations = prefs(app).all
                if (installations.isEmpty()) return@launch
                val active = owners()?.associateBy { it.key } ?: return@launch
                for ((key, value) in installations) {
                    val owner = active[key]
                    if (owner == null || !owner.active(app)) {
                        revoke(app, key)
                        continue
                    }
                    for (type in types) runCatching {
                        val installation = value as String
                        val storage = ReminderStorage(app, installation, type.name)
                        val state = storage.read() ?: return@runCatching
                        if (token == null || token == state.token) deliver(app, owner, installation, type, state)
                    }.onFailure { revoke(app, key) }
                }
            } catch (_: Exception) {
                // Inaccessible account or credential storage cannot authorize a notification.
            } finally {
                finished()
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
        val (next, due) = state.claim(System.currentTimeMillis(), ZoneId.systemDefault())
        if (next != state) storage.save(next)
        if (!current()) return
        val first = next.entries.firstOrNull()
        if (first != null) arm(app, next.token, first.at) else disarm(app, next.token)
        if (due.isEmpty()) return
        val notification = notification(app, id, type, due)
        if (permitted(app) && current() && owner.key !in revoking) NotificationUtils.notify(app, id, type.ordinal, notification)
    }

    fun notification(app: Context, id: String, type: Type, due: List<ReminderEntry>): Notification {
        val launch = Intent(app, ReminderOpenActivity::class.java).setData(Uri.parse("reminder://open/$id/${type.name}"))
        val label = app.getString(if (type == Type.CALENDAR) R.string.settings_caldav else R.string.settings_taskdav)
        val titles = due.map { it.title.ifBlank { label } }
        return NotificationUtils.newBuilder(app, CHANNEL)
            .setSmallIcon(R.drawable.ic_event_light)
            .setContentTitle(titles.first())
            .setContentText(label)
            .setStyle(androidx.core.app.NotificationCompat.BigTextStyle().bigText(titles.joinToString("\n")))
            .setVisibility(Notification.VISIBILITY_SECRET)
            .setAutoCancel(true)
            .setContentIntent(PendingIntent.getActivity(app, 0, launch, PendingIntent.FLAG_IMMUTABLE))
            .build()
    }

    fun replace(app: Context, owner: Owner, id: String, type: Type, revision: Long, item: String,
                entries: List<ReminderEntry>, limited: Boolean, valid: () -> Boolean) {
        val storage = ReminderStorage(app, id, type.name)
        val old = storage.read()
        val base = old?.takeIf { it.modeRevision == revision } ?: ReminderSchedule(revision)
        val next = base.replace(entries, item, System.currentTimeMillis(), limited)
        check(owner.installation(app) == id && ReminderDelivery.revision(app, owner, type) == revision && valid())
        storage.save(next)
        if (old != null) disarm(app, old.token)
        deliver(app, owner, id, type, next)
    }

    private var destination: Pair<String, Type>? = null
    fun takeDestination(id: String): String? = destination?.takeIf { it.first == id }?.let {
        destination = null
        it.second.name.lowercase()
    }

    fun open(activity: Activity, id: String, type: Type) {
        scope.launch {
            val app = activity.applicationContext
            val row = runCatching {
                val owner = owners()?.singleOrNull { it.installation(app) == id } ?: return@runCatching null
                val saved = ReminderStorage(app, id, type.name).read() ?: return@runCatching null
                if (revision(app, owner, type) != saved.modeRevision) return@runCatching null
                destination = id to type
                owner.row
            }.getOrNull()
            withContext(Dispatchers.Main) {
                if (row != null && !activity.isDestroyed) WebHome.open(activity, row)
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
        if (parts == null || type == null) finish() else ReminderDelivery.open(this, parts.first(), type)
    }
}
