/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.importlocal

import at.bitfire.vcard4android.Contact
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import java.io.ByteArrayInputStream
import org.junit.Assert.assertEquals
import org.junit.Test

/** The same rule and cases as the web app's read-import-text.test.tsx. */
class ImportFileTextTest {
    private val outlook = charset("windows-1252")
    private fun reader(bytes: ByteArray) = ByteArrayInputStream(bytes).guideReader(Type.CONTACTS) {}
    private fun read(bytes: ByteArray) = reader(bytes).use { it.readText() }

    @Test fun anOlderOutlookContactKeepsItsLetters() {
        val card = listOf("BEGIN:VCARD", "VERSION:2.1", "N;CHARSET=Windows-1252:Müller;Jörg", "FN;CHARSET=Windows-1252:Jörg Müller",
            "NOTE;CHARSET=Windows-1252:für 5 €", "END:VCARD", "").joinToString("\r\n")
        val contact = reader(card.toByteArray(outlook)).use { Contact.fromReaderLenient(it, null) }.contacts.single()
        assertEquals("Jörg Müller", contact.displayName)
        assertEquals("Müller", contact.familyName)
        assertEquals("für 5 €", contact.note)
    }

    @Test fun onlyLinesThatAreNotUtf8AreReadAsWindows1252() {
        assertEquals("A:Grüße Müller\r\nB:für 5 €\r\nC:Zoë 日本\r\n",
            read("A:Grüße Müller\r\n".toByteArray() + "B:für 5 €\r\n".toByteArray(outlook) + "C:Zoë 日本\r\n".toByteArray()))
        assertEquals("A:Grüße\nB:für", read("A:Grüße\n".toByteArray() + "B:für".toByteArray(outlook)))
    }

    @Test fun aFoldedLineIsJudgedAsAWhole() {
        val folded = "A:für\r\n Müller\r\n\tund Zoë\r\n"
        assertEquals(folded + "B:日本\r\n", read(folded.toByteArray(outlook) + "B:日本\r\n".toByteArray()))
    }

    @Test fun aFoldInTheMiddleOfACharacterIsJoined() {
        val text = "日本 Käse".toByteArray()
        for (fold in listOf("\r\n ", "\n\t")) {
            val split = "A:".toByteArray() + text.copyOf(1) + fold.toByteArray() + text.copyOfRange(1, text.size) + "\r\n".toByteArray()
            assertEquals("A:日本 Käse\r\n", read(split))
            assertEquals("A:日本 Käse\r\nB:für\r\n", read(split + "B:für\r\n".toByteArray(outlook)))
        }
    }

    @Test fun wholeFilesKeepTheirText() {
        val text = "A:Grüße\r\n folded €\r\n\r\nB:Zoë" + "x".repeat(20_000)
        assertEquals(text, read(text.toByteArray()))
        assertEquals(text, read(text.toByteArray(outlook)))
        assertEquals("", read(ByteArray(0)))
    }
}
