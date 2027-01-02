/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.accounts.AccountManager
import android.util.Base64
import android.util.Log
import com.etebase.client.Client
import com.etebase.client.Utils
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.LoginName
import io.silentsuite.sync.SavedSignIn
import io.silentsuite.sync.loseSavedSignInKeys
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.notes.TestMsgPack
import io.silentsuite.sync.ui.ExactAccountIdentity
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The session the web sign-in hands over (the real JS save from web-session.json) becomes a
 * complete shared account, and a session that fails a check writes nothing.
 */
@RunWith(AndroidJUnit4::class)
class WebSessionAdmissionRuntimeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val first = InstrumentationRegistry.getInstrumentation().context.assets
        .open("web-session.json").bufferedReader().use { JSONObject(it.readText()) }.getJSONObject("first")
    private val server = FakeEtebaseServer()
    private val msgpack = "application/msgpack".toMediaType()
    private val seed = OkHttpClient.Builder().addInterceptor(server).build()
    private val username = "internal-qa-web-handoff@example.invalid"
    private val account = Account(username, App.accountType)
    private val manager = AccountManager.get(context)
    private var bearer: String? = "synthetic-login-first"
    private var renamed: String? = null

    // Answers the SDK's authenticated reads like the server; whoami is absent, as on older servers.
    private val gate = Interceptor { chain ->
        val request = chain.request()
        val path = request.url.encodedPath
        when {
            path.endsWith("/api/v1/authentication/whoami/") -> renamed?.let { name ->
                if (bearer == null || request.headers("Authorization") != listOf("Token $bearer")) reply(request, 401)
                else reply(request, 200).newBuilder()
                    .body("""{"id": 21, "username": "$name", "loginVersion": 1}""".toResponseBody("application/json".toMediaType())).build()
            } ?: reply(request, 404)
            request.method == "POST" && path == "/api/v1/collection/list_multi/" && bearer != null &&
                request.headers("Authorization") == listOf("Token $bearer") -> server.intercept(chain)
            else -> reply(request, 401)
        }
    }

    private fun reply(request: Request, code: Int) = Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
        .code(code).message("Test").body(TestMsgPack.encode(mapOf("code" to "test")).toResponseBody(msgpack)).build()

    private fun JSONObject.bytes(field: String) = Base64.decode(getString(field), Base64.NO_WRAP)

    @Before
    fun setUp() {
        removeAccount()
        val uid = first.getString("collectionUid")
        for ((path, field) in listOf("collection/" to "collection", "collection/$uid/item/batch/" to "batch")) {
            val request = Request.Builder().url(server.baseUrl + "api/v1/" + path)
                .post(first.bytes(field).toRequestBody(msgpack)).build()
            seed.newCall(request).execute().use { assertTrue("seed upload", it.isSuccessful) }
        }
        HttpClient.testInterceptor = gate
    }

    @After
    fun tearDown() {
        HttpClient.testInterceptor = null
        removeAccount()
        seed.connectionPool.evictAll()
        seed.dispatcher.executorService.shutdown()
    }

    private fun removeAccount() {
        if (account in manager.getAccountsByType(App.accountType)) manager.removeAccountExplicitly(account)
    }

    private fun admit(fingerprint: String = first.getString("fingerprint")) = WebSessionAdmission(context).admit(
        SessionHandoff.Message("A".repeat(43), username, fingerprint, first.getString("saved")))

    @Test
    fun aHandedOverSessionCreatesACompleteSharedAccount() {
        val outcome = admit()
        assertTrue("committed: $outcome", outcome is WebSessionAdmission.Outcome.Committed)
        val creationId = (outcome as WebSessionAdmission.Outcome.Committed).creationId
        assertEquals(SharedSessionRows.MARKER, manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED))
        assertEquals(true, AccountSettings.webHomeChoice(manager, account, creationId))
        assertEquals(creationId, manager.getUserData(account, AccountSettings.KEY_CREATION_ID))
        assertEquals(PostLoginSetupState.ACCOUNT_CREATED,
            AccountSettings.setupState(manager, account, PostLoginSetupMigration.isBootstrapped(context)))
        assertTrue("session stored", !AccountSettings(context, account).etebaseSession.isNullOrEmpty())
        assertTrue("and sealed", SavedSignIn.isSealed(manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION)))
        assertTrue("committed row", SharedSessionRows.committed(SharedSessionRows.Evidence(
            creationId, creationId,
            AccountSettings.setupState(manager, account, PostLoginSetupMigration.isBootstrapped(context)),
            manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED),
            AccountSettings.webHomeChoice(manager, account, creationId))))
        aChangedLoginEmailIsLearnedByTheSameRow(creationId)
    }

    /**
     * Android's own save of the handed-over session keeps the account. Its synthetic bytes are
     * logged so web CI can restore and decrypt the same save with the JS SDK (native-session.json).
     */
    @Test
    fun aNativeSaveOfTheHandedSessionKeepsTheAccount() {
        val restored = com.etebase.client.Account.restore(Client.create(seed, server.baseUrl), first.getString("saved"), null)
        val saved = restored.save(null)
        val again = com.etebase.client.Account.restore(Client.create(seed, server.baseUrl), saved, null)
        assertEquals(first.getString("fingerprint"), Utils.prettyFingerprint(again.invitationManager.pubkey))
        saved.chunked(1000).forEachIndexed { index, part -> Log.i("NativeSessionVector", "$index ${saved.length} $part") }
    }

    /** A shared row has no native form: once its key is lost, the web sign-in brings back the same row. */
    @Test
    fun aLostSharedSessionComesBackIntoTheSameRowAndNeverAddsOne() {
        val creationId = (admit() as WebSessionAdmission.Outcome.Committed).creationId
        val row = ExactAccountIdentity(account.type, account.name, creationId)
        val message = SessionHandoff.Message("A".repeat(43), username, first.getString("fingerprint"), first.getString("saved"))
        fun recover(row: ExactAccountIdentity) = WebSessionAdmission(context).recover(message, row)
        val sealed = manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION)
        assertEquals("a session that opens is kept", WebSessionAdmission.Outcome.Rejected("identity"), recover(row))
        loseSavedSignInKeys()
        assertEquals("another generation", WebSessionAdmission.Outcome.Rejected("identity"), recover(row.copy(creationId = "other")))
        assertEquals(sealed, manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION))
        assertEquals(WebSessionAdmission.Outcome.Committed(account, creationId), recover(row))
        assertTrue(!AccountSettings(context, account).etebaseSession.isNullOrEmpty())
        assertEquals(SharedSessionRows.MARKER, manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED))
        assertEquals(1, manager.getAccountsByType(App.accountType).count { it.name == username })
    }

    @Test
    fun aSessionForAnotherKeyWritesNothing() {
        assertEquals(WebSessionAdmission.Outcome.Rejected("identity"), admit(fingerprint = "00000 00000"))
        assertTrue("no row", account !in manager.getAccountsByType(App.accountType))
    }

    @Test
    fun aRevokedSessionWritesNothing() {
        bearer = null
        assertEquals(WebSessionAdmission.Outcome.Rejected("session"), admit())
        assertTrue("no row", account !in manager.getAccountsByType(App.accountType))
    }

    /** The login email was changed elsewhere: the row, its session and its data stay, under the new login. */
    private fun aChangedLoginEmailIsLearnedByTheSameRow(creationId: String) {
        fun login() = manager.getUserData(account, AccountSettings.KEY_USERNAME)
        fun learn(creationId: String) {
            LoginName.askAgainForTesting()
            val settings = AccountSettings(context, account)
            HttpClient.Builder(context, settings).build().use { LoginName.refresh(context, account, settings, it.okHttpClient, creationId) }
        }
        val session = AccountSettings(context, account).etebaseSession
        learn(creationId)
        assertEquals("a server without the answer changes nothing", username, login())
        renamed = "internal-qa-renamed@example.invalid"
        learn("another generation")
        assertEquals(username, login())
        learn(creationId)
        assertEquals(renamed, login())
        assertEquals(session, AccountSettings(context, account).etebaseSession)
        assertTrue("same row", ExactAccountRouting.validate(account, creationId, App.accountType, manager) != null)
        bearer = null
        renamed = "internal-qa-other@example.invalid"
        learn(creationId)
        assertEquals("a refused session teaches nothing", "internal-qa-renamed@example.invalid", login())
    }
}
