/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.CookieJar
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.junit.Assert.*
import org.junit.Test

class CustomSyncServerTest {
    private val hosted = setOf("app", "api", "server").map {
        requireNotNull(WebAppRequestPolicy.Origin.of("https://$it.example.test"))
    }.toSet()

    private fun server(text: String) = CustomSyncServer.fromAccount(text, hosted)

    @Test fun keepsTheConfiguredPortAndPrefix() {
        val selected = requireNotNull(server("https://SYNC.example.test:8443/work/one/"))
        assertEquals("https://sync.example.test:8443/work/one/api/v1/", selected.api.toString())
        assertTrue(selected.matches("https://sync.example.test:8443/work/one/"))
        assertFalse(selected.matches("https://sync.example.test/work/one/"))
        assertFalse(selected.matches("https://sync.example.test:8443/work/two/"))
        assertTrue(selected.destination.allows(selected.api.newBuilder().addPathSegment("collection").build()))
        assertFalse(selected.destination.allows("https://sync.example.test:8443/work/one/api/v2/".toHttpUrl()))
        assertEquals("https://sync.example.test/api/v1/", server("https://sync.example.test:443")?.api.toString())
    }

    @Test fun anAccountStoredWithoutTheLastSlashKeepsTheAddressItsSyncUses() {
        for ((stored, base) in listOf(
            "https://sync.example.test/work/one" to "https://sync.example.test/work/",
            "https://sync.example.test/work" to "https://sync.example.test/",
            "https://sync.example.test:8443/work/one/" to "https://sync.example.test:8443/work/one/",
            "https://sync.example.test" to "https://sync.example.test/",
        )) {
            val selected = requireNotNull(server(stored))
            assertEquals(base, selected.base.toString())
            // The same join as the SDK's own.
            assertEquals(io.silentsuite.sync.SessionRenewal.apiBase(stored), selected.api)
            assertTrue(selected.matches(stored))
            assertTrue(selected.matches(base))
        }
        assertFalse(requireNotNull(server("https://sync.example.test/work/one")).matches("https://sync.example.test/work/one/"))
    }

    @Test fun onlyAcceptsDistinctUnambiguousHttpsBases() {
        for (host in hosted) assertNull(server("https://${host.host}:8443/custom/"))
        for (value in listOf("http://sync.example.test", "https://sync.example.test/?a=b",
            "https://sync.example.test/#view", "https://member@sync.example.test",
            "https://sync.example.test/one/../two", "https://sync.example.test/one//two",
            "https://sync.example.test/one%2Ftwo", "https://sync.example.test:/one"))
            assertNull(value, server(value))
    }

    @Test fun listStaysUnderTheAccountPrefixAndPreservesBinaryData() {
        val selected = requireNotNull(server("https://sync.example.test:8443/work/one/"))
        val bytes = byteArrayOf(0, 1, -128, -1)
        val request = selected.listCollections(bytes, 1)
        assertEquals("https://sync.example.test:8443/work/one/api/v1/collection/list_multi/?limit=1", request.url.toString())
        assertEquals("POST", request.method)
        assertEquals("application/msgpack", request.header("Accept"))
        assertNull(request.header("Authorization"))
        val payload = requireNotNull(request.body)
        assertEquals("application/msgpack", payload.contentType().toString())
        assertArrayEquals(bytes, Buffer().apply { payload.writeTo(this) }.readByteArray())
    }

    @Test fun refusesRedirectAndOtherDestinationsWithoutFollowingThem() {
        val selected = requireNotNull(server("https://sync.example.test/work/"))
        val calls = mutableListOf<String>()
        val client = selected.restrict(OkHttpClient.Builder().addInterceptor { chain ->
            calls.add(chain.request().url.encodedPath)
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1)
                .code(307).message("Temporary Redirect").header("Location", "https://other.example.test/")
                .body(byteArrayOf().toResponseBody()).build()
        }.build())
        assertFalse(client.followRedirects)
        assertFalse(client.followSslRedirects)
        assertFalse(client.retryOnConnectionFailure)
        assertSame(CookieJar.NO_COOKIES, client.cookieJar)
        assertNull(client.cache)
        val request = selected.listCollections(byteArrayOf(1), 1)
        val other = request.newBuilder().url("https://other.example.test/work/api/v1/collection/").build()
        for (candidate in listOf(other, request)) {
            try {
                client.newCall(candidate).execute().use { fail("Unexpected response") }
            } catch (_: java.io.IOException) {
                // Both refused. Only the original request reached the simulated endpoint.
            }
        }
        assertEquals(listOf("/work/api/v1/collection/list_multi/"), calls)
    }
}
