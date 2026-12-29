/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import android.content.DialogInterface
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.notes.SensitiveClip
import io.silentsuite.sync.ui.report.ProblemReport
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** One report at a time, with the host's original account guard at every handoff. */
internal class DiagnosticsPreview(private val host: BaseActivity, private val current: () -> Boolean) {
    private var loading = false
    private var preview: AlertDialog? = null

    val busy get() = loading || preview != null

    private fun ready() = host.lifecycle.currentState == Lifecycle.State.RESUMED &&
        !host.isFinishing && !host.isDestroyed && current()

    fun showScheduling(button: View) =
        show(button, Bundle().apply { putBoolean(DebugInfoActivity.KEY_SCHEDULING_ONLY, true) })

    fun show(button: View, extras: Bundle? = null) {
        if (busy || !ready()) return
        loading = true
        button.isEnabled = false
        val builder = DebugInfoActivity.ReportBuilder(host.application)
        host.lifecycleScope.launch {
            val text = withContext(Dispatchers.IO) {
                runCatching { builder.buildReport(extras) }.getOrNull()
            }
            host.lifecycle.withResumed {
                loading = false
                button.isEnabled = true
                showReport(text)
            }
        }
    }

    fun showReport(text: String?, onClose: () -> Unit = {}) {
        if (busy || !ready()) return
        if (text == null) {
            Toast.makeText(host, R.string.web_recovery_report_failed, Toast.LENGTH_LONG).show()
            onClose()
            return
        }
        val dialog = MaterialAlertDialogBuilder(host)
            .setTitle(R.string.debug_info_title)
            .setMessage(host.getString(R.string.debug_info_more_data_shared) + "\n\n" + text)
            .setNeutralButton(R.string.startup_report_copy, null)
            .setPositiveButton(R.string.startup_report_share, null)
            .setNegativeButton(R.string.startup_report_close, null)
            .show()
        preview = dialog
        dialog.findViewById<TextView>(android.R.id.message)?.setTextIsSelectable(true)
        dialog.setOnDismissListener {
            preview = null
            onClose()
        }
        // Both actions use the exact redacted snapshot on screen, even after returning from the chooser.
        dialog.getButton(DialogInterface.BUTTON_NEUTRAL).setOnClickListener {
            if (ready() && SensitiveClip.copy(host, host.getString(R.string.debug_info_title), text) &&
                Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU)
                Toast.makeText(host, R.string.startup_report_copied, Toast.LENGTH_SHORT).show()
        }
        dialog.getButton(DialogInterface.BUTTON_POSITIVE).setOnClickListener {
            if (!ready()) return@setOnClickListener
            // A mail app fills in support, so a problem can be reported while the web form cannot open.
            // Nothing is sent here: the person picks the app and sends from there.
            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
                .putExtra(Intent.EXTRA_EMAIL, arrayOf(ProblemReport.SUPPORT_EMAIL))
                .putExtra(Intent.EXTRA_SUBJECT, host.getString(R.string.debug_info_title))
            try {
                host.startActivity(Intent.createChooser(send, host.getString(R.string.startup_report_share)))
            } catch (_: RuntimeException) {
                Toast.makeText(host, R.string.startup_report_share_unavailable, Toast.LENGTH_LONG).show()
            }
        }
    }

    fun dismiss() {
        preview?.setOnDismissListener(null)
        preview?.dismiss()
        preview = null
    }
}
