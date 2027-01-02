/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.content.ContentResolver
import android.content.Context
import android.net.Uri
import android.provider.CalendarContract
import android.provider.ContactsContract
import at.bitfire.ical4android.AndroidCalendar
import io.silentsuite.sync.Constants
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.importlocal.*
import kotlinx.coroutines.ensureActive
import okio.buffer
import okio.source
import kotlin.coroutines.coroutineContext

/** Worker-only review. The page selects an index, never a provider ID, path or URI. */
internal class WebCollectionImport(
    private val app: Context,
    private val row: ExactAccountIdentity,
    private val profile: String,
    type: String,
    uid: String,
    val file: Boolean,
) {
    private val listing = WebTransfers(app, row, profile, forImport = true)
    private val identity = listing.importTarget(type, uid)
    private val account = identity.account
    private val calendar = identity.collectionType == Constants.ETEBASE_TYPE_CALENDAR
    private val resolver = app.contentResolver
    val name = listing.targetName(type, uid)

    private fun current() = listing.current() && identity.validate(app)
    private fun sources(): List<GuideImport.Source> {
        check(current() && identity.collectionType != Constants.ETEBASE_TYPE_TASKS)
        if (!DeviceImportAccess.granted(app, DeviceImport.permissionsFor(identity.collectionType)))
            throw SecurityException()
        return GuideImport(app, account, row.creationId, if (calendar) Type.CALENDAR else Type.CONTACTS).sources()
    }

    val options = if (file) emptyList() else sources()
    val phoneOnly = if (file || calendar) 0 else DeviceImporter.phoneOnlyContactCount(resolver)

    init { check(current()) }

    suspend fun copy(index: Int, uri: Uri?, batch: WebGuideImport.Batch,
                     routeCurrent: () -> Boolean, firstWrite: () -> Unit): ImportResult {
        val job = coroutineContext
        val guard = WebTransfers.importGuard(app, identity, profile)
        var admitted = false
        fun valid(): Boolean {
            job.ensureActive()
            return routeCurrent() && current() && guard()
        }
        fun admit(): Boolean {
            if (!valid()) return false
            if (!admitted) {
                firstWrite()
                admitted = true
                return valid()
            }
            return true
        }
        val result = ImportResult()
        try {
            check(valid())
            if (file) {
                require(uri != null && uri.scheme == ContentResolver.SCHEME_CONTENT)
                ImportFileText(checkNotNull(resolver.openInputStream(uri)).source().buffer()).use { reader ->
                    importFileEntries(app, identity, profile, reader, result, batch::choose, batch::update, ::admit)
                }
                result.e?.let { throw it }
            } else {
                val source = options[index]
                check(source in sources())
                val target = requireNotNull(identity.collectionUid)
                val provider = checkNotNull(resolver.acquireContentProviderClient(
                    if (calendar) CalendarContract.CONTENT_URI else ContactsContract.RawContacts.CONTENT_URI))
                try {
                    if (calendar) {
                        fun destination() = DeviceImporter.destinationCalendar(account, provider, target)
                        val ready = destination()
                        check(ready is DeviceImporter.Destination.Ready)
                        val from = AndroidCalendar.findByID(source.account, provider, LocalCalendar.Factory, requireNotNull(source.id))
                        DeviceImporter.copyCalendar(GuideEvent.installation(app), from, ready.collection, ::valid, {
                            val answer = batch.choose()
                            val fresh = destination()
                            check(valid() && fresh is DeviceImporter.Destination.Ready &&
                                fresh.collection.id == ready.collection.id && source in sources())
                            answer
                        }, result, batch::update, beforeWrite = ::admit)
                    } else {
                        fun destination() = DeviceImporter.destinationAddressBook(app, account, provider, target)
                        val ready = destination()
                        check(ready is DeviceImporter.Destination.Ready)
                        val book = ready.collection
                        val generation = book.importGeneration(app)
                        DeviceImporter.copyContacts(GuideEvent.installation(app), LocalAddressBook(app, source.account, provider), book, ::valid, {
                            val answer = batch.choose()
                            val fresh = destination()
                            check(valid() && fresh is DeviceImporter.Destination.Ready && fresh.collection.account == book.account &&
                                fresh.collection.importGeneration(app) == generation && source in sources())
                            answer
                        }, result, batch::update, beforeWrite = ::admit)
                    }
                } finally {
                    provider.release()
                }
            }
            check(valid())
            return result
        } finally {
            // Already-written rows stay dirty, even if a later row fails or the activity goes away.
            if (result.changed && identity.validate(app)) ImportResult.syncAfterImport(app, account, result)
        }
    }
}
