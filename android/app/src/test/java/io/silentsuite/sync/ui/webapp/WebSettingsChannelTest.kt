/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebSettingsChannelTest {
    @Test fun collectionImportAcceptsOnlyAFileOrOneDeviceSourceAndNoRawUri() {
        val review = WebSettingsProtocol.Operation.importCollection
        val args = mapOf("type" to "tasks", "uid" to "work", "offset" to 0L, "id" to "", "file" to true)
        assertTrue(review.accepts(args))
        assertFalse(review.accepts(args + ("file" to false)))
        assertFalse(review.accepts(args + ("uri" to "content://other")))
        assertFalse(review.accepts(args + ("uid" to "../other")))
        val id = "1cbdac1d-b7c7-4665-89d7-6aa745cbcdb0"
        val device = args + mapOf("type" to "contacts", "id" to id, "file" to false, "offset" to 6L)
        assertTrue(review.accepts(device))
        assertFalse(review.accepts(device + ("offset" to 1L)))
        val start = WebSettingsProtocol.Operation.startGuide
        val pick = mapOf("type" to "tasks", "uid" to "work", "target" to 0L, "id" to id, "sources" to "file")
        assertTrue(start.accepts(pick))
        assertFalse(start.accepts(pick + ("sources" to "0")))
        assertTrue(start.accepts(pick + mapOf("type" to "calendar", "sources" to "6")))
        assertFalse(start.accepts(pick + mapOf("type" to "contacts", "sources" to "0,1")))
    }

    @Test
    fun storageRequiresTheExactHomeFragment() {
        val page = "https://example.org/settings/android/"
        assertTrue(WebSettingsChannel.storageRoute(page + "#android-home"))
        for (suffix in listOf("", "#transfers", "?x#android-home", "#android-home/", "#android%2Dhome"))
            assertFalse(WebSettingsChannel.storageRoute(page + suffix))
    }

    @Test
    fun guideRequiresTransferFragmentAndBoundedSelections() {
        val page = "https://example.org/settings/android/"
        assertTrue(WebSettingsChannel.guideRoute(page + "#transfers"))
        for (suffix in listOf("", "#system-sync", "?x#transfers", "#transfers/"))
            assertFalse(WebSettingsChannel.guideRoute(page + suffix))
        val id = "1cbdac1d-b7c7-4665-89d7-6aa745cbcdb0"
        val start = WebSettingsProtocol.Operation.startGuide
        val args = mapOf("type" to "calendar", "id" to id, "target" to 0L, "sources" to "0,1")
        assertTrue(start.accepts(args))
        assertFalse(start.accepts(args + ("type" to "tasks")))
        assertFalse(start.accepts(args + ("uid" to "raw")))
        for (value in listOf("1,1", "512", "-1", "01", "0,", ""))
            assertFalse(start.accepts(args + ("sources" to value)))
    }

    @Test
    fun contactsWriterChangesRefreshThePageHostingBirthdays() {
        assertTrue(WebSettingsChannel.refreshesBirthdays("/settings/android/"))
        assertFalse(WebSettingsChannel.refreshesBirthdays("/settings/experimental/"))
        assertFalse(WebSettingsChannel.refreshesBirthdays("/calendar/"))
    }
}
