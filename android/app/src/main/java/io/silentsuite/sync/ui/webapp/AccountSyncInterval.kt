/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.ContentResolver
import android.content.Context
import android.provider.CalendarContract
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.utils.TaskProviderHandling
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

/** One interval across all services, including accounts created before integration modes. */
internal class AccountSyncInterval(private val context: Context, private val row: ExactAccountIdentity) {
    private val account = Account(row.name, row.type)
    private val policy = SystemSyncPolicy(context)

    private fun authorities() = listOfNotNull(CalendarContract.AUTHORITY, App.addressBooksAuthority,
        TaskProviderHandling.getWantedTaskSyncProvider(context)?.authority)

    fun read(snapshot: SystemSyncPolicy.Snapshot, settings: AccountSettings): Long? =
        if (policy.hasManagedModes(account)) snapshot.interval
        else authorities().firstNotNullOfOrNull { settings.getSyncInterval(it) }

    /** Put back a missing schedule without changing the interval the account already has. */
    suspend fun restore(allowed: () -> Boolean) {
        val snapshot = policy.read(account, row.creationId) ?: return
        if (snapshot.interval <= 0) return
        if (policy.hasManagedModes(account)) {
            save(snapshot.interval, allowed)
            return
        }
        // Without managed modes each service has its own switch. One that is still on but lost its schedule reads
        // as manual there; one that is off was set to manual and stays so.
        val settings = AccountSettings(context, account)
        for (authority in authorities())
            if (ContentResolver.getIsSyncable(account, authority) > 0 && ContentResolver.getSyncAutomatically(account, authority) &&
                ContentResolver.getPeriodicSyncs(account, authority).isEmpty() && allowed())
                settings.setSyncInterval(authority, snapshot.interval)
        BackgroundRefresh.schedule(context.applicationContext)
    }

    /** Null denotes an unavailable policy or no syncable authority. */
    suspend fun save(seconds: Long, allowed: () -> Boolean): Boolean? {
        if (seconds !in WebSettingsProtocol.intervals || !allowed() ||
            policy.read(account, row.creationId)?.readable != true) return null
        val confirmed = if (policy.hasManagedModes(account)) {
            withContext(Dispatchers.IO) {
                when (policy.setInterval(account, row.creationId, seconds)) {
                    SystemSyncPolicy.Result.APPLIED -> true
                    SystemSyncPolicy.Result.WAITING -> {
                        val stored = policy.read(account, row.creationId)
                        stored != null && stored.readable && stored.interval == seconds
                    }
                    SystemSyncPolicy.Result.UNAVAILABLE, SystemSyncPolicy.Result.STALE -> false
                }
            }
        } else {
            val settings = AccountSettings(context, account)
            val targets = authorities().filter { settings.getSyncInterval(it) != null }
            if (targets.isEmpty()) return null
            targets.all { authority ->
                if (!allowed()) false
                else {
                    if (settings.getSyncInterval(authority) != seconds) settings.setSyncInterval(authority, seconds)
                    settings.getSyncInterval(authority) == seconds
                }
            }
        }
        // Also remove the web refresh job immediately on a change to manual sync.
        if (confirmed) BackgroundRefresh.schedule(context.applicationContext)
        return confirmed
    }
}
