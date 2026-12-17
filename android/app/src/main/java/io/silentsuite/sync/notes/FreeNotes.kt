package io.silentsuite.sync.notes

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import com.etebase.client.Collection
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.CollectionManager
import com.etebase.client.FetchOptions
import com.etebase.client.Item
import com.etebase.client.ItemManager
import com.etebase.client.ItemMetadata
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.notes.edit.PendingEntry
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.FreePlan
import io.silentsuite.sync.HostedPlan
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.syncadapter.PagedListingGuard
import io.silentsuite.sync.syncadapter.SyncRunGuard
import org.json.JSONArray
import org.json.JSONObject
import java.util.UUID

/** One instance per account generation. Never write a device-local guess into synced preferences. */
internal class FreeNotes(private val hosted: HostedPlan) {
    data class Choice(val notes: Set<String>, val revision: String)
    data class Snapshot(val planRevision: Long, val collection: String, val item: String?, val etag: String?, val choice: Choice?) {
        fun accepts(previous: Snapshot?, selected: Set<String>) = this == previous &&
            selected.size <= MAX && selected.none { it.isEmpty() }
    }
    private class Remote(val book: Collection, val items: ItemManager, val item: Item?, val snapshot: Snapshot)

    @Volatile private var confirmed: Snapshot? = null

    fun canChoose(): Boolean = confirmed?.planRevision?.let { it == hosted.free.value?.revision } == true

    fun editable(ids: Set<String>): Set<String> {
        val snapshot = confirmed?.takeIf { it.planRevision == hosted.free.value?.revision }
        return editable(ids, snapshot?.choice)
    }

    // Never use a previous run's choice for replay if this read failed or found divergent copies.
    @Synchronized
    fun refresh(manager: CollectionManager, cache: EtebaseLocalCache, settings: AccountSettings, guard: SyncRunGuard): Boolean {
        val plan = hosted.free.value ?: return false
        return try {
            confirmed = read(manager, cache, settings.username(), guard, plan).snapshot
            true
        } catch (_: Exception) {
            confirmed = null
            guard.check()
            false
        }
    }

    /** A picker reads first, then submits against that exact snapshot. Choices are never queued. */
    @Synchronized
    fun picker(context: Context, account: Account, generation: String, notebook: String,
               previous: Snapshot? = null, selected: Set<String>? = null): Snapshot? {
        val plan = hosted.free.value ?: return null
        if (notebook !in plan.owned || notebook !in plan.editable) return null
        val admission = NativeNotesCustody.acquire(context, account, generation) ?: return null
        try {
            val accounts = AccountManager.get(context)
            val guard = SyncRunGuard(context, account, generation) {
                NativeNotesCustody.canWrite(accounts, account, generation) && !Thread.currentThread().isInterrupted
            }
            guard.check()
            val settings = AccountSettings(context, account)
            if (!HostedPlan.hosted(settings.uri?.toString()) ||
                !NotesNetwork.verdict(context, accounts, account, settings, explicit = true).run) return null
            val cache = EtebaseLocalCache.getInstance(context, account.name)
            val username = settings.username()
            HttpClient.Builder(context, settings).build().use { client ->
                val manager = EtebaseLocalCache.getEtebase(context, client.okHttpClient, settings).collectionManager
                val remote = read(manager, cache, username, guard, plan)
                confirmed = remote.snapshot
                if (selected == null) return remote.snapshot
                if (!remote.snapshot.accepts(previous, selected)) return null
                if (selected == remote.snapshot.choice?.notes) return remote.snapshot
                val revision = UUID.randomUUID().toString()
                val item = remote.item ?: remote.items.create(ItemMetadata(), "")
                item.setContent(encode(Choice(selected, revision)))
                guard.check()
                if (hosted.free.value?.revision != plan.revision) return null
                try {
                    // The root and cursor fence a concurrent first choice. The item also carries its old etag.
                    remote.items.transaction(arrayOf(item), arrayOf(remote.book.asItem()),
                        FetchOptions().stoken(requireNotNull(remote.book.stoken)))
                } catch (_: Exception) {
                    // A lost response can mean a committed transaction. Read back once, never retry the write.
                    guard.check()
                }
                val result = read(manager, cache, username, guard, plan).snapshot
                confirmed = result
                return result.takeIf { it.choice == Choice(selected, revision) && it.item == item.uid }
            }
        } catch (_: Exception) {
            confirmed = null
            return null
        } finally {
            admission.close()
        }
    }

    /** Independent full listings must never advance the account-wide or notebook sync cursors. */
    private fun read(manager: CollectionManager, cache: EtebaseLocalCache, username: String,
                     guard: SyncRunGuard, plan: FreePlan): Remote {
        fun checkCurrent() {
            guard.check()
            check(hosted.free.value?.revision == plan.revision)
        }
        val books = mutableMapOf<String, Collection>()
        var cursor: String? = null
        val listing = PagedListingGuard("preferences", null, PagedListingGuard.MAX_COLLECTION_PAGES)
        do {
            checkCurrent()
            val page = manager.list(arrayOf(TYPE), FetchOptions().stoken(cursor))
            checkCurrent()
            synchronized(cache) { cache.admitCollections(manager, page.data.toList()) }
            for (book in page.data) {
                check(book.verify())
                if (book.isDeleted) books.remove(book.uid) else books[book.uid] = book
            }
            cursor = page.stoken
            listing.pageApplied(cursor, page.isDone)
        } while (!page.isDone)
        // Do not guess which collection holds the canonical choice, or write private IDs into a share.
        val book = books.values.single()
        check(book.collectionType == TYPE && book.uid in plan.owned && book.uid in plan.editable &&
            book.accessLevel == CollectionAccessLevel.Admin && !book.stoken.isNullOrEmpty())
        checkCurrent()
        val members = manager.getMemberManager(book).list(FetchOptions().limit(2))
        check(members.isDone && members.data.single().username == username)
        val items = manager.getItemManager(book)
        val choices = mutableMapOf<String, Item>()
        val pages = PagedListingGuard("preference items", null, PagedListingGuard.MAX_ITEM_PAGES)
        cursor = null
        do {
            checkCurrent()
            val page = items.list(FetchOptions().stoken(cursor))
            for (item in page.data) {
                check(item.verify())
                if (!item.isDeleted && item.contentString.startsWith(PREFIX)) choices[item.uid] = item
                else choices.remove(item.uid)
            }
            cursor = page.stoken
            pages.pageApplied(cursor, page.isDone)
        } while (!page.isDone)
        checkCurrent()
        check(choices.size <= 1)
        val item = choices.values.singleOrNull()
        return Remote(book, items, item, Snapshot(plan.revision, book.uid, item?.uid, item?.etag,
            item?.let { decode(it.contentString) }))
    }

    companion object {
        const val MAX = 10
        private const val TYPE = "silentsuite.preferences"
        private const val PREFIX = "silentsuite-note-choice-v1\n"

        // The account allowance includes paused owned notebooks. A note UID is local to its
        // notebook. Pending edits already in the cache count once, and only a landed delete frees space.
        fun atLimit(plan: FreePlan, live: Map<String, Set<String>>,
                    pending: List<PendingNotesStore.EntryHeader> = emptyList()): Boolean {
            var count = live.entries.sumOf { (book, ids) -> if (book in plan.owned) ids.size else 0 }
            if (count >= MAX) return true
            for (entry in pending) {
                if (entry.state == PendingEntry.State.UPSERT && entry.notebookUid in plan.owned &&
                    entry.noteUid !in live[entry.notebookUid].orEmpty()) {
                    count++
                    if (count >= MAX) return true
                }
            }
            return false
        }

        /** Call under the cache monitor, with the pending snapshot taken before acquiring it. */
        fun atLimit(plan: FreePlan, cache: EtebaseLocalCache, manager: CollectionManager,
                    pending: List<PendingNotesStore.EntryHeader> = emptyList()): Boolean {
            val live = cache.collections(manager, type = Constants.ETEBASE_TYPE_NOTES)
                .filter { it.uid in plan.owned }
                .associate { it.uid to cache.noteIds(manager.getItemManager(it), it.uid) }
            return atLimit(plan, live, pending)
        }

        fun editable(ids: Set<String>, choice: Choice?): Set<String> =
            if (ids.size <= MAX) ids else choice?.notes.orEmpty().intersect(ids)

        fun encode(choice: Choice): String = PREFIX + JSONObject().put("notes", JSONArray(choice.notes.toList()))
            .put("revision", choice.revision).toString()

        fun decode(content: String): Choice {
            require(content.startsWith(PREFIX))
            val json = JSONObject(content.removePrefix(PREFIX))
            val revision = json.get("revision") as String
            val notes = json.getJSONArray("notes")
            require(revision.isNotEmpty() && notes.length() <= MAX)
            val ids = LinkedHashSet<String>()
            for (i in 0 until notes.length()) {
                val id = notes.get(i) as String
                require(id.isNotEmpty() && ids.add(id))
            }
            return Choice(ids, revision)
        }
    }
}

internal class NoteLimitReached : Exception()
