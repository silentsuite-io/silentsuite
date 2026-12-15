/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentValues
import android.content.Context
import android.provider.CalendarContract
import android.provider.CalendarContract.Events
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.externalcaldav.HostedCalendarSync
import io.silentsuite.sync.externalcaldav.HostedDavApi
import io.silentsuite.sync.externalcaldav.HostedProjection
import io.silentsuite.sync.externalcaldav.HostedDavFailure
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import java.util.UUID

/** Installed over the predecessor by run-registry-process-boundary.sh. No external traffic. */
internal fun checkHostedCalendarUpgrade(context: Context, account: Account, generation: String) {
    val manager = AccountManager.get(context)
    assertFalse(HostedCalendarSync.enabled(manager, account, generation))
    assertFalse(HostedCalendarSync.setEnabled(manager, account, "other-generation", true))
    assertTrue(HostedCalendarSync.setEnabled(manager, account, generation, true))
    assertFalse(HostedCalendarSync.enabled(manager, account, "other-generation"))
    val binding = UUID.randomUUID()
    val first = UUID.randomUUID().toString()
    val second = UUID.randomUUID().toString()
    val event = UUID.randomUUID().toString()
    val version = UUID.randomUUID().toString()
    var sources = listOf(first, second)
    var stale = false
    var revision = 1L
    var epoch = 1L
    var attempted: String? = null
    var failNextPage = false
    var submitted: JSONObject? = null
    var applied = false
    val updated = UUID.randomUUID().toString()
    val api = HostedDavApi { path, body ->
        val rights = JSONArray(if (stale) listOf("read") else listOf("read", "update"))
        when {
            path == "sources" -> JSONObject().put("enabled", true).put("sources", JSONArray().apply {
                for (id in sources) put(JSONObject().put("sourceId", id).put("label", "Test")
                    .put("epoch", epoch).put("revision", revision).put("state", "active")
                    .put("stale", stale).put("rights", rights))
            })
            path.endsWith("/changes") -> {
                check(!body.has("cursor")) // A second page fails before any partial snapshot is applied.
                val summary = if (applied && path.contains(first)) "Rescheduled" else "Lunch"
                val ics = listOf(
                    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:$event",
                    "DTSTAMP:20270101T110000Z", "DTSTART:20270101T120000Z", "DTEND:20270101T130000Z",
                    "SUMMARY:$summary", "END:VEVENT", "END:VCALENDAR", "",
                ).joinToString("\r\n")
                JSONObject().put("targetRevision", revision).put("stale", stale).put("reset", true)
                    .put("removals", JSONArray()).put("upserts", JSONArray().put(JSONObject()
                        .put("resourceId", event).put("version", if (summary == "Lunch") version else updated)
                        .put("ics", ics).put("rights", rights)))
                    .put("nextCursor", if (failNextPage) "more" else JSONObject.NULL)
            }
            path == "sources/$first/operations" -> {
                if (attempted == null) {
                    attempted = body.getString("opId")
                    throw HostedDavFailure(404)
                }
                assertEquals(attempted, body.getString("opId"))
                assertNull(submitted)
                submitted = body
                JSONObject().put("opId", body.getString("opId")).put("phase", "queued")
            }
            path == "sources/$first/operation-status" -> {
                if (submitted == null) throw HostedDavFailure(404)
                assertEquals(requireNotNull(submitted).getString("opId"), body.getString("opId"))
                JSONObject().put("opId", body.getString("opId")).put("phase", "applied")
                    .put("result", JSONObject().put("resourceId", event).put("version", updated))
            }
            else -> error("Unexpected hosted calendar path")
        }
    }
    val guard = SyncRunGuard(context, account, generation) { HostedCalendarSync.enabled(manager, account, generation) }
    val cache = EtebaseLocalCache.getInstance(context, account.name)
    val client = checkNotNull(context.contentResolver.acquireContentProviderClient(CalendarContract.CONTENT_URI))
    client.use {
        val projection = HostedProjection(account, client, binding, cache, guard, api)
        fun calendars() = HostedCalendarSync.calendars(account, client)
        fun calendar(key: String) = calendars().single { it.name == "hosted:$binding:$key" }
        fun master(key: String) = calendar(key).linkedMasters().single()
        try {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals(2, calendars().size)
            val original = master(first).id
            assertNotEquals(original, master(second).id)
            assertEquals("Lunch", master(first).event?.summary)
            stale = true
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals(original, master(first).id)
            assertTrue(calendar(first).displayName.orEmpty().contains("stale"))
            stale = false
            revision++
            failNextPage = true
            assertEquals(SyncManager.ProviderOutcome.FAILURE, projection.run())
            assertEquals(original, master(first).id)
            failNextPage = false
            val row = master(first)
            assertEquals(1, client.update(calendar(first).eventsSyncURI(), ContentValues().apply {
                put(Events.TITLE, "Rescheduled")
                put(Events.DIRTY, 1)
            }, "${Events._ID}=?", arrayOf(requireNotNull(row.id).toString())))
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertNotNull(attempted)
            assertNull(submitted)
            assertEquals(original, master(first).id)
            assertTrue(calendar(first).hasPendingUpload(requireNotNull(original)))
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            val proposal = requireNotNull(submitted)
            assertEquals(version, proposal.getString("baseVersion"))
            assertEquals("Rescheduled", proposal.getJSONArray("changes").getJSONObject(0).getString("after"))
            applied = true
            revision++
            sources = listOf(first)
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals(1, calendars().size)
            assertEquals(updated, master(first).eTag)
            assertFalse(calendar(first).hasPendingUpload(requireNotNull(master(first).id)))
            val updatedRow = requireNotNull(master(first).id)
            assertEquals(1, client.update(calendar(first).eventsSyncURI(), ContentValues().apply {
                put(Events.TITLE, "Local change")
                put(Events.DIRTY, 1)
            }, "${Events._ID}=?", arrayOf(updatedRow.toString())))
            epoch++
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals("Local change", master(first).event?.summary)
            assertTrue(calendar(first).displayName.orEmpty().contains("conflict"))
            assertTrue(calendar(first).hasPendingUpload(updatedRow))
        } finally {
            assertTrue(HostedCalendarSync.setEnabled(manager, account, generation, false))
            HostedCalendarSync.onPreferenceChanged(context, account, generation)
            assertTrue(calendars().isEmpty())
        }
    }
}
