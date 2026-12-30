/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.Manifest
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ActivityNotFoundException
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.Settings
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.app.ActivityCompat
import androidx.lifecycle.lifecycleScope
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.importlocal.DeviceImport
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.time.DateTimeException
import java.time.LocalDate
import java.time.ZoneId

/** A direct widget activity PendingIntent, so launching a calendar is a user action on modern Android. */
class WidgetActionActivity : ComponentActivity() {
    private var asking = false
    private val calendarAccess = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { answer ->
        val outcome = DeviceImport.permissionOutcome(answer.keys.toList(), granted = { answer[it] == true },
            canAskAgain = { ActivityCompat.shouldShowRequestPermissionRationale(this, it) })
        // Android no longer asks. Its own page for this app is the only place left.
        if (outcome == DeviceImport.PermissionOutcome.DENIED_PERMANENTLY)
            runCatching { startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName"))) }
        WidgetRefresh.refresh(this)
        WidgetRefresh.schedule(this, replaceContentJob = true)
        finish()
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putBoolean(STATE_ASKING, asking)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        WidgetRefresh.schedule(this)
        // Android's question is still open over this window; its answer arrives above.
        asking = savedInstanceState?.getBoolean(STATE_ASKING) == true
        if (asking) return
        lifecycleScope.launch {
            try {
                val access = WidgetSettings.access(this@WidgetActionActivity)
                if (access.state == WidgetSettings.State.PERMISSION_REQUIRED) {
                    asking = true
                    calendarAccess.launch(arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR))
                    return@launch
                }
                if (access.state != WidgetSettings.State.READY) {
                    Toast.makeText(this@WidgetActionActivity, AgendaWidgetProvider.stateMessage(access.state), Toast.LENGTH_SHORT).show()
                    return@launch
                }
                val target = when (intent.action) {
                    TODAY -> Intent(Intent.ACTION_VIEW, CalendarContract.CONTENT_URI.buildUpon()
                        .appendPath("time").appendPath(System.currentTimeMillis().toString()).build())
                    DAY -> {
                        val day = try {
                            LocalDate.parse(intent.getStringExtra(DATE) ?: return@launch)
                        } catch (_: DateTimeException) {
                            return@launch
                        }
                        val millis = day.atStartOfDay(ZoneId.systemDefault()).toInstant().toEpochMilli()
                        Intent(Intent.ACTION_VIEW, CalendarContract.CONTENT_URI.buildUpon()
                            .appendPath("time").appendPath(millis.toString()).build())
                    }
                    ADD -> Intent(Intent.ACTION_INSERT, CalendarContract.Events.CONTENT_URI)
                    EVENT -> {
                        val id = intent.getLongExtra(EVENT_ID, -1)
                        val begin = intent.getLongExtra(BEGIN, Long.MIN_VALUE)
                        val end = intent.getLongExtra(END, Long.MIN_VALUE)
                        // Old launcher rows must not open an event after its account opted out or calendar was hidden.
                        val widget = intent.getIntExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, -1)
                        val options = WidgetOptions.load(this@WidgetActionActivity, widget)
                        val selected = intent.getStringExtra(DATE)?.let { runCatching { LocalDate.parse(it) }.getOrNull() }
                        val (first, days) = options.eventWindow(WidgetKind.placed(this@WidgetActionActivity, widget),
                            selected, LocalDate.now()) ?: return@launch
                        if (intent.getStringExtra("token") != options.token) return@launch
                        val allowed = withContext(Dispatchers.IO) {
                            WidgetEventReader.read(this@WidgetActionActivity, first, days, options = options)
                                .days.any { day -> day.events.any { it.eventId == id && it.begin == begin && it.end == end } }
                        }
                        if (!allowed || options != WidgetOptions.load(this@WidgetActionActivity, widget)) {
                            Toast.makeText(this@WidgetActionActivity, R.string.widget_event_unavailable, Toast.LENGTH_SHORT).show()
                            return@launch
                        }
                        Intent(Intent.ACTION_VIEW, ContentUris.withAppendedId(CalendarContract.Events.CONTENT_URI, id))
                            .putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, begin)
                            .putExtra(CalendarContract.EXTRA_EVENT_END_TIME, end)
                    }
                    else -> return@launch
                }
                startActivity(target.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: ActivityNotFoundException) {
                Toast.makeText(this@WidgetActionActivity, R.string.widget_no_calendar_app, Toast.LENGTH_LONG).show()
            } catch (_: SecurityException) {
                Toast.makeText(this@WidgetActionActivity, R.string.widget_calendar_unavailable, Toast.LENGTH_LONG).show()
            } finally {
                if (!asking) {
                    WidgetRefresh.refresh(this@WidgetActionActivity)
                    finish()
                }
            }
        }
    }

    companion object {
        private const val STATE_ASKING = "asking"
        const val TODAY = "io.silentsuite.sync.widgets.TODAY"
        const val DAY = "io.silentsuite.sync.widgets.DAY"
        const val DATE = "date"
        const val ADD = "io.silentsuite.sync.widgets.ADD"
        const val EVENT = "io.silentsuite.sync.widgets.EVENT"
        const val PERMISSION = "io.silentsuite.sync.widgets.PERMISSION"
        const val EVENT_ID = "event_id"
        const val BEGIN = "begin"
        const val END = "end"

        /** Click template for event rows; [selected] is the day shown below Month. The launcher fills in the event. */
        internal fun eventTemplate(context: Context, id: Int, token: String, selected: LocalDate? = null): PendingIntent {
            val template = Intent(context, WidgetActionActivity::class.java).setAction(EVENT)
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id)
                .putExtra("token", token)
                .setData(Uri.parse("silentsuite-widget://agenda/$id/event/$token"))
            if (selected != null) template.putExtra(DATE, selected.toString())
            val mutable = if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0
            return PendingIntent.getActivity(context, id, template, PendingIntent.FLAG_UPDATE_CURRENT or mutable)
        }
    }
}
