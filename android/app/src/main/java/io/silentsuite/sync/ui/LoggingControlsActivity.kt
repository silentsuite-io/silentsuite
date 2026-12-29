package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import androidx.core.view.isVisible
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.materialswitch.MaterialSwitch
import io.silentsuite.sync.App
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.settings.AppPreferences
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.webapp.WebHome

/**
 * The notification may be scoped to a row, but both logging preferences are device-wide. This native page is only
 * for a phone or an account without the web app; everybody else lands on the same controls in Settings.
 */
class LoggingControlsActivity : BaseActivity() {
    override val statusBarMatchesPage get() = true

    companion object {
        private const val GLOBAL = "global"
        private const val ACCOUNT = "account"
        private const val GENERATION = "generation"

        internal fun newIntent(context: Context, row: ExactAccountIdentity?) =
            Intent(context, LoggingControlsActivity::class.java).apply {
                if (row == null) putExtra(GLOBAL, true)
                else {
                    putExtra(ACCOUNT, Account(row.name, row.type))
                    putExtra(GENERATION, row.creationId)
                }
            }
    }

    private val prefs by lazy { AppPreferences(this) }
    private val diagnostics = DiagnosticsPreview(this, ::current)
    private var question: AlertDialog? = null

    @Suppress("DEPRECATION")
    private fun current(): Boolean {
        if (isFinishing || isDestroyed) return false
        if (!intent.hasExtra(ACCOUNT) && !intent.hasExtra(GENERATION) && intent.getBooleanExtra(GLOBAL, false))
            return true
        if (ExactAccountRouting.validate(intent.getParcelableExtra<Account>(ACCOUNT),
                intent.getStringExtra(GENERATION), App.accountType, AccountManager.get(this)) != null)
            return true
        finish()
        return false
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (!current()) return
        // Decided at the tap: the logger starts before the app knows whether its web home can open.
        if (savedInstanceState == null && webHomeOpens()) {
            startActivity(AppRoutes.active(this, AppRoutes.Page.DIAGNOSTICS))
            finish()
            return
        }
        setContentView(R.layout.activity_logging_controls)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        findViewById<View>(R.id.logging_debug).setOnClickListener {
            diagnostics.show(it)
        }
        findViewById<View>(R.id.logging_scheduling).setOnClickListener {
            diagnostics.showScheduling(it)
        }
        findViewById<View>(R.id.logging_share).setOnClickListener {
            val share = if (current()) Logger.shareIntent(this) else null
            if (share != null) startActivity(share)
        }
    }

    @Suppress("DEPRECATION")
    private fun webHomeOpens(): Boolean {
        val account = intent.getParcelableExtra<Account>(ACCOUNT) ?: return false
        val generation = intent.getStringExtra(GENERATION) ?: return false
        return WebHome.canOpen(this, ExactAccountIdentity(account.type, account.name, generation))
    }

    override fun onResume() {
        super.onResume()
        if (current()) render()
    }

    private fun render() {
        val file = prefs.logToFile
        val verbose = prefs.verboseLogging
        val fileSummary = if (file) R.string.app_settings_log_to_external_storage_on
            else R.string.app_settings_log_to_external_storage_off
        findViewById<TextView>(R.id.logging_file_summary).setText(fileSummary)
        findViewById<View>(R.id.logging_share).isVisible = file
        bind(R.id.logging_file, file, fileSummary) { prefs.logToFile = it }
        bind(R.id.logging_verbose, verbose, if (verbose) R.string.web_settings_disable_verbose_logging
            else R.string.app_settings_log_verbose_summary) { prefs.verboseLogging = it }
    }

    private fun bind(id: Int, checked: Boolean, warning: Int, write: (Boolean) -> Unit) {
        val control = findViewById<MaterialSwitch>(id)
        control.setOnCheckedChangeListener(null)
        control.isChecked = checked
        control.setOnCheckedChangeListener { _, requested ->
            control.isChecked = checked
            if (!current() || question != null) return@setOnCheckedChangeListener
            question = MaterialAlertDialogBuilder(this)
                .setTitle(control.text)
                .setMessage(getString(R.string.web_settings_device_scope) + "\n\n" + getString(warning))
                .setNegativeButton(android.R.string.cancel, null)
                .setPositiveButton(android.R.string.ok) { _, _ ->
                    if (current()) write(requested)
                }
                .setOnDismissListener {
                    question = null
                    if (current()) render()
                }.show()
        }
    }

    override fun onDestroy() {
        diagnostics.dismiss()
        question?.setOnDismissListener(null)
        question?.dismiss()
        super.onDestroy()
    }
}
