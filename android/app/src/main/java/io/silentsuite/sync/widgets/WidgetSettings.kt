/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.pm.PackageManager
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import android.widget.RemoteViews
import java.util.concurrent.atomic.AtomicLong

/** Shared opt-in and component gate. Add future widget providers to [providers]. */
object WidgetSettings {
    // A refresh invalidates factory snapshots immediately, without AccountManager IPC per row.
    internal val dataRevision = AtomicLong()

    enum class State { READY, NO_ACCOUNT, OFF, PERMISSION_REQUIRED }
    data class Access(val state: State, val accounts: List<Account>)

    fun access(context: Context): Access {
        val manager = AccountManager.get(context)
        val accounts = try {
            manager.getAccountsByType(context.getString(R.string.account_type)).toList()
        } catch (_: Exception) {
            return Access(State.OFF, emptyList())
        }
        if (accounts.isEmpty()) return Access(State.NO_ACCOUNT, emptyList())
        val sync = SystemSyncPolicy(context)
        val enabled = accounts.filter {
            AccountSettings.widgetsEnabled(manager, it) && sync.allowsIntegration(it, SystemSyncPolicy.Type.CALENDAR)
        }
        if (enabled.isEmpty()) return Access(State.OFF, emptyList())
        val state = if (context.checkSelfPermission(Manifest.permission.READ_CALENDAR) == PackageManager.PERMISSION_GRANTED)
            State.READY else State.PERMISSION_REQUIRED
        return Access(state, enabled)
    }

    internal fun optedIn(context: Context): List<Account> = runCatching {
        val manager = AccountManager.get(context)
        manager.getAccountsByType(context.getString(R.string.account_type)).filter {
            AccountSettings.widgetsEnabled(manager, it) && WidgetOptions.generation(context, it) != null
        }
    }.getOrDefault(emptyList())

    fun areWidgetsEnabled(context: Context): Boolean = optedIn(context).isNotEmpty()

    internal fun providers(context: Context): List<ComponentName> =
        WidgetKind.entries.map { ComponentName(context, it.provider) }

    /** Replace already-delivered launcher content before a provider can be disabled. */
    internal fun clearViews(context: Context) {
        dataRevision.incrementAndGet()
        val manager = AppWidgetManager.getInstance(context)
        for (provider in providers(context)) {
            val ids = manager.getAppWidgetIds(provider)
            if (ids.isNotEmpty()) manager.updateAppWidget(ids, RemoteViews(context.packageName, R.layout.widget_agenda_message).apply {
                setTextViewText(R.id.widget_message, context.getString(R.string.widget_loading))
            })
        }
    }

    fun applyComponentState(context: Context) {
        clearViews(context)
        val state = if (areWidgetsEnabled(context)) PackageManager.COMPONENT_ENABLED_STATE_ENABLED
            else PackageManager.COMPONENT_ENABLED_STATE_DISABLED
        for (provider in providers(context)) {
            if (context.packageManager.getComponentEnabledSetting(provider) != state)
                context.packageManager.setComponentEnabledSetting(provider, state, PackageManager.DONT_KILL_APP)
        }
        WidgetRefresh.refresh(context)
        WidgetRefresh.schedule(context, replaceContentJob = true)
    }

    internal fun placedWidgets(context: Context): List<Int> {
        val manager = AppWidgetManager.getInstance(context)
        return providers(context).flatMap { manager.getAppWidgetIds(it).toList() }
    }

    internal fun hasPlacedWidgets(context: Context): Boolean = placedWidgets(context).isNotEmpty()
}
