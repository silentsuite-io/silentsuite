package io.silentsuite.sync.syncadapter

import android.accounts.AccountManager
import android.app.Activity
import android.app.NotificationManager
import android.app.PendingIntent
import android.accounts.Account
import android.content.Context
import android.content.Intent
import android.database.sqlite.SQLiteException
import android.net.Uri
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import at.bitfire.ical4android.CalendarStorageException
import at.bitfire.vcard4android.ContactsStorageException
import com.etebase.client.exceptions.*
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.R
import io.silentsuite.sync.SavedSignIn
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.resource.LocalAddressBook
import io.silentsuite.sync.ui.AppRoutes
import io.silentsuite.sync.ui.ClientCertificateActivity
import io.silentsuite.sync.ui.DebugInfoActivity
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.HomeActivity
import io.silentsuite.sync.ui.WebViewActivity
import io.silentsuite.sync.ui.setup.LoginFailureMessagePolicy
import io.silentsuite.sync.ui.setup.SharedSessionRows
import io.silentsuite.sync.ui.webapp.DeviceSignOut
import io.silentsuite.sync.ui.webapp.WebCalendar
import io.silentsuite.sync.utils.EventEmailInvitation
import io.silentsuite.sync.utils.NotificationUtils
import io.silentsuite.sync.ui.settings.SettingsCategory
import java.util.logging.Level

/** [accountName] is the main account's name; [cancelAccount] removes what was posted for it at sign-out. */
class SyncNotification(internal val context: Context, internal val notificationTag: String, internal val notificationId: Int,
    private var accountName: String? = null) {

    internal val notificationManager: NotificationManagerCompat
    lateinit var detailsIntent: Intent
        internal set
    internal var messageInt: Int = 0
    internal var messageString: String? = null

    private var throwable: Throwable? = null

    init {
        this.notificationManager = NotificationManagerCompat.from(context)
    }

    fun setThrowable(e: Throwable, authority: String) {
        throwable = e
        if (e is UnauthorizedException) {
            Logger.log.log(Level.SEVERE, "Not authorized anymore", e)
            messageInt = R.string.sync_error_unauthorized
        } else if (e is TemporaryServerErrorException) {
            Logger.log.log(Level.SEVERE, "Service unavailable")
            messageInt = R.string.sync_error_unavailable
        } else if (e is PermissionDeniedException) {
            Logger.log.log(Level.SEVERE, "Permission denied", e)
            messageString = context.getString(R.string.sync_error_permission_denied, e.localizedMessage)
        } else if (e is ServerErrorException || e is HttpException) {
            Logger.log.log(Level.SEVERE, "HTTP Exception during sync", e)
            messageInt = R.string.sync_error_http_dav
        } else if (e is CalendarStorageException || e is ContactsStorageException || e is SQLiteException) {
            Logger.log.log(Level.SEVERE, "Couldn't access local storage", e)
            messageInt = R.string.sync_error_local_storage
        } else {
            Logger.log.log(Level.SEVERE, "Unknown sync error", e)
            messageInt = R.string.sync_error
        }

        detailsIntent = Intent(context, NotificationHandlerActivity::class.java)
        detailsIntent.putExtra(DebugInfoActivity.KEY_THROWABLE, e)
        detailsIntent.putExtra(DebugInfoActivity.KEY_SYNC_AUTHORITY, authority)
        detailsIntent.putExtra(DebugInfoActivity.KEY_ERROR_AT, System.currentTimeMillis())
        detailsIntent.data = Uri.parse("uri://" + javaClass.name + "/" + notificationTag)
    }

    /** Uses the generation captured when the sync began; never rereads a mutable account row. */
    fun setAccount(account: Account, capturedCreationId: String?) {
        detailsIntent.putExtra(Constants.KEY_ACCOUNT, account)
        detailsIntent.putExtra(HomeActivity.EXTRA_CREATION_ID, capturedCreationId)
        accountName = mainName(context, account)
    }

    /** After an unauthorized answer: whether it ended a shared row's current session, see [SharedSessionRows]. */
    fun setSessionUsed(account: Account, tokenUsed: String?) {
        val manager = AccountManager.get(context)
        detailsIntent.putExtra(EXTRA_SESSION_ENDED, runCatching {
            SharedSessionRows.signOutAfterUnauthorized(manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED),
                tokenUsed, SavedSignIn.peek(manager, account, AccountSettings.KEY_ETEBASE_SESSION))
        }.getOrDefault(false))
    }

    fun notify(title: String, state: String) {
        val message = messageString ?: context.getString(messageInt, state)
        notify(title, message, null, detailsIntent)
    }

    @JvmOverloads
    fun notify(title: String, content: String, bigText: String?, intent: Intent, _icon: Int = -1) {
        var icon = _icon
        val category: String;
        val channel: String;
        if (throwable == null) {
            category = NotificationCompat.CATEGORY_STATUS
            channel = NotificationUtils.CHANNEL_SYNC_STATUS
        } else {
            category = NotificationCompat.CATEGORY_ERROR
            channel = NotificationUtils.CHANNEL_SYNC_ERRORS
        }
        val builder = NotificationUtils.newBuilder(context, channel)
        if (icon == -1) {
            //Check if error was configured
            if (throwable == null) {
                icon = R.drawable.ic_sync_dark
            } else {
                icon = R.drawable.ic_error_light
            }
        }

        val invitation = intent.action == Intent.ACTION_SEND
        if (invitation) builder.setTimeoutAfter(EventEmailInvitation.LIFETIME_MS)
        builder.setContentTitle(title)
                .setContentText(content)
                .setAutoCancel(true)
                .setCategory(category)
                .setSmallIcon(icon)
                .setContentIntent(PendingIntent.getActivity(context, if (invitation) notificationId else 0,
                        intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))

        accountName?.let { builder.addExtras(ownedBy(it)) }

        if (bigText != null)
            builder.setStyle(NotificationCompat.BigTextStyle()
                    .bigText(bigText))

        NotificationUtils.notify(context, notificationManager, notificationTag, notificationId, builder.build())
    }


    fun cancel() {
        notificationManager.cancel(notificationTag, notificationId)
    }

    class NotificationHandlerActivity : Activity() {

        public override fun onCreate(savedBundle: Bundle?) {
            super.onCreate(savedBundle)
            val extras = intent.extras ?: run {
                finish()
                return
            }
            val e = extras.get(DebugInfoActivity.KEY_THROWABLE) as? Exception ?: run {
                finish()
                return
            }

            if (e is UnauthorizedException && extras.getBoolean(EXTRA_SESSION_ENDED) && openDeviceSignOut(this, extras)) {
                finish()
                return
            }
            val detailsIntent: Intent
            if (e is UnauthorizedException || e is PermissionDeniedException) {
                // Signing in again is part of the account page. A refused collection is repaired in Sync.
                detailsIntent = settingsIntent(this, extras,
                    if (e is UnauthorizedException) SettingsCategory.ACCOUNT else SettingsCategory.SYNC)
            } else if (e is AccountSettings.AccountMigrationException) {
                WebViewActivity.openUrl(this, Constants.faqUri.buildUpon().encodedFragment("account-migration-error").build())
                return
            } else {
                detailsIntent = DebugInfoActivity.newIntent(this)
                detailsIntent.putExtras(extras)
            }
            startActivity(detailsIntent)
        }

        public override fun onStop() {
            super.onStop()
            finish()
        }
    }

    companion object {
        internal const val EXTRA_SESSION_ENDED = "io.silentsuite.sync.session_ended"
        /** Which main account a posted notification is about, as a hash of its name. */
        private const val EXTRA_OWNER = "io.silentsuite.sync.notification_owner"

        private fun ownedBy(accountName: String) = Bundle().apply {
            putString(EXTRA_OWNER, EtebaseLocalCache.sha256Hex(accountName))
        }

        /** An address book's sync runs on its own account, which belongs to a main one. */
        private fun mainName(context: Context, account: Account): String =
            if (account.type != App.addressBookAccountType) account.name
            else runCatching {
                AccountManager.get(context).getUserData(account, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_NAME)
            }.getOrNull() ?: account.name

        /** Removes a signed-out account's notifications: they name the account, its calendars and its lists. */
        internal fun cancelAccount(context: Context, accountName: String) {
            runCatching {
                val manager = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                val owner = EtebaseLocalCache.sha256Hex(accountName)
                for (posted in manager.activeNotifications)
                    if (posted.notification.extras.getString(EXTRA_OWNER) == owner) manager.cancel(posted.tag, posted.id)
                // It names no account, and what it calls kept may have gone with this one. Another account's sync posts it again.
                cancelUnsentChanges(context)
            }
        }

        /** The full sign-out for the exact row. Malformed extras use the settings route, which refuses them. */
        private fun openDeviceSignOut(context: Context, extras: Bundle): Boolean {
            val account = extras.getParcelable<Account>(Constants.KEY_ACCOUNT) ?: return false
            val creationId = extras.getString(HomeActivity.EXTRA_CREATION_ID)?.takeIf { it.isNotBlank() } ?: return false
            val row = ExactAccountIdentity(account.type, account.name, creationId)
            val profile = WebCalendar.get().enabledProfile(row)?.name ?: run {
                // Without a live web copy the entry decides: kept data first, then the same sign-out question.
                context.startActivity(AppRoutes.signOut(context, row))
                return true
            }
            // A native sync knows neither the web page's count nor its token.
            return DeviceSignOut.open(context, DeviceSignOut.Review(row, profile, webCount = null, webToken = null))
        }

        internal fun settingsIntent(context: Context, extras: Bundle,
            category: SettingsCategory = SettingsCategory.SYNC): Intent =
            // Notification routes are explicit even when malformed, and must fail closed.
            AppRoutes.exact(context, extras.getParcelable<Account>(Constants.KEY_ACCOUNT),
                extras.getString(HomeActivity.EXTRA_CREATION_ID), AppRoutes.page(category))

        private fun clientCertificateTag(account: Account) = "client-certificate:${account.type}:${account.name}"

        /**
         * One notification per account that its server asked for a client certificate or rejected the
         * selected one. Each new failure replaces it. Tapping it opens the device certificate panel
         * for the exact account generation the sync started with.
         */
        internal fun notifyClientCertificate(context: Context, account: Account, creationId: String?,
            alert: LoginFailureMessagePolicy.Message) {
            val text = context.getString(when (alert) {
                LoginFailureMessagePolicy.Message.ClientCertificateRequired -> R.string.sync_client_certificate_required
                LoginFailureMessagePolicy.Message.ClientCertificateRejected -> R.string.sync_client_certificate_rejected
                else -> return
            })
            val tag = clientCertificateTag(account)
            val intent = ClientCertificateActivity.newIntent(context, account, creationId).apply {
                // PendingIntent identity ignores extras. Never retarget an older generation's tap.
                data = Uri.Builder().scheme("uri").authority(SyncNotification::class.java.name)
                    .appendPath(tag).appendPath(creationId.orEmpty()).build()
            }
            val notification = NotificationUtils.newBuilder(context, NotificationUtils.CHANNEL_SYNC_ERRORS)
                .setSmallIcon(R.drawable.ic_error_light)
                .setContentTitle(context.getString(R.string.sync_error_generic, account.name))
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setCategory(NotificationCompat.CATEGORY_ERROR)
                .setAutoCancel(true)
                .addExtras(ownedBy(mainName(context, account)))
                .setContentIntent(PendingIntent.getActivity(context, 0, intent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
                .build()
            NotificationUtils.notify(context, NotificationManagerCompat.from(context), tag,
                Constants.NOTIFICATION_CLIENT_CERTIFICATE, notification)
        }

        /** Removes the account's client certificate notification after a sync that worked. */
        internal fun cancelClientCertificate(context: Context, account: Account) {
            NotificationManagerCompat.from(context).cancel(clientCertificateTag(account), Constants.NOTIFICATION_CLIENT_CERTIFICATE)
        }
    }
}
