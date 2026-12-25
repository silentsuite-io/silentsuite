/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.RemoteViews
import io.silentsuite.sync.R
import io.silentsuite.sync.widget.month.MonthWidgetProvider

internal enum class WidgetKind(val provider: Class<out AppWidgetProvider>, val title: Int) {
    MONTH(MonthWidgetProvider::class.java, R.string.widget_month_name),
    AGENDA(AgendaWidgetProvider::class.java, R.string.widget_agenda_title),
    WEEK(WeekWidget::class.java, R.string.widget_week),
    NEXT(NextWidget::class.java, R.string.widget_next),
    TASKS(TasksWidget::class.java, R.string.widget_tasks),
    TODAY(TodayWidget::class.java, R.string.widget_today),
    PINNED(PinnedWidget::class.java, R.string.widget_pinned),
    RECENT(RecentWidget::class.java, R.string.widget_recent),
    QUICK(QuickWidget::class.java, R.string.widget_quick),
    FAVORITES(FavoritesWidget::class.java, R.string.widget_favorites),
    BIRTHDAYS(BirthdaysWidget::class.java, R.string.widget_birthdays);

    val calendar get() = this in listOf(MONTH, AGENDA, WEEK, NEXT)
    val contacts get() = this == FAVORITES || this == BIRTHDAYS

    companion object {
        fun placed(context: Context, id: Int): WidgetKind? {
            val provider = AppWidgetManager.getInstance(context).getAppWidgetInfo(id)?.provider ?: return null
            return entries.firstOrNull { ComponentName(context, it.provider) == provider }
        }
    }
}

class TasksWidget : SuiteWidgetProvider()
class TodayWidget : SuiteWidgetProvider()
class PinnedWidget : SuiteWidgetProvider()
class RecentWidget : SuiteWidgetProvider()
class QuickWidget : SuiteWidgetProvider()
class WeekWidget : SuiteWidgetProvider()
class NextWidget : SuiteWidgetProvider()
class FavoritesWidget : SuiteWidgetProvider()
class BirthdaysWidget : SuiteWidgetProvider()

open class SuiteWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        updateAll(context)
        WidgetRefresh.schedule(context)
    }

    override fun onAppWidgetOptionsChanged(context: Context, manager: AppWidgetManager, id: Int, options: Bundle) =
        updateAll(context)

    override fun onRestored(context: Context, oldIds: IntArray, newIds: IntArray) =
        WidgetOptions.restore(context, oldIds, newIds)

    override fun onDeleted(context: Context, ids: IntArray) {
        if (this is NextWidget) ids.forEach { WidgetRefresh.nextEvent(context, it, null) }
        WidgetOptions.delete(context, ids)
    }
    override fun onDisabled(context: Context) = WidgetRefresh.schedule(context)

    companion object {
        @Suppress("DEPRECATION")
        internal fun updateAll(context: Context) {
            val manager = AppWidgetManager.getInstance(context)
            for (kind in WidgetKind.entries.drop(2)) {
                val ids = manager.getAppWidgetIds(ComponentName(context, kind.provider))
                for (id in ids) {
                    val options = WidgetOptions.load(context, id)
                    val ready = options.account(context) != null
                    val views = RemoteViews(context.packageName, R.layout.widget_suite)
                    options.style(context, views, R.id.widget_suite, id)
                    views.setTextViewText(R.id.widget_name, context.getString(kind.title))
                    options.textColor(views, R.id.widget_name, R.id.widget_choose)
                    views.setOnClickPendingIntent(R.id.widget_choose, WidgetOptions.settings(context, id))
                    views.setViewVisibility(R.id.widget_choose, if (ready) View.GONE else View.VISIBLE)
                    views.setViewVisibility(R.id.widget_list, if (ready) View.VISIBLE else View.GONE)
                    val data = Uri.parse("silentsuite-widget://rows/$id/${options.token}")
                    views.setRemoteAdapter(R.id.widget_list, Intent(context, SuiteWidgetService::class.java).setData(data))
                    val template = Intent(context, SuiteActionActivity::class.java).setData(data)
                    val mutable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
                    views.setPendingIntentTemplate(R.id.widget_list, PendingIntent.getActivity(context, id,
                        template, mutable or PendingIntent.FLAG_UPDATE_CURRENT))
                    manager.updateAppWidget(id, views)
                }
                if (ids.isNotEmpty()) manager.notifyAppWidgetViewDataChanged(ids, R.id.widget_list)
            }
        }
    }
}
