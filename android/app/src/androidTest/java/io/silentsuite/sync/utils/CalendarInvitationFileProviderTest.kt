/*
 * Copyright © Tim Ross / SilentSuite contributors.
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, version 3 only.
 */

package io.silentsuite.sync.utils

import android.accounts.Account
import android.app.PendingIntent
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import at.bitfire.ical4android.Event
import io.silentsuite.sync.EtebaseLocalCache
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class CalendarInvitationFileProviderTest {

    private val content = "BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n"

    @Test
    fun productionAttachmentIsReadableThroughFileProvider() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val invitationRoot = File(context.cacheDir, "calendar-invitations")
        val invitation = EventEmailInvitation(context, Account("owner@example.com", "test"))
        val existingDirectories = invitationRoot.listFiles()?.toSet().orEmpty()

        try {
            val uri = invitation.createAttachmentFromString(context, content)
            assertNotNull(uri)

            val actual = context.contentResolver.openInputStream(requireNotNull(uri)).use { stream ->
                requireNotNull(stream).bufferedReader().readText()
            }
            assertEquals(content, actual)
        } finally {
            invitationRoot.listFiles()
                ?.filterNot(existingDirectories::contains)
                ?.forEach { it.deleteRecursively() }
        }
    }

    @Test
    fun invitationActionsStayDistinctAndAttachmentsExpirePerAccount() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val root = File(context.cacheDir, "calendar-invitations")
        val existing = root.listFiles()?.toSet().orEmpty()
        val actions = mutableListOf<PendingIntent>()
        val owner = "invitation-${java.util.UUID.randomUUID()}"
        fun invitation(name: String): File {
            val before = root.listFiles()?.toSet().orEmpty()
            val ics = listOf("BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:test", "BEGIN:VEVENT",
                "DTSTAMP:20300201T100000Z", "UID:$name", "SUMMARY:$name", "DTSTART:20300301T100000Z", "DTEND:20300301T110000Z",
                "ATTENDEE:mailto:$name@example.invalid", "END:VEVENT", "END:VCALENDAR").joinToString("\r\n")
            val event = Event.eventsFromReader(ics.reader()).single()
            val draft = EventEmailInvitation(context, Account(name, "test"))
            val intent = requireNotNull(draft.createIntent(event, ics))
            actions += requireNotNull(PendingIntent.getActivity(context, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE))
            return root.listFiles()!!.single { it !in before }
        }
        try {
            val old = invitation("old")
            val first = invitation(owner)
            val second = invitation("second")
            assertNotEquals(actions[1], actions[2])
            assertTrue(old.setLastModified(1L))
            EventEmailInvitation.removeExpired(context)
            assertTrue(!old.exists() && first.exists() && second.exists())
            EtebaseLocalCache.clearUserCache(context, owner)
            assertTrue(!first.exists() && second.exists())
        } finally {
            actions.forEach { it.cancel() }
            root.listFiles()?.filterNot(existing::contains)?.forEach { it.deleteRecursively() }
        }
    }

    @Test
    fun fileProviderFailureReturnsNull() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val invitationRoot = File(context.cacheDir, "calendar-invitations")
        val invitation = EventEmailInvitation(context, Account("owner@example.com", "test"))
        val existingDirectories = invitationRoot.listFiles()?.toSet().orEmpty()

        try {
            val uri = invitation.createAttachmentFromString(context, content) { _, _ ->
                throw IllegalArgumentException("test FileProvider failure")
            }

            assertNull(uri)
            assertEquals(existingDirectories, invitationRoot.listFiles()?.toSet().orEmpty())
        } finally {
            invitationRoot.listFiles()
                ?.filterNot(existingDirectories::contains)
                ?.forEach { it.deleteRecursively() }
        }
    }
}
