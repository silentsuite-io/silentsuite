package io.silentsuite.sync.syncadapter

import android.content.ContentUris
import android.content.ContentValues
import android.content.SyncResult
import android.os.Bundle
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import at.bitfire.ical4android.Task
import at.bitfire.ical4android.TaskProvider
import com.etebase.client.Collection
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.notes.FakeEtebaseServer
import io.silentsuite.sync.resource.LocalTask
import io.silentsuite.sync.resource.LocalTaskList
import io.silentsuite.sync.ui.importlocal.DuplicateChoice
import io.silentsuite.sync.ui.importlocal.ImportResult
import io.silentsuite.sync.ui.importlocal.importBatch
import io.silentsuite.sync.ui.importlocal.importMatches
import kotlinx.coroutines.runBlocking
import net.fortuna.ical4j.model.property.Status
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.dmfs.tasks.contract.TaskContract
import org.dmfs.tasks.contract.TaskContract.TaskLists
import org.dmfs.tasks.contract.TaskContract.Tasks
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * [RustSyncRuntimeTest] for task lists. Each side has a server task list of its own with the same start. The tasks
 * live in the installed tasks app, or in [TestTaskProvider] where there is none, as on the emulators in CI.
 */
@RunWith(AndroidJUnit4::class)
class RustTaskSyncRuntimeTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context = instrumentation.targetContext
    private lateinit var fixture: RustSyncFixture
    private val fake get() = fixture.fake
    private lateinit var provider: TaskProvider

    @Before fun setUp() {
        fixture = RustSyncFixture()
        val installed = TaskProvider.TASK_PROVIDERS.firstOrNull { LocalTaskList.tasksProviderAvailable(context, it) }
        provider = if (installed == null) TestTaskProvider.open() else {
            for (permission in installed.permissions)
                ParcelFileDescriptor.AutoCloseInputStream(instrumentation.uiAutomation.executeShellCommand(
                    "pm grant ${context.packageName} $permission")).use { it.readBytes() }
            checkNotNull(TaskProvider.acquire(context, installed))
        }
    }

    @After fun tearDown() {
        try {
            fixture.close { account ->
                provider.client.delete(TaskProvider.syncAdapterUri(provider.taskListsUri(), account),
                    "${TaskContract.ACCOUNT_NAME}=? AND ${TaskContract.ACCOUNT_TYPE}=?", arrayOf(account.name, account.type))
            }
        } finally {
            provider.close()
        }
    }

    private fun twoListsConvergeAfterConcurrentChanges() {
        val shared = fixture.newCollection(Constants.ETEBASE_TYPE_TASKS)
        fixture.add(shared, todo("A"), todo("B"), todo("C"), todo("D"))
        val first = Side(true, shared)
        val second = Side(false, shared)
        first.sync()
        second.sync()
        first.edit("A") { summary = "First A" }
        first.remove("B")
        first.edit("C") { summary = "First C" }
        first.remove("D")
        second.edit("A") { summary = "Second A"; status = Status.VTODO_COMPLETED }
        second.edit("B") { summary = "Second B" }
        second.remove("C")
        second.remove("D")
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, first.sync().outcome)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, second.sync().outcome)
        val expected = listOf("First A", "First C", "Second A (conflict copy)", "Second B (conflict copy)")
        for (side in listOf(second, first, second, first)) {
            val result = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, result.outcome)
            assertEquals(expected, result.titles)
            assertEquals(expected, result.rows.map { title(it.text) }.sorted())
            assertTrue("STATUS:COMPLETED" in result.rows.single { title(it.text) == expected[2] }.text)
            assertTrue(result.rows.none { it.pending || it.deleted })
        }
        assertTrue(second.sync().sent.isEmpty())
    }

    @Test fun tasksTravelBothWaysTheSame() {
        for ((index, side) in pair(todo("Parent"), todo("Child")).toList().withIndex()) {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.sync().outcome)
            side.rejectCopiedParent(childFirst = index == 0)
        }
        twoListsConvergeAfterConcurrentChanges()
        fake.itemPageSize = 3
        val (kotlin, rust) = pair(todo("Changed"), todo("Done"), todo("Removed"), todo("Removed elsewhere"),
            todo("Detailed", "DUE;VALUE=DATE:20300305", "PRIORITY:1", "CATEGORIES:Home", "DESCRIPTION:Two pages"))
        val first = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, first.outcome)
        assertEquals(5, first.rows.size)

        for (side in listOf(kotlin, rust)) {
            side.edit("Changed") { summary = "Changed on the phone" }
            side.checkRetainedEdit()
            side.edit("Done") { status = Status.VTODO_COMPLETED }
            side.remove("Removed")
            side.insert("New")
            side.removeOnServer("Removed elsewhere")
            fixture.add(side.remote, todo("From another device"))
        }
        val sent = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf(4), sent.sent)
        for (side in listOf(kotlin, rust))
            assertEquals("no write window for an edit after the upload", 0L, side.lastResult.stats.numUpdates)
        assertEquals(listOf("Changed on the phone", "Detailed", "Done", "From another device", "New"), sent.titles)
        assertEquals(sent.titles, sent.rows.map { title(it.text) }.sorted())
        assertTrue("nothing is left to upload", sent.rows.none { it.pending })
        assertTrue(sent.server.single { "SUMMARY:Done" in it.lines() }.contains("STATUS:COMPLETED"))
        assertTrue(sent.server.single { "SUMMARY:Detailed" in it.lines() }.contains("CATEGORIES:Home"))
        assertEquals("nothing is sent or applied again", sent.copy(sent = emptyList()), both(kotlin, rust))
    }

    private fun aDeletedUnreadableTaskKeepsOnlyTheLiveEdit() {
        for (side in pair(todo("Edit"), todo("Remove")).toList()) {
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, side.sync().outcome)
            val manager = fixture.items(side.remote)
            val ids = fake.itemUids(side.remote.uid)
            manager.batch(ids.map { manager.fetch(it).apply { setContent("invalid") } }.toTypedArray())
            assertEquals(2, side.sync().failed)
            side.edit("Edit") { summary = "Phone" }
            side.remove("Remove")
            manager.batch(ids.map { manager.fetch(it).apply { delete() } }.toTypedArray())
            val repaired = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, repaired.outcome)
            assertEquals(0, repaired.failed)
            val sent = side.sync()
            assertEquals(listOf("Phone (conflict copy)"), sent.titles)
            assertEquals(sent.titles, sent.rows.map { title(it.text) })
            assertTrue(side.sync().sent.isEmpty())
        }
    }

    @Test fun anUnreadableTaskDoesNotStopLaterPagesAndIsRetriedAfterRepair() {
        aDeletedUnreadableTaskKeepsOnlyTheLiveEdit()
        fake.itemPageSize = 1
        val (kotlin, rust) = pair("unreadable", todo("Later"))
        val partial = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.FAILURE, partial.outcome)
        assertEquals(listOf("Later"), partial.rows.map { title(it.text) })
        assertEquals(1, partial.failed)

        val repaired = todo("Repaired")
        for (side in listOf(kotlin, rust)) {
            val items = fixture.items(side.remote)
            items.batch(arrayOf(items.fetch(side.failed.single()).apply { setContent(repaired) }))
        }
        val complete = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, complete.outcome)
        assertEquals(0, complete.failed)
        assertTrue(complete.completed)
        assertEquals(listOf("Later", "Repaired"), complete.rows.map { title(it.text) }.sorted())
    }

    @Test fun anUnreadableStoredRevisionSurvivesRebuildAndCanStillBeEdited() {
        val (kotlin, rust) = pair("unreadable")
        val sibling = todo("Sibling")
        for (side in listOf(kotlin, rust)) {
            side.seedStoredRevision()
            side.forgetListing()
            fixture.add(side.remote, sibling)
        }

        val replay = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, replay.outcome)
        assertTrue(replay.completed)
        assertEquals(0, replay.failed)
        assertEquals(listOf("Sibling", "Stored"), replay.rows.map { title(it.text) }.sorted())

        val edited = both(kotlin, rust) { it.edit("Stored") { summary = "Edited" } }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, edited.outcome)
        assertEquals(listOf(1), edited.sent)
        assertEquals(listOf("Edited", "Sibling"), edited.titles)
    }

    @Test fun anUploadWithoutAnAnswerIsRepeatedWithoutADuplicate() {
        val (kotlin, rust) = pair()
        for (reached in listOf(true, false)) {
            val name = if (reached) "Reached" else "Dropped"
            for (side in listOf(kotlin, rust)) side.insert(name)
            val lost = both(kotlin, rust) { side ->
                if (reached) fake.loseAnswer("POST", side.batchPath) else fake.answer("POST", side.batchPath, null)
            }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, lost.outcome)
            assertEquals(reached, name in lost.titles)
            assertTrue(lost.rows.single { title(it.text) == name }.pending)

            for (side in listOf(kotlin, rust)) side.edit(name) { summary = "$name and edited" }
            val sent = both(kotlin, rust)
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
            assertEquals(1, sent.titles.count { it.startsWith(name) })
            assertTrue("$name and edited" in sent.titles)
            assertTrue(sent.rows.none { it.pending })
        }
    }

    private fun aLaterListingOfOurUploadKeepsTaskEditsAndDeletions() {
        val (kotlin, rust) = pair(todo("Edit"), todo("Remove"))
        val first = both(kotlin, rust) { it.insert("New") }
        assertTrue(first.completed)
        for (side in listOf(kotlin, rust))
            assertEquals("the first listing leaves its own upload alone", 0L, side.lastResult.stats.numUpdates)
        val sent = both(kotlin, rust) {
            it.edit("Edit") { summary = "Uploaded" }
            it.edit("Remove") { summary = "Also uploaded" }
            it.edit("New") { summary = "Untouched" }
        }
        assertEquals(listOf("Also uploaded", "Untouched", "Uploaded"), sent.titles)
        val kept = during(kotlin, rust, { fake.hold("GET", it.listingPath, answerFirst = true) }) {
            it.edit("Uploaded") { summary = "Later" }
            it.remove("Also uploaded")
        }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, kept.outcome)
        for (side in listOf(kotlin, rust))
            assertEquals("even the clean echo is never rewritten", 0L, side.lastResult.stats.numUpdates)
        assertTrue(kept.rows.single { title(it.text) == "Later" }.pending)
        assertTrue(kept.rows.single { title(it.text) == "Also uploaded" }.deleted)
        val next = both(kotlin, rust)
        assertEquals(listOf("Later", "Untouched"), next.titles)
        assertTrue(next.rows.none { it.pending })

        // A later rebuild must still reapply the stored rows with current time-zone rules.
        for (side in listOf(kotlin, rust)) side.forgetListing()
        val rebuilt = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, rebuilt.outcome)
        for (side in listOf(kotlin, rust))
            assertEquals(next.rows.size.toLong(), side.lastResult.stats.numUpdates)
    }

    @Test fun anEditDuringTheUploadIsKeptAndSentNext() {
        val (kotlin, rust) = pair(todo("First"))
        both(kotlin, rust)
        for (side in listOf(kotlin, rust)) side.edit("First") { summary = "Second" }
        val sent = during(kotlin, rust, { fake.hold("POST", it.batchPath) }) { it.edit("Second") { summary = "Third" } }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf("Second"), sent.titles)
        assertEquals(listOf("Third" to true), sent.rows.map { title(it.text) to it.pending })
        val next = both(kotlin, rust)
        assertEquals(listOf("Third"), next.titles)
        assertTrue(next.rows.none { it.pending })

        aLaterListingOfOurUploadKeepsTaskEditsAndDeletions()
    }

    @Test fun editsDuringAListingFromTheStartAreKept() {
        val migration = pair(todo("Before"))
        both(migration.first, migration.second)
        for (side in migration.toList()) {
            side.forgetListing()
            val stopped = fixture.atLog("Updating local task resource", 1, {
                side.edit("Before") {
                    summary = "Finished during update"
                    status = Status.VTODO_COMPLETED
                }
            }) { side.sync() }
            assertEquals(SyncManager.ProviderOutcome.FAILURE, stopped.outcome)
            assertFalse(stopped.completed)
            val rebuilt = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, rebuilt.outcome)
            assertEquals(listOf("Finished during update"), rebuilt.titles)
            assertTrue("STATUS:COMPLETED" in rebuilt.server.single())
        }

        val (kotlin, rust) = pair(todo("Edited"), todo("Edited and gone"), todo("Untouched"))
        both(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.removeOnServer("Edited and gone")
            side.forgetListing()
        }
        val kept = during(kotlin, rust, { fake.hold("GET", it.listingPath, answerFirst = true) }) {
            it.edit("Edited") { summary = "Edited meanwhile" }
            it.edit("Edited and gone") { summary = "Still wanted" }
        }
        assertEquals(SyncManager.ProviderOutcome.FAILURE, kept.outcome)
        assertFalse(kept.completed)
        assertEquals(setOf("Edited meanwhile" to true, "Still wanted" to true, "Untouched" to false),
            kept.rows.map { title(it.text) to it.pending }.toSet())
        val next = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, next.outcome)
        assertEquals(listOf("Edited meanwhile", "Still wanted (conflict copy)", "Untouched"), next.titles)
        assertTrue(next.rows.none { it.pending })
        assertTrue(both(kotlin, rust).sent.isEmpty())
    }

    @Test fun aReadOnlyListGetsTheServersTasksBack() {
        val (kotlin, rust) = pair(todo("Kept"), todo("Also kept"))
        for (side in listOf(kotlin, rust)) fake.setAccessLevel(side.remote.uid, 0L)
        val before = both(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.edit("Kept") { summary = "Changed on the phone" }
            side.remove("Also kept")
            side.insert("Only on the phone")
        }
        assertEquals(before, both(kotlin, rust))
        assertTrue(before.rows.none { it.pending })
        for (side in listOf(kotlin, rust)) {
            val items = fixture.items(side.remote)
            val ids = fake.itemUids(side.remote.uid).associateBy { title(String(items.fetch(it).content, Charsets.UTF_8)) }
            fake.setAccessLevel(side.remote.uid, 1L)
            items.batch(ids.values.map { items.fetch(it).apply { setContent("unreadable") } }.toTypedArray())
            fake.setAccessLevel(side.remote.uid, 0L)
            assertEquals(2, side.sync().failed)
            side.edit("Kept") { summary = "Phone" }
            side.remove("Also kept")
            fake.setAccessLevel(side.remote.uid, 1L)
            items.batch(arrayOf(items.fetch(ids.getValue("Kept")).apply { setContent(todo("Owner")) },
                items.fetch(ids.getValue("Also kept")).apply { setContent(todo("Restored")) }))
            fake.setAccessLevel(side.remote.uid, 0L)
            val repaired = side.sync()
            assertEquals(SyncManager.ProviderOutcome.SUCCESS, repaired.outcome)
            assertEquals(listOf("Owner", "Restored"), repaired.rows.map { title(it.text) }.sorted())
            assertTrue(repaired.rows.none { it.deleted })
            assertTrue(repaired.sent.isEmpty())
            assertTrue(repaired.rows.none { it.pending })
            assertTrue(side.sync().sent.isEmpty())
        }
    }

    /** Unlike the ones above, these edits were made while the phone could still write. */
    @Test fun editsMadeBeforeAListBecameReadOnlyStayOnThePhone() {
        val (kotlin, rust) = pair(todo("Edited"), todo("Removed"))
        both(kotlin, rust)
        for (side in listOf(kotlin, rust)) {
            side.edit("Edited") { summary = "Phone" }
            side.remove("Removed")
            side.insert("New")
            fake.setAccessLevel(side.remote.uid, 0L)
        }
        val kept = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, kept.outcome)
        assertTrue(kept.sent.isEmpty())
        assertEquals(0, kept.failed)
        assertEquals(setOf("Edited" to false, "Removed" to false, "New" to true, "Phone (conflict copy)" to true),
            kept.rows.map { title(it.text) to it.pending }.toSet())

        for (side in listOf(kotlin, rust)) side.edit("Edited") { summary = "Later" }
        assertEquals(kept.rows, both(kotlin, rust).rows)

        for (side in listOf(kotlin, rust)) fake.setAccessLevel(side.remote.uid, 1L)
        val sent = both(kotlin, rust)
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, sent.outcome)
        assertEquals(listOf(2), sent.sent)
        assertEquals(listOf("Edited", "New", "Phone (conflict copy)", "Removed"), sent.titles)
        assertTrue(sent.rows.none { it.pending })
    }

    /** Times whole first downloads. `-e listingEvents 500` sets the size. */
    @Test fun aLargeListMatchesAndReportsItsTimes() {
        val count = InstrumentationRegistry.getArguments().getString("listingEvents")?.toInt() ?: 60
        val remote = fixture.newCollection(Constants.ETEBASE_TYPE_TASKS)
        fixture.add(remote, *Array(count) { todo("Task $it") })
        val times = Bundle()
        val results = listOf(false, true, true, false).mapIndexed { index, rust ->
            val side = Side(rust, remote)
            side.sync().also { times.putLong("tasks${index}${side.label}Ms", side.lastMs) }
        }
        assertEquals(SyncManager.ProviderOutcome.SUCCESS, results[0].outcome)
        assertEquals(count, results[0].rows.size)
        for (result in results) assertEquals(results[0], result)
        times.putInt("tasks", count)
        // 2 is a report during a test. 0 would end it.
        instrumentation.sendStatus(2, times)
    }

    /** [text] holds what the two sides must agree on. */
    private data class Row(val text: String, val pending: Boolean, val deleted: Boolean)

    /** What a side's phone and its server list hold after a sync, without the ids that differ by side. */
    private data class Result(val outcome: SyncManager.ProviderOutcome, val rows: List<Row>, val server: List<String>,
        val sent: List<Int>, val failed: Int, val completed: Boolean) {
        val titles get() = server.filter { it != DELETED }.map(::title).sorted()
    }

    private inner class Side(private val rust: Boolean, val remote: Collection) {
        val label = if (rust) "Rust" else "Kotlin"
        private val account = fixture.newAccount()
        private val settings = AccountSettings(context, account)
        private val cache = EtebaseLocalCache.getInstance(context, account.name)
        val failed get() = synchronized(cache) { cache.failedItems(remote.uid) }
        private val list: LocalTaskList
        val batchPath = Regex(Regex.escape("collection/${remote.uid}/item/transaction/"))
        val listingPath = Regex(Regex.escape("collection/${remote.uid}/item/"))
        var lastResult = SyncResult()
            private set
        var lastMs = 0L
            private set

        init {
            fixture.refreshCollections(account, settings)
            LocalTaskList.create(account, provider,
                synchronized(cache) { cache.collectionGet(fixture.server.collectionManager, remote.uid) })
            list = checkNotNull(LocalTaskList.findByName(account, provider, LocalTaskList.Factory, remote.uid))
        }

        fun sync(before: () -> Unit = {}): Result {
            fixture.refreshCollections(account, settings)
            before()
            val earlier = fake.uploadSizes.size
            val started = SystemClock.elapsedRealtime()
            lastResult = SyncResult()
            val outcome = fixture.run(rust) {
                TasksSyncManager(context, account, settings, Bundle(), provider.name.authority, lastResult, list,
                    fake.baseUrl.toHttpUrl()).use { it.performSync() }
            }
            lastMs = SystemClock.elapsedRealtime() - started
            val sent = fake.uploadSizes.drop(earlier)
            val itemMgr = fixture.items(remote)
            val stored = fake.itemUids(remote.uid).map { itemMgr.fetch(it) }
            val rows = list.findAll()
            val pending = rows.associateWith { list.hasPendingChange(checkNotNull(it.id)) }
            if (outcome == SyncManager.ProviderOutcome.SUCCESS && pending.values.none { it }) {
                val revisions = stored.filterNot { it.isDeleted }.associate { it.uid to it.etag }
                assertEquals("$label stores the server's revisions", revisions, rows.associate { it.fileName to it.eTag })
                assertEquals("$label caches the server's revisions", revisions, synchronized(cache) {
                    cache.itemList(itemMgr, remote.uid).associate { it.item.uid to it.item.etag }
                })
            }
            val deleted = list.findDeleted().map { it.id }
            val listing = list.completedListing()
            return Result(outcome,
                rows.map { Row(comparable(it.content), pending.getValue(it), it.id in deleted) }.sortedBy { it.toString() },
                stored.map { if (it.isDeleted) DELETED else comparable(String(it.content, Charsets.UTF_8)) }.sorted(),
                sent, failed.size,
                listing.populated && listing.token == synchronized(cache) { cache.collectionLoadStoken(remote.uid) })
        }

        private fun find(title: String) = list.findAll().single { it.task?.summary == title }

        fun edit(title: String, change: Task.() -> Unit) {
            val row = find(title)
            row.updateAsDirty(checkNotNull(row.task).apply(change))
        }

        fun checkRetainedEdit() {
            try {
                assertTrue(list.keepUnsentChanges(context))
            } finally {
                cancelUnsentChanges(context)
            }
        }

        fun rejectCopiedParent(childFirst: Boolean) = runBlocking {
            val parentUid = checkNotNull(find("Parent").uuid)
            val childUid = checkNotNull(find("Child").uuid)
            val parent = Task().apply { uid = parentUid; summary = "Copy parent" }
            val child = Task.tasksFromReader(todo("Copy child", "RELATED-TO;RELTYPE=PARENT:$parentUid").reader())
                .single().apply { uid = childUid }
            val other = Task().apply { uid = "independent"; summary = "Independent" }
            val tasks = if (childFirst) listOf(child, other, parent) else listOf(parent, child, other)
            val result = ImportResult()
            var rejected = false
            importBatch(tasks, result, { requireNotNull(it.uid) }, list::importMatches,
                choose = { DuplicateChoice.COPY }, stillCurrent = { true }, progress = { _, _ -> },
                prepare = { it.remapTaskLinks(tasks) }) { task, target, _ ->
                if (task === parent) {
                    rejected = true
                    throw java.io.IOException("Test provider rejected the parent")
                }
                task.uid = target
                LocalTask(list, task, target, null).addAsDirty()
            }
            assertTrue(rejected)
            assertEquals(listOf("Child", "Independent", "Parent"), list.findAll().mapNotNull { it.task?.summary }.sorted())
            assertEquals(2L, result.failed)
            assertEquals(1L, result.added)

            // Re-read the same two source tasks for a successful retry, with the child first.
            val retry = Task.tasksFromReader(todo("Copy child", "RELATED-TO:$parentUid").reader())
                .single().apply { uid = childUid }
            val pair = listOf(retry, parent)
            val success = ImportResult()
            importBatch(pair, success, { requireNotNull(it.uid) }, list::importMatches,
                choose = { DuplicateChoice.COPY }, stillCurrent = { true }, progress = { _, _ -> },
                prepare = { it.remapTaskLinks(pair) }) { task, target, _ ->
                task.uid = target
                LocalTask(list, task, target, null).addAsDirty()
            }
            assertEquals(2L, success.added)
            val saved = checkNotNull(find("Copy parent").uuid)
            assertTrue(saved != parentUid)
            assertEquals(saved, checkNotNull(find("Copy child").task).relatedTo.single().value)
        }

        fun seedStoredRevision() {
            val item = fixture.items(remote).fetch(fake.itemUids(remote.uid).single())
            val task = Task().apply { uid = "stored@example.invalid"; summary = "Stored" }
            LocalTask(list, task, item.uid, item.etag).add()
        }

        fun insert(title: String) {
            LocalTask(list, Task().apply { summary = title }, null, null).addAsDirty()
        }

        /** As a tasks app does it, so the store only marks the row. */
        fun remove(title: String) = assertEquals(1, provider.client.delete(
            ContentUris.withAppendedId(provider.tasksUri(), checkNotNull(find(title).id)), null, null))

        fun removeOnServer(title: String) {
            val itemMgr = fixture.items(remote)
            itemMgr.batch(arrayOf(itemMgr.fetch(checkNotNull(find(title).fileName)).apply { delete() }))
        }

        /** As if the tasks app had lost this list's own state, so the next sync lists from the start. */
        fun forgetListing() = assertEquals(1, list.update(ContentValues().apply { putNull(TaskLists.SYNC1) }))
    }

    private fun pair(vararg contents: String): Pair<Side, Side> {
        fun side(rust: Boolean) =
            Side(rust, fixture.newCollection(Constants.ETEBASE_TYPE_TASKS).also { fixture.add(it, *contents) })
        return side(false) to side(true)
    }

    private fun both(kotlin: Side, rust: Side, before: (Side) -> Unit = {}): Result {
        val expected = kotlin.sync { before(kotlin) }
        assertEquals(expected, rust.sync { before(rust) })
        assertEquals("every scripted answer was used", 0, fake.pendingAnswers())
        return expected
    }

    /** Syncs each side and does [change] while the request that [hold] parks is under way. */
    private fun during(kotlin: Side, rust: Side, hold: (Side) -> FakeEtebaseServer.Hold, change: (Side) -> Unit): Result {
        val executor = Executors.newSingleThreadExecutor()
        try {
            val results = listOf(kotlin, rust).map { side ->
                val parked = hold(side)
                val run = executor.submit<Result> { side.sync() }
                parked.awaitArrival()
                change(side)
                parked.release()
                run.get(60, TimeUnit.SECONDS)
            }
            assertEquals(results[0], results[1])
            return results[0]
        } finally {
            fake.releaseAll()
            executor.shutdownNow()
        }
    }

    private var uid = 0

    private fun todo(title: String, vararg lines: String) = (listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:synthetic",
        "BEGIN:VTODO", "UID:task-${uid++}@example.invalid", "DTSTAMP:20300301T100000Z", "SUMMARY:$title") + lines +
        listOf("END:VTODO", "END:VCALENDAR")).joinToString("\r\n", postfix = "\r\n")

    private companion object {
        const val DELETED = "deleted"
        val COMPARED = listOf("BEGIN:VTODO", "SUMMARY", "DESCRIPTION", "DTSTART", "DUE", "PRIORITY", "STATUS", "PERCENT",
            "CATEGORIES", "SEQUENCE")

        fun comparable(text: String) = text.lines().filter { line -> COMPARED.any(line::startsWith) }.joinToString("\n")
        fun title(text: String) = text.lines().first { it.startsWith("SUMMARY:") }.removePrefix("SUMMARY:")
    }
}
