/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/** The note widgets under the web editor: a copy that is only fetched, and taps that open the web editor. */
class WebNotesWidgetContractTest {
    private val source = File("src/main/java/io/silentsuite/sync")
    private fun read(path: String) = File(source, path).readText().replace("\r\n", "\n")

    @Test fun `a run under the web editor never reaches the pending store`() {
        val runner = read("notes/NotesSyncRunner.kt")
        val push = runner.substringAfter("private fun pushPending(", "").substringBefore("\n    }\n")
        val owner = push.indexOf("!NativeNotesCustody.canWrite(AccountManager.get(context), account, creationId)) return null")
        assertTrue(owner >= 0 && owner < push.indexOf("PendingNotesStore.forIdentity("))
        assertTrue("a change of owner stops the run", runner.contains("else NativeNotesCustody.webOwns(manager, account, creationId)"))
        assertTrue(runner.contains("else WidgetNotes.needsCopy(appContext, account, creationId)"))
    }

    @Test fun `without a placed note widget nothing is fetched under the web editor`() {
        val coordinator = read("notes/NotesSyncCoordinator.kt")
        assertEquals("the old custody is asked in one place", 2, coordinator.split("NativeNotesCustody.acquire(").size)
        assertTrue(coordinator.contains("?: AutoCloseable {}.takeIf { WidgetNotes.needsCopy(context, account, creationId) }"))
        val needs = read("widgets/WidgetNotes.kt").substringAfter("fun needsCopy(").substringBefore("\n    }\n")
        assertTrue(needs.contains("!NativeNotesCustody.webOwns(") && needs.contains("getAppWidgetIds("))
        assertTrue(needs.contains("account !in WidgetSettings.optedIn(context)"))
    }

    @Test fun `a note and a new note open in the web editor whenever the web app opens this account`() {
        val action = read("widgets/SuiteActionActivity.kt")
        val web = action.indexOf("(row.note != null || row.create == \"note\") && inWebNotes(account) ->")
        val native = action.indexOf("NotesActivity.newIntent(")
        assertTrue(web >= 0 && web < native)
        assertTrue(action.substring(web, native).contains("AppRoutes.note("))
    }
}
