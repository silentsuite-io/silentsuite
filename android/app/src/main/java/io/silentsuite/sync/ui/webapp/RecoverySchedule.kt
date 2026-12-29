/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.view.View
import android.widget.ArrayAdapter
import android.widget.Button
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import com.google.android.material.materialswitch.MaterialSwitch
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.R
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.ExactAccountIdentity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Account-wide controls that still work when the bundled page cannot start. */
internal class RecoverySchedule(
    private val host: WebRecoveryActivity,
    private val row: ExactAccountIdentity,
    private val allowed: () -> Boolean,
    private val refresh: () -> Unit,
) {
    private val modes = host.findViewById<Button>(R.id.web_recovery_modes)
    private val interval = host.findViewById<Button>(R.id.web_recovery_interval)
    private val wifi = host.findViewById<MaterialSwitch>(R.id.web_recovery_wifi)
    private val network = host.findViewById<Button>(R.id.web_recovery_network)
    private val names = host.resources.getStringArray(R.array.settings_sync_interval_names)
    private val seconds = host.resources.getStringArray(R.array.settings_sync_interval_seconds).map { it.toLong() }
    private val account = Account(row.name, row.type)
    private val schedule = AccountSyncInterval(host, row)
    private var dialog: AlertDialog? = null
    private var saving = false

    private fun current() = host.lifecycle.currentState == Lifecycle.State.RESUMED && allowed()

    private fun settings(readable: Boolean): AccountSettings? {
        if (!current() || SystemSyncPolicy(host).read(account, row.creationId)?.readable != readable) return null
        return AccountSettings(host, account)
    }

    fun pause() {
        dialog?.dismiss()
        dialog = null
    }

    fun render(snapshot: SystemSyncPolicy.Snapshot?) {
        modes.visibility = View.GONE
        interval.visibility = View.GONE
        wifi.visibility = View.GONE
        network.visibility = View.GONE
        if (snapshot == null || saving) return
        renderModes(snapshot)
        if (!snapshot.readable) return
        // The account can disappear between the background summary and these device reads.
        val (period, enabled, saved) = try {
            val settings = AccountSettings(host, account)
            Triple(schedule.read(snapshot, settings), settings.syncWifiOnly, settings.syncWifiOnlySSID)
        } catch (_: Exception) {
            return
        }
        if (!allowed()) return
        if (period != null) {
            val index = seconds.indexOf(period)
            interval.text = listOfNotNull(host.getString(R.string.settings_sync_interval), names.getOrNull(index)).joinToString(" · ")
            interval.visibility = View.VISIBLE
            interval.setOnClickListener {
                if (!current() || dialog?.isShowing == true) return@setOnClickListener
                val builder = WebCalendarPrompts.dialogBuilder(host)
                dialog = builder.setTitle(R.string.settings_sync_interval)
                    .setSingleChoiceItems(ArrayAdapter(builder.context, R.layout.web_account_choice, names), index) { picker, choice ->
                        picker.dismiss()
                        if (choice != index) save {
                            val latest = SystemSyncPolicy(host).read(account, row.creationId)
                            latest?.readable == true && schedule.read(latest, it) == period &&
                                schedule.save(seconds[choice], ::current) == true
                        }
                    }
                    .setNegativeButton(android.R.string.cancel, null).show()
            }
        }
        wifi.setOnCheckedChangeListener(null)
        wifi.isChecked = enabled
        wifi.visibility = View.VISIBLE
        wifi.setOnCheckedChangeListener { _, _ ->
            wifi.setOnCheckedChangeListener(null)
            wifi.isChecked = enabled
            save {
                if (it.syncWifiOnly != enabled || it.syncWifiOnlySSID != saved) return@save false
                it.setSyncWiFiOnly(!enabled)
                BackgroundRefresh.schedule(host.applicationContext)
                it.syncWifiOnly != enabled
            }
        }
        if (saved != null) {
            network.visibility = View.VISIBLE
            network.setOnClickListener {
                if (!current() || dialog?.isShowing == true) return@setOnClickListener
                dialog = WebCalendarPrompts.dialogBuilder(host)
                    .setTitle(R.string.settings_sync_wifi_only_ssid_remove_title)
                    .setMessage(host.getString(R.string.settings_sync_wifi_only_ssid_blocked, saved) + "\n\n" +
                        host.getString(R.string.settings_sync_wifi_only_ssid_remove_message))
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(R.string.settings_sync_wifi_only_ssid_remove) { _, _ ->
                        save {
                            if (it.syncWifiOnlySSID != saved) return@save false
                            it.syncWifiOnlySSID = null
                            it.syncWifiOnlySSID == null
                        }
                    }.show()
            }
        }
    }

    /** Data that is only in the web app is out of reach here, so offer to sync its types to Android too. */
    private fun renderModes(snapshot: SystemSyncPolicy.Snapshot) {
        val policy = SystemSyncPolicy(host)
        if (!snapshot.readable) {
            // A failed account read must never offer to erase sync choices.
            if (!policy.hasUnreadableModes(account, row.creationId)) return
            modes.setText(R.string.web_home_reset_sync_modes)
            modes.visibility = View.VISIBLE
            modes.setOnClickListener {
                confirm(R.string.web_home_reset_sync_modes, R.string.web_home_reset_sync_modes_message) {
                    save(readable = false) {
                        policy.resetUnreadable(account, row.creationId) == SystemSyncPolicy.Result.APPLIED
                    }
                }
            }
            return
        }
        val types = snapshot.types.filterValues { !it.mode.allowsAndroid && !it.waiting }.keys.toList()
        if (types.isEmpty()) return
        val titles = types.map {
            when (it) {
                SystemSyncPolicy.Type.CALENDAR -> R.string.settings_caldav
                SystemSyncPolicy.Type.CONTACTS -> R.string.settings_carddav
                SystemSyncPolicy.Type.TASKS -> R.string.settings_taskdav
            }
        }
        modes.setText(R.string.web_recovery_sync_more)
        modes.visibility = View.VISIBLE
        modes.setOnClickListener {
            if (!current() || dialog?.isShowing == true) return@setOnClickListener
            dialog = WebCalendarPrompts.dialogBuilder(host).setTitle(R.string.web_recovery_sync_more)
                .setItems(titles.map { host.getString(it) }.toTypedArray()) { picker, choice ->
                    picker.dismiss()
                    confirm(titles[choice], R.string.web_settings_sync_both) {
                        save {
                            withContext(Dispatchers.IO) {
                                policy.setMode(account, row.creationId, types[choice], SystemSyncPolicy.Mode.BOTH)
                                // The choice is stored even while a missing app or permission still holds Android back.
                                policy.read(account, row.creationId)?.types?.get(types[choice])?.mode == SystemSyncPolicy.Mode.BOTH
                            }
                        }
                    }
                }
                .setNegativeButton(android.R.string.cancel, null).show()
        }
    }

    private fun confirm(title: Int, message: Int, action: () -> Unit) {
        if (!current() || dialog?.isShowing == true) return
        dialog = WebCalendarPrompts.dialogBuilder(host).setTitle(title)
            .setMessage(host.getString(R.string.web_settings_account_scope, row.name) + "\n\n" + host.getString(message))
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(android.R.string.ok) { _, _ -> action() }.show()
    }

    private fun save(readable: Boolean = true, change: suspend (AccountSettings) -> Boolean) {
        if (saving || !current()) return
        saving = true
        render(null)
        host.lifecycleScope.launch {
            val success = try {
                val settings = settings(readable)
                settings != null && change(settings)
            } catch (cancelled: kotlinx.coroutines.CancellationException) {
                throw cancelled
            } catch (_: Exception) {
                false
            } finally {
                saving = false
            }
            if (current()) {
                if (!success) Toast.makeText(host, R.string.settings_birthdays_failed, Toast.LENGTH_LONG).show()
                refresh()
            }
        }
    }
}
