/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException

class SessionDestinationGuardTest {
    private val guard = SessionDestinationGuard(SessionDestinationGuard.canonicalBase("https://sync.example.test/base")!!)

    @Test
    fun canonicalBaseIsHttpsWithATrailingSlash() {
        assertEquals("https://sync.example.test/base/", SessionDestinationGuard.canonicalBase("https://sync.example.test/base").toString())
        assertNull(SessionDestinationGuard.canonicalBase("http://sync.example.test/"))
        assertNull(SessionDestinationGuard.canonicalBase("https://user:pw@sync.example.test/"))
        assertNull(SessionDestinationGuard.canonicalBase("https://sync.example.test/?a=b"))
        assertNull(SessionDestinationGuard.canonicalBase("https://sync.example.test/#f"))
        assertNull(SessionDestinationGuard.canonicalBase("not a url"))
    }

    @Test
    fun allowsOnlyTheExactOriginAndBase() {
        assertTrue(guard.allows("https://sync.example.test/base/api/v1/collection/".toHttpUrl()))
        assertFalse(guard.allows("https://other.example.test/base/api/v1/".toHttpUrl()))
        assertFalse(guard.allows("https://sync.example.test:8443/base/api/v1/".toHttpUrl()))
        assertFalse(guard.allows("https://sync.example.test/other/api/v1/".toHttpUrl()))
        assertFalse(guard.allows("https://sync.example.test/baseline/api/v1/".toHttpUrl()))
        assertFalse(guard.allows("http://sync.example.test/base/api/v1/".toHttpUrl()))
        assertFalse(guard.allows("https://sync.example.test/base/../other/".toHttpUrl()))
    }

    @Test
    fun aRefusedDestinationNeverReachesTheServer() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse())
            val client = OkHttpClient.Builder().followRedirects(false).addInterceptor(guard).build()
            try {
                client.newCall(Request.Builder().url(server.url("/base/api/v1/")).build()).execute().close()
                fail("refused destination was requested")
            } catch (_: IOException) {
            }
            assertEquals(0, server.requestCount)
        }
    }

    @Test
    fun redirectsAreRefused() {
        MockWebServer().use { server ->
            server.enqueue(MockResponse().setResponseCode(307).setHeader("Location", "/base/other/"))
            server.enqueue(MockResponse())
            val local = SessionDestinationGuard(server.url("/base/"), httpsOnly = false)
            val client = OkHttpClient.Builder().followRedirects(false).addInterceptor(local).build()
            try {
                client.newCall(Request.Builder().url(server.url("/base/api/v1/")).build()).execute().close()
                fail("redirect was followed")
            } catch (_: IOException) {
            }
            assertEquals(1, server.requestCount)
        }
    }
}
