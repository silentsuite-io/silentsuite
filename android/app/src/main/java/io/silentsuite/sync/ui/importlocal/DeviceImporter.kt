package io.silentsuite.sync.ui.importlocal

import android.accounts.Account
import android.content.ContentProviderClient
import android.content.ContentResolver
import android.content.Context
import android.provider.CalendarContract.Calendars
import android.provider.ContactsContract.Groups
import android.provider.ContactsContract.RawContacts
import io.silentsuite.sync.App
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalContact
import io.silentsuite.sync.resource.LocalEvent

/**
 * Copies another account's events or contacts into a SilentSuite collection on this phone. The copies
 * are written as dirty rows, so the next sync encrypts and uploads them like any local change.
 */
internal object DeviceImporter {
    /** The account or collection route changed during the copy; nothing more is written. */
    class StaleRoute : Exception()

    sealed class Destination<out T> {
        /** The collection has no local copy yet (not synced to this phone). */
        object Missing : Destination<Nothing>()
        /** The collection is read-only for this account (shared read-only, or the active Birthdays calendar). */
        object ReadOnly : Destination<Nothing>()
        class Ready<T>(val collection: T) : Destination<T>()
    }

    fun destinationCalendar(account: Account, provider: ContentProviderClient, collectionUid: String): Destination<LocalCalendar> {
        val calendar = LocalCalendar.findByName(account, provider, LocalCalendar.Factory, collectionUid)
            ?: return Destination.Missing
        if (calendar.linked) return Destination.ReadOnly
        val accessLevel = provider.query(calendar.calendarSyncURI(), arrayOf(Calendars.CALENDAR_ACCESS_LEVEL), null, null, null)
            ?.use { if (it.moveToFirst() && !it.isNull(0)) it.getInt(0) else null }
        return if (DeviceImport.calendarWritable(accessLevel)) Destination.Ready(calendar) else Destination.ReadOnly
    }

    fun destinationAddressBook(context: Context, account: Account, provider: ContentProviderClient, collectionUid: String): Destination<LocalAddressBook> {
        val addressBook = LocalAddressBook.findByUid(context, provider, account, collectionUid)
            ?: return Destination.Missing
        return if (addressBook.readOnly) Destination.ReadOnly else Destination.Ready(addressBook)
    }

    suspend fun copyCalendar(
        installation: Lazy<String>,
        source: LocalCalendar,
        destination: LocalCalendar,
        stillCurrent: () -> Boolean,
        choose: suspend () -> DuplicateChoice,
        result: ResultFragment.ImportResult = ResultFragment.ImportResult(),
        progress: (done: Int, total: Int) -> Unit = { _, _ -> },
        beforeWrite: () -> Boolean = { true },
    ): ResultFragment.ImportResult = copyCalendars(
        installation, listOf(source), destination, stillCurrent, choose, result, progress, guided = false, beforeWrite = beforeWrite)

    // Inspect all selected calendars together before the first write.
    suspend fun copyCalendars(
        installation: Lazy<String>,
        sources: List<LocalCalendar>,
        destination: LocalCalendar,
        stillCurrent: () -> Boolean,
        choose: suspend () -> DuplicateChoice,
        result: ResultFragment.ImportResult = ResultFragment.ImportResult(),
        progress: (done: Int, total: Int) -> Unit = { _, _ -> },
        guided: Boolean = true,
        beforeWrite: () -> Boolean = { true },
    ): ResultFragment.ImportResult {
        val series = sources.sortedBy { it.id }.flatMap { source ->
            source.queryEvents(DeviceImport.SOURCE_EVENT_SELECTION, null).map { source to it }
        }
        result.total = series.size.toLong()
        fun importUid(source: LocalCalendar, sourceRow: LocalEvent, ownUid: String?) =
            DeviceImport.eventImportUid(ownUid, source.account.type, source.account.name,
                source.id, sourceRow.fileName, sourceRow.id)

        val keys = sources.associateWith(GuideEvent::calendarKey)
        val candidates = series.map { (source, row) ->
            val plain = importUid(source, row, row.providerUid)
            val item = row.providerUid?.takeIf(String::isNotBlank)?.let { "uid:$it" }
                ?: row.fileName?.takeIf(String::isNotBlank)?.let { "sync:$it" } ?: "row:${row.id}"
            val calendar = keys.getValue(source)
            val key = GuideEvent.sourceKey(source.account.type, source.account.name, calendar, item, installation)
            // Both paths must protect row-based identities. For stable sources the old
            // picker still recognizes UID-less copies already written by the guide.
            if (guided || GuideEvent.local(calendar, item))
                GuideEvent.Entry(source, row, plain, key)
            else if (row.providerUid.isNullOrBlank()) {
                val stable = GuideEvent.qualified(key)
                if (destination.importMatches(stable).any { GuideEvent.matches(it, key) })
                    GuideEvent.Entry(source, row, stable, key)
                else GuideEvent.Entry(source, row, plain, null)
            } else GuideEvent.Entry(source, row, plain, null)
        }
        val entries = GuideEvent.resolve(candidates, destination, result)
        importBatch(entries, result, { it.uid }, destination::importMatches, choose, stillCurrent, progress,
            beforeWrite = beforeWrite, preserve = entries.filter { it.preserve }.mapTo(mutableSetOf()) { it.uid }) { entry, uid, existing ->
            val (source, row) = entry
            val event = requireNotNull(row.event)
            check(importUid(source, row, event.uid) == importUid(source, row, row.providerUid))
            entry.key?.let { key ->
                check(existing == null || GuideEvent.matches(existing, key))
                GuideEvent.mark(event, key)
            }
            event.uid = uid
            if (existing != null) existing.updateAsDirty(event)
            else LocalEvent(destination, event, uid, null).addAsDirty()
        }
        return result
    }

    fun contactSources(resolver: ContentResolver): List<Account> {
        val sourceAccounts = ArrayList<Account>()
        val ownAccountTypes = setOf(App.accountType, App.addressBookAccountType)
        resolver.query(RawContacts.CONTENT_URI,
                arrayOf(RawContacts.ACCOUNT_NAME, RawContacts.ACCOUNT_TYPE),
                "${RawContacts.DELETED}=0", null,
                RawContacts.ACCOUNT_NAME + " ASC, " + RawContacts.ACCOUNT_TYPE)?.use { cursor ->
            while (cursor.moveToNext()) {
                val accountName = cursor.getString(0)
                val accountType = cursor.getString(1)
                if (accountName.isNullOrBlank() || !DeviceImport.isImportSource(accountType, ownAccountTypes))
                    continue
                val sourceAccount = Account(accountName, accountType!!)
                if (sourceAccounts.lastOrNull() != sourceAccount)
                    sourceAccounts.add(sourceAccount)
            }
        }
        return sourceAccounts
    }

    suspend fun copyContacts(
        source: LocalAddressBook,
        destination: LocalAddressBook,
        stillCurrent: () -> Boolean,
        choose: suspend () -> DuplicateChoice,
        result: ResultFragment.ImportResult = ResultFragment.ImportResult(),
        progress: (done: Int, total: Int) -> Unit = { _, _ -> },
        beforeWrite: () -> Boolean = { true },
    ): ResultFragment.ImportResult {
        val groupTitles = importableGroupTitles(source)
        val contacts = source.findAllContacts()
        result.total = contacts.size.toLong()
        importBatch(contacts, result, {
            // SYNC1 belongs to the source sync adapter.
            DeviceImport.contactImportUid(source.account.type, source.account.name, it.fileName, it.id)
        }, destination::importMatches, choose, stillCurrent, progress, beforeWrite = beforeWrite) { row, uid, existing ->
            val contact = requireNotNull(row.contact)
            contact.uid = uid
            val labels = DeviceImport.labels(contact.categories, row.getGroupMemberships(), groupTitles)
            contact.categories.clear()
            contact.categories.addAll(labels)
            if (existing != null) (existing as LocalContact).updateAsDirty(contact)
            else LocalContact(destination, contact, uid, null).createAsDirty()
        }
        return result
    }

    private fun importableGroupTitles(source: LocalAddressBook): Map<Long, String> {
        val titles = HashMap<Long, String>()
        source.requireProvider().query(source.groupsSyncUri(), arrayOf(Groups._ID, Groups.TITLE, Groups.SYSTEM_ID),
            "${Groups.ACCOUNT_NAME}=? AND ${Groups.ACCOUNT_TYPE}=? AND ${Groups.DELETED}=0",
            arrayOf(source.account.name, source.account.type), null)?.use { cursor ->
            while (cursor.moveToNext()) {
                val title = cursor.getString(1)
                if (title != null && DeviceImport.isImportableGroup(title, cursor.getString(2)))
                    titles[cursor.getLong(0)] = title.trim()
            }
        }
        return titles
    }

    /**
     * Contacts saved only on the phone, in no account. They are not imported by this route (they have
     * no account to read them through); the picker lists their number and points to file import.
     */
    fun phoneOnlyContactCount(resolver: ContentResolver): Int =
        resolver.query(RawContacts.CONTENT_URI, arrayOf(RawContacts._ID),
            "${RawContacts.ACCOUNT_NAME} IS NULL AND ${RawContacts.DELETED}=0", null, null)?.use { it.count } ?: 0
}
