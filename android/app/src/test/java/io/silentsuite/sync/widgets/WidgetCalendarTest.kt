/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import org.junit.Assert.assertEquals
import org.junit.Test

class WidgetCalendarTest {
    private val home = WidgetCalendar("5", "uid-home", "Home")
    private val work = WidgetCalendar("6", "uid-work", "Work")

    @Test fun `a selected calendar stays selected when Android recreates it under a new row ID`() {
        val saved = setOf(home.key)
        assertEquals(setOf("5"), WidgetCalendar.ids(saved, listOf(home, work)))
        assertEquals(setOf("9"), WidgetCalendar.ids(saved, listOf(work, home.copy(id = "9"))))
    }

    @Test fun `row IDs saved by an older version still select and become keys`() {
        val saved = setOf("5")
        assertEquals(setOf("5"), WidgetCalendar.ids(saved, listOf(home, work)))
        val upgraded = WidgetCalendar.keys(saved, listOf(home, work))
        assertEquals(setOf(home.key), upgraded)
        assertEquals(upgraded, WidgetCalendar.keys(upgraded, listOf(home, work)))
    }

    @Test fun `a missing calendar stays in the selection without showing another one`() {
        assertEquals(setOf("7", home.key), WidgetCalendar.keys(setOf("7", home.key), listOf(work)))
        assertEquals(emptySet<String>(), WidgetCalendar.ids(setOf("7", home.key), listOf(work)))
    }

    @Test fun `a calendar without a collection UID is still selectable by row ID`() {
        val plain = WidgetCalendar("8", null, "Plain")
        assertEquals(setOf("8"), WidgetCalendar.ids(setOf(plain.key), listOf(plain, home)))
    }
}
