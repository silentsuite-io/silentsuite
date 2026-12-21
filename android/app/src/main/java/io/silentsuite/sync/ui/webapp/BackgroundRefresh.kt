/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.os.PersistableBundle
import androidx.annotation.VisibleForTesting
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.syncConditionsAllow
import io.silentsuite.sync.ui.ExactAccountIdentity
import java.util.concurrent.TimeUnit

/**
 * The Background refresh switch (Settings > Experimental, Android only, off by default). The
 * periodic job exists only while it is on, there is one shared account row with the web home, and
 * the account syncs automatically: the account's own interval and Wi-Fi-only setting, network
 * required, no foreground service and no new permission. Each delivery rereads those settings
 * ([delivery]), because the job keeps what they were when it was scheduled.
 */
internal object BackgroundRefresh {
    private const val PREFS = "background_refresh"
    private const val KEY_ENABLED = "enabled"
    private const val EXTRA_PERIOD = "period"
    private const val EXTRA_WIFI_ONLY = "wifiOnly"
    const val JOB_ID = 0x4247_5246 // "BGRF"

    /** The last delivery decision, read by tests only. */
    @VisibleForTesting @Volatile internal var lastDeliveryForTesting: SyncProbePolicy.Delivery? = null

    fun enabled(context: Context) =
        context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, false)

    fun set(context: Context, on: Boolean): Boolean {
        val saved = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY_ENABLED, on).commit()
        // Off: the run ends and its log goes before the job is cancelled.
        if (!on) RefreshHost.cancel(context, keepLog = false)
        schedule(context)
        return saved
    }

    fun schedule(context: Context) {
        val jobs = context.getSystemService(JobScheduler::class.java) ?: return
        val wanted = wanted(context, eligibleRow(context)) ?: return jobs.cancel(JOB_ID)
        jobs.schedule(JobInfo.Builder(JOB_ID, ComponentName(context, BackgroundRefreshJobService::class.java))
            .setPeriodic(wanted.periodMs)
            .setRequiredNetworkType(if (wanted.wifiOnly) JobInfo.NETWORK_TYPE_UNMETERED else JobInfo.NETWORK_TYPE_ANY)
            // Kept across a reboot, as the sync adapters' periodic syncs are.
            .setPersisted(true)
            .setExtras(PersistableBundle().apply {
                putLong(EXTRA_PERIOD, wanted.periodMs)
                putBoolean(EXTRA_WIFI_ONLY, wanted.wifiOnly)
            })
            .build())
    }

    /**
     * Rereads the row's schedule and network rules for a delivered job (see [RefreshPolicy.delivery]).
     * A job that no longer matches is replaced or cancelled here; replacing it ends this delivery,
     * which then does not run anyway.
     */
    fun delivery(context: Context, params: JobParameters): SyncProbePolicy.Delivery {
        val row = eligibleRow(context)
        val scheduled = RefreshPolicy.Schedule(params.extras.getLong(EXTRA_PERIOD), params.extras.getBoolean(EXTRA_WIFI_ONLY))
        val decision = RefreshPolicy.delivery(wanted(context, row), scheduled) {
            row != null && runCatching { syncConditionsAllow(context, AccountSettings(context, Account(row.name, row.type))) }.getOrDefault(false)
        }
        if (decision == SyncProbePolicy.Delivery.RESCHEDULE) schedule(context)
        lastDeliveryForTesting = decision
        return decision
    }

    private fun eligibleRow(context: Context) = if (enabled(context)) EngineHost.eligibleRows(context).singleOrNull() else null

    private fun wanted(context: Context, row: ExactAccountIdentity?): RefreshPolicy.Schedule? {
        if (row == null) return null
        val account = Account(row.name, row.type)
        val settings = runCatching { AccountSettings(context, account) }.getOrNull() ?: return null
        // The account's own interval from the sync choices, not a provider's periodic sync: a type
        // shown "In SilentSuite" has its provider sync turned off, so that would read as no interval.
        val seconds = runCatching { SystemSyncPolicy(context).read(account, row.creationId)?.interval }.getOrNull()
        if (seconds == null || seconds <= 0) return null
        return RefreshPolicy.Schedule(maxOf(TimeUnit.SECONDS.toMillis(seconds), JobInfo.getMinPeriodMillis()), settings.syncWifiOnly)
    }
}

/** One refresh run per delivered job (callbacks arrive on the main thread). */
class BackgroundRefreshJobService : JobService() {
    override fun onStartJob(params: JobParameters): Boolean {
        if (BackgroundRefresh.delivery(this, params) != SyncProbePolicy.Delivery.RUN) return false
        return RefreshHost.start(this) { jobFinished(params, false) } == RefreshPolicy.Start.RUN
    }

    /** The system stopped the job: end the run now. Not rescheduled; the next period runs anyway. */
    override fun onStopJob(params: JobParameters): Boolean {
        RefreshHost.cancelRun()
        return false
    }
}
