/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.Context
import android.content.Intent
import android.net.Uri
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.FetchOptions
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.birthdays.BirthdayCalendar
import io.silentsuite.sync.birthdays.BirthdayCollections
import io.silentsuite.sync.dataexport.AndroidDataExporter
import io.silentsuite.sync.dataexport.AndroidExportKind
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import org.json.JSONArray
import org.json.JSONObject

/** A fresh native listing is required both to offer a transfer and to act on a selection. */
internal class WebTransfers(private val context: Context, private val row: ExactAccountIdentity, private val profile: String,
                            private val forImport: Boolean = false) {
    private val account = Account(row.name, row.type)
    private val cache = run {
        check(profileCurrent())
        EtebaseLocalCache.getInstance(context, account.name)
    }
    private val manager by lazy {
        EtebaseLocalCache.getEtebase(context, HttpClient.sharedClient, AccountSettings(context, account)).collectionManager
    }

    private enum class Domain(val collectionType: String) {
        CALENDAR(Constants.ETEBASE_TYPE_CALENDAR),
        CONTACTS(Constants.ETEBASE_TYPE_ADDRESS_BOOK),
        TASKS(Constants.ETEBASE_TYPE_TASKS);

        val wire get() = name.lowercase()
    }

    private data class Choice(val domain: Domain, val uid: String, val name: String, val writable: Boolean)

    private val ready = mutableSetOf<Domain>()
    private val choices = mutableListOf<Choice>()
    private val revision = cache.collectionWrites()

    init {
        check(current())
        val policy = checkNotNull(SystemSyncPolicy(context).read(account, row.creationId))
        val store = SyncStatusStore(context)
        val owner = store.identity(account, row.creationId)
        for (domain in Domain.entries) {
            val state = policy.types.getValue(SystemSyncPolicy.Type.valueOf(domain.name))
            if (!policy.readable || !state.manual || state.waiting) continue
            val status = store.status(owner, SyncStatusStore.Service.valueOf(domain.name))
            if (!complete(status)) continue
            var exportOnly = false
            val entries = runCatching {
                val candidates = synchronized(cache) { cache.collectionList(manager, type = domain.collectionType) }
                candidates.mapNotNull { item ->
                    val marker = if (domain == Domain.CALENDAR) BirthdayCalendar.markerState(item.col.content) else null
                    if (marker == BirthdayCalendar.MarkerState.RETIRED) return@mapNotNull null
                    val uid = item.col.uid
                    val synced = synchronized(cache) { !cache.collectionLoadStoken(uid).isNullOrBlank() }
                    if (!synced) {
                        // A service success may predate discovery. Prove emptiness again before publishing,
                        // outside the cache lock. This does not certify the destination for imports.
                        check(!forImport && current())
                        exportOnly = true
                        verifyEmpty(uid)
                    }
                    check(WebSettingsProtocol.transferUid.matches(uid))
                    val name = item.meta.name.orEmpty().take(96).dropLastWhile { it.isHighSurrogate() }
                    Choice(domain, uid, name,
                        marker == null && item.col.accessLevel != CollectionAccessLevel.ReadOnly)
                }
            }.getOrNull() ?: continue
            if (entries.isEmpty()) continue
            ready.add(domain)
            val available = if (exportOnly) entries.map { it.copy(writable = false) } else entries
            choices.addAll(available.sortedBy { it.uid })
        }
        check(current())
    }

    private fun verifyEmpty(uid: String) {
        val settings = AccountSettings(context, account)
        HttpClient.Builder(context, settings, interactiveCertificates = false, networkLogging = false).build().use { client ->
            val remote = EtebaseLocalCache.getEtebase(context, client.okHttpClient, settings).collectionManager
            val items = synchronized(cache) {
                check(current())
                remote.getItemManager(cache.collectionGet(remote, uid).col)
            }
            val page = items.list(FetchOptions().limit(1))
            check(page.isDone && page.data.isEmpty() && current())
            synchronized(cache) {
                check(cache.failedItems(uid).isEmpty() && cache.itemList(items, uid).isEmpty())
            }
        }
    }

    fun current() = cache.collectionWrites() == revision && profileCurrent()

    private fun profileCurrent() = WebHome.choice(context, row) == true &&
        WebCalendar.get().transferProfileCurrent(row, profile)

    fun page(offset: Int): JSONObject {
        val page = choices.drop(offset).take(6)
        return JSONObject().put("ready", JSONArray(ready.map { it.wire }))
            .put("more", choices.size - offset > page.size)
            .put("collections", JSONArray(page.map {
                JSONObject().put("type", it.domain.wire).put("uid", it.uid)
                    .put("name", it.name).put("writable", it.writable)
            }))
    }

    private fun choice(type: String, uid: String) =
        choices.single { it.domain.wire == type && it.uid == uid }

    fun targetName(type: String, uid: String) = choice(type, uid).name

    fun importTarget(type: String, uid: String): CollectionLifecycleIdentity {
        val item = choice(type, uid)
        check(item.writable && current())
        return CollectionLifecycleIdentity.existing(account, row.creationId, uid, item.domain.collectionType)
    }

    private fun kind(type: String): AndroidExportKind {
        if (type == "zip") {
            check(ready.size == Domain.entries.size)
            return AndroidExportKind.EVERYTHING
        }
        return AndroidExportKind.valueOf(ready.single { it.wire == type }.name)
    }

    fun exportIntent(type: String, uid: String?): Intent {
        val kind = kind(type)
        val item = uid?.let { choice(type, it) }
        val name = if (item == null) AndroidDataExporter.suggestedFileName(kind)
            else AndroidDataExporter.suggestedCollectionFileName(item.domain.collectionType, item.name)
        return Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
            .setType(kind.mimeType).putExtra(Intent.EXTRA_TITLE, name)
    }

    fun export(type: String, uid: String?, destination: Uri): Boolean {
        val kind = kind(type)
        fun eligible() = runCatching {
            current() && WebTransfers(context, row, profile).kind(type) == kind && current()
        }.getOrDefault(false)
        val committed = if (uid == null) {
            AndroidDataExporter.writeExport(context, account, row.creationId, kind, destination, ::eligible)
        } else {
            val item = choice(type, uid)
            val contents = synchronized(cache) {
                check(current())
                val collection = cache.collectionGet(manager, uid)
                check(collection.col.uid == uid && collection.collectionType == item.domain.collectionType && !collection.col.isDeleted)
                val items = cache.itemList(manager.getItemManager(collection.col), uid).map { it.content }
                if (item.domain == Domain.CALENDAR)
                    BirthdayCollections.presentedItems(BirthdayCalendar.markerState(collection.col.content), items) { it }
                else items
            }
            AndroidDataExporter.writeCollectionExport(context, account, row.creationId, item.domain.collectionType,
                contents, destination, ::eligible)
        }
        return AndroidDataExporter.finalizePublishedExport(committed,
            { AndroidDataExporter.clearExportDestination(context, destination) }, ::eligible)
    }

    companion object {
        const val EXTRA_PROFILE = "webTransferProfile"

        internal fun complete(status: SyncStatusStore.Status) =
            status.lastTerminalResult == SyncStatusStore.TerminalResult.SUCCESS && status.lastSuccessAt != null &&
                !status.structuralStorageFailure && !status.latestGenerationIncomplete && status.pendingChildren == 0 &&
                status.activeAttemptId == null && status.activeRequestId == null

        /** Called on the import worker after the picker, before touching provider data. */
        fun importGuard(context: Context, identity: CollectionLifecycleIdentity, profile: String?): () -> Boolean {
            if (profile == null) return { identity.validate(context) }
            val row = ExactAccountIdentity(identity.account.type, identity.account.name, identity.creationId)
            val transfers = WebTransfers(context, row, profile, forImport = true)
            val item = transfers.choices.single { it.uid == identity.collectionUid && it.domain.collectionType == identity.collectionType }
            check(item.writable)
            return {
                transfers.current() && SystemSyncPolicy(context).read(identity.account, identity.creationId)?.let {
                    it.readable && it.types.getValue(SystemSyncPolicy.Type.valueOf(item.domain.name)).manual
                } == true
            }
        }
    }
}
