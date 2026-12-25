package io.silentsuite.sync.ui.webapp

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Test

class ServiceWorkerClientContractTest {
    /**
     * Android keeps a profile's client for as long as the profile is loaded. A client written inside a
     * screen can refer to that screen and keep it, and its web page, in memory after it was closed.
     */
    @Test
    fun everyWebScreenUsesTheSharedClientThatRefersToNoScreen() {
        val clients = File("src/main/java").walkTopDown().filter { it.extension == "kt" }.flatMap { file ->
            Regex("""setServiceWorkerClient\(([^)\s]*)""").findAll(file.readText())
                .map { file.name to it.groupValues[1] }
        }.toSet()
        assertEquals(
            setOf("WebAppActivity.kt" to "BlockedServiceWorkers", "WebSignInActivity.kt" to "BlockedServiceWorkers"),
            clients,
        )
    }
}
