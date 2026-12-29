/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import io.silentsuite.sync.ui.setup.SessionDestinationGuard
import okhttp3.Authenticator
import okhttp3.ConnectionPool
import okhttp3.CookieJar
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URI
import java.util.concurrent.TimeUnit

/** The server comes from the Android account. A bundled page cannot choose another origin or base path. */
internal class CustomSyncServer private constructor(val base: HttpUrl) {
    val api = base.newBuilder().addPathSegment("api").addPathSegment("v1").addPathSegment("").build()
    val destination = SessionDestinationGuard(api)

    /** Apply after Android has installed its trust manager and any KeyChain selection. */
    fun restrict(client: OkHttpClient): OkHttpClient = client.newBuilder()
        .followRedirects(false)
        .followSslRedirects(false)
        // Nothing is sent twice by itself, so a connection the server has closed meanwhile would fail its next
        // call. Many self-hosted servers close idle ones after 2 to 5 seconds: let go of them before that.
        .retryOnConnectionFailure(false)
        .connectionPool(ConnectionPool(5, 1, TimeUnit.SECONDS))
        .cookieJar(CookieJar.NO_COOKIES)
        .authenticator(Authenticator.NONE)
        .cache(null)
        .callTimeout(30, TimeUnit.SECONDS)
        .apply { interceptors().add(0, destination) }
        .build()

    // SDK CollectionManagerOnline.list is a read, despite using POST. Only Android supplies
    // the endpoint and headers. The same selection can never become a collection creation.
    fun listCollections(message: ByteArray, limit: Int): Request {
        require(limit > 0 && message.isNotEmpty())
        val url = api.newBuilder().addPathSegments("collection/list_multi/")
            .addQueryParameter("limit", limit.toString()).build()
        return Request.Builder().url(url)
            .header("Accept", "application/msgpack")
            .post(message.toRequestBody("application/msgpack".toMediaType()))
            .build()
    }

    /** Compare the server recorded in a restored account before using it. */
    fun matches(server: String) = parse(server) == base

    companion object {
        fun fromAccount(server: String, bundle: WebAppBundle): CustomSyncServer? =
            fromAccount(server, bundle.connectOrigins + bundle.origin + bundle.syncServerOrigin)

        /** An address the user typed: its whole path is the server's, with or without a last slash. */
        fun fromInput(server: String, hosted: Set<WebAppRequestPolicy.Origin>): CustomSyncServer? =
            server.trim().let { fromAccount(if (it.endsWith('/')) it else "$it/", hosted) }

        /**
         * The address stored with an Android account. The SDK joins `api/v1/` to it, which drops a last
         * segment without a slash, so an account stored as `/sync` has always used the server above it.
         */
        internal fun fromAccount(server: String, hosted: Set<WebAppRequestPolicy.Origin>): CustomSyncServer? {
            val base = parse(server) ?: return null
            // A different port or prefix on a hosted name does not make it a customer server.
            if (hosted.any { it.host.trimEnd('.') == base.host.trimEnd('.') }) return null
            return CustomSyncServer(base)
        }

        // Check before normalization. The SDK and OkHttp must agree on every prefix segment.
        private fun parse(server: String): HttpUrl? {
            val raw = runCatching { URI(server) }.getOrNull() ?: return null
            if (raw.isOpaque || raw.rawAuthority.isNullOrEmpty() || raw.rawUserInfo != null ||
                raw.rawAuthority.endsWith(':') || '%' in raw.rawAuthority) return null
            val path = raw.rawPath.orEmpty()
            if ("//" in path || path.split('/').any { it == "." || it == ".." }) return null
            if (path.any { it !in 'a'..'z' && it !in 'A'..'Z' && it !in '0'..'9' && it !in "/-._~" }) return null
            val base = SessionDestinationGuard.canonicalBase(server) ?: return null
            if (base.host.endsWith('.') || base.encodedPath != path.trimEnd('/') + "/")
                return null
            return if (path.isEmpty() || path.endsWith('/')) base else base.resolve("../")
        }
    }
}
