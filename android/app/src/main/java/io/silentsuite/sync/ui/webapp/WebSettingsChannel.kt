/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.net.Uri
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Error
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Operation
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.io.InputStream
import java.io.SequenceInputStream
import java.net.URI
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

/**
 * One listener for one internal WebView. An Android-issued marker in the actual main-frame
 * HTML response ties commit callbacks to an asset response, even when two loads use the same URL.
 */
internal class WebSettingsChannel(
    private val view: WebView,
    private val bundle: WebAppBundle,
    private val row: ExactAccountIdentity,
    private val currentRow: () -> Boolean,
    private val actions: WebSettingsActions,
) {
    private data class Proof(val load: Long, val path: String, val marker: String)

    // Resource interception is on a background thread. Invalidate admission as soon as a
    // main-frame load reaches it, without waiting for the UI-thread navigation callback.
    private val loads = AtomicLong()
    private val served = AtomicReference<Proof?>()
    private var navigation = 0L
    private var routeRevision = 0L
    private var routePath: String? = null
    private var committed: Proof? = null
    private var resumed = false
    private var closed = false
    private var contactsWriterObserver: Job? = null

    fun register(scope: CoroutineScope) {
        WebViewCompat.addWebMessageListener(view, WebSettingsProtocol.BRIDGE, setOf(bundle.originUrl)) {
                sender, message, origin, mainFrame, reply ->
            if (sender === view && mainFrame && exactOrigin(origin) && message.type == WebMessageCompat.TYPE_STRING)
                receive(message.data, reply)
        }
        contactsWriterObserver = scope.launch {
            SystemSyncPolicy.contactsWriterChanges.drop(1).collect {
                if (path(view.url) == "/settings/experimental/") refresh()
            }
        }
    }

    /** Called for every main-frame request before the request policy decides its disposition. */
    fun startMainRequest(): Long {
        actions.invalidateReminders()
        return loads.incrementAndGet()
    }

    /** Called only after opening a manifest-selected HTML asset successfully. */
    fun markAssetResponse(load: Long, path: String, stream: InputStream): InputStream {
        if (path !in documentPaths || path == bundle.notFoundPath) return stream
        val proof = Proof(load, path, "android-settings-${UUID.randomUUID()}")
        served.updateAndGet { previous -> if (previous == null || previous.load < load) proof else previous }
        // A leading HTML comment preserves the doctype and leaves all hashed scripts unchanged.
        return SequenceInputStream("<!--${proof.marker}-->".byteInputStream(), stream)
    }

    fun navigationStarted() {
        actions.invalidateReminders()
        navigation++
        committed = null
        actions.invalidateNotesAttempt()
        actions.dismissConfirmation()
    }

    fun locationChanged(url: String) {
        val path = path(url)
        if (routePath == path) return
        val hadPath = routePath != null
        if (routePath == "/settings/android/") actions.leaveAndroidSettings()
        routePath = path
        if (hadPath) {
            actions.invalidateReminders()
            routeRevision++
            actions.invalidateNotesAttempt()
            actions.dismissConfirmation()
        }
    }

    fun navigationRefused() {
        navigationStarted()
        loads.incrementAndGet()
        served.set(null)
    }

    fun pageCommitted(url: String) {
        proofFor(url)?.let(::verifyDocument)
    }

    fun pageFinished(url: String) {
        val proof = proofFor(url) ?: return
        val expectedNavigation = navigation
        // Some WebViews miss the earlier visible-commit callback on a fast local load.
        // Wait for this finished main-frame document to be ready to draw.
        view.postVisualStateCallback(proof.load, object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) {
                if (navigation == expectedNavigation) verifyDocument(proof)
            }
        })
    }

    private fun proofFor(url: String): Proof? {
        if (closed) return null
        val callbackPath = path(url) ?: return null
        return served.get()?.takeIf {
            it.load == loads.get() &&
                (callbackPath == it.path || (it.path == bundle.startPath && callbackPath in protectedPaths))
        }
    }

    private fun verifyDocument(proof: Proof) {
        if (closed || served.get() !== proof || proof.load != loads.get()) return
        val expectedNavigation = navigation
        // The script confirms that the current document contains the marker from this response.
        // Unlike a URL-only check, an error page or network document at the same path cannot pass.
        view.evaluateJavascript(
            "(Array.from(document.childNodes).find(n => n.nodeType === 8 && n.data.startsWith('android-settings-')) || {}).data"
        ) { result ->
            if (!closed && result == JSONObject.quote(proof.marker) && navigation == expectedNavigation &&
                proof.load == loads.get() && isShippedPage(view.url, documentPaths) && currentRow() &&
                served.compareAndSet(proof, null)) {
                committed = proof
                refresh()
            }
        }
    }

    fun resume() {
        resumed = true
        actions.resume()
        refresh()
    }

    fun pause() {
        actions.invalidateReminders()
        resumed = false
        actions.invalidateNotesAttempt()
        actions.dismissConfirmation()
    }

    fun close() {
        closed = true
        contactsWriterObserver?.cancel()
        navigationRefused()
        runCatching { WebViewCompat.removeWebMessageListener(view, WebSettingsProtocol.BRIDGE) }
    }

    private fun refresh() {
        val document = committed ?: return
        if (admitted(document, settingsOnly = false))
            view.evaluateJavascript("window.dispatchEvent(new Event('focus'))", null)
    }

    private fun receive(raw: String?, reply: JavaScriptReplyProxy) {
        if (closed) return
        val (id, request) = raw?.let(WebSettingsProtocol::decode) ?: return
        val document = committed
        // A logout message can reach Android just after the client switched back to login.
        // This path can only destroy the sending profile's schedule, never publish or read it.
        if (request?.operation == Operation.revokeReminders && document != null &&
            loads.get() == document.load && isShippedPage(view.url, documentPaths) && currentRow()) {
            actions.revokeReminders(row)
            send(reply, id)
            return
        }
        val settingsOnly = request?.operation?.settingsOnly ?: true
        if (document != null && loads.get() == document.load && isShippedPage(view.url, protectedPaths) && !currentRow()) {
            send(reply, id, error = Error.STALE)
            return
        }
        if (document == null || !admitted(document, settingsOnly)) {
            send(reply, id, error = Error.UNAVAILABLE)
            return
        }
        if (request == null) {
            send(reply, id, error = Error.INVALID)
            return
        }
        if (request.operation == Operation.refreshAfterInvitation && path(view.url) != "/settings/sharing/") {
            send(reply, id, error = Error.UNAVAILABLE)
            return
        }
        if (request.operation.transfer && path(view.url) != "/settings/android/") {
            send(reply, id, error = Error.UNAVAILABLE)
            return
        }
        val androidSettings = path(view.url) == "/settings/android/"
        if (request.operation.syncRepair && (!androidSettings || !actions.repairsEnabled(row))) {
            send(reply, id, error = Error.UNAVAILABLE)
            return
        }
        val pinRoute = request.operation.transfer || request.operation.syncRepair || request.operation == Operation.beginNotesHandoff ||
            request.operation == Operation.openIntegrationPermissions || request.operation == Operation.readAccountSettings
        val pinnedPath = if (pinRoute) path(view.url) else null
        val pinnedRevision = routeRevision
        val allowed = {
            admitted(document, settingsOnly) &&
                (pinnedPath == null || (pinnedPath == path(view.url) && pinnedRevision == routeRevision)) &&
                (!request.operation.syncRepair || actions.repairsEnabled(row))
        }
        actions.run(row, request, androidSettings, allowed) { result, error ->
            if (allowed()) send(reply, id, result, error)
        }
    }

    private fun admitted(document: Proof, settingsOnly: Boolean): Boolean {
        if (closed || !resumed || committed !== document || loads.get() != document.load) return false
        val allowedPaths = if (settingsOnly) settingsPaths else protectedPaths
        return isShippedPage(view.url, allowedPaths) && currentRow()
    }

    private fun isShippedPage(url: String?, paths: Set<String>): Boolean {
        val path = path(url) ?: return false
        return path in paths && bundle.file(path)?.contentType == "text/html"
    }

    private fun exactOrigin(uri: Uri): Boolean =
        WebAppRequestPolicy.Origin.of(uri.toString()) == bundle.origin

    private fun path(url: String?): String? {
        if (url == null || WebAppRequestPolicy.Origin.of(url) != bundle.origin) return null
        return runCatching { URI(url).rawPath }.getOrNull()
    }

    private fun send(reply: JavaScriptReplyProxy, id: String, result: JSONObject? = null, error: Error? = null) {
        val response = WebSettingsProtocol.reply(id, result, error) ?: return
        // The frame can disappear between admission and posting the reply.
        if (BuildConfig.DEBUG) replyObserverForTesting?.invoke(id)
        runCatching { reply.postMessage(response) }
    }

    // Login swaps to an app route in the same document. Its verified HTML can establish
    // provenance, while admitted() still requires a protected live route for every command.
    private val documentPaths = protectedPaths + bundle.startPath

    companion object {
        @Volatile
        internal var replyObserverForTesting: ((String) -> Unit)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        private val settingsPaths = setOf("/settings/", "/settings/account/", "/settings/security/",
            "/settings/sharing/", "/settings/experimental/", "/settings/android/")
        private val protectedPaths = settingsPaths + setOf("/calendar/", "/tasks/", "/contacts/", "/notes/")
    }
}
