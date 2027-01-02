/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.os.SystemClock
import io.silentsuite.sync.externalcaldav.HostedCalendarSync
import io.silentsuite.sync.syncadapter.SchedulingControlHttp
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit

/**
 * Learns a hosted login email that was changed elsewhere. The session stays valid, but the server's
 * member lists name the new login, so birthdays, linked calendars and notes need it in
 * [AccountSettings.KEY_USERNAME]; the web home opens with it too. The row keeps its name.
 */
internal object LoginName {
    private val INTERVAL = TimeUnit.HOURS.toMillis(1)
    private val asked = ConcurrentHashMap<String, Long>()

    /** Never throws: a sync goes on with the name it has. */
    fun refresh(context: Context, account: Account, settings: AccountSettings, http: OkHttpClient, creationId: String?) {
        if (creationId.isNullOrBlank()) return
        val now = SystemClock.elapsedRealtime()
        if (asked[creationId]?.let { now - it < INTERVAL } == true) return
        runCatching {
            val uri = settings.uri ?: return
            if (uri.host != java.net.URI(Constants.etebaseServiceUrl).host) return
            val session = settings.etebaseSession ?: return
            val token = SessionBlob.token(session) ?: return
            val url = SessionRenewal.apiBase(uri.toString())?.resolve("authentication/whoami/") ?: return
            val name = SessionRenewal.client(context, settings, http, creationId).newBuilder()
                .callTimeout(15, TimeUnit.SECONDS).build()
                .newCall(Request.Builder().url(url).header("Authorization", "Token $token").build()).execute().use { response ->
                    // Servers without the route can't change a login name either.
                    if (response.code == 404) null
                    else if (!response.isSuccessful) return
                    else JSONObject(response.peekBody(MAX_BODY).string()).getString("username")
                }
            asked[creationId] = now
            if (!name.isNullOrBlank()) store(AccountManager.get(context), account, creationId, session, uri.toString(), name)
        }
    }

    /** Only while the row still holds the session that was asked about, or one renewed from it. */
    private fun store(manager: AccountManager, account: Account, creationId: String, session: String, uri: String, name: String) =
        synchronized(SessionRenewal.pairLock(account.name)) { synchronized(AccountSettings::class.java) {
            val known = manager.getUserData(account, AccountSettings.KEY_USERNAME)
            if (known == null || known == name || SessionRenewal.signOutPending(account.name, creationId) ||
                ExactAccountRouting.validate(account, creationId, App.accountType, manager) == null ||
                !SessionRenewal.sameSession(session, SavedSignIn.peek(manager, account, AccountSettings.KEY_ETEBASE_SESSION)))
                return@synchronized
            keepCalendarBinding(manager, account, creationId, uri, known)
            AccountSettings.writeVerified(manager, account, AccountSettings.KEY_USERNAME, name)
        } }

    /** A rename can be the first action after upgrading from a username-bound install. */
    fun keepCalendarBinding(manager: AccountManager, account: Account, creationId: String, uri: String, known: String) {
        if (!HostedCalendarSync.enabled(manager, account, creationId)) return
        uri.toHttpUrlOrNull()?.let { SchedulingControlHttp.origin(it) }?.let {
            HostedCalendarSync.binding(manager, account, creationId, it.toString(), known)
        }
    }

    internal fun askAgainForTesting() = asked.clear()

    private const val MAX_BODY = 4096L
}
