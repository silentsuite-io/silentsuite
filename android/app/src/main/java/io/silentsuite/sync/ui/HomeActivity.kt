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
import android.content.Intent
import android.os.Bundle
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.ui.account.AccountActivity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.setup.LoginActivity
import io.silentsuite.sync.ui.setup.PostLoginSetupActivity
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.webapp.DeviceSignOut
import io.silentsuite.sync.ui.webapp.DeviceSignOutActivity
import io.silentsuite.sync.ui.webapp.WebHome
import io.silentsuite.sync.ui.webapp.WebRecoveryActivity

/** The installed launcher name points here. No dashboard layout or permission prompt on startup. */
class HomeActivity : BaseActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        route()
        finish()
    }

    private fun route() {
        val manager = AccountManager.get(this)
        // Old shortcuts can name a row. A malformed or stale one must never select a sibling.
        val explicit = intent.hasExtra(AccountActivity.EXTRA_ACCOUNT) || intent.hasExtra(AccountActivity.EXTRA_CREATION_ID)
        val row = if (explicit) {
            val account = runCatching { intent.getParcelableExtra<Account>(AccountActivity.EXTRA_ACCOUNT) }.getOrNull()
            val id = intent.getStringExtra(AccountActivity.EXTRA_CREATION_ID)
            if (account == null || id.isNullOrBlank()) null else ExactAccountIdentity(account.type, account.name, id)
        } else ActiveAccountManager.getActiveIdentity(this)
        val account = row?.let {
            ExactAccountRouting.validate(Account(it.name, it.type), it.creationId, App.accountType, manager)
        }
        if (row == null || account == null) {
            startActivity(Intent(this, LoginActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            return
        }
        if (!App.postLoginBootstrapSucceeded || AccountSettings.setupState(manager, account,
                PostLoginSetupMigration.isBootstrapped(this)) != PostLoginSetupState.COMPLETE) {
            startActivity(PostLoginSetupActivity.newIntent(this, account, row.creationId))
            return
        }
        if (!ActiveAccountManager.setActiveAccount(this, row)) return
        DeviceSignOut.readMarker(this)?.takeIf { it.row == row }?.let { marker ->
            startActivity(DeviceSignOutActivity.newIntent(this, marker))
            return
        }
        if (!explicit) {
            val launcher = intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER) &&
                intent.data == null
            if (WebHome.open(this, row, launcher)) return
            WebHome.recoveryReason(this, row)?.let { reason ->
                startActivity(WebRecoveryActivity.newIntent(this, row, reason))
                return
            }
        }
        // The legacy shortcut clears an existing overview. The entry itself has already finished on a warm launch.
        val overview = AccountActivity.newIntent(this, account, row.creationId)
        if (intent.flags and Intent.FLAG_ACTIVITY_CLEAR_TOP != 0) overview.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP)
        startActivity(overview)
    }
}
