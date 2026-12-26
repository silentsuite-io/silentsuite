package io.silentsuite.sync.ui.importlocal

import android.accounts.Account
import android.app.Activity
import android.app.Dialog
import android.content.ActivityNotFoundException
import android.content.ContentResolver
import android.content.Intent
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.ContactsContract
import androidx.fragment.app.DialogFragment
import androidx.fragment.app.commit
import at.bitfire.ical4android.*
import at.bitfire.vcard4android.Contact
import at.bitfire.vcard4android.ContactsStorageException
import ezvcard.io.CannotParseException
import io.silentsuite.sync.Constants.ETEBASE_TYPE_ADDRESS_BOOK
import io.silentsuite.sync.Constants.ETEBASE_TYPE_CALENDAR
import io.silentsuite.sync.Constants.ETEBASE_TYPE_TASKS
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.model.CollectionInfo
import io.silentsuite.sync.resource.*
import io.silentsuite.sync.syncadapter.ContactsSyncManager
import io.silentsuite.sync.ui.Refreshable
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity
import io.silentsuite.sync.ui.webapp.WebTransfers
import io.silentsuite.sync.ui.importlocal.ResultFragment.ImportResult
import io.silentsuite.sync.utils.ProgressDialogHelper
import io.silentsuite.sync.utils.TaskProviderHandling
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.InputStreamReader
import java.nio.charset.StandardCharsets


class ImportFragment : DialogFragment() {
    private lateinit var account: Account
    private lateinit var uid: String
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
        uid = identity.collectionUid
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
            val result = ImportResult()

            try {
                val context = requireContext()
                val identity = CollectionLifecycleIdentity.from(arguments)
                if (identity == null || !identity.validate(context)) {
                    closeSelectedInput()
                    return safeFailureResult(R.string.import_dialog_failed_generic, "The account route is no longer valid.")
                }
                val importReader = InputStreamReader(
                        inputStream ?: throw FileNotFoundException("Failed to open selected file."),
                        StandardCharsets.UTF_8
                )

                try {
                    val current = WebTransfers.importGuard(context, identity, profile)
                    val missingUid = { entry: String ->
                        DeviceImport.fileUid(identity.creationId, uid, identity.collectionType, entry)
                    }
                    val progress = { _: Int, _: Int -> entryProcessed() }
                    if (enumType == CollectionInfo.Type.CALENDAR) {
                        val events = Event.eventsFromReader(importReader, missingUid = missingUid)

                        if (events.isEmpty()) {
                            Logger.log.warning("No calendar events found in selected file.")
                            result.e = Exception("No calendar events found in the selected file.")
                            return result
                        }

                        result.total = events.size.toLong()

                        finishParsingFile(events.size)

                        if (!current())
                            return safeFailureResult(R.string.import_dialog_failed_generic, "The account route is no longer valid.")
                        val provider = context.contentResolver.acquireContentProviderClient(CalendarContract.CONTENT_URI)
                        if (provider == null) {
                            result.e = Exception("Failed to acquire calendar content provider.")
                            return result
                        }

                        try {
                            fun destination() = DeviceImporter.destinationCalendar(account, provider, uid)
                            val ready = destination()
                            if (ready !is DeviceImporter.Destination.Ready) throw FileNotFoundException()
                            val calendar = ready.collection
                            importBatch(events, result, { requireNotNull(it.uid) }, calendar::importMatches,
                                choose = {
                                    val choice = chooseDuplicates()
                                    val checked = destination()
                                    if (checked !is DeviceImporter.Destination.Ready || checked.collection.id != calendar.id)
                                        throw DeviceImporter.StaleRoute()
                                    choice
                                }, stillCurrent = current, progress = progress) { event, target, existing ->
                                event.uid = target
                                if (existing != null) existing.updateAsDirty(event)
                                else LocalEvent(calendar, event, target, null).addAsDirty()
                            }
                        } finally {
                            provider.release()
                        }
                    } else if (enumType == CollectionInfo.Type.TASKS) {
                        val tasks = Task.tasksFromReader(importReader, missingUid)

                        if (tasks.isEmpty()) {
                            Logger.log.warning("No tasks found in selected file.")
                            result.e = Exception("No tasks found in the selected file.")
                            return result
                        }

                        result.total = tasks.size.toLong()

                        finishParsingFile(tasks.size)

                        if (!current())
                            return safeFailureResult(R.string.import_dialog_failed_generic, "The account route is no longer valid.")
                        val providerName = TaskProviderHandling.getWantedTaskSyncProvider(context)
                        if (providerName == null) {
                            result.e = Exception("Failed to acquire tasks content provider.")
                            return result
                        }

                        val provider = TaskProvider.acquire(context, providerName)
                        if (provider == null) {
                            result.e = Exception("Failed to acquire tasks content provider.")
                            return result
                        }

                        try {
                            fun destination() = LocalTaskList.findByName(account, provider, LocalTaskList.Factory, uid)
                            val list = destination() ?: throw FileNotFoundException()
                            importBatch(tasks, result, { requireNotNull(it.uid) }, list::importMatches,
                                choose = {
                                    val choice = chooseDuplicates()
                                    if (TaskProviderHandling.getWantedTaskSyncProvider(context) != providerName ||
                                        destination()?.id != list.id) throw DeviceImporter.StaleRoute()
                                    choice
                                }, stillCurrent = current, progress = progress,
                                prepare = { it.remapTaskLinks(tasks) }) { task, target, existing ->
                                task.uid = target
                                if (existing != null) existing.updateAsDirty(task)
                                else LocalTask(list, task, target, null).addAsDirty()
                            }
                        } finally {
                            provider.close()
                        }
                    } else if (enumType == CollectionInfo.Type.ADDRESS_BOOK) {
                        val uidToLocalId = HashMap<String?, Long>()
                        val downloader = ContactsSyncManager.ResourceDownloader(context)
                        val parseResult = Contact.fromReaderLenient(importReader, downloader, missingUid)
                        val contacts = parseResult.contacts
                        result.failed = parseResult.failed.toLong()

                        if (contacts.isEmpty() && parseResult.failed == 0) {
                            Logger.log.warning("No contacts found in selected file.")
                            result.e = Exception("No contacts found in the selected file.")
                            return result
                        }

                        result.total = (contacts.size + parseResult.failed).toLong()

                        finishParsingFile(contacts.size)

                        if (!current())
                            return safeFailureResult(R.string.import_dialog_failed_generic, "The account route is no longer valid.")
                        val provider = context.contentResolver.acquireContentProviderClient(ContactsContract.RawContacts.CONTENT_URI)
                        if (provider == null) {
                            result.e = Exception("Failed to acquire contacts content provider.")
                            return result
                        }

                        try {
                            fun destination() = DeviceImporter.destinationAddressBook(context, account, provider, uid)
                            val ready = destination()
                            if (ready !is DeviceImporter.Destination.Ready) throw FileNotFoundException()
                            val book = ready.collection
                            val generation = book.importGeneration(context)
                            // Groups refer to source UIDs even when a member was copied under a new UID.
                            val ordered = contacts.sortedBy { it.group }
                            val memberCounts = contacts.filterNot { it.group }.groupingBy { it.uid }.eachCount()
                            importBatch(ordered, result, { requireNotNull(it.uid) }, book::importMatches,
                                choose = {
                                    val choice = chooseDuplicates()
                                    val checked = destination()
                                    if (checked !is DeviceImporter.Destination.Ready || checked.collection.account != book.account ||
                                        checked.collection.importGeneration(context) != generation)
                                        throw DeviceImporter.StaleRoute()
                                    choice
                                }, stillCurrent = current, progress = progress,
                                skipped = { card, existing ->
                                    if (!card.group && existing is LocalContact)
                                        uidToLocalId[card.uid] = checkNotNull(existing.id)
                                }) { card, target, existing ->
                                val original = card.uid
                                card.uid = target
                                if (card.group) {
                                    // Never partially replace a group's membership after a failed or ambiguous match.
                                    val members = card.members.map { member ->
                                        when (memberCounts[member]) {
                                            null -> checkNotNull((book.importMatches(member).singleOrNull() as? LocalContact)?.id)
                                            1 -> checkNotNull(uidToLocalId[member])
                                            else -> error("Ambiguous group member")
                                        }
                                    }
                                    if (existing != null) (existing as LocalGroup).updateAsDirty(card, members)
                                    else LocalGroup(book, card, target, null).createAsDirty(members)
                                } else {
                                    val row = if (existing != null) {
                                        (existing as LocalContact).apply { updateAsDirty(card) }
                                    } else {
                                        LocalContact(book, card, target, null).apply { createAsDirty() }
                                    }
                                    uidToLocalId[original] = checkNotNull(row.id)
                                }
                            }
                        } finally {
                            provider.release()
                        }
                    }
                } finally {
                    importReader.close()
                    inputStream = null
                }

                return result
            } catch (e: DeviceImporter.StaleRoute) {
                result.e = e
                return result
            } catch (e: FileNotFoundException) {
                result.e = e
                result.failureMessage = this@ImportFragment.context?.getString(R.string.import_dialog_failed_generic)
                return result
            } catch (e: CannotParseException) {
                Logger.log.warning("Contact import parse failed: ${e.javaClass.name}")
                result.e = e
                result.failureMessage = this@ImportFragment.context?.getString(R.string.import_dialog_contacts_parse_failed)
                return result
            } catch (e: InvalidCalendarException) {
                result.e = e
                result.failureMessage = this@ImportFragment.context?.getString(R.string.import_dialog_failed_generic)
                return result
            } catch (e: IOException) {
                result.e = e
                result.failureMessage = this@ImportFragment.context?.getString(R.string.import_dialog_failed_generic)
                return result
            } catch (e: ContactsStorageException) {
                result.e = e
                result.failureMessage = this@ImportFragment.context?.getString(R.string.import_dialog_failed_generic)
                return result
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
