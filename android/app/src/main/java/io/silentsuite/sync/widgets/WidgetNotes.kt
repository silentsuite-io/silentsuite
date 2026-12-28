/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.accounts.Account
import android.accounts.AccountManager
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.R
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.notes.NotesLoad
import io.silentsuite.sync.ui.notes.NotesLoader
import kotlinx.coroutines.delay
import kotlinx.coroutines.withTimeoutOrNull

internal object WidgetNotes {
    data class Entry(val book: String, val name: String, val uid: String?, val title: String, val edited: Long?) {
        val key get() = opaqueKey(book, uid.orEmpty())
    }

    fun enabled(context: Context, options: WidgetOptions): Boolean {
        val account = options.account(context) ?: return false
        val generation = WidgetOptions.generation(context, account) ?: return false
        val manager = AccountManager.get(context)
        return NativeNotesCustody.webOwns(manager, account, generation) ||
            AccountSettings.notesEnabled(manager, account) && NativeNotesCustody.canWrite(manager, account, generation)
    }

    /**
     * Whether a placed note widget reads the Android copy of this row while the web editor owns Notes. Nothing else
     * reads it then, so without such a widget no copy is fetched. An unsaved placement counts while it is set up.
     */
    fun needsCopy(context: Context, account: Account, creationId: String): Boolean {
        if (!NativeNotesCustody.webOwns(AccountManager.get(context), account, creationId) ||
            account !in WidgetSettings.optedIn(context)) return false
        val key = WidgetOptions.identity(context, account) ?: return false
        val manager = AppWidgetManager.getInstance(context) ?: return false
        return listOf(WidgetKind.PINNED, WidgetKind.RECENT).any { kind ->
            manager.getAppWidgetIds(ComponentName(context, kind.provider)).any { id ->
                WidgetOptions.load(context, id).let { it.accountKey == key || it.token.isEmpty() }
            }
        }
    }

    /** Asks for new notes for the placed note widgets of the rows whose Notes the web editor owns. */
    fun requestCopies(context: Context) {
        for (account in WidgetSettings.optedIn(context)) {
            val generation = WidgetOptions.generation(context, account) ?: continue
            if (needsCopy(context, account, generation))
                NotesSyncCoordinator.request(context, account, generation, NotesSyncPolicy.Trigger.SCREEN_OPEN)
        }
    }

    /** Fetches the notes to choose from while a note widget is set up. Without a connection the last copy stays. */
    suspend fun fetchCopy(context: Context, account: Account) {
        val generation = WidgetOptions.generation(context, account) ?: return
        if (!needsCopy(context, account, generation) || NotesSyncCoordinator.request(context, account, generation,
                NotesSyncPolicy.Trigger.SCREEN) == NotesSyncPolicy.Decision.DROPPED) return
        val row = ExactAccountIdentity(account.type, account.name, generation)
        withTimeoutOrNull(20_000) {
            while (NotesSyncCoordinator.isPending(row) || NotesSyncCoordinator.isActive(row)) delay(100)
        }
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
