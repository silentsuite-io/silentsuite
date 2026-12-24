/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import io.silentsuite.sync.log.Logger
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock

/**
 * Lets only one sync run at a time read and write the local copy that [run]'s key names.
 *
 * Android stops a running sync to start a more urgent request for the same account, but only
 * interrupts its thread: that run can still be working when the next one starts, on a new adapter
 * instance. Each run looks an entry up before it inserts it, so two at once store it twice.
 *
 * The next run waits instead of giving up at once, because a stopped run usually ends within
 * milliseconds and Android would delay a retry by half a minute. The wait has a limit so that it
 * never holds a sync thread for as long as a stuck run lasts.
 */
internal class ExclusiveSyncRuns(private val maxWaitMillis: Long = 30_000) {
    private val locks = ConcurrentHashMap<Any, ReentrantLock>()

    /**
     * @throws SyncRunBusyException when the other run did not end in time; [work] was not started
     * @throws InterruptedException when this run was stopped before or while it waited; likewise
     */
    fun <T> run(key: Any, work: () -> T): T {
        val lock = locks.getOrPut(key) { ReentrantLock() }
        if (lock.isLocked) Logger.log.info("Waiting for an earlier sync of the same data to end")
        if (!lock.tryLock(maxWaitMillis, TimeUnit.MILLISECONDS)) throw SyncRunBusyException()
        try {
            return work()
        } finally {
            lock.unlock()
        }
    }
}

/** An earlier run for the same data was still working after the longest wait. */
internal class SyncRunBusyException : Exception("An earlier sync of the same data is still running")
