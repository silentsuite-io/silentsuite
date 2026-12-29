/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.Context
import android.net.Uri
import android.provider.CalendarContract
import android.provider.CalendarContract.Calendars
import at.bitfire.ical4android.TaskProvider
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.ExactAccountIdentity
import org.dmfs.tasks.contract.TaskContract.TaskLists

/**
 * The calendars or task lists that a type kept only in SilentSuite left behind in Android. While one is there,
 * Android's own apps can still ring for it, so SilentSuite stays silent. Turning Android sync on again brings
 * them back from the server. Every call is for the background.
 */
internal object PhoneCopies {
    enum class Result { REMOVED, UNSENT, UNAVAILABLE }

    /** What keeps the copies of [type] from being removed, or null. Only a finished pause lets go of them. */
    fun blocked(context: Context, row: ExactAccountIdentity, type: Type): Result? {
        if (SystemSyncPolicy(context).reminderOwner(Account(row.name, row.type), row.creationId, type) == null)
            return Result.UNAVAILABLE
        val keys = DeviceSignOut.nativeKeys(context, row, only = type) ?: return Result.UNAVAILABLE
        return if (keys.isEmpty()) null else Result.UNSENT
    }

    /** Asks [blocked] again: the phone's apps can have changed something while the question was open. */
    fun remove(context: Context, row: ExactAccountIdentity, type: Type): Result = blocked(context, row, type) ?: runCatching {
        fun delete(uri: Uri, name: String, kind: String) = context.contentResolver.delete(uri.buildUpon()
            .appendQueryParameter(CalendarContract.CALLER_IS_SYNCADAPTER, "true")
            .appendQueryParameter(name, row.name).appendQueryParameter(kind, row.type).build(),
            "$name=? AND $kind=?", arrayOf(row.name, row.type))
        when (type) {
            Type.CALENDAR -> delete(Calendars.CONTENT_URI, Calendars.ACCOUNT_NAME, Calendars.ACCOUNT_TYPE)
            Type.TASKS -> TaskProvider.TASK_PROVIDERS
                .filter { context.packageManager.resolveContentProvider(it.authority, 0) != null }
                .forEach { delete(TaskLists.getContentUri(it.authority), TaskLists.ACCOUNT_NAME, TaskLists.ACCOUNT_TYPE) }
            Type.CONTACTS -> error("Contacts have no reminders")
        }
        Result.REMOVED
    }.getOrDefault(Result.UNAVAILABLE)
}
