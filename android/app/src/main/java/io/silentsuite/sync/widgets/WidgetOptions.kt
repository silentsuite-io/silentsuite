/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.accounts.Account
import android.accounts.AccountManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.widget.RemoteViews
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SyncStatusStore
import java.util.UUID

/** Store only selections. A missing selected generation must never fall back to another account. */
internal data class WidgetOptions(
    val accountKey: String = "",
    val calendars: Set<String> = emptySet(),
    val choices: Set<String> = emptySet(),
    val days: Int = 7,
    val dark: Boolean = true,
    val translucent: Boolean = false,
    val hidden: Boolean = false,
    val beneath: Boolean = false,
    val due: DueFilter = DueFilter.ALL,
    val token: String = "",
) {
    val ink get() = if (dark) Color.WHITE else 0xff102537.toInt()

    fun textColor(views: RemoteViews, vararg labels: Int) {
        // A launcher can re-inflate cached views after a day/night switch without a provider update.
        if (token.isNotEmpty()) for (label in labels) views.setTextColor(label, ink)
    }

    fun style(context: Context, views: RemoteViews, root: Int, id: Int) {
        val surface = if (dark) 0x102537 else 0xffffff
        // Preserve the launcher background and system theme until the first explicit save.
        if (token.isNotEmpty())
            views.setInt(root, "setBackgroundColor", surface or ((if (translucent) 210 else 255) shl 24))
        textColor(views, R.id.widget_settings)
        views.setOnClickPendingIntent(R.id.widget_settings, settings(context, id))
    }

    fun account(context: Context): Account? = WidgetSettings.optedIn(context).singleOrNull {
        identity(context, it) == accountKey
    }

    fun save(context: Context, id: Int) {
        prefs(context, id).edit().clear().putString("accountKey", accountKey)
            .putStringSet("calendars", calendars).putStringSet("choices", choices)
            .putInt("days", days).putBoolean("dark", dark).putBoolean("translucent", translucent)
            .putBoolean("hidden", hidden).putBoolean("beneath", beneath)
            .putString("due", due.name)
            .putString("token", UUID.randomUUID().toString()).apply()
    }

    companion object {
        private fun prefs(context: Context, id: Int) = context.getSharedPreferences("widget-$id", Context.MODE_PRIVATE)

        fun load(context: Context, id: Int) = with(prefs(context, id)) {
            WidgetOptions(getString("accountKey", "").orEmpty(), getStringSet("calendars", null).orEmpty(),
                getStringSet("choices", null).orEmpty(), getInt("days", 7), getBoolean("dark",
                    context.resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK ==
                        android.content.res.Configuration.UI_MODE_NIGHT_YES),
                getBoolean("translucent", false), getBoolean("hidden", false), getBoolean("beneath", false),
                DueFilter.entries.firstOrNull { it.name == getString("due", null) } ?: DueFilter.ALL,
                getString("token", "").orEmpty())
        }

        fun delete(context: Context, ids: IntArray) {
            for (id in ids) prefs(context, id).edit().clear().apply()
        }

        fun identity(context: Context, account: Account): String? =
            generation(context, account)?.let { SyncStatusStore(context).identity(account, it).storageKey }

        fun generation(context: Context, account: Account): String? =
            AccountManager.get(context).getUserData(account, AccountSettings.KEY_CREATION_ID)?.takeIf(String::isNotBlank)

        fun settings(context: Context, id: Int): PendingIntent = PendingIntent.getActivity(context, id,
            Intent(context, WidgetOptionsActivity::class.java).setData(Uri.parse("silentsuite-widget://settings/$id"))
                .putExtra(AppWidgetManager.EXTRA_APPWIDGET_ID, id),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    }
}
