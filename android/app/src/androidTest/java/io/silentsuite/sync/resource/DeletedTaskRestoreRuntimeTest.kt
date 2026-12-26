package io.silentsuite.sync.resource

import android.accounts.Account
import android.content.ContentUris
import android.content.ContentValues
import androidx.test.ext.junit.runners.AndroidJUnit4
import at.bitfire.ical4android.AndroidTaskList
import at.bitfire.ical4android.Task
import io.silentsuite.sync.App
import io.silentsuite.sync.syncadapter.TestTaskProvider
import org.dmfs.tasks.contract.TaskContract.TaskLists
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

/** A read-only list brings back a task that was deleted in a tasks app. The store refuses to simply unmark it. */
@RunWith(AndroidJUnit4::class)
class DeletedTaskRestoreRuntimeTest {
    @Test fun aDeletedTaskComesBackWithItsDetailsAndRevision() = withDeletedTask(edited = false) { list ->
        val restored = list.findAll().single()
        assertEquals("item", restored.fileName)
        assertEquals("revision", restored.eTag)
        assertEquals("uid", restored.uuid)
        val task = checkNotNull(restored.task)
        assertEquals("Shared task", task.summary)
        assertEquals(listOf("Home"), task.categories.toList())
        assertEquals("nothing to upload or restore again", emptyList<LocalTask>(), list.findDirty())
    }

    @Test fun anEditBeforeTheDeletionIsStillMarked() = withDeletedTask(edited = true) { list ->
        // The sync then puts the server's copy over it.
        assertEquals(listOf("Edited"), list.findDirty().map { it.task?.summary })
        assertEquals(1, list.findAll().size)
    }

    private fun withDeletedTask(edited: Boolean, check: (LocalTaskList) -> Unit) = TestTaskProvider.open().use { provider ->
        val account = Account("deleted-task@example.invalid", App.accountType)
        val uri = AndroidTaskList.create(account, provider, ContentValues().apply { put(TaskLists._SYNC_ID, "list") })
        val list = AndroidTaskList.findByID(account, provider, LocalTaskList.Factory, ContentUris.parseId(uri))
        LocalTask(list, Task().apply { uid = "uid"; summary = "Shared task"; categories += "Home" }, "item", "revision").add()
        if (edited) list.findAll().single().let { it.updateAsDirty(checkNotNull(it.task).apply { summary = "Edited" }) }

        val row = ContentUris.withAppendedId(provider.tasksUri(), checkNotNull(list.findAll().single().id))
        assertEquals(1, provider.client.delete(row, null, null))
        list.findDeleted().single().resetDeleted()

        assertTrue("no deletion is left for the next sync", list.findDeleted().isEmpty())
        check(list)
    }
}
