/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.ContentResolver
import androidx.lifecycle.ViewModelProvider
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.AccountActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.account.presentAccountDashboard
import org.json.JSONArray
import org.json.JSONObject

/** Shares the overview's generation-checked loader, sync observers and request expiry deadlines. */
internal class WebSystemSync(private val activity: WebAppActivity, private val row: ExactAccountIdentity) {
    private val account = Account(row.name, row.type)
    private val model = ViewModelProvider(activity)[AccountActivity.AccountInfoViewModel::class.java]
    private var revision = 0L

    init {
        model.initialize(activity, account, row.creationId)
        model.observe(activity) {
            revision++
            activity.systemSyncChanged()
        }
        refresh()
    }

    fun refresh() = model.loadAccount()

    fun snapshot(request: WebSettingsProtocol.Request): JSONObject {
        val type = SystemSyncPolicy.Type.valueOf(request.string("type").uppercase())
        val policy = checkNotNull(SystemSyncPolicy(activity).read(account, row.creationId))
        val state = policy.types.getValue(type)
        check(policy.readable && state.mode == SystemSyncPolicy.Mode.ANDROID_ONLY)
        val info = model.value
        val service = when (type) {
            SystemSyncPolicy.Type.CALENDAR -> info?.caldav
            SystemSyncPolicy.Type.CONTACTS -> info?.carddav
            SystemSyncPolicy.Type.TASKS -> info?.taskdav
        }
        val master = ContentResolver.getMasterSyncAutomatically()
        val collections = service?.infos
        val status = systemDashboardState(service, state, master, info?.loadFailed == true)
        // Never join pages from different dashboard loads. A refresh restarts at the first page.
        val offset = if (request.integer("revision") == revision) request.integer("offset").toInt() else 0
        val items = JSONArray()
        // Even four fully JSON-escaped names (6 bytes per UTF-16 unit) fit the 8 KiB envelope.
        collections?.asSequence()?.drop(offset)?.take(4)?.forEach { item ->
            val name = item.displayName
            val preview = if (name.length <= 240) name else name.take(239).dropLastWhile { it.isHighSurrogate() } + "…"
            items.put(JSONObject().put("name", preview).put("readOnly", item.isReadOnly).put("removed", item.removed))
        }
        return JSONObject()
            .put("type", request.string("type"))
            .put("label", presentAccountDashboard(status, null).label.name)
            .put("lastSuccessAt", service?.status?.lastSuccessAt ?: JSONObject.NULL)
            .put("interval", policy.interval)
            .put("automatic", state.automatic)
            .put("master", master)
            .put("canSync", state.manual)
            .put("provider", state.providerAvailable)
            .put("permissionRequired", state.providerAvailable && !state.permissionGranted)
            .put("collections", items)
            .put("total", collections?.size ?: JSONObject.NULL)
            .put("offset", offset)
            .put("revision", revision)
    }
}
