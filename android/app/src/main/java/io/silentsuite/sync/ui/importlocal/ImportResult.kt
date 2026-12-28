package io.silentsuite.sync.ui.importlocal

import android.accounts.Account
import android.content.Context
import io.silentsuite.sync.syncadapter.requestSync
import java.io.Serializable

/**
 * Created by tal on 30/03/17.
 */

class ImportResult : Serializable {
    var total: Long = 0
    var added: Long = 0
    var updated: Long = 0
    var failed: Long = 0
    var ambiguous: Boolean = false
    var e: Exception? = null
    var failureMessage: String? = null
    /** Refused on purpose before anything was copied (say, a destination this account can't edit): no report offered. */
    var refused: Boolean = false

    val isFailed: Boolean
        get() = e != null

    val changed: Boolean
        get() = added + updated > 0

    val skipped: Long
        get() = total - (added + updated + failed)

    override fun toString(): String {
        return "ImportResult(total=" + this.total + ", added=" + this.added + ", updated=" + this.updated + ", failed=" + this.failed + ", e=" + this.e?.javaClass?.name + ")"
    }

    companion object {
        /**
         * An import only writes dirty rows on this phone, and the providers don't report those to the sync framework.
         * Without this request they stay invisible in SilentSuite until the next periodic sync, which can be hours away.
         */
        fun syncAfterImport(context: Context, account: Account, result: ImportResult) {
            if (result.changed) requestSync(context, account)
        }
    }
}
