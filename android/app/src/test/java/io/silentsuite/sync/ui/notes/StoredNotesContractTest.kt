package io.silentsuite.sync.ui.notes

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** The recovery screen of one Notes store: what it may do to text that exists nowhere else. */
class StoredNotesContractTest {
    private val notes = File("src/main/java/io/silentsuite/sync/ui/notes")
    private fun code(name: String) = File(notes, name).readText().replace("\r\n", "\n")
        .replace(Regex("(?s)/\\*.*?\\*/"), "").replace(Regex("//[^\n]*"), "")
    private val stored = code("StoredNotes.kt")
    private val screen = code("StoredTextsFragment.kt")

    private fun body(text: String, start: String) = text.substringAfter(start, "").substringBefore("\n    }\n")

    @Test fun `a move removes the text here only after the server took the new note`() {
        val move = body(stored, "    fun move(")
        val upload = move.indexOf("into.transaction(arrayOf(note))")
        val refused = move.indexOf("if (outcome != null) return outcome")
        val discard = move.indexOf("opened.store.discard(uid, row.version, row.digest")
        assertTrue(move, upload in 0 until refused && refused < discard)
        assertEquals("one upload", 1, Regex("\\.transaction\\(").findAll(stored).count())
        // A note whose answer was lost is looked for before it is sent again.
        assertTrue(move.contains("if (before == null || !landed(into, note)) {"))
        val kept = move.indexOf("sent[key] = into.cacheSaveWithContent(note)")
        assertTrue("remembered before it is sent", kept in 0 until upload)
        // The text the screen showed is the text that is sent.
        assertTrue(move.contains("entry.version != row.version || PendingNotesStore.digestOf(entry.blob) != row.digest"))
    }

    @Test fun `text goes only to notebooks of the account whose keys opened it, after its key pin and its generation`() {
        val move = body(stored, "    fun move(")
        assertTrue(move.contains("online<Moved?>(app, reader)"))
        assertTrue(move.indexOf("admitCollections(") in 0 until move.indexOf("into.transaction("))
        assertTrue(move.indexOf("requireFetchedNotebook(") in 0 until move.indexOf("admitCollections("))
        assertTrue(move.contains("if (!current(app, reader)) throw"))
        assertTrue(body(stored, "    private fun <T> online(").contains("if (!current(app, reader)) throw"))
        assertTrue(screen.contains("row.canMove && reader != null"))
    }

    @Test fun `an account list that cannot be read never makes a store look ownerless`() {
        val accounts = body(stored, "    private fun accounts(")
        assertFalse(accounts.contains("catch"))
        assertFalse(accounts.contains("runCatching"))
        assertTrue(stored.contains("== NotesEditor.WEB)"))
        assertTrue("native Notes stay in place during a change", body(stored, "    private fun <T> change(")
            .contains("NativeNotesCustody.acquire("))
    }

    @Test fun `text whose account is gone opens only through the notebook copy its store kept`() {
        // Another account that shares the notebook has a cached copy with the same keys.
        assertTrue(body(stored, "    private fun notebook(").contains("{ if (opened.owner == null) null else synchronized(keys.cache)"))
        assertEquals(1, Regex("cache\\.collectionGet\\(").findAll(body(stored, "    private fun notebook(")).count())
    }

    @Test fun `the screen clears no store, reads and changes off the main thread, and never logs text`() {
        for (source in listOf(stored, screen)) {
            for (banned in listOf("clearAll", "discardStore", "discardOrphan", "discardNotebook", "unregister", "requestSync")) {
                assertFalse("no $banned", source.contains(banned))
            }
            for (line in source.lines().filter { it.contains("Logger.log") }) {
                assertFalse(line, Regex("\\.message|, e\\)|name\\}").containsMatchIn(line.replace("e.javaClass.name}", "")))
            }
        }
        val run = body(screen, "    private fun run(")
        assertTrue(run.contains("withContext(Dispatchers.IO) {\n                    attempt(failed) { action() }"))
        assertTrue(run.contains("if (mutableBusy.value == true) return"))
        assertFalse("no store in the fragment", screen.substringBefore("internal class StoredTextsViewModel").contains("StoredNotes."))
    }
}
