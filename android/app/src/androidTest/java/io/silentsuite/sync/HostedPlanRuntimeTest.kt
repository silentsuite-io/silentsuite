package io.silentsuite.sync

import androidx.test.ext.junit.runners.AndroidJUnit4
import io.silentsuite.sync.HostedPlan.Selection
import io.silentsuite.sync.notes.FreeNotes
import io.silentsuite.sync.ui.setup.MfaMsgpack
import okhttp3.OkHttpClient
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class HostedPlanRuntimeTest {
    private val auth = "Token " + "a".repeat(40)
    private val path = "/api/v1/hosted-plan/"
    private val choices = path + "selection/"
    private val free = """{"plan":"free","storagePercent":32}"""
    private val selection = """{"revision":7,"ownedCollections":["a","b"],"incomingCollections":["c"],"editableCollections":["a","c"]}"""
    private val state = HostedPlan()
    private val calls = mutableListOf<String>()

    private fun client(answer: (Request) -> Pair<Int, String>) = OkHttpClient.Builder().addInterceptor { chain ->
        val request = chain.request()
        assertEquals("https://server.silentsuite.io" + request.url.encodedPath, request.url.toString())
        assertEquals(auth, request.header("Authorization"))
        assertEquals("no-store", request.header("Cache-Control"))
        assertEquals("application/json", request.header("Accept"))
        calls += request.method + " " + request.url.encodedPath
        val (status, body) = answer(request)
        Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(status)
            .message("test").body(body.toResponseBody()).build()
    }.build()

    @Test fun planScopeAndSelections() {
        assertTrue(HostedPlan.hosted("https://server.silentsuite.io"))
        assertFalse(HostedPlan.hosted("https://server.silentsuite.io.example"))
        assertFalse(HostedPlan.hosted("http://server.silentsuite.io"))
        assertFalse(HostedPlan.hosted("https://server.silentsuite.io/other"))
        val plan = HostedPlan.parseFree(JSONObject(free), JSONObject(selection))
        assertTrue(plan.paused("b"))
        assertFalse(plan.paused("c"))
        assertFalse(plan.paused("unknown"))
        assertEquals(7L, plan.revision)
        assertNull(HostedPlan.parseFree(JSONObject("""{"plan":"free"}"""), JSONObject(selection)).percent)
        assertTrue(runCatching { HostedPlan.parseFree(JSONObject(free).put("storagePercent", 101), JSONObject(selection)) }.isFailure)
        for (invalid in listOf(-1, "7", 1.5, JSONObject.NULL)) {
            assertTrue(runCatching { HostedPlan.parseFree(JSONObject(free), JSONObject(selection).put("revision", invalid)) }.isFailure)
        }
        assertNotSame(HostedPlan.forId("old"), HostedPlan.forId("replacement"))
    }

    @Test fun guideRequiresFreshEvidenceEvenOnRestartAndPlanChanges() {
        var status = 503 to ""
        val http = client { if (it.url.encodedPath == path) status else 200 to selection }
        assertTrue(runCatching { state.confirmedImportPlan(http, auth) }.isFailure)
        status = 200 to free
        assertEquals(7L, state.confirmedImportPlan(http, auth)?.revision)
        status = 200 to """{"plan":"premium"}"""
        assertNull(state.confirmedImportPlan(http, auth))
        status = 503 to ""
        assertTrue(runCatching { state.confirmedImportPlan(http, auth) }.isFailure)
        assertTrue(runCatching { HostedPlan().confirmedImportPlan(http, auth) }.isFailure)
        status = 200 to free
        assertNotNull(state.confirmedImportPlan(http, auth))
    }

    @Test fun onlyFreeReadsSelectionAndPartialFailuresKeepTheLastDecision() {
        var status = 200 to free
        var snapshot = 200 to selection
        val http = client { if (it.url.encodedPath == path) status else snapshot }
        assertTrue(state.refresh(http, auth, true))
        assertEquals(listOf("GET $path", "GET $choices"), calls)
        val before = requireNotNull(state.free.value)
        assertEquals(32, before.percent)
        status = 503 to """{"plan":"premium"}"""
        assertFalse(state.refresh(http, auth, true))
        assertEquals(3, calls.size)
        status = 200 to """{"plan":"free","storagePercent":56}"""
        snapshot = 503 to ""
        assertFalse(state.refresh(http, auth, true))
        assertEquals(before, state.free.value)
        snapshot = 200 to JSONObject(selection).apply { remove("revision") }.toString()
        assertFalse(state.refresh(http, auth, true))
        assertEquals(before, state.free.value)
        calls.clear()
        for (plan in listOf("premium", "legacy")) {
            status = 200 to """{"plan":"$plan"}"""
            assertTrue(state.refresh(http, auth, true))
            assertNull(state.free.value)
        }
        assertEquals(listOf("GET $path", "GET $path"), calls)
    }

    @Test fun staleSelectionRefreshesWithoutResubmittingAndRequiresNewConfirmation() {
        var revision = 7L
        var editable = "a"
        val http = client { request ->
            when {
                request.method == "POST" -> {
                    assertEquals(path, request.url.encodedPath)
                    val body = requireNotNull(request.body)
                    assertEquals("application/json", body.contentType().toString())
                    val json = JSONObject(Buffer().also { body.writeTo(it) }.readUtf8())
                    assertEquals(2, json.length())
                    assertEquals("b", json.getString("editableCollection"))
                    assertTrue(json.get("revision") is Number)
                    assertEquals(revision, json.getLong("revision"))
                    revision++
                    if (revision == 8L) 409 to "" else {
                        editable = "b"
                        204 to ""
                    }
                }
                request.url.encodedPath == path -> 200 to free
                else -> 200 to JSONObject(selection).put("revision", revision)
                    .put("editableCollections", org.json.JSONArray().put(editable).put("c")).toString()
            }
        }
        assertTrue(state.refresh(http, auth, true))
        calls.clear()
        assertEquals(Selection.STALE, state.submit(http, auth, "b", 7))
        assertEquals(listOf("POST $path", "GET $path", "GET $choices"), calls)
        assertEquals(8L, requireNotNull(state.free.value).revision)
        calls.clear()
        assertEquals(Selection.STALE, state.submit(http, auth, "b", 7))
        assertTrue(calls.isEmpty())
        assertEquals(Selection.CONFIRMED, state.submit(http, auth, "b", 8))
        assertEquals(listOf("POST $path", "GET $path", "GET $choices"), calls)
        assertTrue(requireNotNull(state.free.value).paused("a"))
    }

    @Test fun acknowledgementAloneDoesNotConfirmTheSelection() {
        val http = client {
            when {
                it.method == "POST" -> 204 to ""
                it.url.encodedPath == path -> 200 to free
                else -> 200 to selection
            }
        }
        assertTrue(state.refresh(http, auth, true))
        assertEquals(Selection.FAILED, state.submit(http, auth, "b", 7))
        assertTrue(requireNotNull(state.free.value).paused("b"))
    }

    @Test fun onlyPlanRefusalsUseTemporaryErrorHandling() {
        val stub = OkHttpClient.Builder().addInterceptor { chain ->
            val request = chain.request()
            val body = when (request.url.encodedPath) {
                path -> free
                choices -> selection
                else -> return@addInterceptor chain.proceed(request)
            }
            Response.Builder().request(request).protocol(Protocol.HTTP_1_1).code(200)
                .message("test").body(body.toResponseBody()).build()
        }.build()
        val client = state.observe(stub).newBuilder().addInterceptor { chain ->
            Response.Builder().request(chain.request()).protocol(Protocol.HTTP_1_1).code(403)
                .message("test").body(MfaMsgpack.encodeStrings(mapOf("code" to chain.request().url.pathSegments.last())).toResponseBody()).build()
        }.build()
        fun code(reason: String): Int {
            val request = Request.Builder().url("https://server.silentsuite.io/$reason")
                .header("Authorization", auth).build()
            return client.newCall(request).execute().use { it.code }
        }
        assertEquals(403, code("permission_denied"))
        assertEquals(503, code("hosted_limit"))
        assertTrue(state.limited.value)
    }

    @Test fun aSoleBirthdayReleaseUsesTheConfirmedRevisionAndChecksTheReadBack() {
        var released = false
        val http = client { request ->
            when {
                request.method == "POST" -> {
                    val json = JSONObject(Buffer().also { requireNotNull(request.body).writeTo(it) }.readUtf8())
                    assertEquals(2, json.length())
                    assertEquals("a", json.getString("vacateCollection"))
                    assertEquals(7L, json.getLong("revision"))
                    released = true
                    204 to ""
                }
                request.url.encodedPath == path -> 200 to free
                released -> 200 to JSONObject(selection).put("revision", 8)
                    .put("editableCollections", org.json.JSONArray().put("c")).toString()
                else -> 200 to selection
            }
        }
        assertTrue(state.refresh(http, auth, true))
        calls.clear()
        assertEquals(Selection.CONFIRMED, state.submit(http, auth, "a", 7, vacate = true))
        assertEquals(listOf("POST $path", "GET $path", "GET $choices"), calls)
        assertTrue(requireNotNull(state.free.value).paused("a"))
    }

    @Test fun choicesUseTheWebWireFormatAndRejectInvalidData() {
        val prefix = "silentsuite-note-choice-v1\n"
        val choice = FreeNotes.decode(prefix + """{"notes":["a","b"],"revision":"web"}""")
        assertEquals(setOf("a", "b"), choice.notes)
        assertEquals("web", choice.revision)
        assertTrue(FreeNotes.encode(choice).startsWith(prefix))
        assertEquals(choice, FreeNotes.decode(FreeNotes.encode(choice)))
        for (invalid in listOf("""{"notes":["a","a"],"revision":"r"}""",
            """{"notes":["a"],"revision":""}""", """{"notes":[1],"revision":"r"}""",
            """{"notes":["a","b","c","d","e","f","g","h","i","j","k"],"revision":"r"}""")) {
            assertTrue(runCatching { FreeNotes.decode(prefix + invalid) }.isFailure)
        }
    }
}
