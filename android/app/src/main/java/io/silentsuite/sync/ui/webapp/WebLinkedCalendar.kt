/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.Context
import android.util.Base64
import io.silentsuite.sync.externalcaldav.ReplicaStatus
import io.silentsuite.sync.ui.ExactAccountIdentity
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/**
 * One reading of a linked calendar for the web app. A proposal can be larger than a reply, so the page
 * collects the text in pieces, and a choice names a line of exactly this reading. Create off the main thread.
 */
internal class WebLinkedCalendar(context: Context, val row: ExactAccountIdentity, val uid: String) {
    val id = UUID.randomUUID().toString()
    private val status = ReplicaStatus(context, Account(row.name, row.type), row.creationId, uid)
    private val lines: List<ReplicaStatus.Line>
    private val text: ByteArray

    init {
        val screen = status.read()
        lines = screen.changes
        text = JSONObject().put("name", screen.name ?: "").put("state", screen.state)
            .put("changes", JSONArray(lines.map { line ->
                JSONObject().put("state", line.state)
                    .put("parts", JSONArray(line.parts.map { JSONObject().put("kind", it.kind.name).put("text", it.text) }))
                    .put("choices", JSONArray(line.choices.map { it.name }))
            })).toString().toByteArray(Charsets.UTF_8)
    }

    fun page(offset: Int): JSONObject {
        val start = minOf(offset, text.size)
        val end = minOf(start + CHUNK, text.size)
        return JSONObject().put("id", id).put("more", end < text.size)
            .put("data", Base64.encodeToString(text, start, end - start, Base64.URL_SAFE or Base64.NO_WRAP or Base64.NO_PADDING))
    }

    fun settle(line: Int, choice: String): Boolean =
        lines.getOrNull(line)?.let { status.settle(it, ReplicaStatus.Choice.valueOf(choice)) } == true

    companion object {
        /** Whole Base64 groups, so the pieces join; one stays well below the 8 KiB reply limit. */
        const val CHUNK = 4095
    }
}
