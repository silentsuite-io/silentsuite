package io.silentsuite.sync

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.io.IOException
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class PendingUploadCleanupRuntimeTest {
    @Test fun retryClearsSameCacheAfterPendingRemovalFails() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val name = "cleanup-${UUID.randomUUID()}"
        val cache = EtebaseLocalCache.getInstance(context, name)
        val directory = cache.replicaDirectory("test", null)
        val journal = File(directory, "pending.db")
        try {
            journal.writeText("pending")
            assertTrue(directory.setWritable(false))
            try {
                EtebaseLocalCache.clearUserCache(context, name)
                fail("Expected pending removal to fail")
            } catch (_: IOException) {
                assertTrue(journal.exists())
            }
        } finally {
            directory.setWritable(true)
            EtebaseLocalCache.clearUserCache(context, name)
        }
        assertFalse(directory.exists())
    }
}
