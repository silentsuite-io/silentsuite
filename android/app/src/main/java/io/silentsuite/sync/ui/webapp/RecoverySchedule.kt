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
import kotlinx.coroutines.launch

/** Account-wide controls that still work when the bundled page cannot start. */
internal class RecoverySchedule(
    private val host: WebRecoveryActivity,
    private val row: ExactAccountIdentity,
    private val allowed: () -> Boolean,
    private val refresh: () -> Unit,
) {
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

    private fun settings(): AccountSettings? {
        if (!current() || SystemSyncPolicy(host).read(account, row.creationId)?.readable != true) return null
        return AccountSettings(host, account)
    }

    fun pause() {
        dialog?.dismiss()
        dialog = null
    }

    fun render(snapshot: SystemSyncPolicy.Snapshot?) {
        interval.visibility = View.GONE
        wifi.visibility = View.GONE
        network.visibility = View.GONE
        if (snapshot == null || !snapshot.readable || saving) return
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

    private fun save(change: suspend (AccountSettings) -> Boolean) {
        if (saving || !current()) return
        saving = true
        render(null)
        host.lifecycleScope.launch {
            val success = try {
                val settings = settings()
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
