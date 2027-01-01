/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.app.PendingIntent
import android.app.Service
import android.content.*
import android.database.sqlite.SQLiteException
import android.net.ConnectivityManager
import android.os.Bundle
import android.os.IBinder
import androidx.core.app.NotificationCompat
import at.bitfire.ical4android.CalendarStorageException
import at.bitfire.vcard4android.ContactsStorageException
import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.TemporaryServerErrorException
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.*
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.ui.DebugInfoActivity
import io.silentsuite.sync.ui.settings.AppPreferences
import io.silentsuite.sync.ui.AppRoutes
import io.silentsuite.sync.utils.NotificationUtils
import io.silentsuite.sync.wake.EXTRA_CALENDAR_WAKE
import io.silentsuite.sync.ui.setup.LoginFailureMessagePolicy
import java.util.*
import java.util.logging.Level

internal data class SyncCompletionSnapshot(
    val auth: Long,
    val io: Long,
    val parse: Long,
    val conflict: Long,
    val databaseError: Boolean,
    val fullSyncRequested: Boolean,
    val skipped: Long = 0,
)

internal enum class CompletedOutcome { AUTHENTICATION_FAILURE, NETWORK_FAILURE, STORAGE_FAILURE, PROVIDER_FAILURE, SUCCESS, CANCELLED }

internal fun classifyCompletedOutcome(before: SyncCompletionSnapshot, after: SyncCompletionSnapshot, forceFailure: Boolean) = when {
    after.auth > before.auth -> CompletedOutcome.AUTHENTICATION_FAILURE
    after.skipped > before.skipped -> CompletedOutcome.PROVIDER_FAILURE
    after.io > before.io -> CompletedOutcome.NETWORK_FAILURE
    after.databaseError && !before.databaseError -> CompletedOutcome.STORAGE_FAILURE
    after.parse > before.parse || after.conflict > before.conflict || forceFailure -> CompletedOutcome.PROVIDER_FAILURE
    after.fullSyncRequested -> CompletedOutcome.CANCELLED
    else -> CompletedOutcome.SUCCESS
}

/** Shared adapter close boundary: skip/cancel must only clear lifecycle evidence. */
internal fun finishWithoutOutcomeAtAdapterBoundary(
    store: SyncStatusStore,
    account: Account,
    service: SyncStatusStore.Service,
    attemptId: String,
): Boolean = store.finishWithoutOutcome(account, service, attemptId)

internal fun finishWithoutOutcomeResultAtAdapterBoundary(
    store: SyncStatusStore,
    account: Account,
    service: SyncStatusStore.Service,
    attemptId: String,
): SyncStatusStore.MutationResult = store.finishWithoutOutcomeResult(account, service, attemptId)

/** Production completion orchestration: stale closes are ignored; persistence failures retry. */
internal fun persistCompletedOutcomeAtAdapterBoundary(
    outcome: CompletedOutcome,
    recordFailure: (SyncStatusStore.FailureCategory) -> SyncStatusStore.MutationResult,
    recordSuccess: () -> SyncStatusStore.MutationResult,
    finishWithoutOutcome: () -> SyncStatusStore.MutationResult,
    signalPersistenceRetry: () -> Unit,
) {
    val mutation = when (outcome) {
        CompletedOutcome.AUTHENTICATION_FAILURE -> recordFailure(SyncStatusStore.FailureCategory.AUTHENTICATION)
        CompletedOutcome.NETWORK_FAILURE -> recordFailure(SyncStatusStore.FailureCategory.NETWORK)
        CompletedOutcome.STORAGE_FAILURE -> recordFailure(SyncStatusStore.FailureCategory.STORAGE)
        CompletedOutcome.PROVIDER_FAILURE -> recordFailure(SyncStatusStore.FailureCategory.PROVIDER)
        CompletedOutcome.SUCCESS -> recordSuccess()
        CompletedOutcome.CANCELLED -> finishWithoutOutcome()
    }
    if (mutation == SyncStatusStore.MutationResult.STORAGE_FAILURE) signalPersistenceRetry()
}

abstract class SyncAdapterService : Service() {

    protected abstract fun syncAdapter(): AbstractThreadedSyncAdapter

    override fun onBind(intent: Intent): IBinder? {
        return syncAdapter().syncAdapterBinder
    }

    // Android can destroy the service while a cancelled worker is still closing its certificate binding.
    abstract class SyncAdapter(context: Context) : AbstractThreadedSyncAdapter(context.applicationContext, false) {
        private val syncErrorTitle: Int = R.string.sync_error_generic
        private val notificationManager = SyncNotification(context, "refresh-collections", Constants.NOTIFICATION_REFRESH_COLLECTIONS)

        protected enum class Completion { SUCCESS, FAILURE, SKIPPED, DISPATCHED }

        protected open val outcomeService: SyncStatusStore.Service? = null

        protected abstract fun onPerformSyncDo(account: Account, extras: Bundle, authority: String, provider: ContentProviderClient, syncResult: SyncResult): Completion

        /** Called when a running sync is stopped; the superclass interrupts its thread. */
        override fun onSyncCanceled() {
            // The address-book adapter has no service of its own: it syncs the contacts.
            SyncStops.record(context, outcomeService ?: SyncStatusStore.Service.CONTACTS)
            super.onSyncCanceled()
        }

        override fun onPerformSync(account: Account, extras: Bundle, authority: String, provider: ContentProviderClient, syncResult: SyncResult) {
            // Use fixed categories only. Authorities and extras can come from other apps.
            val service = outcomeService?.name ?: "CONTACT_CHILD"
            val trigger = when {
                hasContactsLifecycleTarget(extras) -> bookTrigger(extras.getInt(EXTRA_BOOK_POSITION))
                extras.containsKey(EXTRA_CALENDAR_WAKE) -> "wake"
                extras.getBoolean(SystemSyncPolicy.EXTRA_USER_REQUEST) -> "user"
                extras.getBoolean(EXTRA_FORCE_COLLECTION_REFRESH) -> "refresh"
                extras.containsKey(EXTRA_SYNC_REQUEST_ID) -> "app"
                extras.getBoolean(ContentResolver.SYNC_EXTRAS_MANUAL) -> "manual"
                extras.getBoolean(ContentResolver.SYNC_EXTRAS_UPLOAD) -> "upload"
                else -> "system"
            }
            val policy = SystemSyncPolicy(context)
            if (!policy.begin(account, authority, extras)) {
                val skippedChild = contactsChildTarget(extras)?.takeIf {
                    contactsLifecycleTargetMatchesCurrent(context, SyncStatusStore(context), account, it)
                }
                if (skippedChild != null)
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                Logger.log.info("Sync declined $service $trigger")
                return
            }
            try {
                logSyncRun(service, trigger, android.os.SystemClock::elapsedRealtime, { Logger.log.info(it) }) {
                    performAdmittedSync(account, extras, authority, provider, syncResult)
                }
            } finally {
                SystemSyncPolicy.end()
            }
        }

        private fun performAdmittedSync(account: Account, extras: Bundle, authority: String,
            provider: ContentProviderClient, syncResult: SyncResult): SyncExit {
            if (outcomeService != null) runCatching {
                if (AppPreferences(context).logToFile) {
                    val period = ContentResolver.getPeriodicSyncs(account, authority).firstOrNull()?.period
                    Logger.log.info("Sync registered period seconds ${period ?: "unknown"}")
                }
            }
            // Capture once for any notification route emitted by this sync; never look up a
            // possibly replaced account row while handling the notification later.
            val accountCreationId = AccountManager.get(context)
                .getUserData(account, AccountSettings.KEY_CREATION_ID)
                ?.takeIf { it.isNotBlank() }
            // The session this sync authenticates with; a later 401 counts only while the row still holds it.
            val sessionUsed = SavedSignIn.peek(AccountManager.get(context), account, AccountSettings.KEY_ETEBASE_SESSION)

            // required for dav4android (ServiceLoader)
            Thread.currentThread().contextClassLoader = context.classLoader

            notificationManager.cancel()

            val service = outcomeService
            val attemptId = service?.let { UUID.randomUUID().toString() }
            val statusStore = service?.let { SyncStatusStore(context) }
            val currentIdentity = service?.let { statusStore?.identity(account) }
            val scheduledIdentityPresent = extras.containsKey(SyncStatusStore.EXTRA_SYNC_MAIN_IDENTITY)
            val scheduledIdentity = syncMainIdentity(extras)
            val requestId = syncRequestId(extras)
            if (service != null && ((scheduledIdentityPresent && scheduledIdentity != currentIdentity) ||
                    (requestId != null && !scheduledIdentityPresent))) {
                Logger.log.info("Skipping sync for a replaced account generation")
                return SyncExit.SKIPPED
            }
            val admittedIdentity = scheduledIdentity ?: currentIdentity
            val admission = service?.let { outcomeService -> attemptId?.let { id ->
                admittedIdentity?.let { identity -> statusStore?.beginAttemptResult(
                    identity, outcomeService, id, System.currentTimeMillis(), requestId) }
            } }
            // Preserve correlation after a failed persistence admission: a real direct sync can
            // still repair request/terminal evidence at its completion boundary.
            if (admission != SyncStatusStore.MutationResult.REJECTED && attemptId != null && admittedIdentity != null) {
                putSyncAttempt(extras, attemptId)
                putSyncMainIdentity(extras, admittedIdentity)
            }
            if (admission != SyncStatusStore.MutationResult.REJECTED && service == SyncStatusStore.Service.CONTACTS &&
                attemptId != null && admittedIdentity != null)
                putContactsParent(extras, admittedIdentity, attemptId)

            // Check subscription status before allowing sync.
            // Blocks sync when subscription is cancelled/expired (read-only mode).
            // Allows sync when billing API is unreachable (optimistic for dev/self-hosted).
            if (!BillingManager.getInstance().isSyncAllowed(context, account)) {
                Logger.log.info("Sync skipped: subscription inactive")
                if (admission == SyncStatusStore.MutationResult.RECORDED && attemptId != null && service != null)
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                else if (admission == SyncStatusStore.MutationResult.STORAGE_FAILURE)
                    signalPersistenceRetry(syncResult)
                return SyncExit.SKIPPED
            }

            val before = snapshot(syncResult)
            // Every Etebase client this attempt builds on this thread records client certificate alerts here.
            val certificateAlerts = ClientCertificateAlerts()
            var succeeded = false
            val exit = try {
                val completion = exclusiveRuns.run(account to authority) {
                    SystemSyncPolicy.checkRun()
                    ClientCertificateAlerts.track(certificateAlerts) {
                        onPerformSyncDo(account, extras, authority, provider, syncResult)
                    }
                }
                // Preserve earlier failures and leave dispatched children in charge of their result.
                val interrupted = Thread.interrupted() || SystemSyncPolicy.wasInterrupted()
                SystemSyncPolicy.checkRun()
                if (interrupted && completion != Completion.FAILURE && completion != Completion.DISPATCHED)
                    throw InterruptedException()
                succeeded = completion == Completion.SUCCESS && !syncResult.hasError()
                when (completion) {
                    Completion.SUCCESS -> recordCompletedOutcome(account, extras, before, syncResult)
                    Completion.FAILURE -> recordCompletedOutcome(account, extras, before, syncResult, forceFailure = true)
                    Completion.SKIPPED -> persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    Completion.DISPATCHED -> Unit
                }
                when {
                    syncResult.hasError() -> SyncExit.FAILURE
                    syncResult.fullSyncRequested -> SyncExit.RETRY
                    completion == Completion.DISPATCHED -> SyncExit.DISPATCHED
                    completion == Completion.SKIPPED -> SyncExit.SKIPPED
                    completion == Completion.FAILURE -> SyncExit.FAILURE
                    else -> SyncExit.SUCCESS
                }
            } catch (e: SecurityException) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return SyncExit.STOPPED
                }
                // Shouldn't be needed - not sure why it doesn't fail
                onSecurityException(account, extras, authority, syncResult)
                persistStatus(syncResult) { recordFailure(account, extras, SyncStatusStore.FailureCategory.PERMISSION) }
                SyncExit.PERMISSION
            } catch (e: CollectionRefreshIncompleteException) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return SyncExit.STOPPED
                }
                // RefreshCollections did not finish: do not reconcile providers, dispatch contact
                // children or record success. Use the existing soft retry/backoff, not a new job.
                // The shared discovery key keeps a forced full listing owed without the extras.
                syncResult.stats.numIoExceptions++
                syncResult.deferRetry()
                persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                SyncExit.INCOMPLETE
            } catch (e: StaleSyncRunException) {
                Thread.interrupted()
                syncResult.fullSyncRequested = false
                Logger.log.info("Sync stopped: its account or integration is no longer current")
                persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                SyncExit.STOPPED
            } catch (e: SyncRunBusyException) {
                // Nothing was read or written. A soft error makes Android repeat this request later.
                Logger.log.info("Sync postponed: an earlier sync of the same data is still running")
                if (SystemSyncPolicy.runWanted()) signalPersistenceRetry(syncResult)
                persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                SyncExit.BUSY
            } catch (e: InterruptedException) {
                // Clear the flag before committing status. An intentional pause or an old
                // account must never enqueue work for a replacement.
                Thread.interrupted()
                if (!SystemSyncPolicy.runWanted()) {
                    syncResult.fullSyncRequested = false
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return SyncExit.STOPPED
                }
                syncResult.fullSyncRequested = !extras.getBoolean(SystemSyncPolicy.EXTRA_INTERRUPTION_RETRY)
                val result = recordFailure(account, extras, SyncStatusStore.FailureCategory.INTERRUPTED)
                if (result == SyncStatusStore.MutationResult.STORAGE_FAILURE) signalPersistenceRetry(syncResult)
                if (result != SyncStatusStore.MutationResult.REJECTED) {
                    SyncStops.listeners.forEach { it() }
                    try {
                        if (SystemSyncPolicy(context).retryInterrupted(extras))
                            syncResult.fullSyncRequested = false
                    } catch (e: RuntimeException) {
                        Logger.log.warning("Could not request interrupted sync retry: ${e.javaClass.simpleName}")
                    }
                }
                return SyncExit.STOPPED
            } catch (e: TemporaryServerErrorException) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return SyncExit.STOPPED
                }
                syncResult.stats.numIoExceptions++
                syncResult.deferRetry()
                persistStatus(syncResult) { recordFailure(account, extras, SyncStatusStore.FailureCategory.NETWORK) }
                SyncExit.SERVER
            } catch (e: ConnectionException) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return SyncExit.STOPPED
                }
                // Android backs off repeated connection failures and can retry on reconnect.
                syncResult.stats.numIoExceptions++
                persistStatus(syncResult) { recordFailure(account, extras, SyncStatusStore.FailureCategory.NETWORK) }
                SyncExit.CONNECTION
            } catch (e: Exception) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return SyncExit.STOPPED
                }
                if (e is ContactsStorageException || e is CalendarStorageException || e is SQLiteException) {
                    Logger.log.log(Level.SEVERE, "Couldn't prepare local journals", e)
                    syncResult.databaseError = true
                }

                // A TLS alert about the client certificate gets its own notification below instead.
                certificateAlerts.record(LoginFailureMessagePolicy.clientCertificateAlert(e))
                if (certificateAlerts.current == null) {
                    val syncPhase = R.string.sync_phase_journals
                    val title = context.getString(syncErrorTitle, account.name)

                    notificationManager.setThrowable(e, authority)

                    val detailsIntent = notificationManager.detailsIntent
                    notificationManager.setAccount(account, accountCreationId)
                    if (e is UnauthorizedException) notificationManager.setSessionUsed(account, sessionUsed)
                    if (e !is UnauthorizedException) {
                        detailsIntent.putExtra(DebugInfoActivity.KEY_PHASE, syncPhase)
                    }

                    notificationManager.notify(title, context.getString(syncPhase))
                }
                persistStatus(syncResult) { recordFailure(account, extras, failureCategory(e)) }
                SyncExit.FAILURE
            } catch (e: OutOfMemoryError) {
                if (!SystemSyncPolicy.runWanted()) {
                    persistStatus(syncResult) { finishWithoutOutcome(account, extras) }
                    return SyncExit.STOPPED
                }
                val syncPhase = R.string.sync_phase_journals
                val title = context.getString(syncErrorTitle, account.name)
                notificationManager.setThrowable(e, authority)
                notificationManager.setAccount(account, accountCreationId)
                notificationManager.notify(title, context.getString(syncPhase))
                persistStatus(syncResult) { recordFailure(account, extras, SyncStatusStore.FailureCategory.UNKNOWN) }
                SyncExit.FAILURE
            }

            if (SystemSyncPolicy.runWanted()) {
                val certificate = certificateAlerts.current
                if (certificate != null)
                    SyncNotification.notifyClientCertificate(context, account, accountCreationId, certificate)
                else if (succeeded)
                    SyncNotification.cancelClientCertificate(context, account)
            }

            // Notes has no sync authority, so a finished adapter sync is its periodic trigger. The
            // coordinator collapses adapters finishing together into one run, and a manual sync
            // dispatches Notes itself, so only uncorrelated (system-scheduled) syncs piggyback.
            // A calendar wake syncs calendars only.
            if (SystemSyncPolicy.runWanted() && syncRequestId(extras) == null && accountCreationId != null &&
                !extras.containsKey(EXTRA_CALENDAR_WAKE)) {
                NotesSyncCoordinator.piggybackAfterAdapterSync(context, account, accountCreationId)
            }
            return exit
        }

        protected open fun recordSuccess(account: Account, extras: Bundle): SyncStatusStore.MutationResult {
            val service = outcomeService ?: return SyncStatusStore.MutationResult.RECORDED
            val attemptId = syncAttempt(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            val identity = syncMainIdentity(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            return SyncStatusStore(context).recordSuccessResult(
                identity, service, attemptId, syncRequestId(extras), System.currentTimeMillis())
        }

        protected open fun recordFailure(account: Account, extras: Bundle, category: SyncStatusStore.FailureCategory): SyncStatusStore.MutationResult {
            val service = outcomeService ?: return SyncStatusStore.MutationResult.RECORDED
            val attemptId = syncAttempt(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            val identity = syncMainIdentity(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            return SyncStatusStore(context).recordFailureResult(
                identity, service, attemptId, syncRequestId(extras), category, System.currentTimeMillis())
        }

        protected open fun finishWithoutOutcome(account: Account, extras: Bundle): SyncStatusStore.MutationResult {
            val service = outcomeService ?: return SyncStatusStore.MutationResult.REJECTED
            val attemptId = syncAttempt(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            val identity = syncMainIdentity(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            return SyncStatusStore(context).finishWithoutOutcomeResult(identity, service, attemptId)
        }

        private fun dropUnstartedRequest(extras: Bundle): SyncStatusStore.MutationResult {
            val service = outcomeService ?: return SyncStatusStore.MutationResult.REJECTED
            val requestId = syncRequestId(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            val identity = syncMainIdentity(extras) ?: return SyncStatusStore.MutationResult.REJECTED
            return SyncStatusStore(context).dropUnstartedRequest(identity, service, requestId)
        }

        private fun recordCompletedOutcome(account: Account, extras: Bundle, before: SyncCompletionSnapshot, result: SyncResult, forceFailure: Boolean = false) {
            val after = snapshot(result)
            persistCompletedOutcomeAtAdapterBoundary(
                classifyCompletedOutcome(before, after, forceFailure),
                { recordFailure(account, extras, it) },
                { recordSuccess(account, extras) },
                { finishWithoutOutcome(account, extras) },
                { signalPersistenceRetry(result) },
            )
        }

        private fun persistStatus(result: SyncResult, write: () -> SyncStatusStore.MutationResult) {
            if (write() == SyncStatusStore.MutationResult.STORAGE_FAILURE) {
                signalPersistenceRetry(result)
            }
        }

        protected fun signalPersistenceRetry(result: SyncResult) {
            result.stats.numIoExceptions++
            result.deferRetry()
        }

        private fun failureCategory(error: Exception) = when (error) {
            is UnauthorizedException -> SyncStatusStore.FailureCategory.AUTHENTICATION
            is ContactsStorageException, is CalendarStorageException, is SQLiteException -> SyncStatusStore.FailureCategory.STORAGE
            else -> SyncStatusStore.FailureCategory.UNKNOWN
        }

        private fun snapshot(result: SyncResult) =
            SyncCompletionSnapshot(
                result.stats.numAuthExceptions,
                result.stats.numIoExceptions,
                result.stats.numParseExceptions,
                result.stats.numConflictDetectedExceptions,
                result.databaseError,
                result.fullSyncRequested,
                result.stats.numSkippedEntries,
            )

        override fun onSecurityException(account: Account, extras: Bundle, authority: String, syncResult: SyncResult) {
            Logger.log.log(Level.WARNING, "Security exception when opening content provider for $authority")
            syncResult.databaseError = true
            // Without provider access Android calls this instead of onPerformSync. The request must not
            // stay open, or it still reads as waiting after access is granted. A started attempt records itself.
            if (syncAttempt(extras) == null) persistStatus(syncResult) { dropUnstartedRequest(extras) }

            // The address book adapter names no service of its own.
            val type = SystemSyncPolicy.Type.entries.firstOrNull { it.name == outcomeService?.name }
                ?: SystemSyncPolicy.Type.CONTACTS
            val intent = AppRoutes.owner(context, account)?.let { AppRoutes.sync(context, it, type) }
                ?: AppRoutes.active(context, AppRoutes.Page.SYNC)

            val notify = NotificationUtils.newBuilder(context, NotificationUtils.CHANNEL_SYNC_ERRORS)
                    .setSmallIcon(R.drawable.ic_error_light)
                    .setLargeIcon(App.getLauncherBitmap(context))
                    .setContentTitle(context.getString(R.string.sync_error_permissions))
                    .setContentText(context.getString(R.string.sync_error_permissions_text))
                    .setContentIntent(PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
                    .setCategory(NotificationCompat.CATEGORY_ERROR)
                    .setAutoCancel(true)
                    .build()
            NotificationUtils.notify(context, Constants.NOTIFICATION_PERMISSIONS, notify)
        }

        protected fun checkSyncConditions(settings: AccountSettings): Boolean = syncConditionsAllow(context, settings)

        inner class RefreshCollections internal constructor(
            private val account: Account,
            private val serviceType: CollectionInfo.Type,
            private val forceRefresh: Boolean = false,
        ) {
            private val context: Context

            init {
                context = getContext()
            }

            @Throws(InvalidAccountException::class)
            internal fun run() {
                Logger.log.info("Refreshing " + serviceType + " collections of service #" + serviceType.toString() + if (forceRefresh) " (forced)" else "")

                // The generation this refresh writes for, read with the settings (and session) it uses.
                val creationId = AccountManager.get(context).getUserData(account, AccountSettings.KEY_CREATION_ID)
                    ?.takeIf { it.isNotBlank() }
                val settings = AccountSettings(context, account)
                HttpClient.Builder(context, settings).setForeground(false).build().use { httpClient ->
                    CollectionListRefresh.run(context, account, settings, httpClient.okHttpClient, forceRefresh, creationId,
                        SystemSyncPolicy.Companion::runWanted)
                }
            }
        }
    }

    companion object {
        // Shared by all adapters: Android can start the next sync on a new service, with a new adapter.
        private val exclusiveRuns = ExclusiveSyncRuns()

        val collectionLastFetchMap: java.util.concurrent.ConcurrentHashMap<String, Long>
            get() = CollectionListRefresh.collectionLastFetchMap
    }
}

/** Wi-Fi-only sync restriction used by the adapters; Notes runs decide with NotesNetwork. */
internal fun syncConditionsAllow(context: Context, settings: AccountSettings): Boolean =
    !settings.syncWifiOnly || wifiOnlySyncAllowed(settings.syncWifiOnlySSID) { onConnectedWifi(context) }

/**
 * Android hides the WiFi network name from apps without location access, which this app does not
 * request, so a saved network name can never be matched (#971). It keeps automatic runs blocked,
 * without reading the network, until the person removes it in Settings.
 */
internal fun wifiOnlySyncAllowed(savedNetworkName: String?, onConnectedWifi: () -> Boolean): Boolean {
    if (savedNetworkName != null) {
        Logger.log.info("A WiFi network name is saved and cannot be checked, stopping")
        return false
    }
    return onConnectedWifi()
}

private fun onConnectedWifi(context: Context): Boolean {
    val network = (context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager)?.activeNetworkInfo
    if (network == null) {
        Logger.log.info("No network available, stopping")
        return false
    }
    if (network.type != ConnectivityManager.TYPE_WIFI || !network.isConnected) {
        Logger.log.info("Not on connected WiFi, stopping")
        return false
    }
    return true
}

internal fun putSyncAttempt(extras: Bundle, attemptId: String) = extras.putString(SyncStatusStore.EXTRA_SYNC_ATTEMPT, attemptId)
internal fun syncAttempt(extras: Bundle): String? = extras.getString(SyncStatusStore.EXTRA_SYNC_ATTEMPT)?.takeIf { it.isNotBlank() }
internal fun putSyncMainIdentity(extras: Bundle, identity: SyncStatusStore.MainIdentity) =
    extras.putString(SyncStatusStore.EXTRA_SYNC_MAIN_IDENTITY, identity.storageKey)
internal fun syncMainIdentity(extras: Bundle): SyncStatusStore.MainIdentity? =
    SyncStatusStore.identityFromStorageKey(extras.getString(SyncStatusStore.EXTRA_SYNC_MAIN_IDENTITY))
