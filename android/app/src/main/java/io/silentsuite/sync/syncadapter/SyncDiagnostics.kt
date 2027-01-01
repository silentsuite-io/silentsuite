package io.silentsuite.sync.syncadapter

import android.content.SyncResult
import io.silentsuite.sync.Constants
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter

// Android expects epoch seconds. A bare duration has already expired.
internal fun retryDeadline(previous: Long, nowSeconds: Long) =
    maxOf(previous, nowSeconds + Constants.DEFAULT_RETRY_DELAY)

internal fun SyncResult.deferRetry() {
    delayUntil = retryDeadline(delayUntil, System.currentTimeMillis() / 1000)
}

// The SDK reports temporary failures without their HTTP headers. Retain only
// the latest requested deadline for this adapter run, never the response.
internal class ServerRetry {
    @Volatile var deadline = 0L
        private set

    @Synchronized
    fun observe(code: Int, header: String?, now: Long) {
        if (code !in 502..504) return
        val value = header?.trim() ?: return
        val seconds = value.toLongOrNull()
        val until = if (seconds != null) {
            if (seconds <= 0 || seconds > Long.MAX_VALUE / 1000 - now) return
            now + seconds
        } else runCatching {
            ZonedDateTime.parse(value, DateTimeFormatter.RFC_1123_DATE_TIME).toEpochSecond()
        }.getOrNull() ?: return
        if (until > now) deadline = maxOf(deadline, until)
    }
}

internal fun SyncResult.temporaryFailure(error: com.etebase.client.exceptions.TemporaryServerErrorException) {
    stats.numIoExceptions++
    // A stalled listing is a local paging guard, not a transient HTTP error.
    if (error is PagedListingStalledException) deferRetry()
    else delayUntil = maxOf(delayUntil, SystemSyncPolicy.serverRetry()?.deadline ?: 0L)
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
