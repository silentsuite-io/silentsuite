/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.account

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.ContentUris
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.CalendarContract
import androidx.annotation.VisibleForTesting
import io.silentsuite.sync.R
import io.silentsuite.sync.utils.TaskProviderHandling
import io.silentsuite.sync.utils.packageInstalled

internal object SystemAppActions {
    internal fun dashboardOpenIntent(context: Context, destination: Int): Intent? = when (destination) {
        R.string.dashboard_calendar_destination ->
            Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_CALENDAR)
        R.string.dashboard_contacts_destination ->
            Intent.makeMainSelectorActivity(Intent.ACTION_MAIN, Intent.CATEGORY_APP_CONTACTS)
        R.string.dashboard_tasks_destination -> {
            val resolver = taskAppLaunchIntentOverride
            if (resolver != null) resolver(context)
            else TaskProviderHandling.getWantedTaskSyncProvider(context)?.let { provider ->
                context.packageManager.getLaunchIntentForPackage(provider.packageName)
            }
        }
        else -> null
    }

    private fun viewCalendar() = Intent(Intent.ACTION_VIEW, CalendarContract.CONTENT_URI.buildUpon()
        .appendPath("time").appendPath(System.currentTimeMillis().toString()).build())

    // A provider stores events even on phones with no calendar UI. Another app may
    // handle alerts, so a single denied permission cannot establish a problem.
    internal fun calendarReminderWarning(context: Context): String? = runCatching {
        val pm = context.packageManager
        val main = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_APP_CALENDAR)
        val reminder = Intent(CalendarContract.ACTION_EVENT_REMINDER,
            ContentUris.withAppendedId(CalendarContract.CONTENT_URI, System.currentTimeMillis()))
        val activities = pm.queryIntentActivities(main, PackageManager.GET_RESOLVED_FILTER) +
            pm.queryIntentActivities(viewCalendar(), PackageManager.GET_RESOLVED_FILTER)
        val receivers = pm.queryBroadcastReceivers(reminder, 0).mapNotNull {
            reminderReceiverPackage(it.activityInfo.packageName, it.activityInfo.exported)
        }
        val handlers = activities.mapTo(mutableSetOf()) { it.activityInfo.packageName } + receivers
        // Some calendars open via a calendar intent, others only via their own launcher.
        fun canOpen(pkg: String) = activities.any {
            it.activityInfo.packageName == pkg && it.activityInfo.exported &&
                it.filter?.hasCategory(Intent.CATEGORY_DEFAULT) == true
        } || pm.getLaunchIntentForPackage(pkg) != null
        calendarReminderWarning(handlers, Build.VERSION.SDK_INT, ::canOpen) {
            pm.checkPermission(Manifest.permission.POST_NOTIFICATIONS, it) == PackageManager.PERMISSION_DENIED
        }
    }.getOrNull()

    // Calendar storage also listens privately to reschedule alarms, even with no calendar app.
    internal fun reminderReceiverPackage(packageName: String, exported: Boolean): String? =
        if (exported) packageName else null

    internal fun calendarReminderWarning(
        handlers: Set<String>, sdk: Int, canOpen: (String) -> Boolean, denied: (String) -> Boolean,
    ): String? = when {
        handlers.isEmpty() -> "missing"
        // Older versions cannot tell us whether another app's notifications are off.
        sdk >= 33 && handlers.all(denied) -> "blocked"
        // A receiver can still post alerts without a calendar UI, even from a different package.
        handlers.none(canOpen) -> "uncertain"
        else -> null
    }

    internal fun launchSystemApp(intent: Intent, launch: (Intent) -> Unit): Boolean {
        if (intent.selector?.hasCategory(Intent.CATEGORY_APP_CALENDAR) == true) {
            // Fossify and some other calendars declare APP_CALENDAR without DEFAULT, so the selector skips them.
            try {
                launch(viewCalendar())
                return true
            } catch (_: ActivityNotFoundException) {
                // Fall through to the selector for apps that only support opening the calendar.
            }
        }
        try {
            launch(intent)
            return true
        } catch (_: ActivityNotFoundException) {
            return false
        }
    }

    internal const val openTasksPackage = "org.dmfs.tasks"
    internal const val tasksOrgPackage = "org.tasks"

    internal fun enableMasterSync() {
        masterSyncEnableOverride?.invoke() ?: ContentResolver.setMasterSyncAutomatically(true)
    }

    internal fun taskInstallIntent(context: Context, packagename: String): Intent {
        require(packagename == tasksOrgPackage || packagename == openTasksPackage)
        val fdroidPackageName = "org.fdroid.fdroid"
        val gplayPackageName = "com.android.vending"
        val intent = Intent(Intent.ACTION_VIEW).apply {
            data = Uri.parse(
                    "https://f-droid.org/en/packages/$packagename/")
        }
        if (packageInstalled(context, fdroidPackageName)) {
            intent.setPackage(fdroidPackageName)
        } else if (packageInstalled(context, gplayPackageName)) {
            intent.apply {
                data = Uri.parse(
                        "https://play.google.com/store/apps/details?id=$packagename")
                setPackage(gplayPackageName)
            }
        }
        return intent
    }

    @VisibleForTesting
    @JvmField internal var masterSyncEnableOverride: (() -> Unit)? = null
    @VisibleForTesting
    @JvmField internal var taskAppLaunchIntentOverride: ((Context) -> Intent?)? = null
}
