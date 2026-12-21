package io.silentsuite.sync

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import android.content.Context
import android.content.pm.PackageManager
import android.os.Bundle
import androidx.core.content.ContextCompat
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.WebAppActivity
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.ui.webapp.WebCalendarProfileState
import io.silentsuite.sync.ui.webapp.offer
import org.junit.Assert.assertNull
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The upgrade migrations across a real in-place reinstall (run-registry-process-boundary.sh). The
 * first step stores app version 2 and adds an account in a running app process. The script revokes
 * the calendar and contacts permissions and reinstalls the APK over the existing data. The second
 * step, in the first process after that, finds the app started and the version not advanced, since
 * the oldest migration needs those providers. The script grants the permissions again, and the third
 * step, in a fresh process, finds the migration done. Only the script runs these steps, in this
 * order; they are not part of the focused runtime ledger.
 *
 * Background refresh has its own pair around the same reinstall: a web-home row with an offline
 * copy in its profile's page storage and a stored calendar reminder schedule, then, after the
 * upgrade, both still there and a refresh run that leaves them as they were. This lane's APK has
 * no web bundle, and a start without one keeps the profile and drops its schedule, so the runner
 * hands the fixture bundle to the refresh steps and every app process between them before
 * Application.onCreate (SilentSuiteTestRunner), as a released build carries the real bundle. The
 * refresh seed runs before the old-version seed, whose migration a later start would finish. Its
 * code is in [UpgradeRefreshFixture]: this class also runs against an older APK on API 35, where
 * JUnit's scan of its methods must not meet a type that build lacks.
 */
class AppUpgradeProcessBoundaryRuntimeTest {

    private val context: Context get() = InstrumentationRegistry.getInstrumentation().targetContext

    @Test fun seedsAnOldAppVersionAndAnAccountBeforeTheUpgrade() {
        val manager = AccountManager.get(context)
        assertTrue("the upgrade account was added",
            manager.addAccountExplicitly(account(), null, Bundle().apply {
                putString(AccountSettings.KEY_SETTINGS_VERSION, AccountSettings.CURRENT_VERSION.toString())
            }))
        // Never synced: the steps observe only start-up.
        for (adapter in ContentResolver.getSyncAdapterTypes().filter { it.accountType == App.accountType })
            ContentResolver.setIsSyncable(account(), adapter.authority, 0)
        // Version 2 is below the provider-wide etag migration (< 7) and the hint migration (< 10).
        assertTrue(context.getSharedPreferences(APP_PREFS, Context.MODE_PRIVATE).edit()
            .putInt(VERSION_KEY, SEEDED_VERSION).commit())
        assertTrue(context.getSharedPreferences(HINT_PREFS, Context.MODE_PRIVATE).edit()
            .putBoolean(HINT, false).commit())
        assertEquals(SEEDED_VERSION, storedVersion())
        assertFalse(hintSeen())
    }

    @Test fun withoutCalendarAndContactsPermissionsTheAppStartsAndKeepsTheOldVersion() {
        assertFalse("fixture: the calendar permission is revoked", granted(Manifest.permission.READ_CALENDAR))
        assertTrue("fixture: the upgrade account exists", AccountManager.get(context).getAccountsByType(App.accountType).contains(account()))
        // Reaching this point means Application.onCreate returned in this process.
        assertEquals("FEATURE: the version isn't advanced past the unfinished migration", SEEDED_VERSION, storedVersion())
    }

    @Test fun afterTheGrantTheUpgradeMigrationCompletesInAFreshProcess() {
        try {
            assertTrue("fixture: the calendar permission is granted again", granted(Manifest.permission.READ_CALENDAR))
            assertEquals("FEATURE: the stored app version is this build's after the upgrade",
                BuildConfig.VERSION_CODE, storedVersion())
            assertTrue("FEATURE: the migration for versions below 10 ran", hintSeen())
        } finally {
            val manager = AccountManager.get(context)
            if (manager.getAccountsByType(App.accountType).contains(account()))
                assertTrue("the upgrade account was removed", manager.removeAccountExplicitly(account()))
        }
    }

    @Test fun priorBuildStoresPendingNativeNotes() {
        val account = Account(PRIOR_NOTES_ACCOUNT, App.accountType)
        seedNotesRow(account, PRIOR_NOTES_ROW)
        val store = PendingNotesStore.forIdentity(context, account.type, account.name, PRIOR_NOTES_ROW)
        assertTrue(store.saveLocal("prior-note", "prior-notebook", "r1", byteArrayOf(1, 2, 3), isCreate = false)
            is PendingNotesStore.SaveOutcome.Saved)
        assertTrue(store.unsynced().anything)
    }

    @Test fun existingNativeNotesKeepTheirPendingTextAndNativeCustodyAfterUpgrade() {
        val account = Account(PRIOR_NOTES_ACCOUNT, App.accountType)
        val manager = AccountManager.get(context)
        val store = PendingNotesStore.forIdentity(context, account.type, account.name, PRIOR_NOTES_ROW)
        try {
            assertTrue(account in manager.getAccountsByType(App.accountType))
            assertEquals(NotesEditor.NATIVE, AccountSettings.notesEditor(manager, account, PRIOR_NOTES_ROW))
            assertEquals(1, store.unsynced().count)
            assertTrue(store.startSend("prior-note") is PendingNotesStore.SendStart.Ready)
        } finally {
            store.discard("prior-note")
            assertTrue(manager.removeAccountExplicitly(account))
        }
    }

    @Test fun seedsAnIndependentWebNotesTesterProfileBeforeReinstall() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val account = Account(TESTER_NOTES_ACCOUNT, App.accountType)
        seedNotesRow(account, TESTER_NOTES_ROW)
        val row = ExactAccountIdentity(account.type, account.name, TESTER_NOTES_ROW)
        WebAppActivity.assetsOverride = instrumentation.context.assets
        try {
            instrumentation.runOnMainSync {
                if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    val calendar = WebCalendar.get()
                    assertTrue(calendar.enable(row))
                    val profile = checkNotNull(calendar.enabledProfile(row))
                    assertTrue(AccountSettings.writeNotesEditor(AccountManager.get(context), account, row.creationId,
                        profile.name, NotesEditor.WEB))
                } else assertEquals(WebCalendar.Availability.UNSUPPORTED_WEBVIEW, WebCalendar.get().availability(row))
            }
        } finally {
            WebAppActivity.assetsOverride = null
        }
    }

    @Test fun theTesterProfileKeepsWebNotesCustodyDuringAReinstallWithoutTheBundle() {
        val instrumentation = InstrumentationRegistry.getInstrumentation()
        val account = Account(TESTER_NOTES_ACCOUNT, App.accountType)
        val manager = AccountManager.get(context)
        val row = ExactAccountIdentity(account.type, account.name, TESTER_NOTES_ROW)
        try {
            instrumentation.runOnMainSync {
                val calendar = WebCalendar.get()
                assertNull(calendar.bundle())
                assertTrue(calendar.current(row))
                assertNull(calendar.enabledProfile(row))
                if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) {
                    val profile = checkNotNull(calendar.ownProfile(row))
                    assertEquals(WebCalendarProfileState.KEPT, profile.state)
                    assertTrue(calendar.notesLossWarning(profile))
                    assertTrue(AccountSettings.notesOwnsWebProfile(manager, account, row.creationId, profile.name))
                    assertTrue(calendar.deleteKept(profile.offer()))
                } else assertEquals(NotesEditor.NATIVE, AccountSettings.notesEditor(manager, account, row.creationId))
            }
        } finally {
            assertTrue(manager.removeAccountExplicitly(account))
        }
    }

    @Test fun seedsABackgroundRefreshRowWithAnOfflineCopyAndAReminderScheduleBeforeReinstall() =
        UpgradeRefreshFixture.seed(context) { account, row -> seedNotesRow(account, row) }

    @Test fun afterTheUpgradeTheOfflineCopyAndScheduleRemainAndBackgroundRefreshRunsWithoutLosingThem() =
        UpgradeRefreshFixture.check(context)

    private fun seedNotesRow(account: Account, creationId: String) {
        val manager = AccountManager.get(context)
        assertTrue(manager.addAccountExplicitly(account, null, null))
        for (adapter in ContentResolver.getSyncAdapterTypes().filter { it.accountType == account.type }) {
            ContentResolver.setSyncAutomatically(account, adapter.authority, false)
            ContentResolver.setIsSyncable(account, adapter.authority, 0)
        }
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_SETTINGS_VERSION,
            AccountSettings.CURRENT_VERSION.toString()))
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, creationId))
        assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_URI, "https://server.silentsuite.io/"))
    }

    private fun account() = Account(ACCOUNT_NAME, App.accountType)

    private fun granted(permission: String) =
        ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED

    private fun storedVersion() = context.getSharedPreferences(APP_PREFS, Context.MODE_PRIVATE).getInt(VERSION_KEY, 0)

    /** Read directly, as the app's hint store keeps it (prefs "hints"). */
    private fun hintSeen() = context.getSharedPreferences(HINT_PREFS, Context.MODE_PRIVATE).getBoolean(HINT, false)

    private companion object {
        const val APP_PREFS = "app"
        const val VERSION_KEY = "version"
        const val HINT_PREFS = "hints"
        const val HINT = "AddAccount"
        const val SEEDED_VERSION = 2
        const val ACCOUNT_NAME = "upgrade-boundary@example.invalid"
        const val PRIOR_NOTES_ACCOUNT = "native-notes-upgrade@example.invalid"
        const val PRIOR_NOTES_ROW = "prior-native-notes"
        const val TESTER_NOTES_ACCOUNT = "web-notes-tester-upgrade@example.invalid"
        const val TESTER_NOTES_ROW = "tester-web-notes"
    }
}
