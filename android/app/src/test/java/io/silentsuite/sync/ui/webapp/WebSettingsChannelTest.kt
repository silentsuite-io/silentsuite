/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebSettingsChannelTest {
    @Test
    fun contactsWriterChangesRefreshThePageHostingBirthdays() {
        assertTrue(WebSettingsChannel.refreshesBirthdays("/settings/android/"))
        assertFalse(WebSettingsChannel.refreshesBirthdays("/settings/experimental/"))
        assertFalse(WebSettingsChannel.refreshesBirthdays("/calendar/"))
    }
}
