package io.silentsuite.sync.ui.webapp

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class WebCalendarRemovalTest {
    @Test fun pendingOrUnreadablePhoneChangesVetoSystemRemovalBeforeNotes() {
        for (keys in listOf(setOf("pending"), null)) {
            var consumed = false
            assertFalse(WebCalendarRemoval.webFirst(
                webAllows = { true },
                nativeKeys = { keys },
                onWebVeto = { error("no web veto") },
                onNativeVeto = { consumed = true },
                notesAnswer = { error("must not take a Notes hold") },
            ))
            assertTrue(consumed)
        }
    }

    @Test fun nativeRefusalOffersSignOutWithoutRequiringAWebProfile() {
        val ui = File("src/main/java/io/silentsuite/sync/ui/webapp")
        val veto = ui.resolve("WebCalendarRemoval.kt").readText()
            .substringAfter("onNativeVeto = {").substringBefore("onWebVeto = {")
        assertTrue(veto.contains("NotesRemovalAllowance.process.consume(row.type, row.name)"))
        assertTrue(veto.contains("WebCalendarNotice.nativeRemovalRefused(context, row)"))
        val notice = ui.resolve("WebCalendarNotice.kt").readText()
            .substringAfter("fun nativeRemovalRefused").substringBefore("fun clear(")
        assertTrue(notice.contains("R.string.device_removal_refused"))
        assertTrue(notice.contains("DeviceSignOut.target(row)"))
        assertTrue(notice.contains("DeviceSignOutActivity.newIntent(context, target)"))
        assertFalse(notice.contains("ownProfile"))
    }

    @Test fun aWebVetoSettlesTheAllowanceWithoutRunningTheNotesAnswer() {
        val calls = mutableListOf<String>()
        assertFalse(WebCalendarRemoval.webFirst(
            webAllows = {
                calls += "web"
                false
            },
            nativeKeys = { error("web veto must run first") },
            onNativeVeto = { error("web veto already handled") },
            onWebVeto = { calls += "consume" },
            notesAnswer = { error("would take a Notes hold or clear its notice") },
        ))
        assertEquals(listOf("web", "consume"), calls)
    }

    @Test fun notesStillDecidesWhenTheWebCheckAdmits() {
        for (notesAllows in listOf(false, true)) {
            assertEquals(notesAllows, WebCalendarRemoval.webFirst(
                webAllows = { true },
                nativeKeys = { emptySet() },
                onNativeVeto = { error("nothing pending") },
                onWebVeto = { error("would consume a Notes allowance before its own answer") },
                notesAnswer = { notesAllows },
            ))
        }
    }

    @Test fun mainAccountRemovalCallSitesStayBehindTheWebVeto() {
        val main = File("src/main/java/io/silentsuite/sync")
        val removals = Regex("""\.\s*(?:removeAccount|removeAccountExplicitly)\s*\(|::\s*(?:removeAccount|removeAccountExplicitly)\b""")
        val callers = main.walkTopDown().filter { it.isFile && it.extension in setOf("kt", "java") }
            .map { it.relativeTo(main).invariantSeparatorsPath to removals.findAll(it.readText()).count() }
            .filter { it.second != 0 }.toMap()
        assertEquals(mapOf(
            "resource/LocalAddressBook.kt" to 1, // address-book children only
            "ui/AndroidCurrentAccountSignOut.kt" to 2, // one main row and one child
            "ui/NotesRemovalOffer.kt" to 1, // calls AccountManager, which asks the authenticator
            "ui/setup/PostLoginSetupViewModel.kt" to 1,
            "DepartingSession.kt" to 1, // the one explicit removal; both AndroidCompat helpers call it
        ), callers)

        val authenticator = main.resolve("syncadapter/AccountAuthenticatorService.kt").readText()
        assertTrue(authenticator.contains("WebCalendarRemoval.allowsSystemRemoval(context, account) {"))
        val signOut = main.resolve("ui/CurrentAccountSignOutCoordinator.kt").readText()
        assertTrue(signOut.indexOf("seams.allowsWebCalendarRemoval(captured.main)") in
            0 until signOut.indexOf("step({ unsyncedNotes(captured.main) })"))
        val setup = main.resolve("ui/setup/GuardedRecoveryRemoval.kt").readText()
        assertTrue(setup.contains("WebCalendarRemoval.allowsRecoveryRemoval(context, account) && PendingNotesRemovalGuard"))
    }
}
