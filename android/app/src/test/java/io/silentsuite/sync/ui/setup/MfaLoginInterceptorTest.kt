package io.silentsuite.sync.ui.setup

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Before
import org.junit.Test
import org.msgpack.core.MessagePack

class MfaLoginInterceptorTest {
    private lateinit var server: MockWebServer
    private val asked = mutableListOf<Pair<List<String>, Boolean>>()

    @Before fun start() {
        server = MockWebServer()
        server.start()
    }

    @After fun stop() = server.shutdown()

    private fun pack(vararg entries: Pair<String, Any>): ByteArray {
        val packer = MessagePack.newDefaultBufferPacker()
        packer.packMapHeader(entries.size)
        for ((key, value) in entries) {
            packer.packString(key)
            when (value) {
                is String -> packer.packString(value)
                is List<*> -> {
                    packer.packArrayHeader(value.size)
                    value.forEach { packer.packString(it as String) }
                }
                else -> error("unsupported")
            }
        }
        return packer.toByteArray()
    }

    private fun unpackStrings(bytes: ByteArray): Map<String, String> {
        val unpacker = MessagePack.newDefaultUnpacker(bytes)
        return (0 until unpacker.unpackMapHeader()).associate { unpacker.unpackString() to unpacker.unpackString() }
    }

    private fun msgpack(code: Int, body: ByteArray) = MockResponse().setResponseCode(code)
        .setHeader("Content-Type", "application/msgpack").setBody(Buffer().write(body))

    private val mfaRequired = pack("code" to "mfa_required", "detail" to "x", "mfaToken" to "pending-token",
        "methods" to listOf("totp", "recovery"))
    private val loginOut = byteArrayOf(0x81.toByte(), 0xa5.toByte()) + "token".toByteArray() + byteArrayOf(0xa1.toByte(), 'k'.code.toByte())

    /** Advanced by prompts on the client thread and by the server thread in one test. */
    @Volatile private var now = 0L
    private val timeouts = mutableListOf<Long>()

    private val canonical = CanonicalLogin()

    private fun login(vararg answers: MfaCode?): Pair<Response, MfaLoginInterceptor> =
        loginWith(*answers.map { answer -> { answer } }.toTypedArray())

    /** Each answer runs when its prompt opens, so it can move the clock first. */
    private fun loginWith(vararg answers: () -> MfaCode?): Pair<Response, MfaLoginInterceptor> {
        val queue = ArrayDeque(answers.toList())
        val mfa = MfaLoginInterceptor({ methods, invalid, timeout ->
            asked += methods to invalid
            timeouts += timeout
            queue.removeFirst()()
        }, { now })
        val client = OkHttpClient.Builder().addInterceptor(canonical).addInterceptor(mfa).build()
        val request = Request.Builder().url(server.url("/api/v1/authentication/login/"))
            .header("Accept", "application/msgpack")
            .post(pack("username" to "renamed").toRequestBody("application/msgpack".toMediaType())).build()
        return client.newCall(request).execute() to mfa
    }

    @Test fun `canonical username comes from the successful response including after MFA`() {
        val body = MessagePack.newDefaultBufferPacker().apply {
            packMapHeader(1)
            packString("user")
            packMapHeader(1)
            packString("username")
            packString("Renamed")
        }.toByteArray()
        for (challenge in listOf(false, true)) {
            if (challenge) server.enqueue(msgpack(401, mfaRequired))
            server.enqueue(msgpack(200, body))
            login(MfaCode("totp", "123456")).first.use { assertArrayEquals(body, it.body!!.bytes()) }
            assertEquals("Renamed", canonical.username)
            assertEquals("renamed", unpackStrings(server.takeRequest().body.readByteArray())["username"])
            if (challenge) server.takeRequest()
            server.enqueue(msgpack(200, loginOut))
            login().first.close()
            server.takeRequest()
            assertNull(canonical.username)
        }
    }

    @Test fun `mfa_required asks for a code and returns the verify response as the login response`() {
        server.enqueue(msgpack(401, mfaRequired))
        server.enqueue(msgpack(200, loginOut))

        val (response, mfa) = login(MfaCode("totp", "123456"))

        assertEquals(200, response.code)
        assertArrayEquals(loginOut, response.body!!.bytes())
        assertNull(mfa.failure())
        assertEquals(listOf(listOf("totp", "recovery") to false), asked)
        assertEquals("/api/v1/authentication/login/", server.takeRequest().path)
        val verify = server.takeRequest()
        assertEquals("POST", verify.method)
        assertEquals("/api/v1/authentication/mfa/verify/", verify.path)
        assertEquals("application/msgpack", verify.getHeader("Accept"))
        assertEquals("application/msgpack", verify.getHeader("Content-Type"))
        assertEquals(mapOf("mfaToken" to "pending-token", "method" to "totp", "code" to "123456"),
            unpackStrings(verify.body.readByteArray()))
    }

    @Test fun `an invalid code asks again with the error and the next code can finish`() {
        server.enqueue(msgpack(401, mfaRequired))
        server.enqueue(msgpack(401, pack("code" to "mfa_invalid_code", "detail" to "x")))
        server.enqueue(msgpack(200, loginOut))

        val (response, mfa) = login(MfaCode("totp", "000000"), MfaCode("totp", "123456"))

        assertEquals(200, response.code)
        assertNull(mfa.failure())
        assertEquals(listOf(false, true), asked.map { it.second })
        assertEquals(3, server.requestCount)
    }

    @Test fun `a recovery code is sent with the recovery method`() {
        server.enqueue(msgpack(401, mfaRequired))
        server.enqueue(msgpack(200, loginOut))

        login(MfaCode("recovery", "K7M2-QX9D-4TRB-PL0A"))

        server.takeRequest()
        assertEquals(mapOf("mfaToken" to "pending-token", "method" to "recovery", "code" to "K7M2-QX9D-4TRB-PL0A"),
            unpackStrings(server.takeRequest().body.readByteArray()))
    }

    @Test fun `a lockout reports the Retry-After wait`() {
        server.enqueue(msgpack(401, mfaRequired))
        server.enqueue(msgpack(429, pack("code" to "mfa_too_many_attempts", "detail" to "x")).setHeader("Retry-After", "120"))

        val (response, mfa) = login(MfaCode("totp", "000000"))

        assertEquals(429, response.code)
        assertEquals(MfaFailure.Kind.Locked, mfa.failure()?.kind)
        assertEquals(120L, mfa.failure()?.retryAfterSeconds)
    }

    @Test fun `an expired challenge ends the sign-in`() {
        server.enqueue(msgpack(401, mfaRequired))
        server.enqueue(msgpack(401, pack("code" to "mfa_challenge_expired", "detail" to "x")))

        val (_, mfa) = login(MfaCode("totp", "123456"))

        assertEquals(MfaFailure.Kind.Expired, mfa.failure()?.kind)
        assertEquals(1, asked.size)
    }

    @Test fun `an unavailable server is reported`() {
        server.enqueue(msgpack(401, mfaRequired))
        server.enqueue(msgpack(503, pack("code" to "mfa_unavailable", "detail" to "x")))

        val (_, mfa) = login(MfaCode("totp", "123456"))

        assertEquals(MfaFailure.Kind.Unavailable, mfa.failure()?.kind)
    }

    @Test fun `cancel returns the original 401 without calling verify`() {
        server.enqueue(msgpack(401, mfaRequired))

        val (response, mfa) = login(null)

        assertEquals(401, response.code)
        assertArrayEquals(mfaRequired, response.body!!.bytes())
        assertEquals(MfaFailure.Kind.Cancelled, mfa.failure()?.kind)
        assertEquals(1, server.requestCount)
    }

    @Test fun `the prompt gets the time left of the five-minute challenge`() {
        server.enqueue(msgpack(401, mfaRequired))
        server.enqueue(msgpack(401, pack("code" to "mfa_invalid_code", "detail" to "x")))
        server.enqueue(msgpack(200, loginOut))

        loginWith({ now += 60_000; MfaCode("totp", "000000") }, { MfaCode("totp", "123456") })

        assertEquals(listOf(MfaLoginInterceptor.CHALLENGE_MILLIS, MfaLoginInterceptor.CHALLENGE_MILLIS - 60_000), timeouts)
    }

    @Test fun `an unanswered prompt ends as expired, not as a cancel`() {
        server.enqueue(msgpack(401, mfaRequired))

        val (response, mfa) = loginWith({ now += MfaLoginInterceptor.CHALLENGE_MILLIS; null })

        assertEquals(401, response.code)
        assertEquals(MfaFailure.Kind.Expired, mfa.failure()?.kind)
        assertEquals(1, server.requestCount)
    }

    @Test fun `an answer given at or past expiry is not sent`() {
        server.enqueue(msgpack(401, mfaRequired))

        // The code is typed just as the challenge runs out.
        val (response, mfa) = loginWith({ now += MfaLoginInterceptor.CHALLENGE_MILLIS; MfaCode("totp", "000000") })

        assertEquals(401, response.code)
        assertEquals(MfaFailure.Kind.Expired, mfa.failure()?.kind)
        assertEquals(1, server.requestCount)
    }

    @Test fun `a timely wrong code whose answer arrives after expiry ends without another prompt`() {
        val wrong = msgpack(401, pack("code" to "mfa_invalid_code", "detail" to "x"))
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse =
                if (request.path!!.endsWith("/mfa/verify/")) {
                    now += MfaLoginInterceptor.CHALLENGE_MILLIS
                    wrong
                } else msgpack(401, mfaRequired)
        }

        val (_, mfa) = loginWith({ MfaCode("totp", "000000") }, { error("no second prompt") })

        assertEquals(MfaFailure.Kind.Expired, mfa.failure()?.kind)
        assertEquals(1, asked.size)
        assertEquals(2, server.requestCount)
    }

    @Test fun `the fifth wrong code ends the flow without a sixth prompt or verify`() {
        server.enqueue(msgpack(401, mfaRequired))
        repeat(5) { server.enqueue(msgpack(401, pack("code" to "mfa_invalid_code", "detail" to "x"))) }

        val (_, mfa) = login(*Array(5) { MfaCode("totp", "00000$it") })

        assertEquals(MfaFailure.Kind.Locked, mfa.failure()?.kind)
        assertEquals(0L, mfa.failure()?.retryAfterSeconds)
        assertEquals(5, asked.size)
        assertEquals(6, server.requestCount)
    }

    @Test fun `an unavailable answer to the login itself is classified without a prompt`() {
        server.enqueue(msgpack(503, pack("code" to "mfa_unavailable", "detail" to "x")))

        val (response, mfa) = login()

        assertEquals(503, response.code)
        assertEquals(MfaFailure.Kind.Unavailable, mfa.failure()?.kind)
        assertEquals(0, asked.size)
    }

    @Test fun `an unrelated 503 is left to the SDK`() {
        server.enqueue(MockResponse().setResponseCode(503).setBody("busy"))

        val (response, mfa) = login()

        assertEquals(503, response.code)
        assertNull(mfa.failure())
    }

    /** A complete mfa_required map of exactly [size] bytes. */
    private fun challengeOfSize(size: Int): ByteArray {
        val base = pack("code" to "mfa_required", "detail" to "", "mfaToken" to "pending-token", "methods" to listOf("totp"))
        // The empty detail takes a one-byte header; a detail of 256 to 65,535 bytes takes three.
        val bytes = pack("code" to "mfa_required", "detail" to "x".repeat(size - base.size - 2),
            "mfaToken" to "pending-token", "methods" to listOf("totp"))
        assertEquals(size, bytes.size)
        return bytes
    }

    @Test fun `a challenge of exactly 64 KiB is read`() {
        server.enqueue(msgpack(401, challengeOfSize(64 * 1024)))

        val (_, mfa) = login(null)

        assertEquals(1, asked.size)
        assertEquals(MfaFailure.Kind.Cancelled, mfa.failure()?.kind)
    }

    @Test fun `a complete 64 KiB challenge with one byte more is not read as an MFA answer`() {
        server.enqueue(msgpack(401, challengeOfSize(64 * 1024) + 0xc0.toByte()))

        val (response, mfa) = login()

        assertEquals(401, response.code)
        assertNull(mfa.failure())
        assertEquals(0, asked.size)
    }

    @Test fun `a huge Retry-After is bounded`() {
        server.enqueue(msgpack(401, mfaRequired))
        server.enqueue(msgpack(429, pack("code" to "mfa_too_many_attempts", "detail" to "x"))
            .setHeader("Retry-After", Long.MAX_VALUE.toString()))

        val (_, mfa) = login(MfaCode("totp", "000000"))

        assertEquals(MfaMessages.MAX_WAIT_SECONDS, mfa.failure()?.retryAfterSeconds)
        assertEquals(MfaMessages.Wait(48, true), MfaMessages.lockWait(Long.MAX_VALUE))
    }

    @Test fun `an ordinary wrong password is left to the SDK`() {
        val wrongPassword = pack("code" to "wrong_password", "detail" to "x")
        server.enqueue(msgpack(401, wrongPassword))

        val (response, mfa) = login()

        assertEquals(401, response.code)
        assertArrayEquals(wrongPassword, response.body!!.bytes())
        assertNull(mfa.failure())
        assertEquals(0, asked.size)
    }

    @Test fun `lockout waits round up to minutes and show hours from one hour`() {
        assertEquals(MfaMessages.Wait(1, false), MfaMessages.lockWait(1))
        assertEquals(MfaMessages.Wait(1, false), MfaMessages.lockWait(60))
        assertEquals(MfaMessages.Wait(2, false), MfaMessages.lockWait(61))
        assertEquals(MfaMessages.Wait(59, false), MfaMessages.lockWait(3540))
        assertEquals(MfaMessages.Wait(1, true), MfaMessages.lockWait(3600))
        assertEquals(MfaMessages.Wait(2, true), MfaMessages.lockWait(3601))
        assertEquals(MfaMessages.Wait(24, true), MfaMessages.lockWait(86400))
    }

    @Test fun `the decoder accepts only one complete map with string keys`() {
        assertEquals("mfa_required", MfaMsgpack.decodeMap(mfaRequired)?.get("code"))
        assertEquals(listOf("totp", "recovery"), MfaMsgpack.decodeMap(mfaRequired)?.get("methods"))
        assertNull(MfaMsgpack.decodeMap(mfaRequired.copyOf(mfaRequired.size - 1)))
        assertNull(MfaMsgpack.decodeMap(mfaRequired + 0xc0.toByte()))
        assertNull(MfaMsgpack.decodeMap(byteArrayOf()))
        // A map32 header claiming far more entries than the bytes that follow.
        assertNull(MfaMsgpack.decodeMap(byteArrayOf(0xdf.toByte(), 0x7f, 0xff.toByte(), 0xff.toByte(), 0xff.toByte())))
        // Nesting past the cap.
        assertNull(MfaMsgpack.decodeMap(byteArrayOf(0x81.toByte(), 0xa1.toByte(), 'a'.code.toByte()) + ByteArray(20) { 0x91.toByte() } + 0xc0.toByte()))
    }
}
