package io.silentsuite.sync.ui

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class AccountRoutingContractTest {
    private val sourceRoot = File("src/main/java/io/silentsuite/sync")

    @Test
    fun releaseDependenciesNeverResolveThroughUnboundedSnapshotRepositories() {
        val rootBuild = File("../build.gradle").readText()
        assertFalse(rootBuild.contains("oss.sonatype.org/content/repositories/snapshots"))
    }

    @Test
    fun postLoginSetupKeepsTheExactAccount() {
        val notification = File(sourceRoot, "syncadapter/SyncNotification.kt").readText()
        val setup = File(sourceRoot, "ui/setup/PostLoginSetupActivity.kt").readText()

        assertTrue(notification.contains("detailsIntent.putExtras(extras)"))
        assertTrue("setup opens home for the exact generation it validated", Regex(
            """val exact = exactAccount\(\) \?: return true\s+val creationId = accountCreationId \?: return false\s+""" +
                """val home = ExactAccountIdentity\(exact\.type, exact\.name, creationId\)\s+""" +
                """if \(!WebHome\.openSelected\(this, home\)\)\s*\{\s*""" +
                """startActivity\(HomeActivity\.newIntent\(this, home\)\)"""
        ).containsMatchIn(setup))
        val dispatch = setup.substringAfter("if (!WebHome.openSelected(this, home))")
            .substringBefore("finish()").filterNot { it.isWhitespace() }
        assertTrue(dispatch.startsWith("{startActivity(HomeActivity.newIntent(this,home))}" +
            "elseif(model.freshGuideGeneration==creationId&&exactAccount()!=null&&WebHome.canOpen(this,home)){"))
        assertTrue(dispatch.substringAfter("WebHome.canOpen(this,home)){").substringBefore("}").contains("ImportGuide.offer(creationId)"))
        assertEquals(1, setup.split("ImportGuide.offer(").size - 1)
        val exactAccount = setup.substringAfter("private fun exactAccount(): Account? =")
            .substringBefore("private fun ")
        assertTrue(Regex(
            """ExactAccountRouting\.validate\(\s*account,\s*accountCreationId,\s*App\.accountType,"""
        ).containsMatchIn(exactAccount))
    }

    @Test
    fun accountModelRejectsReplacementGenerationBeforePrivateReadsAndPublication() {
        val model = File(sourceRoot, "ui/AccountInfoViewModel.kt").readText()

        assertTrue(model.contains("if (initializedIdentity == identity)"))
        assertTrue(model.contains("((Context, Account, String) -> AccountInfo)?"))
        assertTrue(model.contains("loader(context, account, accountCreationId)"))
        assertTrue(model.contains("if (!exactGenerationStillCurrent()) return null"))
        assertTrue(model.contains("return info.takeIf { exactGenerationStillCurrent() }"))
        assertTrue(model.contains("info != null && !cleared && exactGenerationStillCurrent()"))
        assertFalse(model.contains("AccountInfo() else null"))
        assertTrue(model.contains("var ordinaryFailure = false"))
        assertTrue(model.contains("loadFailed = true"))
    }

    @Test
    fun exporterAndNotificationRoutesRequireTheCapturedGeneration() {
        val exporter = File(sourceRoot, "dataexport/AndroidDataExporter.kt").readText()
        val syncManager = File(sourceRoot, "syncadapter/SyncManager.kt").readText()
        val syncAdapter = File(sourceRoot, "syncadapter/SyncAdapterService.kt").readText()

        assertTrue(exporter.contains("creationId: String"))
        assertTrue(exporter.contains("require(creationId.isNotBlank())"))
        assertTrue(exporter.contains("ExactAccountRouting.validate("))
        assertTrue(exporter.contains("exactGenerationStillCurrent: () -> Boolean"))
        assertTrue(exporter.contains("fun writeCollectionExport("))
        assertTrue(syncManager.contains("setAccount(account, accountCreationId)"))
        assertTrue(syncAdapter.contains("setAccount(account, accountCreationId)"))
    }
}
