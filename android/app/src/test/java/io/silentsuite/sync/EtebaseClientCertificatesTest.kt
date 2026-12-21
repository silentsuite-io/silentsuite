package io.silentsuite.sync

import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

class EtebaseClientCertificatesTest {
    @Test
    fun certificateSelectionMatchesOnlyTheSameHttpsOrigin() {
        val enrolled = EtebaseClientCertificates.origin("https://sync.example.test:443/".toHttpUrl())

        assertEquals(enrolled, EtebaseClientCertificates.origin("https://SYNC.example.test/api/v1/?limit=2".toHttpUrl()))
        assertNotEquals(enrolled, EtebaseClientCertificates.origin("https://sync.example.test:8443/".toHttpUrl()))
        assertNotEquals(enrolled, EtebaseClientCertificates.origin("https://other.example.test/".toHttpUrl()))
        assertNull(EtebaseClientCertificates.origin("http://sync.example.test/".toHttpUrl()))
        assertNull(EtebaseClientCertificates.origin("https://user@sync.example.test/".toHttpUrl()))
    }
}

class EtebaseClientCertificatesOriginScopeTest {
    @Test
    fun oneSelectionCoversEveryPathOnTheSameHostAndPort() {
        val origin = EtebaseClientCertificates.origin("https://sync.example.test/team-a/".toHttpUrl())
        assertEquals(origin, EtebaseClientCertificates.origin("https://sync.example.test/team-b/api/v1/".toHttpUrl()))
        assertEquals("https://sync.example.test/", origin.toString())
        assertNotEquals(origin, EtebaseClientCertificates.origin("https://sync.example.test:4443/team-a/".toHttpUrl()))
    }
}

class EtebaseClientCertificatesProtocolTest {
    private val http = okhttp3.OkHttpClient()

    @Test
    fun selfHostedHttpsWithoutCertificateUsesHttp1SoTheServersAlertIsReported() {
        assertEquals(listOf(okhttp3.Protocol.HTTP_1_1),
            EtebaseClientCertificates.withoutCertificate(http, "https://sync.example.test:8443/").protocols)
    }

    @Test
    fun hostedPlainHttpAndUnknownServersKeepTheirClient() {
        for (url in listOf("https://server.silentsuite.io/", "http://192.168.1.2:3735/", null))
            org.junit.Assert.assertSame(http, EtebaseClientCertificates.withoutCertificate(http, url))
        assertEquals(listOf(okhttp3.Protocol.HTTP_2, okhttp3.Protocol.HTTP_1_1), http.protocols)
    }
}
