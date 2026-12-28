/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.ui.report

import android.accounts.AccountManager
import android.content.Context
import android.os.Build
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.Constants
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.ui.setup.PostLoginStartupChecks

/** The diagnostics a problem report can carry, shown in full before the person sends anything. */
internal object ReportDiagnostics {
    /** Local reads only (accounts, sync evidence, in-memory startup snapshot); no network. */
    fun collect(context: Context): String {
        val manager = AccountManager.get(context)
        val store = SyncStatusStore(context)
        val hosted = Constants.serviceUrl.toString()
        val accounts = manager.getAccountsByType(App.accountType).map { account ->
            val statuses = SyncStatusStore.Service.values().mapNotNull { service ->
                try {
                    store.status(account, service)
                } catch (_: Exception) {
                    null
                }
            }
            ProblemReport.AccountState(
                customServer = ProblemReport.isCustomServer(manager.getUserData(account, AccountSettings.KEY_URI), hosted),
                statuses = statuses,
            )
        }
        val outcome = PostLoginStartupChecks.snapshot().outcome
        return ProblemReport.diagnosticsJson(ProblemReport.DiagnosticsInput(
            versionName = BuildConfig.VERSION_NAME,
            versionCode = BuildConfig.VERSION_CODE,
            androidSdk = Build.VERSION.SDK_INT,
            accounts = accounts,
            startupOutcome = when {
                outcome == null -> ProblemReport.StartupOutcome.NOT_RECORDED
                outcome.succeeded -> ProblemReport.StartupOutcome.SUCCEEDED
                else -> ProblemReport.StartupOutcome.FAILED
            },
            nowMillis = System.currentTimeMillis(),
        ))
    }
}
