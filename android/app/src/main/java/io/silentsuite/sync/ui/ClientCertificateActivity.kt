/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */
package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.security.KeyChain
import android.view.View
import android.widget.TextView
import android.widget.Toast
import androidx.core.view.isVisible
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.HostedPlan
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.requestSync
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.webapp.DeviceSignOut
import io.silentsuite.sync.ui.webapp.DeviceSignOutActivity
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull

/** A device-only snapshot. An origin's selection is shared by every account on that server. */
internal class ClientCertificateSelection private constructor(
    val row: ExactAccountIdentity,
    val origin: HttpUrl,
    val alias: String?,
) {
    fun summary(context: Context): String {
        val server = "${origin.host}:${origin.port}"
        return if (alias == null) context.getString(R.string.app_settings_client_certificate_none, server)
        else context.getString(R.string.app_settings_client_certificate_selected, alias, server)
    }

    fun current(context: Context): Boolean {
        val now = read(context, row) ?: return false
        return now.origin == origin && now.alias == alias
    }

    /** Recheck after the system chooser returns. Clearing only forgets the app's selection. */
    fun applyIfCurrent(context: Context, replacement: String?) {
        if (current(context)) EtebaseClientCertificates.setAlias(context, origin, replacement)
    }

    companion object {
        fun read(context: Context, row: ExactAccountIdentity): ClientCertificateSelection? = runCatching {
            val manager = AccountManager.get(context)
            val account = Account(row.name, row.type)
            fun exact() = ExactAccountRouting.validate(account, row.creationId, App.accountType, manager) != null
            if (!exact()) return null
            val url = AccountSettings(context, account).uri?.toString() ?: return null
            if (HostedPlan.hosted(url)) return null
            val origin = url.toHttpUrlOrNull()?.let(EtebaseClientCertificates::origin) ?: return null
            val alias = EtebaseClientCertificates.alias(context, origin)
            if (!exact()) return null
            ClientCertificateSelection(row, origin, alias)
        }.getOrNull()
    }
}

/** Shared by Advanced settings and certificate alerts, including devices without a WebView. */
class ClientCertificateActivity : BaseActivity() {
    internal lateinit var row: ExactAccountIdentity
        private set
    private var displayed: ClientCertificateSelection? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val account = intent.getParcelableExtra<Account>(EXTRA_ACCOUNT) ?: return finish()
        val generation = intent.getStringExtra(EXTRA_CREATION_ID)?.takeIf { it.isNotBlank() } ?: return finish()
        row = ExactAccountIdentity(account.type, account.name, generation)
        displayed = ClientCertificateSelection.read(this, row) ?: return finish()
        setContentView(R.layout.activity_client_certificate)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        findViewById<TextView>(R.id.certificate_account).text = row.name
        findViewById<View>(R.id.certificate_choose).setOnClickListener {
            val selection = displayed ?: return@setOnClickListener
            if (!selection.current(this)) return@setOnClickListener render()
            KeyChain.choosePrivateKeyAlias(this, { alias ->
                // A cancelled chooser must never clear a previously selected certificate.
                if (alias != null) runOnUiThread { applySelection(selection, alias) }
            }, null, null, selection.origin.host, selection.origin.port, selection.alias)
        }
        findViewById<View>(R.id.certificate_clear).setOnClickListener {
            displayed?.let { applySelection(it, null) }
        }
        findViewById<View>(R.id.certificate_sync).setOnClickListener {
            if (leaveForSignOut() || displayed?.current(this) != true) return@setOnClickListener render()
            val requested = runCatching {
                requestSync(applicationContext, Account(row.name, row.type), forceCollectionRefresh = true,
                    expectedCreationId = row.creationId)
            }.getOrDefault(false)
            Toast.makeText(this, if (requested) R.string.account_synchronizing_now else R.string.web_recovery_sync_failed,
                Toast.LENGTH_LONG).show()
        }
    }

    override fun onResume() {
        super.onResume()
        if (!isFinishing) render()
    }

    /** An unfinished sign-out of this row comes before any change to it. */
    private fun leaveForSignOut(): Boolean {
        val marker = DeviceSignOut.readMarker(this)?.takeIf { it.row == row } ?: return false
        startActivity(DeviceSignOutActivity.newIntent(this, marker))
        finish()
        return true
    }

    private fun render() {
        if (isFinishing || leaveForSignOut()) return
        val selection = ClientCertificateSelection.read(this, row) ?: return finish()
        if (displayed != null && displayed?.origin != selection.origin) return finish()
        displayed = selection
        findViewById<TextView>(R.id.certificate_summary).text = selection.summary(this)
        findViewById<View>(R.id.certificate_clear).isVisible = selection.alias != null
    }

    private fun applySelection(selection: ClientCertificateSelection, replacement: String?) {
        if (isFinishing || isDestroyed || isChangingConfigurations || row != selection.row || leaveForSignOut()) return
        selection.applyIfCurrent(this, replacement)
        render()
    }

    companion object {
        private const val EXTRA_ACCOUNT = "account"
        private const val EXTRA_CREATION_ID = "creationId"

        internal fun newIntent(context: Context, account: Account, creationId: String?): Intent =
            Intent(context, ClientCertificateActivity::class.java)
                .putExtra(EXTRA_ACCOUNT, account)
                .putExtra(EXTRA_CREATION_ID, creationId)
    }
}
