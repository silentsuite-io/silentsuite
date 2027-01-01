/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.account

import io.silentsuite.sync.ui.account.SystemAppActions.calendarReminderWarning
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CalendarReminderWarningTest {
    @Test fun missingCalendarDoesNotRequireNotificationAccess() {
        assertEquals("missing", calendarReminderWarning(emptySet(), 32) { error("No handler") })
        assertNull(calendarReminderWarning(setOf("calendar"), 32) { error("Permission unavailable") })
    }

    @Test fun everyPossibleHandlerMustBeBlocked() {
        val apps = setOf("calendar", "alerts")
        assertNull(calendarReminderWarning(apps, 33) { it == "calendar" })
        assertEquals("blocked", calendarReminderWarning(apps, 33) { true })
    }
}
