/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.content.ContentValues
import android.content.Context
import android.text.format.DateFormat
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.utils.TaskProviderHandling
import org.dmfs.tasks.contract.TaskContract.TaskLists
import org.dmfs.tasks.contract.TaskContract.Tasks
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.Date

internal object WidgetTasks {
    data class Source(val authority: String, val id: String, val uid: String, val name: String) {
        val key get() = opaqueKey(authority, uid)
    }

    data class Task(val source: Source, val id: String, val title: String, val due: LocalDate?, val repeating: Boolean) {
        val key get() = opaqueKey(source.key, id, title, due.toString())
    }

    fun lists(context: Context, options: WidgetOptions): List<Source> {
        val account = checkNotNull(options.account(context))
        val generation = checkNotNull(WidgetOptions.generation(context, account))
        val state = SystemSyncPolicy(context).read(account, generation)
        check(state != null && state.readable && state.types.getValue(SystemSyncPolicy.Type.TASKS).manual)
        val authority = checkNotNull(TaskProviderHandling.getWantedTaskSyncProvider(context)).authority
        val selection = "${TaskLists.ACCOUNT_NAME}=? AND ${TaskLists.ACCOUNT_TYPE}=? AND " +
            "${TaskLists.VISIBLE}=1 AND ${TaskLists.SYNC_ENABLED}=1 AND ${TaskLists._DELETED}=0"
        return checkNotNull(context.contentResolver.query(TaskLists.getContentUri(authority),
            arrayOf(TaskLists._ID, TaskLists._SYNC_ID, TaskLists.LIST_NAME), selection,
            arrayOf(account.name, account.type), TaskLists.LIST_NAME)).use { cursor ->
            buildList {
                while (cursor.moveToNext()) {
                    val uid = cursor.getString(1)?.takeIf(String::isNotBlank) ?: continue
                    add(Source(authority, cursor.getString(0), uid, cursor.getString(2).orEmpty()))
                }
            }
        }
    }

    private val open = "${Tasks._DELETED}=0 AND ${Tasks.IS_CLOSED}=0"

    fun rows(context: Context, options: WidgetOptions, todayOnly: Boolean): List<SuiteRow> {
        val selected = lists(context, options).filter { options.choices.isEmpty() || it.key in options.choices }
        check(selected.isNotEmpty())
        val today = LocalDate.now()
        val rows = mutableListOf<SuiteRow>()
        val format = DateFormat.getDateFormat(context)
        for (list in selected) {
            checkNotNull(context.contentResolver.query(Tasks.getContentUri(list.authority),
                arrayOf(Tasks._ID, Tasks.TITLE, Tasks.DUE, Tasks.IS_ALLDAY, Tasks.RRULE, Tasks.RDATE),
                "${Tasks.LIST_ID}=? AND $open", arrayOf(list.id), null)).use { cursor ->
                while (cursor.moveToNext()) {
                    val zone = if (cursor.getInt(3) != 0) ZoneOffset.UTC else ZoneId.systemDefault()
                    val due = if (cursor.isNull(2)) null else Instant.ofEpochMilli(cursor.getLong(2)).atZone(zone).toLocalDate()
                    if (!WidgetDates.matches(due, today, if (todayOnly) DueFilter.THROUGH_TODAY else options.due)) continue
                    val task = Task(list, cursor.getString(0), cursor.getString(1).orEmpty(), due,
                        !cursor.getString(4).isNullOrEmpty() || !cursor.getString(5).isNullOrEmpty())
                    val label = if (options.hidden || task.title.isBlank()) context.getString(R.string.widget_task) else task.title
                    val detail = due?.let {
                        val date = format.format(Date.from(it.atStartOfDay(ZoneId.systemDefault()).toInstant()))
                        if (it < today) context.getString(R.string.widget_overdue, date) else date
                    }.orEmpty()
                    rows += SuiteRow("☐ $label", detail, due?.toEpochDay() ?: Long.MAX_VALUE, task = task)
                }
            }
        }
        check(lists(context, options).containsAll(selected))
        return rows.sortedBy { it.order }
    }

    fun complete(context: Context, binding: WidgetBinding, task: Task) {
        check(!task.repeating && binding.rows(context).any { it.task == task })
        val values = ContentValues().apply {
            put(Tasks.STATUS, Tasks.STATUS_COMPLETED)
            put(Tasks.PERCENT_COMPLETE, 100)
            put(Tasks.COMPLETED, System.currentTimeMillis())
        }
        check(context.contentResolver.update(Tasks.getContentUri(task.source.authority), values,
            "${Tasks.LIST_ID}=? AND ${Tasks._ID}=? AND $open", arrayOf(task.source.id, task.id)) == 1)
    }

    fun insert(context: Context, binding: WidgetBinding, source: Source, title: String) {
        check(title.isNotBlank() && source in lists(context, binding.options(context)))
        checkNotNull(context.contentResolver.insert(Tasks.getContentUri(source.authority), ContentValues().apply {
            put(Tasks.LIST_ID, source.id.toLong())
            put(Tasks.TITLE, title)
        }))
    }
}
