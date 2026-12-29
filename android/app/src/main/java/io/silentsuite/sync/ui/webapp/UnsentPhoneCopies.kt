/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.net.Uri
import android.provider.CalendarContract.Calendars
import android.provider.CalendarContract.Events
import android.provider.ContactsContract.Groups
import android.provider.ContactsContract.RawContacts
import at.bitfire.ical4android.TaskProvider
import io.silentsuite.sync.App
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalContact
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.resource.LocalTask
import io.silentsuite.sync.resource.UPLOAD_MARKER_PATTERN
import io.silentsuite.sync.resource.pendingUpload
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity

/** Phone edits the next sync will send, asked before the page deletes a collection or puts an old version back. */
internal object UnsentPhoneCopies {
    /**
     * How many rows of the collection [uid], or only of its entry [item], still wait. None for a type Android no longer
     * syncs, whose copies are never sent, and for a connected calendar. Null when they cannot be read.
     */
    fun count(context: Context, row: ExactAccountIdentity, type: SystemSyncPolicy.Type, uid: String, item: String?): Int? = runCatching {
        val account = Account(row.name, row.type)
        val policy = checkNotNull(SystemSyncPolicy(context).read(account, row.creationId))
        check(policy.readable)
        if (!policy.types.getValue(type).mode.allowsAndroid) return@runCatching 0
        fun ids(uri: Uri, selection: String, args: Array<String>): List<Long> =
            context.contentResolver.query(uri, arrayOf("_id"), selection, args, null)!!.use { cursor ->
                buildList { while (cursor.moveToNext()) add(cursor.getLong(0)) }
            }
        fun asAdapter(uri: Uri, owner: Account) = uri.buildUpon().appendQueryParameter("caller_is_syncadapter", "true")
            .appendQueryParameter("account_name", owner.name).appendQueryParameter("account_type", owner.type).build()
        val only = listOfNotNull(item)
        when (type) {
            SystemSyncPolicy.Type.CALENDAR -> ids(asAdapter(Calendars.CONTENT_URI, account),
                "${Calendars.ACCOUNT_NAME}=? AND ${Calendars.ACCOUNT_TYPE}=? AND ${Calendars.NAME}=? AND " +
                    "(${Calendars.CAL_SYNC3} IS NULL OR ${Calendars.CAL_SYNC3}!=?)",
                arrayOf(row.name, row.type, uid, LocalCalendar.HOSTED_MARKER)).sumOf { calendar ->
                    // A changed occurrence of a recurring event is a row of its own.
                    val entry = if (item == null) "" else " AND (${Events._SYNC_ID}=? OR ${Events.ORIGINAL_SYNC_ID}=?)"
                    ids(asAdapter(Events.CONTENT_URI, account),
                        "${Events.CALENDAR_ID}=? AND (${Events.DELETED}!=0 OR " +
                            "${pendingUpload(Events.DIRTY, LocalEvent.COLUMN_UPLOAD)})$entry",
                        (listOf(calendar.toString(), UPLOAD_MARKER_PATTERN) + only + only).toTypedArray()).size
                }
            SystemSyncPolicy.Type.CONTACTS -> {
                val manager = AccountManager.get(context)
                val entry = if (item == null) "" else " AND ${RawContacts.SOURCE_ID}=?"
                val group = if (item == null) "" else " AND ${Groups.SOURCE_ID}=?"
                manager.getAccountsByType(App.addressBookAccountType).filter {
                    manager.getUserData(it, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_NAME) == row.name &&
                        manager.getUserData(it, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_TYPE) == row.type &&
                        manager.getUserData(it, LocalAddressBook.USER_DATA_URL) == uid
                }.sumOf { book ->
                    ids(asAdapter(RawContacts.CONTENT_URI, book),
                        "(${RawContacts.DELETED}!=0 OR ${pendingUpload(RawContacts.DIRTY, LocalContact.COLUMN_UPLOAD)})$entry",
                        (listOf(UPLOAD_MARKER_PATTERN) + only).toTypedArray()).size +
                        ids(asAdapter(Groups.CONTENT_URI, book),
                            "(${Groups.DIRTY}!=0 OR ${Groups.DELETED}!=0)$group", only.toTypedArray()).size
                }
            }
            SystemSyncPolicy.Type.TASKS -> {
                val entry = if (item == null) "" else " AND _sync_id=?"
                TaskProvider.ProviderName.values().filter {
                    context.packageManager.resolveContentProvider(it.authority, 0) != null
                }.sumOf { provider ->
                    val root = "content://${provider.authority}"
                    ids(asAdapter(Uri.parse("$root/tasklists"), account),
                        "account_name=? AND account_type=? AND _sync_id=?", arrayOf(row.name, row.type, uid)).sumOf { list ->
                            ids(asAdapter(Uri.parse("$root/tasks"), account),
                                "list_id=? AND (_deleted!=0 OR ${pendingUpload("_dirty", LocalTask.COLUMN_UPLOAD)})$entry",
                                (listOf(list.toString(), UPLOAD_MARKER_PATTERN) + only).toTypedArray()).size
                        }
                }
            }
        }
    }.getOrNull()
}
