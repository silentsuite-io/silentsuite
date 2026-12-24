package io.silentsuite.sync.syncadapter

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

class ExclusiveSyncRunsTest {
    private val contacts = "account" to "com.android.contacts"

    /** A run that holds [contacts] in [runs] until [end]. */
    private class HeldRun(runs: ExclusiveSyncRuns, key: Any, last: () -> Unit = {}) {
        private val inside = CountDownLatch(1)
        private val release = CountDownLatch(1)
        private val worker = thread {
            runs.run(key) {
                inside.countDown()
                release.await(10, TimeUnit.SECONDS)
                last()
            }
        }

        init {
            assertTrue(inside.await(10, TimeUnit.SECONDS))
        }

        fun end() {
            release.countDown()
            worker.join(10_000)
        }
    }

    private fun awaitWaiting(thread: Thread) {
        val deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10)
        while (thread.state != Thread.State.TIMED_WAITING && System.nanoTime() < deadline) Thread.sleep(5)
        assertEquals(Thread.State.TIMED_WAITING, thread.state)
    }

    @Test fun `a run that starts while a stopped one still works stores nothing twice`() {
        val runs = ExclusiveSyncRuns()
        val stored = CopyOnWriteArrayList<String>()
        // The first run has looked the contact up, found nothing and is about to insert it.
        val first = HeldRun(runs, contacts) { stored += "contact" }
        val second = thread { runs.run(contacts) { if ("contact" !in stored) stored += "contact" } }
        awaitWaiting(second)

        first.end()
        second.join(10_000)

        assertEquals(listOf("contact"), stored)
    }

    @Test fun `a run gives up without working when the earlier one does not end in time`() {
        val runs = ExclusiveSyncRuns(maxWaitMillis = 50)
        val first = HeldRun(runs, contacts)
        assertThrows(SyncRunBusyException::class.java) { runs.run(contacts) { error("must not run") } }

        first.end()
        assertEquals("repeated", runs.run(contacts) { "repeated" })
    }

    @Test fun `a waiting run that Android stops ends at once without working`() {
        val runs = ExclusiveSyncRuns()
        val first = HeldRun(runs, contacts)
        val outcome = AtomicReference<Any>()
        val second = thread { outcome.set(runCatching { runs.run(contacts) { "worked" } }.exceptionOrNull()) }
        awaitWaiting(second)

        second.interrupt()
        second.join(10_000)
        assertTrue(outcome.get() is InterruptedException)

        first.end()
        assertEquals("next", runs.run(contacts) { "next" })
    }

    @Test fun `other accounts and authorities do not wait, and a failed run does not block the next`() {
        val runs = ExclusiveSyncRuns(maxWaitMillis = 50)
        val first = HeldRun(runs, contacts)
        assertEquals(1, runs.run("other account" to "com.android.contacts") { 1 })
        assertEquals(2, runs.run("account" to "com.android.calendar") { 2 })
        first.end()

        assertThrows(IllegalStateException::class.java) { runs.run(contacts) { error("failed") } }
        // From another thread, which the lock would refuse if the failed run still held it.
        HeldRun(runs, contacts).end()
    }

    @Test fun `every adapter works inside one shared exclusive run`() {
        val source = File("src/main/java/io/silentsuite/sync/syncadapter/SyncAdapterService.kt").readText()
        val exclusive = source.substringAfter("exclusiveRuns.run(account to authority) {", "")
            .substringBefore("onPerformSyncDo(account, extras, authority, provider, syncResult)")
        assertTrue("a run paused while it waited must not start", exclusive.contains("SystemSyncPolicy.checkRun()"))
        assertEquals("the adapter work has no other caller", 1,
            Regex("(?<!fun )onPerformSyncDo\\(").findAll(source).count())
        assertTrue("adapters are created per bind, so the runs must be shared by all of them",
            source.substringAfterLast("companion object {").contains("private val exclusiveRuns = ExclusiveSyncRuns()"))
        val busy = source.substringAfter("catch (e: SyncRunBusyException)").substringBefore("} catch (")
        assertTrue("Android repeats a postponed request", busy.contains("signalPersistenceRetry(syncResult)"))
    }
}
