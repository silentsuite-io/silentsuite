/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.importlocal

import at.bitfire.ical4android.DateUtils
import at.bitfire.ical4android.Task
import net.fortuna.ical4j.model.Date
import net.fortuna.ical4j.model.DateTime
import net.fortuna.ical4j.model.property.Due
import net.fortuna.ical4j.model.property.Status
import java.io.BufferedReader
import java.io.IOException
import java.io.Reader
import java.text.ParseException
import java.time.LocalDate
import java.time.LocalTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.time.format.ResolverStyle
import java.time.temporal.ChronoField
import java.util.Locale

/** FileImport bounds the input before dispatch. Only the guide accepts CSV. */
internal fun readGuideTasks(reader: Reader, missingUid: (String) -> String): List<Task> {
    val input = reader.buffered()
    input.mark(1)
    if (input.read() != '\uFEFF'.code) input.reset()
    val calendar = "BEGIN:VCALENDAR"
    input.mark(calendar.length + 1)
    val isCalendar = calendar.all { input.read().toChar().equals(it, ignoreCase = true) } &&
        input.read().toChar() in "\r\n"
    input.reset()
    // The iCalendar preprocessor rewinds after scanning the whole file. The short
    // header mark on the buffered reader expires on refill, even for small files.
    if (isCalendar) return Task.tasksFromReader(input.readText().reader(), missingUid)

    val header = input.csvRecord()?.map { it.trim().uppercase() } ?: invalidCsv()
    if ("TYPE" !in header || "CONTENT" !in header || header.distinct().size != header.size) invalidCsv()
    val tasks = mutableListOf<Task>()
    val occurrences = mutableMapOf<String, Int>()
    val descriptionBuffer = StringBuilder()
    var pendingType: String? = null

    // Todoist puts comments after the task. Include them in the retry ID only once the description is complete.
    fun finishTask() {
        val type = pendingType ?: return
        tasks.last().apply {
            description = descriptionBuffer.toString()
            // Count equal imported values, independent of ignored columns or unrelated rows.
            val key = listOf(type, summary, description, priority, due?.value, due?.timeZone?.id)
                .joinToString("\u0000").replace("\r\n", "\n")
            val index = occurrences.getOrDefault(key, 0)
            occurrences[key] = index + 1
            uid = missingUid("todoist\u0000$index\u0000$key")
        }
        pendingType = null
        descriptionBuffer.clear()
    }

    while (true) {
        val row = input.csvRecord() ?: break
        if (row.all { it.isBlank() }) continue
        if (row.size != header.size) invalidCsv()
        fun field(name: String) = row.getOrNull(header.indexOf(name)).orEmpty()
        val type = field("TYPE").trim().lowercase()
        if (type == "note") {
            val comment = field("CONTENT")
            if (pendingType != null && comment.isNotEmpty()) {
                if (descriptionBuffer.isNotEmpty()) descriptionBuffer.append("\n\n")
                descriptionBuffer.append(comment)
            }
            continue
        }
        finishTask()
        if (type == "section" || type == "meta") continue
        if (type != "task" && type != "completed") invalidCsv()
        if (field("CONTENT").isBlank()) invalidCsv()
        // Even a small file can expand into over a million in-memory Task objects.
        if (tasks.size >= 50_000) invalidCsv()
        pendingType = type
        descriptionBuffer.append(field("DESCRIPTION"))
        tasks += Task().apply {
            sequence = 0
            summary = field("CONTENT")
            status = if (type == "completed") Status.VTODO_COMPLETED else Status.VTODO_NEEDS_ACTION
            priority = when (field("PRIORITY").trim()) {
                "1" -> 1
                "2" -> 5
                "3" -> 9
                else -> 0
            }
            due = todoistDue(field("DATE").trim(), field("TIMEZONE").trim())
        }
    }
    finishTask()
    return tasks
}

private fun invalidCsv(): Nothing = throw IOException("Invalid task file")

/** Read one logical record, retaining line breaks inside a quoted field. */
private fun BufferedReader.csvRecord(): List<String>? {
    val fields = mutableListOf<String>()
    var ch = read()
    if (ch == -1) return null
    while (true) {
        if (fields.size >= 256) invalidCsv()
        val value = StringBuilder()
        if (ch == '"'.code) {
            while (true) {
                ch = read()
                if (ch == -1) invalidCsv()
                if (ch == '"'.code) {
                    ch = read()
                    if (ch != '"'.code) break
                }
                value.append(ch.toChar())
            }
        } else {
            while (ch != -1 && ch.toChar() !in ",\r\n") {
                if (ch == '"'.code) invalidCsv()
                value.append(ch.toChar())
                ch = read()
            }
        }
        if ('\u0000' in value || '\uFFFD' in value) invalidCsv()
        fields.add(value.toString())
        when (ch) {
            -1, '\n'.code -> return fields
            '\r'.code -> {
                if (read() != '\n'.code) invalidCsv()
                return fields
            }
            ','.code -> ch = read()
            else -> invalidCsv()
        }
    }
}

private val dateFormats = listOf(
    "uuuu-MM-dd['T'HH:mm[:ss]][ HH:mm[:ss]]", "MMM d uuuu[ H:mm]",
    // Common date-only forms accepted by the web importer's Date fallback.
    "M/d/uuuu", "MMMM d, uuuu", "MMM d, uuuu", "MMMM d uuuu"
).map { DateTimeFormatter.ofPattern(it, Locale.ENGLISH).withResolverStyle(ResolverStyle.STRICT) }
private val dueTime = DateTimeFormatter.ofPattern("HHmm'00'", Locale.ROOT)
private val knownZones by lazy { ZoneId.getAvailableZoneIds() }

private fun todoistDue(value: String, zone: String): Due? {
    if (value.isEmpty()) return null
    for (format in dateFormats) {
        val parsed = try {
            format.parse(value)
        } catch (_: DateTimeParseException) {
            continue
        }
        val date = LocalDate.from(parsed)
        if (date.year !in 1..9999) return null
        val day = date.format(DateTimeFormatter.BASIC_ISO_DATE)
        try {
            if (!parsed.isSupported(ChronoField.HOUR_OF_DAY)) return Due(Date(day))
            val time = LocalTime.from(parsed).format(dueTime)
            val tz = if (zone in knownZones) DateUtils.ical4jTimeZone(zone) else null
            return Due(DateTime("${day}T$time", tz))
        } catch (_: ParseException) {
            return null
        }
    }
    // Natural-language recurrence such as "every day" has no concrete due date.
    return null
}
