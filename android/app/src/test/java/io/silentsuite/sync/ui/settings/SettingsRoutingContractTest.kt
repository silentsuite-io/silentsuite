package io.silentsuite.sync.ui.settings

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class SettingsRoutingContractTest {
    private val sourceRoot = File("src/main/java/io/silentsuite/sync")

    @Test
    fun legacyPrivacyAndSecurityRouteOpensAccount() {
        assertEquals(SettingsCategory.ACCOUNT, SettingsCategory.fromRoute("privacy-security"))
    }

    @Test
    fun everyAccountSensitiveEntryPointCarriesCategoryAndExactAccount() {
        val sync = File(sourceRoot, "syncadapter/SyncNotification.kt").readText()
        val logger = File(sourceRoot, "log/Logger.kt").readText()

        assertTrue(sync.contains("SettingsCategory.SYNC"))
        assertTrue(sync.contains("extras.getParcelable<Account>(Constants.KEY_ACCOUNT)"))
        assertTrue(sync.contains("fun setAccount(account: Account, capturedCreationId: String?)"))
        assertTrue(sync.contains("extras.getString(HomeActivity.EXTRA_CREATION_ID), AppRoutes.page(category))"))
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
        assertTrue(logging.contains("LogReport.send(applicationContext)"))
        assertTrue(logging.contains("Logger.shareIntent(this)"))
        assertTrue(File("src/main/res/xml/log_paths.xml").readText()
            .contains("<external-files-path name=\"debug\" path=\"debug/\"/>"))
    }

    @Test
    fun recoveryAndLoggingPreviewTheSameTextTheyCopyAndShare() {
        val recovery = File(sourceRoot, "ui/webapp/WebRecoveryActivity.kt").readText()
        assertTrue(recovery.contains("DiagnosticsPreview(this, ::canRetry)"))
        assertTrue(recovery.contains("putString(DebugInfoActivity.KEY_WEB_RECOVERY, reason.name)"))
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
}
