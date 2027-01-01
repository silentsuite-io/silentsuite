package io.silentsuite.sync.ui.webapp

import android.accounts.Account
import android.content.Context
import io.silentsuite.sync.App
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.NotesRemovalAllowance

internal object WebCalendarRemoval {
    fun allowsSystemRemoval(context: Context, account: Account?, notesAnswer: () -> Boolean): Boolean {
        if (account == null || account.type != App.accountType) return notesAnswer()
        val calendar = WebCalendar.get()
        val row = try {
            calendar.row(account)
        } catch (_: Exception) {
            return false
        } ?: return notesAnswer()
        return webFirst(
            webAllows = { calendar.allowsRemoval(row) },
            nativeKeys = { DeviceSignOut.nativeKeys(context, row) },
            onNativeVeto = {
                NotesRemovalAllowance.process.consume(row.type, row.name)
                WebCalendarNotice.nativeRemovalRefused(context, row)
            },
            onWebVeto = {
                NotesRemovalAllowance.process.consume(row.type, row.name)
                notifyRefusal(context, row)
            },
            notesAnswer = notesAnswer,
        )
    }

    fun allowsRecoveryRemoval(context: Context, account: Account): Boolean {
        val calendar = WebCalendar.get()
        val row = calendar.row(account) ?: return true
        if (calendar.allowsRemoval(row)) return true
        notifyRefusal(context, row)
        return false
    }

    private fun notifyRefusal(context: Context, row: ExactAccountIdentity) {
        val records = WebCalendar.get().records() ?: return WebCalendarNotice.unreadable(context, row)
        records.singleOrNull { it.owner == row && it.live }?.let { WebCalendarNotice.removalRefused(context, it, row) }
    }

    fun webFirst(
        webAllows: () -> Boolean,
        nativeKeys: () -> Set<String>?,
        onWebVeto: () -> Unit,
        onNativeVeto: () -> Unit,
        notesAnswer: () -> Boolean,
    ): Boolean {
        if (!webAllows()) {
            onWebVeto()
            return false
        }
        // Only in-app sign-out can confirm discarding pending or unreadable phone changes.
        if (nativeKeys()?.isEmpty() != true) {
            onNativeVeto()
            return false
        }
        return notesAnswer()
    }
}
