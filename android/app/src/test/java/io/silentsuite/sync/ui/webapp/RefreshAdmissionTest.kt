/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.ExactAccountIdentity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RefreshAdmissionTest {
    private var now = 1_000L
    private val admission = RefreshAdmission({ now })
    private val row = ExactAccountIdentity("type", "synthetic@example.invalid", "creation-1")
    private val binding = RefreshAdmission.Binding("webapp-profile", row, 3, 1, 7)

    @Test fun tokenRedeemsOnceIntoOneLease() {
        val token = admission.issue(binding)
        val lease = admission.redeem(token, binding) { true }
        assertNotNull(lease)
        assertEquals(43, lease!!.length)
        assertTrue(admission.holds(lease, binding))
        assertNull(admission.redeem(token, binding) { true })
        assertTrue(admission.holds(lease, binding))
    }

    @Test fun everyBindingMismatchIsRefused() {
        for (other in listOf(
            binding.copy(profile = "webapp-other"), binding.copy(row = row.copy(name = "other@example.invalid")),
            binding.copy(row = row.copy(creationId = "creation-2")), binding.copy(generation = 4),
            binding.copy(run = 2), binding.copy(document = 8),
        )) {
            val token = admission.issue(binding)
            assertNull(admission.redeem(token, other) { true })
        }
    }

    @Test fun replacedRowOrExpiredTokenIsRefused() {
        assertNull(admission.redeem(admission.issue(binding), binding) { false })
        val token = admission.issue(binding)
        now += RefreshAdmission.TOKEN_TTL_MS + 1
        assertNull(admission.redeem(token, binding) { true })
    }

    @Test fun secondDocumentInTheSameProfileCannotReuseTheLease() {
        val lease = admission.redeem(admission.issue(binding), binding) { true }
        assertFalse(admission.holds(lease, binding.copy(document = 8)))
        assertFalse(admission.holds("x".repeat(43), binding))
        assertTrue(admission.holds(lease, binding))
    }

    @Test fun leaseEndsOnExpiryAndRevocation() {
        val lease = admission.redeem(admission.issue(binding), binding) { true }
        now += RefreshAdmission.LEASE_TTL_MS + 1
        assertFalse(admission.holds(lease, binding))
        now = 1_000L
        val next = admission.redeem(admission.issue(binding), binding) { true }
        admission.revoke()
        assertFalse(admission.holds(next, binding))
        assertFalse(admission.active)
    }

    @Test fun issuingAgainEndsTheEarlierLease() {
        val lease = admission.redeem(admission.issue(binding), binding) { true }
        admission.issue(binding)
        assertFalse(admission.holds(lease, binding))
    }
}
