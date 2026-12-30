/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.os.Bundle
import android.os.SystemClock
import androidx.test.platform.app.InstrumentationRegistry
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.notes.edit.PendingNotesStore
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The saved sign-in of an earlier release across a real in-place update and a restart, with an unsent note
 * beside it. Only run-registry-process-boundary.sh runs these, in this order. The first step runs against the
 * older APK: no signature here may name a type that build lacks.
 */
class SavedSignInUpgradeTest {
    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val manager get() = AccountManager.get(context)
    private fun account() = Account("saved-sign-in-upgrade@example.invalid", "io.silentsuite.android")
    private fun saved(): String = InstrumentationRegistry.getInstrumentation().context.assets.open("web-session.json")
        .bufferedReader().use { JSONObject(it.readText()) }.getJSONObject("first").getString("saved")
    private fun raw(): String? = manager.getUserData(account(), "etebase_session")

    @Test fun thePriorBuildStoresASignInAndAnUnsentNote() {
        assertTrue(manager.addAccountExplicitly(account(), null, Bundle().apply {
            putString("version", "2")
            putString("uri", "https://server.silentsuite.io")
            putString("user_name", account().name)
            putString("post_login_creation_id", ROW)
            putString("post_login_setup_state_v1", "COMPLETE")
            putString("etebase_session", saved())
        }))
        for (adapter in ContentResolver.getSyncAdapterTypes()) if (adapter.accountType == account().type)
            ContentResolver.setIsSyncable(account(), adapter.authority, 0)
        val outcome = PendingNotesStore.forIdentity(context, account().type, account().name, ROW)
            .saveLocal("unsent", "notebook", "r1", byteArrayOf(1, 2, 3), isCreate = false)
        assertTrue(outcome is PendingNotesStore.SaveOutcome.Saved)
        assertEquals(saved(), raw())
    }

    @Test fun theUpdateSealsTheSignInWithoutAskingAgain() {
        val deadline = SystemClock.elapsedRealtime() + 30_000
        while (raw() == saved() && SystemClock.elapsedRealtime() < deadline) SystemClock.sleep(200)
        assertTrue("sealed by the app's own start", SavedSignIn.isSealed(raw()))
        assertEquals(saved(), AccountSettings(context, account()).etebaseSession)
        assertUnsentNote()
    }

    @Test fun aRestartOpensItAndALostKeyKeepsTheNoteUntilTheSameAccountSignsInAgain() {
        try {
            assertTrue(SavedSignIn.isSealed(raw()))
            assertEquals(saved(), AccountSettings(context, account()).etebaseSession)
            assertUnsentNote()
            loseSavedSignInKeys()
            assertTrue(runCatching { AccountSettings(context, account()).etebaseSession }
                .exceptionOrNull() is UnauthorizedException)
            assertUnsentNote()
            assertTrue(SavedSignIn.write(manager, account(), AccountSettings.KEY_ETEBASE_SESSION, saved()))
            assertEquals(saved(), AccountSettings(context, account()).etebaseSession)
            assertEquals(ROW, manager.getUserData(account(), "post_login_creation_id"))
            assertUnsentNote()
        } finally {
            PendingNotesStore.forIdentity(context, account().type, account().name, ROW).discard("unsent")
            assertTrue(manager.removeAccountExplicitly(account()))
            assertFalse(account() in manager.getAccountsByType(account().type))
        }
    }

    private fun assertUnsentNote() = assertEquals(1,
        PendingNotesStore.forIdentity(context, account().type, account().name, ROW).unsynced().count)

    private companion object {
        const val ROW = "saved-sign-in-prior-install"
    }
}
