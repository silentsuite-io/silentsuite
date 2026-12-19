/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync

import android.accounts.Account
import android.accounts.AccountManager
import android.accounts.OnAccountsUpdateListener
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.annotation.VisibleForTesting
import com.etebase.client.Account as EtebaseAccount
import com.etebase.client.Client
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.ExactAccountIdentity
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.Future
import java.util.concurrent.TimeUnit

/**
 * Ends the server session of a main account row once that exact row is gone, whichever path removed it.
 *
 * The credential is read in memory only, while the exact generation (creation ID) is still checked, and is
 * used only after the removal is confirmed: a row that stays keeps a working session, and a same-name row added
 * later is never read. Nothing is written to disk, so a process that dies between removal and revocation leaves
 * a server session that nobody holds; it ends when the server expires it.
 */
object DepartingSession {
    enum class Outcome { ENDED, UNVERIFIED }

    private class Captured(val identity: ExactAccountIdentity, val session: String, val server: String, val until: Long)

    private val executor = Executors.newCachedThreadPool()
    private val observed = ConcurrentHashMap<ExactAccountIdentity, Captured>()
    private val outcomes = ConcurrentHashMap<ExactAccountIdentity, Future<Outcome>>()

    /** The revocation itself. Tests replace it; production logs the session out through the SDK. */
    @VisibleForTesting
    internal var revoker: (session: String, server: String) -> Outcome = ::sdkLogout

    private const val OBSERVE_MS = 60_000L
    internal const val REVOKE_WAIT_MS = 5_000L

    private fun capture(manager: AccountManager, account: Account, expectedCreationId: String?): Captured? {
        if (account.type != App.accountType) return null
        val row = manager.getAccountsByType(account.type).firstOrNull { it.name == account.name } ?: return null
        val creationId = manager.getUserData(row, AccountSettings.KEY_CREATION_ID)?.takeIf(String::isNotBlank) ?: return null
        if (expectedCreationId != null && creationId != expectedCreationId) return null
        val session = manager.getUserData(row, AccountSettings.KEY_ETEBASE_SESSION) ?: return null
        val server = manager.getUserData(row, AccountSettings.KEY_URI) ?: Constants.etebaseServiceUrl
        return Captured(ExactAccountIdentity(row.type, row.name, creationId), session, server,
            SystemClock.elapsedRealtime() + OBSERVE_MS)
    }

    private fun absent(manager: AccountManager, identity: ExactAccountIdentity): Boolean =
        manager.getAccountsByType(identity.type).none {
            it.name == identity.name && manager.getUserData(it, AccountSettings.KEY_CREATION_ID) == identity.creationId
        }

    /**
     * Explicit removal (no authenticator): reads the session on this thread right before the removal and revokes
     * it only when the removal answered true and that exact generation is gone.
     */
    fun removeExplicitly(manager: AccountManager, account: Account, expectedCreationId: String?): Boolean {
        val captured = runCatching { capture(manager, account, expectedCreationId) }.getOrNull()
        val removed = manager.removeAccountExplicitly(account)
        if (removed && captured != null && runCatching { absent(manager, captured.identity) }.getOrDefault(false))
            revoke(captured)
        return removed
    }

    /**
     * The authenticator allowed a removal (system Settings, an AccountManager.removeAccount request). An allowance
     * is not a removal: the session is revoked only when the process listener sees that exact generation gone,
     * within [OBSERVE_MS].
     */
    fun allowedRemoval(context: Context, account: Account?) {
        account ?: return
        runCatching { capture(AccountManager.get(context), account, null) }.getOrNull()?.let { observed[it.identity] = it }
    }

    /** Registered once from App.onCreate. */
    fun start(context: Context) {
        val manager = AccountManager.get(context)
        val listener = OnAccountsUpdateListener { settleObserved(manager) }
        runCatching { manager.addOnAccountsUpdatedListener(listener, Handler(Looper.getMainLooper()), false, arrayOf(App.accountType)) }
    }

    @VisibleForTesting
    internal fun settleObserved(manager: AccountManager) {
        val now = SystemClock.elapsedRealtime()
        for ((identity, captured) in observed) {
            when {
                runCatching { absent(manager, identity) }.getOrDefault(false) ->
                    if (observed.remove(identity, captured)) revoke(captured)
                now > captured.until -> observed.remove(identity, captured)
            }
        }
    }

    private fun revoke(captured: Captured) {
        outcomes[captured.identity] = executor.submit<Outcome> {
            runCatching { revoker(captured.session, captured.server) }.getOrDefault(Outcome.UNVERIFIED)
        }
    }

    /** The revocation outcome for [identity], waited for at most [REVOKE_WAIT_MS]; null when none was started. */
    fun awaitOutcome(identity: ExactAccountIdentity): Outcome? {
        val future = outcomes.remove(identity) ?: return null
        return runCatching { future.get(REVOKE_WAIT_MS, TimeUnit.MILLISECONDS) }.getOrDefault(Outcome.UNVERIFIED)
    }

    private fun sdkLogout(session: String, server: String): Outcome {
        val work = executor.submit<Outcome> {
            try {
                EtebaseAccount.restore(Client.create(HttpClient.sharedClient, server), session, null).logout()
                Outcome.ENDED
            } catch (e: Exception) {
                // A session the server no longer knows (for example the shared one, already ended) is ended.
                if (e.javaClass.simpleName.contains("Unauthorized")) Outcome.ENDED else Outcome.UNVERIFIED
            }
        }
        return try {
            work.get(REVOKE_WAIT_MS, TimeUnit.MILLISECONDS)
        } catch (_: Exception) {
            work.cancel(true)
            Logger.log.warning("Could not confirm the end of a departing server session")
            Outcome.UNVERIFIED
        }
    }
}
