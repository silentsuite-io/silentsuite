/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.resource

import android.content.ContentProviderOperation
import android.content.ContentValues
import android.net.Uri
import android.provider.CalendarContract
import android.provider.CalendarContract.Events
import android.text.TextUtils
import at.bitfire.ical4android.*
import at.bitfire.ical4android.Ical4Android.ical4jVersion
import io.silentsuite.sync.Constants
import io.silentsuite.sync.log.Logger
import net.fortuna.ical4j.model.component.VAlarm
import net.fortuna.ical4j.model.property.Action
import net.fortuna.ical4j.model.property.ProdId
import java.io.ByteArrayOutputStream
import java.util.*

class LocalEvent : AndroidEvent, LocalResource<Event> {
    companion object {
        init {
            ICalendar.prodId = ProdId(Constants.PRODID_BASE + " ical4j/" + ical4jVersion)
        }

        internal const val COLUMN_ETAG = CalendarContract.Events.SYNC_DATA1
        internal const val COLUMN_LINKED_ORIGIN = Events.SYNC_DATA8
        internal const val COLUMN_UPLOAD = Events.SYNC_DATA2
        internal const val COLUMN_UID = Events.UID_2445
        internal const val COLUMN_SEQUENCE = CalendarContract.Events.SYNC_DATA3
    }

    private var saveAsDirty = false // When true, the resource will be saved as dirty

    override var fileName: String? = null
    var eTag: String? = null
    internal var linkedOrigin: String? = null
        private set

    internal var hostedBase: String? = null
        private set
    internal var hostedProposal: String? = null
        private set

    internal var hostedDraftTarget: String? = null
        private set
    internal var hostedRecoveryId: String? = null
        private set

    internal var hostedOccurrence: String? = null
        private set

    private var archiveComponentOnly = false

    // Moved exceptions can be in a different calendar from their master. Read
    // individual components so the archiver can enforce the origin on each one.
    internal fun archiveComponent(): Event {
        archiveComponentOnly = true
        return requireNotNull(event)
    }

    override fun queryExceptions(): android.database.Cursor? {
        if (archiveComponentOnly) return null
        val local = calendar as? LocalCalendar
        if (local?.linked != true) return super.queryExceptions()
        // A moved override retains its old parent ID. Never serialize an override
        // from another calendar or grant into this calendar's outbound proposal.
        return local.provider.query(local.eventsSyncURI(), null,
            "${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID}=? AND " +
                "($COLUMN_LINKED_ORIGIN IS NULL OR $COLUMN_LINKED_ORIGIN NOT LIKE 'linked-v1:%' OR $COLUMN_LINKED_ORIGIN=?)",
            arrayOf(local.id.toString(), requireNotNull(id).toString(), "linked-v1:${local.name}"), null)
    }

    internal fun addHostedDraft(marker: String, target: String?, reason: String, fingerprint: String, occurrence: String? = null) {
        hostedRecoveryId = marker
        hostedOccurrence = occurrence
        hostedDraftTarget = target
        hostedBase = "held:$reason:$fingerprint"
        val batch = BatchOperation(calendar.provider, atomic = true)
        addOrUpdateRows(batch)
        // The user can delete the newly visible event before the private file is
        // retired. Keep its acknowledgement in the same provider transaction.
        batch.enqueue(BatchOperation.CpoBuilder.newUpdate(calendar.calendarSyncURI())
            .withValue(CalendarContract.Calendars.CAL_SYNC7, marker))
        batch.commit()
    }

    var weAreOrganizer = true

    override val content: String
        get() {
            Logger.log.fine("Preparing upload of event resource")

            val os = ByteArrayOutputStream()
            event?.write(os)

            return os.toString()
        }

    override val isLocalOnly: Boolean
        get() = TextUtils.isEmpty(eTag)

    override// Now the same
    val uuid: String?
        get() = event?.uid

    constructor(calendar: AndroidCalendar<*>, event: Event, fileName: String?, eTag: String?) : super(calendar, event) {
        this.fileName = fileName
        this.eTag = eTag
    }

    // Inspect import identities without loading every series and its exceptions into memory.
    internal var providerUid: String? = null
        private set

    protected constructor(calendar: AndroidCalendar<*>, baseInfo: ContentValues) : super(calendar, baseInfo) {
        providerUid = baseInfo.getAsString(COLUMN_UID)
        linkedOrigin = baseInfo.getAsString(COLUMN_LINKED_ORIGIN)
        if ((calendar as? LocalCalendar)?.hosted == true) {
            hostedBase = baseInfo.getAsString(Events.SYNC_DATA4)
            hostedProposal = baseInfo.getAsString(Events.SYNC_DATA5)
            hostedRecoveryId = baseInfo.getAsString(Events.SYNC_DATA6)
            hostedDraftTarget = baseInfo.getAsString(Events.SYNC_DATA7)
            hostedOccurrence = baseInfo.getAsString(Events.SYNC_DATA9)
        }
        fileName = baseInfo.getAsString(Events._SYNC_ID)
        eTag = baseInfo.getAsString(COLUMN_ETAG)
    }

    /* process LocalEvent-specific fields */

    override fun populateEvent(row: ContentValues, groupScheduled: Boolean) {
        super.populateEvent(row, groupScheduled)
        fileName = row.getAsString(Events._SYNC_ID)
        eTag = row.getAsString(COLUMN_ETAG)
        event?.uid = row.getAsString(COLUMN_UID)

        event?.sequence = row.getAsInteger(COLUMN_SEQUENCE)
        val isOrganizer = row.getAsInteger(Events.IS_ORGANIZER)
        weAreOrganizer = isOrganizer != null && isOrganizer != 0
    }

    override fun buildEvent(recurrence: Event?, builder: BatchOperation.CpoBuilder) {
        super.buildEvent(recurrence, builder)

        if ((calendar as? LocalCalendar)?.linked == true) builder.withValue(COLUMN_LINKED_ORIGIN, "linked-v1:" + calendar.name)
        val buildException = recurrence != null
        val eventToBuild = if (buildException) recurrence else event

        builder.withValue(COLUMN_UID, event?.uid)
                .withValue(COLUMN_SEQUENCE, eventToBuild?.sequence)
                .withValue(CalendarContract.Events.DIRTY, if (saveAsDirty) 1 else 0)
                .withValue(CalendarContract.Events.DELETED, 0)

        if (!buildException && hostedRecoveryId != null) {
            builder.withValue(Events.SYNC_DATA4, hostedBase)
                .withValue(Events.SYNC_DATA6, hostedRecoveryId)
                .withValue(Events.SYNC_DATA7, hostedDraftTarget)
                .withValue(Events.SYNC_DATA9, hostedOccurrence)
        }
        if (buildException)
            builder.withValue(Events.ORIGINAL_SYNC_ID, fileName)
        else
            builder.withValue(Events._SYNC_ID, fileName)
                    .withValue(COLUMN_ETAG, eTag)
    }

    override fun insertReminder(batch: BatchOperation, idxEvent: Int?, alarm: VAlarm) {
        // We only support DISPLAY and AUDIO alarms so modify when inserting
        val action = alarm.action
        val modifiedAlarm = when (action?.value) {
            Action.DISPLAY.value,
            Action.AUDIO.value -> alarm
            Action.EMAIL.value -> {
                val tmp = VAlarm(alarm.trigger?.duration)
                tmp.properties += Action.DISPLAY
                tmp.properties += alarm.description
                tmp
            }
            else -> alarm
        }

        super.insertReminder(batch, idxEvent, modifiedAlarm)
    }

    fun addAsDirty(): Uri {
        // The import UID belongs to the data. Sync reserves the server item separately.
        fileName = null
        saveAsDirty = true
        return this.add()
    }

    fun updateAsDirty(event: Event): Uri {
        saveAsDirty = true
        return this.update(event)
    }

    /* custom queries */

    /**
     * Keep the edited row and its exceptions together as a new, unsent series. The failed
     * server ID stays in the retry set until the replacement is stored. After a crash the
     * retry therefore finds either the old row or no row under that ID, never a second copy.
     */
    internal fun detachForRepair(itemUid: String, uid: String = UUID.randomUUID().toString(), requireLive: Boolean = false,
                                 moved: Boolean = false, reserve: (String) -> String) {
        val uri = eventsSyncURI()
        val row = requireNotNull(id).toString()
        val revision = eTag
        val sameRevision = if (revision == null) "$COLUMN_ETAG IS NULL" else "$COLUMN_ETAG=?"
        val where = "${Events._ID}=? AND ${Events.CALENDAR_ID}=? AND ${Events._SYNC_ID}=? AND " +
            "${Events.ORIGINAL_ID} IS NULL AND $sameRevision"
        val identity = arrayOf(row, calendar.id.toString(), itemUid)
        val args = if (revision == null) identity else identity + revision
        val (deleted, title) = calendar.provider.query(uri, arrayOf(Events.DELETED, Events.TITLE), where, args, null)?.use {
            if (it.moveToFirst()) (it.getInt(0) != 0) to it.getString(1) else null
        } ?: throw CalendarStorageException("The event changed during repair")
        if (deleted && requireLive) throw CalendarStorageException("The event was deleted during repair")
        val file = if (deleted) null else reserve(uid)
        val master = if (deleted) {
            // A newer server edit wins over a local deletion.
            ContentProviderOperation.newDelete(uri).withSelection("$where AND ${Events.DELETED}!=0", args)
        } else {
            val sameTitle = if (title == null) "${Events.TITLE} IS NULL" else "${Events.TITLE}=?"
            ContentProviderOperation.newUpdate(uri)
                .withSelection("$where AND ${Events.DELETED}=0 AND $sameTitle", if (title == null) args else args + title)
                .withValue(Events._SYNC_ID, file)
                .withValue(COLUMN_ETAG, null)
                .withValue(COLUMN_UPLOAD, null)
                .withValue(COLUMN_UID, uid)
                .apply { if (!moved) withValue(Events.TITLE, title.orEmpty() + " (conflict copy)") }
                .withValue(Events.DIRTY, 1)
        }
        val children = "${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID}=?"
        val parent = arrayOf(calendar.id.toString(), row)
        val ops = arrayListOf(master.withExpectedCount(1).build())
        if (deleted) {
            ops += ContentProviderOperation.newDelete(uri).withSelection(children, parent).build()
        } else {
            // Keep each override's own title, cancellation and related rows. Check both
            // the complete set and each title before committing the new series identity.
            val columns = arrayOf(Events._ID, Events.TITLE)
            calendar.provider.query(uri, columns, children, parent, null)?.use { cursor ->
                ops.add(0, ContentProviderOperation.newAssertQuery(uri).withSelection(children, parent)
                    .withExpectedCount(cursor.count).build())
                while (cursor.moveToNext()) {
                    val old = cursor.getString(1)
                    val same = if (old == null) "${Events.TITLE} IS NULL" else "${Events.TITLE}=?"
                    val child = parent + cursor.getLong(0).toString()
                    ops += ContentProviderOperation.newUpdate(uri)
                        .withSelection("$children AND ${Events._ID}=? AND $same", if (old == null) child else child + old)
                        .withValue(Events.ORIGINAL_SYNC_ID, file)
                        .withValue(COLUMN_UID, uid)
                        .apply { if (!moved) withValue(Events.TITLE, (old ?: title).orEmpty() + " (conflict copy)") }
                        .withExpectedCount(1).build()
                }
            } ?: throw CalendarStorageException("Could not read the series during repair")
        }
        calendar.provider.applyBatch(ops)
        if (moved) {
            fileName = file
            eTag = null
        }
    }

    override fun prepareForUpload(fileName: String, uid: String) {
        val values = ContentValues(2)
        values.put(Events._SYNC_ID, fileName)
        values.put(COLUMN_UID, uid)
        calendar.provider.update(eventSyncURI(), values, null, null)

        event?.uid = uid
        this.fileName = fileName
    }

    private fun cleanSelection() = revisionSelection(
        COLUMN_ETAG, eTag,
        "${Events._ID}=? AND ${Events._SYNC_ID}=? AND ${Events.DELETED}=0 AND ${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID} IS NULL AND ${cleanUpload(Events.DIRTY, COLUMN_UPLOAD)}",
        arrayOf(requireNotNull(id).toString(), requireNotNull(fileName), calendar.id.toString(), UPLOAD_MARKER_PATTERN)
    )

    internal fun downloadGuards(): List<BatchOperation.CpoBuilder> {
        val (where, args) = cleanSelection()
        val uri = eventsSyncURI()
        return listOf(
            BatchOperation.CpoBuilder.newAssert(uri, 1).withSelection(where, args),
            BatchOperation.CpoBuilder.newAssert(uri, 0).withSelection(
                "${Events.ORIGINAL_ID}=? AND (${Events.DELETED}!=0 OR ${pendingUpload(Events.DIRTY, COLUMN_UPLOAD)})",
                arrayOf(requireNotNull(id).toString(), UPLOAD_MARKER_PATTERN))
        )
    }

    override fun deleteConfirmed() {
        val row = requireNotNull(id).toString()
        val revision = eTag
        val base = if (revision == null) "${COLUMN_ETAG} IS NULL" else "${COLUMN_ETAG}=?"
        val where = "${Events._ID}=? AND ${Events._SYNC_ID}=? AND ${Events.DELETED}!=0 AND ${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID} IS NULL AND $base"
        val identity = arrayOf(row, requireNotNull(fileName), calendar.id.toString())
        val args = if (revision == null) identity else identity + revision
        val uri = eventsSyncURI()
        calendar.provider.applyBatch(arrayListOf(
            ContentProviderOperation.newDelete(uri).withSelection(where, args).withExpectedCount(1).build(),
            ContentProviderOperation.newDelete(uri).withSelection(
                "${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID}=?", arrayOf(calendar.id.toString(), row)).build()
        ))
    }

    override fun resetDeleted() {
        val values = ContentValues(1)
        values.put(CalendarContract.Events.DELETED, 0)
        calendar.provider.update(eventSyncURI(), values, null, null)
    }

    internal fun prepareOutgoingSequence() {
        val data = requireNotNull(event)
        val sequence = data.sequence
        if (sequence == null)
            data.sequence = 0
        else if (weAreOrganizer)
            data.sequence = sequence + 1
    }

    override fun captureUpload(itemUid: String, resume: String?): UploadSnapshot? {
        val rowId = requireNotNull(id)
        val localCalendar = calendar as LocalCalendar
        val guard = markerUpload(
            calendar.provider, calendar.syncAdapterURI(Events.CONTENT_URI),
            "${Events._ID}=? AND ${Events.CALENDAR_ID}=? AND ${Events.ORIGINAL_ID} IS NULL AND " +
                "${Events.DELETED}=0 AND ${Events._SYNC_ID}=?",
            arrayOf(rowId.toString(), calendar.id.toString(), itemUid),
            COLUMN_UPLOAD, Events.DIRTY, COLUMN_ETAG,
        ) { CalendarStorageException("The calendar provider rejected the upload guard") }
        val marker = guard.claim(resume) ?: return null
        val fresh = localCalendar.findById(rowId)
        fresh.prepareOutgoingSequence()
        val content = fresh.content
        val cleanValues = ContentValues(1).apply { put(COLUMN_SEQUENCE, fresh.event?.sequence) }
        return UploadSnapshot(content, { localCalendar.hasPendingUpload(rowId) }, marker) { etag -> guard.acknowledge(marker, etag, cleanValues) }
    }

    override fun clearDirty(eTag: String?) {
        val values = ContentValues(2)
        values.put(CalendarContract.Events.DIRTY, 0)
        values.putNull(COLUMN_UPLOAD)
        if (eTag != null) {
            values.put(COLUMN_ETAG, eTag)
        }
        if (event != null)
            values.put(COLUMN_SEQUENCE, event?.sequence)
        calendar.provider.update(eventSyncURI(), values, null, null)

        this.eTag = eTag
    }

    object Factory: AndroidEventFactory<LocalEvent> {
        override fun fromProvider(calendar: AndroidCalendar<AndroidEvent>, values: ContentValues): LocalEvent =
                LocalEvent(calendar, values)
    }
}
