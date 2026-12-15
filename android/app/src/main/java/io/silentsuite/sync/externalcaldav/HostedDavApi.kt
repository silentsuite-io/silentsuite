/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.externalcaldav

import io.silentsuite.sync.syncadapter.SchedulingControlHttp
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.IOException
import java.util.UUID
import java.util.concurrent.TimeUnit

internal fun interface HostedDavApi {
    fun post(path: String, body: JSONObject): JSONObject
}

internal class HostedDavFailure(val code: Int) : IOException()

internal class HostedDavHttp(
    client: OkHttpClient, origin: HttpUrl, private val token: String,
) : HostedDavApi {
    private val base = requireNotNull(SchedulingControlHttp.origin(origin))
    private val http = client.newBuilder().callTimeout(15, TimeUnit.SECONDS)
        .followRedirects(false).followSslRedirects(false).retryOnConnectionFailure(false).build()

    override fun post(path: String, body: JSONObject): JSONObject {
        val bytes = body.toString().toByteArray()
        val operation = path.endsWith("/operations")
        require(bytes.size <= if (operation) 128 * 1024 else 16 * 1024)
        val request = Request.Builder()
            .url(base.newBuilder().addPathSegments("api/v1/hosted-caldav/$path").build())
            .header("Authorization", "Token $token")
            .header("X-SilentSuite-Native", "1")
            .header("Cache-Control", "no-store")
            .post(bytes.toRequestBody("application/json".toMediaType()))
            .build()
        return http.newCall(request).execute().use { response ->
            if (response.code != (if (operation) 202 else 200)) throw HostedDavFailure(response.code)
            val source = requireNotNull(response.body).source()
            if (source.request(2L * 1024 * 1024 + 1)) throw IOException()
            JSONObject(source.buffer.readUtf8())
        }
    }
}

internal fun JSONObject.hostedId(key: String) = getString(key).also {
    require(it.length == 36 && UUID.fromString(it).toString() == it)
}

internal fun JSONObject.rights(): Set<String> {
    val rights = getJSONArray("rights")
    return (0 until rights.length()).mapTo(mutableSetOf()) { rights.getString(it) }
}

internal data class HostedResource(val version: String, val ics: String, val rights: Set<String>)

internal class HostedSource(data: JSONObject) {
    val id = data.hostedId("sourceId")
    val epoch = data.getLong("epoch")
    val revision = data.getLong("revision")
    val stale = data.getBoolean("stale")
    val rights = data.rights()
    val label = data.getString("label")
    val path = "sources/$id"

    // A changed source is read as a complete snapshot. Never infer a deletion
    // from a partial response, or mix resources from two provider revisions.
    fun snapshot(api: HostedDavApi): Map<String, HostedResource> {
        val result = mutableMapOf<String, HostedResource>()
        val seen = mutableSetOf<String>()
        val body = JSONObject().put("epoch", epoch).put("sinceRevision", 0)
        var size = 0
        do {
            val page = api.post("$path/changes", body)
            require(page.getBoolean("reset") && page.getLong("targetRevision") == revision)
            require(!page.getBoolean("stale") || stale)
            require(page.getJSONArray("removals").length() == 0)
            val items = page.getJSONArray("upserts")
            for (i in 0 until items.length()) {
                val item = items.getJSONObject(i)
                val id = item.hostedId("resourceId")
                val rights = item.rights()
                val ics = item.getString("ics")
                size += ics.toByteArray().size
                require("read" in rights && id !in result && size <= 32 * 1024 * 1024)
                result[id] = HostedResource(item.hostedId("version"), ics, rights)
            }
            if (page.isNull("nextCursor")) break
            val cursor = page.getString("nextCursor")
            require(items.length() > 0 && cursor.length in 1..1024 && seen.size < 512 && seen.add(cursor))
            body.put("cursor", cursor)
        } while (true)
        return result
    }
}
