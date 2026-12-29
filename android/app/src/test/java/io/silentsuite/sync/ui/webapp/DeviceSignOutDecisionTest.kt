/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.ExactAccountIdentity
import org.junit.Assert.assertEquals
import org.junit.Test

/** D5: what happens to the departed row's web profile, from a verified ledger read only. */
class DeviceSignOutDecisionTest {
    private val row = ExactAccountIdentity("io.silentsuite", "a@example.com", "gen-1")
    private val marker = DeviceSignOut.Marker(row, "webapp-v2-x", 3)
    private fun record(state: WebCalendarProfileState, owner: ExactAccountIdentity? = row, kept: Long = 1) =
        WebCalendarProfile("webapp-v2-x", owner, 3, state, kept)

    @Test fun keptOfTheExactOwnerIsDeletedWithItsCurrentOffer() =
        assertEquals(DeviceSignOut.ProfileStep.DELETE_KEPT, DeviceSignOut.decide(listOf(record(WebCalendarProfileState.KEPT, kept = 7)), marker))

    @Test fun alreadyDeletedOrGoneIsDone() {
        assertEquals(DeviceSignOut.ProfileStep.DONE, DeviceSignOut.decide(listOf(record(WebCalendarProfileState.DELETE)), marker))
        assertEquals(DeviceSignOut.ProfileStep.DONE, DeviceSignOut.decide(emptyList(), marker))
    }

    @Test fun aRowWithoutAProfileDeletesNoneFoundLater() {
        val none = DeviceSignOut.Marker(row, DeviceSignOut.NO_PROFILE, 0)
        for (state in WebCalendarProfileState.entries)
            assertEquals(DeviceSignOut.ProfileStep.DONE, DeviceSignOut.decide(listOf(record(state)), none))
        assertEquals(DeviceSignOut.ProfileStep.RETRY, DeviceSignOut.decide(null, none))
    }

    @Test fun stillActiveForTheExactOwnerKeepsTheMarker() {
        assertEquals(DeviceSignOut.ProfileStep.RETRY, DeviceSignOut.decide(listOf(record(WebCalendarProfileState.ACTIVE)), marker))
        assertEquals(DeviceSignOut.ProfileStep.RETRY, DeviceSignOut.decide(listOf(record(WebCalendarProfileState.ASKING_ACTIVE)), marker))
    }

    @Test fun reboundOrOtherOwnersAreNeverTouched() {
        val other = row.copy(creationId = "gen-2")
        for (state in WebCalendarProfileState.entries)
            assertEquals(DeviceSignOut.ProfileStep.LEAVE, DeviceSignOut.decide(listOf(record(state, other)), marker))
        assertEquals(DeviceSignOut.ProfileStep.LEAVE, DeviceSignOut.decide(listOf(record(WebCalendarProfileState.ASKING_KEPT)), marker))
    }

    @Test fun unreadableLedgerRetries() = assertEquals(DeviceSignOut.ProfileStep.RETRY, DeviceSignOut.decide(null, marker))
}
