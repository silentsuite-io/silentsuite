/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.content.Context
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.ExactAccountIdentity
import org.json.JSONObject
import java.util.UUID

/** One bounded page. The WebView never chooses a profile name, owner or generation. */
internal class WebDataReview private constructor(
    private val copies: List<WebCalendarProfile>,
    private val offset: Int,
    private val notes: Boolean,
) {
    val id = UUID.randomUUID().toString()
    private val selected get() = copies[offset]
    val kept get() = selected.state == WebCalendarProfileState.KEPT

    fun page() = JSONObject().put("offer", id).put("kept", kept).put("notes", notes)
        .put("more", offset < copies.lastIndex)

    fun warning(context: Context, row: ExactAccountIdentity) = buildString {
        appendLine(context.getString(R.string.web_settings_account_scope, row.name))
        if (kept) {
            appendLine(context.getString(R.string.web_calendar_earlier_data, row.name))
            appendLine("($offset / ${copies.lastIndex})")
            appendLine(context.getString(R.string.web_calendar_kept_delete_current))
        }
        if (notes) append(context.getString(R.string.web_notes_delete_warning))
        else if (!kept) append(context.getString(R.string.web_calendar_choice_body))
    }

    fun current(row: ExactAccountIdentity, profile: String): Boolean {
        val latest = read(row, profile, offset) ?: return false
        return latest.copies == copies && latest.notes == notes
    }

    fun delete(row: ExactAccountIdentity, profile: String): Boolean {
        if (!current(row, profile)) return false
        val calendar = WebCalendar.get()
        if (kept) return calendar.deleteKept(selected.offer())
        // Enter the ledger's asking state only after consent. Cancel/Back cannot strand a writer.
        val choice = calendar.beginChoice(row, selected.offer()) ?: return false
        return calendar.settleChoice(choice, delete = true) != null
    }

    companion object {
        fun read(row: ExactAccountIdentity, profile: String, offset: Int): WebDataReview? {
            val calendar = WebCalendar.get()
            val active = calendar.enabledProfile(row)?.takeIf {
                it.name == profile && it.state == WebCalendarProfileState.ACTIVE
            } ?: return null
            val records = calendar.records() ?: return null
            if (active !in records) return null
            // Admission requires a live writer. Reopening kept data is possible only after it closes,
            // through the existing recovery prompt with separate sign-in confirmation.
            val copies = listOf(active) + records.filter { it.state == WebCalendarProfileState.KEPT && it.sameAccount(row) }
            val selected = copies.getOrNull(offset) ?: return null
            return WebDataReview(copies, offset, calendar.notesLossWarning(selected))
        }
    }
}
