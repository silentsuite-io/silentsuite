package io.silentsuite.sync.ui.setup

import android.util.Base64
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import com.etebase.client.Account
import com.etebase.client.Client
import com.etebase.client.FetchOptions
import com.etebase.client.Utils
import com.etebase.client.exceptions.EncryptionException
import com.etebase.client.exceptions.UnauthorizedException
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.notes.TestMsgPack
import okhttp3.Interceptor
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** Real JS login/save and upload bytes from packages/core/src/etebase/android-session.test.ts. */
@RunWith(AndroidJUnit4::class)
class WebSessionInteropRuntimeTest {
    private val vectors = InstrumentationRegistry.getInstrumentation().context.assets
        .open("web-session.json").bufferedReader().use { JSONObject(it.readText()) }
    private val first = vectors.getJSONObject("first")
    private val uid = first.getString("collectionUid")
    private val server = FakeEtebaseServer()
    private val type = "etebase.vevent"
    private val msgpack = "application/msgpack".toMediaType()
    private val seed = OkHttpClient.Builder().addInterceptor(server).build()
    private val guarded = seed.newBuilder().apply {
        interceptors().add(0, Interceptor { chain -> authorize(chain) })
    }.followRedirects(false).followSslRedirects(false).build()

    private var allowed = server.baseUrl
    private var bearer: String? = "synthetic-login-first"
    private var destinationRefused = false
    private var denied = 0
    private var collections = 0
    private val cursors = mutableListOf<String?>()

    @After
    fun closeClients() {
        // Both clients share these resources.
        seed.connectionPool.evictAll()
        seed.dispatcher.executorService.shutdown()
    }

    private fun JSONObject.bytes(field: String) = Base64.decode(getString(field), Base64.NO_WRAP)

    private fun populate(items: JSONObject = first) {
        fun post(path: String, data: ByteArray) {
            val request = Request.Builder().url(server.baseUrl + "api/v1/" + path)
                .post(data.toRequestBody(msgpack)).build()
            seed.newCall(request).execute().use { assertTrue("seed upload", it.isSuccessful) }
        }
        post("collection/", first.bytes("collection"))
        post("collection/$uid/item/batch/", items.bytes("batch"))
        server.requests.clear()
    }

    // FakeEtebaseServer stores ciphertext but accepts any header. Only seed uploads bypass this gate.
    private fun authorize(chain: Interceptor.Chain): Response {
        val request = chain.request()
        val url = request.url
        val base = url.newBuilder().encodedPath("/").query(null).build().toString()
        val list = request.method == "POST" && url.encodedPath == "/api/v1/collection/list_multi/"
        val items = request.method == "GET" && url.encodedPath == "/api/v1/collection/$uid/item/"
        if (base != allowed) destinationRefused = true
        if (destinationRefused || !(list || items) || bearer == null ||
            request.headers("Authorization") != listOf("Token $bearer")) {
            denied++
            val body = TestMsgPack.encode(mapOf("code" to "unauthorized", "detail" to "Access denied"))
            return Response.Builder().request(request).protocol(Protocol.HTTP_1_1)
                .code(401).message("Unauthorized").body(body.toResponseBody(msgpack)).build()
        }
        if (list) collections++ else cursors.add(url.queryParameter("stoken"))
        return chain.proceed(request)
    }

    private fun restore(field: String = "saved") =
        Account.restore(Client.create(guarded, allowed), first.getString(field), null)

    @Test
    fun jsSaveRestoresAndDecryptsSync() {
        populate()
        val account = restore()
        val key = account.invitationManager.pubkey
        assertTrue("public key", key.contentEquals(first.bytes("pubkey")))
        assertTrue("fingerprint", Utils.prettyFingerprint(key) == first.getString("fingerprint"))
        val manager = account.collectionManager
        val page = manager.list(type)
        assertTrue("complete collection page", page.isDone && page.data.size == 1)
        val calendar = page.data.single()
        assertTrue("collection identity", calendar.uid == uid && calendar.collectionType == type)
        assertTrue("collection metadata", calendar.verify() && calendar.meta.name == "first")
        val items = manager.getItemManager(calendar)
        val initial = items.list()
        assertTrue("complete item page", initial.isDone && initial.data.size == 1)
        val item = initial.data.single()
        assertTrue("item identity", item.uid == first.getString("itemUid"))
        assertTrue("item content", item.verify() && item.content.contentEquals("event-first".toByteArray()))
        val cursor = requireNotNull(initial.stoken)
        assertTrue("nonempty cursor", cursor.isNotEmpty())
        val delta = items.list(FetchOptions().stoken(cursor))
        assertTrue("no changes", delta.isDone && delta.data.isEmpty() && delta.stoken == cursor)
        assertTrue("authenticated full and incremental reads",
            collections == 1 && cursors == listOf(null, cursor) && denied == 0)
    }

    @Test
    fun revokedSessionCannotSync() {
        populate()
        val anonymous = Request.Builder().url(server.baseUrl + "api/v1/collection/$uid/item/").build()
        guarded.newCall(anonymous).execute().use { assertTrue("missing bearer refused", it.code == 401) }
        assertTrue("no anonymous data read", denied == 1 && server.requests.isEmpty())
        val original = restore().collectionManager
        assertTrue("initial read", original.list(type).data.single().uid == uid)
        // Model a web refresh rotating the shared row. Only a client with the
        // replacement bearer can still sync. Logout then revokes that row.
        bearer = "synthetic-rotated"
        assertThrows(UnauthorizedException::class.java) { original.list(type) }
        assertTrue("stale native bearer refused", denied == 2 && collections == 1)
        val replacement = restore("rotated").collectionManager
        assertTrue("replacement read", replacement.list(type).data.single().uid == uid)
        bearer = null
        assertThrows(UnauthorizedException::class.java) { replacement.list(type) }
        assertTrue("revoked bearer refused", denied == 3 && collections == 2 && !destinationRefused)
    }

    @Test
    fun wrongDestinationCannotReachTransport() {
        allowed = "https://other.invalid/"
        val manager = restore().collectionManager
        assertThrows(UnauthorizedException::class.java) { manager.list(type) }
        assertTrue("embedded destination blocked by guard",
            destinationRefused && denied == 1 && server.requests.isEmpty())
    }

    @Test
    fun foreignCiphertextCannotDecrypt() {
        val second = vectors.getJSONObject("second")
        populate(second)
        val manager = restore().collectionManager
        val calendar = manager.list(type).data.single()
        assertTrue("original collection", calendar.uid == uid && calendar.verify())
        val item = manager.getItemManager(calendar).list().data.single()
        assertTrue("authorized foreign item read",
            item.uid == second.getString("itemUid") && cursors == listOf<String?>(null) && denied == 0)
        assertThrows(EncryptionException::class.java) { item.content }
    }
}
