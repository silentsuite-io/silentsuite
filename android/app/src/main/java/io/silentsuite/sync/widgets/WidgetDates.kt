/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import java.time.LocalDate
import java.time.MonthDay
import java.time.temporal.ChronoUnit

internal enum class DueFilter { ALL, THROUGH_TODAY, OVERDUE, TODAY, UNDATED }

internal object WidgetDates {
    fun matches(due: LocalDate?, today: LocalDate, filter: DueFilter) = when (filter) {
        DueFilter.ALL -> true
        DueFilter.THROUGH_TODAY -> due != null && due <= today
        DueFilter.OVERDUE -> due != null && due < today
        DueFilter.TODAY -> due == today
        DueFilter.UNDATED -> due == null
    }

    fun birthday(value: String, today: LocalDate): Long? {
        val date = runCatching {
            if (value.startsWith("--")) MonthDay.parse(value) else MonthDay.from(LocalDate.parse(value))
        }.getOrNull() ?: return null
        // MonthDay observes leap birthdays on February 28 in non-leap years.
        val next = date.atYear(today.year).takeUnless { it < today } ?: date.atYear(today.year + 1)
        return ChronoUnit.DAYS.between(today, next)
    }
}
