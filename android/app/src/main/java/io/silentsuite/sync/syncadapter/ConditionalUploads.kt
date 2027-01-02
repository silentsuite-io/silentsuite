/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.system.Os
import android.system.OsConstants
import com.etebase.client.Item
import com.etebase.client.ItemManager
import com.etebase.client.exceptions.ConflictException
import com.etebase.client.exceptions.NotFoundException
import com.etebase.client.exceptions.ServerErrorException
import com.etebase.client.exceptions.TemporaryServerErrorException
import io.silentsuite.sync.CachedItem
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.resource.*
import io.silentsuite.sync.log.Logger
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.EOFException
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.UTFDataFormatException
import java.util.UUID

internal class PendingConflict : IOException("A newer revision needs reconciliation")

internal fun LocalResource<*>.providerRevision(): String? = when (this) {
    is LocalEvent -> eTag
    is LocalTask -> eTag
    is LocalContact -> eTag
    is LocalGroup -> eTag
    else -> throw PendingConflict()
}

private fun LocalResource<*>.key() = when (this) {
    is LocalEvent -> "event-${requireNotNull(id)}"
    is LocalTask -> "task-${requireNotNull(id)}"
    is LocalContact -> "contact-${requireNotNull(id)}"
    is LocalGroup -> "group-${requireNotNull(id)}"
    else -> throw PendingConflict()
}

/**
 * The SDK remembers the saved revision separately from the mutable item's etag. Never
 * overwrite that base with a newer download just because an upload lost its answer.
 * Only opaque revisions go on disk. The provider keeps the actual edit, so recovery
 * builds from the latest phone contents, never from a potentially obsolete payload.
 */
internal class ConditionalUploads(
    private val cache: EtebaseLocalCache,
    private val items: ItemManager,
    private val collection: String,
    private val generation: String?,
    private val owner: SyncRunGuard,
    private val lookup: (String) -> LocalResource<*>?,
) {
    private data class Base(val row: String, val provider: String?, val saved: String?)
    private data class Resolution(val copy: String?, val detached: Boolean)
    private data class Attempt(val base: Base, val revision: String, val deleted: Boolean, val claim: String?,
                               val resolution: Resolution? = null)
    private val claims = mutableMapOf<String, String>()
    fun remember(uid: String, claim: String?) {
        claims[uid] = requireNotNull(claim)
    }

    private val prepared = mutableMapOf<String, Base>()
    private fun file(uid: String) = cache.uploadAttempt(collection, uid, generation)

    private fun read(uid: String): Attempt? {
        val path = file(uid)
        if (!path.exists()) return null
        try {
            return DataInputStream(path.inputStream()).use {
                if (it.readUTF() != path.name) throw PendingConflict()
                val base = Base(it.readUTF(), it.readUTF().ifEmpty { null }, it.readUTF().ifEmpty { null })
                val revision = it.readUTF()
                val deleted = it.readBoolean()
                val claim = it.readUTF().ifEmpty { null }
                val resolution = if (it.readBoolean()) Resolution(it.readUTF().ifEmpty { null }, it.readBoolean()) else null
                if (it.read() != -1) throw PendingConflict()
                Attempt(base, revision, deleted, claim, resolution)
            }
        } catch (_: EOFException) {
            throw PendingConflict()
        } catch (_: UTFDataFormatException) {
            throw PendingConflict()
        }
    }

    private fun write(path: File, attempt: Attempt) = owner.write(cache) {
        val dir = requireNotNull(path.parentFile)
        if (!dir.mkdirs() && !dir.isDirectory) throw IOException("Cannot create upload directory")
        val tmp = File(dir, path.name + ".tmp")
        FileOutputStream(tmp).use { stream ->
            val out = DataOutputStream(stream)
            out.writeUTF(path.name)
            out.writeUTF(attempt.base.row)
            out.writeUTF(attempt.base.provider.orEmpty())
            out.writeUTF(attempt.base.saved.orEmpty())
            out.writeUTF(attempt.revision)
            out.writeBoolean(attempt.deleted)
            out.writeUTF(attempt.claim.orEmpty())
            out.writeBoolean(attempt.resolution != null)
            attempt.resolution?.let {
                out.writeUTF(it.copy.orEmpty())
                out.writeBoolean(it.detached)
            }
            stream.fd.sync()
        }
        Os.rename(tmp.path, path.path)
        val fd = Os.open(dir.path, OsConstants.O_RDONLY, 0)
        try { Os.fsync(fd) } finally { Os.close(fd) }
    }

    fun retire(uid: String) {
        Logger.log.info("Retiring confirmed upload")
        val path = file(uid)
        if (!path.delete() && path.exists()) throw IOException("Cannot retire confirmed upload")
    }

    // An unknown base must not abort construction of an entire chunk. Preflight
    // mismatches here, but still re-read the row at preparation and dispatch.
    fun waiting(row: LocalResource<*>, deleted: Boolean,
                recoverUnsent: (LocalResource<*>, String, String?, Boolean) -> Boolean): Boolean {
        val uid = row.fileName ?: return false
        if (uid in held) return true
        if (uid in prepared) return false
        val revision = row.providerRevision()
        val cached = synchronized(cache) { cache.itemEtag(items, collection, uid) }
        if (revision != null && cached == revision) return false
        if (cached == null && synchronized(cache) {
                cache.pendingCreateLoad(collection, uid) == null && uid !in cache.uploadAttempts(collection, generation)
            } && recoverUnsent(row, uid, revision, deleted)) {
            // A live row now has a reservation. A confirmed local deletion is already gone.
            return deleted
        }
        return try {
            if (revision == null && synchronized(cache) { cache.pendingCreateLoad(collection, uid) } == null)
                throw PendingConflict()
            load(uid)
            false
        } catch (_: PendingConflict) {
            defer(row)
            true
        }
    }

    /** Whether [recover] found a create on the server whose row was edited again before the answer was stored. */
    fun arrived(uid: String) = prepared[uid].let { it != null && it.provider == null && it.saved != null }

    private val missing = mutableSetOf<String>()
    val needsReplay get() = missing.isNotEmpty()

    fun finishReplay() {
        for (uid in missing) {
            owner.check()
            synchronized(cache) { cache.pendingCreateRemove(collection, uid) }
            retire(uid)
        }
    }

    /** Run before either engine selects its first batch, including rows already acknowledged. */
    fun recover(deleted: () -> List<LocalResource<*>>, confirmed: (Item) -> Unit) {
        val tombstones by lazy { deleted().associateBy { it.fileName } }
        for (uid in cache.uploadAttempts(collection, generation)) {
            SystemSyncPolicy.checkRun()
            try {
                val attempt = read(uid) ?: continue
                if (attempt.resolution != null) throw PendingConflict()
                val row = lookup(uid)
                if (row == null) {
                    // Nothing remains to acknowledge. Keep the attempt until a full listing
                    // restores even an unchanged item that predates the saved cursor.
                    missing += uid
                    continue
                } else if (row.key() == attempt.base.row) {
                    if (row.providerRevision() != attempt.revision) {
                        val current = load(uid) ?: continue
                        if (current.item.etag != attempt.revision) continue
                        if (attempt.deleted) {
                            if (tombstones[uid]?.key() != row.key()) throw PendingConflict()
                            confirmed(current.item)
                            row.deleteConfirmed()
                        } else {
                            // A later edit or deletion is a new intent. Leave the proof in
                            // place so the ordinary upload can use our accepted revision.
                            val claim = attempt.claim ?: continue
                            val snapshot = row.captureUpload(uid, claim) ?: continue
                            confirmed(current.item)
                            if (!snapshot.acknowledge(attempt.revision)) continue
                        }
                    }
                }
                synchronized(cache) { cache.pendingCreateRemove(collection, uid) }
                retire(uid)
            } catch (_: PendingConflict) {
                held += uid
            }
        }
    }

    // A pull can find a conflict without there ever having been an upload. Remember
    // the applied base even when a later incremental listing no longer contains it.
    fun defer(row: LocalResource<*>) {
        val uid = requireNotNull(row.fileName)
        held += uid
        val base = row.providerRevision() ?: return
        if (!file(uid).exists()) write(file(uid), Attempt(Base(row.key(), base, base), "", false, null))
    }

    /** Resolve only after a fresh read, never from a 409 or a list cursor alone. */
    fun resolve(
        uid: String,
        deleted: Boolean,
        validate: (Item, LocalResource<*>) -> Boolean,
        reserve: (String) -> Item,
        restore: (Item) -> Unit,
    ) {
        val attempt = read(uid) ?: return
        val base = attempt.base
        val remote = fetch(uid)
        if (remote.uid != uid || !remote.verify()) return
        val original = lookup(uid)
        val plan = attempt.resolution ?: run {
            // The first reply can be lost and another device can then edit the new
            // item. Only a durable reservation or our exact cached receipt proves
            // the identity of a create whose row has never had a provider revision.
            if (base.provider == null) {
                val known = synchronized(cache) {
                    cache.pendingCreateLoad(collection, uid)?.let { items.cacheLoad(it).uid == uid } == true ||
                        cache.itemEtag(items, collection, uid) == attempt.revision
                }
                if (!known || attempt.revision.isEmpty()) return
            }
            if (original == null || original.key() != base.row || original.providerRevision() != base.provider ||
                remote.etag == base.provider || remote.etag == base.saved ||
                (remote.etag == attempt.revision && !remote.isDeleted) || !validate(remote, original)) return
            val copy = if (deleted) null else reserve(UUID.randomUUID().toString()).uid
            Resolution(copy, false).also { write(file(uid), attempt.copy(resolution = it)) }
        }

        // If a process stops after the provider transaction, find the reserved copy
        // before restoring the original. Never detach a replacement a second time.
        if (!plan.detached) {
            val copy = plan.copy
            if (original != null) {
                if (original.key() != base.row || original.providerRevision() != base.provider ||
                    !validate(remote, original)) return
                if (deleted != (copy == null)) {
                    // The user undid or requested deletion before detachment. Replan
                    // against the same base on the next run.
                    write(file(uid), attempt.copy(resolution = null))
                    if (copy != null) synchronized(cache) { cache.pendingCreateRemove(collection, copy) }
                    return
                }
                SystemSyncPolicy.checkRun()
                if (copy == null) original.deleteConfirmed()
                else {
                    val bytes = synchronized(cache) { cache.pendingCreateLoad(collection, copy) } ?: return
                    val reserved = items.cacheLoad(bytes)
                    if (reserved.uid != copy || lookup(copy) != null) return
                    val logical = requireNotNull(reserved.meta.name)
                    when (original) {
                        is LocalEvent -> original.detachForRepair(uid, logical, requireLive = true) { copy }
                        is LocalTask -> original.detachForConflict(uid, logical, copy)
                        is LocalContact -> original.detachForRepair(uid, logical, copy)
                        is LocalGroup -> if (!original.detachForRepair(uid, remote.isDeleted, logical, copy)) return
                        else -> return
                    }
                }
                Logger.log.info("Detached pending conflict")
            }
            if (lookup(uid) != null || (copy != null && lookup(copy)?.key() != base.row)) return
            write(file(uid), attempt.copy(resolution = plan.copy(detached = true)))
        }
        SystemSyncPolicy.checkRun()
        val installed = lookup(uid)
        if (installed == null || installed.providerRevision() != remote.etag) restore(remote)
        val applied = lookup(uid)
        if (if (remote.isDeleted) applied != null else applied?.providerRevision() != remote.etag) return
        Logger.log.info("Restored conflict original")
        synchronized(cache) {
            cache.itemSet(items, collection, remote)
            cache.pendingCreateRemove(collection, uid)
        }
        retire(uid)
        held -= uid
    }

    // A missing item can produce a 500 as well as a 404. Keep the affected
    // row pending without stopping unrelated uploads or inferring deletion.
    private fun fetch(uid: String): Item = try {
        items.fetch(uid)
    } catch (e: Exception) {
        if (e is NotFoundException || e is ServerErrorException || e is TemporaryServerErrorException)
            throw PendingConflict()
        throw e
    } finally {
        owner.check()
    }

    /** Null is reserved for an existing pending create, never an unknown filename. */
    fun load(uid: String): CachedItem? {
        val row = lookup(uid) ?: throw PendingConflict()
        val key = row.key()
        val revision = row.providerRevision()
        val previous = read(uid)
        val cached = synchronized(cache) { cache.itemGet(items, collection, uid) }
        val ours = previous?.takeIf { it.base.row == key && it.base.provider == revision }
        val reservation = if (revision == null) synchronized(cache) { cache.pendingCreateLoad(collection, uid) } else null
        if (reservation != null && items.cacheLoad(reservation).uid != uid) throw PendingConflict()
        if (previous == null && reservation != null && cached == null) return null
        val current = if (previous == null && revision != null && cached != null && cached.item.etag == revision) cached else {
            val remote = try {
                fetch(uid)
            } catch (e: PendingConflict) {
                // A reserved create can retry with a null base. The transaction
                // tests absence even when the server could not answer the GET.
                if (reservation != null && cached == null && ours != null && ours.base.saved == null)
                    return null
                throw e
            }
            if (remote.uid != uid || !remote.verify()) throw PendingConflict()
            CachedItem(remote, remote.meta, if (remote.isDeleted) "" else remote.contentString)
        }
        val item = current.item
        if (item.uid != uid || (item.etag != revision && item.etag != ours?.base?.saved &&
                item.etag != ours?.revision)) throw PendingConflict()
        if (item.isDeleted && (ours?.deleted != true || ours.revision != item.etag)) throw PendingConflict()
        prepared[uid] = Base(key, revision, item.etag)
        return current
    }

    val held = mutableSetOf<String>()

    fun requireResolved() {
        if (held.isNotEmpty()) throw PendingConflict()
    }

    fun send(chunk: List<Item>) {
        for (item in chunk) {
            val uid = item.uid
            val row = lookup(uid) ?: throw PendingConflict()
            val base = prepared.remove(uid) ?: run {
                if (row.providerRevision() != null || synchronized(cache) { cache.pendingCreateLoad(collection, uid) == null })
                    throw PendingConflict()
                Base(row.key(), null, null)
            }
            if (row.key() != base.row || row.providerRevision() != base.provider) throw PendingConflict()
            write(file(uid), Attempt(base, item.etag, item.isDeleted, claims.remove(uid)))
        }
        Logger.log.info("Dispatching conditional uploads")
        SystemSyncPolicy.checkRun()
        owner.check()
        try {
            items.transaction(chunk.toTypedArray())
        } catch (_: ConflictException) {
            // The whole transaction rolled back. Retry each sibling once against its
            // original base. A second conflict must never acknowledge that row.
            if (chunk.size == 1) held += chunk.single().uid
            else for (item in chunk) {
                SystemSyncPolicy.checkRun()
                owner.check()
                try {
                    items.transaction(arrayOf(item))
                } catch (_: ConflictException) {
                    held += item.uid
                }
            }
        }
        // A held reply can outlive sign-out. Neither engine may acknowledge
        // the old upload against a replacement account with the same name.
        owner.check()
    }
}
