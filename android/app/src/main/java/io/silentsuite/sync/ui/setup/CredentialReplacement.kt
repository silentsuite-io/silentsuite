/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import java.net.URI

/** Process-only snapshot taken when the user opens the form. Never follow a replacement row. */
internal class CredentialReplacement(
    context: Context,
    val account: Account,
    private val creationId: String,
) {
    private val app = context.applicationContext
    private val manager = AccountManager.get(app)
    private fun read(key: String) = manager.getUserData(account, key)
    private fun sameRow() = ExactAccountRouting.validate(account, creationId, App.accountType, manager) != null

    init { check(sameRow()) }

    val uri = URI(requireNotNull(read(AccountSettings.KEY_URI))).also { require(it.host != null) }
    val username = requireNotNull(read(AccountSettings.KEY_USERNAME))
    private val session = requireNotNull(read(AccountSettings.KEY_ETEBASE_SESSION)).also { require(it.isNotBlank()) }

    private fun matches(name: String, token: String) =
        read(AccountSettings.KEY_USERNAME) == name && read(AccountSettings.KEY_ETEBASE_SESSION) == token &&
            read(AccountSettings.KEY_URI) == uri.toString() && sameRow()

    fun current() = matches(username, session)

    /** Restore offline on the IO dispatcher. A renamed login can still own the same encrypted data. */
    inner class Verified(candidate: BaseConfigurationFinder.Configuration) {
        private val name = candidate.userName
        private val token = requireNotNull(candidate.etebaseSession)

        init {
            require(!candidate.isFailed && candidate.url == uri && name.isNotBlank() && token.isNotBlank() && current())
            val settings = AccountSettings(app, account)
            HttpClient.Builder(app).build().use { httpClient ->
                fun key(value: String) = EtebaseLocalCache.getEtebase(app, httpClient.okHttpClient, settings, value)
                    .invitationManager.pubkey
                val previous = key(session)
                require(previous.isNotEmpty() && previous.contentEquals(key(token)))
            }
        }

        /** Android has no multi-field transaction. Undo only values this attempt still owns. */
        fun save(
            active: () -> Boolean,
            write: (String, String) -> Boolean = { key, value ->
                AccountSettings.writeVerified(manager, account, key, value)
            },
        ): Boolean = synchronized(AccountSettings::class.java) {
            if (!active() || !current()) return@synchronized false
            var saved = false
            try {
                saved = (name == username || write(AccountSettings.KEY_USERNAME, name)) &&
                    active() && matches(name, session) && write(AccountSettings.KEY_ETEBASE_SESSION, token) &&
                    active() && matches(name, token)
                saved
            } finally {
                if (!saved) {
                    if (matches(name, token)) write(AccountSettings.KEY_ETEBASE_SESSION, session)
                    if (name != username && matches(name, session)) write(AccountSettings.KEY_USERNAME, username)
                }
            }
        }
    }
}
