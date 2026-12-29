/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.Context
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.wake.CalendarWake
import io.silentsuite.sync.wake.CalendarWakeHttp
import io.silentsuite.sync.wake.CalendarWakeJob
import io.silentsuite.sync.wake.WakeDiscovery
import io.silentsuite.sync.wake.WakePhase
import io.silentsuite.sync.wake.WakeStatus
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** "Faster calendar updates" for one self-hosted account. The saved record decides what the page shows. */
internal class WebCalendarWake(context: Context, private val row: ExactAccountIdentity) {
    private val app = context.applicationContext
    private val account = Account(row.name, row.type)

    /** [origin] is set only when the server supports it. Otherwise [refusal] says why it cannot be turned on. */
    class Answer(val origin: String?, val refusal: String?)

    suspend fun snapshot(refusal: String? = null): JSONObject = withContext(Dispatchers.IO) {
        // Look for an answer the phone may have missed.
        if (CalendarWake.store(app).get(row.creationId)?.phase == WakePhase.ENROLLING) CalendarWakeJob.schedule(app)
        val view = CalendarWake.view(app, account, row.creationId)
        JSONObject().put("visible", view.visible).apply {
            if (!view.visible) return@apply
            put("on", view.on)
            put("enabled", view.enabled)
            put("status", if (view.on || refusal == null) wire(view.status) else refusal)
            if (view.status == WakeStatus.WRONG_PUSH_SERVER) put("server", host(view.origin).take(MAX_SERVER))
        }
    }

    suspend fun discover(): Answer = withContext(Dispatchers.IO) {
        if (!CalendarWake.pushAppInstalled(app)) return@withContext Answer(null, wire(WakeStatus.INSTALL_PUSH_APP))
        when (val found = runCatching { CalendarWakeHttp.open(app, account, row.creationId) { it.discover() } }.getOrNull()) {
            is WakeDiscovery.Supported -> Answer(found.origin, null)
            WakeDiscovery.Unavailable -> Answer(null, wire(WakeStatus.NOT_AVAILABLE))
            WakeDiscovery.Failed, null -> Answer(null, "offline")
        }
    }

    suspend fun turnOn(origin: String): JSONObject {
        val saved = withContext(Dispatchers.IO) { CalendarWake.turnOn(app, account, row.creationId, origin) }
        return snapshot(if (saved) null else wire(WakeStatus.NOT_SAVED))
    }

    /** One small local write on the calling thread, so leaving the page cannot lose it. */
    fun turnOff() { CalendarWake.turnOff(app, row.creationId) }

    companion object {
        private const val MAX_SERVER = 253
        fun host(origin: String) = origin.removePrefix("https://")

        internal fun wire(status: WakeStatus) = when (status) {
            WakeStatus.OFF -> "off"
            WakeStatus.NOT_SAVED -> "notSaved"
            WakeStatus.SETTING_UP -> "settingUp"
            WakeStatus.ON -> "on"
            WakeStatus.PAUSED -> "paused"
            WakeStatus.INSTALL_PUSH_APP -> "installPushApp"
            WakeStatus.WRONG_PUSH_SERVER -> "wrongPushServer"
            WakeStatus.NO_ANSWER -> "noAnswer"
            WakeStatus.UNREACHABLE -> "unreachable"
            WakeStatus.NOT_AVAILABLE -> "notAvailable"
        }
    }
}
