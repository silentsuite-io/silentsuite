package io.silentsuite.sync.ui.setup

import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.etebase.client.Account
import com.etebase.client.Client
import com.etebase.client.FetchOptions
import com.etebase.client.exceptions.ConnectionException
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.notes.TestMsgPack
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.IOException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** SDK login from a JS account with its bearer cleared, using a local fixture and scripted factors. */
@RunWith(AndroidJUnit4::class)
class WebLoginRuntimeTest {
    private val vector = InstrumentationRegistry.getInstrumentation().context.assets
        .open("web-login.json").bufferedReader().use { JSONObject(it.readText()) }
    private fun bytes(key: String) = Base64.decode(vector.getString(key), Base64.NO_WRAP)
    private val signup = TestMsgPack.decode(bytes("signup")) as Map<*, *>
    private val key = signup["pubkey"] as ByteArray
    private val username = "device@example.invalid"
    private val type = "etebase.vevent"
    private val server = FakeEtebaseServer("https://umbrel.test.invalid/")
    private val web = "Token synthetic-auth-token-2"
    private val device = "Token synthetic-device"
    private val active = mutableSetOf(web)
    private var allowed = server.baseUrl
    private var expectedUser = username
    private var returnedUser = username
    private var returnedKey = key
    private var lostReply = false
    private var challenges = 0
    private var loginRequests = 0
    private var signedLogins = 0
    private var verifications = 0
    private var blocked = false
    private var identityChecked = false
    private var committed = false
    private var now = 0L
    private var prompt: MfaCodeProvider? = null
    private val mfa = MfaLoginInterceptor(MfaCodeProvider { methods, retry, remaining ->
        prompt?.requestCode(methods, retry, remaining)
    }) { now }
    private val http = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .addInterceptor(mfa)
        .addInterceptor { chain -> guard(chain) }
        .addInterceptor { chain -> answer(chain) }
        .addInterceptor(server)
        .build()

    @Suppress("UNCHECKED_CAST")
    private fun collection(): Map<String, Any?> {
        val collection = TestMsgPack.decode(bytes("collection")) as Map<String, Any?>
        // CollectionItemOut supplies null when the JS upload omits this field.
        val item = collection.getValue("item") as Map<String, Any?>
        return collection + ("item" to (mapOf<String, Any?>("encryptionKey" to null) + item))
    }

    init {
        server.addCollection(collection())
    }

    @After
    fun close() {
        http.connectionPool.evictAll()
        http.dispatcher.executorService.shutdown()
    }

    private fun Request.payload() =
        TestMsgPack.decode(Buffer().also { requireNotNull(body).writeTo(it) }.readByteArray()) as Map<*, *>

    private fun Request.reply(status: Int, data: Any): Response =
        Response.Builder().request(this).protocol(Protocol.HTTP_1_1).code(status).message("Fixture")
            .body((if (status == 204) ByteArray(0) else TestMsgPack.encode(data))
                .toResponseBody("application/msgpack".toMediaType())).build()

    private fun Request.refuse(code: String = "unauthorized") =
        reply(401, mapOf("code" to code, "detail" to "Denied"))

    // Downstream of MfaLoginInterceptor so both login and mfa/verify responses
    // are inspected. fetchToken retains the old user fields on the SDK account.
    private fun guard(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val path = request.url.encodedPath
        if (!request.url.toString().startsWith(allowed + "api/v1/") ||
            (path.endsWith("/login_challenge/") && request.payload()["username"] != expectedUser)) {
            blocked = true
            return request.refuse()
        }
        val response = chain.proceed(request)
        if (response.isSuccessful && (path.endsWith("/login/") || path.endsWith("/mfa/verify/"))) {
            val result = TestMsgPack.decode(response.peekBody(65536L).bytes()) as Map<*, *>
            val user = result["user"] as Map<*, *>
            if (user["username"] != expectedUser || !(user["pubkey"] as ByteArray).contentEquals(key)) {
                response.close()
                blocked = true
                return request.refuse()
            }
            identityChecked = true
        }
        return response
    }

    private fun answer(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val auth = request.header("Authorization")
        val path = request.url.encodedPath.removePrefix("/api/v1/")
        if (request.method != "POST") return request.refuse()
        if (path == "collection/list_multi/") {
            if (auth == null || auth !in active) return request.refuse()
            return chain.proceed(request)
        }
        if (path == "authentication/logout/") {
            if (auth == null || !active.remove(auth)) return request.refuse()
            return request.reply(204, emptyMap<String, String>())
        }
        if (auth != null) return request.refuse()
        val body = request.payload()
        when (path) {
            "authentication/login_challenge/" -> {
                if (++challenges != 1 || body["username"] != username) return request.refuse()
                return request.reply(200, mapOf("salt" to signup["salt"], "challenge" to bytes("challenge"), "version" to 1))
            }
            "authentication/login/" -> {
                loginRequests++
                // Node verifies this exact signed response against the JS signup
                // key. Each fixture accepts it once, after issuing its challenge.
                if (challenges != 1 || signedLogins != 0 ||
                    !(body["response"] as ByteArray).contentEquals(bytes("response")) ||
                    !(body["signature"] as ByteArray).contentEquals(bytes("signature"))) return request.refuse()
                signedLogins++
                if (prompt != null) return request.reply(401, mapOf(
                    "code" to "mfa_required", "mfaToken" to "pending", "methods" to listOf("totp", "recovery")))
            }
            "authentication/mfa/verify/" -> {
                if (signedLogins != 1 || prompt == null || body["mfaToken"] != "pending") return request.refuse()
                verifications++
                val next = body["method"] == "totp" && body["code"] == "222222" && now >= 30000L
                val recovery = body["method"] == "recovery" && body["code"] == "unused"
                if (!next && !recovery) return request.refuse("mfa_invalid_code")
            }
            else -> return request.refuse()
        }
        if (!active.add(device)) return request.refuse()
        if (lostReply) throw IOException("Lost login response")
        val user = mapOf("username" to returnedUser, "email" to returnedUser,
            "pubkey" to returnedKey, "encryptedContent" to signup["encryptedContent"])
        return request.reply(200, mapOf("user" to user, "token" to device.removePrefix("Token ")))
    }

    private fun client() = Client.create(http, allowed)
    private fun original() = Account.restore(client(), vector.getString("saved"), null)

    // The pinned JNI binding fails to restore with an explicit storage key.
    // Authenticate the WebCrypto envelope first, then use the same null-key
    // restore as EtebaseLocalCache to isolate the bearer-free login test.
    private fun transfer(storageKey: ByteArray = bytes("storageKey")): Account {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, SecretKeySpec(storageKey, "AES"), GCMParameterSpec(128, bytes("iv")))
        val saved = cipher.doFinal(bytes("transfer")).toString(Charsets.UTF_8)
        return Account.restore(client(), saved, null)
    }

    private fun login(): Account {
        val account = transfer()
        assertTrue("restored key", account.invitationManager.pubkey.contentEquals(key))
        account.fetchToken()
        assertTrue("fresh authenticated identity",
            identityChecked && signedLogins == 1 && loginRequests == 1 && challenges == 1)
        val restored = Account.restore(client(), account.save(null), null)
        committed = true
        return restored
    }

    private fun sync(account: Account) {
        val manager = account.collectionManager
        val page = manager.list(type)
        val calendar = page.data.single()
        assertTrue("authenticated metadata", calendar.verify() && calendar.meta.name == "Shared calendar")
        assertTrue("decrypted JS content", calendar.content.contentEquals("from JS".toByteArray()))
        val cursor = requireNotNull(page.stoken)
        val delta = manager.list(type, FetchOptions().stoken(cursor))
        assertTrue("incremental read", page.isDone && delta.isDone && delta.data.isEmpty() && delta.stoken == cursor)
    }

    private fun denied(account: Account) {
        assertThrows(UnauthorizedException::class.java) { account.collectionManager.list(type) }
    }

    @Test
    fun bearerFreeLoginSurvivesWebLogout() {
        denied(transfer())
        val browser = original()
        sync(browser)
        val native = login()
        assertTrue("distinct sessions", active == setOf(web, device))
        browser.logout()
        denied(browser)
        sync(native)
        assertTrue("only device remains", active == setOf(device) && verifications == 0)
    }

    @Test
    fun replayThenNextFactorAndDeviceLogoutLeaveWebActive() {
        prompt = MfaCodeProvider { _, retry, _ ->
            if (!retry) MfaCode("totp", "111111") else {
                check(verifications == 1 && !committed && active == setOf(web))
                now += 30000
                MfaCode("totp", "222222")
            }
        }
        val native = login()
        assertTrue("one replay then success", verifications == 2 && mfa.failure() == null)
        sync(native)
        native.logout()
        denied(native)
        sync(original())
        assertTrue("only web remains", active == setOf(web))
    }

    @Test
    fun recoveryUsesTheSameSignedLogin() {
        prompt = MfaCodeProvider { _, _, _ -> MfaCode("recovery", "unused") }
        sync(login())
        assertTrue("single recovery", verifications == 1 && active == setOf(web, device))
    }

    private fun failedFactor(kind: MfaFailure.Kind, attempts: Int) {
        assertThrows(UnauthorizedException::class.java) { login() }
        assertTrue("classified factor failure", mfa.failure()?.kind == kind && verifications == attempts)
        assertTrue("no device session", signedLogins == 1 && !committed && active == setOf(web))
    }

    @Test
    fun cancelledFactorDoesNotIssueSession() {
        prompt = MfaCodeProvider { _, _, _ -> null }
        failedFactor(MfaFailure.Kind.Cancelled, 0)
    }

    @Test
    fun expiredFactorIsNeverSent() {
        prompt = MfaCodeProvider { _, _, remaining ->
            now += remaining
            MfaCode("totp", "222222")
        }
        failedFactor(MfaFailure.Kind.Expired, 0)
    }

    @Test
    fun invalidFactorStopsAtAttemptLimit() {
        prompt = MfaCodeProvider { _, _, _ -> MfaCode("totp", "111111") }
        failedFactor(MfaFailure.Kind.Locked, 5)
    }

    @Test
    fun wrongStorageKeyServerAndPrincipalFailBeforeChallenge() {
        assertThrows(AEADBadTagException::class.java) { transfer(ByteArray(32)) }
        allowed = "https://other.invalid/"
        assertThrows(UnauthorizedException::class.java) { login() }
        assertTrue("server rejected", blocked && challenges == 0)
        blocked = false
        allowed = server.baseUrl
        expectedUser = "other@example.invalid"
        assertThrows(UnauthorizedException::class.java) { login() }
        assertTrue("principal rejected", blocked && challenges == 0 && !committed)
    }

    @Test
    fun freshLoginIdentityOverridesRestoredFields() {
        returnedUser = "other@example.invalid"
        assertThrows(UnauthorizedException::class.java) { login() }
        assertTrue("foreign login refused", blocked && !committed && signedLogins == 1)
    }

    @Test
    fun foreignVerificationKeyCannotCommit() {
        prompt = MfaCodeProvider { _, _, _ -> MfaCode("recovery", "unused") }
        returnedKey = ByteArray(32)
        assertThrows(UnauthorizedException::class.java) { login() }
        assertTrue("foreign verify refused", blocked && !committed && verifications == 1)
    }

    @Test
    fun lostLoginResponseDoesNotRepeatIssuance() {
        lostReply = true
        assertThrows(ConnectionException::class.java) { login() }
        assertTrue("one unacknowledged session",
            challenges == 1 && loginRequests == 1 && signedLogins == 1 && active.size == 2 && !committed)
    }
}
