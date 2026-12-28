/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.DialogInterface
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.annotation.VisibleForTesting
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import androidx.webkit.WebViewCompat
import com.google.android.material.button.MaterialButton
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.requestSync
import io.silentsuite.sync.ui.notes.SensitiveClip
import io.silentsuite.sync.ui.account.AccountActivity
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.DebugInfoActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.UnsyncedNotesStores
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Also offers account actions from the first sign-in page before the settings bridge is available.
 * Shown instead of web home when a row that chose it cannot open it on this device: the
 * bundle is unreadable, the WebView is missing or too old, its renderer died, or the start
 * page failed. It needs no WebView and deletes nothing: web storage, the offline copy, queued
 * edits and pending Notes stay where they are until the web app opens again.
 *
 * Resuming only rechecks. Only Try again opens web home, once per tap, so a failure that
 * persists cannot loop between this screen and the web view.
 */
class WebRecoveryActivity : BaseActivity() {
    private lateinit var row: ExactAccountIdentity
    private lateinit var reason: WebHome.RecoveryReason
    private lateinit var retry: MaterialButton
    private var preview: AlertDialog? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val parsed = parse(intent) ?: return finish()
        row = parsed.first
        reason = savedInstanceState?.getString(EXTRA_REASON)?.let(::reasonOf) ?: parsed.second
        setContentView(R.layout.activity_web_recovery)
        retry = findViewById(R.id.web_recovery_retry)
        retry.setOnClickListener {
            if (!canRetry()) return@setOnClickListener
            // Sign-in options sit over the live form. Reopening its writer in a shared task
            // would discard unfinished input. After process death there may be no form to resume.
            if (reason == WebHome.RecoveryReason.SIGN_IN && WebCalendar.get().hasLiveHome(row, taskId)) {
                finish()
                return@setOnClickListener
            }
            retry.isEnabled = false
            if (WebHome.open(this, row)) {
                finish()
            } else {
                // Nothing was launched, so the next tap is still a single attempt.
                retry.isEnabled = true
                revalidate()
            }
        }
        findViewById<View>(R.id.web_recovery_update).setOnClickListener { openWebViewStore() }
        findViewById<View>(R.id.web_recovery_sync).setOnClickListener {
            if (!canRetry()) return@setOnClickListener
            val account = Account(row.name, row.type)
            val requested = runCatching {
                val sync = SystemSyncPolicy(this).read(account, row.creationId)
                if (sync?.readable != true || !canRetry()) return@runCatching false
                // The normal manual path respects Android modes and native Notes ownership.
                requestSync(applicationContext, account, forceCollectionRefresh = true)
                true
            }.getOrDefault(false)
            findViewById<TextView>(R.id.web_recovery_sync_status).apply {
                setText(if (requested) R.string.web_recovery_sync_requested else R.string.web_recovery_sync_failed)
                visibility = View.VISIBLE
            }
        }
        findViewById<View>(R.id.web_recovery_report).setOnClickListener { button ->
            if (!canRetry() || preview != null) return@setOnClickListener
            button.isEnabled = false
            val extras = Bundle().apply {
                if (reason != WebHome.RecoveryReason.SIGN_IN)
                    putString(DebugInfoActivity.KEY_WEB_RECOVERY, reason.name)
            }
            lifecycleScope.launch {
                val text = withContext(Dispatchers.IO) {
                    runCatching { DebugInfoActivity.ReportBuilder(application).buildReport(extras) }.getOrNull()
                }
                lifecycle.withResumed {
                    button.isEnabled = true
                    if (canRetry()) {
                        if (text == null) Toast.makeText(this@WebRecoveryActivity,
                            R.string.web_recovery_report_failed, Toast.LENGTH_LONG).show()
                        else showReport(text)
                    }
                }
            }
        }
        findViewById<View>(R.id.web_recovery_sign_out).setOnClickListener {
            if (!canRetry()) return@setOnClickListener
            // The profile ledger is available even when Android cannot create a WebView.
            val profile = WebCalendar.get().reminderProfile(row) ?: return@setOnClickListener
            val target = DeviceSignOut.Marker(row, profile.name, profile.generation)
            DeviceSignOut.dropReview(row)
            startActivity(DeviceSignOutActivity.newIntent(this, target, reason))
            finish()
        }
        // Web home can be switched off only in the web app's own Settings, which cannot load here.
        // While the native overview exists, offer it; remove this with the legacy screens.
        findViewById<View>(R.id.web_recovery_native).setOnClickListener {
            if (!canRetry()) return@setOnClickListener
            // Opening Sync overview from sign-in must never change the chosen home.
            if (reason == WebHome.RecoveryReason.SIGN_IN || WebHome.setChoice(this, row, enabled = false)) {
                startActivity(AccountActivity.newIntent(this, Account(row.name, row.type), row.creationId))
                finish()
            }
        }
        lifecycleScope.launch {
            // Web edits waiting in the WebView's storage cannot be read without it; they are kept, not counted.
            val unsent = withContext(Dispatchers.IO) {
                runCatching { UnsyncedNotesStores.read(applicationContext).rows.any { it.owner == row } }.getOrDefault(false)
            }
            findViewById<View>(R.id.web_recovery_unsent).visibility = if (unsent) View.VISIBLE else View.GONE
        }
    }

    private fun showReport(text: String) {
        val dialog = MaterialAlertDialogBuilder(this)
            .setTitle(R.string.debug_info_title)
            .setMessage(getString(R.string.debug_info_more_data_shared) + "\n\n" + text)
            .setNeutralButton(R.string.startup_report_copy, null)
            .setPositiveButton(R.string.startup_report_share, null)
            .setNegativeButton(R.string.startup_report_close, null)
            .show()
        preview = dialog
        dialog.findViewById<TextView>(android.R.id.message)?.setTextIsSelectable(true)
        dialog.setOnDismissListener { preview = null }
        // Both actions use the exact redacted snapshot on screen, even after returning from the chooser.
        dialog.getButton(DialogInterface.BUTTON_NEUTRAL).setOnClickListener {
            if (canRetry() && SensitiveClip.copy(this, getString(R.string.debug_info_title), text))
                Toast.makeText(this, R.string.startup_report_copied, Toast.LENGTH_SHORT).show()
        }
        dialog.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener {
            if (!canRetry()) return@setOnClickListener
            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
            try {
                startActivity(Intent.createChooser(send, getString(R.string.startup_report_share)))
            } catch (_: RuntimeException) {
                Toast.makeText(this, R.string.startup_report_share_unavailable, Toast.LENGTH_LONG).show()
            }
        }
    }

    override fun onDestroy() {
        preview?.dismiss()
        super.onDestroy()
    }

    override fun onResume() {
        super.onResume()
        retry.isEnabled = true
        revalidate()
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
            WebHome.optedIn(this, row) -> return true
            else -> startActivity(AccountActivity.newIntent(this, Account(row.name, row.type), row.creationId))
        }
        finish()
        return false
    }

    private fun revalidate() {
        if (!canRetry()) return
        // A device check that passes keeps the reason a running web view reported.
        WebHome.capabilityFailure(this, row)?.let { reason = it }
        val signingIn = reason == WebHome.RecoveryReason.SIGN_IN
        findViewById<TextView>(R.id.web_recovery_message).text =
            if (signingIn) row.name else getString(R.string.web_recovery_failed)
        findViewById<TextView>(R.id.web_recovery_account).apply {
            text = row.name
            visibility = if (signingIn) View.GONE else View.VISIBLE
        }
        retry.setText(if (signingIn) R.string.account_choice_sign_in else R.string.retry)
        findViewById<MaterialButton>(R.id.web_recovery_native).setText(
            if (signingIn) R.string.post_login_open_sync_overview else R.string.web_home_keep_android)
        val webView = reason == WebHome.RecoveryReason.WEBVIEW_MISSING || reason == WebHome.RecoveryReason.WEBVIEW_OUTDATED
        findViewById<TextView>(R.id.web_recovery_detail).apply {
            visibility = if (webView) View.VISIBLE else View.GONE
            if (webView) setText(R.string.web_calendar_unsupported_webview)
        }
        findViewById<View>(R.id.web_recovery_update).visibility = if (webView) View.VISIBLE else View.GONE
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

    companion object {
        private const val EXTRA_ACCOUNT = "account"
        private const val EXTRA_ACCOUNT_TYPE = "accountType"
        private const val EXTRA_CREATION_ID = "creationId"
        private const val EXTRA_REASON = "reason"
        private const val DEFAULT_WEBVIEW_PACKAGE = "com.google.android.webview"

        internal fun newIntent(context: Context, row: ExactAccountIdentity, reason: WebHome.RecoveryReason): Intent =
            Intent(context, WebRecoveryActivity::class.java)
                .putExtra(EXTRA_ACCOUNT, row.name)
                .putExtra(EXTRA_ACCOUNT_TYPE, row.type)
                .putExtra(EXTRA_CREATION_ID, row.creationId)
                .putExtra(EXTRA_REASON, reason.name)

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
