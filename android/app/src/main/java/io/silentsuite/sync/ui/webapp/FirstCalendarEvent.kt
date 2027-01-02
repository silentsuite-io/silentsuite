/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.Context
import android.provider.CalendarContract
import android.provider.CalendarContract.Events
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.resource.UPLOAD_MARKER_PATTERN
import io.silentsuite.sync.resource.cleanUpload
import io.silentsuite.sync.ui.ExactAccountIdentity
import org.json.JSONObject

/** Document-local baseline. Never send existing events or provider identifiers to the page. */
internal class FirstCalendarEvent {
    private data class Watch(val owner: ExactAccountIdentity, val uid: String, val token: String,
                             val calendar: Long, val lastRow: Long, val known: Set<String>)
    private var watch: Watch? = null

    @Synchronized
    fun clear() { watch = null }

    @Synchronized
    fun read(context: Context, owner: ExactAccountIdentity, uid: String, token: String): JSONObject {
        val account = Account(owner.name, owner.type)
        val reply = JSONObject().put("ready", false)
        val provider = context.contentResolver.acquireContentProviderClient(CalendarContract.AUTHORITY) ?: return reply
        provider.use {
            val calendar = LocalCalendar.findByName(account, provider, LocalCalendar.Factory, uid) ?: return reply
            val id = calendar.id
            if (calendar.linked) return reply
            val before = watch?.takeIf { it.owner == owner && it.uid == uid && it.token == token && it.calendar == id }
            val scope = "${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID} IS NULL"
            if (before == null) {
                val known = mutableSetOf<String>()
                var last = 0L
                provider.query(calendar.eventsSyncURI(), arrayOf(Events._ID, Events._SYNC_ID),
                    scope, arrayOf(id.toString()), null)?.use { rows ->
                    while (rows.moveToNext()) {
                        last = maxOf(last, rows.getLong(0))
                        rows.getString(1)?.let(known::add)
                    }
                } ?: return reply
                watch = Watch(owner, uid, token, id, last, known)
            } else {
                val clean = cleanUpload(Events.DIRTY, LocalEvent.COLUMN_UPLOAD)
                val where = "$scope AND ${Events._ID}>? AND ${Events.DELETED}=0 AND $clean " +
                    "AND ${LocalEvent.COLUMN_ETAG} IS NOT NULL AND ${Events._SYNC_ID} IS NOT NULL"
                provider.query(calendar.eventsSyncURI(), arrayOf(Events._SYNC_ID, Events.TITLE),
                    where, arrayOf(id.toString(), before.lastRow.toString(), UPLOAD_MARKER_PATTERN), Events._ID)?.use { rows ->
                    while (rows.moveToNext()) {
                        if (rows.getString(0) in before.known) continue
                        reply.put("title", rows.getString(1).orEmpty().take(240).dropLastWhile { it.isHighSurrogate() })
                        break
                    }
                } ?: return reply
            }
            return reply.put("ready", true).put("name", calendar.displayName.orEmpty().take(240).dropLastWhile { it.isHighSurrogate() })
        }
    }
}
