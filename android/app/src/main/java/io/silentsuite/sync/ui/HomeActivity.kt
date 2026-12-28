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
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarOffer
import io.silentsuite.sync.ui.webapp.WebCalendarPrompts
import io.silentsuite.sync.ui.webapp.WebHome
import io.silentsuite.sync.ui.webapp.WebRecoveryActivity

/** The installed launcher name points here. No dashboard layout or permission prompt on startup. */
class HomeActivity : BaseActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Only a private, explicit review may show a prompt. Never change the active account
        // or fall through to launcher selection when a review is stale or malformed.
        if (intent.action == ACTION_REVIEW_KEPT) {
            reviewKeptData()
            return
        }
        route()
        finish()
    }

    private fun reviewKeptData() {
        if (intent.component?.className != HomeActivity::class.java.name) return finish()
        val account = runCatching { intent.getParcelableExtra<Account>(EXTRA_ACCOUNT) }.getOrNull() ?: return finish()
        val id = intent.getStringExtra(EXTRA_CREATION_ID)?.takeIf(String::isNotBlank) ?: return finish()
        val row = ExactAccountIdentity(account.type, account.name, id)
        val offer = WebCalendarOffer(
            intent.getStringExtra(EXTRA_PROFILE) ?: return finish(),
            intent.getLongExtra(EXTRA_GENERATION, -1L),
            intent.getLongExtra(EXTRA_KEPT_COUNT, -1L),
        )
        val calendar = WebCalendar.get()
        fun current() = runCatching {
            !isFinishing && !isDestroyed && App.postLoginBootstrapSucceeded &&
                DeviceSignOut.readMarker(this)?.row != row && calendar.canReviewKept(row, offer) &&
                AccountSettings.setupState(AccountManager.get(this), account, PostLoginSetupMigration.isBootstrapped(this)) ==
                    PostLoginSetupState.COMPLETE
        }.getOrDefault(false)
        WebCalendarPrompts.kept(this, offer, row, onClose = ::finish, current = ::current)
    }

    private fun route() {
        val manager = AccountManager.get(this)
        // Old shortcuts can name a row. A malformed or stale one must never select a sibling.
        val selectedHome = intent.component?.className == HomeActivity::class.java.name && intent.action == ACTION_OPEN_HOME
        val explicit = selectedHome || intent.hasExtra(EXTRA_ACCOUNT) || intent.hasExtra(EXTRA_CREATION_ID)
        val row = if (explicit) {
            val account = runCatching { intent.getParcelableExtra<Account>(EXTRA_ACCOUNT) }.getOrNull()
            val id = intent.getStringExtra(EXTRA_CREATION_ID)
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
        if (!explicit || selectedHome) {
            val launcher = !explicit && intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER) &&
                intent.data == null
            if (WebHome.open(this, row, launcher)) return
            WebHome.recoveryReason(this, row)?.let { reason ->
                startActivity(WebRecoveryActivity.newIntent(this, row, reason))
                return
            }
        }
        // Legacy shortcuts target Sync directly. Self-hosted and unconsented rows still need
        // this overview until web home supports them without changing server or consent.
        val overview = AccountActivity.newIntent(this, account, row.creationId)
        if (intent.flags and Intent.FLAG_ACTIVITY_CLEAR_TOP != 0) overview.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP)
        startActivity(overview)
    }

    companion object {
        // Keep the installed shortcut keys stable. Only the internal component requests home.
        private const val EXTRA_ACCOUNT = "account"
        private const val EXTRA_CREATION_ID = "account_creation_id"
        private const val ACTION_OPEN_HOME = "io.silentsuite.sync.action.OPEN_HOME"

        private const val ACTION_REVIEW_KEPT = "io.silentsuite.sync.action.REVIEW_KEPT"
        private const val EXTRA_PROFILE = "keptProfile"
        private const val EXTRA_GENERATION = "keptGeneration"
        private const val EXTRA_KEPT_COUNT = "keptCount"

        internal fun newKeptDataIntent(context: Context, row: ExactAccountIdentity, offer: WebCalendarOffer): Intent =
            newIntent(context, row).setAction(ACTION_REVIEW_KEPT)
                .putExtra(EXTRA_PROFILE, offer.profileName)
                .putExtra(EXTRA_GENERATION, offer.generation)
                .putExtra(EXTRA_KEPT_COUNT, offer.keptCount)

        internal fun newIntent(context: Context, row: ExactAccountIdentity): Intent {
            require(row.creationId.isNotBlank())
            return Intent(context, HomeActivity::class.java)
                .setAction(ACTION_OPEN_HOME)
                .putExtra(EXTRA_ACCOUNT, Account(row.name, row.type))
                .putExtra(EXTRA_CREATION_ID, row.creationId)
        }
    }
}
