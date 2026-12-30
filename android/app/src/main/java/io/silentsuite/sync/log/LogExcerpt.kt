/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.log

import java.io.File
import java.io.RandomAccessFile

/**
 * The end of the log in the form that may leave the phone: `log` in contracts/problem-report.schema.json.
 *
 * Nothing is searched for and removed here. A line is rebuilt only when it has a known shape, and a
 * message only when its exact wording is listed in log-messages.txt, which holds texts from our own
 * source. Any other message becomes "(text withheld)" but keeps its time and class; any other line is
 * dropped. A log message added later is therefore withheld until it is listed there.
 *
 * Plain Kotlin without Android calls, so the JVM tests run the real filter.
 */
internal object LogExcerpt {
    const val MAX_LINES = 500
    const val MAX_BYTES = 32 * 1024
    /** Withheld lines and stack traces shrink, so more is read than sent. */
    private const val MAX_READ_BYTES = 256 * 1024

    private const val PACKAGES = "io\\.silentsuite|at\\.bitfire|com\\.etebase|android|androidx|com\\.android|" +
        "com\\.google\\.android|java|javax|kotlin|kotlinx|okhttp3|okio|dalvik|libcore|sun|jdk|org\\.json|org\\.conscrypt|" +
        "org\\.apache|org\\.dmfs|net\\.fortuna|ezvcard"
    private val entry = Regex("""([0-9]{4}-[0-9]{2}-[0-9]{2} [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{1,9} \[[A-Za-z0-9_.$-]{1,160}\] )(.*)""")
    private val exception = Regex("""(EXCEPTION|Caused by:|Suppressed:) (.*)""")
    private val type = Regex("(?:$PACKAGES)(?:\\.[A-Za-z0-9_$-]+){1,10}")
    private val frame = Regex("\tat ((?:$PACKAGES)(?:\\.[A-Za-z0-9_$<>-]+){1,12}\\([A-Za-z0-9_.$ -]{0,80}(?::[0-9]{1,6})?\\))")

    // {n}: a count, {b}: true or false, {c}: a name from code, such as an exception type. Only the code that wrote
    // the listed text can have filled them, because an entry never spans two lines.
    private val placeholders = mapOf(
        "{n}" to "[0-9]{1,7}", "{b}" to "(?:true|false)", "{c}" to "[A-Za-z][A-Za-z0-9_.$-]{0,120}",
    )
    private val placeholder = Regex("\\{[nbc]\\}")
    private val listed: Pair<Set<String>, List<Regex>> by lazy {
        val (patterns, fixed) = checkNotNull(javaClass.getResourceAsStream("/log-messages.txt")).bufferedReader()
            .useLines { lines -> lines.filter { it.isNotEmpty() && !it.startsWith("#") }.toList() }
            .partition(placeholder::containsMatchIn)
        fixed.toSet() to patterns.map { text ->
            val between = placeholder.split(text).map(Regex::escape)
            val filled = placeholder.findAll(text).map { placeholders.getValue(it.value) }.toList()
            Regex(between.reduceIndexed { index, all, next -> all + filled[index - 1] + next })
        }
    }

    private fun message(text: String): String {
        val (fixed, patterns) = listed
        // The contract takes no "$" in a message, and one refused line refuses the whole log. A nested class has one in its name.
        return if (text in fixed || patterns.any { it.matches(text) }) text.replace('$', '.') else PlainTextFormatter.WITHHELD
    }

    fun line(raw: String): String? {
        entry.matchEntire(raw)?.let { return it.groupValues[1] + message(it.groupValues[2]) }
        frame.matchEntire(raw)?.let { return "  at " + it.groupValues[1] }
        return exception.matchEntire(raw)?.let {
            it.groupValues[1] + " " + it.groupValues[2].takeIf(type::matches).let { name -> name ?: "(other)" }
        }
    }

    /** The newest lines that fit, oldest first. */
    fun of(lines: Sequence<String>): List<String> {
        val kept = ArrayDeque<String>()
        var bytes = 0
        for (line in lines.mapNotNull(::line)) {
            kept += line
            bytes += line.length + 1
            while (kept.size > MAX_LINES || bytes > MAX_BYTES) bytes -= kept.removeFirst().length + 1
        }
        return kept
    }

    /** [files] in the order they were written. A crash is in the file before the current one. */
    fun read(files: List<File>): List<String> = of(files.asSequence().flatMap { file ->
        RandomAccessFile(file, "r").use {
            val start = (it.length() - MAX_READ_BYTES).coerceAtLeast(0)
            it.seek(start)
            val bytes = ByteArray((it.length() - start).toInt())
            it.readFully(bytes)
            // The first line of a cut file is a fragment.
            bytes.toString(Charsets.UTF_8).lineSequence().drop(if (start > 0) 1 else 0)
        }
    })
}
