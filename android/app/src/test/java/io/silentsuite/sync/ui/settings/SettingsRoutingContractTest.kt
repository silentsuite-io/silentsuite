package io.silentsuite.sync.ui.settings

import io.silentsuite.sync.notes.NotesNetworkPolicy
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class SettingsRoutingContractTest {
    private val sourceRoot = File("src/main/java/io/silentsuite/sync")
    private val resourceRoot = File("src/main/res/xml")

    @Test
    fun categoryHubAndProgressiveDisclosureResourcesStayComplete() {
        val expected = listOf(
            "settings_home.xml", "settings_account.xml", "settings_sync.xml",
            "settings_notifications.xml", "settings_appearance.xml",
            "settings_experimental.xml", "settings_help.xml", "settings_advanced.xml"
        )
        expected.forEach { assertTrue("Missing $it", File(resourceRoot, it).isFile) }
        val home = File(resourceRoot, "settings_home.xml").readText()
        assertEquals(listOf("settings_category_account", "settings_category_sync", "settings_category_appearance",
            "settings_category_notifications", "settings_category_experimental", "recover_deleted_contacts",
            "unsynced_notes", "settings_category_help"),
            Regex("android:key=\"([^\"]+)\"").findAll(home).map { it.groupValues[1] }.toList())
        assertTrue("the Unsynced Notes row is in the hub and keeps no value", home.substringAfter(
            "android:key=\"unsynced_notes\"", "").substringBefore("/>").contains("android:persistent=\"false\""))
        val help = File(resourceRoot, "settings_help.xml").readText()
        assertTrue("Help offers Report a problem", help.contains("android:key=\"report_problem\""))
        assertTrue(File(sourceRoot, "ui/AppSettingsActivity.kt").readText()
            .contains("startActivity(ReportProblemActivity.newIntent(requireContext()))"))
        val advanced = File(resourceRoot, "settings_advanced.xml").readText()
        listOf("override_proxy", "distrust_system_certs", "log_to_file", "log_verbose")
            .forEach { assertTrue(advanced.contains("android:key=\"$it\"")) }
    }

    @Test
    fun legacyPrivacyAndSecurityRouteOpensAccount() {
        assertEquals(SettingsCategory.ACCOUNT, SettingsCategory.fromRoute("privacy-security"))
    }

    @Test
    fun everyAccountSensitiveEntryPointCarriesCategoryAndExactAccount() {
        val activity = File(sourceRoot, "ui/AppSettingsActivity.kt").readText()
        val legacy = File(sourceRoot, "ui/AccountSettingsActivity.kt").readText()
        val sync = File(sourceRoot, "syncadapter/SyncNotification.kt").readText()
        val logger = File(sourceRoot, "log/Logger.kt").readText()
        val drawer = File(sourceRoot, "ui/account/AccountActivity.kt").readText()

        assertTrue(activity.contains("EXTRA_CATEGORY"))
        assertTrue(activity.contains("intent.hasExtra(EXTRA_ACCOUNT)"))
        assertTrue(activity.contains("EXTRA_CREATION_ID"))
        assertTrue(activity.contains("ExactAccountRouting.validate(candidate, creationId"))
        assertFalse(activity.contains("requestedAccount?.takeIf"))
        assertTrue(legacy.contains("SettingsCategory.SYNC"))
        assertTrue(legacy.contains("source.getStringExtra(AppSettingsActivity.EXTRA_CREATION_ID)"))
        assertTrue(sync.contains("SettingsCategory.SYNC"))
        assertTrue(sync.contains("extras.getParcelable<Account>(Constants.KEY_ACCOUNT)"))
        assertTrue(sync.contains("fun setAccount(account: Account, capturedCreationId: String?)"))
        assertTrue(sync.contains("AppSettingsActivity.EXTRA_CREATION_ID"))
        assertFalse(logger.contains("AppSettingsActivity"))
        assertTrue(logger.contains("LoggingControlsActivity.newIntent(context, ActiveAccountManager.getActiveIdentity(context))"))
        assertTrue(logger.contains("PendingIntent.FLAG_CANCEL_CURRENT or PendingIntent.FLAG_IMMUTABLE"))
        val logging = File(sourceRoot, "ui/LoggingControlsActivity.kt").readText()
        assertTrue(logging.contains("ExactAccountRouting.validate("))
        assertFalse(logging.contains("ActiveAccountManager"))
        assertFalse(logging.contains("DebugInfoActivity"))
        assertTrue(logging.contains("DiagnosticsPreview(this, ::current)"))
        assertTrue(logging.contains("diagnostics.showScheduling(it)"))
        assertTrue(logging.contains("diagnostics.show(it)"))
        // The web app has the same controls; this page is for phones and accounts without it.
        assertTrue(logging.contains("if (savedInstanceState == null && webHomeOpens()) {\n" +
            "            startActivity(AppRoutes.active(this, AppRoutes.Page.DIAGNOSTICS))\n            finish()"))
        assertTrue(logging.contains("Logger.shareIntent(this)"))
        assertTrue(File("src/main/res/xml/log_paths.xml").readText()
            .contains("<external-files-path name=\"debug\" path=\"debug/\"/>"))
        assertTrue(drawer.contains("AppSettingsActivity.newIntent(this, account, accountCreationId)"))
    }

    @Test
    fun recoveryAndLoggingPreviewTheSameTextTheyCopyAndShare() {
        val recovery = File(sourceRoot, "ui/webapp/WebRecoveryActivity.kt").readText()
        assertTrue(recovery.contains("DiagnosticsPreview(this, ::canRetry)"))
        assertTrue(recovery.contains("putString(DebugInfoActivity.KEY_WEB_RECOVERY, reason.name)"))
        for (name in listOf("ui/webapp/WebRecoveryActivity.kt", "ui/webapp/RecoverySchedule.kt",
            "ui/webapp/DeviceSignOutActivity.kt", "ui/ClientCertificateActivity.kt")) {
            val screen = File(sourceRoot, name).readText()
            assertFalse("$name must not lead to the old overview", screen.contains(".account.AccountActivity"))
            assertFalse("$name must not lead to the old settings", screen.contains("AppSettingsActivity"))
        }
        val preview = File(sourceRoot, "ui/DiagnosticsPreview.kt").readText()
        assertTrue(preview.contains("DebugInfoActivity.ReportBuilder("))
        assertTrue(preview.contains("host.lifecycle.withResumed"))
        assertTrue(preview.contains("ready() && SensitiveClip.copy(host, host.getString(R.string.debug_info_title), text)"))
        val share = preview.substringAfter("BUTTON_POSITIVE")
        assertTrue(share.contains("if (!ready()) return@setOnClickListener"))
        assertTrue(share.contains("Intent.createChooser("))
        assertTrue(share.contains("putExtra(Intent.EXTRA_TEXT, text)"))
        assertFalse(share.contains("EXTRA_STREAM"))
    }

    @Test
    fun accountDashboardRowReturnsToTheDashboardThatOpenedSettings() {
        val drawer = File(sourceRoot, "ui/account/AccountActivity.kt").readText()
        listOf("AppSettingsActivity.newIntent(this, account, accountCreationId).fromDashboard()",
            "AppSettingsActivity.newIntent(this, account, accountCreationId, SettingsCategory.ACCOUNT).fromDashboard()",
            "AppSettingsActivity.newIntent(this, account, accountCreationId, SettingsCategory.SYNC).fromDashboard()")
            .forEach { assertTrue("the dashboard marks its Settings route: $it", drawer.contains(it)) }
        assertTrue(drawer.contains("putExtra(AppSettingsActivity.EXTRA_FROM_DASHBOARD, true)"))
        val row = File(sourceRoot, "ui/AppSettingsActivity.kt").readText()
            .substringAfter("\"manage_account\"").substringBefore("requirePreference")
        assertTrue("opened from the dashboard, the row finishes Settings", row.contains("if (host.openedFromDashboard) host.finish()"))
        assertTrue("other routes open the exact account's home", row.contains("else startActivity(HomeActivity.newIntent(") &&
            row.contains("ExactAccountIdentity(exact.type, exact.name, host.selectedCreationId!!)"))
    }

    @Test
    fun billingEntryPointsOpenTheWebSubscriptionPage() {
        val openBilling = "Intent(Intent.ACTION_VIEW, Uri.parse(BillingManager.BILLING_MANAGE_URL))"
        val accountXml = File(resourceRoot, "settings_account.xml").readText()
        assertTrue("Settings > Account has a Subscription row that keeps no value", accountXml.substringAfter(
            "android:key=\"manage_subscription\"", "").substringBefore("/>").contains("android:persistent=\"false\""))
        val settings = File(sourceRoot, "ui/AppSettingsActivity.kt").readText()
            .substringAfter("\"manage_subscription\"").substringBefore("requirePreference")
        assertTrue("the Subscription row opens the web subscription page", settings.contains(openBilling))
        assertTrue("the Subscription row is hidden for self-hosted servers", settings.contains("ProblemReport.isCustomServer("))
        // App settings has no billing controls, so the billing warning must not send people there.
        val card = File(sourceRoot, "ui/account/AccountActivity.kt").readText()
            .substringAfter("private fun updateSubscriptionUi(").substringBefore("companion object")
        assertTrue(card.contains("launchDashboardExternalApp($openBilling)"))
        assertFalse(card.contains("AppSettingsActivity"))
    }

    @Test
    fun accountPreferencesRemainNonPersistentAndBackedByAccountSettings() {
        val syncXml = File(resourceRoot, "settings_sync.xml").readText()
        listOf("sync_interval", "sync_wifi_only", "sync_wifi_only_ssid").forEach { key ->
            val keyAt = syncXml.indexOf("android:key=\"$key\"")
            assertTrue(keyAt >= 0)
            assertTrue(syncXml.substring(keyAt, minOf(syncXml.length, keyAt + 220)).contains("android:persistent=\"false\""))
        }
        val notes = syncXml.substringAfter("android:key=\"notes_network\"", "").substringBefore("</PreferenceCategory>")
        listOf("notes_automatic_network", "notes_sync_now_network").forEach { key ->
            val row = notes.substringAfter("android:key=\"$key\"", "").substringBefore("/>")
            assertTrue(row.contains("android:persistent=\"false\""))
        }
        val activity = File(sourceRoot, "ui/AppSettingsActivity.kt").readText()
        assertTrue(activity.contains("AccountSettings(requireContext(), account)"))

        // The values the two rows offer are the names their listener accepts, and each has a label.
        val strings = File("src/main/res/values/strings.xml").readText()
        fun items(array: String): List<String> {
            val open = "<string-array name=\"$array\""
            assertEquals("$array is declared once", 1, strings.split(open).size - 1)
            return Regex("<item>([^<]*)</item>").findAll(strings.substringAfter(open).substringBefore("</string-array>"))
                .map { it.groupValues[1] }.toList()
        }
        assertEquals("the values offered are the names of NotesNetworkPolicy.Allowed, in its order",
            NotesNetworkPolicy.Allowed.values().map { it.name }, items("settings_notes_network_values"))
        assertEquals("one label for each value", NotesNetworkPolicy.Allowed.values().size, items("settings_notes_network_names").size)

        // The write of each row is revalidated against the exact account and goes to that account.
        val helperStart = "private fun notesNetworkPreference("
        assertEquals(1, activity.split(helperStart).size - 1)
        val helper = activity.substringAfter(helperStart).substringBefore(" fun ")
        assertEquals("a Notes network row takes the exact selected account or refuses the change", 1,
            helper.split("val exact = exactSelectedAccount() ?: return@setOnPreferenceChangeListener false").size - 1)
        val exact = helper.indexOf("val exact = exactSelectedAccount()")
        val admission = helper.indexOf("NativeNotesCustody.acquire(appContext, exact, creationId)")
        val write = "admission.use { AccountSettings.notesEnabled(manager, exact) && write(manager, exact, chosen) }"
        assertEquals("a Notes network row writes through the exact account", 1, helper.split(write).size - 1)
        assertTrue(exact in 0 until admission && admission < helper.indexOf(write))
    }
}
