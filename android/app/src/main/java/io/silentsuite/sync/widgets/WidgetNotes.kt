/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.R
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.ui.notes.NotesLoad
import io.silentsuite.sync.ui.notes.NotesLoader

internal object WidgetNotes {
    data class Entry(val book: String, val name: String, val uid: String?, val title: String, val edited: Long?) {
        val key get() = opaqueKey(book, uid.orEmpty())
    }

    fun enabled(context: Context, options: WidgetOptions): Boolean {
        val account = options.account(context) ?: return false
        val generation = WidgetOptions.generation(context, account) ?: return false
        val manager = AccountManager.get(context)
        return AccountSettings.notesEnabled(manager, account) && NativeNotesCustody.canWrite(manager, account, generation)
    }

    fun read(context: Context, options: WidgetOptions, books: Boolean = false): List<Entry> {
        check(enabled(context, options))
        val account = checkNotNull(options.account(context))
        val generation = checkNotNull(WidgetOptions.generation(context, account))
        val overview = NotesLoader.notebooks(context, account, generation)
        check(overview is NotesLoad.Loaded)
        val data = overview.value
        check(!data.failed && !data.pendingUnreadable && !data.discardStopped)
        val entries = data.notebooks.flatMap { book ->
            val result = NotesLoader.notebook(context, account, generation, book.uid)
            check(result is NotesLoad.Loaded)
            val contents = result.value
            check(contents.pending == null && !contents.discardUnfinished)
            if (books) {
                if (contents.writable) listOf(Entry(book.uid, book.name, null, "", null)) else emptyList()
            } else contents.notes.map {
                Entry(book.uid, book.name, it.uid, it.title.ifBlank { context.getString(R.string.widget_note) }, it.editedAt)
            }
        }
        check(enabled(context, options))
        return entries.sortedByDescending { it.edited }
    }

    fun rows(context: Context, options: WidgetOptions, pinned: Boolean): List<SuiteRow> {
        val entries = read(context, options).filter {
            if (pinned) it.key == options.choices.singleOrNull()
            else options.choices.isEmpty() || opaqueKey(it.book) in options.choices
        }
        if (pinned && entries.isEmpty()) return listOf(SuiteRow(context.getString(R.string.widget_choose_again)))
        return entries.map {
            if (options.hidden) SuiteRow(context.getString(R.string.widget_note), note = it)
            else SuiteRow(it.title, it.name, note = it)
        }
    }
}
