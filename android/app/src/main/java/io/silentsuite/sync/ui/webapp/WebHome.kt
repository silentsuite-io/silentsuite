/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.app.Activity
import android.content.Context
import android.os.Build
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.HostedPlan
import io.silentsuite.sync.Constants
import io.silentsuite.sync.ui.setup.ConnectivityPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.setup.SharedSessionRows

internal object WebHome {
    @Volatile
    internal var settingsChannelSupportedForTesting: Boolean? = null
        set(value) {
            check(BuildConfig.DEBUG)
            field = value
        }

    @Volatile
    internal var webViewMissingForTesting: Boolean? = null
        set(value) {
            check(BuildConfig.DEBUG)
            field = value
        }

    @Volatile
    internal var webPasswordSignInForTesting: Boolean? = null
        set(value) {
            check(BuildConfig.DEBUG)
            field = value
        }

    /**
     * Why we opened [WebRecoveryActivity]. SIGN_IN also offers account actions while offline.
     * WEB_SIGN_IN_UNSUPPORTED: the page cannot derive a password on this 32-bit device.
     * CHOICE: the account never chose this home, turned it off, or its session could not move over.
     * SYNC: Android sync repair over an open page, which stays as it is underneath.
     */
    enum class RecoveryReason {
        BUNDLE, WEBVIEW_MISSING, WEBVIEW_OUTDATED, RENDERER_CRASHED, START_FAILED, SIGN_IN, WEB_SIGN_IN_UNSUPPORTED,
        CHOICE, SYNC,
    }

    fun choice(context: Context, row: ExactAccountIdentity): Boolean? =
        runCatching { AccountSettings.webHomeChoice(AccountManager.get(context), account(row), row.creationId) }.getOrNull()

    fun eligible(row: ExactAccountIdentity): Boolean = runCatching {
        WebCalendar.get().availability(row) == WebCalendar.Availability.AVAILABLE &&
            (settingsChannelSupportedForTesting ?: WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))
    }.getOrDefault(false)

    fun setChoice(context: Context, row: ExactAccountIdentity, enabled: Boolean): Boolean = runCatching {
        val calendar = WebCalendar.get()
        if (!calendar.current(row)) return@runCatching false
        // Kept data must be reviewed through the existing explicit recovery action.
        if (enabled && (!eligible(row) || (calendar.enabledProfile(row) == null && !calendar.enable(row))))
            return@runCatching false
        AccountSettings.writeWebHomeChoice(AccountManager.get(context), account(row), row.creationId, enabled).also {
            if (it && !enabled) calendar.ownProfile(row)?.let { profile ->
                ReminderDelivery.disable(context, ReminderDelivery.Owner(row, profile.name))
            }
        }
    }.getOrDefault(false)

    fun canOpen(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        val manager = AccountManager.get(context)
        App.postLoginBootstrapSucceeded &&
            AccountSettings.setupState(manager, account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.COMPLETE &&
            choice(context, row) == true && eligible(row) && WebCalendar.get().enabledProfile(row) != null
    }.getOrDefault(false)

    /**
     * The row chose web home and finished setup, independent of whether this device can run it.
     * Uses the stored consent only, so it never constructs a WebView. A row whose profile is kept
     * or waiting for a choice is not opted in here and keeps its existing routing.
     */
    fun optedIn(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        val manager = AccountManager.get(context)
        App.postLoginBootstrapSucceeded &&
            AccountSettings.setupState(manager, account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.COMPLETE &&
            choice(context, row) == true && WebCalendar.get().current(row) &&
            WebCalendar.get().reminderProfile(row) != null
    }.getOrDefault(false)

    /**
     * A device problem that keeps an opted-in row out of web home, or null. Null also covers
     * every case that is not a device problem (choice off, setup, stale row, kept data, the
     * build switch, accounts on another server): those keep the routing they had before.
     */
    fun recoveryReason(context: Context, row: ExactAccountIdentity): RecoveryReason? =
        if (optedIn(context, row)) capabilityFailure(context, row) else null

    /** The exact row still exists and finished setup. Recovery needs no web profile or consent beyond this. */
    fun finished(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        App.postLoginBootstrapSucceeded && WebCalendar.get().current(row) &&
            AccountSettings.setupState(AccountManager.get(context), account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.COMPLETE
    }.getOrDefault(false)

    /**
     * Like [recoveryReason], also for a finished row that never chose web home or lives on another server:
     * what sends it to recovery once no native overview is left to fall back to.
     */
    fun deviceFailure(context: Context, row: ExactAccountIdentity): RecoveryReason? =
        if (!finished(context, row)) null
        else capabilityFailure(context, row) ?: RecoveryReason.WEB_SIGN_IN_UNSUPPORTED.takeIf { needsUnsupportedWebSignIn(context, row) }

    /** A hosted row whose web copy would first need the password, on a device whose page cannot derive it. */
    private fun needsUnsupportedWebSignIn(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        if (webPasswordSignInForTesting ?: Build.SUPPORTED_64_BIT_ABIS.isNotEmpty()) return@runCatching false
        val manager = AccountManager.get(context)
        HostedPlan.hosted(manager.getUserData(account(row), AccountSettings.KEY_URI)) &&
            !SharedSessionRows.isShared(manager.getUserData(account(row), AccountSettings.KEY_SESSION_SHARED)) &&
            WebCalendar.get().canOpenInBuild() && WebCalendar.get().reminderProfile(row) == null
    }.getOrDefault(false)

    /** The device problem, if any, regardless of the row's choice. */
    fun capabilityFailure(context: Context, row: ExactAccountIdentity): RecoveryReason? =
        when (runCatching { WebCalendar.get().availability(row) }.getOrDefault(WebCalendar.Availability.UNAVAILABLE)) {
            WebCalendar.Availability.MISSING_BUNDLE -> RecoveryReason.BUNDLE
            WebCalendar.Availability.UNSUPPORTED_WEBVIEW -> webViewFailure(context)
            WebCalendar.Availability.AVAILABLE -> if (runCatching {
                    settingsChannelSupportedForTesting ?: WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
                }.getOrDefault(false)) null else webViewFailure(context)
            else -> null
        }

    private fun webViewFailure(context: Context): RecoveryReason {
        val missing = webViewMissingForTesting
            ?: runCatching { WebViewCompat.getCurrentWebViewPackage(context) == null }.getOrDefault(true)
        return if (missing) RecoveryReason.WEBVIEW_MISSING else RecoveryReason.WEBVIEW_OUTDATED
    }

    /**
     * A new row that chose web home and has not stored its sync modes yet. While this holds, setup
     * must not configure Android, whatever the WebView can do. Null when it cannot be read.
     */
    fun setupPending(context: Context, row: ExactAccountIdentity): Boolean? = runCatching {
        val manager = AccountManager.get(context)
        WebCalendar.get().current(row) &&
            AccountSettings.setupState(manager, account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.ACCOUNT_CREATED &&
            choice(context, row) == true && !SystemSyncPolicy(context).hasManagedModes(account(row))
    }.getOrNull()

    /**
     * Accounts the web app cannot open at all in this build. Only these still use the old overview.
     * With web homes for the user's own server on, none are left: recovery is there for every account.
     */
    fun needsOldOverview(context: Context, row: ExactAccountIdentity): Boolean =
        !WebHomeBuildFlag.allowsEntry() || (!CustomServerHome.enabled() && !serverSupported(context, row))

    /** The web app accepts this server, and at most this device stands in the way. */
    fun serverSupported(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        val calendar = WebCalendar.get()
        if (calendar.availability(row) == WebCalendar.Availability.AVAILABLE) return@runCatching true
        val origin = calendar.bundle()?.syncServerOrigin
            ?: checkNotNull(WebAppRequestPolicy.Origin.of(Constants.etebaseServiceUrl))
        val server = AccountManager.get(context).getUserData(account(row), AccountSettings.KEY_URI)
        WebAppAccountBinding.isHostedAccount(server, Constants.etebaseServiceUrl, origin) ||
            CustomServerHome.server(server, calendar.bundle()) != null
    }.getOrDefault(false)

    /** Earlier web data of this row that must be reviewed before a new home can start, or null. */
    fun keptOffer(row: ExactAccountIdentity): WebCalendarOffer? {
        val calendar = WebCalendar.get()
        return calendar.records().orEmpty().filter { it.state == WebCalendarProfileState.KEPT }
            .sortedByDescending { it.owner == row }.map { it.offer() }
            .firstOrNull { calendar.canReviewKept(row, it) }
    }

    /** The person's own tap on the way in. It keeps Android sync, web storage and queued changes as they are. */
    fun enter(context: Context, row: ExactAccountIdentity, path: String? = null): Boolean =
        (canOpen(context, row) || setChoice(context, row, enabled = true)) && open(context, row, path = path)

    /** Whether the bundled setup page can run for this row now. */
    fun canOpenSetup(row: ExactAccountIdentity): Boolean = runCatching {
        App.postLoginBootstrapSucceeded && eligible(row) && WebCalendar.get().enabledProfile(row) != null
    }.getOrDefault(false)

    /** Setup and account selection can skip the overview only for a ready, consenting row. */
    fun openSelected(activity: Activity, row: ExactAccountIdentity): Boolean {
        if (DeviceSignOut.readMarker(activity)?.row == row || !canOpen(activity, row)) return false
        if (!ActiveAccountManager.setActiveAccount(activity, row)) return false
        // Recheck after the preference commit. An interrupted sign-out must still get its review.
        return DeviceSignOut.readMarker(activity)?.row != row && open(activity, row)
    }

    /** [path]: a page from [io.silentsuite.sync.ui.AppRoutes], shown once the page restored its session. */
    fun open(context: Context, row: ExactAccountIdentity, launcher: Boolean = false, path: String? = null): Boolean {
        val calendar = WebCalendar.get()
        calendar.repairShared(row)
        if (canOpen(context, row)) return calendar.open(context, row, home = true, path = path)
        // Try only an already consented profile. Never enable a profile or copy a native session.
        return launcher && canUpgrade(context, row) &&
            runCatching { ConnectivityPolicy.isConnected(context) }.getOrDefault(false) &&
            calendar.open(context, row, upgrade = true, path = path)
    }

    fun canUpgrade(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
        val manager = AccountManager.get(context)
        App.postLoginBootstrapSucceeded && AccountSettings.hasNoHomeChoice(manager, account(row)) &&
            AccountSettings.setupState(manager, account(row), PostLoginSetupMigration.isBootstrapped(context)) ==
                PostLoginSetupState.COMPLETE &&
            WebCalendar.get().enabledProfile(row)?.state == WebCalendarProfileState.ACTIVE && eligible(row)
    }.getOrDefault(false)

    fun finishUpgrade(context: Context, row: ExactAccountIdentity): Boolean =
        synchronized(io.silentsuite.sync.ui.setup.AccountCreationRegistry.ROW_LOCK) {
            canUpgrade(context, row) && runCatching {
                AccountSettings.writeWebHomeChoice(AccountManager.get(context), account(row), row.creationId, true)
            }.getOrDefault(false)
        }

    private fun account(row: ExactAccountIdentity) = Account(row.name, row.type)
}
