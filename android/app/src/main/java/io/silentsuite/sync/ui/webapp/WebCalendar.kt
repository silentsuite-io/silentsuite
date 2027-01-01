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
import android.accounts.OnAccountsUpdateListener
import android.app.Activity
import android.app.ActivityManager
import android.content.Intent
import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.annotation.MainThread
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import androidx.annotation.VisibleForTesting
import androidx.webkit.WebViewCompat
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.Constants
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import java.io.File

internal class WebCalendar @VisibleForTesting internal constructor(private val context: Context) {
    enum class Availability {
        AVAILABLE, BUILD_DISABLED, MISSING_BUNDLE, UNSUPPORTED_WEBVIEW, HOSTED_ACCOUNT_REQUIRED, UNAVAILABLE
    }

    private val manager = AccountManager.get(context)
    private val ledger = WebCalendarLedgerFile(File(context.noBackupFilesDir, "web_profiles"))
    private val views = mutableMapOf<String, MutableSet<WebAppActivity>>()
    private val accounts = object : WebCalendarProfiles.Accounts {
        override fun identities() = manager.getAccountsByType(App.accountType).mapNotNull { account ->
            manager.getUserData(account, AccountSettings.KEY_CREATION_ID)?.takeIf { it.isNotBlank() }?.let {
                ExactAccountIdentity(account.type, account.name, it)
            }
        }

        override fun current(row: ExactAccountIdentity) =
            ExactAccountRouting.validate(row.account(), row.creationId, App.accountType, manager) != null

        override fun consent(row: ExactAccountIdentity): String? =
            manager.getUserData(row.account(), AccountSettings.KEY_WEB_CALENDAR_ENABLED)

        override fun writeConsent(row: ExactAccountIdentity, value: String?) =
            AccountSettings.writeVerified(manager, row.account(), AccountSettings.KEY_WEB_CALENDAR_ENABLED, value)

        override fun server(row: ExactAccountIdentity) = customServer(row, null)?.base?.toString()
    }
    private val profiles = WebCalendarProfiles(ledger::read, ledger::save, accounts, ::closeViews)
    private val listener = OnAccountsUpdateListener { reconcileRows() }

    fun bundle(): WebAppBundle? {
        val fixture = if (BuildConfig.DEBUG) WebAppActivity.assetsOverride else null
        return WebAppBundle.load(fixture ?: context.assets)
    }

    fun canOpenInBuild(): Boolean = WebHomeBuildFlag.allowsEntry()

    fun availability(row: ExactAccountIdentity): Availability =
        if (canOpenInBuild()) availability(row, bundle()) else Availability.BUILD_DISABLED

    fun availability(row: ExactAccountIdentity, bundle: WebAppBundle?): Availability =
        webCalendarOperation(Availability.UNAVAILABLE) {
            when {
                !canOpenInBuild() -> Availability.BUILD_DISABLED
                bundle == null -> Availability.MISSING_BUNDLE
                !supportsProfiles() -> Availability.UNSUPPORTED_WEBVIEW
                !accounts.current(row) -> Availability.UNAVAILABLE
                !WebAppAccountBinding.isHostedAccount(
                    manager.getUserData(row.account(), AccountSettings.KEY_URI),
                    Constants.etebaseServiceUrl,
                    bundle.syncServerOrigin,
                ) && customServer(row, bundle) == null -> Availability.HOSTED_ACCOUNT_REQUIRED
                else -> Availability.AVAILABLE
            }
        }

    // Background delivery and the recovery screen must check consent without constructing a WebView.
    fun reminderProfile(row: ExactAccountIdentity): WebCalendarProfile? =
        if (canOpenInBuild()) profiles.enabledProfile(row) else null
    // Transfer workers need the exact consent check without initializing WebView off the main thread.
    internal fun transferProfileCurrent(row: ExactAccountIdentity, profile: String): Boolean =
        webCalendarOperation(false) { profiles.enabledProfile(row)?.name == profile }

    fun enabledProfile(row: ExactAccountIdentity): WebCalendarProfile? =
        if (canOpenInBuild()) enabledProfile(row, bundle()) else null

    fun enabledProfile(row: ExactAccountIdentity, bundle: WebAppBundle?): WebCalendarProfile? =
        webCalendarOperation(null) {
            profiles.enabledProfile(row) { availability(row, bundle) == Availability.AVAILABLE }
        }

    @MainThread
    fun enable(row: ExactAccountIdentity): Boolean = webCalendarOperation(false) {
        // The user confirmed deleting this profile and it cannot open again. Startup releases its Notes
        // only once WebView has dropped it, and turning the web screens on again must not wait for that.
        profiles.records().filter { it.owner == row && !it.live }.forEach(::releaseDeletedNotesProfile)
        profiles.enable(row) {
            availability(row) == Availability.AVAILABLE &&
                AccountSettings.notesEditor(manager, row.account(), row.creationId) == NotesEditor.NATIVE
        }
    }

    @MainThread
    fun recover(offer: WebCalendarOffer, row: ExactAccountIdentity): Boolean = webCalendarOperation(false) {
        profiles.recover(offer, row) { availability(row) == Availability.AVAILABLE }.also { recovered ->
            if (recovered) WebCalendarNotice.clear(context, offer.profileName)
        }
    }

    @MainThread
    fun deleteKept(offer: WebCalendarOffer): Boolean = webCalendarOperation(false) {
        profiles.deleteKept(offer).also { deleted ->
            if (deleted) WebCalendarNotice.clear(context, offer.profileName)
        }
    }

    @MainThread
    fun beginChoice(row: ExactAccountIdentity, expected: WebCalendarOffer? = null): WebCalendarChoice? =
        webCalendarOperation(null) {
            profiles.beginChoice(row, expected)?.also { WebCalendarNotice.clear(context, it.profile.name) }
        }

    @MainThread
    fun settleChoice(choice: WebCalendarChoice, delete: Boolean): WebCalendarProfile? =
        webCalendarOperation(null) {
            profiles.settleChoice(choice, delete)?.also {
                WebCalendarNotice.clear(context, it.name)
                ReminderDelivery.rebuild(context)
            }
        }

    fun row(account: Account): ExactAccountIdentity? =
        manager.getUserData(account, AccountSettings.KEY_CREATION_ID)?.takeIf { it.isNotBlank() }?.let {
            ExactAccountIdentity(account.type, account.name, it)
        }

    fun current(row: ExactAccountIdentity): Boolean = webCalendarOperation(false) { accounts.current(row) }

    fun matchingRow(profile: WebCalendarProfile): ExactAccountIdentity? = webCalendarOperation(null) {
        accounts.identities().singleOrNull { profile.sameAccount(it) }
    }

    fun ownProfile(row: ExactAccountIdentity): WebCalendarProfile? =
        records()?.singleOrNull { it.owner == row && it.live }

    /** Check the hosted server independently of WebView support. On rollback only the owner qualifies. */
    fun keptFor(row: ExactAccountIdentity, profile: WebCalendarProfile, bundle: WebAppBundle?): Boolean {
        if (profile.state != WebCalendarProfileState.KEPT || !profile.sameAccount(row)) return false
        if (bundle == null) return profile.owner == row
        return webCalendarOperation(false) {
            profile.server == accounts.server(row) &&
                (WebAppAccountBinding.isHostedAccount(manager.getUserData(row.account(), AccountSettings.KEY_URI),
                    Constants.etebaseServiceUrl, bundle.syncServerOrigin) || customServer(row, bundle) != null)
        }
    }

    private fun customServer(row: ExactAccountIdentity, bundle: WebAppBundle?): CustomSyncServer? =
        CustomServerHome.server(manager.getUserData(row.account(), AccountSettings.KEY_URI), bundle)

    fun canReviewKept(row: ExactAccountIdentity, offer: WebCalendarOffer): Boolean {
        if (!current(row)) return false
        val copies = records() ?: return false
        if (copies.any { it.owner == row && it.live && it.state != WebCalendarProfileState.KEPT }) return false
        val kept = copies.singleOrNull(offer::matches) ?: return false
        return keptFor(row, kept, if (canOpenInBuild()) bundle() else null)
    }

    fun allowsRemoval(row: ExactAccountIdentity): Boolean = webCalendarOperation(false) {
        !accounts.current(row) || profiles.records().none { it.owner == row && it.live }
    }

    // A null result means the ledger was unreadable. Callers which remove accounts must refuse.
    fun records(): List<WebCalendarProfile>? = webCalendarOperation(null, profiles::records)

    @MainThread
    fun reconcileRows() {
        webCalendarOperation(Unit) {
            profiles.reconcileRows()
            ReminderDelivery.rebuild(context)
            postKeptNotices()
        }
    }

    /**
     * Restores the web-home profile of an account made by the web sign-in when consent was
     * interrupted, following [io.silentsuite.sync.ui.setup.SharedSessionRows.profileAction].
     * Kept data of another row with the same name is left for the user to review.
     * A row on the user's own server has no marker; there only a sign-in that has not finished setup is repaired.
     */
    @MainThread
    fun repairShared(row: ExactAccountIdentity) {
        webCalendarOperation(Unit) {
            val account = row.account()
            val marker = manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED)
            if (io.silentsuite.sync.ui.setup.SharedSessionRows.isShared(marker)) {
                val evidence = io.silentsuite.sync.ui.setup.SharedSessionRows.Evidence(
                    manager.getUserData(account, AccountSettings.KEY_CREATION_ID), row.creationId,
                    AccountSettings.setupState(manager, account,
                        io.silentsuite.sync.ui.setup.PostLoginSetupMigration.isBootstrapped(context)),
                    marker, AccountSettings.webHomeChoice(manager, account, row.creationId),
                )
                val kept = profiles.records().filter { it.state == WebCalendarProfileState.KEPT && it.sameAccount(row) }
                val state = when {
                    profiles.enabledProfile(row) != null -> io.silentsuite.sync.ui.setup.SharedSessionRows.Profile.ENABLED
                    kept.size == 1 && kept.single().owner == row -> io.silentsuite.sync.ui.setup.SharedSessionRows.Profile.KEPT_EXACT_ROW
                    kept.isNotEmpty() -> io.silentsuite.sync.ui.setup.SharedSessionRows.Profile.KEPT_OTHER
                    else -> io.silentsuite.sync.ui.setup.SharedSessionRows.Profile.NONE
                }
                when (io.silentsuite.sync.ui.setup.SharedSessionRows.profileAction(evidence, state)) {
                    io.silentsuite.sync.ui.setup.SharedSessionRows.ProfileAction.RECOVER -> recover(kept.single().offer(), row)
                    io.silentsuite.sync.ui.setup.SharedSessionRows.ProfileAction.ENABLE -> enable(row)
                    else -> Unit
                }
            } else if (marker == null && WebHome.setupPending(context, row) == true && profiles.enabledProfile(row) == null &&
                bundle()?.let { customServer(row, it) } != null) {
                val kept = profiles.records().filter { it.state == WebCalendarProfileState.KEPT && it.sameAccount(row) }
                if (kept.isEmpty()) enable(row)
                else kept.singleOrNull()?.takeIf { it.owner == row }?.let { recover(it.offer(), row) }
            }
        }
    }

    fun notesLossWarning(profile: WebCalendarProfile): Boolean {
        val row = profile.owner ?: return false
        // A kept profile can outlive its Android row, so its earlier Notes custody may be unknowable.
        return AccountSettings.notesEditor(manager, row.account(), row.creationId) == NotesEditor.UNKNOWN ||
            AccountSettings.notesOwnsWebProfile(manager, row.account(), row.creationId, profile.name)
    }

    private fun releaseDeletedNotesProfile(profile: WebCalendarProfile): Boolean {
        val row = profile.owner ?: return true
        if (!accounts.current(row)) return true
        return AccountSettings.releaseDeletedNotesProfile(manager, row.account(), row.creationId, profile.name)
    }

    @MainThread
    internal fun hasLiveHome(row: ExactAccountIdentity, taskId: Int): Boolean =
        views.values.any { group ->
            group.any { it.isHome && it.taskId == taskId && it.matchesBoundRow(row) }
        }

    @MainThread
    fun open(context: Context, row: ExactAccountIdentity, home: Boolean = false, upgrade: Boolean = false,
        path: String? = null): Boolean {
        val profile = enabledProfile(row) ?: return false
        val existing = views[profile.name]?.firstOrNull { it.isInternalView() }
        if (existing != null) {
            // Leave an existing Calendar window and its navigation alone.
            if (upgrade && !existing.isUpgrading) return false
            if (existing === context) {
                path?.let(existing::openDestination)
                return true
            }
            // Reordering matches the activity class, ignoring account extras. With several homes
            // in one task, reopen just the requested writer from its retained profile instead.
            val shared = views.values.any { group ->
                group.any { it !== existing && it.isInternalView() && it.taskId == existing.taskId }
            }
            if (shared) {
                if (existing.isSetup) return false
                existing.closeProfile()
            } else {
                // The live page takes it when it resumes. An open editor there keeps its draft.
                path?.let(existing::openDestination)
                val reopen = Intent(existing.intent).apply { flags = Intent.FLAG_ACTIVITY_REORDER_TO_FRONT }
                if (context is Activity && context.taskId == existing.taskId) {
                    context.startActivity(reopen)
                } else {
                    // A previous install can still have a separate document in Recents.
                    val task = context.getSystemService(ActivityManager::class.java)?.appTasks
                        ?.firstOrNull { it.taskInfo.taskId == existing.taskId } ?: return false
                    if (task.taskInfo.topActivity?.className == WebAppActivity::class.java.name) task.moveToFront()
                    else task.startActivity(context, reopen, null)
                }
                return true
            }
        }
        val intent = if (home || existing?.isHome == true) WebAppActivity.homeIntent(context, row.account(), row.creationId)
            else WebAppActivity.newIntent(context, row.account(), row.creationId)
        if (upgrade) intent.putExtra(WebAppActivity.EXTRA_UPGRADE, true)
        if (path != null) intent.putExtra(WebAppActivity.EXTRA_DESTINATION, path)
        // Keep the launcher and web home together in Recents. claimView still owns writer exclusion.
        context.startActivity(intent)
        return true
    }

    @MainThread
    fun claimView(profile: String, activity: WebAppActivity): Boolean {
        if (views[profile]?.any { it.isInternalView() } == true) return false
        attachView(profile, activity)
        return true
    }

    @MainThread
    fun attachView(profile: String, activity: WebAppActivity) {
        views.getOrPut(profile) { mutableSetOf() }.add(activity)
    }

    @MainThread
    fun detachView(profile: String, activity: WebAppActivity) {
        val activities = views[profile] ?: return
        activities.remove(activity)
        if (activities.isEmpty()) views.remove(profile)
    }

    @MainThread
    private fun closeViews(profile: String) {
        for (activity in views.remove(profile).orEmpty())
            activity.closeProfile()
    }

    @MainThread
    private fun start() {
        webCalendarOperation(Unit) {
            val bundlePresent = bundle() != null
            profiles.reconcileAtStart(
                bundlePresent,
                allowLegacyAdoption = bundlePresent || BuildConfig.DEBUG,
                deletionVerified = ::releaseDeletedNotesProfile,
                readProfileNames = {
                    webCalendarOperation<Set<String>?>(null) {
                        if (supportsProfiles()) ProfileStore.getInstance().allProfileNames.toSet()
                        else null
                    }
                },
            ) { name ->
                // WebViews cannot have loaded a profile in this process yet.
                webCalendarOperation<Unit>(Unit) {
                    if (supportsProfiles()) ProfileStore.getInstance().deleteProfile(name)
                }
            }
            postKeptNotices()
        }
        webCalendarOperation(Unit) {
            manager.addOnAccountsUpdatedListener(listener, Handler(Looper.getMainLooper()), false, arrayOf(App.accountType))
        }
    }

    private fun postKeptNotices() {
        val buildCanOpen = canOpenInBuild() && bundle() != null
        for (profile in profiles.records()) {
            if (profile.state == WebCalendarProfileState.KEPT) {
                if (!buildCanOpen || profile.owner?.let(accounts::current) != true)
                    WebCalendarNotice.kept(context, profile, buildCanOpen)
            } else {
                WebCalendarNotice.clearKept(context, profile.name)
            }
        }
    }

    companion object {
        private lateinit var instance: WebCalendar
        internal const val STARTUP_PROBE_FILE = "web_calendar_startup_probe"

        /** Called synchronously from Application.onCreate, before any activity can construct a WebView. */
        @MainThread
        fun start(context: Context) {
            instance = WebCalendar(context.applicationContext)
            if (BuildConfig.DEBUG) webCalendarOperation<Unit>(Unit) {
                // Instrumentation creates the probe only while checking the process boundary.
                val probe = File(context.noBackupFilesDir, STARTUP_PROBE_FILE)
                if (probe.isFile) probe.appendText("${App.processEpoch}\n")
            }
            instance.start()
        }

        fun get(): WebCalendar = instance

        fun supportsProfiles() = webCalendarOperation(false) {
            webViewProviderPresent(instance.context) && WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
        }

        /** Tests simulate a device whose WebView provider is missing or disabled. */
        @VisibleForTesting
        internal var webViewProviderOverride: Boolean? = null

        /**
         * With the WebView package missing or disabled, the first androidx.webkit feature check fails in class
         * initialisation with an Error, and App.onCreate would crash every start. Asking the system for the current
         * provider package loads no WebView code, so it is checked first and a missing provider is "unsupported".
         */
        fun webViewProviderPresent(context: Context): Boolean = webViewProviderOverride ?: try {
            WebViewCompat.getCurrentWebViewPackage(context) != null
        } catch (_: Throwable) {
            false
        }
    }
}

private fun ExactAccountIdentity.account() = Account(name, type)

private inline fun <T> webCalendarOperation(fallback: T, run: () -> T): T = try {
    run()
} catch (failure: Exception) {
    Logger.log.warning("Web calendar operation failed (${failure.javaClass.simpleName})")
    fallback
} catch (failure: LinkageError) {
    // A WebView provider that fails to load surfaces as ExceptionInInitializerError or NoClassDefFoundError.
    Logger.log.warning("Web calendar operation failed (${failure.javaClass.simpleName})")
    fallback
}
