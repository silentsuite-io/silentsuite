package io.silentsuite.sync.ui.notes

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * The note editor's source rules that its behavior tests cannot see. These read source text, so code can reach the same
 * thing another way and pass; they pin what the editor does today, and review covers the rest.
 */
class NoteEditorContractTest {
    private fun read(path: String) = File(path).readText().replace("\r\n", "\n")
    private fun code(text: String) = text.replace(Regex("(?s)/\\*.*?\\*/"), "").replace(Regex("//[^\n]*"), "")

    private val model = read("src/main/java/io/silentsuite/sync/ui/notes/NoteEditorViewModel.kt")
    private val modelCode = code(model)
    private val screen = read("src/main/java/io/silentsuite/sync/ui/notes/NoteViewFragment.kt")
    private val editing = read("src/main/java/io/silentsuite/sync/ui/notes/NoteEditing.kt")

    /** The body of the private function [name] in the ViewModel. */
    private fun function(name: String): String = model.substringAfter("    private fun $name(").substringBefore("\n    }\n")

    @Test fun `every store call of the editor runs on the IO dispatcher`() {
        // The functions that call the store, and the only places they are called from.
        val storeCalls = listOf("store.read(", "store.landed(", "store.landedRead(", "store.landedAbsent(", "store.notebook(",
            "store.saveLocal(", "store.editorOpened(", "store.editorClosed(", "store.observe(", "store.removalOf(",
            "store.replacedItem(", "PendingNotesStore.forIdentity(")
        for (call in storeCalls) assertTrue("$call is made", modelCode.contains(call))
        val ioEntries = mapOf(
            "openNote(uid)" to 2,
            "if (uid == null) openNewNote() else openNote(uid)" to 1,
            "saveOnIo(draft) to session.handle?.noteUid" to 1,
            "closeHandle(store, handle)" to 2,
        )
        for ((call, times) in ioEntries) {
            assertEquals("$call on IO", times, modelCode.split("withContext(Dispatchers.IO) { $call }").size - 1)
        }
        assertEquals("openNote is called only there", 3, Regex("\\bopenNote\\(uid\\)").findAll(modelCode).count())
        assertEquals("saveOnIo is called only there", 1, Regex("\\bsaveOnIo\\(draft\\)").findAll(modelCode).count())
        assertEquals("closeHandle is called only there", 2, Regex("\\bcloseHandle\\(store, handle\\)").findAll(modelCode).count())
        // The status line's read, and the sync request, each inside a block on the IO dispatcher.
        val status = model.substringAfter("    private suspend fun refreshStatusStep() {").substringBefore("\n    }\n")
        assertTrue(status.indexOf("withContext(Dispatchers.IO) {") in 0 until status.indexOf("store.observe(handle.noteUid)"))
        val request = function("requestSync")
        assertTrue(request.indexOf("withContext(Dispatchers.IO) {") in 0 until request.indexOf("NotesSyncCoordinator.request("))
        // The helpers that call the store are reached only from those functions.
        assertEquals(1, Regex("\\bpin\\(store, uid, note\\)").findAll(modelCode).count())
        assertTrue(function("openNote").contains("pin(store, uid, note)"))
        assertEquals(1, Regex("\\battempt\\(draft\\)").findAll(modelCode).count())
        assertTrue(function("saveOnIo").contains("SaveRun.run { attempt(draft) }"))
        assertTrue(function("saveOnIo").contains("startNewNote()"))
        // The steps run in the app's scope, not the ViewModel's, so closing the screen does not stop a save.
        assertTrue(model.contains("private val background = CoroutineScope(SupervisorJob() + Dispatchers.Default)"))
        assertFalse("no store call in viewModelScope", modelCode.substringAfter("viewModelScope.launch {").substringBefore("\n        }").contains("store"))
    }

    @Test fun `the save request is automatic and made in the same step as the save, only after the text was written`() {
        assertEquals("one request", 1, Regex(Regex.escape(".request(")).findAll(modelCode).count())
        assertTrue(function("requestSync").contains("NotesSyncCoordinator.request(app, account, creationId, NotesSyncPolicy.Trigger.SAVE)"))
        val step = model.substringAfter("    private suspend fun saveStep() {").substringBefore("\n    }\n")
        val save = step.indexOf("saveOnIo(draft)")
        val written = step.indexOf("if (result is SaveResult.Saved || result is SaveResult.SavedToHolding) {")
        val request = step.indexOf("requestSync(SYNC_DELAY_MILLIS)")
        assertTrue("in the save step, after the save, once it wrote the text", save in 0 until written && written < request)
        val close = model.substringAfter("    override fun onCleared() {").substringBefore("\n    }\n")
        assertTrue("a closing editor saves, then asks at once", close.indexOf("saveStep()") in 0 until close.indexOf("requestSync(0)"))
        assertTrue(close.contains("background.launch {"))
    }

    @Test fun `a save with no entry builds on the landed record only when this editor's own upload landed since the pin`() {
        // Another editor's save that landed is never the base: the save goes on the pin, the text this editor showed, and the
        // push that meets that save on the server keeps both. The store counts the landed record as this save's own only
        // under the same condition, under its lock.
        val attempt = function("attempt")
        assertEquals(1, Regex("""store\.landed\(target\)""").findAll(attempt).count())
        assertTrue(attempt.contains(
            "if (landed != null && (pinned == null || landed.revision != session.landedAtPin && store.owns(handle, landed.version))) {"))
        assertTrue(attempt.indexOf("store.owns(handle, landed.version)") in 0 until attempt.indexOf("store.saveLocal(handle,"))
    }

    @Test fun `with no entry, landed record or pin, an editor that followed its text builds on the item a delete replaced`() {
        // An editor that followed its text to a conflict copy has no pin of it, and once a delete of the copy on this device
        // lands the store keeps no item of it. A save then builds on the item that delete replaced, whoever saved it, since it
        // carries this editor's text; a delete and a move build on it only when it holds this editor's own text, else they
        // answer that the note changed. Each comes only after the landed record and the pin, and the push meets the deleted copy.
        val attempt = function("attempt")
        assertTrue(attempt.contains("val replaced = if (pinned == null) store.replacedItem(handle, target) else null"))
        assertTrue(attempt.contains("pinned ?: replaced?.blob ?: throw IOException(\"nothing to save the note onto\")"))
        assertTrue(function("baseWithoutEntry").contains(
            "else pinned ?: store.replacedItem(handle, uid)?.takeIf { store.owns(handle, it.version) }?.blob"))
        assertTrue(function("unshown").contains("store.replacedItem(handle, uid)?.let { !store.owns(handle, it.version) } == true"))
    }

    @Test fun `a save on the item a delete replaced names it as a copy of this editor's text when that item holds another editor's`() {
        // The name in that item is the other editor's, maybe a rename it then discarded with the delete. A save keeps the
        // base's name only over this editor's own text, which is the copy's name; over another editor's it writes the
        // conflicted-copy name of the title this editor shows, the same name, so the other editor's name never reaches the
        // new note, or a notebook a move then picks. A title the user changed is written as typed, as on any copy.
        val attempt = function("attempt")
        assertTrue(attempt.contains("unowned = replaced != null && !store.owns(handle, replaced.version)"))
        assertTrue(attempt.contains("val built = build(access.itemMgr, base, draft, target, first, unowned)"))
        val build = function("build")
        val typed = "target == session.titleUid || draft.titleChanged -> NoteEditing.nameToWrite(draft.title, first)"
        val copyName = "unowned -> NotePushPolicy.conflictCopyTitle(draft.title, EtebasePushRemote.UNTITLED, EtebasePushRemote.CONFLICTED_COPY)"
        val kept = "else -> NoteMetaCodec.peek(before)?.name ?: draft.title"
        for (line in listOf(typed, copyName, kept)) assertTrue(line, build.contains(line))
        assertTrue("in that order", build.indexOf(typed) < build.indexOf(copyName) && build.indexOf(copyName) < build.indexOf(kept))
    }

    @Test fun `the editor writes metadata only through the codec, never a typed setMeta`() {
        for ((name, text) in listOf("NoteEditorViewModel" to modelCode, "NoteEditing" to code(editing))) {
            assertFalse("$name: no typed setMeta", Regex("\\.setMeta\\s*\\(").containsMatchIn(text))
        }
        assertTrue(modelCode.contains("NoteEditing.metadataToWrite(before, name, mtime)"))
        assertTrue(modelCode.contains("item.setMetaRaw(merged.bytes)"))
        assertTrue(modelCode.contains("item.setMetaRaw(NoteMetaCodec.fresh(NoteEditing.UNTITLED, System.currentTimeMillis()).bytes)"))
        assertTrue(code(editing).contains("when (val merge = NoteMetaCodec.merge(raw, name, mtime)) {"))
    }

    @Test fun `no version or sequence goes into saved state, and the fields keep no text there`() {
        for ((name, text) in listOf("NoteEditorViewModel" to code(model), "NoteViewFragment" to code(screen))) {
            for (banned in listOf("SavedStateHandle", "onSaveInstanceState", "putLong(", "putInt(", "putSerializable(", "putParcelable(\"")) {
                assertFalse("$name: no $banned", text.contains(banned))
            }
        }
        // The arguments carry the account, the generation, the notebook and the note uid: strings, never a version.
        val args = screen.substringAfter("        fun newInstance(").substringBefore("\n        }\n")
        assertEquals(listOf("ARG_ACCOUNT", "ARG_CREATION_ID", "ARG_NOTEBOOK_UID", "ARG_NOTE_UID"),
            Regex("put\\w+\\((ARG_\\w+)").findAll(args).map { it.groupValues[1] }.toList())
        val layout = read("src/main/res/layout/fragment_note_view.xml")
        for (field in listOf("note_title_edit", "note_body_edit")) {
            val tag = layout.substringAfter("android:id=\"@+id/$field\"").substringBefore("/>")
            assertTrue("$field keeps no text in saved state", tag.contains("android:saveEnabled=\"false\""))
            assertTrue("$field asks the keyboard not to learn", tag.contains("flagNoPersonalizedLearning"))
            assertTrue("$field asks for no suggestions", tag.contains("textNoSuggestions"))
        }
    }

    @Test fun `the editor's own Cut and Copy mark the clip sensitive`() {
        val layout = read("src/main/res/layout/fragment_note_view.xml")
        assertEquals("both fields", 2, layout.split("<io.silentsuite.sync.ui.notes.SensitiveEditText").size - 1)
        assertFalse("no plain field", layout.contains("<EditText"))
        val field = code(read("src/main/java/io/silentsuite/sync/ui/notes/SensitiveEditText.kt"))
        assertTrue(field.contains("if (id != android.R.id.copy && id != android.R.id.cut) return super.onTextContextMenuItem(id)"))
        assertTrue(field.contains("SensitiveClip.copy(context,"))
        assertFalse(field.contains("setPrimaryClip"))
        assertFalse(code(screen).contains("setPrimaryClip"))
    }

    @Test fun `Undo, Redo, New note and the fields have labels`() {
        val menu = read("src/main/res/menu/note_editor_actions.xml")
        assertTrue(menu.contains("android:id=\"@+id/note_undo\"\n          android:title=\"@string/notes_editor_undo\""))
        assertTrue(menu.contains("android:id=\"@+id/note_redo\"\n          android:title=\"@string/notes_editor_redo\""))
        val list = read("src/main/res/layout/fragment_note_list.xml")
        assertTrue(list.substringAfter("android:id=\"@+id/notes_new_note\"").substringBefore("/>").contains("android:text=\"@string/notes_new_note\""))
        val layout = read("src/main/res/layout/fragment_note_view.xml")
        assertTrue(layout.substringAfter("android:id=\"@+id/note_title_edit\"").substringBefore("/>").contains("android:hint=\"@string/notes_editor_title_hint\""))
        assertTrue(layout.substringAfter("android:id=\"@+id/note_body_edit\"").substringBefore("/>").contains("android:hint=\"@string/notes_editor_body_hint\""))
        assertTrue("the status line is a polite live region",
            layout.substringAfter("android:id=\"@+id/note_status\"").substringBefore("/>").contains("android:accessibilityLiveRegion=\"polite\""))
    }

    @Test fun `every automatic sync settings text names saving a note`() {
        val strings = read("src/main/res/values/strings.xml")
        for (name in listOf("settings_notes_enabled_summary", "settings_notes_automatic_network_wifi", "settings_notes_automatic_network_any")) {
            val text = strings.substringAfter("<string name=\"$name\">").substringBefore("</string>")
            assertTrue("$name names a save: $text", text.contains("save a note"))
        }
        assertFalse("the read-only hint is gone with its uses", strings.contains("notes_read_only_hint"))
    }

    @Test fun `a delete saves first, calls the store on IO, and its confirmations carry the process token and the account`() {
        assertEquals(1, modelCode.split("withContext(Dispatchers.IO) { readDelete() }").size - 1)
        assertEquals(1, modelCode.split("withContext(Dispatchers.IO) { deleteOnIo(shown, discardConfirmed) }").size - 1)
        assertEquals("deleteNote only there", 1, Regex("store\\.deleteNote\\(").findAll(modelCode).count())
        assertTrue(function("deleteOnIo").contains("store.deleteNote("))
        // With no entry, the item marked deleted must be the revision the confirmation showed, checked before it is marked.
        val onIo = function("deleteOnIo")
        assertTrue(onIo.indexOf("item.etag != shown.revision") in 0 until onIo.indexOf("EtebasePushRemote.markDeleted("))
        assertTrue(function("readDelete").contains("revision = shown"))
        // A save through a handle whose note the user removed, or whose text the user discarded, is answered before it is
        // built: a conflict copy gone from the store leaves nothing to build on, which would read as a passing failure.
        val attempt = function("attempt")
        assertTrue(attempt.indexOf("store.removalOf(handle)?.let { return it to false }") in 0 until attempt.indexOf("store.read(target)"))
        // A copy of moves that have not finished is not only on this device: its delete sends the originals' deletes.
        assertTrue(function("readDelete").contains(
            "neverSynced = entry.isCreate && entry.sent.isEmpty() && !store.hasWaitingMoves(uid)"))
        // The confirmation asks only over text this editor showed: an entry or a landed upload of another editor's save
        // answers that the note changed, read once, and the screen loads it again.
        val read = function("readDelete")
        assertTrue(read.contains("!store.owns(handle, entry.version) -> DeleteStep.Answered(DeleteAnswer.CHANGED)"))
        assertTrue(read.contains("unshown(store, handle, uid, landed) -> DeleteStep.Answered(DeleteAnswer.CHANGED)"))
        assertFalse(read.contains("store.landed(uid)"))
        assertEquals(1, Regex("""val record = store\.landedRead\(uid\)""").findAll(read).count())
        assertTrue(read.indexOf("unshown(store, handle, uid, landed)") in 0 until read.indexOf("baseWithoutEntry(store, handle, uid, landed)"))
        // With no entry, a landed record that does not decode may hold an upload of this note, a new note's first one
        // included: it answers that the record cannot be read, never that nothing was saved, and before anything is asked.
        val undecodable = "record == PendingNotesStore.LandedRead.Undecodable -> DeleteStep.Answered(DeleteAnswer.LANDED_UNREADABLE)"
        assertTrue(read.indexOf(undecodable) in 0 until
            read.indexOf("session.newNote && uid == session.pinnedUid && landed == null -> DeleteStep.Answered(DeleteAnswer.NOTHING_SAVED)"))
        assertTrue(read.indexOf(undecodable) in 0 until read.indexOf("unshown(store, handle, uid, landed)"))
        // A new note's entry is worded as never synced only while its landed record is shown not to be there, as the store
        // checks it before it drops such a note; a check that fails words it as synced and still asks.
        assertTrue(read.contains("!store.hasWaitingMoves(uid) &&\n                                store.landedAbsent(uid)))"))
        assertEquals(1, Regex("""store\.landedRead\(""").findAll(read).count())
        assertTrue(function("unshown").contains("!store.owns(handle, landed.version)"))
        assertTrue(screen.contains("if (answer == NoteEditorViewModel.DeleteAnswer.CHANGED) model.reload()"))
        // The landed record is read once, with the delete's base, and handed to the store, which checks it under its lock, so
        // an upload that lands in between is never taken as one the user saw.
        assertFalse(onIo.contains("store.landed("))
        assertEquals(1, Regex("""store\.landedRead\(""").findAll(onIo).count())
        assertTrue(onIo.contains("landed = (record as? PendingNotesStore.LandedRead.Found)?.record"))
        assertTrue(onIo.contains("landedRevision = landed?.revision"))
        // A record that does not decode may hold this editor's own upload, the revision the confirmation showed: it answers
        // that the record cannot be read before a base is chosen, so the revision check never answers that the note changed
        // over it, and the store still answers the same for a record that stops decoding after this read.
        val undecodableOnIo = "if (record == PendingNotesStore.LandedRead.Undecodable) return DeleteAnswer.LANDED_UNREADABLE"
        assertTrue(onIo.indexOf("val record = store.landedRead(target)") in 0 until onIo.indexOf(undecodableOnIo))
        assertTrue(onIo.indexOf(undecodableOnIo) in 0 until onIo.indexOf("baseWithoutEntry(store, handle, target, landed)"))
        assertTrue(onIo.indexOf("baseWithoutEntry(store, handle, target, landed)") in 0 until onIo.indexOf("item.etag != shown.revision"))
        assertTrue(onIo.contains("PendingNotesStore.NoteDelete.LandedUnreadable -> DeleteAnswer.LANDED_UNREADABLE"))
        // A failure whose delete stands, or may still, is never reported as nothing deleted: the store says which step
        // threw, and no read after the failure (which can fail as well) decides what the user is told.
        val mayStand = onIo.substringAfter("} catch (e: PendingNotesStore.DeleteMayStand) {").substringBefore("} catch (")
        assertTrue(mayStand.contains("e.inPlace -> DeleteAnswer.UNSURE"))
        assertTrue(mayStand.contains("else -> DeleteAnswer.UNFINISHED"))
        assertTrue("caught before any other failure", onIo.indexOf("catch (e: PendingNotesStore.DeleteMayStand)") in
            onIo.indexOf("store.deleteNote(") until onIo.indexOf("catch (e: Exception)"))
        val afterDelete = code(onIo.substringAfter("store.deleteNote("))
        for (call in listOf("store.read(", "deleteIsThere", "entryStillThere", "RemovalNotSynced")) {
            assertFalse("no $call decides a failed delete", afterDelete.contains(call))
        }
        assertTrue(afterDelete.contains("if (!current()) DeleteAnswer.STALE else DeleteAnswer.FAILED"))
        // The deleted item carries no text of the note: never a bare delete().
        assertTrue(function("deleteOnIo").contains("EtebasePushRemote.markDeleted(item, System.currentTimeMillis())"))
        assertFalse(Regex("\\.delete\\(\\)").containsMatchIn(modelCode))
        val ask = model.substringAfter("    fun askDelete() {").substringBefore("\n    }\n")
        assertTrue("everything typed is saved first", ask.indexOf("saveStep()") in 0 until ask.indexOf("readDelete()"))
        val delete = model.substringAfter("    fun delete(shown: DeleteShown, discardConfirmed: Boolean) {").substringBefore("\n    }\n")
        assertTrue("text typed after the confirmation was prepared stops the delete",
            delete.indexOf("core.dirty") in 0 until delete.indexOf("deleteOnIo(shown, discardConfirmed)"))
        assertTrue("a delete on disk asks for a run, also one that may not last a power loss or may still be committed",
            delete.contains("if (answer == DeleteAnswer.RECORDED || answer == DeleteAnswer.UNSURE || answer == DeleteAnswer.UNFINISHED) requestSync(0)"))
        assertTrue("the editor closes over a delete that may stand, so nothing more is saved over it",
            delete.contains("answer == DeleteAnswer.UNSURE ||\n                    answer == DeleteAnswer.UNFINISHED"))
        val answered = screen.substringAfter("    private fun deleteAnswered(").substringBefore("\n    }\n")
        assertTrue(answered.contains("NoteEditorViewModel.DeleteAnswer.UNFINISHED -> R.string.notes_delete_unfinished"))
        val strings = read("src/main/res/values/strings.xml")
        val unfinished = strings.substringAfter("<string name=\"notes_delete_unfinished\">").substringBefore("</string>")
        assertTrue("it says the delete may not have been saved: $unfinished", unfinished.contains("may not have been saved"))
        for (claim in listOf("nothing was deleted", "Deleted from this device")) {
            assertFalse("it never claims $claim: $unfinished", unfinished.contains(claim))
        }
        val dialog = read("src/main/java/io/silentsuite/sync/ui/notes/NoteDeleteConfirmation.kt")
        assertTrue(dialog.contains("putString(ARG_PROCESS, ProcessIncarnation.current())"))
        assertTrue(dialog.contains("putString(ARG_CREATION_ID, identity.creationId)"))
        val confirmed = screen.substringAfter("    internal fun deleteConfirmed(").substringBefore("\n    }\n")
        assertTrue(confirmed.indexOf("ProcessIncarnation.isCurrent(shownIn)") in 0 until confirmed.indexOf("model.delete("))
        assertTrue(confirmed.contains("identity != ExactAccountIdentity(account.type, account.name, creationId)"))
        assertTrue("the discard of unsynced text is its own confirmation",
            confirmed.contains("if (shown.unsynced && !discard) confirmDelete(shown, discard = true)"))
    }

    @Test fun `a move saves first, calls the store on IO, its picker carries the process token and the account, and the copy keeps every field`() {
        assertEquals(1, modelCode.split("withContext(Dispatchers.IO) { readMove() }").size - 1)
        assertEquals(1, modelCode.split("withContext(Dispatchers.IO) { moveOnIo(shown, target) }").size - 1)
        assertEquals("moveNote only there", 1, Regex("store\\.moveNote\\(").findAll(modelCode).count())
        assertTrue("the picker shows what a delete's confirmation would", function("readMove").contains("readDelete()"))
        // Another editor of a note moved or deleted here says which, never that it changed or that Delete just deleted it.
        assertTrue(function("readDelete").contains("if (entry.move != null) DeleteAnswer.MOVED_AWAY else DeleteAnswer.RECORDED"))
        assertTrue(function("readMove").contains("DeleteAnswer.RECORDED -> MoveAnswer.DELETED"))
        assertTrue(function("readMove").contains("DeleteAnswer.MOVED_AWAY -> MoveAnswer.MOVED_AWAY"))
        // A landed record that does not decode gets the delete's answer and way out, never "not saved" or "failed".
        assertTrue(function("readMove").contains("DeleteAnswer.LANDED_UNREADABLE -> MoveAnswer.LANDED_UNREADABLE"))
        val onIo = function("moveOnIo")
        assertTrue(onIo.contains("store.moveNote("))
        // With no entry, the item must be the revision the picker showed, checked before anything is built from it.
        assertTrue(onIo.indexOf("item.etag != shown.revision") in 0 until onIo.indexOf("into.itemMgr.create("))
        // The landed record the copy is built from is read once and handed to the store, which checks it under its lock, so
        // an upload that lands in between is never taken as one the copy holds.
        assertFalse(onIo.contains("store.landed("))
        assertEquals(1, Regex("""store\.landedRead\(""").findAll(onIo).count())
        assertTrue(onIo.contains("landed = (record as? PendingNotesStore.LandedRead.Found)?.record"))
        assertTrue(onIo.contains("landedRevision = landed?.revision"))
        // So is the entry the copy is built from: one that is gone by then may be a note deleted in another window.
        assertTrue(onIo.contains("copyBase = (read as? PendingNotesStore.Read.Present)?.entry?.version"))
        // A record that does not decode answers as for a delete, before a base is chosen and the revision checked.
        val undecodable = "if (record == PendingNotesStore.LandedRead.Undecodable) return MoveAnswer.LANDED_UNREADABLE to null"
        assertTrue(onIo.indexOf("val record = store.landedRead(uid)") in 0 until onIo.indexOf(undecodable))
        assertTrue(onIo.indexOf(undecodable) in 0 until onIo.indexOf("baseWithoutEntry(store, handle, uid, landed)"))
        assertTrue(onIo.indexOf("baseWithoutEntry(store, handle, uid, landed)") in 0 until onIo.indexOf("item.etag != shown.revision"))
        // Like the delete, the picker offers nothing over text this editor did not show, such as another editor's save: the
        // read answers that the note changed, and the screen loads it again.
        assertTrue(function("readMove").contains("DeleteAnswer.CHANGED -> MoveAnswer.CHANGED"))
        assertTrue(screen.contains("if (step.answer == NoteEditorViewModel.MoveAnswer.CHANGED) model.reload()"))
        assertTrue(function("moveTargets").contains("canMoveInto(it.col.uid)"))
        val targetGuard = "if (!into.writable || !canMoveInto(target.uid)) return MoveAnswer.TARGET_GONE to null"
        assertTrue(onIo.indexOf(targetGuard) in 0 until onIo.indexOf("into.itemMgr.create("))
        // The copy takes the item's text and raw metadata as they are, before the original is marked deleted: a move is
        // not an edit, and other clients' fields go across byte for byte.
        assertTrue(onIo.contains("val made = into.itemMgr.create(ItemMetadata(), content)"))
        assertTrue(onIo.indexOf("made.setMetaRaw(meta)") in 0 until onIo.indexOf("EtebasePushRemote.markDeleted(item, System.currentTimeMillis())"))
        val ask = model.substringAfter("    fun askMove() {").substringBefore("\n    }\n")
        assertTrue("everything typed is saved first", ask.indexOf("saveStep()") in 0 until ask.indexOf("readMove()"))
        val move = model.substringAfter("    fun move(shown: DeleteShown, target: MoveTarget) {").substringBefore("\n    }\n")
        assertTrue("text typed after the picker was prepared stops the move",
            move.indexOf("core.dirty") in 0 until move.indexOf("moveOnIo(shown, target)"))
        assertTrue("a move on disk asks for a run, also one that may not last a power loss", move.contains("if (copy != null) requestSync(0)"))
        val dialog = read("src/main/java/io/silentsuite/sync/ui/notes/NoteMoveConfirmation.kt")
        assertTrue(dialog.contains("putString(ARG_PROCESS, ProcessIncarnation.current())"))
        assertTrue(dialog.contains("putString(ARG_CREATION_ID, identity.creationId)"))
        // Notebooks by uid only: no decrypted name goes into saved state, and the answers name no notebook in a toast.
        val putsArgs = Regex("put\\w+\\((ARG_\\w+)").findAll(dialog).map { it.groupValues[1] }.toSet()
        assertEquals(setOf("ARG_NOTE", "ARG_VERSION", "ARG_DIGEST", "ARG_NEVER_SYNCED", "ARG_REVISION", "ARG_TARGET_UIDS",
            "ARG_ACCOUNT_TYPE", "ARG_ACCOUNT_NAME", "ARG_CREATION_ID", "ARG_PROCESS"), putsArgs)
        val strings = read("src/main/res/values/strings.xml")
        for (name in listOf("notes_move_recorded", "notes_move_unsure", "notes_move_maybe_both")) {
            assertFalse(name, strings.substringAfter("<string name=\"$name\">").substringBefore("</string>").contains("%"))
        }
        // A landed record that does not decode is not a change: the screen says what to do instead, and a reload, which keeps
        // the record while an editor is open, would only answer the same.
        assertTrue(onIo.contains("PendingNotesStore.NoteMove.LandedUnreadable -> MoveAnswer.LANDED_UNREADABLE to null"))
        assertTrue(screen.contains("NoteEditorViewModel.MoveAnswer.LANDED_UNREADABLE -> getString(R.string.notes_move_landed_unreadable)"))
        assertTrue(strings.substringAfter("<string name=\"notes_move_landed_unreadable\">").substringBefore("</string>")
            .contains("Close this note everywhere it is open"))
        val confirmed = screen.substringAfter("    internal fun moveConfirmed(").substringBefore("\n    }\n")
        assertTrue(confirmed.indexOf("ProcessIncarnation.isCurrent(shownIn)") in 0 until confirmed.indexOf("model.move("))
        assertTrue(confirmed.contains("identity != ExactAccountIdentity(account.type, account.name, creationId)"))
    }

    @Test fun `the notices about moved notes count notes and never guess how many notebooks they came from or went to`() {
        // The notice keeps a count of notes per reason only: several notes may share one notebook or come from several.
        val singular = mapOf("values" to listOf("the place", "to it"), "values-de" to listOf("das Ziel", "darauf"))
        for ((file, notebook) in listOf("values" to "notebook", "values-de" to "Notizb")) {
            val moves = read("src/main/res/$file/plurals.xml").split("<plurals name=\"notes_moves_not_done").drop(1)
            assertEquals("$file has all eight moved-notes notices", 8, moves.size)
            for (block in moves) {
                val other = block.substringBefore("</plurals>").substringAfter("<item quantity=\"other\">").substringBefore("</item>")
                assertTrue("$file has an other form: $block", other.startsWith("%d "))
                assertFalse("$file names no notebook: $other", other.contains(notebook, ignoreCase = true))
                for (word in singular.getValue(file)) assertFalse("$file assumes one destination: $other", other.contains(word, ignoreCase = true))
            }
        }
    }

    @Test fun `the notebook list says a sent delete stopped by a read-only notebook may already be deleted`() {
        val list = read("src/main/java/io/silentsuite/sync/ui/notes/NotebookListFragment.kt")
        assertTrue(list.contains("NotePushPolicy.DeleteNotDone.READ_ONLY_DELETE_SENT -> R.plurals.notes_deletes_not_done_read_only_sent"))
        val plurals = read("src/main/res/values/plurals.xml")
        val sent = plurals.substringAfter("<plurals name=\"notes_deletes_not_done_read_only_sent\">").substringBefore("</plurals>")
        assertEquals("one and other", 2, sent.split("<item quantity=").size - 1)
        for (item in sent.split("</item>").filter { it.contains("<item") }) {
            assertTrue("it says the note may already be deleted: $item", item.contains("may already be deleted"))
            assertTrue("it says where to check: $item", item.contains("Check where they were.") || item.contains("Check its notebook."))
            assertFalse("it never says the note was not deleted: $item", item.contains("not deleted"))
        }
    }

    @Test fun `the read-only delete notices count notes and never guess how many notebooks they came from`() {
        // The notice keeps a count of notes per reason only: several notes may share one notebook or come from several.
        for ((file, notebook) in listOf("values" to "notebook", "values-de" to "Notizb")) {
            val plurals = read("src/main/res/$file/plurals.xml")
            for (name in listOf("notes_deletes_not_done_read_only", "notes_deletes_not_done_read_only_sent")) {
                val other = plurals.substringAfter("<plurals name=\"$name\">").substringBefore("</plurals>")
                    .substringAfter("<item quantity=\"other\">").substringBefore("</item>")
                assertTrue("$file $name has an other form", other.startsWith("%d "))
                assertFalse("$file $name names no notebook: $other", other.contains(notebook, ignoreCase = true))
            }
        }
    }

    @Test fun `Back and Up ask the editor first, a leave saves first, and an answer is checked before anything is done`() {
        val activity = code(read("src/main/java/io/silentsuite/sync/ui/notes/NotesActivity.kt"))
        val up = activity.substringAfter("    private fun up() {").substringBefore("\n    }\n")
        assertTrue("the editor is asked before Up pops", up.indexOf("editor?.guardLeave() == true") in 0 until up.indexOf("popBackStackImmediate()"))
        assertEquals("onSupportNavigateUp and the toolbar's Up arrow both go there", 3, Regex("\\bup\\(\\)").findAll(activity).count())
        assertTrue(code(screen).contains("requireActivity().onBackPressedDispatcher.addCallback(viewLifecycleOwner, back)"))
        val back = screen.substringAfter("    private val back = object : OnBackPressedCallback(false) {").substringBefore("\n    }\n")
        assertTrue("Back asks the editor first", back.indexOf("if (guardLeave()) return") in 0 until back.indexOf("onBackPressed()"))
        val leave = model.substringAfter("    fun requestLeave() {").substringBefore("\n    }\n")
        assertTrue("in a step of the app's", leave.contains("background.launch {"))
        assertTrue("the save runs first, as a step", leave.indexOf("steps.withLock {") in 0 until leave.indexOf("saveStep()"))
        assertTrue(leave.indexOf("saveStep()") < leave.indexOf("NoteEditing.leave("))
        assertTrue(code(screen).contains("putString(ARG_PROCESS, ProcessIncarnation.current())"))
        val answered = screen.substringAfter("    internal fun leaveAnswered(").substringBefore("\n    }\n")
        val check = answered.indexOf("if (model.leavePromptAnswered(shownIn, shownNote) == null) {")
        assertTrue("an answer is checked", check > 0)
        for (act in listOf("copy()", "leave()")) assertTrue("$act only after the check", answered.indexOf(act) > check)
        // The question never says the text is lost, and the way out is never called Discard: nothing is deleted.
        val strings = read("src/main/res/values/strings.xml")
        for (name in listOf("notes_editor_leave_title", "notes_editor_leave_changes", "notes_editor_leave_new_note", "notes_editor_leave_anyway")) {
            val text = strings.substringAfter("<string name=\"$name\">").substringBefore("</string>")
            for (banned in listOf("lost", "Discard", "deleted")) assertFalse("$name says $banned: $text", text.contains(banned))
        }
        // Another editor of a deleted note says so before leaving, never "the last save did not work".
        val why = screen.substringAfter("    private fun leaveMessage(").substringBefore("\n    }\n")
        assertTrue(why.contains("SaveResult.Deleted -> R.string.notes_editor_leave_why_deleted"))
        // And one of a note moved to another notebook says that, there and in its status line.
        assertTrue(why.contains("SaveResult.MovedAway -> R.string.notes_editor_leave_why_moved"))
        assertTrue(screen.contains("SaveResult.MovedAway -> return getString(R.string.notes_editor_moved)"))
        // And one whose unsynced text the user discarded says that.
        assertTrue(why.contains("SaveResult.Discarded -> R.string.notes_editor_leave_why_discarded"))
        assertTrue(screen.contains("SaveResult.Discarded -> return getString(R.string.notes_editor_discarded)"))
    }

    @Test fun `the editor makes no release, discard, hold or send`() {
        for (banned in listOf(".release(", ".discard(", "discardStore", "discardOrphan", "discardNotebook", "clearAll", ".hold(",
            ".rebase(", "beginSend", "startSend", "completeSend", "replaceWithNewNote", "Trigger.MANUAL")) {
            assertFalse("no $banned", modelCode.contains(banned) || code(screen).contains(banned))
        }
    }
}
