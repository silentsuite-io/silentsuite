package io.silentsuite.sync.externalcaldav

import android.accounts.Account
import android.os.Bundle
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import androidx.lifecycle.lifecycleScope
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.BaseActivity
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Opens from the account's calendar list. Only the exact generation and SDK collection UID travel in the intent. */
class ReplicaStatusActivity : BaseActivity() {
    private lateinit var account: Account
    private lateinit var generation: String
    private lateinit var collection: String
    private lateinit var layout: LinearLayout
    private lateinit var status: ReplicaStatus

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        account = intent.getParcelableExtra<Account>("account") ?: return finish()
        generation = intent.getStringExtra("creationId") ?: return finish()
        collection = intent.getStringExtra("collectionUid") ?: return finish()
        status = ReplicaStatus(this, account, generation, collection)
        if (!status.current()) return finish()
        layout = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            val pad = (16 * resources.displayMetrics.density).toInt()
            setPadding(pad, pad, pad, pad)
        }
        setContentView(ScrollView(this).apply { addView(layout) })
    }

    override fun onResume() {
        super.onResume()
        if (::layout.isInitialized) load()
    }

    private fun load(): kotlinx.coroutines.Job = lifecycleScope.launch {
        val screen = withContext(Dispatchers.IO) { runCatching { status.read() }.getOrNull() }
        if (!status.current()) return@launch finish()
        layout.removeAllViews()
        title = screen?.name ?: getString(R.string.linked_calendar)
        fun text(value: String) {
            layout.addView(TextView(this@ReplicaStatusActivity).apply { this.text = value; setTextIsSelectable(true) })
        }
        text(label(screen?.state ?: "paused"))
        for (line in screen?.changes.orEmpty()) {
            text(label(line.state))
            text(line.parts.joinToString("\n", transform = ::detail))
            for (choice in line.choices) layout.addView(Button(this@ReplicaStatusActivity).apply {
                setText(choice.label)
                setOnClickListener {
                    isEnabled = false
                    lifecycleScope.launch {
                        withContext(Dispatchers.IO) { runCatching { status.settle(line, choice) } }
                        load()
                    }
                }
            })
        }
        layout.addView(Button(this@ReplicaStatusActivity).apply {
            setText(R.string.linked_refresh)
            setOnClickListener { load() }
        }, ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT)
    }

    private fun detail(part: ReplicaStatus.Part) = when (part.kind) {
        ReplicaStatus.Kind.CREATE -> getString(R.string.linked_create)
        ReplicaStatus.Kind.UPDATE -> getString(R.string.linked_update)
        ReplicaStatus.Kind.DELETE -> getString(R.string.linked_delete)
        ReplicaStatus.Kind.SAVED -> getString(R.string.linked_archived_draft)
        ReplicaStatus.Kind.PROVIDER -> getString(R.string.linked_provider_version, part.text)
        ReplicaStatus.Kind.DEVICE -> getString(R.string.linked_device_version, part.text)
        ReplicaStatus.Kind.MOVED -> getString(R.string.linked_move_detail)
        ReplicaStatus.Kind.TEXT -> part.text
    }

    private fun label(state: String) = getString(when (state) {
        "active" -> R.string.linked_active
        "provider-pending" -> R.string.linked_provider_pending
        "device-pending", "confirm-requested" -> R.string.linked_device_pending
        "superseded" -> R.string.linked_previous_proposal
        "conflict" -> R.string.linked_conflict
        "denied" -> R.string.linked_denied
        "needs-confirmation" -> R.string.linked_needs_confirmation
        "unsupported" -> R.string.linked_unsupported
        "removed" -> R.string.linked_membership_removed
        "moved" -> R.string.linked_move
        "confirmed", "no-change" -> R.string.linked_confirmed
        else -> R.string.linked_paused
    })
}
