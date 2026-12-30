/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.SavedSignIn
import io.silentsuite.sync.SavedSignInLost
import io.silentsuite.sync.SessionBlob
import io.silentsuite.sync.SessionGrant
import io.silentsuite.sync.SessionRenewal
import io.silentsuite.sync.externalcaldav.HostedCalendarSync
import io.silentsuite.sync.syncadapter.SchedulingControlHttp
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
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
    /** As the row stores it. Compared as such, so a session that can't be opened any more can be replaced too. */
    private val row = requireNotNull(read(AccountSettings.KEY_ETEBASE_SESSION)).also { require(it.isNotBlank()) }
    /** Null when it can't be opened any more; then the owner kept beside it says whose row this is. */
    private val session = try {
        SavedSignIn.get(manager, account, AccountSettings.KEY_ETEBASE_SESSION)
    } catch (_: SavedSignInLost) {
        null
    }

    /** Only signing in again helps; the row, its data and its web profile stay. */
    val lost get() = session == null

    /** Whether the web home uses this row's session. Older hosted rows have a web sign-in of their own. */
    private val sharesWithWeb = SharedSessionRows.isShared(read(AccountSettings.KEY_SESSION_SHARED)) ||
        uri.host != URI(Constants.etebaseServiceUrl).host

    private fun opened() = SavedSignIn.peek(manager, account, AccountSettings.KEY_ETEBASE_SESSION)

    private fun named(name: String) =
        read(AccountSettings.KEY_USERNAME) == name && read(AccountSettings.KEY_URI) == uri.toString() && sameRow()
    private fun matches(name: String, stored: String) = read(AccountSettings.KEY_ETEBASE_SESSION) == stored && named(name)

    /** What the row stores while it is the session read when the form opened, or one this process renewed from it. */
    private fun stored() = read(AccountSettings.KEY_ETEBASE_SESSION)?.takeIf {
        it == row || (session != null && SessionRenewal.sameSession(session, opened()))
    }

    fun current() = stored()?.let { matches(username, it) } == true

    /** Restore offline on the IO dispatcher. A renamed login can still own the same encrypted data. */
    inner class Verified(candidate: BaseConfigurationFinder.Configuration) {
        private val name = candidate.userName
        private val token = requireNotNull(candidate.etebaseSession)
        private val grant = SessionGrant.encodeFor(token, SessionBlob.token(token), candidate.refreshGrant)

        init {
            require(!candidate.isFailed && candidate.url == uri && name.isNotBlank() && token.isNotBlank() && current())
            val settings = AccountSettings(app, account)
            HttpClient.Builder(app).build().use { httpClient ->
                fun key(value: String) = EtebaseLocalCache.getEtebase(app, httpClient.okHttpClient, settings, value)
                    .invitationManager.pubkey
                val previous = if (session != null) key(session)
                    else requireNotNull(SavedSignIn.owner(manager, account, creationId)).pubkey
                require(previous.isNotEmpty() && previous.contentEquals(key(token)))
                require(session != null || SavedSignIn.owns(manager, account, creationId, token))
            }
        }

        /**
         * Android has no multi-field transaction. Undo only values this attempt still owns. Under the
         * session renewal pair lock, in the order grant cleared, session, grant, so a renewal that was
         * in flight can't overwrite this sign-in or pair its grant with it.
         */
        fun save(
            active: () -> Boolean,
            write: (String, String) -> Boolean = { key, value ->
                if (key == AccountSettings.KEY_ETEBASE_SESSION) SavedSignIn.write(manager, account, key, value)
                else AccountSettings.writeVerified(manager, account, key, value)
            },
        ): Boolean = synchronized(SessionRenewal.pairLock(account.name)) { synchronized(AccountSettings::class.java) {
            if (!active() || !current()) return@synchronized false
            val before = stored() ?: return@synchronized false
            // A rename can be the first action after upgrading from a username-bound install.
            if (name != username && HostedCalendarSync.enabled(manager, account, creationId)) {
                uri.toString().toHttpUrlOrNull()?.let { SchedulingControlHttp.origin(it) }?.let {
                    HostedCalendarSync.binding(manager, account, creationId, it.toString(), username)
                }
            }
            val previousGrant = read(AccountSettings.KEY_ETEBASE_REFRESH)
            fun putBack(key: String, value: String?) = AccountSettings.writeVerified(manager, account, key, value)
            fun renewed() = opened() == token && named(name)
            var saved = false
            try {
                saved = (!lost || !sharesWithWeb || SavedSignIn.forgetWebSecret(manager, account)) &&
                    (name == username || write(AccountSettings.KEY_USERNAME, name)) &&
                    active() && matches(name, before) && putBack(AccountSettings.KEY_ETEBASE_REFRESH, null) &&
                    write(AccountSettings.KEY_ETEBASE_SESSION, token) &&
                    (grant == null || SavedSignIn.write(manager, account, AccountSettings.KEY_ETEBASE_REFRESH, grant)) &&
                    active() && renewed()
                saved
            } finally {
                if (!saved) {
                    if (renewed() && putBack(AccountSettings.KEY_ETEBASE_REFRESH, null))
                        putBack(AccountSettings.KEY_ETEBASE_SESSION, before)
                    // The previous grant is bound to the previous token, so restoring it is safe in any order.
                    if (matches(name, before) || matches(username, before)) putBack(AccountSettings.KEY_ETEBASE_REFRESH, previousGrant)
                    if (name != username && matches(name, before)) write(AccountSettings.KEY_USERNAME, username)
                }
            }
        } }
    }
}
