package io.silentsuite.sync.utils

import android.accounts.Account
import android.accounts.AccountManager
import android.os.Handler
import android.os.Looper
import io.silentsuite.sync.App
import io.silentsuite.sync.DepartingSession

object AndroidCompat {
    // Every explicit removal of a main row also ends its server session, once the exact row is gone.
    fun removeAccount(accountManager: AccountManager, account: Account) {
        if (account.type == App.accountType) AccountRowChanges.mainType.before()
        DepartingSession.removeExplicitly(accountManager, account, null)
    }
    fun removeAccount(accountManager: AccountManager, account: Account, creationId: String? = null, callback: (Boolean) -> Unit) {
        if (account.type == App.accountType) AccountRowChanges.mainType.before()
        val confirmed = runCatching { DepartingSession.removeExplicitly(accountManager, account, creationId) }.getOrDefault(false)
        Handler(Looper.getMainLooper()).post { callback(confirmed) }
    }
}
