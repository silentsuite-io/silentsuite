/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.log

import at.bitfire.ical4android.Event
import at.bitfire.ical4android.Task
import at.bitfire.vcard4android.Contact
import com.google.gson.JsonParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.StringReader
import java.util.logging.Handler
import java.util.logging.Level
import java.util.logging.LogRecord

class LogExcerptTest {
    @get:Rule val folder = TemporaryFolder()

    private val shapes = JsonParser.parseString(File("../../contracts/problem-report.schema.json").readText()).asJsonObject
        .getAsJsonObject("\$defs").getAsJsonObject("logLine").getAsJsonArray("anyOf")
        .map { Regex(it.asJsonObject.get("pattern").asString) }

    private val messages = File("src/main/resources/log-messages.txt").readLines()
        .filter { it.isNotEmpty() && !it.startsWith("#") }

    private fun entry(message: String) = "2026-12-30 19:04:05 12 [resource.LocalContact] $message"

    private fun assertOnTheWire(lines: List<String>) = lines.forEach { line ->
        assertTrue(line, shapes.any { it.matches(line) })
    }

    /** Everything [work] writes with verbose logging on, as the log file holds it. */
    private fun logged(work: () -> Unit): String {
        val text = StringBuilder()
        val handler = object : Handler() {
            override fun publish(record: LogRecord) { synchronized(text) { text.append(PlainTextFormatter.DEFAULT.format(record)) } }
            override fun flush() = Unit
            override fun close() = Unit
        }.apply { level = Level.ALL }
        val root = java.util.logging.Logger.getLogger("")
        val level = root.level
        root.level = Level.ALL
        root.addHandler(handler)
        try {
            work()
        } finally {
            root.removeHandler(handler)
            root.level = level
        }
        return text.toString()
    }

    private fun assertNoCanary(text: String) =
        text.lineSequence().forEach { assertFalse(it, it.contains("canary", ignoreCase = true)) }

    @Test
    fun everyListedMessageIsSentAsWrittenAndFitsTheContract() {
        assertEquals(messages.sorted().distinct().size, messages.size)
        for (message in messages) for (name in listOf("java.io.IOException", "no-active-calendar",
            "io.silentsuite.sync.ui.setup.LoginFailureMessagePolicy\$ClientCertificateFailure", "a.B$".padEnd(121, 'x'))) {
            val written = message.replace("{n}", "1234567").replace("{b}", "true").replace("{c}", name)
            val sent = LogExcerpt.line(entry(written))
            assertEquals(entry(written.replace('$', '.')), sent)
            assertOnTheWire(listOf(sent!!))
        }
    }

    @Test
    fun everyFixedMessageInTheSourceIsListed() {
        val call = Regex("""\blog\.(?:log|info|warning|severe|fine|finer|finest|config)\(\s*(?:(?:java\.util\.logging\.)?Level\.[A-Z]+,\s*)?"((?:[^"\\$]|\\.)*)"\s*[,)]""")
        val missing = listOf("app", "vcard4android", "ical4android", "cert4android").flatMap { module ->
            File("../$module/src/main/java").walk().filter { it.extension == "kt" || it.extension == "java" }
                .flatMap { file -> call.findAll(file.readText()).map { it.groupValues[1] } }
        }.filter { it.isNotEmpty() && it !in messages }.distinct()
        assertEquals("add these to log-messages.txt", emptyList<String>(), missing)
    }

    @Test
    fun onlyKnownWordingAndShapesAreKept() {
        for (text in listOf("Contact Canary Name saved", "Adding local event resource Canary", "Fixed entries: 12345678",
            "Import entry failed: canary@example.org", "Import entry failed: 0a1b2c canary", "Sync phase: "))
            assertEquals(entry("(text withheld)"), LogExcerpt.line(entry(text)))
        assertEquals("EXCEPTION java.io.IOException", LogExcerpt.line("EXCEPTION java.io.IOException"))
        assertEquals("Caused by: (other)", LogExcerpt.line("Caused by: canary.Name"))
        assertEquals("EXCEPTION (other)", LogExcerpt.line("EXCEPTION java.io.IOException: canary"))
        assertEquals("  at io.silentsuite.sync.App.onCreate(App.kt:12)", LogExcerpt.line("\tat io.silentsuite.sync.App.onCreate(App.kt:12)"))
        for (line in listOf("", "Canary", "\tPARAMETER #0 = <redacted String>", "\tat canary.Name.of(Item.kt:1)",
            "BEGIN:VCARD", " " + entry("Adding local calendar"), "[LocalContact] Adding local calendar"))
            assertNull(line, LogExcerpt.line(line))
    }

    @Test
    fun parsedItemsLeaveNoValueInTheLogOrTheExcerpt() {
        val card = """
            BEGIN:VCARD
            VERSION:4.0
            UID:canary uid %%
            FN:Canary Name
            N:Canary;Name;;;
            NICKNAME:canary
            ORG:Canary Org;Canary Unit
            TITLE:Canary title
            TEL;TYPE=canary;VALUE=uri:tel:+1-canary
            EMAIL;TYPE=canary:canary@example.org
            ADR;LABEL="Canary street":;;Canary street;Canary town;;12345;Canary land
            URL:http://canary example/%%
            IMPP:canary:canary
            BDAY:canary
            ANNIVERSARY:canary
            PHOTO:canary
            KEY:canary
            GEO:canary
            RELATED;TYPE=canary;VALUE=text:canary
            CATEGORIES:Canary label
            NOTE:canary note\nsecond canary line
            X-CANARY;X=canary:canary
            canary broken line
            END:VCARD
        """.trimIndent().replace("\n", "\r\n") + "\r\n"
        fun calendar(component: String) = """
            BEGIN:VCALENDAR
            VERSION:2.0
            PRODID:canary
            X-WR-CALNAME:Canary calendar
            $component
            END:VCALENDAR
        """.trimIndent().lines().joinToString("\r\n", postfix = "\r\n") { it.trim() }
        fun event(time: String, more: String = "") = calendar("""
            BEGIN:VEVENT
            UID:canary-event
            DTSTAMP:20261230T100000Z
            $time
            SUMMARY:Canary meeting
            LOCATION:Canary place
            DESCRIPTION:canary\ncanary
            ORGANIZER;CN=Canary:mailto:canary@example.org
            ATTENDEE;CN=Canary:mailto:canary@example.org
            URL:http://canary example/%%
            COLOR:canary
            CATEGORIES:canary
            X-CANARY:canary
            $more
            END:VEVENT
        """)
        fun task(more: String) = calendar("""
            BEGIN:VTODO
            UID:canary-task
            DTSTAMP:20261230T100000Z
            SUMMARY:Canary task
            DESCRIPTION:canary
            LOCATION:canary
            COLOR:canary
            CATEGORIES:canary
            URL:http://canary example/%%
            RELATED-TO:canary
            X-CANARY:canary
            $more
            END:VTODO
        """)
        val foreign = java.util.logging.Logger.getLogger("ezvcard")
        val text = logged {
            // A part that cannot be read may fail. What counts is what it wrote.
            runCatching { Contact.fromReader(StringReader(card), null) }
            runCatching { Contact.fromReaderLenient(StringReader(card.replace("END:VCARD", "canary")), null) }
            for (data in listOf(
                event("DTSTART;TZID=Canary/Zone:20261230T100000\nDTEND;TZID=Canary/Zone:20261230T090000"),
                event("DTSTART;VALUE=DATE:20261230", "RRULE:FREQ=DAILY;COUNT=3\nEXDATE:20261231T100000Z\nDURATION:canary"),
                event("DTSTART:20261230T100000Z", "GEO:canary;canary\nRRULE:FREQ=CANARY"),
                event("DTSTART:20261230T100000Z", "RECURRENCE-ID;VALUE=DATE:20261230"),
                event("DTSTART:canary"),
            )) runCatching { Event.eventsFromReader(StringReader(data)) }
            for (data in listOf(task("DUE;TZID=Canary/Zone:20261230T100000"), task("GEO:1.5;2.5\nDUE:canary"), task("PRIORITY:canary")))
                runCatching { Task.tasksFromReader(StringReader(data)) }
            foreign.warning("Skipped canary\n2026-12-30 19:04:05 12 [Fake] Adding local calendar")
            Logger.log.log(Level.WARNING, "Import entry failed: {0}", arrayOf("canary"))
            Logger.log.log(Level.WARNING, "Adding local calendar",
                IllegalStateException("canary message", IllegalArgumentException("canary cause")).apply { addSuppressed(Exception("canary")) })
        }
        assertTrue(text, text.contains("Parsing iCalendar stream"))
        assertNoCanary(text)
        val excerpt = LogExcerpt.of(text.lineSequence())
        assertTrue(excerpt.isNotEmpty())
        assertNoCanary(excerpt.joinToString("\n"))
        assertOnTheWire(excerpt)
    }

    @Test
    fun aValueWrittenByMistakeNeverReachesTheExcerpt() {
        val text = logged {
            for (value in listOf("canary@example.org", "Canary\nBEGIN:VCARD\nFN:Canary", "https://canary.example.org/",
                "x\r\n2026-12-30 19:04:05 12 [Canary] Adding local calendar", "\tat io.silentsuite.Canary.of(Canary.kt:1)"))
                Logger.log.info("Uploading $value")
        }
        val excerpt = LogExcerpt.of(text.lineSequence())
        assertEquals(5, excerpt.size)
        assertTrue(excerpt.toString(), excerpt.all { it.endsWith("(text withheld)") })
        assertNoCanary(excerpt.joinToString("\n"))
    }

    @Test
    fun onlyTheNewestPartIsReadAndSent() {
        val older = folder.newFile().apply { writeText((1..500).joinToString("\n") { entry("Fixed entries: $it") } + "\n") }
        val newer = folder.newFile().apply { writeText((501..700).joinToString("\n") { entry("Fixed entries: $it") } + "\n") }
        val excerpt = LogExcerpt.read(listOf(older, newer))
        assertTrue(excerpt.size <= LogExcerpt.MAX_LINES)
        assertTrue(excerpt.sumOf { it.length + 1 } <= LogExcerpt.MAX_BYTES)
        assertEquals(entry("Fixed entries: 700"), excerpt.last())
        assertEquals((701 - excerpt.size..700).map { entry("Fixed entries: $it") }, excerpt)

        val large = folder.newFile().apply {
            writeText("canary".repeat(200_000) + "\n" + entry("Adding local calendar") + "\n")
        }
        assertEquals(listOf(entry("Adding local calendar")), LogExcerpt.read(listOf(large)))
        assertEquals(emptyList<String>(), LogExcerpt.read(listOf(folder.newFile())))
    }
}
