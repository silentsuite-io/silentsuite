/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.SessionBlob
import io.silentsuite.sync.SessionGrant
import io.silentsuite.sync.SessionRenewalInterceptor
import io.silentsuite.sync.ui.setup.MfaCode
import io.silentsuite.sync.ui.setup.OwnServerSignIn
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okio.Buffer
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.msgpack.core.MessagePack
import java.io.IOException
import java.net.InetAddress
import java.util.Collections
import java.util.concurrent.Callable
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The requests of an own-server account over real TLS: a server below a path, with a private
 * certificate that also asks for a client certificate, as the sign-in page and the web home send them.
 */
class OwnServerRequestsTest {
    private val authority = HeldCertificate.Builder().certificateAuthority(0).build()
    private val device = HeldCertificate.Builder().signedBy(authority).build()
    private lateinit var web: MockWebServer
    private lateinit var server: CustomSyncServer

    private val seen: MutableList<String> = Collections.synchronizedList(mutableListOf())
    @Volatile private var token = "a".repeat(40)
    @Volatile private var grant = "G".repeat(43)
    @Volatile private var redirect: String? = null
    @Volatile private var refuseLogin = false
    @Volatile private var closesIdle = false
    /** Holds every refused call back until this many arrived, so they all start their renewal together. */
    @Volatile private var together = CountDownLatch(0)

    @Before fun start() {
        web = MockWebServer()
        val identity = HeldCertificate.Builder().signedBy(authority)
            .addSubjectAlternativeName(InetAddress.getByName("localhost").canonicalHostName).build()
        // As on the phone with a client certificate. Over HTTP/2 the stand-in also answers one call at a time.
        web.protocols = listOf(Protocol.HTTP_1_1)
        web.useHttps(HandshakeCertificates.Builder().heldCertificate(identity)
            .addTrustedCertificate(authority.certificate).build().sslSocketFactory(), false)
        web.requireClientAuth()
        web.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = answer(request)
        }
        server = requireNotNull(CustomSyncServer.fromInput(web.url("/work/one").toString(), emptySet()))
    }

    @After fun stop() = web.shutdown()

    private fun answer(request: RecordedRequest): MockResponse {
        val path = request.path.orEmpty()
        val authorization = request.getHeader("Authorization")
        seen += listOfNotNull(path.removePrefix("/work/one/api/v1/authentication/"), authorization).joinToString(" ")
        redirect?.let { if (path.endsWith(it)) return MockResponse().setResponseCode(307).setHeader("Location", web.url("/elsewhere/")) }
        return when (path) {
            "/work/one/api/v1/authentication/whoami/" -> if (authorization == "Token $token") MockResponse().apply {
                if (closesIdle) socketPolicy = SocketPolicy.DISCONNECT_AT_END
            } else {
                together.countDown()
                together.await(10, TimeUnit.SECONDS)
                MockResponse().setResponseCode(401)
            }
            "/work/one/api/v1/authentication/refresh_session/" -> synchronized(this) {
                if (authorization != "Refresh $grant") return MockResponse().setResponseCode(401)
                token = token.first().inc().toString().repeat(40)
                grant = grant.first().inc().toString().repeat(43)
                pack(200, "token" to token, "refreshToken" to grant)
            }
            "/work/one/api/v1/authentication/login/" ->
                if (refuseLogin) pack(401, "code" to "bad_credentials") else pack(401, "code" to "mfa_required", "mfaToken" to "pending")
            "/work/one/api/v1/authentication/mfa/verify/" -> pack(200, "token" to token)
            else -> MockResponse().setResponseCode(404)
        }
    }

    private fun pack(code: Int, vararg entries: Pair<String, String>) = MockResponse().setResponseCode(code)
        .setHeader("Content-Type", "application/msgpack")
        .setBody(Buffer().write(MessagePack.newDefaultBufferPacker().apply {
            // The factor list is the one value that is no string.
            val methods = entries.any { it.second == "mfa_required" }
            packMapHeader(entries.size + if (methods) 1 else 0)
            entries.forEach { (key, value) -> packString(key); packString(value) }
            if (methods) { packString("methods"); packArrayHeader(1); packString("totp") }
        }.toByteArray()))

    /** What Android's trust manager and KeyChain provide on a phone. */
    private fun certified(trust: Boolean = true, certificate: Boolean = true): OkHttpClient {
        val tls = HandshakeCertificates.Builder().apply {
            if (trust) addTrustedCertificate(authority.certificate) else addPlatformTrustedCertificates()
            if (certificate) heldCertificate(device)
        }.build()
        return OkHttpClient.Builder().sslSocketFactory(tls.sslSocketFactory(), tls.trustManager).build()
    }

    /** The order [CustomServerTransport.client] builds. */
    private fun home(store: OwnServerStore, certified: OkHttpClient = certified()) = server.restrict(certified).newBuilder()
        .apply { interceptors().add(0, SessionRenewalInterceptor(server.api, store)) }.build()

    private fun whoami(http: OkHttpClient, store: OwnServerStore): Int = http.newCall(Request.Builder()
        .url(requireNotNull(CustomServerProtocol.url(server, "GET", "authentication/whoami/", "")))
        .header("Authorization", "Token ${requireNotNull(store.read()).token}").build()).execute().use { it.code }

    private fun store(session: String = token, grant: String? = null) =
        OwnServerStore(ownServerSave(session, server = server.base.toString()), grant)

    @Test fun onlyTheTrustedServerWithTheChosenCertificateIsReachedBelowItsPath() {
        assertThrows(IOException::class.java) { whoami(home(store(), certified(trust = false)), store()) }
        assertThrows(IOException::class.java) { whoami(home(store(), certified(certificate = false)), store()) }
        assertTrue("nothing is sent before both are right", seen.isEmpty())
        assertEquals(200, whoami(home(store()), store()))
        assertEquals("/work/one/api/v1/authentication/whoami/", web.takeRequest().path)
    }

    /** The page asks every 30 seconds; many servers close an idle connection after 5. */
    @Test fun aConnectionTheServerClosedWhileIdleIsNotUsedAgain() {
        closesIdle = true
        val store = store()
        val http = home(store)
        repeat(3) {
            assertEquals(200, whoami(http, store))
            Thread.sleep(1_500)
        }
        assertEquals("nothing was sent twice", 3, seen.size)
    }

    @Test fun callsRefusedTogetherShareOneRenewal() {
        val old = token
        val store = store(grant = SessionGrant.encode(old, grant))
        token = "b".repeat(40)
        val calls = 5
        together = CountDownLatch(calls)
        val http = home(store)
        // OkHttp's own limit applies only to queued calls; these run on their own threads.
        val pool = Executors.newFixedThreadPool(calls)
        try {
            val answers = (1..calls).map { pool.submit(Callable { whoami(http, store) }) }.map { it.get(30, TimeUnit.SECONDS) }
            assertEquals(List(calls) { 200 }, answers)
        } finally {
            pool.shutdownNow()
        }
        assertEquals(1, seen.count { it.startsWith("refresh_session/") })
        assertEquals(calls, seen.count { it == "whoami/ Token $old" })
        assertEquals(calls, seen.count { it == "whoami/ Token $token" })
        assertEquals(token, SessionBlob.token(store.session))
        assertEquals(grant, SessionGrant.decode(store.grant, token))
    }

    @Test fun aRestartContinuesWithWhatWasStored() {
        val first = store(grant = SessionGrant.encode(token, grant))
        token = "b".repeat(40)
        assertEquals(200, whoami(home(first), first))
        // Another process: only the two stored values are left.
        val second = OwnServerStore(first.session, first.grant)
        seen.clear()
        assertEquals(200, whoami(home(second), second))
        assertEquals(listOf("whoami/ Token $token"), seen.toList())
        // Killed between the two writes: the session is there and its grant is not, so nothing is renewed
        // and nothing is lost. The person signs in again.
        val torn = OwnServerStore(first.session, SessionGrant.encode("z".repeat(40), grant))
        token = "d".repeat(40)
        val kept = torn.session
        assertEquals(401, whoami(home(torn), torn))
        assertEquals(kept, torn.session)
        assertFalse(seen.any { it.startsWith("refresh_session/") })
    }

    @Test fun aPlainSessionIsNeverRenewed() {
        val store = store()
        token = "b".repeat(40)
        assertEquals(401, whoami(home(store), store))
        assertEquals(1, seen.size)
        assertEquals("a".repeat(40), SessionBlob.token(store.session))
    }

    private fun login(signIn: OwnServerSignIn, certified: OkHttpClient = certified()) = signIn.client(certified)
        .newCall(Request.Builder().url(requireNotNull(server.api.resolve("authentication/login/")))
            .post(ByteArray(1).toRequestBody("application/msgpack".toMediaType())).build()).execute().use { it.code }

    @Test fun signInAsksForACodeAndForNoRenewal() {
        val signIn = OwnServerSignIn(server, { _, _, _ -> MfaCode("totp", "123456") }) { 0L }
        assertEquals(200, login(signIn))
        assertEquals(listOf("login/", "mfa/verify/"), seen.toList())
        // A server that never finishes answering cannot hold the screen for good.
        assertEquals(300_000, signIn.client(certified()).callTimeoutMillis)
    }

    @Test fun signInLeavesTheServerNeitherByRedirectNorForAnotherAddress() {
        for (step in listOf("login/", "mfa/verify/")) {
            redirect = step
            val signIn = OwnServerSignIn(server, { _, _, _ -> MfaCode("totp", "123456") }) { 0L }
            val error = assertThrows(IOException::class.java) { login(signIn) }
            assertEquals("connection", signIn.reason(error))
        }
        assertFalse(seen.any { "elsewhere" in it })
        val signIn = OwnServerSignIn(server, { _, _, _ -> null }) { 0L }
        assertThrows(IOException::class.java) {
            signIn.client(certified()).newCall(Request.Builder().url(web.url("/other/api/v1/")).build()).execute()
        }
        assertFalse(seen.any { "other" in it })
    }

    @Test fun signInNamesWhyItFailed() {
        val left = OwnServerSignIn(server, { _, _, _ -> null }) { 0L }
        assertEquals(401, login(left))
        assertEquals("cancelled", left.reason(UnauthorizedException("x")))
        refuseLogin = true
        val refused = OwnServerSignIn(server, { _, _, _ -> error("not asked") }) { 0L }
        assertEquals(401, login(refused))
        assertEquals("credentials", refused.reason(UnauthorizedException("x")))
        val untrusted = OwnServerSignIn(server, { _, _, _ -> null }) { 0L }
        val error = assertThrows(IOException::class.java) { login(untrusted, certified(trust = false)) }
        assertEquals("connection", untrusted.reason(error))
    }
}
