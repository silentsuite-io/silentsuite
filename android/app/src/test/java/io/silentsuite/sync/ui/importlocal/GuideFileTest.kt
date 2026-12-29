/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.importlocal

import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import java.io.IOException
import java.io.InputStream
import kotlinx.coroutines.CancellationException
import org.junit.Assert.*
import org.junit.Test

class GuideFileTest {
    private class Bytes(var remaining: Int) : InputStream() {
        override fun read(): Int = error("Expected buffered reads")
        override fun read(bytes: ByteArray, offset: Int, length: Int): Int {
            if (remaining == 0) return -1
            return minOf(length, remaining).also { remaining -= it }
        }
    }

    @Test fun guideCapsBytesBeforeParsingEvenWhenTheProviderOmitsSize() {
        for (domain in Type.entries) {
            val limit = (if (domain == Type.CONTACTS) 50 else 10) * 1024 * 1024
            Bytes(limit).guideReader(domain) {}.close()
            val oversized = Bytes(limit + 100)
            assertThrows(IOException::class.java) { oversized.guideReader(domain) {} }
            assertEquals(99, oversized.remaining)
        }
    }

    @Test fun aCancelledReadNeverReturnsAPartialFile() {
        val input = Bytes(100_000)
        assertThrows(CancellationException::class.java) {
            input.guideReader(Type.TASKS) {
                if (input.remaining < 100_000) throw CancellationException()
            }
        }
        assertTrue(input.remaining in 1 until 100_000)
    }
}
