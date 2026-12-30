/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.ContentResolver
import android.content.Context
import android.util.TypedValue
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.Toast
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.lifecycle.ViewModelProvider
import androidx.lifecycle.lifecycleScope
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SyncSchedule
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.dashboardStatusLabel
import io.silentsuite.sync.ui.AccountInfo
import io.silentsuite.sync.ui.AccountInfoViewModel
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.setup.SignInAgain
import io.silentsuite.sync.ui.PermissionsActivity
import io.silentsuite.sync.ui.account.AccountDashboardAction
import io.silentsuite.sync.ui.account.AccountDashboardInput
import io.silentsuite.sync.ui.account.AccountDashboardLabel
import io.silentsuite.sync.ui.account.AccountDashboardModel
import io.silentsuite.sync.ui.account.AccountDashboardState
import io.silentsuite.sync.ui.account.aggregateAccountDashboard
import io.silentsuite.sync.ui.account.presentAccountDashboard
import io.silentsuite.sync.ui.account.reduceAccountDashboardState
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Native account problems stay reachable while the bundled app signs in or restores.
 * Ordinary progress is not shown here; the page's own header does that.
 */
internal class WebHomeStatus(
    private val activity: WebAppActivity,
    private val row: ExactAccountIdentity,
    parent: LinearLayout,
) {
    private val account = Account(row.name, row.type)
    private val sync = activity.layoutInflater.inflate(R.layout.web_home_sync_status, parent, false) as Button
    private val subscription = (activity.layoutInflater.inflate(R.layout.web_home_sync_status, parent, false) as Button).apply {
        setOnClickListener {
            if (current()) activity.openStatusSettings(row, subscription = true)
        }
    }
    private val model = ViewModelProvider(activity)[AccountInfoViewModel::class.java]
    private var billingJob: Job? = null
    // Android stops asking after repeated refusals. The next tap then opens this app's system settings.
    private val askedPermissions = mutableSetOf<String>()
    private var visibleAction = AccountDashboardAction.NONE
    // No sync reports it when every type stays in the web home, so it is asked for here.
    private var lost = false
    private var shownInfo: AccountInfo? = null

    init {
        parent.addView(sync)
        parent.addView(subscription)
        model.initialize(activity, account, row.creationId)
        model.observe(activity, ::renderSync)
    }

    /** The rows sit directly above the page, so they follow its theme rather than Android's. */
    fun applyColors(page: Context) = listOf(sync, subscription).forEach { button ->
        fun icon(drawable: Int, color: Int) = checkNotNull(ContextCompat.getDrawable(page, drawable)).mutate()
            .apply { setTint(ContextCompat.getColor(page, color)) }
        button.setBackgroundColor(ContextCompat.getColor(page, R.color.semantic_background))
        button.setTextColor(ContextCompat.getColor(page, R.color.semantic_on_surface))
        button.setCompoundDrawablesRelativeWithIntrinsicBounds(icon(R.drawable.ic_error_dark, R.color.semantic_warning), null,
            icon(R.drawable.widget_month_next, R.color.semantic_on_surface_variant), null)
    }

    /** The rows are kept when the text size, display size or language changes; [refresh] sets their text again. */
    fun configurationChanged() {
        listOf(sync, subscription).forEach { it.setTextSize(TypedValue.COMPLEX_UNIT_SP, 14f) }
        refresh()
    }

    private fun current() = !activity.isFinishing && !activity.isDestroyed && WebHome.canOpen(activity, row)

    fun refresh() {
        if (!current()) return
        model.loadAccount()
        activity.lifecycleScope.launch {
            val now = withContext(Dispatchers.IO) { SignInAgain.lost(activity, row) }
            if (now == lost) return@launch
            lost = now
            shownInfo?.let(::renderSync)
        }
        billingJob?.cancel()
        billingJob = activity.lifecycleScope.launch {
            val status = withContext(Dispatchers.IO) {
                if (!WebCalendar.get().current(row)) return@withContext null
                AccountInfoViewModel.billingStatusOverride?.invoke(activity, account, row.creationId)
                    ?: BillingManager.getInstance().getSubscriptionStatus(activity, account, row.creationId)
            }
            if (!current() || status == null) return@launch
            val label = when {
                status.isUnknown -> null
                status.isPastDue -> R.string.subscription_status_past_due
                status.isExpiredOrCancelled && status.status == "cancelled" -> R.string.subscription_status_cancelled
                status.isExpiredOrCancelled -> R.string.subscription_status_expired
                else -> null
            }
            subscription.visibility = if (label == null) View.GONE else View.VISIBLE
            label?.let(subscription::setText)
        }
    }

    fun offers(action: AccountDashboardAction) = current() && sync.visibility == View.VISIBLE && visibleAction == action

    private fun renderSync(info: AccountInfo) {
        shownInfo = info
        if (!current()) return
        val policy = SystemSyncPolicy(activity).read(account, row.creationId) ?: return
        val master = ContentResolver.getMasterSyncAutomatically()
        val now = System.currentTimeMillis()
        val services = listOf(
            SystemSyncPolicy.Type.CALENDAR to info.caldav,
            SystemSyncPolicy.Type.CONTACTS to info.carddav,
            SystemSyncPolicy.Type.TASKS to info.taskdav,
        ).mapNotNull { (type, service) ->
            if (policy.onlyInApp(type)) return@mapNotNull null
            systemDashboardState(service, policy.types.getValue(type), master, info.loadFailed)
        }.toMutableList()
        info.notes?.let {
            services.add(reduceWebHomeState(AccountDashboardInput(
                loaded = true, running = it.refreshing, setupComplete = true, masterSyncEnabled = master,
                permissionReady = true, providerReady = true, collectionsAvailable = true, status = it.status,
                loadFailed = info.loadFailed, pending = it.pending, now = now,
            )))
        }
        val presentation = if (lost) presentAccountDashboard(AccountDashboardModel(AccountDashboardState.ACTION_REQUIRED,
            failure = SyncStatusStore.FailureCategory.AUTHENTICATION), null) else webHomePresentation(services)
        sync.visibility = if (presentation.label in quietLabels) View.GONE else View.VISIBLE
        visibleAction = presentation.action
        sync.setText(dashboardStatusLabel(presentation.label))
        ViewCompat.setAccessibilityLiveRegion(sync, if (model.shouldAnnounce(presentation))
            ViewCompat.ACCESSIBILITY_LIVE_REGION_POLITE else ViewCompat.ACCESSIBILITY_LIVE_REGION_NONE)
        sync.setOnClickListener {
            if (!current()) return@setOnClickListener
            when (presentation.action) {
                AccountDashboardAction.FIX_PERMISSIONS -> PermissionsActivity.requestForAccount(activity, account, row.creationId, askedPermissions)
                // A separate Android session can expire while the bundled app is still signed in.
                AccountDashboardAction.OPEN_ACCOUNT_SETTINGS -> {
                    if (!activity.matchesBoundRow(row)) return@setOnClickListener
                    if (SignInAgain.available(activity, row)) {
                        activity.signInAgain.show(activity, row) { current() && activity.matchesBoundRow(row) }
                    } else if (!SignInAgain.recoverShared(activity, row)) {
                        // Shared sessions must return through web sign-in, preserving the live page underneath.
                        Toast.makeText(activity, R.string.shared_session_sign_in_again, Toast.LENGTH_LONG).show()
                        activity.startActivity(WebRecoveryActivity.newIntent(activity, row, WebHome.RecoveryReason.SIGN_IN))
                    }
                }
                else -> activity.openStatusSettings(row, subscription = false, action = presentation.action)
            }
        }
    }

    private companion object {
        val quietLabels = setOf(AccountDashboardLabel.MANUAL, AccountDashboardLabel.CHECKING, AccountDashboardLabel.SYNCED, AccountDashboardLabel.NEVER_SYNCED,
            AccountDashboardLabel.SYNCING, AccountDashboardLabel.SETTLING, AccountDashboardLabel.QUEUED, AccountDashboardLabel.REQUESTED)
    }
}

private val progressStates = setOf(AccountDashboardState.RUNNING, AccountDashboardState.SETTLING,
    AccountDashboardState.QUEUED, AccountDashboardState.REQUESTED)

/** The overview puts progress first. Here progress is silent, so it must not hide another type's problem. */
internal fun webHomePresentation(services: List<AccountDashboardModel>) = presentAccountDashboard(
    aggregateAccountDashboard(services.filterNot { it.state in progressStates }.ifEmpty { services }), null)

/**
 * Progress is quiet here, so work that only waits must not cover the last result: after a network failure Android
 * keeps its retry pending for half an hour, and newer versions can leave the pending flag set after a job has ended.
 */
internal fun reduceWebHomeState(input: AccountDashboardInput): AccountDashboardModel {
    val model = reduceAccountDashboardState(input)
    if (model.state != AccountDashboardState.QUEUED && model.state != AccountDashboardState.REQUESTED) return model
    val last = reduceAccountDashboardState(input.copy(pending = false, status = input.status?.copy(activeRequestId = null)))
    val requested = input.status?.activeRequestId != null
    val settled = last.state == AccountDashboardState.SUCCESS || last.state == AccountDashboardState.MANUAL ||
        last.state == AccountDashboardState.UNSCHEDULED
    return if (last.failure != null || (!requested && settled)) last else model
}

internal fun systemDashboardState(
    service: AccountInfo.ServiceInfo?,
    state: SystemSyncPolicy.Effective,
    master: Boolean,
    loadFailed: Boolean,
) = reduceWebHomeState(AccountDashboardInput(
    loaded = service != null, running = service?.refreshing == true, setupComplete = true,
    masterSyncEnabled = master, permissionReady = state.permissionGranted,
    schedule = service?.schedule ?: SyncSchedule.MISSING,
    providerReady = state.providerAvailable, collectionsAvailable = service?.infos?.isNotEmpty() == true,
    status = service?.status, loadFailed = loadFailed, pending = service?.pending == true, now = System.currentTimeMillis(),
))
