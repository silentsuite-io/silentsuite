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
import android.widget.Toast
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.R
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
        val returnHome = intent.getBooleanExtra(EXTRA_RETURN_HOME, false)
        WebCalendarPrompts.kept(this, offer, row, current = ::current, onClose = {
            // Opened from the way in, which has closed. Keeping or deleting the copy leads back there.
            if (returnHome && !isFinishing && !WebHome.canOpen(this, row)) startActivity(newIntent(this, row))
            finish()
        })
    }

    private fun route() {
        val manager = AccountManager.get(this)
        // Old shortcuts can name a row. A malformed or stale one must never select a sibling.
        val internal = intent.component?.className == HomeActivity::class.java.name
        val selectedHome = internal && intent.action == ACTION_OPEN_HOME
        val routed = internal && intent.action == AppRoutes.ACTION_OPEN_ROUTE
        val destination = if (routed) AppRoutes.destination(intent) else null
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
            if (routed && explicit && manager.getAccountsByType(App.accountType).isNotEmpty()) {
                // An old notification for an account that is gone. Nothing else opens for it.
                Toast.makeText(this, R.string.app_route_account_gone, Toast.LENGTH_LONG).show()
                return
            }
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
        if (destination == AppRoutes.SIGN_OUT) return reviewSignOut(row)
        destination?.let(AppRoutes::recoveryReason)?.let { reason ->
            startActivity(WebRecoveryActivity.newIntent(this, row, reason))
            return
        }
        // Shortcuts of earlier versions opened the sync overview.
        val path = destination?.takeIf { it.startsWith("/") }
            ?: AppRoutes.Page.SYNC.path.takeIf { explicit && !selectedHome && !routed }
        val launcher = !explicit && intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER) &&
            intent.data == null
        if (WebHome.open(this, row, launcher || explicit || routed, path)) return
        if (WebHome.needsOldOverview(this, row)) {
            // The only way left to the old overview: an account on its own server, or a build without the web app.
            // Remove it together with AccountActivity once CustomServerHome is on for everyone.
            openOldOverview(row)
            return
        }
        // A device problem, or an account that never chose this home or turned it off.
        startActivity(WebRecoveryActivity.newIntent(this, row,
            WebHome.recoveryReason(this, row) ?: WebHome.RecoveryReason.CHOICE, path))
    }

    private fun openOldOverview(row: ExactAccountIdentity) {
        val overview = AccountActivity.newIntent(this, Account(row.name, row.type), row.creationId)
        if (intent.flags and Intent.FLAG_ACTIVITY_CLEAR_TOP != 0) overview.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP)
        startActivity(overview)
    }

    private fun reviewSignOut(row: ExactAccountIdentity) {
        // Also for kept web data and for accounts without any. A native screen knows neither the page's count nor its token.
        if (!DeviceSignOut.start(this, row)) Toast.makeText(this, R.string.account_sign_out_failed, Toast.LENGTH_LONG).show()
    }

    companion object {
        // Keep the installed shortcut keys stable. Only the internal component requests home.
        internal const val EXTRA_ACCOUNT = "account"
        internal const val EXTRA_CREATION_ID = "account_creation_id"
        private const val ACTION_OPEN_HOME = "io.silentsuite.sync.action.OPEN_HOME"

        private const val ACTION_REVIEW_KEPT = "io.silentsuite.sync.action.REVIEW_KEPT"
        private const val EXTRA_PROFILE = "keptProfile"
        private const val EXTRA_GENERATION = "keptGeneration"
        private const val EXTRA_KEPT_COUNT = "keptCount"

        private const val EXTRA_RETURN_HOME = "keptReturnHome"

        internal fun newKeptDataIntent(context: Context, row: ExactAccountIdentity, offer: WebCalendarOffer,
            returnHome: Boolean = false): Intent =
            newIntent(context, row).setAction(ACTION_REVIEW_KEPT)
                .putExtra(EXTRA_PROFILE, offer.profileName)
                .putExtra(EXTRA_GENERATION, offer.generation)
                .putExtra(EXTRA_KEPT_COUNT, offer.keptCount)
                .putExtra(EXTRA_RETURN_HOME, returnHome)

        internal fun newIntent(context: Context, row: ExactAccountIdentity): Intent {
            require(row.creationId.isNotBlank())
            return Intent(context, HomeActivity::class.java)
                .setAction(ACTION_OPEN_HOME)
                .putExtra(EXTRA_ACCOUNT, Account(row.name, row.type))
                .putExtra(EXTRA_CREATION_ID, row.creationId)
        }
    }
}
