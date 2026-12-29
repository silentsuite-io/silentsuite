package io.silentsuite.sync.ui.notes

import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The names in a notebook picker ([pickerName]) come from other accounts too, so a name must not be able to reorder what
 * stands beside it or push it to another line.
 */
class PickerNameTest {
    /** The characters for [codes], built from code points so no special character sits in this source. */
    private fun chars(vararg codes: Int) = codes.joinToString("") { it.toChar().toString() }

    private val bidiControls = listOf(0x061C, 0x200E, 0x200F) + (0x202A..0x202E) + (0x2066..0x2069)
    private val lineBreaks = listOf(0x0A, 0x0B, 0x0C, 0x0D, 0x85, 0x2028, 0x2029)

    @Test fun `every bidirectional control is taken out of a name`() {
        for (code in bidiControls) {
            assertEquals("U+%04X".format(code), "Work", pickerName("Wo" + chars(code) + "rk"))
        }
        assertEquals("an override around the whole name", "Team", pickerName(chars(0x202E) + "Team" + chars(0x202C)))
    }

    @Test fun `each run of line breaks becomes one space, and none is left at either end`() {
        for (code in lineBreaks) {
            assertEquals("U+%04X".format(code), "Team notes", pickerName("Team" + chars(code) + "notes"))
        }
        assertEquals("Team notes", pickerName(chars(0x0D, 0x0A, 0x0D, 0x0A) + "Team" + chars(0x0D, 0x0A, 0x2028) + "notes" + chars(0x0A)))
        assertEquals("a control between breaks", "Team notes", pickerName("Team" + chars(0x0A, 0x202E, 0x0A) + "notes"))
    }

}
