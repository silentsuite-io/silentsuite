/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.os.Bundle
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.core.os.bundleOf
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.WebAppActivity
import io.silentsuite.sync.ui.webapp.WebAppActivity.SetupOutcome
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebHome
import io.silentsuite.sync.utils.TaskProviderHandling

/**
 * Before Android is configured, a row that chose web home picks where each type lives on the
 * bundled /setup/ page. Configuration waits while [WebHome.setupPending] holds, so nothing reaches
 * the phone without that choice or the explicit recommended setup in [ask].
 * The page opens by itself at most once per screen; every later attempt is the person's Try again.
 */
internal class WebHomeSetupChoice(private val activity: PostLoginSetupActivity) {
    private var row: ExactAccountIdentity? = null
    private var retry: () -> Unit = {}
    private var dialog: AlertDialog? = null
    private var restored = false
    private var autoOpened = false
    private var pageOpen = false
    private var asking = false
    private var failed = false

    private val page = activity.registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        // A result can arrive before the first drain after recreation; restore first so it is not overwritten.
        restore()
        pageOpen = false
        when (SetupOutcome.of(result.resultCode)) {
            SetupOutcome.SAVED, SetupOutcome.STALE -> Unit
            SetupOutcome.CANCELLED -> asking = true
            SetupOutcome.FAILED -> { asking = true; failed = true }
        }
        // The drain re-reads the row; a row that still waits shows the dialog, never the page again.
        retry()
    }

    init {
        activity.savedStateRegistry.registerSavedStateProvider(STATE) {
            bundleOf(AUTO to autoOpened, OPEN to pageOpen, ASKING to asking, FAILED to failed)
        }
    }

    fun ready(row: ExactAccountIdentity, retry: () -> Unit): Boolean {
        restore()
        this.row = row
        this.retry = retry
        // Unreadable counts as waiting: setup must not run without the choice.
        if (WebHome.setupPending(activity, row) == false) {
            close()
            asking = false
            failed = false
            return true
        }
        // A web sign-in interrupted between commit and profile enable leaves a shared row with no profile;
        // repair the exact row first (namesake profiles are left alone), or setup could never open.
        if (!pageOpen && dialog == null) repair(row)
        when {
            pageOpen || dialog != null -> Unit
            !asking && !autoOpened && WebHome.canOpenSetup(row) -> open(row)
            else -> {
                if (!asking && !WebHome.canOpenSetup(row)) failed = true
                ask(row)
            }
        }
        return false
    }

    private fun repair(row: ExactAccountIdentity) {
        runCatching { WebCalendar.get().repairShared(row) }
    }

    private fun restore() {
        if (restored) return
        restored = true
        val saved: Bundle = activity.savedStateRegistry.consumeRestoredStateForKey(STATE) ?: return
        autoOpened = saved.getBoolean(AUTO)
        pageOpen = saved.getBoolean(OPEN)
        asking = saved.getBoolean(ASKING)
        failed = saved.getBoolean(FAILED)
    }

    private fun open(row: ExactAccountIdentity) {
        autoOpened = true
        asking = false
        failed = false
        pageOpen = true
        page.launch(WebAppActivity.setupIntent(activity, row))
    }

    private fun ask(row: ExactAccountIdentity) {
        asking = true
        // A build without web home cannot recover; Keep Android home is the way on.
        val webHome = WebCalendar.get().canOpenInBuild()
        val notice = activity.getString(
            if (webHome) R.string.web_home_setup_recommended_notice else R.string.web_home_setup_keep_android_notice)
        val builder = MaterialAlertDialogBuilder(activity)
            .setMessage(if (failed) activity.getString(R.string.web_home_setup_page_failed) + "\n\n" + notice else notice)
            .setNegativeButton(if (webHome) R.string.web_home_setup_recommended else R.string.web_home_keep_android) { _, _ ->
                if (if (webHome) saveRecommended(row) else WebHome.setChoice(activity, row, enabled = false)) {
                    asking = false
                    failed = false
                } else Toast.makeText(activity, R.string.web_home_choice_failed, Toast.LENGTH_LONG).show()
            }
            .setCancelable(false)
        if (webHome) builder.setPositiveButton(R.string.dashboard_retry_sync) { _, _ ->
            repair(row)
            if (WebHome.canOpenSetup(row)) open(row) else failed = true
        }
        dialog = builder.show().also { shown ->
            shown.setOnDismissListener {
                if (dialog === shown) dialog = null
                if (!activity.isFinishing && !activity.isDestroyed) retry()
            }
        }
    }

    /** What the page preselects, for when it cannot open. Web home, or its recovery screen, follows. */
    private fun saveRecommended(row: ExactAccountIdentity): Boolean = runCatching {
        val modes = SystemSyncPolicy.setupModes(
            SystemSyncPolicy.Type.entries.associateWith { SystemSyncPolicy.Mode.ANDROID_ONLY },
            taskApp = TaskProviderHandling.wantedForSyncPolicy(activity) != null)
        WebHome.setupPending(activity, row) == true && SystemSyncPolicy(activity.applicationContext)
            .saveSetupModes(Account(row.name, row.type), row.creationId, modes) == SystemSyncPolicy.Result.APPLIED
    }.getOrDefault(false)

    fun close() {
        dialog?.setOnDismissListener(null)
        dialog?.dismiss()
        dialog = null
    }

    private companion object {
        const val STATE = "web_home_setup_choice"
        const val AUTO = "auto_opened"
        const val OPEN = "page_open"
        const val ASKING = "asking"
        const val FAILED = "failed"
    }
}
