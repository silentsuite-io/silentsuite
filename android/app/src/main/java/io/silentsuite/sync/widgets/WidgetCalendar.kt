/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.content.Context
import android.provider.CalendarContract.Calendars
import io.silentsuite.sync.R

/** A device calendar a widget can be limited to. */
internal data class WidgetCalendar(val id: String, val uid: String?, val title: String, val visible: Boolean = true) {
    /** Android can recreate a calendar under a new row ID, so selections are saved by collection UID. */
    val key get() = if (uid.isNullOrBlank()) id else opaqueKey(uid)

    companion object {
        /** [saved] with the row IDs that older versions stored replaced by keys. Unknown entries stay. */
        fun keys(saved: Set<String>, calendars: List<WidgetCalendar>): Set<String> =
            saved.map { entry -> calendars.firstOrNull { it.id == entry }?.key ?: entry }.toSet()

        /** The current row IDs of the calendars in [saved]. */
        fun ids(saved: Set<String>, calendars: List<WidgetCalendar>): Set<String> {
            val selected = keys(saved, calendars)
            return calendars.filter { it.key in selected }.map { it.id }.toSet()
        }

        fun read(context: Context, accountNames: List<String>): List<WidgetCalendar> {
            val selection = "${Calendars.ACCOUNT_TYPE}=? AND ${Calendars.ACCOUNT_NAME} IN (${accountNames.joinToString(",") { "?" }})"
            return checkNotNull(context.contentResolver.query(Calendars.CONTENT_URI,
                arrayOf(Calendars._ID, Calendars.NAME, Calendars.CALENDAR_DISPLAY_NAME, Calendars.VISIBLE), selection,
                (listOf(context.getString(R.string.account_type)) + accountNames).toTypedArray(),
                Calendars.CALENDAR_DISPLAY_NAME)).use { cursor ->
                buildList {
                    while (cursor.moveToNext()) add(WidgetCalendar(cursor.getString(0), cursor.getString(1),
                        cursor.getString(2).orEmpty(), cursor.getInt(3) != 0))
                }
            }
        }

        /** After an update, while the row IDs saved by the older version still match. */
        fun upgradeSelections(context: Context) {
            for (id in WidgetSettings.placedWidgets(context)) {
                val options = WidgetOptions.load(context, id)
                val account = options.account(context) ?: continue
                if (options.calendars.isEmpty()) continue
                // Without calendar access the row IDs stay as they are and keep working.
                val upgraded = runCatching { keys(options.calendars, read(context, listOf(account.name))) }.getOrNull() ?: continue
                WidgetOptions.replaceCalendars(context, id, upgraded)
            }
        }
    }
}
