/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import java.security.SecureRandom
import java.util.Base64
import java.util.concurrent.atomic.AtomicReference

/**
 * One transfer of the web sign-in's session to Android.
 *
 * The session string carries the account's main key and its server token, so it is accepted at
 * most once, within [TRANSFER_MILLIS] of opening, and only for the nonce Android issued to this
 * setup view. Nothing here is persisted; process death discards the attempt.
 */
internal class SessionHandoff(private val now: () -> Long) {
    data class Message(val attempt: String, val username: String, val fingerprint: String, val session: String)

    private class Attempt(val nonce: String, val deadline: Long)

    private val open = AtomicReference<Attempt?>()

    /** Starts a fresh attempt and returns its nonce. Any earlier attempt is discarded. */
    fun begin(): String {
        val bytes = ByteArray(32).also { SecureRandom().nextBytes(it) }
        val nonce = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        open.set(Attempt(nonce, now() + TRANSFER_MILLIS))
        return nonce
    }

    /** Atomically consumes the open attempt for [message]. Late, foreign and repeated messages get null. */
    fun claim(message: Message): Message? {
        val attempt = open.get() ?: return null
        if (attempt.nonce != message.attempt || now() > attempt.deadline) return null
        return if (open.compareAndSet(attempt, null)) message else null
    }

    fun cancel() = open.set(null)

    companion object {
        const val TRANSFER_MILLIS = 60_000L
        const val MAX_SESSION_CHARS = 16 * 1024
        private val KEYS = setOf("v", "op", "attempt", "username", "fingerprint", "session")
        private val NONCE = Regex("[A-Za-z0-9_-]{43}")
        private val FINGERPRINT = Regex("[0-9 \\n]{1,160}")
        private val SESSION = Regex("[A-Za-z0-9_\\-+/=]+")

        fun validUsername(name: String) = name.isNotBlank() && name.length <= 254 && name.none { it.isISOControl() }

        /** Validates a decoded message with exactly the expected, bounded fields. */
        fun parse(fields: Map<String, Any?>): Message? {
            if (fields.keys != KEYS || fields["v"] != 1 || fields["op"] != "session") return null
            val attempt = fields["attempt"] as? String ?: return null
            val username = fields["username"] as? String ?: return null
            val fingerprint = fields["fingerprint"] as? String ?: return null
            val session = fields["session"] as? String ?: return null
            if (!NONCE.matches(attempt) || !FINGERPRINT.matches(fingerprint)) return null
            if (!validUsername(username)) return null
            if (session.length > MAX_SESSION_CHARS || !SESSION.matches(session)) return null
            return Message(attempt, username, fingerprint, session)
        }
    }
}
