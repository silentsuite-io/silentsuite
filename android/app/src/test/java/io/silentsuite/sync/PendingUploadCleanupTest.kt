package io.silentsuite.sync

import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

class PendingUploadCleanupTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun failedRemovalIsReportedAndCanBeRetried() {
        val dir = tmp.newFolder()
        File(dir, "linked").mkdir()
        val refused = object : File(dir.path) {
            override fun delete() = false
        }
        assertThrows(IOException::class.java) { clearPendingUploads(refused) }
        clearPendingUploads(dir)
        assertFalse(dir.exists())
        clearPendingUploads(dir)
    }
}
