package io.silentsuite.sync

import io.silentsuite.sync.ui.setup.LoginFailureMessagePolicy.Message
import okhttp3.Interceptor
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.fail
import org.junit.Test
import java.io.EOFException
import java.io.IOException
import java.net.SocketTimeoutException
import java.security.cert.CertPathValidatorException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLHandshakeException

class ClientCertificateAlertsTest {
    private val origin = EtebaseClientCertificates.origin("https://sync.example.test/".toHttpUrl())

    /** A client whose only transport is [answer]: no request leaves the test. */
    private fun client(alerts: ClientCertificateAlerts, answer: (Request) -> Response) = OkHttpClient.Builder()
        .addInterceptor(alerts.interceptor(origin))
        .addInterceptor(Interceptor { chain -> answer(chain.request()) })
        .build()

    private fun ok(request: Request) = Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
        .code(200).message("OK").body(ByteArray(0).toResponseBody()).build()

    private fun call(alerts: ClientCertificateAlerts, url: String, failure: IOException?) {
        try {
            client(alerts) { request -> failure?.let { throw it } ?: ok(request) }
                .newCall(Request.Builder().url(url).build()).execute().close()
            if (failure != null) fail("Expected $failure")
        } catch (error: IOException) {
            assertSame(failure, error)
        }
    }

    @Test fun `explicit alerts from the account server are kept until a later request to it succeeds`() {
        val alerts = ClientCertificateAlerts()
        call(alerts, "https://sync.example.test/api/v1/collection/list_multi/",
            SSLHandshakeException("error: TLSV13_ALERT_CERTIFICATE_REQUIRED"))
        assertEquals(Message.ClientCertificateRequired, alerts.current)
        call(alerts, "https://SYNC.example.test/other/path/",
            IOException(SSLHandshakeException("Received fatal alert: bad_certificate")))
        assertEquals(Message.ClientCertificateRejected, alerts.current)
        call(alerts, "https://sync.example.test/api/v1/collection/list_multi/", null)
        assertNull(alerts.current)
    }

    @Test fun `other servers and other failures are never read as a certificate alert`() {
        val alerts = ClientCertificateAlerts()
        for ((url, failure) in listOf(
            "https://other.example.test/" to SSLHandshakeException("error: TLSV13_ALERT_CERTIFICATE_REQUIRED"),
            "https://sync.example.test:8443/" to SSLHandshakeException("Received fatal alert: bad_certificate"),
            "https://sync.example.test/" to SSLHandshakeException("Received fatal alert: handshake_failure"),
            "https://sync.example.test/" to SSLHandshakeException("Chain validation failed").apply {
                initCause(CertPathValidatorException("Trust anchor for certification path not found"))
            },
            "https://sync.example.test/" to SocketTimeoutException("timeout"),
            "https://sync.example.test/" to EOFException(),
            "https://sync.example.test/" to IOException("Received fatal alert: certificate_required"),
        )) call(alerts, url, failure)
        assertNull(alerts.current)
        // A request to another server does not clear this server's alert either.
        call(alerts, "https://sync.example.test/", SSLHandshakeException("error: TLSV13_ALERT_CERTIFICATE_REQUIRED"))
        call(alerts, "https://other.example.test/", null)
        assertEquals(Message.ClientCertificateRequired, alerts.current)
    }

    @Test fun `a client without a known origin records nothing`() {
        val alerts = ClientCertificateAlerts()
        try {
            OkHttpClient.Builder().addInterceptor(alerts.interceptor(null))
                .addInterceptor(Interceptor { throw SSLHandshakeException("error: TLSV13_ALERT_CERTIFICATE_REQUIRED") })
                .build().newCall(Request.Builder().url("https://sync.example.test/").build()).execute()
            fail("Expected the handshake failure")
        } catch (_: SSLHandshakeException) {
        }
        assertNull(alerts.current)
    }

    @Test fun `each attempt has its own record and the thread scope is restored`() {
        val outer = ClientCertificateAlerts()
        val inner = ClientCertificateAlerts()
        assertNull(ClientCertificateAlerts.current())
        ClientCertificateAlerts.track(outer) {
            assertSame(outer, ClientCertificateAlerts.current())
            try {
                ClientCertificateAlerts.track(inner) {
                    assertSame(inner, ClientCertificateAlerts.current())
                    throw IllegalStateException("stop")
                }
            } catch (_: IllegalStateException) {
            }
            assertSame(outer, ClientCertificateAlerts.current())
        }
        assertNull(ClientCertificateAlerts.current())

        // Concurrent attempts on other threads never see each other's record.
        val pool = Executors.newFixedThreadPool(2)
        val ready = CountDownLatch(2)
        val records = listOf(ClientCertificateAlerts(), ClientCertificateAlerts())
        val seen = records.map { record ->
            pool.submit<ClientCertificateAlerts?> {
                ClientCertificateAlerts.track(record) {
                    ready.countDown()
                    ready.await(5, TimeUnit.SECONDS)
                    ClientCertificateAlerts.current()
                }
            }
        }.map { it.get(5, TimeUnit.SECONDS) }
        pool.shutdown()
        assertEquals(records, seen)
        records[0].record(Message.ClientCertificateRejected)
        assertNull(records[1].current)
    }
}
