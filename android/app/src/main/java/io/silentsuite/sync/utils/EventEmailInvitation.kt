package io.silentsuite.sync.utils

import android.accounts.Account
import android.content.Context
import android.content.Intent
import android.net.Uri
import at.bitfire.ical4android.Event
import io.silentsuite.sync.EtebaseLocalCache
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import net.fortuna.ical4j.model.property.Attendee
import androidx.core.content.FileProvider
import java.io.File
import java.io.FileWriter
import java.io.IOException
import java.text.SimpleDateFormat
import java.util.*

// The web app sends scoped invitations because the full ICS can include notes and other guests.
internal fun Event.canEmailAttendees(): Boolean =
    attendees.isNotEmpty() && unknownProperties.none { it.name.equals("X-SILENTSUITE-INVITE", ignoreCase = true) }

class EventEmailInvitation constructor(val context: Context, val account: Account) {
    companion object {
        internal const val LIFETIME_MS = 24 * 60 * 60 * 1000L

        private fun directory(context: Context) = File(context.cacheDir, "calendar-invitations")

        internal fun removeExpired(context: Context) {
            val cutoff = System.currentTimeMillis() - LIFETIME_MS
            directory(context).listFiles()?.forEach {
                if (it.lastModified() < cutoff && !it.deleteRecursively())
                    Logger.log.warning("Unable to remove expired invitation attachment")
            }
        }

        internal fun clearForAccount(context: Context, username: String) {
            val owner = EtebaseLocalCache.sha256Hex(username)
            // Earlier versions used bare UUIDs, so their attachments have no known owner.
            val root = directory(context)
            if (!root.exists()) return
            val entries = root.listFiles() ?: throw IOException("Cannot list invitation attachments")
            for (entry in entries) {
                if (entry.name.startsWith("owned-") && !File(entry, owner).exists()) continue
                if (!entry.deleteRecursively() && entry.exists())
                    throw IOException("Cannot remove invitation attachment")
            }
        }
    }

    fun createIntent(event: Event, icsContent: String): Intent? {
        val intent = Intent(Intent.ACTION_SEND)
        intent.type = "text/plain"
        intent.putExtra(Intent.EXTRA_EMAIL, getEmailAddresses(event.attendees, false))
        val dateFormatDate = SimpleDateFormat("EEEE, MMM dd", Locale.US)
        intent.putExtra(Intent.EXTRA_SUBJECT,
                context.getString(R.string.sync_calendar_attendees_email_subject,
                        event.summary,
                        dateFormatDate.format(event.dtStart?.date)))
        intent.putExtra(Intent.EXTRA_TEXT,
                context.getString(R.string.sync_calendar_attendees_email_content,
                        event.summary,
                        formatEventDates(event),
                        if (event.location != null) event.location else "",
                        formatAttendees(event.attendees)))
        val uri = createAttachmentFromString(context, icsContent)
        if (uri == null) {
            Logger.log.severe("Unable to create attachment from calendar event")
            return null
        }
        // Android ignores extras when matching pending intents. Each attachment has its own URI.
        intent.identifier = uri.toString()
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        intent.putExtra(Intent.EXTRA_STREAM, uri)

        return intent
    }

    private fun getEmailAddresses(attendees: List<Attendee>,
                                  shouldIncludeAccount: Boolean): Array<String> {
        val attendeesEmails = ArrayList<String>(attendees.size)
        for (attendee in attendees) {
            val attendeeEmail = attendee.value.replace("mailto:", "")
            if (!shouldIncludeAccount && attendeeEmail == account.name) {
                continue
            }
            attendeesEmails.add(attendeeEmail)
        }
        return attendeesEmails.toTypedArray()
    }

    private fun formatAttendees(attendeesList: List<Attendee>): String {
        val stringBuilder = StringBuilder()
        val attendees = getEmailAddresses(attendeesList, true)
        for (attendee in attendees) {
            stringBuilder.append("\n    ").append(attendee)
        }
        return stringBuilder.toString()
    }

    private fun formatEventDates(event: Event): String {
        val locale = Locale.getDefault()
        val timezone = if (event.dtStart?.timeZone != null) event.dtStart?.timeZone else TimeZone.getTimeZone("UTC")
        val dateFormatString = if (event.isAllDay()) "EEEE, MMM dd" else "EEEE, MMM dd @ hh:mm a"
        val longDateFormat = SimpleDateFormat(dateFormatString, locale)
        longDateFormat.timeZone = timezone
        val shortDateFormat = SimpleDateFormat("hh:mm a", locale)
        shortDateFormat.timeZone = timezone

        val startDate = event.dtStart?.date
        val endDate = event.getEndDate(true)!!.date
        val tzName = timezone?.getDisplayName(timezone.inDaylightTime(startDate), TimeZone.SHORT)

        val cal1 = Calendar.getInstance()
        val cal2 = Calendar.getInstance()
        cal1.time = startDate
        cal2.time = endDate
        val sameDay = cal1.get(Calendar.YEAR) == cal2.get(Calendar.YEAR) && cal1.get(Calendar.DAY_OF_YEAR) == cal2.get(Calendar.DAY_OF_YEAR)
        if (sameDay && event.isAllDay()) {
            return longDateFormat.format(startDate)
        }
        return if (sameDay)
            String.format("%s - %s (%s)",
                    longDateFormat.format(startDate),
                    shortDateFormat.format(endDate),
                    tzName)
        else
            String.format("%s - %s (%s)", longDateFormat.format(startDate), longDateFormat.format(endDate), tzName)
    }

    internal fun createAttachmentFromString(
        context: Context,
        content: String,
        uriForFile: (Context, File) -> Uri = { providerContext, file ->
            FileProvider.getUriForFile(
                providerContext,
                providerContext.getString(R.string.authority_log_provider),
                file
            )
        }
    ): Uri? {
        val name = "owned-" + UUID.randomUUID()
        val parentDir = File(directory(context), name)
        if (!parentDir.mkdirs()) {
            Logger.log.severe("Unable to create calendar invitation cache directory")
            return null
        }
        val cache = File(parentDir, "invite.ics")
        try {
            // Keep the account hash out of the URI sent to the mail app.
            File(parentDir, EtebaseLocalCache.sha256Hex(account.name)).createNewFile()
            FileWriter(cache).use { it.write(content) }
            return uriForFile(context, cache)
        } catch (e: IOException) {
            parentDir.deleteRecursively()
            Logger.log.severe("Unable to write calendar invitation attachment")
        } catch (e: IllegalArgumentException) {
            parentDir.deleteRecursively()
            Logger.log.severe("Unable to share calendar invitation attachment")
        }

        return null
    }
}
