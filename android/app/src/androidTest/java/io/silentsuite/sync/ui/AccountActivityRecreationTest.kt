package io.silentsuite.sync.ui

import android.accounts.Account
import android.accounts.AccountManager
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.silentsuite.sync.App
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.utils.AndroidCompat
import io.silentsuite.sync.ui.setup.PostLoginSetupActivity

import io.silentsuite.sync.ui.setup.PostLoginSetupState
import io.silentsuite.sync.ui.setup.PostLoginSetupViewModel
import java.net.URI
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class AccountActivityRecreationTest {
    @Test
    fun readyDoneCompletesOnlyTheExactGeneratedAccount() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val account = Account("setup-${System.nanoTime()}@example.invalid", App.accountType)
        val manager = AccountManager.get(context)
        check(manager.addAccountExplicitly(account, null, null))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "setup-generation"))
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.READY))
        PostLoginSetupViewModel.inventoryOverride={ candidate ->
            check(candidate==account)
            PostLoginSetupViewModel.InventoryOutcome.Usable to emptySet()
        }
        try {
            ActivityScenario.launch<PostLoginSetupActivity>(PostLoginSetupActivity.newIntent(context, account, "setup-generation")).use { scenario ->
                scenario.onActivity { activity -> activity.findViewById<android.widget.Button>(io.silentsuite.sync.R.id.setup_done).performClick() }
                assertEquals(PostLoginSetupState.COMPLETE, AccountSettings.setupState(manager, account, true))
            }
        } finally {
            PostLoginSetupViewModel.inventoryOverride=null
            AndroidCompat.removeAccount(manager, account)
            ActiveAccountManager.clearActiveAccount(context)
        }
    }

    @Test
    fun replacementGenerationCannotCompleteThePreviouslyValidatedSetupRoute() {
        val context = InstrumentationRegistry.getInstrumentation().targetContext
        val account = Account("setup-replaced-${System.nanoTime()}@example.invalid", App.accountType)
        val manager = AccountManager.get(context)
        check(manager.addAccountExplicitly(account, null, null))
        check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "generation-a"))
        AccountSettings.setUserData(manager, account, URI("https://example.invalid/"), account.name)
        check(AccountSettings.writeSetupState(manager, account, PostLoginSetupState.READY))
        try {
            ActivityScenario.launch<PostLoginSetupActivity>(PostLoginSetupActivity.newIntent(context, account, "generation-a")).use { scenario ->
                check(AccountSettings.writeVerified(manager, account, AccountSettings.KEY_CREATION_ID, "generation-b"))
                scenario.onActivity { it.findViewById<android.widget.Button>(io.silentsuite.sync.R.id.setup_done).performClick() }
                assertEquals(PostLoginSetupState.READY, AccountSettings.setupState(manager, account, true))
            }
        } finally {
            AndroidCompat.removeAccount(manager, account)
            ActiveAccountManager.clearActiveAccount(context)
        }
    }

}
