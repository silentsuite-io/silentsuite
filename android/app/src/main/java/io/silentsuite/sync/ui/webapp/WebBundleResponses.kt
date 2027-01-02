/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.content.Context
import android.webkit.ServiceWorkerClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.app.LocaleManagerCompat
import java.io.ByteArrayInputStream
import java.io.InputStream

/**
 * The bundle registers no service worker; one that appears anyway gets nothing.
 * A web profile keeps its client after the screen closes, so the client must not refer to a screen.
 */
internal object BlockedServiceWorkers : ServiceWorkerClient() {
    override fun shouldInterceptRequest(request: WebResourceRequest) = WebBundleResponses.blocked()
}

/** Responses for files of the bundled web app, shared by the web home and the web sign-in. */
internal object WebBundleResponses {
    /**
     * Tells a bundled page which language the app uses: the app's own choice, else the system's.
     * A comment preserves the exported HTML and its CSP script hashes.
     */
    fun languageMarker(context: Context): String = "<!--$LANGUAGE_MARKER${pageLanguage(context)}-->" +
        WebSettingsProtocol.phonePalette(context)?.let { "<!--android-accent:$it-->" }.orEmpty()

    const val LANGUAGE_MARKER = "android-web-language:"

    fun pageLanguage(context: Context): String {
        // Read the preferred language before Android falls back to matching native resources.
        val preferred = AppCompatDelegate.getApplicationLocales()[0]
            ?: LocaleManagerCompat.getSystemLocales(context)[0]
        return when (preferred?.language) {
            "de" -> "de"
            "it" -> "it"
            "ru" -> "ru"
            else -> "en"
        }
    }

    fun bundled(
        bundle: WebAppBundle, path: String, status: Int, reason: String,
        localOnly: Boolean = false,
        decorate: (InputStream) -> InputStream = { it },
    ): WebResourceResponse {
        val file = bundle.file(path) ?: return empty(404, "Not Found")
        val headers = HashMap<String, String>()
        headers["X-Content-Type-Options"] = "nosniff"
        headers["Referrer-Policy"] = "no-referrer"
        headers["Cache-Control"] = "no-store"
        file.contentSecurityPolicy?.let { headers["Content-Security-Policy"] = if (localOnly) withoutNetwork(it) else it }
        val stream = try { bundle.open(file) } catch (_: Exception) { return empty(404, "Not Found") }
        return WebResourceResponse(file.contentType, if (isText(file.contentType)) "utf-8" else null, status, reason, headers, decorate(stream))
    }

    /**
     * The same policy without any other address. The request policy cannot see a page's sockets, so this
     * is what keeps a document for the user's own server from opening one.
     */
    internal fun withoutNetwork(policy: String): String = policy.split(';').joinToString(";") { directive ->
        if (directive.trim().substringBefore(' ') == "connect-src") " connect-src 'self' data:" else directive
    }.trim()

    private fun isText(contentType: String) =
        contentType.startsWith("text/") || contentType == "application/json" || contentType == "image/svg+xml"

    fun blocked() = empty(403, "Forbidden")

    fun empty(status: Int, reason: String) = WebResourceResponse(
        "text/plain", "utf-8", status, reason,
        mapOf("Content-Security-Policy" to "default-src 'none'", "Cache-Control" to "no-store"),
        ByteArrayInputStream(ByteArray(0)),
    )
}
