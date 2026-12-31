package io.silentsuite.sync.ui.setup

import android.app.Dialog
import android.os.Bundle
import androidx.fragment.app.DialogFragment
import io.silentsuite.sync.R
import io.silentsuite.sync.ui.appDialog

/** Password help stays local and survives configuration changes without holding credentials. */
class ForgotPasswordDialogFragment : DialogFragment() {
    override fun onCreateDialog(savedInstanceState: Bundle?): Dialog =
        appDialog(requireContext())
            .setTitle(R.string.login_forgot_password)
            .setMessage(R.string.login_forgot_password_message)
            .setPositiveButton(android.R.string.ok, null)
            .create()

    companion object {
        const val TAG = "forgot-password-help"
    }
}
