package io.silentsuite.sync.ui.notes

/** Unicode's Bidi_Control characters: the marks, embeddings, overrides and isolates that reorder the text around them. */
private val BIDI_CONTROLS: Set<Int> = setOf(0x061C, 0x200E, 0x200F) + (0x202A..0x202E) + (0x2066..0x2069)

/** Line feed, vertical tab, form feed, carriage return, next line, and the line and paragraph separators. */
private val LINE_BREAKS: Set<Int> = setOf(0x0A, 0x0B, 0x0C, 0x0D, 0x85, 0x2028, 0x2029)

/** [name] with every bidirectional control taken out and each run of line breaks made one space, trimmed. */
internal fun pickerName(name: String): String {
    val line = StringBuilder(name.length)
    var lineBreak = false
    for (c in name) {
        when (c.code) {
            in BIDI_CONTROLS -> Unit
            in LINE_BREAKS -> lineBreak = true
            else -> {
                if (lineBreak && line.isNotEmpty()) line.append(' ')
                lineBreak = false
                line.append(c)
            }
        }
    }
    return line.toString().trim()
}
