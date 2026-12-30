/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.ContentResolver
import androidx.lifecycle.ViewModelProvider
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.notes.NotesNetworkPolicy
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.AccountInfo
import io.silentsuite.sync.ui.AccountInfoViewModel
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.account.AccountDashboardInput
import io.silentsuite.sync.ui.account.AccountDashboardLabel
import io.silentsuite.sync.ui.account.latestMeaningfulResult
import io.silentsuite.sync.ui.account.presentAccountDashboard
import io.silentsuite.sync.ui.account.reduceAccountDashboardState
import org.json.JSONArray
import org.json.JSONObject

/** Shares the overview's generation-checked loader, sync observers and request expiry deadlines. */
internal class WebSystemSync(private val activity: WebAppActivity, private val row: ExactAccountIdentity) {
    private val account = Account(row.name, row.type)
    private val model = ViewModelProvider(activity)[AccountInfoViewModel::class.java]
    private var revision = 0L

    init {
        model.initialize(activity, account, row.creationId)
        model.countItemsFor = null // A retained model still needs a fresh load for this document.
        model.observe(activity) {
            revision++
            activity.systemSyncChanged()
        }
    }

    fun refresh() = model.loadAccount()

    // The drawer can see status across types, never another page’s collection data.
    fun writeStatus(target: JSONObject, type: SystemSyncPolicy.Type, state: SystemSyncPolicy.Effective,
                    includeTime: Boolean, includeIssue: Boolean = false) {
        val info = model.value
        val service = when (type) {
            SystemSyncPolicy.Type.CALENDAR -> info?.caldav
            SystemSyncPolicy.Type.CONTACTS -> info?.carddav
            SystemSyncPolicy.Type.TASKS -> info?.taskdav
        }
        val status = systemDashboardState(service, state, ContentResolver.getMasterSyncAutomatically(), info?.loadFailed == true)
        target.put("label", presentAccountDashboard(status, null).label.name)
        if (includeTime) writeResults(target, service?.status, includeIssue)
    }

    fun notesStatus(): JSONObject {
        val info = model.value
        val notes = info?.notes
        val label = notesSyncLabel(notes, ContentResolver.getMasterSyncAutomatically(), info?.loadFailed == true)
        return JSONObject().apply {
            put("label", label.name)
            putOpt("held", notesNetworkHold(label, notes?.networkBlockers.orEmpty()))
            writeResults(this, notes?.status, includeIssue = true)
        }
    }

    private fun writeResults(target: JSONObject, status: SyncStatusStore.Status?, includeIssue: Boolean) {
        // An out-of-range clock must not invalidate the entire settings response.
        val times = 1L..8_640_000_000_000_000L
        target.put("lastSuccessAt", status?.lastSuccessAt?.takeIf { it in times } ?: JSONObject.NULL)
        if (!includeIssue) return
        val issue = status?.lastFailureAt?.takeIf { it in times } ?: return
        if (status.structuralStorageFailure) return
        // Event order survives a device clock change. Never derive recovery by comparing timestamps.
        val latest = latestMeaningfulResult(listOf(status)) ?: return
        target.put("lastIssue", JSONObject().put("at", issue).put("recovered", latest.success)
            .put("reason", (status.lastFailureCategory ?: SyncStatusStore.FailureCategory.UNKNOWN).name))
    }

    fun snapshot(request: WebSettingsProtocol.Request): JSONObject {
        val type = SystemSyncPolicy.Type.valueOf(request.string("type").uppercase())
        val policy = checkNotNull(SystemSyncPolicy(activity).read(account, row.creationId))
        val state = policy.types.getValue(type)
        check(policy.readable && state.mode == SystemSyncPolicy.Mode.ANDROID_ONLY)
        val collectionType = when (type) {
            SystemSyncPolicy.Type.CALENDAR -> CollectionInfo.Type.CALENDAR
            SystemSyncPolicy.Type.CONTACTS -> CollectionInfo.Type.ADDRESS_BOOK
            SystemSyncPolicy.Type.TASKS -> CollectionInfo.Type.TASKS
        }
        if (model.countItemsFor != collectionType) {
            model.countItemsFor = collectionType
            refresh()
        }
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
        // Even four fully JSON-escaped names (6 bytes per UTF-16 unit) and their ids fit the 8 KiB envelope.
        collections?.asSequence()?.drop(offset)?.take(4)?.forEach { item ->
            val name = item.displayName
            val preview = if (name.length <= 240) name else name.take(239).dropLastWhile { it.isHighSurrogate() } + "…"
            items.put(JSONObject().put("name", preview).put("readOnly", item.isReadOnly).put("removed", item.removed)
                .putOpt("uid", item.uid.takeIf(WebSettingsProtocol.transferUid::matches))
                .putOpt("color", item.color?.let { "#%06X".format(java.util.Locale.ROOT, it and 0xFFFFFF) })
                .putOpt("itemCount", item.itemCount))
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

// The overview shows queued Notes jobs even when the previous run succeeded. An empty
// notebook list is valid, and Notes does not need a system provider or runtime permission.
internal fun notesSyncLabel(notes: AccountInfo.ServiceInfo?, master: Boolean, loadFailed: Boolean): AccountDashboardLabel {
    val state = reduceAccountDashboardState(AccountDashboardInput(
        loaded = notes != null, running = notes?.refreshing == true, pending = notes?.pending == true,
        setupComplete = true, masterSyncEnabled = master, permissionReady = true, providerReady = true,
        collectionsAvailable = true, status = notes?.status, loadFailed = loadFailed,
    ))
    return presentAccountDashboard(state, null).label
}

internal fun notesNetworkHold(label: AccountDashboardLabel, blockers: Set<NotesNetworkPolicy.Blocker>): String? {
    if (blockers.isEmpty() || label !in setOf(AccountDashboardLabel.SYNCED, AccountDashboardLabel.MANUAL,
            AccountDashboardLabel.NEVER_SYNCED)) return null
    return if (NotesNetworkPolicy.Blocker.ACCOUNT_NETWORK_NAME in blockers) "savedWifi" else "wifi"
}
