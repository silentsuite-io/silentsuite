/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.accounts.Account
import android.appwidget.AppWidgetManager
import android.os.Bundle
import android.view.WindowManager
import android.widget.Button
import android.widget.CheckBox
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.RadioGroup
import android.widget.ScrollView
import android.widget.TextView
import androidx.lifecycle.lifecycleScope
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.BaseActivity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlin.concurrent.thread

class WidgetOptionsActivity : BaseActivity() {
    private val id by lazy { intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, -1) }
    private lateinit var kind: WidgetKind
    private lateinit var form: LinearLayout
    private var loading: Job? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        kind = WidgetKind.placed(this, id) ?: return finish()
        title = getString(kind.title)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        val padding = (20 * resources.displayMetrics.density).toInt()
        form = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(padding, padding, padding, padding)
        }
        setContentView(ScrollView(this).apply { addView(form) })
        val options = WidgetOptions.load(this, id)
        label(R.string.widget_consent)
        label(R.string.widget_account)
        val accounts = WidgetSettings.optedIn(this)
        if (accounts.isEmpty()) return label(R.string.widget_turned_off)
        val group = RadioGroup(this)
        form.addView(group)
        val start = form.childCount
        val buttons = accounts.map { account ->
            RadioButton(this).apply {
                text = account.name
                group.addView(this)
                setOnClickListener {
                    loading?.cancel()
                    form.removeViews(start, form.childCount - start)
                    val accountKey = WidgetOptions.identity(this@WidgetOptionsActivity, account) ?: return@setOnClickListener
                    val draft = if (accountKey == options.accountKey) options else
                        options.copy(accountKey = accountKey, calendars = emptySet(), choices = emptySet())
                    load(account, draft)
                }
            }
        }
        val index = accounts.indexOf(options.account(this))
        if (index >= 0) buttons[index].performClick()
        else if (accounts.size == 1 && options.accountKey.isEmpty()) buttons.first().performClick()
    }

    private fun label(resource: Int) {
        form.addView(TextView(this).apply { setText(resource); textSize = 16f })
    }

    private fun toggle(title: String, checked: Boolean) = CheckBox(this).apply {
        text = title
        isChecked = checked
        form.addView(this)
    }

    private fun load(account: Account, options: WidgetOptions) {
        val progress = TextView(this).apply { setText(R.string.widget_loading) }
        form.addView(progress)
        loading = lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching {
                    if (kind == WidgetKind.PINNED || kind == WidgetKind.RECENT)
                        WidgetNotes.fetchCopy(applicationContext, account)
                    when {
                        kind == WidgetKind.QUICK -> WidgetBinding.quickActions(applicationContext, options)
                        kind == WidgetKind.TASKS || kind == WidgetKind.TODAY ->
                            WidgetTasks.lists(applicationContext, options).map { it.key to it.name }
                        kind == WidgetKind.PINNED -> WidgetNotes.read(applicationContext, options)
                            .map { it.key to "${it.name} · ${it.title}" }
                        kind == WidgetKind.RECENT -> WidgetNotes.read(applicationContext, options)
                            .distinctBy { it.book }.map { opaqueKey(it.book) to it.name }
                        kind.calendar -> calendars(account)
                        kind.contacts -> WidgetContacts.read(applicationContext, options, kind == WidgetKind.FAVORITES)
                            .map { it.key to "${it.name} · ${it.value}" }
                        else -> emptyList()
                    }
                }
            }
            val savedCalendars = if (options.calendars.isEmpty()) emptySet<String>() else withContext(Dispatchers.IO) {
                runCatching {
                    WidgetCalendar.keys(options.calendars, WidgetCalendar.read(applicationContext, listOf(account.name)))
                }.getOrDefault(options.calendars)
            }
            form.removeView(progress)
            val todayCalendars = if (kind == WidgetKind.TODAY) withContext(Dispatchers.IO) {
                runCatching { calendars(account) }.getOrDefault(emptyList())
            } else emptyList()
            if ((result.isFailure && kind != WidgetKind.TODAY) || options.account(applicationContext) != account) {
                label(WidgetTasks.unavailable(result.exceptionOrNull()))
                return@launch
            }
            val sources = result.getOrDefault(emptyList())
            if (kind == WidgetKind.QUICK) label(R.string.widget_destination)
            val dark = toggle(getString(R.string.widget_dark), options.dark)
            val transparent = toggle(getString(R.string.widget_transparent), options.translucent)
            val hidden = toggle(getString(R.string.widget_hidden), options.hidden)
            val beneath = if (kind == WidgetKind.MONTH)
                toggle(getString(R.string.widget_beneath), options.beneath) else null
            var days = options.days
            if (kind == WidgetKind.AGENDA) {
                val ranges = RadioGroup(this@WidgetOptionsActivity).apply { orientation = RadioGroup.HORIZONTAL }
                for (range in listOf(1, 3, 7, 14, 30)) {
                    val button = RadioButton(this@WidgetOptionsActivity).apply {
                        text = range.toString()
                        setOnClickListener { days = range }
                    }
                    ranges.addView(button)
                    if (days == range) ranges.check(button.id)
                }
                label(R.string.widget_days)
                form.addView(ranges)
            }
            var due = options.due
            if (kind == WidgetKind.TASKS) {
                label(R.string.widget_due)
                val group = RadioGroup(this@WidgetOptionsActivity)
                val labels = resources.getStringArray(R.array.widget_due_filters)
                for (filter in DueFilter.entries) {
                    val button = RadioButton(this@WidgetOptionsActivity).apply {
                        text = labels[filter.ordinal]
                        setOnClickListener { due = filter }
                    }
                    group.addView(button)
                    if (due == filter) group.check(button.id)
                }
                form.addView(group)
            }
            if (kind == WidgetKind.TODAY) label(R.string.widget_agenda_title)
            val calendarChecks = todayCalendars.map { (key, name) -> key to toggle(name, key in savedCalendars) }
            if (kind == WidgetKind.TODAY) label(R.string.widget_tasks)
            label(when (kind) {
                WidgetKind.FAVORITES -> R.string.widget_select_phone
                WidgetKind.PINNED -> R.string.widget_select_note
                else -> R.string.widget_select_sources
            })
            val selected = if (kind.calendar) savedCalendars else options.choices
            if (!sources.map { it.first }.containsAll(selected)) label(R.string.widget_choose_again)
            val checks = sources.map { (key, name) -> key to toggle(name, key in selected) }
            if (kind == WidgetKind.PINNED) checks.forEach { (_, box) ->
                box.setOnClickListener { if (box.isChecked) checks.forEach { it.second.isChecked = it.second == box } }
            }
            val save = Button(this@WidgetOptionsActivity).apply { setText(R.string.widget_save) }
            form.addView(save)
            save.setOnClickListener {
                if (WidgetKind.placed(applicationContext, id) != kind || options.account(applicationContext) != account)
                    return@setOnClickListener finish()
                val keys = checks.filter { it.second.isChecked }.map { it.first }.toSet()
                if (kind == WidgetKind.FAVORITES && keys.isEmpty()) {
                    save.error = getString(R.string.widget_select_phone)
                    return@setOnClickListener
                }
                if (kind == WidgetKind.PINNED && keys.size != 1) {
                    save.error = getString(R.string.widget_select_note)
                    return@setOnClickListener
                }
                options.copy(due = due, dark = dark.isChecked, translucent = transparent.isChecked, hidden = hidden.isChecked,
                    beneath = beneath?.isChecked == true, days = days,
                    calendars = when {
                        kind.calendar -> keys
                        kind == WidgetKind.TODAY && todayCalendars.isEmpty() -> savedCalendars
                        else -> calendarChecks.filter { it.second.isChecked }.map { it.first }.toSet()
                    },
                    choices = if (kind.calendar) emptySet() else keys).save(applicationContext, id)
                WidgetSettings.clearViews(applicationContext)
                WidgetRefresh.refresh(applicationContext)
                WidgetRefresh.schedule(applicationContext, replaceContentJob = true)
                thread { WidgetNotes.requestCopies(applicationContext) }
                finish()
            }
        }
    }

    private fun calendars(account: Account): List<Pair<String, String>> {
        check(account in WidgetSettings.access(this).accounts)
        return WidgetCalendar.read(this, listOf(account.name)).filter { it.visible }.map { it.key to it.title }
    }
}
