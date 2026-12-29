package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.app.ActivityManager
import android.content.ComponentName
import android.content.ContentResolver
import android.content.Context
import android.os.Looper
import android.os.SystemClock
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.ViewModelStore
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountUpdateService
import io.silentsuite.sync.App
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.ui.account.SyncLifecycleWindows
import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.utils.AndroidCompat
import java.net.URI
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** The account status model behind the web home's sync status, run without a screen. */
@RunWith(AndroidJUnit4::class)
class AccountInfoRuntimeTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context: Context = instrumentation.targetContext
    private val generation = "account-info-generation"

    @Test
    fun theModelHoldsOneServiceBindingAndReleasesItWheneverItIsCleared() {
        withAccount { account ->
            val baseline = accountUpdateServiceClients()
            withModel(account) {
                assertEquals("the model holds exactly one service binding", baseline + 1, accountUpdateServiceClients())
            }
            assertEquals("clearing the model releases its binding", baseline, awaitAccountUpdateServiceClients(baseline))

            // Cleared before its connection arrives.
            val early = ViewModelStore()
            lateinit var earlyModel: AccountInfoViewModel
            instrumentation.runOnMainSync {
                earlyModel = model(early)
                earlyModel.initialize(context, account, generation)
                assertFalse(earlyModel.serviceConnectedForTesting)
                early.clear()
            }
            assertEquals("clearing before the connection releases the binding", baseline, awaitAccountUpdateServiceClients(baseline))
            assertUnbindingAgainIsRefused(earlyModel)

            // The connection drops before the model is cleared.
            val dropped = ViewModelStore()
            lateinit var droppedModel: AccountInfoViewModel
            instrumentation.runOnMainSync {
                droppedModel = model(dropped)
                droppedModel.initialize(context, account, generation)
            }
            waitUntil("the model's service connection") { onMain { droppedModel.serviceConnectedForTesting } }
            instrumentation.runOnMainSync {
                droppedModel.onServiceDisconnected(ComponentName(context, AccountUpdateService::class.java))
                assertFalse(droppedModel.serviceConnectedForTesting)
                dropped.clear()
            }
            assertEquals("clearing after a dropped connection releases the binding", baseline, awaitAccountUpdateServiceClients(baseline))
            assertUnbindingAgainIsRefused(droppedModel)
        }
    }

    @Test
    fun aLoadDoesNotPublishForASameNameReplacement() {
        val loaderStarted = CountDownLatch(1)
        val releaseLoader = CountDownLatch(1)
        val blockLoader = AtomicBoolean(false)
        withAccount { account ->
            AccountInfoViewModel.accountLoaderOverride = { loaderContext, exact, creationId ->
                check(exact == account && creationId == generation)
                if (blockLoader.get()) {
                    loaderStarted.countDown()
                    check(releaseLoader.await(10, TimeUnit.SECONDS))
                }
                info(loaderContext, exact)
            }
            withModel(account) { model ->
                blockLoader.set(true)
                // Beginning this load drops every earlier one, so only it could still publish.
                val delivered = onMain {
                    model.loadAccount()
                    model.value
                }
                try {
                    assertTrue("generation-bound load never began", loaderStarted.await(10, TimeUnit.SECONDS))
                    val manager = AccountManager.get(context)
                    removeAccountAndWait(manager, account)
                    assertTrue(manager.addAccountExplicitly(account, null, null))
                    assertTrue(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "replacement-generation"))
                } finally {
                    // Never leave the loader blocked if an assertion fails.
                    releaseLoader.countDown()
                }
                repeat(20) {
                    assertSame("replacement generation published account data", delivered, onMain { model.value })
                    SystemClock.sleep(25)
                }
            }
        }
    }

    @Test
    fun anInitialLoadFailureIsPublishedAndARefreshFailureKeepsTheLastStatus() {
        val fail = AtomicBoolean(true)
        val attempts = AtomicInteger(0)
        AccountInfoViewModel.accountLoaderOverride = { loaderContext, exact, _ ->
            attempts.incrementAndGet()
            if (fail.get()) throw IllegalStateException("deterministic failure")
            info(loaderContext, exact)
        }
        withAccount { account ->
            withModel(account) { model ->
                val failed = onMain { model.value }
                assertTrue("an initial failure is an answer, not perpetual loading", failed!!.loadFailed)

                fail.set(false)
                instrumentation.runOnMainSync { model.loadAccount() }
                waitUntil("the next load to be published") { onMain { model.value?.loadFailed == false } }
                assertNotSame(failed, onMain { model.value })

                fail.set(true)
                val before = attempts.get()
                instrumentation.runOnMainSync { model.loadAccount() }
                waitUntil("the failed refresh") { attempts.get() > before }
                repeat(10) {
                    assertFalse("a failed refresh keeps the last status", onMain { model.value!!.loadFailed })
                    SystemClock.sleep(25)
                }
            }
        }
    }

    @Test
    fun aFutureRequestIsRebasedAndTheNearestDeadlineExpiresWithoutAnotherPlatformEvent() {
        // A slow start can outlast the interruption window before the rebase is observed.
        val clock = AtomicLong(System.currentTimeMillis())
        val windowMillis = 1_000L
        AccountInfoViewModel.lifecycleNowOverride = clock::get
        AccountInfoViewModel.lifecycleWindowsOverride = SyncLifecycleWindows(interruptionAfterMillis = windowMillis)
        withAccount { account ->
            val store = SyncStatusStore(context)
            assertTrue(store.recordRequested(account, setOf(SyncStatusStore.Service.CALENDAR), "future-request", clock.get() + 10_000))
            withModel(account) { model ->
                val rebased = store.status(account, SyncStatusStore.Service.CALENDAR)
                assertEquals(clock.get(), rebased.requestedAt)
                assertFalse(rebased.lastFailureCategory == SyncStatusStore.FailureCategory.INTERRUPTED)
                clock.addAndGet(windowMillis)
                waitUntil("the interruption to be recorded and published") {
                    onMain { model.value?.caldav?.status?.lastFailureCategory } == SyncStatusStore.FailureCategory.INTERRUPTED
                }
                assertEquals(SyncStatusStore.FailureCategory.INTERRUPTED,
                    store.status(account, SyncStatusStore.Service.CALENDAR).lastFailureCategory)
            }
        }
    }

    @Test
    fun maintenanceDoesNotBackdateNewerRequests() {
        val clock = AtomicLong(System.currentTimeMillis())
        val injectRequest = AtomicBoolean(false)
        val injectedOnThisThread = ThreadLocal<Boolean>()
        val maintenanceFinished = CountDownLatch(1)
        val expected = AtomicReference<Map<SyncStatusStore.Service, SyncStatusStore.Status>>()
        val writeSucceeded = AtomicBoolean(false)
        val heldPass = HeldPass()
        AccountInfoViewModel.lifecycleWindowsOverride = SyncLifecycleWindows(interruptionAfterMillis = Long.MAX_VALUE)
        AccountInfoViewModel.accountLoaderOverride = { loaderContext, exact, _ ->
            // doLoad invokes this seam only after its production maintenance pass.
            heldPass.onLoader()
            if (injectedOnThisThread.get() == true) {
                injectedOnThisThread.remove()
                maintenanceFinished.countDown()
            }
            info(loaderContext, exact)
        }
        withAccount { account ->
            withModel(account) { model ->
                val store = SyncStatusStore(context)
                val services = SyncStatusStore.Service.values().toSet()
                AccountInfoViewModel.lifecycleNowOverride = {
                    val observed = clock.get()
                    if (holdsStoreLock()) {
                        heldPass.onCallUnderLock()
                    } else if (isCoarseObservation() && !heldPass.holdIfFirst() &&
                        injectRequest.compareAndSet(true, false)) {
                        // Model a request admitted after an older clock observation, before the
                        // maintenance pass acquires its per-service store locks. Time only advances.
                        injectedOnThisThread.set(true)
                        val requestedAt = clock.addAndGet(100)
                        writeSucceeded.set(store.recordRequested(account, services, "after-clock-sample", requestedAt))
                        expected.set(services.associateWith { store.status(account, it) })
                    }
                    observed
                }
                // A pass that sampled before arming must not take the injection under the store lock.
                heldPass.runArmedAfterObservation(model) { injectRequest.set(true) }
                instrumentation.runOnMainSync { model.loadAccount() }
                assertTrue("the injected production maintenance pass did not finish",
                    maintenanceFinished.await(10, TimeUnit.SECONDS))
                assertTrue("the newer request must commit before testing preservation", writeSucceeded.get())
                val admitted = requireNotNull(expected.get())
                services.forEach { service ->
                    assertEquals("maintenance must not backdate the newer $service request",
                        admitted.getValue(service), store.status(account, service))
                }
            }
        }
    }

    @Test
    fun maintenanceKeepsTheFullInterruptionWindowAfterTheClockMovesBack() {
        val clock = AtomicLong(System.currentTimeMillis())
        val rollBack = AtomicBoolean(false)
        val rolledBackOnThisThread = ThreadLocal<Boolean>()
        val maintenanceFinished = CountDownLatch(1)
        val heldPass = HeldPass()
        AccountInfoViewModel.accountLoaderOverride = { loaderContext, exact, _ ->
            heldPass.onLoader()
            if (rolledBackOnThisThread.get() == true) {
                rolledBackOnThisThread.remove()
                maintenanceFinished.countDown()
            }
            info(loaderContext, exact)
        }
        withAccount { account ->
            withModel(account) { model ->
                val store = SyncStatusStore(context)
                assertTrue(store.recordRequested(account, setOf(SyncStatusStore.Service.NOTES),
                    "after-clock-rollback", clock.get() - 1))
                AccountInfoViewModel.lifecycleNowOverride = {
                    val observed = clock.get()
                    if (holdsStoreLock()) {
                        heldPass.onCallUnderLock()
                    } else if (isCoarseObservation() && !heldPass.holdIfFirst() &&
                        rollBack.compareAndSet(true, false)) {
                        // The wall clock moves back after the pass's first observation. Rebase
                        // must still grant its full interruption window, not expire against that old time.
                        rolledBackOnThisThread.set(true)
                        clock.addAndGet(-TimeUnit.HOURS.toMillis(1))
                    }
                    observed
                }
                heldPass.runArmedAfterObservation(model) { rollBack.set(true) }
                instrumentation.runOnMainSync { model.loadAccount() }
                assertTrue("the rollback maintenance pass did not finish",
                    maintenanceFinished.await(10, TimeUnit.SECONDS))
                val status = store.status(account, SyncStatusStore.Service.NOTES)
                assertEquals("clock rollback must keep the newly rebased request active",
                    "after-clock-rollback", status.activeRequestId)
                assertEquals(clock.get(), requireNotNull(status.requestedAt))
                assertFalse("rebasing must not consume the interruption window",
                    status.lastFailureCategory == SyncStatusStore.FailureCategory.INTERRUPTED)
            }
        }
    }

    /**
     * Store mutations sample the clock under this lock. A maintenance pass calls the clock outside
     * it only for its coarse observation, before any per-service rebase or expiry. Debug builds keep
     * SilentSuite names, so a renamed field fails these phases instead of weakening them.
     */
    private val storeLock: Any by lazy {
        requireNotNull(SyncStatusStore::class.java.getDeclaredField("STORE_LOCK").apply { isAccessible = true }.get(null))
    }

    private fun holdsStoreLock() = Thread.holdsLock(storeLock)

    private fun isCoarseObservation() = Looper.myLooper() != Looper.getMainLooper() && !holdsStoreLock()

    /**
     * Holds the first maintenance pass that reaches its coarse clock observation, so that pass is
     * still running when a clock hook is armed. Its remaining clock calls are all under the store lock.
     */
    private class HeldPass {
        private val holding = AtomicBoolean(true)
        private val onThisThread = ThreadLocal<Boolean>()
        private val reached = CountDownLatch(1)
        private val release = CountDownLatch(1)
        private val finished = CountDownLatch(1)
        private val armed = AtomicBoolean(false)
        private val armedCallsUnderLock = AtomicInteger(0)

        /** Called by the clock hook at a coarse observation; true when this call was held. */
        fun holdIfFirst(): Boolean {
            if (!holding.compareAndSet(true, false)) return false
            onThisThread.set(true)
            reached.countDown()
            check(release.await(10, TimeUnit.SECONDS)) { "the held maintenance pass was not released" }
            return true
        }

        fun onCallUnderLock() {
            if (armed.get() && onThisThread.get() == true) armedCallsUnderLock.incrementAndGet()
        }

        /** Called by the loader, which doLoad runs after the pass's maintenance. */
        fun onLoader() {
            if (onThisThread.get() == true) {
                onThisThread.remove()
                finished.countDown()
            }
        }

        fun runArmedAfterObservation(model: AccountInfoViewModel, arm: () -> Unit) {
            InstrumentationRegistry.getInstrumentation().runOnMainSync { model.loadAccount() }
            assertTrue("no maintenance pass reached its clock observation", reached.await(10, TimeUnit.SECONDS))
            armed.set(true)
            arm()
            release.countDown()
            assertTrue("the held maintenance pass did not finish", finished.await(10, TimeUnit.SECONDS))
            assertTrue("the held pass must read the armed clock under the store lock", armedCallsUnderLock.get() > 0)
        }
    }

    /** What a loader that reads only the status store answers. */
    private fun info(context: Context, account: Account): AccountInfo {
        val store = SyncStatusStore(context)
        fun service(service: SyncStatusStore.Service) =
            AccountInfo.ServiceInfo().apply { status = store.status(account, service) }
        return AccountInfo().apply {
            caldav = service(SyncStatusStore.Service.CALENDAR)
            carddav = service(SyncStatusStore.Service.CONTACTS)
            taskdav = service(SyncStatusStore.Service.TASKS)
        }
    }

    private fun withAccount(block: (Account) -> Unit) {
        val manager = AccountManager.get(context)
        val account = Account("account-info-${System.nanoTime()}@example.invalid", App.accountType)
        check(manager.addAccountExplicitly(account, null, null))
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, generation))
        check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.COMPLETE))
        val status = context.getSharedPreferences("sync_status_v1", 0)
        status.edit().clear().commit()
        if (AccountInfoViewModel.accountLoaderOverride == null)
            AccountInfoViewModel.accountLoaderOverride = { loaderContext, exact, _ -> info(loaderContext, exact) }
        try {
            block(account)
        } finally {
            AccountInfoViewModel.accountLoaderOverride = null
            AccountInfoViewModel.lifecycleWindowsOverride = null
            AccountInfoViewModel.lifecycleNowOverride = null
            removeAccountAndWait(manager, account)
            ActiveAccountManager.clearActiveAccount(context)
            status.edit().clear().commit()
        }
    }

    /** A model of its own store, as an Activity holds one, with its first load published. */
    private fun withModel(account: Account, block: (AccountInfoViewModel) -> Unit) {
        val store = ViewModelStore()
        val model = onMain { model(store).also { it.initialize(context, account, generation) } }
        try {
            waitUntil("the first load") { onMain { model.value != null } }
            block(model)
        } finally {
            instrumentation.runOnMainSync { store.clear() }
        }
    }

    private fun model(store: ViewModelStore) =
        ViewModelProvider(store, ViewModelProvider.NewInstanceFactory()).get(AccountInfoViewModel::class.java)

    private fun <T> onMain(block: () -> T): T {
        val result = AtomicReference<T>()
        instrumentation.runOnMainSync { result.set(block()) }
        return result.get()
    }

    private fun waitUntil(description: String, timeoutMillis: Long = 10_000, predicate: () -> Boolean) {
        val deadline = SystemClock.uptimeMillis() + timeoutMillis
        while (SystemClock.uptimeMillis() < deadline) {
            if (predicate()) return
            SystemClock.sleep(50)
        }
        throw AssertionError("Timed out waiting for $description")
    }

    private fun removeAccountAndWait(manager: AccountManager, account: Account) {
        val previousMasterSync = ContentResolver.getMasterSyncAutomatically()
        ContentResolver.setMasterSyncAutomatically(false)
        try {
            if (account !in manager.getAccountsByType(account.type)) return
            val removed = CountDownLatch(1)
            val confirmed = AtomicBoolean(false)
            AndroidCompat.removeAccount(manager, account) {
                confirmed.set(it)
                removed.countDown()
            }
            assertTrue("account removal callback timed out", removed.await(10, TimeUnit.SECONDS))
            assertTrue("account removal was not confirmed", confirmed.get())
            assertFalse("account row remained after confirmed removal", account in manager.getAccountsByType(account.type))
        } finally {
            ContentResolver.setMasterSyncAutomatically(previousMasterSync)
        }
    }

    /** Bound clients of this app's AccountUpdateService; no running entry means none. */
    @Suppress("DEPRECATION")
    private fun accountUpdateServiceClients(): Int =
        context.getSystemService(ActivityManager::class.java)
            .getRunningServices(Int.MAX_VALUE)
            .filter { it.service.packageName == context.packageName &&
                it.service.className == AccountUpdateService::class.java.name }
            .sumOf { it.clientCount }

    /** Waits a bounded time for teardown to reach [expected], returning the last count. */
    private fun awaitAccountUpdateServiceClients(expected: Int): Int {
        var clients = accountUpdateServiceClients()
        for (attempt in 0 until 50) {
            if (clients == expected) break
            SystemClock.sleep(100)
            clients = accountUpdateServiceClients()
        }
        return clients
    }

    /** onCleared unbound exactly once: a further unbind finds no registration. */
    private fun assertUnbindingAgainIsRefused(model: AccountInfoViewModel) {
        val refused = try {
            context.applicationContext.unbindService(model)
            false
        } catch (_: IllegalArgumentException) {
            true
        }
        assertTrue("the cleared model's binding must already be released", refused)
    }
}
