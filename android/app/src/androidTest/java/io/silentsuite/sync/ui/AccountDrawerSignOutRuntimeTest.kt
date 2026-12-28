package io.silentsuite.sync.ui

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.app.job.JobScheduler
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.syncadapter.AccountAuthenticatorService
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.webapp.BackgroundRefresh
import io.silentsuite.sync.utils.AndroidCompat
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AccountDrawerSignOutRuntimeTest {
    private fun waitUntil(description: String, timeoutMillis: Long = 10_000, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (SystemClock.uptimeMillis() < deadline) {
            if (predicate()) return
            SystemClock.sleep(25)
        }
        assertTrue("Timed out waiting for $description", predicate())
    }

    @Test fun postCommitGenerationRaceFailsClosedAndClearsOnlyTheWrittenIdentity() {
        val candidate = Fixture("switch-candidate")
        val racedGeneration = "switch-candidate-raced-after-commit"
        ActiveAccountManager.afterExactSetCommitForTest = {
            check(AccountSettings.writeVerified(
                candidate.manager,
                candidate.account,
                AccountSettings.KEY_CREATION_ID,
                racedGeneration,
            ))
        }
        try {
            val selected = ActiveAccountManager.setActiveAccount(
                candidate.context,
                ExactAccountIdentity(
                    candidate.account.type,
                    candidate.account.name,
                    candidate.creationId,
                ),
            )

            assertFalse(selected)
            // The stored choice: with one account left, getActiveAccount rightly answers with its new generation.
            assertNull(ActiveAccountManager.savedIdentity(candidate.context))
            assertEquals(
                racedGeneration,
                candidate.manager.getUserData(
                    candidate.account,
                    AccountSettings.KEY_CREATION_ID,
                ),
            )
        } finally {
            ActiveAccountManager.afterExactSetCommitForTest = null
            candidate.close()
        }
    }

    @Test fun actualTwoAccountSignOutRemovesExactMainAndChildAndActivatesSibling() {
        val target = Fixture("actual-target")
        val sibling = Fixture("actual-sibling")
        val child = Account("child-${System.nanoTime()}@example.invalid", App.addressBookAccountType)
        check(target.manager.addAccountExplicitly(
            child,
            null,
            LocalAddressBook.initialUserData(target.account, SyncStatusStore(target.context).identity(target.account), "https://example.invalid/address-book"),
        ))
        try {
            assertTrue(ActiveAccountManager.setActiveAccount(target.context, target.account))
            val statusStore = SyncStatusStore(target.context)
            assertTrue(statusStore.recordSuccess(target.account, SyncStatusStore.Service.CALENDAR, 123L))
            assertEquals(123L,
                statusStore.status(target.account, SyncStatusStore.Service.CALENDAR).lastSuccessAt)
            val expectedReplacement = target.manager.getAccountsByType(App.accountType).mapNotNull { candidate ->
                target.manager.getUserData(candidate, AccountSettings.KEY_CREATION_ID)?.takeIf(String::isNotBlank)?.let {
                    ExactAccountIdentity(candidate.type, candidate.name, it)
                }
            }.let(AccountSwitcherPolicy::ordered).first { it != ExactAccountIdentity(
                target.account.type, target.account.name, target.creationId) }
            val completed = CountDownLatch(1)
            var finalState: CurrentAccountSignOutState? = null
            val coordinator = CurrentAccountSignOutCoordinator(
                AndroidCurrentAccountSignOut(target.context, target.account, target.creationId)
            ) { state ->
                if (state is CurrentAccountSignOutState.Complete) {
                    finalState = state
                    completed.countDown()
                }
            }
            // Background refresh was on: the sign-out turns it off and leaves no job for the next sign-in.
            assertTrue(BackgroundRefresh.set(target.context, true))
            coordinator.begin()
            assertTrue("sign-out did not complete", completed.await(15, TimeUnit.SECONDS))
            assertEquals(expectedReplacement, (finalState as CurrentAccountSignOutState.Complete).replacement)
            assertFalse("FEATURE: sign-out turns Background refresh off", BackgroundRefresh.enabled(target.context))
            assertNull("FEATURE: sign-out leaves no Background refresh job",
                target.context.getSystemService(JobScheduler::class.java)!!.allPendingJobs
                    .firstOrNull { it.id == BackgroundRefresh.JOB_ID })
            assertFalse(target.account in target.manager.getAccountsByType(target.account.type))
            assertFalse(child in target.manager.getAccountsByType(child.type))
            // Recreate the same exact generation temporarily. Any uncleared status would now be
            // visible again because SyncStatusStore keys include this creation ID.
            assertTrue(target.manager.addAccountExplicitly(target.account, null, null))
            assertTrue(AccountSettings.writeVerified(target.manager, target.account,
                AccountSettings.KEY_CREATION_ID, target.creationId))
            assertEquals(SyncStatusStore.Status(),
                statusStore.status(target.account, SyncStatusStore.Service.CALENDAR))
            assertEquals(
                Account(expectedReplacement.name, expectedReplacement.type),
                ActiveAccountManager.getActiveAccount(target.context),
            )
        } finally {
            BackgroundRefresh.set(target.context, false)
            removeAccountAndWait(target.manager, child)
            sibling.close()
            target.close()
        }
    }

    @Test fun legacySignOutRevokesNativeSessionAfterConfirmedRemoval() {
        val target = Fixture("legacy-revoke")
        val previous = io.silentsuite.sync.DepartingSession.revoker
        val seen = mutableListOf<Pair<String, Boolean>>()
        try {
            target.manager.setUserData(target.account, AccountSettings.KEY_ETEBASE_SESSION, "legacy-session")
            io.silentsuite.sync.DepartingSession.revoker = { session, _ ->
                seen += session to (target.account in target.manager.getAccountsByType(target.account.type))
                io.silentsuite.sync.DepartingSession.Outcome.ENDED
            }
            val completed = CountDownLatch(1)
            val coordinator = CurrentAccountSignOutCoordinator(
                AndroidCurrentAccountSignOut(target.context, target.account, target.creationId)
            ) { state -> if (state is CurrentAccountSignOutState.Complete) completed.countDown() }
            coordinator.begin()
            assertTrue("sign-out did not complete", completed.await(15, TimeUnit.SECONDS))
            waitUntil("the departing session to be revoked") { seen.isNotEmpty() }
            assertEquals(listOf("legacy-session" to false), seen)
        } finally {
            io.silentsuite.sync.DepartingSession.revoker = previous
            target.close()
        }
    }

    @Test fun explicitRemovalOfAnotherGenerationNeverRevokes() {
        val target = Fixture("other-generation")
        val previous = io.silentsuite.sync.DepartingSession.revoker
        val seen = mutableListOf<String>()
        try {
            target.manager.setUserData(target.account, AccountSettings.KEY_ETEBASE_SESSION, "other-session")
            io.silentsuite.sync.DepartingSession.revoker = { session, _ -> seen += session; io.silentsuite.sync.DepartingSession.Outcome.ENDED }
            val removed = CountDownLatch(1)
            var confirmed: Boolean? = null
            AndroidCompat.removeAccount(target.manager, target.account, "not-this-generation") {
                confirmed = it
                removed.countDown()
            }
            assertTrue(removed.await(10, TimeUnit.SECONDS))
            SystemClock.sleep(500)
            assertEquals("a removal of another generation was reported as done", false, confirmed)
            assertTrue("the live generation was removed by a stale caller",
                target.account in target.manager.getAccountsByType(target.account.type))
            assertEquals(target.creationId, target.manager.getUserData(target.account, AccountSettings.KEY_CREATION_ID))
            // A replacement that appears after the session read is refused too, and so is a session read that failed.
            io.silentsuite.sync.DepartingSession.afterCapture = {
                target.manager.setUserData(target.account, AccountSettings.KEY_CREATION_ID, "replacement-generation")
            }
            assertFalse("a replacement that appeared during the removal was removed",
                io.silentsuite.sync.DepartingSession.removeExplicitly(target.manager, target.account, target.creationId))
            assertTrue(target.account in target.manager.getAccountsByType(target.account.type))
            target.manager.setUserData(target.account, AccountSettings.KEY_CREATION_ID, target.creationId)
            io.silentsuite.sync.DepartingSession.afterCapture = { throw IllegalStateException("session read failed") }
            assertFalse("a removal whose session read failed went ahead",
                io.silentsuite.sync.DepartingSession.removeExplicitly(target.manager, target.account, target.creationId))
            assertTrue(target.account in target.manager.getAccountsByType(target.account.type))
            assertTrue("a session read under another generation was revoked", seen.isEmpty())
        } finally {
            io.silentsuite.sync.DepartingSession.afterCapture = {}
            io.silentsuite.sync.DepartingSession.revoker = previous
            target.close()
        }
    }

    @Test fun cleanupSweepKeepsUnreadableOwnerChildAndDeletesOnlyOrphans() {
        val sibling = Fixture("sweep-sibling")
        val departed = Fixture("sweep-departed")
        val statusStore = SyncStatusStore(sibling.context)
        val owned = Account("sweep-owned-${System.nanoTime()}@example.invalid", App.addressBookAccountType)
        val unreadable = Account("sweep-unreadable-${System.nanoTime()}@example.invalid", App.addressBookAccountType)
        val orphan = Account("sweep-orphan-${System.nanoTime()}@example.invalid", App.addressBookAccountType)
        try {
            check(sibling.manager.addAccountExplicitly(owned, null,
                LocalAddressBook.initialUserData(sibling.account, statusStore.identity(sibling.account), "https://example.invalid/owned")))
            // The platform still enumerates this row but its owner metadata is unreadable: exactly
            // what the sweep observes when a sign-out removes a child between enumeration and read.
            check(sibling.manager.addAccountExplicitly(unreadable, null, null))
            check(sibling.manager.addAccountExplicitly(orphan, null,
                LocalAddressBook.initialUserData(departed.account, statusStore.identity(departed.account), "https://example.invalid/orphan")))
            removeAccountAndWait(departed.manager, departed.account)
            assertNull(LocalAddressBook(sibling.context, unreadable, null).mainAccountOrNull)

            AccountAuthenticatorService.cleanupAccounts(sibling.context)

            waitUntil("orphaned child removal") { orphan !in sibling.manager.getAccountsByType(orphan.type) }
            assertTrue("sibling-owned child was removed", owned in sibling.manager.getAccountsByType(owned.type))
            assertTrue("unreadable-owner child was removed", unreadable in sibling.manager.getAccountsByType(unreadable.type))
            assertTrue("sibling main was removed", sibling.account in sibling.manager.getAccountsByType(sibling.account.type))
        } finally {
            removeAccountAndWait(sibling.manager, owned)
            removeAccountAndWait(sibling.manager, unreadable)
            removeAccountAndWait(sibling.manager, orphan)
            departed.close()
            sibling.close()
        }
    }

    @Test fun deleteAfterChildRowVanishedDoesNotThrowAndLeavesSiblingRowsIntact() {
        val sibling = Fixture("vanish-sibling")
        val departed = Fixture("vanish-departed")
        val statusStore = SyncStatusStore(sibling.context)
        val siblingChild = Account("vanish-sibling-child-${System.nanoTime()}@example.invalid", App.addressBookAccountType)
        val vanished = Account("vanish-child-${System.nanoTime()}@example.invalid", App.addressBookAccountType)
        try {
            check(sibling.manager.addAccountExplicitly(siblingChild, null,
                LocalAddressBook.initialUserData(sibling.account, statusStore.identity(sibling.account), "https://example.invalid/sibling-child")))
            check(sibling.manager.addAccountExplicitly(vanished, null,
                LocalAddressBook.initialUserData(departed.account, statusStore.identity(departed.account), "https://example.invalid/vanished")))
            val addressBook = LocalAddressBook(sibling.context, vanished, null)
            assertEquals(departed.account, addressBook.mainAccount)
            val siblingStatusBefore = statusStore.status(sibling.account, SyncStatusStore.Service.CONTACTS)
            // The sweep decided to delete this orphan, but a concurrent sign-out removed the row first.
            removeAccountAndWait(sibling.manager, vanished)
            removeAccountAndWait(departed.manager, departed.account)
            assertNull(addressBook.mainAccountOrNull)

            addressBook.delete()

            assertFalse(vanished in sibling.manager.getAccountsByType(vanished.type))
            assertTrue("sibling child was removed", siblingChild in sibling.manager.getAccountsByType(siblingChild.type))
            assertTrue("sibling main was removed", sibling.account in sibling.manager.getAccountsByType(sibling.account.type))
            assertEquals(siblingStatusBefore, statusStore.status(sibling.account, SyncStatusStore.Service.CONTACTS))
        } finally {
            removeAccountAndWait(sibling.manager, siblingChild)
            removeAccountAndWait(sibling.manager, vanished)
            departed.close()
            sibling.close()
        }
    }

    @Test fun adapterRefusesToRemoveSameNameReplacementGeneration() {
        val fixture = Fixture("replacement")
        var adapter: AndroidCurrentAccountSignOut? = null
        try {
            val oldIdentity = ExactAccountIdentity(fixture.account.type, fixture.account.name, fixture.creationId)
            val retainedAdapter = AndroidCurrentAccountSignOut(fixture.context, fixture.account, fixture.creationId)
            adapter = retainedAdapter
            removeAccountAndWait(fixture.manager, fixture.account)
            InstrumentationRegistry.getInstrumentation().waitForIdleSync()
            val replacementGeneration = "replacement-successor-generation"
            assertNotEquals(fixture.creationId, replacementGeneration)
            val replacementData = Bundle().apply {
                putString(AccountSettings.KEY_CREATION_ID, replacementGeneration)
            }
            assertTrue(fixture.manager.addAccountExplicitly(fixture.account, null, replacementData))
            val replacementRow = fixture.manager.getAccountsByType(fixture.account.type)
                .single { it.name == fixture.account.name }
            assertEquals(replacementGeneration,
                fixture.manager.getUserData(replacementRow, AccountSettings.KEY_CREATION_ID))

            waitUntil("replacement generation visibility") {
                retainedAdapter.mainGenerationAbsent(oldIdentity)
            }
            val callbackReceived = CountDownLatch(1)
            var callback: Boolean? = null
            retainedAdapter.removeMain(oldIdentity) {
                callback = it
                callbackReceived.countDown()
            }
            assertTrue("replacement refusal callback timed out", callbackReceived.await(10, TimeUnit.SECONDS))
            assertEquals(false, callback)
            waitUntil("replacement generation visibility") {
                retainedAdapter.mainGenerationAbsent(oldIdentity)
            }
            assertTrue(fixture.account in fixture.manager.getAccountsByType(fixture.account.type))
        } finally {
            adapter?.close()
            fixture.close()
        }
    }

    private fun removeAccountAndWait(manager: AccountManager, account: Account) {
        if (account !in manager.getAccountsByType(account.type)) return
        val removed = CountDownLatch(1)
        AndroidCompat.removeAccount(manager, account) { removed.countDown() }
        assertTrue("account removal callback timed out", removed.await(10, TimeUnit.SECONDS))
        assertFalse("account row remained after confirmed removal", account in manager.getAccountsByType(account.type))
    }

    private inner class Fixture(private val label: String) : AutoCloseable {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val manager = AccountManager.get(context)
        val account = Account("$label-${System.nanoTime()}@example.invalid", App.accountType)
        val creationId = "$label-generation"
        private val previousBootstrap = App.postLoginBootstrapSucceeded
        init {
            check(manager.addAccountExplicitly(account, null, null))
            AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, creationId))
            check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_LIMITED_INTEGRATIONS, "true"))
            check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
            App.postLoginBootstrapSucceeded = true
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                InstrumentationRegistry.getInstrumentation().uiAutomation
                    .executeShellCommand("pm grant ${context.packageName} ${Manifest.permission.POST_NOTIFICATIONS}").close()
            }
        }
        override fun close() {
            App.postLoginBootstrapSucceeded = previousBootstrap
            removeAccountAndWait(manager, account)
            ActiveAccountManager.clearActiveAccount(context)
        }
    }
}
