/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.importlocal

import android.content.Context
import android.provider.CalendarContract
import android.provider.ContactsContract
import at.bitfire.ical4android.*
import at.bitfire.vcard4android.Contact
import at.bitfire.vcard4android.ContactsStorageException
import ezvcard.io.CannotParseException
import io.silentsuite.sync.resource.*
import io.silentsuite.sync.syncadapter.ContactsSyncManager
import io.silentsuite.sync.ui.webapp.WebTransfers
import io.silentsuite.sync.utils.TaskProviderHandling
import java.io.IOException
import io.silentsuite.sync.Constants.ETEBASE_TYPE_ADDRESS_BOOK
import io.silentsuite.sync.Constants.ETEBASE_TYPE_CALENDAR
import io.silentsuite.sync.Constants.ETEBASE_TYPE_TASKS
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.importlocal.ResultFragment.ImportResult
import java.io.FileNotFoundException
import java.io.InputStreamReader
import java.io.InputStream
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import okio.Buffer
import okio.source

/** Read at most one byte past the limit before handing anything to a parser. */
internal fun InputStream.guideReader(type: Type, checkActive: () -> Unit): InputStreamReader {
    val limit = (if (type == Type.CONTACTS) 50L else 10L) * 1024 * 1024
    val buffer = Buffer()
    val input = source()
    while (buffer.size <= limit) {
        checkActive()
        if (input.read(buffer, minOf(8192L, limit + 1 - buffer.size)) == -1L)
            return buffer.inputStream().reader(Charsets.UTF_8)
    }
    throw IOException("Import file too large")
}

internal class GuideFileAccess(
    val target: GuideImport.Target,
    val beforeInspection: () -> Boolean,
    val stillCurrent: () -> Boolean,
)

/** The caller owns the stream and schedules sync for any written prefix, even on cancellation. */
internal suspend fun importFileEntries(
    context: Context,
    identity: CollectionLifecycleIdentity,
    profile: String?,
    importReader: InputStreamReader,
    result: ImportResult,
    chooseDuplicates: suspend () -> DuplicateChoice,
    progress: (Int, Int) -> Unit,
    admitted: () -> Boolean = { true },
    guide: GuideFileAccess? = null,
): ImportResult {
    val account = identity.account
    val uid = requireNotNull(identity.collectionUid)
    try {
        // The guide proves a tokenless destination empty and rechecks it after conflicts.
        val guideTarget = guide?.target
        val guard = guide?.stillCurrent ?: WebTransfers.importGuard(context, identity, profile)
        val beforeInspection = guide?.beforeInspection ?: guard
        val missingUid = { entry: String ->
            DeviceImport.fileUid(identity.creationId, uid, identity.collectionType, entry)
        }
        if (identity.collectionType == ETEBASE_TYPE_CALENDAR) {
            val events = Event.eventsFromReader(importReader, missingUid = missingUid)

            if (events.isEmpty()) {
                Logger.log.warning("No calendar events found in selected file.")
                result.e = Exception("No calendar events found in the selected file.")
                return result
            }

            result.total = events.size.toLong()

            progress(0, events.size)

            if (!beforeInspection())
                throw DeviceImporter.StaleRoute()
            val provider = context.contentResolver.acquireContentProviderClient(CalendarContract.CONTENT_URI)
            if (provider == null) {
                result.e = Exception("Failed to acquire calendar content provider.")
                return result
            }

            try {
                fun destination() = DeviceImporter.destinationCalendar(account, provider, uid)
                val ready = destination()
                if (ready !is DeviceImporter.Destination.Ready) throw FileNotFoundException()
                val calendar = ready.collection
                if (guideTarget != null && calendar.id.toString() != guideTarget.providerId)
                    throw DeviceImporter.StaleRoute()
                importBatch(events, result, { requireNotNull(it.uid) }, calendar::importMatches,
                    choose = {
                        val choice = chooseDuplicates()
                        val checked = destination()
                        if (checked !is DeviceImporter.Destination.Ready || checked.collection.id != calendar.id)
                            throw DeviceImporter.StaleRoute()
                        choice
                    }, stillCurrent = guard, progress = progress, beforeWrite = admitted) { event, target, existing ->
                    event.uid = target
                    if (existing != null) existing.updateAsDirty(event)
                    else LocalEvent(calendar, event, target, null).addAsDirty()
                }
            } finally {
                provider.release()
            }
        } else if (identity.collectionType == ETEBASE_TYPE_TASKS) {
            val tasks = if (guideTarget != null) readGuideTasks(importReader, missingUid)
                else Task.tasksFromReader(importReader, missingUid)

            if (tasks.isEmpty()) {
                Logger.log.warning("No tasks found in selected file.")
                result.e = Exception("No tasks found in the selected file.")
                return result
            }

            result.total = tasks.size.toLong()

            progress(0, tasks.size)

            if (!beforeInspection())
                throw DeviceImporter.StaleRoute()
            val providerName = TaskProviderHandling.getWantedTaskSyncProvider(context)
            if (providerName == null) {
                result.e = Exception("Failed to acquire tasks content provider.")
                return result
            }

            val provider = TaskProvider.acquire(context, providerName)
            if (provider == null) {
                result.e = Exception("Failed to acquire tasks content provider.")
                return result
            }

            try {
                fun destination() = LocalTaskList.findByName(account, provider, LocalTaskList.Factory, uid)
                val list = destination() ?: throw FileNotFoundException()
                if (guideTarget != null && "${providerName.authority}:${list.id}" != guideTarget.providerId)
                    throw DeviceImporter.StaleRoute()
                importBatch(tasks, result, { requireNotNull(it.uid) }, list::importMatches,
                    choose = {
                        val choice = chooseDuplicates()
                        if (TaskProviderHandling.getWantedTaskSyncProvider(context) != providerName ||
                            destination()?.id != list.id) throw DeviceImporter.StaleRoute()
                        choice
                    }, stillCurrent = guard, progress = progress, beforeWrite = admitted,
                    prepare = { it.remapTaskLinks(tasks) }) { task, target, existing ->
                    task.uid = target
                    if (existing != null) existing.updateAsDirty(task)
                    else LocalTask(list, task, target, null).addAsDirty()
                }
            } finally {
                provider.close()
            }
        } else if (identity.collectionType == ETEBASE_TYPE_ADDRESS_BOOK) {
            val uidToLocalId = HashMap<String?, Long>()
            val downloader = ContactsSyncManager.ResourceDownloader(context)
            val parseResult = Contact.fromReaderLenient(importReader, downloader, missingUid)
            val contacts = parseResult.contacts
            result.failed = parseResult.failed.toLong()

            if (contacts.isEmpty() && parseResult.failed == 0) {
                Logger.log.warning("No contacts found in selected file.")
                result.e = Exception("No contacts found in the selected file.")
                return result
            }

            result.total = (contacts.size + parseResult.failed).toLong()

            progress(0, contacts.size)

            if (!beforeInspection())
                throw DeviceImporter.StaleRoute()
            val provider = context.contentResolver.acquireContentProviderClient(ContactsContract.RawContacts.CONTENT_URI)
            if (provider == null) {
                result.e = Exception("Failed to acquire contacts content provider.")
                return result
            }

            try {
                fun destination() = DeviceImporter.destinationAddressBook(context, account, provider, uid)
                val ready = destination()
                if (ready !is DeviceImporter.Destination.Ready) throw FileNotFoundException()
                val book = ready.collection
                val generation = book.importGeneration(context)
                if (guideTarget != null && generation != guideTarget.providerId)
                    throw DeviceImporter.StaleRoute()
                // Groups refer to source UIDs even when a member was copied under a new UID.
                val ordered = contacts.sortedBy { it.group }
                val memberCounts = contacts.filterNot { it.group }.groupingBy { it.uid }.eachCount()
                importBatch(ordered, result, { requireNotNull(it.uid) }, book::importMatches,
                    choose = {
                        val choice = chooseDuplicates()
                        val checked = destination()
                        if (checked !is DeviceImporter.Destination.Ready || checked.collection.account != book.account ||
                            checked.collection.importGeneration(context) != generation)
                            throw DeviceImporter.StaleRoute()
                        choice
                    }, stillCurrent = guard, progress = progress, beforeWrite = admitted,
                    skipped = { card, existing ->
                        if (!card.group && existing is LocalContact)
                            uidToLocalId[card.uid] = checkNotNull(existing.id)
                    }) { card, target, existing ->
                    val original = card.uid
                    card.uid = target
                    if (card.group) {
                        // Never partially replace a group's membership after a failed or ambiguous match.
                        val members = card.members.map { member ->
                            when (memberCounts[member]) {
                                null -> checkNotNull((book.importMatches(member).singleOrNull() as? LocalContact)?.id)
                                1 -> checkNotNull(uidToLocalId[member])
                                else -> error("Ambiguous group member")
                            }
                        }
                        if (existing != null) (existing as LocalGroup).updateAsDirty(card, members)
                        else LocalGroup(book, card, target, null).createAsDirty(members)
                    } else {
                        val row = if (existing != null) {
                            (existing as LocalContact).apply { updateAsDirty(card) }
                        } else {
                            LocalContact(book, card, target, null).apply { createAsDirty() }
                        }
                        uidToLocalId[original] = checkNotNull(row.id)
                    }
                }
            } finally {
                provider.release()
            }
        }
        return result
    } catch (e: DeviceImporter.StaleRoute) {
        result.e = e
        return result
    } catch (e: FileNotFoundException) {
        result.e = e
        result.failureMessage = context.getString(R.string.import_dialog_failed_generic)
        return result
    } catch (e: CannotParseException) {
        Logger.log.warning("Contact import parse failed: ${e.javaClass.name}")
        result.e = e
        result.failureMessage = context.getString(R.string.import_dialog_contacts_parse_failed)
        return result
    } catch (e: InvalidCalendarException) {
        result.e = e
        result.failureMessage = context.getString(R.string.import_dialog_failed_generic)
        return result
    } catch (e: IOException) {
        result.e = e
        result.failureMessage = context.getString(R.string.import_dialog_failed_generic)
        return result
    } catch (e: ContactsStorageException) {
        result.e = e
        result.failureMessage = context.getString(R.string.import_dialog_failed_generic)
        return result
    }
}
