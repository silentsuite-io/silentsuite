package io.silentsuite.sync.ui.setup

import android.content.Context
import io.silentsuite.sync.R
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.concurrent.atomic.AtomicReference

/** A second factor typed by the user; [method] is `totp` or `recovery`, as the server names them. */
data class MfaCode(val method: String, val code: String)

/** Asks the user for a code. It blocks the calling network thread; null means the user cancelled. */
fun interface MfaCodeProvider {
    fun requestCode(methods: List<String>, previousCodeInvalid: Boolean): MfaCode?
}

/** Why a sign-in that needed a second factor did not finish. Messages never use server text. */
class MfaFailure(val kind: Kind, val retryAfterSeconds: Long = 0) : IOException() {
    enum class Kind { Cancelled, Expired, Locked, Unavailable }
}

/**
 * Completes a sign-in for an account with two-factor authentication.
 *
 * The server answers a correct password with `401 mfa_required` and a short-lived `mfaToken`, and
 * the code then goes to `mfa/verify/`, which returns the normal login response. The native SDK
 * cannot do that second step, so this interceptor does it under the SDK's login request and hands
 * the verify response back as the login response. The SDK keeps the keys it derived from the
 * password, and the request goes through the same client, so a client certificate still applies.
 */
class MfaLoginInterceptor(private val codes: MfaCodeProvider) : Interceptor {
    private val failure = AtomicReference<MfaFailure?>()

    /** Set when this login needed a second factor and did not finish. */
    fun failure(): MfaFailure? = failure.get()

    override fun intercept(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val response = chain.proceed(request)
        if (request.method != "POST" || response.code != 401 || !request.url.encodedPath.endsWith(LOGIN_PATH))
            return response
        val body = response.peekBody(MAX_ERROR_BYTES).bytes()
        val error = MfaMsgpack.decodeMap(body) ?: return response
        val token = error["mfaToken"] as? String
        if (error["code"] != "mfa_required" || token.isNullOrEmpty()) return response
        val methods = (error["methods"] as? List<*>)?.filterIsInstance<String>().orEmpty()
        val contentType = response.body?.contentType()
        response.close()

        var previousCodeInvalid = false
        while (true) {
            val code = codes.requestCode(methods, previousCodeInvalid)
            if (code == null) {
                failure.set(MfaFailure(MfaFailure.Kind.Cancelled))
                // The SDK reads this as a failed login; the caller shows nothing for a cancel.
                return response.newBuilder().body(body.toResponseBody(contentType)).build()
            }
            val verify = chain.proceed(verifyRequest(request, token, code))
            if (verify.isSuccessful) return verify
            val verifyError = MfaMsgpack.decodeMap(verify.peekBody(MAX_ERROR_BYTES).bytes())?.get("code")
            when {
                verify.code == 401 && verifyError == "mfa_invalid_code" -> {
                    verify.close()
                    previousCodeInvalid = true
                }
                verify.code == 401 && verifyError == "mfa_challenge_expired" ->
                    return verify.also { failure.set(MfaFailure(MfaFailure.Kind.Expired)) }
                verify.code == 429 ->
                    return verify.also { failure.set(MfaFailure(MfaFailure.Kind.Locked, retryAfter(it))) }
                verify.code == 503 && verifyError == "mfa_unavailable" ->
                    return verify.also { failure.set(MfaFailure(MfaFailure.Kind.Unavailable)) }
                else -> return verify
            }
        }
    }

    private fun verifyRequest(login: Request, token: String, code: MfaCode): Request {
        val url = login.url.newBuilder()
            .encodedPath(login.url.encodedPath.removeSuffix(LOGIN_PATH) + VERIFY_PATH)
            .build()
        val body = MfaMsgpack.encodeStrings(linkedMapOf("mfaToken" to token, "method" to code.method, "code" to code.code))
        return login.newBuilder()
            .url(url)
            .removeHeader("Content-Length")
            .header("Accept", MSGPACK)
            .post(body.toRequestBody(MSGPACK.toMediaType()))
            .build()
    }

    private fun retryAfter(response: Response): Long =
        response.header("Retry-After")?.trim()?.toLongOrNull()?.coerceAtLeast(1) ?: 60

    companion object {
        private const val LOGIN_PATH = "/authentication/login/"
        private const val VERIFY_PATH = "/authentication/mfa/verify/"
        private const val MSGPACK = "application/msgpack"
        private const val MAX_ERROR_BYTES = 64L * 1024
    }
}

/** User-facing text for [MfaFailure]; null for a cancel, which shows nothing. */
object MfaMessages {
    /** A lockout wait rounded up to whole minutes, shown in hours from one hour on. */
    data class Wait(val count: Int, val hours: Boolean)

    fun lockWait(seconds: Long): Wait {
        val minutes = ((seconds.coerceAtLeast(1) + 59) / 60).coerceAtMost(Int.MAX_VALUE.toLong()).toInt()
        return if (minutes < 60) Wait(minutes, false) else Wait((minutes + 59) / 60, true)
    }

    fun text(context: Context, failure: MfaFailure): String? = when (failure.kind) {
        MfaFailure.Kind.Cancelled -> null
        MfaFailure.Kind.Expired -> context.getString(R.string.mfa_err_expired)
        MfaFailure.Kind.Unavailable -> context.getString(R.string.mfa_err_unavailable)
        MfaFailure.Kind.Locked -> {
            val wait = lockWait(failure.retryAfterSeconds)
            val time = context.resources.getQuantityString(
                if (wait.hours) R.plurals.mfa_hours else R.plurals.mfa_minutes, wait.count, wait.count)
            context.getString(R.string.mfa_err_locked, time)
        }
    }
}

/**
 * The few MessagePack shapes the MFA exchange uses: the server's error map out, and a map of
 * strings in. Input is checked against the bytes that remain, and nesting is capped.
 */
internal object MfaMsgpack {
    private class Malformed : Exception()

    fun encodeStrings(map: Map<String, String>): ByteArray {
        require(map.size < 16)
        val out = ByteArrayOutputStream()
        out.write(0x80 or map.size)
        for ((key, value) in map) {
            writeString(out, key)
            writeString(out, value)
        }
        return out.toByteArray()
    }

    private fun writeString(out: ByteArrayOutputStream, s: String) {
        val bytes = s.toByteArray(Charsets.UTF_8)
        val n = bytes.size
        when {
            n < 32 -> out.write(0xa0 or n)
            n < 0x100 -> { out.write(0xd9); out.write(n) }
            n < 0x10000 -> { out.write(0xda); out.write(n shr 8); out.write(n and 0xff) }
            else -> { out.write(0xdb); for (shift in intArrayOf(24, 16, 8, 0)) out.write((n shr shift) and 0xff) }
        }
        out.write(bytes)
    }

    /** A map with string keys, or null when [bytes] is not exactly one such map. */
    fun decodeMap(bytes: ByteArray): Map<String, Any?>? = try {
        val reader = Reader(bytes)
        @Suppress("UNCHECKED_CAST")
        val value = reader.value(0) as? Map<String, Any?>
        if (reader.pos != bytes.size) null else value
    } catch (_: Malformed) {
        null
    }

    private class Reader(val b: ByteArray) {
        var pos = 0

        private fun byte(): Int {
            if (pos >= b.size) throw Malformed()
            return b[pos++].toInt() and 0xff
        }

        private fun uint(width: Int): Long {
            var v = 0L
            repeat(width) { v = (v shl 8) or byte().toLong() }
            return v
        }

        private fun take(n: Long): ByteArray {
            if (n < 0 || n > b.size - pos) throw Malformed()
            return b.copyOfRange(pos, pos + n.toInt()).also { pos += n.toInt() }
        }

        private fun count(n: Long, minBytesEach: Int): Int {
            if (n < 0 || n * minBytesEach > b.size - pos) throw Malformed()
            return n.toInt()
        }

        fun value(depth: Int): Any? {
            if (depth > MAX_DEPTH) throw Malformed()
            val t = byte()
            return when {
                t <= 0x7f -> t.toLong()
                t >= 0xe0 -> (t - 0x100).toLong()
                t in 0x80..0x8f -> map(t and 0x0f, depth)
                t in 0x90..0x9f -> array(t and 0x0f, depth)
                t in 0xa0..0xbf -> string((t and 0x1f).toLong())
                else -> when (t) {
                    0xc0 -> null
                    0xc2 -> false
                    0xc3 -> true
                    0xc4 -> take(uint(1))
                    0xc5 -> take(uint(2))
                    0xc6 -> take(uint(4))
                    0xca -> { take(4); null }
                    0xcb -> { take(8); null }
                    0xcc -> uint(1)
                    0xcd -> uint(2)
                    0xce -> uint(4)
                    0xcf -> uint(8)
                    0xd0 -> uint(1).toByte().toLong()
                    0xd1 -> uint(2).toShort().toLong()
                    0xd2 -> uint(4).toInt().toLong()
                    0xd3 -> uint(8)
                    0xd9 -> string(uint(1))
                    0xda -> string(uint(2))
                    0xdb -> string(uint(4))
                    0xdc -> array(uint(2).toInt(), depth)
                    0xdd -> array(count(uint(4), 1), depth)
                    0xde -> map(uint(2).toInt(), depth)
                    0xdf -> map(count(uint(4), 2), depth)
                    else -> throw Malformed()
                }
            }
        }

        private fun string(n: Long): String = String(take(n), Charsets.UTF_8)

        private fun array(n: Int, depth: Int): List<Any?> {
            count(n.toLong(), 1)
            return List(n) { value(depth + 1) }
        }

        private fun map(n: Int, depth: Int): Map<String, Any?> {
            count(n.toLong(), 2)
            val map = LinkedHashMap<String, Any?>(n)
            repeat(n) {
                val key = value(depth + 1) as? String ?: throw Malformed()
                map[key] = value(depth + 1)
            }
            return map
        }
    }

    private const val MAX_DEPTH = 8
}
