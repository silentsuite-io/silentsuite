/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.Manifest
import android.accounts.Account
import android.accounts.AccountManager
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.CalendarContract
import android.provider.Settings
import android.os.SystemClock
import android.view.View
import android.widget.CheckBox
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatDelegate
import androidx.core.app.ActivityCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.os.LocaleListCompat
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.withResumed
import at.bitfire.cert4android.CustomCertManager
import at.bitfire.ical4android.Event
import at.bitfire.ical4android.TaskProvider
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import com.google.android.material.snackbar.Snackbar
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.AccountSettings.Companion.NotesEditor
import io.silentsuite.sync.App
import io.silentsuite.sync.BuildConfig
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.HttpClient
import io.silentsuite.sync.R
import io.silentsuite.sync.billing.BillingManager
import io.silentsuite.sync.birthdays.BirthdayMaintenance
import io.silentsuite.sync.birthdays.BirthdayReconciler
import io.silentsuite.sync.externalcaldav.HostedCalendarSync
import io.silentsuite.sync.externalcaldav.ReplicaStatus
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.notes.NotesNetworkPolicy
import io.silentsuite.sync.notes.NotesSyncCoordinator
import io.silentsuite.sync.notes.NotesSyncPolicy
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.syncadapter.NewSync
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.requestSystemSync
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWrite
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.ContactsWriterBlock
import io.silentsuite.sync.syncadapter.requestSync
import io.silentsuite.sync.ui.account.SystemAppActions
import io.silentsuite.sync.ui.ChangeEncryptionPasswordActivity
import io.silentsuite.sync.ui.ClientCertificateActivity
import io.silentsuite.sync.ui.ClientCertificateSelection
import io.silentsuite.sync.ui.NativeSyncSettings
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.HomeActivity
import io.silentsuite.sync.ui.setup.ExactAccountRouting
import io.silentsuite.sync.ui.UnsyncedNotesActivity
import io.silentsuite.sync.ui.setup.SignInAgain
import io.silentsuite.sync.ui.SchedulingDiagnostics
import io.silentsuite.sync.ui.etebase.CollectionActivity
import io.silentsuite.sync.ui.settings.AppPreferences
import io.silentsuite.sync.ui.settings.ProxySettingsValidation
import io.silentsuite.sync.ui.setup.LoginActivity
import io.silentsuite.sync.utils.EventEmailInvitation
import io.silentsuite.sync.utils.HintManager
import io.silentsuite.sync.utils.TaskProviderHandling
import io.silentsuite.sync.utils.canEmailAttendees
import io.silentsuite.sync.utils.packageInstalled
import io.silentsuite.sync.wake.CalendarWake
import io.silentsuite.sync.widgets.WidgetSettings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.runInterruptible
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Operation
import org.json.JSONArray
import org.json.JSONObject
import java.io.StringReader
import java.util.UUID

/** All dispatch, confirmation and writes run on the UI thread, including across WebViews. */
internal class WebSettingsActions(
    private val activity: WebAppActivity,
    private val profile: String,
) {
    private data class WebAttempt(val id: String, val issued: Long, val allowed: () -> Boolean) {
        fun valid() = clock() - issued < 60_000L && allowed()
    }

    val profileName get() = profile
    private val licenses = WebLicenses(activity)
    private val reminders = ReminderBridge(activity, profile)
    fun invalidateReminders() = reminders.invalidate()
    /** The account's session for its own empty web home, or null. Shared rows only. */
    fun adoptSession(row: ExactAccountIdentity): String? = sharedRowSession(activity, row)

    fun revokeReminders(row: ExactAccountIdentity) {
        reminders.invalidate()
        ReminderDelivery.disable(activity.applicationContext, ReminderDelivery.Owner(row, profile))
    }

    private var webAttempt: WebAttempt? = null
    private var switchingToWeb = false

    private fun notesEditor(row: ExactAccountIdentity): String {
        val account = Account(row.name, row.type)
        return when (AccountSettings.notesEditor(manager, account, row.creationId)) {
            NotesEditor.NATIVE -> "native"
            NotesEditor.WEB -> if (AccountSettings.notesOwnsWebProfile(manager, account, row.creationId, profile))
                "web" else "transition"
            NotesEditor.UNKNOWN -> "transition"
        }
    }

    fun invalidateNotesAttempt() {
        webAttempt = null
    }

    /** Commits only while the native store is clean and unused, and [canSwitch] still holds. */
    private suspend fun moveNotesToWeb(row: ExactAccountIdentity, canSwitch: () -> Boolean): Boolean {
        val account = Account(row.name, row.type)
        return runInterruptible(Dispatchers.IO) {
            NativeNotesCustody.withCleanStore(activity, account, row.creationId) {
                runBlocking(Dispatchers.Main.immediate) {
                    if (canSwitch()) AccountSettings.writeNotesEditor(manager, account, row.creationId, profile, NotesEditor.WEB)
                    Unit
                }
            }
        }
    }

    // A second read waits for the first one's result, so it never reports the owner from before the move.
    private val startingNotes = Mutex()

    /**
     * Web home shows Notes without a switch. Changes that still wait in the Android editor's store are sent first,
     * so the move happens when that run is done. Held text stays in Unsynced Notes.
     */
    private suspend fun startNotesInWebHome(row: ExactAccountIdentity, canSwitch: () -> Boolean): Unit = startingNotes.withLock {
        fun native() = !switchingToWeb && canSwitch() && notesEditor(row) == "native"
        if (!activity.hasBundledNotes() || !native()) return@withLock
        if (moveNotesToWeb(row, ::native)) io.silentsuite.sync.widgets.WidgetRefresh.notesChanged(activity)
        else if (native()) sendWaitingNotes(row)
    }

    private var waitingNotes: NotesSyncCoordinator.Listener? = null

    /** One automatic run each time the app comes forward. Whichever run ends has the page read its state again. */
    private fun sendWaitingNotes(row: ExactAccountIdentity) {
        if (waitingNotes != null) return
        val listener = object : NotesSyncCoordinator.Listener {
            override fun onNotesSyncStateChanged(identity: ExactAccountIdentity) {
                if (identity == row && !NotesSyncCoordinator.isActive(row) && !NotesSyncCoordinator.isPending(row))
                    activity.presentationChanged()
            }
        }
        waitingNotes = listener
        NotesSyncCoordinator.addListener(listener)
        NotesSyncCoordinator.request(activity, Account(row.name, row.type), row.creationId, NotesSyncPolicy.Trigger.SCREEN_OPEN)
    }

    fun stopWaitingForNotes() {
        waitingNotes?.let(NotesSyncCoordinator::removeListener)
        waitingNotes = null
    }

    /** Whether text from the Android editor still needs a look. A store that cannot be read does too. */
    private fun hasUnsyncedNotes(row: ExactAccountIdentity) = runCatching {
        PendingNotesStore.forIdentity(activity, row.type, row.name, row.creationId).unsynced().anything
    }.getOrDefault(true)

    private val manager get() = AccountManager.get(activity)
    private val reports = WebReports(activity)
    private var dialog: AlertDialog? = null
    private var loadingTransfers = false
    private var openingNativeScreen = false
    private var linkedCalendar: WebLinkedCalendar? = null
    private var linkedCalendarBusy = false
    private val requestedPermissions = mutableSetOf<String>()

    private var systemPage: WebSystemSync? = null

    fun systemOnly(row: ExactAccountIdentity, type: String): Boolean {
        val state = SystemSyncPolicy(activity).read(Account(row.name, row.type), row.creationId) ?: return false
        return state.readable && !state.visible(SystemSyncPolicy.Type.valueOf(type.uppercase()))
    }

    fun resume() {
        systemPage?.refresh()
        openingNativeScreen = false
    }

    fun dismissConfirmation() {
        dialog?.dismiss()
        dialog = null
    }

    private var storageReview: WebDataReview? = null

    fun leaveStorageReview() {
        storageReview = null
    }

    fun leaveReport() {
        activity.reportDraft = null
        reports.clear()
    }

    fun leaveAndroidSettings() {
        reports.clear()
        activity.taskReminderHidden = false
    }

    fun repairsEnabled(row: ExactAccountIdentity) = WebHome.choice(activity, row) == true &&
        WebCalendar.get().enabledProfile(row)?.let { it.name == profile && it.state == WebCalendarProfileState.ACTIVE } == true

    fun run(
        row: ExactAccountIdentity,
        request: WebSettingsProtocol.Request,
        androidSettings: Boolean,
        allowed: () -> Boolean,
        syncReport: Boolean = false,
        complete: (JSONObject?, WebSettingsProtocol.Error?) -> Unit,
    ) {
        fun done(success: Boolean = true) = complete(null, if (success) null else WebSettingsProtocol.Error.FAILED)
        fun unavailable() = complete(null, WebSettingsProtocol.Error.UNAVAILABLE)
        fun confirmAction(title: Int, message: String, positiveLabel: Int, content: View? = null, apply: () -> Unit) {
            if (dialog != null) {
                unavailable()
                return
            }
            var settled = false
            fun decline() {
                if (settled) return
                settled = true
                complete(null, WebSettingsProtocol.Error.CANCELLED)
            }
            dialog = MaterialAlertDialogBuilder(activity)
                .setTitle(title)
                .apply { if (content != null) setView(content) }
                .setMessage(message)
                .setPositiveButton(positiveLabel) { _, _ ->
                    if (allowed()) {
                        settled = true
                        apply()
                    }
                }
                .setNegativeButton(android.R.string.cancel) { _, _ -> decline() }
                .setOnCancelListener { decline() }
                .show().also { shown ->
                    shown.setOnDismissListener {
                        if (dialog === shown) dialog = null
                        // Leaving the app closes the question without Cancel. The page waits for an answer
                        // with its controls off, and it can only receive one after the return.
                        if (!settled) activity.lifecycleScope.launch { activity.lifecycle.withResumed { decline() } }
                    }
                }
        }

        fun confirm(title: Int, message: String, apply: () -> Boolean) =
            confirmAction(title, message, android.R.string.ok) { done(runCatching(apply).getOrDefault(false)) }

        if (!allowed()) return unavailable()
        if (openingNativeScreen) {
            unavailable()
            return
        }
        val account = Account(row.name, row.type)
        fun canSwitchNotes() = allowed() && WebCalendar.get().enabledProfile(row)?.let {
            it.name == profile && it.state == WebCalendarProfileState.ACTIVE
        } == true
        val scope = activity.getString(R.string.web_settings_device_scope)
        fun confirmDevice(title: Int, explanation: String, write: () -> Boolean) =
            confirm(title, "$scope\n\n$explanation", write)

        try {
            val prefs = AppPreferences(activity)
            val policy = SystemSyncPolicy(activity)
            fun sync() = checkNotNull(policy.read(account, row.creationId))
            fun canReset() = !sync().readable && policy.hasUnreadableModes(account, row.creationId)
            fun canEnable() = canEnableMasterSync(row)
            fun showReminder() = sync().let { it.readable && taskReminder(it, prefs) }
            when (request.operation) {
                Operation.openExactAlarms -> done(android.os.Build.VERSION.SDK_INT >= 31 &&
                    open(Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:${activity.packageName}"))))
                Operation.revokeReminders -> unavailable() // Only WebSettingsChannel admits the teardown path.
                Operation.saveSetupModes -> {
                    val modes = SystemSyncPolicy.setupModes(SystemSyncPolicy.Type.entries.associateWith { type ->
                        if (request.string(type.name.lowercase()) == "androidOnly") SystemSyncPolicy.Mode.ANDROID_ONLY
                        else SystemSyncPolicy.Mode.WEB_ONLY
                    }, taskApp = TaskProviderHandling.wantedForSyncPolicy(activity) != null)
                    if (allowed() && policy.saveSetupModes(account, row.creationId, modes) == SystemSyncPolicy.Result.APPLIED) {
                        done()
                        activity.endSetup(WebAppActivity.SetupOutcome.SAVED)
                    } else done(false)
                }
                Operation.readReminders, Operation.setReminders, Operation.beginReminders,
                Operation.stageReminder, Operation.commitReminders ->
                    reminders.run(row, request, allowed, complete)
                WebSettingsProtocol.Operation.resetSyncModes -> {
                    if (!canReset()) return unavailable()
                    confirm(R.string.web_home_reset_sync_modes,
                        activity.getString(R.string.web_settings_account_scope, row.name) + "\n\n" +
                            activity.getString(R.string.web_home_reset_sync_modes_message)) {
                        canReset() && allowed() &&
                            policy.resetUnreadable(account, row.creationId) == SystemSyncPolicy.Result.APPLIED && sync().readable
                    }
                }
                WebSettingsProtocol.Operation.enableMasterSync -> {
                    if (!canEnable()) return unavailable()
                    confirm(R.string.dashboard_enable_sync, scope) {
                        if (!canEnable() || !allowed()) return@confirm false
                        SystemAppActions.enableMasterSync()
                        ContentResolver.getMasterSyncAutomatically()
                    }
                }
                WebSettingsProtocol.Operation.installTasksOrg, WebSettingsProtocol.Operation.installOpenTasks -> {
                    val target = if (request.operation == WebSettingsProtocol.Operation.installTasksOrg)
                        SystemAppActions.tasksOrgPackage else SystemAppActions.openTasksPackage
                    val state = sync()
                    if (!state.readable || !state.types.getValue(SystemSyncPolicy.Type.TASKS).mode.allowsAndroid ||
                        packageInstalled(activity, target)) return unavailable()
                    val intent = SystemAppActions.taskInstallIntent(activity, target)
                    done(allowed() && open(intent))
                }
                WebSettingsProtocol.Operation.hideTaskReminder -> {
                    if (!showReminder()) return unavailable()
                    val content = activity.layoutInflater.inflate(R.layout.dialog_task_reminder_dismiss, null)
                    val remember = content.findViewById<CheckBox>(R.id.task_reminder_dont_show_again)
                    confirmAction(R.string.dashboard_task_reminder_dismiss_title,
                        activity.getString(R.string.dashboard_task_reminder_dismiss_text),
                        R.string.dashboard_task_reminder_hide, content) {
                        val hidden = runCatching {
                            showReminder() && allowed() &&
                                (!remember.isChecked || storeBoolean(prefs, AppPreferences.KEY_HIDE_TASK_APP_REMINDER, true))
                        }.getOrDefault(false)
                        if (hidden) activity.taskReminderHidden = true
                        done(hidden)
                    }
                }
                WebSettingsProtocol.Operation.openBatterySettings -> {
                    if (!batteryRestricted(sync())) return unavailable()
                    done(allowed() && (open(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) || open(appDetails())))
                }
                WebSettingsProtocol.Operation.readTransfers,
                WebSettingsProtocol.Operation.exportData -> {
                    if (loadingTransfers) return unavailable()
                    loadingTransfers = true
                    activity.lifecycleScope.launch {
                        val listing = withContext(Dispatchers.IO) {
                            runCatching { WebTransfers(activity.applicationContext, row, profile) }.getOrNull()
                        }
                        loadingTransfers = false
                        if (!allowed()) return@launch
                        if (listing == null || openingNativeScreen || !listing.current()) return@launch unavailable()
                        if (request.operation == WebSettingsProtocol.Operation.readTransfers) {
                            complete(listing.page(request.integer("offset").toInt()), null)
                            return@launch
                        }
                        val type = request.string("type")
                        val uid = request.args["uid"] as? String
                        val launched = runCatching {
                            activity.pickExport(listing.exportIntent(type, uid),
                                WebAppActivity.ExportState.Pending(row, profile, type, uid))
                        }.getOrDefault(false)
                        if (launched) openingNativeScreen = true
                        done(launched)
                    }
                }
                WebSettingsProtocol.Operation.readPresentation -> {
                    fun respond(binding: String?, unsyncedNotes: Boolean = false) {
                        if (!allowed()) return
                        // Read the current modes after any disk work, never before it.
                        val result = runCatching {
                            val state = sync()
                            JSONObject().apply {
                                state.types.keys.forEach { put(it.name.lowercase(), state.visible(it)) }
                                put("notesEditor", notesEditor(row))
                                if (unsyncedNotes) put("unsyncedNotes", true)
                                if (binding != null) put("offlineBinding", binding)
                                if (activity.hasDestination) put("destination", true)
                            }
                        }.getOrNull() ?: return unavailable()
                        complete(result, null)
                    }
                    val home = if (activity.isHome) WebCalendar.get().enabledProfile(row)?.takeIf {
                        it.name == profile && it.state == WebCalendarProfileState.ACTIVE
                    } else null
                    if (home == null) respond(null)
                    else activity.lifecycleScope.launch {
                        val binding = withContext(Dispatchers.IO) { WebOfflineBinding.read(activity, home) }
                        startNotesInWebHome(row) { canSwitchNotes() && WebHome.canOpen(activity, row) }
                        val unsynced = withContext(Dispatchers.IO) { hasUnsyncedNotes(row) }
                        respond(binding?.takeIf {
                            WebHome.canOpen(activity, row) && WebCalendar.get().enabledProfile(row) == home
                        }, unsynced)
                    }
                }
                WebSettingsProtocol.Operation.takeDestination ->
                    complete(JSONObject().put("path", activity.takeDestination() ?: JSONObject.NULL), null)
                WebSettingsProtocol.Operation.readNavigation -> {
                    val current = sync()
                    if (!current.readable) return unavailable()
                    val summary = JSONObject()
                    current.types.forEach { (type, state) ->
                        val inApp = current.onlyInApp(type)
                        val entry = JSONObject().put("mode", (if (inApp) SystemSyncPolicy.Mode.WEB_ONLY else state.mode).wireName())
                        if (!inApp) {
                            val page = systemPage ?: WebSystemSync(activity, row).also { systemPage = it }
                            page.writeStatus(entry, type, state, includeTime = false)
                        }
                        summary.put(type.name.lowercase(), entry)
                    }
                    complete(summary, null)
                }
                WebSettingsProtocol.Operation.readSystemSync -> {
                    val page = systemPage ?: WebSystemSync(activity, row).also { systemPage = it }
                    complete(page.snapshot(request), null)
                }
                WebSettingsProtocol.Operation.syncSystemType -> {
                    val type = SystemSyncPolicy.Type.valueOf(request.string("type").uppercase())
                    val requested = requestSystemSync(activity, account, row.creationId, type)
                    if (requested) systemPage?.refresh()
                    done(requested)
                }
                WebSettingsProtocol.Operation.openSystemApp -> {
                    val destination = when (request.string("type")) {
                        "calendar" -> R.string.dashboard_calendar_destination
                        "contacts" -> R.string.dashboard_contacts_destination
                        "tasks" -> R.string.dashboard_tasks_destination
                        else -> return unavailable()
                    }
                    val service = sync().types.getValue(SystemSyncPolicy.Type.valueOf(request.string("type").uppercase()))
                    if (!service.mode.allowsAndroid || !service.providerAvailable) return unavailable()
                    val intent = SystemAppActions.dashboardOpenIntent(activity, destination)
                    if (intent == null) return unavailable()
                    openingNativeScreen = SystemAppActions.launchSystemApp(intent) { activity.startActivity(it) }
                    done(openingNativeScreen)
                }
                WebSettingsProtocol.Operation.createCollection -> {
                    val type = when (request.string("type")) {
                        "calendar" -> Constants.ETEBASE_TYPE_CALENDAR
                        "contacts" -> Constants.ETEBASE_TYPE_ADDRESS_BOOK
                        "tasks" -> Constants.ETEBASE_TYPE_TASKS
                        else -> return unavailable()
                    }
                    done(open(CollectionActivity.newCreateCollectionIntent(activity, account, row.creationId, type)))
                }
                WebSettingsProtocol.Operation.readDeviceSettings -> complete(deviceSnapshot(prefs), null)
                WebSettingsProtocol.Operation.readAccountSettings -> {
                    activity.lifecycleScope.launch {
                        val pendingNotes = withContext(Dispatchers.IO) {
                            if (BuildConfig.DEBUG) beforeAccountReadForTesting?.invoke()
                            runCatching {
                                PendingNotesStore.forIdentity(activity, row.type, row.name, row.creationId).unsynced()
                                    .takeUnless { it.unreadable }?.count
                            }.getOrNull()
                        }
                        val failures = if (syncReport && allowed() && repairsEnabled(row))
                            withContext(Dispatchers.IO) { reports.failures(row) } else null
                        if (allowed()) {
                            val snapshot = runCatching {
                                accountSnapshot(row, account, pendingNotes, androidSettings, syncReport)
                            }.getOrNull()
                            if (failures != null) snapshot?.optJSONObject("repairs")?.apply {
                                put("failures", reports.offers(failures))
                                put("failureDraft", activity.reportDraft != null)
                            }
                            if (snapshot == null) done(false) else complete(snapshot, null)
                        }
                    }
                }
                Operation.syncAll -> {
                    // The account-wide manual path applies Android modes and native Notes ownership.
                    if (!sync().readable || !allowed()) return unavailable()
                    requestSync(activity, account, forceCollectionRefresh = true)
                    systemPage?.refresh()
                    done()
                }
                WebSettingsProtocol.Operation.readLinkedCalendar,
                WebSettingsProtocol.Operation.settleLinkedCalendar -> {
                    val uid = request.string("uid")
                    val shown = linkedCalendar?.takeIf { it.row == row && it.uid == uid && it.id == request.string("id") }
                    val settle = request.operation == WebSettingsProtocol.Operation.settleLinkedCalendar
                    val first = !settle && request.string("id").isEmpty()
                    if (!first && shown == null) return unavailable()
                    if (!settle && shown != null) return complete(shown.page(request.integer("offset").toInt()), null)
                    if (linkedCalendarBusy) return unavailable()
                    linkedCalendarBusy = true
                    linkedCalendar = null
                    activity.lifecycleScope.launch {
                        try {
                            if (shown != null) {
                                val settled = withContext(Dispatchers.IO) {
                                    runCatching { shown.settle(request.integer("line").toInt(), request.string("choice")) }.getOrDefault(false)
                                }
                                if (allowed()) done(settled)
                            } else {
                                val read = withContext(Dispatchers.IO) {
                                    runCatching { WebLinkedCalendar(activity.applicationContext, row, uid) }.getOrNull()
                                }
                                if (!allowed()) return@launch
                                if (read == null) return@launch unavailable()
                                linkedCalendar = read
                                complete(read.page(0), null)
                            }
                        } finally {
                            linkedCalendarBusy = false
                        }
                    }
                }
                WebSettingsProtocol.Operation.emailEventGuests -> {
                    activity.lifecycleScope.launch {
                        val intent = withContext(Dispatchers.IO) {
                            runCatching { guestEmail(row, account, request.string("uid"), request.string("item")) }.getOrNull()
                        }
                        if (!allowed()) return@launch
                        if (intent == null || openingNativeScreen) unavailable() else done(open(intent))
                    }
                }
                WebSettingsProtocol.Operation.readRemovedCalendars -> {
                    activity.lifecycleScope.launch {
                        val uids = withContext(Dispatchers.IO) {
                            runCatching { ReplicaStatus.removed(activity.applicationContext, account, row.creationId) }.getOrNull()
                        }
                        if (!allowed()) return@launch
                        if (uids == null) unavailable()
                        else complete(JSONObject().put("uids", JSONArray(uids.filter(WebSettingsProtocol.transferUid::matches).take(32))), null)
                    }
                }
                WebSettingsProtocol.Operation.refreshAfterInvitation -> {
                    requestSync(activity, account, forceCollectionRefresh = true, userInitiated = false)
                    done()
                }
                WebSettingsProtocol.Operation.openAccountPicker -> {
                    if (dialog != null) return unavailable()
                    var answered = false
                    fun cancelPicker() {
                        if (answered) return
                        answered = true
                        complete(null, WebSettingsProtocol.Error.CANCELLED)
                    }
                    dialog = NativeAccountPicker.show(activity, row, allowed, {
                        answered = true
                        unavailable()
                    }, cancel = ::cancelPicker) { selected ->
                        answered = true
                        val opened = WebHome.openSelected(activity, selected) ||
                            open(HomeActivity.newIntent(activity, selected))
                        done(opened)
                        if (opened) activity.closeProfile()
                    }?.also { shown ->
                        shown.setOnDismissListener {
                            if (dialog === shown) dialog = null
                            if (!answered) activity.lifecycleScope.launch { activity.lifecycle.withResumed { cancelPicker() } }
                        }
                    }
                }
                Operation.openSignInAgain -> {
                    if (dialog != null || !activity.matchesBoundRow(row) || !SignInAgain.available(activity, row))
                        return unavailable()
                    val opened = activity.signInAgain.show(activity, row, onClose = { if (dialog === it) dialog = null }) {
                        allowed() && activity.matchesBoundRow(row)
                    }
                    if (opened) dialog = activity.signInAgain.dialog
                    done(opened)
                }
                WebSettingsProtocol.Operation.addAccount -> done(open(Intent(activity, LoginActivity::class.java)))
                WebSettingsProtocol.Operation.openSubscription ->
                    if (CalendarWake.selfHosted(activity, account)) unavailable() // Billing lives on the hosted service.
                    else confirm(R.string.subscription_manage, activity.getString(R.string.web_settings_open_subscription, row.name)) {
                        open(Intent(Intent.ACTION_VIEW, Uri.parse(BillingManager.BILLING_MANAGE_URL))
                            .addCategory(Intent.CATEGORY_BROWSABLE))
                    }
                WebSettingsProtocol.Operation.setUseWebHome -> {
                    if (WebHome.choice(activity, row) == request.enabled) done()
                    else confirm(R.string.web_home_preference, activity.getString(R.string.web_settings_account_scope, row.name) +
                        "\n\n" + activity.getString(if (request.enabled) R.string.web_home_preference_summary else R.string.web_home_keep_android)) {
                        val saved = WebHome.setChoice(activity, row, request.enabled)
                        if (saved && !request.enabled && allowed()) activity.leaveForChoice(row)
                        saved
                    }
                }
                WebSettingsProtocol.Operation.beginNotesHandoff -> {
                    val target = request.string("owner")
                    val from = notesEditor(row)
                    if (switchingToWeb || webAttempt?.valid() == true || target == from || from == "transition" ||
                        !activity.hasBundledNotes() || !canSwitchNotes()) {
                        unavailable()
                        return
                    }
                    val message = if (target == "web") R.string.web_notes_confirm_web else R.string.web_notes_confirm_android
                    confirmAction(R.string.web_notes_confirm_title, activity.getString(message), R.string.web_notes_switch_editor) {
                        if (!canSwitchNotes() || notesEditor(row) != from || webAttempt?.valid() == true || switchingToWeb) {
                            unavailable()
                        } else if (target == "native") {
                            val attempt = WebAttempt(UUID.randomUUID().toString(), clock(), ::canSwitchNotes)
                            webAttempt = attempt
                            complete(JSONObject().put("attemptId", attempt.id), null)
                        } else {
                            switchingToWeb = true
                            activity.lifecycleScope.launch {
                                try {
                                    val switched = moveNotesToWeb(row, ::canSwitchNotes)
                                    io.silentsuite.sync.widgets.WidgetRefresh.notesChanged(activity)
                                    if (allowed()) {
                                        if (switched || notesEditor(row) == "web") done()
                                        else complete(null, if (notesEditor(row) == "native")
                                            WebSettingsProtocol.Error.BLOCKED else WebSettingsProtocol.Error.FAILED)
                                    }
                                } finally {
                                    switchingToWeb = false
                                }
                            }
                        }
                    }
                }
                WebSettingsProtocol.Operation.settleWebNotesHandoff -> {
                    val attempt = webAttempt
                    if (attempt == null || attempt.id != request.string("attemptId")) {
                        complete(null, WebSettingsProtocol.Error.STALE)
                        return
                    }
                    webAttempt = null
                    if (!attempt.valid() || notesEditor(row) != "web") {
                        complete(null, WebSettingsProtocol.Error.STALE)
                    } else if (request.string("result") == "blocked") {
                        complete(null, WebSettingsProtocol.Error.BLOCKED)
                    } else {
                        runCatching {
                            AccountSettings.writeNotesEditor(manager, account, row.creationId, profile,
                                NotesEditor.NATIVE, enableNative = true)
                        }
                        io.silentsuite.sync.widgets.WidgetRefresh.notesChanged(activity)
                        val switched = notesEditor(row) == "native"
                        if (switched) runCatching {
                            NotesSyncCoordinator.request(activity, account, row.creationId, NotesSyncPolicy.Trigger.TOGGLE)
                        }
                        done(switched)
                    }
                }
                WebSettingsProtocol.Operation.syncNativeNotesForHandoff -> {
                    val admission = NativeNotesCustody.acquire(activity, account, row.creationId)
                    if (admission == null) {
                        complete(null, if (notesEditor(row) == "web") WebSettingsProtocol.Error.WEB_NOTES
                            else WebSettingsProtocol.Error.BLOCKED)
                    } else admission.use {
                        val decision = NotesSyncCoordinator.request(activity, account, row.creationId, NotesSyncPolicy.Trigger.MANUAL)
                        done(decision != NotesSyncPolicy.Decision.DROPPED)
                    }
                }
                WebSettingsProtocol.Operation.setSystemSync -> {
                    if (androidSettings && repairsEnabled(row) && !sync().readable) return unavailable()
                    val type = SystemSyncPolicy.Type.entries.single { it.name.lowercase() == request.string("type") }
                    val mode = SystemSyncPolicy.Mode.entries.single { it.wireName() == request.string("mode") }
                    val service = when (type) {
                        SystemSyncPolicy.Type.CALENDAR -> R.string.settings_caldav
                        SystemSyncPolicy.Type.CONTACTS -> R.string.settings_carddav
                        SystemSyncPolicy.Type.TASKS -> R.string.settings_taskdav
                    }
                    val explanation = when (mode) {
                        SystemSyncPolicy.Mode.BOTH -> R.string.web_settings_sync_both
                        SystemSyncPolicy.Mode.ANDROID_ONLY -> R.string.web_settings_sync_android_only
                        SystemSyncPolicy.Mode.WEB_ONLY -> if (type == SystemSyncPolicy.Type.CALENDAR)
                            R.string.web_settings_sync_calendar_web_only else R.string.web_settings_sync_web_only
                    }
                    confirm(service, activity.getString(R.string.web_settings_account_scope, row.name) +
                        "\n\n" + activity.getString(explanation)) {
                        when (policy.setMode(account, row.creationId, type, mode)) {
                            SystemSyncPolicy.Result.APPLIED -> true
                            SystemSyncPolicy.Result.WAITING -> {
                                // An earlier pause can prevent recording the requested mode.
                                // Reply successfully only if the web readback can show that choice.
                                val stored = policy.read(account, row.creationId)
                                stored != null && stored.readable && stored.types[type]?.mode == mode
                            }
                            SystemSyncPolicy.Result.UNAVAILABLE, SystemSyncPolicy.Result.STALE -> false
                        }
                    }
                }
                Operation.reviewWebAppData -> {
                    val review = WebDataReview.read(row, profile, request.integer("offset").toInt())
                    storageReview = review
                    if (review == null) unavailable() else complete(review.page(), null)
                }
                Operation.confirmWebDataDeletion -> {
                    val review = storageReview
                    if (review == null || request.string("offer") != review.id || !review.current(row, profile))
                        return complete(null, WebSettingsProtocol.Error.STALE)
                    val issued = clock()
                    confirmAction(R.string.web_calendar_data_title, review.warning(activity, row),
                        if (review.kept) R.string.web_calendar_delete_kept else R.string.web_calendar_delete_data) {
                        // Only the native button may authorize cleanup, for the exact copy just reviewed.
                        val valid = storageReview === review && clock() - issued < 60_000L && activity.matchesBoundRow(row)
                        storageReview = null
                        done(valid && runCatching { review.delete(row, profile) }.getOrDefault(false))
                    }
                }
                WebSettingsProtocol.Operation.setNotesEnabled,
                WebSettingsProtocol.Operation.setNotesAutomaticNetwork,
                WebSettingsProtocol.Operation.setNotesSyncNowNetwork -> {
                    val admission = NativeNotesCustody.acquire(activity, account, row.creationId)
                        // The note widgets keep their own network choice under the web editor.
                        ?: AutoCloseable {}.takeIf {
                            request.operation == Operation.setNotesAutomaticNetwork && notesEditor(row) == "web"
                        }
                    if (admission == null) {
                        complete(null, if (notesEditor(row) == "web") WebSettingsProtocol.Error.WEB_NOTES
                            else WebSettingsProtocol.Error.UNAVAILABLE)
                    } else admission.use {
                        val saved = when (request.operation) {
                            WebSettingsProtocol.Operation.setNotesEnabled ->
                                NativeSyncSettings.setNativeNotesEnabled(activity, account, row.creationId, request.enabled)
                            WebSettingsProtocol.Operation.setNotesAutomaticNetwork ->
                                AccountSettings.writeNotesAutomaticNetwork(manager, account, request.notesNetwork())
                            else -> AccountSettings.writeNotesSyncNowNetwork(manager, account, request.notesNetwork())
                        }
                        if (saved) systemPage?.refresh()
                        done(saved)
                    }
                }
                WebSettingsProtocol.Operation.readBirthdaysState -> {
                    activity.lifecycleScope.launch {
                        if (!allowed()) return@launch
                        val (state, block) = runInterruptible(Dispatchers.IO) {
                            val state = NativeSyncSettings.readNativeBirthdays(activity, account, row.creationId) {
                                runBlocking(Dispatchers.Main.immediate) { allowed() }
                            }
                            state to SystemSyncPolicy(activity).contactsWriterBlock(account, row.creationId)
                        }
                        if (!allowed()) return@launch
                        if (block == ContactsWriterBlock.STALE) {
                            complete(null, WebSettingsProtocol.Error.STALE)
                            return@launch
                        }
                        complete(JSONObject().put("enabled", when (state) {
                            BirthdayMaintenance.State.ON -> true
                            BirthdayMaintenance.State.OFF -> false
                            BirthdayMaintenance.State.UNKNOWN -> JSONObject.NULL
                        }).put("blockedBy", block?.birthdaysError()?.wire ?: JSONObject.NULL), null)
                    }
                }
                WebSettingsProtocol.Operation.setBirthdaysEnabled -> {
                    activity.lifecycleScope.launch {
                        if (!allowed()) return@launch
                        val error = runInterruptible(Dispatchers.IO) {
                            val stillWanted = { runBlocking(Dispatchers.Main.immediate) { allowed() } }
                            val outcome = NativeSyncSettings.setNativeBirthdaysEnabled(
                                activity, account, row.creationId, request.enabled, stillWanted)
                            if (outcome is ContactsWrite.Refused && outcome.block != ContactsWriterBlock.STALE)
                                return@runInterruptible outcome.block.birthdaysError()
                            val state = NativeSyncSettings.readNativeBirthdays(activity, account, row.creationId, stillWanted)
                            val confirmed = (outcome as? ContactsWrite.Admitted)?.result?.status == BirthdayReconciler.RunStatus.DONE ||
                                state == if (request.enabled) BirthdayMaintenance.State.ON else BirthdayMaintenance.State.OFF
                            if (confirmed) null else WebSettingsProtocol.Error.FAILED
                        }
                        if (allowed()) complete(null, error)
                    }
                }
                WebSettingsProtocol.Operation.setConnectedCalendarsEnabled -> {
                    if (!activity.matchesBoundRow(row)) return unavailable()
                    if (!HostedCalendarSync.setEnabled(manager, account, row.creationId, request.enabled)) return done(false)
                    activity.lifecycleScope.launch {
                        val applied = withContext(Dispatchers.IO) {
                            runCatching { HostedCalendarSync.onPreferenceChanged(activity, account, row.creationId) }
                                .isSuccess
                        }
                        if (allowed()) done(applied)
                    }
                }
                WebSettingsProtocol.Operation.setWidgetsEnabled -> {
                    confirm(R.string.settings_widgets_enabled,
                        activity.getString(R.string.web_settings_account_scope, row.name) + "\n\n" +
                            activity.getString(if (request.enabled) R.string.settings_widgets_enabled_summary
                                else R.string.web_settings_disable_widgets)) {
                        val saved = AccountSettings.writeWidgetsEnabled(manager, account, request.enabled)
                        if (saved && allowed()) WidgetSettings.applyComponentState(activity.applicationContext)
                        saved
                    }
                }
                WebSettingsProtocol.Operation.openIntegrationPermissions -> {
                    val type = request.string("type")
                    fun eligible(): Integration? {
                        val state = sync()
                        val service = state.types.getValue(SystemSyncPolicy.Type.valueOf(type.uppercase()))
                        if (!state.readable || !service.mode.allowsAndroid || !service.providerAvailable) return null
                        return integration(type)
                    }
                    val target = eligible()
                    if (target == null) unavailable()
                    // Android asks its own question. One of ours in front of it would only repeat it.
                    else done(openPermissions(target))
                }
                WebSettingsProtocol.Operation.setSyncInterval -> {
                    val seconds = request.integer("seconds")
                    activity.lifecycleScope.launch {
                        val confirmed = try {
                            AccountSyncInterval(activity, row).save(seconds, allowed)
                        } catch (cancelled: kotlinx.coroutines.CancellationException) {
                            throw cancelled
                        } catch (_: Exception) {
                            false
                        }
                        if (allowed()) {
                            if (confirmed == null) unavailable() else done(confirmed)
                        }
                    }
                    return
                }
                WebSettingsProtocol.Operation.setSyncWifiOnly -> {
                    val settings = AccountSettings(activity, account)
                    settings.setSyncWiFiOnly(request.enabled)
                    systemPage?.refresh()
                    BackgroundRefresh.schedule(activity.applicationContext)
                    done(settings.syncWifiOnly == request.enabled)
                }
                WebSettingsProtocol.Operation.setBackgroundRefresh ->
                    done(BackgroundRefresh.set(activity.applicationContext, request.enabled))
                WebSettingsProtocol.Operation.setNewSync -> done(NewSync.set(manager, account, request.enabled))
                WebSettingsProtocol.Operation.clearLegacyWifiNetwork -> {
                    val settings = AccountSettings(activity, account)
                    val before = settings.syncWifiOnlySSID
                    if (before == null) done()
                    else confirm(R.string.settings_sync_wifi_only_ssid_remove_title,
                        activity.getString(R.string.web_settings_account_scope, row.name) + "\n\n" +
                            activity.getString(R.string.settings_sync_wifi_only_ssid_blocked, before)) {
                        if (settings.syncWifiOnlySSID != before) false
                        else {
                            settings.syncWifiOnlySSID = null
                            systemPage?.refresh()
                            settings.syncWifiOnlySSID == null
                        }
                    }
                }
                WebSettingsProtocol.Operation.setPreferTasksOrg -> {
                    val saved = storeBoolean(prefs, AppPreferences.KEY_PREFER_TASKSORG, request.enabled)
                    if (saved) feedback(R.string.app_settings_prefer_tasksorg_snack)
                    done(saved)
                }
                WebSettingsProtocol.Operation.openNotificationSettings -> done(
                    open(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, activity.packageName)) ||
                        open(appDetails())
                )
                WebSettingsProtocol.Operation.setChangeNotifications ->
                    done(storeBoolean(prefs, AppPreferences.KEY_CHANGE_NOTIFICATION, request.enabled))
                Operation.openClientCertificate ->
                    if (ClientCertificateSelection.read(activity, row) == null) unavailable()
                    else done(open(ClientCertificateActivity.newIntent(activity, account, row.creationId)))
                // The page of an own-server account holds no usable session, so Android changes the password.
                Operation.openPasswordChange ->
                    if (!CalendarWake.selfHosted(activity, account)) unavailable()
                    else done(open(ChangeEncryptionPasswordActivity.newIntent(activity, account, row.creationId)))
                Operation.readCalendarWake -> activity.lifecycleScope.launch {
                    val state = WebCalendarWake(activity, row).snapshot()
                    if (allowed()) complete(state, null)
                }
                Operation.setCalendarWake -> {
                    val wake = WebCalendarWake(activity, row)
                    if (!request.enabled) wake.turnOff()
                    activity.lifecycleScope.launch {
                        val answer = if (request.enabled) wake.discover() else null
                        if (!allowed()) return@launch unavailable()
                        val origin = answer?.origin
                        if (origin == null) {
                            val state = wake.snapshot(answer?.refusal)
                            if (allowed()) complete(state, null)
                        } else confirmAction(R.string.settings_calendar_wake,
                            activity.getString(R.string.calendar_wake_consent, WebCalendarWake.host(origin)),
                            R.string.calendar_wake_turn_on) {
                            activity.lifecycleScope.launch {
                                val state = wake.turnOn(origin)
                                if (allowed()) complete(state, null)
                            }
                        }
                    }
                }
                Operation.setAppLanguage -> {
                    val language = request.string("language")
                    val locales = if (language == "system") LocaleListCompat.getEmptyLocaleList()
                        else LocaleListCompat.forLanguageTags(language)
                    AppCompatDelegate.setApplicationLocales(locales)
                    done(AppCompatDelegate.getApplicationLocales() == locales)
                }
                WebSettingsProtocol.Operation.setTheme -> {
                    val mode = when (request.string("mode")) {
                        "light" -> AppCompatDelegate.MODE_NIGHT_NO
                        "dark" -> AppCompatDelegate.MODE_NIGHT_YES
                        else -> AppCompatDelegate.MODE_NIGHT_FOLLOW_SYSTEM
                    }
                    val saved = prefs.sharedPreferences.edit().putInt(AppPreferences.KEY_THEME_MODE, mode).commit() &&
                        prefs.themeMode == mode
                    if (saved && allowed()) AppCompatDelegate.setDefaultNightMode(mode)
                    done(saved)
                }
                WebSettingsProtocol.Operation.resetHints -> {
                    HintManager.resetHints(activity)
                    feedback(R.string.app_settings_reset_hints_success)
                    done()
                }
                WebSettingsProtocol.Operation.openUnsyncedNotes -> done(open(UnsyncedNotesActivity.newIntent(activity)))
                Operation.readCredits, Operation.readLicense -> activity.lifecycleScope.launch {
                    val result = withContext(Dispatchers.IO) {
                        runCatching {
                            if (request.operation == Operation.readCredits) licenses.credits()
                            else licenses.page(request.integer("index").toInt(), request.integer("offset").toInt())
                        }.getOrNull()
                    }
                    if (allowed()) {
                        if (result == null) unavailable() else complete(result, null)
                    }
                }
                Operation.saveReportDraft, Operation.readReportDraft,
                Operation.readReportPreview, Operation.useReport, Operation.useDebugInfo ->
                    reports.run(row, request, allowed, complete) { title, message, apply ->
                        val label = if (request.args["action"] == "clear") R.string.report_sync_clear else R.string.report_problem_send
                        confirmAction(title, message, label, apply = apply)
                    }
                WebSettingsProtocol.Operation.setNativeProxy -> {
                    val previous = WebSettingsProtocol.Endpoint(prefs.proxyHost, prefs.proxyPort)
                    val endpoint = request.proxyEndpoint ?: previous
                    if ((request.enabled || request.proxyEndpoint != null) && !validEndpoint(endpoint)) {
                        complete(null, WebSettingsProtocol.Error.INVALID)
                        return
                    }
                    val message = if (request.enabled || request.proxyEndpoint != null)
                        activity.getString(if (request.enabled) R.string.web_settings_proxy_endpoint
                            else R.string.web_settings_proxy_endpoint_disabled, endpoint.host, endpoint.port)
                    else activity.getString(R.string.app_settings_override_proxy_off)
                    confirmDevice(R.string.app_settings_override_proxy, message) {
                        if (request.proxyEndpoint == null &&
                            (prefs.proxyHost != previous.host || prefs.proxyPort != previous.port)) false
                        else prefs.sharedPreferences.edit()
                            .putBoolean(AppPreferences.KEY_OVERRIDE_PROXY, request.enabled)
                            .putString(AppPreferences.KEY_PROXY_HOST, endpoint.host)
                            .putInt(AppPreferences.KEY_PROXY_PORT, endpoint.port).commit() &&
                            prefs.overrideProxy == request.enabled && prefs.proxyHost == endpoint.host && prefs.proxyPort == endpoint.port
                    }
                }
                WebSettingsProtocol.Operation.setDistrustSystemCertificates ->
                    confirmDevice(R.string.app_settings_distrust_system_certs, activity.getString(
                        if (request.enabled) R.string.app_settings_distrust_system_certs_on
                        else R.string.app_settings_distrust_system_certs_off)) {
                        storeBoolean(prefs, AppPreferences.KEY_DISTRUST_SYSTEM_CERTS, request.enabled)
                    }
                WebSettingsProtocol.Operation.resetCertificates -> {
                    if (!BuildConfig.customCerts) unavailable()
                    else confirmDevice(R.string.app_settings_reset_certificates,
                        activity.getString(R.string.app_settings_reset_certificates_summary)) {
                        CustomCertManager.resetCertificates(activity).also {
                            if (it) feedback(R.string.app_settings_reset_certificates_success)
                        }
                    }
                }
                WebSettingsProtocol.Operation.setLogToFile ->
                    confirmDevice(R.string.app_settings_log_to_external_storage, activity.getString(
                        if (request.enabled) R.string.app_settings_log_to_external_storage_off
                        else R.string.app_settings_log_to_external_storage_on)) {
                        storeBoolean(prefs, AppPreferences.KEY_LOG_TO_FILE, request.enabled)
                    }
                Operation.removePhoneCopies -> {
                    val type = SystemSyncPolicy.Type.valueOf(request.string("type").uppercase())
                    val target = integration(request.string("type"))
                    if (type == SystemSyncPolicy.Type.CONTACTS) return unavailable()
                    if (target != null && target.permissions.any { activity.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED })
                        return done(openPermissions(target))
                    fun finish(result: PhoneCopies.Result) {
                        if (result == PhoneCopies.Result.UNSENT) feedback(R.string.web_settings_remove_copies_unsent)
                        complete(null, when (result) {
                            PhoneCopies.Result.REMOVED -> null
                            // The message above has said it.
                            PhoneCopies.Result.UNSENT -> WebSettingsProtocol.Error.CANCELLED
                            PhoneCopies.Result.UNAVAILABLE -> WebSettingsProtocol.Error.UNAVAILABLE
                        })
                    }
                    activity.lifecycleScope.launch {
                        val blocked = withContext(Dispatchers.IO) { PhoneCopies.blocked(activity, row, type) }
                        if (!allowed()) return@launch
                        if (blocked != null) return@launch finish(blocked)
                        confirmAction(R.string.web_settings_remove_copies, activity.getString(
                            if (type == SystemSyncPolicy.Type.CALENDAR) R.string.web_settings_remove_calendar_copies
                            else R.string.web_settings_remove_task_copies, row.name), R.string.web_settings_remove_copies_action) {
                            activity.lifecycleScope.launch {
                                val result = withContext(Dispatchers.IO) { PhoneCopies.remove(activity, row, type) }
                                if (allowed()) finish(result)
                            }
                        }
                    }
                }
                Operation.shareLog -> done(Logger.shareIntent(activity)?.let(::open) == true)
                WebSettingsProtocol.Operation.setVerboseLogging ->
                    confirmDevice(R.string.app_settings_log_verbose, activity.getString(
                        if (request.enabled) R.string.app_settings_log_verbose_summary
                        else R.string.web_settings_disable_verbose_logging)) {
                        storeBoolean(prefs, AppPreferences.KEY_LOG_VERBOSE, request.enabled)
                    }
                Operation.readSignOutCount -> activity.lifecycleScope.launch {
                    // Only the aggregate leaves Android. The native confirmation reads fresh keys and Notes.
                    val count = withContext(Dispatchers.IO) {
                        runCatching {
                            if (DeviceSignOut.readMarker(activity)?.row == row) return@runCatching null
                            val notes = PendingNotesStore.forIdentity(activity, row.type, row.name, row.creationId).unsynced()
                            if (notes.unreadable) return@runCatching null
                            DeviceSignOut.nativeKeys(activity, row)?.let { it.size.toLong() + notes.count }
                        }.getOrNull()
                    }
                    if (allowed()) complete(JSONObject().put("count", count ?: JSONObject.NULL), null)
                }
                // Both open the one native sign-out question. Nothing the page sends can remove anything: only
                // the tap on that native screen can. The old entry has no count, so its count is unknown.
                WebSettingsProtocol.Operation.reviewRemoveAccount, WebSettingsProtocol.Operation.reviewDeviceSignOut -> {
                    val count = (request.args["webCount"] as? Long)?.takeIf { it in 0L..1_000_000L }
                    val opened = DeviceSignOut.open(activity, DeviceSignOut.Review(row, profile, count, request.args["webToken"] as? String))
                    if (opened) openingNativeScreen = true
                    done(opened)
                }
                WebSettingsProtocol.Operation.awaitDeviceSync -> activity.lifecycleScope.launch {
                    withContext(Dispatchers.IO) { DeviceSignOut.awaitSyncs(activity, row) }
                    complete(null, null)
                }
                // Answered by the channel before admission, on the sign-in document only.
                // Guide operations require the fragment and lifecycle checks in WebSettingsChannel.
                Operation.importCollection, Operation.readGuideStatus, Operation.reviewGuide, Operation.startGuide, Operation.decideGuide,
                WebSettingsProtocol.Operation.adoptSession -> unavailable()
            }
        } catch (_: Exception) {
            done(false)
        }
    }

    private fun storeBoolean(prefs: AppPreferences, key: String, value: Boolean): Boolean =
        prefs.sharedPreferences.edit().putBoolean(key, value).commit() &&
            prefs.sharedPreferences.getBoolean(key, !value) == value

    private fun validEndpoint(endpoint: WebSettingsProtocol.Endpoint) =
        endpoint.host.length <= 253 && ProxySettingsValidation.isValidHost(endpoint.host) && endpoint.port in 1..65535

    /** The email draft for the guests of one synced event, with its calendar file attached. */
    private fun guestEmail(row: ExactAccountIdentity, account: Account, uid: String, itemUid: String): Intent? {
        fun current() = ExactAccountRouting.validate(account, row.creationId, App.accountType, manager) != null
        if (!current()) return null
        val context = activity.applicationContext
        val cache = EtebaseLocalCache.getInstance(context, account.name)
        val content = synchronized(cache) {
            val collections = EtebaseLocalCache.getEtebase(context, HttpClient.sharedClient, AccountSettings(context, account)).collectionManager
            val collection = cache.collectionGet(collections, uid)
            if (!current() || collection.collectionType != Constants.ETEBASE_TYPE_CALENDAR) return null
            cache.itemGet(collections.getItemManager(collection.col), uid, itemUid)?.takeIf { !it.item.isDeleted }?.content
        } ?: return null
        val event = Event.eventsFromReader(StringReader(content)).firstOrNull()?.takeIf { it.canEmailAttendees() } ?: return null
        return EventEmailInvitation(context, account).createIntent(event, content)
    }

    private fun open(intent: Intent): Boolean = try {
        activity.startActivity(intent)
        openingNativeScreen = true
        true
    } catch (_: ActivityNotFoundException) {
        false
    }

    private fun appDetails() =
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", activity.packageName, null))

    private fun openPermissions(integration: Integration): Boolean {
        val missing = integration.permissions.filter { activity.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
        val needsSettings = missing.any {
            it in requestedPermissions && !ActivityCompat.shouldShowRequestPermissionRationale(activity, it)
        }
        if (missing.isEmpty() || needsSettings) return open(appDetails())
        requestedPermissions.addAll(missing)
        ActivityCompat.requestPermissions(activity, missing.toTypedArray(), PERMISSIONS_REQUEST)
        return true
    }

    private fun feedback(message: Int) {
        Snackbar.make(activity.findViewById(android.R.id.content), message, Snackbar.LENGTH_LONG).show()
    }

    private fun WebSettingsProtocol.Request.notesNetwork() =
        if (string("policy") == "wifiOnly") NotesNetworkPolicy.Allowed.WIFI_ONLY else NotesNetworkPolicy.Allowed.ANY_NETWORK

    private fun SystemSyncPolicy.Mode.wireName() = when (this) {
        SystemSyncPolicy.Mode.BOTH -> "both"
        SystemSyncPolicy.Mode.ANDROID_ONLY -> "androidOnly"
        SystemSyncPolicy.Mode.WEB_ONLY -> "webOnly"
    }

    private fun deviceSnapshot(prefs: AppPreferences) = JSONObject()
        .put("appVersion", BuildConfig.VERSION_NAME)
        // The selected override can be empty even when the bundled page is in German or Italian.
        .put("appLanguage", when (val language = AppCompatDelegate.getApplicationLocales()[0]?.language) {
            null -> "system"
            "en", "de" -> language
            else -> JSONObject.NULL
        })
        .put("preferTasksOrg", prefs.preferTasksOrg)
        .put("notificationsAllowed", NotificationManagerCompat.from(activity).areNotificationsEnabled())
        .put("showChangeNotification", prefs.showChangeNotification)
        .put("theme", when (prefs.themeMode) {
            AppCompatDelegate.MODE_NIGHT_NO -> "light"
            AppCompatDelegate.MODE_NIGHT_YES -> "dark"
            else -> "system"
        })
        .put("proxyEnabled", prefs.overrideProxy)
        .put("proxyConfigured", validEndpoint(WebSettingsProtocol.Endpoint(prefs.proxyHost, prefs.proxyPort)))
        .put("distrustSystemCertificates", prefs.distrustSystemCertificates)
        .put("canResetCertificates", BuildConfig.customCerts)
        .put("logToFile", prefs.logToFile)
        .put("verboseLogging", prefs.verboseLogging)

    private fun accountSnapshot(row: ExactAccountIdentity, account: Account, pendingNotes: Int?,
                                androidSettings: Boolean, syncDetails: Boolean): JSONObject {
        val records = checkNotNull(WebCalendar.get().records())
        val settings = AccountSettings(activity, account)
        val policy = SystemSyncPolicy(activity)
        val sync = checkNotNull(policy.read(account, row.creationId))
        val notes = AccountSettings.notesNetworkSettings(manager, account)
        // This is the native row/profile match. The web session checks its own authenticated identity.
        val bound = activity.matchesBoundRow(row)
        val active = bound && WebCalendar.get().enabledProfile(row) != null
        val showRepairs = androidSettings && active && repairsEnabled(row)
        fun NotesNetworkPolicy.Allowed.wire() = if (this == NotesNetworkPolicy.Allowed.WIFI_ONLY) "wifiOnly" else "any"
        val states = JSONObject()
        sync.types.forEach { (type, state) ->
            states.put(type.name.lowercase(), JSONObject().put("mode", state.mode.wireName())
                .put("availability", when {
                    !sync.readable -> "unavailable"
                    state.waiting -> "waiting"
                    !state.mode.allowsAndroid || !state.providerAvailable -> "unavailable"
                    !state.permissionGranted -> "permissionRequired"
                    !state.manual -> "waiting"
                    else -> "ready"
                })
                .put("automatic", state.automatic).apply {
                    if (androidSettings && active && sync.readable && state.mode.allowsAndroid) {
                        val page = systemPage ?: WebSystemSync(activity, row).also { systemPage = it }
                        put("status", JSONObject().also { page.writeStatus(it, type, state, includeTime = true, includeIssue = syncDetails && showRepairs) })
                    }
                })
        }
        val interval = AccountSyncInterval(activity, row).read(sync, settings)
        return JSONObject()
            .put("matchesBoundAccount", bound)
            .put("canSignInAgain", active && SignInAgain.available(activity, row))
            .put("useWebHome", WebHome.choice(activity, row) == true)
            .put("activeConsent", active)
            .put("hasEarlierWebData", records.any { it.state == WebCalendarProfileState.KEPT && it.sameAccount(row) })
            .put("notesEditor", notesEditor(row))
            .put("connectedCalendarsEnabled", HostedCalendarSync.enabled(manager, account, row.creationId))
            .put("notesEnabled", AccountSettings.notesEnabled(manager, account))
            .put("notesAutomaticNetwork", notes.automatic.wire())
            .put("notesSyncNowNetwork", notes.syncNow.wire())
            .put("widgetsEnabled", AccountSettings.widgetsEnabled(manager, account))
            .put("calendarWidgetsAvailable", states.getJSONObject("calendar").getString("availability") == "ready")
            .put("integrations", states)
            .apply {
                if (showRepairs) {
                    check(sync.readable || policy.hasUnreadableModes(account, row.creationId))
                    val repairs = syncRepairs(account, sync)
                    if (syncDetails) {
                        repairs.put("pendingNotes", pendingNotes ?: JSONObject.NULL)
                        if (getBoolean("notesEnabled") && getString("notesEditor") == "native") {
                            val page = systemPage ?: WebSystemSync(activity, row).also { systemPage = it }
                            repairs.put("notesStatus", page.notesStatus())
                        }
                    }
                    put("repairs", repairs)
                }
            }
            .put("syncInterval", interval?.takeIf { it in WebSettingsProtocol.intervals } ?: AccountSettings.SYNC_INTERVAL_MANUALLY)
            .put("syncWifiOnly", settings.syncWifiOnly)
            // It runs for shared hosted sessions only; an own server's types on the phone sync natively.
            .apply { if (!CalendarWake.selfHosted(activity, account)) put("backgroundRefresh", BackgroundRefresh.enabled(activity)) }
            .put("newSync", NewSync.state(manager, account).name.lowercase())
            .put("hasLegacyWifiNetwork", settings.syncWifiOnlySSID != null)
            .put("canRecoverDeletedContacts", bound && !settings.etebaseSession.isNullOrBlank())
            // An unreadable count must keep recovery available.
            .put("hasUnsyncedNotes", pendingNotes != 0)
            .put("canRemoveAccount", active && records.any { it.owner == row && it.live })
            .put("hosted", !CalendarWake.selfHosted(activity, account))
            .put("clientCertificate", ClientCertificateSelection.read(activity, row) != null)
    }

    fun canEnableMasterSync(row: ExactAccountIdentity): Boolean {
        val account = Account(row.name, row.type)
        val sync = SystemSyncPolicy(activity).read(account, row.creationId) ?: return false
        return sync.readable && masterPaused(account, sync)
    }

    // Manual schedules need no device-wide change, even when master sync is off.
    private fun masterPaused(account: Account, sync: SystemSyncPolicy.Snapshot) =
        sync.interval > 0 && !ContentResolver.getMasterSyncAutomatically() && sync.types.any { (type, state) ->
            state.manual && integration(type.name.lowercase())?.let {
                ContentResolver.getSyncAutomatically(account, it.authority)
            } == true
        }

    private fun batteryRestricted(sync: SystemSyncPolicy.Snapshot) =
        sync.readable && sync.types.values.any { it.automatic } && SchedulingDiagnostics.batteryRestricted(activity)

    private fun taskReminder(sync: SystemSyncPolicy.Snapshot, prefs: AppPreferences): Boolean {
        val tasks = sync.types.getValue(SystemSyncPolicy.Type.TASKS)
        return tasks.mode.allowsAndroid && !tasks.providerAvailable && !activity.taskReminderHidden && !prefs.hideTaskAppReminder
    }

    private fun syncRepairs(account: Account, sync: SystemSyncPolicy.Snapshot): JSONObject {
        val tasks = sync.types.getValue(SystemSyncPolicy.Type.TASKS)
        val androidTasks = sync.readable && tasks.mode.allowsAndroid
        val provider = when (TaskProviderHandling.wantedForSyncPolicy(activity)) {
            TaskProvider.ProviderName.TasksOrg -> "tasksOrg"
            TaskProvider.ProviderName.OpenTasks -> "openTasks"
            else -> "none"
        }
        return JSONObject()
            .put("unreadable", !sync.readable)
            .put("masterPaused", sync.readable && masterPaused(account, sync))
            .put("batteryRestricted", batteryRestricted(sync))
            .put("taskProvider", provider)
            .put("installTasksOrg", androidTasks && !packageInstalled(activity, SystemAppActions.tasksOrgPackage))
            .put("installOpenTasks", androidTasks && !packageInstalled(activity, SystemAppActions.openTasksPackage))
            .put("taskReminder", androidTasks && taskReminder(sync, AppPreferences(activity)))
    }

    private fun ContactsWriterBlock.birthdaysError(): WebSettingsProtocol.Error = when (this) {
        ContactsWriterBlock.PAUSED -> WebSettingsProtocol.Error.CONTACTS_SYNC_PAUSED
        ContactsWriterBlock.ENABLING -> WebSettingsProtocol.Error.CONTACTS_SYNC_ENABLING
        ContactsWriterBlock.STALE -> WebSettingsProtocol.Error.STALE
    }

    private data class Integration(val authority: String, val permissions: List<String>)

    private fun integration(type: String): Integration? = when (type) {
        "calendar" -> Integration(CalendarContract.AUTHORITY,
            listOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR))
        "contacts" -> Integration(App.addressBooksAuthority,
            listOf(Manifest.permission.READ_CONTACTS, Manifest.permission.WRITE_CONTACTS))
        "tasks" -> TaskProviderHandling.getWantedTaskSyncProvider(activity)?.let {
            Integration(it.authority, it.permissions.toList())
        }
        else -> null
    }

    companion object {
        internal var notesClockForTesting: (() -> Long)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }

        private fun clock() = notesClockForTesting?.invoke() ?: SystemClock.elapsedRealtime()

        private const val PERMISSIONS_REQUEST = 4740

        @Volatile
        internal var beforeAccountReadForTesting: (() -> Unit)? = null
            set(value) {
                check(BuildConfig.DEBUG)
                field = value
            }
    }
}

/** Fits the Settings channel's reply limit with room for the envelope. */
/**
 * The shared session a web sign-in row holds, for a view whose profile is already bound to that exact
 * row (the web home's channel, or the probe host), or null. Shared rows only.
 */
internal fun sharedRowSession(context: android.content.Context, row: ExactAccountIdentity): String? = runCatching {
    val manager = AccountManager.get(context)
    val account = android.accounts.Account(row.name, row.type)
    val evidence = io.silentsuite.sync.ui.setup.SharedSessionRows.Evidence(
        manager.getUserData(account, AccountSettings.KEY_CREATION_ID), row.creationId,
        AccountSettings.setupState(manager, account,
            io.silentsuite.sync.ui.setup.PostLoginSetupMigration.isBootstrapped(context)),
        manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED),
        AccountSettings.webHomeChoice(manager, account, row.creationId),
    )
    // The caller has already bound its view's profile to the exact row.
    if (!io.silentsuite.sync.ui.setup.SharedSessionRows.allowsAdopt(evidence, profileBoundToRow = true, pageHasSession = false))
        return@runCatching null
    manager.getUserData(account, AccountSettings.KEY_ETEBASE_SESSION)?.takeIf { it.length <= ADOPT_SESSION_CHARS }
}.getOrNull()

private const val ADOPT_SESSION_CHARS = 7000
