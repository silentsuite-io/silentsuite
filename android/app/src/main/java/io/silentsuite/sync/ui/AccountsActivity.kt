/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui

import android.accounts.Account
import android.content.Intent
import android.os.Bundle
import io.silentsuite.sync.Constants

/**
 * What Android's own account settings and "Add account" for address books open. Redirects into the app.
 */
class AccountsActivity : BaseActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        startActivity(target())
        finish()
    }

    private fun target(): Intent {
        // Android's account settings put the account on screen into every row's intent (res/xml/sync_prefs.xml).
        val shown = runCatching { intent.getParcelableExtra<Account>(Constants.KEY_ACCOUNT) }.getOrNull()
        shown?.let { AppRoutes.owner(this, it) }?.let { return AppRoutes.page(this, it, AppRoutes.Page.SYNC) }
        return Intent(this, HomeActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
    }
}
