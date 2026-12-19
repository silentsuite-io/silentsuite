/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.DepartingSession
import io.silentsuite.sync.ui.ExactAccountIdentity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * An interrupted device sign-out, across real app processes: run-registry-process-boundary.sh calls each method
 * in its own `am instrument` process after the app process is terminated, so each reader sees only what the
 * writer made durable, and the real Application start (DeviceSignOut.finishIfRowGone) runs in between.
 */
@RunWith(AndroidJUnit4::class)
class DeviceSignOutProcessBoundaryRuntimeTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager = AccountManager.get(context)
    private val name = "device-signout-boundary@example.invalid"
    private fun row(generation: String) = ExactAccountIdentity(App.accountType, name, generation)
    private fun marker(generation: String, notesClearing: Boolean = false) =
        DeviceSignOut.Marker(row(generation), "webapp-v2-boundary-$generation", 7, notesClearing)

    private fun addRow(generation: String, session: String? = null) {
        val account = Account(name, App.accountType)
        assertTrue(manager.addAccountExplicitly(account, null, null))
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        manager.setUserData(account, AccountSettings.KEY_URI, "https://example.invalid/")
        if (session != null) manager.setUserData(account, AccountSettings.KEY_ETEBASE_SESSION, session)
    }

    private fun rowPresent(generation: String) = manager.getAccountsByType(App.accountType).any {
        it.name == name && manager.getUserData(it, AccountSettings.KEY_CREATION_ID) == generation
    }

    private fun removeRowsQuietly() {
        for (account in manager.getAccountsByType(App.accountType).filter { it.name == name })
            manager.removeAccountExplicitly(account)
    }

    private fun waitUntil(what: String, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + 15_000
        while (SystemClock.uptimeMillis() < deadline && !predicate()) SystemClock.sleep(50)
        assertTrue("timed out: $what", predicate())
    }

    @Test fun killAfterMarkerBeforeRemoval() {
        removeRowsQuietly()
        addRow("g1")
        assertTrue(DeviceSignOut.writeMarker(context, marker("g1")))
    }

    @Test fun nextStartAsksAgainWithUnknownWebPartAndRemovesNothingWithoutATap() {
        // The row is still there, so the start removed nothing; the question is asked again, with the page's
        // part unknown (the review lived only in the earlier process).
        assertTrue(rowPresent("g1"))
        assertEquals(marker("g1"), DeviceSignOut.readMarker(context))
        assertNull(DeviceSignOut.review(row("g1")))
        DeviceSignOut.deleteMarker(context, row("g1"))
        removeRowsQuietly()
    }

    @Test fun killAfterRemovalBeforeProfileWipe() {
        removeRowsQuietly()
        addRow("g1")
        assertTrue(DeviceSignOut.writeMarker(context, marker("g1")))
        assertTrue(manager.removeAccountExplicitly(Account(name, App.accountType)))
    }

    @Test fun nextStartFinishesCleanupOnlyForTheExactGeneration() {
        waitUntil("the start to finish the cleanup") { DeviceSignOut.readMarker(context) == null }
        assertFalse(rowPresent("g1"))
        // Set up the next step: the marker of an old generation while a same-name row of another one exists.
        addRow("g2")
        assertTrue(DeviceSignOut.writeMarker(context, marker("g1")))
    }

    @Test fun sameNameReplacementAfterKillIsNeverTouched() {
        waitUntil("the old generation's marker to go") { DeviceSignOut.readMarker(context) == null }
        assertTrue(rowPresent("g2"))
        removeRowsQuietly()
    }

    @Test fun authenticatorAllowanceInOneProcessNeverRevokesFromAnother() {
        removeRowsQuietly()
        addRow("g3", session = "boundary-session")
        // An allowance is held in memory only; this process ends before any removal.
        DepartingSession.allowedRemoval(context, Account(name, App.accountType))
    }

    @Test fun killAfterNotesClearBeforeRemoval() {
        // The allowance of the previous process is gone: removing the row now starts no revocation.
        assertTrue(manager.removeAccountExplicitly(Account(name, App.accountType)))
        DepartingSession.settleObserved(manager)
        assertNull(DepartingSession.awaitOutcome(row("g3")))
        addRow("g4")
        assertTrue(DeviceSignOut.writeMarker(context, marker("g4", notesClearing = true)))
    }

    @Test fun nextStartShowsClearedNotesNoticeAndAsksAgain() {
        assertTrue(rowPresent("g4"))
        // The marker says the Notes clear may have run, so the question says Notes may be gone.
        assertEquals(true, DeviceSignOut.readMarker(context)?.notesClearing)
        DeviceSignOut.deleteMarker(context, row("g4"))
        removeRowsQuietly()
    }

    @Test fun killAfterProfileDeleteBeforeCleanup() {
        removeRowsQuietly()
        addRow("g5")
        assertTrue(DeviceSignOut.writeMarker(context, marker("g5")))
        assertTrue(manager.removeAccountExplicitly(Account(name, App.accountType)))
    }

    @Test fun nextStartFinishesCleanupWithoutWipingAgain() {
        waitUntil("the start to finish the cleanup") { DeviceSignOut.readMarker(context) == null }
        // No ledger record of the marker's profile is left to wipe or reassign.
        assertTrue(WebCalendar.get().records()!!.none { it.name == marker("g5").profile })
    }

    @Test fun laterColdStartSeesProfileGoneAndDropsTheRecord() {
        assertNull(DeviceSignOut.readMarker(context))
        assertTrue(WebCalendar.get().records()!!.none { it.name == marker("g5").profile })
        assertFalse(rowPresent("g5"))
    }
}
