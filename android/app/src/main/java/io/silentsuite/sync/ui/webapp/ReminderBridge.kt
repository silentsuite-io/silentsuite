/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.os.SystemClock
import androidx.lifecycle.lifecycleScope
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Operation
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.time.ZoneId
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

/** One bounded, document-owned transfer. Native chooses the account and checks every lease. */
internal class ReminderBridge(private val activity: WebAppActivity, private val profile: String) {
    private val app = activity.applicationContext
    private val settingsGeneration = AtomicLong()
    private val transferGeneration = AtomicLong()
    @Volatile private var batch: Batch? = null

    private class Batch(val id: String, val type: Type, val revision: Long, val item: String,
                        val count: Int, val limited: Boolean) {
        val lease = UUID.randomUUID().toString()
        val expires = SystemClock.elapsedRealtime() + 60_000
        val entries = mutableListOf<ReminderEntry>()
    }

    fun invalidate() {
        settingsGeneration.incrementAndGet()
        invalidateTransfer()
    }

    private fun invalidateTransfer() {
        transferGeneration.incrementAndGet()
        batch = null
    }

    private fun status(owner: ReminderDelivery.Owner): JSONObject {
        val id = owner.installation(app)
        val result = JSONObject().put("enabled", id != null).put("exact", runCatching { ReminderDelivery.exact(app) }.getOrDefault(false))
            .put("permitted", runCatching { ReminderDelivery.permitted(app) }.getOrDefault(false))
        var limited = false
        for (type in ReminderDelivery.types) {
            val revision = id?.let {
                runCatching { ReminderDelivery.revision(app, owner, type) }
                    .onFailure { ReminderDelivery.retry(app, id, type) }.getOrNull()
            }
            result.put(type.name.lowercase(), if (revision == null) "" else "$id:$revision")
            if (id != null && revision != null) {
                val state = runCatching { ReminderStorage(app, id, type.name).read() }
                    .onFailure { ReminderDelivery.retry(app, id, type) }.getOrNull()
                if (state?.modeRevision == revision && state.truncated) limited = true
            }
        }
        result.put("kept", JSONArray(runCatching { ReminderDelivery.kept(SystemSyncPolicy(app), owner.row) }
            .getOrDefault(emptyList()).map { it.name.lowercase() }))
        return result.put("limited", limited).put("retrying", id != null && ReminderDelivery.retrying(id))
    }

    fun run(row: ExactAccountIdentity, request: WebSettingsProtocol.Request, allowed: () -> Boolean,
            complete: (JSONObject?, WebSettingsProtocol.Error?) -> Unit) {
        val owner = ReminderDelivery.Owner(row, profile)
        // Focus refreshes settings and publishes schedules concurrently. A new lease
        // supersedes the prior transfer, never the settings read or opt-out.
        if (request.operation == Operation.setReminders) invalidate()
        if (request.operation == Operation.beginReminders) invalidateTransfer()
        val generation = when (request.operation) {
            Operation.readReminders, Operation.setReminders -> settingsGeneration
            else -> transferGeneration
        }
        val expected = generation.get()
        activity.lifecycleScope.launch {
            val result = runCatching {
                withContext(ReminderDelivery.writer) {
                    check(expected == generation.get())
                    when (request.operation) {
                        Operation.readReminders -> status(owner.also {
                            runCatching { ReminderDelivery.enableByDefault(app, it) }
                        }).apply {
                            if (request.args["takeRoute"] == true && getBoolean("enabled")) {
                                owner.installation(app)?.let(ReminderDelivery::takeDestination)?.let {
                                    put("destination", it.type.name.lowercase())
                                    if (it.item != null && it.at != null) put("item", it.item).put("at", it.at)
                                }
                            }
                        }
                        Operation.setReminders -> {
                            ReminderDelivery.choose(app, owner, request.enabled)
                            null
                        }
                        Operation.beginReminders -> {
                            val type = Type.valueOf(request.string("type").uppercase())
                            val id = checkNotNull(owner.installation(app))
                            val revision = checkNotNull(ReminderDelivery.revision(app, owner, type))
                            check(request.string("revision") == "$id:$revision" && expected == generation.get())
                            val next = Batch(id, type, revision, request.string("item"), request.integer("count").toInt(),
                                request.args["limited"] == true)
                            batch = next
                            val lease = next.lease
                            activity.lifecycleScope.launch(ReminderDelivery.writer) {
                                delay(60_000)
                                if (batch?.lease == lease) batch = null
                            }
                            JSONObject().put("lease", next.lease)
                        }
                        Operation.stageReminder, Operation.commitReminders -> {
                            val active = checkNotNull(batch)
                            fun valid() = expected == generation.get() && SystemClock.elapsedRealtime() < active.expires
                            check(valid() && active.lease == request.string("lease"))
                            if (request.operation == Operation.stageReminder) {
                                check(active.entries.size < active.count && request.integer("index") == active.entries.size.toLong())
                                val entry = ReminderEntry(request.string("item"), request.string("slot"), request.integer("at"),
                                    request.string("title"), request.string("wall"), request.integer("offset"))
                                val now = System.currentTimeMillis()
                                // An entry can age past grace in transit. claim() prunes it without losing the batch.
                                check(entry.at in (now - ReminderSchedule.GRACE - 60_000)..(now + ReminderSchedule.HORIZON))
                                check(entry.inZone(ZoneId.systemDefault()).at == entry.at)
                                active.entries.add(entry)
                            } else {
                                batch = null
                                check(active.entries.size == active.count)
                                ReminderDelivery.replace(app, owner, active.id, active.type, active.revision, active.item,
                                    active.entries, active.limited, ::valid)
                            }
                            null
                        }
                        else -> error("Unsupported reminder operation")
                    }
                }
            }
            if (!allowed()) return@launch
            if (result.isFailure || expected != generation.get()) complete(null, WebSettingsProtocol.Error.STALE)
            else {
                complete(result.getOrNull(), null)
                if (request.operation == Operation.setReminders && request.enabled) activity.requestReminderPermission()
            }
        }
    }
}
