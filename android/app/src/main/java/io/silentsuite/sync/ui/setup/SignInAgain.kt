/*
 * Copyright © 2013 – 2016 Ricki Hirner (bitfire web engineering).
 * All rights reserved. This program and the accompanying materials
 * are made available under the terms of the GNU Public License v3.0
 * which accompanies this distribution, and is available at
 * http://www.gnu.org/licenses/gpl.html
 */

package io.silentsuite.sync.ui.setup

import android.accounts.Account
import android.accounts.AccountManager
import android.app.Activity
import android.content.Context
import android.content.DialogInterface
import android.view.LayoutInflater
import android.widget.EditText
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.widget.doAfterTextChanged
import androidx.lifecycle.Lifecycle
import io.silentsuite.sync.AccountSettings
import io.silentsuite.sync.App
import io.silentsuite.sync.R
import io.silentsuite.sync.SavedSignIn
import io.silentsuite.sync.SavedSignInUnavailable
import io.silentsuite.sync.SavedValue
import io.silentsuite.sync.ui.ExactAccountIdentity
import io.silentsuite.sync.ui.appDialog
import io.silentsuite.sync.ui.webapp.WebCalendarPrompts
import io.silentsuite.sync.ui.webapp.WebSignInActivity

/** One process-only form per host. Only the existing native sign-in fragment receives the credentials. */
internal class SignInAgain {
    var dialog: AlertDialog? = null
        private set

    fun dismiss() {
        dialog?.dismiss()
        dialog = null
    }

    fun show(
        host: AppCompatActivity,
        row: ExactAccountIdentity,
        onClose: (DialogInterface) -> Unit = {},
        allowed: () -> Boolean,
    ): Boolean {
        val fragments = host.supportFragmentManager
        val account = Account(row.name, row.type)
        fun ready() = !host.isFinishing && !host.isDestroyed && !fragments.isStateSaved &&
            host.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED) &&
            fragments.findFragmentByTag(TAG) == null && allowed()
        fun failed(): Boolean {
            Toast.makeText(host, R.string.sign_in_again_failed, Toast.LENGTH_LONG).show()
            return false
        }
        if (dialog != null || !ready()) return false
        if (recoverShared(host, row)) return false
        if (!available(host, row)) {
            Toast.makeText(host, R.string.shared_session_sign_in_again, Toast.LENGTH_LONG).show()
            return false
        }
        val target = try {
            CredentialReplacement(host, account, row.creationId)
        } catch (_: SavedSignInUnavailable) {
            Toast.makeText(host, R.string.sign_in_not_protected, Toast.LENGTH_LONG).show()
            return false
        } catch (_: Exception) {
            return failed()
        }
        if (!runCatching { target.current() && available(host, row) }.getOrDefault(false)) return failed()
        val builder = appDialog(host)
        val form = LayoutInflater.from(builder.context).inflate(R.layout.sign_in_again, null)
        val login = form.findViewById<EditText>(R.id.relogin_username)
        val password = form.findViewById<EditText>(R.id.relogin_password)
        login.setText(target.username)
        val shown = builder.setTitle(R.string.sign_in_again)
            .setMessage(target.uri.host)
            .setView(form)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.account_choice_sign_in) { source, _ ->
                // The profile, row or session may have changed while the form was open.
                if (source !== dialog || !runCatching {
                        ready() && available(host, row) && target.current()
                    }.getOrDefault(false)) {
                    failed()
                    return@setPositiveButton
                }
                val credentials = LoginCredentials(target, login.text.toString().trim(), password.text.toString())
                LoginCredentialsChangeFragment.newInstance(account, credentials).show(fragments, TAG)
            }
            .setOnDismissListener { source ->
                password.text.clear()
                if (dialog === source) dialog = null
                onClose(source)
            }.show()
        dialog = shown
        fun validate() {
            shown.getButton(AlertDialog.BUTTON_POSITIVE).isEnabled =
                login.text.isNotBlank() && password.text.isNotEmpty()
        }
        login.doAfterTextChanged { validate() }
        password.doAfterTextChanged { validate() }
        validate()
        return true
    }

    companion object {
        private const val TAG = "android-sign-in-again"

        fun available(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
            val manager = AccountManager.get(context)
            val account = Account(row.name, row.type)
            ExactAccountRouting.validate(account, row.creationId, App.accountType, manager) != null &&
                SharedSessionRows.allowsNativeCredentialChange(manager.getUserData(account, AccountSettings.KEY_SESSION_SHARED))
        }.getOrDefault(false)

        /** Whether this phone can't open the row's saved session any more. Asks the key store. */
        fun lost(context: Context, row: ExactAccountIdentity): Boolean = runCatching {
            val manager = AccountManager.get(context)
            val account = Account(row.name, row.type)
            ExactAccountRouting.validate(account, row.creationId, App.accountType, manager) != null &&
                SavedSignIn.read(manager, account, AccountSettings.KEY_ETEBASE_SESSION) == SavedValue.Lost
        }.getOrDefault(false)

        /**
         * A shared session has no native form. Once lost it comes back through the web sign-in, into the same row.
         * True when that screen was opened.
         */
        fun recoverShared(host: Activity, row: ExactAccountIdentity): Boolean {
            if (available(host, row) || !lost(host, row) || !WebSignInActivity.entryAllowed()) return false
            host.startActivity(WebSignInActivity.recoveryIntent(host, row))
            return true
        }
    }
}
