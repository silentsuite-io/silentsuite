/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.CalendarContract
import android.provider.ContactsContract
import android.util.AtomicFile
import androidx.annotation.VisibleForTesting
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import at.bitfire.ical4android.TaskProvider
import io.silentsuite.sync.App
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.externalcaldav.UnsentDrafts
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalContact
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.resource.LocalTask
import io.silentsuite.sync.resource.UPLOAD_MARKER_PATTERN
import io.silentsuite.sync.resource.pendingUpload
import io.silentsuite.sync.ui.CurrentAccountSignOutCoordinator
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * One sign-out for the web home: the native screen asks the only question and does the whole teardown. The page
 * speaks only before that screen covers it: it opens the review with its own unsynced count (null: unknown) and,
 * on a row without a shared session, its own token, which is used for nothing but its logout on the row's server.
 *
 * Nothing here is a permit. The review is kept in memory; the marker on disk names only the row and its profile,
 * so that an interrupted sign-out asks again (row still there) or finishes its cleanup (row gone).
 */
internal object DeviceSignOut {
    data class Review(val row: ExactAccountIdentity, val profile: String, val webCount: Long?, val webToken: String?)

    data class Marker(
        val row: ExactAccountIdentity,
        val profile: String,
        val generation: Long,
        val notesClearing: Boolean = false,
    )

    /** Main thread only. */
    private val reviews = mutableMapOf<ExactAccountIdentity, Review>()
    private val syncFirst = mutableSetOf<Pair<ExactAccountIdentity, String>>()

    /** The marker's profile for a row that never had one, for example on another server. No real name is empty. */
    internal const val NO_PROFILE = ""
    private const val MARKER_FILE = "device_sign_out_v1"
    private const val WEB_LOGOUT_MS = 5_000L
    /** The hosted Billing API, whose session cookie the web home holds; only hosted rows have one. */
    internal const val HOSTED_BILLING_URL = "https://api.silentsuite.io/auth/session"

    fun putReview(review: Review) { reviews[review.row] = review }

    /**
     * The one entry to the device sign-out question, main thread. [webCount] null: the page's changes are unknown.
     * Only the tap on that native question can remove anything.
     */
    fun open(context: android.content.Context, review: Review): Boolean {
        val profile = WebCalendar.get().enabledProfile(review.row)?.takeIf { it.name == review.profile } ?: return false
        val target = Marker(review.row, profile.name, profile.generation)
        putReview(review)
        return runCatching {
            context.startActivity(DeviceSignOutActivity.newIntent(context, target))
        }.onFailure { dropReview(review.row) }.isSuccess
    }

    /**
     * Opens the same question for any set-up row without its page, main thread: from a notification, or when the
     * page cannot run. False when this row cannot be signed out this way now; nothing was opened then.
     */
    fun start(context: Context, row: ExactAccountIdentity): Boolean {
        val target = target(row) ?: return false
        if (!ready(context, row)) return false
        dropReview(row)
        return runCatching {
            context.startActivity(DeviceSignOutActivity.newIntent(context, target))
        }.isSuccess
    }

    /**
     * What signing out [row] would remove from the web app: its one live profile, kept data included, or
     * [NO_PROFILE]. Null while that is unclear. An unreadable ledger can hold unsent edits and is never "none".
     */
    fun target(row: ExactAccountIdentity): Marker? {
        val calendar = WebCalendar.get()
        if (!calendar.current(row)) return null
        val live = calendar.records()?.filter { it.owner == row && it.live } ?: return null
        if (live.isEmpty()) return Marker(row, NO_PROFILE, 0)
        return live.singleOrNull()?.takeIf { it.allowsCalendar || it.state == WebCalendarProfileState.KEPT }
            ?.let { Marker(row, it.name, it.generation) }
    }

    /** The exact row still exists and finished setup, so its removal is a sign-out and not a setup cancellation. */
    fun ready(context: Context, row: ExactAccountIdentity): Boolean {
        val manager = AccountManager.get(context)
        val account = Account(row.name, row.type)
        return ExactAccountRouting.validate(account, row.creationId, App.accountType, manager) != null &&
            App.postLoginBootstrapSucceeded &&
            AccountSettings.setupState(manager, account, PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.COMPLETE
    }

    fun review(row: ExactAccountIdentity): Review? = reviews[row]
    fun dropReview(row: ExactAccountIdentity) { reviews.remove(row) }

    fun requestSyncFirst(row: ExactAccountIdentity, profile: String) { syncFirst += row to profile }
    /** Taken once by the resumed home of that exact row and profile. */
    fun takeSyncFirst(row: ExactAccountIdentity, profile: String): Boolean = syncFirst.remove(row to profile)

    // Marker

    private fun markerFile(context: Context) = AtomicFile(File(context.noBackupFilesDir, MARKER_FILE))

    @Synchronized
    fun readMarker(context: Context): Marker? = runCatching {
        val file = markerFile(context)
        if (!file.baseFile.exists()) return null
        val json = JSONObject(String(file.readFully(), Charsets.UTF_8))
        Marker(ExactAccountIdentity(json.getString("type"), json.getString("name"), json.getString("creationId")),
            json.getString("profile"), json.getLong("generation"), json.optBoolean("notesClearing"))
    }.getOrNull()

    @Synchronized
    fun writeMarker(context: Context, marker: Marker): Boolean = runCatching {
        val file = markerFile(context)
        val stream = file.startWrite()
        try {
            stream.write(JSONObject().put("type", marker.row.type).put("name", marker.row.name)
                .put("creationId", marker.row.creationId).put("profile", marker.profile)
                .put("generation", marker.generation).put("notesClearing", marker.notesClearing)
                .toString().toByteArray(Charsets.UTF_8))
            file.finishWrite(stream)
        } catch (e: Exception) {
            file.failWrite(stream)
            throw e
        }
        readMarker(context) == marker
    }.getOrDefault(false)

    @Synchronized
    fun deleteMarker(context: Context, row: ExactAccountIdentity) {
        if (readMarker(context)?.row == row) markerFile(context).delete()
        EngineHost.forget(context)
    }

    // Phone copies

    /**
     * The types the review counts. A paused type keeps its copies (switching to web-only deletes nothing), so a
     * web-only type is skipped only when it has been web-only since setup and Android never held a copy (its
     * provider may not even be readable, for example a task app whose permission was never granted). A pause that
     * has not finished and unreadable modes count the type.
     */
    @VisibleForTesting
    internal fun countedTypes(snapshot: SystemSyncPolicy.Snapshot?): Set<SystemSyncPolicy.Type> =
        SystemSyncPolicy.Type.values().filterTo(mutableSetOf()) { type ->
            val effective = snapshot?.takeIf { it.readable }?.types?.get(type)
            effective == null || effective.mode.allowsAndroid || effective.waiting || !effective.webFromSetup
        }

    /**
     * One key per local copy of [row] that removing the account would drop and that has not been sent: dirty or
     * deleted rows of every calendar, task list and address book the row owns in a [countedTypes] type, recurring
     * exceptions included, rows whose upload was interrupted (no longer dirty, but still marked), and connected-calendar
     * changes that wait or were kept back. Null when any provider that exists, or a kept change, cannot be read.
     */
    fun nativeKeys(context: Context, row: ExactAccountIdentity, only: SystemSyncPolicy.Type? = null): Set<String>? = runCatching {
        val resolver = context.contentResolver
        val account = Account(row.name, row.type)
        val counted = if (only != null) setOf(only) else countedTypes(runCatching { SystemSyncPolicy(context).read(account, row.creationId) }.getOrNull())
        val keys = mutableSetOf<String>()
        fun collect(prefix: String, uri: Uri, selection: String, args: Array<String>?) {
            resolver.query(uri, arrayOf("_id"), selection, args, null)!!.use { cursor ->
                while (cursor.moveToNext()) keys += "$prefix:${cursor.getLong(0)}"
            }
        }
        fun asAdapter(uri: Uri, owner: Account, paramName: String = "account_name", paramType: String = "account_type") =
            uri.buildUpon().appendQueryParameter("caller_is_syncadapter", "true")
                .appendQueryParameter(paramName, owner.name).appendQueryParameter(paramType, owner.type).build()

        val calendars = mutableMapOf<Long, Boolean>()
        if (SystemSyncPolicy.Type.CALENDAR in counted) resolver.query(asAdapter(CalendarContract.Calendars.CONTENT_URI, account), arrayOf(CalendarContract.Calendars._ID, CalendarContract.Calendars.CAL_SYNC3),
            "${CalendarContract.Calendars.ACCOUNT_NAME}=? AND ${CalendarContract.Calendars.ACCOUNT_TYPE}=?",
            arrayOf(row.name, row.type), null)!!.use {
                while (it.moveToNext()) calendars[it.getLong(0)] = it.getString(1) == LocalCalendar.HOSTED_MARKER
            }
        for ((calendar, hosted) in calendars) {
            // A connected calendar's row holds a change that was kept back, or its operation until it is confirmed.
            val kept = if (hosted) " OR ${CalendarContract.Events.SYNC_DATA4} LIKE 'held:%' OR ${CalendarContract.Events.SYNC_DATA5} IS NOT NULL" else ""
            collect("cal", asAdapter(CalendarContract.Events.CONTENT_URI, account),
                "${CalendarContract.Events.CALENDAR_ID}=? AND (${CalendarContract.Events.DELETED}!=0 OR " +
                    "${pendingUpload(CalendarContract.Events.DIRTY, LocalEvent.COLUMN_UPLOAD)}$kept)",
                arrayOf(calendar.toString(), UPLOAD_MARKER_PATTERN))
        }
        val manager = AccountManager.get(context)
        for (child in manager.getAccountsByType(App.addressBookAccountType)) {
            if (SystemSyncPolicy.Type.CONTACTS !in counted) break
            if (manager.getUserData(child, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_NAME) != row.name ||
                manager.getUserData(child, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_TYPE) != row.type) continue
            collect("con", asAdapter(ContactsContract.RawContacts.CONTENT_URI, child,
                ContactsContract.RawContacts.ACCOUNT_NAME, ContactsContract.RawContacts.ACCOUNT_TYPE),
                "${ContactsContract.RawContacts.DELETED}!=0 OR ${pendingUpload(ContactsContract.RawContacts.DIRTY, LocalContact.COLUMN_UPLOAD)}",
                arrayOf(UPLOAD_MARKER_PATTERN))
            collect("grp", asAdapter(ContactsContract.Groups.CONTENT_URI, child,
                ContactsContract.Groups.ACCOUNT_NAME, ContactsContract.Groups.ACCOUNT_TYPE),
                "${ContactsContract.Groups.DIRTY}!=0 OR ${ContactsContract.Groups.DELETED}!=0", null)
        }
        for (provider in TaskProvider.ProviderName.values()) {
            if (SystemSyncPolicy.Type.TASKS !in counted) break
            // A task app that is not installed holds no copy.
            if (context.packageManager.resolveContentProvider(provider.authority, 0) == null) continue
            collect("task:${provider.authority}",
                asAdapter(Uri.parse("content://${provider.authority}/tasks"), account),
                "_deleted!=0 OR ${pendingUpload("_dirty", LocalTask.COLUMN_UPLOAD)}", arrayOf(UPLOAD_MARKER_PATTERN))
        }
        val server = manager.getUserData(account, AccountSettings.KEY_URI)?.toHttpUrlOrNull()?.toString()
        keys += UnsentDrafts.keys(context, row.name, server, row.creationId)
        keys
    }.getOrNull()

    // Sync first

    /** Requests the syncs Sync first stands for: the row's system copies, and its native Notes when it owns them. */
    fun requestSyncs(context: Context, row: ExactAccountIdentity) {
        val account = Account(row.name, row.type)
        io.silentsuite.sync.syncadapter.requestSync(context, account, userInitiated = true)
        runCatching {
            io.silentsuite.sync.notes.NativeNotesCustody.acquire(context, account, row.creationId)?.use {
                io.silentsuite.sync.notes.NotesSyncCoordinator.request(context, account, row.creationId,
                    io.silentsuite.sync.notes.NotesSyncPolicy.Trigger.MANUAL)
            }
        }
    }

    /** Returns once no sync of [row] or its address books is active or pending, after at most 30 s. Off main. */
    fun awaitSyncs(context: Context, row: ExactAccountIdentity) {
        val manager = AccountManager.get(context)
        val until = android.os.SystemClock.elapsedRealtime() + 30_000L
        while (android.os.SystemClock.elapsedRealtime() < until) {
            val owned = runCatching {
                manager.getAccountsByType(App.addressBookAccountType).filter {
                    manager.getUserData(it, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_NAME) == row.name &&
                        manager.getUserData(it, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_TYPE) == row.type
                } + Account(row.name, row.type)
            }.getOrDefault(listOf(Account(row.name, row.type)))
            val busy = runCatching { ContentResolver.getCurrentSyncs().any { it.account in owned } }.getOrDefault(false) ||
                owned.any { account ->
                    listOf(CalendarContract.AUTHORITY, ContactsContract.AUTHORITY, App.addressBooksAuthority).any {
                        runCatching { ContentResolver.isSyncPending(account, it) }.getOrDefault(false)
                    }
                }
            if (!busy) return
            Thread.sleep(1_000L)
        }
    }

    // Recovery with the row gone

    /**
     * A sign-out was interrupted after its row was removed: finish the cleanup only, which deletes no user change.
     * Called from App.onCreate. A same-name row of another generation is never touched.
     */
    fun finishIfRowGone(context: Context): Thread? {
        val marker = readMarker(context) ?: return null
        val row = marker.row
        val manager = AccountManager.get(context)
        val present = runCatching {
            manager.getAccountsByType(row.type).any {
                it.name == row.name && manager.getUserData(it, AccountSettings.KEY_CREATION_ID).let { id ->
                    id.isNullOrBlank() || id == row.creationId
                }
            }
        }.getOrNull() ?: return null
        if (present) return null
        return Thread {
            runCatching {
                if (!departProfile(context, marker)) return@Thread
                if (marker.profile != NO_PROFILE)
                    ReminderDelivery.disable(context.applicationContext, ReminderDelivery.Owner(row, marker.profile))
                val account = Account(row.name, row.type)
                val store = SyncStatusStore(context)
                val identity = store.identity(account, row.creationId)
                fun replaced() = account in manager.getAccountsByType(row.type)
                // Android may have missed the removal callback. Never infer a legacy book's owner across a sign-in.
                for (child in manager.getAccountsByType(App.addressBookAccountType)) {
                    val book = LocalAddressBook(context, child, null)
                    if (book.mainAccountOrNull != account) continue
                    val owner = manager.getUserData(child, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_IDENTITY)
                    if (owner != identity.storageKey && (!owner.isNullOrBlank() || replaced())) continue
                    book.delete()
                    if (child in manager.getAccountsByType(child.type)) return@Thread
                }
                // Cache storage is name-scoped, but status and the active selection belong to the exact generation.
                if (!replaced()) io.silentsuite.sync.EtebaseLocalCache.clearUserCache(context, row.name)
                if (!store.clear(identity)) return@Thread
                if (!io.silentsuite.sync.ui.ActiveAccountManager.clearIfActive(context, row.name, row.creationId)) return@Thread
                if (!replaced() && !BackgroundRefresh.set(context.applicationContext, false)) return@Thread
                deleteMarker(context, row)
            }.onFailure { Logger.log.warning("Sign-out cleanup will retry at startup: ${it.javaClass.name}") }
        }.apply { start() }
    }

    // Sessions (D4)

    /**
     * True when the web token and billing session, where they existed, were confirmed ended (2xx or 401). The main
     * row's session is awaited by the sign-out coordinator. Runs off the main thread.
     */
    fun endSessions(context: Context, row: ExactAccountIdentity, review: Review?, server: String?, cookies: String?): Boolean {
        var ended = true
        val base = (server ?: Constants.etebaseServiceUrl).trimEnd('/')
        review?.webToken?.let { token ->
            ended = post(Request.Builder().url("$base/api/v1/authentication/logout/")
                .header("Authorization", "Token $token").header("Accept", "application/msgpack")
                .post(ByteArray(0).toRequestBody()).build()) && ended
        }
        cookies?.takeIf(String::isNotBlank)?.let { cookie ->
            ended = post(Request.Builder().url(HOSTED_BILLING_URL).header("Cookie", cookie)
                .header("X-Requested-With", "XMLHttpRequest").delete().build()) && ended
        }
        return ended
    }

    /** Tests answer from a fake server. */
    @VisibleForTesting
    internal var client: () -> okhttp3.OkHttpClient = { HttpClient.sharedClient }

    private fun post(request: Request): Boolean = runCatching {
        client().newBuilder().callTimeout(WEB_LOGOUT_MS, TimeUnit.MILLISECONDS).followRedirects(false)
            .build().newCall(request).execute().use { it.isSuccessful || it.code == 401 }
    }.getOrDefault(false)

    // Profile (D5)

    enum class ProfileStep { DELETE_KEPT, DONE, LEAVE, RETRY }

    /**
     * What D5 does with the record found under the marker's profile name and generation, after a verified read.
     * Only the marker's exact owner is ever deleted; a profile rebound to another generation is left alone.
     */
    @VisibleForTesting
    fun decide(records: List<WebCalendarProfile>?, marker: Marker): ProfileStep {
        records ?: return ProfileStep.RETRY
        val record = records.singleOrNull { it.name == marker.profile && it.generation == marker.generation }
            ?: return ProfileStep.DONE
        val exact = record.owner == marker.row
        return when {
            exact && record.state == WebCalendarProfileState.KEPT -> ProfileStep.DELETE_KEPT
            exact && record.state == WebCalendarProfileState.DELETE -> ProfileStep.DONE
            // The departure was not reconciled (a save that failed silently): keep the marker and retry.
            exact && (record.state == WebCalendarProfileState.ACTIVE ||
                record.state == WebCalendarProfileState.ASKING_ACTIVE) -> ProfileStep.RETRY
            else -> ProfileStep.LEAVE
        }
    }

    /** D5, off the main thread; the ledger and WebView calls run on the main thread. False: keep the marker. */
    fun departProfile(context: Context, marker: Marker): Boolean = onMain {
        val calendar = WebCalendar.get()
        calendar.reconcileRows()
        when (decide(calendar.records(), marker)) {
            ProfileStep.RETRY -> false
            ProfileStep.DONE, ProfileStep.LEAVE -> true
            ProfileStep.DELETE_KEPT -> {
                val record = calendar.records()?.single { it.name == marker.profile && it.generation == marker.generation }
                val deleted = record != null && calendar.deleteKept(record.offer()) &&
                    decide(calendar.records(), marker) == ProfileStep.DONE
                // The early wipe is best effort and never gates the marker: the DELETE record already makes the
                // next start delete the whole profile directory, and a retry would find DONE and not wipe again,
                // so keeping the marker would only hold back the rest of the cleanup (reminders, cache, active row).
                if (deleted && !wipeProfile(marker.profile))
                    Logger.log.warning("Could not wipe a departed web profile now; it is deleted at the next start")
                deleted
            }
        }
    }

    /** Cookies and storage of a profile no view uses any more; its directory goes at the next start. */
    private fun wipeProfile(name: String): Boolean = runCatching {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return@runCatching true
        val profile = ProfileStore.getInstance().getProfile(name) ?: return@runCatching true
        profile.cookieManager.removeAllCookies(null)
        profile.cookieManager.flush()
        profile.webStorage.deleteAllData()
        true
    }.getOrElse { e ->
        Logger.log.warning("Web profile wipe failed: ${e.javaClass.name}")
        false
    }

    /** Billing session cookies of [profile], read before its wipe; main thread. */
    fun billingCookies(profile: String): String? = runCatching {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return@runCatching null
        ProfileStore.getInstance().getProfile(profile)?.cookieManager?.getCookie(HOSTED_BILLING_URL)
    }.getOrNull()

    private fun <T> onMain(block: () -> T): T {
        if (Looper.myLooper() == Looper.getMainLooper()) return block()
        var result: Result<T>? = null
        val done = CountDownLatch(1)
        Handler(Looper.getMainLooper()).post { result = runCatching(block); done.countDown() }
        done.await()
        return result!!.getOrThrow()
    }

    /** The coordinator's device seams for [row] bound to [profile] (generation [generation]). */
    class Seams(private val context: Context, private val row: ExactAccountIdentity,
                private val profile: String, private val generation: Long) : CurrentAccountSignOutCoordinator.DeviceSeams {
        private val marker get() = Marker(row, profile, generation)
        private val server = runCatching {
            AccountManager.get(context).getUserData(Account(row.name, row.type), AccountSettings.KEY_URI)
        }.getOrNull()
        @Volatile private var cookies: String? = null

        // The question was asked about this profile; another profile bound to the row since then refuses (ask
        // again), so a new profile is never left outside the cleanup. The ledger is read directly (not the
        // enabled profile, which is also absent when WebView or the bundle is unavailable), so an unreadable
        // ledger refuses and only a ledger without another live profile of the row proves nothing new is bound.
        override fun writeMarker(main: ExactAccountIdentity) = main == row && stillBound() &&
            DeviceSignOut.writeMarker(context, marker)
        private fun ownServer() = DeviceSignOut.onMain { WebCalendar.get().records() }.orEmpty()
            .any { it.name == profile && it.generation == generation && it.server != null }
        private fun stillBound() = runCatching {
            DeviceSignOut.onMain { WebCalendar.get().records() }!!.filter { it.owner == row && it.live }
                .all { it.name == profile && it.generation == generation }
        }.getOrDefault(false)
        override fun markNotesClearing(main: ExactAccountIdentity) = main == row &&
            writeMarker(context, marker.copy(notesClearing = true))
        override fun nativeKeys(main: ExactAccountIdentity) = DeviceSignOut.nativeKeys(context, main)
        override fun endSessions(main: ExactAccountIdentity): Boolean {
            // An account on the user's own server has one session, which the coordinator ends with the
            // account's own HTTPS client. Its page holds no token, and the hosted service is never asked.
            if (ownServer()) return true
            cookies = DeviceSignOut.onMain { DeviceSignOut.billingCookies(profile) }
            val review = DeviceSignOut.onMain { DeviceSignOut.review(main)?.takeIf { it.profile == profile } }
            // Recovery and process death can leave us unable to verify a separate web session.
            val ended = DeviceSignOut.endSessions(context, main, review, server, cookies)
            return ended && (review != null || profile == NO_PROFILE)
        }
        override fun departProfile(main: ExactAccountIdentity) = DeviceSignOut.departProfile(context, marker)
        override fun disableReminders(main: ExactAccountIdentity) {
            if (profile != NO_PROFILE)
                ReminderDelivery.disable(context.applicationContext, ReminderDelivery.Owner(main, profile))
        }
        override fun deleteMarker(main: ExactAccountIdentity) {
            DeviceSignOut.deleteMarker(context, main)
            DeviceSignOut.onMain { DeviceSignOut.dropReview(main) }
        }
    }
}
