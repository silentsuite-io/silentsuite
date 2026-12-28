package io.silentsuite.sync.ui.importlocal

import android.accounts.Account
import android.app.Activity
import android.app.Dialog
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import android.os.Bundle
import androidx.fragment.app.DialogFragment
import androidx.fragment.app.commit
import io.silentsuite.sync.Constants.ETEBASE_TYPE_ADDRESS_BOOK
import io.silentsuite.sync.Constants.ETEBASE_TYPE_CALENDAR
import io.silentsuite.sync.Constants.ETEBASE_TYPE_TASKS
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.ui.Refreshable
import io.silentsuite.sync.ui.webapp.WebTransfers
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.importlocal.ResultFragment.ImportResult
import io.silentsuite.sync.utils.ProgressDialogHelper
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.FileNotFoundException
import java.io.InputStream
import java.io.InputStreamReader
import java.nio.charset.StandardCharsets


class ImportFragment : DialogFragment() {
    private lateinit var account: Account
    private lateinit var enumType: CollectionInfo.Type

    private var inputStream: InputStream? = null
    // Process-only: a process-restored fragment cancels instead of replaying chooser/import work.
    private var activeProcessWork = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val identity = CollectionLifecycleIdentity.from(arguments)
        val type = when (identity?.collectionType) {
            ETEBASE_TYPE_CALENDAR -> CollectionInfo.Type.CALENDAR
            ETEBASE_TYPE_TASKS -> CollectionInfo.Type.TASKS
            ETEBASE_TYPE_ADDRESS_BOOK -> CollectionInfo.Type.ADDRESS_BOOK
            else -> null
        }
        if (identity?.collectionUid == null || type == null || !identity.validate(requireContext())) {
            dismissAllowingStateLoss()
            return
        }
        account = identity.account
        enumType = type
        isCancelable = false
        retainInstance = true
    }



    override fun onCreateDialog(savedInstanceState: Bundle?): Dialog {
        super.onCreateDialog(savedInstanceState)
        val progress = ProgressDialogHelper.createHorizontal(
            requireContext(),
            R.string.import_dialog_title,
            getString(R.string.import_dialog_loading_file),
            iconRes = R.drawable.ic_import_export_black
        )

        if (savedInstanceState == null) {
            activeProcessWork = true
            chooseFile()
        } else if (!activeProcessWork) {
            progress.setOnShowListener { dismissAllowingStateLoss() }
        } else {
            progress.setOnShowListener {
                setDialogAddEntries(progress, savedInstanceState.getInt(TAG_PROGRESS_MAX))
            }
        }

        return progress
    }

    private fun setDialogAddEntries(dialog: Dialog, length: Int) {
        ProgressDialogHelper.getProgressBar(dialog).max = length
        ProgressDialogHelper.setMessage(dialog, getString(R.string.import_dialog_adding_entries))
        Logger.log.info("Adding entries. Total: ${length}")
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        val progressBar = dialog?.let { ProgressDialogHelper.getProgressBar(it) }
        outState.putInt(TAG_PROGRESS_MAX, progressBar?.max ?: 0)
    }

    override fun onDestroyView() {
        val dialog = dialog
        // handles https://code.google.com/p/android/issues/detail?id=17423
        if (dialog != null && retainInstance) {
            dialog.setDismissMessage(null)
        }
        super.onDestroyView()
    }

    fun chooseFile() {
        val identity = CollectionLifecycleIdentity.from(arguments)
        if (identity == null || !identity.validate(requireContext())) {
            dismissAllowingStateLoss()
            return
        }
        importCompletionOverride?.let { completion ->
            // The override is deliberately process-only.  Production continues through the
            // picker and provider path; runtime tests only replace the external picker work.
            activeProcessWork = true
            requireActivity().window.decorView.post {
                if (CollectionLifecycleIdentity.from(arguments)?.validate(requireContext()) == true)
                    loadFinished(completion(identity))
            }
            return
        }
        val intent = Intent()
        intent.addCategory(Intent.CATEGORY_OPENABLE)
        intent.action = Intent.ACTION_GET_CONTENT

        when (enumType) {
            CollectionInfo.Type.CALENDAR -> intent.type = "text/calendar"
            CollectionInfo.Type.TASKS -> intent.type = "text/calendar"
            CollectionInfo.Type.ADDRESS_BOOK -> intent.type = "text/x-vcard"
            CollectionInfo.Type.NOTES -> intent.type = "text/plain"
        }

        val chooser = Intent.createChooser(
                intent, getString(R.string.choose_file))
        try {
            startActivityForResult(chooser, REQUEST_CODE)
        } catch (e: ActivityNotFoundException) {
            activeProcessWork = false
            val data = ImportResult()
            data.e = Exception("Failed to open file chooser.\nPlease install one.")

            onImportResult(data)

            dismissAllowingStateLoss()
        }

    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        when (requestCode) {
            REQUEST_CODE -> {
                if (!activeProcessWork || CollectionLifecycleIdentity.from(arguments)?.validate(requireContext()) != true) {
                    activeProcessWork = false
                    dismissAllowingStateLoss()
                    super.onActivityResult(requestCode, resultCode, data)
                    return
                }
                if (resultCode == Activity.RESULT_OK) {
                    val uri = data?.data
                    if (uri != null) {
                        // Get the URI of the selected file
                        Logger.log.info("Starting import from selected file")
                        try {
                            // Import reads a document provider's content, never a file path.
                            if (uri.scheme != ContentResolver.SCHEME_CONTENT)
                                throw FileNotFoundException("Failed to open selected file.")
                            inputStream = requireActivity().contentResolver.openInputStream(uri)

                            val loader = ImportEntriesLoader(requireActivity().intent.getStringExtra(WebTransfers.EXTRA_PROFILE))
                            lifecycleScope.launch { loader.run() }
                        } catch (e: Exception) {
                            activeProcessWork = false
                            Logger.log.severe("File select error: ${e.javaClass.name}")

                            val importResult = ImportResult()
                            importResult.e = e

                            onImportResult(importResult)

                            dismissAllowingStateLoss()
                        }
                    } else {
                        activeProcessWork = false
                        dismissAllowingStateLoss()
                    }
                } else {
                    activeProcessWork = false
                    dismissAllowingStateLoss()
                }
            }
        }
        super.onActivityResult(requestCode, resultCode, data)
    }

    fun loadFinished(data: ImportResult) {
        activeProcessWork = false
        ResultFragment.syncAfterImport(requireContext().applicationContext, account, data)
        onImportResult(data)

        Logger.log.info("Finished import")

        dismissAllowingStateLoss()

        if (activity is Refreshable) {
            (activity as Refreshable).refresh()
        }
    }

    private fun safeFailureResult(messageResId: Int, fallbackMessage: String): ImportResult = ImportResult().also {
        it.e = Exception(fallbackMessage)
        it.failureMessage = context?.getString(messageResId) ?: fallbackMessage
    }

    private inner class ImportEntriesLoader(private val profile: String?) {
        private fun finishParsingFile(length: Int) {
            activity?.runOnUiThread { dialog?.let { setDialogAddEntries(it, length) } }
        }

        private fun entryProcessed() {
            activity?.runOnUiThread {
                dialog?.let {
                    val progressBar = ProgressDialogHelper.getProgressBar(it)
                    progressBar.incrementProgressBy(1)
                }
            }
        }

        suspend fun run() {
            val result = try {
                withContext(Dispatchers.IO) { loadInBackground() }
            } catch (_: ImportCancelled) {
                activeProcessWork = false
                dismissAllowingStateLoss()
                return
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                Logger.log.severe("Import failed unexpectedly: ${e.javaClass.name}")
                safeFailureResult(
                        R.string.import_dialog_unexpected_failure,
                        "The import could not be completed. Please try again or report the problem."
                )
            }
            if (isAdded) loadFinished(result)
        }

        suspend fun loadInBackground(): ImportResult {
            val context = requireContext()
            val identity = CollectionLifecycleIdentity.from(arguments)
            if (identity == null || !identity.validate(context)) {
                closeSelectedInput()
                return safeFailureResult(R.string.import_dialog_failed_generic, "The account route is no longer valid.")
            }
            try {
                return InputStreamReader(
                    inputStream ?: throw FileNotFoundException("Failed to open selected file."),
                    StandardCharsets.UTF_8
                ).use { reader ->
                    importFileEntries(context, identity, profile, reader, ImportResult(), { chooseDuplicates() },
                        { done, total -> if (done == 0) finishParsingFile(total) else entryProcessed() })
                }
            } finally {
                inputStream = null
            }
        }
    }

    private fun closeSelectedInput() {
        try {
            inputStream?.close()
        } finally {
            inputStream = null
        }
    }

    fun onImportResult(importResult: ImportResult) {
        val fragment = ResultFragment.newInstance(importResult)
        parentFragmentManager.commit(true) {
            add(fragment, "importResult")
        }
    }

    companion object {
        private val REQUEST_CODE = 6384 // onActivityResult request

        private val TAG_PROGRESS_MAX = "progressMax"

        /** Runtime-test seam; null always uses the real document-picker/import path. */
        @Volatile internal var importCompletionOverride:
            ((CollectionLifecycleIdentity) -> ImportResult)? = null

        fun newInstance(identity: CollectionLifecycleIdentity) = ImportFragment().apply {
            requireNotNull(identity.collectionUid) { "Import requires an existing collection" }
            arguments = identity.toBundle()
        }

    }
}
