/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.syncadapter

import android.content.Context
import io.silentsuite.sync.R
import io.silentsuite.sync.resource.LocalCalendar
import io.silentsuite.sync.resource.LocalCollection
import io.silentsuite.sync.utils.NotificationUtils

// Keep the provider copy for manual recovery. A missing collection has no upload destination.
internal fun LocalCollection<*>.keepUnsentChanges(context: Context): Boolean {
    val pending = if (this is LocalCalendar) hasUnsentRows()
        else findDirty().isNotEmpty() || findDeleted().isNotEmpty() || findWithoutFileName().isNotEmpty()
    if (!pending) return false
    notifyUnsentChanges(context)
    return true
}

internal fun notifyUnsentChanges(context: Context) {
    val notification = NotificationUtils.newBuilder(context, NotificationUtils.CHANNEL_SYNC_STATUS)
        .setSmallIcon(R.drawable.ic_sync_dark)
        .setContentTitle(context.getString(R.string.app_name))
        .setContentText(context.getString(R.string.sync_changes_kept))
        .setOnlyAlertOnce(true)
        .build()
    NotificationUtils.notify(context, "changes-kept", NotificationUtils.NOTIFY_REFRESH_COLLECTIONS, notification)
}
