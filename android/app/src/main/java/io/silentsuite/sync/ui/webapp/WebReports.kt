/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.syncadapter.SyncFailureHistory
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.DebugInfoActivity
import io.silentsuite.sync.ui.SchedulingDiagnostics
import io.silentsuite.sync.ui.notes.SensitiveClip
import io.silentsuite.sync.ui.report.ProblemReport
import io.silentsuite.sync.ui.report.ProblemReportFlow
import io.silentsuite.sync.ui.report.ProblemReportTransport
import io.silentsuite.sync.ui.report.ReportDiagnostics
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Error
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Operation
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Request
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** One frozen preview per WebView. Never accept diagnostic text, recipients or URLs from JS. */
internal class WebReports(private val activity: WebAppActivity) {
    private val store by lazy { SyncStatusStore(activity.applicationContext) }
    private var tickets = emptyMap<SyncFailureHistory.Ref, String>()

    private fun owner(row: ExactAccountIdentity) = store.identity(Account(row.name, row.type), row.creationId)

    fun failures(row: ExactAccountIdentity): Map<SyncFailureHistory.Ref, Boolean> {
        val owner = owner(row)
        return SyncStatusStore.Service.values().mapNotNull { service ->
            val status = runCatching { store.status(owner, service) }.getOrNull() ?: return@mapNotNull null
            if (status.lastFailureAt == null || status.activeRequestId != null || status.activeAttemptId != null ||
                status.latestGenerationIncomplete) return@mapNotNull null
            val ref = store.reportFailure(owner, service, status) ?: return@mapNotNull null
            ref to (status.lastTerminalResult == SyncStatusStore.TerminalResult.SUCCESS)
        }.toMap()
    }

    // An offer is local to this channel. Neither the storage key nor the event UUID goes to the page.
    fun offers(failures: Map<SyncFailureHistory.Ref, Boolean>): JSONArray {
        tickets = failures.keys.associateWith { tickets[it] ?: UUID.randomUUID().toString() }
        return JSONArray(failures.map { (ref, recent) ->
            JSONObject().put("service", ref.service.name.lowercase()).put("recent", recent)
                .put("ticket", tickets.getValue(ref))
        })
    }

    private class Preview(val scope: String, val text: String, val ticket: String?,
                          var snapshot: SyncFailureHistory.Snapshot?, val log: List<String>?) {
        val history = snapshot?.json().orEmpty()
        val id = UUID.randomUUID().toString()
        val transport = ProblemReportTransport()
        val flow = ProblemReportFlow { transportForTesting?.invoke(it) ?: transport.post(it) }
    }

    private var preview: Preview? = null

    private var revision = 0L

    fun clear() {
        tickets = emptyMap()
        invalidatePreview()
    }

    private fun invalidatePreview() {
        revision++
        preview = null
    }

    fun run(
        row: ExactAccountIdentity,
        request: Request,
        allowed: () -> Boolean,
        complete: (JSONObject?, Error?) -> Unit,
        confirm: (Int, String, () -> Unit) -> Unit,
    ) {
        fun result(status: String) = complete(JSONObject().put("status", status), null)
        fun failed() = complete(null, Error.FAILED)
        fun copy(text: String, label: Int) {
            if (SensitiveClip.copy(activity, activity.getString(label), text)) result("copied") else failed()
        }
        if (request.operation == Operation.saveReportDraft) {
            val text = request.string("text")
            val previous = activity.reportDraft?.takeIf { it.getString("owner") == request.string("owner") }
            if (text.isNotEmpty() && previous?.getBoolean("locked") == true) return failed()
            if (text.isEmpty() || (previous == null && activity.reportDraft != null)) invalidatePreview()
            activity.reportDraft = if (text.isEmpty()) null else Bundle().apply {
                putString("owner", request.string("owner"))
                putString("text", text)
                putString("diagnostics", previous?.getString("diagnostics"))
                putString("ticket", previous?.getString("ticket"))
                putString("snapshot", previous?.getString("snapshot"))
                putBoolean("rejected", previous?.getBoolean("rejected") == true)
            }
            return complete(null, null)
        }
        if (request.operation == Operation.readReportDraft) {
            val draft = activity.reportDraft
            if (draft == null || draft.getString("owner") != request.string("owner")) {
                if (draft != null) clear()
                activity.reportDraft = null
                return complete(null, null)
            }
            val text = checkNotNull(draft.getString("text"))
            val offset = request.integer("offset").toInt()
            var end = minOf(text.length, offset + 1024)
            // WebMessage strings must not split a supplementary character across replies.
            if (end < text.length && text[end - 1].isHighSurrogate()) end--
            return complete(JSONObject().put("text", text.substring(offset, end))
                .put("more", end < text.length).put("locked", draft.getBoolean("locked")), null)
        }
        val current = preview?.takeIf { it.id == request.string("preview") }
        if (request.operation == Operation.readReportPreview) {
            val scope = request.string("scope")
            val offset = request.integer("offset").toInt()
            val ticket = request.args["failure"] as? String
            val ref = tickets.entries.singleOrNull { it.value == ticket }?.key
            if (offset == 0) invalidatePreview()
            val read = revision
            activity.lifecycleScope.launch {
                try {
                    val page = if (offset == 0) {
                        val app = activity.application
                        val draft = activity.reportDraft
                        val frozen = draft?.getString("diagnostics")
                        val restored = draft?.takeIf { ticket != null && it.getString("ticket") == ticket }
                        val saved = restored?.getString("snapshot")
                        val failure = withContext(Dispatchers.IO) {
                            when {
                                ticket == null -> null
                                restored != null -> saved?.let { SyncFailureHistory.Snapshot.decode(it) }
                                    ?.takeIf { it.owner == owner(row) && store.reportStillAvailable(it) }
                                ref != null && ref.owner == owner(row) -> store.reportSnapshot(ref)
                                else -> null
                            }
                        }
                        if (ticket != null && restored == null && failure == null)
                            return@launch complete(null, Error.STALE)
                        val text = withContext(Dispatchers.IO) {
                            when (scope) {
                                "report" -> frozen ?: ReportDiagnostics.collect(app)
                                "scheduling" -> SchedulingDiagnostics.report(app)
                                "debug" -> DebugInfoActivity.ReportBuilder(app).buildReport(null)
                                else -> error("Invalid scope")
                            }
                        }
                        val log = if (scope == "report")
                            withContext(Dispatchers.IO) { runCatching { Logger.excerpt(app) }.getOrNull() } else null
                        if (!activity.lifecycle.withResumed { allowed() }) return@launch
                        if (read != revision) return@launch complete(null, Error.STALE)
                        if (scope == "report") activity.reportDraft?.apply {
                            putString("diagnostics", text)
                            putString("ticket", ticket)
                            putString("snapshot", failure?.encode())
                        }
                        Preview(scope, text, ticket, failure, log).also { preview = it }
                    } else checkNotNull(current)
                    check(page.scope == scope && page.ticket == ticket)
                    // Page diagnostics and the public JSON separately within the 8 KiB reply limit.
                    val history = offset >= page.text.length
                    val source = if (history) page.history else page.text
                    val start = if (history) offset - page.text.length else offset
                    check(start in source.indices)
                    if (history && page.snapshot?.let(store::reportStillAvailable) != true)
                        return@launch complete(null, Error.STALE)
                    val end = start + minOf(1024, source.length - start)
                    complete(JSONObject().put("preview", page.id).put("text", source.substring(start, end))
                        .put("more", end < source.length || !history && page.history.isNotEmpty())
                        .apply {
                            if (history) put("history", true)
                            if (page.log != null) put("log", true)
                        }, null)
                } catch (_: Exception) {
                    failed()
                }
            }
            return
        }
        if (current == null) return complete(null, Error.STALE)
        val action = request.string("action")
        if (request.operation == Operation.useDebugInfo) {
            if (current.scope == "report") return failed()
            if (action == "copy") {
                if (current.scope != "debug") return failed()
                return copy(current.text, R.string.debug_info_title)
            }
            val share = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, current.text)
            activity.startActivity(Intent.createChooser(share, null))
            return result("opened")
        }
        if (current.scope != "report") return failed()
        val failure = current.snapshot
        if (action == "clear") {
            if (failure == null || failure.owner != owner(row)) return complete(null, Error.STALE)
            confirm(R.string.report_sync_clear, row.name) {
                if (preview !== current || !store.clearReportHistory(failure)) failed()
                else {
                    current.snapshot = null
                    activity.reportDraft?.remove("snapshot")
                    tickets = emptyMap()
                    result("cleared")
                }
            }
            return
        }
        if ((current.ticket != null) != ("includeSync" in request.args)) return failed()
        val kind = ProblemReport.Kind.values().single { it.wire == request.string("kind") }
        val summary = request.string("summary")
        val description = request.string("description")
        val diagnostics = current.text.takeIf { request.args["include"] == true }
        val includeSync = request.args["includeSync"] == true
        fun available() = !includeSync || (failure != null && current.snapshot === failure &&
            failure.owner == owner(row) && store.reportStillAvailable(failure))
        if (!available()) return result("expired")
        val context = current.history.takeIf { includeSync }
        val guided = current.ticket != null && kind == ProblemReport.Kind.PROBLEM
        val subject = ProblemReport.emailSubject(kind, summary)
        val log = current.log.takeIf { request.args["includeLog"] == true }
        val message = ProblemReport.emailBody(description, diagnostics, context, guided, log)
        when (action) {
            "copy" -> copy("$subject\n\n$message", R.string.report_problem_clip_label)
            "email" -> {
                try {
                    activity.startActivity(Intent(Intent.ACTION_SENDTO, Uri.parse("mailto:${ProblemReport.SUPPORT_EMAIL}"))
                        .putExtra(Intent.EXTRA_SUBJECT, subject).putExtra(Intent.EXTRA_TEXT, message))
                    result("opened")
                } catch (_: ActivityNotFoundException) {
                    result("noMail")
                }
            }
            "send" -> {
                if (activity.reportDraft?.getBoolean("locked") == true) return result("unconfirmed")
                if (includeSync && activity.reportDraft?.getBoolean("rejected") == true) return result("rejected")
                val email = request.string("email")
                val body = try {
                    ProblemReport.build(kind, summary, description, email, diagnostics, context, guided, log)
                } catch (invalid: ProblemReport.InvalidReport) {
                    val status = when {
                        invalid.field == ProblemReport.Field.CONTACT_EMAIL -> "email"
                        invalid.problem == ProblemReport.Problem.REQUIRED -> "required"
                        invalid.problem == ProblemReport.Problem.TOO_LONG -> "tooLong"
                        else -> "characters"
                    }
                    return complete(JSONObject().put("status", status).put("field", invalid.field.name), null)
                }
                val started = SystemClock.elapsedRealtime()
                val title = if (kind == ProblemReport.Kind.FEATURE) R.string.report_problem_kind_feature
                    else R.string.report_problem_title
                val disclosure = activity.getString(R.string.report_problem_disclosure)
                confirm(title, "$disclosure\n\n$subject\n$email\n\n$message") {
                    // Reserve the transport timeout before the bridge request expires.
                    if (!available()) result("expired")
                    else if (preview !== current || SystemClock.elapsedRealtime() - started > 275_000L ||
                        !current.flow.claim(includeSync)) complete(null, Error.CANCELLED)
                    else activity.lifecycleScope.launch {
                        // Only the native button can cross this boundary. A restored draft never retries.
                        val draft = activity.reportDraft
                        draft?.putBoolean("locked", true)
                        val state = withContext(Dispatchers.IO) { current.flow.deliver(body) }
                        if (state == ProblemReportFlow.State.SENT && activity.reportDraft === draft)
                            activity.reportDraft = null
                        if (state == ProblemReportFlow.State.REJECTED_CONTEXT) {
                            draft?.putBoolean("locked", false)
                            draft?.putBoolean("rejected", true)
                        }
                        activity.lifecycle.withResumed {
                            when (state) {
                                ProblemReportFlow.State.SENT -> complete(JSONObject().put("status", "sent")
                                    .apply { current.transport.reference?.let { put("reference", it) } }, null)
                                ProblemReportFlow.State.REJECTED_CONTEXT -> result("rejected")
                                else -> result("unconfirmed")
                            }
                        }
                    }
                }
            }
        }
    }

    companion object {
        /** Debug builds only: tests answer a confirmed send without the network. */
        @Volatile
        internal var transportForTesting: ((ByteArray) -> ProblemReportTransport.Result)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }
    }
}
