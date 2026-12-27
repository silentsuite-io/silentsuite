/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.accounts.AccountManager
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.net.Uri
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.CalendarContract.Reminders
import com.etebase.client.Client
import com.etebase.client.ItemMetadata
import com.etebase.client.User
import io.silentsuite.sync.CachedCollection
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.externalcaldav.ExternalCalDavWire
import io.silentsuite.sync.externalcaldav.HostedDrafts
import io.silentsuite.sync.externalcaldav.ReplicaJournal
import io.silentsuite.sync.externalcaldav.ReplicaMembership
import okhttp3.OkHttpClient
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
    val origin = "https://example.invalid/"
    val binding = HostedCalendarSync.binding(manager, account, generation, origin, "before")
    assertEquals(UUID.nameUUIDFromBytes("$generation\u0000${origin}\u0000before".toByteArray()), binding)
    assertEquals(binding, HostedCalendarSync.binding(manager, account, generation, origin, "after"))
    val first = UUID.randomUUID().toString()
    val second = UUID.randomUUID().toString()
    val expiring = UUID.randomUUID().toString()
    val event = UUID.randomUUID().toString()
    val version = UUID.randomUUID().toString()
    var sources = listOf(first, second, expiring)
    var lifecycle = "active"
    var pauseExpiring = false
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
    var recurringOrigin = false
    var deniedListing: Int? = null
    val api = HostedDavApi { path, body ->
        if (path == "sources") deniedListing?.let { throw HostedDavFailure(it) }
        if (path.endsWith("/operations")) submissions++
        if (!enabled) {
            assertEquals("sources", path)
            return@HostedDavApi JSONObject().put("enabled", false).put("sources", JSONArray().apply {
                for (id in sources) put(JSONObject().put("sourceId", id).put("epoch", epoch).put("state", lifecycle)
                    .put("validUntil", if (id == expiring) "2000-01-01T00:00:00Z" else JSONObject.NULL)
                    .put("rights", JSONArray()).put("label", JSONObject.NULL))
            })
        }
        if (lifecycle != "active") assertEquals("sources", path)
        val rights = JSONArray(if (lifecycle != "active") emptyList() else if (stale || uncertain) listOf("read") else listOf("read", "create", "update"))
        when {
            path == "sources" -> JSONObject().put("enabled", true).put("sources", JSONArray().apply {
                for (id in sources) put(JSONObject().put("sourceId", id).put("label", if (lifecycle == "unavailable") JSONObject.NULL else "Test")
                    .put("epoch", if (id == expiring && pauseExpiring) epoch + 1 else epoch).put("revision", revision)
                    .put("state", if (id == expiring && pauseExpiring) "paused" else if (uncertain) "uncertain" else lifecycle)
                    .put("stale", stale || uncertain || lifecycle != "active" || (id == expiring && pauseExpiring))
                    .put("rights", if (id == expiring && pauseExpiring) JSONArray() else rights))
            })
            path.endsWith("/changes") -> {
                pages++
                onPage?.invoke()
                check(!body.has("cursor")) // A second page fails before any partial snapshot is applied.
                val summary = if (applied && path.contains(first)) providerSummary else "Lunch"
                val lines = listOf(
                    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Test//EN", "BEGIN:VEVENT", "UID:$event",
                    "DTSTAMP:20270101T110000Z", "DTSTART:20270101T120000Z", "DTEND:20270101T130000Z",
                    "SUMMARY:$summary",
                ) + (if (recurringOrigin && path == "sources/$first/changes") listOf(
                    "RRULE:FREQ=DAILY;COUNT=2", "END:VEVENT", "BEGIN:VEVENT", "UID:$event",
                    "DTSTAMP:20270101T110000Z", "RECURRENCE-ID:20270102T120000Z",
                    "DTSTART:20270102T123000Z", "DTEND:20270102T133000Z", "SUMMARY:Original occurrence",
                ) else emptyList()) + listOf("END:VEVENT", "END:VCALENDAR", "")
                val ics = lines.joinToString("\r\n")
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
        val fake = FakeEtebaseServer()
        val sdkClient = Client.create(OkHttpClient.Builder().addInterceptor(fake).build(), fake.baseUrl)
        val sdk = com.etebase.client.Account.signup(sdkClient, User("draft-fixture", "draft@example.invalid"), "fixture-password")
        val replicaDirectory = cache.replicaDirectory(fake.baseUrl, generation)
        fun archive(sourceBinding: UUID = binding) =
            HostedDrafts(cache.hostedDraftsDirectory, sourceBinding, sdk.collectionManager, replicaDirectory)
        fun newProjection() = HostedProjection(account, client, binding, cache, guard, api, archive())
        var projection = newProjection()
        fun calendars() = HostedCalendarSync.calendars(account, client)
        fun calendar(key: String) = calendars().single { it.name == "hosted:$binding:$key" }
        fun master(key: String) = calendar(key).linkedMasters().single { it.fileName == event }
        fun titles(calendar: LocalCalendar) = requireNotNull(client.query(calendar.eventsSyncURI(), arrayOf(Events.TITLE),
            "${Events.CALENDAR_ID}=?", arrayOf(calendar.id.toString()), null)).use { cursor ->
            buildList { while (cursor.moveToNext()) add(cursor.getString(0)) }
        }
        fun insertWithReminder(calendar: LocalCalendar, title: String): Pair<Long, Uri> {
            val resolver = context.contentResolver
            val id = ContentUris.parseId(requireNotNull(resolver.insert(Events.CONTENT_URI, ContentValues().apply {
                put(Events.CALENDAR_ID, calendar.id)
                put(Events.TITLE, title)
                put(Events.DTSTART, 1_798_804_800_000L)
                put(Events.DTEND, 1_798_808_400_000L)
                put(Events.EVENT_TIMEZONE, "UTC")
                put(Events.HAS_ALARM, 1)
            })))
            val reminder = requireNotNull(resolver.insert(Reminders.CONTENT_URI, ContentValues().apply {
                put(Reminders.EVENT_ID, id)
                put(Reminders.MINUTES, 10)
                put(Reminders.METHOD, Reminders.METHOD_ALERT)
            }))
            return id to reminder
        }
        try {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals(3, calendars().size)
            val original = master(first).id
            assertNotEquals(original, master(second).id)
            assertEquals("Lunch", master(second).event?.summary)
            assertEquals("Lunch", master(first).event?.summary)
            assertEquals(1, client.update(calendar(expiring).eventsSyncURI(), ContentValues().apply {
                put(Events.TITLE, "Expires while paused")
                put(Events.DIRTY, 1)
            }, "${Events._ID}=?", arrayOf(master(expiring).id.toString())))
            pauseExpiring = true
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertTrue(archive().hasDrafts(expiring))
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
                assertFalse(archive().hasDrafts(expiring))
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
            fun assertRetired(expectedSubmissions: Int, status: String = "conflict", heldEdit: String? = null) {
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertEquals(providerSummary, master(first).event?.summary)
                assertEquals(updated, master(first).eTag)
                assertTrue(calendar(first).displayName.orEmpty().contains(status))
                assertNull(master(first).hostedProposal)
                assertFalse(calendar(first).hasPendingUpload(requireNotNull(master(first).id)))
                if (heldEdit != null) {
                    val draft = calendar(first).linkedMasters().single { it.hostedDraftTarget == event }
                    assertEquals(heldEdit, draft.event?.summary)
                    draft.delete()
                }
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
            assertRetired(submissions, "update held", "Before reconnect")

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
                if (reconnect) assertRetired(submissions, "update held", "Lost response")
                else assertRetired(submissions)
                assertEquals(checks + 1, statusChecks)
            }

            // Calendar apps commonly attach a reminder to a new event. Preserve
            // the entire local draft on each sync while that create is unsupported.
            val resolver = context.contentResolver
            val (draftId, reminder) = insertWithReminder(calendar(first), "Device reminder")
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

            // Exercise the server lifecycle with a pending provider update and a device-only draft.
            requireNotNull(resolver.insert(Reminders.CONTENT_URI, ContentValues().apply {
                put(Reminders.EVENT_ID, draftId)
                put(Reminders.MINUTES, 25)
                put(Reminders.METHOD, Reminders.METHOD_ALERT)
            }))
            val remoteRow = requireNotNull(calendar(first).findByFilename(event)?.id)
            submitted = null
            receiptPhase = "denied"
            assertEquals(1, resolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, remoteRow),
                ContentValues().apply { put(Events.TITLE, "Unsent update") }, null, null))
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            val beforePause = submissions
            val checksBeforePause = statusChecks
            val oldIntent = requireNotNull(calendar(first).findById(remoteRow).hostedProposal)
            val archived = archive()
            // Interrupt after the encrypted save and claim, before deleting the original row.
            calendar(first).update(ContentValues().apply { put(Calendars.CAL_SYNC6, "suspending") })
            archived.capture(calendar(first), first, calendar(first).findById(remoteRow), "$epoch:$revision")
            calendar(first).claimLinkedChanges(remoteRow)
            assertFalse(archive(UUID.randomUUID()).hasDrafts(first))
            assertTrue(runCatching {
                archive(UUID.randomUUID())
                    .capture(calendar(first), first, calendar(first).findById(remoteRow), "$epoch:$revision")
            }.isFailure)
            val otherServer = FakeEtebaseServer()
            val otherClient = Client.create(OkHttpClient.Builder().addInterceptor(otherServer).build(), otherServer.baseUrl)
            val otherManager = com.etebase.client.Account.signup(otherClient,
                User("other-draft-fixture", "other@example.invalid"), "other-fixture-password").collectionManager
            val folder = cache.hostedDraftsDirectory.resolve(binding.toString())
            assertTrue(runCatching {
                val otherKey = otherManager.getItemManager(otherManager.cacheLoad(folder.resolve("key").readBytes()))
                otherKey.cacheLoad(folder.resolve("$first/$remoteRow").readBytes()).contentString
            }.isFailure)
            assertEquals(1, resolver.update(ContentUris.withAppendedId(Events.CONTENT_URI, remoteRow),
                ContentValues().apply { put(Events.TITLE, "Edit during handoff") }, null, null))
            projection = newProjection()
            fun assertWithdrawn() {
                requireNotNull(resolver.query(Events.CONTENT_URI, arrayOf(Events._ID), "${Events.CALENDAR_ID}=?",
                    arrayOf(calendar(first).id.toString()), null)).use { assertEquals(0, it.count) }
                assertTrue(archived.hasDrafts(first))
                assertEquals(beforePause, submissions)
            }
            fun transition(state: String) {
                lifecycle = state
                epoch++
                revision++
            }
            for (code in listOf(401, 403)) {
                deniedListing = code
                assertTrue(runCatching { projection.run() }.exceptionOrNull() is HostedDavFailure)
                assertWithdrawn()
            }
            deniedListing = null
            transition("paused")
            repeat(2) {
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertWithdrawn()
            }
            transition("initializing")
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertWithdrawn()
            lifecycle = "active"
            revision++
            onPage = { throw HostedDavFailure(403) }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, projection.run())
            assertWithdrawn()
            onPage = null
            failNextPage = true
            assertEquals(SyncManager.ProviderOutcome.FAILURE, projection.run())
            assertWithdrawn()
            assertEquals(checksBeforePause + 2, statusChecks)
            failNextPage = false
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertEquals(checksBeforePause + 3, statusChecks)
            assertEquals(JSONObject(oldIntent).getString("opId"), requireNotNull(submitted).getString("opId"))
            fun assertRecovered() {
                val rows = calendar(first).linkedMasters()
                assertEquals(providerSummary, rows.single { it.fileName == event }.event?.summary)
                assertEquals("Edit during handoff", rows.single { it.hostedDraftTarget == event }.event?.summary)
                val localDraft = rows.single { it.fileName == null && it.hostedDraftTarget == null }
                assertEquals("Edited after unknown outcome", localDraft.event?.summary)
                assertTrue(localDraft.content.contains("BEGIN:VALARM"))
                assertEquals(beforePause, submissions)
                assertFalse(archived.hasDrafts(first))
            }
            assertRecovered()
            // Provider 401 leaves the source listed, but blocks all content until reauthorization.
            transition("unauthorized")
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertWithdrawn()
            lifecycle = "unavailable"
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertWithdrawn()
            transition("initializing")
            enabled = false
            assertEquals(SyncManager.ProviderOutcome.SKIPPED, projection.run())
            assertWithdrawn()
            enabled = true
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertWithdrawn()
            lifecycle = "active"
            revision++
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertRecovered()
            transition("unauthorized")
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertWithdrawn()
            sources = emptyList() // Confirmed read loss removes the server source.
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            assertTrue(calendars().isEmpty())
            assertFalse(archived.hasDrafts(first))

            fun checkIndependentWithdrawals() {
                sources = List(3) { UUID.randomUUID().toString() }
                transition("active")
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                // Use provider enumeration order so the independent cleanup follows the affected calendar.
                val (destination, peer, origin) = calendars().map { requireNotNull(it.name).substringAfterLast(':') }
                val moved = requireNotNull(master(origin).id)
                val destinationId = calendar(destination).id
                val before = submissions
                assertEquals(1, client.update(calendar(origin).eventsSyncURI(), ContentValues().apply {
                    put(Events.CALENDAR_ID, destinationId)
                    put(Events.DIRTY, 0)
                }, "${Events._ID}=?", arrayOf(moved.toString())))
                requireNotNull(client.query(calendar(destination).eventsSyncURI(), arrayOf(Events.SYNC_DATA8),
                    "${Events._ID}=? AND ${Events.CALENDAR_ID}=?", arrayOf(moved.toString(), destinationId.toString()), null)).use {
                    assertTrue(it.moveToFirst())
                    assertEquals("linked-v1:${calendar(origin).name}", it.getString(0))
                }
                fun rowCount(key: String) = requireNotNull(client.query(calendar(key).eventsSyncURI(), arrayOf(Events._ID),
                    "${Events.CALENDAR_ID}=?", arrayOf(calendar(key).id.toString()), null)).use { it.count }

                assertEquals(2, rowCount(destination))
                assertEquals(1, rowCount(peer))
                transition("paused")
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertEquals(0, rowCount(destination))
                assertEquals(0, rowCount(peer))
                assertFalse(archived.hasDrafts(destination))

                transition("active")
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertNotNull(master(origin).id)
                // Block one encrypted capture with a regular file at that source's draft directory.
                val blocked = calendars().first().let { requireNotNull(it.name).substringAfterLast(':') }
                val removed = calendars().last().let { requireNotNull(it.name).substringAfterLast(':') }
                val dirty = requireNotNull(master(blocked).id)
                assertEquals(1, client.update(calendar(blocked).eventsSyncURI(), ContentValues().apply {
                    put(Events.TITLE, "Keep through withdrawal retry")
                    put(Events.DIRTY, 1)
                }, "${Events._ID}=?", arrayOf(dirty.toString())))
                val obstruction = folder.resolve(blocked)
                assertTrue(obstruction.createNewFile())
                try {
                    sources = sources - removed
                    transition("paused")
                    assertEquals(SyncManager.ProviderOutcome.FAILURE, projection.run())
                    assertTrue(calendars().none { it.name == "hosted:$binding:$removed" })
                    assertEquals("Keep through withdrawal retry", calendar(blocked).findById(dirty).event?.summary)
                } finally {
                    assertTrue(obstruction.delete())
                }
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertEquals(0, rowCount(blocked))
                assertTrue(archived.hasDrafts(blocked))
                assertEquals(before, submissions)
            }
            checkIndependentWithdrawals()

            fun checkMovedDraftRecovery(revokeBeforeRecovery: Boolean) {
                sources = listOf(first, expiring)
                pauseExpiring = false
                transition("active")
                providerSummary = "Origin provider event"
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                val origin = calendar(first)
                val destination = calendar(expiring)
                val before = submissions
                val heldTitle = "Device-only appointment"
                val editTitle = "Unsent origin correction"
                val (local, _) = insertWithReminder(origin, heldTitle)
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                assertTrue(origin.findById(local).hostedBase.orEmpty().startsWith("held:"))
                assertFalse(origin.hasPendingUpload(local))
                val remote = master(first)
                assertEquals(providerSummary, remote.event?.summary)
                for (id in listOf(local, requireNotNull(remote.id))) {
                    assertEquals(1, client.update(origin.eventsSyncURI(), ContentValues().apply {
                        put(Events.CALENDAR_ID, destination.id)
                        if (id == local) put(Events.DIRTY, 0) else {
                            put(Events.TITLE, editTitle)
                            put(Events.DIRTY, 1)
                        }
                    }, "${Events._ID}=?", arrayOf(id.toString())))
                }
                assertEquals(setOf("Lunch", heldTitle, editTitle), titles(destination).toSet())
                // Only the destination changes state. The origin remains active at its existing epoch and revision.
                pauseExpiring = true
                failNextPage = revokeBeforeRecovery
                val pagesBeforePause = pages
                val expected = if (revokeBeforeRecovery) SyncManager.ProviderOutcome.FAILURE else SyncManager.ProviderOutcome.SUCCESS
                assertEquals(expected, projection.run())
                assertTrue(pages > pagesBeforePause)
                assertTrue(titles(destination).isEmpty())
                assertFalse(archived.hasDrafts(expiring))
                failNextPage = false
                if (revokeBeforeRecovery) {
                    assertTrue(archived.hasDrafts(first))
                    assertTrue(origin.linkedMasters().isEmpty())
                } else {
                    val rows = origin.linkedMasters()
                    assertEquals(providerSummary, rows.single { it.fileName == event }.event?.summary)
                    val heldCreate = rows.single { it.event?.summary == heldTitle }
                    val heldUpdate = rows.single { it.event?.summary == editTitle }
                    assertNull(heldCreate.hostedDraftTarget)
                    assertTrue(heldCreate.content.contains("BEGIN:VALARM"))
                    assertEquals(event, heldUpdate.hostedDraftTarget)
                    for (draft in listOf(heldCreate, heldUpdate)) {
                        assertNull(draft.fileName)
                        assertTrue(draft.hostedBase.orEmpty().startsWith("held:"))
                        assertNull(draft.hostedProposal)
                        assertFalse(origin.hasPendingUpload(requireNotNull(draft.id)))
                    }
                    assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                }
                // Restoring destination access cannot publish anything belonging to the revoked origin.
                sources = listOf(expiring)
                pauseExpiring = false
                epoch += 2
                revision++
                repeat(2) {
                    assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                    assertEquals(listOf(destination.id), calendars().map { it.id })
                    assertEquals(listOf("Lunch"), titles(destination))
                    assertFalse(archived.hasDrafts(first))
                    assertEquals(before, submissions)
                }
                sources = emptyList()
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
            }
            checkMovedDraftRecovery(revokeBeforeRecovery = false)
            checkMovedDraftRecovery(revokeBeforeRecovery = true)

            fun checkMovedReplicaAndOccurrence() {
                sources = listOf(first, expiring)
                transition("active")
                recurringOrigin = true
                pauseExpiring = false
                assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                val origin = calendar(first)
                val destination = calendar(expiring)
                val before = submissions
                val original = master(first)
                val occurrence = requireNotNull(client.query(origin.eventsSyncURI(), arrayOf(Events._ID),
                    "${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID}=?",
                    arrayOf(origin.id.toString(), original.id.toString()), null)).use {
                    assertEquals(1, it.count)
                    assertTrue(it.moveToFirst())
                    it.getLong(0)
                }
                val correction = "Edited second occurrence"
                assertEquals(1, client.update(origin.eventsSyncURI(), ContentValues().apply {
                    put(Events.CALENDAR_ID, destination.id)
                    put(Events.TITLE, correction)
                    put(Events.DIRTY, 1)
                }, "${Events._ID}=?", arrayOf(occurrence.toString())))
                assertEquals(original.id, master(first).id)

                val collectionManager = sdk.collectionManager
                val collection = collectionManager.create(ExternalCalDavWire.COLLECTION_TYPE, ItemMetadata().apply { name = "Replica" }, "")
                ReplicaMembership(replicaDirectory).use { it.listed(collectionManager, collection) }
                LocalCalendar.create(account, client, CachedCollection(collection, collection.meta, collection.collectionType))
                val replica = requireNotNull(LocalCalendar.findByName(account, client, LocalCalendar.Factory, collection.uid))
                try {
                    val replicaTarget = collectionManager.getItemManager(collection).create(ItemMetadata(), "").uid
                    val replicaRow = ContentUris.parseId(requireNotNull(client.insert(replica.eventsSyncURI(), ContentValues().apply {
                        put(Events.CALENDAR_ID, replica.id)
                        put(Events._SYNC_ID, replicaTarget)
                        put(Events.UID_2445, "replica-event")
                        put(Events.SYNC_DATA8, "linked-v1:${collection.uid}")
                        put(Events.TITLE, "Replica original")
                        put(Events.DTSTART, 1_798_804_800_000L)
                        put(Events.DTEND, 1_798_808_400_000L)
                        put(Events.EVENT_TIMEZONE, "UTC")
                    })))
                    val replicaEdit = "Unsent replica correction"
                    assertEquals(1, client.update(replica.eventsSyncURI(), ContentValues().apply {
                        put(Events.CALENDAR_ID, destination.id)
                        put(Events.TITLE, replicaEdit)
                        put(Events.DIRTY, 0)
                    }, "${Events._ID}=?", arrayOf(replicaRow.toString())))
                    assertEquals(setOf("Lunch", correction, replicaEdit), titles(destination).toSet())
                    pauseExpiring = true
                    assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                    assertTrue(titles(destination).isEmpty())
                    assertFalse(archived.hasDrafts(expiring))
                    val held = origin.linkedMasters().single { it.fileName == null && it.content.contains(correction) }
                    assertEquals(event, held.hostedDraftTarget)
                    assertTrue(held.hostedBase.orEmpty().startsWith("held:"))
                    assertFalse(origin.hasPendingUpload(requireNotNull(held.id)))
                    assertFalse(held.content.contains(replicaEdit))
                    requireNotNull(client.query(origin.eventsSyncURI(), arrayOf(Events.DTSTART),
                        "${Events.CALENDAR_ID}=? AND ${Events.TITLE}=?", arrayOf(origin.id.toString(), correction), null)).use {
                        assertEquals(1, it.count)
                        assertTrue(it.moveToFirst())
                        assertEquals(java.time.Instant.parse("2027-01-02T12:30:00Z").toEpochMilli(), it.getLong(0))
                    }
                    assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())

                    sources = listOf(expiring)
                    pauseExpiring = false
                    epoch += 2
                    revision++
                    assertEquals(SyncManager.ProviderOutcome.SUCCESS, projection.run())
                    assertEquals(listOf("Lunch"), titles(destination))
                    assertEquals(listOf(destination.id), calendars().map { it.id })
                    assertFalse(archived.hasDrafts(first))
                    ReplicaJournal(replicaDirectory.resolve("${collection.uid}.db"), collectionManager.getItemManager(collection)).use { journal ->
                        val draft = requireNotNull(journal.draft(journal.keys("drafts").single()))
                        assertNull(draft.row)
                        assertEquals(replicaTarget, draft.target)
                        assertTrue(draft.proposal.contains("SUMMARY:$replicaEdit"))
                        assertFalse(draft.proposal.contains(correction))
                        assertTrue(journal.keys("edits").isEmpty())
                    }
                    assertEquals(before, submissions)
                } finally {
                    replica.delete()
                }
            }
            checkMovedReplicaAndOccurrence()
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
