package io.silentsuite.sync

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

class PendingUploadCleanupTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun legacyItemNamesAreIgnoredBeforeCallingTheFileCache() {
        val source = File("src/main/java/io/silentsuite/sync/EtebaseLocalCache.kt").readText()
        for (method in listOf("itemEtag", "itemGet", "itemUnset")) {
            val firstStatement = source.substringAfter("fun $method(").substringAfter('{')
                .lineSequence().map { it.trim() }.first { it.isNotEmpty() && !it.startsWith("//") }
            val result = if (method == "itemUnset") "return" else "return null"
            assertEquals(method, "if (!isUid(itemUid)) $result", firstStatement)
        }
    }

    @Test fun cacheNamesMustBeSingleDirectoryNames() {
        val files = tmp.newFolder()
        val privateFiles = tmp.newFolder()
        for (name in listOf("", ".", "..", "a/b", "/absolute", "a\u0000b")) {
            val dir = cacheDirectory(files, privateFiles, name)
            assertEquals(File(privateFiles, "etebase-cache"), dir.parentFile)
            assertEquals(EtebaseLocalCache.sha256Hex(name), dir.name)
        }
        val login = "alex.test@example.org"
        assertEquals(File(files, login), cacheDirectory(files, privateFiles, login))
    }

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
