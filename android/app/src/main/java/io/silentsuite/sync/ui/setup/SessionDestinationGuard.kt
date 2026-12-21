/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.setup

import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.Interceptor
import okhttp3.Response
import java.io.IOException

/**
 * Refuses every request outside one server's base before it leaves the app.
 *
 * A restored session talks to the server embedded in its saved data, whatever URL the client
 * was created with, so the destination must be enforced on each request. Redirects are refused
 * too; build the client with redirects disabled so this sees every hop.
 */
internal class SessionDestinationGuard(
    base: HttpUrl,
    // Plain HTTP only for local JVM tests against MockWebServer.
    private val httpsOnly: Boolean = true,
) : Interceptor {
    private val scheme = base.scheme
    private val host = base.host
    private val port = base.port
    private val path = base.encodedPath

    fun allows(url: HttpUrl): Boolean =
        (url.isHttps || !httpsOnly) && url.scheme == scheme && url.host == host && url.port == port && url.encodedPath.startsWith(path) &&
            url.encodedUsername.isEmpty() && url.encodedPassword.isEmpty()

    override fun intercept(chain: Interceptor.Chain): Response {
        if (!allows(chain.request().url)) throw IOException("Destination refused")
        val response = chain.proceed(chain.request())
        if (response.isRedirect) {
            response.close()
            throw IOException("Redirect refused")
        }
        return response
    }

    companion object {
        /** HTTPS only, no user info, query or fragment; the path keeps a trailing slash for relative joins. */
        fun canonicalBase(server: String): HttpUrl? {
            val url = server.trim().toHttpUrlOrNull() ?: return null
            if (!url.isHttps || url.encodedUsername.isNotEmpty() || url.encodedPassword.isNotEmpty() ||
                url.encodedQuery != null || url.encodedFragment != null) return null
            if (url.port !in 1..65535) return null
            return if (url.encodedPath.endsWith("/")) url else url.newBuilder().addPathSegment("").build()
        }
    }
}
