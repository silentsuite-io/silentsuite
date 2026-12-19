/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class SessionHandoffTest {
    private var clock = 1_000L
    private val handoff = SessionHandoff { clock }

    private fun fields(attempt: String, extra: Map<String, Any?> = emptyMap()) = mapOf<String, Any?>(
        "v" to 1, "op" to "session", "attempt" to attempt, "username" to "internal-qa-a@example.com",
        "fingerprint" to "12345 67890", "session" to "c2Vzc2lvbg",
    ) + extra

    @Test
    fun acceptsOneMessageForTheOpenAttempt() {
        val nonce = handoff.begin()
        val message = SessionHandoff.parse(fields(nonce))
        assertNotNull(message)
        assertEquals(message, handoff.claim(message!!))
        assertNull("duplicate", handoff.claim(message))
    }

    @Test
    fun refusesLateForeignAndSupersededAttempts() {
        val first = handoff.begin()
        val second = handoff.begin()
        assertNull(handoff.claim(SessionHandoff.parse(fields(first))!!))
        clock += SessionHandoff.TRANSFER_MILLIS + 1
        assertNull(handoff.claim(SessionHandoff.parse(fields(second))!!))
        val third = handoff.begin()
        handoff.cancel()
        assertNull(handoff.claim(SessionHandoff.parse(fields(third))!!))
    }

    @Test
    fun parseAcceptsExactlyTheBoundedSchema() {
        val nonce = handoff.begin()
        assertNull(SessionHandoff.parse(fields(nonce, mapOf("password" to "x"))))
        assertNull(SessionHandoff.parse(fields(nonce) - "fingerprint"))
        assertNull(SessionHandoff.parse(fields(nonce, mapOf("v" to 2))))
        assertNull(SessionHandoff.parse(fields(nonce, mapOf("op" to "adopt"))))
        assertNull(SessionHandoff.parse(fields("short")))
        assertNull(SessionHandoff.parse(fields(nonce, mapOf("username" to " "))))
        assertNull(SessionHandoff.parse(fields(nonce, mapOf("fingerprint" to "abc"))))
        assertNull(SessionHandoff.parse(fields(nonce, mapOf("session" to "a".repeat(SessionHandoff.MAX_SESSION_CHARS + 1)))))
        assertNull(SessionHandoff.parse(fields(nonce, mapOf("session" to "not a session"))))
    }
}
