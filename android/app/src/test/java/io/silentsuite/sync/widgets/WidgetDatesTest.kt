/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.LocalDate

class WidgetDatesTest {
    @Test fun todayIncludesOverdueAndTodayButNeverUndatedOrFutureTasks() {
        val today = LocalDate.of(2026, 12, 31)
        val dates = listOf(today.minusDays(1), today, today.plusDays(1), null)
        fun matching(filter: DueFilter) = dates.filter { WidgetDates.matches(it, today, filter) }
        assertEquals(dates.take(2), matching(DueFilter.THROUGH_TODAY))
        assertEquals(listOf(today), matching(DueFilter.TODAY))
        assertEquals(dates.take(1), matching(DueFilter.OVERDUE))
        assertEquals(listOf(null), matching(DueFilter.UNDATED))
        assertEquals(dates, matching(DueFilter.ALL))
    }

    @Test fun yearlessAndDatedBirthdaysRollAtLocalMidnight() {
        val today = LocalDate.of(2026, 12, 31)
        assertEquals(0L, WidgetDates.birthday("--12-31", today))
        assertEquals(1L, WidgetDates.birthday("1990-01-01", today))
        assertEquals(364L, WidgetDates.birthday("--12-31", today.plusDays(1)))
        assertNull(WidgetDates.birthday("--02-30", today))
    }

    @Test fun leapBirthdaysUseTheLastDayOfFebruary() {
        assertEquals(0L, WidgetDates.birthday("--02-29", LocalDate.of(2027, 2, 28)))
        assertEquals(1L, WidgetDates.birthday("--02-29", LocalDate.of(2028, 2, 28)))
    }
}
