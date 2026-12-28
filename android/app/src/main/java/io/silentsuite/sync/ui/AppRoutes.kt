/*
 * Copyright © SilentSuite contributors.
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.SystemClock
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.ui.settings.SettingsCategory
import io.silentsuite.sync.ui.webapp.WebHome

/**
 * Opens an exact place in the app for an exact account. Every intent goes through the private
 * [HomeActivity], which checks the account generation, setup, an unfinished sign-out, consent and
 * the WebView at the tap. A stale row never opens another account.
 */
internal object AppRoutes {
    /** [path] is a page of the bundled web app. HOME keeps the page that is already open. */
    enum class Page(val path: String?) {
        HOME(null),
        CALENDAR("/calendar/"), TASKS("/tasks/"), CONTACTS("/contacts/"), NOTES("/notes/"),
        SETTINGS("/settings/"), ACCOUNT("/settings/account/"), SECURITY("/settings/security/"),
        SHARING("/settings/sharing/"), EXPERIMENTAL("/settings/experimental/"),
        SYNC("$ANDROID#system-sync"), DATE_TIME("$ANDROID#date-time"), CALENDAR_SETTINGS("$ANDROID#calendar"),
        APPEARANCE("$ANDROID#appearance"), EXTRAS("$ANDROID#extras"), NOTES_SETTINGS("$ANDROID#notes"),
        TRANSFERS("$ANDROID#transfers"), HELP("$ANDROID#help"), NETWORK("$ANDROID#network"),
        DIAGNOSTICS("$ANDROID#diagnostics"), WEB_DATA("$ANDROID#android-home"), ADVANCED("$ANDROID#advanced"),
    }

    fun page(context: Context, row: ExactAccountIdentity, page: Page): Intent = web(context, row, page.path)

    fun sync(context: Context, row: ExactAccountIdentity, type: SystemSyncPolicy.Type): Intent =
        web(context, row, "$ANDROID#${type.name.lowercase()}-sync")

    fun collection(context: Context, row: ExactAccountIdentity, type: CollectionInfo.Type, uid: String): Intent {
        val name = when (type) {
            CollectionInfo.Type.CALENDAR -> "calendar"
            CollectionInfo.Type.ADDRESS_BOOK -> "contacts"
            CollectionInfo.Type.TASKS -> "tasks"
            CollectionInfo.Type.NOTES -> "notes"
        }
        return web(context, row, "$ANDROID#collection/$name/${Uri.encode(uid)}")
    }

    /** Where an old settings screen went. */
    fun page(category: SettingsCategory): Page = when (category) {
        SettingsCategory.HOME -> Page.SETTINGS
        SettingsCategory.ACCOUNT -> Page.ACCOUNT
        SettingsCategory.SYNC -> Page.SYNC
        SettingsCategory.NOTIFICATIONS, SettingsCategory.APPEARANCE -> Page.APPEARANCE
        SettingsCategory.EXPERIMENTAL -> Page.EXPERIMENTAL
        SettingsCategory.HELP -> Page.HELP
        SettingsCategory.ADVANCED -> Page.ADVANCED
    }

    /**
     * The row behind an account Android itself names right now, also for one of its address books.
     * Never for a stored or posted account: those must bring the generation they captured.
     */
    fun owner(context: Context, account: Account): ExactAccountIdentity? = runCatching {
        val main = if (account.type == App.addressBookAccountType)
            LocalAddressBook(context, account, null).mainAccountOrNull else account
        main?.takeIf { it.type == App.accountType }?.let {
            AccountManager.get(context).getUserData(it, AccountSettings.KEY_CREATION_ID)?.takeIf(String::isNotBlank)
                ?.let { id -> ExactAccountIdentity(it.type, it.name, id) }
        }
    }.getOrNull()

    /** Opens note [uid], or a new note in [notebook] or the usual one. The Notes page takes the fragment away again. */
    fun note(context: Context, row: ExactAccountIdentity, uid: String?, notebook: String? = null): Intent =
        web(context, row, "/notes/#" + when {
            uid != null -> "note/${Uri.encode(uid)}"
            notebook != null -> "new/${Uri.encode(notebook)}"
            else -> "new"
        })

    /** The native sign-out question. It removes nothing by itself. */
    fun signOut(context: Context, row: ExactAccountIdentity): Intent =
        intent(context, account(row), row.creationId, SIGN_OUT)

    /** The screen that needs no renderer. */
    fun recovery(context: Context, row: ExactAccountIdentity, reason: WebHome.RecoveryReason): Intent =
        intent(context, account(row), row.creationId, RECOVERY + reason.name)

    /** From stored or posted extras. Missing or stale values open nothing instead of another account. */
    fun exact(context: Context, account: Account?, creationId: String?, page: Page): Intent =
        intent(context, account, creationId, page.path ?: HOME)

    /** Only for entries that belong to the device. The active account is resolved at the tap. */
    fun active(context: Context, page: Page): Intent =
        base(context, page.path ?: HOME, "active")

    /**
     * Where an intent leads that an earlier version left in a notification, or null for any other intent. The manifest
     * keeps the removed screens' names as private aliases, so only this app's own intents can carry them.
     */
    fun earlier(context: Context, intent: Intent): Intent? {
        val account = runCatching { intent.getParcelableExtra<Account>(HomeActivity.EXTRA_ACCOUNT) }.getOrNull()
        return when (intent.component?.className) {
            EARLIER_SETTINGS -> {
                val page = page(SettingsCategory.fromRoute(intent.getStringExtra("settings_category")))
                when {
                    intent.getBooleanExtra("unsynced_notes", false) -> UnsyncedNotesActivity.newIntent(context)
                    account == null -> active(context, page)
                    else -> exact(context, account, intent.getStringExtra(HomeActivity.EXTRA_CREATION_ID), page)
                }
            }
            EARLIER_COLLECTION -> exact(context, account, intent.getStringExtra("creationId"), Page.SYNC)
            else -> null
        }
    }

    /** The destination of an intent made here, or null. An exported alias can never carry one. */
    internal fun destination(intent: Intent): String? =
        intent.takeIf { it.action == ACTION_OPEN_ROUTE && it.component?.className == HomeActivity::class.java.name }
            // Reopening the task from Recents must not repeat an old notification.
            ?.takeIf { it.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0 }
            ?.getStringExtra(EXTRA_DESTINATION)

    internal fun recoveryReason(destination: String): WebHome.RecoveryReason? =
        destination.takeIf { it.startsWith(RECOVERY) }?.removePrefix(RECOVERY)?.let { name ->
            WebHome.RecoveryReason.values().firstOrNull { it.name == name }
        }

    private fun web(context: Context, row: ExactAccountIdentity, path: String?): Intent =
        intent(context, account(row), row.creationId, path ?: HOME)

    private fun intent(context: Context, account: Account?, creationId: String?, destination: String): Intent =
        base(context, destination, creationId.orEmpty())
            // Null values stay in the intent, so the check at the tap refuses it.
            .putExtra(HomeActivity.EXTRA_ACCOUNT, account)
            .putExtra(HomeActivity.EXTRA_CREATION_ID, creationId)

    private fun base(context: Context, destination: String, owner: String): Intent =
        Intent(context, HomeActivity::class.java).setAction(ACTION_OPEN_ROUTE)
            // Extras do not identify a PendingIntent. The clock keeps Android from only bringing a task
            // forward that an equal earlier intent started. No account name in the address.
            .setData(Uri.Builder().scheme("silentsuite-route").authority("open").appendPath(owner)
                .appendPath(destination).appendPath(SystemClock.elapsedRealtimeNanos().toString()).build())
            .putExtra(EXTRA_DESTINATION, destination)

    private fun account(row: ExactAccountIdentity) = Account(row.name, row.type)

    private const val EARLIER_SETTINGS = "io.silentsuite.sync.ui.AppSettingsActivity"
    private const val EARLIER_COLLECTION = "io.silentsuite.sync.ui.etebase.CollectionActivity"
    private const val ANDROID = "/settings/android/"
    internal const val ACTION_OPEN_ROUTE = "io.silentsuite.sync.action.OPEN_ROUTE"
    private const val EXTRA_DESTINATION = "destination"
    internal const val HOME = "home"
    internal const val SIGN_OUT = "sign-out"
    private const val RECOVERY = "recovery:"
}
