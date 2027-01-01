package io.silentsuite.sync.ui.importlocal

import android.accounts.AccountManager
import android.content.Context
import android.provider.CalendarContract.Events
import android.provider.ContactsContract.Groups
import android.provider.ContactsContract.RawContacts
import at.bitfire.vcard4android.AndroidContact
import at.bitfire.vcard4android.AndroidGroup
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.resource.*
import kotlinx.coroutines.ensureActive
import org.dmfs.tasks.contract.TaskContract.Tasks
import kotlin.coroutines.coroutineContext

internal fun LocalCalendar.importMatches(uid: String) =
    queryEvents("${DeviceImport.DESTINATION_SERIES_SELECTION} AND ${Events.DELETED}=0", arrayOf(uid))
        .filterNot { it.linkedOrigin?.startsWith("linked-v1:") == true }

internal fun LocalTaskList.importMatches(uid: String) =
    queryTasks("${LocalTask.COLUMN_UID}=? AND ${Tasks._DELETED}=0", arrayOf(uid))

internal fun LocalAddressBook.importGeneration(context: Context): String? =
    AccountManager.get(context).getUserData(account, LocalAddressBook.USER_DATA_CREATION_ID)

internal fun LocalAddressBook.importMatches(uid: String): List<LocalAddress> {
    val marker = LocalAddressBook.CATEGORY_GROUP_COLUMN
    return queryContacts("${AndroidContact.COLUMN_UID}=? AND ${RawContacts.DELETED}=0", arrayOf(uid)) +
        queryGroups("${AndroidGroup.COLUMN_UID}=? AND ${Groups.DELETED}=0 AND ($marker IS NULL OR $marker<>?)",
            arrayOf(uid, LocalAddressBook.CATEGORY_GROUP_MARKER))
}

private fun LocalResource<*>.target() = ImportTarget(javaClass, checkNotNull(when (this) {
    is LocalEvent -> id
    is LocalTask -> id
    is LocalContact -> id
    is LocalGroup -> id
    else -> error("Unsupported import type")
}))

/** Inspect the whole batch before writing even its new rows. Re-read matches after the user decides. */
internal suspend fun <S, D : LocalResource<*>> importBatch(
    rows: List<S>,
    result: ImportResult,
    uidOf: (S) -> String,
    lookup: (String) -> List<D>,
    choose: suspend () -> DuplicateChoice,
    stillCurrent: () -> Boolean,
    progress: (Int, Int) -> Unit,
    beforeWrite: () -> Boolean = { true },
    prepare: (ImportDuplicates) -> Unit = {},
    skipped: (S, D) -> Unit = { _, _ -> },
    preserve: Set<String> = emptySet(),
    write: (S, String, D?) -> Unit,
) {
    val uids = rows.map(uidOf)
    val context = coroutineContext
    val plan = ImportDuplicates.inspect(uids, { uid ->
        context.ensureActive()
        lookup(uid).map { it.target() }
    }, choose)
    prepare(plan)
    var processed = 0
    for (index in plan.writeOrder(rows.indices)) {
        val row = rows[index]
        coroutineContext.ensureActive()
        if (!stillCurrent()) throw DeviceImporter.StaleRoute()
        try {
            val uid = uids[index]
            val matches = lookup(uid)
            val writeUid = plan.writeUid(uid, matches.map { it.target() })
            if (writeUid == null || writeUid == uid && uid in preserve) {
                matches.singleOrNull()?.let { skipped(row, it) }
            } else {
                val existing = if (writeUid == uid) matches.singleOrNull() else null
                // Skipping every duplicate must not leave an interrupted import marker.
                if (!beforeWrite()) throw DeviceImporter.StaleRoute()
                write(row, writeUid, existing)
                plan.written(writeUid)
                if (existing == null) result.added++ else result.updated++
            }
        } catch (e: DeviceImporter.StaleRoute) {
            throw e
        } catch (e: kotlinx.coroutines.CancellationException) {
            throw e
        } catch (e: SecurityException) {
            throw e
        } catch (e: Exception) {
            Logger.log.warning("Import entry failed: ${e.javaClass.name}")
            result.failed++
        }
        progress(++processed, rows.size)
    }
    if (processed < rows.size) {
        result.failed += (rows.size - processed).toLong()
        progress(rows.size, rows.size)
    }
}
