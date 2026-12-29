package io.silentsuite.sync.ui.etebase

import android.accounts.Account
import android.accounts.AccountManager
import android.content.Context
import io.silentsuite.sync.Constants
import io.silentsuite.sync.notes.NativeNotesCustody
import io.silentsuite.sync.App
import io.silentsuite.sync.ui.setup.ExactAccountRouting

/** The exact account generation and collection an operation is for. */
data class CollectionLifecycleIdentity(
    val account: Account,
    val creationId: String,
    val collectionUid: String?,
    val collectionType: String
) {
    init {
        require(account.name.isNotBlank()) { "Collection identity requires an account name" }
        require(account.type == App.accountType) { "Collection identity requires the app account type" }
        require(creationId.isNotBlank()) { "Collection identity requires a creation generation" }
        require(collectionUid == null || collectionUid.isNotBlank()) { "Collection UID must be nonblank" }
        require(collectionType in SUPPORTED_TYPES) { "Unsupported collection type" }
    }

    companion object {
        private val SUPPORTED_TYPES = setOf(
            Constants.ETEBASE_TYPE_CALENDAR,
            Constants.ETEBASE_TYPE_TASKS,
            Constants.ETEBASE_TYPE_ADDRESS_BOOK,
            Constants.ETEBASE_TYPE_NOTES
        )

        fun existing(account: Account, creationId: String, uid: String, type: String) =
            CollectionLifecycleIdentity(account, creationId, uid, type)

        fun creating(account: Account, creationId: String, type: String) =
            CollectionLifecycleIdentity(account, creationId, null, type)
    }

    fun canWrite(context: Context): Boolean = if (collectionType == Constants.ETEBASE_TYPE_NOTES) {
        NativeNotesCustody.canWrite(AccountManager.get(context), account, creationId)
    } else {
        validate(context)
    }

    fun validate(context: Context): Boolean =
        ExactAccountRouting.validate(account, creationId, App.accountType, AccountManager.get(context)) == account
}
