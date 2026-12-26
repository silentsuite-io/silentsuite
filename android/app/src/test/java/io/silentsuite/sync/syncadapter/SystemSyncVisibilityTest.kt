/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Mode
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SystemSyncVisibilityTest {
    private fun snapshot(mode: Mode, taskApp: Boolean, permitted: Boolean) =
        SystemSyncPolicy.Snapshot(Type.values().associateWith {
            SystemSyncPolicy.Effective(mode, providerAvailable = taskApp, permissionGranted = permitted,
                manual = permitted, automatic = permitted, waiting = false)
        }, interval = 3600, readable = true)

    private fun shown(mode: Mode, taskApp: Boolean, permitted: Boolean): Set<Type> =
        Type.values().filterTo(mutableSetOf(), snapshot(mode, taskApp, permitted)::visible)

    @Test fun tasksStayInSilentSuiteUntilAPermittedTaskAppCanShowThem() {
        assertEquals(setOf(Type.TASKS), shown(Mode.ANDROID_ONLY, taskApp = false, permitted = false))
        assertEquals(setOf(Type.TASKS), shown(Mode.ANDROID_ONLY, taskApp = true, permitted = false))
        assertEquals(emptySet<Type>(), shown(Mode.ANDROID_ONLY, taskApp = true, permitted = true))
    }

    @Test fun onlyAMissingTaskAppMakesAndroidSyncIrrelevant() {
        for (mode in listOf(Mode.ANDROID_ONLY, Mode.BOTH)) {
            assertTrue(snapshot(mode, taskApp = false, permitted = false).onlyInApp(Type.TASKS))
            // A task app without permission still needs attention, and so does every other type.
            assertFalse(snapshot(mode, taskApp = true, permitted = false).onlyInApp(Type.TASKS))
            assertFalse(snapshot(mode, taskApp = false, permitted = false).onlyInApp(Type.CALENDAR))
        }
        assertTrue(snapshot(Mode.WEB_ONLY, taskApp = true, permitted = true).onlyInApp(Type.CALENDAR))
    }

    @Test fun aModeThatIncludesSilentSuiteAlwaysShowsEveryType() {
        for (mode in listOf(Mode.BOTH, Mode.WEB_ONLY))
            assertEquals(Type.values().toSet(), shown(mode, taskApp = true, permitted = true))
    }

    @Test fun setupKeepsTasksInSilentSuiteOnAPhoneWithoutATaskApp() {
        val recommended = Type.values().associateWith { Mode.ANDROID_ONLY }
        assertEquals(recommended + (Type.TASKS to Mode.WEB_ONLY), SystemSyncPolicy.setupModes(recommended, taskApp = false))
        assertEquals(recommended, SystemSyncPolicy.setupModes(recommended, taskApp = true))
        val own = recommended + (Type.CALENDAR to Mode.WEB_ONLY)
        assertEquals(own + (Type.TASKS to Mode.WEB_ONLY), SystemSyncPolicy.setupModes(own, taskApp = false))
        assertEquals(own, SystemSyncPolicy.setupModes(own, taskApp = true))
    }
}
