/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.content.*
import android.content.ContentResolver.SYNC_OBSERVER_TYPE_ACTIVE
import android.content.ContentResolver.SYNC_OBSERVER_TYPE_SETTINGS
import android.os.IBinder
import android.provider.CalendarContract
import android.provider.ContactsContract
import androidx.annotation.VisibleForTesting
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.MutableLiveData
import androidx.lifecycle.ViewModel
import androidx.lifecycle.observe
import androidx.lifecycle.viewModelScope
import at.bitfire.ical4android.TaskProvider.Companion.TASK_PROVIDERS
import at.bitfire.vcard4android.ContactsStorageException
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.CollectionManager
import io.silentsuite.sync.*
import io.silentsuite.sync.Constants.ETEBASE_TYPE_ADDRESS_BOOK
import io.silentsuite.sync.Constants.ETEBASE_TYPE_CALENDAR
import io.silentsuite.sync.Constants.ETEBASE_TYPE_NOTES
import io.silentsuite.sync.Constants.ETEBASE_TYPE_TASKS
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.birthdays.BirthdayCollections
import io.silentsuite.sync.externalcaldav.ReplicaMembership
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.notes.NotesNetwork
import io.silentsuite.sync.notes.NotesNetworkPolicy
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.SyncSchedule
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SyncStops
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.account.*
import io.silentsuite.sync.utils.TaskProviderHandling
import java.util.logging.Level
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

internal fun dashboardStatusLabel(label: AccountDashboardLabel): Int = when (label) {
    AccountDashboardLabel.CHECKING -> R.string.dashboard_status_checking
    AccountDashboardLabel.SYNCING -> R.string.dashboard_status_syncing
    AccountDashboardLabel.SETTLING -> R.string.dashboard_status_settling
    AccountDashboardLabel.QUEUED -> R.string.dashboard_status_queued
    AccountDashboardLabel.REQUESTED -> R.string.dashboard_status_requested
    AccountDashboardLabel.NEVER_SYNCED -> R.string.dashboard_status_never_synced
    AccountDashboardLabel.MANUAL -> R.string.settings_sync_summary_manually
    AccountDashboardLabel.SYNCED -> R.string.dashboard_status_synced
    AccountDashboardLabel.INTERRUPTED -> R.string.dashboard_status_interrupted
    AccountDashboardLabel.NETWORK -> R.string.dashboard_status_network
    AccountDashboardLabel.AUTHENTICATION -> R.string.dashboard_status_authentication
    AccountDashboardLabel.CONFIGURATION -> R.string.dashboard_status_configuration
    AccountDashboardLabel.PROVIDER -> R.string.dashboard_status_provider
    AccountDashboardLabel.STORAGE -> R.string.dashboard_status_storage
    AccountDashboardLabel.PARENT_REFRESH -> R.string.dashboard_status_parent_refresh
    AccountDashboardLabel.CHILD_REMOVED -> R.string.dashboard_status_child_removed
    AccountDashboardLabel.UNKNOWN, AccountDashboardLabel.NEEDS_ATTENTION -> R.string.dashboard_status_unknown
    AccountDashboardLabel.MIXED_FAILURE -> R.string.dashboard_status_mixed
    AccountDashboardLabel.SYNC_PAUSED -> R.string.dashboard_status_paused
    AccountDashboardLabel.PERMISSION_NEEDED -> R.string.dashboard_status_permission_needed
    AccountDashboardLabel.TASK_APP_NEEDED -> R.string.dashboard_status_task_app_needed
    AccountDashboardLabel.SETUP_NEEDED -> R.string.dashboard_status_setup_needed
}

class AccountInfo {
    internal var loadFailed: Boolean = false
    internal var carddav: ServiceInfo? = null
    internal var caldav: ServiceInfo? = null
    internal var taskdav: ServiceInfo? = null
    /** Present only while the account has the experimental Notes opt-in turned on. */
    internal var notes: ServiceInfo? = null
    internal var notesEnabled: Boolean = false

    class ServiceInfo {
        internal var refreshing: Boolean = false
        internal var pending: Boolean = false
        internal var schedule = SyncSchedule.AUTOMATIC
        internal var status: SyncStatusStore.Status? = null

        internal var infos: List<CollectionListItemInfo>? = null

        /**
         * Notes only: what refuses an automatic Notes run on the network read at load, the same
         * rule as the Notes screen's line. Empty when nothing does or the network could not be read.
         */
        internal var networkBlockers: Set<NotesNetworkPolicy.Blocker> = emptySet()
    }
}

data class CollectionListItemInfo(val uid: String, val enumType: CollectionInfo.Type, val displayName: String, val description: String, val color: Int?, val isReadOnly: Boolean, val isAdmin: Boolean, val removed: Boolean = false, val itemCount: Int? = null)

/** One lifecycle and one exact-generation check for the web and Android status surfaces. */
class AccountInfoViewModel : ViewModel(), AccountUpdateService.RefreshingStatusListener, ServiceConnection, SyncStatusObserver,
    NotesSyncCoordinator.Listener {
    private val holder = MutableLiveData<AccountInfo>()
    private lateinit var context: Context
    private lateinit var account: Account
    private lateinit var accountCreationId: String
    private lateinit var statusIdentity: SyncStatusStore.MainIdentity
    private var davService: AccountUpdateService.InfoBinder? = null
    private var syncStatusListener: Any? = null
    /** Whether a binding is registered, connected or not. Only [onCleared] unbinds it. */
    private var serviceBound = false
    private var initializedIdentity: ExactAccountIdentity? = null
    private val dashboardTransitionDeduper = MeaningfulDashboardTransitionDeduper()
    private val latestLoad = LatestRequestWins<AccountInfo>()
    private var loadJob: Job? = null
    private var lifecycleDeadlineJob: Job? = null
    private val lifecycleWindows: SyncLifecycleWindows
        get() = lifecycleWindowsOverride ?: SyncLifecycleWindows()
    @Volatile private var cleared = false
    private var lastImmediateLifecycleDeadline: Long? = null

    fun shouldAnnounce(presentation: AccountDashboardPresentation) =
        dashboardTransitionDeduper.shouldAnnounce(presentation)

    fun initialize(context: Context, account: Account, creationId: String) {
        require(creationId.isNotBlank()) { "Account creation ID must be nonblank" }
        val identity = ExactAccountIdentity(account.type, account.name, creationId)
        if (initializedIdentity == identity)
            return
        check(initializedIdentity == null) { "AccountInfoViewModel cannot be reused for another exact account" }
        this.context = context.applicationContext
        this.account = account
        this.accountCreationId = creationId
        statusIdentity = SyncStatusStore(context).identity(account, creationId)
        initializedIdentity = identity

        syncStatusListener = ContentResolver.addStatusChangeListener(
            SYNC_OBSERVER_TYPE_ACTIVE or ContentResolver.SYNC_OBSERVER_TYPE_PENDING or SYNC_OBSERVER_TYPE_SETTINGS, this)
        // The in-app Notes job has no ContentResolver footprint; observe it directly.
        NotesSyncCoordinator.addListener(this)
        SyncStops.listeners.add(::loadAccount)

        // Bind through the application context, the owner unbindService uses in onCleared. The
        // binding lives as long as this model, across recreation. Binding through the Activity
        // would register it under that Activity, which AppCompat-wrapped activities never clean
        // up, so the unbind failed and every Activity that bound stayed reachable.
        val appContext = this.context
        appContext.bindService(Intent(appContext, AccountUpdateService::class.java), this, Context.BIND_AUTO_CREATE)
        // The registration exists even if the call returned false or the model is cleared before
        // the connection arrives, so it is always released in onCleared.
        serviceBound = true
    }

    @VisibleForTesting
    internal val serviceConnectedForTesting: Boolean
        get() = davService != null

    @Synchronized
    fun loadAccount() {
        if (cleared) return
        val request = latestLoad.begin()
        loadJob?.cancel()
        loadJob = viewModelScope.launch {
            var ordinaryFailure = false
            val info = try {
                withContext(Dispatchers.IO) {
                    if (exactGenerationStillCurrent()) doLoad() else null
                }
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                Logger.log.log(Level.SEVERE, "AccountInfoViewModel.loadAccount failed", e)
                ordinaryFailure = true
                null
            }
            // The IO loader validates after private reads. Validate on the publishing thread
            // too, so a replacement between completion and delivery cannot update this UI.
            if (info != null && !cleared && exactGenerationStillCurrent()) {
                latestLoad.publishIfLatest(request, info) {
                    holder.value = it
                    scheduleLifecycleDeadline(it)
                }
            } else if (ordinaryFailure && !cleared && exactGenerationStillCurrent() && holder.value == null) {
                // An initial ordinary failure is terminal evidence, not perpetual loading.
                // Refresh failures retain the last valid dashboard instead.
                latestLoad.publishIfLatest(request, AccountInfo().apply {
                    loadFailed = true
                }) { holder.value = it }
                // Cache/session failure must not discard an already scheduled no-event
                // interruption boundary. Read only status evidence, never private account data.
                scheduleLifecycleDeadlineFromStore()
            }
        }
    }

    override fun onCleared() {
        synchronized(this) {
            cleared = true
            // Cancellation alone is insufficient for blocking IO. Invalidate first so a
            // completion already returning to the main dispatcher cannot publish afterward.
            latestLoad.invalidate()
            loadJob?.cancel()
            loadJob = null
            lifecycleDeadlineJob?.cancel()
            lifecycleDeadlineJob = null
        }
        davService?.removeRefreshingStatusListener(this)
        if (serviceBound) {
            try {
                context.unbindService(this)
            } catch (e: IllegalArgumentException) {
                // Defensive only: bind and unbind use the same application context.
                Logger.log.fine("Account update service was already unbound")
            } finally {
                serviceBound = false
            }
        }

        if (syncStatusListener != null) {
            ContentResolver.removeStatusChangeListener(syncStatusListener)
            syncStatusListener = null
        }
        SyncStops.listeners.remove(::loadAccount)
        NotesSyncCoordinator.removeListener(this)
    }

    override fun onServiceConnected(name: ComponentName, service: IBinder) {
        davService = service as AccountUpdateService.InfoBinder
        davService!!.addRefreshingStatusListener(this, false)

        loadAccount()
    }

    override fun onServiceDisconnected(name: ComponentName) {
        // The binding stays registered and reconnects, so it still needs onCleared's unbind.
        davService = null
    }

    override fun onDavRefreshStatusChanged(id: Long, refreshing: Boolean) {
        loadAccount()
    }

    override fun onStatusChanged(which: Int) {
        loadAccount()
    }

    override fun onNotesSyncStateChanged(identity: ExactAccountIdentity) {
        if (identity == initializedIdentity) loadAccount()
    }

    // Listing cached items can be expensive. Only the requested Android-only page needs counts.
    @Volatile internal var countItemsFor: CollectionInfo.Type? = null

    private fun getCollections(etebaseLocalCache: EtebaseLocalCache, colMgr: CollectionManager, type: CollectionInfo.Type): List<CollectionListItemInfo> {
        val strType = when (type) {
            CollectionInfo.Type.ADDRESS_BOOK -> ETEBASE_TYPE_ADDRESS_BOOK
            CollectionInfo.Type.CALENDAR -> ETEBASE_TYPE_CALENDAR
            CollectionInfo.Type.TASKS -> ETEBASE_TYPE_TASKS
            CollectionInfo.Type.NOTES -> ETEBASE_TYPE_NOTES
        }

        // Display only: a collection another client wrote with metadata this client cannot
        // decode is left off the card instead of failing the whole dashboard load.
        synchronized(etebaseLocalCache) {
            val types = if (type == CollectionInfo.Type.CALENDAR)
                listOf(strType, io.silentsuite.sync.externalcaldav.ExternalCalDavWire.COLLECTION_TYPE) else listOf(strType)
            return types.flatMap { collectionType ->
                etebaseLocalCache.decodableCollectionList(colMgr, collectionType) { _, error ->
                    Logger.log.warning("Skipping a collection that could not be decoded: ${error.javaClass.name}")
                }
            }
                // A retired (turned-off) Birthdays calendar is not listed; it is kept, never shown.
                .filterNot { type == CollectionInfo.Type.CALENDAR && BirthdayCollections.isRetired(it.col) }
                .map {
                    val meta = it.meta
                    val accessLevel = it.col.accessLevel
                    val isReadOnly = accessLevel == CollectionAccessLevel.ReadOnly
                    val isAdmin = accessLevel == CollectionAccessLevel.Admin

                    val color = LocalCalendar.parseColorOrNull(meta.color)
                    // Notebooks created by other clients may carry no name; the row falls back to the uid.
                    val displayName = if (type == CollectionInfo.Type.NOTES ||
                        it.collectionType == io.silentsuite.sync.externalcaldav.ExternalCalDavWire.COLLECTION_TYPE)
                        meta.name.orEmpty() else requireNotNull(meta.name)
                    val count = if (type == countItemsFor) try {
                        etebaseLocalCache.cachedItemCount(colMgr, it.col)
                    } catch (e: Exception) {
                        if (e is kotlinx.coroutines.CancellationException) throw e
                        null // A missing or unreadable cache must not hide the collection.
                    } else null
                    CollectionListItemInfo(it.col.uid, type, displayName, meta.description
                            ?: "", color, isReadOnly, isAdmin, itemCount = count)
                }
        }
    }

    private fun exactGenerationStillCurrent() =
        io.silentsuite.sync.ui.setup.ExactAccountRouting.validate(
            account, accountCreationId, App.accountType, AccountManager.get(context)
        ) != null

    private fun doLoad(): AccountInfo? {
        // The Etebase account built on this client lives only for one load, so the client
        // (and the certificate service binding it holds) is closed when the load ends.
        var httpClient: HttpClient? = null
        try {
            return loadWith { HttpClient.Builder(context).build().also { httpClient = it } }
        } finally {
            httpClient?.close()
        }
    }

    private fun loadWith(newHttpClient: () -> HttpClient): AccountInfo? {
        // Status maintenance must not depend on cache/session loading or its test seam.
        // A no-event deadline can therefore expire durable evidence after an unrelated load fails.
        maintainLifecycle()
        SyncStatusStore(context).sweepReportHistory()
        accountLoaderOverride?.let { loader ->
            // Test loaders represent the complete private-load boundary and receive the
            // retained generation explicitly, never a name-keyed re-read.
            if (!exactGenerationStillCurrent()) return null
            return loader(context, account, accountCreationId)
                .takeIf { exactGenerationStillCurrent() }
        }
        val info = AccountInfo()
        val settings: AccountSettings
        val etebaseLocalCache: EtebaseLocalCache
        val colMgr: CollectionManager
        try {
            // Settings/cache/session are account-name keyed. A same-name replacement must
            // never be allowed to supply data to this retained generation.
            if (!exactGenerationStillCurrent()) return null
            settings = AccountSettings(context, account)
            if (!exactGenerationStillCurrent()) return null
            etebaseLocalCache = EtebaseLocalCache.getInstance(context, account.name)
            if (!exactGenerationStillCurrent()) return null
            val httpClient = newHttpClient().okHttpClient
            // Issue #119: getEtebase throws IllegalStateException when userData hasn't yet
            // propagated (first-login race) or when the persisted session is genuinely
            // missing. Previously this propagated to viewModelScope.launch and crashed the
            // app via the default uncaught-exception handler. Preserve any prior successful
            // dashboard model; an ordinary current-generation failure must not synthesize an
            // empty model over it.
            if (!exactGenerationStillCurrent()) return null
            val etebase = EtebaseLocalCache.getEtebase(context, httpClient, settings)
            colMgr = etebase.collectionManager
        } catch (e: InvalidAccountException) {
            throw AccountLoadFailure(e)
        } catch (e: Exception) {
            if (e is kotlinx.coroutines.CancellationException) throw e
            Logger.log.log(Level.SEVERE, "AccountInfoViewModel.doLoad failed", e)
            throw AccountLoadFailure(e)
        }

        // Revalidate immediately before status and collection reads from this session/cache.
        if (!exactGenerationStillCurrent()) return null
        val statusStore = SyncStatusStore(context)
        val schedules = SystemSyncPolicy(context).schedules(account, accountCreationId)
        info.carddav = AccountInfo.ServiceInfo().apply {
            schedule = schedules[SystemSyncPolicy.Type.CONTACTS] ?: SyncSchedule.MISSING
        }
        info.carddav!!.refreshing = ContentResolver.isSyncActive(account, App.addressBooksAuthority)
        info.carddav!!.pending = ContentResolver.isSyncPending(account, App.addressBooksAuthority)
        if (!exactGenerationStillCurrent()) return null
        info.carddav!!.infos = getCollections(etebaseLocalCache, colMgr, CollectionInfo.Type.ADDRESS_BOOK)

        val accountManager = AccountManager.get(context)
        for (addrBookAccount in accountManager.getAccountsByType(App.addressBookAccountType)) {
            val addressBook = LocalAddressBook(context, addrBookAccount, null)
            try {
                if (account == addressBook.mainAccount)
                    info.carddav!!.refreshing = info.carddav!!.refreshing or ContentResolver.isSyncActive(addrBookAccount, ContactsContract.AUTHORITY)
                if (account == addressBook.mainAccount)
                    info.carddav!!.pending = info.carddav!!.pending or ContentResolver.isSyncPending(addrBookAccount, ContactsContract.AUTHORITY)
            } catch (e: ContactsStorageException) {
            }

        }
        if (!exactGenerationStillCurrent()) return null
        info.carddav!!.status = lifecycleStatus(statusStore, SyncStatusStore.Service.CONTACTS,
            info.carddav!!.refreshing, info.carddav!!.pending)

        info.caldav = AccountInfo.ServiceInfo().apply {
            schedule = schedules[SystemSyncPolicy.Type.CALENDAR] ?: SyncSchedule.MISSING
        }
        info.caldav!!.refreshing = ContentResolver.isSyncActive(account, CalendarContract.AUTHORITY)
        info.caldav!!.pending = ContentResolver.isSyncPending(account, CalendarContract.AUTHORITY)
        if (!exactGenerationStillCurrent()) return null
        info.caldav!!.status = lifecycleStatus(statusStore, SyncStatusStore.Service.CALENDAR,
            info.caldav!!.refreshing, info.caldav!!.pending)
        if (!exactGenerationStillCurrent()) return null
        val calendars = getCollections(etebaseLocalCache, colMgr, CollectionInfo.Type.CALENDAR)
        val directory = etebaseLocalCache.replicaDirectory(requireNotNull(settings.uri?.toHttpUrlOrNull()).toString(), accountCreationId)
        val removed = ReplicaMembership(directory).use { links ->
            if (!etebaseLocalCache.writeIfCurrent(::exactGenerationStillCurrent) {
                    links.retireIfPermitted(context, account) { colMgr }
                }) return null
            links.removals().toSet()
        }
        info.caldav!!.infos = calendars.filter { it.uid !in removed } + removed.map { uid ->
            CollectionListItemInfo(uid, CollectionInfo.Type.CALENDAR, context.getString(R.string.linked_membership_removed),
                uid, null, true, false, removed = true)
        }

        info.taskdav = AccountInfo.ServiceInfo().apply {
            schedule = schedules[SystemSyncPolicy.Type.TASKS] ?: SyncSchedule.MISSING
        }
        info.taskdav!!.refreshing = TASK_PROVIDERS.any {
            ContentResolver.isSyncActive(account, it.authority)
        }
        info.taskdav!!.pending = taskSyncPending()
        if (!exactGenerationStillCurrent()) return null
        info.taskdav!!.status = lifecycleStatus(statusStore, SyncStatusStore.Service.TASKS,
            info.taskdav!!.refreshing, info.taskdav!!.pending)
        if (!exactGenerationStillCurrent()) return null
        info.taskdav!!.infos = getCollections(etebaseLocalCache, colMgr, CollectionInfo.Type.TASKS)

        // Notes is an in-app job: its active and pending facts come from the coordinator, and
        // the service only enters the dashboard while the account has it enabled.
        info.notesEnabled = AccountSettings.notesEnabled(accountManager, account)
        if (info.notesEnabled) {
            val notesIdentity = ExactAccountIdentity(account.type, account.name, accountCreationId)
            info.notes = AccountInfo.ServiceInfo()
            info.notes!!.refreshing = NotesSyncCoordinator.isActive(notesIdentity)
            info.notes!!.pending = NotesSyncCoordinator.isPending(notesIdentity)
            if (!exactGenerationStillCurrent()) return null
            info.notes!!.status = lifecycleStatus(statusStore, SyncStatusStore.Service.NOTES,
                info.notes!!.refreshing, info.notes!!.pending)
            if (!exactGenerationStillCurrent()) return null
            info.notes!!.infos = getCollections(etebaseLocalCache, colMgr, CollectionInfo.Type.NOTES)
            // The same verdict an automatic Notes run gets now. A reading that fails says nothing.
            info.notes!!.networkBlockers = try {
                NotesNetwork.verdict(context, accountManager, account, settings, explicit = false).blockers
            } catch (e: Exception) {
                if (e is kotlinx.coroutines.CancellationException) throw e
                emptySet()
            }
        }

        // This runs on Dispatchers.IO immediately after the final private read and before
        // the result can reach the publisher.
        return info.takeIf { exactGenerationStillCurrent() }
    }

    /** Cold-load lifecycle maintenance is explicit, IO-bound, and never a rendering effect. */
    private fun lifecycleStatus(store: SyncStatusStore, service: SyncStatusStore.Service, active: Boolean, pending: Boolean): SyncStatusStore.Status {
        val now = lifecycleNow()
        store.rebaseFutureLifecycle(statusIdentity, service, ::lifecycleNow)
        // Keep the observation's upper bound, but respect a rollback during rebase.
        store.expireStale(statusIdentity, service, { minOf(now, lifecycleNow()) }, active, pending, lifecycleWindows.interruptionAfterMillis)
        return store.status(statusIdentity, service)
    }

    // An inactive provider can retain Android's pending flag after a switch. Only the
    // selected provider receives new requests, but an old one may still be running.
    private fun taskSyncPending() = TaskProviderHandling.getWantedTaskSyncProvider(context)?.let {
        ContentResolver.isSyncPending(account, it.authority)
    } == true

    private fun maintainLifecycle() {
        if (!exactGenerationStillCurrent()) return
        val store = SyncStatusStore(context)
        val notesIdentity = ExactAccountIdentity(account.type, account.name, accountCreationId)
        var contactsActive = ContentResolver.isSyncActive(account, App.addressBooksAuthority)
        var contactsPending = ContentResolver.isSyncPending(account, App.addressBooksAuthority)
        AccountManager.get(context).getAccountsByType(App.addressBookAccountType).forEach { child ->
            try {
                if (LocalAddressBook(context, child, null).mainAccount == account) {
                    contactsActive = contactsActive || ContentResolver.isSyncActive(child, ContactsContract.AUTHORITY)
                    contactsPending = contactsPending || ContentResolver.isSyncPending(child, ContactsContract.AUTHORITY)
                }
            } catch (_: ContactsStorageException) {
                // A child that cannot be resolved supplies no authority evidence.
            }
        }
        val facts = listOf(
            SyncStatusStore.Service.CALENDAR to (ContentResolver.isSyncActive(account, CalendarContract.AUTHORITY) to
                ContentResolver.isSyncPending(account, CalendarContract.AUTHORITY)),
            SyncStatusStore.Service.CONTACTS to (contactsActive to contactsPending),
            SyncStatusStore.Service.TASKS to (TASK_PROVIDERS.any { ContentResolver.isSyncActive(account, it.authority) } to
                taskSyncPending()),
            SyncStatusStore.Service.NOTES to (NotesSyncCoordinator.isActive(notesIdentity) to
                NotesSyncCoordinator.isPending(notesIdentity)),
        )
        val now = lifecycleNow()
        facts.forEach { (service, fact) ->
            store.rebaseFutureLifecycle(statusIdentity, service, ::lifecycleNow)
            store.expireStale(statusIdentity, service, { minOf(now, lifecycleNow()) }, fact.first, fact.second, lifecycleWindows.interruptionAfterMillis)
        }
    }

    private fun scheduleLifecycleDeadline(info: AccountInfo) {
        lifecycleDeadlineJob?.cancel()
        val now = lifecycleNow()
        val deadline = listOf(info.caldav, info.carddav, info.taskdav, info.notes)
            .filterNotNull()
            .filter { service -> service.status?.let { !it.structuralStorageFailure } == true &&
                !service.refreshing && !service.pending }
            .mapNotNull { service -> service.status?.let { status ->
                (status.attemptStartedAt ?: status.requestedAt)
                    ?.let { saturatingAdd(it, lifecycleWindows.interruptionAfterMillis) }
            } }
            .minOrNull() ?: run {
                lastImmediateLifecycleDeadline = null
                return
            }
        if (deadline <= now) {
            runDueLifecycleMaintenance(deadline)
            return
        }
        lastImmediateLifecycleDeadline = null
        lifecycleDeadlineJob = viewModelScope.launch {
            delay(deadline - now)
            withContext(Dispatchers.IO) { maintainLifecycle() }
            loadAccount()
        }
    }

    private fun scheduleLifecycleDeadlineFromStore() {
        val now = lifecycleNow()
        val deadline = SyncStatusStore.Service.values()
            .map { SyncStatusStore(context).status(statusIdentity, it) }
            .filterNot { it.structuralStorageFailure }
            .mapNotNull { status -> (status.attemptStartedAt ?: status.requestedAt)
                ?.let { saturatingAdd(it, lifecycleWindows.interruptionAfterMillis) } }
            .minOrNull() ?: run {
                lastImmediateLifecycleDeadline = null
                return
            }
        if (deadline <= now) {
            runDueLifecycleMaintenance(deadline)
            return
        }
        lastImmediateLifecycleDeadline = null
        lifecycleDeadlineJob?.cancel()
        lifecycleDeadlineJob = viewModelScope.launch {
            delay(deadline - now)
            withContext(Dispatchers.IO) { maintainLifecycle() }
            loadAccount()
        }
    }

    /** One immediate pass handles a deadline crossed between load and dispatch without a loop. */
    private fun runDueLifecycleMaintenance(deadline: Long) {
        if (lastImmediateLifecycleDeadline == deadline) return
        lastImmediateLifecycleDeadline = deadline
        lifecycleDeadlineJob = viewModelScope.launch {
            withContext(Dispatchers.IO) { maintainLifecycle() }
            loadAccount()
        }
    }

    private fun saturatingAdd(value: Long, increment: Long): Long =
        if (value > Long.MAX_VALUE - increment) Long.MAX_VALUE else value + increment

    private fun lifecycleNow() = lifecycleNowOverride?.invoke() ?: System.currentTimeMillis()

    fun observe(owner: LifecycleOwner, observer: (AccountInfo) -> Unit) =
            holder.observe(owner, observer)

    val value: AccountInfo?
        get() = holder.value

    companion object {
    @VisibleForTesting
    @JvmField internal var billingStatusOverride: ((Context, Account, String) -> BillingManager.SubscriptionStatus)? = null
        /** Deterministic no-network instrumentation seam; production leaves this null. */
        @VisibleForTesting
        @JvmField internal var accountLoaderOverride:
            ((Context, Account, String) -> AccountInfo)? = null
        @VisibleForTesting
        @JvmField internal var lifecycleWindowsOverride: SyncLifecycleWindows? = null
        @VisibleForTesting
        @JvmField internal var lifecycleNowOverride: (() -> Long)? = null
    }

    private class AccountLoadFailure(cause: Throwable) : Exception(cause)
}
