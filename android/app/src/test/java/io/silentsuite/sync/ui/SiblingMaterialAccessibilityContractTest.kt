package io.silentsuite.sync.ui

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class SiblingMaterialAccessibilityContractTest {
    private val main = File("src/main")
    private fun source(relative: String) = File(main, relative).readText()

    @Test
    fun permissionRemediationUsesMaterialScrollableNamedControlsAndQuietAnnouncements() {
        val layout = source("res/layout/activity_permissions.xml")
        val activity = source("java/io/silentsuite/sync/ui/PermissionsActivity.kt")

        assertTrue(layout.contains("android:fillViewport=\"true\""))
        assertTrue(layout.contains("MaterialCardView"))
        assertTrue(layout.contains("Widget.AppTheme.Material3.Button"))
        assertTrue(layout.contains("@dimen/touch_target_min"))
        assertTrue(layout.contains("permissions_action_needed"))
        assertTrue(activity.contains("lastAnnouncedRequirements"))
        assertTrue(activity.contains("announceForAccessibility"))
        assertTrue(activity.contains("requirements != lastAnnouncedRequirements"))
    }

    @Test
    fun siblingLayoutsAreRtlSafeScrollable() {
        val layouts = listOf(
            "activity_permissions.xml",
            "change_encryption_password.xml"
        ).map { source("res/layout/$it") }

        layouts.forEach { xml ->
            assertFalse(xml.contains("layout_marginLeft"))
            assertFalse(xml.contains("layout_marginRight"))
            assertFalse(xml.contains("paddingLeft"))
            assertFalse(xml.contains("paddingRight"))
            assertFalse(xml.contains("layout_gravity=\"right\""))
            assertFalse(xml.contains("layout_gravity=\"left\""))
        }
        assertTrue(source("res/layout/change_encryption_password.xml").contains("android:fillViewport=\"true\""))
    }

    @Test
    fun encryptionPasswordRouteIsExactGenerationAndSecretsNeverEnterViewState() {
        val activity = source("java/io/silentsuite/sync/ui/ChangeEncryptionPasswordActivity.kt")
        val layout = source("res/layout/change_encryption_password.xml")

        assertTrue(activity.contains("EXTRA_CREATION_ID"))
        assertTrue(activity.contains("ExactAccountRouting.validate"))
        assertTrue(activity.contains("accountCreationId = requireNotNull(creationId)"))
        assertTrue(activity.contains("findViewById<TextView>(R.id.account_name).text = account.name"))
        assertTrue(layout.split("android:saveEnabled=\"false\"").size - 1 >= 3)
        assertTrue(layout.contains("@+id/confirm_new_encryption_password"))
        assertTrue(layout.contains("@string/change_password_all_devices"))
        assertFalse(activity.contains("R.string.setting_up_encryption"))
        assertTrue(activity.contains("NewPasswordRules.matches(new_password, confirm_password)"))
        assertTrue(layout.contains("Widget.AppTheme.Material3.TextInputLayout"))
        assertTrue(activity.split("ExactAccountRouting.validate").size - 1 >= 4)
    }

}
