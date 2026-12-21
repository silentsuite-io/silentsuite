/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.ExactAccountIdentity
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/**
 * Admission of the Background refresh document. A single-use token, bound to the web home's
 * profile, the exact account row, its profile generation and one host run, is redeemed once by
 * the document instance the host created ([Binding.document]) and yields one run lease. Every
 * later host operation needs that lease from that same document instance.
 *
 * The lease ends on expiry and whenever the host revokes it: the document navigating or
 * reloading, the switch going off, sign-out, account replacement and a web activity starting.
 * Unlike the probe, this document runs in the real profile, so a second document there must
 * never obtain or reuse it. Thread safe: the reminder writer re-checks the lease off the main thread.
 */
internal class RefreshAdmission(private val clock: () -> Long, private val random: SecureRandom = SecureRandom()) {
    data class Binding(val profile: String, val row: ExactAccountIdentity, val generation: Long, val run: Long, val document: Long)

    private class Issued(val token: String, val binding: Binding, val at: Long)
    private class Lease(val value: String, val binding: Binding, val at: Long)

    private var issued: Issued? = null
    private var lease: Lease? = null

    @Synchronized
    fun issue(binding: Binding): String {
        lease = null
        return secret().also { issued = Issued(it, binding, clock()) }
    }

    /**
     * The lease, once, for the issued token presented within [TOKEN_TTL_MS] by the same binding
     * while [rowCurrent] confirms the row and generation. Any call ends the token.
     */
    @Synchronized
    fun redeem(token: String?, binding: Binding, rowCurrent: (Binding) -> Boolean): String? {
        val held = issued ?: return null
        issued = null
        if (token == null || !same(token, held.token)) return null
        if (clock() - held.at !in 0..TOKEN_TTL_MS) return null
        if (held.binding != binding || !rowCurrent(binding)) return null
        return secret().also { lease = Lease(it, binding, clock()) }
    }

    /** True while [value] is the live lease of [binding] (same document instance) and not expired. */
    @Synchronized
    fun holds(value: String?, binding: Binding): Boolean {
        val held = lease ?: return false
        if (value == null || !same(value, held.value) || held.binding != binding) return false
        if (clock() - held.at !in 0..LEASE_TTL_MS) {
            lease = null
            return false
        }
        return true
    }

    @Synchronized
    fun revoke() {
        issued = null
        lease = null
    }

    val active: Boolean @Synchronized get() = issued != null || lease != null

    private fun secret(): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(32).also(random::nextBytes))

    private fun same(a: String, b: String) =
        MessageDigest.isEqual(a.toByteArray(Charsets.US_ASCII), b.toByteArray(Charsets.US_ASCII))

    companion object {
        /** Long enough for a cold WebView to load the document. */
        const val TOKEN_TTL_MS = 30_000L
        /** One run at most; the host's own timeout ends it earlier. */
        const val LEASE_TTL_MS = RefreshPolicy.HOST_TIMEOUT_MS
    }
}
