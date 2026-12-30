package io.silentsuite.sync.ui

import io.silentsuite.sync.R
import io.silentsuite.sync.notes.edit.UnsyncedNotes
import io.silentsuite.sync.ui.UnsyncedNotesSignOutPolicy.Text
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class UnsyncedNotesSignOutPolicyTest {
    private val two = UnsyncedNotes(2, 7, false, names = setOf("a.note", "b.note"))
    private val uncounted = UnsyncedNotes(0, 0, unreadable = true)

    private fun source(name: String) =
        File("src/main/java/io/silentsuite/sync/ui/$name").readText().replace("\r\n", "\n")

    /** The text of the string resource [name] in the default resources. */
    private fun stringText(name: String): String =
        Regex("<string name=\"$name\">(.*?)</string>").find(File("src/main/res/values/strings.xml").readText())
            ?.groupValues?.get(1) ?: throw AssertionError("no string $name")

    @Test fun `a count gives the number, changes that could not be counted say so, and zero is never shown`() {
        assertEquals(Text.Counted(2), UnsyncedNotesSignOutPolicy.text(two))
        assertEquals(Text.Counted(1), UnsyncedNotesSignOutPolicy.text(UnsyncedNotes(1, 3, false)))
        assertEquals(Text.Uncounted, UnsyncedNotesSignOutPolicy.text(uncounted))
        assertEquals("files counted by name are not a count of changes", Text.Uncounted,
            UnsyncedNotesSignOutPolicy.text(UnsyncedNotes(3, 9, unreadable = true)))
        assertEquals("never a count of zero", Text.Uncounted, UnsyncedNotesSignOutPolicy.text(UnsyncedNotes.NOTHING))
    }

    @Test fun `only the device confirmation and a cleanup retry start a sign-out`() {
        val device = source("webapp/DeviceSignOutActivity.kt")
        assertEquals("one device confirmation", 1, Regex("model\\.confirmDevice\\(").findAll(device).count())
        assertTrue(device.contains("model.confirmDevice(notes, if (unknown) null else keys)\n                model.begin()"))
        assertTrue(device.contains("if (state is CurrentAccountSignOutState.CleanupFailed) model.begin() else ask()"))
        assertEquals("only confirmation and cleanup retry can start removal or cleanup", 2,
            Regex("model\\.begin\\(\\)").findAll(device).count())
    }

    @Test fun `a sign-out stopped after a clear says what may be gone`() {
        assertEquals("a clear of confirmed changes that stopped says they may be gone", R.string.notes_sign_out_stopped,
            UnsyncedNotesSignOutPolicy.failureMessage(CurrentAccountSignOutState.NotesClearFailed(1, true)))
        assertEquals("one with no confirmed changes says only that the account was kept",
            R.string.notes_sign_out_stopped_kept,
            UnsyncedNotesSignOutPolicy.failureMessage(CurrentAccountSignOutState.NotesClearFailed(1, false)))
        assertEquals("so does a removal that failed after confirmed changes were cleared",
            R.string.notes_sign_out_stopped, UnsyncedNotesSignOutPolicy.failureMessage(
                CurrentAccountSignOutState.RemovalFailed(1, notesDiscarded = true, notesCleared = true)))
        assertEquals("one that failed after a clear of no confirmed changes says only that the account was kept",
            R.string.notes_sign_out_stopped_kept,
            UnsyncedNotesSignOutPolicy.failureMessage(CurrentAccountSignOutState.RemovalFailed(1, notesCleared = true)))
        assertEquals("only a removal that failed before any clear keeps the usual words",
            R.string.account_sign_out_failed,
            UnsyncedNotesSignOutPolicy.failureMessage(CurrentAccountSignOutState.RemovalFailed(1)))
        assertEquals(R.string.account_sign_out_cleanup_failed,
            UnsyncedNotesSignOutPolicy.failureMessage(CurrentAccountSignOutState.CleanupFailed(1)))
        val model = source("AndroidCurrentAccountSignOut.kt")
        assertTrue("neither the Notes refusal nor the web veto counts as a started sign-out", model.contains(
            "fun hasStarted() = coordinator?.state?.let {\n        it !is CurrentAccountSignOutState.Idle && " +
                "it !is CurrentAccountSignOutState.Refused &&\n" +
                "            it !is CurrentAccountSignOutState.WebCalendarBlocked\n    } == true"))
        assertTrue("the screen's acknowledgment reaches the coordinator",
            model.contains("internal fun acknowledgeRefusal() { coordinator?.acknowledgeRefusal() }"))
        assertTrue("the screen's confirmation reaches the coordinator for the owner's exact account",
            model.contains("exactAccount?.let { coordinator?.confirmNotesDiscard(it, shown) }"))
        // Text checks of the Android seams, which no unit test builds: the clear and the reopening go to the
        // store of the exact generation, and the clear passes the confirmation on.
        assertTrue(model.contains(
            "override fun discardPendingNotes(main: ExactAccountIdentity, confirmed: UnsyncedNotes?) =\n" +
                "        pendingNotes(main).discardStore(confirmed)"))
        assertTrue(model.contains(
            "override fun reopenPendingNotes(main: ExactAccountIdentity) = pendingNotes(main).unregister()"))
        assertTrue(model.contains("PendingNotesStore.forIdentity(context, main.type, main.name, main.creationId)"))
    }

    @Test fun `a sign-out stopped at a store that could not be listed says this attempt deleted no text and never discard`() {
        for (acknowledgement in CurrentAccountSignOutState.NotesClearFailed.Acknowledgement.values()) {
            for (discarded in listOf(false, true)) {
                val state = CurrentAccountSignOutState.NotesClearFailed(1, discarded, acknowledgement)
                assertEquals("$state", R.string.notes_sign_out_stopped_nothing_deleted,
                    UnsyncedNotesSignOutPolicy.failureMessage(state))
            }
        }
        val text = stringText("notes_sign_out_stopped_nothing_deleted")
        assertTrue(text, text.contains("This attempt deleted no Notes text") && text.contains("may remain on this device") &&
            text.contains("may no longer sync"))
        assertFalse("does not deny deletion in an earlier attempt: $text", text.contains("Nothing was deleted"))
        assertFalse("never called a discard: $text", text.contains("discard", ignoreCase = true))
        assertFalse(text, text.contains("may already be deleted"))
        assertTrue("the words of a clear that stopped are another string",
            stringText("notes_sign_out_stopped").contains("may already have been deleted"))
    }

    @Test fun `a store that could not be listed gets words of its own, never those of a discard`() {
        for (count in listOf(0, 2)) for (unreadable in listOf(true, false)) {
            for (names in listOf(emptySet<String>(), two.names)) {
                val shown = UnsyncedNotes(count, 7, unreadable, listed = false, names = names)
                assertEquals("$shown", Text.Unlisted, UnsyncedNotesSignOutPolicy.text(shown))
            }
        }
        assertEquals("one that lists and could not be counted keeps its words", Text.Uncounted,
            UnsyncedNotesSignOutPolicy.text(UnsyncedNotes(0, 7, unreadable = true)))
    }

    @Test fun `only the dialogs that keep an answer make a token, and only their screens compare one`() {
        // Each later dialog that keeps a token adds its files here.
        fun uses(text: String, word: String) = text.split(word).size - 1
        val found = File("src/main/java").walkTopDown().filter { it.isFile && it.extension == "kt" }
            .map { file ->
                val text = file.readText()
                file.name to Triple(uses(text, "ProcessIncarnation.current()"),
                    uses(text, "ProcessIncarnation.isCurrent("), text.contains("ARG_PROCESS"))
            }
            .filter { it.second != Triple(0, 0, false) }.toList()
        assertEquals("one entry per file name", found.size, found.toMap().size)
        assertEquals("made, compared, and the argument named", mapOf(
            "UnsyncedNotesFragment.kt" to Triple(1, 1, true),
            "NotesRemovalDialogFragment.kt" to Triple(1, 1, true),
        ), found.toMap())
    }
}
