package io.silentsuite.sync

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * An [HttpClient] holds a certificate-service binding until it is closed, so a caller must not
 * keep only its OkHttp client. These callers build Etebase clients on it; the binding is service
 * bound, so a runtime test is impractical here and the sources are checked instead.
 */
class HttpClientClosedContractTest {
    private val main = File("src/main/java/io/silentsuite/sync")
    private fun source(path: String) = File(main, path).readText()

    private val callers = listOf(
            "ui/setup/BaseConfigurationFinder.kt",
            "ui/ChangeEncryptionPasswordActivity.kt",
            "ui/AccountInfoViewModel.kt"
    )

    @Test
    fun syncClientsOutliveTheAdapterServiceUntilTheirUseBlockCloses() {
        assertTrue(source("syncadapter/SyncAdapterService.kt")
            .contains("AbstractThreadedSyncAdapter(context.applicationContext, false)"))
    }

    @Test
    fun noCallerDropsTheWrapper() {
        for (path in callers)
            assertFalse(path, Regex("""\.build\(\)\s*\.okHttpClient""").containsMatchIn(source(path)))
    }

    @Test
    fun shortLivedCallersCloseTheClientWhenTheirWorkEnds() {
        for (path in listOf("ui/setup/BaseConfigurationFinder.kt", "ui/ChangeEncryptionPasswordActivity.kt"))
            assertTrue(path, Regex("""HttpClient\.Builder\([^\n]*\)(\.setForeground\(true\))?\.build\(\)\.use \{ httpClient ->""")
                    .containsMatchIn(source(path)))

        val load = source("ui/AccountInfoViewModel.kt").substringAfter("private fun doLoad(): AccountInfo?")
                .substringBefore("private fun loadWith(")
        assertTrue(load.contains("HttpClient.Builder(context).build().also { httpClient = it }"))
        assertTrue(load.contains("} finally {\n            httpClient?.close()"))
    }

    @Test
    fun signInShowsTheCertificateQuestionWithoutNotifications() {
        // In the background the certificate service only posts a notification, and refuses when it may not.
        for (path in listOf("ui/setup/BaseConfigurationFinder.kt", "ui/setup/WebSessionAdmission.kt"))
            assertTrue(path, Regex("""HttpClient\.Builder\([^\n]*\)\.setForeground\(true\)\.build\(\)""")
                    .containsMatchIn(source(path)))
    }
}
