/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.Gravity
import android.widget.FrameLayout
import android.widget.ProgressBar
import androidx.activity.addCallback
import androidx.activity.viewModels
import androidx.appcompat.app.AlertDialog
import androidx.lifecycle.lifecycleScope
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.account.AccountActivity
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.BaseActivity
import io.silentsuite.sync.ui.CurrentAccountSignOutState
import io.silentsuite.sync.ui.CurrentAccountSignOutViewModel
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.UnsyncedNotesSignOutPolicy
import io.silentsuite.sync.ui.finishSignOut
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** A private confirmation surface that can also resume an interrupted removal without a renderer. */
class DeviceSignOutActivity : BaseActivity() {
    private val model: CurrentAccountSignOutViewModel by viewModels()
    private var dialog: AlertDialog? = null
    internal val showingQuestion get() = dialog?.isShowing == true
    internal val showingRemovalFailure get() = showingQuestion &&
        model.currentState() is CurrentAccountSignOutState.RemovalFailed
    internal lateinit var row: ExactAccountIdentity
        private set
    private lateinit var profile: String
    private var generation = 0L

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (intent.getStringExtra(TYPE) != App.accountType) return finish()
        val name = intent.getStringExtra(NAME) ?: return finish()
        val id = intent.getStringExtra(CREATION) ?: return finish()
        row = ExactAccountIdentity(App.accountType, name, id)
        val account = Account(name, row.type)
        profile = intent.getStringExtra(PROFILE) ?: return finish()
        generation = intent.getLongExtra(GENERATION, -1)
        // Rotation during cleanup can happen after Android has already removed the row.
        if (!model.owns(account, id) || !model.hasStarted()) {
            val manager = AccountManager.get(this)
            if (ExactAccountRouting.validate(account, id, App.accountType, manager) == null ||
                !App.postLoginBootstrapSucceeded ||
                AccountSettings.setupState(manager, account, PostLoginSetupMigration.isBootstrapped(this)) !=
                    PostLoginSetupState.COMPLETE ||
                !bound() || !ActiveAccountManager.setActiveAccount(this, row)) return finish()
            model.initialize(account, id, DeviceSignOut.Seams(applicationContext, row, profile, generation))
        }
        setContentView(FrameLayout(this).apply {
            addView(ProgressBar(context), FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT, Gravity.CENTER))
        })
        onBackPressedDispatcher.addCallback(this) {
            if (model.currentState() is CurrentAccountSignOutState.Idle) leave(false)
        }
        model.state.observe(this) { state ->
            if (isFinishing || state !== model.currentState()) return@observe
            when (state) {
                is CurrentAccountSignOutState.Complete -> finishSignOut(state, openHome = true)
                is CurrentAccountSignOutState.ChangesFound, is CurrentAccountSignOutState.Refused,
                is CurrentAccountSignOutState.WebCalendarBlocked -> {
                    model.acknowledgeRefusal()
                    ask()
                }
                is CurrentAccountSignOutState.RemovalFailed, is CurrentAccountSignOutState.NotesClearFailed,
                is CurrentAccountSignOutState.CleanupFailed -> failure(state)
                else -> Unit
            }
        }
        if (model.currentState() is CurrentAccountSignOutState.Idle) ask()
    }

    private fun bound(): Boolean {
        val marker = DeviceSignOut.readMarker(this)?.takeIf { it.row == row }
        if (marker != null) return marker.profile == profile && marker.generation == generation
        val current = runCatching { WebCalendar.get().reminderProfile(row) }.getOrNull() ?: return false
        return current.name == profile && current.generation == generation
    }

    private fun ask() = lifecycleScope.launch {
        val (notes, keys) = withContext(Dispatchers.IO) {
            model.unsyncedNotes() to DeviceSignOut.nativeKeys(applicationContext, row)
        }
        if (isFinishing || !model.ownsCurrentGeneration() || !bound()) return@launch finish()
        // The page's token and count never enter the intent or saved state. After process death the count is unknown.
        val interrupted = DeviceSignOut.readMarker(this@DeviceSignOutActivity)?.takeIf { it.row == row }
        // An interrupted review may predate newer offline edits.
        val web = if (interrupted == null) DeviceSignOut.review(row)?.takeIf { it.profile == profile }?.webCount else null
        val unknown = keys == null || web == null || notes.unreadable
        val total = if (unknown) 0 else (web!! + keys!!.size + notes.count).toInt()
        val stopped = interrupted?.notesClearing == true
        val message = (if (stopped) getString(R.string.notes_sign_out_stopped) + "\n\n" else "") + when {
            unknown -> getString(R.string.device_sign_out_unknown)
            total > 0 -> resources.getQuantityString(R.plurals.device_sign_out_unsynced, total, total)
            else -> getString(R.string.account_delete_confirmation_text)
        }
        dialog = MaterialAlertDialogBuilder(this@DeviceSignOutActivity)
            .setTitle(R.string.account_delete_confirmation_title)
            .setMessage(row.name + "\n\n" + message)
            .setPositiveButton(R.string.navigation_drawer_logout) { _, _ ->
                if (!model.ownsCurrentGeneration() || !bound()) return@setPositiveButton finish()
                model.confirmDevice(notes, if (unknown) null else keys)
                model.begin()
            }
            .setNeutralButton(R.string.account_synchronize_now) { _, _ -> leave(true) }
            .setNegativeButton(android.R.string.cancel) { _, _ -> leave(false) }
            .setOnCancelListener { leave(false) }
            .show()
    }

    private fun failure(state: CurrentAccountSignOutState) {
        fun cancel() {
            // After removal only cleanup can finish the job. Keep its durable marker until then.
            if (state is CurrentAccountSignOutState.CleanupFailed) finish() else leave(false)
        }
        dialog = MaterialAlertDialogBuilder(this)
            .setMessage(UnsyncedNotesSignOutPolicy.failureMessage(state))
            .setPositiveButton(R.string.retry) { _, _ ->
                if (state is CurrentAccountSignOutState.CleanupFailed) model.begin() else ask()
            }
            .setNegativeButton(android.R.string.cancel) { _, _ -> cancel() }
            .setOnCancelListener { cancel() }
            .show()
    }

    private fun leave(syncFirst: Boolean) {
        if (isFinishing || !model.ownsCurrentGeneration() || !bound()) return finish()
        if (syncFirst) {
            DeviceSignOut.requestSyncs(applicationContext, row)
            DeviceSignOut.requestSyncFirst(row, profile)
        } else {
            // A previous Sync now may still be waiting for this profile to resume after recovery.
            DeviceSignOut.takeSyncFirst(row, profile)
        }
        DeviceSignOut.deleteMarker(applicationContext, row)
        DeviceSignOut.dropReview(row)
        // Cancel or Sync now must never retry a renderer that just failed.
        val recovery = WebHome.RecoveryReason.values().firstOrNull { it.name == intent.getStringExtra(RECOVERY) }
        if (recovery != null) {
            startActivity(WebRecoveryActivity.newIntent(this, row, recovery))
        } else if (!WebCalendar.get().open(this, row, home = true)) {
            val reason = WebHome.recoveryReason(this, row)
            startActivity(if (reason != null) WebRecoveryActivity.newIntent(this, row, reason)
                else AccountActivity.newIntent(this, Account(row.name, row.type), row.creationId))
        }
        finish()
    }

    override fun onDestroy() {
        dialog?.dismiss()
        super.onDestroy()
    }

    companion object {
        private const val TYPE = "type"
        private const val NAME = "name"
        private const val CREATION = "creation"
        private const val PROFILE = "profile"
        private const val GENERATION = "generation"
        private const val RECOVERY = "recovery"

        internal fun newIntent(
            context: Context,
            marker: DeviceSignOut.Marker,
            recovery: WebHome.RecoveryReason? = null,
        ) =
            Intent(context, DeviceSignOutActivity::class.java)
                .putExtra(TYPE, marker.row.type).putExtra(NAME, marker.row.name).putExtra(CREATION, marker.row.creationId)
                .putExtra(RECOVERY, recovery?.name)
                .putExtra(PROFILE, marker.profile).putExtra(GENERATION, marker.generation)
    }
}
