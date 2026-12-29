package io.silentsuite.sync.ui.notes

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import androidx.annotation.WorkerThread
import com.etebase.client.Collection
import com.etebase.client.CollectionAccessLevel
import com.etebase.client.CollectionManager
import com.etebase.client.FetchOptions
import com.etebase.client.Item
import com.etebase.client.ItemManager
import com.etebase.client.ItemMetadata
import com.etebase.client.exceptions.EtebaseException
import com.etebase.client.exceptions.NotFoundException
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HostedPlan
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.notes.edit.EtebasePushRemote
import io.silentsuite.sync.notes.edit.NotePushPolicy
import io.silentsuite.sync.notes.edit.PendingEntry
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.syncadapter.PagedListingGuard
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import java.io.IOException

/**
 * The texts one Notes store of this device holds. [reader] is the signed-in account whose keys open them, or null when
 * none here can: the files then stay as they are until that account signs in again.
 */
internal data class StoredTexts(val rows: List<HeldTextRow>, val reader: ExactAccountIdentity?, val pending: PendingUnavailable? = null)

/**
 * One Notes store of this device, note by note, for the recovery screen ([StoredTextsFragment]). It opens every store the
 * device list shows: a present account's, also one that uses the web editor, and one whose account is gone.
 *
 * The text is encrypted for its Etebase user, so only an account of that user can open it, through the notebook copies
 * the store keeps. Another user's keys fail there, which is what keeps accounts apart when a store has no owner here.
 * Reading and discarding need no network. A move uploads a new note first and removes the text here only after the
 * server took it, so a move that stops anywhere leaves the text, at worst twice.
 */
internal object StoredNotes {
    data class Notebook(val uid: String, val name: String, val shared: Boolean)

    enum class Moved { DONE, KEPT, CHANGED, TARGET_GONE }

    /** The store in a folder, its present account if any, and whether no Notes run can send from it now. */
    private class Opened(val store: PendingNotesStore, val owner: ExactAccountIdentity?, val unserved: Boolean)

    private fun ExactAccountIdentity.account() = Account(name, type)

    /** A read that fails throws: it must never make a live store look like one whose account is gone. */
    private fun accounts(context: Context): List<ExactAccountIdentity> {
        val manager = AccountManager.get(context)
        return manager.getAccountsByType(App.accountType).mapNotNull { row ->
            manager.getUserData(row, AccountSettings.KEY_CREATION_ID)?.takeIf(String::isNotBlank)
                ?.let { ExactAccountIdentity(row.type, row.name, it) }
        }
    }

    private fun open(context: Context, directory: String, accounts: List<ExactAccountIdentity>): Opened {
        val owner = accounts.firstOrNull {
            PendingNotesStore.identityDir(context.noBackupFilesDir, it.type, it.name, it.creationId).name == directory
        } ?: return Opened(PendingNotesStore.forDirectory(context, directory), null, unserved = true)
        return Opened(PendingNotesStore.forIdentity(context, owner.type, owner.name, owner.creationId), owner,
            unserved = AccountSettings.notesEditor(AccountManager.get(context), owner.account(), owner.creationId) == NotesEditor.WEB)
    }

    /** [block] on the store, with native Notes held in place meanwhile when a run may send from it. */
    private fun <T> change(context: Context, directory: String, block: (Opened) -> T): T {
        val opened = open(context, directory, accounts(context))
        if (opened.unserved || opened.owner == null) return block(opened)
        val admission = NativeNotesCustody.acquire(context, opened.owner.account(), opened.owner.creationId)
            ?: throw IOException("the Notes editor is changing")
        return admission.use { block(opened) }
    }

    @WorkerThread
    fun read(context: Context, directory: String): StoredTexts {
        val app = context.applicationContext
        val accounts = accounts(app)
        val opened = open(app, directory, accounts)
        return try {
            // Headers only: each text is read on its own below. A delete that waits holds no text.
            val snapshot = opened.store.snapshot { false }
            val headers = snapshot.headers.filter { it.state != PendingEntry.State.DELETE }
            // Without an owner, the first account whose keys open a text is the one it was written with.
            val readers = opened.owner?.let { listOf(it) } ?: accounts
            var reader: ExactAccountIdentity? = null
            var shown: List<HeldTextRow>? = null
            for (candidate in readers) {
                val keys = keys(app, candidate) ?: continue
                val read = rows(opened, snapshot, headers, keys)
                if (shown == null || read.any { it.body != null }) shown = read
                if (read.any { it.body != null }) { reader = candidate; break }
            }
            StoredTexts((shown ?: rows(opened, snapshot, headers, null)).sortedBy { it.file }, reader)
        } catch (_: PendingNotesStore.Cleared) {
            StoredTexts(emptyList(), null, if (opened.store.clearStopped()) PendingUnavailable.DISCARD_STOPPED else null)
        }
    }

    private class Keys(val manager: CollectionManager, val cache: EtebaseLocalCache)

    /** [reader]'s session, restored without a request; null when it has none that loads. */
    private fun keys(app: Context, reader: ExactAccountIdentity): Keys? = try {
        val settings = AccountSettings(app, reader.account())
        Keys(EtebaseLocalCache.getEtebase(app, HttpClient.sharedClient, settings).collectionManager,
            EtebaseLocalCache.getInstance(app, reader.name)).takeIf { current(app, reader) }
    } catch (e: Exception) {
        // The class only: a message could name an account or quote a decrypted value. The same below.
        Logger.log.warning("No session to read stored notes with: ${e.javaClass.name}")
        null
    }

    private fun rows(opened: Opened, snapshot: PendingNotesStore.Snapshot, headers: List<PendingNotesStore.EntryHeader>,
                     keys: Keys?): List<HeldTextRow> {
        val notebooks = HashMap<String, ItemManager?>()
        val names = HashMap<String, String>()
        val rows = ArrayList<HeldTextRow>()
        for (header in headers) {
            val entry = when (val read = opened.store.read(header.noteUid)) {
                is PendingNotesStore.Read.Present -> read.entry
                is PendingNotesStore.Read.Unreadable -> {
                    rows += HeldTextRow(read.file, header.noteUid, header.notebookUid, null, null, null, null, null, damaged = read.damaged)
                    continue
                }
                PendingNotesStore.Read.Missing -> continue
            }
            val items = keys?.let { notebooks.getOrPut(entry.notebookUid) { notebook(it, opened, entry.notebookUid, names) } }
            val text = items?.let { text(it, entry) }
            // As the notebook screens read it: a permit's names hold only for the version the snapshot saw.
            val confirmed = entry.noteUid in snapshot.discardConfirmed && entry.version == header.version
            rows += HeldTextRow("${entry.noteUid}.note", entry.noteUid, entry.notebookUid, names[entry.notebookUid], entry.version,
                entry.held?.reason, text?.first, text?.second,
                discardConfirmed = confirmed && !snapshot.permitUnreadable,
                mayStillSync = !opened.unserved && !confirmed && entry.state != PendingEntry.State.HELD,
                digest = PendingNotesStore.digestOf(entry.blob),
                permitUnchecked = confirmed && snapshot.permitUnreadable, unserved = opened.unserved)
        }
        for ((uid, notebookUid) in NotesOverlay.unreadableEntries(snapshot.unreadable, snapshot.headers)) {
            val files = snapshot.unreadable.filter { NotesOverlay.entryUid(it.file) == uid }
            val file = files.firstOrNull { it.file == "$uid.note" } ?: files.first()
            rows += HeldTextRow(file.file, uid, notebookUid, null, null, null, null, null, damaged = file.damaged)
        }
        for (file in NotesOverlay.unreadableOthers(snapshot.unreadable)) rows += HeldTextRow(file, null, null, null, null, null, null, null)
        return rows
    }

    /**
     * The notebook's keys: from the copy the store keeps, which outlives the cache, else from the cached notebook. Null
     * when neither opens with [keys], as for another user's store. The cached notebook counts only for the store's own
     * account: two people who share a notebook both have its keys, and only the copy tells whose text this is.
     */
    private fun notebook(keys: Keys, opened: Opened, uid: String, names: HashMap<String, String>?): ItemManager? {
        val stored = try {
            opened.store.notebook(uid)
        } catch (e: IOException) {
            Logger.log.warning("A stored notebook copy could not be read: ${e.javaClass.name}")
            null
        }
        val sources = listOf<() -> Collection?>({ stored?.let { keys.manager.cacheLoad(it) } },
            { if (opened.owner == null) null else synchronized(keys.cache) { keys.cache.collectionGet(keys.manager, uid).col } })
        for (source in sources) {
            try {
                val collection = source() ?: continue
                val items = keys.manager.getItemManager(collection)
                collection.meta.name?.let { names?.put(uid, it) }
                return items
            } catch (e: EtebaseException) {
                Logger.log.warning("A notebook with stored notes could not be opened: ${e.javaClass.name}")
            }
        }
        return null
    }

    private fun text(items: ItemManager, entry: PendingEntry): Pair<String, String>? = try {
        items.cacheLoad(entry.blob).let { NotesLoader.titleOf(it.metaRaw) to it.contentString }
    } catch (e: EtebaseException) {
        Logger.log.warning("A stored note could not be read: ${e.javaClass.name}")
        null
    }

    private fun current(context: Context, reader: ExactAccountIdentity) =
        ExactAccountRouting.validate(reader.account(), reader.creationId, App.accountType, AccountManager.get(context)) != null

    /** Discards the one text the screen showed. The store checks that it is still that one, under its lock. */
    @WorkerThread
    fun discard(context: Context, directory: String, uid: String, shown: Long?, digest: String?): PendingNotesStore.NoteDiscard =
        change(context.applicationContext, directory) { it.store.discard(uid, shown, digest, unserved = it.unserved) }

    /** Try again: held text of an account whose native Notes still sync waits for a run again, and one is asked for. */
    @WorkerThread
    fun release(context: Context, directory: String, uid: String): Boolean {
        val app = context.applicationContext
        return change(app, directory) { opened ->
            val owner = opened.owner
            owner != null && !opened.unserved && opened.store.release(uid).also { if (it) sync(app, owner) }
        }
    }

    private fun sync(app: Context, owner: ExactAccountIdentity) {
        NotesSyncCoordinator.request(app, owner.account(), owner.creationId, NotesSyncPolicy.Trigger.MANUAL)
    }

    /** The notebooks [reader] can add a note to, as the server lists them now. */
    @WorkerThread
    fun notebooks(context: Context, reader: ExactAccountIdentity): List<Notebook> = online(context.applicationContext, reader) { keys ->
        val found = LinkedHashMap<String, Notebook>()
        val pages = PagedListingGuard("notebooks", null, PagedListingGuard.MAX_COLLECTION_PAGES)
        var cursor: String? = null
        do {
            val page = keys.manager.list(arrayOf(Constants.ETEBASE_TYPE_NOTES), FetchOptions().stoken(cursor))
            for (book in page.data) {
                found.remove(book.uid)
                if (!NotePushPolicy.acceptsWrites(book.isDeleted, book.accessLevel == CollectionAccessLevel.ReadOnly)) continue
                val name = try {
                    book.meta.name.orEmpty()
                } catch (e: EtebaseException) {
                    Logger.log.warning("Skipping a notebook that could not be decoded: ${e.javaClass.name}")
                    continue
                }
                found[book.uid] = Notebook(book.uid, name, shared = book.accessLevel != CollectionAccessLevel.Admin)
            }
            cursor = page.stoken
            pages.pageApplied(cursor, page.isDone)
        } while (!page.isDone)
        val plan = HostedPlan.forId(reader.creationId).free.value
        found.values.filter { plan?.paused(it.uid) != true }.sortedBy { it.name.lowercase() }
    }

    /**
     * Adds the text of [row] to [target] as a new note and then removes it here. [sent] keeps each note made for this,
     * by text and notebook, while the screen lives: after a lost answer the same note is looked for before it is sent
     * again, so a second tap makes no second copy.
     */
    @WorkerThread
    fun move(context: Context, directory: String, row: HeldTextRow, reader: ExactAccountIdentity, target: Notebook,
             sent: MutableMap<String, ByteArray>): Moved {
        val app = context.applicationContext
        val uid = requireNotNull(row.noteUid)
        val outcome = online<Moved?>(app, reader) { keys ->
            val collection = keys.manager.fetch(target.uid)
            EtebasePushRemote.requireFetchedNotebook(target.uid, collection.uid, { collection.collectionType }, collection::verify)
            synchronized(keys.cache) { keys.cache.admitCollections(keys.manager, listOf(collection)) }
            if (!NotePushPolicy.acceptsWrites(collection.isDeleted, collection.accessLevel == CollectionAccessLevel.ReadOnly)) {
                return@online Moved.TARGET_GONE
            }
            val into = keys.manager.getItemManager(collection)
            val opened = open(app, directory, accounts(app))
            val entry = (opened.store.read(uid) as? PendingNotesStore.Read.Present)?.entry
            if (entry == null || entry.version != row.version || PendingNotesStore.digestOf(entry.blob) != row.digest) {
                return@online Moved.CHANGED
            }
            val key = "${row.digest}:${target.uid}"
            val before = sent[key]?.let { into.cacheLoad(it) }
            val note = before ?: copyOf(notebook(keys, opened, entry.notebookUid, null), entry, into)
            if (before == null || !landed(into, note)) {
                sent[key] = into.cacheSaveWithContent(note)
                if (!current(app, reader)) throw IOException("the account is gone")
                into.transaction(arrayOf(note))
            }
            null
        }
        if (outcome != null) return outcome
        // The text is on the server now. Only the text that was sent goes here; anything newer stays.
        val kept = try {
            change(app, directory) { opened ->
                val answer = opened.store.discard(uid, row.version, row.digest, unserved = opened.unserved)
                if (!opened.unserved && opened.owner != null) sync(app, opened.owner)
                answer is PendingNotesStore.NoteDiscard.Changed || answer is PendingNotesStore.NoteDiscard.MaySync
            }
        } catch (e: Exception) {
            Logger.log.warning("A moved note was not removed from this device: ${e.javaClass.name}")
            true
        }
        return if (kept) Moved.KEPT else Moved.DONE
    }

    private fun landed(into: ItemManager, note: Item): Boolean = try {
        into.fetch(note.uid).uid == note.uid
    } catch (_: NotFoundException) {
        false
    }

    /** A new note with [entry]'s text and metadata, byte for byte, checked before it is sent. */
    private fun copyOf(from: ItemManager?, entry: PendingEntry, into: ItemManager): Item {
        val source = (from ?: throw IOException("no notebook copy to read with")).cacheLoad(entry.blob)
        val content = source.content
        val meta = source.metaRaw?.takeIf { it.isNotEmpty() }
        val note = into.create(ItemMetadata(), content)
        if (meta != null) note.setMetaRaw(meta)
        if (!note.content.contentEquals(content) || (meta != null && !note.metaRaw.contentEquals(meta))) {
            throw IOException("a moved note did not read back as written")
        }
        return note
    }

    private fun <T> online(app: Context, reader: ExactAccountIdentity, block: (Keys) -> T): T {
        if (!current(app, reader)) throw IOException("the account is gone")
        val settings = AccountSettings(app, reader.account())
        return HttpClient.Builder(app, settings).setForeground(true).build().use { httpClient ->
            val manager = EtebaseLocalCache.getEtebase(app, httpClient.okHttpClient, settings).collectionManager
            if (!current(app, reader)) throw IOException("the account is gone")
            block(Keys(manager, EtebaseLocalCache.getInstance(app, reader.name)))
        }
    }
}
