package io.silentsuite.sync.syncadapter

import at.bitfire.ical4android.CalendarStorageException
import at.bitfire.ical4android.Event
import at.bitfire.ical4android.Task
import at.bitfire.vcard4android.Contact
import at.bitfire.vcard4android.ContactsStorageException
import com.etebase.client.Item
import com.etebase.client.ItemMetadata
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.resource.LocalAddress
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalContact
import io.silentsuite.sync.resource.LocalEvent
import io.silentsuite.sync.resource.LocalGroup
import io.silentsuite.sync.resource.LocalResource
import io.silentsuite.sync.resource.LocalTask
import io.silentsuite.sync.resource.LocalTaskList
import io.silentsuite.sync.resource.UploadSnapshot
import java.io.StringReader
import java.util.UUID
import java.util.logging.Level

/**
 * The Rust sync itself failed, or asked for something that does not exist. What the provider, the SDK or the server
 * throw during a run is passed on as it is. See [NewSync].
 */
internal class RustSyncException(message: String) : Exception(message)

/**
 * Runs a whole calendar, task list or address book sync with the Rust sync core, on the calling sync thread.
 * Command and reply values mirror sync-core/jni/src/host.rs.
 */
internal object RustSync {
    /** False when this device cannot load the library. */
    val available: Boolean by lazy {
        try {
            System.loadLibrary("silentsuite_sync_jni")
            true
        } catch (e: LinkageError) {
            Logger.log.log(Level.SEVERE, "The Rust sync library cannot be loaded", e)
            false
        }
    }

    /** Runs that Rust drove, failed ones included, so a test can prove that Rust ran. */
    @Volatile var runs = 0
        private set

    private external fun start(kind: Int, writable: Boolean, shared: Long, remote: Long, rebuild: Boolean): Long
    private external fun block(handle: Long, uid: Long)
    private external fun row(handle: Long, uid: Long, etag: Long, flags: Int)
    private external fun next(handle: Long, answer: Long): Long
    private external fun close(handle: Long)

    private const val PAIR_BITS = 27

    /** An SDK item that Rust names by its slot, with what its upload replaces. */
    private class Stored(val item: Item, val base: UploadBase, var content: String? = null)

    /** Returns the number of items that still need a retry. An exception ends the Rust run too. */
    fun run(any: SyncManager<*>.RemoteSync): Int {
        if (!available) broken("no library")
        @Suppress("UNCHECKED_CAST")
        val sync = any as SyncManager<LocalResource<*>>.RemoteSync
        val local = sync.local
        val tasks = local as? LocalTaskList
        val contacts = sync.manager as? ContactsSyncManager
        // Rust compares the numbers. 0 means none.
        val numbers = HashMap<String, Long>()
        val names = ArrayList<String>()
        fun number(name: String?): Long =
            if (name == null) 0 else numbers.getOrPut(name) { names += name; names.size.toLong() }
        fun name(number: Long): String = names.at(number)
        fun optional(number: Long): String? = if (number == 0L) null else name(number)

        // Slots start at 1. Rows, items and the batch last for one round, claimed uploads for the whole run.
        val rows = ArrayList<LocalResource<*>>()
        val items = ArrayList<Stored>()
        val batch = ArrayList<Stored>()
        val claimed = ArrayList<UploadSnapshot>()
        val report = CalendarUploadReport<Pair<Item, UploadedChange>>(when {
            tasks != null -> CollectionInfo.Type.TASKS
            contacts != null -> CollectionInfo.Type.ADDRESS_BOOK
            else -> CollectionInfo.Type.CALENDAR
        })

        val handle = start(if (tasks != null) 1 else if (contacts != null) 2 else 0, !sync.discardsChanges,
            number(sync.sharedToken), number(sync.remoteToken), sync.rebuild)
        if (handle == 0L) broken("no run")
        runs++
        fun offer(found: List<LocalResource<*>>) = found.forEach {
            rows += it
            row(handle, rows.size.toLong(), number(it.fileName), if (it is LocalGroup) 1 else 0)
        }
        fun describe(item: Item, changed: Set<String?> = emptySet()) = row(handle, number(item.uid), number(item.etag),
            (if (item.isDeleted) 1 else 0) or (if (item.uid in changed) 2 else 0))
        fun store(stored: Stored): Long {
            items += stored
            describe(stored.item)
            return items.size.toLong()
        }
        try {
            for (uid in sync.failed) block(handle, number(uid))
            var page = emptyArray<Item>()
            var answer = 0L
            while (true) {
                val command = next(handle, answer)
                val argument = command shr 8
                // Only commands with two arguments use these.
                val first = argument shr PAIR_BITS
                val second = argument and ((1L shl PAIR_BITS) - 1)
                fun row(slot: Long) = rows.at(slot)
                fun item(slot: Long) = items.at(slot)
                fun claim(slot: Long) = claimed.at(slot)
                fun listed(index: Long) = page.asList().at(index + 1)
                answer = 0
                if (command and 128 != 0L) sync.checkRun()
                when ((command and 127).toInt()) {
                    2 -> {
                        val response = sync.fetch(optional(argument))
                        page = response.data
                        // Read once for each page. Looking up every item instead takes a phone 4 to 30 ms each.
                        val changed: Set<String?> = if (contacts == null && !sync.rebuild && sync.failed.isEmpty()) emptySet()
                            else (local.findDirty() + local.findDeleted()).map { it.fileName }.toSet()
                        page.forEach { describe(it, changed) }
                        answer = (number(response.stoken) shl 1) or (if (response.isDone) 1L else 0L)
                    }
                    3 -> listed(argument).let { listed ->
                        val pending = sync.hasPendingChange(listed)
                        val contact = if (pending && contacts != null) local.findByFilename(listed.uid) as? LocalContact else null
                        if (pending) answer = (number(contact?.eTag) shl 1) or 1
                    }
                    4 -> if (!sync.apply(listed(argument))) answer = 1
                    5 -> listed(argument).let { listed ->
                        // A kept contact still takes the server's labels, and a kept group its members.
                        if (contacts == null) sync.keepLocalChange(listed)
                        else if (!sync.apply(listed)) answer = 1
                        else if (!sync.hasPendingChange(listed)) broken("a change it kept is gone")
                    }
                    6 -> sync.markFailed(name(argument), true)
                    7 -> sync.saveToken(name(argument))
                    8 -> sync.postProcess()
                    9 -> sync.complete(optional(argument))
                    10 -> sync.markFailed(name(argument), false)
                    11 -> return when ((argument and 7).toInt()) {
                        0, 1 -> 0
                        2 -> throw PagedListingStalledException("The Rust item listing stalled")
                        3 -> (argument shr 3).toInt()
                        4 -> "The server copy of a read-only item is unavailable".let {
                            throw if (contacts == null) CalendarStorageException(it) else ContactsStorageException(it)
                        }
                        else -> broken("outcome $argument")
                    }

                    12 -> {
                        rows.clear()
                        items.clear()
                        (local as? LocalCalendar)?.processDirtyExceptions()
                        contacts?.settleLocalGroups()
                    }
                    13 -> offer(local.findDeleted().filterNot { !sync.discardsChanges && sync.writes.waiting(it.fileName) })
                    14 -> offer(local.findDirty(argument.toInt() + sync.writes.held.size).filterNot {
                        !sync.discardsChanges && sync.writes.waiting(it.fileName) ||
                        contacts?.waitsForServer(it as LocalAddress) == true
                    })
                    15 -> (if (sync.discardsChanges)
                        synchronized(sync.cache) { sync.cache.itemGet(sync.items, sync.collection, name(argument)) }
                    else sync.writes.load(name(argument)))?.let {
                        answer = store(Stored(it.item, if (it.item.isDeleted) UploadBase.None else UploadBase.Content(it.content),
                            it.content))
                    }
                    16 -> row(argument).let {
                        if (it.fileName !in sync.writes.held) {
                            if (sync.discardsChanges) it.delete() else it.deleteConfirmed()
                            it.fileName?.let(sync.writes::retire)
                        }
                    }

                    17 -> (sync.manager as? CalendarSyncManager)?.inviteAttendees(row(argument) as? LocalEvent ?: broken("an invitation without an event"))
                    18 -> synchronized(sync.cache) { sync.cache.pendingCreateLoad(sync.collection, name(argument)) }?.let {
                        answer = store(Stored(sync.items.cacheLoad(it), UploadBase.Unknown))
                    }
                    19 -> answer = store(Stored(sync.items.create(ItemMetadata().apply {
                        name = row(argument).uuid ?: UUID.randomUUID().toString()
                        mtime = System.currentTimeMillis()
                    }, ""), UploadBase.None))
                    20 -> item(argument).item.let {
                        synchronized(sync.cache) { sync.cache.pendingCreateSave(sync.collection, it.uid, sync.items.cacheSave(it)) }
                    }
                    21 -> item(second).item.let { row(first).prepareForUpload(it.uid, checkNotNull(it.meta.name)) }
                    22 -> item(second).let { stored ->
                        if (stored.item.isDeleted) throw PendingConflict()
                        row(first).captureUpload(stored.item.uid)?.let {
                            sync.writes.remember(stored.item.uid, it.claim)
                            stored.fill(it.content)
                            // Rust keeps the claim for the whole run, so do not keep its content too.
                            val uid = stored.item.uid
                            claimed += UploadSnapshot("", it.isPending) { etag ->
                                uid !in sync.writes.held && it.acknowledge(etag).also { accepted -> if (accepted) sync.writes.retire(uid) }
                            }
                            answer = claimed.size.toLong()
                        }
                    }
                    23 -> item(second).let {
                        if (!it.item.isDeleted) {
                            it.fill(row(first).content)
                            it.item.delete()
                        }
                        sync.stats.numDeletes++
                    }
                    24 -> batch += item(argument)
                    25 -> {
                        sync.writes.send(batch.map { it.item })
                        for (stored in batch) {
                            describe(stored.item)
                            if (stored.item.uid in sync.writes.held) continue
                            report.record {
                                stored.item to UploadedChange(stored.item.uid,
                                    if (stored.item.isDeleted) null else stored.content, stored.base)
                            }
                        }
                        batch.clear()
                    }
                    26 -> item(argument).item.let { if (it.uid !in sync.writes.held) sync.persistUpload(it) }
                    27 -> if (name(argument) !in sync.writes.held) synchronized(sync.cache) { sync.cache.pendingCreateRemove(sync.collection, name(argument)) }
                    28 -> if (claim(first).acknowledge(name(second))) answer = 1
                    29 -> if (claim(argument).isPending()) answer = 1
                    30 -> {
                        report.complete().takeIf { it.isNotEmpty() }?.let(sync.manager::afterUpload)
                        sync.writes.requireResolved()
                    }

                    31 -> if (row(argument).uuid != null) answer = 1
                    32 -> row(argument).resetDeleted()
                    33 -> item(second).let {
                        // Read the server's copy first, so an unreadable one leaves the row alone.
                        val copy = StringReader(it.content ?: broken("no copy to restore"))
                        when (val target = row(first)) {
                            is LocalEvent -> {
                                val event = Event.eventsFromReader(copy).firstOrNull() ?: throw unreadable()
                                target.eTag = it.item.etag
                                target.update(event)
                            }
                            is LocalTask -> {
                                val task = Task.tasksFromReader(copy).firstOrNull() ?: throw unreadable()
                                target.eTag = it.item.etag
                                target.update(task)
                            }
                            is LocalContact -> {
                                val contact = Contact.fromReader(copy, null).firstOrNull()
                                    ?: throw ContactsStorageException("The server copy of a read-only contact is invalid")
                                target.eTag = it.item.etag
                                target.update(contact)
                            }
                            else -> broken("a row it cannot restore")
                        }
                    }
                    34 -> row(first).clearDirty(optional(second))
                    35 -> sync.discarded(argument.toInt())
                    36 -> (contacts ?: broken("no address book")).markGroupsWithChangedMembers()
                    // Rust ends a run it cannot go on with this way.
                    else -> broken("command $command")
                }
            }
        } finally {
            close(handle)
        }
    }

    private fun broken(what: String): Nothing = throw RustSyncException("The Rust sync broke: $what")

    /** Rust counts from 1. */
    private fun <T> List<T>.at(number: Long): T =
        if (number in 1..size) this[number.toInt() - 1] else broken("$number of $size")

    private fun unreadable() = CalendarStorageException("The server copy of a read-only item is invalid")

    private fun Stored.fill(ics: String) {
        item.meta = item.meta.apply { setMtime(System.currentTimeMillis()) }
        item.setContent(ics)
        content = ics
    }
}
