/*
 * Copyright © Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.log

import android.annotation.SuppressLint
import android.app.PendingIntent
import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.os.Process
import android.util.Log
import android.widget.Toast
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.FileProvider
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.LoggingControlsActivity
import io.silentsuite.sync.ui.settings.AppPreferences
import io.silentsuite.sync.utils.NotificationUtils
import org.apache.commons.lang3.time.DateFormatUtils
import java.io.File
import java.io.IOException
import java.util.logging.FileHandler
import java.util.logging.Level

@SuppressLint("StaticFieldLeak")    // we'll only keep an app context
object Logger : SharedPreferences.OnSharedPreferenceChangeListener {


    val log = java.util.logging.Logger.getLogger("silentsuite")!!

    private const val DEBUG_DIR = "debug"
    private const val MAX_SHARED_LOGS = 5

    private lateinit var context: Context
    private lateinit var preferences: SharedPreferences

    fun initialize(someContext: Context) {
        context = someContext.applicationContext
        preferences = AppPreferences(context).sharedPreferences
        preferences.registerOnSharedPreferenceChangeListener(this)

        reinitialize()
    }

    internal fun notificationSettingsIntent(context: Context): Intent =
        LoggingControlsActivity.newIntent(context, ActiveAccountManager.getActiveIdentity(context))

    /** The newest log files, latest first. A crash is in the file before the current one. */
    private fun logFiles(context: Context): List<File> = context.getExternalFilesDir(null)?.let { File(it, DEBUG_DIR) }
        ?.listFiles { file -> file.name.endsWith(".txt") && file.length() > 0 }.orEmpty()
        .sortedByDescending { it.lastModified() }.take(MAX_SHARED_LOGS)

    /** What a sent log contains, or null without a log. Reads files, so call it off the main thread. */
    internal fun excerpt(context: Context): List<String>? =
        LogExcerpt.read(logFiles(context).reversed()).takeIf { it.isNotEmpty() }

    /** The system's share sheet with the newest log files, or null without any. */
    internal fun shareIntent(context: Context): Intent? {
        val logs = logFiles(context)
        if (logs.isEmpty()) return null
        val uris = logs.map { FileProvider.getUriForFile(context, context.getString(R.string.authority_log_provider), it) }
        val send = Intent(Intent.ACTION_SEND_MULTIPLE).setType("text/plain")
            .putParcelableArrayListExtra(Intent.EXTRA_STREAM, ArrayList(uris))
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        send.clipData = ClipData.newRawUri(null, uris.first()).apply {
            uris.drop(1).forEach { addItem(ClipData.Item(it)) }
        }
        return Intent.createChooser(send, null)
    }

    override fun onSharedPreferenceChanged(sharedPreferences: SharedPreferences?, key: String?) {
        if (key == AppPreferences.KEY_LOG_TO_FILE || key == AppPreferences.KEY_LOG_VERBOSE) {
            log.info("Logging settings changed; re-initializing logger")
            reinitialize()
        }
    }

    private fun reinitialize() {
        val logToFile = preferences.getBoolean(AppPreferences.KEY_LOG_TO_FILE, false)
        val logVerbose = preferences.getBoolean(AppPreferences.KEY_LOG_VERBOSE, false) || Log.isLoggable(Logger.log.name, Log.DEBUG)

        log.info("Verbose logging: $logVerbose; to file: $logToFile")

        // set logging level according to preferences
        val rootLogger = java.util.logging.Logger.getLogger("")
        rootLogger.level = if (logVerbose) Level.ALL else Level.INFO

        // remove all handlers and add our own logcat handler
        rootLogger.useParentHandlers = false
        rootLogger.handlers.forEach { rootLogger.removeHandler(it) }
        rootLogger.addHandler(LogcatHandler)

        val nm = NotificationManagerCompat.from(context)
        // log to external file according to preferences
        if (logToFile) {
            val builder = NotificationUtils.newBuilder(context, NotificationUtils.CHANNEL_DEBUG)
            builder.setSmallIcon(R.drawable.ic_sd_storage_light)
                    .setLargeIcon(App.getLauncherBitmap(context))
                    .setContentTitle(context.getString(R.string.logging_file_logging))

            val logDir = debugDir(context) ?: return
            val logFile = File(logDir,
                    "silentsuite-${Process.myPid()}-${DateFormatUtils.format(System.currentTimeMillis(), "yyyyMMdd-HHmmss")}.txt")

            try {
                val fileHandler = FileHandler(logFile.toString(), true)
                fileHandler.formatter = PlainTextFormatter.DEFAULT
                rootLogger.addHandler(fileHandler)
                // So the file can be shared at once; an empty one is of no use to anybody.
                log.info("Logging to file")

                // Extras do not distinguish PendingIntents. Never retarget an older alert to a replacement row.
                val prefIntent = notificationSettingsIntent(context)
                prefIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

                builder .setContentText(logDir.path)
                        .setCategory(NotificationCompat.CATEGORY_STATUS)
                        .setPriority(NotificationCompat.PRIORITY_HIGH)
                        .setSubText(context.getString(R.string.logging_to_external_storage_warning))
                        .setContentIntent(PendingIntent.getActivity(context, 0, prefIntent, PendingIntent.FLAG_CANCEL_CURRENT or PendingIntent.FLAG_IMMUTABLE))
                        .setStyle(NotificationCompat.BigTextStyle()
                                .bigText(context.getString(R.string.logging_to_external_storage, logDir.path)))
                        .setOngoing(true)
            } catch(e: IOException) {
                log.log(Level.SEVERE, "Couldn't create log file", e)
                Toast.makeText(context, context.getString(R.string.logging_couldnt_create_file), Toast.LENGTH_LONG).show()
            }

            NotificationUtils.notify(context, Constants.NOTIFICATION_EXTERNAL_FILE_LOGGING, builder.build())
        } else {
            nm.cancel(Constants.NOTIFICATION_EXTERNAL_FILE_LOGGING)

            // delete old logs
            debugDir(context)?.deleteRecursively()
        }
    }

    private fun debugDir(context: Context): File? {
        val dir = File(context.getExternalFilesDir(null), DEBUG_DIR)
        if (dir.exists() && dir.isDirectory)
            return dir

        if (dir.mkdir())
            return dir

        Toast.makeText(context, context.getString(R.string.logging_couldnt_create_file), Toast.LENGTH_LONG).show()
        return null
    }
}
