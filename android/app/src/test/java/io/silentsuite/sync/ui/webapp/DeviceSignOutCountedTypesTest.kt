/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Mode
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import org.junit.Assert.assertEquals
import org.junit.Test

/** The sign-out review counts unsynced changes only where Android can hold a copy. */
class DeviceSignOutCountedTypesTest {
    private fun effective(mode: Mode, waiting: Boolean = false, webFromSetup: Boolean = false) =
        SystemSyncPolicy.Effective(mode, providerAvailable = true, permissionGranted = false, manual = false,
            automatic = false, waiting = waiting, webFromSetup = webFromSetup)

    private fun snapshot(tasks: SystemSyncPolicy.Effective, readable: Boolean = true) = SystemSyncPolicy.Snapshot(
        mapOf(Type.CALENDAR to effective(Mode.ANDROID_ONLY), Type.CONTACTS to effective(Mode.BOTH), Type.TASKS to tasks),
        interval = 3600, readable = readable)

    @Test fun tasksWebOnlySinceSetupAreNotCountedSoAnUnreadableTaskAppCannotHideTheOtherCounts() {
        assertEquals(setOf(Type.CALENDAR, Type.CONTACTS),
            DeviceSignOut.countedTypes(snapshot(effective(Mode.WEB_ONLY, webFromSetup = true))))
    }

    @Test fun aTypeSwitchedToWebOnlyAfterSyncingIsStillCountedOnceThePauseSettled() {
        assertEquals(Type.values().toSet(), DeviceSignOut.countedTypes(snapshot(effective(Mode.WEB_ONLY))))
    }

    @Test fun aWebOnlyTypeStillPausingIsCounted() {
        assertEquals(Type.values().toSet(), DeviceSignOut.countedTypes(snapshot(effective(Mode.WEB_ONLY, waiting = true))))
    }

    @Test fun androidTasksAreCounted() {
        assertEquals(Type.values().toSet(), DeviceSignOut.countedTypes(snapshot(effective(Mode.BOTH))))
    }

    @Test fun unknownModesCountEveryType() {
        assertEquals(Type.values().toSet(), DeviceSignOut.countedTypes(null))
        assertEquals(Type.values().toSet(), DeviceSignOut.countedTypes(snapshot(effective(Mode.WEB_ONLY, webFromSetup = true), readable = false)))
    }
}
