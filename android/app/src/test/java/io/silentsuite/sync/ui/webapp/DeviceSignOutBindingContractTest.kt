/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The device sign-out marker is written only while the reviewed profile is still bound to the row. */
class DeviceSignOutBindingContractTest {
    private val seams = File("src/main/java/io/silentsuite/sync/ui/webapp/DeviceSignOut.kt").readText()
        .substringAfter("class Seams(")

    @Test fun writeMarkerRevalidatesTheReviewedProfileAndGeneration() {
        val write = seams.substringAfter("override fun writeMarker(").substringBefore("override fun markNotesClearing(")
        assertTrue(write.indexOf("stillBound()") in 0 until write.indexOf("DeviceSignOut.writeMarker("))
        // The ledger, not the enabled profile: an unreadable ledger (null) refuses through the failed !!.
        assertTrue(write.contains("WebCalendar.get().records() }!!.filter { it.owner == row && it.live }"))
        assertTrue(write.contains(".all { it.name == profile && it.generation == generation }"))
        assertFalse(write.contains("enabledProfile("))
        assertFalse(write.contains("?: true"))
        assertTrue(write.contains(".getOrDefault(false)"))
    }

    @Test fun anUnreadableLedgerIsNeverARowWithoutWebData() {
        val target = File("src/main/java/io/silentsuite/sync/ui/webapp/DeviceSignOut.kt").readText()
            .substringAfter("fun target(").substringBefore("fun ready(")
        assertTrue(target.contains("calendar.records()?.filter { it.owner == row && it.live } ?: return null"))
        assertTrue(target.indexOf("?: return null") in 0 until target.indexOf("NO_PROFILE"))
        val activity = File("src/main/java/io/silentsuite/sync/ui/webapp/DeviceSignOutActivity.kt").readText()
        assertTrue(activity.contains("DeviceSignOut.NO_PROFILE -> 0L"))
        assertTrue(activity.contains("val unknown = keys == null || web == null || notes.unreadable"))
    }
}
