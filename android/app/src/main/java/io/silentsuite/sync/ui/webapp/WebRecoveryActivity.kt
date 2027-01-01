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
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.text.format.DateUtils
import android.view.View
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.annotation.VisibleForTesting
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.webkit.WebViewCompat
import com.google.android.material.button.MaterialButton
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.HostedPlan
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SyncSchedule
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.requestSync
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.ChangeEncryptionPasswordActivity
import io.silentsuite.sync.ui.ClientCertificateActivity
import io.silentsuite.sync.ui.ClientCertificateSelection
import io.silentsuite.sync.ui.DebugInfoActivity
import io.silentsuite.sync.ui.DiagnosticsPreview
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.HomeActivity
import io.silentsuite.sync.ui.PermissionsActivity
import io.silentsuite.sync.ui.UnsyncedNotesActivity
import io.silentsuite.sync.ui.UnsyncedNotesStores
import io.silentsuite.sync.ui.account.AccountDashboardAction
import io.silentsuite.sync.ui.account.AccountDashboardInput
import io.silentsuite.sync.ui.account.presentAccountDashboard
import io.silentsuite.sync.ui.dashboardStatusLabel
import io.silentsuite.sync.ui.setup.LoginActivity
import io.silentsuite.sync.ui.setup.SignInAgain
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Also offers account actions from the first sign-in page before the settings bridge is available.
 * Shown instead of web home when this device cannot open it for a finished row: the bundle is
 * unreadable, the WebView is missing or too old, its renderer died, or the start page failed.
 * The row needs no web profile and no earlier choice of web home. It needs no WebView and deletes
 * nothing: web storage, the offline copy, queued edits and pending Notes stay where they are until
 * the web app opens again. No action leads to the old Android overview or settings.
 *
 * Resuming only rechecks. Only Try again reopens this row's home, once per tap. Selecting
 * another account goes through its own setup, recovery and home routing.
 */
class WebRecoveryActivity : BaseActivity() {
    override val statusBarMatchesPage get() = true

    private lateinit var row: ExactAccountIdentity
    private lateinit var reason: WebHome.RecoveryReason
    private lateinit var retry: MaterialButton
    private val schedule by lazy { RecoverySchedule(this, row, ::canRetry) { refreshSync() } }
    private var syncLoad: Job? = null
    private var accountPicker: AlertDialog? = null
    /** Behind another screen, a removed account leaves nothing to come back to. In front, resuming routes it on. */
    private val accountsListener = OnAccountsUpdateListener { accounts ->
        if (!lifecycle.currentState.isAtLeast(Lifecycle.State.STARTED) && accounts.none {
                it.type == row.type && it.name == row.name }) finish()
    }
    private val diagnostics = DiagnosticsPreview(this, ::canRetry)
    private val signInAgain = SignInAgain()
    private val overPage get() = reason == WebHome.RecoveryReason.SIGN_IN

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val parsed = parse(intent) ?: return finish()
        row = parsed.first
        reason = savedInstanceState?.getString(EXTRA_REASON)?.let(::reasonOf) ?: parsed.second
        AccountManager.get(this).addOnAccountsUpdatedListener(accountsListener, null, false)
        setContentView(R.layout.activity_web_recovery)
        retry = findViewById(R.id.web_recovery_retry)
        retry.setOnClickListener {
            if (!canRetry()) return@setOnClickListener
            // Sign-in options sit over the live form. Reopening its writer in a shared task
            // would discard unfinished input. After process death there may be no form to resume.
            if (overPage && WebCalendar.get().hasLiveHome(row, taskId)) {
                finish()
                return@setOnClickListener
            }
            retry.isEnabled = false
            // An account without an earlier choice of this home gets in with this tap.
            if (WebHome.enter(this, row, intent.getStringExtra(EXTRA_DESTINATION))) {
                finish()
            } else if (WebHome.keptOffer(row)?.let {
                    startActivity(HomeActivity.newKeptDataIntent(this, row, it, returnHome = true)) } != null) {
                // Earlier web data can hold unsent changes. It is reviewed before anything new starts.
                finish()
            } else {
                // Nothing was launched, so the next tap is still a single attempt.
                retry.isEnabled = true
                revalidate()
            }
        }
        findViewById<View>(R.id.web_recovery_update).setOnClickListener { openWebViewStore() }
        findViewById<View>(R.id.web_recovery_browser).setOnClickListener {
            try {
                startActivity(Intent(Intent.ACTION_VIEW, Constants.webAppUri).addCategory(Intent.CATEGORY_BROWSABLE))
            } catch (_: ActivityNotFoundException) {
                Toast.makeText(this, R.string.dashboard_open_app_unavailable, Toast.LENGTH_SHORT).show()
            }
        }
        findViewById<View>(R.id.web_recovery_sync).setOnClickListener {
            if (!canRetry()) return@setOnClickListener
            val account = Account(row.name, row.type)
            val requested = runCatching {
                val sync = SystemSyncPolicy(this).read(account, row.creationId)
                if (sync?.readable != true || !canRetry()) return@runCatching false
                // The normal manual path respects Android modes and native Notes ownership.
                requestSync(applicationContext, account, forceCollectionRefresh = true, expectedCreationId = row.creationId)
            }.getOrDefault(false)
            findViewById<TextView>(R.id.web_recovery_sync_status).apply {
                setText(if (requested) R.string.web_recovery_sync_requested else R.string.web_recovery_sync_failed)
                visibility = View.VISIBLE
            }
            if (requested) refreshSync()
        }
        findViewById<View>(R.id.web_recovery_permissions).setOnClickListener {
            if (!canRetry()) return@setOnClickListener
            val snapshot = SystemSyncPolicy(this).read(Account(row.name, row.type), row.creationId)
            if (snapshot?.needsPermissions() == true && canRetry()) {
                startActivity(Intent(this, PermissionsActivity::class.java))
            } else refreshSync()
        }
        findViewById<View>(R.id.web_recovery_report).setOnClickListener { button ->
            diagnostics.show(button, Bundle().apply {
                if (reason != WebHome.RecoveryReason.SIGN_IN)
                    putString(DebugInfoActivity.KEY_WEB_RECOVERY, reason.name)
            })
        }
        findViewById<View>(R.id.web_recovery_switch).setOnClickListener {
            if (diagnostics.busy || accountPicker != null || !canRetry()) return@setOnClickListener
            accountPicker = NativeAccountPicker.show(this, row, ::canRetry, unavailable = {
                Toast.makeText(this, R.string.settings_account_not_available, Toast.LENGTH_LONG).show()
            }) { selected ->
                // Home rechecks setup, sign-out and the selected row's own choice and capabilities.
                startActivity(HomeActivity.newIntent(this, selected))
                finish()
            }?.also { shown ->
                shown.setOnDismissListener { if (accountPicker === shown) accountPicker = null }
            }
        }
        findViewById<View>(R.id.web_recovery_add).setOnClickListener { button ->
            if (!canRetry()) return@setOnClickListener
            // Keep this exact recovery screen under the account entry so Back can return here.
            button.isEnabled = false
            startActivity(Intent(this, LoginActivity::class.java))
        }
        findViewById<View>(R.id.web_recovery_sign_in).setOnClickListener {
            // Keeps the row, its profile and every unsent change; a shared session explains its own way back.
            if (canRetry()) signInAgain.show(this, row, allowed = ::canRetry)
        }
        findViewById<View>(R.id.web_recovery_certificate).setOnClickListener {
            if (canRetry()) startActivity(ClientCertificateActivity.newIntent(this, Account(row.name, row.type), row.creationId))
        }
        findViewById<View>(R.id.web_recovery_password).apply {
            if (!SignInAgain.available(this@WebRecoveryActivity, row)) visibility = View.GONE
            setOnClickListener {
                if (canRetry()) startActivity(ChangeEncryptionPasswordActivity.newIntent(this@WebRecoveryActivity, Account(row.name, row.type), row.creationId))
            }
        }
        findViewById<View>(R.id.web_recovery_data).setOnClickListener {
            if (!canRetry()) return@setOnClickListener
            val offer = WebHome.keptOffer(row)
            if (offer == null) it.visibility = View.GONE
            else startActivity(HomeActivity.newKeptDataIntent(this, row, offer))
        }
        findViewById<View>(R.id.web_recovery_notes).setOnClickListener {
            startActivity(UnsyncedNotesActivity.newIntent(this))
        }
        findViewById<View>(R.id.web_recovery_sign_out).setOnClickListener { signOut() }
    }

    private fun refreshUnsent() = lifecycleScope.launch {
        // Web edits waiting in the WebView's storage cannot be read without it; they are kept, not counted.
        val unsent = withContext(Dispatchers.IO) {
            runCatching { UnsyncedNotesStores.read(applicationContext).rows.any { it.owner == row } }.getOrDefault(false)
        }
        val visibility = if (unsent) View.VISIBLE else View.GONE
        findViewById<View>(R.id.web_recovery_unsent).visibility = visibility
        findViewById<View>(R.id.web_recovery_notes).visibility = visibility
    }

    private fun signOut() {
        if (!canRetry()) return
        // The profile ledger is available even when Android cannot create a WebView.
        val target = DeviceSignOut.target(row)
        if (target == null) {
            val message = if (WebCalendar.get().records() == null) R.string.web_calendar_unreadable else R.string.account_sign_out_failed
            Toast.makeText(this, message, Toast.LENGTH_LONG).show()
            return
        }
        DeviceSignOut.dropReview(row)
        startActivity(DeviceSignOutActivity.newIntent(this, target, reason))
        finish()
    }

    override fun onStop() {
        // Never restore a list of account names captured before another app or task took over.
        accountPicker?.dismiss()
        super.onStop()
    }

    override fun onDestroy() {
        if (::row.isInitialized) AccountManager.get(this).removeOnAccountsUpdatedListener(accountsListener)
        diagnostics.dismiss()
        signInAgain.dismiss()
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        retry.isEnabled = true
        findViewById<View>(R.id.web_recovery_add).isEnabled = true
        revalidate()
        if (!isFinishing) {
            refreshSync(resume = true)
            refreshUnsent()
        }
    }

    override fun onPause() {
        if (::row.isInitialized) schedule.pause()
        syncLoad?.cancel()
        super.onPause()
    }

    private fun SystemSyncPolicy.Snapshot.needsPermissions() = readable && types.values.any {
        it.mode.allowsAndroid && it.providerAvailable && !it.permissionGranted
    }

    private fun refreshSync(resume: Boolean = false) {
        syncLoad?.cancel()
        val permissions = findViewById<View>(R.id.web_recovery_permissions)
        permissions.visibility = View.GONE
        val signIn = findViewById<View>(R.id.web_recovery_sign_in)
        signIn.visibility = View.GONE
        val summary = findViewById<TextView>(R.id.web_recovery_summary)
        summary.setText(R.string.dashboard_status_checking)
        syncLoad = lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                val account = Account(row.name, row.type)
                val policy = SystemSyncPolicy(applicationContext)
                // A permission grant may have completed an existing activation while we were away.
                if (resume) policy.resumePendingActivations(account, row.creationId)
                val snapshot = policy.read(account, row.creationId) ?: return@withContext null
                if (!snapshot.readable) return@withContext null to snapshot
                val status = runCatching { syncSummary(account, policy, snapshot) }.getOrNull()
                status to snapshot
            }
            val lost = withContext(Dispatchers.IO) { SignInAgain.lost(applicationContext, row) }
            if (!canRetry()) return@launch
            summary.text = result?.first?.text ?: getString(R.string.settings_sync_summary_not_available)
            signIn.visibility = if (result?.first?.refused == true || lost) View.VISIBLE else View.GONE
            schedule.render(result?.second)
            permissions.visibility = if (result?.second?.needsPermissions() == true) View.VISIBLE else View.GONE
        }
    }

    /** [refused]: the server no longer accepts this account's Android session. */
    private class SyncStatusText(val text: String, val refused: Boolean)

    private fun syncSummary(account: Account, policy: SystemSyncPolicy, snapshot: SystemSyncPolicy.Snapshot): SyncStatusText {
        var refused = false
        val schedules = policy.schedules(account, row.creationId)
        val master = ContentResolver.getMasterSyncAutomatically()
        // Read the captured generation without binding the dashboard's collection service.
        val store = SyncStatusStore(applicationContext)
        val identity = store.identity(account, row.creationId)
        val lines = SystemSyncPolicy.Type.entries.joinToString("\n") { type ->
            val state = snapshot.types.getValue(type)
            val title = when (type) {
                SystemSyncPolicy.Type.CALENDAR -> R.string.post_login_integration_calendar
                SystemSyncPolicy.Type.CONTACTS -> R.string.post_login_integration_contacts
                SystemSyncPolicy.Type.TASKS -> R.string.post_login_integration_tasks
            }
            val status = if (!state.mode.allowsAndroid) null else runCatching {
                store.status(identity, SyncStatusStore.Service.valueOf(type.name))
            }.getOrNull()
            val label = when {
                !state.mode.allowsAndroid -> R.string.web_home_mode_web_only
                !state.providerAvailable -> if (type == SystemSyncPolicy.Type.TASKS)
                    R.string.dashboard_status_task_app_needed else R.string.settings_sync_summary_not_available
                !state.permissionGranted -> R.string.dashboard_status_permission_needed
                state.waiting -> R.string.web_home_sync_change_waiting
                status == null -> R.string.dashboard_status_storage
                else -> runCatching {
                    val model = reduceWebHomeState(AccountDashboardInput(
                        loaded = true, running = false, setupComplete = true, masterSyncEnabled = master,
                        permissionReady = true, providerReady = true, collectionsAvailable = true,
                        schedule = schedules[type] ?: SyncSchedule.MISSING, status = status, now = System.currentTimeMillis(),
                    ))
                    val presentation = presentAccountDashboard(model, null)
                    if (presentation.action == AccountDashboardAction.OPEN_ACCOUNT_SETTINGS) refused = true
                    dashboardStatusLabel(presentation.label)
                }.getOrDefault(R.string.dashboard_status_storage)
            }
            // This screen refreshes on resume. An absolute time stays accurate while it remains open.
            val last = status?.takeUnless { it.structuralStorageFailure }?.lastSuccessAt?.let {
                val time = DateUtils.formatDateTime(this, it, DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_TIME)
                getString(R.string.dashboard_last_success, time)
            }
            listOfNotNull(getString(title), getString(label), last).joinToString(" · ")
        }
        return SyncStatusText(lines, refused)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(EXTRA_REASON, reason.name)
    }

    // A sign-out can start or the selected account can change while this screen is visible.
    private fun canRetry(): Boolean {
        if (isFinishing || isDestroyed) return false
        val marker = DeviceSignOut.readMarker(this)
        when {
            marker?.row == row -> startActivity(DeviceSignOutActivity.newIntent(this, marker, reason))
            WebHome.finished(this, row) -> return true
            // Removed, replaced or back in setup: the launcher's routing never picks another account for it.
            else -> startActivity(HomeActivity.newIntent(this, row))
        }
        finish()
        return false
    }

    internal fun revalidate(records: List<WebCalendarProfile>? = WebCalendar.get().records()) {
        if (!canRetry()) return
        // A device check that passes keeps the reason a running web view reported.
        WebHome.deviceFailure(this, row)?.let { reason = it }
        val signingIn = reason == WebHome.RecoveryReason.SIGN_IN
        // An own server whose address the web app refuses. Sync and every other action here still work.
        val refused = !WebHome.serverSupported(this, row)
        val unreadable = records == null
        val choosing = reason == WebHome.RecoveryReason.CHOICE && !refused && !unreadable
        findViewById<TextView>(R.id.web_recovery_message).text =
            when {
                unreadable -> getString(R.string.web_calendar_data_title)
                overPage -> row.name
                choosing -> getString(R.string.web_home_enter_title)
                else -> getString(R.string.web_recovery_failed)
            }
        findViewById<TextView>(R.id.web_recovery_account).apply {
            text = row.name
            visibility = if (overPage && !unreadable) View.GONE else View.VISIBLE
        }
        findViewById<TextView>(R.id.web_recovery_retained).apply {
            setText(if (choosing) R.string.web_home_enter_kept else R.string.web_recovery_retained)
            visibility = if (overPage || (!choosing && records?.any { it.owner == row && it.live } != true)) View.GONE else View.VISIBLE
        }
        findViewById<View>(R.id.web_recovery_data).visibility = if (WebHome.keptOffer(row) == null) View.GONE else View.VISIBLE
        findViewById<View>(R.id.web_recovery_certificate).visibility =
            if (ClientCertificateSelection.read(this, row) == null) View.GONE else View.VISIBLE
        // On this device another attempt cannot succeed; every other action still works.
        retry.visibility = if (refused || reason == WebHome.RecoveryReason.WEB_SIGN_IN_UNSUPPORTED) View.GONE else View.VISIBLE
        retry.setText(when {
            signingIn -> R.string.account_choice_sign_in
            choosing -> R.string.web_home_enter
            else -> R.string.retry
        })
        val webView = reason == WebHome.RecoveryReason.WEBVIEW_MISSING || reason == WebHome.RecoveryReason.WEBVIEW_OUTDATED
        // Android stopped the page, or never started it. The WebView itself passed the device check.
        val stopped = reason == WebHome.RecoveryReason.START_FAILED || reason == WebHome.RecoveryReason.RENDERER_CRASHED
        findViewById<TextView>(R.id.web_recovery_detail).apply {
            visibility = if (unreadable || webView || stopped) View.VISIBLE else View.GONE
            if (unreadable) setText(R.string.web_calendar_unreadable)
            else if (webView) setText(R.string.web_calendar_unsupported_webview)
            else if (stopped) setText(R.string.web_recovery_restart)
        }
        findViewById<View>(R.id.web_recovery_update).visibility = if (webView || (stopped && !unreadable)) View.VISIBLE else View.GONE
        // This phone may never show the app's pages. Its browser can, for an account on our own server.
        findViewById<View>(R.id.web_recovery_browser).visibility =
            if ((webView || reason == WebHome.RecoveryReason.WEB_SIGN_IN_UNSUPPORTED) &&
                HostedPlan.hosted(AccountManager.get(this).getUserData(Account(row.name, row.type), AccountSettings.KEY_URI)))
                View.VISIBLE else View.GONE
    }

    private fun openWebViewStore() {
        val provider = runCatching { WebViewCompat.getCurrentWebViewPackage(this)?.packageName }.getOrNull()
            ?: DEFAULT_WEBVIEW_PACKAGE
        val store = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$provider"))
        val web = Intent(Intent.ACTION_VIEW, Uri.parse("https://play.google.com/store/apps/details?id=$provider"))
            .addCategory(Intent.CATEGORY_BROWSABLE)
        for (candidate in listOf(store, web)) {
            try {
                startActivity(candidate)
                return
            } catch (_: ActivityNotFoundException) {
                // Try the next way to reach the store.
            }
        }
    }

    @VisibleForTesting
    internal val reasonForTesting get() = reason

    @VisibleForTesting
    internal val rowForTesting get() = row

    companion object {
        private const val EXTRA_ACCOUNT = "account"
        private const val EXTRA_ACCOUNT_TYPE = "accountType"
        private const val EXTRA_CREATION_ID = "creationId"
        private const val EXTRA_REASON = "reason"
        private const val EXTRA_DESTINATION = "destination"
        private const val DEFAULT_WEBVIEW_PACKAGE = "com.google.android.webview"

        internal fun newIntent(context: Context, row: ExactAccountIdentity, reason: WebHome.RecoveryReason,
            destination: String? = null): Intent =
            Intent(context, WebRecoveryActivity::class.java)
                .putExtra(EXTRA_ACCOUNT, row.name)
                .putExtra(EXTRA_ACCOUNT_TYPE, row.type)
                .putExtra(EXTRA_CREATION_ID, row.creationId)
                .putExtra(EXTRA_REASON, reason.name)
                .putExtra(EXTRA_DESTINATION, destination)

        private fun parse(intent: Intent): Pair<ExactAccountIdentity, WebHome.RecoveryReason>? {
            val name = intent.getStringExtra(EXTRA_ACCOUNT)
            val type = intent.getStringExtra(EXTRA_ACCOUNT_TYPE)
            val creationId = intent.getStringExtra(EXTRA_CREATION_ID)
            val reason = intent.getStringExtra(EXTRA_REASON)?.let(::reasonOf)
            if (name.isNullOrBlank() || type.isNullOrBlank() || creationId.isNullOrBlank() || reason == null) return null
            return ExactAccountIdentity(type, name, creationId) to reason
        }

        private fun reasonOf(name: String) = WebHome.RecoveryReason.values().firstOrNull { it.name == name }
    }
}
