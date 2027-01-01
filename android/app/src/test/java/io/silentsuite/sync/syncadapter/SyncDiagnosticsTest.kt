package io.silentsuite.sync.syncadapter

import io.silentsuite.sync.Constants
import org.junit.Assert.assertEquals
import org.junit.Test

class SyncDiagnosticsTest {
    @Test fun onlyValidGatewayRetryHintsExtendTheDeadline() {
        val retry = ServerRetry()
        retry.observe(503, null, 100)
        retry.observe(502, "bad", 100)
        retry.observe(504, "-2", 100)
        retry.observe(200, "3600", 100)
        assertEquals(0L, retry.deadline)
        retry.observe(502, "60", 100)
        assertEquals(160L, retry.deadline)
        retry.observe(503, "Thu, 1 Jan 1970 00:04:00 GMT", 100)
        retry.observe(504, "10", 100)
        assertEquals(240L, retry.deadline)
    }

    @Test fun retryUsesEpochSecondsAndKeepsLaterDeadlines() {
        val now = 1_800_000_000L
        assertEquals(now + Constants.DEFAULT_RETRY_DELAY, retryDeadline(0, now))
        assertEquals(now + 7200, retryDeadline(now + 7200, now))
    }

    @Test fun evenAnUnexpectedExitEndsTheRunWithoutLoggingTheException() {
        val lines = mutableListOf<String>()
        val failure = IllegalStateException("private")
        val thrown = runCatching {
            logSyncRun("CONTACTS", "child", { 12L }, { lines.add(it) }) { throw failure }
        }.exceptionOrNull()
        assertEquals(failure, thrown)
        assertEquals(listOf("Sync start CONTACTS child", "Sync end CONTACTS ABORTED 0ms"), lines)
    }

    @Test fun onlyBoundedPositionsDistinguishBooksWithinOneDispatch() {
        assertEquals("child1", bookTrigger(1))
        assertEquals("child2", bookTrigger(2))
        assertEquals("child", bookTrigger(0))
        assertEquals("child", bookTrigger(Int.MAX_VALUE))
    }

    @Test fun stoppedRunLogsOneEnd() {
        val lines = mutableListOf<String>()
        logSyncRun("CALENDAR", "user", { 12L }, { lines.add(it) }) { SyncExit.STOPPED }
        assertEquals(listOf("Sync start CALENDAR user", "Sync end CALENDAR STOPPED 0ms"), lines)
    }

    @Test fun dispatchDoesNotClaimThatContactsFinished() {
        val lines = mutableListOf<String>()
        var time = 20L
        logSyncRun("CONTACTS", "system", { time }, { lines.add(it) }) {
            time += 42
            SyncExit.DISPATCHED
        }
        assertEquals("Sync end CONTACTS DISPATCHED 42ms", lines.last())
    }
}
