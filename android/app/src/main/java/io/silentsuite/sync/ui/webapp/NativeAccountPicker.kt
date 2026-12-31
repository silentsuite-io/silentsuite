/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.AccountManager
import android.widget.ArrayAdapter
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.appDialog

/** Both entry points keep account names and generations entirely on the device. */
internal object NativeAccountPicker {
    fun show(
        activity: AppCompatActivity,
        row: ExactAccountIdentity,
        allowed: () -> Boolean,
        unavailable: () -> Unit,
        cancel: () -> Unit = {},
        select: (ExactAccountIdentity) -> Unit,
    ): AlertDialog? {
        val manager = AccountManager.get(activity)
        val choices = runCatching {
            manager.getAccountsByType(App.accountType).mapNotNull { account ->
                manager.getUserData(account, AccountSettings.KEY_CREATION_ID)?.takeIf(String::isNotBlank)?.let {
                    ExactAccountIdentity(account.type, account.name, it)
                }
            }.sortedBy { it.name }
        }.getOrDefault(emptyList())
        val current = choices.indexOf(row)
        if (current < 0) {
            unavailable()
            return null
        }
        val builder = appDialog(activity)
        val rows = ArrayAdapter(builder.context, R.layout.web_account_choice, choices.map { it.name })
        return builder.setTitle(R.string.web_account_switch)
            .setSingleChoiceItems(rows, current) { picker, index ->
                picker.dismiss()
                // The caller rechecks its source route, including any interrupted sign-out.
                if (!allowed()) return@setSingleChoiceItems
                val selected = choices[index]
                when {
                    selected == row -> cancel()
                    !WebCalendar.get().current(selected) -> unavailable()
                    else -> select(selected)
                }
            }
            .setNegativeButton(android.R.string.cancel) { _, _ -> cancel() }
            .setOnCancelListener { cancel() }
            .show()
    }
}
