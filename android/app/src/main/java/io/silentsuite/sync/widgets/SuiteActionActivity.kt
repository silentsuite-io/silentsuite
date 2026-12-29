/* SPDX-License-Identifier: GPL-3.0-only */
package io.silentsuite.sync.widgets

import android.content.Intent
import android.content.ContentUris
import android.view.WindowManager
import android.widget.EditText
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import io.silentsuite.sync.ui.AppRoutes
import io.silentsuite.sync.ui.ExactAccountIdentity
import kotlinx.coroutines.suspendCancellableCoroutine
import org.dmfs.tasks.contract.TaskContract.Tasks
import kotlin.coroutines.resume
import android.net.Uri
import android.os.Bundle
import android.provider.CalendarContract
import android.provider.ContactsContract
import io.silentsuite.sync.resource.LocalAddressBook
import android.widget.Toast
import androidx.lifecycle.lifecycleScope
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.BaseActivity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

class SuiteActionActivity : BaseActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        lifecycleScope.launch {
            try {
                // A launcher controls fill-in extras. Resolve only a currently displayed row.
                val binding = WidgetBinding.from(requireNotNull(intent.data))
                val key = requireNotNull(intent.getStringExtra("key"))
                val row = withContext(Dispatchers.IO) { binding.rows(applicationContext).first { it.key == key } }
                val options = binding.options(applicationContext)
                val account = checkNotNull(options.account(applicationContext))
                if (row.create == "event" || row.create == "contact")
                    Toast.makeText(applicationContext, R.string.widget_destination, Toast.LENGTH_LONG).show()
                val target = when {
                    row.task != null -> {
                        val task = row.task
                        if (!task.repeating) {
                            if (confirm(task.title)) {
                                withContext(Dispatchers.IO) { WidgetTasks.complete(applicationContext, binding, task) }
                                WidgetRefresh.refresh(applicationContext)
                            }
                            return@launch
                        }
                        // Recurrence exceptions belong to the task provider, never complete the master here.
                        Intent(Intent.ACTION_VIEW, ContentUris.withAppendedId(
                            Tasks.getContentUri(task.source.authority), task.id.toLong()))
                            .setPackage(at.bitfire.ical4android.TaskProvider.ProviderName.fromAuthority(task.source.authority).packageName)
                    }
                    row.create == "task" -> {
                        val lists = withContext(Dispatchers.IO) {
                            WidgetTasks.lists(applicationContext, options).filter {
                                WidgetKind.placed(applicationContext, binding.id) == WidgetKind.QUICK ||
                                    options.choices.isEmpty() || it.key in options.choices
                            }
                        }
                        val list = lists[choose(R.string.widget_list_label, lists.map { it.name }) ?: return@launch]
                        val title = taskTitle(list.name) ?: return@launch
                        withContext(Dispatchers.IO) { WidgetTasks.insert(applicationContext, binding, list, title) }
                        WidgetRefresh.refresh(applicationContext)
                        return@launch
                    }
                    row.note != null || row.create == "note" -> {
                        val generation = checkNotNull(WidgetOptions.generation(applicationContext, account))
                        // The web editor picks its usual notebook. Ask only when the widget is limited to some.
                        val books = if (row.note != null || options.choices.isEmpty() ||
                            WidgetKind.placed(applicationContext, binding.id) != WidgetKind.RECENT) emptyList()
                        else withContext(Dispatchers.IO) {
                            WidgetNotes.read(applicationContext, options, books = true)
                                .filter { opaqueKey(it.book) in options.choices }
                        }
                        val book = if (books.isEmpty()) null
                            else books[choose(R.string.widget_book, books.map { it.name }) ?: return@launch].book
                        check(binding.options(applicationContext) == options && WidgetNotes.enabled(applicationContext, options))
                        AppRoutes.note(applicationContext, ExactAccountIdentity(account.type, account.name, generation),
                            row.note?.uid, book)
                    }
                    row.create == "event" -> Intent(Intent.ACTION_INSERT, CalendarContract.Events.CONTENT_URI).apply {
                        putExtra(CalendarContract.Calendars.ACCOUNT_NAME, account.name)
                        putExtra(CalendarContract.Calendars.ACCOUNT_TYPE, account.type)
                    }
                    row.create == "contact" -> {
                        val parent = options.accountKey
                        val manager = android.accounts.AccountManager.get(applicationContext)
                        val book = LocalAddressBook.find(applicationContext, null, account).first {
                            manager.getUserData(it.androidAccount, LocalAddressBook.USER_DATA_MAIN_ACCOUNT_IDENTITY) == parent &&
                                !it.readOnly
                        }
                        Intent(Intent.ACTION_INSERT, ContactsContract.RawContacts.CONTENT_URI)
                            .putExtra(ContactsContract.RawContacts.ACCOUNT_NAME, book.androidAccount.name)
                            .putExtra(ContactsContract.RawContacts.ACCOUNT_TYPE, book.androidAccount.type)
                    }
                    row.phone != null -> {
                        val dial = intent.getStringExtra("operation") == "call"
                        Intent(if (dial) Intent.ACTION_DIAL else Intent.ACTION_SENDTO,
                            Uri.fromParts(if (dial) "tel" else "smsto", row.phone.value, null))
                    }
                    row.date != null -> Intent(this@SuiteActionActivity, WidgetActionActivity::class.java)
                        .setAction(WidgetActionActivity.DAY).putExtra(WidgetActionActivity.DATE, row.date.toString())
                    else -> return@launch
                }
                startActivity(target)
            } catch (_: Exception) {
                Toast.makeText(applicationContext, R.string.widget_source_unavailable, Toast.LENGTH_SHORT).show()
            } finally {
                finish()
            }
        }
    }

    private suspend fun choose(title: Int, names: List<String>): Int? {
        check(names.isNotEmpty())
        if (names.size == 1) return 0
        return suspendCancellableCoroutine { result ->
            val dialog = MaterialAlertDialogBuilder(this).setTitle(title)
                .setItems(names.toTypedArray()) { _, index -> result.resume(index) }
                .setOnCancelListener { result.resume(null) }.show()
            result.invokeOnCancellation { dialog.dismiss() }
        }
    }

    private suspend fun confirm(name: String): Boolean = suspendCancellableCoroutine { result ->
        val dialog = MaterialAlertDialogBuilder(this).setTitle(R.string.widget_complete).setMessage(name)
            .setPositiveButton(android.R.string.ok) { _, _ -> result.resume(true) }
            .setNegativeButton(android.R.string.cancel) { _, _ -> result.resume(false) }
            .setOnCancelListener { result.resume(false) }.show()
        result.invokeOnCancellation { dialog.dismiss() }
    }

    private suspend fun taskTitle(list: String): String? = suspendCancellableCoroutine { result ->
        val field = EditText(this).apply { setHint(R.string.widget_task); setSingleLine(true) }
        val dialog = MaterialAlertDialogBuilder(this).setTitle(list).setView(field)
            .setPositiveButton(R.string.widget_add_task) { _, _ -> result.resume(field.text.toString().trim().ifBlank { null }) }
            .setNegativeButton(android.R.string.cancel) { _, _ -> result.resume(null) }
            .setOnCancelListener { result.resume(null) }.show()
        result.invokeOnCancellation { dialog.dismiss() }
    }
}
