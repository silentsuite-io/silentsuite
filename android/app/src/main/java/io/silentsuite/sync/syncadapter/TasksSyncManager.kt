/*
 * Copyright © Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.syncadapter

import android.accounts.Account
import android.content.Context
import android.content.SyncResult
import android.os.Bundle
import at.bitfire.ical4android.CalendarStorageException
import at.bitfire.ical4android.Task
import com.etebase.client.Item
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.resource.LocalTask
import io.silentsuite.sync.resource.LocalTaskList
import okhttp3.HttpUrl
import java.io.StringReader

/**
 * Synchronization manager for CalDAV collections; handles tasks (VTODO)
 */
class TasksSyncManager(
        context: Context,
        account: Account,
        accountSettings: AccountSettings,
        extras: Bundle,
        authority: String,
        syncResult: SyncResult,
        taskList: LocalTaskList,
        private val remote: HttpUrl
): SyncManager<LocalTask>(context, account, accountSettings, extras, authority, syncResult, taskList.url!!, CollectionInfo.Type.TASKS, account.name) {

    override val syncErrorTitle: String
        get() = context.getString(R.string.sync_error_tasks, account.name)

    override val syncSuccessfullyTitle: String
        get() = context.getString(R.string.sync_successfully_tasks, localTaskList().name!!,
                account.name)

    init {
        localCollection = taskList
    }

    override fun notificationId(): Int {
        return Constants.NOTIFICATION_TASK_SYNC
    }

    override fun prepare(): Boolean {
        if (!super.prepare())
            return false

        return true
    }

    // helpers

    private fun localTaskList(): LocalTaskList {
        return localCollection as LocalTaskList
    }

    /** Whether a complete listing has filled this task list, as read in [replayFromStart]. */
    private var populated = false

    override fun replayFromStart(sharedToken: String?): Boolean {
        val listing = localTaskList().completedListing()
        populated = listing.populated
        val replay = listing.needsReplay(sharedToken)
        if (replay)
            Logger.log.info("Listing from the start because this task list has not applied the saved collection cursor")
        return replay
    }

    override fun onListingCompleted(token: String?) {
        localTaskList().markListingCompleted(token)
    }

    /** What this run does with [item] given a local change of it that isn't uploaded yet. */
    private fun replayLocalChange(item: Item, local: LocalTask?): ReplayLocalChange {
        val pending = replaying && local?.id?.let { localTaskList().hasPendingChange(it) } == true
        return replayLocalChange(replaying, item.isDeleted, pending)
    }

    override fun keepsLocalChange(item: Item): Boolean {
        if (!replaying || !item.isDeleted)
            return false
        val keep = replayLocalChange(item, localCollection!!.findByFilename(item.uid)) == ReplayLocalChange.SKIP_APPLY_AND_CACHE
        if (keep)
            Logger.log.info("Keeping a local change over a server deletion during this listing")
        return keep
    }

    /**
     * On a read-only task list, reapplies the cached server task (already downloaded by an earlier
     * sync) over a discarded local change, so the tasks app shows the server's content again
     * before the dirty flag is cleared.
     */
    @Throws(CalendarStorageException::class)
    override fun restoreLocalFromRemote(local: LocalTask): String? {
        // The Etebase cache is keyed by the item/file UID, not the iCalendar UID.
        val itemUid = local.fileName
            ?: throw CalendarStorageException("Cannot restore a task without its cached item UID")

        val cached = synchronized(etebaseLocalCache) {
            etebaseLocalCache.itemGet(itemMgr, cachedCollection.col.uid, itemUid)
        }
        if (cached == null || cached.item.isDeleted)
            throw CalendarStorageException("The server copy of a read-only task is unavailable")

        val remote = Task.tasksFromReader(StringReader(cached.content))
        if (remote.isEmpty())
            throw CalendarStorageException("The server copy of a read-only task is invalid")

        Logger.log.info("Reapplying the server's task over a discarded local change")
        local.eTag = cached.item.etag
        local.update(remote[0])
        return cached.item.etag
    }

    override fun prepareFailedDeletion(item: Item) {
        val local = localCollection!!.findByFilename(item.uid) ?: return
        if (local.eTag == null || local.id?.let { localTaskList().hasPendingChange(it) } != true) return
        if (!item.verify()) return
        SystemSyncPolicy.checkRun()
        if (local.deleted) local.deleteConfirmed()
        else {
            val logical = java.util.UUID.randomUUID().toString()
            local.detachForConflict(item.uid, logical, reserveCreate(logical).uid)
        }
    }

    override fun hasLocalChange(item: Item): Boolean =
        localCollection!!.findByFilename(item.uid)?.id?.let { localTaskList().hasPendingChange(it) } == true

    override fun validConflict(item: Item, row: io.silentsuite.sync.resource.LocalResource<*>): Boolean {
        if (row !is LocalTask) return false
        if (!item.isDeleted) decodeRemoteItem { Task.tasksFromReader(StringReader(item.contentString)) }
        return true
    }

    override fun processItem(item: Item) {
        val local = localCollection!!.findByFilename(item.uid)

        if (keepStoredRevision(item, local?.eTag) { local?.id?.let { localTaskList().hasPendingChange(it) } == true })
            return
        val restoring = retrying(item) && discardsLocalChanges()
        if (!restoring && replayLocalChange(item, local) == ReplayLocalChange.SKIP_APPLY) {
            Logger.log.info("Keeping a local change made during this listing for the next upload")
            return
        }
        if (!restoring && replayKeepsStoredRevision(replaying, populated, item.isDeleted, local?.eTag, item.etag)) {
            // Once the list is populated, a listing from the start only fills in what it missed.
            return
        }

        if (!item.isDeleted) {
            val inputReader = StringReader(String(item.content))

            val task = try {
                decodeRemoteItem { Task.tasksFromReader(inputReader) }
            } catch (e: InvalidRemoteItem) {
                // An upgrade can replay a revision already on the phone. Marking it failed would block later edits.
                if (local?.eTag == null || local.eTag != item.etag)
                    throw e
                Logger.log.warning("Keeping the stored task because its server copy can't be read")
                return
            }
            processTask(item, task, local)
        } else {
            if (local != null) {
                Logger.log.info("Removing local task resource which has been deleted on the server")
                if (discardsLocalChanges()) local.delete() else local.deleteClean()
            } else {
                Logger.log.warning("Tried deleting a non-existent local task resource")
            }
        }
    }

    private fun processTask(item: Item, newData: Task, _localTask: LocalTask?): LocalTask {
        var localTask = _localTask
        // delete local Task, if it exists
        if (localTask != null) {
            Logger.log.info("Updating local task resource")
            if (discardsLocalChanges()) {
                localTask.eTag = item.etag
                localTask.restoreReadOnly(newData)
            } else {
                val guards = localTask.downloadGuards()
                localTask.eTag = item.etag
                localTask.update(newData, guards)
            }
            syncResult.stats.numUpdates++
        } else {
            Logger.log.info("Adding local task resource")
            localTask = LocalTask(localTaskList(), newData, item.uid, item.etag)
            localTask.add()
            syncResult.stats.numInserts++
        }

        return localTask
    }
}

/**
 * Whether a listing from the start leaves a local task alone because it already holds the listed
 * revision. A list that isn't [populated] yet has every task stored again, see
 * [LocalTaskList.POPULATED]. Upload echoes are handled separately by [TasksSyncManager.processItem].
 */
internal fun replayKeepsStoredRevision(replaying: Boolean, populated: Boolean, remoteDeleted: Boolean, localETag: String?, remoteETag: String?): Boolean =
    replaying && populated && !remoteDeleted && localETag != null && localETag == remoteETag
