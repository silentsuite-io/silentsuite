/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Reminders
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.externalcaldav.HostedCalendarSync
import io.silentsuite.sync.externalcaldav.HostedDavApi
import io.silentsuite.sync.externalcaldav.HostedDavFailure
import io.silentsuite.sync.externalcaldav.HostedProjection
import io.silentsuite.sync.externalcaldav.HostedSource
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import java.util.Base64
import java.util.UUID

/** Installed over the predecessor by run-registry-process-boundary.sh. No external traffic. */
internal fun checkHostedCalendarUpgrade(context: Context, account: Account, generation: String) {
    checkHostedSnapshotEncoding()
    val manager = AccountManager.get(context)
    assertFalse(HostedCalendarSync.enabled(manager, account, generation))
    assertFalse(HostedCalendarSync.setEnabled(manager, account, "other-generation", true))
    assertTrue(HostedCalendarSync.setEnabled(manager, account, generation, true))
    assertFalse(HostedCalendarSync.enabled(manager, account, "other-generation"))
    val binding = UUID.randomUUID()
    val first = UUID.randomUUID().toString()
    val second = UUID.randomUUID().toString()
    val expiring = UUID.randomUUID().toString()
    val event = UUID.randomUUID().toString()
    val version = UUID.randomUUID().toString()
    var sources = listOf(first, second, expiring)
    var enabled = true
    var stale = false
    var uncertain = false
    var receiptPhase = "applied"
    var pages = 0
    var onPage: (() -> Unit)? = null
    var lastSubmissionId: String? = null
    var statusChecks = 0
    var submissions = 0
    var refuse: Int? = null
    var staleOnRefusal = false
    var revision = 1L
    var epoch = 1L
    var attempted: String? = null
    var failNextPage = false
    var submitted: JSONObject? = null
    var applied = false
    var updated = UUID.randomUUID().toString()
    var providerSummary = "Rescheduled"
    val api = HostedDavApi { path, body ->
        if (!enabled) {
            assertEquals("sources", path)
            return@HostedDavApi JSONObject().put("enabled", false).put("sources", JSONArray().apply {
                for (id in sources) put(JSONObject().put("sourceId", id).put("state", "active")
                    .put("validUntil", if (id == expiring) "2000-01-01T00:00:00Z" else JSONObject.NULL)
                    .put("rights", JSONArray()).put("label", JSONObject.NULL))
            })
        }
        val rights = JSONArray(if (stale || uncertain) listOf("read") else listOf("read", "create", "update"))
        when {
            path == "sources" -> JSONObject().put("enabled", true).put("sources", JSONArray().apply {
                for (id in sources) put(JSONObject().put("sourceId", id).put("label", "Test")
                    .put("epoch", epoch).put("revision", revision).put("state", if (uncertain) "uncertain" else "active")
                    .put("stale", stale || uncertain).put("rights", rights))
            })
            path.endsWith("/changes") -> {
                pages++
                onPage?.invoke()
                check(!body.has("cursor")) // A second page fails before any partial snapshot is applied.
                val summary = if (applied && path.contains(first)) providerSummary else "Lunch"
                val ics = listOf(
                    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:$event",
                    "DTSTAMP:20270101T110000Z", "DTSTART:20270101T120000Z", "DTEND:20270101T130000Z",
                    "SUMMARY:$summary", "END:VEVENT", "END:VCALENDAR", "",
                ).joinToString("\r\n")
                JSONObject().put("targetRevision", revision).put("stale", stale || uncertain).put("reset", true)
                    .put("removals", JSONArray()).put("upserts", JSONArray().put(JSONObject()
                        .put("resourceId", event).put("version", if (summary == "Lunch") version else updated)
                        .put("rights", rights).apply {
                            if (path.contains(second)) put("icsBase64", Base64.getEncoder().encodeToString(ics.toByteArray()))
                            else put("ics", ics)
                        }))
                    .put("nextCursor", if (failNextPage) "more" else JSONObject.NULL)
            }
            path == "sources/$first/operations" -> {
                submissions++
                lastSubmissionId = body.getString("opId")
                refuse?.let {
                    if (staleOnRefusal) uncertain = true
                    throw HostedDavFailure(it)
                }
                if (receiptPhase != "applied") {
                    assertNull(submitted)
                    attempted = body.getString("opId")
                }
                if (attempted == null) {
                    attempted = body.getString("opId")
                    throw HostedDavFailure(503)
                }
                assertEquals(attempted, body.getString("opId"))
                assertNull(submitted)
                submitted = body
                JSONObject().put("opId", body.getString("opId")).put("phase", "queued")
            }
            path == "sources/$first/operation-status" -> {
                statusChecks++
                if (submitted == null) throw HostedDavFailure(404)
                assertEquals(requireNotNull(submitted).getString("opId"), body.getString("opId"))
                JSONObject().put("opId", body.getString("opId")).put("phase", receiptPhase)
                    .put("result", if (receiptPhase == "applied")
                        JSONObject().put("resourceId", event).put("version", updated) else JSONObject.NULL)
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
            assertEquals(3, calendars().size)
            val original = master(first).id
            assertNotEquals(original, master(second).id)
            assertEquals("Lunch", master(second).event?.summary)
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
            assertEquals(SyncManager.ProviderOutcome.FAILURE, projection.run())
            assertNotNull(attempted)
            assertNull(submitted)
            assertEquals(original, master(first).id)
            assertTrue(calendar(first).hasPendingUpload(requireNotNull(original)))
            val pendingBeforeOutage = requireNotNull(master(first).hostedProposal)
            sources = listOf(first, expiring)
            enabled = false
            repeat(2) {
                assertEquals(SyncManager.ProviderOutcome.SKIPPED, projection.run())
                assertEquals(original, master(first).id)
                assertEquals("Rescheduled", master(first).event?.summary)
                assertTrue(calendar(first).hasPendingUpload(requireNotNull(original)))
                assertEquals(pendingBeforeOutage, master(first).hostedProposal)
                assertEquals(listOf(calendar(first).id), calendars().map { it.id })
                for (retained in calendars()) {
                    assertEquals("Test (CalDAV, unavailable)", retained.displayName)
                    requireNotNull(client.query(retained.calendarSyncURI(), arrayOf(Calendars.CALENDAR_ACCESS_LEVEL),
                        null, null, null)).use { cursor ->
                        assertTrue(cursor.moveToFirst())
                        assertEquals(Calendars.CAL_ACCESS_READ, cursor.getInt(0))
                    }
                }
            }
            enabled = true
            sources = listOf(first)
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
            for (phase in listOf("conflict", "denied", "unsupported", "unknown")) {
                submitted = null
                receiptPhase = phase
                val deviceId = requireNotNull(master(first).id)
                assertEquals(1, client.update(calendar(first).eventsSyncURI(), ContentValues().apply {
                    put(Events.TITLE, "Device change")
                    put(Events.DIRTY, 1)
                }, "${Events._ID}=?", arrayOf(deviceId.toString())))
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                val pending = requireNotNull(master(first).hostedProposal)
                val before = statusChecks
                uncertain = true
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertEquals(deviceId, master(first).id)
                assertEquals("Device change", master(first).event?.summary)
                assertEquals(pending, master(first).hostedProposal)
                assertEquals(before, statusChecks)
                assertTrue(calendar(first).displayName.orEmpty().contains("stale"))
                requireNotNull(client.query(calendar(first).calendarSyncURI(),
                    arrayOf(Calendars.CALENDAR_ACCESS_LEVEL), null, null, null)).use { cursor ->
                    assertTrue(cursor.moveToFirst())
                    assertEquals(Calendars.CAL_ACCESS_READ, cursor.getInt(0))
                }
                uncertain = false
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertTrue(calendar(first).displayName.orEmpty().contains("conflict"))
                assertEquals(providerSummary, master(first).event?.summary)
                assertNull(master(first).hostedProposal)
                assertFalse(calendar(first).hasPendingUpload(requireNotNull(master(first).id)))
                providerSummary = "Provider update after $phase"
                updated = UUID.randomUUID().toString()
                revision++
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertEquals(before + 1, statusChecks)
                assertEquals(providerSummary, master(first).event?.summary)
                assertFalse(calendar(first).displayName.orEmpty().contains("conflict"))
            }
            fun changeDevice(title: String, unsupported: Boolean = false) {
                val id = requireNotNull(master(first).id)
                assertEquals(1, client.update(calendar(first).eventsSyncURI(), ContentValues().apply {
                    put(Events.TITLE, title)
                    if (unsupported) put(Events.UID_2445, UUID.randomUUID().toString())
                    put(Events.DIRTY, 1)
                }, "${Events._ID}=?", arrayOf(id.toString())))
            }
            fun advanceProvider() {
                updated = UUID.randomUUID().toString()
                revision++
                providerSummary = "Provider update $revision"
            }
            fun assertRetired(expectedSubmissions: Int, status: String = "conflict") {
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertEquals(providerSummary, master(first).event?.summary)
                assertEquals(updated, master(first).eTag)
                assertTrue(calendar(first).displayName.orEmpty().contains(status))
                assertNull(master(first).hostedProposal)
                assertFalse(calendar(first).hasPendingUpload(requireNotNull(master(first).id)))
                val checks = statusChecks
                advanceProvider()
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertEquals(providerSummary, master(first).event?.summary)
                assertFalse(calendar(first).displayName.orEmpty().contains(status))
                assertEquals(expectedSubmissions, submissions)
                assertEquals(checks, statusChecks)
            }
            // Offline race, unsupported identity change and old authorization.
            changeDevice("Offline")
            advanceProvider()
            assertRetired(submissions)
            changeDevice("Changed identity", unsupported = true)
            assertRetired(submissions, "unsupported")
            changeDevice("Before reconnect")
            epoch++
            assertRetired(submissions)

            // Refusals without receipts must never be resubmitted.
            submitted = null
            for (code in listOf(400, 403, 404, 409, 413)) {
                changeDevice("Refused $code")
                refuse = code
                assertRetired(submissions + 1)
            }
            changeDevice("Uncertain during submission")
            refuse = 403
            staleOnRefusal = true
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            val refused = requireNotNull(master(first).hostedProposal)
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals(refused, master(first).hostedProposal)
            assertEquals("Uncertain during submission", master(first).event?.summary)
            uncertain = false
            staleOnRefusal = false
            assertRetired(submissions)

            // A transient request loss preserves the proposal. Missing receipts
            // after a new epoch or a changed local edit cannot authorize a replay.
            for (reconnect in listOf(true, false)) {
                changeDevice("Lost response")
                refuse = 503
                assertEquals(SyncManager.ProviderOutcome.FAILURE, projection.run())
                val pending = requireNotNull(master(first).hostedProposal)
                stale = true
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertEquals(pending, master(first).hostedProposal)
                stale = false
                if (reconnect) epoch++ else changeDevice("New edit")
                val checks = statusChecks
                assertRetired(submissions)
                assertEquals(checks + 1, statusChecks)
            }

            // Calendar apps commonly attach a reminder to a new event. Preserve
            // the entire local draft on each sync while that create is unsupported.
            val resolver = context.contentResolver
            val draftId = ContentUris.parseId(requireNotNull(resolver.insert(Events.CONTENT_URI, ContentValues().apply {
                put(Events.CALENDAR_ID, calendar(first).id)
                put(Events.TITLE, "Device reminder")
                put(Events.DTSTART, 1_798_804_800_000L)
                put(Events.DTEND, 1_798_808_400_000L)
                put(Events.EVENT_TIMEZONE, "UTC")
                put(Events.HAS_ALARM, 1)
            })))
            val reminder = requireNotNull(resolver.insert(Reminders.CONTENT_URI, ContentValues().apply {
                put(Reminders.EVENT_ID, draftId)
                put(Reminders.MINUTES, 10)
                put(Reminders.METHOD, Reminders.METHOD_ALERT)
            }))
            val beforeCreate = submissions
            var heldPages = 0
            repeat(2) { iteration ->
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                val draft = calendar(first).findById(draftId)
                assertEquals("Device reminder", draft.event?.summary)
                assertTrue(draft.content.contains("BEGIN:VALARM"))
                assertFalse(calendar(first).hasPendingUpload(draftId))
                assertNull(draft.hostedProposal)
                assertTrue(calendar(first).displayName.orEmpty().contains("unsupported, saved on device"))
                assertEquals(beforeCreate, submissions)
                if (iteration == 0) heldPages = pages else assertEquals(heldPages, pages)
            }
            fun assertWritableGrant() {
                requireNotNull(client.query(calendar(first).calendarSyncURI(),
                    arrayOf(Calendars.CALENDAR_ACCESS_LEVEL, Calendars.CAL_SYNC1), null, null, null)).use {
                    assertTrue(it.moveToFirst())
                    assertEquals(Calendars.CAL_ACCESS_CONTRIBUTOR, it.getInt(0))
                    assertEquals("$epoch:$revision", it.getString(1))
                }
            }
            fun editDraft(title: String) {
                assertEquals(1, resolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, draftId),
                    ContentValues().apply { put(Events.TITLE, title) }, null, null))
            }
            // An unsubmitted edit made under the old grant cannot acquire the new epoch.
            assertEquals(1, resolver.delete(reminder, null, null))
            editDraft("Before reauthorization")
            epoch++
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertWritableGrant()
            assertEquals("Before reauthorization", calendar(first).findById(draftId).event?.summary)
            assertFalse(calendar(first).hasPendingUpload(draftId))
            assertEquals(beforeCreate, submissions)

            // An edit arriving after the grant scan must keep the calendar fenced.
            epoch++
            onPage = {
                onPage = null
                client.update(calendar(first).eventsSyncURI(), ContentValues().apply {
                    put(Events.TITLE, "During reauthorization")
                    put(Events.DIRTY, 1)
                }, "${Events._ID}=?", arrayOf(draftId.toString()))
            }
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            requireNotNull(client.query(calendar(first).calendarSyncURI(),
                arrayOf(Calendars.CAL_SYNC1, Calendars.CALENDAR_ACCESS_LEVEL), null, null, null)).use {
                assertTrue(it.moveToFirst())
                assertEquals("${epoch - 1}:$revision", it.getString(0))
                assertEquals(Calendars.CAL_ACCESS_READ, it.getInt(1))
            }
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertWritableGrant()
            assertEquals(beforeCreate, submissions)
            editDraft("Retry after reauthorization")
            refuse = 403
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            val refusedId = requireNotNull(lastSubmissionId)
            val pagesAfterRefusal = pages
            assertEquals(beforeCreate + 1, submissions)
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals(beforeCreate + 1, submissions)
            assertEquals(pagesAfterRefusal, pages)
            assertWritableGrant()
            assertEquals("Retry after reauthorization", calendar(first).findById(draftId).event?.summary)

            // Recover a process death after clearing DIRTY while a newer local
            // edit was racing settlement. Recover the edit before trying a new ID.
            editDraft("Corrected after refusal")
            assertEquals(1, client.update(calendar(first).eventsSyncURI(), ContentValues().apply {
                put(Events.DIRTY, 0)
                put(Events.SYNC_DATA5, "holding-create-v1")
            }, "${Events._ID}=?", arrayOf(draftId.toString())))
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertTrue(calendar(first).hasPendingUpload(draftId))
            assertEquals(beforeCreate + 1, submissions)
            refuse = 503
            assertEquals(SyncManager.ProviderOutcome.FAILURE, projection.run())
            val lostId = requireNotNull(lastSubmissionId)
            assertNotEquals(refusedId, lostId)
            assertNotNull(calendar(first).findById(draftId).hostedProposal)
            epoch++
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertWritableGrant()
            assertNull(calendar(first).findById(draftId).hostedProposal)
            assertEquals(beforeCreate + 2, submissions)
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals(beforeCreate + 2, submissions)
            editDraft("Corrected after reconnect")
            refuse = null
            receiptPhase = "unknown"
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            val retry = requireNotNull(submitted)
            assertNotEquals(lostId, retry.getString("opId"))
            assertEquals("create", retry.getString("action"))
            assertEquals(epoch, retry.getLong("epoch"))
            assertEquals("Corrected after reconnect", retry.getJSONObject("fields").getString("SUMMARY"))
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            editDraft("Edited after unknown outcome")
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals(beforeCreate + 3, submissions)
            assertEquals("Edited after unknown outcome", calendar(first).findById(draftId).event?.summary)
            assertTrue(calendar(first).displayName.orEmpty().contains("check provider"))
            assertWritableGrant()
        } finally {
            assertTrue(HostedCalendarSync.setEnabled(manager, account, generation, false))
            HostedCalendarSync.onPreferenceChanged(context, account, generation)
            assertTrue(calendars().isEmpty())
        }
    }
}

private fun checkHostedSnapshotEncoding() {
    val read = JSONArray(listOf("read"))
    val source = HostedSource(JSONObject().put("sourceId", UUID.randomUUID().toString())
        .put("epoch", 1).put("revision", 2).put("state", "uncertain").put("stale", true)
        .put("rights", read).put("label", "Test"))
    assertTrue(source.stale)
    assertEquals(setOf("read"), source.rights)
    val id = UUID.randomUUID().toString()
    fun readSecondPage(payload: JSONObject) = source.snapshot(HostedDavApi { _, request ->
        val second = request.has("cursor")
        val item = if (second) payload.put("resourceId", id)
            else JSONObject().put("resourceId", UUID.randomUUID().toString()).put("ics", "First")
        item.put("version", UUID.randomUUID().toString()).put("rights", read)
        JSONObject().put("targetRevision", 2).put("reset", true).put("stale", true)
            .put("removals", JSONArray()).put("upserts", JSONArray().put(item))
            .put("nextCursor", if (second) JSONObject.NULL else "next")
    }).getValue(id)

    val limit = 1024 * 1024
    val original = "é".repeat(limit / 2)
    val encoded = Base64.getEncoder().encodeToString(original.toByteArray())
    val decoded = readSecondPage(JSONObject().put("icsBase64", encoded))
    assertEquals(setOf("read"), decoded.rights)
    assertTrue(decoded.ics == original)
    fun reject(payload: JSONObject) {
        assertTrue(runCatching { readSecondPage(payload) }.isFailure)
    }
    reject(JSONObject())
    reject(JSONObject().put("ics", "A").put("icsBase64", "QQ=="))
    reject(JSONObject().put("ics", JSONObject.NULL))
    reject(JSONObject().put("ics", original + "x"))
    reject(JSONObject().put("icsBase64", Base64.getEncoder().encodeToString(ByteArray(limit + 1))))
    reject(JSONObject().put("icsBase64", encoded + "AAAA"))
    for (invalid in listOf("QQ", "QR==", "/w==", "QQ==\n", "____")) {
        reject(JSONObject().put("icsBase64", invalid))
    }
}
