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
    fun reportsOnlyUseNativePreviewsOnAndroidSettings() {
        val id = "1cbdac1d-b7c7-4665-89d7-6aa745cbcdb0"
        val read = WebSettingsProtocol.Operation.readReportPreview
        val args = mapOf("scope" to "scheduling", "preview" to "", "offset" to 0L)
        assertTrue(read.accepts(args))
        assertFalse(read.accepts(args + ("scope" to "logs")))
        assertFalse(read.accepts(args + ("offset" to 1L)))
        val report = WebSettingsProtocol.Operation.useReport
        val draft = mapOf("preview" to id, "action" to "send", "kind" to "problem", "summary" to "Example",
            "description" to "Details", "email" to "", "include" to false)
        assertTrue(report.accepts(draft))
        assertTrue(report.accepts(draft + ("includeSync" to true)))
        assertFalse(report.accepts(draft + ("includeSync" to true) + ("kind" to "feature")))
        assertFalse(report.accepts(draft + ("includeSync" to "{}")))
        assertTrue(report.accepts(draft + ("includeLog" to true)))
        assertFalse(report.accepts(draft + ("includeLog" to "text")))
        assertTrue(WebSettingsProtocol.Operation.sendLog.accepts(emptyMap()))
        assertFalse(WebSettingsProtocol.Operation.sendLog.accepts(mapOf("text" to "from the page")))
        assertFalse(report.accepts(draft + ("sync_context" to "{}")))
        assertTrue(report.accepts(mapOf("preview" to id, "action" to "clear")))
        assertFalse(report.accepts(draft + ("action" to "clear")))
        assertFalse(read.accepts(args + ("failure" to id)))
        val sync = args + ("scope" to "report") + ("failure" to id)
        assertTrue(read.accepts(sync))
        assertFalse(read.accepts(sync + ("owner" to "account")))
        assertFalse(read.accepts(sync + ("failure" to "calendar")))
        assertFalse(report.accepts(draft + ("diagnostics" to "{}")))
        assertFalse(report.accepts(draft + ("endpoint" to "other")))
        val debug = WebSettingsProtocol.Operation.useDebugInfo
        assertTrue(debug.accepts(mapOf("preview" to id, "action" to "share")))
        assertFalse(debug.accepts(mapOf("preview" to id, "action" to "send")))
        for (operation in listOf(read, report, debug)) {
            val request = WebSettingsProtocol.Request(id, operation, emptyMap())
            assertTrue(request.allowedOn("/settings/android/", true))
            assertFalse(request.allowedOn("/settings/", true))
            assertFalse(request.allowedOn("/calendar/", false))
        }
    }

    @Test
    fun contactsWriterChangesRefreshThePageHostingBirthdays() {
        assertTrue(WebSettingsChannel.refreshesBirthdays("/settings/android/"))
        assertFalse(WebSettingsChannel.refreshesBirthdays("/settings/experimental/"))
        assertFalse(WebSettingsChannel.refreshesBirthdays("/calendar/"))
    }
}
