/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync

import io.silentsuite.sync.ui.setup.MfaCode
import io.silentsuite.sync.ui.setup.MfaCodeProvider
import io.silentsuite.sync.ui.setup.MfaLoginInterceptor
import io.silentsuite.sync.ui.setup.RenewableLogin
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.msgpack.core.MessagePack
import java.io.IOException
import java.util.Base64
import java.util.UUID
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicInteger
import kotlin.concurrent.thread

class SessionRenewalTest {
    private val t1 = "a".repeat(40)
    private val t2 = "b".repeat(40)
    private val t3 = "c".repeat(40)
    private val g1 = "G".repeat(43)
    private val g2 = "H".repeat(43)
    private val g3 = "J".repeat(43)
    private val api = "https://sync.example.test/api/v1/".toHttpUrl()

    /** A session in the SDK's saved form, with fields after the token so order is not assumed. */
    private fun blob(token: String): String {
        val plain = MessagePack.newDefaultBufferPacker().apply {
            packMapHeader(6)
            packString("version"); packInt(1)
            packString("key"); packBinaryHeader(32); writePayload(ByteArray(32) { 7 })
            packString("user"); packMapHeader(2)
            packString("username"); packString("someone")
            packString("pubkey"); packBinaryHeader(3); writePayload(byteArrayOf(1, 2, 3))
            packString("serverUrl"); packString("https://sync.example.test/")
            packString("authToken"); packString(token)
            packString("extra"); packArrayHeader(2); packNil(); packBoolean(true)
        }.toByteArray()
        val sealed = SessionBlob.seal(plain, 1)
        val outer = MessagePack.newDefaultBufferPacker().apply {
            packMapHeader(2)
            packString("version"); packInt(1)
            packString("encryptedData"); packBinaryHeader(sealed.size); writePayload(sealed)
        }.toByteArray()
        return Base64.getUrlEncoder().withoutPadding().encodeToString(outer)
    }

    private fun pack(vararg pairs: Pair<String, String>): ByteArray = MessagePack.newDefaultBufferPacker().apply {
        packMapHeader(pairs.size)
        pairs.forEach { (k, v) -> packString(k); packString(v) }
    }.toByteArray()

    private class Store(var session: String?, var grant: String?) : SessionStore {
        @Volatile var pending = false
        override val lockKey = "test-" + UUID.randomUUID()
        override fun read() = if (pending) null else session?.let { s -> SessionBlob.token(s)?.let { SessionPair(s, it, grant) } }
        override fun writeGrant(value: String?) = true.also { grant = value }
        override fun writeSession(value: String) = true.also { session = value }
    }

    /** Answers like the server: [answer] gets (path, Authorization). */
    private inner class Server(val answer: (String, String?) -> Pair<Int, ByteArray>) : Interceptor {
        val seen = CopyOnWriteArrayList<String>()
        val refreshes = AtomicInteger()
        override fun intercept(chain: Interceptor.Chain): Response {
            val r = chain.request()
            val auth = r.header("Authorization")
            seen += "${r.url.encodedPath} $auth"
            if (r.url.encodedPath.endsWith("/refresh_session/")) refreshes.incrementAndGet()
            val (code, body) = answer(r.url.encodedPath, auth)
            if (code < 0) throw IOException("dropped")
            return Response.Builder().request(r).protocol(Protocol.HTTP_1_1).code(code).message("x")
                .body(body.toResponseBody("application/msgpack".toMediaType())).build()
        }
    }

    private fun client(store: Store, server: Server) = OkHttpClient.Builder()
        .addInterceptor(SessionRenewalInterceptor(api, store)).addInterceptor(server).build()

    private fun call(http: OkHttpClient, token: String, path: String = "collection/") = http.newCall(
        Request.Builder().url(api.resolve(path)!!).header("Authorization", "Token $token").build()).execute()

    /** Valid tokens get 200, refresh rotates g1 to (t2, g2), everything else 401. */
    private fun rotating(onRefresh: () -> Unit = {}) = Server { path, auth ->
        when {
            path.endsWith("/refresh_session/") -> { onRefresh(); if (auth == "Refresh $g1") 200 to pack("token" to t2, "refreshToken" to g2) else 401 to ByteArray(0) }
            path.endsWith("/logout/") -> 204 to ByteArray(0)
            auth == "Token $t2" || auth == "Token $t3" -> 200 to ByteArray(0)
            else -> 401 to "Invalid token.".toByteArray()
        }
    }

    @Test
    fun hchacha20MatchesTheDraftTestVector() {
        val key = ByteArray(32) { it.toByte() }
        val nonce = byteArrayOf(0, 0, 0, 9, 0, 0, 0, 0x4a, 0, 0, 0, 0, 0x31, 0x41, 0x59, 0x27)
        val out = SessionBlob.hchacha20(key, nonce).joinToString("") { "%02x".format(it) }
        assertEquals("82413b4227b27bfed30e42508a877d73a0f9e4d58a74a853c12ec41326d3ecdc", out)
    }

    @Test
    fun theTokenIsReplacedOnlyWhenItIsTheExpectedOne() {
        val saved = blob(t1)
        assertEquals(t1, SessionBlob.token(saved))
        val rewritten = requireNotNull(SessionBlob.withToken(saved, t1, t2))
        assertEquals(t2, SessionBlob.token(rewritten))
        assertNull(SessionBlob.withToken(saved, t3, t2))
        val tampered = Base64.getUrlDecoder().decode(saved).also { it[it.size - 1] = (it[it.size - 1] + 1).toByte() }
        assertNull(SessionBlob.token(Base64.getUrlEncoder().withoutPadding().encodeToString(tampered)))
    }

    @Test
    fun aTokenRefusalRenewsOnceAndResendsTheSameRequest() {
        val store = Store(blob(t1), SessionGrant.encode(t1, g1))
        val server = rotating()
        call(client(store, server), t1).use { assertEquals(200, it.code) }
        assertEquals(1, server.refreshes.get())
        assertEquals(t2, SessionBlob.token(store.session!!))
        assertEquals(g2, SessionGrant.decode(store.grant, t2))
        assertEquals(listOf("/api/v1/collection/ Token $t1", "/api/v1/authentication/refresh_session/ Refresh $g1",
            "/api/v1/collection/ Token $t2"), server.seen)
        // Another client whose SDK object still holds t1 adopts the stored token without the server.
        call(client(store, server), t1).use { assertEquals(200, it.code) }
        assertEquals(1, server.refreshes.get())
    }

    @Test
    fun aSecondRefusalOfTheResentRequestDoesNotRenewAgain() {
        val store = Store(blob(t1), SessionGrant.encode(t1, g1))
        val server = Server { path, auth ->
            if (path.endsWith("/refresh_session/")) 200 to pack("token" to t2, "refreshToken" to g2) else 401 to ByteArray(0)
        }
        call(client(store, server), t1).use { assertEquals(401, it.code) }
        assertEquals(1, server.refreshes.get())
    }

    @Test
    fun onlyA401StatusRenewsNeverOtherCodesWithTheSameText() {
        for (code in listOf(403, 404, 409, 500, 503)) {
            val store = Store(blob(t1), SessionGrant.encode(t1, g1))
            val server = Server { _, _ -> code to "401 Unauthorized: Invalid token.".toByteArray() }
            call(client(store, server), t1).use { assertEquals(code, it.code) }
            assertEquals(0, server.refreshes.get())
        }
    }

    @Test
    fun authenticationEndpointsOtherServersAndOtherSchemesNeverRenew() {
        val store = Store(blob(t1), SessionGrant.encode(t1, g1))
        val server = Server { _, _ -> 401 to ByteArray(0) }
        val http = client(store, server)
        for (path in listOf("authentication/login/", "authentication/logout/", "authentication/mfa/verify/"))
            call(http, t1, path).use { assertEquals(401, it.code) }
        http.newCall(Request.Builder().url("https://other.example.test/api/v1/collection/")
            .header("Authorization", "Token $t1").build()).execute().use { assertEquals(401, it.code) }
        http.newCall(Request.Builder().url(api.resolve("collection/")!!).build()).execute().use { assertEquals(401, it.code) }
        assertEquals(0, server.refreshes.get())
    }

    @Test
    fun aRefusedRenewalClearsTheGrantAndReturnsTheOriginalRefusal() {
        val store = Store(blob(t1), SessionGrant.encode(t1, g3))
        call(client(store, rotating()), t1).use {
            assertEquals(401, it.code)
            assertEquals("Invalid token.", it.body!!.string())
        }
        assertNull(store.grant)
        assertEquals(t1, SessionBlob.token(store.session!!))
    }

    @Test
    fun aTransientRenewalFailureKeepsTheGrantAndIsANetworkError() {
        for (answer in listOf(503, 500, -1)) {
            val store = Store(blob(t1), SessionGrant.encode(t1, g1))
            val server = Server { path, _ -> if (path.endsWith("/refresh_session/")) answer to ByteArray(0) else 401 to ByteArray(0) }
            val error = runCatching { call(client(store, server), t1).close() }.exceptionOrNull()
            assertTrue("$answer", error is IOException)
            assertEquals(SessionGrant.encode(t1, g1), store.grant)
        }
    }

    @Test
    fun noGrantATornGrantOrAPendingSignOutMakesNoRenewalCall() {
        val stores = listOf(
            Store(blob(t1), null),                              // existing install before renewal
            Store(blob(t1), SessionGrant.encode(t3, g1)),       // grant of another session
            Store(blob(t1), SessionGrant.encode(t1, g1)).apply { pending = true },
            Store(null, null),                                  // account gone
        )
        for (store in stores) {
            val server = rotating()
            call(client(store, server), t1).use { assertEquals(401, it.code) }
            assertEquals(0, server.refreshes.get())
        }
    }

    @Test
    fun aTokenAnotherHolderAlreadyRenewedIsAdoptedWithoutTheServer() {
        val store = Store(blob(t3), SessionGrant.encode(t3, g3))
        val server = rotating()
        call(client(store, server), t1).use { assertEquals(200, it.code) }
        assertEquals(0, server.refreshes.get())
        assertEquals("/api/v1/collection/ Token $t3", server.seen.last())
    }

    @Test
    fun aDelayedRenewalLosesToASignInASignOutOrAPasswordChange() {
        val changes = listOf<(Store) -> Unit>(
            { it.session = blob(t3); it.grant = SessionGrant.encode(t3, g3) },   // signed in again
            { it.pending = true },                                                // sign-out started
            { it.grant = null; it.session = blob(t3) },                          // password changed
        )
        for (change in changes) {
            val store = Store(blob(t1), SessionGrant.encode(t1, g1))
            val before = lazy { change(store) }
            val server = rotating { before.value }
            call(client(store, server), t1).use { assertEquals(401, it.code) }
            // Never written back; the orphaned rotated session is logged out on the server.
            assertTrue(SessionBlob.token(store.session!!) != t2)
            assertTrue(server.seen.contains("/api/v1/authentication/logout/ Token $t2"))
        }
    }

    @Test
    fun aDelayedRefusalDoesNotClearANewerGrant() {
        val store = Store(blob(t1), SessionGrant.encode(t1, g3))
        val server = rotating { store.session = blob(t2); store.grant = SessionGrant.encode(t2, g2) }
        call(client(store, server), t1).use { assertEquals(401, it.code) }
        assertEquals(SessionGrant.encode(t2, g2), store.grant)
    }

    @Test
    fun concurrentRefusalsOfOneAccountRenewOnce() {
        val store = Store(blob(t1), SessionGrant.encode(t1, g1))
        val server = rotating { Thread.sleep(300) }
        val codes = CopyOnWriteArrayList<Int>()
        (1..4).map { thread { call(client(store, server), t1).use { codes += it.code } } }.forEach { it.join() }
        assertEquals(listOf(200, 200, 200, 200), codes)
        assertEquals(1, server.refreshes.get())
    }

    @Test
    fun interactiveLoginsAskForRenewalAndKeepTheGrantOfTheLoginOrSecondFactorAnswer() {
        for (mfa in listOf(false, true)) {
            val renewable = RenewableLogin()
            val urls = CopyOnWriteArrayList<String>()
            val server = Interceptor { chain ->
                val r = chain.request()
                urls += r.url.toString()
                val (code, body) = when {
                    mfa && r.url.encodedPath.endsWith("/login/") -> 401 to MessagePack.newDefaultBufferPacker().apply {
                        packMapHeader(3); packString("code"); packString("mfa_required")
                        packString("mfaToken"); packString("m"); packString("methods"); packArrayHeader(1); packString("totp")
                    }.toByteArray()
                    else -> 200 to pack("token" to t1, "refreshToken" to g1)
                }
                Response.Builder().request(r).protocol(Protocol.HTTP_1_1).code(code).message("x")
                    .body(body.toResponseBody("application/msgpack".toMediaType())).build()
            }
            val http = OkHttpClient.Builder().addInterceptor(renewable)
                .addInterceptor(MfaLoginInterceptor(MfaCodeProvider { _, _, _ -> MfaCode("totp", "123456") }, clock = { 0L }))
                .addInterceptor(server).build()
            http.newCall(Request.Builder().url(api.resolve("authentication/login_challenge/")!!).build()).execute().close()
            http.newCall(Request.Builder().url(api.resolve("authentication/login/")!!)
                .post(ByteArray(1).toRequestBody()).build()).execute().close()
            assertEquals(g1, renewable.grantFor(blob(t1)))
            assertNull(renewable.grantFor(blob(t2)))
            assertTrue(urls[0].endsWith("/login_challenge/"))
            assertTrue(urls[1].endsWith("/login/?refreshable=true"))
        }
    }
}
