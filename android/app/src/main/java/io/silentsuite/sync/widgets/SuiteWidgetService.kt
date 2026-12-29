/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Binder
import android.os.SystemClock
import android.text.format.DateFormat
import android.view.View
import android.widget.RemoteViews
import android.widget.RemoteViewsService
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.widget.month.MonthGrid
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.temporal.TemporalAdjusters
import java.util.Date

internal data class SuiteRow(
    val title: String,
    val detail: String = "",
    val order: Long = 0,
    val countdown: Long? = null,
    val phone: WidgetContacts.Person? = null,
    val date: LocalDate? = null,
    val create: String? = null,
    val task: WidgetTasks.Task? = null,
    val note: WidgetNotes.Entry? = null,
) {
    val key get() = create ?: task?.key ?: note?.key ?: phone?.key ?: date?.toString()
}

internal data class WidgetBinding(val id: Int, val token: String) {
    fun options(context: Context): WidgetOptions {
        val value = WidgetOptions.load(context, id)
        check(token.isNotBlank() && token == value.token && value.account(context) != null)
        return value
    }

    fun rows(context: Context): List<SuiteRow> {
        val options = options(context)
        val kind = checkNotNull(WidgetKind.placed(context, id))
        val rows = when (kind) {
            WidgetKind.TASKS -> listOf(SuiteRow(context.getString(R.string.widget_add_task), create = "task")) +
                WidgetTasks.rows(context, options, false)
            WidgetKind.TODAY -> {
                val unavailable = context.getString(R.string.widget_source_unavailable)
                val events = runCatching { calendar(context, options, kind) }
                    .getOrElse { listOf(SuiteRow(unavailable, context.getString(R.string.widget_agenda_title))) }
                val tasks = runCatching { WidgetTasks.rows(context, options, true) }
                    .getOrElse { listOf(SuiteRow(context.getString(WidgetTasks.unavailable(it)), context.getString(R.string.widget_tasks))) }
                events + tasks
            }
            WidgetKind.PINNED -> WidgetNotes.rows(context, options, true)
            WidgetKind.RECENT -> listOf(SuiteRow(context.getString(R.string.widget_add_note), create = "note")) +
                WidgetNotes.rows(context, options, false)
            WidgetKind.QUICK -> quickActions(context, options).filter { (key, _) ->
                options.choices.isEmpty() || key in options.choices
            }.map { (key, title) -> SuiteRow("+ $title", create = key) }
            WidgetKind.WEEK, WidgetKind.NEXT -> calendar(context, options, kind)
            WidgetKind.FAVORITES, WidgetKind.BIRTHDAYS -> WidgetContacts.rows(context, options, kind == WidgetKind.FAVORITES)
            else -> error("Unsupported widget")
        }
        check(options == this.options(context))
        return rows.ifEmpty { listOf(SuiteRow(context.getString(R.string.widget_none))) }
    }

    private fun calendar(context: Context, options: WidgetOptions, kind: WidgetKind): List<SuiteRow> {
        val locale = context.resources.configuration.locales[0]
        val zone = ZoneId.systemDefault()
        val now = Instant.now()
        val today = now.atZone(zone).toLocalDate()
        val week = kind == WidgetKind.WEEK
        val start = if (week) today.with(TemporalAdjusters.previousOrSame(MonthGrid.firstDay(locale))) else today
        val result = WidgetEventReader.read(context, start, if (week) 7 else if (kind == WidgetKind.TODAY) 1 else 62, zone, options)
        check(result.state == WidgetSettings.State.READY && !result.failed)
        val time = DateFormat.getTimeFormat(context)
        val format = DateTimeFormatter.ofPattern(DateFormat.getBestDateTimePattern(locale, "EEE MMM d"), locale)
        fun title(event: WidgetEvent) = if (options.hidden) context.getString(R.string.widget_private_event)
            else event.title.ifBlank { context.getString(R.string.widget_untitled) }.take(100)
        fun label(event: WidgetEvent, date: LocalDate) = if (event.allDay) context.getString(R.string.widget_all_day)
            else time.format(Date(WidgetEvents.timedRange(event, date, zone).first))
        if (kind == WidgetKind.TODAY) return result.days.single().events.map {
            SuiteRow(title(it), label(it, today), date = today)
        }
        if (week) return result.days.flatMap { day ->
            val heading = day.date.format(format)
            day.events.map { SuiteRow(title(it), "$heading · ${label(it, day.date)}", date = day.date) }
                .ifEmpty { listOf(SuiteRow("—", heading, date = day.date)) }
        }
        for (day in result.days) for (event in day.events) {
            val begin = if (event.allDay) Instant.ofEpochMilli(event.begin).atZone(java.time.ZoneOffset.UTC)
                .toLocalDate().atStartOfDay(zone).toInstant().toEpochMilli() else event.begin
            if (begin <= now.toEpochMilli()) continue
            return listOf(SuiteRow(title(event), "${day.date.format(format)} · ${label(event, day.date)}",
                countdown = begin, date = day.date))
        }
        return emptyList()
    }

    companion object {
        fun quickActions(context: Context, options: WidgetOptions): List<Pair<String, String>> {
            val account = checkNotNull(options.account(context))
            val state = SystemSyncPolicy(context).read(account, checkNotNull(WidgetOptions.generation(context, account)))
            check(state != null && state.readable)
            return buildList {
                if (state.types.getValue(SystemSyncPolicy.Type.TASKS).manual)
                    add("task" to context.getString(R.string.widget_add_task))
                if (WidgetNotes.enabled(context, options)) add("note" to context.getString(R.string.widget_add_note))
                if (state.types.getValue(SystemSyncPolicy.Type.CALENDAR).manual)
                    add("event" to context.getString(R.string.widget_add_event))
                if (state.types.getValue(SystemSyncPolicy.Type.CONTACTS).manual)
                    add("contact" to context.getString(R.string.widget_new_contact))
            }
        }

        fun from(uri: Uri): WidgetBinding = WidgetBinding(uri.pathSegments.first().toInt(), uri.lastPathSegment.orEmpty())
    }
}

class SuiteWidgetService : RemoteViewsService() {
    override fun onGetViewFactory(intent: Intent): RemoteViewsFactory =
        SuiteFactory(applicationContext, WidgetBinding.from(requireNotNull(intent.data)))
}

private class SuiteFactory(val context: Context, val binding: WidgetBinding) : RemoteViewsService.RemoteViewsFactory {
    private data class Snapshot(val revision: Long, val rows: List<SuiteRow>)
    @Volatile private var snapshot = Snapshot(-1, emptyList())
    override fun onCreate() = Unit
    override fun onDestroy() { snapshot = Snapshot(-1, emptyList()) }
    override fun onDataSetChanged() {
        val identity = Binder.clearCallingIdentity()
        try {
            val revision = WidgetSettings.dataRevision.get()
            val rows = runCatching { binding.rows(context) }.getOrElse {
                listOf(SuiteRow(context.getString(WidgetTasks.unavailable(it))))
            }
            if (revision == WidgetSettings.dataRevision.get() &&
                WidgetKind.placed(context, binding.id) == WidgetKind.NEXT &&
                WidgetOptions.load(context, binding.id).token == binding.token)
                WidgetRefresh.nextEvent(context, binding.id, rows.firstOrNull()?.countdown)
            snapshot = Snapshot(revision, rows)
        } finally {
            Binder.restoreCallingIdentity(identity)
        }
    }

    // A launcher can rebind the same adapter after clearViews without delivering
    // onDataSetChanged. Reload once on the factory thread before serving stale rows.
    private fun currentSnapshot(): Snapshot {
        if (snapshot.revision != WidgetSettings.dataRevision.get()) onDataSetChanged()
        return snapshot
    }

    override fun getCount() = currentSnapshot().rows.size
    override fun getViewTypeCount() = 1
    override fun getItemId(position: Int) = position.toLong()
    override fun hasStableIds() = false
    override fun getLoadingView(): RemoteViews? = null

    override fun getViewAt(position: Int): RemoteViews {
        val current = currentSnapshot()
        val options = WidgetOptions.load(context, binding.id)
        val row = current.rows.getOrNull(position)?.takeIf {
            current.revision == WidgetSettings.dataRevision.get() && binding.token == options.token
        } ?: SuiteRow(context.getString(R.string.widget_loading))
        return RemoteViews(context.packageName, R.layout.widget_suite_row).apply {
            for (id in listOf(R.id.widget_primary, R.id.widget_detail, R.id.widget_timer, R.id.widget_call, R.id.widget_sms))
                setTextColor(id, options.ink)
            setTextViewText(R.id.widget_primary, row.title.take(160))
            setTextViewText(R.id.widget_detail, row.detail)
            setViewVisibility(R.id.widget_detail, if (row.detail.isBlank()) View.GONE else View.VISIBLE)
            setViewVisibility(R.id.widget_timer, if (row.countdown == null) View.GONE else View.VISIBLE)
            row.countdown?.let {
                setChronometer(R.id.widget_timer, SystemClock.elapsedRealtime() + it - System.currentTimeMillis(), null, true)
            }
            setViewVisibility(R.id.widget_shortcuts, if (row.phone == null) View.GONE else View.VISIBLE)
            fun click(target: Int, action: String) {
                setOnClickFillInIntent(target, Intent().putExtra("key", row.key).putExtra("operation", action))
            }
            if (row.phone != null) {
                click(R.id.widget_call, "call")
                click(R.id.widget_sms, "sms")
            } else if (row.key != null) click(R.id.widget_row, "open")
        }
    }
}
