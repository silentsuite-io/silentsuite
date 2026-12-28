/* SPDX-License-Identifier: GPL-3.0-only */

package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.app.Activity
import android.content.Context
import android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.HostedPlan
import io.silentsuite.sync.syncadapter.SyncStatusStore
import io.silentsuite.sync.syncadapter.SystemSyncPolicy
import io.silentsuite.sync.syncadapter.SystemSyncPolicy.Type
import io.silentsuite.sync.ui.ExactAccountIdentity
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
internal class WebGuideImport(context: Context, private val row: ExactAccountIdentity, private val scope: CoroutineScope) {
    private val app = context.applicationContext
    private val window = (context as? Activity)?.window
    private val account = Account(row.name, row.type)
    private val prefs by lazy { app.getSharedPreferences("import_guide", Context.MODE_PRIVATE) }
    private fun pending(type: Type) = "${row.creationId}.pending.$type"
    private val finished = mutableMapOf<Type, JSONObject>()
    private var review: Review? = null
    private var active: Batch? = null
    private var job: Job? = null

    internal class Review(val type: Type) {
        val id = UUID.randomUUID().toString()
        lateinit var data: GuideImport.Review
        private var consumed = false

        fun verify(domain: Type, token: String) {
            check(!consumed && domain == type && token == id)
        }

        fun consume(domain: Type, token: String) {
            verify(domain, token)
            consumed = true
        }
    }

    internal class Batch(val type: Type, val id: String) {
        @Volatile var progress = 0 to 0
            private set
        @Volatile private var prompt: CompletableDeferred<DuplicateChoice>? = null
        val waiting get() = prompt?.isActive == true

        fun update(done: Int, total: Int) { progress = done to total }

        suspend fun choose(): DuplicateChoice {
            check(prompt == null)
            val answer = CompletableDeferred<DuplicateChoice>()
            prompt = answer
            return try { answer.await() } finally { answer.cancel() }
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

    suspend fun run(request: Request): JSONObject {
        val type = when (request.string("type")) {
            "calendar" -> Type.CALENDAR
            "contacts" -> Type.CONTACTS
            else -> error("Invalid guide type")
        }
        if (request.operation == Operation.readGuideStatus) return status(type)
        val id = request.string("id")
        when (request.operation) {
            Operation.reviewGuide -> {
                check(!writer.isLocked)
                val offset = request.integer("offset")
                if (offset == 0L) {
                    require(id.isEmpty())
                    job?.cancel()
                    val ticket = Review(type)
                    review = ticket
                    val reason = coroutineScope {
                        job = coroutineContext.job
                        withContext(Dispatchers.IO) { load(ticket) }
                    }
                    check(review === ticket && !writer.isLocked)
                    if (reason != null) {
                        review = null
                        return JSONObject().put("reason", reason)
                    }
                    return page(ticket, 0)
                }
                val ticket = checkNotNull(review)
                ticket.verify(type, id)
                require(offset in 6L..510L && offset % 6 == 0L)
                return page(ticket, offset.toInt())
            }
            Operation.startGuide -> {
                val ticket = checkNotNull(review)
                ticket.consume(type, id)
                review = null
                start(ticket, request)
            }
            Operation.decideGuide -> {
                val choice = request.string("choice")
                val batch = active
                if (batch == null) {
                    check(choice == "cancel")
                    checkNotNull(review).verify(type, id)
                    review = null
                } else {
                    check(batch.type == type && batch.id == id)
                    if (choice == "cancel") cancel()
                    else batch.decide(DuplicateChoice.valueOf(choice.uppercase()))
                }
            }
            else -> error("Invalid guide operation")
        }
        return status(type)
    }

    private fun importer(type: Type) = GuideImport(app, account, row.creationId, type == Type.CALENDAR)

    private fun load(ticket: Review): String? = try {
        val type = ticket.type
        check(ImportGuide.current(app, account, row.creationId))
        check(HostedPlan.hosted(AccountSettings(app, account).uri?.toString()))
        val policy = checkNotNull(SystemSyncPolicy(app).read(account, row.creationId))
        val state = policy.types.getValue(type)
        val store = SyncStatusStore(app)
        when {
            !policy.readable -> "unavailable"
            !state.mode.allowsAndroid -> "appOnly"
            !state.permissionGranted -> "permission"
            !GuideImport.deviceReady(policy, type) || !WebTransfers.complete(store.status(
                store.identity(account, row.creationId), SyncStatusStore.Service.valueOf(type.name))) -> "sync"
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

    private fun start(ticket: Review, request: Request) {
        val data = ticket.data
        val type = ticket.type
        val index = request.integer("target")
        require(index in 0L until data.targets.size.toLong())
        val target = data.targets[index.toInt()]
        val multiple = type == Type.CALENDAR && data.free != null
        val sources = selection(request.string("sources"), data.sources.size, multiple).map { data.sources[it] }
        val batch = Batch(type, ticket.id)
        check(scope.isActive && writer.tryLock())
        active = batch
        finished.remove(type)
        job = scope.launch {
            val keepAwake = window?.takeIf { it.attributes.flags and FLAG_KEEP_SCREEN_ON == 0 }
            try {
                keepAwake?.addFlags(FLAG_KEEP_SCREEN_ON)
                val result = withContext(Dispatchers.IO) {
                    importer(type).copy(data, target, sources, batch::choose, batch::update) {
                        check(prefs.edit().putBoolean(pending(type), true).commit())
                    }
                }
                if (result.failed == 0L) prefs.edit().remove(pending(type)).apply()
                finished[type] = JSONObject().put("state", "finished").put("id", batch.id)
                    .put("total", result.total).put("added", result.added).put("updated", result.updated)
                    .put("failed", result.failed).put("ambiguous", result.ambiguous)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                finished[type] = JSONObject().put("state", "interrupted")
            } finally {
                active = null
                keepAwake?.clearFlags(FLAG_KEEP_SCREEN_ON)
            }
        }.also { copy ->
            // Even a cancelled activity must finish provider cleanup and schedule prefix sync first.
            copy.invokeOnCompletion { writer.unlock() }
        }
    }

    private fun status(type: Type): JSONObject {
        active?.takeIf { it.type == type }?.let {
            val (done, total) = it.progress
            return JSONObject().put("state", if (it.waiting) "choice" else "running")
                .put("id", it.id).put("done", done).put("total", total)
        }
        return finished[type] ?: JSONObject().put("state",
            if (prefs.getBoolean(pending(type), false)) "interrupted" else "idle")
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
