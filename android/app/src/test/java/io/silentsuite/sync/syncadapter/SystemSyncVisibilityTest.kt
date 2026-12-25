/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Mode
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import org.junit.Assert.assertEquals
import org.junit.Test

class SystemSyncVisibilityTest {
    private fun shown(mode: Mode, taskApp: Boolean, permitted: Boolean): Set<Type> {
        val snapshot = SystemSyncPolicy.Snapshot(Type.values().associateWith {
            SystemSyncPolicy.Effective(mode, providerAvailable = taskApp, permissionGranted = permitted,
                manual = permitted, automatic = permitted, waiting = false)
        }, interval = 3600, readable = true)
        return Type.values().filterTo(mutableSetOf(), snapshot::visible)
    }

    @Test fun tasksStayInSilentSuiteUntilAPermittedTaskAppCanShowThem() {
        assertEquals(setOf(Type.TASKS), shown(Mode.ANDROID_ONLY, taskApp = false, permitted = false))
        assertEquals(setOf(Type.TASKS), shown(Mode.ANDROID_ONLY, taskApp = true, permitted = false))
        assertEquals(emptySet<Type>(), shown(Mode.ANDROID_ONLY, taskApp = true, permitted = true))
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
