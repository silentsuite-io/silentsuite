package io.silentsuite.sync.ui.notes

import android.app.Application
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.ViewGroup
import android.widget.TextView
import android.widget.Toast
import androidx.annotation.StringRes
import androidx.appcompat.app.AlertDialog
import androidx.core.os.bundleOf
import androidx.core.view.isVisible
import androidx.fragment.app.Fragment
import androidx.fragment.app.viewModels
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.LiveData
import androidx.lifecycle.MutableLiveData
import androidx.lifecycle.viewModelScope
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.R
import io.silentsuite.sync.log.Logger
import io.silentsuite.sync.notes.edit.PendingNotesStore
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.appDialog
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The texts of one row of the device's Unsynced Notes ([io.silentsuite.sync.ui.UnsyncedNotesFragment]): read, copy, move
 * into a notebook, try again and discard, note by note. It needs no account to open, only to show the text of one
 * ([StoredTexts.reader]). Discard all goes back to the list, which confirms and does it.
 *
 * Its dialogs are plain ones that a rotation closes unanswered, so none can be answered for text it did not show.
 */
class StoredTextsFragment : Fragment(R.layout.fragment_held_text) {
    private val model: StoredTextsViewModel by viewModels()
    private var dialog: AlertDialog? = null

    override fun onViewCreated(view: View, savedInstanceState: Bundle?) {
        super.onViewCreated(view, savedInstanceState)
        model.directory = requireNotNull(requireArguments().getString(ARG_DIRECTORY))
        view.findViewById<View>(R.id.held_intro).isVisible = false
        view.findViewById<View>(R.id.held_discard_all).apply {
            isVisible = true
            setOnClickListener {
                if (parentFragmentManager.isStateSaved) return@setOnClickListener
                parentFragmentManager.setFragmentResult(DISCARD_ALL, bundleOf(ARG_DIRECTORY to model.directory))
                parentFragmentManager.popBackStack()
            }
        }
        model.texts.observe(viewLifecycleOwner, ::render)
        // Every action needs what the screen shows, so none starts while another runs.
        model.busy.observe(viewLifecycleOwner) { view.findViewById<View>(R.id.held_rows).alpha = if (it) 0.5f else 1f }
        model.choices.observe(viewLifecycleOwner) { if (it != null) choose(it) }
        model.message.observe(viewLifecycleOwner) {
            if (it != null) {
                Toast.makeText(requireContext(), it, Toast.LENGTH_LONG).show()
                model.message.value = null
            }
        }
    }

    override fun onStart() {
        super.onStart()
        model.load()
    }

    override fun onDestroyView() {
        dialog?.dismiss()
        dialog = null
        super.onDestroyView()
    }

    private fun render(texts: StoredTexts?) {
        val view = requireView()
        val closed = texts?.rows.orEmpty().any { it.version != null && it.body == null }
        val notice = when {
            texts == null || texts.pending == PendingUnavailable.UNREADABLE -> R.string.notes_held_pending_unreadable
            texts.pending == PendingUnavailable.DISCARD_STOPPED -> R.string.notes_held_pending_discard_stopped
            // Nothing here can open the text, which says nothing about the text itself.
            closed && texts.reader == null -> R.string.notes_stored_sign_in
            else -> null
        }
        view.findViewById<TextView>(R.id.held_pending).apply {
            if (notice != null) setText(notice)
            isVisible = notice != null
        }
        view.findViewById<View>(R.id.held_empty).isVisible = notice == null && texts?.rows.isNullOrEmpty()
        view.findViewById<View>(R.id.held_discard_all).isVisible = notice != null || !texts?.rows.isNullOrEmpty()
        val list = view.findViewById<ViewGroup>(R.id.held_rows)
        list.removeAllViews()
        // Try again withdraws the store's discard permit for every note, so it waits until no row is covered by one.
        val covered = texts?.rows.orEmpty().any { it.discardConfirmed || it.permitUnchecked }
        for (row in texts?.rows.orEmpty()) list.addView(card(list, row, texts?.reader, covered))
    }

    private fun card(parent: ViewGroup, row: HeldTextRow, reader: ExactAccountIdentity?, covered: Boolean): View {
        val card = layoutInflater.inflate(R.layout.held_text_item, parent, false)
        // Every start reads the store again. Never restore one note's text into another card.
        card.isSaveFromParentEnabled = false
        card.findViewById<TextView>(R.id.held_title).text =
            HeldTextWording.title(row)?.let { getString(it) } ?: row.title?.ifBlank { null } ?: getString(R.string.notes_untitled)
        card.findViewById<TextView>(R.id.held_reason).apply {
            text = listOfNotNull(HeldTextWording.reason(row)?.let { getString(it) },
                row.notebookName?.ifBlank { null }?.let { getString(R.string.notes_held_notebook, it) }).joinToString(" ")
            isVisible = text.isNotEmpty()
        }
        card.findViewById<TextView>(R.id.held_body).apply {
            text = row.body
            isVisible = !row.body.isNullOrEmpty()
            // A tap shows all of a long text, and folds it again.
            setOnClickListener { maxLines = if (maxLines == FOLDED) Int.MAX_VALUE else FOLDED }
        }
        action(card, R.id.held_copy, row.canCopy) { copy(row) }
        action(card, R.id.held_move, row.canMove && reader != null) { if (reader != null) model.findNotebooks(row, reader) }
        action(card, R.id.held_try_again, row.canTryAgain && !covered) { model.tryAgain(row) }
        action(card, R.id.held_discard, row.canDiscard) { confirmDiscard(row) }
        return card
    }

    private fun action(card: View, id: Int, offered: Boolean, run: () -> Unit) {
        card.findViewById<View>(id).apply {
            isVisible = offered
            setOnClickListener { if (model.busy.value != true && dialog == null) run() }
        }
    }

    private fun copy(row: HeldTextRow) {
        val context = context ?: return
        val body = row.body ?: return
        if (!SensitiveClip.copy(context, getString(R.string.notes_held_clip_label), body)) return
        // Android 13 and later confirm a copy themselves.
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) Toast.makeText(context, R.string.notes_held_copied, Toast.LENGTH_SHORT).show()
    }

    private fun confirmDiscard(row: HeldTextRow) = show(appDialog(requireContext())
        .setTitle(R.string.notes_held_discard_title)
        .setMessage(if (row.version == null) R.string.notes_held_discard_unreadable_text else R.string.notes_held_discard_text)
        .setNegativeButton(android.R.string.cancel, null)
        .setPositiveButton(R.string.notes_discard) { _, _ -> model.discard(row) })

    private fun choose(choices: StoredTextsViewModel.Choices) {
        model.choices.value = null
        if (dialog != null) return
        val labels = choices.notebooks.map { book ->
            val name = pickerName(book.name).ifBlank { getString(R.string.notes_untitled) }
            if (book.shared) getString(R.string.notes_move_shared, name) else name
        }
        show(appDialog(requireContext())
            .setTitle(R.string.notes_move_title)
            .setNegativeButton(android.R.string.cancel, null)
            .setItems(labels.toTypedArray()) { _, which -> model.move(choices, choices.notebooks[which]) })
    }

    private fun show(builder: MaterialAlertDialogBuilder) {
        dialog = builder.setOnDismissListener { if (dialog === it) dialog = null }.show()
    }

    companion object {
        /** The lines of a long text the card shows at first, as its layout sets it. */
        private const val FOLDED = 12
        internal const val ARG_DIRECTORY = "notes.stored.directory"

        /** The fragment result that asks the list for the whole store's discard, with [ARG_DIRECTORY]. */
        internal const val DISCARD_ALL = "notes.stored.discardAll"

        internal fun newInstance(directory: String) = StoredTextsFragment().apply {
            arguments = bundleOf(ARG_DIRECTORY to directory)
        }
    }
}

/** Runs one action at a time, off the main thread, and reads the store again after each. */
internal class StoredTextsViewModel(app: Application) : AndroidViewModel(app) {
    class Choices(val row: HeldTextRow, val reader: ExactAccountIdentity, val notebooks: List<StoredNotes.Notebook>)

    lateinit var directory: String
    private val mutableTexts = MutableLiveData<StoredTexts?>()
    val texts: LiveData<StoredTexts?> = mutableTexts
    private val mutableBusy = MutableLiveData(false)
    val busy: LiveData<Boolean> = mutableBusy
    val choices = MutableLiveData<Choices?>()
    val message = MutableLiveData<Int?>()

    /** The notes made for moves whose answer did not come ([StoredNotes.move]). In memory only. */
    private val sent = HashMap<String, ByteArray>()

    fun load() = run(null) { }

    fun findNotebooks(row: HeldTextRow, reader: ExactAccountIdentity) = run(R.string.notes_stored_move_failed) {
        val found = StoredNotes.notebooks(getApplication(), reader)
        if (found.isEmpty()) message.postValue(R.string.notes_stored_no_notebook)
        else choices.postValue(Choices(row, reader, found))
    }

    fun move(choices: Choices, target: StoredNotes.Notebook) = run(R.string.notes_stored_move_failed) {
        message.postValue(when (StoredNotes.move(getApplication(), directory, choices.row, choices.reader, target, sent)) {
            StoredNotes.Moved.DONE -> R.string.notes_stored_moved
            StoredNotes.Moved.KEPT -> R.string.notes_stored_copied
            StoredNotes.Moved.CHANGED -> R.string.notes_held_try_again_gone
            StoredNotes.Moved.TARGET_GONE -> R.string.notes_move_target_gone
        })
    }

    fun tryAgain(row: HeldTextRow) = run(R.string.notes_held_failed) {
        val released = StoredNotes.release(getApplication(), directory, requireNotNull(row.noteUid))
        message.postValue(if (released) R.string.notes_held_try_again_done else R.string.notes_held_try_again_gone)
    }

    fun discard(row: HeldTextRow) = run(R.string.notes_held_discard_failed) {
        message.postValue(try {
            when (StoredNotes.discard(getApplication(), directory, requireNotNull(row.noteUid), row.version, row.digest)) {
                PendingNotesStore.NoteDiscard.Done -> R.string.notes_held_discarded
                PendingNotesStore.NoteDiscard.Missing -> R.string.notes_held_discard_missing
                is PendingNotesStore.NoteDiscard.Changed -> R.string.notes_held_discard_changed
                is PendingNotesStore.NoteDiscard.MaySync -> R.string.notes_held_discard_may_sync
            }
        } catch (_: PendingNotesStore.RemovalNotSynced) {
            // Gone now, but a power loss could bring it back.
            R.string.notes_held_discard_unsure
        })
    }

    private fun run(@StringRes failed: Int?, action: () -> Unit) {
        if (mutableBusy.value == true) return
        mutableBusy.value = true
        viewModelScope.launch {
            try {
                mutableTexts.value = withContext(Dispatchers.IO) {
                    attempt(failed) { action() }
                    attempt(null) { StoredNotes.read(getApplication(), directory) }
                }
            } finally {
                mutableBusy.value = false
            }
        }
    }

    private fun <T> attempt(@StringRes failed: Int?, block: () -> T): T? = try {
        block()
    } catch (e: CancellationException) {
        throw e
    } catch (e: Exception) {
        // The class only: a message could quote a name or a decrypted value.
        Logger.log.warning("A step on stored notes did not finish: ${e.javaClass.name}")
        if (failed != null) message.postValue(failed)
        null
    } catch (e: OutOfMemoryError) {
        Logger.log.warning("A stored note was too large to read")
        if (failed != null) message.postValue(failed)
        null
    }
}
