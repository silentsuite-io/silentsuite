/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebSettingsChannelTest {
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
