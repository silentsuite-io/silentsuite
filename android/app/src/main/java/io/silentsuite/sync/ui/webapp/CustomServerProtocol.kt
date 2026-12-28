/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import okhttp3.HttpUrl
import java.io.ByteArrayOutputStream
import java.util.Base64

/**
 * What a bundled page may ask of the user's own server. The page names one of the calls the sync
 * SDK and the shipped features make; Android supplies the server, the credentials and the transport.
 * Sign-in, sign-out, renewal, password and second factor changes are not here: Android owns them.
 */
internal object CustomServerProtocol {
    const val BRIDGE = "silentSuiteAndroidServer"
    const val VERSION = 1

    /** Raw bytes per frame. Each frame waits for the other side's receipt before the next is sent. */
    const val CHUNK = 192 * 1024
    const val MAX_REQUEST = 32 * 1024 * 1024
    const val MAX_RESPONSE = 64L * 1024 * 1024
    /** Request bytes held for all of a page's running requests. */
    const val MAX_HELD = 48 * 1024 * 1024
    const val MAX_ACTIVE = 8
    const val MAX_FRAME = CHUNK / 3 * 4 + 1024

    private val id = Regex("[A-Za-z0-9-]{1,64}")
    private const val UID = "[A-Za-z0-9_-]{1,256}"
    // One path segment as encodeURIComponent and the SDK write it. Names may contain @ and +.
    private const val NAME = "(?:[A-Za-z0-9_.~@+!$&'()*,;=:-]|%[0-9A-Fa-f]{2}){1,768}"
    private const val WORD = "[A-Za-z0-9_-]{1,256}"

    private class Rule(val methods: Set<String>, path: String) {
        val path = Regex(path)
    }

    private val rules = listOf(
        Rule(setOf("GET"), "authentication/(?:is_etebase|whoami|mfa/status)/"),
        Rule(setOf("POST"), "collection/(?:list_multi/)?"),
        Rule(setOf("GET"), "collection/$UID/"),
        Rule(setOf("GET", "POST"), "collection/$UID/item/"),
        Rule(setOf("POST"), "collection/$UID/item/(?:fetch_updates|batch|transaction)/"),
        Rule(setOf("GET"), "collection/$UID/item/$UID/(?:revision/)?"),
        Rule(setOf("PUT"), "collection/$UID/item/$UID/chunk/$UID/"),
        Rule(setOf("GET"), "collection/$UID/item/$UID/chunk/$UID/download/"),
        Rule(setOf("GET"), "collection/$UID/member/"),
        Rule(setOf("POST"), "collection/$UID/member/leave/"),
        Rule(setOf("DELETE", "PATCH"), "collection/$UID/member/$NAME/"),
        Rule(setOf("GET"), "invitation/(?:incoming|outgoing)/"),
        Rule(setOf("GET", "DELETE"), "invitation/incoming/$UID/"),
        Rule(setOf("POST"), "invitation/incoming/$UID/accept/"),
        Rule(setOf("GET"), "invitation/outgoing/fetch_user_profile/"),
        Rule(setOf("POST"), "invitation/outgoing/"),
        Rule(setOf("DELETE"), "invitation/outgoing/$UID/"),
        // Calendar connections and sharing with other apps, where the server offers them.
        Rule(setOf("POST"), "hosted-caldav/$WORD(?:/$WORD){0,3}"),
        Rule(setOf("GET", "POST", "DELETE"), "outbound-caldav/$WORD(?:/$WORD){0,5}"),
    )
    private val queryNames = setOf("stoken", "iterator", "limit", "withCollection", "prefetch", "username",
        "kinds", "availability", "grantsV2", "calendarNames", "calendarColors")
    private val queryValue = Regex("(?:[A-Za-z0-9_.~@+!$'()*,;:/-]|%[0-9A-Fa-f]{2}){0,1024}")
    private val types = setOf("application/msgpack", "application/json")

    fun validId(value: String?) = value != null && id.matches(value)
    fun validType(value: String?) = value == null || value in types

    /** The address of an allowed call below [server], or null. Nothing in it is decoded or resolved first. */
    fun url(server: CustomSyncServer, method: String, path: String, query: String): HttpUrl? {
        if (path.length > 2048 || query.length > 4096 ||
            rules.none { method in it.methods && it.path.matches(path) }) return null
        // A segment that a server or proxy could read as a separator or as a step up.
        for (segment in path.removeSuffix("/").split('/')) {
            val plain = runCatching { decode(segment) }.getOrNull() ?: return null
            if (plain == "." || plain == ".." || plain.any { it == '/' || it == '\\' || it < ' ' || it == '\u007f' }) return null
        }
        if (query.isNotEmpty()) {
            val names = query.split('&').map { part ->
                val name = part.substringBefore('=', "")
                if (name !in queryNames || !queryValue.matches(part.substringAfter('='))) return null
                name
            }
            if (names.distinct().size != names.size) return null
        }
        val url = server.api.newBuilder().addEncodedPathSegments(path).encodedQuery(query.ifEmpty { null }).build()
        return url.takeIf { it.encodedPath == server.api.encodedPath + path && server.destination.allows(it) }
    }

    private fun decode(segment: String): String {
        val out = ByteArrayOutputStream()
        var i = 0
        while (i < segment.length) {
            if (segment[i] == '%') {
                out.write(segment.substring(i + 1, i + 3).toInt(16))
                i += 3
            } else {
                out.write(segment[i].code)
                i++
            }
        }
        return String(out.toByteArray(), Charsets.UTF_8)
    }

    /** One request body in the making: frames in order, no more bytes than announced. */
    class Body(val size: Int) {
        init { require(size in 0..MAX_REQUEST) }
        private val bytes = ByteArrayOutputStream(minOf(size, CHUNK))
        private var next = 0
        val complete get() = bytes.size() == size

        /** False refuses the whole request: a gap, a repeat, an empty or oversized frame, or bad text. */
        fun add(seq: Int, data: String): Boolean {
            if (complete || seq != next) return false
            val part = decodeChunk(data) ?: return false
            if (part.isEmpty() || bytes.size() + part.size > size) return false
            next++
            bytes.write(part)
            return true
        }

        fun toByteArray(): ByteArray = bytes.toByteArray().also { check(it.size == size) }
    }

    fun decodeChunk(data: String): ByteArray? {
        if (data.length > (CHUNK + 2) / 3 * 4) return null
        return runCatching { Base64.getDecoder().decode(data) }.getOrNull()?.takeIf { it.size <= CHUNK }
    }

    fun encodeChunk(bytes: ByteArray): String = Base64.getEncoder().encodeToString(bytes)

    /** Seconds or an HTTP date, short and printable; nothing else of the server's headers is passed on but the type. */
    fun metadata(value: String?): String? = value?.takeIf { it.length <= 128 && it.all { c -> c in ' '..'~' } }
}
