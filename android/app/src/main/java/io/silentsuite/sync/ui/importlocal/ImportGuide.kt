package io.silentsuite.sync.ui.importlocal

import android.accounts.Account
import android.content.Context
import io.silentsuite.sync.App
import io.silentsuite.sync.Constants
import io.silentsuite.sync.FreePlan
import io.silentsuite.sync.ui.ActiveAccountManager
import io.silentsuite.sync.ui.etebase.CollectionLifecycleIdentity

internal object ImportGuide {
    // Only the immediate handoff from setup can offer the guide. Never infer it from
    // missing preferences on an existing installation or after process death.
    private var offer: String? = null
    fun offer(id: String) { offer = id }
    fun hasOffer(id: String) = offer == id
    fun takeOffer(id: String): Boolean = (offer == id).also { offer = null }

    fun current(context: Context, account: Account, id: String) =
        account.type == App.accountType && ActiveAccountManager.savedIdentity(context) == (account.name to id) &&
            CollectionLifecycleIdentity.creating(account, id, Constants.ETEBASE_TYPE_CALENDAR).validate(context)

    fun selectable(admin: Boolean, ordinary: Boolean, uid: String, plan: FreePlan?) =
        admin && ordinary && (plan == null || uid in plan.owned && uid in plan.editable)
}
