/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.report

import android.content.Context
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.log.Logger

/** "Send log": the tap itself sends, so what may be in it is decided here and by LogExcerpt, never by the caller. */
internal object LogReport {
    /** Blocking. The reference code of the delivered log, empty when the relay gave none, or null when it was not sent. */
    fun send(context: Context): String? = try {
        Logger.excerpt(context)?.let { log ->
            val transport = ProblemReportTransport()
            val body = ProblemReport.buildLog(log, ReportDiagnostics.collect(context)).toByteArray(Charsets.UTF_8)
            val result = transportForTesting?.invoke(body) ?: transport.post(body)
            if (result == ProblemReportTransport.Result.ACCEPTED) transport.reference.orEmpty() else null
        }
    } catch (_: Exception) {
        null
    }

    /** Debug builds only: tests answer a send without the network. */
    @Volatile
    internal var transportForTesting: ((ByteArray) -> ProblemReportTransport.Result)? = null
        set(value) {
            check(BuildConfig.DEBUG)
            field = value
        }
}
