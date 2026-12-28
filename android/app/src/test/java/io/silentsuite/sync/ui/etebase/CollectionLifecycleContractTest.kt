package io.silentsuite.sync.ui.etebase

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class CollectionLifecycleContractTest {
    private val etebase = File("src/main/java/io/silentsuite/sync/ui/etebase")
    private val imports = File("src/main/java/io/silentsuite/sync/ui/importlocal")

    @Test
    fun activityReinitializesModelsWhileRestoredFragmentsReattachViewObservers() {
        val activity = File(etebase, "CollectionActivity.kt").readText()
        val view = File(etebase, "ViewCollectionFragment.kt").readText()
        val members = File(etebase, "CollectionMembersFragment.kt").readText()
        val edit = File(etebase, "EditCollectionFragment.kt").readText()

        val initialization = activity.substringAfter("setContentView(R.layout.etebase_fragment_activity)")
            .substringBefore("companion object")
        assertTrue(initialization.contains("model.loadAccount(this, account, route.creationId)"))
        assertTrue(initialization.contains("findFragmentById(R.id.fragment_container)"))
        assertTrue(initialization.contains("!hasRestoredFragment"))
        listOf(view, members, edit).forEach { source ->
            assertTrue(source.contains("override fun onViewCreated"))
            assertTrue(source.contains("observe(viewLifecycleOwner)"))
        }
        assertTrue(view.contains("itemsModel.observe(viewLifecycleOwner)"))
        assertFalse(view.contains("itemsModel.observe(this)"))
    }

    @Test
    fun everyActiveFragmentRestoresExactNonSecretIdentityFromArguments() {
        val activity = File(etebase, "CollectionActivity.kt").readText()
        val importActivity = File(imports, "ImportActivity.kt").readText()
        val identity = File(etebase, "CollectionLifecycleIdentity.kt").readText()
        val sources = listOf(
            File(etebase, "ViewCollectionFragment.kt"),
            File(etebase, "CollectionMembersFragment.kt"),
            File(etebase, "EditCollectionFragment.kt"),
            File(imports, "ImportFragment.kt"),
            File(imports, "LocalCalendarImportFragment.kt"),
            File(imports, "LocalContactImportFragment.kt")
        ).map { it.readText() }

        assertTrue(identity.contains("ARG_ACCOUNT"))
        assertTrue(identity.contains("ARG_CREATION_ID"))
        assertTrue(identity.contains("ARG_COLLECTION_UID"))
        assertTrue(identity.contains("ARG_COLLECTION_TYPE"))
        assertTrue(identity.contains("creationId.isNotBlank()"))
        assertTrue(identity.contains("ExactAccountRouting.validate"))
        assertTrue(activity.contains("EXTRA_CREATION_ID"))
        assertTrue(activity.contains("account: Account, creationId: String"))
        assertTrue(activity.contains("require(creationId.isNotBlank())"))
        assertTrue(activity.contains("putExtra(EXTRA_CREATION_ID, creationId)"))
        assertFalse(activity.contains("getUserData(account, AccountSettings.KEY_CREATION_ID)"))
        assertTrue(activity.contains("ExactAccountRouting.validate(route.account, route.creationId"))
        assertTrue(activity.contains("private data class CollectionRoute"))
        assertFalse(activity.contains("provisional"))
        assertTrue(importActivity.contains("EXTRA_CREATION_ID"))
        assertTrue(importActivity.contains("CollectionLifecycleIdentity.existing"))
        assertTrue(importActivity.contains("ImportFragment.newInstance(identity)"))
        assertTrue(importActivity.contains("LocalCalendarImportFragment.newInstance(identity)"))
        assertTrue(importActivity.contains("LocalContactImportFragment.newInstance(identity)"))
        sources.forEach { source ->
            assertTrue(source.contains("CollectionLifecycleIdentity.from(arguments)"))
            assertTrue(source.contains("identity.validate(requireContext())"))
        }
        listOf("password", "session", "content", "inputStream").forEach { forbidden ->
            assertFalse(identity.contains("putString($forbidden", ignoreCase = true))
        }
    }

    @Test
    fun fileImportOpensOnlyProviderContent() {
        val source = File(imports, "ImportFragment.kt").readText()
        val open = "contentResolver.openInputStream(uri)"
        assertEquals(2, source.split(open).size)
        assertTrue(source.substringBefore(open).substringAfterLast("try {")
            .contains("if (uri.scheme != ContentResolver.SCHEME_CONTENT)\n"))
    }

    @Test
    fun plaintextDraftsAndMemberActionsNeverEnterSavedState() {
        val members = File(etebase, "CollectionMembersFragment.kt").readText()
        val edit = File(etebase, "EditCollectionFragment.kt").readText()
        val fileImport = File(imports, "ImportFragment.kt").readText()
        val calendarImport = File(imports, "LocalCalendarImportFragment.kt").readText()
        val contactImport = File(imports, "LocalContactImportFragment.kt").readText()

        assertFalse(edit.contains("STATE_NAME"))
        assertFalse(edit.contains("STATE_DESCRIPTION"))
        assertFalse(members.contains("ARG_USERNAME"))
        assertFalse(edit.contains("outState.putString"))
        assertFalse(members.contains("putString(ARG_USERNAME"))
        assertTrue(edit.contains("CollectionDraftViewModel by viewModels()"))
        assertTrue(edit.contains("isSaveEnabled = false"))
        assertTrue(members.contains("MemberActionViewModel by activityViewModels()"))
        assertTrue(members.contains("ARG_ACTION_TOKEN"))
        assertTrue(members.contains("identity.validate(applicationContext)"))
        assertTrue(members.split("identity.validate(applicationContext)").size - 1 >= 3)
        assertTrue(edit.contains("LoadingViewModel by activityViewModels()"))
        assertTrue(edit.contains("if (loadingModel.isLoading) return"))
        assertTrue(edit.split("identity.validate(applicationContext)").size - 1 >= 2)
        assertTrue(fileImport.contains("if (savedInstanceState == null)"))
        assertTrue(fileImport.contains("if (!activeProcessWork ||"))
        val guard = File(imports, "../webapp/WebTransfers.kt").readText().substringAfter("fun importGuard(")
        assertTrue(guard.contains("if (profile == null) return { identity.validate(context) }"))
        assertTrue(guard.contains("check(item.writable)"))
        assertTrue(guard.contains("transfers.current() && SystemSyncPolicy(context).read"))
        assertTrue(fileImport.contains("if (identity == null || !identity.validate(context))"))
        val fileGuard = "val guard = guide?.stillCurrent ?: WebTransfers.importGuard(context, identity, profile)"
        val entries = File(imports, "FileImport.kt").readText()
        assertTrue(fileImport.contains("importFileEntries(context, identity, profile"))
        assertTrue(entries.contains(fileGuard))
        val guardedFile = entries.substringAfter(fileGuard)
        assertTrue(guardedFile.contains("val beforeInspection = guide?.beforeInspection ?: guard"))
        assertEquals(3, guardedFile.split("if (!beforeInspection())").size - 1)
        val guide = File(imports, "GuideImport.kt").readText()
        assertTrue(guide.contains("GuideFileAccess(target, ::localCurrent, ::current)"))
        assertTrue(guide.contains("val fresh = this@GuideImport.review(target, review.file)"))
        assertEquals(3, guardedFile.split("stillCurrent = guard, progress = progress, beforeWrite = admitted").size - 1)
        val batch = File(imports, "ImportBatch.kt").readText().substringAfter("rows.forEachIndexed")
        assertTrue(batch.substringBefore("write(row,").contains("if (!stillCurrent()) throw DeviceImporter.StaleRoute()"))
        assertTrue(batch.substringAfter("val existing =").substringBefore("write(row,").contains("if (!beforeWrite())"))
        assertTrue(fileImport.contains("closeSelectedInput()"))
        assertTrue(fileImport.contains("inputStream?.close()"))
        val deviceGuard = "val current = WebTransfers.importGuard(applicationContext, identity, profile)"
        for (source in listOf(calendarImport, contactImport)) {
            assertTrue(source.contains("if (importInProgress) return"))
            assertTrue(source.contains(deviceGuard))
            val guarded = source.substringAfter(deviceGuard)
            assertTrue(guarded.substringBefore("stillCurrent = current").contains("if (!current()) return staleImportResult()"))
            assertTrue(guarded.contains("stillCurrent = current"))
        }
        assertTrue(contactImport.substringAfter("stillCurrent = current").contains("if (!current()) return staleImportResult()"))
        val view = File(etebase, "ViewCollectionFragment.kt").readText()
        val export = view.substringAfter("private fun createExportDocument")
        assertTrue(export.contains("identity.validate(applicationContext)"))
    }

    @Test
    fun pinStorageFailureReportsAnErrorAndReleasesSaveForRetry() {
        val save = File(etebase, "EditCollectionFragment.kt").readText().substringAfter("private fun saveCollection()")
            .substringBefore("private suspend fun navigateWhenStarted")
        val steps = listOf("cache.admitCollections(", "NoteMetaCodec.mergeCollection(", "uploadCollection(",
            "catch (e: java.io.IOException)", "showCollectionSaveError(", "finally {", "loadingModel.setLoading(false)")
        var position = -1
        for (step in steps) {
            position = save.indexOf(step, position + 1)
            assertTrue(step, position >= 0)
        }
        assertTrue(save.contains("showCollectionSaveError(applicationContext.getString(R.string.collection_save_error))"))
        assertFalse(save.contains("showCollectionSaveError(\""))
    }

    @Test
    fun createRetryFetchesTheAcknowledgedCollectionEvenWithoutPublishingTheCache() {
        val draft = CollectionDraftViewModel()
        assertTrue(draft.needsCreate(true, "new"))
        // A failed attempt leaves the provisional collection alone.
        assertTrue(draft.needsCreate(true, "new"))
        draft.acknowledgeCreate("new")
        assertFalse(draft.needsCreate(true, "new"))
        assertTrue(draft.needsCreate(true, "other"))
        assertFalse(draft.needsCreate(false, "other"))

        val edit = File(etebase, "EditCollectionFragment.kt").readText()
        val helper = edit.substringAfter("private fun uploadCollection(")
        val acknowledged = helper.indexOf("if (isCreating) draft.acknowledgeCreate(col.uid)")
        assertTrue(helper.indexOf("colMgr.upload(col)") in 0 until acknowledged)
        assertTrue(acknowledged < helper.indexOf("etebaseLocalCache.collectionSet("))
        val save = edit.substringAfter("private fun saveCollection()")
        assertTrue(save.contains("val creating = draft.needsCreate(isCreating, onScreen.uid)"))
        assertTrue(save.substringAfter("val col = if (creating) {", "").substringBefore("if (col.uid")
            .contains("colMgr.fetch(onScreen.uid)"))
    }

    @Test
    fun aFailedCollectionDeleteLeavesTheScreensCollectionForALaterSave() {
        val edit = File(etebase, "EditCollectionFragment.kt").readText()
        val delete = edit.substringAfter("private fun doDeleteCollection()")
            .substringBefore("\n    }\n")
        val upload = delete.indexOf(
            "if (!uploadCollection(identity, applicationContext, col)) return@withContext false")
        assertTrue(upload > 0)
        val beforeUpload = delete.substring(0, upload)

        // The delete is made on an independent copy; the screen's own collection is not touched before the upload.
        assertTrue(beforeUpload.contains("val onScreen = cachedCollection.col"))
        assertTrue(beforeUpload.contains("val col = colMgr.cacheLoad(colMgr.cacheSave(onScreen))"))
        val deletedBeforeUpload = Regex("""(\w+)\.delete\(\)""").findAll(beforeUpload).map { it.groupValues[1] }
        assertEquals(listOf("col"), deletedBeforeUpload.toList())
        assertFalse(delete.contains("cachedCollection.col.delete()"))
        // Only once the server has the delete is the screen's collection marked deleted too.
        val helper = edit.substringAfter("private fun uploadCollection(")
        val steps = listOf("val onScreen = if (col.isDeleted) cachedCollection.col else null",
            "colMgr.upload(col, FetchOptions().stoken(stoken))", "onScreen?.delete()", "etebaseLocalCache.collectionSet(")
            .map { helper.indexOf(it) }
        assertTrue(steps.first() >= 0 && steps.zipWithNext().all { (a, b) -> a < b })
        val save = edit.substringAfter("private fun saveCollection()").substringBefore("if (!uploadCollection(")
        assertTrue(save.contains("if (onScreen.isDeleted) return@withContext null"))
        assertTrue(save.contains("if (col.isDeleted) return@withContext null"))
    }
}
