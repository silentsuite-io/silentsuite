/*
 * Copyright © 2013 – 2015 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.resource

import android.content.ContentProviderOperation
import android.content.ContentUris
import android.content.ContentValues
import android.net.Uri
import android.text.TextUtils
import at.bitfire.ical4android.*
import io.silentsuite.sync.log.Logger
import org.dmfs.tasks.contract.TaskContract
import org.dmfs.tasks.contract.TaskContract.Tasks
import java.io.ByteArrayOutputStream
import java.util.*

class LocalTask : AndroidTask, LocalResource<Task> {
    companion object {
        internal const val COLUMN_ETAG = TaskContract.Tasks.SYNC1
        internal const val COLUMN_UID = TaskContract.Tasks.SYNC2
        internal const val COLUMN_SEQUENCE = TaskContract.Tasks.SYNC3
        internal const val COLUMN_UPLOAD = TaskContract.Tasks.SYNC4
    }

    private var saveAsDirty = false // When true, the resource will be saved as dirty
    internal var deleted = false
        private set
    private var pending = false // Whether the row had a change to upload when it was read

    override var fileName: String? = null
    var eTag: String? = null

    override val content: String
        get() {
            Logger.log.fine("Preparing upload of task resource")

            val os = ByteArrayOutputStream()
            task?.write(os)

            return os.toString()
        }

    override val isLocalOnly: Boolean
        get() = TextUtils.isEmpty(eTag)

    override// Now the same
    val uuid: String?
        get() = task?.uid

    constructor(taskList: AndroidTaskList<*>, task: Task, fileName: String?, eTag: String?)
            : super(taskList, task) {
        this.fileName = fileName
        this.eTag = eTag
    }

    private constructor(taskList: AndroidTaskList<*>, values: ContentValues): super(taskList) {
        id = values.getAsLong(TaskContract.Tasks._ID)
        fileName = values.getAsString(TaskContract.Tasks._SYNC_ID)
        eTag = values.getAsString(COLUMN_ETAG)
        deleted = (values.getAsInteger(Tasks._DELETED) ?: 0) != 0
        pending = isPendingUpload((values.getAsInteger(Tasks._DIRTY) ?: 0) != 0, values.getAsString(COLUMN_UPLOAD))
    }


    /* process LocalTask-specific fields */

    override fun populateTask(values: ContentValues) {
        super.populateTask(values)
        fileName = values.getAsString(TaskContract.Tasks._SYNC_ID)
        eTag = values.getAsString(COLUMN_ETAG)
        task?.uid = values.getAsString(COLUMN_UID)

        task?.sequence = values.getAsInteger(COLUMN_SEQUENCE)
    }

    override fun buildTask(builder: BatchOperation.CpoBuilder, update: Boolean) {
        super.buildTask(builder, update)
        builder.withValue(TaskContract.Tasks._SYNC_ID, fileName)
                .withValue(COLUMN_UID, task?.uid)
                .withValue(COLUMN_SEQUENCE, task?.sequence)
                .withValue(TaskContract.Tasks._DIRTY, if (saveAsDirty) 1 else 0)
                .withValue(COLUMN_ETAG, eTag)
    }

    fun updateAsDirty(task: Task): Uri {
        saveAsDirty = true
        return this.update(task)
    }

    fun addAsDirty(): Uri {
        // The import UID belongs to the data. Sync reserves the server item separately.
        fileName = null
        saveAsDirty = true
        return this.add()
    }

    /* custom queries */

    override fun prepareForUpload(fileName: String, uid: String) {
        val values = ContentValues(2)
        values.put(TaskContract.Tasks._SYNC_ID, fileName)
        values.put(COLUMN_UID, uid)
        taskList.provider.client.update(taskSyncURI(), values, null, null)

        task?.uid = uid
        this.fileName = fileName
    }

    /** Change only the identity and title, preserving task properties and completion. */
    internal fun detachForConflict(itemUid: String, logical: String, copy: String) {
        val client = taskList.provider.client
        val uri = taskList.tasksSyncUri()
        val (where, args) = revisionSelection(COLUMN_ETAG, eTag,
            "${Tasks._ID}=? AND ${Tasks.LIST_ID}=? AND ${Tasks._SYNC_ID}=? AND " +
                "${Tasks._DELETED}=0 AND ${pendingUpload(Tasks._DIRTY, COLUMN_UPLOAD)}",
            arrayOf(requireNotNull(id).toString(), taskList.id.toString(), itemUid, UPLOAD_MARKER_PATTERN))
        val cursor = client.query(uri, arrayOf(Tasks.TITLE), where, args, null) ?: return
        val title = cursor.use {
            if (!it.moveToFirst()) return
            it.getString(0)
        }
        val same = if (title == null) "${Tasks.TITLE} IS NULL" else "${Tasks.TITLE}=?"
        val values = ContentValues().apply {
            put(Tasks._SYNC_ID, copy)
            put(COLUMN_UID, logical)
            putNull(COLUMN_ETAG)
            putNull(COLUMN_UPLOAD)
            put(Tasks.TITLE, title.orEmpty() + " (conflict copy)")
            put(Tasks._DIRTY, 1)
        }
        if (client.update(uri, values, "$where AND $same", if (title == null) args else args + title) != 1)
            throw CalendarStorageException("The task changed during conflict recovery")
    }

    private fun cleanSelection() = revisionSelection(
        COLUMN_ETAG, eTag,
        "${Tasks._ID}=? AND ${Tasks._SYNC_ID}=? AND ${Tasks._DELETED}=0 AND ${Tasks.LIST_ID}=? AND ${cleanUpload(Tasks._DIRTY, COLUMN_UPLOAD)}",
        arrayOf(requireNotNull(id).toString(), requireNotNull(fileName), taskList.id.toString(), UPLOAD_MARKER_PATTERN)
    )

    internal fun deleteClean() {
        val (where, args) = cleanSelection()
        if (taskList.provider.client.delete(taskList.tasksSyncUri(), where, args) != 1)
            throw java.io.IOException("The row changed during download")
    }

    internal fun downloadGuards(): List<BatchOperation.CpoBuilder> {
        val (where, args) = cleanSelection()
        return listOf(BatchOperation.CpoBuilder.newAssert(taskList.tasksSyncUri(), 1).withSelection(where, args))
    }

    override fun deleteConfirmed() {
        val row = requireNotNull(id).toString()
        val revision = eTag
        val base = if (revision == null) "${COLUMN_ETAG} IS NULL" else "${COLUMN_ETAG}=?"
        val where = "${Tasks._ID}=? AND ${Tasks._SYNC_ID}=? AND ${Tasks._DELETED}!=0 AND ${Tasks.LIST_ID}=? AND $base"
        val identity = arrayOf(row, requireNotNull(fileName), taskList.id.toString())
        val args = if (revision == null) identity else identity + revision
        if (taskList.provider.client.delete(taskList.tasksSyncUri(), where, args) != 1)
            throw java.io.IOException("The deleted row changed during upload")
    }

    /**
     * Puts a live copy in the place of this deleted row. OpenTasks and Tasks.org refuse any change of _DELETED.
     * A local change that wasn't uploaded stays marked, so a read-only list still gets the server's task back.
     */
    override fun resetDeleted() = replaceDeleted(pending)

    // Failed rows miss the ordinary deletion reset. Use the decoded owner revision
    // directly so the restored task and its properties become visible together.
    internal fun restoreReadOnly(data: Task) {
        if (!deleted) {
            update(data)
            return
        }
        task = data
        replaceDeleted(false)
    }

    private fun replaceDeleted(dirty: Boolean) {
        requireNotNull(task)
        saveAsDirty = dirty
        val batch = BatchOperation(taskList.provider.client, atomic = true)
        val copy = BatchOperation.CpoBuilder.newInsert(taskList.tasksSyncUri())
        buildTask(copy, false)
        val index = batch.nextBackrefIdx()
        batch.enqueue(copy)
        insertProperties(batch, index)
        batch.enqueue(BatchOperation.CpoBuilder.newDelete(taskSyncURI()))
        batch.commit()
        id = ContentUris.parseId(requireNotNull(batch.getResult(index)?.uri))
        deleted = false
    }

    override fun captureUpload(itemUid: String, resume: String?): UploadSnapshot? {
        val rowId = requireNotNull(id)
        // The guard selects the row by _id on the task-list URI, not on taskSyncURI(): the task
        // provider bundled with Tasks.org joins a task-id URI and a selection without a space
        // ("_id=8AND (...)"), so any update with both fails there with an SQLiteException.
        val guard = markerUpload(
            taskList.provider.client, taskList.tasksSyncUri(),
            "${Tasks._ID}=? AND ${Tasks.LIST_ID}=? AND ${Tasks._DELETED}=0 AND ${Tasks._SYNC_ID}=?",
            arrayOf(rowId.toString(), taskList.id.toString(), itemUid),
            COLUMN_UPLOAD, Tasks._DIRTY, COLUMN_ETAG,
        ) { CalendarStorageException("The task provider rejected the upload guard") }
        val marker = guard.claim(resume) ?: return null
        val fresh = (taskList as LocalTaskList).findById(rowId)
        val data = requireNotNull(fresh.task)
        data.sequence = (data.sequence ?: -1) + 1
        val content = fresh.content
        val cleanValues = ContentValues(1).apply { put(COLUMN_SEQUENCE, data.sequence) }
        return UploadSnapshot(content, { (taskList as LocalTaskList).hasPendingChange(rowId) }, marker) { etag -> guard.acknowledge(marker, etag, cleanValues) }
    }

    override fun clearDirty(eTag: String?) {
        val values = ContentValues(2)
        values.put(TaskContract.Tasks._DIRTY, 0)
        values.putNull(COLUMN_UPLOAD)
        if (eTag != null) {
            values.put(COLUMN_ETAG, eTag)
        }
        if (task != null)
            values.put(COLUMN_SEQUENCE, task?.sequence)
        taskList.provider.client.update(taskSyncURI(), values, null, null)

        this.eTag = eTag
    }


    object Factory: AndroidTaskFactory<LocalTask> {
        override fun fromProvider(taskList: AndroidTaskList<*>, values: ContentValues) =
                LocalTask(taskList, values)
    }
}
