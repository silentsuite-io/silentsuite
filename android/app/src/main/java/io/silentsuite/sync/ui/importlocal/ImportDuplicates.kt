package io.silentsuite.sync.ui.importlocal

import at.bitfire.ical4android.Task
import androidx.fragment.app.Fragment
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.appDialog
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import net.fortuna.ical4j.model.Parameter
import net.fortuna.ical4j.model.parameter.RelType
import java.util.UUID
import kotlin.coroutines.resume

internal enum class DuplicateChoice { SKIP, COPY, UPDATE }

internal class ImportCancelled : Exception()

/** Keep the choice local to this one dialog. Losing its window cancels the entire pending batch. */
internal suspend fun Fragment.chooseDuplicates(): DuplicateChoice = withContext(Dispatchers.Main) {
    val host = activity ?: throw ImportCancelled()
    if (!isResumed || host.isFinishing || host.isDestroyed) throw ImportCancelled()
    val owner: LifecycleOwner = if (view == null) host else viewLifecycleOwner
    var choice = DuplicateChoice.SKIP
    val options = arrayOf(getString(R.string.import_skip), getString(R.string.import_copies),
        getString(R.string.import_update))
    suspendCancellableCoroutine<DuplicateChoice?> { pending ->
        val prompt = appDialog(host)
            .setTitle(R.string.import_duplicates)
            .setSingleChoiceItems(options, choice.ordinal) { _, index -> choice = DuplicateChoice.values()[index] }
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.import_dialog_title) { _, _ ->
                if (pending.isActive && isResumed && !host.isFinishing) pending.resume(choice)
            }
            .create()
        val observer = object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) = prompt.dismiss()
        }
        owner.lifecycle.addObserver(observer)
        prompt.setOnDismissListener {
            owner.lifecycle.removeObserver(observer)
            if (pending.isActive) pending.resume(null)
        }
        pending.invokeOnCancellation { host.runOnUiThread { prompt.dismiss() } }
        prompt.show()
    } ?: throw ImportCancelled()
}

/** A provider ID alone is not unique across raw contacts and groups. */
internal data class ImportTarget(val kind: Class<*>, val id: Long)

internal class ImportDuplicates private constructor(
    private val matches: Map<String, List<ImportTarget>>,
    private val repeated: Set<String>,
    private val choice: DuplicateChoice,
) {
    companion object {
        suspend fun inspect(
            uids: List<String>,
            lookup: (String) -> List<ImportTarget>,
            choose: suspend () -> DuplicateChoice,
        ): ImportDuplicates {
            val counts = uids.groupingBy { it }.eachCount()
            val repeated = counts.filterValues { it > 1 }.keys
            val matches = counts.keys.associateWith(lookup)
            val choice = if (repeated.isNotEmpty() || matches.values.any { it.isNotEmpty() })
                choose() else DuplicateChoice.SKIP
            return ImportDuplicates(matches, repeated, choice)
        }
    }

    // A child can precede its parent in the file. Only a unique source has a unique copy.
    private val copies = if (choice == DuplicateChoice.COPY)
        matches.filter { (uid, rows) -> uid !in repeated && rows.isNotEmpty() }
            .mapValues { UUID.randomUUID().toString() }
    else emptyMap()

    private val children = mutableMapOf<String, MutableList<Int>>()
    private val waiting = mutableMapOf<Int, Int>()
    private val ready = ArrayDeque<Int>()

    fun remapTaskLinks(tasks: List<Task>) {
        if (copies.isEmpty()) return
        for ((index, task) in tasks.withIndex()) for (link in task.relatedTo) {
            val copy = copies[link.value] ?: continue
            link.value = copy
            val relation = link.getParameter<RelType>(Parameter.RELTYPE)
            if (relation == null || relation == RelType.PARENT) {
                children.getOrPut(copy) { mutableListOf() }.add(index)
                waiting[index] = waiting.getOrDefault(index, 0) + 1
            }
        }
    }

    // Only a successful provider write releases the children of a copied parent.
    // Failed parents and cycles leave their dependents unwritten, even in a deep tree.
    fun writeOrder(indices: IntRange): Sequence<Int> = sequence {
        for (index in indices) if (index !in waiting) yield(index)
        while (ready.isNotEmpty()) yield(ready.removeFirst())
    }

    fun written(uid: String) {
        for (index in children.remove(uid).orEmpty()) {
            val remaining = waiting.getValue(index) - 1
            waiting[index] = remaining
            if (remaining == 0) ready.addLast(index)
        }
    }

    private val seen = mutableSetOf<String>()

    /** Null skips the row. Never overwrite an ambiguous match or a row that arrived during the prompt. */
    fun writeUid(uid: String, current: List<ImportTarget>): String? {
        val before = matches.getValue(uid)
        val first = seen.add(uid)
        if (first && before.isEmpty() && current.isEmpty()) return uid
        if (!first && uid !in repeated) return null
        if (before.isEmpty() && first) return null
        return when (choice) {
            DuplicateChoice.SKIP -> null
            DuplicateChoice.COPY -> copies[uid] ?: UUID.randomUUID().toString()
            DuplicateChoice.UPDATE -> uid.takeIf {
                uid !in repeated && before.size == 1 && current == before
            }
        }
    }
}
