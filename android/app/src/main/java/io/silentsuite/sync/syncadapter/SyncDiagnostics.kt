package io.silentsuite.sync.syncadapter

import android.content.SyncResult
import io.silentsuite.sync.Constants

// Android expects epoch seconds. A bare duration has already expired.
internal fun retryDeadline(previous: Long, nowSeconds: Long) =
    maxOf(previous, nowSeconds + Constants.DEFAULT_RETRY_DELAY)

internal fun SyncResult.deferRetry() {
    delayUntil = retryDeadline(delayUntil, System.currentTimeMillis() / 1000)
}

internal fun bookTrigger(position: Int) = if (position in 1..999) "child$position" else "child"

internal enum class SyncExit {
    SUCCESS, DISPATCHED, SKIPPED, STOPPED, BUSY, INCOMPLETE, CONNECTION, SERVER,
    PERMISSION, FAILURE, RETRY, ABORTED
}

internal fun logSyncRun(
    service: String, trigger: String, elapsed: () -> Long, log: (String) -> Unit, run: () -> SyncExit,
) {
    val start = elapsed()
    log("Sync start $service $trigger")
    var exit = SyncExit.ABORTED
    try {
        exit = run()
    } finally {
        log("Sync end $service $exit ${elapsed() - start}ms")
    }
}
