/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.Context
import android.webkit.WebView
import androidx.annotation.MainThread
import androidx.annotation.WorkerThread
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import io.silentsuite.sync.AccountSessionStore
import io.silentsuite.sync.EtebaseClientCertificates
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.SessionRenewalInterceptor
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.settings.AppPreferences
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.TimeoutCancellationException
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okio.Buffer
import okio.BufferedSource
import org.json.JSONObject
import java.io.IOException
import java.util.concurrent.TimeUnit

/**
 * Carries the bundled page's calls to the user's own server over Android's HTTPS client, so the
 * app's certificate trust, client certificates and session renewal apply to them unchanged.
 *
 * The page sends a method, a path from [CustomServerProtocol] and a body. It cannot choose the
 * server, see the access token or follow a redirect. The row, its session and its sign-out state are
 * read again for each call and before each answer. Only a document the Settings channel verified
 * ([documentLoad]) is answered, and a navigation ends its calls. A call is sent once: a lost answer
 * is reported as a network failure and never repeated here.
 *
 * All channel state is used on the main thread only.
 */
internal class CustomServerTransport(
    private val view: WebView,
    private val bundle: WebAppBundle,
    private val row: ExactAccountIdentity,
    private val scope: CoroutineScope,
    /** The verified document on screen, or null. */
    private val documentLoad: () -> Long?,
    private val currentRow: () -> Boolean,
    /** Whether that document is the empty start page, which alone may ask for the account's keys. */
    private val onStartPage: () -> Boolean,
) {
    private val context: Context = view.context.applicationContext
    private val calls = LinkedHashMap<String, Exchange>()
    private val clients = Clients()
    private var bound: Bound? = null
    private var waiting: Pair<String, JavaScriptReplyProxy>? = null
    private var seededLoad = -1L
    private var resumed = false
    private var closed = false

    private class Bound(val load: Long, val admission: CustomServerHome.Admission)

    private class Exchange(val id: String, val bound: Bound, val reply: JavaScriptReplyProxy) {
        var method = ""
        var path = ""
        var query = ""
        var accept: String? = null
        var type: String? = null
        var body: CustomServerProtocol.Body? = null
        var held = 0
        var job: Job? = null
        @Volatile var call: Call? = null
        var receipt: Pair<Int, CompletableDeferred<Unit>>? = null
    }

    @MainThread
    fun register() {
        WebViewCompat.addWebMessageListener(view, CustomServerProtocol.BRIDGE, setOf(bundle.originUrl)) {
                sender, message, origin, mainFrame, reply ->
            if (sender === view && mainFrame && message.type == WebMessageCompat.TYPE_STRING &&
                WebAppRequestPolicy.Origin.of(origin.toString()) == bundle.origin) receive(message.data, reply)
        }
    }

    @MainThread
    fun resume() {
        resumed = true
        clients.foreground(true)
    }

    @MainThread
    fun pause() {
        resumed = false
        clients.foreground(false)
    }

    /** The document that asked is gone or going. */
    @MainThread
    fun navigationStarted() {
        waiting = null
        bound = null
        cancelAll()
    }

    /** The Settings channel verified the document: answer the page that asked before that. */
    @MainThread
    fun documentVerified() {
        val (id, reply) = waiting ?: return
        waiting = null
        bind(id, reply)
    }

    @MainThread
    fun close() {
        closed = true
        navigationStarted()
        runCatching { WebViewCompat.removeWebMessageListener(view, CustomServerProtocol.BRIDGE) }
        clients.close()
    }

    private fun cancelAll() {
        calls.values.toList().forEach(::drop)
        calls.clear()
    }

    private fun drop(exchange: Exchange) {
        exchange.job?.cancel()
        exchange.call?.cancel()
    }

    @MainThread
    private fun receive(raw: String?, reply: JavaScriptReplyProxy) {
        if (closed || raw == null || raw.length > CustomServerProtocol.MAX_FRAME) return
        val frame = runCatching { JSONObject(raw) }.getOrNull() ?: return
        val id = frame.optString("id")
        if (frame.optInt("v") != CustomServerProtocol.VERSION || !CustomServerProtocol.validId(id)) return
        when (frame.optString("op")) {
            // The page can run before its document is verified. It is answered once, after that.
            "bind" -> if (documentLoad() != null) bind(id, reply) else waiting = id to reply
            "adopt" -> adopt(id, reply)
            "open" -> open(id, frame, reply)
            "data" -> data(id, frame)
            "ack" -> calls[id]?.receipt?.let { (seq, receipt) -> if (frame.optInt("seq", -1) == seq) receipt.complete(Unit) }
            "cancel" -> calls.remove(id)?.let(::drop)
        }
    }

    private fun bind(id: String, reply: JavaScriptReplyProxy) {
        val load = documentLoad()
        if (load == null || !currentRow()) return post(reply, id, "error") { put("code", REFUSED) }
        scope.launch {
            val admission = try {
                withContext(Dispatchers.IO) { CustomServerHome.admit(context, row, bundle) }
            } catch (_: IOException) {
                // The session can't be opened right now. The page asks again every second for a while.
                return@launch
            }
            if (closed || documentLoad() != load) return@launch
            if (admission == null || !currentRow()) return@launch post(reply, id, "error") { put("code", REFUSED) }
            bound = Bound(load, admission)
            post(reply, id, "bound") {
                put("server", admission.server.base.toString())
                put("username", admission.username)
                put("pubkey", CustomServerProtocol.encodeChunk(admission.pubkey))
            }
        }
    }

    /** The bound document, while it is still the verified one of the row. */
    private fun current(): Bound? = bound?.takeIf { !closed && documentLoad() == it.load && currentRow() }

    private fun adopt(id: String, reply: JavaScriptReplyProxy) {
        val bound = current()
        if (bound == null || !resumed || seededLoad == bound.load || !onStartPage() || !vacant(id))
            return post(reply, id, "error") { put("code", REFUSED) }
        seededLoad = bound.load
        val exchange = Exchange(id, bound, reply)
        calls[id] = exchange
        exchange.job = start(exchange) {
            val seed = runCatching { CustomServerHome.admit(context, row, bundle) }.getOrNull()
                ?.takeIf { it.sameAccount(bound.admission) }
                ?.let { CustomServerHome.seed(it) }?.toByteArray(Charsets.US_ASCII)
            if (seed == null) {
                // Nothing was handed over, so this document may ask again.
                withContext(Dispatchers.Main) { if (seededLoad == bound.load) seededLoad = -1 }
                return@start end(exchange, REFUSED)
            }
            answer(exchange, 200, null, null, Buffer().write(seed))
        }
    }

    private fun vacant(id: String) = id !in calls && calls.size < CustomServerProtocol.MAX_ACTIVE

    private fun open(id: String, frame: JSONObject, reply: JavaScriptReplyProxy) {
        // A repeated ID may name a call that was already sent, so that call is left alone.
        if (id in calls) return
        val bound = current()
        val method = frame.optString("method")
        val path = frame.optString("path")
        val query = frame.optString("query")
        val accept = frame.optString("accept").ifEmpty { null }
        val type = frame.optString("type").ifEmpty { null }
        val size = frame.optInt("size", -1)
        val held = calls.values.sumOf { it.held }
        if (bound == null || !vacant(id) || size !in 0..CustomServerProtocol.MAX_REQUEST ||
            held + size > CustomServerProtocol.MAX_HELD || (method == "GET" && size > 0) ||
            !CustomServerProtocol.validType(accept) || !CustomServerProtocol.validType(type) ||
            CustomServerProtocol.url(bound.admission.server, method, path, query) == null)
            return post(reply, id, "error") { put("code", REFUSED) }
        val exchange = Exchange(id, bound, reply).also {
            it.method = method
            it.path = path
            it.query = query
            it.accept = accept
            it.type = type
            it.body = CustomServerProtocol.Body(size)
            it.held = size
        }
        calls[id] = exchange
        if (size == 0) send(exchange) else post(reply, id, "ready")
    }

    private fun data(id: String, frame: JSONObject) {
        val exchange = calls[id] ?: return
        val body = exchange.body
        val seq = frame.optInt("seq", -1)
        if (body == null || exchange.job != null || !body.add(seq, frame.optString("data"))) return fail(exchange, REFUSED)
        if (body.complete) send(exchange) else post(exchange.reply, id, "ack") { put("seq", seq) }
    }

    private fun send(exchange: Exchange) {
        exchange.job = start(exchange) {
            // Everything the user can change meanwhile is read here, right before the call.
            val admission = CustomServerHome.admit(context, row, bundle)?.takeIf { it.sameAccount(exchange.bound.admission) }
                ?: return@start end(exchange, REFUSED)
            val request = request(exchange, admission) ?: return@start end(exchange, REFUSED)
            val lease = clients.lease(admission)
            try {
                val call = lease.http.newCall(request)
                exchange.call = call
                // A cancel from before the call existed.
                ensureActive()
                call.execute().use { response -> answer(exchange, admission, response) }
            } finally {
                exchange.call = null
                clients.giveBack(lease)
            }
        }
    }

    private fun request(exchange: Exchange, admission: CustomServerHome.Admission): Request? {
        val url = CustomServerProtocol.url(admission.server, exchange.method, exchange.path, exchange.query) ?: return null
        val bytes = exchange.body?.toByteArray() ?: ByteArray(0)
        exchange.body = null
        val body: RequestBody? = when {
            exchange.method == "GET" -> null
            else -> bytes.toRequestBody(exchange.type?.toMediaType())
        }
        return Request.Builder().url(url).method(exchange.method, body)
            .header("Authorization", "Token ${admission.session.token}")
            .header("Cache-Control", "no-store")
            .apply { exchange.accept?.let { header("Accept", it) } }
            .build()
    }

    @WorkerThread
    private suspend fun answer(exchange: Exchange, used: CustomServerHome.Admission, response: Response) {
        // The answer belongs to the row as it was asked; a row changed since then gets nothing of it.
        val now = CustomServerHome.admit(context, row, bundle)?.takeIf { it.sameAccount(used) }
            ?: return end(exchange, REFUSED)
        if (response.code == 401) {
            // Renewal has had its turn. Only a refusal of the session the row still holds says that the
            // user must sign in again; the native status above the page offers that for the exact row.
            return end(exchange, if (now.session.token == used.session.token) UNAUTHORIZED else NETWORK)
        }
        val body = response.body ?: return end(exchange, NETWORK)
        answer(exchange, response.code, response.header("Content-Type"), response.header("Retry-After"), body.source())
    }

    /** Sends the answer in frames, each after the page confirmed the one before. */
    @WorkerThread
    private suspend fun answer(exchange: Exchange, status: Int, type: String?, retryAfter: String?, source: BufferedSource) {
        if (!frame(exchange, "head") {
                put("status", status)
                CustomServerProtocol.metadata(type)?.let { put("type", it) }
                CustomServerProtocol.metadata(retryAfter)?.let { put("retryAfter", it) }
            }) return
        var total = 0L
        var seq = 0
        while (true) {
            source.request(CustomServerProtocol.CHUNK.toLong())
            val size = minOf(source.buffer.size, CustomServerProtocol.CHUNK.toLong())
            val bytes = source.readByteArray(size)
            total += size
            if (total > CustomServerProtocol.MAX_RESPONSE) return end(exchange, REFUSED)
            val last = source.exhausted()
            val receipt = CompletableDeferred<Unit>()
            val data = CustomServerProtocol.encodeChunk(bytes)
            if (!frame(exchange, "data", if (last) null else seq to receipt) {
                    put("seq", seq)
                    put("data", data)
                    put("last", last)
                }) return
            if (last) return
            withTimeout(RECEIPT_MS) { receipt.await() }
            seq++
        }
    }

    /** False when the page that asked is gone or no longer entitled to the answer. */
    private suspend fun frame(
        exchange: Exchange, op: String, receipt: Pair<Int, CompletableDeferred<Unit>>? = null,
        fill: JSONObject.() -> Unit,
    ): Boolean = withContext(Dispatchers.Main) {
        if (calls[exchange.id] !== exchange || closed || documentLoad() != exchange.bound.load || !currentRow())
            return@withContext false
        exchange.receipt = receipt
        post(exchange.reply, exchange.id, op, fill)
        true
    }

    private fun start(exchange: Exchange, block: suspend CoroutineScope.() -> Unit): Job = scope.launch(Dispatchers.IO) {
        try {
            block()
        } catch (_: TimeoutCancellationException) {
            // The page stopped confirming its frames.
            end(exchange, NETWORK)
        } catch (cancelled: CancellationException) {
            throw cancelled
        } catch (_: IOException) {
            // The reason can name the server or its certificate, so it is neither logged nor passed on.
            end(exchange, NETWORK)
        } catch (_: Exception) {
            end(exchange, REFUSED)
        } finally {
            withContext(NonCancellable + Dispatchers.Main) {
                if (calls[exchange.id] === exchange) calls.remove(exchange.id)
            }
        }
    }

    private suspend fun end(exchange: Exchange, code: String) = withContext(Dispatchers.Main) {
        if (calls[exchange.id] === exchange) fail(exchange, code)
    }

    @MainThread
    private fun fail(exchange: Exchange, code: String) {
        calls.remove(exchange.id)
        if (documentLoad() == exchange.bound.load) post(exchange.reply, exchange.id, "error") { put("code", code) }
    }

    private fun post(reply: JavaScriptReplyProxy, id: String, op: String, fill: JSONObject.() -> Unit = {}) {
        val frame = JSONObject().put("v", CustomServerProtocol.VERSION).put("id", id).put("op", op).apply(fill).toString()
        // The frame can disappear between the check and the reply.
        runCatching { reply.postMessage(frame) }
    }

    /**
     * One client per certificate and network choice. A changed choice gets a new client with its own
     * connections, and the old one closes when its last call has ended.
     */
    private inner class Clients {
        inner class Lease(val key: List<Any?>, val http: OkHttpClient, val owner: HttpClient, val builder: HttpClient.Builder) {
            var users = 0
            var retired = false
        }

        /** Guards the fields below, briefly. Building a client waits for the main thread, so it is never held for that. */
        private val state = Any()
        private val building = Any()
        private var latest: Lease? = null
        private var visible = false
        private var closed = false

        @WorkerThread
        fun lease(admission: CustomServerHome.Admission): Lease = synchronized(building) {
            val key = key(admission.server)
            synchronized(state) {
                if (closed) throw IOException("Closed")
                latest?.takeIf { it.key == key }?.let { it.users++; return it }
            }
            // Never logs, never stores: neither the network log nor the disk cache is on.
            val builder = HttpClient.Builder(context, interactiveCertificates = true, networkLogging = false)
            val owner = builder.build()
            val made = Lease(key, client(context, row, admission.server, owner.okHttpClient), owner, builder)
            synchronized(state) {
                if (closed) {
                    dispose(made)
                    throw IOException("Closed")
                }
                builder.setForeground(visible)
                latest?.let(::retire)
                latest = made
                made.users++
            }
            made
        }

        fun giveBack(lease: Lease) = synchronized(state) {
            lease.users--
            if (lease.retired && lease.users == 0) dispose(lease)
        }

        fun foreground(value: Boolean) = synchronized(state) {
            visible = value
            latest?.builder?.setForeground(value)
            Unit
        }

        fun close() = synchronized(state) {
            closed = true
            latest?.let(::retire)
            latest = null
        }

        private fun retire(lease: Lease) {
            lease.retired = true
            if (lease.users == 0) dispose(lease)
        }

        // Closing connections can write to them, which the main thread may not do.
        private fun dispose(lease: Lease) {
            Thread {
                lease.http.connectionPool.evictAll()
                lease.owner.close()
            }.start()
        }

        private fun key(server: CustomSyncServer): List<Any?> {
            val preferences = AppPreferences(context)
            return listOf(server.base, EtebaseClientCertificates.origin(server.base)?.let { EtebaseClientCertificates.alias(context, it) },
                preferences.distrustSystemCertificates, preferences.overrideProxy, preferences.proxyHost, preferences.proxyPort)
        }
    }

    companion object {
        const val NETWORK = "network"
        const val REFUSED = "refused"
        const val UNAUTHORIZED = "unauthorized"
        private const val RECEIPT_MS = 60_000L
        private const val CALL_SECONDS = 180L

        /**
         * Android's client for the row's own server. From the outside in: renewal of this exact row, the
         * destination check, then the client certificate and trust. Renewal's own requests and its one
         * repeat therefore pass the same destination check.
         */
        fun client(context: Context, row: ExactAccountIdentity, server: CustomSyncServer, http: OkHttpClient): OkHttpClient {
            val certified = EtebaseClientCertificates.httpClient(context, http, server.base.toString())
            val renewal = SessionRenewalInterceptor(server.api,
                AccountSessionStore(context, Account(row.name, row.type), row.creationId))
            return server.restrict(certified).newBuilder()
                .callTimeout(CALL_SECONDS, TimeUnit.SECONDS)
                .apply { interceptors().add(0, renewal) }
                .build()
        }
    }
}
