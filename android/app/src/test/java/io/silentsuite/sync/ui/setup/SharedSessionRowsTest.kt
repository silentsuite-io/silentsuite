/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import io.silentsuite.sync.ui.setup.SharedSessionRows.Evidence
import io.silentsuite.sync.ui.setup.SharedSessionRows.Profile
import io.silentsuite.sync.ui.setup.SharedSessionRows.ProfileAction
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SharedSessionRowsTest {
    private fun row(
        phase: PostLoginSetupState? = PostLoginSetupState.ACCOUNT_CREATED,
        choice: Boolean? = true,
        marker: String? = SharedSessionRows.MARKER,
        stored: String? = "creation-1",
    ) = Evidence(stored, "creation-1", phase, marker, choice)

    @Test
    fun everyValidPhaseWithAChoiceIsCommitted() {
        for (phase in SharedSessionRows.COMMITTED_PHASES) assertTrue(phase.name, SharedSessionRows.committed(row(phase)))
        assertEquals(PostLoginSetupState.values().toSet() - setOf(PostLoginSetupState.CREATING, PostLoginSetupState.RECOVERY_REQUIRED),
            SharedSessionRows.COMMITTED_PHASES)
    }

    @Test
    fun recoveryRequiredWithMarkerAndChoiceNeverCommitsRecoversAdoptsOrSyncs() {
        for (phase in listOf(PostLoginSetupState.RECOVERY_REQUIRED, PostLoginSetupState.decode("unknown", true),
                PostLoginSetupState.decode(null, true), PostLoginSetupState.CREATING, null)) {
            val e = row(phase)
            assertFalse(SharedSessionRows.committed(e))
            assertFalse(SharedSessionRows.allowsNativeSync(e))
            assertFalse(SharedSessionRows.allowsAdopt(e, profileBoundToRow = true, pageHasSession = false))
            for (profile in Profile.values()) assertEquals(ProfileAction.BLOCKED, SharedSessionRows.profileAction(e, profile))
        }
    }

    @Test
    fun deathBeforeMarkerChoiceOrCreationIdIsNotCommitted() {
        assertFalse(SharedSessionRows.committed(row(marker = null)))
        assertFalse(SharedSessionRows.committed(row(marker = "web-v2")))
        assertFalse(SharedSessionRows.committed(row(choice = null)))
        assertFalse(SharedSessionRows.committed(row(stored = null)))
        assertFalse(SharedSessionRows.committed(row(stored = "creation-0")))
    }

    @Test
    fun optOutKeepsTheCommittedRowAndNativeSyncButTouchesNoWebState() {
        val e = row(PostLoginSetupState.COMPLETE, choice = false)
        assertTrue(SharedSessionRows.committed(e))
        assertTrue(SharedSessionRows.allowsNativeSync(e))
        for (profile in Profile.values()) assertEquals(ProfileAction.NATIVE_ONLY, SharedSessionRows.profileAction(e, profile))
        assertFalse(SharedSessionRows.allowsAdopt(e, profileBoundToRow = true, pageHasSession = false))
    }

    @Test
    fun interruptedConsentRecoversOnlyTheExactRow() {
        val e = row(PostLoginSetupState.COMPLETE)
        assertEquals(ProfileAction.RECOVER, SharedSessionRows.profileAction(e, Profile.KEPT_EXACT_ROW))
        assertEquals(ProfileAction.REVIEW_KEPT, SharedSessionRows.profileAction(e, Profile.KEPT_OTHER))
        assertEquals(ProfileAction.ENABLE, SharedSessionRows.profileAction(e, Profile.NONE))
        assertEquals(ProfileAction.NOTHING, SharedSessionRows.profileAction(e, Profile.ENABLED))
    }

    @Test
    fun adoptOnlySeedsAnEmptyBoundProfile() {
        val e = row(PostLoginSetupState.COMPLETE)
        assertTrue(SharedSessionRows.allowsAdopt(e, profileBoundToRow = true, pageHasSession = false))
        assertFalse(SharedSessionRows.allowsAdopt(e, profileBoundToRow = true, pageHasSession = true))
        assertFalse(SharedSessionRows.allowsAdopt(e, profileBoundToRow = false, pageHasSession = false))
    }

    @Test
    fun nativeCredentialChangesAreGatedOnlyForSharedRows() {
        assertFalse(SharedSessionRows.allowsNativeCredentialChange(SharedSessionRows.MARKER))
        assertTrue(SharedSessionRows.allowsNativeCredentialChange(null))
    }

    @Test
    fun onlyA401ForTheCurrentTokenEndsTheSession() {
        assertTrue(SharedSessionRows.endsSession(401, "a", "a"))
        assertFalse(SharedSessionRows.endsSession(401, "old", "new"))
        assertFalse(SharedSessionRows.endsSession(401, null, "a"))
        assertFalse(SharedSessionRows.endsSession(403, "a", "a"))
    }

    @Test
    fun onlyAShared401ForTheTokenTheSyncUsedOpensTheSignOut() {
        assertTrue(SharedSessionRows.signOutAfterUnauthorized(SharedSessionRows.MARKER, "a", "a"))
        // A late answer after the row got another session, or a row without the marker, keeps the old route.
        assertFalse(SharedSessionRows.signOutAfterUnauthorized(SharedSessionRows.MARKER, "old", "new"))
        assertFalse(SharedSessionRows.signOutAfterUnauthorized(SharedSessionRows.MARKER, null, "a"))
        assertFalse(SharedSessionRows.signOutAfterUnauthorized(null, "a", "a"))
        assertFalse(SharedSessionRows.signOutAfterUnauthorized("other", "a", "a"))
    }
}
