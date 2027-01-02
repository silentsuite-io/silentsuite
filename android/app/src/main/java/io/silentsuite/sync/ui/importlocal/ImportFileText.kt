/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.importlocal

import java.io.Reader
import java.io.StringReader
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import okio.Buffer
import okio.BufferedSource

/**
 * An import file's text: UTF-8, except lines that are not valid UTF-8, which are read as
 * Windows-1252 (older Outlook files). Judged line by line because merged files mix both.
 * The same rule as the web app's read-import-text.ts.
 */
internal class ImportFileText(private val source: BufferedSource) : Reader() {
    private val utf8 = Charsets.UTF_8.newDecoder()  // reports malformed input instead of replacing it
    private var line = StringReader("")

    override fun read(buffer: CharArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        while (true) {
            val count = line.read(buffer, offset, length)
            if (count != -1) return count
            if (source.exhausted()) return -1
            val bytes = logicalLine()
            line = StringReader(decode(bytes) ?: decode(joinSplitCharacters(bytes)) ?: String(bytes, WINDOWS_1252))
        }
    }

    override fun close() = source.close()

    /** A content line together with its folded continuation lines and line ends. */
    private fun logicalLine(): ByteArray {
        val bytes = Buffer()
        do {
            val end = source.indexOf(LF)
            if (end == -1L) bytes.writeAll(source) else bytes.write(source, end + 1)
        } while (!source.exhausted() && isFold(source.buffer[0]))
        return bytes.readByteArray()
    }

    private fun decode(bytes: ByteArray): String? =
        try {
            utf8.decode(ByteBuffer.wrap(bytes)).toString()
        } catch (e: CharacterCodingException) {
            null
        }

    /**
     * Older apps fold lines after a number of bytes, which can split a UTF-8 character. Only those
     * folds are joined here; the parsers join the rest.
     */
    private fun joinSplitCharacters(bytes: ByteArray): ByteArray {
        val joined = Buffer()
        var i = 0
        while (i < bytes.size) {
            val lf = if (bytes[i] == CR) i + 1 else i
            val folded = lf + 2 < bytes.size && bytes[lf] == LF && isFold(bytes[lf + 1])
            // Bytes of a split character have their highest bit set; its later ones start with 10.
            if (folded && i > 0 && bytes[i - 1] < 0 && bytes[lf + 2].toInt() and 0xc0 == 0x80) i = lf + 2
            else joined.writeByte(bytes[i++].toInt())
        }
        return joined.readByteArray()
    }

    private companion object {
        val WINDOWS_1252 = charset("windows-1252")
        const val LF: Byte = 0x0a
        const val CR: Byte = 0x0d
        fun isFold(byte: Byte) = byte.toInt() == 0x20 || byte.toInt() == 0x09
    }
}
