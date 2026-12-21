/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.setup

import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Test

/** A setup interrupted before its profile was enabled must be able to repair the exact shared row. */
class WebHomeSetupRepairContractTest {
    private val source = File("src/main/java/io/silentsuite/sync/ui/setup/WebHomeSetupChoice.kt").readText()

    @Test fun readyRepairsTheExactRowBeforeAskingWhetherSetupCanOpen() {
        val ready = source.substringAfter("fun ready(").substringBefore("private fun restore()")
        assertTrue(ready.indexOf("repair(row)") in 0 until ready.indexOf("WebHome.canOpenSetup(row)"))
    }

    @Test fun retryRepairsBeforeTryingAgain() {
        val retry = source.substringAfter("setPositiveButton(R.string.dashboard_retry_sync)")
        assertTrue(retry.indexOf("repair(row)") in 0 until retry.indexOf("WebHome.canOpenSetup(row)"))
    }

    @Test fun repairGoesThroughTheSharedRowRules() {
        assertTrue(source.contains("WebCalendar.get().repairShared(row)"))
    }
}
