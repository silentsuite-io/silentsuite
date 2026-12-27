package io.silentsuite.sync.ui.importlocal

import android.content.Context
import android.provider.CalendarContract.Calendars
import at.bitfire.ical4android.Event
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalEvent
import net.fortuna.ical4j.model.property.XProperty
import java.security.MessageDigest
import java.util.UUID

/** A source marker lives in the encrypted event, never in preferences or the public UID. */
internal object GuideEvent {
    private const val MARKER = "X-SILENTSUITE-ANDROID-IMPORT-SOURCE"

    fun calendarKey(source: LocalCalendar): String {
        val sync = checkNotNull(source.provider.query(source.calendarSyncURI(), arrayOf(Calendars._SYNC_ID),
            null, null, null)).use {
            check(it.moveToFirst())
            it.getString(0)?.takeIf(String::isNotBlank)
        }
        if (sync != null) return "sync:$sync"
        // Several calendars can have the same owner. Never authorize an update by owner alone then.
        val owner = source.ownerAccount?.takeIf(String::isNotBlank)
        if (owner != null) {
            val unique = source.provider.query(Calendars.CONTENT_URI, arrayOf(Calendars._ID),
                "${Calendars.ACCOUNT_TYPE}=? AND ${Calendars.ACCOUNT_NAME}=? AND ${Calendars.OWNER_ACCOUNT}=? AND ${Calendars.DELETED}=0",
                arrayOf(source.account.type, source.account.name, owner), null)?.use {
                it.count == 1 && it.moveToFirst() && it.getLong(0) == source.id
            }
            if (unique == true) return "owner:$owner"
        }
        return "row:${source.id}"
    }

    // Shared preferences are excluded from backup and device transfer. A restored
    // installation must never acquire authority to update another phone's row 12.
    fun installation(context: Context) = lazy { installationId(context) }

    @Synchronized
    private fun installationId(context: Context): String {
        val prefs = context.getSharedPreferences("import_guide", Context.MODE_PRIVATE)
        val name = "calendar_import_installation"
        prefs.getString(name, null)?.takeIf(String::isNotBlank)?.let { return it }
        val id = UUID.randomUUID().toString()
        check(prefs.edit().putString(name, id).commit())
        return id
    }

    fun local(calendar: String, item: String) = calendar.startsWith("row:") || item.startsWith("row:")

    fun sourceKey(type: String, account: String, calendar: String, item: String, installation: Lazy<String>): String {
        val parts = mutableListOf("silentsuite-android-v1", type, account, calendar, item)
        if (local(calendar, item)) parts.add(installation.value)
        val bytes = parts.joinToString("") { "${it.length}:$it" }.toByteArray()
        return MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }
    }

    fun qualified(key: String) = UUID.nameUUIDFromBytes(key.toByteArray()).toString()

    fun mark(event: Event, key: String) {
        event.unknownProperties.removeAll { it.name.equals(MARKER, true) }
        event.unknownProperties += XProperty(MARKER, key)
    }

    fun matches(row: LocalEvent, key: String): Boolean =
        requireNotNull(row.event).unknownProperties.filter { it.name.equals(MARKER, true) }
            .singleOrNull()?.value == key

    // Compare the fields both file and phone imports can preserve. Android writes default
    // visibility as public, reduces email alarms to display reminders, and combines EXDATEs.
    // The source marker, vendor extensions, attendees and export timestamps aren't content.
    private fun normalized(row: LocalEvent): List<List<Any?>> {
        val master = requireNotNull(row.event)
        return (listOf(master) + master.exceptions.sortedBy { it.recurrenceId?.date?.time }).map { event ->
            listOf(
                event.summary, event.location, event.description, event.status?.value,
                event.classification?.value ?: "PUBLIC", event.opaque,
                event.dtStart?.toString(), event.dtEnd?.toString(), event.duration?.toString(),
                event.recurrenceId?.toString(),
                event.rRules.map { it.value }.sorted(), event.exRules.map { it.value }.sorted(),
                event.exDates.flatMap { it.dates }.map { it.time }.sorted(),
                event.rDates.flatMap { it.dates }.map { it.time }.sorted(),
                event.alarms.map { it.trigger.toString() }.sorted(),
            )
        }
    }

    data class Entry(val source: LocalCalendar, val row: LocalEvent, val uid: String, val key: String?,
                     val preserve: Boolean = false)

    /** Prefer a known source, then an equivalent old copy. UID equality alone never authorizes Update. */
    fun resolve(entries: List<Entry>, destination: LocalCalendar, result: ResultFragment.ImportResult): List<Entry> =
        entries.groupBy { it.uid }.flatMap { (uid, group) ->
            // The individual picker retains its existing handling of stable IDs.
            if (group.all { it.key == null }) return@flatMap group
            val plain = destination.importMatches(uid)
            var available = plain.isEmpty()
            val seen = mutableSetOf<List<List<Any?>>>()
            // If A and B became identical, keep the match with its original provenance.
            val ordered = group.sortedByDescending { entry ->
                plain.any { matches(it, checkNotNull(entry.key)) }
            }
            ordered.mapNotNull { entry ->
                val key = checkNotNull(entry.key)
                val qualified = qualified(key)
                val variants = destination.importMatches(qualified)
                val content by lazy { normalized(entry.row) }
                if (group.size > 1 && !seen.add(content)) return@mapNotNull null
                when {
                    variants.any { matches(it, key) } -> entry.copy(uid = qualified)
                    plain.any { matches(it, key) } -> entry
                    plain.any { normalized(it) == content } -> entry.copy(preserve = true)
                    available && !entry.row.providerUid.isNullOrBlank() -> entry.also { available = false }
                    else -> {
                        // An editor may have stripped the marker. Never overwrite an
                        // unproven match or prevent the remaining events from importing.
                        if (variants.isNotEmpty()) {
                            if (variants.any { normalized(it) == content })
                                return@mapNotNull entry.copy(uid = qualified, preserve = true)
                            result.failed++
                            return@mapNotNull null
                        }
                        if (plain.isNotEmpty()) result.ambiguous = true
                        entry.copy(uid = qualified)
                    }
                }
            }
        }
}
