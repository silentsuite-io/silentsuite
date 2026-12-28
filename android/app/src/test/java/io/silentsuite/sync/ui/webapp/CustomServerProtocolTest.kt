/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.SessionBlob
import io.silentsuite.sync.SessionPair
import io.silentsuite.sync.SessionRenewalInterceptor
import io.silentsuite.sync.SessionStore
import io.silentsuite.sync.ui.ExactAccountIdentity
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.junit.Assert.*
import org.junit.Test
import org.msgpack.core.MessagePack
import java.io.File
import java.io.IOException
import java.util.Base64

class CustomServerProtocolTest {
    private val server = requireNotNull(CustomSyncServer.fromAccount("https://sync.example.test:8443/work/one/", emptySet()))
    private fun url(method: String, path: String, query: String = "") =
        CustomServerProtocol.url(server, method, path, query)?.toString()

    @Test fun theSdkCallsStayBelowTheAccountsServer() {
        val api = "https://sync.example.test:8443/work/one/api/v1/"
        val calls = listOf(
            "GET" to "authentication/is_etebase/", "GET" to "authentication/whoami/", "GET" to "authentication/mfa/status/",
            "POST" to "collection/", "POST" to "collection/list_multi/", "GET" to "collection/c_1-A/",
            "GET" to "collection/c1/item/", "POST" to "collection/c1/item/", "GET" to "collection/c1/item/i1/",
            "GET" to "collection/c1/item/i1/revision/", "POST" to "collection/c1/item/fetch_updates/",
            "POST" to "collection/c1/item/batch/", "POST" to "collection/c1/item/transaction/",
            "PUT" to "collection/c1/item/i1/chunk/k1/", "GET" to "collection/c1/item/i1/chunk/k1/download/",
            "GET" to "collection/c1/member/", "POST" to "collection/c1/member/leave/",
            "DELETE" to "collection/c1/member/some.one%40example.test/", "PATCH" to "collection/c1/member/a+b@example.test/",
            "GET" to "invitation/incoming/", "GET" to "invitation/outgoing/", "GET" to "invitation/incoming/i1/",
            "DELETE" to "invitation/incoming/i1/", "POST" to "invitation/incoming/i1/accept/",
            "GET" to "invitation/outgoing/fetch_user_profile/", "POST" to "invitation/outgoing/",
            "DELETE" to "invitation/outgoing/i1/", "POST" to "hosted-caldav/sources/0a-1/pause",
        )
        for ((method, path) in calls) assertEquals(api + path, url(method, path))
        assertEquals(api + "collection/list_multi/?limit=50&stoken=a_B-c%3D", url("POST", "collection/list_multi/", "limit=50&stoken=a_B-c%3D"))
    }

    @Test fun credentialsAndEveryOtherRouteAreRefused() {
        for (route in listOf("login/", "login_challenge/", "signup/", "logout/", "refresh_session/", "change_password/",
            "dashboard_url/", "mfa/verify/", "mfa/enroll/", "mfa/disable/", "mfa/status"))
            for (method in listOf("GET", "POST", "PUT")) assertNull(route, url(method, "authentication/$route"))
        for ((method, path) in listOf("GET" to "", "GET" to "/", "GET" to "admin/", "GET" to "../admin/", "POST" to "/collection/",
            "DELETE" to "collection/c1/", "get" to "authentication/whoami/", "TRACE" to "authentication/whoami/",
            "POST" to "authentication/whoami/", "GET" to "https://other.example.test/", "GET" to "//other.example.test/",
            "GET" to "collection/c1/item/../../../authentication/logout/", "GET" to "collection//item/", "GET" to "collection/c1?x=1",
            "GET" to "collection/c1/#", "GET" to "collection/c1/item/i1/chunk/k1/", "GET" to "collection/c1\\item/",
            "GET" to "collection/c1/item/\n", "GET" to "outbound-caldav/capability", "POST" to "outbound-caldav/grants",
            "DELETE" to "outbound-caldav/grants/g1")) assertNull("$method $path", url(method, path))
    }

    @Test fun namesCannotStepOutOfTheirSegment() {
        for (name in listOf("..", ".", "%2e%2e", "%2E.", "a%2Fb", "a%5Cb", "a%00", "a%0d%0a", "a%7F", "%", "%4", "a/b", "a?b", "a#b", "a b", "é"))
            assertNull(name, url("DELETE", "collection/c1/member/$name/"))
        assertNotNull(url("DELETE", "collection/c1/member/%C3%A9/"))
    }

    @Test fun onlyKnownPlainQueriesPass() {
        for (query in listOf("next=https://other.example.test", "limit", "=1", "limit=1&limit=2", "limit=1&", "limit=1#a", "limit=a b",
            "limit=1&token=x", "refreshable=true", "limit=" + "1".repeat(1025))) assertNull(query, url("POST", "collection/list_multi/", query))
        assertEquals("username=some.one%40example.test",
            url("GET", "invitation/outgoing/fetch_user_profile/", "username=some.one%40example.test")?.substringAfter('?'))
    }

    @Test fun aBodyIsCompleteOnlyInOrderAndInItsAnnouncedSize() {
        val bytes = ByteArray(CustomServerProtocol.CHUNK + 5) { (it * 31).toByte() }
        fun part(from: Int, to: Int) = CustomServerProtocol.encodeChunk(bytes.copyOfRange(from, to))
        val body = CustomServerProtocol.Body(bytes.size)
        assertFalse(body.add(1, part(0, 4)))
        assertTrue(body.add(0, part(0, CustomServerProtocol.CHUNK)))
        assertFalse(body.complete)
        assertFalse("repeated", body.add(0, part(0, 4)))
        assertFalse("too much", body.add(1, part(0, 6)))
        assertFalse("empty", body.add(1, ""))
        assertFalse("not base64", body.add(1, "*"))
        assertTrue(body.add(1, part(CustomServerProtocol.CHUNK, bytes.size)))
        assertTrue(body.complete)
        assertFalse(body.add(2, part(0, 1)))
        assertArrayEquals(bytes, body.toByteArray())
        assertTrue(CustomServerProtocol.Body(0).complete)
        assertEquals(0, CustomServerProtocol.Body(0).toByteArray().size)
        for (size in listOf(-1, CustomServerProtocol.MAX_REQUEST + 1))
            assertThrows(IllegalArgumentException::class.java) { CustomServerProtocol.Body(size) }
        assertNull(CustomServerProtocol.decodeChunk(CustomServerProtocol.encodeChunk(ByteArray(CustomServerProtocol.CHUNK + 1))))
        assertTrue(CustomServerProtocol.encodeChunk(ByteArray(CustomServerProtocol.CHUNK)).length + 512 < CustomServerProtocol.MAX_FRAME)
    }

    @Test fun onlyTheTwoSyncTypesAndShortMetadataPass() {
        for (type in listOf(null, "application/msgpack", "application/json")) assertTrue(CustomServerProtocol.validType(type))
        for (type in listOf("", "text/html", "application/json; charset=utf-8", "application/json\r\nCookie: a"))
            assertFalse(CustomServerProtocol.validType(type))
        assertEquals("120", CustomServerProtocol.metadata("120"))
        assertNull(CustomServerProtocol.metadata("a\nb"))
        assertNull(CustomServerProtocol.metadata("a".repeat(129)))
        for (id in listOf(null, "", "a b", "a".repeat(65))) assertFalse(CustomServerProtocol.validId(id))
    }

    @Test fun aPageForTheUsersOwnServerCannotConnectAnywhere() {
        assertEquals("default-src 'none'; script-src 'self' 'sha256-a='; connect-src 'self' data:; worker-src 'self' blob:",
            WebBundleResponses.withoutNetwork("default-src 'none'; script-src 'self' 'sha256-a='; " +
                "connect-src 'self' data: https://server.example.test wss://server.example.test; worker-src 'self' blob:"))
        assertEquals("default-src 'none'; script-src 'self'", WebBundleResponses.withoutNetwork("default-src 'none'; script-src 'self'"))
    }

    @Test fun offlineCopiesAreTiedToTheServerWithoutChangingHostedOnes() {
        val nonce = ByteArray(32) { 1 }
        val hosted = WebCalendarProfile("webapp-v2-x", ExactAccountIdentity("app", "name", "made"), 1, WebCalendarProfileState.ACTIVE)
        val name = WebAppAccountBinding.profileName("app", "name", "made", 1)
        val mac = javax.crypto.Mac.getInstance("HmacSHA256").apply { init(javax.crypto.spec.SecretKeySpec(nonce, "HmacSHA256")) }
        assertEquals(mac.doFinal("offline-v1:$name:webapp-v2-x".toByteArray()).joinToString("") { "%02x".format(it) },
            WebOfflineBinding.derive(nonce, hosted))
        val values = listOf(null, "https://a.example.test/", "https://a.example.test/b/", "https://a.example.test:8443/")
            .map { WebOfflineBinding.derive(nonce, hosted.copy(server = it)) }
        assertEquals(values.size, values.toSet().size)
    }

    @Test fun aSaveStatesItsExactUserServerAndGrantAndTheSeedHasNoUsableToken() {
        val token = "a".repeat(40)
        val saved = ownServerSave(token)
        val identity = requireNotNull(SessionBlob.identity(saved))
        assertEquals("Some One", identity.username)
        assertArrayEquals(ByteArray(32) { 5 }, identity.pubkey)
        assertTrue(server.matches(identity.server))
        assertFalse(identity.renewable)
        assertTrue(requireNotNull(SessionBlob.identity(ownServerSave(token, "refreshToken"))).renewable)
        assertNull(SessionBlob.identity("not a save"))
        val seed = requireNotNull(CustomServerHome.seed(
            CustomServerHome.Admission(server, identity.username, identity.pubkey, SessionPair(saved, token, null))))
        assertEquals(CustomServerHome.PAGE_TOKEN, SessionBlob.token(seed))
        assertEquals("Some One", SessionBlob.identity(seed)?.username)
    }

    @Test fun theSeedNamesTheServerWithTheSlashThePageNeeds() {
        val token = "a".repeat(40)
        val saved = requireNotNull(SessionBlob.withServer(ownServerSave(token), "https://sync.example.test:8443/work/one"))
        val stored = requireNotNull(CustomSyncServer.fromAccount("https://sync.example.test:8443/work/one", emptySet()))
        val identity = requireNotNull(SessionBlob.identity(saved))
        assertTrue(stored.matches(identity.server))
        val seed = requireNotNull(CustomServerHome.seed(
            CustomServerHome.Admission(stored, identity.username, identity.pubkey, SessionPair(saved, token, null))))
        assertEquals("https://sync.example.test:8443/work/", SessionBlob.identity(seed)?.server)
        assertEquals(CustomServerHome.PAGE_TOKEN, SessionBlob.token(seed))
        assertArrayEquals(identity.pubkey, SessionBlob.identity(seed)?.pubkey)
    }

    /** The order [CustomServerTransport.client] builds, with a stand-in for the network. */
    private fun client(store: OwnServerStore, answer: (Request) -> Pair<Int, ByteArray>, seen: MutableList<String>) =
        server.restrict(OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            seen += "${request.url.encodedPath.removePrefix("/work/one/api/v1/")} ${request.header("Authorization")}"
            val (code, body) = answer(request)
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(code).message("x")
                .apply { if (code == 307) header("Location", "https://other.example.test/") }
                .body(body.toResponseBody("application/msgpack".toMediaType())).build()
        }.build()).newBuilder().apply { interceptors().add(0, SessionRenewalInterceptor(server.api, store)) }.build()

    private fun get(http: OkHttpClient, token: String) = http.newCall(Request.Builder()
        .url(requireNotNull(CustomServerProtocol.url(server, "GET", "authentication/whoami/", "")))
        .header("Authorization", "Token $token").build()).execute().use { it.code }

    @Test fun androidRenewsOnceBelowTheSameDestinationCheck() {
        val old = "a".repeat(40)
        val new = "b".repeat(40)
        val store = OwnServerStore(ownServerSave(old), io.silentsuite.sync.SessionGrant.encode(old, "G".repeat(43)))
        val seen = mutableListOf<String>()
        val renewed = MessagePack.newDefaultBufferPacker().apply {
            packMapHeader(2); packString("token"); packString(new); packString("refreshToken"); packString("H".repeat(43))
        }.toByteArray()
        val http = client(store, {
            when {
                it.url.encodedPath.endsWith("/refresh_session/") -> 200 to renewed
                it.header("Authorization") == "Token $new" -> 200 to ByteArray(0)
                else -> 401 to ByteArray(0)
            }
        }, seen)
        assertEquals(200, get(http, old))
        assertEquals(listOf("authentication/whoami/ Token $old", "authentication/refresh_session/ Refresh ${"G".repeat(43)}",
            "authentication/whoami/ Token $new"), seen)
        assertEquals(new, SessionBlob.token(store.session))
    }

    @Test fun aRedirectedRenewalIsRefusedAndKeepsTheSession() {
        val old = "a".repeat(40)
        val stored = io.silentsuite.sync.SessionGrant.encode(old, "G".repeat(43))
        val store = OwnServerStore(ownServerSave(old), stored)
        val seen = mutableListOf<String>()
        val http = client(store, { (if (it.url.encodedPath.endsWith("/refresh_session/")) 307 else 401) to ByteArray(0) }, seen)
        assertThrows(IOException::class.java) { get(http, old) }
        assertEquals(2, seen.size)
        assertEquals(stored, store.grant)
        assertEquals(old, SessionBlob.token(store.session))
    }

    @Test fun theShippedAppKeepsTheOwnServerHomeOff() {
        assertTrue(File("src/main/java/io/silentsuite/sync/ui/webapp/CustomServerHome.kt").readText()
            .contains("private val compiled = false\n"))
        assertTrue(File("src/release/java/io/silentsuite/sync/ui/webapp/WebHomeGateOverride.kt").readText()
            .contains("const val customServers = false\n"))
    }

    @Test fun theTransportWritesNoLogAndRenewalIsOutermost() {
        val source = File("src/main/java/io/silentsuite/sync/ui/webapp/CustomServerTransport.kt").readText()
        assertFalse(source.contains("Logger"))
        assertFalse(source.contains("android.util.Log"))
        assertTrue(source.contains("networkLogging = false"))
        val client = source.substringAfter("        fun client(context: Context")
        assertTrue(client.indexOf("EtebaseClientCertificates.httpClient(") in 0 until client.indexOf("server.restrict(certified)"))
        assertTrue(client.contains("interceptors().add(0, renewal)"))
    }
}

/** A saved session as the SDK writes it, for a server at [server]. */
internal fun ownServerSave(token: String, vararg extra: String, server: String = "https://sync.example.test:8443/work/one/"): String {
    val plain = MessagePack.newDefaultBufferPacker().apply {
        packMapHeader(4 + extra.size)
        packString("version"); packInt(1)
        packString("user"); packMapHeader(3)
        packString("pubkey"); packBinaryHeader(32); writePayload(ByteArray(32) { 5 })
        packString("email"); packString("other@example.test")
        packString("username"); packString("Some One")
        packString("serverUrl"); packString(server)
        packString("authToken"); packString(token)
        extra.forEach { packString(it); packString("value") }
    }.toByteArray()
    val sealed = SessionBlob.seal(plain, 1)
    val outer = MessagePack.newDefaultBufferPacker().apply {
        packMapHeader(2)
        packString("version"); packInt(1)
        packString("encryptedData"); packBinaryHeader(sealed.size); writePayload(sealed)
    }.toByteArray()
    return Base64.getUrlEncoder().withoutPadding().encodeToString(outer)
}

internal class OwnServerStore(var session: String, var grant: String?) : SessionStore {
    override val lockKey = "custom-" + java.util.UUID.randomUUID()
    override fun read() = SessionBlob.token(session)?.let { SessionPair(session, it, grant) }
    override fun writeGrant(value: String?) = true.also { grant = value }
    override fun writeSession(value: String) = true.also { session = value }
}
