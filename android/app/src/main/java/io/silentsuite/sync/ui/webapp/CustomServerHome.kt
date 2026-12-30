/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountSessionStore
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.SessionBlob
import io.silentsuite.sync.SessionPair
import io.silentsuite.sync.SessionRenewal
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import java.io.IOException

/** The bundled web home for accounts on the user's own server. */
internal object CustomServerHome {
    /** On: the earlier Android screens are gone, so without it an account on its own server has no home. */
    private val compiled = true

    fun enabled(): Boolean = compiled || WebHomeGateOverride.customServers

    /**
     * The row's own server, or null for the hosted service and for every address the app and the
     * bundle could read differently. It is the address Android's sync really uses for this row.
     */
    fun server(stored: String?, bundle: WebAppBundle? = null): CustomSyncServer? {
        if (!enabled() || stored == null) return null
        return CustomSyncServer.fromAccount(stored, hosted(bundle))?.takeIf { SessionRenewal.apiBase(stored) == it.api }
    }

    /** The server a person typed on the sign-in page, under the same rules. */
    fun typed(input: String, bundle: WebAppBundle): CustomSyncServer? =
        if (enabled()) CustomSyncServer.fromInput(input, hosted(bundle)) else null

    private fun hosted(bundle: WebAppBundle?) = setOfNotNull(WebAppRequestPolicy.Origin.of(Constants.etebaseServiceUrl)) +
        bundle?.let { it.connectOrigins + it.origin + it.syncServerOrigin }.orEmpty()

    /** What one exact row may use now. Read again for every request, never kept as authority. */
    class Admission(val server: CustomSyncServer, val username: String, val pubkey: ByteArray, val session: SessionPair) {
        fun sameAccount(other: Admission) = server.base == other.server.base && username == other.username &&
            pubkey.contentEquals(other.pubkey)
    }

    /**
     * The row's server, session user and current session, when the user chose the web home for this
     * exact row and no sign-out has begun. An [IOException] says that the session can't be opened right now. The name comes from the authenticated session: the stored
     * login name of an older row may be an alias or use another case. Off the main thread is fine.
     */
    fun admit(context: Context, row: ExactAccountIdentity, bundle: WebAppBundle): Admission? = runCatching {
        if (!enabled() || !App.postLoginBootstrapSucceeded || DeviceSignOut.readMarker(context)?.row == row) return null
        val manager = AccountManager.get(context)
        val account = Account(row.name, row.type)
        // Read as one pair, so a renewal or sign-out in progress is never seen half done.
        val session = synchronized(SessionRenewal.pairLock(account.name)) {
            AccountSessionStore(context, account, row.creationId).read()
        } ?: return null
        val phase = AccountSettings.setupState(manager, account, PostLoginSetupMigration.isBootstrapped(context))
        // A marked row shares its session with the web home by other rules.
        if (phase != PostLoginSetupState.COMPLETE || manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED) != null ||
            AccountSettings.webHomeChoice(manager, account, row.creationId) != true) return null
        val server = server(manager.getUserData(account, AccountSettings.KEY_URI), bundle) ?: return null
        val saved = SessionBlob.identity(session.session) ?: return null
        // The page must never hold a renewal grant: only Android renews this session.
        if (saved.renewable || saved.username.isBlank() || saved.pubkey.size != 32 || !server.matches(saved.server)) return null
        Admission(server, saved.username, saved.pubkey, session)
    }.getOrElse { if (it is IOException) throw it else null }

    /**
     * The session copy that seeds an empty web profile: the account's keys, without its access token.
     * Every request is authorized by Android, so the page neither needs nor receives a usable token.
     * It names the server as Android does, because the two SDKs read a missing last slash differently.
     */
    fun seed(admission: Admission): String? =
        SessionBlob.withToken(admission.session.session, admission.session.token, PAGE_TOKEN)
            ?.let { SessionBlob.withServer(it, admission.server.base.toString()) }

    const val PAGE_TOKEN = "0000000000000000000000000000000000000000"
}
