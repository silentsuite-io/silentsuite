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
import androidx.annotation.VisibleForTesting
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.birthdays.BirthdayMaintenance
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import java.util.UUID

/** Both settings surfaces use the same exact-account checks and scheduling side effects. */
internal object NativeSyncSettings {
    /**
     * No-network instrumentation seam for the Notes toggle's side effect: the immediate sync
     * after enabling, or the job cancellation after disabling. Production leaves this null.
     */
    @VisibleForTesting
    @JvmField internal var notesToggleEffectOverride: ((Context, Account, String, Boolean) -> Unit)? = null

    internal fun readNativeBirthdays(context: Context, account: Account, creationId: String, stillWanted: () -> Boolean) =
        BirthdayMaintenance.check(context, account, creationId, stillWanted)

    internal fun setNativeBirthdaysEnabled(context: Context, account: Account, creationId: String, enabled: Boolean,
        stillWanted: () -> Boolean) = BirthdayMaintenance.turn(context, account, creationId, enabled, stillWanted)

    internal fun setNativeNotesEnabled(context: Context, account: Account, creationId: String, enabled: Boolean): Boolean {
        val appContext = context.applicationContext
        val manager = AccountManager.get(appContext)
        fun current() = ExactAccountRouting.validate(account, creationId, App.accountType, manager) != null
        val admission = NativeNotesCustody.acquire(appContext, account, creationId) ?: return false
        admission.use {
            if (AccountSettings.notesEnabled(manager, account) == enabled) return true
            if (!AccountSettings.writeNotesEnabled(manager, account, enabled) || !current()) return false
            io.silentsuite.sync.widgets.WidgetRefresh.notesChanged(appContext)
            notesToggleEffectOverride?.invoke(appContext, account, creationId, enabled) ?: run {
                if (enabled) {
                    // The initial run uses the account's Sync now network policy.
                    val requestId = UUID.randomUUID().toString()
                    SyncStatusStore(appContext).recordRequested(account, setOf(SyncStatusStore.Service.NOTES),
                        requestId, System.currentTimeMillis())
                    NotesSyncCoordinator.request(appContext, account, creationId, NotesSyncPolicy.Trigger.TOGGLE, requestId)
                } else {
                    NotesSyncCoordinator.cancel(ExactAccountIdentity(account.type, account.name, creationId))
                }
            }
            return true
        }
    }
}
