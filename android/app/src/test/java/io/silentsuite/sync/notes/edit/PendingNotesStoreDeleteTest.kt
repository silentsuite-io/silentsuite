package io.silentsuite.sync.notes.edit

import io.silentsuite.sync.notes.edit.PendingNotesStore.DeleteMayStand
import io.silentsuite.sync.notes.edit.PendingNotesStore.DeleteRefusal
import io.silentsuite.sync.notes.edit.PendingNotesStore.HoldOutcome
import io.silentsuite.sync.notes.edit.PendingNotesStore.NoteDelete
import io.silentsuite.sync.notes.edit.PendingNotesStore.Read
import io.silentsuite.sync.notes.edit.PendingNotesStore.SaveOutcome
import io.silentsuite.sync.notes.edit.PendingNotesStore.SendOutcome
import io.silentsuite.sync.notes.edit.PendingNotesStore.SendStart
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

/**
 * The user's delete of one note in the pending store ([PendingNotesStore.deleteNote]) and what every other store path
 * does with a pending delete: it is sent like an edit, never held (a hold drops it), never replaced by a save, and dropped
 * when a run finds the note changed elsewhere ([PendingNotesStore.dropDelete]).
 */
class PendingNotesStoreDeleteTest {
    @get:Rule val tmp = TemporaryFolder()

    private val dir by lazy { tmp.newFolder("store") }

    /** Makes the sync of the store's directory fail, as after a rename or unlink that may not last a power loss. */
    private var failDirectorySync: (File) -> Boolean = { false }
    private val store by lazy { open(dir) }

    private val atomicMove: (File, File) -> Unit = { from, to ->
        java.nio.file.Files.move(from.toPath(), to.toPath(),
            java.nio.file.StandardCopyOption.ATOMIC_MOVE, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
    }

    private fun open(d: File) = PendingNotesStore.open(d,
        syncDirectory = { if (failDirectorySync(it)) throw IOException("directory sync failed") }, rename = atomicMove)

    @After fun reset() {
        PendingNotesStore.beforeRemoveForTesting = null
        PendingNotesStore.beforeRenameForTesting = null
        PendingNotesStore.beforeReadForTesting = null
        PendingNotesStore.presenceForTesting = null
        PendingNotesDiscardPermits.onReadForTesting = null
        PendingNotesStore.resetForTesting()
    }

    private fun restarted(): PendingNotesStore {
        PendingNotesStore.resetForTesting()
        return open(dir)
    }

    private fun PendingNotesStore.entry(uid: String): PendingEntry = (read(uid) as Read.Present).entry

    private fun entry(uid: String) = store.entry(uid)

    private fun blob(text: String) = text.toByteArray()

    private fun saved(outcome: SaveOutcome) = (outcome as SaveOutcome.Saved).version

    private fun digest(e: PendingEntry) = PendingNotesStore.digestOf(e.blob)

    /**
     * The user's delete as the note screen sends it: [shown] is the entry it showed, or null for none, and [landed] the
     * revision of the landed record it read when it built the delete, or null for none.
     */
    private fun PendingNotesStore.delete(uid: String, shown: PendingEntry?, discard: Boolean = shown != null,
                                         revision: String = "del-$uid", notebookCopy: ByteArray? = null, landed: String? = null) =
        deleteNote(uid, "b1", shown?.version, shown?.let { digest(it) }, discard, revision, blob("deleted $uid"), notebookCopy,
            landedRevision = landed)

    private fun permitsOf(s: PendingNotesStore) = PendingNotesDiscardPermits(File(s.dir.parentFile!!, PendingNotesDiscardPermits.ROOT),
        {}, atomicMove, PendingNotesStore.nioPresence)

    private fun filesOf(d: File): Map<String, String> =
        d.listFiles().orEmpty().filter { it.isFile }.associate { it.name to PendingNotesStore.digestOf(it.readBytes()) }

    // ---- a note with no entry ----

    @Test fun `a delete of a note with no entry writes a pending delete that survives a restart and is sent like an edit`() {
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null, notebookCopy = blob("notebook")))
        val s = restarted()
        val e = s.entry("n1")
        assertEquals(PendingEntry.State.DELETE, e.state)
        assertEquals("del-n1", e.revision)
        assertFalse("the note is on the server", e.isCreate)
        assertArrayEquals(blob("deleted n1"), e.blob)
        assertArrayEquals("its notebook copy is kept, as a save keeps it", blob("notebook"), s.notebook("b1"))
        // Sent as any entry: its revision recorded before the upload, then dropped once the server took it.
        val sent = (s.startSend("n1") as PendingNotesStore.SendStart.Ready).entry
        assertEquals(listOf("del-n1"), sent.sent)
        assertEquals(SendOutcome.Done, s.completeSend("n1", sent.version, "del-n1", blob("server deleted")))
        assertEquals(Read.Missing, s.read("n1"))
    }

    @Test fun `a delete with no entry takes a landed upload of this editor as ours`() {
        val editor = store.editorOpened("n1")
        saved(store.saveLocal(editor, "n1", "b1", "r1", blob("mine"), isCreate = true))
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "s1", blob("landed")))
        assertNotNull(store.landed("n1"))
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null, landed = "s1"))
        val e = entry("n1")
        assertFalse("not a create once it landed", e.isCreate)
        assertTrue("the landed revision counts as ours on a 409: ${e.sent}", "s1" in e.sent)
    }

    @Test fun `an entry or upload is an editor's own only when that editor wrote it, its load showed it, or a step moved its text there`() {
        val showing = store.editorOpened("n1")
        val writing = store.editorOpened("n1")
        val v1 = saved(store.saveLocal(writing, "n1", "b1", "r1", blob("typed in the second editor"), isCreate = false))
        assertFalse("another editor's entry", store.owns(showing, v1))
        assertTrue(store.owns(writing, v1))
        // An editor whose load showed that entry showed its text.
        val loaded = store.editorOpened("n1", base = v1)
        assertTrue(store.owns(loaded, v1))
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "s1", blob("landed")))
        val landed = store.landed("n1")!!
        assertEquals(v1, landed.version)
        assertFalse("nor its upload", store.owns(showing, landed.version))
        assertTrue(store.owns(writing, landed.version))
        assertTrue(store.owns(loaded, landed.version))
    }

    @Test fun `a second editor's save that lands between the editor's read and the delete answers Changed, and nothing goes over it`() {
        // Two editors on n1, which has no entry and no landed record. The deleting one read no landed record and built its
        // delete on r1, the revision it showed.
        store.editorOpened("n1")
        val second = store.editorOpened("n1")
        // Before the delete takes the store lock, the second editor's save lands as r2.
        saved(store.saveLocal(second, "n1", "b1", "r1", blob("typed in the second editor"), isCreate = false))
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "r2", blob("r2 on the server")))
        assertEquals(Read.Missing, store.read("n1"))
        val outcome = store.deleteNote("n1", "b1", null, null, false, "r1", blob("deleted r1"), landedRevision = null)
        // Recorded, the delete would count r2 as ours and, on the 409, rebase over r2: a save the user never saw.
        assertEquals("r2 is newer than what the editor showed", NoteDelete.Changed(Read.Missing), outcome)
        assertEquals("no delete is written, so no run deletes r2", Read.Missing, store.read("n1"))
        assertEquals("r2", store.landed("n1")?.revision)
        // Asked again over r2, the delete is recorded on r2, the revision the editor shows now.
        assertEquals(NoteDelete.Recorded, store.deleteNote("n1", "b1", null, null, false, "r2", blob("deleted r2"),
            landedRevision = "r2"))
        assertEquals("r2", entry("n1").revision)
        assertTrue("r2" in entry("n1").sent)
    }

    @Test fun `a landed record the editor read that is gone when the delete takes the lock answers Changed`() {
        val editor = store.editorOpened("n1")
        saved(store.saveLocal(editor, "n1", "b1", "r1", blob("mine"), isCreate = false))
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "s1", blob("landed")))
        // The editor read s1 and built its delete on it; the record goes before the delete takes the lock.
        store.clearLanded("n1")
        assertEquals(NoteDelete.Changed(Read.Missing), store.delete("n1", shown = null, revision = "s1", landed = "s1"))
        assertEquals("nothing written", Read.Missing, store.read("n1"))
    }

    @Test fun `a delete built on a fetched revision newer than this device's landed upload goes ahead while that record is unchanged`() {
        // The editor saved, its upload landed as s1, and a later run fetched s3 from another device, which the clean editor
        // shows: the delete is built on s3, with the landed record s1 there.
        val editor = store.editorOpened("n1")
        saved(store.saveLocal(editor, "n1", "b1", "r1", blob("mine"), isCreate = false))
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "s1", blob("landed")))
        assertEquals("a record that landed after the delete was built", NoteDelete.Changed(Read.Missing),
            store.delete("n1", shown = null, revision = "s3", landed = null))
        assertEquals(Read.Missing, store.read("n1"))
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null, revision = "s3", landed = "s1"))
        assertEquals("the delete names what it was built on", "s3", entry("n1").revision)
        assertTrue("s1" in entry("n1").sent)
    }

    @Test fun `a landed record that does not decode or cannot be read when the delete takes the lock deletes nothing`() {
        store.editorOpened("n1")
        // Another note's save writes the store's counter, so no version is rebuilt from the files and the delete's own check
        // is what reads the record.
        saved(store.saveLocal("n9", "b1", "r9", blob("another note"), isCreate = false))
        File(dir, "n1.landed").writeBytes("not a landed record".toByteArray())
        assertEquals("a record that does not decode is not taken for none, nor for another upload", NoteDelete.LandedUnreadable,
            store.delete("n1", shown = null))
        assertEquals("nor for the one the screen read", NoteDelete.LandedUnreadable, store.delete("n1", shown = null, landed = "s1"))
        assertEquals(Read.Missing, store.read("n1"))
        assertArrayEquals("the record stays as it is", "not a landed record".toByteArray(), File(dir, "n1.landed").readBytes())
        // A delete whose screen showed an entry that is gone answers that the note changed, whatever record is there.
        assertEquals(NoteDelete.Changed(Read.Missing), store.deleteNote("n1", "b1", 1L, "digest", true, "r1", blob("deleted")))
        PendingNotesStore.beforeReadForTesting = { if (it.name == "n1.landed") throw IOException("could not read n1.landed") }
        assertThrows(IOException::class.java) { store.delete("n1", shown = null) }
        PendingNotesStore.beforeReadForTesting = null
        assertEquals("nothing written", Read.Missing, store.read("n1"))
    }

    @Test fun `the note screen's landed read tells a record that does not decode from none, and one it cannot read fails`() {
        val editor = store.editorOpened("n1")
        assertEquals("shown not to be there", PendingNotesStore.LandedRead.None, store.landedRead("n1"))
        saved(store.saveLocal(editor, "n1", "b1", "r1", blob("mine"), isCreate = true))
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "s1", blob("landed")))
        assertEquals("s1", (store.landedRead("n1") as PendingNotesStore.LandedRead.Found).record.revision)
        // A new note's first upload landed, and its record no longer decodes: never taken for none, which landed() answers.
        File(dir, "n1.landed").writeBytes("not a landed record".toByteArray())
        assertNull(store.landed("n1"))
        assertEquals(PendingNotesStore.LandedRead.Undecodable, store.landedRead("n1"))
        PendingNotesStore.beforeReadForTesting = { if (it.name == "n1.landed") throw IOException("could not read n1.landed") }
        assertThrows(IOException::class.java) { store.landedRead("n1") }
        PendingNotesStore.beforeReadForTesting = null
        File(dir, "n1.landed").delete()
        PendingNotesStore.presenceForTesting = { f -> if (f.name == "n1.landed") PendingNotesStore.Presence.UNKNOWN else null }
        assertThrows("a check that cannot tell is not none", IOException::class.java) { store.landedRead("n1") }
        PendingNotesStore.presenceForTesting = null
        assertEquals(PendingNotesStore.LandedRead.None, store.landedRead("n1"))
    }

    @Test fun `the confirmation's check for no landed record counts one that does not decode or cannot be checked as there`() {
        val editor = store.editorOpened("n1")
        assertTrue(store.landedAbsent("n1"))
        saved(store.saveLocal(editor, "n1", "b1", "r1", blob("mine"), isCreate = true))
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "s1", blob("landed")))
        assertFalse(store.landedAbsent("n1"))
        File(dir, "n1.landed").writeBytes("not a landed record".toByteArray())
        assertFalse("a record that does not decode is there", store.landedAbsent("n1"))
        File(dir, "n1.landed").delete()
        PendingNotesStore.presenceForTesting = { f -> if (f.name == "n1.landed") PendingNotesStore.Presence.UNKNOWN else null }
        assertFalse("a check that cannot tell counts as there, and throws nothing", store.landedAbsent("n1"))
        PendingNotesStore.presenceForTesting = null
        assertTrue(store.landedAbsent("n1"))
    }

    @Test fun `a delete that showed an entry finds none and writes nothing`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("mine"), isCreate = false))
        val shown = entry("n1")
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "s1", blob("landed")))
        assertEquals(NoteDelete.Changed(Read.Missing), store.delete("n1", shown))
        assertEquals(Read.Missing, store.read("n1"))
    }

    // ---- unsynced text ----

    @Test fun `a delete over unsynced text needs the version and digest shown and the separate discard`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("mine"), isCreate = false))
        store.recordFailure("n1", entry("n1").version, "TRANSIENT", now = 5)
        store.beginSend("n1")
        val shown = entry("n1")
        assertEquals("none shown", NoteDelete.Changed(Read.Present(shown)), store.delete("n1", shown = null, discard = true))
        assertEquals("another version", NoteDelete.Changed(Read.Present(shown)),
            store.deleteNote("n1", "b1", shown.version + 1, digest(shown), true, "d", blob("deleted")))
        assertEquals("other text", NoteDelete.Changed(Read.Present(shown)),
            store.deleteNote("n1", "b1", shown.version, PendingNotesStore.digestOf(blob("other")), true, "d", blob("deleted")))
        assertEquals("another notebook", NoteDelete.Changed(Read.Present(shown)),
            store.deleteNote("n1", "b2", shown.version, digest(shown), true, "d", blob("deleted")))
        assertEquals("without the discard", NoteDelete.NeedsDiscard(Read.Present(shown)), store.delete("n1", shown, discard = false))
        assertEquals("nothing was written by any of them", shown, entry("n1"))

        assertEquals(NoteDelete.Recorded, store.delete("n1", shown, discard = true))
        val e = entry("n1")
        assertEquals(PendingEntry.State.DELETE, e.state)
        assertTrue("a new version above the text's", e.version > shown.version)
        assertEquals("its sent list stays, so an upload of ours is still known as ours", shown.sent, e.sent)
        assertEquals(0, e.failureCount)
        assertArrayEquals(blob("deleted n1"), e.blob)
    }

    @Test fun `a note that never reached the server is removed and nothing is sent`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("typed offline"), isCreate = true))
        assertEquals(NoteDelete.Dropped, store.delete("n1", entry("n1")))
        assertEquals(Read.Missing, store.read("n1"))
        assertTrue("nothing waits", restarted().snapshot { false }.headers.isEmpty())
    }

    // ---- a second editor still open on a note the user removed ----

    /** What a save through [editor], built on the note it showed, answers, and what is there for [uid] after it. */
    private fun lateSave(editor: PendingNotesStore.EditorHandle, uid: String): List<Any> {
        // An editor that loaded the note from its entry is not making the note's first save, so isCreate is false.
        val late = store.saveLocal(editor, uid, "b1", "r-late", blob("typed in the other editor"), isCreate = false)
        return listOf(late, store.read(uid))
    }

    @Test fun `a never-synced note deleted while another editor is open on it stays deleted after that editor saves`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("typed offline"), isCreate = true))
        val other = store.editorOpened("n1", entry("n1").version)
        assertEquals(NoteDelete.Dropped, store.delete("n1", entry("n1")))
        assertEquals(Read.Missing, store.read("n1"))
        assertEquals("the save answers deleted, and the note the user deleted stays gone",
            listOf<Any>(SaveOutcome.Deleted, Read.Missing), lateSave(other, "n1"))
        val reopened = store.editorOpened("n1")
        assertTrue("an editor opened since saves as before",
            store.saveLocal(reopened, "n1", "b1", "r3", blob("new"), isCreate = true) is SaveOutcome.Saved)
    }

    @Test fun `an editor can ask what its save will answer once the note it was on was deleted`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("typed offline"), isCreate = true))
        val other = store.editorOpened("n1", entry("n1").version)
        assertNull(store.removalOf(other))
        assertEquals(NoteDelete.Dropped, store.delete("n1", entry("n1")))
        assertEquals(SaveOutcome.Deleted, store.removalOf(other))
    }

    @Test fun `a never-synced note whose removal may not last a power loss still answers its other editor's save as deleted`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("typed offline"), isCreate = true))
        val other = store.editorOpened("n1", entry("n1").version)
        val shown = entry("n1")
        var removing = false
        PendingNotesStore.beforeRemoveForTesting = { if (it.name == "n1.note") removing = true }
        failDirectorySync = { removing }
        // The store says the delete's own unlink went through, so the editor never reads after the failure to decide it.
        val thrown = assertThrows(DeleteMayStand::class.java) { store.delete("n1", shown) }
        assertTrue("in place until a power loss", thrown.inPlace)
        assertTrue(thrown.cause is PendingNotesStore.RemovalNotSynced)
        failDirectorySync = { false }
        PendingNotesStore.beforeRemoveForTesting = null
        assertEquals("removed, though the removal may not last a power loss", Read.Missing, store.read("n1"))
        assertEquals("the save answers deleted, and the note the user deleted stays gone",
            listOf<Any>(SaveOutcome.Deleted, Read.Missing), lateSave(other, "n1"))
    }

    @Test fun `a never-synced note whose removal may not last a power loss and then cannot be read still stops its other editor`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("typed offline"), isCreate = true))
        val other = store.editorOpened("n1", entry("n1").version)
        val shown = entry("n1")
        var removing = false
        var unlinked = false
        PendingNotesStore.beforeRemoveForTesting = { if (it.name == "n1.note") removing = true }
        // Only the removal's directory sync fails; from then on the note's file cannot be read either.
        failDirectorySync = { (removing && !unlinked).also { if (it) unlinked = true } }
        PendingNotesStore.beforeReadForTesting = { if (unlinked && it.name == "n1.note") throw IOException("read failed") }
        PendingNotesStore.presenceForTesting = { if (unlinked && it.name == "n1.note") PendingNotesStore.Presence.UNKNOWN else null }
        val thrown = assertThrows(DeleteMayStand::class.java) { store.delete("n1", shown) }
        assertTrue("the unlink went through, though nothing can read the note now", thrown.inPlace)
        assertTrue(thrown.cause is PendingNotesStore.RemovalNotSynced)
        assertTrue(unlinked)
        failDirectorySync = { false }
        PendingNotesStore.beforeRemoveForTesting = null
        // The other editor saves while the note still cannot be read: the delete's mark answers, not a read.
        assertTrue("the note cannot be read", store.read("n1") is Read.Unreadable)
        assertEquals("the unlink went through, so the save answers deleted and writes nothing", SaveOutcome.Deleted,
            store.saveLocal(other, "n1", "b1", "r-late", blob("typed in the other editor"), isCreate = false))
        PendingNotesStore.beforeReadForTesting = null
        PendingNotesStore.presenceForTesting = null
        assertEquals("and the note the user deleted stays gone", Read.Missing, store.read("n1"))
    }

    @Test fun `a delete whose write may not last a power loss still lets an open editor save as a new entry once it lands`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("mine"), isCreate = false))
        val editor = store.editorOpened("n1", entry("n1").version)
        val shown = entry("n1")
        var renamed = false
        var failed = false
        PendingNotesStore.beforeRenameForTesting = { if (it.name == "n1.note") renamed = true }
        failDirectorySync = { (renamed && !failed).also { if (it) failed = true } }
        val thrown = assertThrows(DeleteMayStand::class.java) { store.delete("n1", shown) }
        assertTrue(thrown.inPlace)
        assertTrue(thrown.cause is PendingNotesStore.WriteNotSynced)
        failDirectorySync = { false }
        PendingNotesStore.beforeRenameForTesting = null
        assertEquals("the delete is written, though it may not last a power loss", PendingEntry.State.DELETE, entry("n1").state)
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "del-n1", blob("server deleted")))
        // As after a delete that did not throw: the editor's save starts again from the copy it had, as a new entry.
        assertTrue(store.saveLocal(editor, "n1", "b1", "r2", blob("typed after"), isCreate = false) is SaveOutcome.Saved)
        assertEquals(PendingEntry.State.UPSERT, entry("n1").state)
    }

    @Test fun `a never-synced note whose removal fails before the unlink is kept, and its other editor still saves`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("typed offline"), isCreate = true))
        val other = store.editorOpened("n1", entry("n1").version)
        val shown = entry("n1")
        PendingNotesStore.beforeRemoveForTesting = { if (it.name == "n1.note") throw IOException("could not remove n1.note") }
        val thrown = assertThrows(IOException::class.java) { store.delete("n1", shown) }
        assertFalse("the caller is told nothing was deleted", thrown is DeleteMayStand)
        PendingNotesStore.beforeRemoveForTesting = null
        assertEquals("nothing was removed", shown, entry("n1"))
        assertTrue(lateSave(other, "n1").first() is SaveOutcome.Saved)
    }

    @Test fun `a delete of a note with no entry that fails before writing it leaves an open editor saving`() {
        val editor = store.editorOpened("n1")
        PendingNotesStore.beforeRenameForTesting = { if (it.name == "b1.notebook") throw IOException("rename failed") }
        val thrown = assertThrows(IOException::class.java) { store.delete("n1", shown = null, notebookCopy = blob("notebook")) }
        assertFalse("the caller is told nothing was deleted", thrown is DeleteMayStand)
        PendingNotesStore.beforeRenameForTesting = null
        assertEquals("no delete was written", Read.Missing, store.read("n1"))
        assertTrue(store.saveLocal(editor, "n1", "b1", "r2", blob("typed after"), isCreate = false) is SaveOutcome.Saved)
    }

    // ---- a discard the user confirmed stops the editors whose text it removed ----

    @Test fun `held text the user discards stays gone when an editor that owned it saves again`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("mine"), isCreate = false))
        val editor = store.editorOpened("n1", entry("n1").version)
        assertEquals(HoldOutcome.HELD, store.hold("n1", HeldReason.READ_ONLY, now = 5))
        val held = entry("n1")
        assertEquals(PendingNotesStore.NoteDiscard.Done, store.discard("n1", held.version, digest(held)))
        assertEquals("the save answers discarded, and the text the user discarded stays gone",
            listOf<Any>(SaveOutcome.Discarded, Read.Missing), lateSave(editor, "n1"))
        val reopened = store.editorOpened("n1")
        assertTrue("an editor opened since saves as before",
            store.saveLocal(reopened, "n1", "b1", "r3", blob("new"), isCreate = false) is SaveOutcome.Saved)
    }

    @Test fun `a discard stops only the editors whose text it was`() {
        val other = store.editorOpened("n1") // opened on the server copy, with no entry: its text is its own edit
        saved(store.saveLocal("n1", "b1", "r1", blob("mine"), isCreate = false))
        val owner = store.editorOpened("n1", entry("n1").version)
        assertEquals(HoldOutcome.HELD, store.hold("n1", HeldReason.READ_ONLY, now = 5))
        val held = entry("n1")
        assertEquals(PendingNotesStore.NoteDiscard.Done, store.discard("n1", held.version, digest(held)))
        assertEquals(SaveOutcome.Discarded, lateSave(owner, "n1").first())
        assertTrue("an editor whose text was not the discarded text saves as before",
            store.saveLocal(other, "n1", "b1", "r3", blob("its own edit"), isCreate = false) is SaveOutcome.Saved)
    }

    @Test fun `a discard of a file that cannot be read leaves an open editor saving its text`() {
        val editor = store.editorOpened("n1")
        saved(store.saveLocal(editor, "n1", "b1", "r1", blob("mine"), isCreate = false))
        val file = File(dir, "n1.note")
        file.writeBytes(file.readBytes().also { it[it.size - 1] = (it[it.size - 1] + 1).toByte() })
        assertTrue(store.read("n1") is Read.Unreadable)
        // The user discarded bytes nobody could read, not the editor's text, which its next save keeps.
        assertEquals(PendingNotesStore.NoteDiscard.Done, store.discard("n1", null))
        assertTrue(store.saveLocal(editor, "n1", "b1", "r2", blob("mine, typed on"), isCreate = false) is SaveOutcome.Saved)
        assertArrayEquals(blob("mine, typed on"), entry("n1").blob)
    }

    @Test fun `a discard whose removal may not last a power loss still stops the editor that owned the text`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("mine"), isCreate = false))
        val editor = store.editorOpened("n1", entry("n1").version)
        assertEquals(HoldOutcome.HELD, store.hold("n1", HeldReason.READ_ONLY, now = 5))
        val held = entry("n1")
        var removing = false
        PendingNotesStore.beforeRemoveForTesting = { if (it.name == "n1.note") removing = true }
        failDirectorySync = { removing }
        assertThrows(PendingNotesStore.RemovalNotSynced::class.java) { store.discard("n1", held.version, digest(held)) }
        failDirectorySync = { false }
        PendingNotesStore.beforeRemoveForTesting = null
        assertEquals(listOf<Any>(SaveOutcome.Discarded, Read.Missing), lateSave(editor, "n1"))
    }

    @Test fun `a notebook's unsynced text the user discards stays gone when editors still open on its notes save`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("one"), isCreate = false))
        saved(store.saveLocal("n2", "b1", "r1", blob("two"), isCreate = true))
        val first = store.editorOpened("n1", entry("n1").version)
        val second = store.editorOpened("n2", entry("n2").version)
        val shown = store.unsyncedInNotebook("b1")
        assertEquals(PendingNotesStore.NotebookDiscard.Done(2, 0), store.discardNotebook("b1", shown))
        assertEquals(listOf<Any>(SaveOutcome.Discarded, Read.Missing, SaveOutcome.Discarded, Read.Missing),
            lateSave(first, "n1") + lateSave(second, "n2"))
    }

    @Test fun `a create that may have reached the server gets a pending delete instead`() {
        // Sent once: the upload may have landed.
        saved(store.saveLocal("sent", "b1", "r1", blob("a"), isCreate = true))
        store.beginSend("sent")
        assertEquals(NoteDelete.Recorded, store.delete("sent", entry("sent")))
        assertEquals(PendingEntry.State.DELETE, entry("sent").state)
        // A landed record there, or one whose check fails, counts as there.
        saved(store.saveLocal("landed", "b1", "r1", blob("b"), isCreate = true))
        File(dir, "landed.landed").writeBytes(blob("not even a record"))
        assertEquals(NoteDelete.Recorded, store.delete("landed", entry("landed")))
        saved(store.saveLocal("unknown", "b1", "r1", blob("c"), isCreate = true))
        PendingNotesStore.presenceForTesting = { f ->
            if (f.name == "unknown.landed") PendingNotesStore.Presence.UNKNOWN else null
        }
        assertEquals(NoteDelete.Recorded, store.delete("unknown", entry("unknown")))
        assertEquals(PendingEntry.State.DELETE, entry("unknown").state)
    }

    @Test fun `an original a conflict copy has not finished replacing is not deleted by itself, and the copy's drop leaves neither`() {
        saved(store.saveLocal("orig", "b1", "r1", blob("mine"), isCreate = false))
        var failing = true
        PendingNotesStore.beforeRemoveForTesting = {
            if (failing && it.name == "orig.note") throw java.io.IOException("could not remove orig.note")
        }
        val copy = PendingEntry("copy1", "b1", PendingEntry.State.UPSERT, 0, "c1", true, blob = blob("mine"))
        assertThrows(java.io.IOException::class.java) { store.replaceWithNewNote("orig", entry("orig").version, "srv", copy) }
        // The original's text is the copy's now: it cannot be deleted by itself.
        val original = entry("orig")
        assertEquals(NoteDelete.Refused(DeleteRefusal.UNFINISHED_ORIGINAL), store.delete("orig", original))
        assertEquals(original, entry("orig"))
        // Once the original can go, the copy, a create that never reached the server, is dropped, and its original is not
        // left to be sent as an edit later: recovery finishes the replacement first, or the drop takes it along.
        failing = false
        assertEquals(NoteDelete.Dropped, store.delete("copy1", entry("copy1")))
        assertEquals(Read.Missing, store.read("copy1"))
        assertEquals(Read.Missing, store.read("orig"))
    }

    // ---- a delete that throws: which step did ----

    /** Fails the directory sync after the rename of [name], and nothing before it. */
    private fun failSyncAfterRenameOf(name: String) {
        var renamed = false
        PendingNotesStore.beforeRenameForTesting = { if (it.name == name) renamed = true }
        failDirectorySync = { renamed }
    }

    private fun syncWorks() {
        failDirectorySync = { false }
        PendingNotesStore.beforeRenameForTesting = null
        PendingNotesStore.beforeRemoveForTesting = null
    }

    @Test fun `a pending delete renamed into place before the directory sync failed says it is in place, though reads fail after it`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("mine"), isCreate = false))
        failSyncAfterRenameOf("n1.note")
        val thrown = assertThrows(DeleteMayStand::class.java) { store.delete("n1", entry("n1")) }
        assertTrue("in place until a power loss", thrown.inPlace)
        // What a caller reading the store now would see while reads fail: it cannot tell the delete from nothing.
        syncWorks()
        PendingNotesStore.beforeReadForTesting = { if (it.name == "n1.note") throw IOException("the read fails") }
        assertTrue(store.read("n1") is Read.Unreadable)
        PendingNotesStore.beforeReadForTesting = null
        assertEquals(PendingEntry.State.DELETE, entry("n1").state)
    }

    @Test fun `a first pending delete renamed into place before the directory sync failed says it is in place`() {
        failSyncAfterRenameOf("n1.note")
        val thrown = assertThrows(DeleteMayStand::class.java) { store.delete("n1", shown = null) }
        assertTrue(thrown.inPlace)
        syncWorks()
        assertEquals(PendingEntry.State.DELETE, entry("n1").state)
    }

    @Test fun `a first pending delete stopped before its rename says it may stand, and recovery commits it`() {
        PendingNotesStore.beforeRenameForTesting = { if (it.name == "n1.note") throw IOException("the rename fails") }
        val thrown = assertThrows(DeleteMayStand::class.java) { store.delete("n1", shown = null) }
        assertFalse("not in place yet", thrown.inPlace)
        syncWorks()
        assertEquals("the next operation's recovery commits the complete write", PendingEntry.State.DELETE, entry("n1").state)
    }

    @Test fun `a failure before the delete's own step, or of its write beside a committed entry, leaves the note and says nothing stands`() {
        // The counter's rename went through and its sync failed: no delete was written.
        failSyncAfterRenameOf("sequence")
        val counter = assertThrows(IOException::class.java) { store.delete("n1", shown = null) }
        assertFalse(counter is DeleteMayStand)
        syncWorks()
        assertEquals(Read.Missing, store.read("n1"))
        // The notebook copy, written before the delete: the same.
        failSyncAfterRenameOf("b1.notebook")
        val notebook = assertThrows(IOException::class.java) { store.delete("n2", shown = null, notebookCopy = blob("notebook")) }
        assertFalse(notebook is DeleteMayStand)
        syncWorks()
        assertEquals(Read.Missing, store.read("n2"))
        // A pending delete over an entry, whose write stopped before its rename: recovery removes that write unread.
        saved(store.saveLocal("n4", "b1", "r1", blob("mine"), isCreate = false))
        val shown = entry("n4")
        PendingNotesStore.beforeRenameForTesting = { if (it.name == "n4.note") throw IOException("the rename fails") }
        val beside = assertThrows(IOException::class.java) { store.delete("n4", shown) }
        assertFalse(beside is DeleteMayStand)
        syncWorks()
        assertEquals("the entry stays as it was", shown, entry("n4"))
    }

    @Test fun `a replaced original whose removal may not last a power loss leaves the copy, and the delete says nothing stands`() {
        saved(store.saveLocal("orig", "b1", "r1", blob("mine"), isCreate = false))
        // The replacement and the next recovery cannot remove the original; the delete's own removal of it unlinks it,
        // and the directory sync after that fails.
        var phase = 0
        var attempts = 0
        var removing = false
        PendingNotesStore.beforeRemoveForTesting = {
            if (it.name == "orig.note") {
                attempts++
                if (phase == 0 || attempts == 1) throw IOException("could not remove orig.note")
                removing = true
            }
        }
        failDirectorySync = { removing }
        val copy = PendingEntry("copy1", "b1", PendingEntry.State.UPSERT, 0, "c1", true, blob = blob("mine"))
        assertThrows(IOException::class.java) { store.replaceWithNewNote("orig", entry("orig").version, "srv", copy) }
        val shown = entry("copy1")
        // From here the next recovery's attempt fails, and the delete's own attempt unlinks the original.
        phase = 1
        attempts = 0
        val thrown = assertThrows(IOException::class.java) { store.delete("copy1", shown) }
        syncWorks()
        assertTrue("the original's removal threw: $thrown", thrown is PendingNotesStore.RemovalNotSynced)
        assertFalse("not the delete's own step", thrown is DeleteMayStand)
        assertEquals("the delete's own attempt was the second", 2, attempts)
        // The copy and its text stay; recovery clears its link now that the original is gone.
        val after = entry("copy1")
        assertEquals(PendingEntry.State.UPSERT, after.state)
        assertEquals(shown.version, after.version)
        assertArrayEquals(shown.blob, after.blob)
    }

    @Test fun `a first write whose file is shown not there says nothing stands`() {
        // The write fails before its file is made: the leftover check shows it absent.
        PendingNotesStore.beforeRenameForTesting = { if (it.name == "n1.note") {
            File(dir, "n1.note.new").delete()
            throw IOException("the rename fails")
        } }
        val thrown = assertThrows(IOException::class.java) { store.delete("n1", shown = null) }
        assertFalse(thrown is DeleteMayStand)
        syncWorks()
        assertEquals(Read.Missing, store.read("n1"))
        // A leftover check that fails, once the write has started, counts as there.
        PendingNotesStore.beforeRenameForTesting = { if (it.name == "n2.note") {
            File(dir, "n2.note.new").delete()
            PendingNotesStore.presenceForTesting = { f -> if (f.name == "n2.note.new") PendingNotesStore.Presence.UNKNOWN else null }
            throw IOException("the rename fails")
        } }
        val unknown = assertThrows(DeleteMayStand::class.java) { store.delete("n2", shown = null) }
        assertFalse(unknown.inPlace)
    }

    // ---- the sent list after a refused first send ----

    @Test fun `a send says whether its revision was sent before`() {
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        assertTrue("the first", (store.startSend("n1") as SendStart.Ready).firstSend)
        assertFalse("again", (store.startSend("n1") as SendStart.Ready).firstSend)
        val e = entry("n1")
        assertTrue(store.rebase("n1", e.version, onto = "r1", revision = "del-2", blob = blob("deleted onto r1")))
        assertTrue("a new revision", (store.startSend("n1") as SendStart.Ready).firstSend)
    }

    @Test fun `a refused first send takes its revision out of the sent list, which lasts a restart, and a hold then says it was never sent`() {
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        val sent = (store.startSend("n1") as SendStart.Ready).entry
        assertEquals(listOf("del-n1"), sent.sent)
        assertTrue(store.dropRefusedSend("n1", sent.version, "del-n1"))
        val s = restarted()
        assertEquals(emptyList<String>(), s.entry("n1").sent)
        assertEquals("the version does not move", sent.version, s.entry("n1").version)
        assertEquals(HoldOutcome.DELETE_DROPPED, s.hold("n1", HeldReason.READ_ONLY, now = 5))
    }

    @Test fun `a refused send changes nothing once the entry is not the snapshot that was sent`() {
        assertFalse("no entry", store.dropRefusedSend("none", 1, "r1"))
        assertEquals(Read.Missing, store.read("none"))
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        val sent = (store.startSend("n1") as SendStart.Ready).entry
        assertFalse("another version", store.dropRefusedSend("n1", sent.version + 1, "del-n1"))
        assertFalse("another revision", store.dropRefusedSend("n1", sent.version, "del-other"))
        assertEquals(sent, entry("n1"))
        // Nor one that is not the newest in the list: after a rebase, the list ends with the revision it was built on.
        val e = entry("n1")
        assertTrue(store.rebase("n1", e.version, onto = "s1", revision = "del-2", blob = blob("deleted onto s1")))
        assertFalse(store.dropRefusedSend("n1", entry("n1").version, "del-2"))
        assertEquals(listOf("del-n1", "s1"), entry("n1").sent)
    }

    @Test fun `an edit or a new note keeps a refused revision, so its later delete still goes to the server`() {
        // A refusal can answer a send whose first attempt landed (the HTTP client sends it again): only a pending delete,
        // whose drop says no more than a notice, takes its revision out.
        saved(store.saveLocal("n1", "b1", "r1", blob("typed offline"), isCreate = true))
        val created = (store.startSend("n1") as SendStart.Ready).entry
        assertFalse(store.dropRefusedSend("n1", created.version, "r1"))
        assertEquals(listOf("r1"), entry("n1").sent)
        saved(store.saveLocal("n2", "b1", "r2", blob("an edit"), isCreate = false))
        val edited = (store.startSend("n2") as SendStart.Ready).entry
        assertFalse(store.dropRefusedSend("n2", edited.version, "r2"))
        assertEquals(listOf("r2"), entry("n2").sent)
        assertEquals("the new note may be on the server", NoteDelete.Recorded, store.delete("n1", entry("n1")))
        assertEquals(PendingEntry.State.DELETE, entry("n1").state)
    }

    // ---- refusals ----

    @Test fun `held text and an entry that cannot be read are not deleted here`() {
        saved(store.saveLocal("held", "b1", "r1", blob("a"), isCreate = false))
        store.hold("held", HeldReason.REJECTED, now = 5)
        val held = entry("held")
        assertEquals(NoteDelete.Refused(DeleteRefusal.HELD), store.delete("held", held))
        assertEquals(held, entry("held"))
        File(dir, "bad.note").writeBytes(blob("not an entry"))
        val before = filesOf(dir)
        assertEquals(NoteDelete.Refused(DeleteRefusal.UNREADABLE), store.delete("bad", shown = null))
        assertEquals(before, filesOf(dir))
    }

    @Test fun `a delete is refused while a discard of the whole store is unfinished, and the permit stays`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("a"), isCreate = false))
        saved(store.saveLocal("n2", "b1", "r1", blob("b"), isCreate = false))
        val s = restarted()
        permitsOf(s).record(dir.name, UnsyncedNotes(1, 2, false, names = setOf("n1.note")))
        val n2 = s.entry("n2")
        assertEquals(NoteDelete.Refused(DeleteRefusal.DISCARD_UNFINISHED), s.delete("n2", n2))
        assertEquals(NoteDelete.Refused(DeleteRefusal.DISCARD_UNFINISHED), s.delete("other", shown = null))
        assertEquals(n2, s.entry("n2"))
        assertEquals("the permit still holds back what it names",
            PendingNotesStore.SendStart.Refused(PendingNotesStore.Refusal.DISCARD_CONFIRMED), s.startSend("n1"))
        // While a permit that may be there cannot be read, too.
        PendingNotesDiscardPermits.onReadForTesting = { if (it.name.endsWith(".permit")) throw java.io.IOException("the read fails") }
        val t = restarted()
        assertEquals(NoteDelete.Refused(DeleteRefusal.DISCARD_UNFINISHED), t.delete("other", shown = null))
        assertEquals(Read.Missing, t.read("other"))
    }

    @Test fun `a removal hold refuses a delete and nothing is written`() {
        val noBackup = tmp.newFolder("no_backup")
        val s = PendingNotesStore.forNoBackup(noBackup, "io.silentsuite", "alice@example.invalid", "gen-1", {}, atomicMove)
        saved(s.saveLocal("n1", "b1", "r1", blob("a"), isCreate = false))
        val hold = PendingNotesStore.RemovalHold()
        assertTrue(s.removalCheck(hold) is PendingNotesStore.RemovalCheck.Blocks)
        val before = filesOf(s.dir)
        assertEquals(NoteDelete.RemovalPending, s.delete("n1", s.entry("n1")))
        assertEquals(NoteDelete.RemovalPending, s.delete("n2", shown = null))
        assertEquals(before, filesOf(s.dir))
        hold.release()
        assertEquals(NoteDelete.Recorded, s.delete("n2", shown = null))
    }

    @Test fun `a pending delete already there is not written again`() {
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        val e = entry("n1")
        assertEquals(NoteDelete.AlreadyDeleted, store.delete("n1", shown = null, revision = "other"))
        assertEquals(e, entry("n1"))
    }

    // ---- what other store paths do with a pending delete ----

    @Test fun `a save over a pending delete writes nothing, by uid and through an editor`() {
        val editor = store.editorOpened("n1")
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        val e = entry("n1")
        assertEquals(SaveOutcome.Deleted, store.saveLocal("n1", "b1", "r2", blob("late"), isCreate = false))
        assertEquals(SaveOutcome.Deleted, store.saveLocal(editor, "n1", "b1", "r3", blob("later"), isCreate = false))
        assertEquals("the delete stays as it was", e, entry("n1"))
    }

    // ---- an editor that followed its text to a conflict copy, when a delete of that copy lands ----

    /** The copy's first send, from [follower]: its entry, recorded as sent. */
    private lateinit var copySent: PendingEntry

    /**
     * An editor whose save of "orig" a conflict moved to the copy "copy1" ([PendingNotesStore.replaceWithNewNote]), so it
     * pinned no item of the copy. The copy's first upload is out; with [landed] it has landed and left its landed record.
     */
    private fun follower(landed: Boolean): PendingNotesStore.EditorHandle {
        val editor = store.editorOpened("orig")
        saved(store.saveLocal(editor, "orig", "b1", "r1", blob("mine"), isCreate = false))
        val copy = PendingEntry("copy1", "b1", PendingEntry.State.UPSERT, 0, "c1", true, blob = blob("mine as copy"))
        assertTrue(store.replaceWithNewNote("orig", entry("orig").version, "srv", copy))
        assertEquals("copy1", editor.noteUid)
        copySent = store.beginSend("copy1")!!
        if (landed) {
            assertEquals(SendOutcome.Done, store.completeSend("copy1", copySent.version, "c1", copySent.blob))
            assertNotNull(store.landed("copy1"))
        }
        return editor
    }

    /** The pending delete of [uid] is sent and lands. */
    private fun deleteLands(uid: String) {
        val sent = store.beginSend(uid)!!
        assertEquals(PendingEntry.State.DELETE, sent.state)
        assertEquals(SendOutcome.Done, store.completeSend(uid, sent.version, sent.revision, blob("server deleted")))
    }

    @Test fun `a delete over a copy's landed record leaves the item with the editor that followed its text there, and none with one opened on the copy`() {
        val follower = follower(landed = true)
        val landed = store.landed("copy1")!!
        val window = store.editorOpened("copy1")
        assertEquals(NoteDelete.Recorded, store.delete("copy1", shown = null, landed = landed.revision))
        assertArrayEquals(landed.blob, store.replacedItem(follower, "copy1")?.blob)
        assertTrue("the follower's own text", store.owns(follower, store.replacedItem(follower, "copy1")!!.version))
        assertNull("an editor opened on the copy has its pin", store.replacedItem(window, "copy1"))
        assertNull("only for the note the handle is on", store.replacedItem(follower, "orig"))
        store.editorClosed(window)
        deleteLands("copy1")
        assertEquals(Read.Missing, store.read("copy1"))
        assertNull("no landed record of a deleted item", store.landed("copy1"))
        assertArrayEquals("kept once the delete landed", landed.blob, store.replacedItem(follower, "copy1")?.blob)
        assertTrue(store.owns(follower, store.replacedItem(follower, "copy1")!!.version))
        // The follower's save then goes as from a pin: a new entry, whose push meets the deleted copy.
        assertTrue(store.saveLocal(follower, "copy1", "b1", "r2", blob("typed after"), isCreate = false) is SaveOutcome.Saved)
        assertEquals(PendingEntry.State.UPSERT, entry("copy1").state)
        store.editorClosed(follower)
        assertNull("gone once the editor closed", store.replacedItem(follower, "copy1"))
    }

    @Test fun `a delete over a copy's entry, while its first upload is out, leaves the entry's item with the follower`() {
        val follower = follower(landed = false)
        val e = entry("copy1")
        assertEquals(NoteDelete.Recorded, store.delete("copy1", e))
        assertArrayEquals(e.blob, store.replacedItem(follower, "copy1")?.blob)
        assertTrue("the follower's own text", store.owns(follower, store.replacedItem(follower, "copy1")!!.version))
        // The copy's upload lands under the delete: no landed record, and the delete stays to be sent.
        assertTrue(store.completeSend("copy1", copySent.version, "c1", copySent.blob) is SendOutcome.NewerLocalChange)
        assertNull(store.landed("copy1"))
        deleteLands("copy1")
        assertEquals(Read.Missing, store.read("copy1"))
        assertArrayEquals(e.blob, store.replacedItem(follower, "copy1")?.blob)
        assertTrue(store.owns(follower, store.replacedItem(follower, "copy1")!!.version))
    }

    @Test fun `a delete over a copy whose upload landed with its answer lost leaves the entry's item with the follower`() {
        // The upload landed and its answer never came: the entry stays, and no landed record was written.
        val follower = follower(landed = false)
        assertNull(store.landed("copy1"))
        val e = entry("copy1")
        assertEquals(NoteDelete.Recorded, store.delete("copy1", e))
        deleteLands("copy1")
        assertEquals(Read.Missing, store.read("copy1"))
        assertArrayEquals(e.blob, store.replacedItem(follower, "copy1")?.blob)
        assertTrue("the follower's own text", store.owns(follower, store.replacedItem(follower, "copy1")!!.version))
    }

    @Test fun `a move of a copy from another window leaves the item it replaced with the follower`() {
        val follower = follower(landed = true)
        val landed = store.landed("copy1")!!
        val moved = PendingEntry("m1", "b2", PendingEntry.State.UPSERT, 0, "m1-r", true, blob = blob("mine as copy"))
        assertEquals(PendingNotesStore.NoteMove.Moved("m1"), store.moveNote("copy1", "b1", null, null, "del-copy1",
            blob("deleted copy1"), moved, landedRevision = landed.revision))
        assertArrayEquals(landed.blob, store.replacedItem(follower, "copy1")?.blob)
        assertTrue("the follower's own text", store.owns(follower, store.replacedItem(follower, "copy1")!!.version))
        assertNull("not for the move's copy", store.replacedItem(follower, "m1"))
    }

    @Test fun `a delete over another window's save of the copy leaves that save with the follower, as text it does not own`() {
        val follower = follower(landed = true)
        val window = store.editorOpened("copy1")
        val v = saved(store.saveLocal(window, "copy1", "b1", "w1", blob("the window's text"), isCreate = false))
        assertEquals(NoteDelete.Recorded, store.delete("copy1", entry("copy1")))
        store.editorClosed(window)
        val kept = store.replacedItem(follower, "copy1")!!
        assertArrayEquals(blob("the window's text"), kept.blob)
        assertEquals("the version of the window's entry", v, kept.version)
        assertFalse("another window's save", store.owns(follower, kept.version))
        deleteLands("copy1")
        assertEquals(Read.Missing, store.read("copy1"))
        assertFalse("still once the delete landed", store.owns(follower, store.replacedItem(follower, "copy1")!!.version))
        // A save still builds on it: what it sends is the follower's own text.
        assertTrue(store.saveLocal(follower, "copy1", "b1", "r2", blob("typed after"), isCreate = false) is SaveOutcome.Saved)
    }

    @Test fun `a delete over another window's landed save of the copy leaves that save with the follower, as text it does not own`() {
        val follower = follower(landed = true)
        val window = store.editorOpened("copy1")
        saved(store.saveLocal(window, "copy1", "b1", "w1", blob("the window's text"), isCreate = false))
        val sent = store.beginSend("copy1")!!
        assertEquals(SendOutcome.Done, store.completeSend("copy1", sent.version, "w1-landed", sent.blob))
        val landed = store.landed("copy1")!!
        assertTrue("the window's upload", store.owns(window, landed.version))
        assertFalse(store.owns(follower, landed.version))
        assertEquals(NoteDelete.Recorded, store.delete("copy1", shown = null, landed = landed.revision))
        store.editorClosed(window)
        val kept = store.replacedItem(follower, "copy1")!!
        assertArrayEquals(blob("the window's text"), kept.blob)
        assertEquals("the version of the window's landed upload", landed.version, kept.version)
        assertFalse("another window's save", store.owns(follower, kept.version))
        deleteLands("copy1")
        assertNull(store.landed("copy1"))
        assertFalse("still once the delete landed", store.owns(follower, store.replacedItem(follower, "copy1")!!.version))
        assertTrue(store.saveLocal(follower, "copy1", "b1", "r2", blob("typed after"), isCreate = false) is SaveOutcome.Saved)
    }

    @Test fun `a delete of the copy whose write fails leaves its landed record, and the item kept is the follower's own`() {
        val follower = follower(landed = true)
        val landed = store.landed("copy1")!!
        val window = store.editorOpened("copy1")
        PendingNotesStore.beforeRenameForTesting = { if (it.name == "copy1.note") throw IOException("the rename fails") }
        assertThrows(IOException::class.java) { store.delete("copy1", shown = null, landed = landed.revision) }
        PendingNotesStore.beforeRenameForTesting = null
        assertEquals("the landed record is as it was", landed, store.landed("copy1"))
        // The record is still there, and a save or a delete takes it first; the item kept is that record, the follower's.
        val kept = store.replacedItem(follower, "copy1")!!
        assertArrayEquals(landed.blob, kept.blob)
        assertTrue("the follower's own text", store.owns(follower, kept.version))
        store.editorClosed(window)
    }

    @Test fun `the item goes when the follower's text moves on to a note of its own`() {
        val follower = follower(landed = true)
        assertEquals(NoteDelete.Recorded, store.delete("copy1", shown = null, landed = store.landed("copy1")!!.revision))
        deleteLands("copy1")
        val typed = saved(store.saveLocal(follower, "copy1", "b1", "r2", blob("typed after"), isCreate = false))
        // The push meets the deleted copy and gives the text a note of its own; the follower follows it there.
        val note = PendingEntry("copy2", "b1", PendingEntry.State.UPSERT, 0, "c2", true, blob = blob("typed after"))
        assertTrue(store.replaceWithNewNote("copy1", typed, "del-copy1", note))
        assertEquals("copy2", follower.noteUid)
        assertNull(store.replacedItem(follower, "copy1"))
        assertNull(store.replacedItem(follower, "copy2"))
    }

    @Test fun `a landed delete whose entry cannot be read leaves no landed record`() {
        val editor = store.editorOpened("n1")
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        val sent = store.beginSend("n1")!!
        File(dir, "n1.note").writeBytes(byteArrayOf(0))
        assertEquals(SendOutcome.Unreadable,
            store.completeSend("n1", sent.version, "del-n1", blob("server deleted"), sentDelete = true))
        assertNull("what landed is a deleted item", store.landed("n1"))
        assertArrayEquals("the entry is kept as it is", byteArrayOf(0), File(dir, "n1.note").readBytes())
        store.editorClosed(editor)
    }

    @Test fun `a landed delete whose entry is gone leaves no landed record`() {
        val editor = store.editorOpened("n1")
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        val sent = store.beginSend("n1")!!
        assertTrue(File(dir, "n1.note").delete())
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "del-n1", blob("server deleted"), sentDelete = true))
        assertNull("what landed is a deleted item", store.landed("n1"))
        store.editorClosed(editor)
    }

    @Test fun `a delete that lands while an editor is open leaves no landed record to save onto`() {
        val editor = store.editorOpened("n1")
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        val sent = store.beginSend("n1")!!
        assertEquals(SendOutcome.Done, store.completeSend("n1", sent.version, "del-n1", blob("server deleted")))
        assertEquals(null, store.landed("n1"))
        // A save from that editor starts again from the copy it had, as a new entry, and its push meets the deleted copy.
        assertTrue(store.saveLocal(editor, "n1", "b1", "r2", blob("typed after"), isCreate = false) is SaveOutcome.Saved)
        assertEquals(PendingEntry.State.UPSERT, entry("n1").state)
    }

    @Test fun `a pending delete is never held - a hold drops it, with the version check`() {
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        val v = entry("n1").version
        assertEquals("another version", HoldOutcome.NOT_APPLIED, store.hold("n1", HeldReason.REJECTED, now = 5, sentVersion = v + 1))
        assertEquals(PendingEntry.State.DELETE, entry("n1").state)
        assertEquals(HoldOutcome.DELETE_DROPPED, store.hold("n1", HeldReason.REJECTED, now = 5, sentVersion = v))
        assertEquals(Read.Missing, store.read("n1"))
        // A reason about the notebook drops whatever version is there.
        assertEquals(NoteDelete.Recorded, store.delete("n2", shown = null))
        assertEquals(HoldOutcome.DELETE_DROPPED, store.hold("n2", HeldReason.READ_ONLY, now = 5))
        assertEquals(Read.Missing, store.read("n2"))
    }

    @Test fun `a hold that drops a pending delete sent before says so, also when its removal may not last a power loss`() {
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        assertTrue(store.startSend("n1") is SendStart.Ready)
        assertEquals(HoldOutcome.SENT_DELETE_DROPPED, store.hold("n1", HeldReason.READ_ONLY, now = 5))
        assertEquals(Read.Missing, store.read("n1"))
        assertEquals(NoteDelete.Recorded, store.delete("n2", shown = null))
        assertTrue(store.startSend("n2") is SendStart.Ready)
        var removing = false
        PendingNotesStore.beforeRemoveForTesting = { if (it.name == "n2.note") removing = true }
        failDirectorySync = { removing }
        val unsynced = assertThrows(PendingNotesStore.RemovalNotSynced::class.java) { store.hold("n2", HeldReason.READ_ONLY, now = 5) }
        syncWorks()
        assertTrue("the exception says the delete was sent", unsynced.deleteSent)
        assertEquals(Read.Missing, store.read("n2"))
    }

    @Test fun `a hold that drops a pending delete never sent says so, though an earlier edit of the note was sent`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("mine"), isCreate = false))
        store.beginSend("n1")
        assertEquals(NoteDelete.Recorded, store.delete("n1", entry("n1")))
        val e = entry("n1")
        assertFalse("the edit's revision is in the sent list, the delete's is not: ${e.sent}", e.revision in e.sent)
        assertEquals(HoldOutcome.DELETE_DROPPED, store.hold("n1", HeldReason.READ_ONLY, now = 5))
        assertEquals(NoteDelete.Recorded, store.delete("n2", shown = null))
        var removing = false
        PendingNotesStore.beforeRemoveForTesting = { if (it.name == "n2.note") removing = true }
        failDirectorySync = { removing }
        val unsynced = assertThrows(PendingNotesStore.RemovalNotSynced::class.java) { store.hold("n2", HeldReason.READ_ONLY, now = 5) }
        syncWorks()
        assertFalse(unsynced.deleteSent)
    }

    @Test fun `dropDelete removes only the pending delete at the version sent`() {
        saved(store.saveLocal("edit", "b1", "r1", blob("a"), isCreate = false))
        assertFalse("an edit is never dropped this way", store.dropDelete("edit", entry("edit").version))
        assertEquals(NoteDelete.Recorded, store.delete("n1", shown = null))
        val v = entry("n1").version
        assertFalse(store.dropDelete("n1", v + 1))
        assertEquals(PendingEntry.State.DELETE, entry("n1").state)
        assertTrue(store.dropDelete("n1", v))
        assertEquals(Read.Missing, store.read("n1"))
        assertFalse("nothing left to drop", store.dropDelete("n1", v))
    }

    @Test fun `a rebase of a pending delete onto an upload of ours keeps it a delete with that base`() {
        saved(store.saveLocal("n1", "b1", "r1", blob("a"), isCreate = false))
        store.beginSend("n1")
        assertEquals(NoteDelete.Recorded, store.delete("n1", entry("n1")))
        val e = entry("n1")
        assertTrue(store.rebase("n1", e.version, onto = "r1", revision = "del-2", blob = blob("deleted onto r1")))
        val rebased = entry("n1")
        assertEquals(PendingEntry.State.DELETE, rebased.state)
        assertTrue(rebased.version > e.version)
        assertEquals("r1", rebased.sent.last())
        assertEquals("del-2", rebased.revision)
    }

    @Test fun `a pending delete is written and read back in its own state code`() {
        val e = PendingEntry("n1", "b1", PendingEntry.State.DELETE, 7, "d1", false, sent = listOf("s1"), blob = blob("deleted"))
        val bytes = PendingCodec.encodeEntry(e)
        assertEquals(PendingCodec.Decoded.Ok(e), PendingCodec.decodeEntry(bytes))
        val header = PendingCodec.decodeEntryHeader(bytes.copyOf(PendingCodec.entryHeaderEnd(bytes)!!))
        assertEquals(PendingCodec.Decoded.Ok(PendingNotesStore.EntryHeader.of(e)), header)
        // Code 4, after the header's two uids, as entry files hold it; code 2 stays unread.
        val stateAt = PendingCodec.ENTRY_PREFIX + 2 + "n1".length + 2 + "b1".length
        assertEquals(4, bytes[stateAt].toInt())
    }
}
