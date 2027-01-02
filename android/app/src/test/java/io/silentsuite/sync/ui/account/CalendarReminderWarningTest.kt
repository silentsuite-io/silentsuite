/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.account

import io.silentsuite.sync.ui.account.SystemAppActions.calendarReminderWarning
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CalendarReminderWarningTest {
    @Test fun calendarStorageAloneCannotDeliverReminders() {
        val provider = SystemAppActions.reminderReceiverPackage("com.android.providers.calendar", exported = false)
        val handlers = setOfNotNull(provider)
        for (sdk in listOf(32, 33)) {
            assertEquals("missing", calendarReminderWarning(handlers, sdk, { false }) { true })
        }
        assertEquals("alerts", SystemAppActions.reminderReceiverPackage("alerts", exported = true))
    }

    @Test fun missingCalendarDoesNotRequireNotificationAccess() {
        assertEquals("missing", calendarReminderWarning(emptySet(), 32, { error("No handler") }) { error("No handler") })
        assertNull(calendarReminderWarning(setOf("calendar"), 32, { true }) { error("Permission unavailable") })
    }

    @Test fun permittedAlertReceiverWithoutACalendarToOpenDoesNotConfirmDelivery() {
        val receivers = setOf("com.android.calendar", "com.android.providers.calendar")
        assertEquals("uncertain", calendarReminderWarning(receivers, 37, { false }) { it != "com.android.calendar" })
        assertEquals("uncertain", calendarReminderWarning(receivers, 32, { false }) { error("Permission unavailable") })
        assertEquals("blocked", calendarReminderWarning(receivers, 33, { false }) { true })
    }

    @Test fun calendarAndAlertReceiverCanBeSeparatePackages() {
        val apps = setOf("calendar", "alerts")
        assertNull(calendarReminderWarning(apps, 33, { it == "calendar" }) { it == "calendar" })
        assertNull(calendarReminderWarning(apps, 33, { it == "calendar" }) { it == "alerts" })
        assertEquals("blocked", calendarReminderWarning(apps, 33, { true }) { true })
        assertNull(calendarReminderWarning(setOf("calendar"), 33, { true }) { false })
    }
}
