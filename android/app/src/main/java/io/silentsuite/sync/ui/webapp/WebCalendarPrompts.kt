package io.silentsuite.sync.ui.webapp

import android.view.LayoutInflater
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.isVisible
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import io.silentsuite.sync.R
import io.silentsuite.sync.databinding.DialogWebCalendarActionsBinding
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.appDialog

internal object WebCalendarPrompts {
    fun endUse(
        activity: AppCompatActivity,
        row: ExactAccountIdentity,
        expected: WebCalendarOffer? = null,
        onDelete: () -> Unit,
        onClose: () -> Unit = {},
    ) {
        val calendar = WebCalendar.get()
        val choice = calendar.beginChoice(row, expected)
        if (choice == null) {
            if (calendar.records() == null) {
                var retry = false
                appDialog(activity)
                    .setMessage(R.string.web_calendar_unreadable)
                    .setNegativeButton(android.R.string.cancel, null)
                    .setPositiveButton(R.string.retry) { _, _ -> retry = true }
                    .create().showUntilDestroyed(activity) {
                        if (retry && calendar.current(row)) endUse(activity, row, expected, onDelete, onClose)
                        else onClose()
                    }
                return
            }
            changed(activity)
            onClose()
            return
        }
        val kept = choice.profile.state == WebCalendarProfileState.KEPT
        var choiceMade = false
        val dialog = choiceDialog(
            activity,
            body = activity.getString(when {
                calendar.notesLossWarning(choice.profile) -> R.string.web_notes_delete_warning
                kept -> R.string.web_calendar_kept_body
                else -> R.string.web_calendar_choice_body
            }),
            kept = kept,
            canOpen = calendar.availability(row) == WebCalendar.Availability.AVAILABLE,
            onOpen = {
                choiceMade = true
                val restored = calendar.settleChoice(choice, delete = false)
                when {
                    restored == null -> {
                        changed(activity)
                        onClose()
                    }
                    kept -> confirmRecovery(activity, restored.offer(), row, onClose)
                    else -> {
                        open(activity, row)
                        onClose()
                    }
                }
            },
            onDelete = {
                choiceMade = true
                if (calendar.settleChoice(choice, delete = true) == null) changed(activity)
                else onDelete()
                onClose()
            },
        )
        val observer = object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) {
                if (!choiceMade) {
                    choiceMade = true
                    calendar.settleChoice(choice, delete = false)
                }
                dialog.dismiss()
            }
        }
        dialog.setOnDismissListener {
            activity.lifecycle.removeObserver(observer)
            if (!choiceMade) {
                choiceMade = true
                calendar.settleChoice(choice, delete = false)
                onClose()
            }
        }
        activity.lifecycle.addObserver(observer)
        dialog.show()
    }

    fun kept(
        activity: AppCompatActivity,
        offer: WebCalendarOffer,
        row: ExactAccountIdentity?,
        onClose: () -> Unit,
        current: () -> Boolean = { true },
    ) {
        val calendar = WebCalendar.get()
        val profile = calendar.records()?.singleOrNull { offer.matches(it) && it.state == WebCalendarProfileState.KEPT }
        if (profile == null || !current()) {
            changed(activity)
            onClose()
            return
        }
        val available = row != null && calendar.availability(row) == WebCalendar.Availability.AVAILABLE
        val own = if (row == null) null else calendar.ownProfile(row)
        val canOpen = available && row != null && profile.sameAccount(row) && (own == null || own.name == profile.name)
        val body = when {
            !calendar.canOpenInBuild() || calendar.bundle() == null ->
                activity.getString(R.string.web_calendar_rollback_data)
            available && own != null && own.name != profile.name ->
                activity.getString(R.string.web_calendar_kept_delete_current)
            row != null && row != profile.owner && profile.sameAccount(row) ->
                activity.getString(R.string.web_calendar_earlier_data, row.name)
            else -> activity.getString(R.string.web_calendar_kept_body)
        }
        val notes = calendar.notesLossWarning(profile)
        // The confirmation applies only to the same copy and the loss warning just shown.
        fun stillCurrent() = current() && calendar.notesLossWarning(profile) == notes
        var confirmingOpen = false
        choiceDialog(
            activity,
            body = buildString {
                // Identify a retained copy from the ledger even after the account was removed.
                // Its former owner is a label, never a destination for reopening the copy.
                if (row == null || row == profile.owner)
                    profile.owner?.let { appendLine(activity.getString(R.string.web_settings_account_scope, it.name)) }
                append(body)
                if (notes) append("\n\n").append(activity.getString(R.string.web_notes_delete_warning))
            },
            kept = true,
            canOpen = canOpen,
            onOpen = {
                if (stillCurrent()) {
                    confirmingOpen = true
                    confirmRecovery(activity, offer, requireNotNull(row), onClose, ::stillCurrent)
                } else changed(activity)
            },
            onDelete = { if (!stillCurrent() || !calendar.deleteKept(offer)) changed(activity) },
        ).showUntilDestroyed(activity) { if (!confirmingOpen) onClose() }
    }

    private fun AlertDialog.showUntilDestroyed(activity: AppCompatActivity, onClose: () -> Unit) {
        val observer = object : DefaultLifecycleObserver {
            override fun onDestroy(owner: LifecycleOwner) {
                setOnDismissListener(null)
                dismiss()
            }
        }
        activity.lifecycle.addObserver(observer)
        setOnDismissListener {
            activity.lifecycle.removeObserver(observer)
            onClose()
        }
        show()
    }

    private fun choiceDialog(
        activity: AppCompatActivity,
        body: CharSequence,
        kept: Boolean,
        canOpen: Boolean,
        onOpen: () -> Unit,
        onDelete: () -> Unit,
    ): AlertDialog {
        val builder = appDialog(activity)
        val actions = DialogWebCalendarActionsBinding.inflate(LayoutInflater.from(builder.context))
        actions.webCalendarChoiceOpen.apply {
            isVisible = canOpen
            setText(if (kept) R.string.web_calendar_open_kept else R.string.web_calendar_open_to_sync)
        }
        actions.webCalendarChoiceKeep.setText(if (kept) R.string.web_calendar_keep else android.R.string.cancel)
        actions.webCalendarChoiceDelete.setText(if (kept) R.string.web_calendar_delete_kept else R.string.web_calendar_delete_data)
        val dialog = builder.setTitle(R.string.web_calendar_data_title).setMessage(body).setView(actions.root).create()
        actions.webCalendarChoiceOpen.setOnClickListener {
            onOpen()
            dialog.dismiss()
        }
        actions.webCalendarChoiceKeep.setOnClickListener { dialog.dismiss() }
        actions.webCalendarChoiceDelete.setOnClickListener {
            onDelete()
            dialog.dismiss()
        }
        return dialog
    }

    private fun confirmRecovery(
        activity: AppCompatActivity,
        offer: WebCalendarOffer,
        row: ExactAccountIdentity,
        onClose: () -> Unit,
        current: () -> Boolean = { true },
    ) {
        appDialog(activity)
            .setTitle(R.string.web_calendar_open_kept)
            .setMessage(R.string.web_calendar_recovery_confirmation)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.web_calendar_open_kept) { _, _ ->
                if (current() && WebCalendar.get().recover(offer, row)) open(activity, row)
                else changed(activity)
            }
            .create().apply {
                showUntilDestroyed(activity, onClose)
                getButton(AlertDialog.BUTTON_NEGATIVE).setAllCaps(false)
                getButton(AlertDialog.BUTTON_POSITIVE).setAllCaps(false)
            }
    }

    /** Every way to open the web copy is an explicit tap, so it also becomes this account's home. */
    fun open(activity: AppCompatActivity, row: ExactAccountIdentity) {
        if (!WebHome.enter(activity, row)) changed(activity)
    }

    fun changed(activity: AppCompatActivity) {
        val message = if (WebCalendar.get().records() == null) R.string.web_calendar_unreadable else R.string.web_calendar_offer_changed
        Toast.makeText(activity, message, Toast.LENGTH_LONG).show()
    }
}
