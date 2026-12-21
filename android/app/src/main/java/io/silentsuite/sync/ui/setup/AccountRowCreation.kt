/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.utils.AccountRowChanges
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.ExactAccountIdentity

/** Adds one account row through [AccountCreationCoordinator], for native login and the web sign-in alike. */
internal object AccountRowCreation {
    fun create(context: Context, accountName: String, creationId: String, fields: List<Pair<String, String?>>): AccountCreationCoordinator.Result =
        synchronized(AccountCreationRegistry.ROW_LOCK) {
            val account = Account(accountName, App.accountType)
            val accountManager = AccountManager.get(context)
            val registry = AccountCreationRegistry.open(context)
            AccountCreationCoordinator(object : AccountCreationCoordinator.Seams {
                override fun rowExists() = accountManager.getAccountsByType(App.accountType).contains(account)
                override fun prepare(id: String) = registry.prepare(AccountCreationRegistry.Record(accountName, id,
                    AccountCreationRegistry.Phase.PREPARED, System.currentTimeMillis(), App.accountType))
                override fun add(): Boolean {
                    AccountRowChanges.mainType.before()
                    return accountManager.addAccountExplicitly(account, null, null)
                }
                override fun writeAndReadBack(key: String, value: String?) =
                    AccountSettings.writeVerified(accountManager, account, key, value)
                override fun phase(id: String, phase: AccountCreationRegistry.Phase) = registry.updateOwned(
                    AccountCreationRegistry.Record(accountName, id, phase, System.currentTimeMillis(), App.accountType))
                override fun activateAndReadBack() = ActiveAccountManager.setActiveAccount(
                    context,
                    ExactAccountIdentity(App.accountType, accountName, creationId),
                )
                override fun clear(id: String) = registry.clearOwned(App.accountType, accountName, id)
                override fun quarantine(id: String) = PostLoginSetupMigration.persistPendingRecovery(
                    writeState = {
                        AccountSettings.writeSetupState(accountManager, account, PostLoginSetupState.RECOVERY_REQUIRED)
                    },
                    updateRegistry = {
                        registry.updateOwned(AccountCreationRegistry.Record(accountName, id,
                            AccountCreationRegistry.Phase.RECOVERY_REQUIRED, System.currentTimeMillis(), App.accountType))
                    }
                )
            }).create(creationId, fields)
        }
}
