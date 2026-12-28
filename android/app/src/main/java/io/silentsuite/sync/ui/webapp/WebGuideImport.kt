/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.ActivityNotFoundException
import android.net.Uri
import androidx.activity.result.contract.ActivityResultContracts
import androidx.lifecycle.withResumed
import com.google.android.material.dialog.MaterialAlertDialogBuilder
import ezvcard.io.CannotParseException
import io.silentsuite.sync.R
import android.content.Context
import android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.HostedPlan
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.importlocal.DeviceImporter
import io.silentsuite.sync.ui.importlocal.DuplicateChoice
import io.silentsuite.sync.ui.importlocal.GuideImport
import io.silentsuite.sync.ui.importlocal.ImportGuide
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Operation
import io.silentsuite.sync.ui.webapp.WebSettingsProtocol.Request
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.isActive
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.UUID

/** Main-thread channel state. The copy belongs to the activity, independent of any one reply. */
internal class WebGuideImport(private val context: WebAppActivity, private val row: ExactAccountIdentity,
                              private val scope: CoroutineScope, private val profile: String) {
    private val app = context.applicationContext
    private val window = context.window
    private val account = Account(row.name, row.type)
    private val prefs by lazy { app.getSharedPreferences("import_guide", Context.MODE_PRIVATE) }
    private fun pending(type: Type, uid: String?) = "${row.creationId}.pending.$type" + (uid?.let { ".$it" } ?: "")
    private val finished = mutableMapOf<Pair<Type, String?>, JSONObject>()
    private var review: Review? = null
    private var active: Batch? = null
    private var job: Job? = null

    private var picking = false
    private var approved = false
    val survivesPause get() = picking || (active?.uid != null && approved)

    private class UpdateDeclined : Exception()

    internal class Review(val type: Type, val uid: String? = null) {
        var collection: WebCollectionImport? = null
        val id = UUID.randomUUID().toString()
        lateinit var data: GuideImport.Review
        private var consumed = false

        fun verify(domain: Type, token: String, destination: String? = null) {
            check(!consumed && domain == type && token == id && destination == uid)
        }

        fun consume(domain: Type, token: String, destination: String? = null) {
            verify(domain, token, destination)
            consumed = true
        }
    }

    internal class Batch(val type: Type, val id: String, val uid: String? = null, val confirmUpdate: (suspend () -> Boolean)? = null) {
        @Volatile var progress = 0 to 0
            private set
        @Volatile private var prompt: CompletableDeferred<DuplicateChoice>? = null
        val waiting get() = prompt?.isActive == true

        fun update(done: Int, total: Int) { progress = done to total }

        suspend fun choose(): DuplicateChoice {
            check(prompt == null)
            val answer = CompletableDeferred<DuplicateChoice>()
            prompt = answer
            val choice = try { answer.await() } finally { answer.cancel() }
            if (choice == DuplicateChoice.UPDATE && confirmUpdate != null) {
                if (!withContext(Dispatchers.Main) { confirmUpdate.invoke() }) throw UpdateDeclined()
            }
            return choice
        }

        fun decide(choice: DuplicateChoice) {
            check(prompt?.complete(choice) == true)
        }
    }

    fun cancel() {
        review = null
        active = null
        job?.cancel()
    }

    suspend fun run(request: Request, current: () -> Boolean, routeCurrent: () -> Boolean): JSONObject {
        val uid = request.args["uid"] as? String
        check(context.isHome || uid != null)
        val type = when (request.string("type")) {
            "calendar" -> Type.CALENDAR
            "contacts" -> Type.CONTACTS
            "tasks" -> Type.TASKS.also { require(uid != null) }
            else -> error("Invalid guide type")
        }
        if (request.operation == Operation.readGuideStatus) return status(type, uid)
        val id = request.string("id")
        when (request.operation) {
            Operation.reviewGuide, Operation.importCollection -> {
                check(!writer.isLocked)
                val offset = request.integer("offset")
                if (offset == 0L) {
                    require(id.isEmpty())
                    job?.cancel()
                    val ticket = Review(type, uid)
                    review = ticket
                    val reason = coroutineScope {
                        job = coroutineContext.job
                        withContext(Dispatchers.IO) { load(ticket, request.args["file"] == true) }
                    }
                    check(review === ticket && !writer.isLocked)
                    if (reason != null) {
                        review = null
                        return JSONObject().put("reason", reason)
                    }
                    return page(ticket, 0)
                }
                val ticket = checkNotNull(review)
                ticket.verify(type, id, uid)
                require(offset >= 6 && offset % 6 == 0L && (uid == null || ticket.collection?.file == request.args["file"]))
                return page(ticket, offset.toInt())
            }
            Operation.startGuide -> {
                val ticket = checkNotNull(review)
                ticket.consume(type, id, uid)
                review = null
                start(ticket, request, current, routeCurrent)
            }
            Operation.decideGuide -> {
                val choice = request.string("choice")
                val batch = active
                if (batch == null) {
                    check(choice == "cancel")
                    if (uid != null && finished[type to uid]?.optString("id") == id) {
                        finished.remove(type to uid)
                    } else {
                        checkNotNull(review).verify(type, id, uid)
                        review = null
                    }
                } else {
                    check(batch.type == type && batch.id == id && batch.uid == uid)
                    if (choice == "cancel") cancel()
                    else batch.decide(DuplicateChoice.valueOf(choice.uppercase()))
                }
            }
            else -> error("Invalid guide operation")
        }
        return status(type, uid)
    }

    private fun importer(type: Type) = GuideImport(app, account, row.creationId, type == Type.CALENDAR)

    private fun load(ticket: Review, file: Boolean): String? = try {
        val type = ticket.type
        if (ticket.uid == null) {
            check(ImportGuide.current(app, account, row.creationId))
            check(HostedPlan.hosted(AccountSettings(app, account).uri?.toString()))
        }
        val policy = checkNotNull(SystemSyncPolicy(app).read(account, row.creationId))
        val state = policy.types.getValue(type)
        val store = SyncStatusStore(app)
        when {
            !policy.readable -> "unavailable"
            !state.mode.allowsAndroid -> "appOnly"
            !state.permissionGranted -> "permission"
            !GuideImport.deviceReady(policy, type) || !WebTransfers.complete(store.status(
                store.identity(account, row.creationId), SyncStatusStore.Service.valueOf(type.name))) -> "sync"
            ticket.uid != null -> {
                ticket.collection = WebCollectionImport(app, row, profile, type.name.lowercase(), ticket.uid, file)
                null
            }
            else -> {
                val data = importer(type).review()
                when {
                    !data.hosted || data.targets.isEmpty() -> "unavailable"
                    data.targets.size > LIMIT || data.sources.size > LIMIT -> "overflow"
                    else -> {
                        ticket.data = data
                        null
                    }
                }
            }
        }
    } catch (e: CancellationException) {
        throw e
    } catch (_: SecurityException) {
        "permission"
    } catch (_: com.etebase.client.exceptions.ConnectionException) {
        "offline"
    } catch (_: IOException) {
        "offline"
    } catch (_: Exception) {
        "unavailable"
    }

    private fun page(ticket: Review, offset: Int): JSONObject {
        ticket.collection?.let { collection ->
            require(offset == 0 || offset < collection.options.size)
            val sources = collection.options.drop(offset).take(6).map {
                JSONObject().put("label", label(it.label)).put("checked", false)
            }
            return JSONObject().put("id", ticket.id).put("free", false)
                .put("phoneOnly", collection.phoneOnly).put("sources", JSONArray(sources))
                .put("targets", JSONArray(listOf(label(collection.name))))
                .put("more", collection.options.size - offset > 6)
        }
        val data = ticket.data
        val size = maxOf(data.sources.size, data.targets.size)
        require(offset < size)
        val sources = data.sources.drop(offset).take(6).map {
            JSONObject().put("label", label(it.label)).put("checked", it.checked)
        }
        val targets = data.targets.drop(offset).take(6).map { label(it.label) }
        return JSONObject().put("id", ticket.id).put("free", data.free != null)
            .put("phoneOnly", data.phoneOnly).put("sources", JSONArray(sources))
            .put("targets", JSONArray(targets)).put("more", offset + 6 < size)
    }

    private fun start(ticket: Review, request: Request, current: () -> Boolean, routeCurrent: () -> Boolean) {
        val collection = ticket.collection
        val type = ticket.type
        val uid = ticket.uid
        val index = request.integer("target")
        val source = request.string("sources")
        val batch = if (collection == null) Batch(type, ticket.id) else Batch(type, ticket.id, uid) {
            approved = false
            approved = current() && confirm(context.getString(R.string.import_update), collection.name) && current()
            approved
        }
        val pendingKey = pending(type, uid)
        var startedWriting = false
        fun firstWrite() {
            if (!prefs.edit().putBoolean(pendingKey, true).commit()) throw DeviceImporter.StaleRoute()
            startedWriting = true
        }
        val selected = if (collection != null) {
            require(index == 0L)
            if (collection.file) {
                require(source == "file")
                emptyList()
            } else selection(source, collection.options.size, false)
        } else {
            val data = ticket.data
            require(index in 0L until data.targets.size.toLong())
            selection(source, data.sources.size, type == Type.CALENDAR && data.free != null)
        }
        check(scope.isActive && writer.tryLock())
        active = batch
        finished.remove(type to uid)
        job = scope.launch {
            val keepAwake = window?.takeIf { it.attributes.flags and FLAG_KEEP_SCREEN_ON == 0 }
            try {
                keepAwake?.addFlags(FLAG_KEEP_SCREEN_ON)
                val result = if (collection == null) {
                    val data = ticket.data
                    withContext(Dispatchers.IO) {
                        importer(type).copy(data, data.targets[index.toInt()], selected.map { data.sources[it] },
                            batch::choose, batch::update, ::firstWrite)
                    }
                } else {
                    val uri = if (collection.file) pick(batch) else null
                    check(current())
                    val from = if (collection.file) context.getString(R.string.import_button_file)
                        else collection.options[selected.single()].label
                    if ((collection.file && uri == null) || !confirm(from, collection.name)) {
                        finished[type to uid] = JSONObject().put("state", "cancelled")
                        return@launch
                    }
                    check(current())
                    approved = true
                    withContext(Dispatchers.IO) {
                        collection.copy(selected.singleOrNull() ?: -1, uri, batch, routeCurrent, ::firstWrite)
                    }
                }
                if (result.failed == 0L) prefs.edit().remove(pendingKey).apply()
                finished[type to uid] = JSONObject().put("state", "finished").put("id", batch.id)
                    .put("total", result.total).put("added", result.added).put("updated", result.updated)
                    .put("failed", result.failed).put("ambiguous", result.ambiguous)
            } catch (e: CancellationException) {
                throw e
            } catch (_: UpdateDeclined) {
                finished[type to uid] = JSONObject().put("state", "cancelled")
            } catch (e: Exception) {
                finished[type to uid] = if (uid == null || startedWriting) {
                    JSONObject().put("state", "interrupted")
                } else {
                    // Only a fixed reason crosses the channel, never a provider message or file path.
                    JSONObject().put("state", "nothing").put("id", batch.id).put("problem", when (e) {
                        is CannotParseException -> "contactsFile"
                        is ActivityNotFoundException -> "noPicker"
                        else -> "nothingImported"
                    })
                }
            } finally {
                approved = false
                active = null
                keepAwake?.clearFlags(FLAG_KEEP_SCREEN_ON)
            }
        }.also { copy ->
            // Even a cancelled activity must finish provider cleanup and schedule prefix sync first.
            copy.invokeOnCompletion { writer.unlock() }
        }
    }

    // A previous or process-restored result must never satisfy a new review.
    private suspend fun pick(batch: Batch): Uri? {
        val result = CompletableDeferred<Uri?>()
        val registry = WebAppActivity.resultRegistryForTesting ?: context.activityResultRegistry
        val picker = registry.register("import-" + batch.id, ActivityResultContracts.GetContent()) { result.complete(it) }
        picking = true
        return try {
            picker.launch(if (batch.type == Type.CONTACTS) "text/x-vcard" else "text/calendar")
            val uri = result.await()
            context.withResumed { uri }
        } finally {
            picking = false
            picker.unregister()
        }
    }

    // Shared destinations can publish phone data to others. Require a native confirmation.
    private suspend fun confirm(from: String, target: String): Boolean {
        val answer = CompletableDeferred<Boolean>()
        val destination = label(target).ifBlank { context.getString(R.string.import_unnamed_collection) }
        val dialog = MaterialAlertDialogBuilder(context)
            .setTitle(R.string.import_dialog_title)
            .setMessage(label(from) + "\n→ " + destination + "\n" + row.name)
            .setPositiveButton(R.string.import_dialog_title) { _, _ -> answer.complete(true) }
            .setNegativeButton(android.R.string.cancel, null)
            .setOnDismissListener { answer.complete(false) }
            .show()
        return try { answer.await() } finally { dialog.dismiss() }
    }

    private fun status(type: Type, uid: String?): JSONObject {
        active?.takeIf { it.type == type && it.uid == uid }?.let {
            val (done, total) = it.progress
            return JSONObject().put("state", if (it.waiting) "choice" else "running")
                .put("id", it.id).put("done", done).put("total", total)
        }
        return finished[type to uid] ?: JSONObject().put("state",
            if (prefs.getBoolean(pending(type, uid), false)) "interrupted" else "idle")
    }

    companion object {
        private const val LIMIT = 512
        private val writer = Mutex()

        internal fun label(value: String) = value.filterNot { it.isISOControl() }
            .take(80).dropLastWhile { it.isHighSurrogate() }

        internal fun selection(value: String, size: Int, multiple: Boolean): List<Int> {
            require(value.length in 1 until 2048)
            val indices = value.split(',').map {
                val index = it.toInt()
                require(it == index.toString() && index in 0 until size)
                index
            }
            require(indices.size <= LIMIT && indices.distinct().size == indices.size)
            require(multiple || indices.size == 1)
            return indices
        }
    }
}
