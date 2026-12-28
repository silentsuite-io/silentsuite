package io.silentsuite.sync.ui

import android.content.Context
import android.content.Intent
import android.os.Bundle

/** Device-wide recovery stays available without an account, session or web renderer. */
class UnsyncedNotesActivity : BaseActivity() {
    override val statusBarMatchesPage get() = true

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        supportActionBar?.setDisplayHomeAsUpEnabled(true)
        if (savedInstanceState == null) {
            supportFragmentManager.beginTransaction().replace(android.R.id.content, UnsyncedNotesFragment()).commitNow()
        }
    }

    companion object {
        internal fun newIntent(context: Context) = Intent(context, UnsyncedNotesActivity::class.java)
    }
}
