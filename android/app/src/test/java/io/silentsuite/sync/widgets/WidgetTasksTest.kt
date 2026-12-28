/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import io.silentsuite.sync.R
import org.junit.Assert.assertEquals
import org.junit.Test

class WidgetTasksTest {
    private val single = WidgetTasks.Row("1", "Single", 100, allDay = false, repeating = false)
    private val master = WidgetTasks.Row("2", "Weekly", 100, allDay = false, repeating = true)

    @Test fun `a repeating task is due at its current occurrence and not at its first one`() {
        assertEquals(listOf(single, master.copy(due = 900)),
            WidgetTasks.currentRows(listOf(single, master), mapOf("1" to 100L, "2" to 900L)))
        assertEquals(listOf(master.copy(due = null)), WidgetTasks.currentRows(listOf(master), mapOf("2" to null)))
    }

    @Test fun `a repeating task without an open occurrence of its own is not listed as overdue`() {
        assertEquals(listOf(single), WidgetTasks.currentRows(listOf(single, master), mapOf("1" to 100L)))
    }

    @Test fun `tasks kept in the app say so, anything else stays unavailable`() {
        assertEquals(R.string.widget_tasks_in_app, WidgetTasks.unavailable(WidgetTasks.InAppOnly()))
        assertEquals(R.string.widget_source_unavailable, WidgetTasks.unavailable(IllegalStateException()))
        assertEquals(R.string.widget_source_unavailable, WidgetTasks.unavailable(null))
    }

    @Test fun `a provider without occurrences keeps the stored due date`() {
        assertEquals(listOf(single, master), WidgetTasks.currentRows(listOf(single, master), null))
    }
}
