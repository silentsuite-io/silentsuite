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
import java.io.File
import java.io.FileOutputStream
import java.io.IOException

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
    private val lookup: (String) -> LocalResource<*>?,
) {
    private data class Base(val row: String, val provider: String?, val saved: String?)
    private data class Attempt(val base: Base, val revision: String, val deleted: Boolean, val claim: String?)
    private val claims = mutableMapOf<String, String>()
    fun remember(uid: String, claim: String?) {
        claims[uid] = requireNotNull(claim)
    }

    private val prepared = mutableMapOf<String, Base>()
    private fun file(uid: String) = cache.uploadAttempt(collection, uid, generation)

    private fun read(uid: String): Attempt? {
        val path = file(uid)
        if (!path.exists()) return null
        return DataInputStream(path.inputStream()).use {
            val base = Base(it.readUTF(), it.readUTF().ifEmpty { null }, it.readUTF().ifEmpty { null })
            val revision = it.readUTF()
            val deleted = it.readBoolean()
            // Older attempts have no proof for local acknowledgement.
            val attempt = Attempt(base, revision, deleted, if (it.available() > 0) it.readUTF().ifEmpty { null } else null)
            if (it.read() != -1) throw PendingConflict()
            attempt
        }
    }

    private fun write(path: File, attempt: Attempt) {
        val dir = requireNotNull(path.parentFile)
        if (!dir.mkdirs() && !dir.isDirectory) throw IOException("Cannot create upload directory")
        val tmp = File(dir, path.name + ".tmp")
        FileOutputStream(tmp).use { stream ->
            val out = DataOutputStream(stream)
            out.writeUTF(attempt.base.row)
            out.writeUTF(attempt.base.provider.orEmpty())
            out.writeUTF(attempt.base.saved.orEmpty())
            out.writeUTF(attempt.revision)
            out.writeBoolean(attempt.deleted)
            out.writeUTF(attempt.claim.orEmpty())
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
    fun waiting(row: LocalResource<*>): Boolean {
        val uid = row.fileName ?: return false
        if (uid in held) return true
        if (uid in prepared) return false
        val revision = row.providerRevision()
        if (revision != null && synchronized(cache) { cache.itemEtag(items, collection, uid) } == revision)
            return false
        return try {
            if (revision == null && synchronized(cache) { cache.pendingCreateLoad(collection, uid) } == null)
                throw PendingConflict()
            load(uid)
            false
        } catch (_: PendingConflict) {
            held += uid
            true
        }
    }

    /** Run before either engine selects its first batch, including rows already acknowledged. */
    fun recover(deleted: () -> List<LocalResource<*>>, confirmed: (Item) -> Unit) {
        val tombstones by lazy { deleted().associateBy { it.fileName } }
        for (uid in cache.uploadAttempts(collection, generation)) {
            SystemSyncPolicy.checkRun()
            try {
                val attempt = read(uid) ?: continue
                val row = lookup(uid)
                if (row == null) {
                    // The process may have stopped between deleting the tombstone and
                    // retiring the attempt. A missing row alone proves nothing.
                    val remote = items.fetch(uid)
                    if (!attempt.deleted || !remote.isDeleted || remote.uid != uid ||
                        !remote.verify() || remote.etag != attempt.revision) throw PendingConflict()
                    confirmed(remote)
                } else {
                    if (row.key() != attempt.base.row) throw PendingConflict()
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
                items.fetch(uid)
            } catch (e: Exception) {
                // Some servers return 500 for an unknown item. Only a reserved, never
                // acknowledged create can retry with a null base. The transaction itself
                // tests absence, so even an unrelated server error cannot allow overwrite.
                if (reservation != null && cached == null && ours != null && ours.base.saved == null &&
                    (e is NotFoundException || e is ServerErrorException || e is TemporaryServerErrorException))
                    return null
                if (e is NotFoundException) throw PendingConflict()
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
        try {
            items.transaction(chunk.toTypedArray())
        } catch (_: ConflictException) {
            // The whole transaction rolled back. Retry each sibling once against its
            // original base. A second conflict must never acknowledge that row.
            if (chunk.size == 1) held += chunk.single().uid
            else for (item in chunk) {
                SystemSyncPolicy.checkRun()
                try {
                    items.transaction(arrayOf(item))
                } catch (_: ConflictException) {
                    held += item.uid
                }
            }
        }
    }
}
