/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync

import io.silentsuite.sync.ui.setup.PostLoginSetupMigration
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException

class SealedTextTest {
    /** Keeps what it sealed, so only the exact key, binding and bytes open again. */
    private class Vault : SignInVault {
        private val sealed = HashMap<String, Pair<String, ByteArray>>()
        var failSeal: Exception? = null
        val failOpen = ArrayDeque<Exception>()
        var opens = 0

        override fun seal(aad: ByteArray, plain: ByteArray): SignInVault.Sealed {
            failSeal?.let { throw it }
            val bytes = "sealed-${sealed.size}".toByteArray()
            sealed[String(bytes)] = String(aad) to plain
            return SignInVault.Sealed("k1", bytes)
        }

        override fun open(keyId: String, aad: ByteArray, sealed: ByteArray): ByteArray {
            opens++
            failOpen.removeFirstOrNull()?.let { throw it }
            if (keyId != "k1") throw SignInVault.KeyGone()
            val (binding, plain) = this.sealed[String(sealed)] ?: throw AEADBadTagException()
            if (binding != String(aad)) throw AEADBadTagException()
            return plain
        }
    }

    private val vault = Vault()
    private val text = SealedText(vault, pause = {})
    private fun opened(value: SavedValue) = (value as? SavedValue.Value)?.text

    @Test fun aSealedValueOpensOnlyForItsOwnRowAndField() {
        val stored = requireNotNull(text.seal("row-a", "session"))
        assertTrue(SealedText.isSealed(stored))
        assertFalse("session" in stored)
        assertEquals("session", opened(text.open("row-a", stored)))
        assertEquals(SavedValue.Lost, text.open("row-b", stored))
        assertEquals(SavedValue.Lost, text.open("row-a", stored.dropLast(2)))
        assertEquals(SavedValue.Lost, text.open("row-a", stored.replace(".k1.", ".k2.")))
        assertEquals(SavedValue.Lost, text.open("row-a", "ks1.k1.not base64"))
    }

    @Test fun valuesOfEarlierVersionsAreReadAsTheyAre() {
        assertEquals(SavedValue.None, text.open("row", null))
        for (plain in listOf("gqd2ZXJzaW9uAa", "${"0a".repeat(32)}.${"g".repeat(43)}", "")) {
            assertFalse(SealedText.isSealed(plain))
            assertEquals(plain, opened(text.open("row", plain)))
        }
        assertEquals("the key store is not asked", 0, vault.opens)
    }

    @Test fun aKeyStoreThatFailsIsAskedAgainAndNeverCountsAsALoss() {
        val stored = requireNotNull(text.seal("row", "session"))
        vault.failOpen += ProviderException()
        assertEquals("session", opened(text.open("row", stored)))
        repeat(3) { vault.failOpen += UnrecoverableKeyException() }
        assertEquals(SavedValue.Unavailable, text.open("row", stored))
        // One clear answer among failures is not enough to call the session lost.
        vault.failOpen += listOf(SignInVault.KeyGone(), ProviderException(), SignInVault.KeyGone())
        assertEquals(SavedValue.Unavailable, text.open("row", stored))
        assertEquals("session", opened(text.open("row", stored)))
    }

    @Test fun nothingIsReturnedUnlessItWasProvenToOpenAgain() {
        repeat(3) { vault.failOpen += ProviderException() }
        // Every attempt seals, and each needs its own opening.
        assertEquals("session", opened(text.open("row", text.seal("row", "session"))))
        repeat(9) { vault.failOpen += ProviderException() }
        assertNull(text.seal("row", "session"))
        vault.failOpen.clear()
        vault.failSeal = ProviderException()
        assertNull(text.seal("row", "session"))
    }

    @Test fun aSealedRowIsNeverTakenForAnUnfinishedOne() {
        val stored = requireNotNull(text.seal("row", "session"))
        val row = PostLoginSetupMigration.LegacyRow("2", "user", "https://example.invalid", stored, false)
        assertEquals(PostLoginSetupState.COMPLETE, PostLoginSetupMigration.classify(row) { _, _ -> false })
        assertEquals(PostLoginSetupState.RECOVERY_REQUIRED,
            PostLoginSetupMigration.classify(row.copy(session = "broken")) { _, _ -> false })
    }
}
