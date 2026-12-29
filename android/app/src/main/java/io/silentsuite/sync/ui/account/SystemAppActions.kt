/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.account

import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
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

    internal fun launchSystemApp(intent: Intent, launch: (Intent) -> Unit): Boolean {
        if (intent.selector?.hasCategory(Intent.CATEGORY_APP_CALENDAR) == true) {
            // Fossify and some other calendars declare APP_CALENDAR without DEFAULT, so the selector skips them.
            val today = CalendarContract.CONTENT_URI.buildUpon()
                .appendPath("time").appendPath(System.currentTimeMillis().toString()).build()
            try {
                launch(Intent(Intent.ACTION_VIEW, today))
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
