package io.silentsuite.sync.ui.webapp

import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.w3c.dom.Element

class WebCalendarChoiceContractTest {
    @Test fun firstCalendarWatchRequiresAnExactCollectionAndSession() {
        val watch = WebSettingsProtocol.Operation.readFirstCalendarEvent
        val args = mapOf("uid" to "my_calendar", "token" to "a525d941-3a65-45df-9298-6285e807c280")
        assertTrue(watch.accepts(args))
        assertFalse(watch.accepts(args - "uid"))
        assertFalse(watch.accepts(args + ("uid" to "")))
        assertFalse(watch.accepts(args + ("token" to "invalid")))
        assertFalse(watch.accepts(args + ("account" to "another")))
    }

    @Test fun unreadableProfilesExplainTheRefusalInSetupSignOutAndSystemSettings() {
        val ui = File("src/main/java/io/silentsuite/sync/ui")
        for (host in listOf("webapp/WebCalendarPrompts.kt", "webapp/WebCalendarNotice.kt",
            "webapp/WebRecoveryActivity.kt")) {
            assertTrue(host, ui.resolve(host).readText().contains("web_calendar_unreadable"))
        }
        assertTrue(ui.resolve("HomeActivity.kt").readText().substringAfter("private fun reviewSignOut(").contains("WebRecoveryActivity.newIntent"))
        assertTrue(ui.resolve("webapp/WebCalendarRemoval.kt").readText().contains("unreadable"))
    }

    @Test
    fun systemCommandsRequireTheMatchingTypeRoute() {
        val commands = setOf("readSystemSync", "syncSystemType", "openSystemApp")
        val androidOnly = setOf("readFirstCalendarEvent", "setAppLanguage", "readCredits", "readLicense", "reviewWebAppData", "confirmWebDataDeletion",
            "readTransfers", "importCollection", "exportData", "readGuideStatus", "reviewGuide", "startGuide", "decideGuide",
            "readReportPreview", "useReport", "useDebugInfo", "saveReportDraft", "readReportDraft")
        val shared = setOf("readPresentation", "takeDestination", "readNavigation", "syncAll", "readReminders", "beginReminders",
            "stageReminder", "commitReminders", "revokeReminders", "readSignOutCount", "reviewDeviceSignOut", "awaitDeviceSync",
            "setReminders", "openNotificationSettings", "removePhoneCopies", "readHapticFeedback", "performHaptic")
        for (op in WebSettingsProtocol.Operation.entries) {
            val request = WebSettingsProtocol.Request("id", op, mapOf("type" to "calendar"))
            val global = op.name in shared
            val system = op.name in commands || op.name == "openIntegrationPermissions"
            // A linked calendar is read and settled, and guests are emailed, only on the page that shows them.
            val linked = op == WebSettingsProtocol.Operation.readLinkedCalendar || op == WebSettingsProtocol.Operation.settleLinkedCalendar ||
                op == WebSettingsProtocol.Operation.emailEventGuests
            // The first-open choice runs only on the setup channel, never on an app or Settings page.
            val setup = op == WebSettingsProtocol.Operation.saveSetupModes
            val accountOnly = op == WebSettingsProtocol.Operation.openSignInAgain
            assertEquals(if (system) "calendar" else null, request.systemTypeOn(settings = false))
            val refresh = op == WebSettingsProtocol.Operation.refreshAfterInvitation
            assertEquals(global || system || refresh,
                request.allowedOn("/calendar/", settings = false))
            assertEquals(global || refresh, request.allowedOn("/contacts/", settings = false))
            assertEquals(global, request.allowedOn("/notes/", settings = false))
            assertEquals(!setup && !accountOnly && op.name !in commands && op.name !in androidOnly && !op.syncRepair && !linked && op != WebSettingsProtocol.Operation.refreshAfterInvitation,
                request.allowedOn("/settings/", settings = true))
            assertEquals(!setup && !accountOnly && op.name !in commands && op.name !in androidOnly && !op.syncRepair && !linked, request.allowedOn("/settings/sharing/", settings = true))
            assertEquals(!setup && !accountOnly && op.name !in commands && op.name !in androidOnly && !op.syncRepair, request.allowedOn("/settings/collection/", settings = true))
            assertEquals(!setup && !accountOnly && (op.name !in commands || op.name == "openSystemApp") && !linked &&
                op != WebSettingsProtocol.Operation.refreshAfterInvitation,
                request.allowedOn("/settings/android/", settings = true))
            if (op.name == "openSystemApp") assertEquals(null, request.systemTypeOn(settings = true))
            if (accountOnly) {
                assertTrue(request.allowedOn("/settings/account/", settings = true))
                assertFalse(request.allowedOn("/settings/account/", settings = false))
                assertFalse(request.allowedOn("/settings/security/", settings = true))
                assertTrue(op.accepts(emptyMap()))
                for (field in listOf("account", "username", "password", "session", "creationId"))
                    assertFalse(op.accepts(mapOf(field to "other")))
            }
            if (setup) assertFalse(request.allowedOn("/setup/", settings = false))
        }
    }

    @Test
    fun appLanguageAcceptsOnlyNativeChoices() {
        val operation = WebSettingsProtocol.Operation.setAppLanguage
        for (language in listOf("system", "en", "de", "it", "ru"))
            assertTrue(operation.accepts(mapOf("language" to language)))
        for (language in listOf("", "fr", "de-DE", "en,de"))
            assertFalse(operation.accepts(mapOf("language" to language)))
        assertFalse(operation.accepts(mapOf("language" to "de", "account" to "other")))
        assertFalse(operation.accepts(emptyMap()))
    }

    @Test
    fun everyCalendarWakeStatusHasItsOwnWireName() {
        val names = io.silentsuite.sync.wake.WakeStatus.entries.map(WebCalendarWake::wire)
        assertEquals(names.size, names.toSet().size)
        assertFalse("offline" in names)
        assertEquals("push.example.org", WebCalendarWake.host("https://push.example.org"))
        val operation = WebSettingsProtocol.Operation.setCalendarWake
        assertTrue(operation.accepts(mapOf("enabled" to true)))
        assertFalse(operation.accepts(mapOf("enabled" to true, "origin" to "https://other.example")))
    }

    @Test
    fun licenseReadsAcceptOnlyAnIndexAndOffset() {
        val page = WebSettingsProtocol.Operation.readLicense
        val args = mapOf("index" to 0L, "offset" to 0L)
        assertTrue(WebSettingsProtocol.Operation.readCredits.accepts(emptyMap()))
        assertFalse(WebSettingsProtocol.Operation.readCredits.accepts(args))
        assertTrue(page.accepts(args))
        assertFalse(page.accepts(args + ("file" to "other.txt")))
        assertFalse(page.accepts(args + ("index" to -1L)))
        assertFalse(page.accepts(args + ("offset" to Long.MAX_VALUE)))
        assertFalse(page.accepts(args - "index"))
    }

    @Test
    fun englishLabelsStayShortAndWrapInSafeActionOrder() {
        val parser = DocumentBuilderFactory.newInstance().newDocumentBuilder()
        val resources = parser.parse(File("src/main/res/values/strings.xml")).getElementsByTagName("string")
        val strings = (0 until resources.length).associate {
            val string = resources.item(it) as Element
            string.getAttribute("name") to string.textContent
        }
        assertEquals("Open to sync first", strings["web_calendar_open_to_sync"])
        assertEquals("Delete web app data", strings["web_calendar_delete_data"])
        assertEquals("Open it to sync", strings["web_calendar_open_kept"])
        assertEquals("Keep for now", strings["web_calendar_keep"])
        assertEquals("Delete earlier data", strings["web_calendar_delete_kept"])

        val layout = parser.parse(File("src/main/res/layout/dialog_web_calendar_actions.xml")).documentElement
        assertEquals("vertical", layout.getAttribute("android:orientation"))
        val buttons = (0 until layout.childNodes.length).mapNotNull { layout.childNodes.item(it) as? Element }
        assertEquals(listOf("open", "keep", "delete").map { "@+id/web_calendar_choice_$it" },
            buttons.map { it.getAttribute("android:id") })
        for (button in buttons) {
            assertEquals("false", button.getAttribute("android:textAllCaps"))
            assertEquals("false", button.getAttribute("app:textAllCaps"))
            assertEquals("false", button.getAttribute("android:singleLine"))
            assertEquals("none", button.getAttribute("android:ellipsize"))
            assertEquals("3", button.getAttribute("android:maxLines"))
        }
        assertEquals("@color/semantic_error", buttons.last().getAttribute("android:textColor"))
    }

    @Test
    fun allHostsUseTheSameThemedChoiceDialog() {
        val ui = File("src/main/java/io/silentsuite/sync/ui")
        val prompts = ui.resolve("webapp/WebCalendarPrompts.kt").readText()
        assertTrue(prompts.substringAfter("fun endUse(").substringBefore("fun kept(").contains("choiceDialog("))
        assertTrue(prompts.substringAfter("fun kept(").substringBefore("private fun choiceDialog(").contains("choiceDialog("))
        val choice = prompts.substringAfter("private fun choiceDialog(").substringBefore("private fun confirmRecovery(")
        assertTrue(choice.contains("appDialog(activity)"))
        assertTrue(choice.contains("DialogWebCalendarActionsBinding.inflate"))
        // Every native question starts in appDialog, which keeps its background and its text in one palette.
        val builders = Regex("""\b(MaterialAlertDialogBuilder|AlertDialog\.Builder)\(""")
        assertEquals(listOf("AppDialogs.kt"), File("src/main/java/io/silentsuite/sync").walk()
            .filter { it.extension == "kt" && builders.containsMatchIn(it.readText()) }.map { it.name }.toList())

        for (host in listOf("setup/PostLoginSetupActivity.kt", "webapp/WebCalendarNotice.kt")) {
            assertTrue("$host must use the shared end-use choice", ui.resolve(host).readText().contains("WebCalendarPrompts.endUse("))
        }
        for (host in listOf("HomeActivity.kt", "webapp/WebCalendarNotice.kt")) {
            assertTrue("$host must use the shared kept-data choice", ui.resolve(host).readText().contains("WebCalendarPrompts.kept("))
        }
    }
}
