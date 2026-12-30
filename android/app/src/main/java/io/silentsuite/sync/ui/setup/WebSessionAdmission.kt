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
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.SavedSignIn
import io.silentsuite.sync.SessionBlob
import io.silentsuite.sync.SessionRenewal
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.CustomSyncServer
import io.silentsuite.sync.ui.webapp.DeviceSignOut
import okhttp3.HttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONObject
import java.net.URI
import java.util.UUID

/**
 * Turns the web sign-in into an Android account, or refuses it.
 *
 * [admit] takes a session the page made, for the hosted service only, and checks it offline and with
 * one authenticated read before anything is written. [signIn] is for the user's own server: Android
 * signs in itself there, so the page never holds a token for it.
 * Every request is held to the one server by [SessionDestinationGuard].
 */
internal class WebSessionAdmission(private val context: Context) {
    sealed class Outcome {
        data class Committed(val account: Account, val creationId: String) : Outcome()
        /** Nothing was written; the web side may end the session it handed over. */
        data class Rejected(val reason: String) : Outcome()
        /** A row may exist. The web side must keep the session; startup recovery decides. */
        object Unknown : Outcome()
    }

    fun admit(message: SessionHandoff.Message): Outcome = checked(message) { username, session ->
        create(username, URI(Constants.etebaseServiceUrl).toString(), session, shared = true)
    }

    /**
     * Signs in again for a shared [row] whose saved session this phone can't open any more. The row stays, and
     * with it every unsent edit and its web profile: only the exact same account may take its place, and a row
     * whose session still opens keeps the one it shares with the web home.
     */
    fun recover(message: SessionHandoff.Message, row: ExactAccountIdentity): Outcome = checked(message) { username, session ->
        val account = Account(row.name, row.type)
        if (!SavedSignIn.canStore(AccountManager.get(context), account)) return@checked Outcome.Rejected(NOT_PROTECTED)
        val replaced = runCatching {
            val target = CredentialReplacement(context, account, row.creationId)
            target.lost && target.Verified(BaseConfigurationFinder.Configuration(target.uri, username, session, null))
                .save(active = { DeviceSignOut.readMarker(context)?.row != row })
        }.getOrDefault(false)
        if (replaced) Outcome.Committed(account, row.creationId) else Outcome.Rejected("identity")
    }

    private fun checked(message: SessionHandoff.Message, then: (username: String, session: String) -> Outcome): Outcome {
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
        return then(checked.first, checked.second)
    }

    /**
     * Signs in at [server], which Android checked and kept since the user chose it. No renewal is
     * asked for: the token stays the same, and the server extends it while it is used.
     * [wanted] is asked once more before anything is written.
     */
    fun signIn(
        server: CustomSyncServer, username: String, password: String, codes: MfaCodeProvider, wanted: () -> Boolean,
    ): Outcome {
        if (!App.postLoginBootstrapSucceeded || !PostLoginSetupMigration.isBootstrapped(context))
            return Outcome.Rejected("failed")
        val base = server.base.toString()
        return HttpClient.Builder(context, networkLogging = false).setForeground(true).build().use { http ->
            val attempt = OwnServerSignIn(server, codes)
            val client = attempt.client(EtebaseClientCertificates.httpClient(context, http.okHttpClient, base))
            val session = try {
                com.etebase.client.Account.login(Client.create(client, base), username, password).save(null)
            } catch (e: Exception) {
                return Outcome.Rejected(attempt.reason(e))
            }
            // The name, keys and server are the authenticated session's own; the typed name may be an alias.
            val saved = SessionBlob.identity(session)
            val outcome = when {
                !wanted() -> Outcome.Rejected("cancelled")
                saved == null || saved.renewable || !SessionHandoff.validUsername(saved.username) ||
                    saved.pubkey.size != 32 || !server.matches(saved.server) -> Outcome.Rejected("failed")
                else -> create(saved.username, base, session, shared = false)
            }
            // Nothing holds this session. Best effort: an unused one expires on the server.
            if (outcome is Outcome.Rejected) runCatching {
                SessionBlob.token(session)?.let {
                    client.newCall(SessionRenewal.logoutRequest(server.api, "Token $it")).execute().close()
                }
            }
            outcome
        }
    }

    private fun create(username: String, uri: String, session: String, shared: Boolean): Outcome {
        val account = Account(username, App.accountType)
        if (account in AccountManager.get(context).getAccountsByType(App.accountType)) return Outcome.Rejected("exists")
        val creationId = UUID.randomUUID().toString()
        val fields = SavedSignIn.protect(account, creationId, listOfNotNull(
            AccountSettings.KEY_URI to uri,
            AccountSettings.KEY_USERNAME to username,
            AccountSettings.KEY_SETTINGS_VERSION to AccountSettings.CURRENT_VERSION.toString(),
            AccountSettings.KEY_ETEBASE_SESSION to session,
            (AccountSettings.KEY_SESSION_SHARED to SharedSessionRows.MARKER).takeIf { shared },
            AccountSettings.webHomeChoiceField(creationId, enabled = true),
        )) ?: return Outcome.Rejected(NOT_PROTECTED)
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
                if (committed(account, creationId, shared)) Outcome.Committed(account, creationId) else Outcome.Unknown
            }
        }
    }

    private fun committed(account: Account, creationId: String, shared: Boolean): Boolean = runCatching {
        val manager = AccountManager.get(context)
        val evidence = SharedSessionRows.Evidence(
            manager.getUserData(account, AccountSettings.KEY_CREATION_ID), creationId,
            AccountSettings.setupState(manager, account, PostLoginSetupMigration.isBootstrapped(context)),
            manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED),
            AccountSettings.webHomeChoice(manager, account, creationId),
        )
        if (shared) SharedSessionRows.committed(evidence) else SharedSessionRows.committedOwnServer(evidence)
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

    companion object {
        /** This phone can't seal the session, so no row was added. */
        const val NOT_PROTECTED = "protection"
    }
}
