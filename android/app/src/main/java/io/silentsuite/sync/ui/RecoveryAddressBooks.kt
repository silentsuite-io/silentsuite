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
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.ui.setup.ExactAccountRouting

/** An address book offered by Settings → Recover deleted contacts; identifiers and name only. */
internal data class RecoveryAddressBook(val uid: String, val name: String)

internal object RecoveryAddressBooks {
    /**
     * No-network instrumentation seam for the address books the recovery picker lists for one
     * exact account generation. Production reads the account's local collection cache.
     */
    @VisibleForTesting
    @JvmField internal var loadOverride: ((Context, Account, String) -> List<RecoveryAddressBook>)? = null

    fun load(context: Context, account: Account, creationId: String): List<RecoveryAddressBook>? {
        if (ExactAccountRouting.validate(account, creationId, App.accountType, AccountManager.get(context)) == null)
            return null
        if (BuildConfig.DEBUG) loadOverride?.let { return it(context, account, creationId) }
        return try {
            val settings = AccountSettings(context, account)
            val cache = io.silentsuite.sync.EtebaseLocalCache.getInstance(context, account.name)
            io.silentsuite.sync.HttpClient.Builder(context).setForeground(true).build().use { httpClient ->
                val colMgr = io.silentsuite.sync.EtebaseLocalCache.getEtebase(context, httpClient.okHttpClient, settings).collectionManager
                synchronized(cache) {
                    cache.decodableCollectionList(colMgr, io.silentsuite.sync.Constants.ETEBASE_TYPE_ADDRESS_BOOK) { _, error ->
                        // The binding's message can quote a decrypted value; log only the exception class.
                        io.silentsuite.sync.log.Logger.log.warning("Skipping an address book that could not be decoded: ${error.javaClass.name}")
                    }
                }.map { RecoveryAddressBook(it.col.uid, it.meta.name.orEmpty()) }
            }
        } catch (e: Exception) {
            io.silentsuite.sync.log.Logger.log.warning("Could not list address books for recovery: ${e.javaClass.name}")
            null
        }
    }
}
