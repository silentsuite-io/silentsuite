package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentResolver
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.notes.NotesNetworkPolicy
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.notes.edit.HeldReason
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.notes.writeNotesEditorForTesting
import io.silentsuite.sync.ui.notes.NotebookOverview
import io.silentsuite.sync.ui.notes.NotesLoad
import io.silentsuite.sync.ui.notes.NotesLoader
import io.silentsuite.sync.utils.AndroidCompat
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Notes runtime contracts below the screens: the per-account switch, web ownership, the loader over the real pending
 * store, and exact-generation plus sign-out protections for the in-app sync job. Every test is offline: the network
 * job is replaced by a seam.
 */
@RunWith(AndroidJUnit4::class)
class NotesRuntimeTest {
    private val generation = "notes-generation"

    @Test fun webOwnershipStopsNativeRunsAndPreservesNativeRecoveryText() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = Account("notes-owner-${System.nanoTime()}@example.invalid", App.accountType)
        check(manager.addAccountExplicitly(account, null, null))
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        check(AccountSettings.writeNotesEnabled(manager, account, true))
        val store = PendingNotesStore.forIdentity(context, account.type, account.name, generation)
        val runs = AtomicInteger()
        NotesSyncCoordinator.runnerOverride = { _, _, _, _ -> runs.incrementAndGet() }
        try {
            assertTrue(store.saveLocal("held", "nb", "r1", byteArrayOf(1), isCreate = true)
                is PendingNotesStore.SaveOutcome.Saved)
            assertEquals(PendingNotesStore.HoldOutcome.HELD, store.hold("held", HeldReason.READ_ONLY, now = 1))
            val shown = store.unsynced()
            assertTrue(writeNotesEditorForTesting(manager, account, generation, "$generation:web"))
            assertEquals(NotesSyncPolicy.Decision.DROPPED,
                NotesSyncCoordinator.request(context, account, generation, NotesSyncPolicy.Trigger.MANUAL))
            assertTrue(NotesSyncCoordinator.drainForTesting(10_000))
            assertEquals(0, runs.get())
            assertEquals(PendingNotesStore.SendStart.Refused(PendingNotesStore.Refusal.WRITER_UNAVAILABLE), store.startSend("held"))
            assertEquals(UnsyncedNotesDiscardPolicy.Result.WebOwned,
                UnsyncedNotesStores.discard(context, store.dir.name, account.name, shown, retry = false))
            assertEquals(UnsyncedNotesDiscardPolicy.Result.WebOwned,
                UnsyncedNotesStores.discard(context, store.dir.name, account.name, shown, retry = true))
            assertEquals(shown, store.unsynced())
            assertFalse(NativeSyncSettings.setNativeNotesEnabled(context, account, generation, false))
            assertTrue(AccountSettings.notesEnabled(manager, account))
            assertTrue(writeNotesEditorForTesting(manager, account, generation, "$generation:native"))
            assertEquals(UnsyncedNotesDiscardPolicy.Result.Done,
                UnsyncedNotesStores.discard(context, store.dir.name, account.name, shown, retry = false))
        } finally {
            NotesSyncCoordinator.cancelAccount(account.type, account.name)
            NotesSyncCoordinator.drainForTesting(10_000)
            NotesSyncCoordinator.runnerOverride = null
            runCatching { store.clearAll() }
            removeAccountAndWait(manager, account)
            ActiveAccountManager.clearActiveAccount(context)
        }
    }

    @Test fun notesToggleIsExactAccountScopedAndSyncsImmediately() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val first = Account("notes-first-${System.nanoTime()}@example.invalid", App.accountType)
        val second = Account("notes-second-${System.nanoTime()}@example.invalid", App.accountType)
        listOf(first, second).forEachIndexed { index, account ->
            check(manager.addAccountExplicitly(account, null, null))
            AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "notes-settings-$index"))
        }
        val effects = mutableListOf<Triple<Account, String, Boolean>>()
        NativeSyncSettings.notesToggleEffectOverride = { _, account, creationId, enabled -> effects += Triple(account, creationId, enabled) }
        val creationId = "notes-settings-1"
        val network = NotesNetworkPolicy.Settings(NotesNetworkPolicy.Allowed.ANY_NETWORK, NotesNetworkPolicy.Allowed.WIFI_ONLY)
        try {
            assertFalse(AccountSettings.notesEnabled(manager, second))
            assertEquals(NotesNetworkPolicy.Settings.DEFAULT, AccountSettings.notesNetworkSettings(manager, second))
            assertFalse("a stale route changes nothing",
                NativeSyncSettings.setNativeNotesEnabled(context, second, "another-generation", true))
            assertFalse(AccountSettings.notesEnabled(manager, second))

            assertTrue(NativeSyncSettings.setNativeNotesEnabled(context, second, creationId, true))
            assertTrue("the same choice again has no further effect",
                NativeSyncSettings.setNativeNotesEnabled(context, second, creationId, true))
            assertTrue(AccountSettings.notesEnabled(manager, second))
            assertFalse("the sibling account keeps its own opt-in", AccountSettings.notesEnabled(manager, first))
            assertEquals(listOf(Triple(second, creationId, true)), effects)

            check(AccountSettings.writeNotesAutomaticNetwork(manager, second, NotesNetworkPolicy.Allowed.ANY_NETWORK))
            check(AccountSettings.writeNotesSyncNowNetwork(manager, second, NotesNetworkPolicy.Allowed.WIFI_ONLY))
            assertEquals(network, AccountSettings.notesNetworkSettings(manager, second))
            assertEquals("the sibling account keeps its own network settings",
                NotesNetworkPolicy.Settings.DEFAULT, AccountSettings.notesNetworkSettings(manager, first))

            assertTrue(NativeSyncSettings.setNativeNotesEnabled(context, second, creationId, false))
            assertFalse(AccountSettings.notesEnabled(manager, second))
            assertEquals(listOf(Triple(second, creationId, true), Triple(second, creationId, false)), effects)
            assertEquals("turning Notes off keeps the network choices", network, AccountSettings.notesNetworkSettings(manager, second))
            assertFalse(NotesSyncCoordinator.isPending(ExactAccountIdentity(second.type, second.name, creationId)))
        } finally {
            NativeSyncSettings.notesToggleEffectOverride = null
            removeAccountAndWait(manager, first)
            removeAccountAndWait(manager, second)
            ActiveAccountManager.clearActiveAccount(context)
        }
    }

    @Test fun loaderReadsLocalChangesFirstAndKeepsThemWhenTheCacheCannotBeRead() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = Account("notes-pending-${System.nanoTime()}@example.invalid", App.accountType)
        check(manager.addAccountExplicitly(account, null, null))
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        check(AccountSettings.writeNotesEnabled(manager, account, true))
        // No Etebase session is stored, so everything after the pending store read fails, the way a
        // damaged session or cache would. The real loader runs against the real store for this exact
        // account generation, written through the device's own rename and directory sync.
        val store = PendingNotesStore.forIdentity(context, account.type, account.name, generation)
        assertTrue("outside backup and device transfer",
            store.dir.canonicalPath.startsWith(context.noBackupFilesDir.canonicalPath + java.io.File.separator))
        store.saveLocal("waiting", "nb", "r1", byteArrayOf(1), isCreate = true)
        store.saveLocal("held", "nb", "r1", byteArrayOf(2), isCreate = true)
        store.saveLocal("held", "nb", "r2", byteArrayOf(3), isCreate = true)
        check(store.hold("held", HeldReason.READ_ONLY, now = 1) == PendingNotesStore.HoldOutcome.HELD)
        assertFalse("no uncommitted write is left behind", store.dir.listFiles()!!.any { it.name.endsWith(".new") })
        try {
            // The notebook list still leads to the local changes: both count as unsynced text.
            assertEquals(NotesLoad.Loaded(NotebookOverview(emptyList(), unsyncedText = 2, failed = true)),
                NotesLoader.notebooks(context, account, generation))
            // One notebook's notes need the cache, so that screen reports the failure.
            assertEquals(NotesLoad.Failed, NotesLoader.notebook(context, account, generation, "nb"))
        } finally {
            runCatching { store.clearAll() }
            removeAccountAndWait(manager, account)
            ActiveAccountManager.clearActiveAccount(context)
        }
    }

    /**
     * A whole-store discard that finishes while a load reads the cache makes the load read the local changes again,
     * also when the cache cannot be read: the list then counts nothing, not the text that was just discarded.
     */
    @Test fun aWholeStoreDiscardDuringALoadIsReadAgainWhenTheCacheCannotBeRead() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = Account("notes-midload-${System.nanoTime()}@example.invalid", App.accountType)
        check(manager.addAccountExplicitly(account, null, null))
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        check(AccountSettings.writeNotesEnabled(manager, account, true))
        // No Etebase session is stored, so everything after the pending store read fails.
        val store = PendingNotesStore.forIdentity(context, account.type, account.name, generation)
        store.saveLocal("waiting", "nb", "r1", byteArrayOf(1), isCreate = true)
        store.saveLocal("held", "nb", "r1", byteArrayOf(2), isCreate = true)
        check(store.hold("held", HeldReason.READ_ONLY, now = 1) == PendingNotesStore.HoldOutcome.HELD)
        var reads = 0
        io.silentsuite.sync.ui.notes.afterLocalChangesReadForTesting = {
            if (reads++ == 0) assertEquals(PendingNotesStore.DiscardOutcome.Done, store.discardStore(store.unsynced()))
        }
        try {
            assertEquals(NotesLoad.Loaded(NotebookOverview(emptyList(), unsyncedText = 0, failed = true)),
                NotesLoader.notebooks(context, account, generation))
            assertEquals("the load read the store again, once", 2, reads)
            assertTrue(store.clearedInFull())
        } finally {
            io.silentsuite.sync.ui.notes.afterLocalChangesReadForTesting = null
            runCatching { store.clearAll() }
            removeAccountAndWait(manager, account)
            ActiveAccountManager.clearActiveAccount(context)
        }
    }

    @Test fun aStaleGenerationGetsNoRunAndSignOutCancelsTheRunningSync() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = Account("notes-stale-${System.nanoTime()}@example.invalid", App.accountType)
        check(manager.addAccountExplicitly(account, null, null))
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        check(AccountSettings.writeNotesEnabled(manager, account, true))
        val started = CountDownLatch(2)
        val interrupted = CountDownLatch(1)
        val firstRunManual = AtomicReference<Boolean?>(null)
        val firstRunUnwound = AtomicBoolean(false)
        val followUpStartedAfterTheFirstUnwound = AtomicReference<Boolean?>(null)
        NotesSyncCoordinator.runnerOverride = { _, _, _, request ->
            val first = started.count == 2L
            if (!first) followUpStartedAfterTheFirstUnwound.set(firstRunUnwound.get())
            started.countDown()
            if (first) {
                firstRunManual.set(request.manual)
                try {
                    Thread.sleep(30_000)
                } catch (_: InterruptedException) {
                    interrupted.countDown()
                    // A real run unwinds through non-interruptible native calls; keep this task alive
                    // so a request that arrives right after cancellation queues behind it.
                    val until = android.os.SystemClock.uptimeMillis() + 500
                    while (android.os.SystemClock.uptimeMillis() < until) Thread.yield()
                    firstRunUnwound.set(true)
                }
            }
        }
        val identity = ExactAccountIdentity(account.type, account.name, generation)
        try {
            // Only the exact generation gets a run.
            assertEquals(NotesSyncPolicy.Decision.DROPPED,
                NotesSyncCoordinator.request(context, account, "stale-generation", NotesSyncPolicy.Trigger.SCREEN))
            assertFalse(NotesSyncCoordinator.isPending(identity) || NotesSyncCoordinator.isActive(identity))

            NotesSyncCoordinator.request(context, account, generation, NotesSyncPolicy.Trigger.SCREEN_OPEN)
            waitUntil("the Notes job starts") { started.count == 1L }
            waitUntil("run request recorded") { firstRunManual.get() != null }
            assertEquals("not a run the user started", false, firstRunManual.get())
            assertFalse("the job must still be sleeping before cancellation", interrupted.await(200, TimeUnit.MILLISECONDS))
            assertTrue("job active after start: ${NotesSyncCoordinator.snapshotForTesting(identity)}",
                NotesSyncCoordinator.isActive(identity))

            // Sign-out cancels at the account-name boundary and interrupts the running job.
            NotesSyncCoordinator.cancelAccount(account.type, account.name)
            assertTrue("cancellation interrupts the job", interrupted.await(10, TimeUnit.SECONDS))
            assertFalse(NotesSyncCoordinator.isActive(identity) || NotesSyncCoordinator.isPending(identity))

            // A request that lands while the cancelled run is still unwinding must not be lost:
            // the settled slot belongs to the new request, not to the run that was cancelled.
            assertEquals(NotesSyncPolicy.Decision.START,
                NotesSyncCoordinator.request(context, account, generation, NotesSyncPolicy.Trigger.SCREEN))
            assertTrue("the follow-up request runs after the cancelled task unwinds: " +
                NotesSyncCoordinator.snapshotForTesting(identity), started.await(10, TimeUnit.SECONDS))
            assertEquals("the follow-up started only once the cancelled run had unwound",
                true, followUpStartedAfterTheFirstUnwound.get())
            waitUntil("follow-up run settles") { !NotesSyncCoordinator.isActive(identity) && !NotesSyncCoordinator.isPending(identity) }

            // A same-name replacement does not run for the old generation.
            removeAccountAndWait(manager, account)
            check(manager.addAccountExplicitly(account, null, null))
            AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "replacement-generation"))
            check(AccountSettings.writeNotesEnabled(manager, account, true))
            assertEquals(NotesSyncPolicy.Decision.DROPPED,
                NotesSyncCoordinator.request(context, account, generation, NotesSyncPolicy.Trigger.SCREEN))
            assertFalse(NotesSyncCoordinator.isPending(identity) || NotesSyncCoordinator.isActive(identity))
        } finally {
            NotesSyncCoordinator.runnerOverride = null
            NotesSyncCoordinator.cancelAccount(account.type, account.name)
            removeAccountAndWait(manager, account)
            ActiveAccountManager.clearActiveAccount(context)
        }
    }

    private fun removeAccountAndWait(manager: AccountManager, account: Account) {
        val previousMasterSync = ContentResolver.getMasterSyncAutomatically()
        ContentResolver.setMasterSyncAutomatically(false)
        try {
            if (account !in manager.getAccountsByType(account.type)) return
            val removed = CountDownLatch(1)
            var confirmed = false
            AndroidCompat.removeAccount(manager, account) {
                confirmed = it
                removed.countDown()
            }
            assertTrue("account removal callback timed out", removed.await(10, TimeUnit.SECONDS))
            assertTrue("account removal was not confirmed", confirmed)
            assertFalse("account row remained after confirmed removal", account in manager.getAccountsByType(account.type))
        } finally {
            ContentResolver.setMasterSyncAutomatically(previousMasterSync)
        }
    }

    private fun waitUntil(description: String, timeoutMillis: Long = 10_000, predicate: () -> Boolean) {
        val deadline = android.os.SystemClock.uptimeMillis() + timeoutMillis
        while (android.os.SystemClock.uptimeMillis() < deadline) {
            if (predicate()) return
            android.os.SystemClock.sleep(50)
        }
        throw AssertionError("Timed out waiting for $description")
    }
}
