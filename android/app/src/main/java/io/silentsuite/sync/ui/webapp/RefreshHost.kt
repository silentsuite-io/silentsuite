/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.accounts.OnAccountsUpdateListener
import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.annotation.MainThread
import androidx.annotation.VisibleForTesting
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.silentsuite.sync.SavedSignIn
import io.silentsuite.sync.SavedValue
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.ExactAccountIdentity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.File
import java.time.ZoneId
import java.util.UUID

/**
 * Background refresh (Settings > Experimental, off by default): while no web activity exists, a
 * headless view of the web home's own profile loads the UI-less refresh document, which keeps the
 * offline copy and, where one is already stored, the reminder schedule current for types shown
 * "In SilentSuite". It uploads nothing, changes no queue entry and writes no phone row.
 *
 * The document runs in the real profile because the offline copy lives there, so its authority is
 * a run lease from [RefreshAdmission] bound to this view's current document, re-checked with the
 * account row and profile generation on every operation. Its channel is not the visible settings
 * channel, and visible views never load the document. Main thread only.
 */
@MainThread
internal object RefreshHost {
    const val PATH = "/background-refresh/"
    const val CHANNEL = "silentsuiteRefresh"
    private val TOKEN = Regex("[A-Za-z0-9_-]{43}")
    private val DIGEST = Regex("[0-9a-f]{64}")

    private val main = Handler(Looper.getMainLooper())
    private val admission = RefreshAdmission({ SystemClock.elapsedRealtime() })
    private var runs = 0L
    private var documents = 0L
    @VisibleForTesting internal var active: Run? = null
        private set
    /** Makes the next view fail after it is built, before its profile is set. */
    @VisibleForTesting @Volatile internal var webViewFailsForTesting = false
    @VisibleForTesting internal var viewsDestroyedForTesting = 0

    fun logFile(context: Context) = File(context.noBackupFilesDir, "background-refresh.log")

    /** A web activity starting: the run ends before the activity's page loads. Main thread. */
    fun cancelRun() {
        active?.finish(RefreshPolicy.HostCode.CANCELLED.code)
        admission.revoke()
    }

    /** Sign-out, account replacement or the switch going off. Any thread. */
    fun cancel(context: Context, keepLog: Boolean = true) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            main.post { cancel(context, keepLog) }
            return
        }
        active?.finish(RefreshPolicy.HostCode.CANCELLED.code, keepLog)
        admission.revoke()
        if (!keepLog) SyncProbeLog(logFile(context)).delete()
    }

    /** Types the account shows "In SilentSuite" only (never synced to the phone), lower case. */
    internal fun webTypes(context: Context, row: ExactAccountIdentity): Set<String> = runCatching {
        val snapshot = SystemSyncPolicy(context).read(Account(row.name, row.type), row.creationId) ?: return@runCatching emptySet()
        snapshot.types.filterValues { it.mode == SystemSyncPolicy.Mode.WEB_ONLY }.keys.mapTo(HashSet()) { it.name.lowercase() }
    }.getOrDefault(emptySet())

    private fun homeProfile(context: Context, row: ExactAccountIdentity): WebCalendarProfile? =
        WebCalendar.get().enabledProfile(row)?.takeIf { it.state == WebCalendarProfileState.ACTIVE && WebHome.canOpen(context, row) }

    /** Starts one run when [RefreshPolicy.start] allows it; [done] runs once when it ends. */
    fun start(context: Context, done: () -> Unit): RefreshPolicy.Start {
        val app = context.applicationContext
        val on = BackgroundRefresh.enabled(app)
        val rows = if (on) EngineHost.eligibleRows(app).filter { homeProfile(app, it) != null } else emptyList()
        val types = rows.singleOrNull()?.let { webTypes(app, it) }.orEmpty()
        val decision = RefreshPolicy.start(on, EngineHost.webActivityCount, active != null || EngineHost.active != null,
            rows.size, types.size)
        if (decision != RefreshPolicy.Start.RUN) return decision
        val row = rows.single()
        val profile = homeProfile(app, row) ?: return RefreshPolicy.Start.NOT_ELIGIBLE
        Run(app, row, profile, ++runs, done).also { active = it }.begin()
        return decision
    }

    internal class Run(
        private val context: Context, val row: ExactAccountIdentity, private val profile: WebCalendarProfile,
        private val number: Long, private val done: () -> Unit,
    ) {
        private val startedAt = System.currentTimeMillis()
        private val startedWall = SystemClock.elapsedRealtime()
        private val startedCpu = Process.getElapsedCpuTime()
        private val scope = CoroutineScope(Dispatchers.Main + SupervisorJob())
        private val owner = ReminderDelivery.Owner(row, profile.name)
        @VisibleForTesting internal var view: WebView? = null
            private set
        // This view's document instance; a reload or navigation would be a second one.
        private val document = ++documents
        private var pageStarted = false
        private var replies: JavaScriptReplyProxy? = null
        /** The document redeemed its token (tests wait for this before acting mid-run). */
        @VisibleForTesting internal val adopted get() = replies != null
        private var batch: Batch? = null
        @Volatile private var finished = false
        private val timeout = Runnable { finish(RefreshPolicy.HostCode.TIMEOUT.code) }
        /** Removing or replacing the row ends the run at once, not only at its next operation or timeout. */
        private val accounts = OnAccountsUpdateListener { if (!rowCurrent()) finish(RefreshPolicy.HostCode.CANCELLED.code) }

        private class Batch(val id: String, val type: Type, val revision: Long, val count: Int, val limited: Boolean) {
            val entries = mutableListOf<ReminderEntry>()
        }

        private fun binding() = RefreshAdmission.Binding(profile.name, row, profile.generation, number, document)

        /** A started sign-out of this row refuses every later operation, before its cleanup runs. */
        private fun signingOut() = runCatching { DeviceSignOut.readMarker(context)?.row == row }.getOrDefault(true)

        private fun rowCurrent() = runCatching { EngineHost.eligibleRows(context).contains(row) }.getOrDefault(false)

        /** Row, profile generation and choice unchanged, and no web activity: else the run ends. */
        private fun current(): Boolean = !finished && EngineHost.webActivityCount == 0 && BackgroundRefresh.enabled(context) &&
            !signingOut() && rowCurrent() && runCatching { homeProfile(context, row) == profile }.getOrDefault(false)

        @SuppressLint("SetJavaScriptEnabled")
        fun begin() {
            main.postDelayed(timeout, RefreshPolicy.HOST_TIMEOUT_MS)
            runCatching { AccountManager.get(context).addOnAccountsUpdatedListener(accounts, main, false, arrayOf(row.type)) }
            // The web home's own bundle (device tests serve their fixture there, debug builds only).
            val bundle = WebCalendar.get().bundle() ?: return finish(RefreshPolicy.HostCode.NO_BUNDLE.code)
            if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE) ||
                !WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER))
                return finish(RefreshPolicy.HostCode.UNAVAILABLE.code)
            val created = try {
                WebView(context).also {
                    // Kept before anything else can fail, so finish() destroys it on every path.
                    view = it
                    if (webViewFailsForTesting) throw IllegalStateException("test")
                    WebViewCompat.setProfile(it, profile.name)
                }
            } catch (_: RuntimeException) {
                // A missing, disabled or updating WebView package throws here.
                return finish(RefreshPolicy.HostCode.UNAVAILABLE.code)
            }
            val policy = WebAppRequestPolicy(bundle.origin, bundle.connectOrigins, bundle.paths)
            created.settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                allowFileAccess = false
                allowContentAccess = false
            }
            created.webViewClient = object : WebViewClient() {
                // WebView asks here for every navigation the document starts, a reload included, so
                // refusing it means onPageStarted never sees one: the attempt itself ends the run, or it
                // would hold the job until the host timeout. Posted, so the view is not destroyed
                // inside its own navigation check.
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    if (view === this@Run.view) main.post { finish(RefreshPolicy.HostCode.CANCELLED.code) }
                    return true
                }
                override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
                    // A reload or navigation is a new document: it never inherits the lease.
                    if (pageStarted) return finish(RefreshPolicy.HostCode.CANCELLED.code)
                    pageStarted = true
                }
                override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
                    if (request.isForMainFrame && request.url.path != PATH) return WebBundleResponses.blocked()
                    return when (val decision = policy.request(request.url.toString(), request.method, request.isForMainFrame)) {
                        is WebAppRequestPolicy.Request.Bundled -> WebBundleResponses.bundled(bundle, decision.path, 200, "OK")
                        WebAppRequestPolicy.Request.Network -> null
                        WebAppRequestPolicy.Request.NotFound -> WebBundleResponses.empty(404, "Not Found")
                        WebAppRequestPolicy.Request.MethodNotAllowed -> WebBundleResponses.empty(405, "Method Not Allowed")
                        WebAppRequestPolicy.Request.Blocked -> WebBundleResponses.blocked()
                    }
                }
                // Unhandled, a renderer the system killed (memory pressure) would end the whole app
                // process, skipping the job callback and the log line. Only this run ends.
                override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
                    if (view === this@Run.view) finish(RefreshPolicy.HostCode.RENDERER_GONE.code, rendererGone = true)
                    return true
                }
            }
            WebViewCompat.addWebMessageListener(created, CHANNEL, setOf(bundle.originUrl)) { source, message, origin, isMainFrame, reply ->
                if (finished || source !== view || !isMainFrame || Uri.parse(source.url ?: "").path != PATH ||
                    WebAppRequestPolicy.Origin.of(origin.toString()) != bundle.origin) return@addWebMessageListener
                val request = runCatching { JSONObject(message.data ?: "") }.getOrNull() ?: return@addWebMessageListener
                val op = request.optString("op")
                if (op == "adopt") return@addWebMessageListener adopt(request.optString("token"), reply)
                // Every later operation: same document, same reply path, live lease, unchanged row.
                if (reply !== replies || !admission.holds(request.optString("lease"), binding()) || !current())
                    return@addWebMessageListener reply.postMessage(JSONObject().put("ok", false).toString())
                when (op) {
                    "beginReminders", "stageReminder", "commitReminders" -> reminders(op, request, reply)
                    "report" -> report(request.optJSONObject("result"))
                    else -> reply.postMessage(JSONObject().put("ok", false).toString())
                }
            }
            val token = admission.issue(binding())
            created.loadUrl(bundle.originUrl + PATH + "#t=" + token)
        }

        private fun adopt(token: String, reply: JavaScriptReplyProxy) {
            fun refuse() {
                reply.postMessage(JSONObject().put("ok", false).toString())
                finish(RefreshPolicy.HostCode.REFUSED.code)
            }
            if (replies != null || !TOKEN.matches(token)) return refuse()
            val lease = admission.redeem(token, binding()) { current() } ?: return refuse()
            replies = reply
            scope.launch {
                val session = withContext(Dispatchers.IO) { sharedRowSession(context, row) } ?: return@launch refuse()
                val secret = withContext(Dispatchers.IO) {
                    runCatching { SavedSignIn.webSecret(AccountManager.get(context), Account(row.name, row.type), row.creationId, profile.secretBinding) }
                        .getOrDefault(SavedValue.Unavailable)
                }
                if (secret === SavedValue.Unavailable) return@launch refuse()
                val (binding, reminders) = withContext(ReminderDelivery.writer) {
                    runCatching { WebOfflineBinding.read(context, profile) }.getOrNull() to reminderRevisions()
                }
                // The offline admission in the page needs the binding; without it nothing is eligible.
                if (binding == null || !admission.holds(lease, binding()) || !current()) return@launch refuse()
                val types = webTypes(context, row)
                reply.postMessage(JSONObject().put("ok", true).put("lease", lease).put("session", session)
                    .apply { if (secret is SavedValue.Value) put("sessionSecret", secret.text) }
                    .put("offlineBinding", binding).put("types", org.json.JSONArray(types.sorted()))
                    .put("reminders", reminders).put("maxPages", RefreshPolicy.MAX_PAGES)
                    .put("deadlineMs", RefreshPolicy.DEADLINE_MS).toString())
            }
        }

        /** "<installation>:<revision>" per type whose stored schedule the host may replace, else "". */
        private fun reminderRevisions(): JSONObject {
            val result = JSONObject()
            val types = webTypes(context, row)
            for (type in listOf(Type.CALENDAR, Type.TASKS)) {
                val name = type.name.lowercase()
                val value = runCatching {
                    val id = owner.installation(context)
                    val revision = id?.let { ReminderDelivery.revision(context, owner, type) }
                    val stored = id?.let { ReminderStorage(context, it, type.name).read()?.modeRevision }
                    if (RefreshPolicy.remindersReplaceable(name, name in types, id != null, stored, revision)) "$id:$revision" else ""
                }.getOrDefault("")
                result.put(name, value)
            }
            return result
        }

        private fun reminders(op: String, request: JSONObject, reply: JavaScriptReplyProxy) {
            val lease = request.optString("lease")
            scope.launch {
                val result = runCatching {
                    withContext(ReminderDelivery.writer) {
                        fun valid() = admission.holds(lease, binding()) && !finished && !signingOut()
                        check(valid())
                        when (op) {
                            "beginReminders" -> {
                                val type = Type.valueOf(request.getString("type").uppercase())
                                check(type == Type.CALENDAR || type == Type.TASKS)
                                val id = checkNotNull(owner.installation(context))
                                val revision = checkNotNull(ReminderDelivery.revision(context, owner, type))
                                // Only a schedule the open app already stored is replaced, whole.
                                check(ReminderStorage(context, id, type.name).read()?.modeRevision == revision)
                                check(request.getString("revision") == "$id:$revision")
                                val count = request.getInt("count")
                                check(count in 0..ReminderSchedule.MAX)
                                batch = Batch(id, type, revision, count, request.getBoolean("limited"))
                            }
                            "stageReminder" -> {
                                val active = checkNotNull(batch)
                                check(active.entries.size < active.count && request.getInt("index") == active.entries.size)
                                val item = request.getString("item")
                                val slot = request.getString("slot")
                                val wall = request.getString("wall")
                                check(DIGEST.matches(item) && DIGEST.matches(slot) && wall.length <= 23)
                                val entry = ReminderEntry(item, slot, request.getLong("at"), request.getString("title"),
                                    wall, request.getLong("offset"))
                                val now = System.currentTimeMillis()
                                check(entry.at in (now - ReminderSchedule.GRACE - 60_000)..(now + ReminderSchedule.HORIZON))
                                check(entry.inZone(ZoneId.systemDefault()).at == entry.at)
                                active.entries.add(entry)
                            }
                            else -> {
                                val active = checkNotNull(batch)
                                batch = null
                                check(active.entries.size == active.count)
                                check(ReminderStorage(context, active.id, active.type.name).read()?.modeRevision == active.revision)
                                ReminderDelivery.replace(context, owner, active.id, active.type, active.revision, "",
                                    active.entries, active.limited) {
                                    valid() && ReminderStorage(context, active.id, active.type.name).read()?.modeRevision == active.revision
                                }
                            }
                        }
                    }
                }
                if (result.isFailure) batch = null
                if (!finished) reply.postMessage(JSONObject().put("ok", result.isSuccess).toString())
            }
        }

        private fun report(result: JSONObject?) {
            val parsed = result?.let { runCatching { parse(it) }.getOrNull() }?.takeIf(RefreshPolicy::valid)
                ?: return finish("failed")
            finish(parsed.code, counts = RefreshPolicy.TYPES.map { type ->
                parsed.types.getValue(type).let { SyncProbePolicy.Counts(0, it.pages, 0, it.omitted) }
            })
        }

        private fun parse(json: JSONObject): RefreshPolicy.Report {
            val types = json.getJSONObject("types")
            return RefreshPolicy.Report(json.getString("code"), json.getLong("wallMs"),
                types.keys().asSequence().associateWith { type ->
                    types.getJSONObject(type).let { RefreshPolicy.TypeResult(it.getString("state"), it.getInt("pages"), it.getInt("omitted")) }
                })
        }

        /**
         * Ends the run once: lease revoked, view destroyed, one log line (no cursors), job told.
         * After [rendererGone] the view only takes destroy(): any other call on it is undefined.
         */
        fun finish(
            code: String, keepLog: Boolean = true, counts: List<SyncProbePolicy.Counts> = SyncProbeLog.zeroCounts(),
            rendererGone: Boolean = false,
        ) {
            if (finished) return
            finished = true
            main.removeCallbacks(timeout)
            runCatching { AccountManager.get(context).removeOnAccountsUpdatedListener(accounts) }
            admission.revoke()
            batch = null
            scope.cancel()
            view?.let { v ->
                if (!rendererGone) {
                    runCatching { WebViewCompat.removeWebMessageListener(v, CHANNEL) }
                    v.stopLoading()
                }
                // Destroyed only: the profile is the web home's own and is never wiped here.
                v.destroy()
                viewsDestroyedForTesting++
            }
            view = null
            if (active === this) active = null
            val log = SyncProbeLog(logFile(context))
            if (keepLog && rowCurrent()) runCatching {
                log.append(row, SyncProbeLog.Run(startedAt, code, SystemClock.elapsedRealtime() - startedWall,
                    Process.getElapsedCpuTime() - startedCpu, counts), emptyMap())
            }.onFailure { Logger.log.warning("Background refresh log not written: ${it.javaClass.name}") }
            else log.delete()
            done()
        }
    }
}
