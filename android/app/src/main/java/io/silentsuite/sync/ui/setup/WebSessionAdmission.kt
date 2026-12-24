/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import com.etebase.client.Client
import com.etebase.client.FetchOptions
import com.etebase.client.Utils
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.HttpClient
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.URI
import java.util.UUID

/**
 * Turns the session the web sign-in handed over into an Android account, or refuses it.
 *
 * Hosted service only. The session is checked offline and with one authenticated read before
 * anything is written, and every request is held to the hosted server by [SessionDestinationGuard].
 */
internal class WebSessionAdmission(private val context: Context) {
    sealed class Outcome {
        data class Committed(val account: Account, val creationId: String) : Outcome()
        /** Nothing was written; the web side may end the session it handed over. */
        data class Rejected(val reason: String) : Outcome()
        /** A row may exist. The web side must keep the session; startup recovery decides. */
        object Unknown : Outcome()
    }

    fun admit(message: SessionHandoff.Message): Outcome {
        if (!App.postLoginBootstrapSucceeded || !PostLoginSetupMigration.isBootstrapped(context))
            return Outcome.Rejected("unavailable")
        val base = SessionDestinationGuard.canonicalBase(Constants.etebaseServiceUrl) ?: return Outcome.Rejected("server")
        var authorization: String? = null
        val checked = HttpClient.Builder(context).build().use { http ->
            val client = http.okHttpClient.newBuilder().apply {
                // The SDK keeps its token to itself; the identity check below reuses the one it sends.
                // First, so it sees every request the SDK makes.
                interceptors().add(0, okhttp3.Interceptor { chain ->
                    chain.request().header("Authorization")?.let { if (authorization == null) authorization = it }
                    chain.proceed(chain.request())
                })
            }
                .followRedirects(false).followSslRedirects(false)
                .addInterceptor(SessionDestinationGuard(base))
                // The sign-in screen cannot be left during these requests.
                .callTimeout(30, java.util.concurrent.TimeUnit.SECONDS)
                .build()
            val account = try {
                com.etebase.client.Account.restore(Client.create(client, base.toString()), message.session, null)
            } catch (_: Exception) {
                return Outcome.Rejected("restore")
            }
            if (Utils.prettyFingerprint(account.invitationManager.pubkey) != message.fingerprint)
                return Outcome.Rejected("identity")
            try {
                account.collectionManager.list(Constants.SYNCED_COLLECTION_TYPES, FetchOptions().limit(1))
            } catch (_: UnauthorizedException) {
                return Outcome.Rejected("session")
            } catch (_: Exception) {
                return Outcome.Rejected("network")
            }
            val token = authorization ?: return Outcome.Rejected("session")
            val username = whoami(client, base, token, message.username) ?: return Outcome.Rejected("identity")
            if (!username.equals(message.username, ignoreCase = true)) return Outcome.Rejected("identity")
            username to account.save(null)
        }
        val (username, session) = checked
        val account = Account(username, App.accountType)
        if (account in AccountManager.get(context).getAccountsByType(App.accountType)) return Outcome.Rejected("exists")
        val creationId = UUID.randomUUID().toString()
        val fields = listOf(
            AccountSettings.KEY_URI to URI(Constants.etebaseServiceUrl).toString(),
            AccountSettings.KEY_USERNAME to username,
            AccountSettings.KEY_SETTINGS_VERSION to AccountSettings.CURRENT_VERSION.toString(),
            AccountSettings.KEY_ETEBASE_SESSION to session,
            AccountSettings.KEY_SESSION_SHARED to SharedSessionRows.MARKER,
            AccountSettings.webHomeChoiceField(creationId, enabled = true),
        )
        val result = try {
            AccountRowCreation.create(context, username, creationId, fields)
        } catch (_: Exception) {
            return Outcome.Unknown
        }
        return when (result) {
            AccountCreationCoordinator.Result.EXISTS_OR_BUSY -> Outcome.Rejected("exists")
            AccountCreationCoordinator.Result.NOT_ADDED -> Outcome.Rejected("create")
            AccountCreationCoordinator.Result.QUARANTINED, AccountCreationCoordinator.Result.QUARANTINE_FAILED -> Outcome.Unknown
            AccountCreationCoordinator.Result.CREATED, AccountCreationCoordinator.Result.ACCOUNT_CREATED_QUARANTINED -> {
                if (committed(account, creationId)) Outcome.Committed(account, creationId) else Outcome.Unknown
            }
        }
    }

    private fun committed(account: Account, creationId: String): Boolean = runCatching {
        val manager = AccountManager.get(context)
        SharedSessionRows.committed(SharedSessionRows.Evidence(
            manager.getUserData(account, AccountSettings.KEY_CREATION_ID), creationId,
            AccountSettings.setupState(manager, account, PostLoginSetupMigration.isBootstrapped(context)),
            manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED),
            AccountSettings.webHomeChoice(manager, account, creationId),
        ))
    }.getOrDefault(false)

    /** The server's canonical username for [token], the handed-over name where the route is absent, or null. */
    private fun whoami(client: OkHttpClient, base: HttpUrl, token: String, fallback: String): String? = runCatching {
        val url = base.resolve("api/v1/authentication/whoami/") ?: return null
        client.newCall(Request.Builder().url(url).header("Authorization", token).build()).execute().use { response ->
            when {
                response.code == 404 -> fallback
                response.isSuccessful -> JSONObject(response.body?.string() ?: return null).getString("username")
                else -> null
            }
        }
    }.getOrNull()
}
