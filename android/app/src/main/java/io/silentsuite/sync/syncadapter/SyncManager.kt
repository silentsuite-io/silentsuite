/*
* Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
* All rights reserved. This program and the accompanying materials
* are made available under the terms of the GNU Public License v3.0
* which accompanies this distribution, and is available at
* http://www.gnu.org/licenses/gpl.html
*/
package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.content.SyncResult
import android.os.Bundle
import at.bitfire.ical4android.CalendarStorageException
import at.bitfire.ical4android.InvalidCalendarException
import at.bitfire.vcard4android.ContactsStorageException
import com.etebase.client.*
import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.HttpException
import com.etebase.client.exceptions.TemporaryServerErrorException
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.*
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.*
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.R
import io.silentsuite.sync.SavedSignIn
import io.silentsuite.sync.resource.*
import io.silentsuite.sync.ui.AppRoutes
import io.silentsuite.sync.ui.DebugInfoActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.LoginFailureMessagePolicy
import io.silentsuite.sync.ui.settings.AppPreferences
import java.io.Closeable
import java.io.FileNotFoundException
import java.io.IOException
import java.util.*
import java.util.logging.Level
import javax.net.ssl.SSLHandshakeException

internal enum class DirectProviderAggregate { NONE, SUCCESS, FAILURE, CANCELLED }

/** Failure evidence dominates a later cancellation; cancellation dominates only evidence-free work. */
internal fun aggregateDirectProviderOutcome(
    current: DirectProviderAggregate,
    next: SyncManager.ProviderOutcome,
): DirectProviderAggregate = when {
    current == DirectProviderAggregate.FAILURE -> DirectProviderAggregate.FAILURE
    next == SyncManager.ProviderOutcome.FAILURE -> DirectProviderAggregate.FAILURE
    next == SyncManager.ProviderOutcome.CANCELLED -> DirectProviderAggregate.CANCELLED
    current == DirectProviderAggregate.CANCELLED -> DirectProviderAggregate.CANCELLED
    next == SyncManager.ProviderOutcome.SUCCESS -> DirectProviderAggregate.SUCCESS
    else -> current
}

/**
 * [sync] builds its [SyncManager] as well as running it. Android can stop the sync during either, and an exception
 * here would skip the caller's aggregate and lose a failure that an earlier provider already reported.
 */
internal fun cancelledIfInterrupted(
    onInterrupted: () -> Unit,
    sync: () -> SyncManager.ProviderOutcome,
): SyncManager.ProviderOutcome = try {
    sync()
} catch (_: InterruptedException) {
    SystemSyncPolicy.markInterrupted()
    onInterrupted()
    SyncManager.ProviderOutcome.CANCELLED
}

internal class UploadRun {
    private data class Accepted(val etag: String, val isPending: () -> Boolean)
    private val accepted = HashMap<String, Accepted>()
    val deferred = HashSet<String>()

    fun record(uid: String, etag: String, upload: UploadSnapshot) {
        accepted[uid] = Accepted(etag, upload.isPending)
        if (!upload.acknowledge(etag)) deferred += uid
    }

    fun keepPending(uid: String, etag: String): Boolean =
        accepted[uid]?.takeIf { it.etag == etag }?.isPending?.invoke() == true
}

/** Busy time can only be reported for a complete calendar upload within the server limit. */
internal class CalendarUploadReport<T>(type: CollectionInfo.Type) {
    private var changes = if (type == CollectionInfo.Type.CALENDAR) ArrayList<T>() else null

    fun record(change: () -> T) {
        val batch = changes ?: return
        if (batch.size == SchedulingBusyAdd.MAX_CHANGED)
            changes = null
        else
            batch.add(change())
    }

    fun complete(): List<T> = changes.orEmpty()
}

/**
 * Test seam: uploads or discards the local changes and lists the server's in place of
 * [SyncManager.performSync]'s own loops and of [NewSync], and returns how many items still need a retry. The app
 * never sets it.
 */
@Volatile internal var remoteSyncOverride: ((SyncManager<*>.RemoteSync) -> Int)? = null

abstract class SyncManager<T: LocalResource<*>>
constructor(protected val context: Context, protected val account: Account, protected val settings: AccountSettings, protected val extras: Bundle, protected val authority: String, protected val syncResult: SyncResult, journalUid: String, protected val serviceType: CollectionInfo.Type, protected val mainAccountName: String): Closeable {

    // The session this sync authenticates with; a later 401 counts only while the row still holds it.
    private val sessionUsed: String? = SavedSignIn.peek(AccountManager.get(context), account, AccountSettings.KEY_ETEBASE_SESSION)
    protected val accountCreationId = AccountManager.get(context)
        .getUserData(account, AccountSettings.KEY_CREATION_ID)
        ?.takeIf { it.isNotBlank() }

    protected val notificationManager: SyncNotification
    protected var localCollection: LocalCollection<T>? = null

    protected var httpClient: HttpClient

    protected val etebaseLocalCache: EtebaseLocalCache
    /** The session token the Etebase SDK sends, for owner API calls after an upload ([afterUpload]). */
    internal val sessionToken = SessionTokenCapture()
    protected val etebase: com.etebase.client.Account
    protected val colMgr: CollectionManager
    protected val itemMgr: ItemManager
    protected val cachedCollection: CachedCollection

    // Sync counters
    private var syncItemsTotal = 0
    private var syncItemsDeleted = 0
    private var syncItemsChanged = 0

    private var numDiscarded = 0

    /** This run fills an empty copy on the phone. What it adds is not a change to report. */
    private var firstDownload = false

    /**
     * remote CTag. We update it when we fetch/push and save when everything works.
     */
    private var remoteCTag: String? = null

    // Block uploads of skipped rows until their remote revisions have been applied.
    private var blocked = emptySet<String>()
    private val unresolved = mutableSetOf<String>()
    protected val retryingItems get() = blocked.isNotEmpty()
    protected fun retrying(item: Item) = item.uid in blocked
    private var retryOnly = false
        private set

    private var localDeleted: List<T> = emptyList()
    private lateinit var conditional: ConditionalUploads
    private var uploads = UploadRun()
    private val replayUploads = HashMap<String, String>()
    private lateinit var uploaded: CalendarUploadReport<Pair<Item, UploadedChange>>

    private class PushItem(
        val item: Item,
        val upload: UploadSnapshot?,
        val base: UploadBase,
        val delete: (() -> Unit)? = null,
    )
    protected var localDirty: List<T> = LinkedList()

    protected abstract val syncErrorTitle: String

    protected abstract val syncSuccessfullyTitle: String

    init {
        // create HttpClient with given logger
        httpClient = HttpClient.Builder(context, settings).setForeground(false).build()

        etebaseLocalCache = EtebaseLocalCache.getInstance(context, mainAccountName)
        etebase = EtebaseLocalCache.getEtebase(context,
            httpClient.okHttpClient.newBuilder().addInterceptor(sessionToken).build(), settings)
        colMgr = etebase.collectionManager
        synchronized(etebaseLocalCache) {
            cachedCollection = etebaseLocalCache.collectionGet(colMgr, journalUid)!!
        }
        itemMgr = colMgr.getItemManager(cachedCollection.col)

        // dismiss previous error notifications
        notificationManager = SyncNotification(context, journalUid, notificationId(), mainAccountName)
        notificationManager.cancel()
    }

    protected abstract fun notificationId(): Int

    override fun close() {
        httpClient.close()
    }

    enum class ProviderOutcome { SUCCESS, SKIPPED, FAILURE, CANCELLED }

    protected open val uploadGeneration: String? get() = accountCreationId

    protected open fun uploadDestinationCurrent() = true

    fun performSync(): ProviderOutcome {
        val owner = SyncRunGuard(context, account, accountCreationId, ::uploadDestinationCurrent)
        conditional = ConditionalUploads(etebaseLocalCache, itemMgr, cachedCollection.col.uid, uploadGeneration, owner) {
            localCollection!!.findByFilename(it)
        }
        uploads = UploadRun()
        replayUploads.clear()
        uploaded = CalendarUploadReport(serviceType)
        syncItemsTotal = 0
        syncItemsDeleted = 0
        syncItemsChanged = 0

        var syncPhase = R.string.sync_phase_prepare
        try {
            SystemSyncPolicy.checkRun()
            Logger.log.info("Sync phase: " + context.resources.getResourceEntryName(syncPhase))
            specializedSync()?.let { return it }
            if (!prepare()) {
                Logger.log.info("No reason to synchronize, aborting")
                return ProviderOutcome.SKIPPED
            }

            SystemSyncPolicy.checkRun()
            if (Thread.interrupted())
                throw InterruptedException()
            syncPhase = R.string.sync_phase_prepare_fetch
            Logger.log.info("Sync phase: " + context.resources.getResourceEntryName(syncPhase))
            prepareFetch()

            var itemList: ItemListResponse?
            // Read before any upload, so a destination that cannot say whether it is complete fails here.
            val sharedToken = synchronized(etebaseLocalCache) {
                etebaseLocalCache.collectionLoadStoken(cachedCollection.col.uid)
            }
            blocked = synchronized(etebaseLocalCache) { etebaseLocalCache.failedItems(cachedCollection.col.uid) }
            unresolved.clear()
            unresolved.addAll(blocked)
            val becameReadOnly = keepsReadOnlyEdits() &&
                synchronized(etebaseLocalCache) { etebaseLocalCache.becameReadOnly(cachedCollection.col.uid) }
            if (!discardsLocalChanges() || becameReadOnly) {
                conditional.recover({ localCollection!!.findDeleted() }) { item ->
                    synchronized(etebaseLocalCache) { cacheUpload(item) }
                    uploaded.record {
                        item to UploadedChange(item.uid, if (item.isDeleted) null else item.contentString, UploadBase.Unknown)
                    }
                }
                uploaded.complete().takeIf { it.isNotEmpty() }?.let { afterUpload(it) }
                uploaded = CalendarUploadReport(serviceType)
                resolveConflicts()
            }
            if (becameReadOnly) {
                keepUnsentEdits()
                blocked = synchronized(etebaseLocalCache) { etebaseLocalCache.failedItems(cachedCollection.col.uid) }
                unresolved.addAll(blocked)
            }
            val rebuild = replayFromStart(sharedToken) || conditional.needsReplay
            firstDownload = sharedToken == null || rebuild
            retryOnly = retryingItems && !rebuild
            replaying = rebuild || retryingItems
            val retry = remoteSyncOverride?.invoke(RemoteSync(sharedToken, rebuild))
                ?: NewSync.run(context, account, serviceType, cachedCollection.col.uid) { RemoteSync(sharedToken, rebuild) }
            if (retry != null) return if (retry > 0) failUnresolved(retry) else finished()
            var stoken = if (replaying) null else sharedToken
            // Push local changes
            var chunkPushItems: List<PushItem>
            do {
                SystemSyncPolicy.checkRun()
                if (Thread.interrupted())
                    throw InterruptedException()
                syncPhase = R.string.sync_phase_prepare_local
                Logger.log.info("Sync phase: " + context.resources.getResourceEntryName(syncPhase))
                prepareLocal()

                /* Create push items out of local changes. */
                SystemSyncPolicy.checkRun()
                if (Thread.interrupted())
                    throw InterruptedException()
                syncPhase = R.string.sync_phase_create_local_entries
                Logger.log.info("Sync phase: " + context.resources.getResourceEntryName(syncPhase))
                chunkPushItems = createPushItems()

                SystemSyncPolicy.checkRun()
                if (Thread.interrupted())
                    throw InterruptedException()
                syncPhase = R.string.sync_phase_push_entries
                Logger.log.info("Sync phase: " + context.resources.getResourceEntryName(syncPhase))
                pushItems(chunkPushItems)
            } while (chunkPushItems.size == MAX_PUSH)
            uploaded.complete().takeIf { it.isNotEmpty() }?.let { afterUpload(it) }

            val paging = PagedListingGuard("item", stoken, PagedListingGuard.MAX_ITEM_PAGES)
            do {
                SystemSyncPolicy.checkRun()
                if (Thread.interrupted())
                    throw InterruptedException()
                syncPhase = R.string.sync_phase_fetch_entries
                Logger.log.info("Sync phase: " + context.resources.getResourceEntryName(syncPhase))
                itemList = fetchItems(stoken)
                if (itemList == null) {
                    break
                }

                SystemSyncPolicy.checkRun()
                if (Thread.interrupted())
                    throw InterruptedException()
                syncPhase = R.string.sync_phase_apply_remote_entries
                Logger.log.info("Sync phase: " + context.resources.getResourceEntryName(syncPhase))
                applyRemoteItems(itemList)

                SystemSyncPolicy.checkRun()
                stoken = itemList.stoken
                if (stoken != null && conditional.held.isEmpty() && unresolved.isEmpty() && !retryingItems) {
                    synchronized(etebaseLocalCache) {
                        etebaseLocalCache.collectionSaveStoken(cachedCollection.col.uid, stoken)
                    }
                }
                paging.pageApplied(stoken, itemList.isDone)
            } while (!itemList!!.isDone)

            /* Cleanup and finalize changes */
            SystemSyncPolicy.checkRun()
            if (Thread.interrupted())
                throw InterruptedException()
            syncPhase = R.string.sync_phase_post_processing
            Logger.log.info("Sync phase: " + context.resources.getResourceEntryName(syncPhase))
            if (unresolved.isNotEmpty()) {
                synchronized(etebaseLocalCache) {
                    for (uid in blocked - unresolved) etebaseLocalCache.markFailed(cachedCollection.col.uid, uid, false)
                }
                return failUnresolved(unresolved.size)
            }
            postProcess()
            conditional.requireResolved()
            SystemSyncPolicy.checkRun()
            if (Thread.interrupted())
                throw InterruptedException()
            completeAppliedListing(itemList?.isDone, stoken, ::onListingCompleted)
            // Keep the replay obligation through membership reconciliation and destination certification.
            if (retryingItems && itemList?.isDone == true) synchronized(etebaseLocalCache) {
                if (stoken != null) etebaseLocalCache.collectionSaveStoken(cachedCollection.col.uid, stoken)
                for (uid in blocked) etebaseLocalCache.markFailed(cachedCollection.col.uid, uid, false)
            }

            return finished()
        } catch (e: SSLHandshakeException) {
            syncResult.stats.numIoExceptions++

            // The adapter posts one client certificate notification for the whole attempt.
            val alerts = ClientCertificateAlerts.current()
            alerts?.record(LoginFailureMessagePolicy.clientCertificateAlert(e))
            if (alerts?.current == null) {
                notificationManager.setThrowable(e, authority)
                notificationManager.setAccount(account, accountCreationId)
                notificationManager.notify(syncErrorTitle, context.getString(syncPhase))
            }
            return ProviderOutcome.FAILURE
        } catch (e: FileNotFoundException) {
            notificationManager.setThrowable(e, authority)
            notificationManager.setAccount(account, accountCreationId)
            notificationManager.notify(syncErrorTitle, context.getString(syncPhase))
            return ProviderOutcome.FAILURE
        } catch (_: PendingConflict) {
            // Android retries soft errors. Count the skipped rows separately so
            // the dashboard does not mistake a local hold for a network outage.
            syncResult.stats.numSkippedEntries += conditional.held.size.coerceAtLeast(1).toLong()
            syncResult.stats.numIoExceptions++
            // SyncResult takes seconds since the epoch, not a duration.
            syncResult.deferRetry()
            return ProviderOutcome.FAILURE
        } catch (e: IOException) {
            Logger.log.log(Level.WARNING, "I/O exception during sync, trying again later", e)
            syncResult.stats.numIoExceptions++
            return ProviderOutcome.FAILURE
        } catch (e: TemporaryServerErrorException) {
            syncResult.temporaryFailure(e)
            return ProviderOutcome.FAILURE
        } catch (e: ConnectionException) {
            // Android backs off repeated connection failures and can retry on reconnect.
            syncResult.stats.numIoExceptions++
            return ProviderOutcome.FAILURE
        } catch (_: StaleSyncRunException) {
            return ProviderOutcome.CANCELLED
        } catch (e: InterruptedException) {
            SystemSyncPolicy.markInterrupted()
            syncResult.fullSyncRequested = true
            return ProviderOutcome.CANCELLED
        } catch (_: RustSyncException) {
            // NewSync has paused itself, so the repeat uses the loops above.
            syncResult.fullSyncRequested = true
            return ProviderOutcome.CANCELLED
        } catch (e: Exception) {
            if (e is UnauthorizedException) {
                syncResult.stats.numAuthExceptions++
            } else if (e is HttpException) {
                syncResult.stats.numParseExceptions++
            } else if (e is CalendarStorageException || e is ContactsStorageException) {
                syncResult.databaseError = true
            } else {
                syncResult.stats.numParseExceptions++
            }

            notificationManager.setThrowable(e, authority)

            val detailsIntent = notificationManager.detailsIntent
            notificationManager.setAccount(account, accountCreationId)
            if (e is UnauthorizedException) notificationManager.setSessionUsed(account, sessionUsed)
            if (e !is UnauthorizedException) {
                detailsIntent.putExtra(DebugInfoActivity.KEY_PHASE, syncPhase)
            }

            notificationManager.notify(syncErrorTitle, context.getString(syncPhase))
            return ProviderOutcome.FAILURE
        } catch (e: OutOfMemoryError) {
            syncResult.stats.numParseExceptions++
            notificationManager.setThrowable(e, authority)
            notificationManager.setAccount(account, accountCreationId)
            notificationManager.notify(syncErrorTitle, context.getString(syncPhase))
            return ProviderOutcome.FAILURE
        }
    }

    private fun failUnresolved(count: Int): ProviderOutcome {
        syncResult.stats.numParseExceptions += count.toLong()
        val message = context.getString(R.string.sync_items_pending, count)
        notificationManager.setThrowable(IllegalArgumentException(message), authority)
        notificationManager.setAccount(account, accountCreationId)
        notificationManager.notify(syncErrorTitle, message, null, notificationManager.detailsIntent)
        return ProviderOutcome.FAILURE
    }

    private fun finished(): ProviderOutcome {
        conditional.finishReplay()
        if (numDiscarded > 0) {
            notifyDiscardedChange()
        }
        notifyUserOnSync()

        Logger.log.info("Finished sync")
        return ProviderOutcome.SUCCESS
    }

    /** What [performSync]'s loops read and write, for [RustSync]. It keeps no state of its own. */
    internal inner class RemoteSync(val sharedToken: String?, val rebuild: Boolean) {
        val writes get() = conditional
        fun dirty(limit: Int) = eligibleDirty(limit, emptySet())
        fun deleted() = eligibleDeleted()
        val manager get() = this@SyncManager
        val local get() = localCollection!!
        val items get() = itemMgr
        val cache get() = etebaseLocalCache
        val collection get() = cachedCollection.col.uid
        val stats get() = syncResult.stats
        val discardsChanges get() = discardsLocalChanges()
        val remoteToken get() = remoteCTag
        val failed get() = blocked

        fun checkRun() {
            SystemSyncPolicy.checkRun()
            if (Thread.interrupted())
                throw InterruptedException()
        }

        fun fetch(stoken: String?): ItemListResponse = itemMgr.list(FetchOptions().stoken(stoken))
        fun hasPendingChange(item: Item) = pendingAfterDeletionRepair(item).also {
            // Rust can skip a pending tombstone without asking us to apply it.
            if (it && item.isDeleted) protectPending(item)
        }
        fun persistUpload(item: Item) = synchronized(etebaseLocalCache) { cacheUpload(item) }

        /** False for an item that cannot be stored. */
        fun apply(item: Item) = applyRemoteItem(item)

        fun keepLocalChange(item: Item) {
            protectPending(item)
        }

        fun markFailed(uid: String, failed: Boolean) = synchronized(etebaseLocalCache) {
            etebaseLocalCache.markFailed(cachedCollection.col.uid, uid, failed)
        }

        fun saveToken(token: String) = synchronized(etebaseLocalCache) {
            if (conditional.held.isEmpty()) etebaseLocalCache.collectionSaveStoken(cachedCollection.col.uid, token)
        }

        fun discarded(count: Int) {
            numDiscarded += count
        }

        fun postProcess() {
            this@SyncManager.postProcess()
            conditional.requireResolved()
        }
        fun complete(token: String?) = onListingCompleted(token)
    }

    private fun notifyUserOnSync() {
        val changeNotification = AppPreferences(context).showChangeNotification

        if (!changeNotification || firstDownload || (syncItemsTotal == 0)) {
            return
        }

        val notificationHelper = SyncNotification(context,
                System.currentTimeMillis().toString(), notificationId(), mainAccountName)
        val resources = context.resources
        val creationId = accountCreationId ?: return
        val intent = AppRoutes.collection(context, ExactAccountIdentity(account.type, account.name, creationId),
                serviceType, cachedCollection.col.uid)
        notificationHelper.notify(syncSuccessfullyTitle,
                String.format(context.getString(R.string.sync_successfully_modified),
                        resources.getQuantityString(R.plurals.sync_successfully,
                                syncItemsTotal, syncItemsTotal)),
                String.format(context.getString(R.string.sync_successfully_modified_full),
                        resources.getQuantityString(R.plurals.sync_successfully,
                                syncItemsChanged, syncItemsChanged),
                        resources.getQuantityString(R.plurals.sync_successfully,
                                syncItemsDeleted, syncItemsDeleted)),
                intent)
    }

    /**
     * Called once for a complete, bounded calendar report, before it lists the server's changes.
     * Must not throw or change sync state. Default: nothing.
     */
    internal open fun afterUpload(uploaded: List<Pair<Item, UploadedChange>>) {
    }

    /**
     * Prepares synchronization (for instance, allocates necessary resources).
     *
     * @return whether actual synchronization is required / can be made. true = synchronization
     * shall be continued, false = synchronization can be skipped
     */
    @Throws(ContactsStorageException::class, CalendarStorageException::class)
    protected open fun specializedSync(): ProviderOutcome? = null

    protected open fun prepare(): Boolean {
        return true
    }

    protected abstract fun processItem(item: Item)

    protected open fun conflictDestinationCurrent() = true

    protected open fun validConflict(item: Item, row: LocalResource<*>): Boolean = false

    private fun resolveConflicts() {
        if (conditional.held.isEmpty() || !conflictDestinationCurrent()) return
        val deleted = localCollection!!.findDeleted().mapNotNull { it.fileName }.toSet()
        // Restore contacts first. A group can reference a contact on a later page.
        val pending = conditional.held.sortedBy { localCollection!!.findByFilename(it) is LocalGroup }
        for (uid in pending) {
            if (uid in blocked || !conflictDestinationCurrent()) continue
            SystemSyncPolicy.checkRun()
            try {
                conditional.resolve(uid, uid in deleted, { item, row ->
                    conflictDestinationCurrent() && hasLocalChange(item) && validConflict(item, row)
                }, ::reserveCreate) { item ->
                    if (!conflictDestinationCurrent()) throw PendingConflict()
                    processItem(item)
                }
            } catch (_: at.bitfire.ical4android.ProviderRowTooLargeException) {
                // Keep the detached plan for a smaller revision without stopping later pages.
            } catch (_: at.bitfire.vcard4android.ProviderRowTooLargeException) {
                // The same provider limit applies to contacts.
            } catch (_: InvalidRemoteItem) {
                // A broken original cannot replace a readable phone edit.
            } catch (_: PendingConflict) {
                // A later edit invalidated the provider guard.
            }
        }
    }

    /**
     * Access became read-only while edits were waiting. Each one stays on this phone as an entry of its own, which
     * neither engine uploads or discards. It is uploaded once the collection is writable again.
     */
    private fun keepUnsentEdits() {
        val local = localCollection!!
        val collection = cachedCollection.col.uid
        (local as? LocalCalendar)?.processDirtyExceptions()
        val edits = local.findDirty()
        for (row in edits) {
            SystemSyncPolicy.checkRun()
            val uid = row.fileName
            val arrived = uid != null && conditional.arrived(uid)
            if (isKept(row) && !arrived) continue
            if (uid == null || (!arrived && row.providerRevision() == null &&
                    synchronized(etebaseLocalCache) { etebaseLocalCache.itemEtag(itemMgr, collection, uid) } == null)) {
                val logical = row.uuid ?: UUID.randomUUID().toString()
                row.prepareForUpload(reserveCreate(logical).uid, logical)
                continue
            }
            // A failed item is listed again from the start, so the original returns even if this run stops here.
            // One that just arrived is still to be listed.
            if (!arrived) synchronized(etebaseLocalCache) { etebaseLocalCache.markFailed(collection, uid, true) }
            val logical = UUID.randomUUID().toString()
            val copy = reserveCreate(logical).uid
            when (row) {
                is LocalEvent -> row.detachForRepair(uid, logical, requireLive = true) { copy }
                is LocalTask -> row.detachForConflict(uid, logical, copy)
                is LocalContact -> row.detachForRepair(uid, logical, copy)
                is LocalGroup -> if (!row.detachForRepair(uid, logical = logical, copy = copy))
                    synchronized(etebaseLocalCache) { etebaseLocalCache.pendingCreateRemove(collection, copy) }
            }
            synchronized(etebaseLocalCache) { etebaseLocalCache.pendingCreateRemove(collection, uid) }
            conditional.retire(uid)
            conditional.held -= uid
        }
        if (edits.isNotEmpty()) notifyUnsentChanges(context)
        synchronized(etebaseLocalCache) { etebaseLocalCache.readOnlyEditsKept(collection) }
    }

    /** Whether edits made before this collection became read-only stay on the phone. Later ones are still undone. */
    protected open fun keepsReadOnlyEdits(): Boolean =
        cachedCollection.col.accessLevel == CollectionAccessLevel.ReadOnly

    /** An entry [keepUnsentEdits] secured, or a new one whose upload never finished. */
    protected fun isKept(row: LocalResource<*>): Boolean = keepsReadOnlyEdits() && row.fileName?.let {
        synchronized(etebaseLocalCache) { etebaseLocalCache.pendingCreateLoad(cachedCollection.col.uid, it) }
    } != null

    private fun persistItem(item: Item) {
        synchronized(etebaseLocalCache) {
            // Read without decoding: a cached deletion whose content is missing cannot be decoded, and must still be replaced.
            if (etebaseLocalCache.itemEtag(itemMgr, cachedCollection.col.uid, item.uid) != item.etag) {
                syncItemsTotal++

                if (item.isDeleted) {
                    syncItemsDeleted++
                } else {
                    syncItemsChanged++
                }
                etebaseLocalCache.itemSet(itemMgr, cachedCollection.col.uid, item)
            }
        }
    }

    @Throws(IOException::class, ContactsStorageException::class, CalendarStorageException::class)
    protected fun prepareFetch() {
        remoteCTag = cachedCollection.col.stoken
    }

    private fun fetchItems(stoken: String?): ItemListResponse? {
        // A replay lists every page up to the done page, even where a page's cursor equals the cached token.
        if (replaying || remoteCTag != stoken) {
            val ret = itemMgr.list(FetchOptions().stoken(stoken))
            Logger.log.info("Fetched items. Done=${ret.isDone}")
            return ret
        } else {
            Logger.log.info("Skipping fetch because local sync token is unchanged")
            return null
        }
    }

    private fun applyRemoteItems(itemList: ItemListResponse) {
        val items = itemList.data
        // Process new vcards from server
        val size = items.size
        var i = 0

        for (item in items) {
            SystemSyncPolicy.checkRun()
            if (Thread.interrupted()) {
                throw InterruptedException()
            }
            i++
            Logger.log.info("Processing remote resource (${i}/${size}) deleted=${item.isDeleted}")

            if (uploads.keepPending(item.uid, item.etag))
                continue

            if (item.isDeleted && item.uid in blocked) {
                // Address books handle the edit when applying the deletion.
                if ((serviceType != CollectionInfo.Type.ADDRESS_BOOK || discardsLocalChanges()) &&
                    pendingAfterDeletionRepair(item)) continue
            } else if (item.isDeleted && (protectPending(item) || keepsLocalChange(item))) {
                // Neither applied nor cached: the cached copy stays the base of the local change's upload.
                continue
            }
            if (!applyRemoteItem(item)) {
                SystemSyncPolicy.checkRun()
                synchronized(etebaseLocalCache) { etebaseLocalCache.markFailed(cachedCollection.col.uid, item.uid, true) }
                unresolved.add(item.uid)
                continue
            }
            unresolved.remove(item.uid)
        }
    }

    /** Pending edits keep their applied revision. A different listing cannot advance the cursor. */
    private fun protectPending(item: Item): Boolean {
        // Keep listing later pages even when this UID cannot advance. Neither engine
        // saves a cursor past the first unresolved change.
        if (item.uid in conditional.held) return true
        if (discardsLocalChanges() || retrying(item) || !hasLocalChange(item)) return false
        val row = localCollection!!.findByFilename(item.uid) ?: throw PendingConflict()
        if (row.providerRevision() != item.etag || item.isDeleted) {
            conditional.defer(row)
            return true
        }
        // A replay may need the unchanged contact's labels or group membership baseline.
        return serviceType != CollectionInfo.Type.ADDRESS_BOOK
    }

    /** Stores and caches [item]. False for an item that cannot be stored; other failures throw. */
    private fun applyRemoteItem(item: Item): Boolean {
        if (protectPending(item)) return true
        try {
            processItem(item)
        } catch (e: Exception) {
            if (e !is InvalidRemoteItem && e !is at.bitfire.ical4android.ProviderRowTooLargeException &&
                e !is at.bitfire.vcard4android.ProviderRowTooLargeException) throw e
            return false
        }
        if (!protectPending(item)) persistItem(item)
        return true
    }

    // Both listing engines skip a failed calendar tombstone while its original
    // still has a pending edit. Preserve that edit before the skip decision.
    private fun pendingAfterDeletionRepair(item: Item): Boolean {
        if (item.isDeleted && retrying(item)) {
            // A read-only edit has no upload base to protect. Apply the owner's deletion.
            if (discardsLocalChanges() && item.verify()) return false
            if (!discardsLocalChanges() && item.uid !in conditional.held) prepareFailedDeletion(item)
        }
        return hasLocalChange(item)
    }

    protected open fun prepareFailedDeletion(item: Item) {}

    protected open fun hasLocalChange(item: Item): Boolean = false

    // A previous upload can first appear in a later incremental listing. Both engines check
    // the provider revision in processItem, after any page snapshot Rust took before applying it.
    protected fun isUnchangedListing(item: Item, localETag: String?): Boolean =
        !replaying && !item.isDeleted && localETag != null && localETag == item.etag && !discardsLocalChanges()

    // A split provider batch can store the parent revision before its children. The cache
    // advances only after the whole download succeeds, or before acknowledging an upload.
    protected fun cachedRevisionMatches(item: Item): Boolean = synchronized(etebaseLocalCache) {
        etebaseLocalCache.itemEtag(itemMgr, cachedCollection.col.uid, item.uid) == item.etag
    }

    // A clean row can change between a pending check and the provider write. Avoid the write
    // altogether for confirmed echoes. A time-zone rebuild must still reapply older revisions.
    protected fun keepStoredRevision(item: Item, localETag: String?, pending: () -> Boolean): Boolean {
        if (replaying)
            return !item.isDeleted && localETag != null && localETag == item.etag &&
                replayUploads[item.uid] == localETag
        return isUnchangedListing(item, localETag) && (cachedRevisionMatches(item) || pending())
    }

    private fun cacheUpload(item: Item) {
        etebaseLocalCache.itemSet(itemMgr, cachedCollection.col.uid, item)
        Logger.log.info("Cached confirmed upload")
        if (replaying && serviceType != CollectionInfo.Type.ADDRESS_BOOK && !item.isDeleted)
            replayUploads[item.uid] = item.etag
    }

    protected fun canReuse(item: Item): Boolean = retryOnly && !item.isDeleted && item.uid !in blocked

    private fun pushItems(chunk: List<PushItem>) {
        if (chunk.isEmpty())
            return
        SystemSyncPolicy.checkRun()
        conditional.send(chunk.map { it.item })
        val confirmed = chunk.filterNot { it.item.uid in conditional.held }
        // Finish bookkeeping for the batch already admitted, including confirmed deletions.
        // Pausing waits for this adapter's lease before returning success.

        synchronized(etebaseLocalCache) {
            val colUid = cachedCollection.col.uid
            for (pushed in confirmed) {
                val item = pushed.item
                cacheUpload(item)
                // The confirmed revision is cached, so the pending create can be retired.
                etebaseLocalCache.pendingCreateRemove(colUid, item.uid)
            }
        }

        for (pushed in confirmed) {
            pushed.delete?.invoke()
            pushed.upload?.let { uploads.record(pushed.item.uid, pushed.item.etag, it) }
            if (pushed.item.uid !in uploads.deferred) conditional.retire(pushed.item.uid)
            uploaded.record {
                pushed.item to UploadedChange(pushed.item.uid,
                    if (pushed.item.isDeleted) null else pushed.upload?.content, pushed.base)
            }
        }
    }

    private fun itemUpdateMtime(item: Item) {
        val meta = item.meta
        meta.setMtime(System.currentTimeMillis())
        item.meta = meta
    }

    /** The item to upload for [local], and what that upload replaces on the server. */
    private fun prepareLocalItem(colUid: String, local: T): Pair<Item, UploadBase> {
        val fileName = local.fileName
        val cacheItem = fileName?.let(conditional::load)
        val pending = if (cacheItem == null && fileName != null) synchronized(etebaseLocalCache) {
            etebaseLocalCache.pendingCreateLoad(colUid, fileName)
        } else null
        val item: Item
        val base: UploadBase
        if (cacheItem != null) {
            item = cacheItem.item
            base = if (item.isDeleted) UploadBase.None else UploadBase.Content(cacheItem.content)
            if (!item.isDeleted) itemUpdateMtime(item)
        } else if (pending != null) {
            item = itemMgr.cacheLoad(pending)
            base = UploadBase.Unknown
            itemUpdateMtime(item)
        } else {
            if (fileName != null) throw PendingConflict()
            base = UploadBase.None
            val uid = local.uuid ?: UUID.randomUUID().toString()
            item = reserveCreate(uid)
            local.prepareForUpload(item.uid, uid)
        }

        return item to base
    }

    /** Save the create before any provider row names it, including a detached series and its exceptions. */
    protected fun reserveCreate(uid: String): Item = synchronized(etebaseLocalCache) {
        val meta = ItemMetadata()
        meta.name = uid
        meta.mtime = System.currentTimeMillis()
        val item = itemMgr.create(meta, "")
        etebaseLocalCache.pendingCreateSave(cachedCollection.col.uid, item.uid, itemMgr.cacheSave(item))
        item
    }

    private fun createPushItems(): List<PushItem> {
        val result = ArrayList<PushItem>(MAX_PUSH)
        val colUid = cachedCollection.col.uid

        for (local in localDeleted) {
            SystemSyncPolicy.checkRun()
            val (item, base) = prepareLocalItem(colUid, local)
            if (!item.isDeleted) {
                item.setContent(local.content)
                item.delete()
            }
            result += PushItem(item, upload = null, base = base, delete = { local.deleteConfirmed() })

            if (result.size == MAX_PUSH)
                return result
        }

        for (local in localDirty) {
            SystemSyncPolicy.checkRun()
            val (item, base) = prepareLocalItem(colUid, local)
            if (item.isDeleted) throw PendingConflict()
            val upload = try {
                local.captureUpload(item.uid)
            } catch (e: Exception) {
                Logger.log.warning("Failed preparing local ${resourceType(local)} resource")
                throw e
            } ?: continue
            conditional.remember(item.uid, upload.claim)
            item.setContent(upload.content)
            result += PushItem(item, upload, base)

            if (result.size == MAX_PUSH)
                return result
        }

        return result
    }

    private fun recoverUnsent(row: LocalResource<*>, file: String, revision: String?, deleted: Boolean): Boolean {
        // Older importers put the logical UID in the filename until the first upload.
        // LocalGroup.uuid prefers the filename, so read the actual vCard UID here.
        if (revision == null) {
            val logical = if (row is LocalGroup) row.contact?.uid else row.uuid
            if (logical != file) return false
            if (deleted) row.deleteConfirmed() else row.prepareForUpload(reserveCreate(file).uid, file)
            return true
        }
        // A missing file alone is ambiguous. A matching source revision in another
        // calendar of this account identifies a move that retained the old sync ID.
        if (row !is LocalEvent) return false
        val moved = synchronized(etebaseLocalCache) {
            etebaseLocalCache.collections(colMgr, type = Constants.ETEBASE_TYPE_CALENDAR).any { source ->
                source.uid != cachedCollection.col.uid &&
                    etebaseLocalCache.itemEtag(colMgr.getItemManager(source), source.uid, file) == revision
            }
        }
        if (!moved) return false
        if (deleted) {
            row.deleteConfirmed()
            return true
        }
        row.detachForRepair(file, row.uuid ?: UUID.randomUUID().toString(), requireLive = true, moved = true) {
            reserveCreate(it).uid
        }
        return true
    }

    // Rows newly held while checking bases still occupied slots in the query.
    // Refill those slots so a full page of unknown bases cannot starve the next row.
    private fun eligibleDirty(limit: Int, deferred: Set<String>): List<T> {
        // Kept rows stay changed for good. Counted in the query's limit, they would hide later edits.
        if (discardsLocalChanges())
            return localCollection!!.findDirty().filterNot { it.fileName in blocked || isKept(it) }.take(limit)
        while (true) {
            SystemSyncPolicy.checkRun()
            val before = conditional.held.size
            val rows = localCollection!!.findDirty(limit + before)
            val eligible = rows.filterNot { row ->
                row.fileName?.let { it in blocked || it in deferred ||
                    conditional.waiting(row, false, ::recoverUnsent) } == true
            }
            if (conditional.held.size == before || rows.size < limit + before) return eligible
        }
    }

    @Throws(CalendarStorageException::class, ContactsStorageException::class, FileNotFoundException::class)
    protected open fun prepareLocal() {
        localDeleted = processLocallyDeleted()
        localDirty = eligibleDirty(MAX_PUSH + uploads.deferred.size + blocked.size, uploads.deferred)
        // This is done after fetching the local dirty so all the ones we are using will be prepared
        prepareDirty()
    }


    private fun eligibleDeleted() = localCollection!!.findDeleted().filterNot { row ->
        row.fileName in blocked ||
            if (discardsLocalChanges()) isKept(row).also { if (it) deleteKept(row) }
            else conditional.waiting(row, true, ::recoverUnsent)
    }

    /** The server never had a kept entry, so deleting it on the phone is final. */
    private fun deleteKept(row: T) {
        val uid = requireNotNull(row.fileName)
        row.deleteConfirmed()
        synchronized(etebaseLocalCache) { etebaseLocalCache.pendingCreateRemove(cachedCollection.col.uid, uid) }
        conditional.retire(uid)
    }

    /**
     * Delete unpublished locally deleted, and return the rest.
     * Checks Thread.interrupted() before each request to allow quick sync cancellation.
     */
    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    private fun processLocallyDeleted(): List<T> {
        val localList = eligibleDeleted()
        val ret = ArrayList<T>(localList.size)

        val readOnly = discardsLocalChanges()
        if (readOnly) {
            for (local in localList) {
                Logger.log.info("Restoring locally deleted ${resourceType(local)} resource on a read only collection")
                local.resetDeleted()
                numDiscarded++
            }
        } else {
            for (local in localList) {
                if (Thread.interrupted())
                    return ret

                if (local.uuid != null)
                    Logger.log.info("Local ${resourceType(local)} resource has been deleted -> deleting from server")

                ret.add(local)

                syncResult.stats.numDeletes++
            }
        }

        return ret
    }

    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    protected open fun prepareDirty() {
        val readOnly = discardsLocalChanges()
        if (readOnly) {
            for (local in localDirty) {
                Logger.log.info("Restoring locally modified ${resourceType(local)} resource on a read only collection")
                if (local.uuid == null) {
                    // If it was only local, delete.
                    local.delete()
                } else {
                    // Reapply the authoritative cached remote content in this same
                    // sync so discarded local edits (e.g. a native star toggle on a
                    // read-only collection) are visibly reverted, then clear dirty.
                    local.clearDirty(restoreLocalFromRemote(local))
                }
                numDiscarded++
            }

            localDirty = LinkedList()
        }
    }

    /**
     * Reapply authoritative cached remote content over a locally-modified
     * resource on a read-only collection, so a discarded local edit is visibly
     * reverted within the same sync (no server write occurs). Default: no-op;
     * resource-specific managers may override to rewrite provider fields.
     */
    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    protected open fun restoreLocalFromRemote(local: T): String? = null

    /**
     * Whether local changes to this collection are discarded (deletions undone, edits restored
     * through [restoreLocalFromRemote]) instead of uploaded. By default only a read-only
     * collection's are; a manager may add collections of its own, never remove read-only ones.
     */
    protected open fun discardsLocalChanges(): Boolean =
        cachedCollection.col.accessLevel == CollectionAccessLevel.ReadOnly

    /** Whether this run lists the collection from its start rather than from the saved cursor. */
    protected var replaying: Boolean = false
        private set

    /**
     * Whether this run lists the collection from its start, for a local destination that may be
     * missing entries the saved cursor has already passed. Off by default.
     */
    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    protected open fun replayFromStart(): Boolean = false

    protected open fun replayFromStart(sharedToken: String?): Boolean = replayFromStart()

    /**
     * Whether a server deletion [item] is left unapplied and uncached because a local change of that
     * entry is still to be uploaded. Off by default.
     */
    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    protected open fun keepsLocalChange(item: Item): Boolean = false

    /** Called after an actual listing has reached its done page and post-processing succeeded. */
    protected open fun onListingCompleted(token: String?) {
        if (replaying)
            onReplayCompleted()
    }

    /** Called once a listing from the start has reached its done page and post-processing succeeded. */
    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    protected open fun onReplayCompleted() {
    }

    /**
     * For post-processing of entries, for instance assigning groups.
     */
    @Throws(CalendarStorageException::class, ContactsStorageException::class)
    protected open fun postProcess() {
    }

    private fun notifyDiscardedChange() {
        val notification = SyncNotification(context, "discarded_${cachedCollection.col.uid}", notificationId(), mainAccountName)
        val meta = cachedCollection.meta
        val displayName = meta.name ?: cachedCollection.col.uid
        val intent = AppRoutes.collection(context, ExactAccountIdentity(account.type, account.name, accountCreationId.orEmpty()),
                serviceType, cachedCollection.col.uid)
        notification.notify(context.getString(R.string.sync_journal_readonly, displayName), context.getString(R.string.sync_journal_readonly_message, numDiscarded), null, intent, R.drawable.ic_error_light)
    }

    private fun resourceType(local: T) = when (local) {
        is LocalContact -> "contact"
        is LocalEvent -> "event"
        is LocalGroup -> "group"
        is LocalTask -> "task"
        else -> "local"
    }

    companion object {
        private val MAX_FETCH = 50
        private val MAX_PUSH = 30
    }
}

internal fun completeAppliedListing(done: Boolean?, token: String?, onComplete: (String?) -> Unit) {
    if (done == true)
        onComplete(token)
}

internal class InvalidRemoteItem : Exception()

/** Only call with a reader over decrypted in-memory text. Provider and SDK failures stay fatal. */
internal fun <T> decodeRemoteItem(read: () -> List<T>): T {
    val parsed = try {
        read()
    } catch (e: Exception) {
        when (e) {
            is java.util.concurrent.CancellationException, is java.io.InterruptedIOException, is SecurityException -> throw e
            is InvalidCalendarException, is net.fortuna.ical4j.data.ParserException,
            is IOException, is RuntimeException -> throw InvalidRemoteItem()
            else -> throw e
        }
    }
    return parsed.firstOrNull() ?: throw InvalidRemoteItem()
}
